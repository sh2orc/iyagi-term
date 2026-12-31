//! Persist retry delays across daemon restarts. A submitted CLI run has a
//! separate, single-use recovery path from an unsubmitted request.
use super::{failures, service::MissionService, workflow::MissionEntities};
use term_contracts::{
    ids::U64String,
    mission::{types::*, MissionErrorCode, MissionRpcError},
};

pub(super) const RETRY_WAIT: &str = "transient_retry";
pub(super) const EXIT_WAIT: &str = "cli_exit_retry";

fn eligible_exit(snapshot: &MissionEntities, task: &Task, run: &Run) -> bool {
    let mission = &snapshot.mission;
    run.attempt == 1
        && task.attempt_count == run.attempt
        && task.attempt_count < mission.policy.max_attempts_per_task
        && mission.automatic_start_count < mission.policy.max_automatic_starts
        // A fresh worktree cannot undo external actions or delegated approvals.
        && !mission.policy.allow_network
        && mission.policy.full_access != Some(true)
        && !matches!(task.kind, TaskKind::Verify | TaskKind::Integrate)
        && run.dispatch_state == RunDispatchState::Acknowledged
        && run.rate_limit.is_none()
        && run.binding_snapshot.is_some()
        && !snapshot.decisions.iter().any(|d| {
            d.requesting_run_id.as_ref() == Some(&run.id) && d.kind == DecisionKind::Approval
        })
        && super::reconciliation::ended_exec(snapshot, run)
            .is_some_and(|exec| exec.exit_code == Some(0))
}

impl MissionService {
    // Only the adapter's missing-envelope event can create this wait. A process
    // exit by itself may still have a valid result queued for patch capture.
    pub(super) fn queue_exit_retry(
        &self,
        snapshot: &MissionEntities,
        task: &mut Task,
        run: &Run,
    ) -> bool {
        if run.state != RunState::Running
            || task.state != TaskState::Running
            || task.active_run_id.as_ref() != Some(&run.id)
            || !eligible_exit(snapshot, task, run)
        {
            return false;
        }
        let Some(deadline) = (self.wall_millis)()
            .checked_add(5_000)
            .and_then(|ms| U64String::new(ms).ok())
        else {
            return false;
        };
        task.state = TaskState::Blocked;
        task.blocked_code = Some(EXIT_WAIT.into());
        task.dispatch_after_unix_ms = Some(deadline);
        task.pending_binding_fingerprint =
            run.binding_snapshot.as_ref().map(Self::launch_fingerprint);
        true
    }

    pub(super) fn reconcile_transient_retry_snapshot(
        &self,
        snapshot: &MissionEntities,
    ) -> Result<bool, MissionRpcError> {
        if !matches!(
            snapshot.mission.state,
            MissionState::Running | MissionState::Pausing | MissionState::Paused
        ) {
            return Ok(false);
        }
        let mut mission = snapshot.mission.clone();
        let mut changes = Vec::new();
        let now = (self.wall_millis)();
        for task in &snapshot.tasks {
            let pending = task.state == TaskState::Blocked
                && matches!(task.blocked_code.as_deref(), Some(RETRY_WAIT | EXIT_WAIT));
            let exit_wait = pending && task.blocked_code.as_deref() == Some(EXIT_WAIT);
            if task.state != TaskState::Failed && !pending {
                continue;
            }
            // A terminal Run alone cannot release an unfinished/missing Exec.
            let Some(run) = failures::ended_failure(snapshot, task) else {
                continue;
            };
            let deadline = if exit_wait {
                task.dispatch_after_unix_ms
                    .as_ref()
                    .filter(|_| {
                        run.failure_code == Some(MissionErrorCode::ResultInvalid)
                            && eligible_exit(snapshot, task, run)
                    })
                    .map(|ms| ms.get())
            } else {
                term_core::mission::retry::retry_deadline(run)
            };
            let prepared = deadline.map(|_| self.prepare_task_retry(snapshot, task, None));
            let mut next = match prepared {
                Some(Ok(next)) => next,
                Some(Err(error))
                    if !matches!(
                        error.code,
                        MissionErrorCode::PolicyDenied
                            | MissionErrorCode::BudgetExceeded
                            | MissionErrorCode::ModelUnavailable
                    ) =>
                {
                    return Err(error)
                }
                _ if pending => {
                    let mut next = task.clone();
                    next.state = TaskState::Failed;
                    next.blocked_code = run.failure_code.map(|code| format!("{code:?}"));
                    next.dispatch_after_unix_ms = None;
                    next
                }
                _ => continue,
            };
            if let Some(deadline) = deadline.filter(|_| next.state == TaskState::Ready) {
                if !pending || now < deadline || mission.state != MissionState::Running {
                    next.state = TaskState::Blocked;
                    let reason = if exit_wait { EXIT_WAIT } else { RETRY_WAIT };
                    next.blocked_code = Some(reason.into());
                    next.dispatch_after_unix_ms =
                        Some(U64String::new(deadline).expect("validated retry deadline"));
                }
            }
            // Preparing a retry stamps updated_at; compare substantive state
            // first so an idle delay produces no event/revision churn.
            next.updated_at = task.updated_at.clone();
            if &next != task {
                next.updated_at = term_storage::time::now_iso8601();
                changes.extend(failures::obsolete_failure_decisions(
                    &mut mission,
                    &snapshot.decisions,
                    &task.id,
                ));
                changes.push(Entity::Task(Box::new(next)));
            }
        }
        if changes.is_empty() {
            return Ok(false);
        }
        self.commit_actor(mission, "engine.transient_retry", changes, vec![])?;
        Ok(true)
    }
}
