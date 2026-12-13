//! Mission-scoped persistence for the shared pipe execution supervisor.
//! A run owns at most one Exec. The launch manifest is an actual owned,
//! hash-verified artifact and the Run link/Exec row commit atomically.

use super::{workflow, MissionService};
use crate::exec::persistence::{never_started, same_launch, ExecPersistence};
use std::sync::Arc;
use term_contracts::mission::{types::*, MissionErrorCode, MissionRpcError};

// Only recovery bridges wall clocks. Live execution always uses Instant.
// Clamp clock regressions to the durable checkpoint, and subtract the union
// of approval intervals so concurrent questions cannot grant time twice.
fn recovered_ms(record: &ExecRecord, run: &Run, decisions: &[Decision], now: &str) -> u64 {
    use crate::agent_model::iso8601_utc_ms as parse;
    let checkpoint = run.active_time_ms.get();
    let (Some(start), Some(end)) = (record.started_at.as_deref().and_then(parse), parse(now))
    else {
        return checkpoint;
    };
    let mut pauses: Vec<_> = decisions
        .iter()
        .filter(|d| {
            d.kind == DecisionKind::Approval && d.requesting_run_id.as_ref() == Some(&run.id)
        })
        .filter_map(|d| {
            let until = d
                .answered_at
                .as_deref()
                .and_then(parse)
                .or_else(|| (d.state == DecisionState::Open).then_some(end))?;
            Some((parse(&d.created_at)?.max(start), until.min(end)))
        })
        .collect();
    pauses.sort_unstable();
    let mut cursor = start;
    let mut elapsed = 0u64;
    for (from, to) in pauses {
        if to > from {
            elapsed = elapsed.saturating_add(from.saturating_sub(cursor));
            cursor = cursor.max(to);
        }
    }
    checkpoint.max(elapsed.saturating_add(end.saturating_sub(cursor)))
}

struct MissionExecStore {
    service: Arc<MissionService>,
}

impl MissionService {
    pub fn exec_persistence(self: &Arc<Self>) -> Arc<dyn ExecPersistence> {
        Arc::new(MissionExecStore {
            service: self.clone(),
        })
    }
}

fn failed(code: MissionErrorCode, message: &str) -> MissionRpcError {
    MissionRpcError::new(code, message)
}
fn io_error(error: MissionRpcError) -> std::io::Error {
    std::io::Error::other(format!("{:?}: {}", error.code, error.message))
}

/// This machine as the boot registry names it, where boot ids change on every
/// boot. Hashed: the registry needs equality, not the hardware identifier.
fn this_machine() -> Option<String> {
    use sha2::{Digest, Sha256};
    let id = term_platform::identity::boot_id_reliable()
        .then(term_platform::identity::machine_id)
        .flatten()?;
    Some(format!("{:x}", Sha256::digest(id)))
}

/// The registry holds one `<machine>\t<boot id>` line per boot in which a
/// daemon on that machine prepared an execution in this data directory.
fn boot_registered(registry: &std::path::Path, machine: &str, boot: &str) -> bool {
    std::fs::read_to_string(registry).is_ok_and(|text| {
        text.lines()
            .any(|line| line.split_once('\t') == Some((machine, boot)))
    })
}

// shortcut: never pruned (one short line per boot that had a launch); prune if it ever grows.
fn register_boot(registry: &std::path::Path, machine: &str, boot: &str) -> std::io::Result<()> {
    use std::io::Write;
    if boot_registered(registry, machine, boot) {
        return Ok(());
    }
    let mut options = std::fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(registry)?;
    writeln!(file, "{machine}\t{boot}")?;
    file.sync_all()
}

