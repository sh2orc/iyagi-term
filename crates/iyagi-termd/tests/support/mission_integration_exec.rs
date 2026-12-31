use super::exec_supervisor::supervisor;
use super::*;
use iyagi_termd_lib::exec::ExecSupervisor;
use std::path::PathBuf;

#[path = "mission_candidate_exclusion.rs"]
mod candidate_exclusion;

fn host(available: u64) -> term_core::AdmissionHost {
    term_core::AdmissionHost {
        total_bytes: 16 << 30,
        available_bytes: Some(available),
        sample_age_ms: 0,
        reconciliation_required: false,
        pressure: term_contracts::metrics::PressureLevel::Normal,
    }
}
fn actor(
    rig: &Rig,
    available: u64,
) -> (tokio::runtime::Runtime, Arc<ExecSupervisor>, MissionActor) {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let supervisor = supervisor(rig, &rig.service);
    supervisor.refresh_recovery().unwrap();
    supervisor.update_host(host(available));
    let actor = rig
        .actor(factory(Arc::new(Mutex::new(vec![]))))
        .with_deterministic_exec(supervisor.clone(), runtime.handle().clone());
    (runtime, supervisor, actor)
}
fn internal_run(snapshot: &workflow::MissionEntities) -> Option<&Run> {
    snapshot
        .tasks
        .iter()
        .find(|t| t.is_internal_integration())
        .and_then(|task| {
            snapshot
                .runs
                .iter()
                .filter(|r| r.task_id == task.id)
                .max_by_key(|r| r.attempt)
        })
}
fn body(rig: &Rig, reference: &ArtifactRef) -> Value {
    serde_json::from_slice(
        &ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions"))
            .read_mission_body(&rig.id, reference, 256 * 1024)
            .unwrap(),
    )
    .unwrap()
}

fn resolving_factory(mode: &'static str) -> AdapterFactory {
    let shared = if mode == "parent_symlink" {
        "src/shared.txt"
    } else {
        "shared.txt"
    };
    Arc::new(move |run| {
        let ctx = context(run);
        let result = match ctx["task_kind"].as_str().unwrap() {
            "plan" => ProviderResult::Plan {
                based_on_plan_revision: 0,
                tasks: ["a", "b", "c"].iter().map(|key| serde_json::from_value(json!({
                    "local_key": key, "title": key, "kind": "implement", "role": "builder", "required": true,
                    "parent_key": null, "depends_on_keys": [], "objective_text": "Create the assigned file",
                    "requirement_ids": [ctx["requirements"][0]["id"]], "input_artifact_ids": [],
                    "allowed_paths": [if *key == "c" && mode != "multiple" { "tail.txt" } else { shared }],
                    "expected_outputs": ["patch"], "verification_ids": [], "specialty": null,
                    "binding_id": null, "replacement_of": null } )).unwrap()).collect(),
                retire_task_ids: vec![], rationale_text: "Conflicting writers followed by another source".into(),
            },
            "implement" => {
                let name = ctx["task_contract"]["allowed_paths"][0].as_str().unwrap();
                std::fs::create_dir_all(run.workspace.as_ref().unwrap().join(name).parent().unwrap()).unwrap();
                std::fs::write(run.workspace.as_ref().unwrap().join(name), ctx["task_id"].as_str().unwrap()).unwrap();
                ProviderResult::Patch { report_text: "Writer result".into(), verification_claims: vec![] }
            }
            "integrate" if mode == "blocked" => ProviderResult::Blocked {
                code: "registry_unreachable".into(),
                report_text: "The Integrator could not reach the registry.".into(),
            },
            "integrate" => {
                assert_eq!(ctx["role"], "integrator");
                let objective: Value = serde_json::from_str(ctx["objective"].as_str().unwrap()).unwrap();
                assert!(objective["applied_count"] == 1 || (mode == "multiple" && objective["applied_count"] == 2));
                assert_eq!(objective["input_sources"].as_array().unwrap().len(), 3);
                let path = run.workspace.as_ref().unwrap();
                assert!(!path.join("tail.txt").exists(), "remaining source is applied after resolution");
                assert!(std::fs::read_to_string(path.join(shared)).unwrap().contains("<<<<<<<"));
                if mode != "keep_markers" { std::fs::write(path.join(shared), "resolved together\n").unwrap(); }
                #[cfg(unix)]
                if mode == "parent_symlink" {
                    let outside = path.parent().unwrap().join("external-resolution");
                    std::fs::create_dir(&outside).unwrap();
                    std::fs::write(outside.join("shared.txt"), "outside contents\n").unwrap();
                    std::fs::remove_dir_all(path.join("src")).unwrap();
                    std::os::unix::fs::symlink(outside, path.join("src")).unwrap();
                }
                if mode == "out_of_scope" { std::fs::write(path.join("base.txt"), "forbidden change\n").unwrap(); }
                ProviderResult::Patch { report_text: "Resolution report requiring host validation".into(), verification_claims: vec![] }
            }
            "review" => {
                let path = run.workspace.as_ref().unwrap();
                assert_eq!(std::fs::read_to_string(path.join("shared.txt")).unwrap(), "resolved together\n");
                if mode != "multiple" { assert!(path.join("tail.txt").is_file()); }
                ProviderResult::Review { candidate_id: serde_json::from_value(ctx["candidate"]["id"].clone()).unwrap(),
                    report_text: "Inspected resolved and remaining changes".into(), findings: vec![] }
            }
            _ => panic!("unexpected task"),
        };
        Ok(scripted(script(result)))
    })
}

#[test]
fn full_access_delegates_conflicts_and_still_waits_for_final_acceptance() {
    use iyagi_termd_lib::agent_runtime::WorkspaceAccess;

    let rig = Rig::new(
        true,
        &["ls-files", "--error-unmatch", "shared.txt", "tail.txt"],
    );
    let mission = rig.snapshot().mission;
    let mut policy = mission.policy.clone();
    policy.full_access = Some(true);
    rpc(
        &rig.service,
        &rig.conn,
        "mission.policy.update",
        json!({"request_id": Id::generate(), "mission_id": rig.id,
            "expected_revision": mission.revision, "policy": policy,
            "role_bindings": mission.role_bindings}),
    );
    let (runtime, supervisor, _) = actor(&rig, 12 << 30);
    let factory = resolving_factory("resolve");
    let mut actor = rig
        .actor(Arc::new(move |run| {
            let expected = match run.task_kind {
                Some(TaskKind::Implement | TaskKind::Integrate) => WorkspaceAccess::FullAccess,
                _ => WorkspaceAccess::DelegatedReadOnly,
            };
            assert_eq!(run.workspace_access, expected);
            factory(run)
        }))
        .with_deterministic_exec(supervisor, runtime.handle().clone());
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let after = rig.snapshot();
    assert!(after.decisions.iter().any(|d| {
        d.kind == DecisionKind::Conflict
            && d.state == DecisionState::Obsolete
            && d.selected_option_id.is_none()
    }));
    assert_eq!(git(rig.repo.path(), &["status", "--porcelain"]), "");
    actor.shutdown();
}

