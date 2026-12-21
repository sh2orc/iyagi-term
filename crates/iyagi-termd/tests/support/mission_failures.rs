use super::*;
use term_contracts::mission::MissionErrorCode;

fn failed_factory(code: MissionErrorCode) -> AdapterFactory {
    Arc::new(move |_| {
        Ok(scripted(FakeScript {
            steps: vec![FakeStep::Fail {
                code: serde_json::to_value(code).unwrap().as_str().unwrap().into(),
                message: "fixture confirmed failure".into(),
            }],
            ..Default::default()
        }))
    })
}
fn failed_rig() -> (Rig, MissionActor) {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let mut actor = rig.actor(failed_factory(MissionErrorCode::AuthRequired));
    rig.tick_until(&mut actor, |s| s.decisions.iter().any(is_failure));
    (rig, actor)
}
fn is_failure(d: &Decision) -> bool {
    d.state == DecisionState::Open
        && d.kind == DecisionKind::Recovery
        && d.options.iter().any(|o| o.id == "stop_failed_mission")
}
fn decision(rig: &Rig) -> Decision {
    rig.snapshot()
        .decisions
        .into_iter()
        .find(is_failure)
        .unwrap()
}
fn answer(rig: &Rig, choice: &Decision, option: &str) -> Value {
    json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":rig.snapshot().mission.revision,"decision_id":choice.id,"option_id":option,"answer_ref":null})
}
fn control(rig: &Rig, action: &str) {
    rpc(
        &rig.service,
        &rig.conn,
        "mission.control",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":rig.snapshot().mission.revision,"action":action}),
    );
}
fn retry(rig: &Rig, task: &Task, binding: Option<&Id>) -> Value {
    json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":rig.snapshot().mission.revision,"task_id":task.id,"action":"retry","binding_id":binding})
}
fn queue_instruction(rig: &Rig) {
    let artifacts = ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions"));
    let body = workflow::store_artifact(
        &artifacts,
        &rig.id,
        "text/plain",
        b"Keep the original requirements and continue after recovery.",
    )
    .unwrap();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.message",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":rig.snapshot().mission.revision,"target_task_id":null,"body_ref":body}),
    );
}

#[test]
fn authentication_failure_and_new_instructions_wait_for_one_explicit_recovery() {
    let (rig, mut actor) = failed_rig();
    queue_instruction(&rig);
    let before = rig.snapshot();
    let choice = decision(&rig);
    assert!(
        !choice.blocking,
        "independent tasks must remain dispatchable"
    );
    assert_eq!(choice.requesting_run_id, Some(before.runs[0].id.clone()));
    for _ in 0..8 {
        actor.tick().unwrap();
    }
    let after = rig.snapshot();
    assert_eq!(after.mission.revision, before.mission.revision);
    assert_eq!(after.tasks.len(), 1);
    assert_eq!(after.runs.len(), 1);
    assert_eq!(after.decisions.iter().filter(|d| is_failure(d)).count(), 1);
    assert_eq!(after.mission.automatic_start_count, 1);
    actor.shutdown();
}

#[test]
fn preparation_failure_with_queued_context_does_not_create_a_plan_loop() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    queue_instruction(&rig);
    let snapshot = rig.snapshot();
    let mut task = snapshot.tasks[0].clone();
    let artifacts = ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions"));
    task.contract.objective_ref = workflow::store_artifact(
        &artifacts,
        &rig.id,
        "text/plain",
        &vec![
            b'x';
            term_contracts::mission::validation::MissionLimits::load().max_context_bytes + 1
        ],
    )
    .unwrap();
    workflow::commit_upserts(
        &rig.service,
        snapshot.mission,
        "fixture.context",
        "oversized",
        MissionEventType::Changed,
        vec![Entity::Task(Box::new(task))],
    )
    .unwrap();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = calls.clone();
    let mut actor = rig.actor(Arc::new(move |_| {
        seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Err(std::io::Error::other("must not reach provider"))
    }));
    rig.tick_until(&mut actor, |s| s.decisions.iter().any(is_failure));
    let before = rig.snapshot();
    assert_eq!(
        before.runs[0].failure_code,
        Some(MissionErrorCode::ContextTooLarge)
    );
    for _ in 0..8 {
        actor.tick().unwrap();
    }
    assert_eq!(rig.snapshot().mission.revision, before.mission.revision);
    assert_eq!(rig.snapshot().tasks.len(), 1);
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    actor.shutdown();
}

#[test]
fn retry_decision_is_atomic_replays_and_preserves_the_failed_run() {
    let (rig, mut actor) = failed_rig();
    actor.shutdown();
    let old = rig.snapshot().runs[0].clone();
    let choice = decision(&rig);
    let mut params = answer(&rig, &choice, "retry_failed_task");
    params["expected_binding_revision"] = json!("0");
    let stale = rig
        .service
        .handle(&rig.conn, "mission.decision.answer", &params)
        .err()
        .unwrap();
    assert_eq!(
        stale.details.reason_code.as_deref(),
        Some("binding_revision_changed")
    );
    assert_eq!(decision(&rig).id, choice.id);
    params["request_id"] = json!(Id::generate());
    params["expected_binding_revision"] =
        rig.storage.mission_bindings().unwrap()[0]["revision"].clone();
    let result = rpc(
        &rig.service,
        &rig.conn,
        "mission.decision.answer",
        params.clone(),
    );
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.tasks[0].state, TaskState::Ready);
    assert!(snapshot.tasks[0].pending_binding_fingerprint.is_some());
    assert_eq!(
        snapshot.tasks[0].attempt_count, 1,
        "only dispatch consumes an attempt"
    );
    assert_eq!(snapshot.mission.open_decision_count, 0);
    assert_eq!(
        snapshot
            .decisions
            .iter()
            .find(|d| d.id == choice.id)
            .unwrap()
            .state,
        DecisionState::Answered
    );
    assert_eq!(
        rpc(
            &rig.service,
            &rig.conn,
            "mission.decision.answer",
            params.clone()
        ),
        result
    );
    let mut actor = rig.actor(factory(Arc::new(Mutex::new(vec![]))));
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let final_state = rig.snapshot();
    assert_eq!(
        final_state.runs.iter().find(|r| r.id == old.id).unwrap(),
        &old
    );
    assert_eq!(
        final_state
            .runs
            .iter()
            .filter(|r| r.task_id == old.task_id)
            .count(),
        2
    );
    assert_eq!(
        rpc(&rig.service, &rig.conn, "mission.decision.answer", params),
        result
    );
    actor.shutdown();
}

