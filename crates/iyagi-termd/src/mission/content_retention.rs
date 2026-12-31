//! Expiry of ended missions' stored bodies (01 §6, 04 §8).
//!
//! These bodies are named by records the user can still open, so the rows are
//! closed before any file goes: a reader meets CONTENT_EXPIRED, never a body
//! that is silently missing. A closed row keeps its upload row until its file
//! is gone, which is how the next pass finishes an interrupted one.
use std::{
    io::{Error, Result},
    time::Instant,
};

use term_contracts::mission::{
    rpc::{methods, MissionControlAction, MissionControlParams},
    types::Mission,
    MissionErrorCode, MissionRpcError,
};
use term_storage::mission::artifacts::{
    closed_bodies, ended_missions_with_bodies, only_expired_bodies,
};

use super::{
    leftovers::BUDGET,
    service::{Handled, MissionService},
    workflow, workspace_cleanup,
};

/// No record holds the end of a cancelled or failed mission. Its last change
/// is never earlier, so the content can only stay longer.
fn ended_at(mission: &Mission) -> &str {
    mission
        .accepted_at
        .as_deref()
        .unwrap_or(&mission.updated_at)
}

impl MissionService {
    /// Keep the mission's bodies past the retention period, or stop keeping
    /// them. The bodies' own `pinned` flags stay: the goal's belongs to creation.
    pub(super) fn pin_content(
        &self,
        params: MissionControlParams,
        mut mission: Mission,
    ) -> std::result::Result<Handled, MissionRpcError> {
        let pin = params.action == MissionControlAction::Pin;
        if pin == mission.content_pinned_at.is_some() {
            return Err(MissionRpcError::new(
                MissionErrorCode::InvalidState,
                "the mission's content is already in that state",
            ));
        }
        // Do not promise to keep what is already gone.
        if pin
            && self
                .storage
                .read_mission(|conn| only_expired_bodies(conn, &mission.id))
                .map_err(Self::store_error)?
        {
            return Err(MissionRpcError::new(
                MissionErrorCode::ContentExpired,
                "the mission's content has already expired",
            ));
        }
        mission.content_pinned_at = pin.then(|| self.now());
        self.apply_user_configuration(
            methods::MISSION_CONTROL,
            params.request_id.clone(),
            params.expected_revision.get(),
            serde_json::to_value(&params).unwrap_or_default(),
            mission,
            vec![],
        )
    }

    /// Expire the unpinned bodies of missions that ended before `cutoff_iso`.
    /// Returns how many files went and their bytes.
    pub fn expire_ended_content(&self, cutoff_iso: &str) -> Result<(usize, u64)> {
        let deadline = Instant::now() + BUDGET;
        let ids = self
            .storage
            .read_mission(|conn| ended_missions_with_bodies(conn, cutoff_iso))
            .map_err(Error::other)?;
        for id in ids {
            let snapshot = match workflow::load_entities(&self.storage, &id) {
                Ok(snapshot) => snapshot,
                Err(error) => {
                    tracing::warn!(mission_id = %id, code = ?error.code, "unreadable mission keeps its content");
                    continue;
                }
            };
            if workspace_cleanup::blocked_reason(&snapshot).is_none()
                && ended_at(&snapshot.mission) < cutoff_iso
            {
                self.storage
                    .mission_bodies_close(id, cutoff_iso.to_owned())
                    .map_err(Error::other)?;
            }
        }
        let closed = self
            .storage
            .read_mission(closed_bodies)
            .map_err(Error::other)?;
        self.delete_bodies(&closed, deadline)
    }
}