#[test]
fn conflict_resolution_reuses_task_and_workspace_then_verifies_and_accepts() {
    let rig = Rig::new(
        true,
        &["ls-files", "--error-unmatch", "shared.txt", "tail.txt"],
    );
    let (runtime, supervisor, _) = actor(&rig, 12 << 30);
    let mut actor = rig
        .actor(resolving_factory("resolve"))
        .with_deterministic_exec(supervisor.clone(), runtime.handle().clone());
    rig.tick_until(&mut actor, |s| {
        s.decisions
            .iter()
            .any(|d| d.kind == DecisionKind::Conflict && d.state == DecisionState::Open)
    });
    let before = rig.snapshot();
    let failed = internal_run(&before).unwrap().clone();
    let task = before
        .tasks
        .iter()
        .find(|t| t.id == failed.task_id)
        .unwrap();
    assert_eq!(task.role, Some(Role::Integrator));
    assert!(task.binding_id.is_some() && failed.binding_snapshot.is_none());
    let mut binding: Binding =
        serde_json::from_value(rig.storage.mission_bindings().unwrap().remove(0)).unwrap();
    binding.id = Id::generate();
    binding.revision = term_contracts::ids::U64String::new(0).unwrap();
    binding.label = "Explicit conflict integrator".into();
    rpc(
        &rig.service,
        &rig.conn,
        "binding.save",
        json!({"request_id": Id::generate(), "expected_revision": "0", "binding": binding}),
    );
    let mut policy = before.mission.policy.clone();
    policy.allowed_binding_ids.push(binding.id.clone());
    rpc(
        &rig.service,
        &rig.conn,
        "mission.policy.update",
        json!({"request_id": Id::generate(),
        "mission_id": rig.id, "expected_revision": before.mission.revision, "policy": policy,
        "role_bindings": before.mission.role_bindings}),
    );
    let reassign = json!({"request_id": Id::generate(), "mission_id": rig.id,
        "expected_revision": rig.snapshot().mission.revision, "task_id": task.id,
        "action": "reassign", "binding_id": binding.id});
    let assigned = rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        reassign.clone(),
    );
    assert_eq!(
        rpc(&rig.service, &rig.conn, "mission.task.control", reassign),
        assigned
    );
    assert_eq!(internal_run(&rig.snapshot()).unwrap(), &failed);
    assert_eq!(
        rig.snapshot()
            .tasks
            .iter()
            .find(|t| t.id == task.id)
            .unwrap()
            .state,
        TaskState::Failed
    );
    assert_eq!(
        rig.snapshot()
            .decisions
            .iter()
            .filter(|d| d.state == DecisionState::Open)
            .count(),
        1
    );
    control(&rig, "pause");
    rig.tick_until(&mut actor, |s| s.mission.state == MissionState::Paused);
    let paused = rig.snapshot();
    let decision = paused
        .decisions
        .iter()
        .find(|d| d.kind == DecisionKind::Conflict)
        .unwrap();
    let params = json!({"request_id": Id::generate(), "mission_id": rig.id,
        "expected_revision": paused.mission.revision, "decision_id": decision.id,
        "option_id": "resolve_and_reintegrate", "answer_ref": null});
    fault(&rig, "CREATE TRIGGER hold_resolution BEFORE UPDATE ON orch_tasks WHEN json_extract(NEW.document_json, '$.integration.step.resolving') IS NOT NULL BEGIN SELECT RAISE(ABORT, 'decision outage'); END;");
    assert!(rig
        .service
        .handle(&rig.conn, "mission.decision.answer", &params)
        .is_err());
    assert_eq!(rig.snapshot().mission.revision, paused.mission.revision);
    assert_eq!(
        rig.snapshot()
            .decisions
            .iter()
            .find(|d| d.id == decision.id)
            .unwrap()
            .state,
        DecisionState::Open
    );
    fault(&rig, "DROP TRIGGER hold_resolution;");
    let answer = rpc(
        &rig.service,
        &rig.conn,
        "mission.decision.answer",
        params.clone(),
    );
    assert_eq!(
        rpc(
            &rig.service,
            &rig.conn,
            "mission.decision.answer",
            params.clone()
        ),
        answer
    );
    for _ in 0..3 {
        actor.tick().unwrap();
    }
    assert_eq!(internal_run(&rig.snapshot()).unwrap().id, failed.id);
    control(&rig, "resume");
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let final_state = rig.snapshot();
    let mut runs: Vec<_> = final_state
        .runs
        .iter()
        .filter(|r| r.task_id == failed.task_id)
        .collect();
    runs.sort_by_key(|r| r.attempt);
    assert_eq!(runs.len(), 3);
    assert_eq!(runs[0], &failed);
    assert_eq!(
        runs[1].binding_snapshot.as_ref().map(|b| &b.id),
        Some(&binding.id)
    );
    assert_eq!(runs[1].state, RunState::Succeeded);
    assert_eq!(runs[2].state, RunState::Succeeded);
    assert!(runs[2].binding_snapshot.is_none());
    assert!(runs.iter().all(|r| r.workspace_id == failed.workspace_id));
    assert_eq!(
        final_state
            .workspaces
            .iter()
            .filter(|w| w.kind == WorkspaceKind::Integration)
            .count(),
        1
    );
    let candidate = final_state
        .candidates
        .iter()
        .find(|c| Some(&c.id) == final_state.mission.candidate_id.as_ref())
        .unwrap();
    assert!(candidate.source_run_ids.contains(&runs[1].id));
    assert_eq!(
        body(&rig, &candidate.manifest_ref)["resolution_run_ids"],
        json!([runs[1].id])
    );
    assert_eq!(candidate.source_run_ids.len(), 4);
    assert_eq!(
        final_state.execs.len(),
        3,
        "two integration helpers and one verifier"
    );
    assert_eq!(
        rpc(&rig.service, &rig.conn, "mission.decision.answer", params),
        answer
    );
    rpc(
        &rig.service,
        &rig.conn,
        "mission.accept",
        json!({"request_id": Id::generate(), "mission_id": rig.id,
        "expected_revision": final_state.mission.revision, "candidate_id": candidate.id,
        "acknowledged_verification_ids": [final_state.verifications[0].id], "human_requirement_ids": []}),
    );
    assert_eq!(rig.snapshot().mission.state, MissionState::Completed);
    assert_eq!(git(rig.repo.path(), &["rev-parse", "HEAD"]), rig.base);
    assert_eq!(git(rig.repo.path(), &["status", "--porcelain"]), "");
    assert_eq!(supervisor.ledger().active_count(), 0);
    actor.shutdown();
}

#[test]
fn resolver_report_cannot_publish_unresolved_or_out_of_scope_files() {
    for mode in ["keep_markers", "out_of_scope", "parent_symlink"] {
        if mode == "parent_symlink" && !cfg!(unix) {
            continue;
        }
        let rig = Rig::new(true, &["status", "--porcelain"]);
        let (runtime, supervisor, _) = actor(&rig, 12 << 30);
        let mut actor = rig
            .actor(resolving_factory(mode))
            .with_deterministic_exec(supervisor.clone(), runtime.handle().clone());
        rig.tick_until(&mut actor, |s| {
            s.decisions
                .iter()
                .any(|d| d.kind == DecisionKind::Conflict && d.state == DecisionState::Open)
        });
        let snapshot = rig.snapshot();
        let decision = snapshot
            .decisions
            .iter()
            .find(|d| d.kind == DecisionKind::Conflict)
            .unwrap();
        rpc(
            &rig.service,
            &rig.conn,
            "mission.decision.answer",
            json!({"request_id": Id::generate(),
            "mission_id": rig.id, "expected_revision": snapshot.mission.revision,
            "decision_id": decision.id, "option_id": "resolve_and_reintegrate", "answer_ref": null}),
        );
        rig.tick_until(&mut actor, |s| {
            internal_run(s).is_some_and(|r| r.attempt == 3 && r.state == RunState::Failed)
        });
        assert!(rig.snapshot().mission.candidate_id.is_none());
        if mode == "parent_symlink" {
            let snapshot = rig.snapshot();
            let failed = internal_run(&snapshot).unwrap();
            let workspace = snapshot
                .workspaces
                .iter()
                .find(|w| Some(&w.id) == failed.workspace_id.as_ref())
                .unwrap();
            let outside = Path::new(&workspace.path)
                .parent()
                .unwrap()
                .join("external-resolution/shared.txt");
            assert_eq!(
                std::fs::read_to_string(outside).unwrap(),
                "outside contents\n"
            );
            let evidence = ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions"))
                .read_mission_body(&rig.id, failed.result_ref.as_ref().unwrap(), 256 * 1024)
                .unwrap();
            assert!(std::str::from_utf8(&evidence)
                .unwrap()
                .contains("cannot follow a symlink"));
        }
        assert_eq!(supervisor.ledger().active_count(), 0);
        assert_eq!(git(rig.repo.path(), &["rev-parse", "HEAD"]), rig.base);
        actor.shutdown();
    }
}

