//! Confirmed failures get a bounded, evidenced retry or a Run-bound choice.
//! A failure never grants approval, widens a contract, or releases an unknown Run.
use std::collections::HashSet;

use term_contracts::mission::{types::*, MissionErrorCode, MissionRpcError};

use super::{
    execution::workspace_directory_collision,
    service::MissionService,
    workflow::{self, MissionEntities},
};

pub(super) const RETRY_FAILED_TASK: &str = "retry_failed_task";
pub(super) const STOP_FAILED_MISSION: &str = "stop_failed_mission";

/// Cancellation must have finished locally before retry or plan retirement.
/// A task flag alone is not termination evidence, and Unknown has its own flow.
pub(super) fn cancelled_task_is_settled(snapshot: &MissionEntities, task: &Task) -> bool {
    if task.state != TaskState::Cancelled
        || task.active_run_id.is_some()
        || snapshot
            .runs
            .iter()
            .any(|r| r.task_id == task.id && r.holds_execution_slot())
    {
        return false;
    }
    let latest = snapshot
        .runs
        .iter()
        .filter(|r| r.task_id == task.id)
        .max_by_key(|r| r.attempt);
    let Some(run) = latest else {
        return task.attempt_count == 0;
    };
    if run.attempt != task.attempt_count
        || run.state != RunState::Cancelled
        || run.ended_at.is_none()
    {
        return false;
    }
    if run.workspace_id.as_ref().is_some_and(|id| {
        !snapshot.workspaces.iter().any(|w| {
            &w.id == id
                && w.mission_id == snapshot.mission.id
                && w.owned_by_daemon
                && w.state == WorkspaceState::Retained
                && w.writer_run_id.is_none()
        })
    }) {
        return false;
    }
    let execs: Vec<_> = snapshot
        .execs
        .iter()
        .filter(|e| e.run_id == run.id)
        .collect();
    match run.exec_id.as_ref() {
        None => {
            execs.is_empty()
                && (run.dispatch_state == RunDispatchState::Unsent
                    || (matches!(task.kind, TaskKind::Verify)
                        || task.is_deterministic_integration())
                        && matches!(
                            run.retry_evidence,
                            Some(RetryEvidence::RequestNotSubmitted { .. })
                        ))
        }
        Some(id) => matches!(execs.as_slice(), [exec] if &exec.id == id
            && exec.mission_id == snapshot.mission.id && exec.state == ExecState::Exited
            && exec.ended_at.is_some()),
    }
}

pub(super) fn is_failure_decision(decision: &Decision) -> bool {
    decision.kind == DecisionKind::Recovery
        && decision.options.iter().any(|o| o.id == STOP_FAILED_MISSION)
}

fn latest_failure<'a>(snapshot: &'a MissionEntities, task: &Task) -> Option<&'a Run> {
    (task.state == TaskState::Failed
        || (task.is_internal_integration() && task.state == TaskState::Cancelled))
        .then(|| ended_failure(snapshot, task))
        .flatten()
        .filter(|run| {
            !task.is_internal_integration()
                || !snapshot.decisions.iter().any(|d| {
                    d.kind == DecisionKind::Conflict
                        && d.state == DecisionState::Open
                        && d.requesting_run_id.as_ref() == Some(&run.id)
                })
        })
}

pub(super) fn ended_failure<'a>(snapshot: &'a MissionEntities, task: &Task) -> Option<&'a Run> {
    if task.active_run_id.is_some()
        || snapshot
            .runs
            .iter()
            .any(|r| r.task_id == task.id && r.holds_execution_slot())
    {
        return None;
    }
    snapshot
        .runs
        .iter()
        .filter(|r| r.task_id == task.id)
        .max_by_key(|r| r.attempt)
        .filter(|r| {
            (r.state == RunState::Failed
                || (task.is_internal_integration() && r.state == RunState::Cancelled))
                && r.ended_at.is_some()
        })
        .filter(|r| {
            r.exec_id.as_ref().is_none_or(|id| {
                snapshot.execs.iter().any(|e| {
                    &e.id == id
                        && e.run_id == r.id
                        && e.mission_id == r.mission_id
                        && e.state == ExecState::Exited
                        && e.ended_at.is_some()
                })
            })
        })
}

