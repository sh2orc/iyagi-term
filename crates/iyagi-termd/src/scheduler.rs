//! Scheduler pump (250 ms tick): `WorkloadQueue::pick_next` with a live
//! admission closure that reserves atomically, then starts admitted
//! workloads; bypassed heads keep their wait reasons for the UI
//! (spec `03-resources.md` §3 — head-of-line bypass).

use std::collections::HashMap;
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

    let (outcome, picked_slot) = state.queue.pick_next_with_slot(|candidate| {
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

    if let Some(picked) = &outcome.picked {
        turns.remove(&picked.workload_id);
    }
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
}