enum DeterministicLaunch {
    Verification(super::verification_exec::Launch),
    Integration(super::integration_exec::Launch),
}
fn deterministic_launch(
    service: &MissionService,
    snapshot: &workflow::MissionEntities,
    run: &Run,
) -> Result<DeterministicLaunch, MissionRpcError> {
    if snapshot
        .tasks
        .iter()
        .any(|task| task.id == run.task_id && task.is_internal_integration())
    {
        super::integration_exec::load(service, snapshot, run).map(DeterministicLaunch::Integration)
    } else {
        super::verification_exec::load(service, snapshot, run)
            .map(DeterministicLaunch::Verification)
    }
}
impl DeterministicLaunch {
    fn matches(&self, record: &ExecRecord, manifest: &serde_json::Value) -> bool {
        match self {
            Self::Verification(launch) => launch.matches(record, manifest),
            Self::Integration(launch) => launch.matches(record, manifest),
        }
    }
    fn permits_release(&self, snapshot: &workflow::MissionEntities) -> bool {
        match self {
            Self::Verification(launch) => launch.permits_release(snapshot),
            Self::Integration(launch) => launch.permits_release(snapshot),
        }
    }
}

/// The Exec carries the native ownership proof a later daemon needs to
/// reclaim and observe its process group (root identity, start time, and a
/// durable group identity/reference of the matching kind). Native recovery
/// only ever adopts such records; `mission.run.attest_exited` refuses them.
pub(super) fn has_recoverable_group(record: &ExecRecord) -> bool {
    record.identity.is_some()
        && record.started_at.is_some()
        && record.group_reference.is_some()
        && matches!(
            (&record.group_identity, record.group_kind),
            (
                Some(term_contracts::workload::GroupRecoveryIdentity::CgroupV2 { .. }),
                Some(ExecGroupKind::Cgroup)
            ) | (
                Some(term_contracts::workload::GroupRecoveryIdentity::MacosGuardian { .. }),
                Some(ExecGroupKind::ObservedTree)
            )
        )
}