pub(super) fn obsolete_failure_decisions(
    mission: &mut Mission,
    decisions: &[Decision],
    task_id: &Id,
) -> Vec<Entity> {
    decisions
        .iter()
        .filter(|d| {
            d.state == DecisionState::Open
                && is_failure_decision(d)
                && d.affected_task_ids.contains(task_id)
        })
        .map(|d| {
            let mut next = d.clone();
            next.state = DecisionState::Obsolete;
            mission.open_decision_count = mission.open_decision_count.saturating_sub(1);
            Entity::Decision(Box::new(next))
        })
        .collect()
}

impl MissionService {
    pub(super) fn retry_cancelled_task(
        &self,
        snapshot: &MissionEntities,
        task: &Task,
        selection: Option<(&Id, Option<u64>)>,
    ) -> Result<Task, MissionRpcError> {
        if !matches!(
            snapshot.mission.state,
            MissionState::Running | MissionState::Paused | MissionState::Pausing
        ) || !cancelled_task_is_settled(snapshot, task)
            || !super::engine::phase_allows(&snapshot.mission, task)
        {
            return Err(MissionRpcError::new(MissionErrorCode::InvalidState,
                "retry requires confirmed cancellation in the current phase; otherwise request a replacement plan"));
        }
        self.prepare_explicit_retry(snapshot, task, selection)
    }

    /// Reconcile before routing queued instructions and after terminal events.
    /// Durable projections also cover a crash between recording failure and
    /// creating its decision. Repeated passes make no no-op revisions.
    pub(super) fn reconcile_task_failures(
        &self,
        deferred_questions: &mut HashSet<Id>,
    ) -> Result<(), MissionRpcError> {
        let mut cursor = None;
        loop {
            let (missions, next) = self
                .storage
                .mission_list(cursor, 50, false)
                .map_err(Self::store_error)?;
            for mission in missions {
                let snapshot = workflow::load_entities(&self.storage, &mission.id)?;
                let result = self.reconcile_failure_snapshot(&snapshot, deferred_questions);
                if let Err(error) = result {
                    if error.code != MissionErrorCode::RevisionConflict {
                        return Err(error);
                    }
                }
            }
            if next.is_none() {
                break;
            }
            cursor = next;
        }
        Ok(())
    }

    // Older daemons parked work before dispatch. Restore only these local
    // holds and let normal dependency, approval, binding and cost checks run.
    fn release_legacy_holds(&self, snapshot: &MissionEntities) -> Result<bool, MissionRpcError> {
        let mut mission = snapshot.mission.clone();
        if !matches!(
            mission.state,
            MissionState::Running | MissionState::Pausing | MissionState::Paused
        ) {
            return Ok(false);
        }
        let mut released = HashSet::new();
        let mut changes = Vec::new();
        for task in &snapshot.tasks {
            if task.state != TaskState::Blocked
                || !matches!(
                    task.blocked_code.as_deref(),
                    Some(
                        "attempt_limit"
                            | "run_time_limit"
                            | "active_time_limit"
                            | "automatic_start_limit"
                    )
                )
                || task.active_run_id.is_some()
                || snapshot
                    .runs
                    .iter()
                    .any(|r| r.task_id == task.id && r.holds_execution_slot())
            {
                continue;
            }
            let mut next = task.clone();
            next.state = TaskState::Planned;
            next.blocked_code = None;
            next.dispatch_after_unix_ms = None;
            next.updated_at = term_storage::time::now_iso8601();
            released.insert(task.id.clone());
            changes.push(Entity::Task(Box::new(next)));
        }
        if changes.is_empty() {
            return Ok(false);
        }
        for decision in &snapshot.decisions {
            if decision.kind == DecisionKind::Budget
                && decision.state == DecisionState::Open
                && decision.blocking
                && decision.requesting_run_id.is_none()
                && matches!(decision.affected_task_ids.as_slice(), [id] if released.contains(id))
                && matches!(decision.options.as_slice(), [stop, adjust]
                    if stop.id == "stop_mission" && adjust.id == super::engine::ADJUST_LIMITS)
                && !super::costs::is_cost_decision(decision)
                && !super::pipeline::is_review_repair_decision(decision)
            {
                let mut obsolete = decision.clone();
                obsolete.state = DecisionState::Obsolete;
                mission.open_decision_count = mission.open_decision_count.saturating_sub(1);
                changes.push(Entity::Decision(Box::new(obsolete)));
            }
        }
        self.commit_actor(mission, "engine.release_legacy_holds", changes, vec![])?;
        Ok(true)
    }

