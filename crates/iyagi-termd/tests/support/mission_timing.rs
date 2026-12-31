use super::*;
use term_contracts::{ids::U64String, mission::MissionErrorCode};

fn rig() -> (Rig, Arc<Mutex<Instant>>) {
    let clock = Arc::new(Mutex::new(Instant::now()));
    let source = clock.clone();
    (
        Rig::with_clock(
            true,
            &["status", "--porcelain"],
            true,
            Some(Arc::new(move || *source.lock().unwrap())),
        ),
        clock,
    )
}
fn advance(clock: &Mutex<Instant>, duration: Duration) {
    *clock.lock().unwrap() += duration;
}
fn control(rig: &Rig, action: &str) -> Value {
    json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":rig.snapshot().mission.revision,"action":action})
}
/// Keeps every Run executing (`Running`) until the actor stops it. Short
/// delays let a stop land at the next step boundary. An approval would park
/// the Run in `AwaitingInput`, which deliberately is not active time
/// (mission/timing.rs `run_active`).
fn hold() -> AdapterFactory {
    Arc::new(|_| {
        let mut steps = vec![FakeStep::Started {
            session_id: None,
            turn_id: None,
        }];
        steps.extend((0..1200).map(|_| FakeStep::Delay { ms: 50 }));
        Ok(scripted(FakeScript {
            steps,
            ..Default::default()
        }))
    })
}

#[test]
fn checkpoint_pause_resume_and_request_replay_account_only_active_intervals() {
    let (rig, clock) = rig();
    rig.service.dispatch_tick().unwrap();
    let before = rig.snapshot();
    advance(&clock, Duration::from_micros(999_500));
    rig.service.dispatch_tick().unwrap();
    assert_eq!(
        rig.snapshot().mission,
        before.mission,
        "quiet updates wait for the checkpoint interval"
    );
    advance(&clock, Duration::from_micros(500));
    rig.service.dispatch_tick().unwrap();
    assert_eq!(rig.snapshot().mission.active_time_ms.get(), 0);
    assert_eq!(
        rig.snapshot().runs[0].active_time_ms.get(),
        0,
        "reservation is not a started Run"
    );
    // Reservations without a started Run do not advance the clock.
    assert_eq!(
        rig.snapshot().mission.semantic_revision,
        Some(before.mission.revision.clone())
    );
    let stale = json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":U64String::new(before.mission.revision.get() - 1).unwrap(),"action":"pause"});
    assert_eq!(
        rig.service
            .handle(&rig.conn, "mission.control", &stale)
            .err()
            .unwrap()
            .code,
        MissionErrorCode::RevisionConflict
    );
    advance(&clock, Duration::from_millis(500));
    let pause = control(&rig, "pause");
    let response = rpc(&rig.service, &rig.conn, "mission.control", pause.clone());
    assert_eq!(rig.snapshot().mission.state, MissionState::Paused);
    assert_eq!(rig.snapshot().mission.active_time_ms.get(), 0);
    advance(&clock, Duration::from_secs(3600));
    assert_eq!(
        rpc(&rig.service, &rig.conn, "mission.control", pause),
        response
    );
    rig.service.dispatch_tick().unwrap();
    assert_eq!(rig.snapshot().mission.active_time_ms.get(), 0);
    rpc(
        &rig.service,
        &rig.conn,
        "mission.control",
        control(&rig, "resume"),
    );
    advance(&clock, Duration::from_millis(250));
    rpc(
        &rig.service,
        &rig.conn,
        "mission.control",
        control(&rig, "pause"),
    );
    assert_eq!(rig.snapshot().mission.active_time_ms.get(), 0);
}