#[test]
fn later_conflicts_keep_prior_resolutions_and_reuse_the_same_exclusive_workspace() {
    let rig = Rig::new(true, &["ls-files", "--error-unmatch", "shared.txt"]);
    let before = rig.snapshot();
    let mut policy = before.mission.policy.clone();
    policy.max_attempts_per_task = 5;
    rpc(
        &rig.service,
        &rig.conn,
        "mission.policy.update",
        json!({"request_id": Id::generate(),
        "mission_id": rig.id, "expected_revision": before.mission.revision, "policy": policy,
        "role_bindings": before.mission.role_bindings}),
    );
    let (runtime, supervisor, _) = actor(&rig, 12 << 30);
    let mut actor = rig
        .actor(resolving_factory("multiple"))
        .with_deterministic_exec(supervisor.clone(), runtime.handle().clone());
    let mut failed = Vec::new();
    for _ in 0..2 {
        rig.tick_until(&mut actor, |s| {
            s.decisions
                .iter()
                .any(|d| d.kind == DecisionKind::Conflict && d.state == DecisionState::Open)
        });
        let snapshot = rig.snapshot();
        failed.push(internal_run(&snapshot).unwrap().clone());
        let decision = snapshot
            .decisions
            .iter()
            .find(|d| d.kind == DecisionKind::Conflict && d.state == DecisionState::Open)
            .unwrap();
        rpc(
            &rig.service,
            &rig.conn,
            "mission.decision.answer",
            json!({"request_id": Id::generate(),
            "mission_id": rig.id, "expected_revision": snapshot.mission.revision,
            "decision_id": decision.id, "option_id": "resolve_and_reintegrate", "answer_ref": null}),
        );
    }
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let snapshot = rig.snapshot();
    let mut runs: Vec<_> = snapshot
        .runs
        .iter()
        .filter(|r| r.task_id == failed[0].task_id)
        .collect();
    runs.sort_by_key(|r| r.attempt);
    assert_eq!(runs.len(), 5);
    assert_eq!(runs[0], &failed[0]);
    assert_eq!(runs[2], &failed[1]);
    assert!(runs
        .iter()
        .all(|r| r.workspace_id == failed[0].workspace_id));
    let candidate = snapshot
        .candidates
        .iter()
        .find(|c| Some(&c.id) == snapshot.mission.candidate_id.as_ref())
        .unwrap();
    assert_eq!(
        body(&rig, &candidate.manifest_ref)["resolution_run_ids"],
        json!([runs[1].id, runs[3].id])
    );
    assert_eq!(candidate.source_run_ids.len(), 5);
    assert_eq!(snapshot.mission.open_decision_count, 0);
    assert_eq!(supervisor.ledger().active_count(), 0);
    actor.shutdown();
}
fn fault(rig: &Rig, sql: &str) {
    rusqlite::Connection::open(rig.dir.path().join("state.db"))
        .unwrap()
        .execute_batch(sql)
        .unwrap();
}
fn control(rig: &Rig, action: &str) {
    rpc(
        &rig.service,
        &rig.conn,
        "mission.control",
        json!({"request_id": Id::generate(),
        "mission_id": rig.id, "expected_revision": rig.snapshot().mission.revision, "action": action}),
    );
}
/// Holds the `git worktree add` that creates `worktree` after its checkout —
/// where a post-checkout hook used to run before daemon Git disabled hooks.
fn install_barrier(rig: &Rig, worktree: &Path) -> (PathBuf, PathBuf) {
    use super::git_barrier::{quote, register};
    let marker = rig.dir.path().join("integration-hook-started");
    let release = rig.dir.path().join("release-integration-hook");
    let canonical = worktree
        .parent()
        .unwrap()
        .canonicalize()
        .unwrap()
        .join(worktree.file_name().unwrap());
    register(&format!("matches() {{\n  case \" $* \" in *\" worktree add \"*) ;; *) return 1 ;; esac\n  for arg do\n    case \"$arg\" in {} | {}) return 0 ;; esac\n  done\n  return 1\n}}\nhold() {{\n  printf x >> {}\n  count=0\n  while [ ! -f {} ]; do count=$((count + 1)); [ \"$count\" -lt 300 ] || return 1; sleep 0.05; done\n  return \"$1\"\n}}\n",
        quote(worktree), quote(&canonical), quote(&marker), quote(&release)));
    (marker, release)
}
fn prepared(rig: &Rig, actor: &mut MissionActor) -> (Run, Workspace) {
    rig.tick_until(actor, |s| {
        internal_run(s).is_some_and(|r| r.state == RunState::Starting)
    });
    let snapshot = rig.snapshot();
    let run = internal_run(&snapshot).unwrap().clone();
    let workspace = snapshot
        .workspaces
        .iter()
        .find(|w| Some(&w.id) == run.workspace_id.as_ref())
        .unwrap()
        .clone();
    assert!(
        !Path::new(&workspace.path).exists(),
        "admission denial must precede every integration Git operation"
    );
    assert!(run.exec_id.is_none());
    (run, workspace)
}

#[test]
fn integration_links_one_durable_exec_frozen_input_and_retained_workspace() {
    let rig = Rig::new(true, &["ls-files", "--error-unmatch", "api.txt", "ui.txt"]);
    let (_runtime, supervisor, mut actor) = actor(&rig, 12 << 30);
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let snapshot = rig.snapshot();
    let run = internal_run(&snapshot).unwrap();
    let exec = snapshot
        .execs
        .iter()
        .find(|e| Some(&e.id) == run.exec_id.as_ref())
        .unwrap();
    let workspace = snapshot
        .workspaces
        .iter()
        .find(|w| Some(&w.id) == run.workspace_id.as_ref())
        .unwrap();
    assert_eq!(run.state, RunState::Succeeded);
    assert!(run.binding_snapshot.is_none());
    assert_eq!(exec.state, ExecState::Exited);
    assert!(exec.identity.is_some() && exec.group_identity.is_some() && exec.ended_at.is_some());
    assert_eq!(
        snapshot.execs.iter().filter(|e| e.run_id == run.id).count(),
        1
    );
    assert_eq!(snapshot.execs.len(), 2, "one integration and one verifier");
    assert_eq!(workspace.state, WorkspaceState::Retained);
    assert!(workspace.writer_run_id.is_none());
    let context = body(&rig, &run.context_ref);
    let launch = body(&rig, &exec.launch_manifest_ref);
    assert_eq!(context["kind"], "integration_exec");
    assert_eq!(context["program"], launch["program"]);
    assert_eq!(launch["argv"][0], "--integration-helper");
    assert_eq!(launch["argv"][2], context["input_ref"]["sha256"]);
    let result = body(&rig, run.result_ref.as_ref().unwrap());
    assert_eq!(result["input_sha256"], context["input_ref"]["sha256"]);
    assert_eq!(
        result["result"]["Ok"]["outcome"]["sources"],
        context["input"]["plan"]["sources"]
    );
    assert_eq!(supervisor.ledger().active_count(), 0);
    assert_eq!(git(rig.repo.path(), &["rev-parse", "HEAD"]), rig.base);
    actor.shutdown();
}

#[test]
fn integration_conflict_finishes_the_exec_and_waits_for_one_conflict_decision() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let supervisor = supervisor(&rig, &rig.service);
    supervisor.refresh_recovery().unwrap();
    let factory: AdapterFactory = Arc::new(|run| {
        let ctx = context(run);
        let result = match ctx["task_kind"].as_str().unwrap() {
            "plan" => ProviderResult::Plan {
                based_on_plan_revision: 0,
                tasks: ["a", "b"].iter().map(|key| serde_json::from_value(json!({
                    "local_key":key,"title":key,"kind":"implement","role":"builder","required":true,
                    "parent_key":null,"depends_on_keys":[],"objective_text":"Update the shared file",
                    "requirement_ids":[ctx["requirements"][0]["id"]],"input_artifact_ids":[],
                    "allowed_paths":["shared.txt"],"expected_outputs":["patch"],"verification_ids":[],
                    "specialty":null,"binding_id":null,"replacement_of":null})).unwrap()).collect(),
                retire_task_ids: vec![], rationale_text: "Exercise independent conflicting writers".into(),
            },
            "implement" => {
                std::fs::write(run.workspace.as_ref().unwrap().join("shared.txt"), ctx["task_id"].as_str().unwrap()).unwrap();
                ProviderResult::Patch { report_text: "Captured writer result".into(), verification_claims: vec![] }
            },
            _ => panic!("a conflict must stop review dispatch"),
        };
        Ok(scripted(script(result)))
    });
    let mut actor = rig
        .actor(factory)
        .with_deterministic_exec(supervisor.clone(), runtime.handle().clone());
    rig.tick_until(&mut actor, |s| {
        s.decisions
            .iter()
            .any(|d| d.kind == DecisionKind::Conflict && d.state == DecisionState::Open)
    });
    for _ in 0..4 {
        actor.tick().unwrap();
    }
    let snapshot = rig.snapshot();
    let run = internal_run(&snapshot).unwrap();
    assert_eq!(run.state, RunState::Failed);
    assert_eq!(snapshot.execs[0].state, ExecState::Exited);
    assert!(snapshot.mission.candidate_id.is_none());
    assert_eq!(snapshot.mission.state, MissionState::Running);
    assert_eq!(
        snapshot.decisions.len(),
        1,
        "no duplicate generic retry decision"
    );
    let decision = &snapshot.decisions[0];
    assert_eq!(decision.requesting_run_id.as_ref(), Some(&run.id));
    assert!(decision.blocking);
    assert!(body(&rig, run.result_ref.as_ref().unwrap())["result"]["Ok"]["integrated"].is_null());
    assert_eq!(supervisor.ledger().active_count(), 0);
    assert!(rig
        .service
        .handle(
            &rig.conn,
            "mission.task.control",
            &json!({"request_id": Id::generate(),
        "mission_id": rig.id,"expected_revision":snapshot.mission.revision,"task_id":run.task_id,
        "action":"retry","binding_id":null})
        )
        .is_err());
    actor.shutdown();
}

#[test]
fn admission_wait_keeps_one_integration_attempt_and_cancel_never_creates_worktree() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let (_runtime, supervisor, mut actor) = actor(&rig, 0);
    let (run, workspace) = prepared(&rig, &mut actor);
    let before = rig.snapshot().mission;
    let rejected = rig.service.handle(&rig.conn, "mission.message", &json!({
        "request_id": Id::generate(), "mission_id": rig.id, "expected_revision": before.revision,
        "target_task_id": run.task_id, "body_ref": before.goal_ref,
    })).err().expect("deterministic integration cannot receive model instructions");
    assert_eq!(
        rejected.code,
        term_contracts::mission::MissionErrorCode::InvalidState
    );
    assert_eq!(rig.snapshot().mission.revision, before.revision);
    for _ in 0..5 {
        actor.tick().unwrap();
    }
    assert_eq!(internal_run(&rig.snapshot()).unwrap().id, run.id);
    assert_eq!(supervisor.ledger().active_count(), 0);
    control(&rig, "cancel");
    rig.tick_until(&mut actor, |s| s.mission.state == MissionState::Cancelled);
    assert!(!Path::new(&workspace.path).exists());
    assert!(rig.snapshot().execs.is_empty());
    assert_eq!(
        internal_run(&rig.snapshot()).unwrap().state,
        RunState::Cancelled
    );
    actor.shutdown();
}