    fn reconcile_failure_snapshot(
        &self,
        snapshot: &MissionEntities,
        deferred_questions: &mut HashSet<Id>,
    ) -> Result<(), MissionRpcError> {
        if self.release_legacy_holds(snapshot)?
            || self.delegate_conflict(snapshot)?
            || self.reconcile_lead_backup(snapshot)?
            || self.reconcile_transient_retry_snapshot(snapshot)?
        {
            return Ok(());
        }
        if self.reconcile_plan_repair_snapshot(snapshot)? {
            return Ok(());
        }
        if self.reconcile_required_failures(snapshot)? {
            return Ok(());
        }
        if self.reconcile_provider_blocks(snapshot)? {
            return Ok(());
        }
        let mut mission = snapshot.mission.clone();
        let actionable = matches!(
            mission.state,
            MissionState::Running | MissionState::Pausing | MissionState::Paused
        );
        let mut entities = Vec::new();
        let mut retained = HashSet::new();
        for decision in snapshot
            .decisions
            .iter()
            .filter(|d| d.state == DecisionState::Open && is_failure_decision(d))
        {
            let task = snapshot
                .tasks
                .iter()
                .find(|t| decision.affected_task_ids == [t.id.clone()]);
            let current = task.and_then(|t| latest_failure(snapshot, t));
            if actionable
                && !current
                    .is_some_and(|r| super::failure_repair::has_repair_owner(snapshot, &r.id))
                && current.is_some_and(|r| Some(&r.id) == decision.requesting_run_id.as_ref())
                && decision.plan_revision == mission.plan_revision
                && decision.candidate_id == mission.candidate_id
                && decision.options.iter().any(|o| o.id == RETRY_FAILED_TASK)
            {
                retained.insert(task.expect("current failure task").id.clone());
            } else {
                let mut obsolete = decision.clone();
                obsolete.state = DecisionState::Obsolete;
                mission.open_decision_count = mission.open_decision_count.saturating_sub(1);
                entities.push(Entity::Decision(Box::new(obsolete)));
            }
        }
        if actionable {
            for task in &snapshot.tasks {
                let Some(run) = latest_failure(snapshot, task) else {
                    continue;
                };
                // A completed deterministic verification already drives the
                // bounded repair-plan path. Preparation/runner errors do not.
                if retained.contains(&task.id)
                    || deferred_questions.contains(&run.id)
                    || super::failure_repair::has_repair_owner(snapshot, &run.id)
                    || (task.kind == TaskKind::Verify
                        && snapshot.verifications.iter().any(|v| v.run_id == run.id))
                {
                    continue;
                }
                let guidance = if run.result_ref.is_some() {
                    "Review the retained result before retrying."
                } else {
                    "No result was saved. Check the failure code before retrying."
                };
                let question = match workflow::store_artifact(
                    &self.artifacts,
                    &mission.id,
                    "text/plain",
                    format!("Task '{}' failed ({:?}). The previous execution has ended. {guidance} A retry creates a new Run and does not replay unknown messages. Independent tasks can continue.", task.title, run.failure_code).as_bytes(),
                ) {
                    Ok(reference) => reference,
                    Err(error) if error.code == MissionErrorCode::StorageUnavailable => {
                        // This nonblocking choice can wait. Keep propagating
                        // dependency failures and servicing live runs and cancels.
                        deferred_questions.insert(run.id.clone());
                        tracing::warn!(run_id = %run.id, "recovery question storage deferred");
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                let options = vec![
                    DecisionOption {
                        id: RETRY_FAILED_TASK.into(),
                        label: "Retry after fixing the cause".into(),
                    },
                    DecisionOption {
                        id: STOP_FAILED_MISSION.into(),
                        label: "End mission as failed".into(),
                    },
                ];
                let (_, decision) = super::engine::new_decision(
                    &mission,
                    DecisionKind::Recovery,
                    question,
                    options,
                    vec![task.id.clone()],
                    false,
                    Some(run.id.clone()),
                );
                mission.open_decision_count += 1;
                entities.push(Entity::Decision(Box::new(decision)));
            }
            // Explain dependency failure transitively without stopping
            // unrelated ready tasks or overwriting another blocking reason.
            let mut failed: HashSet<_> = snapshot
                .tasks
                .iter()
                .filter(|t| {
                    matches!(
                        t.state,
                        TaskState::Failed | TaskState::Cancelled | TaskState::Superseded
                    )
                })
                .map(|t| t.id.clone())
                .collect();
            loop {
                let before = failed.len();
                for task in &snapshot.tasks {
                    if task.active_run_id.is_none()
                        && matches!(
                            task.state,
                            TaskState::Planned | TaskState::Ready | TaskState::Blocked
                        )
                        && task.depends_on.iter().any(|id| failed.contains(id))
                    {
                        failed.insert(task.id.clone());
                    }
                }
                if before == failed.len() {
                    break;
                }
            }
            for task in &snapshot.tasks {
                if failed.contains(&task.id)
                    && task.active_run_id.is_none()
                    && (matches!(task.state, TaskState::Planned | TaskState::Ready)
                        || (task.state == TaskState::Blocked
                            && matches!(
                                task.blocked_code.as_deref(),
                                None | Some("awaiting_dependency")
                            )))
                {
                    let mut next = task.clone();
                    next.state = TaskState::Blocked;
                    next.blocked_code = Some("dependency_failed".into());
                    next.updated_at = term_storage::time::now_iso8601();
                    entities.push(Entity::Task(Box::new(next)));
                } else if task.state == TaskState::Blocked
                    && task.blocked_code.as_deref() == Some("dependency_failed")
                    && task.active_run_id.is_none()
                    && !failed.contains(&task.id)
                {
                    // A retry may be running or waiting for an answer. Clear only the
                    // derived failure. The scheduler still requires every dependency.
                    let mut next = task.clone();
                    next.state = TaskState::Planned;
                    next.blocked_code = None;
                    next.updated_at = term_storage::time::now_iso8601();
                    entities.push(Entity::Task(Box::new(next)));
                }
            }
        }
        if !entities.is_empty() {
            self.commit_actor(mission, "engine.task_failure_decision", entities, vec![])?;
        }
        Ok(())
    }

    pub(super) fn failure_decision_task<'a>(
        &self,
        snapshot: &'a MissionEntities,
        decision: &Decision,
    ) -> Result<&'a Task, MissionRpcError> {
        snapshot
            .tasks
            .iter()
            .find(|t| {
                decision.affected_task_ids == [t.id.clone()]
                    && latest_failure(snapshot, t)
                        .is_some_and(|r| Some(&r.id) == decision.requesting_run_id.as_ref())
            })
            .ok_or_else(|| {
                MissionRpcError::new(
                    MissionErrorCode::StaleDecision,
                    "the task no longer has this confirmed failed run",
                )
            })
    }

