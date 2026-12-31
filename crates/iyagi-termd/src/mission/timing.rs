//! Monotonic elapsed time, committed with the state transition it measures.
//! Anchors are process-local: restart never infers elapsed time from UTC.
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

use term_contracts::{
    ids::U64String,
    mission::{rpc::methods, types::*, MissionRpcError},
};
use term_storage::mission::types::{
    AppliedTransition, ApplyMissionTransition, ApplyMode, MissionStoreError,
};

use super::{service::MissionService, workflow};

const CHECKPOINT: Duration = Duration::from_secs(1);
/// Inline change-list budget: the storage event cap (16 KiB) minus room for
/// the event's other fields.
const CHANGES_INLINE_BYTES: usize = 15 * 1024;
/// Engine commits that only move elapsed time or activity timestamps. They
/// still advance `revision`/event seq, but never `semantic_revision`.
pub(super) const TIME_CHECKPOINT_METHOD: &str = "engine.time_checkpoint";
pub(super) const ACTIVITY_METHOD: &str = "engine.activity";
/// A Run's adapter event. Applying a result captures the workspace through
/// Git, which can outlast one checkpoint interval: with an exact CAS the
/// commit then lost to the time checkpoint on every pass and the finished
/// Run stayed `running`, leaving a new candidate ref behind each time.
pub(super) const ADAPTER_EVENT_METHOD: &str = "engine.adapter_event";
/// A Run's workspace claim. Composing its input from dependency patches is Git
/// work between the read and this commit, retried from the start on a lost CAS.
pub(super) const PREPARE_WORKSPACE_METHOD: &str = "engine.prepare_workspace";

pub(super) fn is_housekeeping(method: &str) -> bool {
    matches!(method, TIME_CHECKPOINT_METHOD | ACTIVITY_METHOD)
}

/// State changes in one commit that `states.json` does not list, against the
/// stored entities. Test seeds (`fixture.*`) are left out by the caller.
fn unlisted_transitions(current: &[Entity], upserts: &[Entity]) -> Vec<String> {
    fn edge<S: Copy + PartialEq + std::fmt::Debug>(
        kind: &str,
        id: &Id,
        (from, to): (S, S),
        listed: fn(S, S) -> bool,
    ) -> Option<String> {
        (from != to && !listed(from, to)).then(|| format!("{kind} {id} {from:?} -> {to:?}"))
    }
    let stored: HashMap<Id, &Entity> = current.iter().map(|e| (e.entity_id(), e)).collect();
    // An entity upserted twice in one commit is stored as its last upsert.
    let committed: HashMap<Id, &Entity> = upserts.iter().map(|e| (e.entity_id(), e)).collect();
    committed
        .into_iter()
        .filter_map(|(id, next)| match (*stored.get(&id)?, next) {
            (Entity::Mission(old), Entity::Mission(new)) => edge(
                "mission",
                &new.id,
                (old.state, new.state),
                MissionState::can_transition,
            ),
            (Entity::Task(old), Entity::Task(new)) => edge(
                "task",
                &new.id,
                (old.state, new.state),
                TaskState::can_transition,
            ),
            (Entity::Run(old), Entity::Run(new)) => edge(
                "run",
                &new.id,
                (old.state, new.state),
                RunState::can_transition,
            ),
            _ => None,
        })
        .collect()
}

/// Mutations whose expected_revision may predate housekeeping-only commits:
/// user RPCs, a Run's adapter event and its workspace claim. Other engine
/// commits keep their exact CAS.
fn tolerates_housekeeping(method: &str) -> bool {
    matches!(
        method,
        ADAPTER_EVENT_METHOD
            | PREPARE_WORKSPACE_METHOD
            | methods::MISSION_CONTROL
            | methods::MISSION_MESSAGE
            | methods::MISSION_TASK_CONTROL
            | methods::MISSION_DECISION_ANSWER
            | methods::MISSION_ACCEPT
            | methods::MISSION_PLAN_APPLY
            | methods::MISSION_POLICY_UPDATE
            | methods::MISSION_FINDING_RESOLVE
            | methods::MISSION_RUN_ATTEST_EXITED
    )
}

