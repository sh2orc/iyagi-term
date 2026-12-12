//! The actor asks the host before every start (02 §6 step 5): a launch the
//! exec ledger would refuse never reaches a provider and spends no attempt.
use super::mission_capability_gate::{configure, counted};
use super::*;
use iyagi_termd_lib::exec::ExecSupervisor;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use term_contracts::{metrics::PressureLevel, snapshot::QueueReason};
use term_core::{AdmissionConfig, AdmissionHost, AdmissionRequest};

/// A one-slot host whose slot another mission's process already holds.
pub(super) fn full_host() -> (Arc<ExecSupervisor>, Id) {
    let host = AdmissionHost {
        total_bytes: 16 << 30,
        available_bytes: Some(14 << 30),
        sample_age_ms: 0,
        reconciliation_required: false,
        pressure: PressureLevel::Normal,
    };
    let supervisor = Arc::new(ExecSupervisor::new(
        AdmissionConfig {
            logical_cpus: 8,
            managed_concurrency: 1,
            telemetry_stale_ms: 3000,
            host_reserve_min_bytes: 2 << 30,
            host_reserve_percent: 15,
            managed_budget_percent: 50,
        },
        Arc::new(|_: ExecRecord| {}),
        host,
    ));
    let other = Id::generate();
    let one = AdmissionRequest {
        reservation_bytes: 1,
        cpu_slots: 1,
    };
    supervisor
        .ledger()
        .try_admit_and_reserve(&host, &other, one)
        .unwrap();
    (supervisor, other)
}

#[test]
fn a_full_host_starts_no_provider_and_the_work_launches_once_it_frees() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let (supervisor, other) = full_host();
    let starts = Arc::new(AtomicUsize::new(0));
    let mut actor = rig
        .actor(counted(starts.clone()))
        .with_host_admission(supervisor.clone());
    actor.tick().unwrap();
    let before = rig.snapshot();
    for _ in 0..5 {
        actor.tick().unwrap();
    }
    let held = rig.snapshot();
    assert_eq!(starts.load(Ordering::SeqCst), 0);
    assert!(held.runs.is_empty());
    let plan = &held.tasks[0];
    assert_eq!((plan.state, plan.attempt_count), (TaskState::Ready, 0));
    assert_eq!(held.mission.automatic_start_count, 0);
    assert_eq!(held.mission.revision, before.mission.revision);
    // Nothing in the mission changed, so host.info is where the UI learns why.
    let reason = rig.service.host_wait().map(|wait| wait.reason);
    let slot = iyagi_termd_lib::mission::engine::WaitReason::Exec(QueueReason::WaitConcurrency);
    assert_eq!(reason, Some(slot));

    assert!(supervisor.ledger().release(&other));
    rig.tick_until(&mut actor, |_| starts.load(Ordering::SeqCst) == 1);
    let started = rig.snapshot();
    assert_eq!((started.runs.len(), started.tasks[0].attempt_count), (1, 1));
    assert_eq!(rig.service.host_wait(), None);
    actor.shutdown();
}

#[test]
fn a_capability_block_keeps_its_own_reason_on_a_full_host_then_waits_for_capacity() {
    let mut rig = Rig::new(true, &["status", "--porcelain"]);
    let support = Arc::new(AtomicBool::new(false));
    let version = Arc::new(Mutex::new(Ok("fixture-v1".into())));
    let binding = configure(&mut rig, version, support.clone(), true);
    let (supervisor, other) = full_host();
    let starts = Arc::new(AtomicUsize::new(0));
    let mut actor = rig
        .actor(counted(starts.clone()))
        .with_host_admission(supervisor.clone());
    // The host is full too, but only the capability block is a durable reason.
    rig.tick_until(&mut actor, |s| {
        s.tasks[0].blocked_code.as_deref() == Some("capability_structured_result")
    });

    support.store(true, Ordering::SeqCst);
    let probe = json!({"binding_id":binding});
    rpc(&rig.service, &rig.conn, "binding.probe", probe);
    rig.tick_until(&mut actor, |s| s.tasks[0].state == TaskState::Ready);
    for _ in 0..3 {
        actor.tick().unwrap();
    }
    let waiting = rig.snapshot();
    assert_eq!(starts.load(Ordering::SeqCst), 0);
    assert!(waiting.runs.is_empty());
    assert_eq!(waiting.tasks[0].attempt_count, 0);

    assert!(supervisor.ledger().release(&other));
    rig.tick_until(&mut actor, |_| starts.load(Ordering::SeqCst) == 1);
    actor.shutdown();
}
