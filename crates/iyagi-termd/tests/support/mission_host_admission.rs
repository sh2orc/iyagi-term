//! Dispatch asks the exec ledger before it creates a Run (02 §6 step 5): a
//! host that cannot take a launch yet leaves the task ready instead of letting
//! the start fail as "provider could not start".
use super::*;
use iyagi_termd_lib::exec::ExecSupervisor;
use iyagi_termd_lib::mission::engine::{HostAdmission, WaitReason};
use term_contracts::{metrics::PressureLevel, snapshot::QueueReason};
use term_core::{AdmissionConfig, AdmissionHost, AdmissionRequest};

const GIB: u64 = 1 << 30;
const SLOT: WaitReason = WaitReason::Exec(QueueReason::WaitConcurrency);

fn host(total_bytes: u64, available_bytes: u64) -> AdmissionHost {
    AdmissionHost {
        total_bytes,
        available_bytes: Some(available_bytes),
        sample_age_ms: 0,
        reconciliation_required: false,
        pressure: PressureLevel::Normal,
    }
}

fn admission(concurrency: u32, host: AdmissionHost) -> (Arc<ExecSupervisor>, HostAdmission) {
    let supervisor = Arc::new(ExecSupervisor::new(
        AdmissionConfig {
            logical_cpus: 8,
            managed_concurrency: concurrency,
            telemetry_stale_ms: 3000,
            host_reserve_min_bytes: 2 * GIB,
            host_reserve_percent: 15,
            managed_budget_percent: 50,
        },
        Arc::new(|_: ExecRecord| {}),
        host,
    ));
    (supervisor.clone(), HostAdmission::new(supervisor))
}

#[test]
fn a_memory_wait_does_not_consume_the_only_mission_slot() {
    let rig = Rig::new();
    let id = rig.seed(MissionState::Running, 2, 64);
    let mut heavy = rig.binding.clone();
    heavy.id = Id::generate();
    heavy.model_id = "large-model".into();
    heavy.resource_policy.reservation_bytes = U64String::new(GIB).unwrap();
    rig.storage
        .save_mission_binding(
            Id::generate(),
            "binding.save",
            &"c".repeat(64),
            0,
            serde_json::to_value(&heavy).unwrap(),
            term_storage::time::now_iso8601(),
        )
        .unwrap();
    let mut snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
    snapshot
        .mission
        .policy
        .allowed_binding_ids
        .push(heavy.id.clone());
    snapshot.mission.policy.max_parallel_runs = 1;
    let mut first = snapshot.tasks.into_iter().find(|t| t.ordinal == 0).unwrap();
    first.binding_id = Some(heavy.id);
    let held_id = first.id.clone();
    workflow::commit_upserts(
        &rig.service,
        snapshot.mission,
        "fixture.constrained",
        "constrained",
        MissionEventType::Changed,
        vec![Entity::Task(Box::new(first))],
    )
    .unwrap();

    // 3 GiB available minus a 2.4 GiB reserve fits only the smaller model.
    let (supervisor, mut admission) = admission(2, host(16 * GIB, 3 * GIB));
    assert_eq!(
        rig.service
            .dispatch_tick_with(Some(&mut admission))
            .unwrap(),
        1
    );
    let snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
    assert_eq!(snapshot.runs.len(), 1);
    assert_eq!(
        snapshot.runs[0].requested_model.as_deref(),
        Some("explicit-model")
    );
    let held = snapshot.tasks.iter().find(|t| t.id == held_id).unwrap();
    assert_eq!((held.state, held.attempt_count), (TaskState::Ready, 0));
    assert_eq!(snapshot.mission.automatic_start_count, 1);
    assert_eq!(rig.storage.mission_outbox().unwrap().len(), 1);
    assert_eq!(supervisor.ledger().active_count(), 0);
    assert_eq!(
        admission.waiting(),
        Some(WaitReason::Exec(QueueReason::WaitMemoryHeadroom))
    );
    supervisor.update_host(host(16 * GIB, 14 * GIB));
    assert_eq!(
        rig.service
            .dispatch_tick_with(Some(&mut admission))
            .unwrap(),
        0
    );
}

