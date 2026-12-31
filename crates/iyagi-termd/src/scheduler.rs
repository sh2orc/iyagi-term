//! Scheduler pump (250 ms tick): `WorkloadQueue::pick_next` with a live
//! admission closure that reserves atomically, then starts admitted
//! workloads; bypassed heads keep their wait reasons for the UI
//! (spec `03-resources.md` §3 — head-of-line bypass).

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use term_contracts::ids::WorkloadId;
use term_contracts::launch::{LaunchMode, LaunchPolicy};
use term_contracts::snapshot::QueueReason;
use term_contracts::state::WorkloadState;
use term_core::{reservation::ResourceWaiter, AdmissionRequest};

use crate::orchestrator;
use crate::state::DaemonState;

/// Run the scheduler loop on a dedicated thread until shutdown.
/// Supervised loop body (`supervisor::spawn_supervised`).
pub fn run(state: Arc<DaemonState>) {
    // 종료 신호 수신기는 루프 밖에서 한 번만 만든다(틱마다
    // `watch::Receiver`를 새로 할당하던 낭비를 없앤다).
    let shutdown = state.shutdown.subscribe();
    let mut turns = HashMap::new();
    loop {
        if *shutdown.borrow() {
            return;
        }
        let mut expired = state.ledger.expired_terminals();
        {
            let entries = state.workloads.lock().unwrap_or_else(|p| p.into_inner());
            let now = std::time::Instant::now();
            expired.extend(entries.iter().filter_map(|(id, entry)| {
                let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
                guard
                    .shell_deadline
                    .filter(|at| now >= *at)
                    .map(|_| id.clone())
            }));
        }
        for id in expired {
            if state.workload_entry(&id).is_some_and(|entry| {
                let status = entry.lock().unwrap_or_else(|p| p.into_inner()).state;
                status == WorkloadState::Running
            }) {
                let _ = orchestrator::cancel_workload_with_force(state.clone(), &id, true);
            }
        }
        tick_queue(&state, &mut turns);
        std::thread::sleep(state.config.scheduler_interval);
    }
}

#[cfg(test)]
pub(crate) fn tick(state: &Arc<DaemonState>) {
    tick_queue(state, &mut HashMap::new());
}

fn tick_queue(state: &Arc<DaemonState>, turns: &mut HashMap<WorkloadId, ResourceWaiter>) {
    // A smaller candidate must not overwrite the priority or FIFO position
    // of the head it bypasses. Cancelled entries lose their tickets.
    if !turns.is_empty() {
        let queued = state.queue.snapshot();
        turns.retain(|id, _| queued.iter().any(|entry| &entry.workload_id == id));
    }
    retry_failed_starting(state, std::time::Instant::now());
    let host = state.admission_host();
    let mut queue_changed = false;

    let mut evaluated = HashSet::new();
    let (outcome, picked_slot) = state.queue.pick_next_with_slot(|candidate| {
        evaluated.insert(candidate.workload_id.clone());
        let Some(entry) = state.workload_entry(candidate.workload_id) else {
            // Unknown entry: drop it from the queue as unadmissible forever.
            return QueueReason::ResourceUnschedulable;
        };
        let (requested, mode) = {
            let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            (guard.requested_policy.clone(), guard.mode)
        };
        if mode != LaunchMode::Managed {
            return QueueReason::ResourceUnschedulable;
        }
        // 원래 요청을 지금 호스트에 맞춰 다시 줄인다: 받을 수 없을 만큼 큰 요청은 여유가
        // 생기는 대로(단, 예산의 절반 이상으로) 시작하고, 실행 때 호스트 크기를 몰라
        // 줄이지 못한 요청도 여기서 맞춘다(그대로 두면 매 틱 RESOURCE_UNSCHEDULABLE로
        // 대기열에 남는다).
        let waiter = turns
            .entry(candidate.workload_id.clone())
            .or_insert_with(|| state.ledger.waiter());
        waiter.set_options(term_core::reservation::ReservationOptions {
            priority: candidate.effective_priority,
            ..Default::default()
        });
        match reserve_with_turn(state, &host, candidate.workload_id, &requested, waiter) {
            Ok(policy) => {
                // 예약한 값이 이 실행의 유효 정책이다(스냅샷과 시작 경로가 읽는다).
                let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
                if guard.policy != policy {
                    if let Some(descriptor) = guard.descriptor.as_mut() {
                        descriptor.policy = policy.clone();
                    }
                    guard.policy = policy;
                }
                QueueReason::Admit
            }
            Err(term_core::CoreError::AdmissionDenied { reason }) => reason,
            Err(error) => {
                tracing::warn!(workload = %candidate.workload_id, %error, "admission failed; retrying");
                QueueReason::WaitTelemetry
            }
        }
    });

    settle_tickets(turns, &outcome, &evaluated);
    for skipped in &outcome.skipped {
        // Record the wait reason (storage + registry) when it changed.
        let changed = state
            .workload_entry(&skipped.workload_id)
            .map(|entry| {
                let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
                let different = guard.queue_reason != Some(skipped.reason);
                guard.queue_reason = Some(skipped.reason);
                different
            })
            .unwrap_or(false);
        if changed {
            let _ = state
                .storage
                .set_queue_reason(&skipped.workload_id, Some(skipped.reason));
            queue_changed = true;
        }
    }

    if let Some(picked) = outcome.picked {
        queue_changed = true;
        let _ = state
            .storage
            .set_queue_reason(&picked.workload_id, Some(QueueReason::Admit));
        if let Some(slot) = picked_slot {
            start_one(Arc::clone(state), &picked, slot);
        }
    }

    if queue_changed {
        state.broadcast_queue_changed();
    }
}