/// The integration helper waits for the host inside its Run, through the same
/// runner as a verifier: the reason is readable while it waits and gone once the
/// launch is cancelled.
#[test]
fn an_integration_the_host_refuses_at_spawn_reports_its_wait() {
    use iyagi_termd_lib::mission::engine::WaitReason;
    use term_contracts::snapshot::QueueReason::WaitMemoryHeadroom;
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let (_runtime, _supervisor, mut actor) = actor(&rig, 0);
    prepared(&rig, &mut actor);
    rig.tick_until(&mut actor, |_| rig.service.host_wait().is_some());
    let wait = rig.service.host_wait().unwrap();
    assert_eq!(wait.reason, WaitReason::Exec(WaitMemoryHeadroom));
    assert_eq!(wait.need_bytes, 512 << 20);
    control(&rig, "cancel");
    rig.tick_until(&mut actor, |s| s.mission.state == MissionState::Cancelled);
    assert_eq!(rig.service.host_wait(), None);
    actor.shutdown();
}

/// A host that refuses the integration helper for its whole time limit ends that
/// launch with no process and no worktree. Nothing was started, so the task retries
/// by itself, like a refused agent launch: the first workspace is released, and a
/// new Run in a new workspace starts once the host has room.
#[test]
fn an_integration_the_host_keeps_refusing_retries_in_a_new_run_and_workspace() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let mission = rig.snapshot().mission;
    let mut policy = mission.policy.clone();
    // The limit also bounds the wait for the host; 3 s leaves the earlier Runs room.
    policy.run_time_limit_ms = term_contracts::ids::U64String::new(3_000).unwrap();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.policy.update",
        json!({"request_id": Id::generate(),
        "mission_id": rig.id, "expected_revision": mission.revision,
        "policy": policy, "role_bindings": mission.role_bindings}),
    );
    let (_runtime, supervisor, mut actor) = actor(&rig, 0);
    let (old_run, workspace) = prepared(&rig, &mut actor);
    let retry = Some("transient_retry");
    rig.tick_until(&mut actor, |s| {
        s.tasks.iter().any(|t| t.blocked_code.as_deref() == retry)
    });
    let snapshot = rig.snapshot();
    let refused = internal_run(&snapshot).unwrap();
    assert_eq!(refused.id, old_run.id);
    assert_eq!(refused.state, RunState::Failed);
    assert!(matches!(
        refused.retry_evidence,
        Some(RetryEvidence::RequestNotSubmitted { .. })
    ));
    assert!(snapshot.execs.is_empty() && !Path::new(&workspace.path).exists());
    let open = |d: &Decision| d.state == DecisionState::Open;
    assert!(!snapshot.decisions.iter().any(open), "no one is asked");
    let released = snapshot.workspaces.iter().find(|w| w.id == workspace.id);
    let released = released.unwrap();
    assert_eq!(released.state, WorkspaceState::Retained);
    assert!(released.writer_run_id.is_none());
    supervisor.update_host(host(12 << 30));
    rig.tick_until(&mut actor, |s| {
        internal_run(s).is_some_and(|r| r.attempt == 2 && r.exec_id.is_some())
    });
    let snapshot = rig.snapshot();
    let next = internal_run(&snapshot).unwrap();
    assert_ne!(next.id, old_run.id);
    assert_ne!(next.workspace_id, old_run.workspace_id);
    actor.shutdown();
}

#[test]
fn rejected_resolution_retries_the_integrator_before_another_capture() {
    let rig = Rig::new(
        true,
        &["ls-files", "--error-unmatch", "shared.txt", "tail.txt"],
    );
    let before = rig.snapshot();
    let mut policy = before.mission.policy.clone();
    policy.max_attempts_per_task = 5;
    rpc(
        &rig.service,
        &rig.conn,
        "mission.policy.update",
        json!({"request_id": Id::generate(),
        "mission_id": rig.id, "expected_revision": before.mission.revision, "policy": policy,
        "role_bindings": before.mission.role_bindings}),
    );
    let (runtime, supervisor, _) = actor(&rig, 12 << 30);
    let mut first = rig
        .actor(resolving_factory("keep_markers"))
        .with_deterministic_exec(supervisor.clone(), runtime.handle().clone());
    rig.tick_until(&mut first, |s| {
        s.decisions
            .iter()
            .any(|d| d.kind == DecisionKind::Conflict && d.state == DecisionState::Open)
    });
    let before = rig.snapshot();
    let decision = before
        .decisions
        .iter()
        .find(|d| d.kind == DecisionKind::Conflict)
        .unwrap();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.decision.answer",
        json!({"request_id": Id::generate(),
        "mission_id": rig.id, "expected_revision": before.mission.revision,
        "decision_id": decision.id, "option_id": "resolve_and_reintegrate", "answer_ref": null}),
    );
    rig.tick_until(&mut first, |s| {
        internal_run(s).is_some_and(|r| r.attempt == 3 && r.state == RunState::Failed)
    });
    first.shutdown();
    let failed = internal_run(&rig.snapshot()).unwrap().clone();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        json!({"request_id": Id::generate(),
        "mission_id": rig.id, "expected_revision": rig.snapshot().mission.revision,
        "task_id": failed.task_id, "action": "retry", "binding_id": null}),
    );
    assert!(rig
        .snapshot()
        .tasks
        .iter()
        .find(|t| t.id == failed.task_id)
        .unwrap()
        .is_resolving_integration());
    let mut retry = rig
        .actor(resolving_factory("resolve"))
        .with_deterministic_exec(supervisor.clone(), runtime.handle().clone());
    rig.tick_until(&mut retry, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let snapshot = rig.snapshot();
    let run = snapshot
        .runs
        .iter()
        .find(|r| r.task_id == failed.task_id && r.attempt == 4)
        .unwrap();
    assert!(run.binding_snapshot.is_some());
    assert_eq!(run.workspace_id, failed.workspace_id);
    assert_eq!(
        snapshot.runs.iter().find(|r| r.id == failed.id),
        Some(&failed)
    );
    let candidate = snapshot
        .candidates
        .iter()
        .find(|c| Some(&c.id) == snapshot.mission.candidate_id.as_ref())
        .unwrap();
    // The rejected first resolution edited the same tree: the record names both.
    let rejected = snapshot
        .runs
        .iter()
        .find(|r| r.task_id == failed.task_id && r.attempt == 2)
        .unwrap();
    assert!(rejected.binding_snapshot.is_some());
    assert_eq!(
        body(&rig, &candidate.manifest_ref)["resolution_run_ids"],
        json!([rejected.id, run.id])
    );
    assert_eq!(supervisor.ledger().active_count(), 0);
    retry.shutdown();
}

/// Runs a conflict to its continuation on a full host under the default limit of
/// three attempts, lets `end` finish that wait without a launch, and retries it. A
/// launch that never happened spent no attempt and was not rejected: the retry is
/// offered, and it runs the same step with the Integrator's finished resolution.
fn retry_a_continuation_that_never_launched(
    limit_ms: Option<u64>,
    end: impl Fn(&Rig, &mut MissionActor, &Id),
) {
    let rig = Rig::new(
        true,
        &["ls-files", "--error-unmatch", "shared.txt", "tail.txt"],
    );
    let (runtime, supervisor, _) = actor(&rig, 12 << 30);
    let mut actor = rig
        .actor(resolving_factory("resolve"))
        .with_deterministic_exec(supervisor.clone(), runtime.handle().clone());
    rig.tick_until(&mut actor, |s| {
        s.decisions
            .iter()
            .any(|d| d.kind == DecisionKind::Conflict && d.state == DecisionState::Open)
    });
    let policy = rig.snapshot().mission.policy;
    assert_eq!(policy.max_attempts_per_task, 3);
    // The limit also bounds the wait for the host; only the continuation waits.
    let set_limit = |ms: term_contracts::ids::U64String| {
        let mission = rig.snapshot().mission;
        let mut next = policy.clone();
        next.run_time_limit_ms = ms;
        rpc(
            &rig.service,
            &rig.conn,
            "mission.policy.update",
            json!({"request_id": Id::generate(), "mission_id": rig.id,
            "expected_revision": mission.revision, "policy": next,
            "role_bindings": mission.role_bindings}),
        );
    };
    if let Some(ms) = limit_ms {
        set_limit(term_contracts::ids::U64String::new(ms).unwrap());
    }
    let before = rig.snapshot();
    let task_id = internal_run(&before).unwrap().task_id.clone();
    let decision = before
        .decisions
        .iter()
        .find(|d| d.kind == DecisionKind::Conflict)
        .unwrap();
    // The Integrator is an agent and takes no exec slot; its continuation does.
    supervisor.update_host(host(0));
    rpc(
        &rig.service,
        &rig.conn,
        "mission.decision.answer",
        json!({"request_id": Id::generate(),
        "mission_id": rig.id, "expected_revision": before.mission.revision,
        "decision_id": decision.id, "option_id": "resolve_and_reintegrate", "answer_ref": null}),
    );
    end(&rig, &mut actor, &task_id);
    let open = |d: &Decision| d.state == DecisionState::Open;
    rig.tick_until(&mut actor, |s| s.decisions.iter().any(open));
    let snapshot = rig.snapshot();
    let unstarted = internal_run(&snapshot).unwrap();
    assert_eq!(unstarted.attempt, 3);
    assert!(unstarted.exec_id.is_none() && unstarted.binding_snapshot.is_none());
    assert!(matches!(
        unstarted.retry_evidence,
        Some(RetryEvidence::RequestNotSubmitted { .. })
    ));
    let asked = snapshot.decisions.iter().find(|d| open(d)).unwrap();
    assert!(
        asked.options.iter().any(|o| o.id == "retry_failed_task"),
        "it spent no attempt"
    );
    if limit_ms.is_some() {
        set_limit(policy.run_time_limit_ms.clone());
    }
    task_control(&rig, &task_id, "retry");
    let snapshot = rig.snapshot();
    let task = snapshot.tasks.iter().find(|t| t.id == task_id).unwrap();
    assert!(task.is_deterministic_integration(), "it was not rejected");
    supervisor.update_host(host(12 << 30));
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let snapshot = rig.snapshot();
    let agents: Vec<_> = snapshot
        .runs
        .iter()
        .filter(|r| r.task_id == task_id && r.binding_snapshot.is_some())
        .collect();
    assert_eq!(agents.len(), 1, "the Integrator ran once");
    let next = internal_run(&snapshot).unwrap();
    assert_eq!(next.attempt, 4);
    assert!(next.binding_snapshot.is_none());
    let candidate = snapshot
        .candidates
        .iter()
        .find(|c| Some(&c.id) == snapshot.mission.candidate_id.as_ref())
        .unwrap();
    assert_eq!(
        body(&rig, &candidate.manifest_ref)["resolution_run_ids"],
        json!([agents[0].id])
    );
    assert_eq!(supervisor.ledger().active_count(), 0);
    actor.shutdown();
}