#[test]
fn exited_process_waiting_for_result_stops_checkpoints_but_keeps_its_slot() {
    let (rig, clock) = rig();
    let mut actor = rig.actor(hold());
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().any(|r| r.state == RunState::Running)
    });
    let snapshot = rig.snapshot();
    let mut run = snapshot.runs[0].clone();
    let ended_at = "2026-12-21T18:12:12.928Z";
    let exec = ExecRecord {
        id: Id::generate(),
        mission_id: rig.id.clone(),
        run_id: run.id.clone(),
        state: ExecState::Exited,
        identity: None,
        group_kind: None,
        group_reference: None,
        group_identity: None,
        resource_policy: run
            .binding_snapshot
            .as_ref()
            .unwrap()
            .resource_policy
            .clone(),
        launch_manifest_ref: workflow::store_artifact(
            &ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions")),
            &rig.id,
            "application/json",
            b"{}",
        )
        .unwrap(),
        owner_daemon_id: Id::generate(),
        started_at: run.started_at.clone(),
        ended_at: Some(ended_at.into()),
        exit_code: Some(0),
    };
    run.exec_id = Some(exec.id.clone());
    advance(&clock, Duration::from_millis(1200));
    workflow::commit_upserts(
        &rig.service,
        snapshot.mission,
        "fixture.exec_exit",
        "exit",
        MissionEventType::Changed,
        vec![Entity::Exec(Box::new(exec)), Entity::Run(Box::new(run))],
    )
    .unwrap();
    let saved = rig.snapshot();
    assert_eq!(saved.mission.active_time_ms.get(), 1200);
    assert_eq!(saved.runs[0].active_time_ms.get(), 1200);
    advance(&clock, Duration::from_secs(3600));
    actor.tick().unwrap();
    let after = rig.snapshot();
    assert_eq!(after.mission.revision, saved.mission.revision);
    assert_eq!(after.runs[0].state, RunState::Running);
    assert_eq!(
        after.tasks[0].active_run_id.as_ref(),
        Some(&after.runs[0].id)
    );
    let progress = rpc(
        &rig.service,
        &rig.conn,
        "mission.progress",
        json!({"mission_ids": [rig.id]}),
    );
    let row = &progress["items"][0];
    assert_eq!(row["running"], 0);
    assert_eq!(row["finalizing"], 1);
    assert_eq!(row["finalizing_since"], ended_at);
    assert_eq!(row["done"], 0);
    assert_eq!(row["running_binding_ids"], json!([]));
}

#[test]
fn parallel_runs_and_pausing_do_not_multiply_mission_time() {
    let (rig, clock) = rig();
    let mut snapshot = rig.snapshot();
    snapshot.mission.phase = Phase::Implementing;
    let mut first = snapshot.tasks[0].clone();
    first.kind = TaskKind::Implement;
    first.role = Some(Role::Builder);
    let mut second = first.clone();
    second.id = Id::generate();
    second.ordinal += 1;
    workflow::commit_upserts(
        &rig.service,
        snapshot.mission,
        "fixture.parallel",
        "timing",
        MissionEventType::Changed,
        vec![
            Entity::Task(Box::new(first)),
            Entity::Task(Box::new(second)),
        ],
    )
    .unwrap();
    let mut actor = rig.actor(hold());
    rig.tick_until(&mut actor, |s| {
        s.runs.len() == 2 && s.runs.iter().all(|r| r.state == RunState::Running)
    });
    advance(&clock, Duration::from_millis(2500));
    actor.tick().unwrap();
    let timed = rig.snapshot();
    assert_eq!(timed.mission.active_time_ms.get(), 2500);
    assert!(timed.runs.iter().all(|r| r.active_time_ms.get() == 2500));
    rpc(
        &rig.service,
        &rig.conn,
        "mission.control",
        control(&rig, "pause"),
    );
    assert_eq!(rig.snapshot().mission.state, MissionState::Pausing);
    advance(&clock, Duration::from_millis(500));
    actor.shutdown();
    actor.tick().unwrap();
    let paused = rig.snapshot();
    assert_eq!(paused.mission.state, MissionState::Paused);
    assert_eq!(paused.mission.active_time_ms.get(), 3000);
    assert!(paused
        .runs
        .iter()
        .all(|r| r.active_time_ms.get() == 3000 && r.ended_at.is_some()));
    advance(&clock, Duration::from_secs(30));
    actor.tick().unwrap();
    assert_eq!(rig.snapshot().mission, paused.mission);
    assert_eq!(rig.snapshot().runs, paused.runs);
}

