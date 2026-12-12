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

    // The slot frees and one start fits. That Run has not spawned, so the
    // ledger does not know it yet: it must still count against the second.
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
    assert_eq!(reserved, 0, "asking reserves nothing");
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