#[test]
fn mission_queue_positions_follow_retained_tickets_across_rotating_scans() {
    let rig = Rig::new();
    let facts = host(16 * GIB, 14 * GIB);
    let (supervisor, mut gate) = admission(1, facts);
    let busy = Id::generate();
    supervisor
        .ledger()
        .try_admit_and_reserve(
            &facts,
            &busy,
            AdmissionRequest {
                reservation_bytes: 1,
                cpu_slots: 1,
            },
        )
        .unwrap();
    let mut ids = [
        rig.seed(MissionState::Running, 1, 64),
        rig.seed(MissionState::Running, 1, 64),
    ];
    ids.sort_by(|a, b| a.as_str().cmp(b.as_str()));
    let tasks = ids.each_ref().map(|id| {
        workflow::load_entities(&rig.storage, id).unwrap().tasks[0]
            .id
            .clone()
    });
    let rank = |i: usize| {
        rig.service
            .host_queue_position(ids[i].as_str(), tasks[i].as_str())
    };
    for _ in 0..3 {
        assert_eq!(rig.service.dispatch_tick_with(Some(&mut gate)).unwrap(), 0);
        assert_eq!(rank(0), Some((1, 2)));
        assert_eq!(rank(1), Some((2, 2)));
        assert_eq!(
            rig.service
                .host_queue_position(ids[0].as_str(), tasks[1].as_str()),
            None
        );
    }
    assert!(supervisor.ledger().release(&busy));
    assert_eq!(rig.service.dispatch_tick_with(Some(&mut gate)).unwrap(), 1);
    assert_eq!(
        workflow::load_entities(&rig.storage, &ids[0])
            .unwrap()
            .runs
            .len(),
        1
    );
    assert_eq!(rank(0), None);
    assert_eq!(rank(1), Some((1, 1)));
    control(&rig, &ids[1], "cancel");
    rig.service.dispatch_tick_with(Some(&mut gate)).unwrap();
    assert_eq!(rank(1), None);
}

#[test]
fn a_full_host_keeps_tasks_ready_without_spending_an_attempt() {
    let rig = Rig::new();
    let id = rig.seed(MissionState::Running, 2, 64);
    let facts = host(16 * GIB, 14 * GIB);
    let (supervisor, mut admission) = admission(1, facts);
    // Another mission's provider or a verification command holds the only slot.
    let other = Id::generate();
    let one = AdmissionRequest {
        reservation_bytes: 1,
        cpu_slots: 1,
    };
    supervisor
        .ledger()
        .try_admit_and_reserve(&facts, &other, one)
        .unwrap();

    let held = rig.service.dispatch_tick_with(Some(&mut admission));
    assert_eq!(held.unwrap(), 0);
    assert_eq!(admission.waiting(), Some(SLOT));
    // What host.info hands the UI as `mission_wait_v1`: the taken slot and the request.
    let wire = rig.service.host_wait().map(|wait| wait.wire());
    let expected = json!({"reason": "WAIT_CONCURRENCY", "active": 1, "need_bytes": "1"});
    assert_eq!(wire, Some(expected));
    let snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
    assert!(snapshot.runs.is_empty(), "no Run for a refused launch");
    assert!(rig.storage.mission_outbox().unwrap().is_empty());
    for task in &snapshot.tasks {
        assert_eq!((task.state, task.attempt_count), (TaskState::Ready, 0));
    }
    assert_eq!(snapshot.mission.automatic_start_count, 0);
    let revision = snapshot.mission.revision.get();
    assert_eq!(revision, 1, "a host wait is no event");

    // The prepared Run owns the physical slot before its Exec exists.
    assert!(supervisor.ledger().release(&other));
    let started = rig.service.dispatch_tick_with(Some(&mut admission));
    assert_eq!(started.unwrap(), 1);
    assert_eq!(admission.waiting(), Some(SLOT));
    let repeat = rig.service.dispatch_tick_with(Some(&mut admission));
    assert_eq!(repeat.unwrap(), 0, "the unspawned Run still holds the slot");
    let snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
    assert_eq!(snapshot.runs.len(), 1);
    let ready = |task: &&Task| task.state == TaskState::Ready && task.attempt_count == 0;
    assert_eq!(snapshot.tasks.iter().filter(ready).count(), 1);
    let reserved = supervisor.ledger().active_count();
    assert_eq!(reserved, 0, "no spawned execution yet");
    assert_eq!(supervisor.ledger().resources().active_count(), 1);
}