fn task_control(rig: &Rig, task_id: &Id, action: &str) {
    rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        json!({"request_id": Id::generate(), "mission_id": rig.id,
        "expected_revision": rig.snapshot().mission.revision, "task_id": task_id,
        "action": action, "binding_id": null}),
    );
}

#[test]
fn a_continuation_cancelled_before_launch_retries_without_the_integrator() {
    retry_a_continuation_that_never_launched(None, |rig, actor, task_id| {
        rig.tick_until(actor, |s| {
            internal_run(s).is_some_and(|r| r.attempt == 3 && r.state == RunState::Starting)
        });
        task_control(rig, task_id, "cancel");
        rig.tick_until(actor, |s| {
            internal_run(s).is_some_and(|r| r.state == RunState::Cancelled)
        });
    });
}

#[test]
fn a_continuation_refused_for_its_time_limit_retries_without_the_integrator() {
    retry_a_continuation_that_never_launched(Some(3_000), |rig, actor, _| {
        rig.tick_until(actor, |s| {
            internal_run(s).is_some_and(|r| r.attempt == 3 && r.state == RunState::Failed)
        });
    });
}

#[test]
fn repeated_unstarted_continuations_can_retry_without_raising_local_limits() {
    let rig = Rig::new(
        true,
        &["ls-files", "--error-unmatch", "shared.txt", "tail.txt"],
    );
    let (runtime, supervisor, _) = actor(&rig, 12 << 30);
    let mut actor = rig
        .actor(resolving_factory("resolve"))
        .with_deterministic_exec(supervisor.clone(), runtime.handle().clone());
    rig.tick_until(&mut actor, |s| {
        s.decisions
            .iter()
            .any(|d| d.kind == DecisionKind::Conflict && d.state == DecisionState::Open)
    });
    let before = rig.snapshot();
    assert_eq!(before.mission.policy.max_attempts_per_task, 3);
    let task_id = internal_run(&before).unwrap().task_id.clone();
    let decision = before
        .decisions
        .iter()
        .find(|d| d.kind == DecisionKind::Conflict)
        .unwrap();
    supervisor.update_host(host(0));
    rpc(
        &rig.service,
        &rig.conn,
        "mission.decision.answer",
        json!({"request_id": Id::generate(),
        "mission_id": rig.id, "expected_revision": before.mission.revision,
        "decision_id": decision.id, "option_id": "resolve_and_reintegrate", "answer_ref": null}),
    );
    let set_policy = |edit: fn(&mut Policy)| {
        let mission = rig.snapshot().mission;
        let mut policy = mission.policy.clone();
        edit(&mut policy);
        rpc(
            &rig.service,
            &rig.conn,
            "mission.policy.update",
            json!({"request_id": Id::generate(), "mission_id": rig.id,
            "expected_revision": mission.revision, "policy": policy,
            "role_bindings": mission.role_bindings}),
        );
    };
    let waits = |s: &workflow::MissionEntities, attempt: u32| {
        internal_run(s).is_some_and(|r| r.attempt == attempt && r.state == RunState::Starting)
    };
    let open = |d: &Decision| d.state == DecisionState::Open;
    let offers_retry =
        |d: &Decision| open(d) && d.options.iter().any(|o| o.id == "retry_failed_task");
    // Cancels the continuation that waits as `attempt`; whether a retry is then offered.
    let cancel_unstarted = |actor: &mut MissionActor, attempt: u32| {
        rig.tick_until(actor, |s| waits(s, attempt));
        task_control(&rig, &task_id, "cancel");
        rig.tick_until(actor, |s| {
            internal_run(s).is_some_and(|r| r.state == RunState::Cancelled)
                && s.decisions.iter().any(open)
        });
        rig.snapshot().decisions.iter().any(offers_retry)
    };
    assert!(cancel_unstarted(&mut actor, 3));
    task_control(&rig, &task_id, "retry");
    // Two attempts ran: a policy update over the live fourth Run reduces nothing.
    rig.tick_until(&mut actor, |s| waits(s, 4));
    set_policy(|p| p.max_automatic_starts += 1);
    assert!(cancel_unstarted(&mut actor, 4));
    task_control(&rig, &task_id, "retry");
    assert!(cancel_unstarted(&mut actor, 5));
    task_control(&rig, &task_id, "retry");
    set_policy(|p| p.max_attempts_per_task = 2);
    assert!(cancel_unstarted(&mut actor, 6));
    task_control(&rig, &task_id, "retry");
    supervisor.update_host(host(12 << 30));
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let snapshot = rig.snapshot();
    let last = internal_run(&snapshot).unwrap();
    assert_eq!(last.attempt, 7);
    assert!(last.binding_snapshot.is_none());
    let agent = |r: &&Run| r.task_id == task_id && r.binding_snapshot.is_some();
    assert_eq!(snapshot.runs.iter().filter(agent).count(), 1);
    actor.shutdown();
}

/// The options of a provider-blocked decision count attempts like every other limit
/// check: a launch the host never started is not one, a blocked Integrator is.
#[test]
fn a_blocked_integrator_keeps_its_retry_after_an_unstarted_integration() {
    let rig = Rig::new(
        true,
        &["ls-files", "--error-unmatch", "shared.txt", "tail.txt"],
    );
    let (runtime, supervisor, _) = actor(&rig, 0);
    let mut actor = rig
        .actor(resolving_factory("blocked"))
        .with_deterministic_exec(supervisor.clone(), runtime.handle().clone());
    assert_eq!(rig.snapshot().mission.policy.max_attempts_per_task, 3);
    // Attempt 1 is cancelled while the host has no room for it.
    let task_id = prepared(&rig, &mut actor).0.task_id;
    task_control(&rig, &task_id, "cancel");
    let open = |d: &Decision| d.state == DecisionState::Open;
    rig.tick_until(&mut actor, |s| s.decisions.iter().any(open));
    task_control(&rig, &task_id, "retry");
    supervisor.update_host(host(12 << 30));
    let answer = |decision: &Decision, option: &str| {
        rpc(
            &rig.service,
            &rig.conn,
            "mission.decision.answer",
            json!({"request_id": Id::generate(), "mission_id": rig.id,
            "expected_revision": rig.snapshot().mission.revision,
            "decision_id": decision.id, "option_id": option, "answer_ref": null}),
        );
    };
    // Attempt 2 conflicts; attempt 3 is the Integrator, which reports a block.
    let conflict = |d: &Decision| open(d) && d.kind == DecisionKind::Conflict;
    rig.tick_until(&mut actor, |s| s.decisions.iter().any(conflict));
    let snapshot = rig.snapshot();
    answer(
        snapshot.decisions.iter().find(|d| conflict(d)).unwrap(),
        "resolve_and_reintegrate",
    );
    // The open decision about the Run that is `attempt`.
    let blocked = |s: &workflow::MissionEntities, attempt: u32| {
        let run = internal_run(s).filter(|r| r.attempt == attempt)?;
        let asked = |d: &&Decision| open(d) && d.requesting_run_id.as_ref() == Some(&run.id);
        s.decisions.iter().find(asked).cloned()
    };
    let retry = |d: &Decision| d.options.iter().any(|o| o.id == "retry_with_instruction");
    rig.tick_until(&mut actor, |s| blocked(s, 3).is_some());
    let asked = blocked(&rig.snapshot(), 3).unwrap();
    assert!(retry(&asked), "two of three attempts are spent");
    answer(&asked, "retry_with_instruction");
    rig.tick_until(&mut actor, |s| blocked(s, 4).is_some());
    let asked = blocked(&rig.snapshot(), 4).unwrap();
    assert!(
        retry(&asked),
        "the historical count does not disable model recovery"
    );
    actor.shutdown();
}