/// A picked entry owns its reservation. An entry the starved head keeps
/// unevaluated cannot take the capacity its ticket holds a place for in the
/// shared ledger, so both lose their ticket; a queued entry gets a new one the
/// next time a pass evaluates it.
fn settle_tickets(
    turns: &mut HashMap<WorkloadId, ResourceWaiter>,
    outcome: &term_core::queue::PickOutcome,
    evaluated: &HashSet<WorkloadId>,
) {
    turns.retain(|id, _| {
        outcome
            .picked
            .as_ref()
            .is_none_or(|picked| picked.workload_id != *id)
            && (evaluated.contains(id)
                || !outcome.skipped.iter().any(|entry| &entry.workload_id == id))
    });
}

/// Retry at most one failed interruption per tick, without launching a job.
pub(crate) fn retry_failed_starting(state: &Arc<DaemonState>, now: std::time::Instant) {
    let due = {
        let registry = state.workloads.lock().unwrap_or_else(|p| p.into_inner());
        registry.iter().find_map(|(id, entry)| {
            let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            guard
                .starting_recovery_at
                .filter(|at| *at <= now)
                .map(|_| id.clone())
        })
    };
    if let Some(id) = due {
        orchestrator::retry_queued_starting_failure(state, &id, now);
    }
}

#[cfg(test)]
fn reserve_queued(
    state: &DaemonState,
    host: &term_core::AdmissionHost,
    workload_id: &WorkloadId,
    requested: &LaunchPolicy,
) -> Result<LaunchPolicy, term_core::CoreError> {
    reserve_with_turn(
        state,
        host,
        workload_id,
        requested,
        &mut state.ledger.waiter(),
    )
}

fn reserve_with_turn(
    state: &DaemonState,
    host: &term_core::AdmissionHost,
    workload_id: &WorkloadId,
    requested: &LaunchPolicy,
    waiter: &mut ResourceWaiter,
) -> Result<LaunchPolicy, term_core::CoreError> {
    let policy = orchestrator::fit_policy_to_host(state, host, requested);
    let request = AdmissionRequest::from(&policy);
    // Fitting may use the earlier sample, but the final admission decision
    // must use telemetry read after acquiring the reservation ledger lock.
    waiter.acquire_terminal(workload_id.clone(), request, || state.admission_host())?;
    Ok(policy)
}