#[test]
fn low_memory_waits_with_its_own_reason_and_clears_when_admitted() {
    let rig = Rig::new();
    rig.seed(MissionState::Running, 1, 64);
    // Available equals the 15 % host reserve of 16 GiB: no headroom for any launch.
    let (supervisor, mut admission) = admission(2, host(16 * GIB, 16 * GIB * 15 / 100));
    let waited = rig.service.dispatch_tick_with(Some(&mut admission));
    assert_eq!(waited.unwrap(), 0);
    let memory = WaitReason::Exec(QueueReason::WaitMemoryHeadroom);
    assert_eq!(admission.waiting(), Some(memory));

    supervisor.update_host(host(16 * GIB, 14 * GIB));
    let started = rig.service.dispatch_tick_with(Some(&mut admission));
    assert_eq!(started.unwrap(), 1);
    assert_eq!(admission.waiting(), None);
    // A cleared wait leaves host.info.
    assert_eq!(rig.service.host_wait(), None);
}

#[test]
fn a_request_no_wait_can_satisfy_still_reaches_its_visible_start_failure() {
    let rig = Rig::new();
    let id = rig.seed(MissionState::Running, 2, 64);
    // A 1-byte host has a zero budget: the binding's 1-byte reservation alone
    // exceeds it, and only a configuration change helps.
    let (_supervisor, mut admission) = admission(2, host(1, 1));
    let started = rig.service.dispatch_tick_with(Some(&mut admission));
    assert_eq!(started.unwrap(), 2);
    assert_eq!(admission.waiting(), None);
    let snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
    assert_eq!(snapshot.runs.len(), 2);
}

#[test]
fn a_paused_missions_unsent_run_does_not_keep_other_missions_off_the_host() {
    let rig = Rig::new();
    let paused = rig.seed(MissionState::Running, 1, 64);
    let (_supervisor, mut admission) = admission(1, host(16 * GIB, 14 * GIB));
    let first = rig.service.dispatch_tick_with(Some(&mut admission));
    assert_eq!(first.unwrap(), 1);
    // Its Run now stays prepared and unsent until a person resumes the mission.
    control(&rig, &paused, "pause");
    let other = rig.seed(MissionState::Running, 1, 64);
    let second = rig.service.dispatch_tick_with(Some(&mut admission));
    assert_eq!(second.unwrap(), 1);
    let snapshot = workflow::load_entities(&rig.storage, &other).unwrap();
    assert_eq!(snapshot.runs.len(), 1);
}

#[test]
fn a_disk_below_its_floor_keeps_tasks_ready_until_space_returns() {
    let rig = Rig::new();
    let id = rig.seed(MissionState::Running, 2, 64);
    // Memory and slots are free: only the workspace disk is short.
    let (supervisor, admission) = admission(2, host(16 * GIB, 14 * GIB));
    let short = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let reading = short.clone();
    let order = std::sync::atomic::Ordering::SeqCst;
    let mut admission = admission.with_disk(move || reading.load(order).then_some((GIB, 2 * GIB)));

    let held = rig.service.dispatch_tick_with(Some(&mut admission));
    assert_eq!(held.unwrap(), 0);
    let disk = WaitReason::Disk { free_bytes: GIB };
    assert_eq!(admission.waiting(), Some(disk));
    let wire = rig.service.host_wait().map(|wait| wait.wire());
    let mut expected = json!({"reason": "WAIT_DISK_HEADROOM", "active": 0});
    expected["need_bytes"] = json!("2147483648");
    expected["free_bytes"] = json!("1073741824");
    assert_eq!(wire, Some(expected));
    // No Run means no worktree is attempted, so nothing fails in preparation.
    let snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
    assert!(snapshot.runs.is_empty(), "no Run while the disk is short");
    assert!(rig.storage.mission_outbox().unwrap().is_empty());
    for task in &snapshot.tasks {
        assert_eq!((task.state, task.attempt_count), (TaskState::Ready, 0));
    }
    let revision = snapshot.mission.revision.get();
    assert_eq!(revision, 1, "a disk wait is no event");
    assert_eq!(supervisor.ledger().active_count(), 0);

    short.store(false, order);
    let started = rig.service.dispatch_tick_with(Some(&mut admission));
    assert_eq!(started.unwrap(), 2);
    assert_eq!(admission.waiting(), None);
    assert_eq!(rig.service.host_wait(), None);
}