#[test]
fn paused_recovery_stays_ready_until_resume_and_obsoletes_an_old_choice() {
    let (rig, mut actor) = failed_rig();
    let old_choice = decision(&rig);
    control(&rig, "pause");
    let task = rig.snapshot().tasks[0].clone();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        retry(&rig, &task, None),
    );
    actor.tick().unwrap();
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.mission.state, MissionState::Paused);
    assert_eq!(snapshot.runs.len(), 1);
    assert_eq!(snapshot.tasks[0].state, TaskState::Ready);
    assert_eq!(
        snapshot
            .decisions
            .iter()
            .find(|d| d.id == old_choice.id)
            .unwrap()
            .state,
        DecisionState::Obsolete
    );
    assert_eq!(
        rig.service
            .handle(
                &rig.conn,
                "mission.decision.answer",
                &answer(&rig, &old_choice, "retry_failed_task")
            )
            .err()
            .unwrap()
            .code,
        MissionErrorCode::StaleDecision
    );
    actor.shutdown();
    control(&rig, "resume");
    let mut actor = rig.actor(factory(Arc::new(Mutex::new(vec![]))));
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    actor.shutdown();
}

#[test]
fn ended_failure_can_retry_after_all_legacy_limits_without_policy_changes() {
    let (rig, mut actor) = failed_rig();
    let first = decision(&rig);
    let mut mission = rig.snapshot().mission;
    mission.policy.max_attempts_per_task = 1;
    mission.policy.max_automatic_starts = mission.automatic_start_count;
    mission.active_time_ms = mission.policy.active_time_limit_ms.clone();
    workflow::commit_upserts(
        &rig.service,
        mission,
        "fixture.budget",
        "reduce",
        MissionEventType::Changed,
        vec![],
    )
    .unwrap();
    actor.tick().unwrap();
    let current = decision(&rig);
    assert_eq!(current.id, first.id);
    assert!(current.options.iter().any(|o| o.id == "retry_failed_task"));
    let before = rig.snapshot();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        retry(&rig, &before.tasks[0], None),
    );
    let after = rig.snapshot();
    assert_eq!(after.tasks[0].state, TaskState::Ready);
    assert_eq!(after.runs, before.runs);
    assert_eq!(after.mission.policy, before.mission.policy);
    actor.shutdown();
}

#[test]
fn expired_diagnostic_upload_removes_only_the_unregistered_body() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let root = rig.dir.path().join("missions");
    let artifacts = ArtifactStore::new(rig.storage.clone(), root.clone());
    let connection = rusqlite::Connection::open(rig.dir.path().join("state.db")).unwrap();
    let save = || workflow::store_artifact(&artifacts, &rig.id, "text/plain", b"diagnostic");
    connection
        .execute_batch(
            "CREATE TRIGGER fail_publish BEFORE INSERT ON orch_artifacts
             BEGIN SELECT RAISE(ABORT, 'fixture publish outage'); END;",
        )
        .unwrap();
    assert_eq!(
        save().unwrap_err().code,
        MissionErrorCode::StorageUnavailable
    );
    connection
        .execute_batch(
            "DROP TRIGGER fail_publish;
             UPDATE orch_uploads SET expires_at = '2000-01-01T00:00:00Z'
             WHERE committed_artifact_id IS NULL;",
        )
        .unwrap();
    let expired = rig
        .storage
        .mission_expired_uploads("2001-01-01T00:00:00Z")
        .unwrap();
    assert_eq!(expired.len(), 1);
    let id = &expired[0].0;
    let body = root
        .join("artifacts")
        .join(&id.as_str()[..2])
        .join(id.as_str());
    assert_eq!(std::fs::read(&body).unwrap(), b"diagnostic");

    // A directory in place of the file makes unlink fail even as root.
    let held = root.join("held-diagnostic");
    std::fs::rename(&body, &held).unwrap();
    std::fs::create_dir(&body).unwrap();
    let saved = save().unwrap();
    assert_eq!(
        rig.storage
            .mission_expired_uploads("2001-01-01T00:00:00Z")
            .unwrap(),
        expired
    );
    // A stale sweep cannot claim a committed upload. A writer that read the
    // expired upload before cleanup cannot register it while cleanup is pending.
    connection
        .execute(
            "UPDATE orch_uploads SET expires_at = '2000-01-01T00:00:00Z' WHERE id = ?1",
            [saved.id.as_str()],
        )
        .unwrap();
    assert!(rig
        .storage
        .mission_upload_claim_expired(saved.id.clone())
        .is_err());
    assert!(rig.storage.mission_upload_drop(saved.id.clone()).is_err());
    let mut late = rig.storage.mission_artifact(&saved.id).unwrap().unwrap();
    late.id = id.clone();
    late.relative_path = format!("artifacts/{}/{id}", &id.as_str()[..2]);
    assert!(rig
        .storage
        .mission_artifact_commit(id.clone(), late.clone())
        .is_err());
    std::fs::remove_dir(&body).unwrap();
    std::fs::rename(&held, &body).unwrap();
    let reopened = ArtifactStore::new(rig.storage.clone(), root);
    workflow::store_artifact(&reopened, &rig.id, "text/plain", b"next").unwrap();
    assert!(!body.exists());
    assert!(rig
        .storage
        .mission_expired_uploads("2001-01-01T00:00:00Z")
        .unwrap()
        .is_empty());
    assert!(rig.storage.mission_upload(id).unwrap().is_none());
    assert!(rig
        .storage
        .mission_artifact_commit(id.clone(), late)
        .is_err());
    assert!(rig.storage.mission_artifact(id).unwrap().is_none());
    assert_eq!(
        artifacts.read_mission_body(&rig.id, &saved, 4096).unwrap(),
        b"diagnostic"
    );
}