    pub(super) fn retry_failed_task(
        &self,
        snapshot: &MissionEntities,
        task: &Task,
        selection: Option<(&Id, Option<u64>)>,
    ) -> Result<Task, MissionRpcError> {
        if task.state == TaskState::Cancelled {
            return self.retry_cancelled_task(snapshot, task, selection);
        }
        if !matches!(
            snapshot.mission.state,
            MissionState::Running | MissionState::Paused | MissionState::Pausing
        ) {
            return Err(MissionRpcError::new(
                MissionErrorCode::InvalidState,
                "mission cannot retry tasks in its current state",
            ));
        }
        if latest_failure(snapshot, task).is_none() {
            return Err(MissionRpcError::new(
                MissionErrorCode::InvalidState,
                "retry requires a confirmed failed run and no owned execution",
            ));
        }
        if latest_failure(snapshot, task)
            .is_some_and(|r| super::failure_repair::has_repair_owner(snapshot, &r.id))
        {
            return Err(MissionRpcError::new(
                MissionErrorCode::InvalidState,
                "the Lead repair plan owns recovery; resolve or cancel that plan before retrying this task",
            ));
        }
        self.prepare_explicit_retry(snapshot, task, selection)
    }

    pub(super) fn prepare_explicit_retry(
        &self,
        snapshot: &MissionEntities,
        task: &Task,
        selection: Option<(&Id, Option<u64>)>,
    ) -> Result<Task, MissionRpcError> {
        // A model change cannot fix a file occupying the mission's workspace
        // directory. Check the current path before queuing another attempt.
        // The path may have changed since an unrelated CLI failure. Verification
        // and integration have their own workspace preparation paths.
        let needs_worktree = !matches!(task.kind, TaskKind::Verify | TaskKind::Integrate);
        if (needs_worktree || task.blocked_code.as_deref() == Some("workspace_directory_collision"))
            && workspace_directory_collision(&self.artifacts.workspaces_dir(&snapshot.mission.id))
        {
            return Err(Self::with_reason(
                MissionRpcError::new(
                    MissionErrorCode::InvalidState,
                    "a file occupies the workspaces directory",
                ),
                "workspace_directory_collision",
            ));
        }
        self.check_repository_preconditions(snapshot, task, needs_worktree)?;
        self.prepare_task_retry(snapshot, task, selection)
    }