#[test]
fn terminal_and_mission_share_the_last_slot_through_commit_and_cancellation() {
    use term_contracts::ids::WorkloadId;
    let rig = Rig::new();
    let id = rig.seed(MissionState::Running, 1, 64);
    let facts = host(16 * GIB, 14 * GIB);
    let (supervisor, mut gate) = admission(1, facts);
    let resources = supervisor.ledger().resources();
    let terminal = WorkloadId::generate();
    let request = AdmissionRequest {
        reservation_bytes: GIB,
        cpu_slots: 1,
    };
    resources
        .try_admit_and_reserve(&facts, terminal.clone(), request)
        .unwrap();
    assert_eq!(rig.service.dispatch_tick_with(Some(&mut gate)).unwrap(), 0);
    assert!(resources.release(&terminal));
    // A new direct launch cannot jump the ready mission's queued turn.
    assert!(resources
        .try_admit_and_reserve(&facts, terminal.clone(), request)
        .is_err());
    assert_eq!(rig.service.dispatch_tick_with(Some(&mut gate)).unwrap(), 1);
    assert_eq!(resources.active_count(), 1);
    assert!(resources
        .try_admit_and_reserve(&facts, terminal.clone(), request)
        .is_err());
    control(&rig, &id, "cancel");
    assert_eq!(rig.service.dispatch_tick_with(Some(&mut gate)).unwrap(), 0);
    assert_eq!(resources.active_count(), 0);
    resources
        .try_admit_and_reserve(&facts, terminal.clone(), request)
        .unwrap();
    assert!(resources.release(&terminal));
}

#[test]
fn failed_run_commit_rolls_back_host_lease_and_allows_retry() {
    let rig = Rig::new();
    let id = rig.seed(MissionState::Running, 1, 64);
    let (supervisor, mut gate) = admission(1, host(16 * GIB, 14 * GIB));
    let db = rusqlite::Connection::open(rig._dir.path().join("state.db")).unwrap();
    db.execute_batch("CREATE TRIGGER fail_run BEFORE INSERT ON orch_outbox BEGIN SELECT RAISE(FAIL,'fixture outage'); END").unwrap();
    assert_eq!(
        rig.service
            .dispatch_tick_with(Some(&mut gate))
            .unwrap_err()
            .code,
        term_contracts::mission::MissionErrorCode::StorageUnavailable
    );
    assert_eq!(supervisor.ledger().resources().active_count(), 0);
    assert!(rig.storage.mission_outbox().unwrap().is_empty());
    assert!(workflow::load_entities(&rig.storage, &id)
        .unwrap()
        .runs
        .is_empty());
    db.execute_batch("DROP TRIGGER fail_run").unwrap();
    assert_eq!(rig.service.dispatch_tick_with(Some(&mut gate)).unwrap(), 1);
    assert_eq!(supervisor.ledger().resources().active_count(), 1);
}

#[test]
fn resumed_prepared_run_restores_consumed_wall_time_and_cancellation_releases_it() {
    use std::time::Duration;
    let rig = Rig::new();
    let id = rig.seed(MissionState::Running, 1, 64);
    let (supervisor, mut gate) = admission(1, host(16 * GIB, 14 * GIB));
    assert_eq!(rig.service.dispatch_tick_with(Some(&mut gate)).unwrap(), 1);
    control(&rig, &id, "pause");
    rig.service.dispatch_tick_with(Some(&mut gate)).unwrap();
    assert_eq!(supervisor.ledger().resources().active_count(), 0);
    let snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
    let mut run = snapshot.runs[0].clone();
    let run_id = run.id.clone();
    let limit = snapshot.mission.policy.run_time_limit_ms.get();
    run.active_time_ms = U64String::new(limit - 5000).unwrap();
    workflow::commit_upserts(
        &rig.service,
        snapshot.mission,
        "fixture.clock",
        "clock",
        MissionEventType::Changed,
        vec![Entity::Run(Box::new(run))],
    )
    .unwrap();
    control(&rig, &id, "resume");
    rig.service.dispatch_tick_with(Some(&mut gate)).unwrap();
    let usage = supervisor.ledger().pending_usage(&run_id).unwrap();
    assert!(usage.wall_time >= Duration::from_millis(limit - 5000));
    assert!(
        usage
            .options
            .max_duration
            .unwrap()
            .saturating_sub(usage.active_time)
            <= Duration::from_secs(5)
    );
    assert!(!usage.expired);
    control(&rig, &id, "cancel");
    rig.service.dispatch_tick_with(Some(&mut gate)).unwrap();
    assert_eq!(supervisor.ledger().resources().active_count(), 0);
}