#[test]
fn unsent_failure_releases_workspace_even_when_diagnostic_storage_fails() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let root = rig.dir.path().join("missions");
    let directory = root.join(rig.id.as_str());
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(directory.join("workspaces"), b"keep").unwrap();
    // Let the prompt commit before workspace allocation. Fail the diagnostic
    // and recovery question writes, leaving the state tables writable.
    let connection = rusqlite::Connection::open(rig.dir.path().join("state.db")).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER fail_diagnostic BEFORE INSERT ON orch_artifacts
             WHEN EXISTS (SELECT 1 FROM orch_entities
                          WHERE mission_id = NEW.mission_id AND kind = 'workspace')
             BEGIN SELECT RAISE(ABORT, 'fixture diagnostic outage'); END;",
        )
        .unwrap();
    let mut actor = rig.actor(Arc::new(|_| panic!("no CLI should start")));
    rig.tick_until(&mut actor, |s| {
        s.tasks.iter().any(|task| task.state == TaskState::Failed)
    });
    let snapshot = rig.snapshot();
    let run = &snapshot.runs[0];
    assert_eq!(run.state, RunState::Failed);
    assert_eq!(run.dispatch_state, RunDispatchState::Unsent);
    assert_eq!(run.failure_code, Some(MissionErrorCode::Internal));
    assert!(run.result_ref.is_none());
    assert!(snapshot.tasks[0].active_run_id.is_none());
    assert_eq!(
        snapshot.tasks[0].blocked_code.as_deref(),
        Some("workspace_directory_collision")
    );
    assert!(snapshot.workspaces[0].writer_run_id.is_none());
    assert_eq!(snapshot.workspaces[0].state, WorkspaceState::Retained);
    assert!(outbox_settled(&rig.storage.mission_outbox().unwrap()));

    // Keep the outage through another tick. Dependency updates must still
    // commit even though the recovery question cannot be published yet.
    actor.set_dispatch_permitted(false);
    let independent = add_independent_and_dependents(&rig);
    actor.tick().unwrap();
    let pending = rig.snapshot();
    assert!(!pending.decisions.iter().any(is_failure));
    assert_eq!(pending.mission.open_decision_count, 0);
    assert_eq!(
        pending
            .tasks
            .iter()
            .filter(|t| t.blocked_code.as_deref() == Some("dependency_failed"))
            .count(),
        2
    );
    assert!(pending.tasks.iter().any(|t| {
        t.id == independent && t.state == TaskState::Planned && t.blocked_code.is_none()
    }));

    connection
        .execute_batch("DROP TRIGGER fail_diagnostic")
        .unwrap();
    actor.tick().unwrap();
    actor.tick().unwrap();
    let recovered = rig.snapshot();
    assert_eq!(recovered.mission.open_decision_count, 1);
    assert_eq!(
        recovered.decisions.iter().filter(|d| is_failure(d)).count(),
        1
    );
    assert_eq!(decision(&rig).requesting_run_id.as_ref(), Some(&run.id));
    let question = ArtifactStore::new(rig.storage.clone(), root)
        .read_mission_body(&rig.id, &decision(&rig).question_ref, 4096)
        .unwrap();
    assert!(String::from_utf8(question)
        .unwrap()
        .contains("No result was saved"));
    assert_eq!(recovered.runs.len(), 1);
    actor.shutdown();
}

#[test]
fn planning_retry_checks_for_new_git_worktrees_collision_after_auth_failure() {
    let (rig, actor) = failed_rig();
    let blocker = rig.repo.path().join(".git/worktrees");
    if blocker.is_dir() {
        std::fs::rename(&blocker, blocker.with_file_name("saved-worktrees")).unwrap();
    }
    std::fs::write(&blocker, b"keep").unwrap();
    check_collision_retries(
        rig,
        actor,
        blocker,
        "git_worktrees_directory_collision",
        |path| assert_eq!(std::fs::read(path).unwrap(), b"keep"),
    );
}

#[test]
fn git_worktree_creation_failure_is_identified_before_cli_dispatch() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    // Block Git's administrative directory without relying on filesystem permissions.
    let blocker = rig.repo.path().join(".git/worktrees");
    std::fs::write(&blocker, b"keep").unwrap();
    let mut actor = rig.actor(Arc::new(|_| panic!("worktree failure must precede launch")));
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().any(|run| run.state == RunState::Failed)
    });
    let snapshot = rig.snapshot();
    let run = &snapshot.runs[0];
    assert_eq!(run.dispatch_state, RunDispatchState::Unsent);
    assert_eq!(run.failure_code, Some(MissionErrorCode::Internal));
    assert!(run.workspace_id.is_some());
    assert_eq!(
        snapshot.tasks[0].blocked_code.as_deref(),
        Some("git_worktrees_directory_collision")
    );
    let root = rig.dir.path().join("missions");
    let body = ArtifactStore::new(rig.storage.clone(), root)
        .read_mission_body(&rig.id, run.result_ref.as_ref().unwrap(), 4096)
        .unwrap();
    assert!(body.starts_with(b"cannot create detached Git worktree: "));
    check_collision_retries(
        rig,
        actor,
        blocker,
        "git_worktrees_directory_collision",
        |path| assert_eq!(std::fs::read(path).unwrap(), b"keep"),
    );
}