    pub(super) fn check_repository_preconditions(
        &self,
        snapshot: &MissionEntities,
        task: &Task,
        check_worktrees: bool,
    ) -> Result<(), MissionRpcError> {
        let retry_worktree = check_worktrees
            || matches!(
                task.blocked_code.as_deref(),
                Some("git_worktree_creation_failed" | "git_worktrees_directory_collision")
            );
        if task.kind != TaskKind::Plan && !retry_worktree {
            return Ok(());
        }
        let repo = std::path::Path::new(&snapshot.mission.repository_path);
        let identity = crate::workspace::repository_identity(repo).ok();
        if task.kind == TaskKind::Plan {
            // A redirected .git can still resolve the pinned commit. Check the
            // original registration without registering a replacement on retry.
            let repositories = self
                .storage
                .mission_configs("repository")
                .map_err(Self::store_error)?;
            let original = identity.as_ref().is_some_and(|identity| {
                let Some(common) = identity.common_dir.to_str() else {
                    return false;
                };
                identity.canonical_path == repo
                    && repositories.iter().any(|entry| {
                        entry["id"].as_str() == Some(snapshot.mission.repository_id.as_str())
                            && entry["common_dir"].as_str() == Some(common)
                            && entry["object_format"] == identity.object_format
                    })
            });
            if !original
                || crate::workspace::git::commit_tree_oid(repo, &snapshot.mission.base_oid).is_err()
            {
                return Err(Self::with_reason(
                    MissionRpcError::new(
                        MissionErrorCode::InvalidState,
                        "cannot confirm the original planning repository or its pinned commit",
                    ),
                    "planning_base_unavailable",
                ));
            }
        }
        // Linked checkouts can share a Git directory outside the checkout.
        // A missing worktrees directory is normal: Git creates it on demand.
        if retry_worktree
            && identity.is_some_and(|repo| {
                workspace_directory_collision(&repo.common_dir.join("worktrees"))
            })
        {
            return Err(Self::with_reason(
                MissionRpcError::new(
                    MissionErrorCode::InvalidState,
                    "Git cannot create its worktrees directory",
                ),
                "git_worktrees_directory_collision",
            ));
        }
        Ok(())
    }