#[test]
fn retry_uses_the_prior_attempts_balance_and_cannot_launch_after_exhaustion() {
    for remaining in [0, 5000] {
        let rig = Rig::new();
        let id = rig.seed(MissionState::Running, 1, 64);
        assert_eq!(rig.service.dispatch_tick().unwrap(), 1);
        let snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
        let mut task = snapshot.tasks[0].clone();
        let mut previous = snapshot.runs[0].clone();
        let consumed = snapshot.mission.policy.run_time_limit_ms.get() - remaining;
        previous.active_time_ms = U64String::new(consumed).unwrap();
        previous.state = RunState::Failed;
        previous.ended_at = Some(term_storage::time::now_iso8601());
        task.state = TaskState::Ready;
        task.active_run_id = None;
        workflow::commit_upserts(
            &rig.service,
            snapshot.mission,
            "fixture.retry",
            "retry",
            MissionEventType::Changed,
            vec![
                Entity::Task(Box::new(task)),
                Entity::Run(Box::new(previous)),
            ],
        )
        .unwrap();
        let (supervisor, mut gate) = admission(1, host(16 * GIB, 14 * GIB));
        let admitted = rig.service.dispatch_tick_with(Some(&mut gate)).unwrap();
        let snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
        if remaining == 0 {
            assert_eq!(admitted, 0);
            assert_eq!(
                snapshot.tasks[0].blocked_code.as_deref(),
                Some("run_time_limit")
            );
            assert_eq!(snapshot.runs.len(), 1);
        } else {
            assert_eq!(admitted, 1);
            let next = snapshot.runs.iter().find(|r| r.attempt == 2).unwrap();
            assert_eq!(next.active_time_ms.get(), 0);
            let usage = supervisor.ledger().pending_usage(&next.id).unwrap();
            assert!(usage.active_time.as_millis() >= u128::from(consumed));
            assert!(!usage.expired);
            control(&rig, &id, "cancel");
            rig.service.dispatch_tick_with(Some(&mut gate)).unwrap();
        }
        assert_eq!(supervisor.ledger().resources().active_count(), 0);
    }
}

fn slo_host(slo: term_core::reservation::DispatchSlo) -> HostAdmission {
    let mut policy = term_core::reservation::DispatchPolicy::default();
    policy.mission = slo;
    policy.mission_bootstrap_ms = Some(1000);
    let resources = term_core::ReservationLedger::new(AdmissionConfig {
        logical_cpus: 8,
        managed_concurrency: 1,
        telemetry_stale_ms: 3000,
        host_reserve_min_bytes: 2 * GIB,
        host_reserve_percent: 15,
        managed_budget_percent: 50,
    })
    .with_dispatch_policy(policy);
    HostAdmission::new(Arc::new(ExecSupervisor::with_resources(
        resources,
        Arc::new(|_: ExecRecord| {}),
        host(16 * GIB, 12 * GIB),
    )))
}

#[test]
fn dispatch_slo_blocks_unknown_model_cost_and_checks_verification_tool_throughput() {
    use term_core::reservation::{DispatchSlo, SloViolation};
    let rig = Rig::new();
    let id = rig.seed(MissionState::Running, 1, 64);
    let mut policy = DispatchSlo {
        max_cost_usd_micros: Some(0),
        ..Default::default()
    };
    let mut gate = slo_host(policy);
    assert_eq!(rig.service.dispatch_tick_with(Some(&mut gate)).unwrap(), 0);
    assert_eq!(gate.waiting(), Some(WaitReason::Slo(SloViolation::Cost)));
    assert!(rig.storage.mission_outbox().unwrap().is_empty());
    make_verifications(&rig, &id);
    policy.min_calls_per_minute = Some(61);
    let mut gate = slo_host(policy);
    assert_eq!(rig.service.dispatch_tick_with(Some(&mut gate)).unwrap(), 0);
    assert_eq!(
        gate.waiting(),
        Some(WaitReason::Slo(SloViolation::Throughput))
    );
    assert!(rig.storage.mission_outbox().unwrap().is_empty());
    policy.min_calls_per_minute = Some(60);
    policy.min_quality_bps = Some(5000);
    let mut gate = slo_host(policy);
    assert_eq!(rig.service.dispatch_tick_with(Some(&mut gate)).unwrap(), 0);
    assert_eq!(gate.waiting(), Some(WaitReason::Slo(SloViolation::Quality)));
    assert!(rig.storage.mission_outbox().unwrap().is_empty());
    policy.min_quality_bps = None;
    let mut gate = slo_host(policy);
    assert_eq!(rig.service.dispatch_tick_with(Some(&mut gate)).unwrap(), 1);
    let snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
    assert!(snapshot.runs[0].binding_snapshot.is_none());
    assert_eq!(snapshot.tasks[0].attempt_count, 1);
}