/// Last revision with a meaningful change. Legacy documents have none
/// recorded, so every earlier revision counts as meaningful.
pub(super) fn semantic_revision(mission: &Mission) -> u64 {
    mission
        .semantic_revision
        .as_ref()
        .map_or(mission.revision.get(), U64String::get)
        .min(mission.revision.get())
}

/// A client's expected revision is current when only housekeeping commits
/// happened after it: `semantic_revision <= expected <= revision`.
pub(super) fn revision_accepts(mission: &Mission, expected: u64) -> bool {
    semantic_revision(mission) <= expected && expected <= mission.revision.get()
}

/// Rebase a user mutation built on an older housekeeping-only revision onto
/// the stored one. Housekeeping fields never move backwards.
fn rebase_housekeeping(
    upserts: &mut [Entity],
    stored: &Mission,
    stored_runs: &HashMap<Id, &Run>,
) -> Result<(), MissionStoreError> {
    let next = U64String::new(stored.revision.get().saturating_add(1))
        .map_err(|e| MissionStoreError::InvalidArgument(e.to_string()))?;
    for entity in upserts {
        match entity {
            Entity::Mission(mission) => {
                mission.revision = next.clone();
                mission.active_time_ms = mission
                    .active_time_ms
                    .clone()
                    .max(stored.active_time_ms.clone());
            }
            Entity::Run(run) => {
                if let Some(old) = stored_runs
                    .get(&run.id)
                    .filter(|old| old.fencing_token == run.fencing_token)
                {
                    run.active_time_ms = run.active_time_ms.clone().max(old.active_time_ms.clone());
                    run.last_activity_at = run
                        .last_activity_at
                        .clone()
                        .max(old.last_activity_at.clone());
                }
            }
            _ => {}
        }
    }
    Ok(())
}

#[derive(Clone)]
struct Counter {
    anchor: Instant,
    base: u64,
}

impl Counter {
    fn value(&self, now: Instant) -> U64String {
        // Keep the original anchor across checkpoints, retaining sub-ms time.
        let elapsed = now.saturating_duration_since(self.anchor).as_millis();
        U64String::new((self.base as u128 + elapsed).min(i64::MAX as u128) as u64)
            .expect("clamped SQLite integer")
    }
}

#[derive(Clone)]
struct MissionClock {
    mission: Option<Counter>,
    runs: HashMap<Id, (U64String, Counter)>,
    persisted_at: Instant,
}

#[derive(Default)]
pub(super) struct MissionClocks(HashMap<Id, MissionClock>);

/// Active time is the union of owned execution intervals.
fn mission_active(mission: &Mission) -> bool {
    matches!(mission.state, MissionState::Running | MissionState::Pausing)
        && mission.phase != Phase::AwaitingAcceptance
}

/// `AwaitingInput` is the run's half of the same rule: the provider stopped and
/// is waiting for a person to answer a blocking decision, so nothing of ours is
/// executing. Charging that to the budget bills the user for their own reading
/// time, and — because the clock is what makes the run dirty every
/// [`CHECKPOINT`] — it also rewrites the run and its mission once a second for
/// as long as the question stays unanswered, with a revision, an event row and
/// a client broadcast each time.
fn run_active(run: &Run) -> bool {
    run.started_at.is_some()
        && run.ended_at.is_none()
        && matches!(
            run.state,
            RunState::Starting | RunState::Running | RunState::Stopping
        )
}

impl MissionClock {
    fn observe(now: Instant) -> Self {
        Self {
            mission: None,
            // Existing Runs belong to a previous owner. Only a committed start
            // in this service creates a Run clock; Unknown stays unestimated.
            runs: HashMap::new(),
            persisted_at: now,
        }
    }
}

impl MissionService {
    /// The single production storage boundary. The lock orders timing samples
    /// with concurrent RPC/actor/verifier commits, not with external work.
    pub(super) fn apply_timed_transition(
        &self,
        transition: ApplyMissionTransition,
    ) -> Result<AppliedTransition, MissionStoreError> {
        let writer = self.saves.writer(&transition.mission_id);
        let turn = writer.lock().unwrap_or_else(|p| p.into_inner());
        self.apply_reserved_transition(transition, &turn)
    }