#[test]
fn failed_time_checkpoint_retries_elapsed_once_and_preserves_concurrent_projection() {
    let (rig, clock) = rig();
    let mut actor = rig.actor(hold());
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().any(|r| r.state == RunState::Running)
    });
    let before = rig.snapshot();
    let connection = rusqlite::Connection::open(rig.dir.path().join("state.db")).unwrap();
    connection.execute_batch("CREATE TRIGGER fail_clock BEFORE UPDATE ON orch_missions BEGIN SELECT RAISE(FAIL, 'fixture timing outage'); END").unwrap();
    advance(&clock, Duration::from_millis(1250));
    assert_eq!(
        rig.service.dispatch_tick().err().unwrap().code,
        MissionErrorCode::StorageUnavailable
    );
    assert_eq!(rig.snapshot().mission, before.mission);
    advance(&clock, Duration::from_millis(1250));
    connection.execute_batch("DROP TRIGGER fail_clock").unwrap();
    let mut current = rig.snapshot().mission;
    current.title = "Concurrent title retained".into();
    workflow::commit_upserts(
        &rig.service,
        current,
        "fixture.title",
        "title",
        MissionEventType::Changed,
        vec![],
    )
    .unwrap();
    let after = rig.snapshot();
    assert_eq!(after.mission.active_time_ms.get(), 2500);
    assert_eq!(after.mission.title, "Concurrent title retained");
    rig.service.dispatch_tick().unwrap();
    assert_eq!(rig.snapshot().mission, after.mission);
    actor.shutdown();
}

#[test]
fn restart_keeps_persisted_time_without_charging_downtime_or_unknown_runs() {
    let (rig, clock) = rig();
    let mut actor = rig.actor(hold());
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().any(|r| r.state == RunState::Running)
    });
    advance(&clock, Duration::from_millis(2250));
    actor.tick().unwrap();
    let before = rig.snapshot();
    let restart_clock = Arc::new(Mutex::new(
        *clock.lock().unwrap() + Duration::from_secs(86_400),
    ));
    let source = restart_clock.clone();
    let restarted = Arc::new(
        MissionService::new(
            rig.storage.clone(),
            ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions")),
        )
        .with_monotonic_clock(move || *source.lock().unwrap()),
    );
    restarted.recover_on_startup().unwrap();
    assert_eq!(
        rig.snapshot().mission.active_time_ms,
        before.mission.active_time_ms
    );
    assert_eq!(
        rig.snapshot().runs[0].active_time_ms,
        before.runs[0].active_time_ms
    );
    advance(&restart_clock, Duration::from_millis(1250));
    restarted.dispatch_tick().unwrap();
    let after = rig.snapshot();
    assert_eq!(after.mission.active_time_ms, before.mission.active_time_ms);
    assert_eq!(after.runs[0].state, RunState::Unknown);
    assert_eq!(after.runs[0].active_time_ms.get(), 2250);
    actor.shutdown(); // obsolete fence cannot overwrite the recovered clock or Run
    assert_eq!(rig.snapshot().runs, after.runs);
}

#[test]
fn legacy_time_and_start_holds_are_released_without_resetting_history() {
    for code in [
        "active_time_limit",
        "automatic_start_limit",
        "attempt_limit",
        "run_time_limit",
    ] {
        let (rig, clock) = rig();
        let snapshot = rig.snapshot();
        let mut mission = snapshot.mission;
        mission.active_time_ms = mission.policy.active_time_limit_ms.clone();
        mission.automatic_start_count = mission.policy.max_automatic_starts;
        let previous = mission.active_time_ms.clone();
        let mut task = snapshot.tasks[0].clone();
        task.state = TaskState::Blocked;
        task.blocked_code = Some(code.into());
        let mut changes = Vec::new();
        if matches!(code, "active_time_limit" | "automatic_start_limit") {
            let (_, decision) = iyagi_termd_lib::mission::engine::new_decision(
                &mission,
                DecisionKind::Budget,
                mission.goal_ref.clone(),
                ["stop_mission", "adjust_limits"]
                    .map(|id| DecisionOption {
                        id: id.into(),
                        label: id.into(),
                    })
                    .to_vec(),
                vec![task.id.clone()],
                true,
                None,
            );
            changes.push(Entity::Decision(Box::new(decision)));
            mission.open_decision_count += 1;
        }
        changes.push(Entity::Task(Box::new(task)));
        workflow::commit_upserts(
            &rig.service,
            mission,
            "fixture.legacy_hold",
            code,
            MissionEventType::Changed,
            changes,
        )
        .unwrap();
        advance(&clock, Duration::from_secs(3600));
        let mut actor = rig.actor(hold());
        rig.tick_until(&mut actor, |s| {
            s.runs.iter().any(|r| r.state == RunState::Running)
        });
        let after = rig.snapshot();
        assert_eq!(after.runs.len(), 1);
        assert_eq!(after.mission.active_time_ms, previous);
        assert_eq!(after.mission.open_decision_count, 0);
        assert!(after.tasks[0].blocked_code.is_none());
        actor.shutdown();
    }
}