/// Start one admitted workload on its own thread (the pipeline blocks on
/// PTY/gate IO).
fn start_one(
    state: Arc<DaemonState>,
    picked: &term_contracts::snapshot::QueueEntry,
    slot: term_core::queue::QueueSlot<'_, term_core::MonotonicClock>,
) {
    let workload_id: WorkloadId = picked.workload_id.clone();
    // Verify it is still QUEUED before handing it to the pipeline.
    let valid = state
        .workload_entry(&workload_id)
        .map(|entry| entry.lock().unwrap_or_else(|p| p.into_inner()).state == WorkloadState::Queued)
        .unwrap_or(false);
    if !valid {
        orchestrator::release_reservation(&state, &workload_id);
        return;
    }
    // Spawn failure must not leave an invisible QUEUED workload.
    let worker_state = Arc::clone(&state);
    let worker_workload = workload_id.clone();
    let spawn_result = std::thread::Builder::new()
        .name(format!("launch-{workload_id}"))
        .spawn(move || orchestrator::start_admitted(worker_state, worker_workload));
    if let Err(error) = spawn_result {
        tracing::error!(workload = %workload_id, %error, "launch worker spawn failed");
        restore_after_spawn_failure(&state, &workload_id, slot);
    }
}

fn restore_after_spawn_failure(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    slot: term_core::queue::QueueSlot<'_, term_core::MonotonicClock>,
) {
    let restored = slot.commit();
    orchestrator::release_reservation(state, workload_id);
    if restored {
        if let Err(error) = state.storage.set_queue_reason(workload_id, None) {
            tracing::warn!(workload = %workload_id, %error, "could not clear queue admit reason");
        }
        if let Some(entry) = state.workload_entry(workload_id) {
            let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            if guard.state == WorkloadState::Queued {
                guard.queue_reason = None;
            }
        }
        state.broadcast_queue_changed();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use term_contracts::ids::RequestId;
    use term_contracts::launch::Priority;

    #[test]
    fn model_call_and_terminal_queue_use_one_daemon_budget() {
        use term_contracts::metrics::{Metric, PressureLevel};
        use term_contracts::U64String;
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let mut host = state.host.lock().unwrap().0.clone().unwrap();
        host.physical_total_bytes = Metric::measured("test", U64String::new(16 << 30).unwrap());
        host.physical_available_bytes = Metric::measured("test", U64String::new(12 << 30).unwrap());
        *state.host.lock().unwrap() = (Some(host), state.now_ms());
        *state.pressure_level.lock().unwrap() = PressureLevel::Normal;
        assert!(Arc::ptr_eq(
            &state,
            &state.providers.daemon.get().unwrap().upgrade().unwrap()
        ));
        assert!(Arc::ptr_eq(
            &state,
            &state.gateway.daemon.get().unwrap().upgrade().unwrap()
        ));
        let model = state.model_lease().unwrap();
        let mut turn = state.ledger.waiter();
        let id = WorkloadId::generate();
        let request = AdmissionRequest {
            reservation_bytes: 1,
            cpu_slots: state.ledger.config().cpu_slot_capacity(),
        };
        assert!(turn
            .acquire_terminal(id.clone(), request, || state.admission_host())
            .is_err());
        drop(model);
        assert!(state.model_lease().is_err());
        turn.acquire_terminal(id.clone(), request, || state.admission_host())
            .unwrap();
        assert!(state.model_lease().is_err());
        assert!(state.ledger.release(&id));
        assert!(state.model_lease().is_ok());
        assert_eq!(state.ledger.active_count(), 0);
    }

    #[test]
    fn queued_admission_rechecks_pressure_after_waiting_for_ledger() {
        use std::sync::mpsc;
        use std::time::Duration;
        use term_contracts::launch::Enforcement;
        use term_contracts::metrics::{Metric, PressureLevel};
        use term_contracts::U64String;

        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let mut host = state.host.lock().unwrap().0.clone().unwrap();
        host.physical_total_bytes = Metric::measured("test", U64String::new(16 << 30).unwrap());
        host.physical_available_bytes = Metric::measured("test", U64String::new(12 << 30).unwrap());
        *state.host.lock().unwrap() = (Some(host), state.now_ms());
        *state.pressure_level.lock().unwrap() = PressureLevel::Normal;
        let captured = state.admission_host();
        let policy = LaunchPolicy {
            reservation_bytes: U64String::new(1 << 20).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        };
        let (locked_tx, locked_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let blocker_state = Arc::clone(&state);
        let blocker = std::thread::spawn(move || {
            blocker_state.ledger.try_admit_and_reserve_revalidated(
                WorkloadId::generate(),
                AdmissionRequest {
                    reservation_bytes: 0,
                    cpu_slots: 0,
                },
                || {
                    locked_tx.send(()).unwrap();
                    release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                    None
                },
            )
        });
        locked_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let id = WorkloadId::generate();
        let worker_state = Arc::clone(&state);
        let worker_id = id.clone();
        let worker_policy = policy.clone();
        let worker = std::thread::spawn(move || {
            reserve_queued(&worker_state, &captured, &worker_id, &worker_policy)
        });
        *state.pressure_level.lock().unwrap() = PressureLevel::Critical;
        release_tx.send(()).unwrap();
        blocker.join().unwrap().unwrap_err();
        let result = worker.join().unwrap();
        assert!(matches!(
            result,
            Err(term_core::CoreError::AdmissionDenied {
                reason: QueueReason::WaitHostPressure
            })
        ));
        assert!(!state.ledger.is_active(&id));

        *state.pressure_level.lock().unwrap() = PressureLevel::Normal;
        {
            let mut sample = state.host.lock().unwrap();
            sample.0.as_mut().unwrap().physical_available_bytes =
                Metric::measured("test", U64String::new(1 << 30).unwrap());
            sample.1 = state.now_ms();
        }
        assert!(matches!(
            reserve_queued(&state, &captured, &id, &policy),
            Err(term_core::CoreError::AdmissionDenied {
                reason: QueueReason::WaitMemoryHeadroom
            })
        ));
        assert!(!state.ledger.is_active(&id));
        {
            let mut sample = state.host.lock().unwrap();
            sample.0.as_mut().unwrap().physical_available_bytes =
                Metric::measured("test", U64String::new(12 << 30).unwrap());
            sample.1 = state.now_ms();
        }
        state
            .reconciliation_required
            .store(true, std::sync::atomic::Ordering::Release);
        assert!(matches!(
            reserve_queued(&state, &captured, &id, &policy),
            Err(term_core::CoreError::AdmissionDenied {
                reason: QueueReason::WaitTelemetry
            })
        ));
        assert!(!state.ledger.is_active(&id));
        state
            .reconciliation_required
            .store(false, std::sync::atomic::Ordering::Release);
        assert!(reserve_queued(&state, &captured, &id, &policy).is_ok());
        assert!(state.ledger.release(&id));
    }

    #[test]
    fn spawn_failure_restores_reserved_queue_slot_and_releases_resources() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let workload = WorkloadId::generate();
        state
            .queue
            .enqueue(workload.clone(), RequestId::generate(), Priority(1))
            .unwrap();
        for _ in 1..state.queue.config().max_entries {
            state
                .queue
                .enqueue(WorkloadId::generate(), RequestId::generate(), Priority(1))
                .unwrap();
        }
        state.ledger.reserve(workload.clone(), 1024, 1).unwrap();
        let (outcome, slot) = state.queue.pick_next_with_slot(|candidate| {
            if candidate.workload_id == &workload {
                QueueReason::Admit
            } else {
                QueueReason::WaitConcurrency
            }
        });
        assert_eq!(outcome.picked.unwrap().workload_id, workload);
        assert!(state
            .queue
            .enqueue(WorkloadId::generate(), RequestId::generate(), Priority(1))
            .is_err());
        restore_after_spawn_failure(&state, &workload, slot.unwrap());
        assert!(!state.ledger.is_active(&workload));
        assert_eq!(state.queue.len(), state.queue.config().max_entries as usize);
        assert!(state
            .queue
            .snapshot()
            .iter()
            .any(|entry| entry.workload_id == workload));
    }

    /// A 16 GiB host with 12 GiB available, as the scheduler sees it.
    fn roomy_host(state: &DaemonState) {
        use term_contracts::metrics::{Metric, PressureLevel};
        use term_contracts::U64String;
        let gib = 1u64 << 30;
        let mut host = state.host.lock().unwrap().0.clone().unwrap();
        host.physical_total_bytes = Metric::measured("test", U64String::new(16 * gib).unwrap());
        host.physical_available_bytes = Metric::measured("test", U64String::new(12 * gib).unwrap());
        *state.host.lock().unwrap() = (Some(host), state.now_ms());
        *state.pressure_level.lock().unwrap() = PressureLevel::Normal;
    }

    /// One pass the way `tick_queue` runs it: each entry it evaluates tries its
    /// reservation through one ledger ticket kept across passes, then
    /// `settle_tickets` keeps the books. Returns the pass and what it evaluated.
    fn scheduler_pass(
        state: &DaemonState,
        queue: &term_core::queue::WorkloadQueue<term_core::FakeClock>,
        turns: &mut HashMap<WorkloadId, ResourceWaiter>,
        requests: &HashMap<WorkloadId, AdmissionRequest>,
    ) -> (
        term_core::queue::PickOutcome,
        std::collections::HashSet<WorkloadId>,
    ) {
        let mut evaluated = std::collections::HashSet::new();
        let (outcome, _slot) = queue.pick_next_with_slot(|candidate| {
            evaluated.insert(candidate.workload_id.clone());
            let waiter = turns
                .entry(candidate.workload_id.clone())
                .or_insert_with(|| state.ledger.waiter());
            waiter.set_options(term_core::reservation::ReservationOptions {
                priority: candidate.effective_priority,
                ..Default::default()
            });
            match waiter.acquire_terminal(
                candidate.workload_id.clone(),
                requests[candidate.workload_id],
                || state.admission_host(),
            ) {
                Ok(_) => QueueReason::Admit,
                Err(term_core::CoreError::AdmissionDenied { reason }) => reason,
                Err(_) => QueueReason::WaitTelemetry,
            }
        });
        // No launch thread here: a picked entry gives its reservation back.
        if let Some(picked) = &outcome.picked {
            state.ledger.release(&picked.workload_id);
        }
        settle_tickets(turns, &outcome, &evaluated);
        (outcome, evaluated)
    }

    type StarvedHeadQueue = (
        term_core::queue::WorkloadQueue<term_core::FakeClock>,
        term_core::FakeClock,
        WorkloadId,
        WorkloadId,
        HashMap<WorkloadId, AdmissionRequest>,
        WorkloadId,
        HashMap<WorkloadId, ResourceWaiter>,
    );

    /// A managed terminal queue whose big head outlasts the bypass limit.
    /// Returns the queue, its clock, the big and the small workload, and the
    /// long-lived owner the big request cannot share the budget with.
    fn starved_head_queue(state: &DaemonState) -> StarvedHeadQueue {
        use term_core::queue::HOL_BYPASS_LIMIT_MS;
        use term_core::FakeClock;
        let gib = 1u64 << 30;
        let config = state.ledger.config();
        let budget = config.managed_budget_bytes(16 * gib);
        let requests = HashMap::from([
            (
                WorkloadId::generate(),
                AdmissionRequest {
                    reservation_bytes: budget / 2 + budget / 8,
                    cpu_slots: 1,
                },
            ),
            (
                WorkloadId::generate(),
                AdmissionRequest {
                    reservation_bytes: gib / 4,
                    cpu_slots: 1,
                },
            ),
        ]);
        let big = requests
            .iter()
            .find(|(_, request)| request.reservation_bytes > budget / 2)
            .map(|(id, _)| id.clone())
            .unwrap();
        let small = requests
            .iter()
            .find(|(_, request)| request.reservation_bytes == gib / 4)
            .map(|(id, _)| id.clone())
            .unwrap();
        // Half the budget is taken for as long as the test runs; the rest of
        // the concurrency cap is held only until the head has starved.
        let owner = WorkloadId::generate();
        let fillers: Vec<_> = (1..config.managed_concurrency)
            .map(|_| WorkloadId::generate())
            .collect();
        roomy_host(state);
        state.ledger.reserve(owner.clone(), budget / 2, 1).unwrap();
        for filler in &fillers {
            state.ledger.reserve(filler.clone(), 1, 0).unwrap();
        }
        let clock = FakeClock::new();
        let queue = term_core::queue::WorkloadQueue::new(
            term_core::QueueConfig::from_defaults(&state.config.defaults),
            clock.clone(),
        );
        queue
            .enqueue(big.clone(), RequestId::generate(), Priority(1))
            .unwrap();
        clock.advance(1_000);
        queue
            .enqueue(small.clone(), RequestId::generate(), Priority(1))
            .unwrap();
        let mut turns = HashMap::new();
        // Both are refused on the concurrency cap, which nobody may bypass,
        // and each keeps its ticket in the shared ledger.
        let (outcome, _) = scheduler_pass(state, &queue, &mut turns, &requests);
        assert_eq!(outcome.skipped.len(), 2);
        assert!(outcome
            .skipped
            .iter()
            .all(|entry| entry.reason == QueueReason::WaitConcurrency));
        clock.advance(HOL_BYPASS_LIMIT_MS);
        for filler in &fillers {
            assert!(state.ledger.release(filler));
        }
        roomy_host(state);
        // One slot is free. The big request is short of reservation budget and
        // has waited past the bypass limit, so the small one behind it is no
        // longer evaluated.
        let (outcome, evaluated) = scheduler_pass(state, &queue, &mut turns, &requests);
        assert!(outcome.picked.is_none(), "{outcome:?}");
        assert_eq!(outcome.skipped.len(), 2);
        assert!(outcome
            .skipped
            .iter()
            .all(|entry| entry.reason == QueueReason::WaitReservationBudget));
        assert_eq!(
            evaluated.iter().collect::<Vec<_>>(),
            vec![&big],
            "the entry behind the starved head is not evaluated"
        );
        (queue, clock, big, small, requests, owner, turns)
    }

    /// A model call that fits must not wait behind an entry the starved head
    /// keeps unevaluated: that entry never takes the capacity, so the host
    /// would idle while Auto Input and missions are refused.
    #[test]
    fn an_entry_the_starved_head_keeps_waiting_holds_no_place_in_the_shared_ledger() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        // The owner below holds a CPU slot and the model call needs another:
        // a 3-core runner has only one.
        let state = crate::Daemon::start_with_setup(
            dir.path().into(),
            runtime.handle().clone(),
            crate::test_host::developer_machine,
        )
        .unwrap()
        .state;
        let (queue, _clock, big, small, requests, owner, mut turns) = starved_head_queue(&state);
        assert_eq!(
            turns.keys().collect::<Vec<_>>(),
            vec![&big],
            "only the head the pass evaluated keeps a ticket"
        );
        // Nothing runs in the free slot, so a model call that fits takes it.
        roomy_host(&state);
        let mut call = state.ledger.waiter();
        call.set_options(term_core::reservation::ReservationOptions::default());
        let refused = call
            .acquire(requests[&small], || state.admission_host())
            .err();
        assert!(refused.is_none(), "the model call was refused: {refused:?}");
        drop(call);
        // The head keeps its own place: once it fits, a newer call waits for it.
        assert!(state.ledger.release(&owner));
        roomy_host(&state);
        let mut call = state.ledger.waiter();
        call.set_options(term_core::reservation::ReservationOptions::default());
        assert_eq!(
            call.acquire(requests[&small], || state.admission_host())
                .err(),
            Some(QueueReason::WaitConcurrency)
        );
        drop(call);
        // The head starts first; the entry behind it is evaluated again and starts next.
        let (outcome, _) = scheduler_pass(&state, &queue, &mut turns, &requests);
        assert_eq!(
            outcome.picked.map(|picked| picked.workload_id),
            Some(big.clone())
        );
        assert!(turns.is_empty());
        let (outcome, _) = scheduler_pass(&state, &queue, &mut turns, &requests);
        assert_eq!(
            outcome.picked.map(|picked| picked.workload_id),
            Some(small.clone())
        );
        assert_eq!(state.ledger.active_count(), 0);
    }

    /// The gateway and Auto Input each reach the ledger through the one
    /// daemon state they both link to (`gateway.rs`, `automation/writer.rs`).
    /// Through those very calls, sustained gateway traffic cannot starve
    /// Auto Input on either of its two ways of asking.
    #[test]
    fn gateway_and_auto_input_share_the_ledger_that_bounds_waiting() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use term_core::reservation::{ModelKey, ReservationOptions, ResourceClass};
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let now = Arc::new(AtomicU64::new(1_000_000));
        let clock = Arc::clone(&now);
        let state =
            crate::Daemon::start_with_setup(dir.path().into(), runtime.handle().clone(), |state| {
                // The daemon's ledger, on a clock the test moves. Two streams fill it.
                state.ledger = term_core::ReservationLedger::with_model_time(
                    term_core::AdmissionConfig {
                        managed_concurrency: 2,
                        ..crate::test_host::admission_config(state)
                    },
                    move || clock.load(Ordering::SeqCst),
                );
            })
            .unwrap()
            .state;
        roomy_host(&state);
        // What each path holds: a weak link to this state, whose ledger it reads.
        let gateway = state.gateway.daemon.get().unwrap().upgrade().unwrap();
        let auto_input = state.providers.daemon.get().unwrap().upgrade().unwrap();
        assert!(Arc::ptr_eq(&gateway, &state) && Arc::ptr_eq(&auto_input, &state));

        // `gateway.rs`: one acquisition per request.
        fn gateway_call(state: &DaemonState) -> Result<crate::state::ModelLease, String> {
            state.acquire_call(
                &mut state.ledger.waiter(),
                ResourceClass::Gateway,
                None,
                Some(std::time::Duration::from_secs(3_000)),
            )
        }
        // `writer.rs` `chat`: one poll of an attempt.
        fn auto_input_call(state: &DaemonState, key: ModelKey) -> Result<(), QueueReason> {
            state
                .try_acquire_call(
                    &mut state.ledger.waiter(),
                    ResourceClass::Writer,
                    Some(key),
                    Some(std::time::Duration::from_secs(60)),
                )
                .map(|_| ())
        }
        // `writer.rs` `select`: one poll of the first attempt that has a
        // published fallback.
        fn auto_input_ranked(
            state: &DaemonState,
            routes: [(ModelKey, bool); 2],
        ) -> Result<(), QueueReason> {
            state
                .ledger
                .waiter()
                .with_options(ReservationOptions {
                    class: ResourceClass::Writer,
                    max_duration: Some(std::time::Duration::from_secs(60)),
                    priority: Priority(1),
                })
                .acquire_ranked(routes, crate::heap_accounting::rss().is_some(), || {
                    state.admission_host()
                })
                .map(|_| ())
        }
        let key = crate::model_history::key("https://auto-input.invalid", "model", 0);
        for ranked in [false, true] {
            let mut streams: Vec<_> = (0..2)
                .map(|_| gateway_call(&gateway).expect("a gateway request starts"))
                .collect();
            let ask = |auto_input: &DaemonState| {
                if ranked {
                    auto_input_ranked(auto_input, [(key, true), (key, true)])
                } else {
                    auto_input_call(auto_input, key)
                }
            };
            assert_eq!(
                ask(&auto_input).err(),
                Some(QueueReason::WaitConcurrency),
                "ranked = {ranked}"
            );
            // Sixteen seconds of refusals while both slots stay busy.
            for _ in 0..16 {
                now.fetch_add(1_000, Ordering::SeqCst);
                assert_eq!(
                    ask(&auto_input).err(),
                    Some(QueueReason::WaitConcurrency),
                    "ranked = {ranked}"
                );
            }
            let kept = streams.pop().unwrap();
            drop(streams);
            // A gateway request that would take the last slot waits …
            let held = gateway_call(&gateway).err().expect("the last slot is kept");
            assert!(
                held.contains("WaitConcurrency"),
                "ranked = {ranked}: {held}"
            );
            // … and Auto Input takes it.
            assert!(ask(&auto_input).is_ok(), "ranked = {ranked}");
            drop(kept);
        }
    }
}