#[test]
fn planning_workspace_collision_records_the_unsent_failure_without_overwriting_the_file() {
    check_planning_workspace_collision(
        |path| std::fs::write(path, b"keep").unwrap(),
        |path| assert_eq!(std::fs::read(path).unwrap(), b"keep"),
    );
}

#[cfg(unix)]
#[test]
fn dangling_workspace_link_blocks_planning_and_model_retry_until_moved() {
    let target = std::path::Path::new("missing-workspaces");
    check_planning_workspace_collision(
        |path| std::os::unix::fs::symlink(target, path).unwrap(),
        |path| {
            assert_eq!(std::fs::read_link(path).unwrap(), target);
            assert!(!path.exists());
        },
    );
}

#[cfg(unix)]
#[test]
fn unresolvable_workspace_links_block_planning_and_model_retry_until_moved() {
    for target in ["workspaces", "regular-file/child"] {
        check_planning_workspace_collision(
            |path| {
                std::fs::write(path.with_file_name("regular-file"), b"keep").unwrap();
                std::os::unix::fs::symlink(target, path).unwrap();
            },
            |path| {
                assert_eq!(
                    std::fs::read_link(path).unwrap(),
                    std::path::Path::new(target)
                );
                assert_eq!(
                    std::fs::read(path.with_file_name("regular-file")).unwrap(),
                    b"keep"
                );
            },
        );
    }
}

fn check_planning_workspace_collision(
    create: impl FnOnce(&std::path::Path),
    check_preserved: impl FnOnce(&std::path::Path),
) {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let root = rig.dir.path().join("missions");
    let directory = root.join(rig.id.as_str());
    std::fs::create_dir_all(&directory).unwrap();
    let collision = directory.join("workspaces");
    create(&collision);
    let mut actor = rig.actor(Arc::new(|_| {
        panic!("workspace failure must precede launch")
    }));
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().any(|run| run.state == RunState::Failed)
    });
    let snapshot = rig.snapshot();
    let run = &snapshot.runs[0];
    assert_eq!(run.dispatch_state, RunDispatchState::Unsent);
    assert_eq!(run.failure_code, Some(MissionErrorCode::Internal));
    assert_eq!(
        snapshot.tasks[0].blocked_code.as_deref(),
        Some("workspace_directory_collision")
    );
    let body = ArtifactStore::new(rig.storage.clone(), root)
        .read_mission_body(&rig.id, run.result_ref.as_ref().unwrap(), 4096)
        .unwrap();
    assert!(body.starts_with(b"a file occupies the workspaces directory: "));
    check_collision_retries(
        rig,
        actor,
        collision,
        "workspace_directory_collision",
        check_preserved,
    );
}

fn check_collision_retries(
    rig: Rig,
    mut actor: MissionActor,
    collision: std::path::PathBuf,
    reason: &str,
    check_preserved: impl FnOnce(&std::path::Path),
) {
    rig.tick_until(&mut actor, |s| s.decisions.iter().any(is_failure));
    let before = rig.snapshot();
    let task = &before.tasks[0];
    let binding = &before.mission.policy.allowed_binding_ids[0];
    let choice = decision(&rig);
    for (method, params) in [
        ("mission.task.control", retry(&rig, task, None)),
        ("mission.task.control", retry(&rig, task, Some(binding))),
        (
            "mission.decision.answer",
            answer(&rig, &choice, "retry_failed_task"),
        ),
    ] {
        let err = rig
            .service
            .handle(&rig.conn, method, &params)
            .err()
            .unwrap();
        assert_eq!(err.code, MissionErrorCode::InvalidState);
        assert_eq!(err.details.reason_code.as_deref(), Some(reason));
    }
    let after = rig.snapshot();
    assert_eq!(after.mission.revision, before.mission.revision);
    assert_eq!(after.tasks, before.tasks);
    assert_eq!(after.runs, before.runs);
    assert_eq!(decision(&rig).id, choice.id);
    check_preserved(&collision);

    std::fs::rename(&collision, collision.with_file_name("saved-file")).unwrap();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        retry(&rig, task, None),
    );
    let recovered = rig.snapshot();
    assert_eq!(recovered.tasks[0].state, TaskState::Ready);
    assert_eq!(recovered.tasks[0].blocked_code, None);
    assert_eq!(recovered.tasks[0].attempt_count, task.attempt_count);
    actor.shutdown();
}

#[test]
fn missing_planning_repository_preserves_failure_and_attempt_count() {
    let (rig, mut actor) = failed_rig();
    let before = rig.snapshot();
    let task = &before.tasks[0];
    assert_eq!(task.kind, TaskKind::Plan);
    let moved = rig.dir.path().join("moved-repo");
    std::fs::rename(rig.repo.path(), &moved).unwrap();
    for binding in [None, task.binding_id.as_ref()] {
        let err = rig
            .service
            .handle(
                &rig.conn,
                "mission.task.control",
                &retry(&rig, task, binding),
            )
            .err()
            .unwrap();
        assert_eq!(
            err.details.reason_code.as_deref(),
            Some("planning_base_unavailable")
        );
    }
    let after = rig.snapshot();
    assert_eq!(after.mission.revision, before.mission.revision);
    assert_eq!(after.tasks[0].attempt_count, task.attempt_count);
    assert!(after.decisions.iter().any(is_failure));
    std::fs::rename(moved, rig.repo.path()).unwrap();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        retry(&rig, task, None),
    );
    assert_eq!(rig.snapshot().tasks[0].state, TaskState::Ready);
    actor.shutdown();
}