/// The same count decides whether an integration whose outcome is unknown may be
/// rebuilt: the launch the host never started leaves it an attempt.
#[test]
fn an_unknown_integration_outcome_keeps_its_retry_after_an_unstarted_launch() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let mission = rig.snapshot().mission;
    let mut policy = mission.policy.clone();
    policy.max_attempts_per_task = 2;
    rpc(
        &rig.service,
        &rig.conn,
        "mission.policy.update",
        json!({"request_id": Id::generate(), "mission_id": rig.id,
        "expected_revision": mission.revision, "policy": policy,
        "role_bindings": mission.role_bindings}),
    );
    let (_runtime, supervisor, mut actor) = actor(&rig, 0);
    // Attempt 1 is cancelled while the host has no room for it.
    let task_id = prepared(&rig, &mut actor).0.task_id;
    task_control(&rig, &task_id, "cancel");
    let open = |d: &Decision| d.state == DecisionState::Open;
    rig.tick_until(&mut actor, |s| s.decisions.iter().any(open));
    task_control(&rig, &task_id, "retry");
    // Attempt 2 launches and is held inside its first Git command.
    let (_, workspace) = prepared(&rig, &mut actor);
    let (marker, release) = install_barrier(&rig, Path::new(&workspace.path));
    supervisor.update_host(host(12 << 30));
    rig.tick_until(&mut actor, |_| marker.exists());
    let run = internal_run(&rig.snapshot()).unwrap().clone();
    assert_eq!(run.attempt, 2);
    // What a worker that died reports; the helper itself then runs to its end.
    let lost = iyagi_termd_lib::agent_runtime::AdapterEvent::Disconnected {
        run_id: run.id.clone(),
        fencing_token: run.fencing_token.get(),
    };
    rig.service
        .apply_adapter_event(&rig.id, &lost, None)
        .unwrap();
    std::fs::write(release, b"release").unwrap();
    let ended = |d: &Decision| {
        open(d)
            && d.requesting_run_id.as_ref() == Some(&run.id)
            && d.options.iter().any(|o| o.id == "stop_reconciled_mission")
    };
    rig.tick_until(&mut actor, |s| s.decisions.iter().any(ended));
    let snapshot = rig.snapshot();
    let task = snapshot.tasks.iter().find(|t| t.id == task_id).unwrap();
    assert_eq!(task.attempt_count, 2, "the limit, by the plain count");
    let asked = snapshot.decisions.iter().find(|d| ended(d)).unwrap();
    let retry = "retry_reconciled_task";
    assert!(asked.options.iter().any(|o| o.id == retry), "one is spent");
    rpc(
        &rig.service,
        &rig.conn,
        "mission.decision.answer",
        json!({"request_id": Id::generate(), "mission_id": rig.id,
        "expected_revision": snapshot.mission.revision, "decision_id": asked.id,
        "option_id": retry, "answer_ref": null}),
    );
    rig.tick_until(&mut actor, |s| {
        internal_run(s).is_some_and(|r| r.attempt == 3 && r.exec_id.is_some())
    });
    let rebuilt = rig.snapshot();
    assert!(internal_run(&rebuilt).unwrap().binding_snapshot.is_none());
    actor.shutdown();
}

#[test]
fn cancelled_integration_can_retry_explicitly_with_a_new_run_and_workspace() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let (_runtime, supervisor, mut actor) = actor(&rig, 0);
    let (old_run, workspace) = prepared(&rig, &mut actor);
    rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        json!({"request_id": Id::generate(),
        "mission_id": rig.id, "expected_revision": rig.snapshot().mission.revision, "task_id": old_run.task_id,
        "action": "cancel", "binding_id": null}),
    );
    rig.tick_until(&mut actor, |s| {
        internal_run(s).is_some_and(|r| r.state == RunState::Cancelled)
            && s.decisions.iter().any(|d| {
                d.state == DecisionState::Open
                    && d.options.iter().any(|o| o.id == "retry_failed_task")
            })
    });
    let cancelled = internal_run(&rig.snapshot()).unwrap().clone();
    assert!(!Path::new(&workspace.path).exists());
    assert!(matches!(
        cancelled.retry_evidence,
        Some(RetryEvidence::RequestNotSubmitted { .. })
    ));
    assert!(cancelled.exec_id.is_none());
    rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        json!({"request_id": Id::generate(),
        "mission_id": rig.id, "expected_revision": rig.snapshot().mission.revision, "task_id": old_run.task_id,
        "action": "retry", "binding_id": null}),
    );
    supervisor.update_host(host(12 << 30));
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let snapshot = rig.snapshot();
    assert_eq!(
        snapshot.runs.iter().find(|r| r.id == old_run.id),
        Some(&cancelled)
    );
    let next = internal_run(&snapshot).unwrap();
    assert_eq!(next.attempt, 2);
    assert_ne!(next.id, old_run.id);
    assert_ne!(next.workspace_id, old_run.workspace_id);
    actor.shutdown();
}

#[test]
fn changed_helper_input_is_rejected_before_any_git_operation() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let (_runtime, supervisor, mut actor) = actor(&rig, 0);
    let (run, workspace) = prepared(&rig, &mut actor);
    let launch = body(&rig, &run.context_ref);
    let path = Path::new(launch["input_path"].as_str().unwrap());
    std::fs::write(path, b"{}").unwrap();
    supervisor.update_host(host(12 << 30));
    rig.tick_until(&mut actor, |s| {
        internal_run(s).is_some_and(|r| r.state == RunState::Failed)
    });
    assert!(!Path::new(&workspace.path).exists());
    assert!(rig.snapshot().mission.candidate_id.is_none());
    assert_eq!(supervisor.ledger().active_count(), 0);
    actor.shutdown();
}

#[test]
fn integration_timeout_stops_git_children_and_retains_the_failed_workspace() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let snapshot = rig.snapshot();
    let mut policy = snapshot.mission.policy.clone();
    // Allow the native helper and Git checkout to reach the hook under test
    // contention. Its 15-second barrier still outlives this execution budget.
    policy.run_time_limit_ms = term_contracts::ids::U64String::new(3_000).unwrap();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.policy.update",
        json!({"request_id": Id::generate(),
        "mission_id": rig.id, "expected_revision": snapshot.mission.revision,
        "policy": policy, "role_bindings": snapshot.mission.role_bindings}),
    );
    let (_runtime, supervisor, mut actor) = actor(&rig, 0);
    let (_, workspace) = prepared(&rig, &mut actor);
    let (marker, _) = install_barrier(&rig, Path::new(&workspace.path));
    supervisor.update_host(host(12 << 30));
    rig.tick_until(&mut actor, |s| {
        internal_run(s).is_some_and(|r| r.state == RunState::Failed)
    });
    let snapshot = rig.snapshot();
    assert_eq!(std::fs::read(marker).unwrap(), b"x");
    assert_eq!(
        internal_run(&snapshot).unwrap().failure_code,
        Some(term_contracts::mission::MissionErrorCode::BudgetExceeded)
    );
    assert_eq!(snapshot.execs[0].state, ExecState::Exited);
    assert!(snapshot.mission.candidate_id.is_none());
    assert_eq!(
        snapshot
            .workspaces
            .iter()
            .find(|w| w.id == workspace.id)
            .unwrap()
            .state,
        WorkspaceState::Retained
    );
    assert_eq!(supervisor.ledger().active_count(), 0);
    actor.shutdown();
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn recovered_integration_rejects_changed_contract_without_signalling_the_process() {
    use iyagi_termd_lib::exec::persistence::RecoveredAction;
    if cfg!(target_os = "linux")
        && term_platform::group::select_backend()
            .capabilities()
            .memory_limit_kind
            .support
            != term_contracts::snapshot::LimitSupport::Supported
    {
        assert_ne!(
            std::env::var("IYAGI_CGROUP_REQUIRE_DELEGATION").as_deref(),
            Ok("1")
        );
        return;
    }
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let (_runtime, supervisor, mut actor) = actor(&rig, 0);
    let (_, workspace) = prepared(&rig, &mut actor);
    let (marker, _) = install_barrier(&rig, Path::new(&workspace.path));
    supervisor.update_host(host(12 << 30));
    rig.tick_until(&mut actor, |_| marker.exists());
    let snapshot = rig.snapshot();
    let run = internal_run(&snapshot).unwrap().clone();
    let exec = snapshot
        .execs
        .iter()
        .find(|e| Some(&e.id) == run.exec_id.as_ref())
        .unwrap()
        .clone();
    let original = body(&rig, &run.context_ref);
    let artifacts = ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions"));
    let reopened = Arc::new(MissionService::new(
        rig.storage.clone(),
        ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions")),
    ));
    assert_eq!(
        reopened.exec_persistence().recovered_action(&exec).unwrap(),
        RecoveredAction::Observe
    );
    for (pointer, value) in [
        ("/program", json!("/bin/true")),
        ("/input_path", json!("/tmp/another-input")),
        ("/input/run_id", json!(Id::generate())),
        ("/input/workspace_id", json!(Id::generate())),
        ("/input/plan/sources/0/commit_oid", json!(rig.base)),
        ("/resource_policy/cpu_slots", json!(2)),
    ] {
        let mut changed = original.clone();
        *changed.pointer_mut(pointer).unwrap() = value;
        let mut changed_run = run.clone();
        changed_run.context_ref = workflow::store_artifact(
            &artifacts,
            &rig.id,
            "application/json",
            &serde_json::to_vec(&changed).unwrap(),
        )
        .unwrap();
        workflow::commit_upserts(
            &rig.service,
            rig.snapshot().mission,
            "fixture.integration_contract",
            "change",
            MissionEventType::Changed,
            vec![Entity::Run(Box::new(changed_run))],
        )
        .unwrap();
        assert!(
            reopened.exec_persistence().recovered_action(&exec).is_err(),
            "{pointer}"
        );
        let identity = exec.identity.as_ref().unwrap();
        assert_eq!(
            term_platform::identity::process_identity(identity.pid).as_ref(),
            Some(identity)
        );
    }
    workflow::commit_upserts(
        &rig.service,
        rig.snapshot().mission,
        "fixture.integration_contract",
        "restore",
        MissionEventType::Changed,
        vec![Entity::Run(Box::new(run))],
    )
    .unwrap();
    assert_eq!(
        reopened.exec_persistence().recovered_action(&exec).unwrap(),
        RecoveredAction::Observe
    );
    actor.shutdown();
    assert_eq!(supervisor.ledger().active_count(), 0);
    assert!(!internal_run(&rig.snapshot())
        .unwrap()
        .holds_execution_slot());
}

