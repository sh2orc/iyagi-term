//! The actor alone owns the result. RPCs may bring forward a scheduled
//! save, never create an event, change its contents or launch an adapter.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};

use serde_json::{json, Value};
use term_contracts::mission::{types::Id, MissionErrorCode, MissionRpcError};

use super::{
    actor::PendingCompletion,
    service::{Handled, MissionService},
};

#[derive(Default)]
pub(super) struct SaveQueue {
    retries: Mutex<HashMap<Id, Retry>>,
    writers: Mutex<HashMap<Id, Weak<Mutex<()>>>>,
    // Handoff from startup recovery to the single mission actor.
    recovered: Mutex<HashMap<Id, PendingCompletion>>,
}

struct Retry {
    mission: Id,
    ticket: Id,
    failures: u32,
    consecutive: u32,
    due: Instant,
    conflict: bool,
    stage: SaveStage,
    requested: bool,
}

pub(super) const FALLBACK_AFTER: u32 = 3;

#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum SaveStage {
    Pending,
    LocalUpload,
    Receipt,
    DatabaseReceipt,
    FileReceipt,
}

impl SaveStage {
    fn journaled(self) -> bool {
        matches!(self, Self::DatabaseReceipt | Self::FileReceipt)
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveParams {
    mission_id: Id,
    run_id: Id,
    ticket: Option<Id>,
}

fn backoff(failures: u32) -> Duration {
    // One immediate retry, then slow down sustained outages. No sleeping
    // on the actor thread and no request storm while a disk stays full.
    if failures <= 1 {
        return Duration::ZERO;
    }
    Duration::from_millis((250u64 << (failures - 2).min(7)).min(30_000))
}

impl SaveQueue {
    // Normally held only during a commit. A repeatedly displaced patch can
    // take its own mission's turn before reading the final snapshot instead.
    pub(super) fn writer(&self, mission: &Id) -> Arc<Mutex<()>> {
        let mut writers = self.writers.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(writer) = writers.get(mission).and_then(Weak::upgrade) {
            return writer;
        }
        writers.retain(|_, writer| writer.strong_count() > 0);
        let writer = Arc::new(Mutex::new(()));
        writers.insert(mission.clone(), Arc::downgrade(&writer));
        writer
    }

    pub(super) fn reserve_publication(&self, run: &Id) -> bool {
        self.retries
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(run)
            .is_some_and(Retry::reserve_publication)
    }

    pub(super) fn postpone(
        &self,
        mission: &Id,
        run: &Id,
        code: MissionErrorCode,
        stage: SaveStage,
    ) -> u32 {
        let mut retries = self.retries.lock().unwrap_or_else(|p| p.into_inner());
        let failures = retries
            .get(run)
            .map_or(1, |old| old.failures.saturating_add(1));
        let conflict = code == MissionErrorCode::RevisionConflict;
        let consecutive = retries
            .get(run)
            .filter(|old| old.conflict == conflict && old.stage == stage)
            .map_or(1, |old| old.consecutive.saturating_add(1));
        retries.insert(
            run.clone(),
            Retry {
                mission: mission.clone(),
                ticket: Id::generate(),
                failures,
                consecutive,
                due: Instant::now() + backoff(failures),
                conflict,
                stage,
                requested: false,
            },
        );
        failures
    }

    pub(super) fn waiting(&self, run: &Id) -> bool {
        self.retries
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(run)
            .is_some_and(|r| Instant::now() < r.due)
    }

    pub(super) fn clear(&self, run: &Id) {
        self.retries
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(run);
    }

    pub(super) fn retain(&self, completion: PendingCompletion) {
        self.recovered
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(completion.event.run_id().clone(), completion);
    }

    pub(super) fn retained(&self, run: &Id) -> bool {
        self.recovered
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .contains_key(run)
    }

    pub(super) fn take_recovered(&self) -> HashMap<Id, PendingCompletion> {
        std::mem::take(&mut *self.recovered.lock().unwrap_or_else(|p| p.into_inner()))
    }

    pub(super) fn status(&self, params: &Value, retry: bool) -> Result<Handled, MissionRpcError> {
        let params: SaveParams = MissionService::parse(params)?;
        if retry != params.ticket.is_some() {
            return Err(MissionRpcError::new(
                MissionErrorCode::InvalidArgument,
                "a save ticket is required only for retry_save",
            ));
        }
        let mut retries = self.retries.lock().unwrap_or_else(|p| p.into_inner());
        let Some(entry) = retries
            .get_mut(&params.run_id)
            .filter(|r| r.mission == params.mission_id)
        else {
            return Ok(json!({"pending": null}).into());
        };
        // A repeated click or transport replay cannot accelerate a later
        // failure, even if the same run has already tried saving again.
        let now = Instant::now();
        if params.ticket.as_ref() == Some(&entry.ticket) && entry.due > now {
            entry.due = now;
            entry.requested = true;
        }
        Ok(json!({"pending": {
            "ticket": entry.ticket,
            "failures": entry.failures,
            "reason": if entry.conflict { "revision_conflict" } else { "storage_unavailable" },
            "journaled": entry.stage.journaled(),
            "stage": entry.stage,
            "reserved_retry": entry.reserve_publication(),
            "requested": entry.requested,
            "retry_after_ms": entry.due.saturating_duration_since(now).as_millis() as u64,
        }})
        .into())
    }
}

impl Retry {
    fn reserve_publication(&self) -> bool {
        self.conflict && self.stage.journaled() && self.consecutive >= FALLBACK_AFTER
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_repeated_conflicts_on_a_retained_patch_reserve_its_own_mission() {
        let queue = SaveQueue::default();
        let (mission, run) = (Id::generate(), Id::generate());
        let conflict = || {
            queue.postpone(
                &mission,
                &run,
                MissionErrorCode::RevisionConflict,
                SaveStage::DatabaseReceipt,
            )
        };
        for _ in 0..3 {
            queue.postpone(
                &mission,
                &run,
                MissionErrorCode::RevisionConflict,
                SaveStage::Pending,
            );
        }
        assert!(!queue.reserve_publication(&run));
        conflict();
        conflict();
        assert!(!queue.reserve_publication(&run));
        conflict();
        assert!(queue.reserve_publication(&run));
        let writer = queue.writer(&mission);
        let _turn = writer.lock().unwrap();
        assert!(queue.writer(&mission).try_lock().is_err());
        assert!(queue.writer(&Id::generate()).try_lock().is_ok());
        queue.postpone(
            &mission,
            &run,
            MissionErrorCode::StorageUnavailable,
            SaveStage::DatabaseReceipt,
        );
        assert!(!queue.reserve_publication(&run));
    }

    #[test]
    fn save_retry_is_bounded_and_scoped_to_one_failure() {
        assert_eq!(backoff(1), Duration::ZERO);
        assert_eq!(backoff(2), Duration::from_millis(250));
        assert_eq!(backoff(u32::MAX), Duration::from_secs(30));
        let queue = SaveQueue::default();
        let (mission, run) = (Id::generate(), Id::generate());
        let postpone = || {
            queue.postpone(
                &mission,
                &run,
                MissionErrorCode::RevisionConflict,
                SaveStage::DatabaseReceipt,
            )
        };
        for _ in 0..10 {
            postpone();
        }
        let mut params = json!({"mission_id": mission, "run_id": run});
        let pending = queue.status(&params, false).unwrap().result;
        assert_eq!(pending["pending"]["failures"], 10);
        params["ticket"] = pending["pending"]["ticket"].clone();
        params["mission_id"] = json!(Id::generate());
        assert!(queue.status(&params, true).unwrap().result["pending"].is_null());
        assert!(queue.waiting(&run));
        params["mission_id"] = json!(mission);
        assert_eq!(
            queue.status(&params, true).unwrap().result["pending"]["requested"],
            true
        );
        assert!(!queue.waiting(&run));
        postpone();
        queue.status(&params, true).unwrap();
        assert!(queue.waiting(&run));
        queue.clear(&run);
        assert!(queue.status(&params, true).unwrap().result["pending"].is_null());
    }
}