#[test]
fn planning_retry_rejects_redirected_git_directory_even_with_the_same_commit() {
    let (rig, mut actor) = failed_rig();
    let before = rig.snapshot();
    let task = &before.tasks[0];
    let repo = rig.repo.path();
    let link = repo.join(".git");
    let moved = repo.join("saved-git");
    std::fs::rename(&link, &moved).unwrap();
    std::fs::write(&link, "gitdir: saved-git\n").unwrap();
    assert_eq!(git(repo, &["rev-parse", "HEAD"]), before.mission.base_oid);
    for binding in [None, task.binding_id.as_ref()] {
        let err = rig
            .service
            .handle(
                &rig.conn,
                "mission.task.control",
                &retry(&rig, task, binding),
            )
            .err()
            .unwrap();
        assert_eq!(
            err.details.reason_code.as_deref(),
            Some("planning_base_unavailable")
        );
    }
    let after = rig.snapshot();
    assert_eq!(after.mission.revision, before.mission.revision);
    assert_eq!(after.tasks, before.tasks);
    assert_eq!(after.runs, before.runs);
    assert!(after.decisions.iter().any(is_failure));

    std::fs::remove_file(&link).unwrap();
    std::fs::rename(&moved, &link).unwrap();
    git(repo, &["commit", "--allow-empty", "-qm", "advance HEAD"]);
    rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        retry(&rig, task, None),
    );
    let restored = rig.snapshot();
    assert_eq!(restored.tasks[0].state, TaskState::Ready);
    assert_eq!(restored.mission.base_oid, before.mission.base_oid);

    // Redirect again after the retry was accepted, before the actor prepares it.
    std::fs::rename(&link, &moved).unwrap();
    std::fs::write(&link, "gitdir: saved-git\n").unwrap();
    rig.tick_until(&mut actor, |s| s.tasks[0].state == TaskState::Failed);
    let rejected = rig.snapshot();
    let run = rejected.runs.iter().max_by_key(|r| r.attempt).unwrap();
    assert_eq!(run.attempt, task.attempt_count + 1);
    assert_eq!(run.dispatch_state, RunDispatchState::Unsent);
    assert_eq!(run.failure_code, Some(MissionErrorCode::InvalidState));
    assert!(run.workspace_id.is_none());
    assert!(run.exec_id.is_none());
    assert_eq!(
        rejected.tasks[0].blocked_code.as_deref(),
        Some("planning_base_unavailable")
    );
    std::fs::remove_file(&link).unwrap();
    std::fs::rename(&moved, &link).unwrap();
    actor.shutdown();
}

#[test]
fn queued_retry_requires_reassignment_if_the_same_binding_changes_model() {
    let (rig, mut actor) = failed_rig();
    let task = rig.snapshot().tasks[0].clone();
    let mut binding: Binding =
        serde_json::from_value(rig.storage.mission_bindings().unwrap().remove(0)).unwrap();
    let before = rig.snapshot();
    let mut stale = retry(&rig, &task, Some(&binding.id));
    stale["expected_binding_revision"] = json!("0");
    let error = rig
        .service
        .handle(&rig.conn, "mission.task.control", &stale)
        .err()
        .unwrap();
    assert_eq!(error.code, MissionErrorCode::ModelUnavailable);
    assert_eq!(
        error.details.reason_code.as_deref(),
        Some("binding_revision_changed")
    );
    let unchanged = rig.snapshot();
    assert_eq!(unchanged.mission.revision, before.mission.revision);
    assert_eq!(unchanged.tasks, before.tasks);
    assert_eq!(unchanged.runs, before.runs);
    assert_eq!(unchanged.decisions, before.decisions);
    let mut selected = retry(&rig, &task, Some(&binding.id));
    selected["expected_binding_revision"] = json!(binding.revision);
    rpc(&rig.service, &rig.conn, "mission.task.control", selected);
    let queued = rig.snapshot();
    assert!(queued.tasks[0].pending_binding_fingerprint.is_some());
    binding.model_id = "changed-while-queued".into();
    let saved = rpc(
        &rig.service,
        &rig.conn,
        "binding.save",
        json!({"request_id":Id::generate(),"expected_revision":binding.revision,"binding":binding}),
    );
    actor.tick().unwrap();
    let blocked = rig.snapshot();
    assert_eq!(blocked.tasks[0].state, TaskState::Blocked);
    assert_eq!(
        blocked.tasks[0].blocked_code.as_deref(),
        Some("binding_changed")
    );
    assert_eq!(blocked.tasks[0].attempt_count, task.attempt_count);
    assert_eq!(blocked.runs, queued.runs);
    let mut reassign = json!({"request_id":Id::generate(),"mission_id":rig.id,
        "expected_revision":blocked.mission.revision,"task_id":task.id,
        "action":"reassign","binding_id":binding.id,"expected_binding_revision":binding.revision});
    let error = rig
        .service
        .handle(&rig.conn, "mission.task.control", &reassign)
        .err()
        .unwrap();
    assert_eq!(
        error.details.reason_code.as_deref(),
        Some("binding_revision_changed")
    );
    assert_eq!(rig.snapshot().tasks, blocked.tasks);
    reassign["request_id"] = json!(Id::generate());
    reassign["expected_binding_revision"] = saved["binding"]["revision"].clone();
    rpc(&rig.service, &rig.conn, "mission.task.control", reassign);
    // A display-only change increments the revision but leaves the target intact.
    binding.label = "Renamed connection".into();
    rpc(
        &rig.service,
        &rig.conn,
        "binding.save",
        json!({"request_id":Id::generate(),"expected_revision":saved["binding"]["revision"],"binding":binding}),
    );
    actor.tick().unwrap();
    let dispatched = rig.snapshot();
    assert!(dispatched.tasks[0].pending_binding_fingerprint.is_none());
    assert_eq!(dispatched.runs.len(), queued.runs.len() + 1);
    let run = dispatched
        .runs
        .iter()
        .find(|run| run.task_id == task.id && run.attempt == task.attempt_count + 1)
        .unwrap();
    assert_eq!(
        run.binding_snapshot.as_ref().unwrap().model_id,
        binding.model_id
    );
    actor.shutdown();
}