#[test]
fn cancel_during_git_worktree_creation_waits_for_owned_group_and_never_publishes() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let (_runtime, supervisor, mut actor) = actor(&rig, 0);
    let (run, workspace) = prepared(&rig, &mut actor);
    let (marker, _) = install_barrier(&rig, Path::new(&workspace.path));
    supervisor.update_host(host(12 << 30));
    rig.tick_until(&mut actor, |_| marker.exists());
    assert_eq!(supervisor.ledger().active_count(), 1);
    assert!(rig.snapshot().mission.candidate_id.is_none());
    control(&rig, "cancel");
    rig.tick_until(&mut actor, |s| s.mission.state == MissionState::Cancelled);
    let snapshot = rig.snapshot();
    assert_eq!(internal_run(&snapshot).unwrap().id, run.id);
    assert_eq!(internal_run(&snapshot).unwrap().state, RunState::Cancelled);
    assert_eq!(snapshot.execs[0].state, ExecState::Exited);
    assert!(snapshot.execs[0].ended_at.is_some());
    assert!(snapshot.candidates.iter().all(|c| c.revision == 0));
    assert!(Path::new(&workspace.path).exists());
    assert_eq!(std::fs::read(&marker).unwrap(), b"x");
    assert_eq!(supervisor.ledger().active_count(), 0);
    assert_eq!(git(rig.repo.path(), &["rev-parse", "HEAD"]), rig.base);
    actor.shutdown();
}

#[test]
fn pause_drains_integration_before_settling_and_defers_verification_until_resume() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let (_runtime, supervisor, mut actor) = actor(&rig, 0);
    let (run, workspace) = prepared(&rig, &mut actor);
    let (marker, release) = install_barrier(&rig, Path::new(&workspace.path));
    supervisor.update_host(host(12 << 30));
    rig.tick_until(&mut actor, |_| marker.exists());
    control(&rig, "pause");
    for _ in 0..4 {
        actor.tick().unwrap();
        assert_eq!(rig.snapshot().mission.state, MissionState::Pausing);
        assert_eq!(supervisor.ledger().active_count(), 1);
    }
    std::fs::write(release, b"release").unwrap();
    rig.tick_until(&mut actor, |s| s.mission.state == MissionState::Paused);
    let snapshot = rig.snapshot();
    assert_eq!(internal_run(&snapshot).unwrap().id, run.id);
    assert_eq!(internal_run(&snapshot).unwrap().state, RunState::Succeeded);
    assert!(snapshot.mission.candidate_id.is_some());
    assert_eq!(snapshot.execs.len(), 1, "verification waits for resume");
    assert_eq!(snapshot.execs[0].state, ExecState::Exited);
    assert_eq!(actor.live_count(), 0);
    assert_eq!(supervisor.ledger().active_count(), 0);
    control(&rig, "resume");
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    assert_eq!(rig.snapshot().execs.len(), 2);
    assert_eq!(std::fs::read(marker).unwrap(), b"x");
    actor.shutdown();
}

#[test]
fn failed_exec_exit_commit_holds_integration_lease_and_result_until_retry() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let (_runtime, supervisor, mut actor) = actor(&rig, 0);
    let (_, workspace) = prepared(&rig, &mut actor);
    let (marker, release) = install_barrier(&rig, Path::new(&workspace.path));
    fault(&rig, "CREATE TRIGGER hold_integration_exit BEFORE UPDATE ON orch_execs WHEN NEW.state = 'exited' BEGIN SELECT RAISE(ABORT, 'exit outage'); END;");
    std::fs::write(release, b"release").unwrap();
    supervisor.update_host(host(12 << 30));
    rig.tick_until(&mut actor, |_| marker.exists());
    std::thread::sleep(Duration::from_millis(250));
    for _ in 0..5 {
        actor.tick().unwrap();
    }
    let pending = rig.snapshot();
    assert!(pending.mission.candidate_id.is_none());
    assert_eq!(pending.execs[0].state, ExecState::Spawned);
    assert!(internal_run(&pending).unwrap().holds_execution_slot());
    assert_eq!(supervisor.ledger().active_count(), 1);
    fault(&rig, "DROP TRIGGER hold_integration_exit;");
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    assert_eq!(std::fs::read(marker).unwrap(), b"x");
    assert_eq!(rig.snapshot().execs.len(), 2);
    actor.shutdown();
}

#[test]
fn candidate_commit_outage_retries_publication_without_rerunning_git_or_losing_cancel() {
    for cancel in [false, true] {
        let rig = Rig::new(true, &["status", "--porcelain"]);
        let (_runtime, supervisor, mut actor) = actor(&rig, 0);
        let (_, workspace) = prepared(&rig, &mut actor);
        let (marker, release) = install_barrier(&rig, Path::new(&workspace.path));
        fault(&rig, "CREATE TRIGGER hold_integrated_candidate BEFORE INSERT ON orch_entities WHEN NEW.kind = 'candidate' AND json_extract(NEW.document_json, '$.revision') > 0 BEGIN SELECT RAISE(ABORT, 'candidate outage'); END;");
        std::fs::write(release, b"release").unwrap();
        supervisor.update_host(host(12 << 30));
        rig.tick_until(&mut actor, |s| {
            s.execs.iter().any(|e| e.state == ExecState::Exited)
        });
        for _ in 0..5 {
            actor.tick().unwrap();
        }
        let pending = rig.snapshot();
        assert!(pending.mission.candidate_id.is_none());
        assert_eq!(
            pending
                .workspaces
                .iter()
                .find(|w| w.id == workspace.id)
                .unwrap()
                .state,
            WorkspaceState::Busy
        );
        assert!(internal_run(&pending).unwrap().holds_execution_slot());
        if cancel {
            control(&rig, "cancel");
        }
        fault(&rig, "DROP TRIGGER hold_integrated_candidate;");
        rig.tick_until(&mut actor, |s| {
            if cancel {
                s.mission.state == MissionState::Cancelled
            } else {
                s.mission.phase == Phase::AwaitingAcceptance
            }
        });
        assert_eq!(std::fs::read(marker).unwrap(), b"x");
        assert_eq!(internal_run(&rig.snapshot()).unwrap().attempt, 1);
        if cancel {
            assert!(rig.snapshot().mission.candidate_id.is_none());
        }
        actor.shutdown();
    }
}