#[test]
fn dispatch_slo_ranks_independent_tasks_without_rebinding() {
    use term_core::reservation::{DispatchSlo, Preference};
    let rig = Rig::new();
    let id = rig.seed(MissionState::Running, 2, 64);
    let mut cheap = rig.binding.clone();
    cheap.id = Id::generate();
    cheap.model_id = "priced".into();
    cheap.estimated_run_cost_usd_micros = Some(U64String::new(10).unwrap());
    rig.storage
        .save_mission_binding(
            Id::generate(),
            "binding.save",
            &"c".repeat(64),
            0,
            serde_json::to_value(&cheap).unwrap(),
            term_storage::time::now_iso8601(),
        )
        .unwrap();
    let mut snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
    snapshot
        .mission
        .policy
        .allowed_binding_ids
        .push(cheap.id.clone());
    let mut second = snapshot.tasks.into_iter().find(|t| t.ordinal == 1).unwrap();
    second.binding_id = Some(cheap.id);
    let chosen_id = second.id.clone();
    workflow::commit_upserts(
        &rig.service,
        snapshot.mission,
        "fixture.ranked",
        "ranked",
        MissionEventType::Changed,
        vec![Entity::Task(Box::new(second))],
    )
    .unwrap();
    let mut gate = slo_host(DispatchSlo {
        prefer: Preference::Cost,
        ..Default::default()
    });
    assert_eq!(rig.service.dispatch_tick_with(Some(&mut gate)).unwrap(), 1);
    let snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
    assert_eq!(snapshot.runs[0].task_id, chosen_id);
    assert_eq!(snapshot.runs[0].requested_model.as_deref(), Some("priced"));
    assert_eq!(
        snapshot
            .tasks
            .iter()
            .find(|t| t.ordinal == 0)
            .unwrap()
            .binding_id,
        Some(rig.binding.id.clone())
    );
}

