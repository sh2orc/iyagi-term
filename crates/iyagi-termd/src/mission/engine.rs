//! Mission engine dispatch (ticket O11): bridges the pure core decisions to
//! storage transactions. Runs on the daemon's mission tick: materialize
//! running missions, compute readiness, apply the scheduler's choices as
//! prepared Run + outbox rows in one transaction per dispatch, and apply
//! adapter terminal outcomes back onto tasks. Messages and decisions (O12)
//! share the same transaction discipline.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde_json::json;
use sha2::{Digest, Sha256};
use term_contracts::ids::U64String;
use term_contracts::launch::{Enforcement, LaunchPolicy};
use term_contracts::mission::error::{MissionErrorCode, MissionErrorDetails, MissionRpcError};
use term_contracts::mission::types::{
    Binding, Decision, DecisionKind, DecisionOption, DecisionState, Entity, Id, Message,
    MessageDelivery, MessageRole, Mission, MissionEventType, Run, RunDispatchState, RunState, Task,
    TaskState,
};
use term_contracts::snapshot::QueueReason;
use term_core::mission::scheduler::{self, CapLimits, DispatchOutcome, MissionSlice, SkipReason};
use term_core::{
    reservation::{DispatchPolicy, Offer, ResourceLease, ResourceWaiter, SloViolation},
    AdmissionRequest,
};
use term_storage::mission::types::OutboxOperation;
use term_storage::mission::types::{ApplyMissionTransition, ApplyMode, OutboxIntent};

use super::service::MissionService;

/// Budget-decision option that only routes the UI to the policy editor.
/// Answering it would change nothing, so decision.answer rejects it.
pub(super) const ADJUST_LIMITS: &str = "adjust_limits";

/// `(free, floor)` bytes of the disk under the workspaces; see [`HostAdmission::with_disk`].
type DiskProbe = Box<dyn Fn() -> Option<(u64, u64)> + Send + Sync>;

/// Pending leases move to the execution ledger after durable dispatch.
/// Only tasks still waiting for resources keep a place in the shared queue.
pub struct HostAdmission {
    pub(super) supervisor: Arc<crate::exec::ExecSupervisor>,
    disk: Option<DiskProbe>,
    waiting: Option<WaitReason>,
    waiters: HashMap<(Id, Id), ResourceWaiter>,
    pub(super) deferred_runs: HashSet<Id>,
}

impl HostAdmission {
    pub fn new(supervisor: Arc<crate::exec::ExecSupervisor>) -> Self {
        Self {
            supervisor,
            disk: None,
            waiting: None,
            waiters: HashMap::new(),
            deferred_runs: HashSet::new(),
        }
    }

    /// Also hold dispatch while `probe` reports the disk under the workspaces
    /// below its floor as `(free, floor)` bytes. A worktree that cannot be
    /// written fails its Run in preparation, which spends the attempt and asks
    /// the user. `None` (room, or no reading) admits.
    pub fn with_disk(
        mut self,
        probe: impl Fn() -> Option<(u64, u64)> + Send + Sync + 'static,
    ) -> Self {
        self.disk = Some(Box::new(probe));
        self
    }

    /// Why the last pass left ready work undispatched, when the host was the reason.
    pub fn waiting(&self) -> Option<WaitReason> {
        self.waiting
    }
}

/// Why dispatch held a launch: the exec ledger's verdict, or the workspace
/// disk below the daemon's floor, which no `QueueReason` names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitReason {
    Exec(QueueReason),
    Slo(SloViolation),
    Disk { free_bytes: u64 },
}

/// The first launch a dispatch pass held off the host, with the numbers the
/// queue wording needs (04-ui §7). A host wait is no mission event, so
/// `host.info` carries it as `mission_wait_v1`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostWait {
    pub reason: WaitReason,
    /// Launches the verdict counted: reserved execs plus committed, unspawned Runs.
    pub active: usize,
    /// The held launch's reservation; for a disk wait, the floor.
    pub need_bytes: u64,
}

impl HostWait {
    pub fn wire(&self) -> serde_json::Value {
        let mut wire = json!({"active": self.active, "need_bytes": self.need_bytes.to_string()});
        match self.reason {
            WaitReason::Exec(reason) => wire["reason"] = json!(reason),
            WaitReason::Slo(reason) => {
                wire["reason"] = json!(match reason {
                    SloViolation::Cost => "WAIT_SLO_COST",
                    SloViolation::Throughput => "WAIT_SLO_THROUGHPUT",
                    SloViolation::Quality => "WAIT_SLO_QUALITY",
                    SloViolation::Memory => "WAIT_SLO_MEMORY",
                })
            }
            WaitReason::Disk { free_bytes } => {
                wire["reason"] = json!("WAIT_DISK_HEADROOM");
                wire["free_bytes"] = json!(free_bytes.to_string());
            }
        }
        wire
    }
}

struct HostGate {
    supervisor: Arc<crate::exec::ExecSupervisor>,
    previous: HashMap<(Id, Id), ResourceWaiter>,
    waiting: HashMap<(Id, Id), ResourceWaiter>,
    disk_short: Option<(u64, u64)>,
    held: Option<HostWait>,
}

impl HostGate {
    // An impossible request still reaches the existing
    // visible failure path at spawn, where no lease can be granted either.
    fn acquire(
        &mut self,
        mission: &Id,
        task: &Id,
        request: AdmissionRequest,
        max_duration_ms: Option<u64>,
    ) -> Result<Option<ResourceLease>, ()> {
        let resources = self.supervisor.ledger().resources();
        let (reason, need_bytes) = match self.disk_short {
            Some((free_bytes, floor)) => (WaitReason::Disk { free_bytes }, floor),
            None => {
                let key = (mission.clone(), task.clone());
                let mut waiter = self
                    .previous
                    .remove(&key)
                    .unwrap_or_else(|| resources.waiter());
                waiter.set_options(term_core::reservation::ReservationOptions {
                    max_duration: max_duration_ms.map(std::time::Duration::from_millis),
                    ..Default::default()
                });
                match waiter.acquire(request, || self.supervisor.current_host()) {
                    Ok(lease) => return Ok(Some(lease)),
                    Err(QueueReason::ResourceUnschedulable) => return Ok(None),
                    Err(reason) => {
                        self.waiting.insert(key, waiter);
                        (WaitReason::Exec(reason), request.reservation_bytes)
                    }
                }
            }
        };
        self.held.get_or_insert(HostWait {
            reason,
            active: resources.active_count(),
            need_bytes,
        });
        Err(())
    }
}

/// A pause, cancellation or failed preparation releases an unclaimed lease.
fn unspawned(snapshot: &super::workflow::MissionEntities, run: &Run) -> bool {
    use term_contracts::mission::types::MissionState;
    run.exec_id.is_none()
        && match run.state {
            RunState::Starting => true,
            RunState::Prepared => {
                snapshot.mission.state == MissionState::Running
                    && snapshot
                        .tasks
                        .iter()
                        .any(|task| task.id == run.task_id && task.state == TaskState::Running)
            }
            _ => false,
        }
}

/// The dispatch preview and both deterministic launch manifests share this
/// estimate. It is not an OS-enforced memory limit.
pub(super) fn deterministic_policy() -> LaunchPolicy {
    LaunchPolicy {
        reservation_bytes: U64String::new(512 << 20).unwrap(),
        cpu_slots: 1,
        enforcement: Enforcement::Observe,
        memory_max_bytes: None,
        cpu_max_cores: None,
        pids_max: None,
    }
}

fn admission_request(binding: Option<&Binding>) -> AdmissionRequest {
    match binding {
        Some(binding) => AdmissionRequest::from(&binding.resource_policy),
        None => AdmissionRequest::from(&deterministic_policy()),
    }
}

