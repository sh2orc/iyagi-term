//! Provider reset holds are durable and task-scoped, without consuming attempts.
//! Unstarted work of a pooled role also moves here to a CLI with a free seat.
use super::{engine::phase_allows, planning::installed, service::MissionService, workflow};
use std::collections::HashMap;
use term_contracts::{
    ids::U64String,
    mission::{rpc::BindingUsage, types::*, MissionErrorCode, MissionRpcError},
};
use term_core::mission::{
    budget::cost_admission,
    rate_limits::reset_deadline,
    scheduler::{task_is_ready, CapLimits},
};

pub(super) const RATE_LIMITED: &str = "provider_rate_limited";

// Only move unstarted work from the assigned team. A later manual
// reassignment, a live run or a decision must never be overwritten here.
fn movable<'a>(
    mission: &'a Mission,
    task: &Task,
    bindings: &'a HashMap<Id, Binding>,
) -> Option<(&'a Binding, &'a RoleBinding)> {
    if mission.state != MissionState::Running
        || mission.open_decision_count != 0
        || task.attempt_count != 0
        || task.pending_binding_fingerprint.is_some()
        || task.active_run_id.is_some()
        || task.kind == TaskKind::Verify
    {
        return None;
    }
    let role = task.role?;
    let primary = bindings.get(task.execution_binding_id()?)?;
    if !primary.enabled
        || !mission.policy.allowed_roles.contains(&role)
        || !matches!(
            primary.auth_route,
            AuthRoute::Subscription | AuthRoute::Local
        )
    {
        return None;
    }
    let team = mission
        .role_bindings
        .iter()
        .find(|entry| entry.role == role && entry.members().any(|id| id == &primary.id))?;
    Some((primary, team))
}

pub(super) fn can_take_over(
    candidate: &Binding,
    primary: &Binding,
    mission: &Mission,
    task: &Task,
    runs: &[Run],
    now: u64,
) -> bool {
    candidate.enabled
        && candidate.auth_route == primary.auth_route
        && mission.policy.allowed_binding_ids.contains(&candidate.id)
        && reset_deadline(candidate, runs, now).is_none()
        && MissionService::missing_launch_support(candidate, task.kind).is_none()
}

fn rate_limit_fallback<'a>(
    mission: &'a Mission,
    task: &Task,
    bindings: &'a HashMap<Id, Binding>,
    runs: &[Run],
    now: u64,
) -> Option<&'a Binding> {
    let (primary, team) = movable(mission, task, bindings)?;
    let usable = |id: &Id| {
        bindings
            .get(id)
            .filter(|candidate| can_take_over(candidate, primary, mission, task, runs, now))
    };
    // The rest of the pool takes over first. The task order spreads the work
    // instead of handing every waiting task to the same CLI.
    let peers: Vec<_> = team.members().filter_map(usable).collect();
    if !peers.is_empty() {
        return Some(peers[task.ordinal as usize % peers.len()]);
    }
    team.fallback_binding_ids.iter().find_map(usable)
}

