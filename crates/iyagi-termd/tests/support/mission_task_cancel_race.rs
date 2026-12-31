//! One task's cancel against its automatic start. Both commit on the same
//! mission revision, so exactly one of them wins. A cancel built before the
//! start must conflict: it would otherwise stop a run its sender never saw.
use super::*;
use iyagi_termd_lib::exec::ExecSupervisor;
use iyagi_termd_lib::mission::engine::HostAdmission;
use term_contracts::metrics::PressureLevel;
use term_contracts::mission::MissionErrorCode;
use term_core::{AdmissionConfig, AdmissionHost};
use term_storage::mission::types::OutboxOperation;

/// Cancel `task` as a client that last read `seen`. `None` when accepted.
fn cancel(service: &MissionService, seen: &Mission, task: &Task) -> Option<MissionErrorCode> {
    let params = json!({
        "request_id": Id::generate(), "mission_id": seen.id, "expected_revision": seen.revision,
        "task_id": task.id, "action": "cancel", "binding_id": null
    });
    service
        .handle(
            &term_contracts::ids::ConnectionId::generate(),
            "mission.task.control",
            &params,
        )
        .err()
        .map(|error| error.code)
}

fn cancel_intents(rig: &Rig) -> usize {
    rig.storage
        .mission_outbox()
        .unwrap()
        .into_iter()
        .filter(|intent| intent.operation == OutboxOperation::Cancel)
        .count()
}

#[test]
fn a_cancel_read_before_the_start_conflicts_and_leaves_the_started_run_alone() {
    let rig = Rig::new();
    let id = rig.seed(MissionState::Running, 1, 64);
    let seen = workflow::load_entities(&rig.storage, &id).unwrap();
    assert_eq!(rig.service.dispatch_tick().unwrap(), 1);
    let started = workflow::load_entities(&rig.storage, &id).unwrap();
    assert_eq!(
        cancel(&rig.service, &seen.mission, &seen.tasks[0]),
        Some(MissionErrorCode::RevisionConflict)
    );
    // A user request is rebased over time checkpoints. One after the start
    // must not carry the earlier cancel past it.
    workflow::commit_upserts(
        &rig.service,
        started.mission.clone(),
        "engine.time_checkpoint",
        "checkpoint",
        MissionEventType::Changed,
        vec![],
    )
    .unwrap();
    assert_eq!(
        cancel(&rig.service, &seen.mission, &seen.tasks[0]),
        Some(MissionErrorCode::RevisionConflict)
    );
    let now = workflow::load_entities(&rig.storage, &id).unwrap();
    assert_eq!(now.tasks[0].state, TaskState::Running);
    assert_eq!(now.tasks[0].active_run_id, started.tasks[0].active_run_id);
    assert_eq!(now.runs.len(), 1);
    assert_eq!(now.runs[0].state, RunState::Prepared);
    assert_eq!(cancel_intents(&rig), 0);
    assert_eq!(
        now.mission.revision.get(),
        started.mission.revision.get() + 1,
        "only the checkpoint committed"
    );
    // The same cancel from a client that saw the start is accepted, over the
    // checkpoint: the refusals above were about the start, not any mismatch.
    assert_eq!(
        cancel(&rig.service, &started.mission, &started.tasks[0]),
        None
    );
    let now = workflow::load_entities(&rig.storage, &id).unwrap();
    assert_eq!(now.tasks[0].state, TaskState::Cancelled);
    assert_eq!(now.runs[0].state, RunState::Cancelled);
}

#[test]
fn a_cancel_that_lands_inside_a_dispatch_pass_keeps_the_task_from_starting() {
    let rig = Rig::new();
    let id = rig.seed(MissionState::Running, 2, 64);
    let seen = workflow::load_entities(&rig.storage, &id).unwrap();
    let chosen = seen.tasks.iter().find(|task| task.ordinal == 0).unwrap();
    // A pass reads every mission, takes the disk reading, then commits its
    // starts: the cancel lands after the pass has seen both tasks ready.
    let supervisor = Arc::new(ExecSupervisor::new(
        AdmissionConfig {
            logical_cpus: 8,
            managed_concurrency: 2,
            telemetry_stale_ms: 3000,
            host_reserve_min_bytes: 2 << 30,
            host_reserve_percent: 15,
            managed_budget_percent: 50,
        },
        Arc::new(|_: ExecRecord| {}),
        AdmissionHost {
            total_bytes: 16 << 30,
            available_bytes: Some(14 << 30),
            sample_age_ms: 0,
            reconciliation_required: false,
            pressure: PressureLevel::Normal,
        },
    ));
    let landed = Arc::new(std::sync::Mutex::new(None));
    let mut host = HostAdmission::new(supervisor).with_disk({
        let (service, landed) = (rig.service.clone(), landed.clone());
        let (mission, task) = (seen.mission.clone(), chosen.clone());
        move || {
            let mut landed = landed.lock().unwrap();
            landed.get_or_insert_with(|| cancel(&service, &mission, &task));
            None
        }
    });
    let first = rig.service.dispatch_tick_with(Some(&mut host)).unwrap();
    assert_eq!(*landed.lock().unwrap(), Some(None), "accepted mid-pass");
    // `commit_dispatch` commits on the revision it read. A start built on
    // the read from before the cancel loses that check as well.
    let mut start = chosen.clone();
    start.state = TaskState::Running;
    start.attempt_count = 1;
    start.active_run_id = Some(Id::generate());
    let late = workflow::commit_upserts(
        &rig.service,
        seen.mission.clone(),
        "engine.dispatch",
        "late start",
        MissionEventType::Changed,
        vec![Entity::Task(Box::new(start))],
    );
    assert_eq!(late.err().unwrap().code, MissionErrorCode::RevisionConflict);
    let second = rig.service.dispatch_tick_with(Some(&mut host)).unwrap();
    assert_eq!(first + second, 1, "only the other task starts");
    let now = workflow::load_entities(&rig.storage, &id).unwrap();
    let cancelled = now.tasks.iter().find(|task| task.id == chosen.id).unwrap();
    assert_eq!(cancelled.state, TaskState::Cancelled);
    assert_eq!(cancelled.active_run_id, None);
    assert_eq!(cancelled.attempt_count, 0);
    assert_eq!(now.runs.len(), 1);
    assert_ne!(now.runs[0].task_id, chosen.id);
    assert_eq!(cancel_intents(&rig), 0);
}