#[test]
fn reassignment_releases_a_retry_blocked_by_a_disabled_binding() {
    let (rig, mut actor) = failed_rig();
    let task = rig.snapshot().tasks[0].clone();
    let mut binding: Binding =
        serde_json::from_value(rig.storage.mission_bindings().unwrap().remove(0)).unwrap();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        retry(&rig, &task, Some(&binding.id)),
    );
    binding.enabled = false;
    let saved = rpc(
        &rig.service,
        &rig.conn,
        "binding.save",
        json!({"request_id":Id::generate(),"expected_revision":binding.revision,"binding":binding}),
    );
    actor.tick().unwrap();
    let blocked = rig.snapshot();
    assert_eq!(blocked.tasks[0].state, TaskState::Blocked);
    assert_eq!(
        blocked.tasks[0].blocked_code.as_deref(),
        Some("binding_unavailable")
    );
    assert_eq!(blocked.runs.len(), 1);
    let reassign = || {
        json!({"request_id":Id::generate(),"mission_id":rig.id,
            "expected_revision":rig.snapshot().mission.revision,"task_id":task.id,
            "action":"reassign","binding_id":binding.id})
    };
    assert_eq!(
        rig.service
            .handle(&rig.conn, "mission.task.control", &reassign())
            .err()
            .unwrap()
            .code,
        MissionErrorCode::ModelUnavailable
    );
    assert_eq!(rig.snapshot().tasks[0], blocked.tasks[0]);
    let mut restored = saved["binding"].clone();
    restored["enabled"] = json!(true);
    rpc(
        &rig.service,
        &rig.conn,
        "binding.save",
        json!({"request_id":Id::generate(),"expected_revision":restored["revision"],"binding":restored}),
    );
    rpc(&rig.service, &rig.conn, "mission.task.control", reassign());
    let ready = rig.snapshot();
    assert_eq!(ready.tasks[0].state, TaskState::Ready);
    assert_eq!(ready.tasks[0].blocked_code, None);
    assert_eq!(ready.tasks[0].attempt_count, task.attempt_count);
    assert_eq!(ready.runs, blocked.runs);
    actor.tick().unwrap();
    let dispatched = rig.snapshot();
    assert_eq!(dispatched.runs.len(), 2);
    assert_eq!(dispatched.tasks[0].attempt_count, task.attempt_count + 1);
    actor.shutdown();
}

#[test]
fn binding_change_and_retry_commit_once_without_rewriting_old_execution() {
    let (rig, mut actor) = failed_rig();
    let original = rig.snapshot();
    let task = original.tasks[0].clone();
    let denied = retry(&rig, &task, Some(&Id::generate()));
    assert_eq!(
        rig.service
            .handle(&rig.conn, "mission.task.control", &denied)
            .err()
            .unwrap()
            .code,
        MissionErrorCode::PolicyDenied
    );
    assert_eq!(rig.snapshot().mission.revision, original.mission.revision);
    let mut binding = fake_binding();
    binding.model_id = "replacement-model".into();
    rpc(
        &rig.service,
        &rig.conn,
        "binding.save",
        json!({"request_id":Id::generate(),"expected_revision":"0","binding":binding}),
    );
    let mut policy = original.mission.policy.clone();
    policy.allowed_binding_ids.push(binding.id.clone());
    rpc(
        &rig.service,
        &rig.conn,
        "mission.policy.update",
        json!({"request_id":Id::generate(),"mission_id":rig.id,
        "expected_revision":rig.snapshot().mission.revision,"policy":policy,"role_bindings":original.mission.role_bindings}),
    );
    let before = rig.snapshot();
    let params = retry(&rig, &task, Some(&binding.id));
    let result = rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        params.clone(),
    );
    let after = rig.snapshot();
    assert_eq!(
        after.mission.revision.get(),
        before.mission.revision.get() + 1
    );
    assert_eq!(after.tasks[0].binding_id.as_ref(), Some(&binding.id));
    assert_eq!(after.tasks[0].state, TaskState::Ready);
    assert_eq!(after.tasks[0].attempt_count, 1);
    assert_eq!(after.runs[0], before.runs[0]);
    assert_eq!(
        rpc(&rig.service, &rig.conn, "mission.task.control", params),
        result
    );
    actor.tick().unwrap();
    let next = rig
        .snapshot()
        .runs
        .into_iter()
        .max_by_key(|r| r.attempt)
        .unwrap();
    assert_eq!(next.binding_snapshot.unwrap().id, binding.id);
    actor.shutdown();
}

fn add_independent_and_dependents(rig: &Rig) -> Id {
    let snapshot = rig.snapshot();
    let failed = &snapshot.tasks[0];
    let mut independent = failed.clone();
    independent.id = Id::generate();
    independent.role = Some(Role::Builder);
    independent.kind = TaskKind::Implement;
    independent.state = TaskState::Planned;
    independent.attempt_count = 0;
    independent.blocked_code = None;
    independent.active_run_id = None;
    independent.ordinal = 2;
    independent.contract.allowed_paths = vec!["independent.txt".into()];
    independent.contract.expected_outputs = vec![ExpectedOutput::Patch];
    let mut dependent = independent.clone();
    dependent.id = Id::generate();
    dependent.ordinal = 3;
    dependent.depends_on = vec![failed.id.clone()];
    let mut transitive = dependent.clone();
    transitive.id = Id::generate();
    transitive.ordinal = 4;
    transitive.depends_on = vec![dependent.id.clone()];
    let id = independent.id.clone();
    let mut mission = snapshot.mission;
    mission.phase = Phase::Implementing;
    workflow::commit_upserts(
        &rig.service,
        mission,
        "fixture.tasks",
        "independent",
        MissionEventType::Changed,
        vec![
            Entity::Task(Box::new(independent)),
            Entity::Task(Box::new(dependent)),
            Entity::Task(Box::new(transitive)),
        ],
    )
    .unwrap();
    id
}