/// Give ready work whose CLI has no free seat to another CLI of the same pool
/// that has one. `seats` counts the taken seats per connection over every
/// mission. A ready task keeps a seat on its own CLI first, so a second pass
/// moves nothing back.
// shortcut: a task that waits for a file another run is writing still keeps a
// seat here, pass the writer check in once that leaves a CLI idle.
fn level_pool(
    snapshot: &workflow::MissionEntities,
    seats: &mut HashMap<Id, usize>,
    bindings: &HashMap<Id, Binding>,
    runs: &[Run],
    now: u64,
) -> Vec<Entity> {
    let mission = &snapshot.mission;
    if mission.state != MissionState::Running || mission.open_decision_count != 0 {
        return vec![];
    }
    let max = CapLimits::default().per_binding_runs;
    let taken = |seats: &HashMap<Id, usize>, id: &Id| seats.get(id).copied().unwrap_or(0);
    let states = snapshot
        .tasks
        .iter()
        .map(|task| (task.id.clone(), task.state))
        .collect();
    let mut ready: Vec<&Task> = snapshot
        .tasks
        .iter()
        .filter(|task| phase_allows(mission, task) && task_is_ready(task, &states, &[]))
        .collect();
    ready.sort_by_key(|task| task.ordinal);
    ready.retain(|task| match task.execution_binding_id() {
        Some(id) if taken(seats, id) < max => {
            *seats.entry(id.clone()).or_default() += 1;
            false
        }
        own => own.is_some(),
    });
    let mut moved = vec![];
    for task in ready {
        let Some((own, team)) = movable(mission, task, bindings) else {
            continue;
        };
        let free = team
            .members()
            .filter(|id| taken(seats, id) < max)
            .filter_map(|id| bindings.get(id))
            .filter(|peer| {
                can_take_over(peer, own, mission, task, runs, now)
                    && installed(peer)
                    && cost_admission(&mission.policy, &snapshot.runs, Some(peer)).is_ok()
            })
            .min_by_key(|peer| taken(seats, &peer.id));
        if let Some(peer) = free {
            *seats.entry(peer.id.clone()).or_default() += 1;
            let mut next = task.clone();
            next.binding_id = Some(peer.id.clone());
            next.updated_at = term_storage::time::now_iso8601();
            moved.push(Entity::Task(Box::new(next)));
        }
    }
    moved
}

impl MissionService {
    pub(super) fn rate_limit_deadline(
        &self,
        binding: &Binding,
    ) -> Result<Option<u64>, MissionRpcError> {
        let now = (self.wall_millis)();
        let runs = self
            .storage
            .mission_rate_limit_runs(now)
            .map_err(Self::store_error)?;
        Ok(reset_deadline(binding, &runs, now))
    }

    /// Seats and resets of each connection as the dispatch checks see them.
    pub(super) fn binding_usage(
        &self,
        bindings: &[Binding],
    ) -> Result<Vec<BindingUsage>, MissionRpcError> {
        let now = (self.wall_millis)();
        let limits = self
            .storage
            .mission_rate_limit_runs(now)
            .map_err(Self::store_error)?;
        let mut seats: HashMap<Option<Id>, u32> = HashMap::new();
        for run in self
            .storage
            .read_mission(term_storage::mission::queries::seat_runs)
            .map_err(Self::store_error)?
        {
            if run.holds_execution_slot() {
                *seats.entry(run.binding_snapshot.map(|b| b.id)).or_default() += 1;
            }
        }
        let mut usage: Vec<_> = bindings
            .iter()
            .map(|binding| BindingUsage {
                binding_id: Some(binding.id.clone()),
                held_runs: seats.remove(&Some(binding.id.clone())).unwrap_or(0),
                rate_limited_until_unix_ms: reset_deadline(binding, &limits, now)
                    .map(|until| U64String::new(until).expect("validated reset")),
            })
            .collect();
        if let Some(held_runs) = seats.remove(&None) {
            usage.push(BindingUsage {
                binding_id: None,
                held_runs,
                rate_limited_until_unix_ms: None,
            });
        }
        Ok(usage)
    }

    pub(super) fn hold_for_rate_limit(
        &self,
        snapshot: &workflow::MissionEntities,
        task: &Task,
        until: u64,
    ) -> Result<(), MissionRpcError> {
        let mut task = task.clone();
        task.state = TaskState::Blocked;
        task.blocked_code = Some(RATE_LIMITED.into());
        task.dispatch_after_unix_ms = Some(U64String::new(until).expect("validated reset"));
        task.updated_at = term_storage::time::now_iso8601();
        self.commit_actor(
            snapshot.mission.clone(),
            "engine.rate_limit_hold",
            vec![Entity::Task(Box::new(task))],
            vec![],
        )
    }

