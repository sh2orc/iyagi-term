//! Mission scheduling decisions (02 §6): pure selection over the snapshot.
//! Execution order: running missions only, round-robin between missions,
//! oldest-ready within a mission, then dependency/decision/policy/binding
//! gates and the global/mission/binding run caps. Simple slot shortage
//! keeps the task `ready` (queue reason only); hard policy or dependency
//! failures mark `blocked`.

use std::collections::HashMap;

use term_contracts::mission::types::{
    DecisionState, Id, MissionState, Policy, Run, RunState, Task, TaskState,
};

/// defaults.json caps (08 §2 table): global 8 / binding 2. The per-mission
/// default of 4 is `policy.max_parallel_runs`, which a user may raise up to
/// `policy_ceiling.max_parallel_runs` (8, 02 §9); this bound is that ceiling.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CapLimits {
    pub global_runs: usize,
    pub per_mission_runs: usize,
    pub per_binding_runs: usize,
}

impl Default for CapLimits {
    fn default() -> Self {
        CapLimits {
            global_runs: 8,
            per_mission_runs: 8,
            per_binding_runs: 2,
        }
    }
}

/// Why a ready task was not dispatched this tick (observable queue reason).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SkipReason {
    GlobalCapFull,
    MissionCapFull,
    BindingCapFull { binding_id: Id },
    OpenBlockingDecision { decision_id: Id },
    MissionPausing,
    MissionStopping,
    AwaitingDependency { task_id: Id },
    MissingBinding,
    AttemptLimit,
}

/// The scheduler's verdict for one candidate task.
#[derive(Debug, Clone, PartialEq)]
pub enum DispatchVerdict {
    Dispatch(DispatchChoice),
    Skip(SkipReason),
}

/// A dispatch the daemon must turn into prepared Run + outbox rows.
#[derive(Debug, Clone, PartialEq)]
pub struct DispatchChoice {
    pub mission_id: Id,
    pub task_id: Id,
    /// Deterministic verification tasks do not use a provider binding.
    pub binding_id: Option<Id>,
    /// New attempt number (task.attempt_count + 1).
    pub attempt: u32,
}

/// One mission's projection slice the scheduler needs.
pub struct MissionSlice<'a> {
    pub mission_id: Id,
    pub state: MissionState,
    pub policy: &'a Policy,
    pub ready_tasks: Vec<&'a Task>,
    /// Every Run of the mission, for [`super::retry::attempts_spent`].
    pub runs: &'a [Run],
    pub live_runs: Vec<(Id, Option<Id>)>, // (run_id, binding_id)
    pub open_blocking_decisions: Vec<Id>,
    /// Round-robin position bookkeeping key (updated by the daemon).
    pub fairness_cursor: usize,
}

/// Preview with no external gates. Production uses `try_dispatch_with` so
/// resource waits cannot claim slots that another task could use.
pub fn select_dispatches(
    slices: &mut [MissionSlice<'_>],
    caps: CapLimits,
) -> Vec<(DispatchChoice, DispatchVerdict)> {
    let mut results = Vec::new();
    try_dispatch_with(slices, caps, |choice, skip| {
        let verdict = match skip {
            Some(reason) => DispatchVerdict::Skip(reason),
            None => DispatchVerdict::Dispatch(choice.clone()),
        };
        results.push((choice.clone(), verdict));
        Ok::<_, std::convert::Infallible>(DispatchOutcome::Committed)
    })
    .unwrap();
    results
}

/// The caller owns the transaction. Only a committed Run and start intent
/// consume capacity. All other outcomes expire at the end of this pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DispatchOutcome {
    Committed,
    /// The candidate alone was blocked, e.g. by its cost or provider quota.
    Deferred,
    /// The host cannot currently take this kind of work on this binding.
    /// Avoid reloading the same mission for every identical request.
    ResourceWait,
    /// A concurrent mutation invalidated this mission's projection.
    RefreshMission,
}