#[test]
fn housekeeping_commits_do_not_reject_user_controls_but_meaningful_commits_do() {
    let (rig, clock) = rig();
    let mut actor = rig.actor(hold());
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().any(|r| r.state == RunState::Running)
    });
    let before = rig.snapshot();
    assert_eq!(
        before.mission.semantic_revision,
        Some(before.mission.revision.clone())
    );
    advance(&clock, Duration::from_millis(1250));
    rig.service.dispatch_tick().unwrap();
    let checkpointed = rig.snapshot();
    assert_eq!(
        checkpointed.mission.revision.get(),
        before.mission.revision.get() + 1,
        "the time checkpoint still advances revision and event seq"
    );
    assert_eq!(
        checkpointed.mission.semantic_revision,
        before.mission.semantic_revision
    );
    assert_eq!(checkpointed.mission.active_time_ms.get(), 1250);

    // The user saw `before`; only housekeeping happened since.
    advance(&clock, Duration::from_millis(250));
    let pause = json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":before.mission.revision,"action":"pause"});
    let applied = rpc(&rig.service, &rig.conn, "mission.control", pause.clone());
    let paused = rig.snapshot();
    assert_eq!(paused.mission.state, MissionState::Pausing);
    assert_eq!(
        paused.mission.revision.get(),
        checkpointed.mission.revision.get() + 1
    );
    assert_eq!(applied["revision"], json!(paused.mission.revision));
    assert_eq!(
        paused.mission.semantic_revision,
        Some(paused.mission.revision.clone())
    );
    assert_eq!(
        paused.mission.active_time_ms.get(),
        1500,
        "rebasing never loses checkpointed time"
    );
    assert_eq!(
        rpc(&rig.service, &rig.conn, "mission.control", pause),
        applied,
        "request replay still returns the first response"
    );

    // The pause is meaningful: a request based on the checkpoint is stale.
    let stale = json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":checkpointed.mission.revision,"action":"resume"});
    let error = rig
        .service
        .handle(&rig.conn, "mission.control", &stale)
        .err()
        .unwrap();
    assert_eq!(error.code, MissionErrorCode::RevisionConflict);
    assert_eq!(
        error.details.current_revision,
        Some(paused.mission.revision.clone())
    );
    let future = json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":U64String::new(paused.mission.revision.get() + 1).unwrap(),"action":"resume"});
    assert_eq!(
        rig.service
            .handle(&rig.conn, "mission.control", &future)
            .err()
            .unwrap()
            .code,
        MissionErrorCode::RevisionConflict
    );
    assert_eq!(rig.snapshot().mission, paused.mission);
    actor.shutdown();
}