impl MissionExecStore {
    fn validate_recovered<'a>(
        &self,
        record: &ExecRecord,
        snapshot: &'a workflow::MissionEntities,
    ) -> Result<&'a Run, MissionRpcError> {
        if record.owner_daemon_id == self.service.owner_daemon_id
            || record.mission_id != snapshot.mission.id
            || !(has_recoverable_group(record) || never_started(record))
        {
            return Err(failed(
                MissionErrorCode::PolicyDenied,
                "execution lacks prior native ownership",
            ));
        }
        let run = snapshot
            .runs
            .iter()
            .find(|run| {
                run.id == record.run_id
                    && run.mission_id == record.mission_id
                    && run.exec_id.as_ref() == Some(&record.id)
            })
            .ok_or_else(|| {
                failed(
                    MissionErrorCode::IntegrityFailed,
                    "recovered execution lost its run link",
                )
            })?;
        if run
            .binding_snapshot
            .as_ref()
            .is_some_and(|binding| binding.resource_policy != record.resource_policy)
            || snapshot
                .execs
                .iter()
                .filter(|exec| exec.run_id == run.id)
                .count()
                != 1
        {
            return Err(failed(
                MissionErrorCode::IntegrityFailed,
                "recovered execution changed its launch",
            ));
        }
        let manifest = self
            .service
            .artifacts
            .read_mission_body(&record.mission_id, &record.launch_manifest_ref, 256 * 1024)
            .map_err(|(code, message)| MissionRpcError::new(code, message))?;
        if run.binding_snapshot.is_none() {
            let document = serde_json::from_slice(&manifest).map_err(|_| {
                failed(
                    MissionErrorCode::IntegrityFailed,
                    "invalid recovered deterministic manifest",
                )
            })?;
            if !deterministic_launch(&self.service, snapshot, run)?.matches(record, &document) {
                return Err(failed(
                    MissionErrorCode::IntegrityFailed,
                    "recovered deterministic command changed its launch contract",
                ));
            }
        }
        Ok(run)
    }

    fn recovered_action_record(
        &self,
        record: &ExecRecord,
    ) -> Result<crate::exec::persistence::RecoveredAction, MissionRpcError> {
        use crate::exec::persistence::RecoveredAction;
        use term_storage::mission::types::{OutboxOperation, OutboxState};
        let snapshot = workflow::load_entities(&self.service.storage, &record.mission_id)?;
        let run = self.validate_recovered(record, &snapshot)?;
        if record.state == ExecState::Exited || !snapshot.execs.contains(record) {
            return Err(failed(
                MissionErrorCode::IntegrityFailed,
                "recovered execution snapshot changed",
            ));
        }
        let cancelled = self
            .service
            .storage
            .mission_outbox()
            .map_err(MissionService::store_error)?
            .iter()
            .any(|intent| {
                intent.mission_id == record.mission_id
                    && intent.run_id.as_ref() == Some(&run.id)
                    && intent.fencing_token == run.fencing_token.get()
                    && intent.operation == OutboxOperation::Cancel
                    && matches!(intent.state, OutboxState::Prepared | OutboxState::Sending)
            });
        Ok(
            if cancelled || snapshot.mission.state == MissionState::Stopping {
                RecoveredAction::Stop
            } else {
                RecoveredAction::Observe
            },
        )
    }

    fn confirm_recovered_record(
        &self,
        expected: &ExecRecord,
        ended_at: &str,
    ) -> Result<(), MissionRpcError> {
        if expected.state == ExecState::Exited || ended_at.is_empty() {
            return Err(failed(
                MissionErrorCode::InvalidState,
                "invalid recovered exit observation",
            ));
        }
        let mut ended = expected.clone();
        ended.state = ExecState::Exited;
        ended.ended_at = Some(ended_at.into());
        // Native group emptiness does not reveal the provider exit status.
        ended.exit_code = None;
        for _ in 0..32 {
            let snapshot = workflow::load_entities(&self.service.storage, &expected.mission_id)?;
            let mut run = self.validate_recovered(expected, &snapshot)?.clone();
            let stored = snapshot
                .execs
                .iter()
                .find(|e| e.id == expected.id)
                .ok_or_else(|| {
                    failed(
                        MissionErrorCode::NotFound,
                        "recovered execution disappeared",
                    )
                })?;
            // A never-started record has no observation to repeat: its
            // stored exit, whenever it was written, is this one.
            if stored == &ended
                || never_started(expected)
                    && stored.state == ExecState::Exited
                    && same_launch(stored, expected)
            {
                return Ok(());
            }
            if stored != expected {
                return Err(failed(
                    MissionErrorCode::IntegrityFailed,
                    "recovered execution changed before exit commit",
                ));
            }
            let mut changes = vec![Entity::Exec(Box::new(ended.clone()))];
            let elapsed = recovered_ms(expected, &run, &snapshot.decisions, ended_at);
            if elapsed > run.active_time_ms.get() {
                run.active_time_ms =
                    term_contracts::ids::U64String::new(elapsed).map_err(|_| {
                        failed(
                            MissionErrorCode::IntegrityFailed,
                            "invalid recovered run clock",
                        )
                    })?;
                changes.push(Entity::Run(Box::new(run)));
            }
            match self.service.commit_actor(
                snapshot.mission,
                "engine.exec_recovered_exit",
                changes,
                vec![],
            ) {
                Err(error) if error.code == MissionErrorCode::RevisionConflict => continue,
                other => return other,
            }
        }
        Err(failed(
            MissionErrorCode::RevisionConflict,
            "recovered exit exhausted concurrent revision retries",
        ))
    }

    fn withdraw_recovery_record(&self, expected: &ExecRecord) -> Result<(), MissionRpcError> {
        let mut handed_over = expected.clone();
        handed_over.group_identity = None;
        for _ in 0..32 {
            let snapshot = workflow::load_entities(&self.service.storage, &expected.mission_id)?;
            let stored = snapshot
                .execs
                .iter()
                .find(|e| e.id == expected.id)
                .ok_or_else(|| {
                    failed(
                        MissionErrorCode::NotFound,
                        "recovered execution disappeared",
                    )
                })?;
            if stored == &handed_over {
                return Ok(());
            }
            if stored != expected
                || expected.owner_daemon_id == self.service.owner_daemon_id
                || !has_recoverable_group(expected)
            {
                return Err(failed(
                    MissionErrorCode::IntegrityFailed,
                    "recovered execution changed before its recovery was withdrawn",
                ));
            }
            match self.service.commit_actor(
                snapshot.mission,
                "engine.exec_recovery_withdrawn",
                vec![Entity::Exec(Box::new(handed_over.clone()))],
                vec![],
            ) {
                Err(error) if error.code == MissionErrorCode::RevisionConflict => continue,
                Ok(()) => {
                    // The record no longer names the guardian; the log does.
                    tracing::warn!(exec_id = %expected.id, group_identity = ?expected.group_identity,
                        "guardian and root are gone; this execution now waits for the user's exit confirmation");
                    return Ok(());
                }
                other => return other,
            }
        }
        Err(failed(
            MissionErrorCode::RevisionConflict,
            "recovery withdrawal exhausted concurrent revision retries",
        ))
    }

    fn owned_workspace<'a>(
        &self,
        run: &Run,
        snapshot: &'a workflow::MissionEntities,
    ) -> Result<&'a Workspace, MissionRpcError> {
        snapshot
            .workspaces
            .iter()
            .find(|workspace| {
                Some(&workspace.id) == run.workspace_id.as_ref()
                    && workspace.mission_id == run.mission_id
                    && workspace.owned_by_daemon
                    && workspace.state == WorkspaceState::Busy
                    && workspace.writer_run_id.as_ref() == Some(&run.id)
                    && workspace.lease_token == run.fencing_token
            })
            .ok_or_else(|| {
                failed(
                    MissionErrorCode::PolicyDenied,
                    "exec run has no current owned workspace lease",
                )
            })
    }
    fn validate_owner<'a>(
        &self,
        record: &ExecRecord,
        snapshot: &'a workflow::MissionEntities,
    ) -> Result<&'a Run, MissionRpcError> {
        if record.mission_id != snapshot.mission.id
            || record.owner_daemon_id != self.service.owner_daemon_id
        {
            return Err(failed(
                MissionErrorCode::PolicyDenied,
                "exec owner does not match this daemon and mission",
            ));
        }
        snapshot
            .runs
            .iter()
            .find(|r| r.id == record.run_id)
            .ok_or_else(|| {
                failed(
                    MissionErrorCode::NotFound,
                    "exec run does not belong to this mission",
                )
            })
    }

    fn prepare_record(
        &self,
        mut record: ExecRecord,
        manifest: &[u8],
    ) -> Result<ArtifactRef, MissionRpcError> {
        use sha2::{Digest, Sha256};
        if record.state != ExecState::Prepared
            || record.identity.is_some()
            || record.group_kind.is_some()
            || record.group_reference.is_some()
            || record.group_identity.is_some()
            || record.started_at.is_some()
            || record.ended_at.is_some()
            || record.exit_code.is_some()
        {
            return Err(failed(
                MissionErrorCode::InvalidState,
                "new exec must be unstarted and prepared",
            ));
        }
        if manifest.len() > 256 * 1024
            || record.launch_manifest_ref.media_type != "application/json"
            || record.launch_manifest_ref.bytes.get() != manifest.len() as u64
            || record.launch_manifest_ref.sha256 != format!("{:x}", Sha256::digest(manifest))
        {
            return Err(failed(
                MissionErrorCode::IntegrityFailed,
                "exec manifest metadata does not match its body",
            ));
        }
        let document: serde_json::Value = serde_json::from_slice(manifest).map_err(|_| {
            failed(
                MissionErrorCode::InvalidArgument,
                "exec manifest must be JSON",
            )
        })?;
        let object = document.as_object().ok_or_else(|| {
            failed(
                MissionErrorCode::InvalidArgument,
                "exec manifest must be an object",
            )
        })?;
        if !(object.len() == 4 && !object.contains_key("env_clear")
            || object.len() == 5 && document["env_clear"].is_boolean())
            || !document["program"].is_string()
            || !document["cwd"].is_string()
            || !document["argv"]
                .as_array()
                .is_some_and(|a| a.iter().all(|v| v.is_string()))
            || !document["env_keys"]
                .as_array()
                .is_some_and(|a| a.iter().all(|v| v.is_string()))
        {
            return Err(failed(
                MissionErrorCode::InvalidArgument,
                "exec manifest requires program, argv, cwd and environment keys only",
            ));
        }
        // Validate before writing any artifact. The same checks run again
        // against each CAS snapshot before linking the prepared process.
        let snapshot = workflow::load_entities(&self.service.storage, &record.mission_id)?;
        let run = self.validate_owner(&record, &snapshot)?;
        if let Some(stored) = snapshot.execs.iter().find(|e| e.id == record.id).cloned() {
            if !same_launch(&stored, &record) || run.exec_id.as_ref() != Some(&stored.id) {
                return Err(failed(
                    MissionErrorCode::IntegrityFailed,
                    "exec id was already used for another launch",
                ));
            }
            self.service
                .artifacts
                .read_mission_body(&record.mission_id, &stored.launch_manifest_ref, 256 * 1024)
                .map_err(|(code, message)| MissionRpcError::new(code, message))?;
            return Ok(stored.launch_manifest_ref);
        }
        if run.exec_id.is_some()
            || !matches!(run.state, RunState::Prepared | RunState::Starting)
            || snapshot.mission.state != MissionState::Running
        {
            return Err(failed(
                MissionErrorCode::InvalidState,
                "run cannot acquire another exec",
            ));
        }
        let workspace = self.owned_workspace(run, &snapshot)?;
        if let Some(binding) = &run.binding_snapshot {
            if document["program"].as_str() != Some(&binding.program)
                || record.resource_policy != binding.resource_policy
                || document["cwd"].as_str() != Some(&workspace.path)
            {
                return Err(failed(
                    MissionErrorCode::PolicyDenied,
                    "exec launch differs from the reserved binding snapshot",
                ));
            }
        } else {
            let launch = deterministic_launch(&self.service, &snapshot, run)?;
            if !launch.matches(&record, &document) || !launch.permits_release(&snapshot) {
                return Err(failed(
                    MissionErrorCode::PolicyDenied,
                    "deterministic exec differs from its frozen launch contract",
                ));
            }
        }
        record.launch_manifest_ref = workflow::store_artifact(
            &self.service.artifacts,
            &record.mission_id,
            "application/json",
            manifest,
        )?;
        for _ in 0..32 {
            let snapshot = workflow::load_entities(&self.service.storage, &record.mission_id)?;
            let mut run = self.validate_owner(&record, &snapshot)?.clone();
            if let Some(stored) = snapshot.execs.iter().find(|e| e.id == record.id).cloned() {
                if same_launch(&stored, &record) && run.exec_id.as_ref() == Some(&stored.id) {
                    return Ok(stored.launch_manifest_ref);
                }
                return Err(failed(
                    MissionErrorCode::IntegrityFailed,
                    "exec id changed while preparing",
                ));
            }
            if run.exec_id.is_some()
                || !matches!(run.state, RunState::Prepared | RunState::Starting)
                || snapshot.mission.state != MissionState::Running
            {
                return Err(failed(
                    MissionErrorCode::InvalidState,
                    "run stopped before exec preparation",
                ));
            }
            self.owned_workspace(&run, &snapshot)?;
            if run.binding_snapshot.is_none() {
                let launch = deterministic_launch(&self.service, &snapshot, &run)?;
                if !launch.matches(&record, &document) || !launch.permits_release(&snapshot) {
                    return Err(failed(
                        MissionErrorCode::PolicyDenied,
                        "deterministic command changed before exec preparation",
                    ));
                }
            }
            run.exec_id = Some(record.id.clone());
            let result = self.service.commit_actor(
                snapshot.mission,
                "engine.exec_prepared",
                vec![
                    Entity::Run(Box::new(run)),
                    Entity::Exec(Box::new(record.clone())),
                ],
                vec![],
            );
            match result {
                Err(error) if error.code == MissionErrorCode::RevisionConflict => continue,
                other => {
                    other?;
                    return Ok(record.launch_manifest_ref);
                }
            }
        }
        Err(failed(
            MissionErrorCode::RevisionConflict,
            "exec preparation exhausted concurrent revision retries",
        ))
    }

    fn update_record(&self, record: ExecRecord) -> Result<(), MissionRpcError> {
        for _ in 0..32 {
            let snapshot = workflow::load_entities(&self.service.storage, &record.mission_id)?;
            let run = self.validate_owner(&record, &snapshot)?;
            let stored = snapshot
                .execs
                .iter()
                .find(|e| e.id == record.id)
                .cloned()
                .ok_or_else(|| failed(MissionErrorCode::NotFound, "exec has not been prepared"))?;
            if !same_launch(&stored, &record)
                || stored.launch_manifest_ref != record.launch_manifest_ref
                || run.exec_id.as_ref() != Some(&record.id)
            {
                return Err(failed(
                    MissionErrorCode::IntegrityFailed,
                    "exec observation does not match its owned launch",
                ));
            }
            if stored.state == record.state {
                if stored.identity == record.identity
                    && stored.group_kind == record.group_kind
                    && stored.group_reference == record.group_reference
                    && stored.group_identity == record.group_identity
                    && stored.started_at == record.started_at
                    && stored.exit_code == record.exit_code
                {
                    return Ok(());
                }
                return Err(failed(
                    MissionErrorCode::IntegrityFailed,
                    "exec observation rewrites existing evidence",
                ));
            }
            if !matches!(
                (stored.state, record.state),
                (ExecState::Prepared, ExecState::Spawned | ExecState::Exited)
                    | (ExecState::Spawned, ExecState::Stopping | ExecState::Exited)
                    | (ExecState::Stopping, ExecState::Exited)
            ) {
                return Err(failed(
                    MissionErrorCode::InvalidState,
                    "exec lifecycle transition is invalid",
                ));
            }
            if record.state == ExecState::Spawned
                && (!matches!(run.state, RunState::Prepared | RunState::Starting)
                    || snapshot.mission.state != MissionState::Running)
            {
                return Err(failed(
                    MissionErrorCode::InvalidState,
                    "run stopped before launch release",
                ));
            }
            if record.state == ExecState::Spawned {
                self.owned_workspace(run, &snapshot)?;
                if run.binding_snapshot.is_none() {
                    let launch = deterministic_launch(&self.service, &snapshot, run)?;
                    let body = self
                        .service
                        .artifacts
                        .read_mission_body(
                            &record.mission_id,
                            &record.launch_manifest_ref,
                            256 * 1024,
                        )
                        .map_err(|(code, message)| MissionRpcError::new(code, message))?;
                    let document = serde_json::from_slice(&body).map_err(|_| {
                        failed(
                            MissionErrorCode::IntegrityFailed,
                            "invalid deterministic manifest",
                        )
                    })?;
                    if !launch.matches(&record, &document) || !launch.permits_release(&snapshot) {
                        return Err(failed(
                            MissionErrorCode::PolicyDenied,
                            "deterministic command changed before launch release",
                        ));
                    }
                }
            }
            if stored.identity.is_some()
                && (stored.identity != record.identity
                    || stored.group_kind != record.group_kind
                    || stored.group_reference != record.group_reference
                    || stored.group_identity != record.group_identity
                    || stored.started_at != record.started_at)
            {
                return Err(failed(
                    MissionErrorCode::IntegrityFailed,
                    "exec process identity cannot be replaced",
                ));
            }
            if record.state == ExecState::Spawned
                && (record.identity.is_none()
                    || record.group_kind.is_none()
                    || record.group_reference.as_deref().is_none_or(str::is_empty)
                    || record.started_at.is_none()
                    || record.ended_at.is_some())
            {
                return Err(failed(
                    MissionErrorCode::IntegrityFailed,
                    "spawned exec lacks owned process evidence",
                ));
            }
            if record.state == ExecState::Exited && record.ended_at.is_none() {
                return Err(failed(
                    MissionErrorCode::IntegrityFailed,
                    "exited exec requires its observation time",
                ));
            }
            let mut upserts = vec![Entity::Exec(Box::new(record.clone()))];
            if record.state == ExecState::Spawned && run.binding_snapshot.is_none() {
                let mut started = run.clone();
                started.state = RunState::Running;
                started.started_at = record.started_at.clone();
                upserts.push(Entity::Run(Box::new(started)));
            }
            let result = self.service.commit_actor(
                snapshot.mission,
                "engine.exec_observed",
                upserts,
                vec![],
            );
            match result {
                Err(error) if error.code == MissionErrorCode::RevisionConflict => continue,
                other => return other,
            }
        }
        Err(failed(
            MissionErrorCode::RevisionConflict,
            "exec observation exhausted concurrent revision retries",
        ))
    }
}