/// Visit each candidate at most once in rotating order. A refusal leaves
/// room for a different candidate in the same round. A skip is informational:
/// the visitor may persist a hard block but cannot convert it into a start.
pub fn try_dispatch_with<E>(
    slices: &mut [MissionSlice<'_>],
    caps: CapLimits,
    mut visit: impl FnMut(&DispatchChoice, Option<SkipReason>) -> Result<DispatchOutcome, E>,
) -> Result<usize, E> {
    let mut global_live = 0;
    let mut binding_live: HashMap<Id, usize> = HashMap::new();
    let mut cursors = Vec::with_capacity(slices.len());
    for slice in slices.iter() {
        // Pausing, stopping and unknown runs still own their slots.
        global_live += slice.live_runs.len();
        for (_, binding) in &slice.live_runs {
            if let Some(binding) = binding {
                *binding_live.entry(binding.clone()).or_default() += 1;
            }
        }
        cursors.push((slice.fairness_cursor, slice.ready_tasks.len()));
    }
    let mut held = std::collections::HashSet::new();
    let mut committed = 0;
    loop {
        let before = committed;
        for (slice, (cursor, remaining)) in slices.iter_mut().zip(&mut cursors) {
            if slice.state != MissionState::Running {
                continue;
            }
            while *remaining > 0 {
                *remaining -= 1;
                let index = *cursor % slice.ready_tasks.len();
                *cursor = index + 1;
                let task = slice.ready_tasks[index];
                let choice = DispatchChoice {
                    mission_id: slice.mission_id.clone(),
                    task_id: task.id.clone(),
                    binding_id: task.execution_binding_id().cloned(),
                    attempt: task.attempt_count.saturating_add(1),
                };
                let skip = evaluate(task, slice, global_live, &binding_live, caps);
                let key = (
                    slice.mission_id.clone(),
                    task.kind,
                    choice.binding_id.clone(),
                );
                if skip.is_none() && held.contains(&key) {
                    continue;
                }
                let eligible = skip.is_none();
                match visit(&choice, skip)? {
                    DispatchOutcome::RefreshMission => {
                        *remaining = 0;
                        break;
                    }
                    DispatchOutcome::ResourceWait if eligible => {
                        held.insert(key);
                        continue;
                    }
                    DispatchOutcome::Committed if eligible => {}
                    _ => continue,
                }
                // Removing the winner shifts its successor into the same index.
                slice.ready_tasks.remove(index);
                *cursor = index;
                slice.fairness_cursor = index % slice.ready_tasks.len().max(1);
                if let Some(binding) = &choice.binding_id {
                    *binding_live.entry(binding.clone()).or_default() += 1;
                }
                slice.live_runs.push((choice.task_id, choice.binding_id));
                global_live += 1;
                committed += 1;
                break;
            }
        }
        if committed == before || global_live >= caps.global_runs {
            return Ok(committed);
        }
    }
}

fn evaluate(
    task: &Task,
    slice: &MissionSlice<'_>,
    global_live: usize,
    binding_live: &HashMap<Id, usize>,
    caps: CapLimits,
) -> Option<SkipReason> {
    if let Some(decision_id) = slice.open_blocking_decisions.first() {
        return Some(SkipReason::OpenBlockingDecision {
            decision_id: decision_id.clone(),
        });
    }
    if super::retry::attempts_spent(task, slice.runs) >= slice.policy.max_attempts_per_task {
        return Some(SkipReason::AttemptLimit);
    }
    if task.binding_id.is_none()
        && task.kind != term_contracts::mission::types::TaskKind::Verify
        && !task.is_deterministic_integration()
    {
        return Some(SkipReason::MissingBinding);
    }
    if global_live >= caps.global_runs {
        return Some(SkipReason::GlobalCapFull);
    }
    let mission_cap = (slice.policy.max_parallel_runs as usize).min(caps.per_mission_runs);
    if slice.live_runs.len() >= mission_cap {
        return Some(SkipReason::MissionCapFull);
    }
    if let Some(binding) = task.execution_binding_id() {
        if binding_live.get(binding).copied().unwrap_or(0) >= caps.per_binding_runs {
            return Some(SkipReason::BindingCapFull {
                binding_id: binding.clone(),
            });
        }
    }
    None
}

/// Task readiness (02 §3 planned → ready): dependencies succeeded and no
/// blocking reason. Pure helper the daemon's snapshot builder uses.
pub fn task_is_ready(
    task: &Task,
    tasks: &HashMap<Id, TaskState>,
    open_blocking_decisions: &[Id],
) -> bool {
    if !matches!(
        task.state,
        TaskState::Planned | TaskState::Ready | TaskState::Blocked
    ) || task.active_run_id.is_some()
    {
        return false;
    }
    if !open_blocking_decisions.is_empty() {
        return false;
    }
    if task.state == TaskState::Blocked
        && !matches!(
            task.blocked_code.as_deref(),
            None | Some("awaiting_dependency" | "dependency_failed" | "resume_pending")
        )
    {
        return false;
    }
    task.depends_on.iter().all(|dep| {
        tasks
            .get(dep)
            .map(|state| matches!(state, TaskState::Succeeded))
            .unwrap_or(false)
    })
}

/// Live-run counting helper (RunState::is_live mirrors the SQL partial
/// index).
pub fn count_live(runs: &[RunState]) -> usize {
    runs.iter().filter(|state| state.is_live()).count()
}

/// Decision openness (the mission's open_decision_count source).
pub fn open_blocking(decisions: &[(Id, DecisionState, bool)]) -> Vec<Id> {
    decisions
        .iter()
        .filter(|(_, state, blocking)| *state == DecisionState::Open && *blocking)
        .map(|(id, _, _)| id.clone())
        .collect()
}