#[test]
fn awaiting_acceptance_does_not_consume_active_time() {
    let (rig, clock) = rig();
    advance(&clock, Duration::from_millis(400));
    let mut waiting = rig.snapshot().mission;
    waiting.phase = Phase::AwaitingAcceptance;
    workflow::commit_upserts(
        &rig.service,
        waiting,
        "fixture.awaiting_acceptance",
        "phase",
        MissionEventType::Changed,
        vec![],
    )
    .unwrap();
    assert_eq!(rig.snapshot().mission.active_time_ms.get(), 0);
    advance(&clock, Duration::from_secs(3600));
    rig.service.dispatch_tick().unwrap();
    let waited = rig.snapshot();
    assert_eq!(waited.mission.state, MissionState::Running);
    assert_eq!(
        waited.mission.active_time_ms.get(),
        0,
        "waiting for acceptance is not execution time"
    );
    assert!(
        waited.runs.is_empty(),
        "no dispatch while awaiting acceptance"
    );

    // Leaving the phase alone does not start a run.
    let mut resumed = waited.mission;
    resumed.phase = Phase::Implementing;
    workflow::commit_upserts(
        &rig.service,
        resumed,
        "fixture.reopen",
        "phase",
        MissionEventType::Changed,
        vec![],
    )
    .unwrap();
    assert_eq!(rig.snapshot().mission.active_time_ms.get(), 0);
    advance(&clock, Duration::from_millis(1250));
    rig.service.dispatch_tick().unwrap();
    assert_eq!(rig.snapshot().mission.active_time_ms.get(), 0);
}

#[test]
fn idle_missions_never_checkpoint_a_wait_as_active_time() {
    let (rig, clock) = rig();
    rig.service.dispatch_tick().unwrap();
    let before = rig.snapshot();
    advance(&clock, Duration::from_secs(86400));
    rig.service.dispatch_tick().unwrap();
    assert_eq!(rig.snapshot().mission, before.mission);
}

#[test]
fn a_commit_outside_the_state_table_panics_but_a_test_seed_does_not() {
    let (rig, _) = rig();
    let snapshot = rig.snapshot();
    let mut task = snapshot.tasks[0].clone();
    task.state = term_contracts::mission::types::TaskState::Succeeded;
    workflow::commit_upserts(
        &rig.service,
        snapshot.mission.clone(),
        "fixture.state",
        "seed",
        MissionEventType::Changed,
        vec![Entity::Task(Box::new(task.clone()))],
    )
    .unwrap();
    task.state = term_contracts::mission::types::TaskState::Ready;
    // The same edge on an older revision only lost a race: a conflict, not a panic.
    let late = workflow::commit_upserts(
        &rig.service,
        snapshot.mission,
        "engine.reopen",
        "late",
        MissionEventType::Changed,
        vec![Entity::Task(Box::new(task.clone()))],
    );
    assert_eq!(late.unwrap_err().code, MissionErrorCode::RevisionConflict);
    let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        workflow::commit_upserts(
            &rig.service,
            rig.snapshot().mission,
            "engine.reopen",
            "reopen",
            MissionEventType::Changed,
            vec![Entity::Task(Box::new(task.clone()))],
        )
    }))
    .expect_err("succeeded -> ready is not an edge");
    let message = refused
        .downcast_ref::<String>()
        .cloned()
        .unwrap_or_default();
    assert!(
        message.contains(&format!(
            "engine.reopen commits state edges outside states.json: task {} Succeeded -> Ready",
            task.id
        )),
        "{message}"
    );
    assert_eq!(
        rig.snapshot().tasks[0].state,
        term_contracts::mission::types::TaskState::Succeeded,
        "nothing was committed"
    );
}

#[test]
fn approval_resume_restarts_the_checkpoint_from_the_consumed_balance() {
    let (rig, clock) = rig();
    let mut actor = rig.actor(hold());
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().any(|r| r.state == RunState::Running)
    });
    let transition = |state| {
        let snapshot = rig.snapshot();
        let mut run = snapshot.runs[0].clone();
        run.state = state;
        workflow::commit_upserts(
            &rig.service,
            snapshot.mission,
            "fixture.clock",
            "clock",
            MissionEventType::Changed,
            vec![Entity::Run(Box::new(run))],
        )
        .unwrap();
    };
    advance(&clock, Duration::from_millis(400));
    transition(RunState::AwaitingInput);
    assert_eq!(rig.snapshot().runs[0].active_time_ms.get(), 400);
    advance(&clock, Duration::from_secs(10));
    transition(RunState::Running);
    advance(&clock, Duration::from_millis(1500));
    rig.service.dispatch_tick().unwrap();
    assert_eq!(rig.snapshot().runs[0].active_time_ms.get(), 1900);
    assert_eq!(rig.snapshot().mission.active_time_ms.get(), 1900);
    actor.shutdown();
}