#[test]
fn dispatch_slo_quality_uses_only_verified_runs_before_consuming_the_next_slot() {
    use term_core::reservation::{DispatchSlo, SloViolation};
    let rig = Rig::new();
    let id = rig.seed(MissionState::Running, 5, 64);
    make_verifications(&rig, &id);
    let mut mission = workflow::load_entities(&rig.storage, &id).unwrap().mission;
    mission.policy.max_parallel_runs = 4;
    workflow::commit_upserts(
        &rig.service,
        mission,
        "fixture.quality_window",
        "initial four runs",
        MissionEventType::Changed,
        vec![],
    )
    .unwrap();
    assert_eq!(rig.service.dispatch_tick().unwrap(), 4);
    let mut snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
    let now = term_storage::time::now_iso8601();
    let mut updates = Vec::new();
    for (index, mut run) in snapshot.runs.into_iter().enumerate() {
        let task = snapshot
            .tasks
            .iter_mut()
            .find(|t| t.id == run.task_id)
            .unwrap();
        let passed = index != 0;
        task.active_run_id = None;
        task.state = if passed {
            TaskState::Succeeded
        } else {
            TaskState::Failed
        };
        run.state = if passed {
            RunState::Succeeded
        } else {
            RunState::Failed
        };
        run.started_at = Some(now.clone());
        run.ended_at = Some(now.clone());
        let verification = Verification {
            id: Id::generate(),
            mission_id: id.clone(),
            candidate_id: snapshot.mission.candidate_id.clone().unwrap(),
            task_id: task.id.clone(),
            run_id: run.id.clone(),
            command_snapshot_ref: run.context_ref.clone(),
            environment_ref: run.context_ref.clone(),
            requirement_ids: vec![],
            status: if passed {
                VerificationStatus::Passed
            } else {
                VerificationStatus::Failed
            },
            input_integrity: InputIntegrity::Enforced,
            exit_code: Some(i32::from(!passed)),
            log_ref: run.context_ref.clone(),
            started_at: now.clone(),
            ended_at: now.clone(),
        };
        updates.extend([
            Entity::Run(Box::new(run)),
            Entity::Task(Box::new(task.clone())),
            Entity::Verification(Box::new(verification)),
        ]);
    }
    workflow::commit_upserts(
        &rig.service,
        snapshot.mission,
        "fixture.outcomes",
        "results",
        MissionEventType::Changed,
        updates,
    )
    .unwrap();
    let gate = |minimum| {
        slo_host(DispatchSlo {
            min_quality_bps: Some(minimum),
            ..Default::default()
        })
    };
    // Three of four verified runs passed. The Wilson lower bound is 3006 bps.
    let mut strict = gate(3007);
    assert_eq!(
        rig.service.dispatch_tick_with(Some(&mut strict)).unwrap(),
        0
    );
    assert_eq!(
        strict.waiting(),
        Some(WaitReason::Slo(SloViolation::Quality))
    );
    assert_eq!(
        workflow::load_entities(&rig.storage, &id)
            .unwrap()
            .runs
            .len(),
        4
    );
    let mut admitted = gate(3006);
    assert_eq!(
        rig.service.dispatch_tick_with(Some(&mut admitted)).unwrap(),
        1
    );
}