impl ExecPersistence for MissionExecStore {
    fn recovered_action(
        &self,
        record: &ExecRecord,
    ) -> std::io::Result<crate::exec::persistence::RecoveredAction> {
        self.recovered_action_record(record).map_err(io_error)
    }
    fn confirm_recovered_exit(&self, expected: &ExecRecord, ended_at: &str) -> std::io::Result<()> {
        self.confirm_recovered_record(expected, ended_at)
            .map_err(io_error)
    }
    fn recovery_clock(
        &self,
        record: &ExecRecord,
    ) -> std::io::Result<Option<crate::exec::persistence::RecoveryClock>> {
        if record.started_at.is_none() {
            return Ok(None);
        }
        let snapshot =
            workflow::load_entities(&self.service.storage, &record.mission_id).map_err(io_error)?;
        let run = snapshot
            .runs
            .iter()
            .find(|run| run.id == record.run_id && run.exec_id.as_ref() == Some(&record.id))
            .ok_or_else(|| std::io::Error::other("missing recovered run clock"))?;
        let prior = super::engine::spent_ms(&snapshot.runs, &run.task_id)
            .saturating_sub(run.active_time_ms.get());
        let current = recovered_ms(
            record,
            run,
            &snapshot.decisions,
            &term_storage::time::now_iso8601(),
        );
        let mut limit = snapshot.mission.policy.run_time_limit_ms.get();
        if run.binding_snapshot.is_none() && has_recoverable_group(record) {
            let frozen =
                match deterministic_launch(&self.service, &snapshot, run).map_err(io_error)? {
                    DeterministicLaunch::Verification(launch) => launch.timeout_ms,
                    DeterministicLaunch::Integration(launch) => launch.timeout_ms,
                };
            limit = limit.min(prior.saturating_add(frozen));
        }
        Ok(Some(crate::exec::persistence::RecoveryClock {
            limit_ms: limit,
            spent_ms: prior.saturating_add(current),
        }))
    }
    fn recovery_records(&self, previous: &[Id]) -> std::io::Result<Vec<ExecRecord>> {
        self.service
            .storage
            .mission_exec_recovery_records(&self.service.owner_daemon_id, previous)
            .map_err(MissionService::store_error)
            .map_err(io_error)
    }
    fn prepare(&self, record: ExecRecord, manifest: &[u8]) -> std::io::Result<ArtifactRef> {
        let reference = self.prepare_record(record, manifest).map_err(io_error)?;
        // Still before the launch: only a boot on record can later be told
        // from another machine's.
        if let Some(machine) = this_machine() {
            let registry = self.service.artifacts.host_boots_path();
            let boot = term_platform::identity::boot_id();
            if let Err(error) = register_boot(&registry, &machine, &boot) {
                tracing::warn!(%error, "boot registry not written; a reboot will not release this execution by itself");
            }
        }
        Ok(reference)
    }
    fn withdraw_native_recovery(&self, expected: &ExecRecord) -> std::io::Result<()> {
        self.withdraw_recovery_record(expected).map_err(io_error)
    }
    fn ran_on_this_machine(&self, boot_id: &str) -> bool {
        this_machine().is_some_and(|machine| {
            boot_registered(&self.service.artifacts.host_boots_path(), &machine, boot_id)
        })
    }
    fn update(&self, record: ExecRecord) -> std::io::Result<()> {
        self.update_record(record).map_err(io_error)
    }
}

#[cfg(test)]
mod tests {
    use super::{boot_registered, register_boot};

    #[test]
    fn a_boot_is_registered_once_and_only_for_its_own_machine() {
        let dir = tempfile::tempdir().unwrap();
        let registry = dir.path().join("host-boots");
        assert!(!boot_registered(&registry, "machine-a", "boot-1"));
        register_boot(&registry, "machine-a", "boot-1").unwrap();
        register_boot(&registry, "machine-a", "boot-1").unwrap();
        register_boot(&registry, "machine-b", "boot-2").unwrap();
        assert_eq!(
            std::fs::read_to_string(&registry).unwrap(),
            "machine-a\tboot-1\nmachine-b\tboot-2\n"
        );
        assert!(boot_registered(&registry, "machine-a", "boot-1"));
        assert!(!boot_registered(&registry, "machine-a", "boot-2"));
        assert!(!boot_registered(&registry, "machine-b", "boot-1"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&registry).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }
}