    // Called under the dispatch guard. A provider observation and a new Run
    // reservation cannot commit on opposite sides of a stale admission check.
    pub(super) fn reconcile_rate_limits(&self) -> Result<(), MissionRpcError> {
        let now = (self.wall_millis)();
        let runs = self
            .storage
            .mission_rate_limit_runs(now)
            .map_err(Self::store_error)?;
        let bindings: HashMap<Id, Binding> = self
            .storage
            .mission_bindings()
            .map_err(Self::store_error)?
            .iter()
            .map(|value| self.observed_binding(value))
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .map(|b| (b.id.clone(), b))
            .collect();
        let mut snapshots = vec![];
        let mut cursor = None;
        loop {
            let (missions, next) = self
                .storage
                .mission_list(cursor, 50, false)
                .map_err(Self::store_error)?;
            for mission in missions {
                if !matches!(
                    mission.state,
                    MissionState::Running
                        | MissionState::Paused
                        | MissionState::Pausing
                        | MissionState::Stopping
                ) {
                    continue;
                }
                let snapshot = workflow::load_entities(&self.storage, &mission.id)?;
                if !matches!(
                    snapshot.mission.state,
                    MissionState::Running | MissionState::Paused | MissionState::Pausing
                ) {
                    // Its runs still hold seats until they end.
                    snapshots.push(snapshot);
                    continue;
                }
                let mut upserts = vec![];
                for task in &snapshot.tasks {
                    let held = task.state == TaskState::Blocked
                        && task.blocked_code.as_deref() == Some(RATE_LIMITED);
                    if task.active_run_id.is_some() || !(held || task.state == TaskState::Ready) {
                        continue;
                    }
                    let limited = task
                        .execution_binding_id()
                        .and_then(|id| bindings.get(id))
                        .and_then(|b| reset_deadline(b, &runs, now).map(|until| (b, until)));
                    let mut next = task.clone();
                    match limited {
                        // An Effort edit can change the launch without changing
                        // the account's reset time. Waiting cannot resolve it.
                        Some((binding, _)) if Self::queued_binding_changed(task, binding) => {
                            next.state = TaskState::Blocked;
                            next.blocked_code = Some("binding_changed".into());
                            next.dispatch_after_unix_ms = None;
                        }
                        Some((_, until)) => {
                            if let Some(candidate) =
                                rate_limit_fallback(&snapshot.mission, task, &bindings, &runs, now)
                            {
                                // The scheduler still enforces cost, independence and dispatch limits.
                                next.binding_id = Some(candidate.id.clone());
                                next.state = TaskState::Ready;
                                next.blocked_code = None;
                                next.dispatch_after_unix_ms = None;
                            } else {
                                next.state = TaskState::Blocked;
                                next.blocked_code = Some(RATE_LIMITED.into());
                                next.dispatch_after_unix_ms =
                                    Some(U64String::new(until).expect("validated reset"));
                            }
                        }
                        None if held => {
                            next.state = TaskState::Ready;
                            next.blocked_code = None;
                            next.dispatch_after_unix_ms = None;
                        }
                        None => continue,
                    }
                    if &next != task {
                        next.updated_at = term_storage::time::now_iso8601();
                        upserts.push(Entity::Task(Box::new(next)));
                    }
                }
                if upserts.is_empty() {
                    snapshots.push(snapshot);
                    continue;
                }
                self.move_tasks(&snapshot.mission, "engine.rate_limit_reconcile", upserts)?;
                snapshots.push(workflow::load_entities(&self.storage, &mission.id)?);
            }
            if next.is_none() {
                break;
            }
            cursor = next;
        }
        let shared = |mission: &Mission| {
            mission.state == MissionState::Running
                && mission
                    .role_bindings
                    .iter()
                    .any(|r| r.members().count() > 1)
        };
        if !snapshots.iter().any(|snapshot| shared(&snapshot.mission)) {
            return Ok(());
        }
        let mut seats = HashMap::new();
        for run in snapshots.iter().flat_map(|snapshot| &snapshot.runs) {
            if let Some(binding) = run.binding_snapshot.as_ref() {
                if run.holds_execution_slot() {
                    *seats.entry(binding.id.clone()).or_default() += 1;
                }
            }
        }
        for snapshot in &snapshots {
            let moved = level_pool(snapshot, &mut seats, &bindings, &runs, now);
            if !moved.is_empty() {
                self.move_tasks(&snapshot.mission, "engine.pool_level", moved)?;
            }
        }
        Ok(())
    }