#[test]
fn implementation_retry_checks_for_new_workspace_collision_after_auth_failure() {
    let (rig, mut actor) = failed_rig();
    actor.shutdown();
    let independent = add_independent_and_dependents(&rig);
    let mut actor = rig.actor(failed_factory(MissionErrorCode::AuthRequired));
    rig.tick_until(&mut actor, |s| {
        s.tasks
            .iter()
            .any(|t| t.id == independent && t.state == TaskState::Failed)
    });
    actor.shutdown();
    let before = rig.snapshot();
    let task = before.tasks.iter().find(|t| t.id == independent).unwrap();
    assert!(before.runs.iter().any(
        |r| r.task_id == independent && r.failure_code == Some(MissionErrorCode::AuthRequired)
    ));
    let directory = rig.dir.path().join("missions").join(rig.id.as_str());
    let binding = &before.mission.policy.allowed_binding_ids[0];
    for (collision, reason) in [
        (
            directory.join("workspaces"),
            "workspace_directory_collision",
        ),
        (
            rig.repo.path().join(".git/worktrees"),
            "git_worktrees_directory_collision",
        ),
    ] {
        let saved = collision.with_file_name("saved-directory");
        let existed = collision.is_dir();
        if existed {
            std::fs::rename(&collision, &saved).unwrap();
        }
        std::fs::write(&collision, b"keep").unwrap();
        for selection in [None, Some(binding)] {
            let params = retry(&rig, task, selection);
            let err = rig
                .service
                .handle(&rig.conn, "mission.task.control", &params)
                .err()
                .unwrap();
            assert_eq!(err.details.reason_code.as_deref(), Some(reason));
        }
        assert_eq!(rig.snapshot().mission.revision, before.mission.revision);
        assert_eq!(std::fs::read(&collision).unwrap(), b"keep");
        std::fs::remove_file(&collision).unwrap();
        if existed {
            std::fs::rename(saved, collision).unwrap();
        }
    }
}

#[test]
fn implementation_workspace_collision_blocks_retry_until_the_file_is_moved() {
    let (rig, mut actor) = failed_rig();
    actor.shutdown();
    let independent = add_independent_and_dependents(&rig);
    let directory = rig.dir.path().join("missions").join(rig.id.as_str());
    let collision = directory.join("workspaces");
    if collision.is_dir() {
        std::fs::rename(&collision, directory.join("saved-workspaces")).unwrap();
    }
    std::fs::write(&collision, b"keep").unwrap();
    let mut actor = rig.actor(Arc::new(|_| {
        panic!("workspace failure must precede launch")
    }));
    rig.tick_until(&mut actor, |s| {
        s.tasks
            .iter()
            .any(|t| t.id == independent && t.state == TaskState::Failed)
    });
    let before = rig.snapshot();
    let task = before.tasks.iter().find(|t| t.id == independent).unwrap();
    assert_eq!(
        task.blocked_code.as_deref(),
        Some("workspace_directory_collision")
    );
    let params = retry(&rig, task, None);
    let err = rig
        .service
        .handle(&rig.conn, "mission.task.control", &params)
        .err()
        .unwrap();
    assert_eq!(
        err.details.reason_code.as_deref(),
        Some("workspace_directory_collision")
    );
    assert_eq!(rig.snapshot().mission.revision, before.mission.revision);
    assert_eq!(std::fs::read(&collision).unwrap(), b"keep");
    std::fs::rename(&collision, directory.join("saved-file")).unwrap();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        retry(&rig, task, None),
    );
    let after = rig.snapshot();
    let ready = after.tasks.iter().find(|t| t.id == independent).unwrap();
    assert_eq!(ready.state, TaskState::Ready);
    assert_eq!(ready.blocked_code, None);
    actor.shutdown();
}

#[test]
fn dependency_failures_are_visible_while_independent_work_continues() {
    let (rig, mut actor) = failed_rig();
    actor.shutdown();
    let independent = add_independent_and_dependents(&rig);
    let expected = independent.clone();
    let mut actor = rig.actor(Arc::new(move |run| {
        assert_eq!(context(run)["task_id"], expected.as_str());
        std::fs::write(
            run.workspace.as_ref().unwrap().join("independent.txt"),
            "independent result",
        )
        .unwrap();
        Ok(scripted(script(ProviderResult::Patch {
            report_text: "independent success".into(),
            verification_claims: vec![],
        })))
    }));
    rig.tick_until(&mut actor, |s| {
        s.tasks
            .iter()
            .any(|t| t.id == independent && t.state == TaskState::Succeeded)
    });
    let snapshot = rig.snapshot();
    assert_eq!(
        snapshot
            .tasks
            .iter()
            .filter(|t| t.blocked_code.as_deref() == Some("dependency_failed"))
            .count(),
        2
    );
    assert_eq!(snapshot.runs.len(), 2);
    assert_eq!(snapshot.mission.phase, Phase::Implementing);
    assert!(!decision(&rig).blocking);
    // A retry clears both direct and transitive failures without launching
    // either dependent while the parent is still waiting on the user.
    let mut asking = snapshot
        .tasks
        .iter()
        .find(|t| t.state == TaskState::Failed)
        .unwrap()
        .clone();
    asking.state = TaskState::AwaitingInput;
    workflow::commit_upserts(
        &rig.service,
        snapshot.mission,
        "fixture.tasks",
        "waiting-on-answer",
        MissionEventType::Changed,
        vec![Entity::Task(Box::new(asking))],
    )
    .unwrap();
    actor.tick().unwrap();
    let waiting = rig.snapshot();
    assert_eq!(waiting.runs.len(), 2);
    assert_eq!(
        waiting
            .tasks
            .iter()
            .filter(|t| !t.depends_on.is_empty()
                && t.state == TaskState::Planned
                && t.blocked_code.is_none())
            .count(),
        2
    );
    actor.shutdown();
}