    /// Caller must first validate the exact failed Run or its termination proof.
    pub(super) fn prepare_task_retry(
        &self,
        snapshot: &MissionEntities,
        task: &Task,
        selection: Option<(&Id, Option<u64>)>,
    ) -> Result<Task, MissionRpcError> {
        let mut next = task.clone();
        // A rejected continuation returns to the integrator for inspection;
        // repeating the same invalid helper input cannot resolve the files.
        // One that never launched was not rejected: it runs again as it is.
        let runs = snapshot.runs.iter().filter(|r| r.task_id == task.id);
        let unsent = runs.max_by_key(|r| r.attempt).is_some_and(|r| {
            matches!(
                r.retry_evidence,
                Some(RetryEvidence::RequestNotSubmitted { .. })
            )
        });
        let integration = next.integration.as_mut().filter(|_| !unsent);
        if let Some(IntegrationTask { step, .. }) = integration {
            if let IntegrationStep::Continuing {
                conflict_run_id, ..
            } = step
            {
                *step = IntegrationStep::Resolving {
                    conflict_run_id: conflict_run_id.clone(),
                };
            }
        }
        // Rechecking an automatic wait does not confirm edits to a shared binding.
        // Keep the queued target (including an explicit reassignment) for dispatch.
        if task.state != TaskState::Blocked
            || !matches!(
                task.blocked_code.as_deref(),
                Some(
                    super::transient_retry::RETRY_WAIT
                        | super::transient_retry::EXIT_WAIT
                        | super::plan_repair::REPAIR_WAIT
                )
            )
        {
            next.pending_binding_fingerprint = None;
        }
        if let Some((binding, expected_revision)) = selection {
            let target = self.validate_task_binding(&snapshot.mission, &next, binding)?;
            next.pending_binding_fingerprint = Some(Self::checked_launch_fingerprint(
                &target,
                expected_revision,
            )?);
            next.binding_id = Some(binding.clone());
        } else if let Some(binding) = next.execution_binding_id() {
            let target = self.validate_task_binding(&snapshot.mission, &next, binding)?;
            next.pending_binding_fingerprint
                .get_or_insert_with(|| Self::launch_fingerprint(&target));
        } else if next.kind != TaskKind::Verify && !next.is_deterministic_integration() {
            return Err(MissionRpcError::new(
                MissionErrorCode::ModelUnavailable,
                "select a binding before retrying",
            ));
        }
        next.state = TaskState::Ready;
        next.active_run_id = None;
        next.blocked_code = None;
        next.dispatch_after_unix_ms = None;
        next.updated_at = term_storage::time::now_iso8601();
        Ok(next)
    }

    // Check the exact document being pinned, without a second catalog read.
    pub(super) fn checked_launch_fingerprint(
        binding: &Binding,
        expected_revision: Option<u64>,
    ) -> Result<String, MissionRpcError> {
        if expected_revision.is_some_and(|expected| expected != binding.revision.get()) {
            return Err(Self::with_reason(
                MissionRpcError::new(
                    MissionErrorCode::ModelUnavailable,
                    "the selected connection changed; refresh the model list",
                ),
                "binding_revision_changed",
            ));
        }
        Ok(Self::launch_fingerprint(binding))
    }

    // Admission rechecks capabilities and resource limits separately. Probe and
    // run counters can advance the revision without changing the launch target.
    pub(super) fn launch_fingerprint(binding: &Binding) -> String {
        Self::fingerprint(
            "mission.launch_target.v1",
            &serde_json::json!([
                binding.id,
                binding.runtime,
                binding.program,
                binding.provider_id,
                binding.model_id,
                binding.effort,
                binding.auth_route,
                binding.credential_ref,
                binding.endpoint_ref,
            ]),
        )
    }

    pub(super) fn queued_binding_changed(task: &Task, binding: &Binding) -> bool {
        task.pending_binding_fingerprint
            .as_ref()
            .is_some_and(|expected| *expected != Self::launch_fingerprint(binding))
    }

    pub(super) fn validate_task_binding(
        &self,
        mission: &Mission,
        task: &Task,
        id: &Id,
    ) -> Result<Binding, MissionRpcError> {
        if task.kind == TaskKind::Verify
            || (task.is_deterministic_integration() && task.integration.is_none())
            || !mission.policy.allowed_binding_ids.contains(id)
        {
            return Err(MissionRpcError::new(
                MissionErrorCode::PolicyDenied,
                "binding is outside this task's policy",
            ));
        }
        let bindings: Vec<Binding> = self
            .storage
            .mission_bindings()
            .map_err(Self::store_error)?
            .iter()
            .map(|value| self.observed_binding(value))
            .collect::<Result<_, _>>()?;
        let binding = bindings
            .into_iter()
            .find(|b| &b.id == id && b.enabled)
            .ok_or_else(|| {
                MissionRpcError::new(
                    MissionErrorCode::ModelUnavailable,
                    "select an enabled, configured binding",
                )
            })?;
        self.require_assignment_support(&binding, task.kind)?;
        Ok(binding)
    }
}