/// Compare only already-eligible tasks. No rebinding, command changes,
/// capability escalation or reduction of the launch policy's resource floor.
fn mission_offer(
    snapshot: &super::workflow::MissionEntities,
    task: &Task,
    binding: Option<&Binding>,
    policy: &DispatchPolicy,
) -> Offer {
    let peers: HashSet<_> = snapshot
        .tasks
        .iter()
        .filter(|t| {
            t.kind == task.kind
                && t.is_internal_integration() == task.is_internal_integration()
                && t.contract.verification_ids == task.contract.verification_ids
        })
        .map(|t| &t.id)
        .collect();
    use term_contracts::mission::types::{InputIntegrity, VerificationStatus};
    use term_core::reservation::{CallOutcome, OutcomeLabels, ProviderStats, QualityScore};
    let mut labels = Vec::new();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let cutoff =
        term_storage::time::iso8601_from_unix(now.as_secs() as i64 - 86400, now.subsec_millis());
    let current = term_storage::time::iso8601_from_unix(now.as_secs() as i64, now.subsec_millis());
    let mut attempts = Vec::new();
    let mut durations = Vec::new();
    let mut prices = Vec::new();
    for run in snapshot.runs.iter().rev().filter(|r| {
        matches!(
            r.state,
            RunState::Succeeded | RunState::Failed | RunState::Cancelled | RunState::Interrupted
        )
    }) {
        let same_route = match (binding, run.binding_snapshot.as_ref()) {
            (Some(a), Some(b)) => {
                a.id == b.id
                    && a.revision == b.revision
                    && a.model_id == b.model_id
                    && a.runtime_version == b.runtime_version
            }
            (None, None) => true,
            _ => false,
        };
        if !same_route || !peers.contains(&run.task_id) {
            continue;
        }
        if binding.is_some() && run.dispatch_state == RunDispatchState::Unsent {
            continue;
        }
        let outcome = match run.state {
            RunState::Succeeded if run.result_ref.is_some() => CallOutcome::Valid,
            RunState::Succeeded => CallOutcome::Unrated,
            RunState::Failed => CallOutcome::Failed,
            _ => CallOutcome::Cancelled,
        };
        let cost = if binding.is_none() {
            Some(0)
        } else {
            run.usage
                .cost_usd_micros
                .as_ref()
                .filter(|_| {
                    run.usage.cost_source
                        != term_contracts::mission::types::UsageCostSource::Unknown
                })
                .map(|v| v.get())
        };
        // Match verification evidence to the exact verifier or the sole
        // producer. Do not credit each contributor for a shared result.
        if run
            .ended_at
            .as_ref()
            .is_some_and(|t| t > &cutoff && t <= &current)
            && matches!(run.state, RunState::Succeeded | RunState::Failed)
        {
            let candidates: HashSet<_> = snapshot
                .candidates
                .iter()
                .filter(|c| c.source_run_ids.as_slice() == std::slice::from_ref(&run.id))
                .map(|c| &c.id)
                .collect();
            let verified = snapshot
                .verifications
                .iter()
                .filter(|v| v.run_id == run.id || candidates.contains(&v.candidate_id))
                .filter(|v| v.input_integrity != InputIntegrity::Unknown)
                .filter_map(|v| match v.status {
                    VerificationStatus::Passed => Some(true),
                    VerificationStatus::Failed => Some(false),
                    _ => None,
                })
                .reduce(|a, b| a && b);
            let accepted = snapshot.mission.accepted_at.is_some()
                && snapshot
                    .mission
                    .candidate_id
                    .as_ref()
                    .is_some_and(|id| candidates.contains(id));
            let rework = run.state == RunState::Succeeded
                && snapshot.runs.iter().any(|r| {
                    r.task_id == run.task_id
                        && r.attempt > run.attempt
                        && r.dispatch_state != RunDispatchState::Unsent
                });
            labels.push(OutcomeLabels {
                adopted: accepted.then_some(true),
                reworked: rework.then_some(true),
                verified,
            });
        }
        attempts.push((outcome, run.active_time_ms.get(), cost));
        if run.state == RunState::Succeeded && durations.len() < 32 {
            if run.active_time_ms.get() > 0 {
                durations.push(run.active_time_ms.get());
            }
            prices.extend(cost);
        }
        if attempts.len() == 64 {
            break;
        }
    }
    let estimate = match binding {
        Some(binding) => binding
            .estimated_run_cost_usd_micros
            .as_ref()
            .map(|v| v.get()),
        None => Some(0),
    };
    Offer {
        stats: ProviderStats {
            evidence: Some(term_core::reservation::Evidence::fixed(
                labels.iter().copied(),
            )),
            quality: QualityScore::from_labels(labels),
            ..ProviderStats::from_executions(policy.mission, attempts)
        },
        demand: admission_request(binding),
        cost_usd_micros: estimate.max(term_core::reservation::p90(&mut prices)),
        duration_ms: term_core::reservation::p90(&mut durations).or(policy.mission_bootstrap_ms),
    }
}

struct HeldRun<'a> {
    run: &'a Run,
    task: Option<&'a Task>,
}

// Resolve the small set of held slots once per snapshot, not once per candidate.
// A run whose task is missing still counts towards capacity.
fn held_runs(snapshot: &super::workflow::MissionEntities) -> Vec<HeldRun<'_>> {
    snapshot
        .runs
        .iter()
        .filter(|run| run.holds_execution_slot())
        .map(|run| HeldRun {
            run,
            task: snapshot.tasks.iter().find(|task| task.id == run.task_id),
        })
        .collect()
}