#[test]
fn synthetic_mission_capture_credits_each_revision_without_double_charging_runs() {
    use iyagi_termd_lib::{export_mission_capture, import_capture, CaptureSource};
    let rig = Rig::new();
    let id = rig.seed(MissionState::Running, 2, 64);
    assert_eq!(rig.service.dispatch_tick().unwrap(), 2);
    let mut snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
    let now = term_storage::time::now_iso8601();
    let mut changes = vec![];
    for (i, run) in snapshot.runs.iter_mut().enumerate() {
        run.state = RunState::Succeeded;
        run.dispatch_state = RunDispatchState::Acknowledged;
        run.started_at = Some(now.clone());
        run.ended_at = Some(now.clone());
        run.active_time_ms = U64String::new(100 + (i as u64) * 50).unwrap();
        run.observed_model = Some(format!("sensitive-model-{i}"));
        run.usage.cost_source = UsageCostSource::Provider;
        run.usage.cost_usd_micros = Some(U64String::new(60 + 21 * i as u64).unwrap());
        changes.push(Entity::Run(Box::new(run.clone())));
    }
    let a = &snapshot.runs[0];
    let b = &snapshot.runs[1];
    let requirement = Id::generate();
    let mut owner = snapshot
        .tasks
        .iter()
        .find(|t| t.id == a.task_id)
        .unwrap()
        .clone();
    owner.contract.requirement_ids.push(requirement.clone());
    changes.push(Entity::Task(Box::new(owner)));
    let first = Id::generate();
    let last = Id::generate();
    for (candidate, revision, sources, prior) in [
        (
            first.clone(),
            1,
            vec![a.id.clone(), b.id.clone(), a.id.clone()],
            None,
        ),
        (last.clone(), 2, vec![b.id.clone()], Some(first.clone())),
    ] {
        changes.push(Entity::Candidate(Box::new(Candidate {
            id: candidate.clone(),
            mission_id: id.clone(),
            revision,
            base_oid: "a".repeat(40),
            tree_oid: "b".repeat(40),
            commit_oid: "c".repeat(40),
            source_run_ids: sources,
            manifest_ref: a.context_ref.clone(),
            created_at: now.clone(),
            supersedes_id: prior,
        })));
        changes.push(Entity::Verification(Box::new(Verification {
            id: Id::generate(),
            mission_id: id.clone(),
            candidate_id: candidate,
            task_id: a.task_id.clone(),
            run_id: Id::generate(),
            command_snapshot_ref: a.context_ref.clone(),
            environment_ref: a.context_ref.clone(),
            requirement_ids: vec![requirement.clone(), requirement.clone()],
            status: if revision == 1 {
                VerificationStatus::Failed
            } else {
                VerificationStatus::Passed
            },
            input_integrity: InputIntegrity::Enforced,
            exit_code: Some(i32::from(revision == 1)),
            log_ref: a.context_ref.clone(),
            started_at: now.clone(),
            ended_at: now.clone(),
        })));
    }
    snapshot.mission.candidate_id = Some(last.clone());
    snapshot.mission.accepted_at = Some(now);
    workflow::commit_upserts(
        &rig.service,
        snapshot.mission,
        "fixture.contributors",
        "two revisions",
        MissionEventType::Changed,
        changes,
    )
    .unwrap();
    let db = rig._dir.path().join("state.db");
    let path = rig._dir.path().join("synthetic.json");
    export_mission_capture(&db, &id, &path, CaptureSource::Synthetic).unwrap();
    let raw = std::fs::read_to_string(&path).unwrap();
    for secret in [
        id.as_str(),
        a.id.as_str(),
        requirement.as_str(),
        last.as_str(),
        "sensitive-model",
        "/fixture",
        "explicit-model",
    ] {
        assert!(!raw.contains(secret));
    }
    let capture = import_capture(&path).unwrap();
    let replay = || {
        capture
            .replay(
                AdmissionRequest {
                    cpu_slots: 2,
                    reservation_bytes: 32 << 20,
                },
                2,
            )
            .unwrap()
    };
    let report = replay();
    assert_eq!(
        serde_json::to_vec(&report).unwrap(),
        serde_json::to_vec(&replay()).unwrap()
    );
    assert_eq!(report.provenance.domain, "mission");
    assert!(report.provenance.synthetic);
    assert!(report.provenance.offline_only);
    let m = report.mission.unwrap();
    assert_eq!(m.policy, "equal_v1");
    let (eq, w) = (&m.equal, &m.verification_weighted);
    assert_eq!(
        (eq.mean_cost_usd_micros, w.mean_cost_usd_micros),
        (Some(75), Some(73))
    );
    assert_eq!(
        (eq.mean_active_ms, w.mean_active_ms),
        (Some(137), Some(133))
    );
    assert_eq!((eq.p95_active_ms, w.p95_active_ms), (Some(150), Some(150)));
    assert_eq!(
        (
            eq.service_milli_runs_per_second,
            w.service_milli_runs_per_second
        ),
        (Some(7272), Some(7500))
    );
    assert_eq!(m.half.mean_cost_usd_micros, Some(74));
    assert_eq!(m.half.mean_active_ms, Some(135));
    assert_eq!(m.half.p95_active_ms, Some(150));
    assert_eq!(m.half.service_milli_runs_per_second, Some(7384));
    for schema in [eq, &m.half, w] {
        assert_eq!(schema.quality_bps, Some(5000));
        assert_eq!(schema.verification_pass_bps, Some(5000));
        assert_eq!(
            schema.credits.iter().map(|c| c.total_ppm).sum::<u64>(),
            2_000_000
        );
    }
    let reused_index = m
        .credits
        .iter()
        .position(|c| c.total_ppm == 1_500_000)
        .unwrap();
    assert_eq!(eq.by_run[reused_index].verification_pass_bps, Some(6666));
    assert_eq!(w.by_run[reused_index].verification_pass_bps, Some(7500));
    assert_eq!(w.by_run[reused_index].quality_bps, Some(7500));
    assert_eq!(m.half.by_run[reused_index].quality_bps, Some(7058));
    assert_eq!(
        m.half.by_run[reused_index].verification_pass_bps,
        Some(7058)
    );
    assert_eq!(
        (
            m.measured_cost_usd_micros,
            m.measured_runs,
            m.total_active_ms
        ),
        (141, 2, 250)
    );
    assert_eq!(m.trace.results[1].supersedes, Some(1));
    assert_eq!(m.trace.results[0].contributors.len(), 2);
    assert_ne!(m.trace.contributors[0].model, m.trace.contributors[1].model);
    let reused = m.credits.iter().find(|c| c.total_ppm == 1_500_000).unwrap();
    assert_eq!(
        (reused.accepted_ppm, reused.passed_ppm, reused.verified_ppm),
        (1_000_000, 1_000_000, 1_500_000)
    );
    assert_eq!(
        m.credits.iter().map(|c| c.total_ppm).sum::<u64>(),
        2_000_000
    );
}