#[test]
fn ending_a_failed_mission_drains_other_owned_runs_before_terminal_state() {
    let (rig, mut actor) = failed_rig();
    actor.shutdown();
    let independent = add_independent_and_dependents(&rig);
    let mut actor = rig.actor(Arc::new(|_| {
        Ok(scripted(FakeScript {
            steps: vec![
                FakeStep::Started {
                    session_id: None,
                    turn_id: None,
                },
                FakeStep::Approval {
                    request_id: "pending-action".into(),
                    question: "awaiting user".into(),
                },
            ],
            ..Default::default()
        }))
    }));
    rig.tick_until(&mut actor, |s| {
        s.runs
            .iter()
            .any(|r| r.task_id == independent && r.state == RunState::AwaitingInput)
    });
    let choice = decision(&rig);
    rpc(
        &rig.service,
        &rig.conn,
        "mission.decision.answer",
        answer(&rig, &choice, "stop_failed_mission"),
    );
    let stopping = rig.snapshot();
    assert_eq!(stopping.mission.state, MissionState::Stopping);
    assert!(stopping.runs.iter().any(|r| r.state.holds_execution_slot()));
    rig.tick_until(&mut actor, |s| s.mission.state == MissionState::Failed);
    let stopped = rig.snapshot();
    assert_eq!(
        stopped.mission.failure_code,
        Some(MissionErrorCode::AuthRequired)
    );
    assert!(!stopped.runs.iter().any(|r| r.state.holds_execution_slot()));
    assert_eq!(stopped.mission.open_decision_count, 0);
    actor.shutdown();
}

#[test]
fn failed_decision_storage_is_reconciled_without_another_provider_start() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let connection = rusqlite::Connection::open(rig.dir.path().join("state.db")).unwrap();
    connection.execute_batch("CREATE TRIGGER fail_recovery_decision BEFORE INSERT ON orch_entities WHEN NEW.kind = 'decision' BEGIN SELECT RAISE(FAIL, 'fixture recovery storage outage'); END").unwrap();
    let mut actor = rig.actor(failed_factory(MissionErrorCode::AuthRequired));
    let until = Instant::now() + Duration::from_secs(5);
    loop {
        if let Err(error) = actor.tick() {
            assert_eq!(error.code, MissionErrorCode::StorageUnavailable);
            break;
        }
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(rig.snapshot().runs[0].state, RunState::Failed);
    assert!(rig.snapshot().decisions.is_empty());
    connection
        .execute_batch("DROP TRIGGER fail_recovery_decision")
        .unwrap();
    actor.tick().unwrap();
    let before = rig.snapshot();
    for _ in 0..4 {
        actor.tick().unwrap();
    }
    assert_eq!(rig.snapshot().mission.revision, before.mission.revision);
    assert_eq!(rig.snapshot().runs.len(), 1);
    assert_eq!(
        rig.snapshot()
            .decisions
            .iter()
            .filter(|d| is_failure(d))
            .count(),
        1
    );
    actor.shutdown();
}

#[test]
fn recovery_cannot_retry_an_unknown_execution_or_a_stale_failed_run() {
    let (rig, mut actor) = failed_rig();
    actor.shutdown();
    let old_choice = decision(&rig);
    let task = rig.snapshot().tasks[0].clone();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        retry(&rig, &task, None),
    );
    let mut actor = rig.actor(Arc::new(|_| {
        Ok(scripted(FakeScript {
            steps: vec![FakeStep::Disconnect],
            ..Default::default()
        }))
    }));
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().any(|r| r.state == RunState::Unknown)
    });
    let before = rig.snapshot();
    assert_eq!(
        rig.service
            .handle(
                &rig.conn,
                "mission.task.control",
                &retry(&rig, &before.tasks[0], None)
            )
            .err()
            .unwrap()
            .code,
        MissionErrorCode::InvalidState
    );
    assert_eq!(
        rig.service
            .handle(
                &rig.conn,
                "mission.decision.answer",
                &answer(&rig, &old_choice, "retry_failed_task")
            )
            .err()
            .unwrap()
            .code,
        MissionErrorCode::StaleDecision
    );
    assert_eq!(rig.snapshot().mission.revision, before.mission.revision);
    assert_eq!(rig.snapshot().runs.len(), 2);
    assert!(rig
        .snapshot()
        .runs
        .iter()
        .any(|r| r.state == RunState::Unknown && r.state.holds_execution_slot()));
    actor.shutdown();
}

#[test]
fn retry_rechecks_disabled_bindings_even_at_the_legacy_start_limit() {
    let (rig, mut actor) = failed_rig();
    let before = rig.snapshot();
    let mut binding: Binding =
        serde_json::from_value(rig.storage.mission_bindings().unwrap().remove(0)).unwrap();
    binding.enabled = false;
    rpc(
        &rig.service,
        &rig.conn,
        "binding.save",
        json!({"request_id":Id::generate(),"expected_revision":binding.revision,"binding":binding}),
    );
    let choice = decision(&rig);
    assert_eq!(
        rig.service
            .handle(
                &rig.conn,
                "mission.decision.answer",
                &answer(&rig, &choice, "retry_failed_task")
            )
            .err()
            .unwrap()
            .code,
        MissionErrorCode::ModelUnavailable
    );
    assert_eq!(rig.snapshot().mission.revision, before.mission.revision);
    let mut mission = before.mission;
    mission.policy.max_automatic_starts = mission.automatic_start_count;
    workflow::commit_upserts(
        &rig.service,
        mission,
        "fixture.budget",
        "mission",
        MissionEventType::Changed,
        vec![],
    )
    .unwrap();
    let snapshot = rig.snapshot();
    assert_eq!(
        rig.service
            .handle(
                &rig.conn,
                "mission.task.control",
                &retry(&rig, &snapshot.tasks[0], None)
            )
            .err()
            .unwrap()
            .code,
        MissionErrorCode::ModelUnavailable
    );
    assert_eq!(rig.snapshot().mission.revision, snapshot.mission.revision);
    assert_eq!(rig.snapshot().tasks[0].state, TaskState::Failed);
    assert_eq!(decision(&rig).id, choice.id);
    actor.shutdown();
}