    /// A user mutation that won the race stays. The next pass reads it again.
    fn move_tasks(
        &self,
        mission: &Mission,
        method: &str,
        tasks: Vec<Entity>,
    ) -> Result<(), MissionRpcError> {
        match self.commit_actor(mission.clone(), method, tasks, vec![]) {
            Err(error) if error.code != MissionErrorCode::RevisionConflict => Err(error),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn queued_work_never_moves_to_a_cli_that_cannot_run_it() {
        let connection = |runtime, program: &str| Binding {
            id: Id::generate(),
            runtime,
            program: program.into(),
            auth_route: AuthRoute::Local,
            ..crate::agent_runtime::fake::fake_binding()
        };
        let full = connection(RuntimeKind::Fake, "/fixture");
        let gone = connection(RuntimeKind::Codex, "/nonexistent/codex");
        let free = connection(RuntimeKind::Fake, "/fixture");
        let goal = json!({"id": Id::generate(), "sha256": "a".repeat(64), "bytes": "1", "media_type": "text/plain"});
        let mission: Mission = serde_json::from_value(json!({
            "id": Id::generate(), "revision": "1", "state": "running", "phase": "implementing", "title": "pool",
            "repository_path": "/fixture", "repository_id": Id::generate(), "base_oid": "a".repeat(40), "goal_ref": goal,
            "requirements": [], "policy": {
                "max_parallel_runs": 8, "max_attempts_per_task": 3, "max_repair_cycles": 3,
                "max_automatic_starts": 64, "active_time_limit_ms": "14400000", "run_time_limit_ms": "2700000",
                "max_cost_usd_micros": null, "unknown_cost": "allow_with_notice", "allow_network": false,
                "allow_automatic_plan_apply": true, "allow_recovery_of_unsent": true,
                "allowed_binding_ids": [full.id, gone.id, free.id], "allowed_roles": ["builder"],
                "allowed_verification_ids": [], "require_independent_review": true, "require_enforced_verification": false
            }, "role_bindings": [{"role": "builder", "primary_binding_id": full.id, "fallback_binding_ids": [],
                "pool_binding_ids": [gone.id, free.id]}],
            "plan_revision": 1, "candidate_id": null, "open_decision_count": 0, "active_time_ms": "0",
            "automatic_start_count": 0, "created_at": "2026-09-15T00:00:00Z", "updated_at": "2026-09-15T00:00:00Z",
            "archived_at": null, "accepted_at": null, "failure_code": null
        }))
        .unwrap();
        let task: Task = serde_json::from_value(json!({
            "id": Id::generate(), "mission_id": mission.id, "title": "writer", "kind": "implement", "role": "builder",
            "state": "planned", "required": true, "parent_task_id": null, "depends_on": [],
            "contract": {"objective_ref": goal, "requirement_ids": [], "input_artifact_ids": [], "allowed_paths": ["src/"],
                "expected_outputs": ["patch"], "verification_ids": [], "specialty": null},
            "binding_id": full.id, "active_run_id": null, "ordinal": 0, "attempt_count": 0, "repair_cycle": 0,
            "replacement_of": null, "blocked_code": null, "workspace_id": null,
            "created_at": "2026-09-15T00:00:00Z", "updated_at": "2026-09-15T00:00:00Z"
        }))
        .unwrap();
        let mut snapshot = workflow::MissionEntities {
            mission,
            tasks: vec![task],
            runs: vec![],
            execs: vec![],
            workspaces: vec![],
            decisions: vec![],
            candidates: vec![],
            verifications: vec![],
            findings: vec![],
            messages: vec![],
        };
        let (own, target) = (full.id.clone(), free.id.clone());
        let bindings = [full, gone, free].map(|b| (b.id.clone(), b)).into();
        let moved = |snapshot: &workflow::MissionEntities| -> Vec<Id> {
            let mut seats = HashMap::from([(own.clone(), 2)]);
            level_pool(snapshot, &mut seats, &bindings, &[], 0)
                .into_iter()
                .map(|entity| match entity {
                    Entity::Task(task) => task.binding_id.unwrap(),
                    _ => unreachable!("only tasks move"),
                })
                .collect()
        };
        assert_eq!(moved(&snapshot), [target]);
        // Waiting beats a block: this mission refuses runs of unknown cost.
        snapshot.mission.policy.unknown_cost = UnknownCostPolicy::Block;
        assert!(moved(&snapshot).is_empty());
    }
}