    pub(super) fn apply_reserved_transition(
        &self,
        mut transition: ApplyMissionTransition,
        _turn: &std::sync::MutexGuard<'_, ()>,
    ) -> Result<AppliedTransition, MissionStoreError> {
        let mut clocks = self.timing.lock().unwrap_or_else(|p| p.into_inner());
        let snapshot = match transition.mode {
            ApplyMode::Create => None,
            ApplyMode::Mutate { .. } => Some(
                self.storage
                    .mission_snapshot(&transition.mission_id)?
                    .ok_or_else(|| MissionStoreError::NotFound {
                        what: "mission",
                        id: transition.mission_id.to_string(),
                    })?,
            ),
        };
        let current: Vec<Entity> = snapshot
            .as_ref()
            .map(|s| s.entities.clone())
            .unwrap_or_default();
        let old_mission = current.iter().find_map(|entity| match entity {
            Entity::Mission(m) => Some(m.as_ref()),
            _ => None,
        });
        let now = (self.monotonic)();
        let mut next_clock = clocks
            .0
            .get(&transition.mission_id)
            .cloned()
            .unwrap_or_else(|| MissionClock::observe(now));
        let old_runs: HashMap<_, _> = current
            .iter()
            .filter_map(|entity| match entity {
                Entity::Run(run) => Some((run.id.clone(), run.as_ref())),
                _ => None,
            })
            .collect();
        next_clock.runs.retain(|id, (token, _)| {
            old_runs
                .get(id)
                .is_some_and(|run| run.fencing_token == *token && run_active(run))
        });

        // A user mutation may name a revision older than the stored one when
        // only housekeeping commits happened since. Every commit serializes on
        // this lock, so rebasing onto the stored revision keeps the storage CAS
        // exact; a meaningful commit in between still conflicts.
        let mut rebased_from = None;
        if let (ApplyMode::Mutate { expected_revision }, Some(old)) = (transition.mode, old_mission)
        {
            if expected_revision != old.revision.get()
                && tolerates_housekeeping(&transition.method)
                && revision_accepts(old, expected_revision)
            {
                rebase_housekeeping(&mut transition.upserts, old, &old_runs)?;
                transition.mode = ApplyMode::Mutate {
                    expected_revision: old.revision.get(),
                };
                rebased_from = Some(expected_revision);
            }
        }

        // Some engine mutations previously omitted the mission projection.
        // Every event must carry its revision and elapsed-time projection.
        if !transition
            .upserts
            .iter()
            .any(|e| matches!(e, Entity::Mission(_)))
        {
            if let Some(old) = old_mission {
                let mut mission = old.clone();
                mission.revision = U64String::new(old.revision.get().saturating_add(1))
                    .map_err(|e| MissionStoreError::InvalidArgument(e.to_string()))?;
                mission.updated_at = transition.created_at.clone();
                transition
                    .upserts
                    .insert(0, Entity::Mission(Box::new(mission)));
            }
        }
        for (id, (token, counter)) in &next_clock.runs {
            let Some(old) = old_runs
                .get(id)
                .filter(|r| r.fencing_token == *token && run_active(r))
            else {
                continue;
            };
            if !transition
                .upserts
                .iter()
                .any(|e| matches!(e, Entity::Run(r) if &r.id == id))
            {
                let elapsed = counter.value(now).max(old.active_time_ms.clone());
                if elapsed != old.active_time_ms {
                    let mut run = (*old).clone();
                    run.active_time_ms = elapsed;
                    transition.upserts.push(Entity::Run(Box::new(run)));
                }
            }
        }
        let mut clock_started = false;
        for entity in &mut transition.upserts {
            match entity {
                Entity::Mission(mission) => {
                    if let Some(counter) = &next_clock.mission {
                        mission.active_time_ms =
                            counter.value(now).max(mission.active_time_ms.clone());
                    }
                }
                Entity::Run(run) => {
                    if let Some((_, counter)) = next_clock.runs.get(&run.id) {
                        run.active_time_ms = counter.value(now).max(run.active_time_ms.clone());
                    }
                    let same_owner = next_clock
                        .runs
                        .get(&run.id)
                        .is_some_and(|(token, _)| *token == run.fencing_token);
                    if !run_active(run) || !same_owner {
                        next_clock.runs.remove(&run.id);
                    }
                    let new_start = run_active(run)
                        && old_runs.get(&run.id).is_none_or(|old| {
                            old.started_at.is_none()
                                || (old.state == RunState::AwaitingInput
                                    && old.fencing_token == run.fencing_token)
                        });
                    if new_start {
                        clock_started = true;
                        next_clock.runs.entry(run.id.clone()).or_insert_with(|| {
                            (
                                run.fencing_token.clone(),
                                Counter {
                                    anchor: now,
                                    base: run.active_time_ms.get(),
                                },
                            )
                        });
                    }
                }
                _ => {}
            }
        }
        // A confirmed process exit precedes result validation and Git capture.
        // Charge through this observation, then stop checkpointing this run:
        // a slow capture must not race a new clock revision every second. The
        // execution slot and writer lease still belong to the unfinished run.
        // Also cover a late Started event delivered after a short-lived exec.
        if !next_clock.runs.is_empty() {
            // Only a newly started clock needs a look back at stored exits.
            let prior = if clock_started {
                current.as_slice()
            } else {
                &[]
            };
            for entity in transition.upserts.iter().chain(prior) {
                let Entity::Exec(exec) = entity else {
                    continue;
                };
                if exec.state != ExecState::Exited
                    || exec.ended_at.is_none()
                    || exec.mission_id != transition.mission_id
                    || !next_clock.runs.contains_key(&exec.run_id)
                {
                    continue;
                }
                let owner = transition
                    .upserts
                    .iter()
                    .find_map(|entity| match entity {
                        Entity::Run(run) if run.id == exec.run_id => Some(run.as_ref()),
                        _ => None,
                    })
                    .or_else(|| old_runs.get(&exec.run_id).copied());
                if owner.is_some_and(|run| run.exec_id.as_ref() == Some(&exec.id)) {
                    next_clock.runs.remove(&exec.run_id);
                }
            }
        }
        // Decide after processing every Run, regardless of upsert order. Parallel
        // runs share one clock. An idle queue or approval wait has no anchor.
        let active = transition.upserts.iter().find_map(|entity| match entity {
            Entity::Mission(m) if !next_clock.runs.is_empty() && mission_active(m) => Some(m),
            _ => None,
        });
        if let Some(mission) = active {
            next_clock.mission.get_or_insert_with(|| Counter {
                anchor: now,
                base: mission.active_time_ms.get(),
            });
        } else {
            next_clock.mission = None;
        }
        // Housekeeping keeps the last meaningful revision; everything else
        // (including create) marks its own revision as meaningful.
        let committed_revision = match transition.mode {
            ApplyMode::Create => 1,
            ApplyMode::Mutate { expected_revision } => expected_revision.saturating_add(1),
        };
        let semantic = match old_mission {
            Some(old) if is_housekeeping(&transition.method) => semantic_revision(old),
            _ => committed_revision,
        };
        let semantic = U64String::new(semantic)
            .map_err(|e| MissionStoreError::InvalidArgument(e.to_string()))?;
        for entity in &mut transition.upserts {
            if let Entity::Mission(mission) = entity {
                mission.semantic_revision = Some(semantic.clone());
            }
        }
        // 01 §2: a change list too big for the 16 KiB event (a cancel or plan
        // over ~170 entities) goes to an artifact, or the commit never fits.
        if transition.changes_ref.is_none() && matches!(transition.mode, ApplyMode::Mutate { .. }) {
            let changes: Vec<Change> = transition
                .upserts
                .iter()
                .map(|entity| Change {
                    entity_kind: entity.kind(),
                    entity_id: entity.entity_id(),
                    operation: ChangeOperation::Upsert,
                })
                .chain(transition.deletes.iter().cloned())
                .collect();
            let body = serde_json::to_vec(&changes).unwrap_or_default();
            if body.len() > CHANGES_INLINE_BYTES {
                transition.changes_ref = Some(
                    workflow::store_artifact(
                        &self.artifacts,
                        &transition.mission_id,
                        "application/json",
                        &body,
                    )
                    // Keeps a full disk retryable (StorageUnavailable), like a failed commit.
                    .map_err(|error| match error.code {
                        term_contracts::mission::MissionErrorCode::StorageUnavailable => {
                            MissionStoreError::WriterClosed
                        }
                        _ => MissionStoreError::InvalidArgument(format!(
                            "change list artifact: {}",
                            error.message
                        )),
                    })?,
                );
            }
        }
        // A commit built on an older revision (a result that raced a cancel) never
        // lands: the storage CAS below refuses it, so its edges say nothing.
        let stale = match (transition.mode, old_mission) {
            (ApplyMode::Mutate { expected_revision }, Some(old)) => {
                expected_revision != old.revision.get()
            }
            _ => false,
        };
        if !stale && !transition.method.starts_with("fixture.") {
            let unlisted = unlisted_transitions(&current, &transition.upserts);
            if !unlisted.is_empty() {
                let message = format!(
                    "{} commits state edges outside states.json: {}",
                    transition.method,
                    unlisted.join(", ")
                );
                assert!(!self.strict_transitions, "{message}");
                tracing::warn!(mission_id = %transition.mission_id, "{message}");
            }
        }
        let id = transition.mission_id.clone();
        let housekeeping = is_housekeeping(&transition.method);
        let result = self
            .storage
            .apply_mission_transition(transition)
            // Callers drop a lost CAS race and retry on the next pass, so it must not be skipped.
            .inspect_err(|error| {
                if matches!(error, MissionStoreError::RevisionConflict { .. }) {
                    self.idle.wake();
                }
            })
            .map_err(|error| match (error, rebased_from) {
                (
                    MissionStoreError::RevisionConflict {
                        current_revision, ..
                    },
                    Some(expected),
                ) => MissionStoreError::RevisionConflict {
                    expected_revision: expected,
                    current_revision,
                },
                (error, _) => error,
            })?;
        if !result.replayed {
            next_clock.persisted_at = now;
            if !housekeeping {
                self.idle.wake();
            }
            if next_clock.mission.is_none() && next_clock.runs.is_empty() {
                clocks.0.remove(&id);
            } else {
                clocks.0.insert(id, next_clock);
            }
        }
        Ok(result)
    }