/// "c" needs the results of "a" and "b", which changed the same file. They cannot be combined for
/// it, and a retry never changes that: the Lead replaces "c", then the Integrator settles the file.
#[test]
fn a_task_that_needs_two_conflicting_results_is_replanned_and_the_conflict_reaches_the_integrator()
{
    let rig = Rig::new(
        true,
        &["ls-files", "--error-unmatch", "shared.txt", "tail.txt"],
    );
    let (runtime, supervisor, _) = actor(&rig, 12 << 30);
    let resolve = resolving_factory("resolve");
    let mut worker = rig
        .actor(Arc::new(move |run| {
            let ctx = context(run);
            if ctx["task_kind"] != "plan" {
                return resolve(run);
            }
            let task = |key: &str, path: &str, needs: Value, replaces: &Value| {
                serde_json::from_value(json!({
                    "local_key": key, "title": key, "kind": "implement", "role": "builder",
                    "required": true, "parent_key": null, "depends_on_keys": needs,
                    "objective_text": "Create the assigned file",
                    "requirement_ids": [ctx["requirements"][0]["id"]], "input_artifact_ids": [],
                    "allowed_paths": [path], "expected_outputs": ["patch"], "verification_ids": [],
                    "specialty": null, "binding_id": null, "replacement_of": replaces
                }))
                .unwrap()
            };
            let failed = &ctx["failure_repair"]["failed_tasks"];
            let (tasks, retired) = if failed.is_null() {
                let tasks = vec![
                    task("a", "shared.txt", json!([]), &Value::Null),
                    task("b", "shared.txt", json!([]), &Value::Null),
                    task("c", "tail.txt", json!(["a", "b"]), &Value::Null),
                ];
                (tasks, vec![])
            } else {
                assert_eq!(failed.as_array().unwrap().len(), 1);
                let diagnostic = failed[0]["diagnostic"].as_str().unwrap();
                assert!(diagnostic.contains("shared.txt"), "{diagnostic}");
                let old = &failed[0]["task"];
                let needs = json!([old["depends_on"][0]]);
                (
                    vec![task("c2", "tail.txt", needs, &old["id"])],
                    vec![serde_json::from_value(old["id"].clone()).unwrap()],
                )
            };
            Ok(scripted(script(ProviderResult::Plan {
                based_on_plan_revision: ctx["plan_revision"].as_u64().unwrap() as u32,
                tasks,
                retire_task_ids: retired,
                rationale_text: "One task cannot start from two conflicting results".into(),
            })))
        }))
        .with_deterministic_exec(supervisor.clone(), runtime.handle().clone());
    let conflict = |s: &workflow::MissionEntities| {
        s.decisions
            .iter()
            .find(|d| d.kind == DecisionKind::Conflict && d.state == DecisionState::Open)
            .cloned()
    };
    rig.tick_until(&mut worker, |s| conflict(s).is_some());
    let before = rig.snapshot();
    let decision = conflict(&before).unwrap();
    let mut affected: Vec<_> = before
        .tasks
        .iter()
        .filter(|t| decision.affected_task_ids.contains(&t.id))
        .map(|t| t.title.as_str())
        .collect();
    affected.sort_unstable();
    assert_eq!(affected, ["a", "b", "c2"]);
    assert_eq!(before.mission.open_decision_count, 1);
    rpc(
        &rig.service,
        &rig.conn,
        "mission.decision.answer",
        json!({"request_id": Id::generate(), "mission_id": rig.id,
            "expected_revision": before.mission.revision, "decision_id": decision.id,
            "option_id": "resolve_and_reintegrate", "answer_ref": null}),
    );
    rig.tick_until(&mut worker, |s| {
        s.mission.phase == Phase::AwaitingAcceptance
    });
    let after = rig.snapshot();
    // The replaced task never started a CLI, and nothing chose a side before the Integrator did.
    let old = after.tasks.iter().find(|t| t.title == "c").unwrap();
    assert_eq!(old.state, TaskState::Superseded);
    let runs: Vec<_> = after.runs.iter().filter(|r| r.task_id == old.id).collect();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].dispatch_state, RunDispatchState::Unsent);
    assert_eq!(after.mission.open_decision_count, 0);
    assert_eq!(supervisor.ledger().active_count(), 0);
    assert_eq!(git(rig.repo.path(), &["rev-parse", "HEAD"]), rig.base);
    assert_eq!(git(rig.repo.path(), &["status", "--porcelain"]), "");
    worker.shutdown();
}

/// Git leaves the first version in place without any marker when a conflict is binary or one side
/// deleted the file. An Integrator that touched nothing has not chosen that version.
#[test]
fn conflicts_without_markers_are_not_resolved_until_the_integrator_settles_each_file() {
    const FIRST: &[u8] = b"\0\x01first\0";
    let files = ["binary.dat", "deleted-first.txt", "deleted-second.txt"];
    let rig = Rig::with_base_files(
        true,
        &["ls-files", "--error-unmatch", "binary.dat"],
        &[
            (files[0], b"\0\x01base\0"),
            (files[1], b"base\n"),
            (files[2], b"base\n"),
        ],
    );
    let before = rig.snapshot();
    let mut policy = before.mission.policy.clone();
    policy.max_attempts_per_task = 5;
    rpc(
        &rig.service,
        &rig.conn,
        "mission.policy.update",
        json!({"request_id": Id::generate(), "mission_id": rig.id,
            "expected_revision": before.mission.revision, "policy": policy,
            "role_bindings": before.mission.role_bindings}),
    );
    let (runtime, supervisor, _) = actor(&rig, 12 << 30);
    let visits = Arc::new(Mutex::new(0));
    let seen = visits.clone();
    let mut worker = rig
        .actor(Arc::new(move |run| {
            let ctx = context(run);
            let path = run.workspace.as_ref().unwrap();
            let patch = |report: &str| ProviderResult::Patch {
                report_text: report.into(),
                verification_claims: vec![],
            };
            let result = match ctx["task_kind"].as_str().unwrap() {
                "plan" => ProviderResult::Plan {
                    based_on_plan_revision: 0,
                    tasks: ["first", "second"].iter().map(|key| serde_json::from_value(json!({
                        "local_key": key, "title": key, "kind": "implement", "role": "builder", "required": true,
                        "parent_key": null, "depends_on_keys": [], "objective_text": "Change the assigned files",
                        "requirement_ids": [ctx["requirements"][0]["id"]], "input_artifact_ids": [],
                        "allowed_paths": files, "expected_outputs": ["patch"], "verification_ids": [],
                        "specialty": null, "binding_id": null, "replacement_of": null})).unwrap()).collect(),
                    retire_task_ids: vec![],
                    rationale_text: "Two writers change the same files".into(),
                },
                "implement" => {
                    let tasks = ctx["tasks"].as_array().unwrap();
                    let own = tasks.iter().find(|t| t["id"] == ctx["task_id"]).unwrap();
                    let first = own["title"] == "first";
                    let (deleted, changed) = if first { (1, 2) } else { (2, 1) };
                    let binary = if first { FIRST } else { b"\0\x01second\0" };
                    std::fs::write(path.join(files[0]), binary).unwrap();
                    std::fs::remove_file(path.join(files[deleted])).unwrap();
                    std::fs::write(path.join(files[changed]), "changed\n").unwrap();
                    patch("Writer result")
                }
                "integrate" => {
                    let mut visits = seen.lock().unwrap();
                    *visits += 1;
                    if *visits == 2 {
                        let notices =
                            files.map(|file| std::fs::read_to_string(path.join(file)).unwrap());
                        // Keeping the first version stays possible, once it is chosen.
                        std::fs::write(path.join(files[0]), FIRST).unwrap();
                        let first = git(path, &["hash-object", files[0]]);
                        for (notice, line) in [
                            (&notices[0], format!("applied: git cat-file blob {first} ")),
                            (&notices[0], "change: git cat-file blob ".into()),
                            (&notices[1], "applied: deleted\n".into()),
                            (&notices[1], "change: git cat-file blob ".into()),
                            (&notices[2], "applied: git cat-file blob ".into()),
                            (&notices[2], "change: deleted\n".into()),
                        ] {
                            assert!(notice.contains(&line), "{line}: {notice}");
                        }
                        std::fs::remove_file(path.join(files[1])).unwrap();
                        std::fs::remove_file(path.join(files[2])).unwrap();
                    }
                    patch("Every conflict is resolved")
                }
                "review" => {
                    assert_eq!(std::fs::read(path.join(files[0])).unwrap(), FIRST);
                    assert!(files[1..].iter().all(|file| !path.join(file).exists()));
                    ProviderResult::Review {
                        candidate_id: serde_json::from_value(ctx["candidate"]["id"].clone()).unwrap(),
                        report_text: "Inspected the settled files".into(),
                        findings: vec![],
                    }
                }
                other => panic!("unexpected task {other}"),
            };
            Ok(scripted(script(result)))
        }))
        .with_deterministic_exec(supervisor.clone(), runtime.handle().clone());
    let asks = |s: &workflow::MissionEntities, kind: DecisionKind| {
        s.decisions
            .iter()
            .any(|d| d.kind == kind && d.state == DecisionState::Open)
    };
    rig.tick_until(&mut worker, |s| asks(s, DecisionKind::Conflict));
    let asked = rig.snapshot();
    let decision = asked
        .decisions
        .iter()
        .find(|d| d.kind == DecisionKind::Conflict)
        .unwrap();
    assert_eq!(
        body(&rig, &decision.question_ref)["conflict"]["paths"],
        json!(files)
    );
    rpc(
        &rig.service,
        &rig.conn,
        "mission.decision.answer",
        json!({"request_id": Id::generate(), "mission_id": rig.id,
            "expected_revision": asked.mission.revision, "decision_id": decision.id,
            "option_id": "resolve_and_reintegrate", "answer_ref": null}),
    );
    rig.tick_until(&mut worker, |s| {
        s.mission.candidate_id.is_some() || asks(s, DecisionKind::Recovery)
    });
    let refused = rig.snapshot();
    assert_eq!(
        refused.mission.candidate_id, None,
        "nobody settled the files"
    );
    let run = internal_run(&refused).unwrap();
    assert_eq!((run.attempt, run.state), (3, RunState::Failed));
    assert_eq!(*visits.lock().unwrap(), 1);
    rpc(
        &rig.service,
        &rig.conn,
        "mission.task.control",
        json!({"request_id": Id::generate(), "mission_id": rig.id,
            "expected_revision": refused.mission.revision, "task_id": run.task_id,
            "action": "retry", "binding_id": null}),
    );
    rig.tick_until(&mut worker, |s| {
        s.mission.phase == Phase::AwaitingAcceptance
    });
    assert_eq!(rig.snapshot().mission.open_decision_count, 0);
    assert_eq!(supervisor.ledger().active_count(), 0);
    assert_eq!(git(rig.repo.path(), &["rev-parse", "HEAD"]), rig.base);
    assert_eq!(git(rig.repo.path(), &["status", "--porcelain"]), "");
    worker.shutdown();
}