// Use the same file and directory boundaries as candidate capture. A directory
// reserves its descendants, but "src/ui/" does not reserve "src/ui-kit/".
fn writer_busy(held: &[HeldRun<'_>], task: &Task) -> bool {
    use crate::workspace::capture::path_allowed;
    use term_core::mission::capability::writes_workspace;
    if !writes_workspace(task.kind) {
        return false;
    }
    let ours = &task.contract.allowed_paths;
    for peer in held.iter().filter_map(|slot| slot.task) {
        if !writes_workspace(peer.kind) {
            continue;
        }
        let theirs = &peer.contract.allowed_paths;
        if ours
            .iter()
            .any(|p| path_allowed(p.trim_end_matches('/'), theirs))
            || theirs
                .iter()
                .any(|p| path_allowed(p.trim_end_matches('/'), ours))
        {
            return true;
        }
    }
    false
}

pub(super) fn phase_allows(mission: &Mission, task: &Task) -> bool {
    use term_contracts::mission::types::{Phase, TaskKind};
    if task.is_internal_integration() {
        return mission.phase == Phase::Integrating;
    }
    match task.kind {
        TaskKind::Verify => mission.phase == Phase::Validating && mission.candidate_id.is_some(),
        TaskKind::Review => mission.phase == Phase::Reviewing && mission.candidate_id.is_some(),
        TaskKind::Plan => matches!(mission.phase, Phase::Planning | Phase::Implementing),
        _ => mission.phase == Phase::Implementing,
    }
}

impl MissionService {
    /// Schedule against all missions, including slots owned by pausing and
    /// stopping missions. The guard prevents two daemon ticks reserving the
    /// same global capacity from independent snapshots.
    pub fn dispatch_tick(&self) -> Result<usize, MissionRpcError> {
        self.dispatch_tick_with(None)
    }

    /// [`Self::dispatch_tick`] that also asks the host before each start.
    pub fn dispatch_tick_with(
        &self,
        mut host: Option<&mut HostAdmission>,
    ) -> Result<usize, MissionRpcError> {
        if self.shutting_down() {
            return Ok(0);
        }
        self.checkpoint_time()?;
        self.reconcile_unknown_runs()?;
        self.reconcile_cost_blocks()?;
        self.reconcile_capability_blocks()?;
        let _guard = self
            .dispatch_guard
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        self.reconcile_rate_limits()?;
        let mut cursor = None;
        let mut snapshots = Vec::new();
        loop {
            let (missions, next) = self
                .storage
                .mission_list(cursor, 50, false)
                .map_err(Self::store_error)?;
            for mission in missions {
                let snapshot = super::workflow::load_entities(&self.storage, &mission.id)?;
                snapshots.push(snapshot);
            }
            match next {
                Some(next) => cursor = Some(next),
                None => break,
            }
        }
        // Stable identity order survives updated_at changes caused by our
        // own commits. Rotate between ticks so a single free slot is fair.
        snapshots.sort_by(|a, b| a.mission.id.as_str().cmp(b.mission.id.as_str()));
        let len = snapshots.len();
        if len > 0 {
            let start = self
                .dispatch_cursor
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                % len;
            snapshots.rotate_left(start);
        }
        let policy = host
            .as_ref()
            .map(|host| host.supervisor.ledger().resources().dispatch_policy())
            .filter(|p| p.mission.configured());
        let bindings = if policy.is_some() {
            self.storage
                .mission_bindings()
                .map_err(Self::store_error)?
                .into_iter()
                .map(|doc| self.observed_binding(&doc).map(|b| (b.id.clone(), b)))
                .collect::<Result<HashMap<_, _>, _>>()?
        } else {
            HashMap::new()
        };
        let mut slices = Vec::new();
        let mut next_deadline = u64::MAX;
        for snapshot in &snapshots {
            // Transient retries and rate-limit resets park a task until this deadline. A passed
            // one keeps the actor ticking until its release lands (the release ran earlier in
            // this pass or lost a CAS race). Paused missions wait for the resume RPC instead.
            if snapshot.mission.state == term_contracts::mission::types::MissionState::Running {
                for task in snapshot.tasks.iter().filter(|t| !t.state.is_terminal()) {
                    if let Some(at) = &task.dispatch_after_unix_ms {
                        next_deadline = next_deadline.min(at.get());
                    }
                }
            }
            let states: HashMap<Id, TaskState> = snapshot
                .tasks
                .iter()
                .map(|task| (task.id.clone(), task.state))
                .collect();
            let blocking: Vec<Id> = snapshot
                .decisions
                .iter()
                .filter(|d| d.state == DecisionState::Open && d.blocking)
                .map(|d| d.id.clone())
                .collect();
            let held = held_runs(snapshot);
            let mut ready: Vec<&Task> = snapshot
                .tasks
                .iter()
                .filter(|task| {
                    phase_allows(&snapshot.mission, task)
                        && scheduler::task_is_ready(task, &states, &blocking)
                        && !writer_busy(&held, task)
                })
                .collect();
            ready.sort_by_key(|task| task.ordinal);
            if let Some(policy) = policy {
                ready.sort_by_cached_key(|task| {
                    let binding = task.execution_binding_id().and_then(|id| bindings.get(id));
                    let rank = policy
                        .mission
                        .rank(mission_offer(snapshot, task, binding, policy));
                    (rank.is_err(), rank.ok())
                });
            }
            slices.push(MissionSlice {
                mission_id: snapshot.mission.id.clone(),
                state: snapshot.mission.state,
                policy: &snapshot.mission.policy,
                ready_tasks: ready,
                runs: &snapshot.runs,
                live_runs: held
                    .into_iter()
                    .map(|HeldRun { run, task }| {
                        (
                            run.id.clone(),
                            run.binding_snapshot
                                .as_ref()
                                .map(|b| b.id.clone())
                                .or_else(|| task.and_then(|t| t.execution_binding_id().cloned())),
                        )
                    })
                    .collect(),
                open_blocking_decisions: blocking,
                fairness_cursor: 0,
            });
        }
        // Anything that can move without an RPC or a commit keeps the actor ticking: a held
        // execution slot (process exit, unknown-run reconciliation), a pause/stop still settling,
        // or a task ready to start (admission and capacity change on their own).
        let waiting = slices.iter().any(|s| {
            use term_contracts::mission::types::MissionState as M;
            !s.live_runs.is_empty()
                || matches!(s.state, M::Pausing | M::Stopping)
                || (s.state == M::Running && !s.ready_tasks.is_empty())
        });
        self.idle.record_dispatch_pass(waiting, next_deadline);
        let mut gate = host.as_mut().map(|host| {
            let mut gate = HostGate {
                supervisor: host.supervisor.clone(),
                previous: std::mem::take(&mut host.waiters),
                waiting: HashMap::new(),
                disk_short: host.disk.as_ref().and_then(|probe| probe()),
                held: None,
            };
            let eligible: Vec<_> = snapshots
                .iter()
                .flat_map(|snapshot| {
                    snapshot
                        .runs
                        .iter()
                        .filter(move |run| unspawned(snapshot, run))
                        .map(move |run| {
                            let limit = run
                                .binding_snapshot
                                .is_none()
                                .then_some(snapshot.mission.policy.run_time_limit_ms.get());
                            (run, limit)
                        })
                })
                .collect();
            let ids: HashSet<_> = eligible.iter().map(|(run, _)| &run.id).collect();
            let ledger = host.supervisor.ledger();
            ledger.retain_pending(|id| ids.contains(id));
            // A resumed or restored outbox entry must acquire before its
            // worker is started. Starting workers already own their handoff.
            host.deferred_runs.clear();
            for (run, limit) in eligible {
                if run.state != RunState::Prepared || ledger.pending(&run.id) {
                    continue;
                }
                match gate.acquire(
                    &run.mission_id,
                    &run.task_id,
                    admission_request(run.binding_snapshot.as_ref()),
                    limit,
                ) {
                    Ok(Some(lease)) => ledger.commit_run(run.id.clone(), lease),
                    Ok(None) => {}
                    Err(()) => {
                        host.deferred_runs.insert(run.id.clone());
                    }
                }
            }
            gate
        });
        let dispatched =
            scheduler::try_dispatch_with(&mut slices, CapLimits::default(), |choice, skip| {
                if self.shutting_down() {
                    return Ok(DispatchOutcome::Deferred);
                }
                let result = match skip {
                    None => self.commit_dispatch(choice, gate.as_mut()),
                    Some(SkipReason::MissingBinding) => self
                        .block_task(choice, "binding_missing", None)
                        .map(|_| DispatchOutcome::Deferred),
                    // No persisted no-op events on capacity waits.
                    Some(_) => Ok(DispatchOutcome::Deferred),
                };
                match result {
                    // A user mutation won the CAS. Re-read this mission next
                    // tick. Other missions can use the unspent capacity now.
                    Err(error) if error.code == MissionErrorCode::RevisionConflict => {
                        Ok(DispatchOutcome::RefreshMission)
                    }
                    other => other,
                }
            })
            .inspect_err(|_| {
                // An aborted pass drops the in-flight tickets.
                if gate.is_some() {
                    self.host_queue
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .clear();
                }
            })?;
        if let Some(host) = host {
            let wait = gate.and_then(|gate| {
                host.waiters = gate.waiting;
                gate.held
            });
            // The scan rotates every pass. Only retained reservation tickets
            // have a position; skipped tasks and disk/SLO holds have none.
            let queue = host
                .supervisor
                .ledger()
                .resources()
                .queued_keys(&host.waiters)
                .into_iter()
                .cloned()
                .collect();
            *self.host_queue.lock().unwrap_or_else(|p| p.into_inner()) = queue;
            *self.host_wait.lock().unwrap_or_else(|p| p.into_inner()) = wait;
            // A host wait is no mission event: log each change of reason once.
            let held = wait.map(|wait| wait.reason);
            if host.waiting != held {
                match held {
                    Some(reason) => {
                        tracing::info!(?reason, "mission dispatch is waiting for host admission")
                    }
                    None => tracing::info!("mission dispatch no longer waits for host admission"),
                }
                host.waiting = held;
            }
        }
        Ok(dispatched)
    }

    /// One-based position among mission tasks in the last host admission queue.
    pub fn host_queue_position(&self, mission: &str, task: &str) -> Option<(usize, usize)> {
        let queue = self.host_queue.lock().unwrap_or_else(|p| p.into_inner());
        queue
            .iter()
            .position(|(m, t)| m.as_str() == mission && t.as_str() == task)
            .map(|index| (index + 1, queue.len()))
    }

    /// Why mission work is held off the host, if it is: what the last dispatch pass
    /// held, or else a deterministic command the host refused at spawn.
    pub fn host_wait(&self) -> Option<HostWait> {
        let dispatch = *self.host_wait.lock().unwrap_or_else(|p| p.into_inner());
        let launches = self.launch_waits.lock().unwrap_or_else(|p| p.into_inner());
        dispatch.or_else(|| launches.values().next().copied())
    }

    /// Re-read after every prior dispatch, then commit the complete binding,
    /// task, Run, counter, and start intent atomically.
    fn commit_dispatch(
        &self,
        choice: &scheduler::DispatchChoice,
        host: Option<&mut HostGate>,
    ) -> Result<DispatchOutcome, MissionRpcError> {
        let snapshot = super::workflow::load_entities(&self.storage, &choice.mission_id)?;
        let mission = &snapshot.mission;
        if mission.state != term_contracts::mission::types::MissionState::Running {
            return Ok(DispatchOutcome::RefreshMission);
        }
        let Some(task) = snapshot.tasks.iter().find(|task| task.id == choice.task_id) else {
            return Ok(DispatchOutcome::RefreshMission);
        };
        let states = snapshot
            .tasks
            .iter()
            .map(|t| (t.id.clone(), t.state))
            .collect();
        let blocking: Vec<Id> = snapshot
            .decisions
            .iter()
            .filter(|d| d.state == DecisionState::Open && d.blocking)
            .map(|d| d.id.clone())
            .collect();
        let held = held_runs(&snapshot);
        if !phase_allows(mission, task)
            || !scheduler::task_is_ready(task, &states, &blocking)
            || task.attempt_count.saturating_add(1) != choice.attempt
            || task.execution_binding_id() != choice.binding_id.as_ref()
            || held.len() >= mission.policy.max_parallel_runs as usize
            || held.iter().any(|slot| slot.run.task_id == task.id)
        {
            return Ok(DispatchOutcome::RefreshMission);
        }
        // An earlier choice in this same pass may just have reserved a path.
        // Defer only this task so unrelated work can use the remaining slots.
        if writer_busy(&held, task) {
            return Ok(DispatchOutcome::Deferred);
        }
        let binding = if let Some(binding_id) = &choice.binding_id {
            let binding = self
                .storage
                .mission_bindings()
                .map_err(Self::store_error)?
                .into_iter()
                .map(|document| self.observed_binding(&document))
                .collect::<Result<Vec<_>, _>>()?
                .into_iter()
                .find(|binding| &binding.id == binding_id);
            match binding {
                Some(binding)
                    if binding.enabled
                        && mission.policy.allowed_binding_ids.contains(binding_id) =>
                {
                    Some(binding)
                }
                _ => {
                    self.block_task(choice, "binding_unavailable", Some(&mission.revision))?;
                    return Ok(DispatchOutcome::Deferred);
                }
            }
        } else {
            None
        };
        if let Some(binding) = binding.as_ref() {
            if Self::queued_binding_changed(task, binding) {
                self.block_task(choice, "binding_changed", Some(&mission.revision))?;
                return Ok(DispatchOutcome::Deferred);
            }
            if let Some(missing) = Self::missing_launch_support(binding, task.kind) {
                self.block_task(
                    choice,
                    &format!("capability_{missing}"),
                    Some(&mission.revision),
                )?;
                return Ok(DispatchOutcome::Deferred);
            }
            if let Some(until) = self.rate_limit_deadline(binding)? {
                self.hold_for_rate_limit(&snapshot, task, until)?;
                return Ok(DispatchOutcome::Deferred);
            }
        }
        if let Err(reason) = term_core::mission::budget::cost_admission(
            &mission.policy,
            &snapshot.runs,
            binding.as_ref(),
        ) {
            self.block_cost(&snapshot, task, reason)?;
            return Ok(DispatchOutcome::Deferred);
        }
        // Last, so a rate-limit or cost block keeps its own reason. A host that cannot take
        // the launch yet leaves the task ready with no Run, attempt or event (02 §3); the
        // actor keeps ticking while ready work exists.
        let demand = admission_request(binding.as_ref());
        let claim = match host {
            Some(gate) => {
                let resources = gate.supervisor.ledger().resources();
                let policy = resources.dispatch_policy();
                if policy.mission.configured() {
                    let offer = mission_offer(&snapshot, task, binding.as_ref(), policy);
                    if let Err(reason) = policy.mission.rank(offer) {
                        gate.held.get_or_insert(HostWait {
                            reason: WaitReason::Slo(reason),
                            active: resources.active_count(),
                            need_bytes: demand.reservation_bytes,
                        });
                        return Ok(DispatchOutcome::Deferred);
                    }
                }
                match gate.acquire(
                    &mission.id,
                    &task.id,
                    demand,
                    binding
                        .is_none()
                        .then_some(mission.policy.run_time_limit_ms.get()),
                ) {
                    Ok(lease) => lease.map(|lease| (gate, lease)),
                    Err(()) => return Ok(DispatchOutcome::ResourceWait),
                }
            }
            None => None,
        };
        let run_id = Id::generate();
        let now = self.now_iso();
        let mut next_task = task.clone();
        next_task.state = TaskState::Running;
        next_task.pending_binding_fingerprint = None;
        next_task.blocked_code = None;
        next_task.dispatch_after_unix_ms = None;
        next_task.attempt_count = choice.attempt;
        next_task.active_run_id = Some(run_id.clone());
        if !task.is_internal_integration() {
            next_task.workspace_id = None;
        }
        next_task.updated_at = now.clone();
        let mut next_mission = mission.clone();
        next_mission.revision =
            U64String::new(mission.revision.get() + 1).expect("fits SQLite bound");
        next_mission.automatic_start_count = mission.automatic_start_count.saturating_add(1);
        next_mission.updated_at = now.clone();
        let run = Run {
            id: run_id.clone(),
            mission_id: mission.id.clone(),
            task_id: task.id.clone(),
            attempt: choice.attempt,
            state: RunState::Prepared,
            requested_model: binding.as_ref().map(|b| b.model_id.clone()),
            binding_snapshot: binding,
            observed_model: None,
            provider_session_id: None,
            provider_turn_id: None,
            exec_id: None,
            pty_session_id: None,
            workspace_id: None,
            fencing_token: U64String::new(mission.revision.get() + 1).expect("fits SQLite bound"),
            dispatch_state: RunDispatchState::Unsent,
            context_ref: task.contract.objective_ref.clone(),
            result_ref: None,
            usage: term_contracts::mission::validation::unknown_usage(),
            last_activity_at: None,
            active_time_ms: U64String::new(0).expect("fits SQLite bound"),
            started_at: None,
            ended_at: None,
            failure_code: None,
            reconciliation_ref: None,
            reconciliation_kind: None,
            rate_limit: None,
            retry_evidence: None,
        };
        // Admission can block. Drop an unused reservation without spending
        // an attempt or creating an outbox entry if shutdown won the race.
        if self.shutting_down() {
            return Ok(DispatchOutcome::Deferred);
        }
        self.apply_timed_transition(ApplyMissionTransition {
            request_id: Id::generate(),
            method: "engine.dispatch".into(),
            fingerprint: fingerprint_hex(&format!("{}:{}:{}", mission.id, task.id, choice.attempt)),
            mission_id: mission.id.clone(),
            mode: ApplyMode::Mutate {
                expected_revision: mission.revision.get(),
            },
            transaction_id: Id::generate(),
            event_type: MissionEventType::RunDispatched,
            upserts: vec![
                Entity::Mission(Box::new(next_mission)),
                Entity::Task(Box::new(next_task)),
                Entity::Run(Box::new(run)),
            ],
            deletes: Vec::new(),
            changes_ref: None,
            outbox: vec![OutboxIntent {
                id: Id::generate(),
                mission_id: mission.id.clone(),
                run_id: Some(run_id.clone()),
                operation: if task.kind == term_contracts::mission::types::TaskKind::Verify {
                    OutboxOperation::Verify
                } else {
                    OutboxOperation::Start
                },
                dedupe_key: format!("{}/{}/{}/start", mission.id, task.id, choice.attempt),
                fencing_token: mission.revision.get() + 1,
                payload: json!({ "task_id": task.id, "binding_id": choice.binding_id }),
                created_at: now.clone(),
            }],
            outbox_updates: Vec::new(),
            adopt_staged_artifacts: Vec::new(),
            created_at: now,
        })
        .map_err(Self::store_error)?;
        // The durable Run now owns the pending claim. A lost CAS or a
        // failed outbox insert must leave the entire resource vector free.
        if let Some((gate, lease)) = claim {
            gate.supervisor.ledger().commit_run(run_id, lease);
        }
        Ok(DispatchOutcome::Committed)
    }

    fn block_task(
        &self,
        choice: &scheduler::DispatchChoice,
        code: &str,
        expected_revision: Option<&U64String>,
    ) -> Result<(), MissionRpcError> {
        let snapshot = super::workflow::load_entities(&self.storage, &choice.mission_id)?;
        if expected_revision.is_some_and(|revision| revision != &snapshot.mission.revision) {
            return Ok(());
        }
        let task_id = &choice.task_id;
        let Some(mut task) = snapshot.tasks.into_iter().find(|t| &t.id == task_id) else {
            return Ok(());
        };
        // A user may have reassigned this task since the scheduler selected it.
        if task.active_run_id.is_some()
            || task.execution_binding_id() != choice.binding_id.as_ref()
            || task.attempt_count.saturating_add(1) != choice.attempt
            || !matches!(
                task.state,
                TaskState::Ready | TaskState::Planned | TaskState::Blocked
            )
            || (task.state == TaskState::Blocked && task.blocked_code.as_deref() == Some(code))
        {
            return Ok(());
        }
        task.state = TaskState::Blocked;
        task.blocked_code = Some(code.into());
        task.updated_at = self.now_iso();
        let mission = snapshot.mission;
        let upserts = vec![Entity::Task(Box::new(task))];
        super::workflow::commit_upserts(
            self,
            mission,
            "engine.block",
            &format!("{task_id}:{code}"),
            MissionEventType::Changed,
            upserts,
        )?;
        Ok(())
    }

    fn now_iso(&self) -> String {
        term_storage::time::now_iso8601()
    }
}

/// O12: mission.decision.answer — the exact-decision CAS (E17/E18).
pub fn decision_answer_transition(
    mission: &Mission,
    decision: &Decision,
    answer: &term_contracts::mission::rpc::MissionDecisionAnswerParams,
    answer_body_ref: Option<term_contracts::mission::types::ArtifactRef>,
    system_message_id: Id,
) -> Result<ApplyMissionTransition, MissionRpcError> {
    if decision.state != DecisionState::Open {
        return Err(MissionRpcError::with_details(
            MissionErrorCode::StaleDecision,
            "the decision is no longer open",
            MissionErrorDetails {
                decision_id: Some(decision.id.clone()),
                ..Default::default()
            },
        ));
    }
    if decision.plan_revision != mission.plan_revision
        || (decision.candidate_id.is_some() && decision.candidate_id != mission.candidate_id)
    {
        return Err(MissionRpcError::with_details(
            MissionErrorCode::StaleDecision,
            "the decision predates the current plan",
            MissionErrorDetails {
                decision_id: Some(decision.id.clone()),
                ..Default::default()
            },
        ));
    }
    if let (Some(option_id), false) = (
        answer.option_id.as_deref(),
        decision
            .options
            .iter()
            .any(|o| Some(o.id.as_str()) == answer.option_id.as_deref()),
    ) {
        let _ = option_id;
        return Err(MissionRpcError::new(
            MissionErrorCode::InvalidArgument,
            "option id is not one of the decision's options",
        ));
    }
    if answer.option_id.is_none() && answer_body_ref.is_none() {
        return Err(MissionRpcError::new(
            MissionErrorCode::InvalidArgument,
            "an answer needs an option or an answer body",
        ));
    }
    let now = term_storage::time::now_iso8601();
    let mut next_decision = decision.clone();
    next_decision.state = DecisionState::Answered;
    next_decision.answer_ref = answer_body_ref.clone();
    next_decision.selected_option_id = answer.option_id.clone();
    next_decision.answer_message_id = Some(system_message_id.clone());
    next_decision.answered_at = Some(now.clone());
    let mut next_mission = mission.clone();
    next_mission.revision = U64String::new(mission.revision.get() + 1).expect("fits SQLite bound");
    next_mission.open_decision_count = next_mission.open_decision_count.saturating_sub(1);
    next_mission.updated_at = now.clone();
    let message = Message {
        id: system_message_id,
        mission_id: mission.id.clone(),
        target_task_id: None,
        role: MessageRole::System,
        run_id: None,
        body_ref: answer_body_ref.unwrap_or_else(|| decision.question_ref.clone()),
        delivery: MessageDelivery::Queued,
        supersedes_message_id: None,
        created_at: now.clone(),
    };
    Ok(ApplyMissionTransition {
        request_id: answer.request_id.clone(),
        method: "mission.decision.answer".into(),
        fingerprint: decision_fingerprint(answer),
        mission_id: mission.id.clone(),
        mode: ApplyMode::Mutate {
            expected_revision: answer.expected_revision.get(),
        },
        transaction_id: Id::generate(),
        event_type: MissionEventType::DecisionAnswered,
        upserts: vec![
            Entity::Mission(Box::new(next_mission)),
            Entity::Decision(Box::new(next_decision)),
            Entity::Message(Box::new(message)),
        ],
        deletes: Vec::new(),
        changes_ref: None,
        outbox: Vec::new(),
        outbox_updates: Vec::new(),
        adopt_staged_artifacts: Vec::new(),
        created_at: now,
    })
}

fn decision_fingerprint(
    answer: &term_contracts::mission::rpc::MissionDecisionAnswerParams,
) -> String {
    MissionService::fingerprint(
        "mission.decision.answer",
        &serde_json::to_value(answer).expect("serializable answer"),
    )
}

fn answer_error(
    code: MissionErrorCode,
    reason_code: &str,
    message: impl Into<String>,
) -> MissionRpcError {
    MissionRpcError::with_details(
        code,
        message,
        MissionErrorDetails {
            reason_code: Some(reason_code.into()),
            ..Default::default()
        },
    )
}

fn fingerprint_hex(input: &str) -> String {
    format!("{:x}", Sha256::digest(input.as_bytes()))
}

/// O12: decision factory for adapter questions and consult requests.
pub fn new_decision(
    mission: &Mission,
    kind: DecisionKind,
    question_ref: term_contracts::mission::types::ArtifactRef,
    options: Vec<DecisionOption>,
    affected_task_ids: Vec<Id>,
    blocking: bool,
    requesting_run_id: Option<Id>,
) -> (Id, Decision) {
    let id = Id::generate();
    let decision = Decision {
        id: id.clone(),
        mission_id: mission.id.clone(),
        requesting_run_id,
        kind,
        state: DecisionState::Open,
        question_ref,
        options,
        affected_task_ids,
        blocking,
        plan_revision: mission.plan_revision,
        candidate_id: mission.candidate_id.clone(),
        answer_ref: None,
        selected_option_id: None,
        answer_message_id: None,
        created_at: term_storage::time::now_iso8601(),
        answered_at: None,
    };
    (id, decision)
}

impl MissionService {
    /// mission.decision.answer: exact-decision CAS (E17/E18) — the answer
    /// commits once; delivery to the provider is a separate outbox concern.
    pub(crate) fn decision_answer(
        &self,
        params: &serde_json::Value,
    ) -> Result<super::service::Handled, MissionRpcError> {
        let params: term_contracts::mission::rpc::MissionDecisionAnswerParams =
            serde_json::from_value(params.clone()).map_err(|e| {
                MissionRpcError::new(
                    MissionErrorCode::InvalidArgument,
                    format!("params mismatch: {e}"),
                )
            })?;
        let snapshot = super::workflow::load_entities(&self.storage, &params.mission_id)?;
        let mission = snapshot.mission.clone();
        // A finished mission takes no answers: a late "revise" would add work to it.
        if matches!(
            mission.state,
            term_contracts::mission::types::MissionState::Completed
                | term_contracts::mission::types::MissionState::Failed
                | term_contracts::mission::types::MissionState::Cancelled
        ) {
            return Err(super::service::MissionService::with_reason(
                MissionRpcError::new(
                    MissionErrorCode::InvalidState,
                    "the mission has ended; its decisions can no longer be answered",
                ),
                "mission_not_active",
            ));
        }
        let decision = snapshot
            .decisions
            .iter()
            .find(|d| d.id == params.decision_id)
            .cloned()
            .ok_or_else(|| {
                MissionRpcError::new(
                    MissionErrorCode::NotFound,
                    format!("decision {} not found", params.decision_id),
                )
            })?;
        let failure = super::failures::is_failure_decision(&decision);
        let cost = super::costs::is_cost_decision(&decision);
        let reconciled = super::reconciliation::is_reconciled_decision(&decision);
        if reconciled {
            if !matches!(
                mission.state,
                term_contracts::mission::types::MissionState::Running
                    | term_contracts::mission::types::MissionState::Paused
                    | term_contracts::mission::types::MissionState::Pausing
            ) {
                return Err(MissionRpcError::new(
                    MissionErrorCode::InvalidState,
                    "mission cannot resolve uncertain executions in its current state",
                ));
            }
            self.reconciled_decision_task(&snapshot, &decision)?;
            if !matches!(
                params.option_id.as_deref(),
                Some(
                    super::reconciliation::RETRY_RECONCILED
                        | super::reconciliation::STOP_RECONCILED
                )
            ) {
                return Err(MissionRpcError::new(
                    MissionErrorCode::InvalidArgument,
                    "choose an explicit execution recovery action",
                ));
            }
        }
        if cost {
            let active = matches!(
                mission.state,
                term_contracts::mission::types::MissionState::Running
                    | term_contracts::mission::types::MissionState::Pausing
                    | term_contracts::mission::types::MissionState::Paused
            );
            let current = snapshot.tasks.iter().any(|task| {
                decision.affected_task_ids == [task.id.clone()]
                    && task.state == TaskState::Blocked
                    && task.active_run_id.is_none()
                    && matches!(
                        task.blocked_code.as_deref(),
                        Some("cost_limit" | "cost_unknown")
                    )
            });
            if !active || !current {
                return Err(MissionRpcError::new(
                    MissionErrorCode::StaleDecision,
                    "cost hold is no longer current",
                ));
            }
            if params.option_id.as_deref() != Some(super::costs::STOP_COST_MISSION) {
                return Err(MissionRpcError::new(
                    MissionErrorCode::InvalidArgument,
                    "choose a cost recovery action or update the cost policy",
                ));
            }
        }
        if failure {
            if !matches!(
                mission.state,
                term_contracts::mission::types::MissionState::Running
                    | term_contracts::mission::types::MissionState::Pausing
                    | term_contracts::mission::types::MissionState::Paused
            ) {
                return Err(MissionRpcError::new(
                    MissionErrorCode::InvalidState,
                    "mission cannot resolve task failures in its current state",
                ));
            }
            self.failure_decision_task(&snapshot, &decision)?;
            if !matches!(
                params.option_id.as_deref(),
                Some(super::failures::RETRY_FAILED_TASK | super::failures::STOP_FAILED_MISSION)
            ) {
                return Err(MissionRpcError::new(
                    MissionErrorCode::InvalidArgument,
                    "choose a task recovery action",
                ));
            }
        }
        let exclusion = if decision.kind == DecisionKind::Conflict
            && params.option_id.as_deref() == Some(super::integration_exclusion::EXCLUDE)
        {
            Some(self.prepare_integration_exclusion(
                &snapshot,
                &decision,
                params.answer_ref.clone(),
            )?)
        } else {
            None
        };
        let integration_task = if decision.kind == DecisionKind::Conflict && exclusion.is_none() {
            self.prepare_integration_answer(&snapshot, &decision, params.option_id.as_deref())?
        } else {
            None
        };
        // Product option IDs come from the agent. They are answer data, even
        // when they coincide with a daemon-owned control on another decision.
        if decision.kind == DecisionKind::Budget
            && params.option_id.as_deref() == Some(ADJUST_LIMITS)
            && decision.options.iter().any(|o| o.id == ADJUST_LIMITS)
        {
            return Err(answer_error(
                MissionErrorCode::InvalidArgument,
                "policy_update_required",
                "raise the limit with mission.policy.update; this decision closes when new runs are allowed",
            ));
        }
        let answer_text = match &params.answer_ref {
            Some(reference) => String::from_utf8(
                self.artifacts
                    .read_mission_body(&mission.id, reference, self.limits.max_message_bytes)
                    .map_err(|(code, message)| MissionRpcError::new(code, message))?,
            )
            .ok(),
            None => None,
        };
        // Text that is embedded next to an option or into a follow-up plan
        // objective must be bounded UTF-8 so the next context fits its budget.
        if exclusion.is_none()
            && params.answer_ref.is_some()
            && (params.option_id.is_some() || decision.kind == DecisionKind::Plan)
        {
            match &answer_text {
                None => {
                    return Err(answer_error(
                        MissionErrorCode::InvalidArgument,
                        "answer_not_text",
                        "the answer must be UTF-8 text",
                    ))
                }
                Some(text) if text.len() > super::provider_blocks::MAX_EMBEDDED_BYTES => {
                    return Err(answer_error(
                        MissionErrorCode::InvalidArgument,
                        "answer_too_large",
                        format!(
                            "the answer exceeds {} bytes",
                            super::provider_blocks::MAX_EMBEDDED_BYTES
                        ),
                    ))
                }
                Some(_) => {}
            }
        }
        let mut provider_block =
            if super::provider_blocks::is_provider_block_decision(&snapshot, &decision) {
                Some(self.prepare_provider_block_answer(
                    &snapshot,
                    &decision,
                    params.option_id.as_deref(),
                    answer_text.as_deref(),
                )?)
            } else {
                None
            };
        let mut transition = decision_answer_transition(
            &mission,
            &decision,
            &params,
            params.answer_ref.clone(),
            Id::generate(),
        )?;
        // The mission revision covers reassignment, but a shared connection
        // can be edited independently. Pin only the worker this answer resumes.
        let binding_revision = params
            .expected_binding_revision
            .as_ref()
            .map(U64String::get);
        let mut reply_fingerprint = None;
        if let Some(revision) = binding_revision {
            if decision.kind == DecisionKind::Product && decision.affected_task_ids.len() == 1 {
                let task = snapshot
                    .tasks
                    .iter()
                    .find(|t| {
                        t.id == decision.affected_task_ids[0]
                            && t.state == TaskState::AwaitingInput
                            && t.active_run_id.is_none()
                            && snapshot.runs.iter().any(|r| {
                                Some(&r.id) == decision.requesting_run_id.as_ref()
                                    && r.task_id == t.id
                                    && r.mission_id == mission.id
                                    && r.attempt == t.attempt_count
                                    && r.state == RunState::Succeeded
                            })
                    })
                    .ok_or_else(|| {
                        MissionRpcError::new(
                            MissionErrorCode::StaleDecision,
                            "the task no longer awaits this answer",
                        )
                    })?;
                let id = task.execution_binding_id().ok_or_else(|| {
                    MissionRpcError::new(MissionErrorCode::ModelUnavailable, "no reply binding")
                })?;
                let binding = self.validate_task_binding(&mission, task, id)?;
                reply_fingerprint =
                    Some(Self::checked_launch_fingerprint(&binding, Some(revision))?);
            } else if !(failure
                && params.option_id.as_deref() == Some(super::failures::RETRY_FAILED_TASK)
                || reconciled
                    && params.option_id.as_deref() == Some(super::reconciliation::RETRY_RECONCILED))
            {
                return Err(MissionRpcError::new(
                    MissionErrorCode::InvalidArgument,
                    "expected_binding_revision requires a returned question or task retry",
                ));
            }
        }
        // The conversation records the selected answer, not the original
        // question reused as if it were the user's response. A free-text-only
        // answer is its own body; any option is recorded as a structured
        // `decision_answer` document (01 §8) carrying the text alongside.
        let body = if let Some(action) = &exclusion {
            action.evidence_ref.clone()
        } else if let (Some(reference), None) = (&params.answer_ref, &params.option_id) {
            reference.clone()
        } else {
            let option_label = params
                .option_id
                .as_deref()
                .and_then(|id| decision.options.iter().find(|o| o.id == id))
                .map(|o| o.label.clone());
            super::workflow::store_artifact(
                &self.artifacts,
                &mission.id,
                "application/json",
                json!({
                    "kind": "decision_answer",
                    "version": 1,
                    "decision_id": decision.id,
                    "decision_kind": decision.kind,
                    "option_id": params.option_id,
                    "option_label": option_label,
                    "answer_ref": params.answer_ref,
                    "answer_text": answer_text,
                })
                .to_string()
                .as_bytes(),
            )?
        };
        let mut message_id = None;
        for entity in &mut transition.upserts {
            if let Entity::Message(message) = entity {
                message.body_ref = body.clone();
                if failure
                    || cost
                    || matches!(
                        decision.kind,
                        DecisionKind::Recovery | DecisionKind::Conflict
                    )
                {
                    message.delivery = MessageDelivery::Delivered;
                }
                message.target_task_id = if decision.affected_task_ids.len() == 1 {
                    decision.affected_task_ids.first().cloned()
                } else {
                    None
                };
                message_id = Some(message.id.clone());
            }
        }
        if (matches!(
            decision.kind,
            DecisionKind::Budget | DecisionKind::Recovery | DecisionKind::Conflict
        ) && params.option_id.as_deref() == Some("stop_mission"))
            || (super::pipeline::is_review_repair_decision(&decision)
                && params.option_id.as_deref() == Some(super::pipeline::STOP_REVIEW_REPAIR))
            || (reconciled
                && params.option_id.as_deref() == Some(super::reconciliation::STOP_RECONCILED))
            || (cost && params.option_id.as_deref() == Some(super::costs::STOP_COST_MISSION))
            || (failure
                && params.option_id.as_deref() == Some(super::failures::STOP_FAILED_MISSION))
        {
            // Stopping retires every other open question too (as mission cancel does).
            for other in snapshot
                .decisions
                .iter()
                .filter(|d| d.state == DecisionState::Open && d.id != decision.id)
            {
                let mut other = other.clone();
                other.state = DecisionState::Obsolete;
                transition.upserts.push(Entity::Decision(Box::new(other)));
            }
            for entity in &mut transition.upserts {
                if let Entity::Mission(m) = entity {
                    m.open_decision_count = 0;
                    m.state = term_contracts::mission::types::MissionState::Stopping;
                    if failure {
                        m.failure_code = snapshot
                            .runs
                            .iter()
                            .find(|r| Some(&r.id) == decision.requesting_run_id.as_ref())
                            .and_then(|r| r.failure_code)
                            .or(Some(MissionErrorCode::ResultInvalid));
                    }
                }
            }
            for task in snapshot.tasks.iter().filter(|t| !t.state.is_terminal()) {
                let mut next = task.clone();
                next.state = TaskState::Cancelled;
                if let Some(run) = snapshot
                    .runs
                    .iter()
                    .find(|r| Some(&r.id) == task.active_run_id.as_ref())
                {
                    let (run, released, intent) = super::outbox::prepare_cancel(
                        run,
                        &snapshot.workspaces,
                        &term_storage::time::now_iso8601(),
                    );
                    transition.upserts.extend(released);
                    if run.state == RunState::Cancelled {
                        next.active_run_id = None;
                    }
                    transition.upserts.push(Entity::Run(Box::new(run)));
                    transition.outbox.extend(intent);
                }
                transition.upserts.push(Entity::Task(Box::new(next)));
            }
        } else {
            match decision.kind {
                DecisionKind::Conflict => {
                    if let Some(action) = exclusion {
                        for entity in &mut transition.upserts {
                            match entity {
                                Entity::Mission(m) => {
                                    m.phase = term_contracts::mission::types::Phase::Planning;
                                    m.candidate_id = None;
                                }
                                Entity::Message(m) => {
                                    m.target_task_id = Some(action.lead.id.clone())
                                }
                                _ => (),
                            }
                        }
                        transition.upserts.push(Entity::Task(Box::new(action.lead)));
                        transition
                            .upserts
                            .push(Entity::Task(Box::new(action.retired_integration)));
                        transition.upserts.extend(
                            action
                                .retired_tasks
                                .into_iter()
                                .map(|t| Entity::Task(Box::new(t))),
                        );
                    }
                    if let Some(task) = integration_task {
                        for entity in &mut transition.upserts {
                            if let Entity::Message(message) = entity {
                                message.target_task_id = Some(task.id.clone());
                            }
                        }
                        transition.upserts.push(Entity::Task(Box::new(task)));
                    }
                }
                DecisionKind::Recovery
                    if reconciled
                        && params.option_id.as_deref()
                            == Some(super::reconciliation::RETRY_RECONCILED) =>
                {
                    let next =
                        self.prepare_reconciled_retry(&snapshot, &decision, binding_revision)?;
                    transition.upserts.push(Entity::Task(Box::new(next)));
                }
                DecisionKind::Recovery
                    if failure
                        && params.option_id.as_deref()
                            == Some(super::failures::RETRY_FAILED_TASK) =>
                {
                    let task = self.failure_decision_task(&snapshot, &decision)?;
                    let selection = if let Some(revision) = binding_revision {
                        let id = task.execution_binding_id().ok_or_else(|| {
                            MissionRpcError::new(
                                MissionErrorCode::ModelUnavailable,
                                "no retry binding",
                            )
                        })?;
                        Some((id, Some(revision)))
                    } else {
                        None
                    };
                    let next = self.retry_failed_task(&snapshot, task, selection)?;
                    transition.upserts.push(Entity::Task(Box::new(next)));
                }
                DecisionKind::Recovery if params.option_id.as_deref() == Some("resume_unsent") => {
                    let run = snapshot
                        .runs
                        .iter()
                        .find(|r| {
                            Some(&r.id) == decision.requesting_run_id.as_ref()
                                && r.state == RunState::Prepared
                                && r.dispatch_state == RunDispatchState::Unsent
                        })
                        .ok_or_else(|| {
                            MissionRpcError::new(
                                MissionErrorCode::StaleDecision,
                                "the run is no longer unsent",
                            )
                        })?;
                    let mut task = snapshot
                        .tasks
                        .iter()
                        .find(|t| t.id == run.task_id && t.active_run_id.as_ref() == Some(&run.id))
                        .cloned()
                        .ok_or_else(|| {
                            MissionRpcError::new(
                                MissionErrorCode::StaleDecision,
                                "the task no longer owns this run",
                            )
                        })?;
                    task.state = TaskState::Running;
                    task.blocked_code = None;
                    transition.upserts.push(Entity::Task(Box::new(task)));
                }
                DecisionKind::Plan if params.option_id.as_deref() == Some("apply") => {
                    let bytes = self
                        .artifacts
                        .read_mission_body(
                            &mission.id,
                            &decision.question_ref,
                            self.limits.max_context_bytes,
                        )
                        .map_err(|(code, message)| MissionRpcError::new(code, message))?;
                    let proposal: term_contracts::mission::types::PlanProposal =
                        serde_json::from_slice(&bytes).map_err(|e| {
                            MissionRpcError::new(MissionErrorCode::ResultInvalid, e.to_string())
                        })?;
                    let (mut applied, entities) = self.plan_entities(
                        &snapshot,
                        &proposal,
                        super::planning::PlanAdoption::Reviewed,
                    )?;
                    applied.revision =
                        U64String::new(params.expected_revision.get() + 1).expect("revision");
                    applied.updated_at = term_storage::time::now_iso8601();
                    transition
                        .upserts
                        .retain(|e| !matches!(e, Entity::Mission(_)));
                    transition
                        .upserts
                        .insert(0, Entity::Mission(Box::new(applied)));
                    transition.upserts.extend(
                        entities
                            .into_iter()
                            .filter(|e| !matches!(e,Entity::Decision(d) if d.id==decision.id)),
                    );
                    for entity in &mut transition.upserts {
                        if let Entity::Message(m) = entity {
                            m.delivery = MessageDelivery::Delivered;
                        }
                    }
                }
                DecisionKind::Approval => {
                    // `Running` counts as well as `AwaitingInput`: a provider
                    // can hold several approvals at once, and a build that
                    // resumed the run on the first answer leaves the rest to
                    // be answered against a running run. The provider is still
                    // holding those request ids, so refusing here would strand
                    // the turn forever; delivery decides what the provider
                    // actually accepts. An ended run has nothing to answer.
                    let run = snapshot
                        .runs
                        .iter()
                        .find(|r| {
                            Some(&r.id) == decision.requesting_run_id.as_ref()
                                && matches!(r.state, RunState::AwaitingInput | RunState::Running)
                        })
                        .ok_or_else(|| {
                            MissionRpcError::new(
                                MissionErrorCode::StaleDecision,
                                "approval run is no longer live",
                            )
                        })?;
                    let bytes = self
                        .artifacts
                        .read_mission_body(
                            &mission.id,
                            &decision.question_ref,
                            self.limits.max_context_bytes,
                        )
                        .map_err(|(code, message)| MissionRpcError::new(code, message))?;
                    let question: serde_json::Value =
                        serde_json::from_slice(&bytes).map_err(|_| {
                            MissionRpcError::new(
                                MissionErrorCode::ResultInvalid,
                                "approval request has no provider identity",
                            )
                        })?;
                    let provider_request_id = question
                        .get("provider_request_id")
                        .and_then(serde_json::Value::as_str)
                        .ok_or_else(|| {
                            MissionRpcError::new(
                                MissionErrorCode::ResultInvalid,
                                "approval request has no provider identity",
                            )
                        })?;
                    let answer = params.option_id.clone().ok_or_else(|| {
                        MissionRpcError::new(
                            MissionErrorCode::InvalidArgument,
                            "approval requires an explicit allow or deny option",
                        )
                    })?;
                    transition.outbox.push(OutboxIntent{id:decision.id.clone(),mission_id:mission.id.clone(),run_id:Some(run.id.clone()),operation:OutboxOperation::Answer,
                    dedupe_key:format!("{}/{}/answer",mission.id,decision.id),fencing_token:run.fencing_token.get(),payload:json!({"provider_request_id":provider_request_id,"answer":answer,"message_id":message_id}),created_at:term_storage::time::now_iso8601()});
                }
                DecisionKind::Recovery if provider_block.is_some() => {
                    match provider_block.take() {
                        Some(super::provider_blocks::ProviderBlockAnswer::Retry(next)) => {
                            transition.upserts.push(Entity::Task(next));
                            // The instruction is new input for the next Run of
                            // this task: queue it and route it as that Run's
                            // context, like mission.message, so it is marked
                            // delivered only after the provider accepts it.
                            if params.answer_ref.is_some() {
                                let mut routed = None;
                                for entity in &mut transition.upserts {
                                    if let Entity::Message(message) = entity {
                                        message.delivery = MessageDelivery::Queued;
                                        routed =
                                            Some(super::messaging::route_intent(message, None));
                                    }
                                }
                                transition.outbox.extend(routed);
                            }
                        }
                        Some(super::provider_blocks::ProviderBlockAnswer::Replan(lead)) => {
                            for entity in &mut transition.upserts {
                                if let Entity::Mission(m) = entity {
                                    super::provider_blocks::enter_replan(m);
                                }
                            }
                            transition.upserts.push(Entity::Task(lead));
                        }
                        Some(super::provider_blocks::ProviderBlockAnswer::Stop) | None => {}
                    }
                }
                DecisionKind::Product | DecisionKind::Plan => {
                    // A product question ended the previous run. Bind its answer to the
                    // resumed task's next run so it stops being new input after receipt.
                    if decision.kind == DecisionKind::Product
                        && decision.affected_task_ids.len() == 1
                    {
                        for entity in &transition.upserts {
                            if let Entity::Message(message) = entity {
                                transition
                                    .outbox
                                    .push(super::messaging::route_intent(message, None));
                            }
                        }
                    }
                    if decision.kind == DecisionKind::Plan
                        && snapshot.tasks.len() >= self.limits.max_tasks_per_mission
                    {
                        return Err(MissionRpcError::new(
                            MissionErrorCode::PlanLimit,
                            "plan revision would exceed the task limit",
                        ));
                    }
                    // A revised plan gets its own objective: the user's request
                    // plus the proposal that was not applied (bounded), instead
                    // of the bare answer record.
                    let revision_objective = if decision.kind == DecisionKind::Plan {
                        let rejected = self
                            .artifacts
                            .read_mission_body(
                                &mission.id,
                                &decision.question_ref,
                                self.limits.max_context_bytes,
                            )
                            .ok()
                            .filter(|bytes| {
                                bytes.len() <= super::provider_blocks::MAX_EMBEDDED_BYTES
                            })
                            .and_then(|bytes| {
                                serde_json::from_slice::<serde_json::Value>(&bytes).ok()
                            });
                        Some(super::workflow::store_artifact(
                            &self.artifacts,
                            &mission.id,
                            "application/json",
                            json!({
                                "kind": "plan_revision_request",
                                "version": 1,
                                "decision_id": decision.id,
                                "instruction": "The user did not apply the proposed plan. Propose a revised plan for the same goal and original requirements that addresses the user's request. Do not resubmit the rejected proposal unchanged.",
                                "option_id": params.option_id,
                                "user_request": answer_text,
                                "rejected_proposal_omitted": rejected.is_none(),
                                "rejected_proposal": rejected,
                            })
                            .to_string()
                            .as_bytes(),
                        )?)
                    } else {
                        None
                    };
                    for task in snapshot
                        .tasks
                        .iter()
                        .filter(|t| decision.affected_task_ids.contains(&t.id))
                    {
                        if task.active_run_id.is_none()
                            && (task.state == TaskState::AwaitingInput
                                || decision.kind == DecisionKind::Plan)
                        {
                            if task.state == TaskState::Succeeded
                                && decision.kind == DecisionKind::Plan
                            {
                                // A revision request gets a new plan task; the
                                // successful earlier planning run stays immutable.
                                let mut next = task.clone();
                                next.id = Id::generate();
                                next.depends_on = vec![];
                                next.parent_task_id = None;
                                next.ordinal =
                                    snapshot.tasks.iter().map(|t| t.ordinal).max().unwrap_or(0) + 1;
                                next.attempt_count = 0;
                                next.workspace_id = None;
                                next.contract.objective_ref =
                                    revision_objective.clone().unwrap_or_else(|| body.clone());
                                next.state = TaskState::Ready;
                                next.created_at = term_storage::time::now_iso8601();
                                next.updated_at = next.created_at.clone();
                                transition.upserts.push(Entity::Task(Box::new(next)));
                            } else {
                                let mut next = task.clone();
                                next.state = TaskState::Ready;
                                next.blocked_code = None;
                                if let Some(fingerprint) = reply_fingerprint.take() {
                                    next.pending_binding_fingerprint = Some(fingerprint);
                                }
                                next.updated_at = term_storage::time::now_iso8601();
                                transition.upserts.push(Entity::Task(Box::new(next)));
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        let applied = self
            .apply_timed_transition(transition)
            .map_err(Self::store_error)?;
        Ok(super::service::Handled {
            result: serde_json::to_value(&applied.result).unwrap_or(serde_json::Value::Null),
            notify: Some((mission.id.clone(), applied.result.revision.get())),
        })
    }

    /// mission.task.control: cancel/retry with state validation; reassign
    /// requires the old run to be terminal first (05 §8 table).
    pub(crate) fn task_control(
        &self,
        params: &serde_json::Value,
    ) -> Result<super::service::Handled, MissionRpcError> {
        let params: term_contracts::mission::rpc::MissionTaskControlParams =
            serde_json::from_value(params.clone()).map_err(|e| {
                MissionRpcError::new(
                    MissionErrorCode::InvalidArgument,
                    format!("params mismatch: {e}"),
                )
            })?;
        let snapshot = super::workflow::load_entities(&self.storage, &params.mission_id)?;
        let mission = snapshot.mission.clone();
        if matches!(
            mission.state,
            term_contracts::mission::types::MissionState::Completed
                | term_contracts::mission::types::MissionState::Cancelled
                | term_contracts::mission::types::MissionState::Failed
        ) {
            return Err(MissionRpcError::new(
                MissionErrorCode::InvalidState,
                "cannot change tasks in a terminal mission",
            ));
        }
        let task = snapshot
            .tasks
            .iter()
            .find(|t| t.id == params.task_id)
            .cloned();
        let live_run = snapshot
            .runs
            .iter()
            .find(|r| r.task_id == params.task_id && r.holds_execution_slot())
            .cloned();
        let mut task = task.ok_or_else(|| {
            MissionRpcError::new(
                MissionErrorCode::NotFound,
                format!("task {} not found", params.task_id),
            )
        })?;
        use term_contracts::mission::rpc::TaskControlAction;
        let binding_revision = params
            .expected_binding_revision
            .as_ref()
            .map(U64String::get);
        if binding_revision.is_some()
            && (params.binding_id.is_none() || params.action == TaskControlAction::Cancel)
        {
            return Err(MissionRpcError::new(
                MissionErrorCode::InvalidArgument,
                "expected_binding_revision requires a selected binding",
            ));
        }
        let mut run_upserts = Vec::new();
        let mut outbox = Vec::new();
        match params.action {
            TaskControlAction::Cancel => {
                if task.state.is_terminal() {
                    return Err(MissionRpcError::new(
                        MissionErrorCode::InvalidState,
                        "task is already terminal",
                    ));
                }
                if let Some(run) = &live_run {
                    let (next, released, intent) =
                        super::outbox::prepare_cancel(run, &snapshot.workspaces, &self.now_iso());
                    run_upserts.extend(released);
                    if !next.holds_execution_slot() {
                        task.active_run_id = None;
                    }
                    run_upserts.push(Entity::Run(Box::new(next)));
                    outbox.extend(intent);
                }
                task.state = TaskState::Cancelled;
                task.pending_binding_fingerprint = None;
                task.dispatch_after_unix_ms = None;
                task.updated_at = self.now_iso();
            }
            TaskControlAction::Retry => {
                let selection = params.binding_id.as_ref().map(|id| (id, binding_revision));
                task = self.retry_failed_task(&snapshot, &task, selection)?;
            }
            TaskControlAction::Reassign => {
                if mission.state == term_contracts::mission::types::MissionState::Stopping {
                    return Err(MissionRpcError::new(
                        MissionErrorCode::InvalidState,
                        "cannot reassign while mission cleanup is in progress",
                    ));
                }
                let new_binding = params.binding_id.clone().ok_or_else(|| {
                    MissionRpcError::new(
                        MissionErrorCode::InvalidArgument,
                        "reassign needs binding_id",
                    )
                })?;
                let assigning_integrator = task.integration.is_some()
                    && task.state == TaskState::Failed
                    && snapshot.decisions.iter().any(|d| {
                        d.kind == DecisionKind::Conflict
                            && d.state == DecisionState::Open
                            && d.requesting_run_id.as_ref().is_some_and(|id| {
                                snapshot
                                    .runs
                                    .iter()
                                    .any(|r| &r.id == id && r.task_id == task.id)
                            })
                    });
                if task.state.is_terminal() && !assigning_integrator {
                    return Err(MissionRpcError::new(
                        MissionErrorCode::InvalidState,
                        "cannot reassign a terminal task",
                    ));
                }
                if let Some(run) = &live_run {
                    return Err(MissionRpcError::new(
                        MissionErrorCode::InvalidState,
                        format!("live run {} must end before reassign", run.id),
                    ));
                }
                let target = self.validate_task_binding(&mission, &task, &new_binding)?;
                task.pending_binding_fingerprint =
                    Some(Self::checked_launch_fingerprint(&target, binding_revision)?);
                task.binding_id = Some(new_binding);
                // Explicit assignment confirms the current target, even for the same ID.
                // The scheduler still checks dependencies, approvals and capacity.
                if Self::blocked_by_binding(&task) {
                    task.state = TaskState::Ready;
                    task.blocked_code = None;
                    task.dispatch_after_unix_ms = None;
                }
                task.updated_at = self.now_iso();
            }
        }
        let mut next_mission = mission.clone();
        if matches!(
            params.action,
            TaskControlAction::Cancel | TaskControlAction::Retry
        ) {
            run_upserts.extend(super::failures::obsolete_failure_decisions(
                &mut next_mission,
                &snapshot.decisions,
                &task.id,
            ));
        }
        next_mission.revision =
            U64String::new(params.expected_revision.get() + 1).expect("fits SQLite bound");
        next_mission.updated_at = self.now_iso();
        let params_json = serde_json::to_value(&params).unwrap_or(serde_json::Value::Null);
        run_upserts.insert(0, Entity::Mission(Box::new(next_mission)));
        run_upserts.push(Entity::Task(Box::new(task)));
        let transition = ApplyMissionTransition {
            request_id: params.request_id.clone(),
            method: "mission.task.control".into(),
            fingerprint: Self::fingerprint("mission.task.control", &params_json),
            mission_id: params.mission_id.clone(),
            mode: ApplyMode::Mutate {
                expected_revision: params.expected_revision.get(),
            },
            transaction_id: Id::generate(),
            event_type: MissionEventType::Changed,
            upserts: run_upserts,
            deletes: Vec::new(),
            changes_ref: None,
            outbox,
            outbox_updates: Vec::new(),
            adopt_staged_artifacts: Vec::new(),
            created_at: self.now_iso(),
        };
        let applied = self
            .apply_timed_transition(transition)
            .map_err(Self::store_error)?;
        Ok(super::service::Handled {
            result: serde_json::to_value(&applied.result).unwrap_or(serde_json::Value::Null),
            notify: Some((params.mission_id.clone(), applied.result.revision.get())),
        })
    }
}