    /// Include the current execution interval between checkpoints.
    pub(super) fn effective_active_time(&self, mission: &Mission) -> U64String {
        let clocks = self.timing.lock().unwrap_or_else(|p| p.into_inner());
        clocks
            .0
            .get(&mission.id)
            .and_then(|clock| clock.mission.as_ref())
            .map(|counter| {
                counter
                    .value((self.monotonic)())
                    .max(mission.active_time_ms.clone())
            })
            .unwrap_or_else(|| mission.active_time_ms.clone())
    }

    /// Persist active run intervals. CAS/storage failures retain the anchors;
    /// the next pass accounts the whole interval exactly once.
    pub(super) fn checkpoint_time(&self) -> Result<(), MissionRpcError> {
        self.persist_time(false)
    }

    pub(super) fn flush_time(&self) -> Result<(), MissionRpcError> {
        self.persist_time(true)
    }

    fn persist_time(&self, force: bool) -> Result<(), MissionRpcError> {
        let due: Vec<_> = {
            let clocks = self.timing.lock().unwrap_or_else(|p| p.into_inner());
            let now = (self.monotonic)();
            clocks
                .0
                .iter()
                .filter(|(_, clock)| {
                    let elapsed = now.saturating_duration_since(clock.persisted_at);
                    elapsed >= CHECKPOINT || (force && elapsed >= Duration::from_millis(1))
                })
                .map(|(id, _)| id.clone())
                .collect()
        };
        for id in due {
            match self.commit_timing(&id, TIME_CHECKPOINT_METHOD) {
                Err(e) if e.code == term_contracts::mission::MissionErrorCode::RevisionConflict => {
                }
                other => other?,
            }
        }
        Ok(())
    }
}
