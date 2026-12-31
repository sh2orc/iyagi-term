//! Exercise the actor itself, with injected provider events and real SQLite,
//! Git worktrees, captured patches, integration, and command execution.
//! These are not claims of installed-provider or real-daemon compatibility.
use base64::Engine;
use iyagi_termd_lib::{
    agent_runtime::{
        fake::{fake_binding, FakeAdapter, FakeScript, FakeStep, WallClock},
        AgentAdapter, RunStart,
    },
    mission::{
        actor::{outbox_settled, AdapterFactory, MissionActor},
        artifacts::ArtifactStore,
        workflow, MissionService,
    },
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};
use term_contracts::{ids::ConnectionId, mission::types::*};
use term_storage::Storage;

#[path = "support/mission_messages.rs"]
mod mission_messages;

#[path = "support/mission_failures.rs"]
mod mission_failures;

#[path = "support/mission_cancellation.rs"]
mod mission_cancellation;

#[path = "support/mission_transient_retry.rs"]
mod mission_transient_retry;

#[path = "support/mission_plan_repair.rs"]
mod mission_plan_repair;

#[path = "support/mission_required_repair.rs"]
mod mission_required_repair;

// 이 둘은 실제 검증 exec를 돌린다 — 검증 격리(verification_isolation)가
// macOS의 sandbox-exec에 기대하므로 다른 OS에선 지원되지 않는다(Capability
// Unsupported). Linux CI에서 이 모듈들이 통째로 빨간 것은 회귀가 아니라 설계
// 경계다: macOS 게이트로 두고 Linux는 컴파일에서 뺀다. 픽스처는 어느 OS에서나
// 쓰는 모듈(exec_supervisor)로 옮겨 두었다.
#[cfg(all(unix, target_os = "macos"))]
#[path = "support/mission_verification_exec.rs"]
mod mission_verification_exec;

#[cfg(all(unix, target_os = "macos"))]
#[path = "support/mission_integration_exec.rs"]
mod mission_integration_exec;

#[path = "support/exec_supervisor.rs"]
mod exec_supervisor;

// The Git barriers used by macOS execution and capture tests need a Unix shell.
#[cfg(all(unix, target_os = "macos"))]
#[path = "support/git_barrier.rs"]
mod git_barrier;

#[path = "support/mission_timing.rs"]
mod mission_timing;

#[path = "support/mission_cost_usage.rs"]
mod mission_cost_usage;

#[path = "support/mission_reconciliation.rs"]
mod mission_reconciliation;

#[path = "support/mission_exec_recovery.rs"]
mod mission_exec_recovery;

#[path = "support/mission_capability_gate.rs"]
mod mission_capability_gate;

#[path = "support/mission_host_wait.rs"]
mod mission_host_wait;

#[path = "support/mission_report_handoff.rs"]
mod mission_report_handoff;

#[path = "support/mission_provider_blocks.rs"]
mod mission_provider_blocks;

#[path = "support/mission_usability.rs"]
mod mission_usability;

#[path = "support/mission_leftovers.rs"]
mod mission_leftovers;

fn git(path: &Path, args: &[&str]) -> String {
    iyagi_termd_lib::workspace::git::run_git_for_test(path, args)
}

/// 미션 시험 하나가 게이트 helper(iyagi-termd 바이너리)·git·검증 exec 같은 실제
/// 프로세스를 몰아 띄운다. libtest는 논리 코어 수만큼 시험을 병렬로 돌려서,
/// 코어가 많은 개발 호스트에서는 스폰 폭풍이 서로를 밀어낸다 — 마감을 코어
/// 수에 맞춰 늘려도(load 14에서 45초도 모자랐다) 느림이 판정을 흔들 뿐이다.
/// 동시 4개(4스레드 전수 통과 지점, 115초)면 이 묶음은 충분히 포화한다: Rig을
/// 만들 때 허가를 얻고 Drop에 돌려준다. 같은 스레드에서 허가를 이미 쥔 시험이
/// 안쪽에 또 Rig을 만들면 겹쳐 잡지 않는다(교찰 없음).
static RIG_PERMITS: (Mutex<u32>, Condvar) = (Mutex::new(4), Condvar::new());

thread_local! {
    static RIG_PERMIT_DEPTH: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

struct RigPermit {
    /// `false`면 안쪽 Rig — 겹친 허가가 아니므로 돌려줄 것도 없다.
    held: bool,
}

impl Drop for RigPermit {
    fn drop(&mut self) {
        if self.held {
            // Rig을 만든 스레드와 drop하는 스레드가 다를 수 있다(Send라 워커로
            // 넘어갈 수 있음). 그 스레드의 깊이는 0이라 포화 감산으로만 맞춘다 —
            // 계정이 어긋나면 그 스레드의 이후 Rig이 허가 없이 지나갈 뿐, 언더
            // 플로 패닉으로 시험 전체를 죽이지는 않는다.
            RIG_PERMIT_DEPTH.with(|depth| depth.set(depth.get().saturating_sub(1)));
            let (lock, cvar) = &RIG_PERMITS;
            *lock.lock().unwrap_or_else(|p| p.into_inner()) += 1;
            cvar.notify_one();
        }
    }
}

fn acquire_rig_permit() -> RigPermit {
    let held = !RIG_PERMIT_DEPTH.with(|depth| depth.get() > 0);
    if held {
        RIG_PERMIT_DEPTH.with(|depth| depth.set(depth.get() + 1));
        let (lock, cvar) = &RIG_PERMITS;
        let mut free = lock.lock().unwrap_or_else(|p| p.into_inner());
        while *free == 0 {
            free = cvar.wait(free).unwrap_or_else(|p| p.into_inner());
        }
        *free -= 1;
    }
    RigPermit { held }
}

struct Rig {
    dir: tempfile::TempDir,
    repo: tempfile::TempDir,
    storage: Arc<Storage>,
    service: Arc<MissionService>,
    conn: ConnectionId,
    id: Id,
    base: String,
    /// 이 Rig이 산 동안 붙잡는 동시 허가(see [`acquire_rig_permit`]) — 다른
    /// 필드 정리가 끝난 뒤 풀리도록 마지막에 선언한다.
    _permit: RigPermit,
}
impl Rig {
    fn new(automatic: bool, command_argv: &[&str]) -> Self {
        Self::with_recovery_policy(automatic, command_argv, true)
    }
    fn with_recovery_policy(automatic: bool, command_argv: &[&str], recover_unsent: bool) -> Self {
        Self::with_clock(automatic, command_argv, recover_unsent, None)
    }
    fn with_clock(
        automatic: bool,
        command_argv: &[&str],
        recover_unsent: bool,
        clock: Option<Arc<dyn Fn() -> Instant + Send + Sync>>,
    ) -> Self {
        Self::build(automatic, command_argv, recover_unsent, clock, &[])
    }
    /// Extra repository files committed into the base before start.
    fn with_base_files(automatic: bool, command_argv: &[&str], files: &[(&str, &[u8])]) -> Self {
        Self::build(automatic, command_argv, true, None, files)
    }
    fn build(
        automatic: bool,
        command_argv: &[&str],
        recover_unsent: bool,
        clock: Option<Arc<dyn Fn() -> Instant + Send + Sync>>,
        base_files: &[(&str, &[u8])],
    ) -> Self {
        // 모든 생성 경로가 지나는 깔때기이므로 여기서 동시 허가를 얻는다.
        let _permit = acquire_rig_permit();
        let dir = tempfile::tempdir().unwrap();
        let repo = tempfile::tempdir().unwrap();
        git(repo.path(), &["init", "-q"]);
        std::fs::write(repo.path().join("base.txt"), "original\n").unwrap();
        for (path, body) in base_files {
            let path = repo.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, body).unwrap();
        }
        git(repo.path(), &["add", "."]);
        git(repo.path(), &["commit", "-qm", "base"]);
        let base = git(repo.path(), &["rev-parse", "HEAD"]);
        let storage = Arc::new(Storage::open(dir.path().join("state.db")).unwrap());
        let mut service = MissionService::new(
            storage.clone(),
            ArtifactStore::new(storage.clone(), dir.path().join("missions")),
        );
        if let Some(clock) = clock {
            service = service.with_monotonic_clock(move || clock());
        }
        let service = Arc::new(service);
        let conn = ConnectionId::generate();
        let binding = fake_binding();
        let binding_id = binding.id.clone();
        rpc(
            &service,
            &conn,
            "binding.save",
            json!({"request_id":Id::generate(),"expected_revision":"0","binding":binding}),
        );
        let body = b"Create api.txt and ui.txt with working content.";
        let sha = format!("{:x}", Sha256::digest(body));
        let upload = rpc(
            &service,
            &conn,
            "artifact.begin",
            json!({"request_id":Id::generate(),"mission_id":null,"media_type":"text/plain","bytes":body.len().to_string(),"sha256":sha}),
        );
        rpc(
            &service,
            &conn,
            "artifact.write",
            json!({"upload_id":upload["upload_id"],"offset":"0","data_b64":base64::engine::general_purpose::STANDARD.encode(body)}),
        );
        let goal = rpc(
            &service,
            &conn,
            "artifact.commit",
            json!({"upload_id":upload["upload_id"]}),
        );
        let command_id = Id::generate();
        let made = rpc(
            &service,
            &conn,
            "mission.create",
            json!({"request_id":Id::generate(),"title":"Actor pipeline","repository_path":repo.path(),"expected_base_oid":base,"goal_ref":goal,
            "requirements":[{"id":Id::generate(),"text":"Both files exist in the final candidate","verification_ids":[command_id],"human_check":false}],
            "policy":{"max_parallel_runs":4,"max_attempts_per_task":3,"max_repair_cycles":3,"max_automatic_starts":64,"active_time_limit_ms":"14400000","run_time_limit_ms":"2700000","max_cost_usd_micros":null,"unknown_cost":"allow_with_notice","allow_network":false,"allow_automatic_plan_apply":automatic,"allow_recovery_of_unsent":recover_unsent,"allowed_binding_ids":[binding_id],"allowed_roles":["lead","builder","reviewer","integrator"],"allowed_verification_ids":[command_id],"require_independent_review":true,"require_enforced_verification":false},
            "role_bindings":[{"role":"lead","primary_binding_id":binding_id,"fallback_binding_ids":[]},{"role":"builder","primary_binding_id":binding_id,"fallback_binding_ids":[]},{"role":"reviewer","primary_binding_id":binding_id,"fallback_binding_ids":[]},{"role":"integrator","primary_binding_id":binding_id,"fallback_binding_ids":[]}]}),
        );
        let id: Id = serde_json::from_value(made["mission_id"].clone()).unwrap();
        let mission = workflow::load_entities(&storage, &id).unwrap().mission;
        let command = VerificationCommand {
            id: command_id,
            title: "Verify files".into(),
            program: "git".into(),
            argv: command_argv.iter().map(|s| s.to_string()).collect(),
            revision: term_contracts::ids::U64String::new(0).unwrap(),
            repository_id: mission.repository_id,
            cwd_relative: String::new(),
            timeout_ms: 30000,
            env_profile_ref: None,
            allowed_network: false,
        };
        rpc(
            &service,
            &conn,
            "verification.save",
            json!({"request_id":Id::generate(),"expected_revision":"0","command":command}),
        );
        rpc(
            &service,
            &conn,
            "mission.control",
            json!({"request_id":Id::generate(),"mission_id":id,"expected_revision":"1","action":"start"}),
        );
        Self {
            dir,
            repo,
            storage,
            service,
            conn,
            id,
            base,
            _permit,
        }
    }
    fn snapshot(&self) -> workflow::MissionEntities {
        workflow::load_entities(&self.storage, &self.id).unwrap()
    }
    fn actor(&self, factory: AdapterFactory) -> MissionActor {
        MissionActor::new(
            self.service.clone(),
            self.dir.path().join("missions"),
            factory,
        )
    }
    fn tick_until(
        &self,
        actor: &mut MissionActor,
        predicate: impl Fn(&workflow::MissionEntities) -> bool,
    ) {
        // 미션 시험은 게이트 helper(iyagi-termd 바이너리)·git·검증 exec 같은 실제
        // 프로세스를 띄운다. 동시 상한(RIG_PERMITS)이 있어도 바깥 부하까지 겹치면
        // 15초 안에 끝나지 않을 수 있다 — 느릴 뿐 멈춘 것은 아니다. 정지 판정은
        // 그대로 두고 기한만 넉넉한 상수로 잡는다(코어 수로 스케일하던 적도 있었
        // 지만 상한이 동시성을 묶은 뒤로는 정지 감지만 늦출 뿐이다).
        let until = Instant::now() + Duration::from_secs(45);
        while Instant::now() < until {
            actor.tick().unwrap();
            let snapshot = self.snapshot();
            if predicate(&snapshot) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let snapshot = self.snapshot();
        panic!(
            "actor stalled at {:?}; tasks: {:?}; decisions: {:?}",
            snapshot.mission.phase,
            snapshot
                .tasks
                .iter()
                .map(|t| (&t.title, t.state, &t.blocked_code))
                .collect::<Vec<_>>(),
            snapshot.decisions
        );
    }
}
fn rpc(service: &MissionService, conn: &ConnectionId, method: &str, value: Value) -> Value {
    service
        .handle(conn, method, &value)
        .unwrap_or_else(|e| panic!("{method}: {e:?}"))
        .result
}
fn context(run: &RunStart) -> Value {
    serde_json::from_str(
        run.prompt_stdin
            .split("TASK_CONTEXT_JSON\n")
            .nth(1)
            .unwrap()
            .split("\nEND_TASK_CONTEXT_JSON")
            .next()
            .unwrap(),
    )
    .unwrap()
}
fn script(result: ProviderResult) -> FakeScript {
    FakeScript {
        steps: vec![
            FakeStep::Started {
                session_id: Some("fixture".into()),
                turn_id: None,
            },
            FakeStep::Result { value: result },
        ],
        ..Default::default()
    }
}
fn scripted(script: FakeScript) -> Arc<dyn AgentAdapter> {
    let adapter = FakeAdapter::in_process(Arc::new(WallClock::new()));
    adapter.set_default_script(script);
    adapter
}
fn factory(seen: Arc<Mutex<Vec<(String, String)>>>) -> AdapterFactory {
    Arc::new(move |run| {
        let ctx = context(run);
        let kind = ctx["task_kind"].as_str().unwrap();
        seen.lock().unwrap().push((
            kind.into(),
            run.workspace.as_ref().unwrap().display().to_string(),
        ));
        let result = match kind {
            "plan" => {
                let tasks=["api","ui"].iter().map(|key|serde_json::from_value(json!({"local_key":key,"title":format!("Write {key}"),"kind":"implement","role":"builder","required":true,"parent_key":null,"depends_on_keys":[],"objective_text":format!("Create {key}.txt"),"requirement_ids":[ctx["requirements"][0]["id"]],"input_artifact_ids":[],"allowed_paths":[format!("{key}.txt")],"expected_outputs":["patch"],"verification_ids":[],"specialty":null,"binding_id":null,"replacement_of":null})).unwrap()).collect();
                ProviderResult::Plan {
                    based_on_plan_revision: ctx["plan_revision"].as_u64().unwrap() as u32,
                    tasks,
                    retire_task_ids: vec![],
                    rationale_text: "Disjoint files can be written independently.".into(),
                }
            }
            "implement" => {
                let file = ctx["task_contract"]["allowed_paths"][0].as_str().unwrap();
                std::fs::write(
                    run.workspace.as_ref().unwrap().join(file),
                    format!("{file} works\n"),
                )
                .unwrap();
                ProviderResult::Patch {
                    report_text: "Implemented.".into(),
                    verification_claims: vec![],
                }
            }
            "review" => {
                assert!(run.workspace.as_ref().unwrap().join("api.txt").is_file());
                assert!(run.workspace.as_ref().unwrap().join("ui.txt").is_file());
                assert_eq!(
                    run.workspace_access,
                    iyagi_termd_lib::agent_runtime::WorkspaceAccess::ReadOnly
                );
                ProviderResult::Review {
                    candidate_id: serde_json::from_value(ctx["candidate"]["id"].clone()).unwrap(),
                    report_text: "The candidate contains both requested files.".into(),
                    findings: vec![],
                }
            }
            other => panic!("unexpected adapter task {other}"),
        };
        Ok(scripted(script(result)))
    })
}

#[cfg(all(unix, target_os = "macos"))]
#[test]
fn slow_git_capture_keeps_its_lease_and_allows_parallel_writer_completion() {
    use git_barrier::{quote, register};
    let rig = Rig::new(true, &["ls-files", "--error-unmatch", "api.txt", "ui.txt"]);
    let marker = rig.dir.path().join("capturing-api");
    let release = rig.dir.path().join("release-api");
    register(&format!(
        r#"matches() {{
  [ -f api.txt ] && [ ! -f ui.txt ] || return 1
  case " $* " in *" update-ref refs/iyagi/missions/{}/candidates/"*) return 0 ;; *) return 1 ;; esac
}}
hold() {{
  printf x >> {}
  count=0
  while [ ! -f {} ]; do
    count=$((count + 1))
    [ "$count" -lt 300 ] || return 1
    sleep 0.05
  done
  return "$1"
}}
"#,
        rig.id,
        quote(&marker),
        quote(&release),
    ));
    let mut actor = rig.actor(factory(Arc::new(Mutex::new(vec![]))));
    rig.tick_until(&mut actor, |s| {
        marker.exists()
            && s.tasks
                .iter()
                .any(|t| t.title == "Write ui" && t.state == TaskState::Succeeded)
    });
    let held = rig.snapshot();
    std::fs::write(release, b"go").unwrap();
    let api = held.tasks.iter().find(|t| t.title == "Write api").unwrap();
    assert_eq!(api.state, TaskState::Running);
    assert!(held
        .workspaces
        .iter()
        .any(|w| { w.state == WorkspaceState::Busy && w.writer_run_id == api.active_run_id }));
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    assert_eq!(std::fs::read(marker).unwrap(), b"x");
    actor.shutdown();
}

#[test]
fn patch_storage_retry_keeps_one_private_ref_per_writer_and_honors_cancel() {
    for mode in [
        "retry",
        "upload",
        "cursor",
        "cancel",
        "restart",
        "restart_outage",
        "file_receipt",
        "missing_ref",
        "wrong_token",
    ] {
        let cancel = mode == "cancel";
        let rig = Rig::new(true, &["ls-files", "--error-unmatch", "api.txt", "ui.txt"]);
        let seen = Arc::new(Mutex::new(vec![]));
        let provider = factory(seen.clone());
        let store = rig.service.exec_persistence();
        let mut actor = rig.actor(Arc::new(move |start| {
            if start.task_kind == Some(TaskKind::Implement) {
                let (mut record, body) = fixture_exec(start);
                record.launch_manifest_ref = store.prepare(record.clone(), &body)?;
                let mut exited = observed_spawn(record);
                store.update(exited.clone())?;
                exited.state = ExecState::Exited;
                exited.ended_at = Some(term_storage::time::now_iso8601());
                exited.exit_code = Some(0);
                store.update(exited)?;
            }
            provider(start)
        }));
        let db = rusqlite::Connection::open(rig.dir.path().join("state.db")).unwrap();
        db.execute_batch(
            "CREATE TRIGGER hold_writer BEFORE INSERT ON orch_entities
             WHEN NEW.kind = 'candidate' AND EXISTS (
               SELECT 1 FROM orch_runs r JOIN orch_tasks t ON t.id = r.task_id
               WHERE r.id = json_extract(NEW.document_json, '$.source_run_ids[0]')
                 AND json_extract(t.document_json, '$.title') = 'Write api'
             ) BEGIN SELECT RAISE(ABORT, 'writer save outage'); END;",
        )
        .unwrap();
        let prefix = format!("refs/iyagi/missions/{}/candidates/", rig.id);
        let refs = || {
            git(
                rig.repo.path(),
                &["for-each-ref", "--format=%(refname)", &prefix],
            )
        };
        let reports = || {
            db.query_row(
                "SELECT count(*) FROM orch_artifacts WHERE mission_id = ?1 AND sha256 = ?2",
                rusqlite::params![
                    rig.id.as_str(),
                    format!("{:x}", Sha256::digest(b"Implemented."))
                ],
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
        };
        if mode == "cursor" {
            // The fallback must finish both writes while this trigger is
            // still active, even when one writer cannot publish yet.
            let digest = format!("{:x}", Sha256::digest(b"Implemented."));
            db.execute_batch(&format!(
                "CREATE TRIGGER hold_cursor BEFORE UPDATE OF next_offset ON orch_uploads
                 WHEN NEW.expected_sha256 = '{digest}'
                 BEGIN SELECT RAISE(ABORT, 'cursor unavailable'); END;"
            ))
            .unwrap();
        }
        if mode == "file_receipt" {
            db.execute_batch(
                "CREATE TRIGGER hold_receipt BEFORE INSERT ON orch_pending_patches
                 BEGIN SELECT RAISE(ABORT, 'receipt table unavailable'); END;",
            )
            .unwrap();
        }
        let fallback_path = |run: &Id| {
            rig.dir
                .path()
                .join("missions")
                .join(rig.id.as_str())
                .join("pending")
                .join(format!("{run}.json"))
        };
        if mode == "upload" {
            // Publish the file, then prevent the database from committing
            // its reference. Replaying commit must reuse the uploaded bytes.
            let digest = format!("{:x}", Sha256::digest(b"Implemented."));
            db.execute_batch(&format!(
                "CREATE TRIGGER hold_report BEFORE INSERT ON orch_artifacts
                 WHEN NEW.sha256 = '{digest}'
                 BEGIN SELECT RAISE(ABORT, 'report save outage'); END;"
            ))
            .unwrap();
            rig.tick_until(&mut actor, |s| {
                s.runs
                    .iter()
                    .filter(|r| r.state == RunState::Running)
                    .filter(|r| {
                        let status = rpc(
                            &rig.service,
                            &rig.conn,
                            "mission.run.save_status",
                            json!({"mission_id": rig.id, "run_id": r.id}),
                        );
                        assert_ne!(status["pending"]["journaled"], true);
                        status["pending"]["failures"].as_u64().unwrap_or(0) >= 2
                    })
                    .count()
                    == 2
            });
            assert_eq!(reports(), 0);
            let uploads: i64 = db.query_row(
                "SELECT count(*) FROM orch_uploads WHERE mission_id = ?1 AND expected_sha256 = ?2",
                rusqlite::params![rig.id.as_str(), digest],
                |row| row.get(0),
            ).unwrap();
            assert_eq!(uploads, 2);
            db.execute_batch("DROP TRIGGER hold_report;").unwrap();
        }
        // The other writer can finish while the first cannot publish.
        rig.tick_until(&mut actor, |s| {
            s.tasks
                .iter()
                .any(|t| t.title == "Write ui" && t.state == TaskState::Succeeded)
                && reports() >= 2
                && refs().lines().count() == 2
                && s.tasks
                    .iter()
                    .find(|t| t.title == "Write api")
                    .and_then(|t| t.active_run_id.as_ref())
                    .is_some_and(|run| {
                        if mode == "file_receipt" {
                            fallback_path(run).exists()
                        } else {
                            rig.storage.pending_mission_patch(run).unwrap().is_some()
                        }
                    })
        });
        let original = refs();
        let held = rig.snapshot();
        let api = held.tasks.iter().find(|t| t.title == "Write api").unwrap();
        let run = api.active_run_id.as_ref().unwrap();
        let receipt = if mode == "file_receipt" {
            assert!(rig.storage.pending_mission_patch(run).unwrap().is_none());
            std::fs::read_to_string(fallback_path(run)).unwrap()
        } else {
            rig.storage.pending_mission_patch(run).unwrap().unwrap()
        };
        let pending: Value = serde_json::from_str(&receipt).unwrap();
        assert!(held.workspaces.iter().any(|ws| {
            ws.writer_run_id.as_ref() == Some(run) && ws.state == WorkspaceState::Busy
        }));
        assert_eq!(held.candidates.len(), 1);
        // Both writers have now uploaded their files. Only the DB transition
        // should be retried, including after the storage trigger is removed.
        let artifact_count = || {
            db.query_row(
                "SELECT count(*) FROM orch_artifacts WHERE mission_id = ?1",
                [rig.id.as_str()],
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
        };
        let uploaded = artifact_count();
        for _ in 0..5 {
            actor.tick().unwrap();
        }
        let status = json!({"mission_id": rig.id, "run_id": run});
        let failed = rpc(
            &rig.service,
            &rig.conn,
            "mission.run.save_status",
            status.clone(),
        );
        assert_eq!(failed["pending"]["reason"], "storage_unavailable");
        assert_eq!(failed["pending"]["journaled"], true);
        let stage = if mode == "file_receipt" {
            "file_receipt"
        } else {
            "database_receipt"
        };
        assert_eq!(failed["pending"]["stage"], stage);
        if mode == "cursor" {
            assert!(failed["pending"]["failures"].as_u64().unwrap() >= 4);
        }
        assert_eq!(artifact_count(), uploaded);
        assert_eq!(refs(), original);
        if cancel {
            rpc(
                &rig.service,
                &rig.conn,
                "mission.control",
                json!({
                    "request_id": Id::generate(), "mission_id": rig.id,
                    "expected_revision": rig.snapshot().mission.revision, "action": "cancel",
                }),
            );
        }
        if mode != "restart_outage" {
            db.execute_batch("DROP TRIGGER hold_writer;").unwrap();
        }
        if matches!(
            mode,
            "restart" | "restart_outage" | "file_receipt" | "missing_ref" | "wrong_token"
        ) {
            // Lose the adapter and its entire in-memory capture cache.
            drop(actor);
            if mode == "missing_ref" {
                let name = format!("{}{}", prefix, pending["candidate"]["id"].as_str().unwrap());
                git(rig.repo.path(), &["update-ref", "-d", &name]);
            } else if mode == "wrong_token" {
                db.execute(
                    "UPDATE orch_pending_patches SET document_json = json_set(document_json, '$.token', 0)
                     WHERE run_id = ?1",
                    [run.as_str()],
                ).unwrap();
            }
            let restarted = Arc::new(MissionService::new(
                rig.storage.clone(),
                ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions")),
            ));
            restarted.recover_on_startup().unwrap();
            if mode == "restart_outage" {
                assert_eq!(
                    rig.storage.pending_mission_patch(run).unwrap(),
                    Some(receipt)
                );
                let mut resumed = MissionActor::new(
                    restarted.clone(),
                    rig.dir.path().join("missions"),
                    Arc::new(|_| panic!("saving a result must not start another CLI")),
                );
                resumed.set_dispatch_permitted(false);
                resumed.tick().unwrap();
                let queued = rpc(
                    &restarted,
                    &rig.conn,
                    "mission.run.save_status",
                    status.clone(),
                );
                assert_eq!(queued["pending"]["failures"], 2);
                db.execute_batch("DROP TRIGGER hold_writer;").unwrap();
                let retry = json!({
                    "mission_id": rig.id, "run_id": run, "ticket": queued["pending"]["ticket"],
                });
                rpc(
                    &restarted,
                    &rig.conn,
                    "mission.run.retry_save",
                    retry.clone(),
                );
                resumed.tick().unwrap();
                let repeat = rpc(&restarted, &rig.conn, "mission.run.retry_save", retry);
                assert!(repeat["pending"].is_null());
            }
            let restored = rig.snapshot();
            let saved = restored.runs.iter().find(|r| &r.id == run).unwrap();
            assert!(rig.storage.pending_mission_patch(run).unwrap().is_none());
            assert!(!fallback_path(run).exists());
            if !matches!(mode, "restart" | "restart_outage" | "file_receipt") {
                assert_eq!(saved.state, RunState::Unknown);
                assert!(saved.result_ref.is_none());
                assert_eq!(restored.candidates.len(), 1);
            } else {
                assert_eq!(saved.state, RunState::Succeeded);
                assert_eq!(json!(saved.result_ref), pending["result"]);
                assert_eq!(restored.candidates.len(), 2);
                assert!(restored.tasks.iter().any(|t| t.id == api.id
                    && t.state == TaskState::Succeeded
                    && t.active_run_id.is_none()));
                assert!(restored
                    .workspaces
                    .iter()
                    .any(|ws| Some(&ws.id) == saved.workspace_id.as_ref()
                        && ws.state == WorkspaceState::Retained
                        && ws.writer_run_id.is_none()));
                restarted.recover_on_startup().unwrap();
                assert_eq!(rig.snapshot().candidates.len(), 2);
                assert_eq!(artifact_count(), uploaded);
                assert_eq!(refs(), original);
            }
            assert_eq!(
                seen.lock()
                    .unwrap()
                    .iter()
                    .filter(|(kind, _)| kind == "implement")
                    .count(),
                2
            );
            continue;
        }
        rig.tick_until(&mut actor, |s| {
            if cancel {
                s.mission.state == MissionState::Cancelled
            } else {
                s.mission.phase == Phase::AwaitingAcceptance
            }
        });
        let saved = rig.snapshot();
        assert!(rig.storage.pending_mission_patch(run).unwrap().is_none());
        assert!(
            rpc(&rig.service, &rig.conn, "mission.run.save_status", status)["pending"].is_null()
        );
        assert_eq!(reports(), 2);
        let api_result = saved
            .candidates
            .iter()
            .find(|c| c.source_run_ids.as_slice() == std::slice::from_ref(run));
        if cancel {
            assert!(api_result.is_none());
            assert_eq!(refs().lines().count(), 1);
        } else {
            let reference = format!("{}{}", prefix, api_result.unwrap().id);
            assert!(original.lines().any(|name| name == reference));
        }
        assert_eq!(
            seen.lock()
                .unwrap()
                .iter()
                .filter(|(kind, _)| kind == "implement")
                .count(),
            2
        );
        actor.shutdown();
    }
}

#[test]
fn actor_drives_plan_writers_real_verification_review_and_user_acceptance() {
    let rig = Rig::new(true, &["ls-files", "--error-unmatch", "api.txt", "ui.txt"]);
    let seen = Arc::new(Mutex::new(vec![]));
    let mut actor = rig.actor(factory(seen.clone()));
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.runs.len(), 5);
    assert!(snapshot.runs.iter().all(|r| r.state == RunState::Succeeded));
    assert_eq!(snapshot.verifications.len(), 1);
    assert_eq!(snapshot.verifications[0].status, VerificationStatus::Passed);
    assert_eq!(snapshot.candidates.len(), 3);
    assert_eq!(snapshot.mission.automatic_start_count, 5);
    assert!(rig.storage.mission_outbox().unwrap().is_empty());
    assert_eq!(actor.live_count(), 0);
    assert_eq!(git(rig.repo.path(), &["rev-parse", "HEAD"]), rig.base);
    assert!(!rig.repo.path().join("api.txt").exists());
    assert_eq!(git(rig.repo.path(), &["status", "--porcelain"]), "");
    let observed = seen.lock().unwrap();
    assert_eq!(observed.len(), 4);
    assert_eq!(
        observed
            .iter()
            .map(|(_, p)| p)
            .collect::<std::collections::HashSet<_>>()
            .len(),
        4
    );
    rpc(
        &rig.service,
        &rig.conn,
        "mission.accept",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":snapshot.mission.revision,"candidate_id":snapshot.mission.candidate_id,"acknowledged_verification_ids":[snapshot.verifications[0].id],"human_requirement_ids":[]}),
    );
    assert_eq!(rig.snapshot().mission.state, MissionState::Completed);
    assert!(
        rig.storage.mission_bindings().unwrap()[0]
            .get("local_evidence")
            .is_none(),
        "the fixture runtime is a test adapter, not an installed CLI: five \
         successful Runs on it are not compatibility evidence (11 §7)"
    );
}

// Stub the probes and adapters, but save distinct runtime, role and effort settings.
fn mixed_runtime_rig() -> Rig {
    let mut rig = Rig::new(true, &["status", "--porcelain"]);
    rig.service = Arc::new(
        MissionService::new(
            rig.storage.clone(),
            ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions")),
        )
        .with_binding_evidence(
            |_, _| Ok("fixture-v1".into()),
            |_, _, _| fake_binding().capabilities,
        ),
    );
    let mut selected = Vec::new();
    for (runtime, provider_id) in [
        (RuntimeKind::Codex, "openai"),
        (RuntimeKind::Claude, "anthropic"),
    ] {
        let mut binding = fake_binding();
        binding.runtime = runtime;
        binding.provider_id = provider_id.into();
        binding.auth_route = AuthRoute::Subscription;
        if runtime == RuntimeKind::Codex {
            binding.effort = Some("high".into());
        }
        let id = binding.id.clone();
        rpc(
            &rig.service,
            &rig.conn,
            "binding.save",
            json!({"request_id":Id::generate(),"expected_revision":"0","binding":binding}),
        );
        rpc(
            &rig.service,
            &rig.conn,
            "binding.probe",
            json!({"binding_id":id}),
        );
        selected.push(id);
    }
    let before = rig.snapshot();
    let mut policy = before.mission.policy.clone();
    policy.allowed_binding_ids.extend(selected.iter().cloned());
    let mut role_bindings = before.mission.role_bindings.clone();
    for role in &mut role_bindings {
        let binding = match role.role {
            Role::Lead | Role::Reviewer => &selected[0],
            Role::Builder => &selected[1],
            _ => continue,
        };
        role.primary_binding_id = binding.clone();
    }
    rpc(
        &rig.service,
        &rig.conn,
        "mission.policy.update",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":before.mission.revision,"policy":policy,"role_bindings":role_bindings}),
    );
    rig
}

#[test]
fn one_workflow_dispatches_different_runtime_bindings_through_the_public_api() {
    let rig = mixed_runtime_rig();
    let observed = Arc::new(Mutex::new(Vec::new()));
    let seen = observed.clone();
    let normal = factory(Arc::new(Mutex::new(Vec::new())));
    let factory: AdapterFactory = Arc::new(move |run| {
        let ctx = context(run);
        let mut expected = json!({"role":ctx["role"], "binding_id":run.binding.id,
            "runtime":run.binding.runtime, "model_id":run.binding.model_id});
        if run.binding.runtime == RuntimeKind::Codex {
            expected["effort"] = json!("high");
        }
        assert_eq!(ctx["execution_assignment"], expected);
        let tasks = ctx["tasks"].as_array().unwrap();
        assert!(tasks.iter().any(|t| t["id"] == ctx["task_id"]));
        assert!(tasks
            .iter()
            .all(|t| t.get("pending_binding_fingerprint").is_none()));
        assert!(ctx["policy"]["max_parallel_runs"].is_number());
        assert!(ctx["policy"]["require_independent_review"].is_boolean());
        if ctx["task_kind"] == "plan" {
            assert!(ctx["role_bindings"].is_array());
            assert!(ctx["policy"]["allowed_binding_ids"].is_array());
            assert!(tasks.iter().any(|t| t.get("binding_id").is_some()));
        } else {
            assert!(ctx["role_bindings"].is_null());
            assert!(ctx["policy"].get("allowed_binding_ids").is_none());
            assert!(tasks.iter().all(|t| t.get("binding_id").is_none()));
            assert!(tasks
                .iter()
                .any(|t| t["role"] == "builder" && t["title"] == "Write api"));
        }
        seen.lock().unwrap().push((
            ctx["task_kind"].as_str().unwrap().to_owned(),
            run.binding.runtime,
        ));
        normal(run)
    });
    let mut actor = rig.actor(factory);
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);

    assert!(rig
        .snapshot()
        .runs
        .iter()
        .all(|run| run.state == RunState::Succeeded));
    let observed = observed.lock().unwrap();
    let combinations: std::collections::HashSet<_> = observed.iter().cloned().collect();
    assert_eq!(
        combinations,
        std::collections::HashSet::from([
            ("plan".into(), RuntimeKind::Fake),
            ("implement".into(), RuntimeKind::Claude),
            ("review".into(), RuntimeKind::Codex),
        ])
    );
    assert_eq!(
        observed
            .iter()
            .filter(|(kind, runtime)| kind == "implement" && *runtime == RuntimeKind::Claude)
            .count(),
        2
    );
}

/// 11 §7: a Run that finished is the strongest thing this machine knows about
/// the CLI it used. The counters are written after the transition commits,
/// they distinguish the two workspace modes, and they never reach back into
/// the Run they came from.
#[test]
fn finished_runs_record_what_they_proved_about_the_installed_cli() {
    let mut rig = Rig::new(true, &["ls-files", "--error-unmatch", "api.txt", "ui.txt"]);
    // The same connection, now naming an installed CLI. Only the installation
    // observation and the capability registry are injected; the gate, the
    // snapshot, the commit path and the actor are the production ones.
    rig.service = Arc::new(
        MissionService::new(
            rig.storage.clone(),
            ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions")),
        )
        .with_binding_evidence(
            |_, _| Ok("0.154.0".into()),
            |_, _, _| fake_binding().capabilities,
        ),
    );
    let mut binding: Binding =
        serde_json::from_value(rig.storage.mission_bindings().unwrap().remove(0)).unwrap();
    binding.runtime = RuntimeKind::Codex;
    binding.provider_id = "openai".into();
    binding.auth_route = AuthRoute::Subscription;
    binding.model_id = "gpt-fixture".into();
    let binding_id = binding.id.clone();
    rpc(
        &rig.service,
        &rig.conn,
        "binding.save",
        json!({"request_id":Id::generate(),"expected_revision":binding.revision,"binding":binding}),
    );
    rpc(
        &rig.service,
        &rig.conn,
        "binding.probe",
        json!({"binding_id":binding_id}),
    );
    let seen = Arc::new(Mutex::new(vec![]));
    let mut actor = rig.actor(factory(seen.clone()));
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let snapshot = rig.snapshot();
    assert!(snapshot.runs.iter().all(|r| r.state == RunState::Succeeded));
    let started = seen.lock().unwrap().clone();
    let writes = started
        .iter()
        .filter(|(kind, _)| kind == "implement")
        .count();
    let reads = started.len() - writes;
    assert!(
        writes > 0 && reads > 0,
        "both workspace modes were exercised"
    );

    let evidence = rig.storage.mission_bindings().unwrap().remove(0)["local_evidence"].clone();
    assert_eq!(evidence["os"], std::env::consts::OS);
    assert_eq!(evidence["version"], "0.154.0");
    assert_eq!(evidence["model_id"], "gpt-fixture");
    assert_eq!(evidence["runs"]["succeeded_read_only"], reads);
    assert_eq!(evidence["runs"]["succeeded_write"], writes);
    assert_eq!(evidence["runs"]["cancelled"], 0);
    assert_eq!(evidence["runs"]["invalid_result"], 0);
    assert!(evidence["runs"]["last_at"].is_string());
    assert!(
        evidence["probe"].is_null(),
        "an injected registry states capabilities; it does not measure them"
    );
    // The deterministic integration Run has no connection to learn about, so
    // the counters never add up to more Runs than a CLI actually served.
    assert_eq!(
        started.len(),
        snapshot
            .runs
            .iter()
            .filter(|r| r.binding_snapshot.is_some())
            .count()
    );
    // Observing a Run cannot change it.
    assert_eq!(rig.snapshot().runs, snapshot.runs);
}

#[test]
fn start_failure_without_a_process_becomes_a_recorded_failure() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let factory: AdapterFactory =
        Arc::new(|_| Err(std::io::Error::other("provider is not installed")));
    let mut actor = rig.actor(factory);
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().any(|r| r.state == RunState::Failed)
    });
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.runs[0].state, RunState::Failed);
    assert_eq!(snapshot.tasks[0].state, TaskState::Failed);
    assert!(rig.storage.mission_outbox().unwrap().is_empty());
    assert_eq!(actor.live_count(), 0);
}

#[test]
fn manual_plan_stays_blocked_until_a_user_adopts_the_proposal() {
    let rig = Rig::new(false, &["ls-files", "--error-unmatch", "api.txt", "ui.txt"]);
    let seen = Arc::new(Mutex::new(vec![]));
    let mut actor = rig.actor(factory(seen.clone()));
    rig.tick_until(&mut actor, |s| !s.decisions.is_empty());
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.tasks.len(), 1);
    assert_eq!(snapshot.mission.plan_revision, 0);
    for _ in 0..3 {
        actor.tick().unwrap();
    }
    assert_eq!(seen.lock().unwrap().len(), 1);
    let mut proposal = serde_json::to_value(&snapshot.decisions[0].question_ref).unwrap();
    // A field the typed params drop must not make the identical retry a conflict.
    proposal["client_note"] = json!("ignored by the daemon");
    let params = json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":snapshot.mission.revision,"proposal_ref":proposal});
    let result = rpc(
        &rig.service,
        &rig.conn,
        "mission.plan.apply",
        params.clone(),
    );
    assert_eq!(
        rpc(&rig.service, &rig.conn, "mission.plan.apply", params),
        result,
        "request replay survives the changed plan revision"
    );
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
}

#[test]
fn cancellation_waits_for_cleanup_and_acknowledges_the_cancel_intent() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let factory: AdapterFactory = Arc::new(|_| {
        Ok(scripted(FakeScript {
            steps: vec![
                FakeStep::Started {
                    session_id: None,
                    turn_id: None,
                },
                FakeStep::Delay { ms: 100 },
                FakeStep::Result {
                    value: ProviderResult::Blocked {
                        code: "stopped".into(),
                        report_text: "done".into(),
                    },
                },
            ],
            ..Default::default()
        }))
    });
    let mut actor = rig.actor(factory);
    actor.tick().unwrap();
    let snapshot = rig.snapshot();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.control",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":snapshot.mission.revision,"action":"cancel"}),
    );
    assert_eq!(rig.snapshot().mission.state, MissionState::Stopping);
    rig.tick_until(&mut actor, |s| s.mission.state == MissionState::Cancelled);
    assert_eq!(actor.live_count(), 0);
    assert!(rig.storage.mission_outbox().unwrap().is_empty());
    assert!(rig
        .snapshot()
        .runs
        .iter()
        .all(|r| r.state == RunState::Cancelled));
}

#[test]
fn review_repair_creates_a_new_candidate_and_repeats_verification_and_review() {
    let rig = Rig::new(true, &["ls-files", "--error-unmatch", "api.txt", "ui.txt"]);
    let seen = Arc::new(Mutex::new(vec![]));
    let normal = factory(seen);
    let scripted_factory: AdapterFactory = Arc::new(move |run| {
        let ctx = context(run);
        let kind = ctx["task_kind"].as_str().unwrap();
        if kind == "review" && ctx["candidate"]["revision"] == 1 {
            return Ok(scripted(script(ProviderResult::Review {
                candidate_id: serde_json::from_value(ctx["candidate"]["id"].clone()).unwrap(),
                report_text: "API content needs correction.".into(),
                findings: vec![ProviderFindingDraft {
                    severity: FindingSeverity::Major,
                    path: Some("api.txt".into()),
                    line: Some(1),
                    evidence_text: "Expected corrected API content.".into(),
                    requirement_id: None,
                }],
            })));
        }
        if kind == "plan" && ctx["plan_revision"] == 1 {
            // The repair planner cannot open the finding's evidence artifact (08 §3).
            let objective = ctx["objective"].as_str().unwrap();
            assert!(objective.contains("Expected corrected API content."));
            let spec=serde_json::from_value(json!({"local_key":"repair_api","title":"Repair API","kind":"implement","role":"builder","required":true,"parent_key":null,"depends_on_keys":[],"objective_text":"Correct api.txt on the reviewed candidate","requirement_ids":[ctx["requirements"][0]["id"]],"input_artifact_ids":[],"allowed_paths":["api.txt"],"expected_outputs":["patch"],"verification_ids":[],"specialty":null,"binding_id":null,"replacement_of":null})).unwrap();
            return Ok(scripted(script(ProviderResult::Plan {
                based_on_plan_revision: 1,
                tasks: vec![spec],
                retire_task_ids: vec![],
                rationale_text: "Repair the review finding on a new candidate.".into(),
            })));
        }
        if kind == "implement" && ctx["plan_revision"] == 2 {
            assert_eq!(
                std::fs::read_to_string(run.workspace.as_ref().unwrap().join("api.txt")).unwrap(),
                "api.txt works\n"
            );
            std::fs::write(
                run.workspace.as_ref().unwrap().join("api.txt"),
                "corrected API\n",
            )
            .unwrap();
            return Ok(scripted(script(ProviderResult::Patch {
                report_text: "Corrected API.".into(),
                verification_claims: vec![],
            })));
        }
        if kind == "review" && ctx["candidate"]["revision"] == 2 {
            assert_eq!(
                std::fs::read_to_string(run.workspace.as_ref().unwrap().join("api.txt")).unwrap(),
                "corrected API\n"
            );
        }
        normal(run)
    });
    let mut actor = rig.actor(scripted_factory);
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.mission.plan_revision, 2);
    assert_eq!(snapshot.verifications.len(), 2);
    let candidate = snapshot
        .candidates
        .iter()
        .find(|c| Some(&c.id) == snapshot.mission.candidate_id.as_ref())
        .unwrap();
    assert_eq!(candidate.revision, 2);
    assert!(candidate.supersedes_id.is_some());
    assert_ne!(
        snapshot.verifications[0].candidate_id,
        snapshot.verifications[1].candidate_id
    );
    assert_eq!(
        snapshot
            .tasks
            .iter()
            .filter(|t| t.kind == TaskKind::Review && t.state == TaskState::Succeeded)
            .count(),
        2
    );
    assert_eq!(
        snapshot.findings[0].resolution,
        FindingResolution::Open,
        "prior findings remain immutable evidence"
    );
    let stale = rig.service.handle(&rig.conn,"mission.finding.resolve",&json!({"request_id":Id::generate(),"mission_id":rig.id,
        "expected_revision":snapshot.mission.revision,"finding_id":snapshot.findings[0].id,"resolution":"dismissed","reason_ref":snapshot.mission.goal_ref})).err().expect("prior candidate finding must remain immutable");
    assert_eq!(
        stale.code,
        term_contracts::mission::MissionErrorCode::StaleCandidate
    );
    let current_checks: Vec<_> = snapshot
        .verifications
        .iter()
        .filter(|v| v.candidate_id == candidate.id)
        .map(|v| v.id.clone())
        .collect();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.accept",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":snapshot.mission.revision,"candidate_id":candidate.id,"acknowledged_verification_ids":current_checks,"human_requirement_ids":[]}),
    );
    assert_eq!(rig.snapshot().mission.state, MissionState::Completed);
    assert_eq!(git(rig.repo.path(), &["rev-parse", "HEAD"]), rig.base);
}

/// 02 §3: a task waiting for an approval holds only itself; a task that
/// becomes ready meanwhile still runs.
#[test]
fn an_open_approval_does_not_stop_independent_work() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let normal = factory(Arc::new(Mutex::new(vec![])));
    let waiting: AdapterFactory = Arc::new(move |run| {
        let ctx = context(run);
        let kind = ctx["task_kind"].as_str().unwrap();
        if kind == "plan" {
            let tasks = [("api", vec![]), ("ui", vec![]), ("docs", vec!["ui"])]
                .iter()
                .map(|(key, after)| serde_json::from_value(json!({"local_key":key,"title":format!("Write {key}"),"kind":"implement","role":"builder","required":true,"parent_key":null,"depends_on_keys":after,"objective_text":format!("Create {key}.txt"),"requirement_ids":[ctx["requirements"][0]["id"]],"input_artifact_ids":[],"allowed_paths":[format!("{key}.txt")],"expected_outputs":["patch"],"verification_ids":[],"specialty":null,"binding_id":null,"replacement_of":null})).unwrap())
                .collect();
            return Ok(scripted(script(ProviderResult::Plan {
                based_on_plan_revision: ctx["plan_revision"].as_u64().unwrap() as u32,
                tasks,
                retire_task_ids: vec![],
                rationale_text: "docs follows ui.".into(),
            })));
        }
        if kind == "implement" && ctx["task_contract"]["allowed_paths"][0] == "api.txt" {
            return Ok(scripted(FakeScript {
                steps: vec![
                    FakeStep::Started {
                        session_id: Some("fixture".into()),
                        turn_id: None,
                    },
                    FakeStep::Approval {
                        request_id: "api-approval".into(),
                        question: "Write api.txt?".into(),
                    },
                ],
                ..Default::default()
            }));
        }
        normal(run)
    });
    let mut actor = rig.actor(waiting);
    rig.tick_until(&mut actor, |s| {
        s.decisions
            .iter()
            .any(|d| d.kind == DecisionKind::Approval && d.state == DecisionState::Open)
            && s.tasks
                .iter()
                .any(|t| t.title == "Write docs" && t.state == TaskState::Succeeded)
    });
    assert!(rig.snapshot().decisions.iter().all(|d| !d.blocking));
    actor.shutdown();
}

/// A verification that failed on the first candidate must not hold the
/// repaired candidate in Validating, nor block acceptance, when the Lead's
/// repair plan adds the fix without retiring the failed task.
#[test]
fn a_failed_verification_is_superseded_by_the_repaired_candidates_check() {
    let rig = Rig::new(
        true,
        &[
            "ls-files",
            "--error-unmatch",
            "api.txt",
            "ui.txt",
            "fix.txt",
        ],
    );
    let normal = factory(Arc::new(Mutex::new(vec![])));
    let repairing: AdapterFactory = Arc::new(move |run| {
        let ctx = context(run);
        if ctx["task_kind"] == "plan" && ctx["plan_revision"] == 1 {
            // The planner cannot open the check's log (08 §3): it must see the command's
            // own output, here Git naming the missing file on stderr.
            let objective: Value =
                serde_json::from_str(ctx["objective"].as_str().unwrap()).unwrap();
            let logs: Vec<_> = objective["verifications"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|v| v["log_tail"].as_str())
                .collect();
            assert_eq!(logs.len(), 1, "one failed check: {objective}");
            let stderr = logs[0].split("--- stderr").nth(1).expect("stderr section");
            assert!(stderr.contains("fix.txt"), "{stderr}");
            let spec=serde_json::from_value(json!({"local_key":"fix","title":"Add fix","kind":"implement","role":"builder","required":true,"parent_key":null,"depends_on_keys":[],"objective_text":"Create fix.txt","requirement_ids":[ctx["requirements"][0]["id"]],"input_artifact_ids":[],"allowed_paths":["fix.txt"],"expected_outputs":["patch"],"verification_ids":[],"specialty":null,"binding_id":null,"replacement_of":null})).unwrap();
            return Ok(scripted(script(ProviderResult::Plan {
                based_on_plan_revision: 1,
                tasks: vec![spec],
                retire_task_ids: vec![],
                rationale_text: "Add the file the verification expects.".into(),
            })));
        }
        normal(run)
    });
    let mut actor = rig.actor(repairing);
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    actor.shutdown();
    let snapshot = rig.snapshot();
    let mut checks: Vec<_> = snapshot
        .tasks
        .iter()
        .filter(|t| t.kind == TaskKind::Verify)
        .map(|t| (t.ordinal, t.state))
        .collect();
    checks.sort_by_key(|(ordinal, _)| *ordinal);
    assert_eq!(
        checks.iter().map(|(_, state)| *state).collect::<Vec<_>>(),
        [TaskState::Superseded, TaskState::Succeeded]
    );
    assert_eq!(
        snapshot.verifications.len(),
        2,
        "the failed run stays as history"
    );
    let current: Vec<_> = snapshot
        .verifications
        .iter()
        .filter(|v| Some(&v.candidate_id) == snapshot.mission.candidate_id.as_ref())
        .map(|v| v.id.clone())
        .collect();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.accept",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":snapshot.mission.revision,"candidate_id":snapshot.mission.candidate_id,"acknowledged_verification_ids":current,"human_requirement_ids":[]}),
    );
    assert_eq!(rig.snapshot().mission.state, MissionState::Completed);
}

#[test]
#[cfg(unix)]
fn pause_during_verification_preserves_the_new_revision_and_waits_for_completion() {
    let rig = Rig::new(
        true,
        &[
            "-c",
            "alias.delayed=!sleep 0.3; git ls-files --error-unmatch api.txt ui.txt",
            "delayed",
        ],
    );
    let mut actor = rig.actor(factory(Arc::new(Mutex::new(vec![]))));
    rig.tick_until(&mut actor, |s| {
        s.runs
            .iter()
            .any(|r| r.binding_snapshot.is_none() && r.state == RunState::Running)
    });
    let snapshot = rig.snapshot();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.control",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":snapshot.mission.revision,"action":"pause"}),
    );
    rig.tick_until(&mut actor, |s| s.mission.state == MissionState::Paused);
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.verifications.len(), 1);
    assert_eq!(snapshot.verifications[0].status, VerificationStatus::Passed);
    assert_eq!(actor.live_count(), 0);
    rpc(
        &rig.service,
        &rig.conn,
        "mission.control",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":snapshot.mission.revision,"action":"resume"}),
    );
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
}

#[test]
fn decision_answer_applies_a_manual_plan_atomically_and_replays_the_response() {
    let rig = Rig::new(false, &["ls-files", "--error-unmatch", "api.txt", "ui.txt"]);
    let mut actor = rig.actor(factory(Arc::new(Mutex::new(vec![]))));
    rig.tick_until(&mut actor, |s| !s.decisions.is_empty());
    let snapshot = rig.snapshot();
    let params = json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":snapshot.mission.revision,"decision_id":snapshot.decisions[0].id,"option_id":"apply","answer_ref":null});
    let first = rpc(
        &rig.service,
        &rig.conn,
        "mission.decision.answer",
        params.clone(),
    );
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.mission.plan_revision, 1);
    assert_eq!(snapshot.mission.open_decision_count, 0);
    assert_eq!(snapshot.decisions[0].state, DecisionState::Answered);
    assert_eq!(snapshot.tasks.len(), 3);
    assert_eq!(
        rpc(&rig.service, &rig.conn, "mission.decision.answer", params),
        first
    );
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
}

/// Waiting for the user's approval is not run time: a slow answer must
/// still reach the provider instead of the run being killed as over time.
#[test]
fn time_spent_waiting_for_an_approval_answer_is_not_run_time() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let before = rig.snapshot();
    let mut policy = before.mission.policy.clone();
    policy.run_time_limit_ms = term_contracts::ids::U64String::new(2_000).unwrap();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.policy.update",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":before.mission.revision,"policy":policy,"role_bindings":before.mission.role_bindings}),
    );
    let factory: AdapterFactory = Arc::new(|_| {
        Ok(scripted(FakeScript {
            steps: vec![
                FakeStep::Started {
                    session_id: Some("slow-answer".into()),
                    turn_id: None,
                },
                FakeStep::Approval {
                    request_id: "request-slow".into(),
                    question: "Read the permitted file?".into(),
                },
                FakeStep::Result {
                    value: ProviderResult::Blocked {
                        code: "fixture_finished".into(),
                        report_text: "Approval received.".into(),
                    },
                },
            ],
            ..Default::default()
        }))
    });
    let mut actor = rig.actor(factory);
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().any(|r| r.state == RunState::AwaitingInput)
    });
    // The user reads for longer than the whole run limit.
    let until = Instant::now() + Duration::from_millis(3_000);
    while Instant::now() < until {
        actor.tick().unwrap();
        std::thread::sleep(Duration::from_millis(50));
    }
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.runs[0].state, RunState::AwaitingInput);
    rpc(
        &rig.service,
        &rig.conn,
        "mission.decision.answer",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":snapshot.mission.revision,"decision_id":snapshot.decisions[0].id,"option_id":"accept","answer_ref":null}),
    );
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().all(|r| r.state == RunState::Succeeded)
    });
    actor.shutdown();
}

#[test]
fn approval_answer_is_delivered_to_the_exact_live_provider_request() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let factory: AdapterFactory = Arc::new(|_| {
        Ok(scripted(FakeScript {
            steps: vec![
                FakeStep::Started {
                    session_id: Some("approval-test".into()),
                    turn_id: None,
                },
                FakeStep::Approval {
                    request_id: "request-7".into(),
                    question: "Read the permitted file?".into(),
                },
                FakeStep::Result {
                    value: ProviderResult::Blocked {
                        code: "fixture_finished".into(),
                        report_text: "Approval received.".into(),
                    },
                },
            ],
            ..Default::default()
        }))
    });
    let mut actor = rig.actor(factory);
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().any(|r| r.state == RunState::AwaitingInput)
    });
    let snapshot = rig.snapshot();
    let progress = rpc(
        &rig.service,
        &rig.conn,
        "mission.progress",
        json!({"mission_ids": [rig.id]}),
    );
    let row = &progress["items"][0];
    assert_eq!(row["awaiting_input"], 1);
    assert_eq!(row["running"], 0);
    assert!(row["current_task"].is_null());
    assert_eq!(row["running_binding_ids"], json!([]));
    let params = json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":snapshot.mission.revision,"decision_id":snapshot.decisions[0].id,"option_id":"accept","answer_ref":null});
    let first = rpc(
        &rig.service,
        &rig.conn,
        "mission.decision.answer",
        params.clone(),
    );
    assert_eq!(
        rpc(&rig.service, &rig.conn, "mission.decision.answer", params),
        first
    );
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().all(|r| r.state == RunState::Succeeded)
    });
    actor.tick().unwrap();
    let settled = rig.snapshot();
    assert_eq!(
        settled
            .decisions
            .iter()
            .find(|d| d.kind == DecisionKind::Approval)
            .unwrap()
            .state,
        DecisionState::Answered
    );
    // The final `blocked` result asks how to continue instead of stalling.
    let open: Vec<_> = settled
        .decisions
        .iter()
        .filter(|d| d.state == DecisionState::Open)
        .collect();
    assert_eq!(settled.mission.open_decision_count as usize, open.len());
    assert!(open.iter().all(|d| d.kind == DecisionKind::Recovery
        && d.requesting_run_id.as_ref() == Some(&settled.runs[0].id)));
    assert!(rig.storage.mission_outbox().unwrap().is_empty());
    let snapshot = rig.storage.mission_snapshot(&rig.id).unwrap().unwrap();
    assert!(snapshot.entities.iter().any(|e|matches!(e,Entity::Message(m) if m.delivery==MessageDelivery::Delivered && m.run_id.is_some())));
}

#[test]
fn recovery_fences_sent_and_acknowledged_runs_without_resending() {
    use iyagi_termd_lib::agent_runtime::AdapterEvent;
    use term_storage::mission::types::OutboxState;
    for acknowledged in [false, true] {
        let rig = Rig::new(true, &["status", "--short"]);
        rig.service.dispatch_tick().unwrap();
        let intent = rig
            .storage
            .mission_outbox()
            .unwrap()
            .into_iter()
            .next()
            .unwrap();
        // Rows still owed a pass keep the idle actor ticking.
        assert_eq!(intent.state, OutboxState::Prepared);
        assert!(!outbox_settled(&rig.storage.mission_outbox().unwrap()));
        let prepared = rig
            .service
            .prepare_run(&intent, &rig.dir.path().join("missions"))
            .unwrap()
            .unwrap();
        let sending = rig.storage.mission_outbox().unwrap();
        assert_eq!(sending[0].state, OutboxState::Sending);
        assert!(!outbox_settled(&sending));
        let started = AdapterEvent::Started {
            run_id: prepared.start.run_id.clone(),
            fencing_token: prepared.start.fencing_token,
            provider_session_id: Some("prior-session".into()),
            provider_turn_id: Some("prior-turn".into()),
        };
        if acknowledged {
            rig.service
                .apply_adapter_event(&rig.id, &started, Some(&prepared.workspace))
                .unwrap();
        }
        assert_eq!(rig.service.recover_on_startup().unwrap().inspect, 1);
        let snapshot = rig.snapshot();
        let recovered = &snapshot.runs[0];
        assert_eq!(recovered.state, RunState::Unknown);
        assert!(recovered.fencing_token.get() > prepared.start.fencing_token);
        assert_eq!(
            snapshot.tasks[0].active_run_id.as_ref(),
            Some(&recovered.id)
        );
        assert_eq!(
            snapshot
                .decisions
                .iter()
                .filter(|d| d.kind == DecisionKind::Recovery && d.state == DecisionState::Open)
                .count(),
            1
        );
        let revision = snapshot.mission.revision;
        rig.service.recover_on_startup().unwrap();
        assert_eq!(
            rig.snapshot().mission.revision,
            revision,
            "recovery scan is idempotent"
        );
        rig.service
            .apply_adapter_event(&rig.id, &started, Some(&prepared.workspace))
            .unwrap();
        assert_eq!(
            rig.snapshot().mission.revision,
            revision,
            "prior actor callback is fenced"
        );
        let mut actor = rig.actor(Arc::new(|_| panic!("unknown run must never be resent")));
        actor.tick().unwrap();
        assert_eq!(rig.snapshot().runs.len(), 1);
        if !acknowledged {
            let pending = rig.storage.mission_outbox().unwrap();
            assert_eq!(pending[0].state, OutboxState::Unknown);
            assert!(
                outbox_settled(&pending),
                "a send parked by recovery stays unknown for good and must not disable the backoff"
            );
        }
    }
}

#[test]
fn unsent_answer_is_closed_once_its_run_ended_or_a_restart_fenced_it() {
    use iyagi_termd_lib::agent_runtime::AdapterEvent;
    use term_storage::mission::types::{OutboxOperation, OutboxState};
    for restart in [false, true] {
        let rig = Rig::new(true, &["status", "--short"]);
        rig.service.dispatch_tick().unwrap();
        let intent = rig
            .storage
            .mission_outbox()
            .unwrap()
            .into_iter()
            .next()
            .unwrap();
        let prepared = rig
            .service
            .prepare_run(&intent, &rig.dir.path().join("missions"))
            .unwrap()
            .unwrap();
        let (run_id, token) = (prepared.start.run_id.clone(), prepared.start.fencing_token);
        for event in [
            AdapterEvent::Started {
                run_id: run_id.clone(),
                fencing_token: token,
                provider_session_id: None,
                provider_turn_id: None,
            },
            AdapterEvent::ApprovalRequested {
                run_id: run_id.clone(),
                fencing_token: token,
                provider_request_id: "request-before-exit".into(),
                question: "Run the tests?".into(),
            },
        ] {
            rig.service
                .apply_adapter_event(&rig.id, &event, Some(&prepared.workspace))
                .unwrap();
        }
        let snapshot = rig.snapshot();
        rpc(
            &rig.service,
            &rig.conn,
            "mission.decision.answer",
            json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":snapshot.mission.revision,"decision_id":snapshot.decisions[0].id,"option_id":"accept","answer_ref":null}),
        );
        let answer = |rig: &Rig| {
            rig.storage
                .mission_outbox()
                .unwrap()
                .into_iter()
                .find(|i| i.operation == OutboxOperation::Answer)
        };
        assert_eq!(answer(&rig).unwrap().state, OutboxState::Prepared);
        // The provider turn is gone before the actor claims the answer.
        if restart {
            rig.service.recover_on_startup().unwrap();
        } else {
            rig.service
                .apply_adapter_event(
                    &rig.id,
                    &AdapterEvent::Failed {
                        run_id: run_id.clone(),
                        fencing_token: token,
                        code: term_contracts::mission::MissionErrorCode::ModelUnavailable,
                        message: "provider exited".into(),
                    },
                    Some(&prepared.workspace),
                )
                .unwrap();
        }
        assert_eq!(
            answer(&rig).unwrap().state,
            OutboxState::Prepared,
            "run end and recovery leave an unsent answer alone"
        );
        let mut actor = rig.actor(Arc::new(|_| panic!("a closed answer is never sent")));
        actor.tick().unwrap();
        assert!(
            answer(&rig).is_none(),
            "an undeliverable answer stays pending (restart: {restart})"
        );
        // The UI badges exactly this: the System message the answered decision points at.
        let stored = rig.storage.mission_snapshot(&rig.id).unwrap().unwrap();
        let answered = stored.entities.iter().find_map(|e| match e {
            Entity::Decision(d) if d.state == DecisionState::Answered => {
                d.answer_message_id.clone()
            }
            _ => None,
        });
        assert!(stored
            .entities
            .iter()
            .any(|e| matches!(e, Entity::Message(m)
            if Some(&m.id) == answered.as_ref()
                && m.role == MessageRole::System
                && m.delivery == MessageDelivery::Rejected)));
    }
}

#[cfg(all(unix, target_os = "macos"))]
#[test]
fn shutdown_during_git_preparation_does_not_claim_or_duplicate_the_run() {
    use git_barrier::{quote, register};
    let rig = Rig::new(true, &["status", "--short"]);
    let root = rig.dir.path().join("missions");
    let marker = rig.dir.path().join("workspace-ready");
    let release = rig.dir.path().join("allow-return");
    let (stop, shutdown) = tokio::sync::watch::channel(false);
    let service = MissionService::new(
        rig.storage.clone(),
        ArtifactStore::new(rig.storage.clone(), root.clone()),
    )
    .with_shutdown(shutdown);
    register(&format!(
        r#"matches() {{
  case " $* " in *" worktree add --detach "*"{}"/workspaces/*) return 0 ;; *) return 1 ;; esac
}}
hold() {{
  printf x > {}
  count=0
  while [ ! -f {} ]; do
    count=$((count + 1))
    [ "$count" -lt 300 ] || return 1
    sleep 0.05
  done
  return "$1"
}}
"#,
        rig.id,
        quote(&marker),
        quote(&release),
    ));
    assert_eq!(service.dispatch_tick().unwrap(), 1);
    let intent = rig
        .storage
        .mission_outbox()
        .unwrap()
        .into_iter()
        .next()
        .unwrap();
    std::thread::scope(|scope| {
        let pending = scope.spawn(|| service.prepare_run(&intent, &root));
        let deadline = Instant::now() + Duration::from_secs(15);
        while !marker.exists() && !pending.is_finished() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        stop.send(true).unwrap();
        std::fs::write(&release, b"go").unwrap();
        assert!(marker.exists());
        assert!(pending.join().unwrap().unwrap().is_none());
    });
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.runs[0].dispatch_state, RunDispatchState::Unsent);
    assert_eq!(rig.service.recover_on_startup().unwrap().dispatch, 1);
    let prepared = rig.service.prepare_run(&intent, &root).unwrap().unwrap();
    assert_eq!(prepared.start.run_id, snapshot.runs[0].id);
    assert_eq!(rig.snapshot().workspaces.len(), 1);
}

#[test]
fn shutdown_leaves_prepared_work_unsent_and_respects_the_restart_policy() {
    for allowed in [false, true] {
        let rig = Rig::with_recovery_policy(true, &["status", "--short"], allowed);
        let root = rig.dir.path().join("missions");
        let (stop, shutdown) = tokio::sync::watch::channel(false);
        let service = MissionService::new(
            rig.storage.clone(),
            ArtifactStore::new(rig.storage.clone(), root.clone()),
        )
        .with_shutdown(shutdown);
        assert_eq!(service.dispatch_tick().unwrap(), 1);
        let intent = rig
            .storage
            .mission_outbox()
            .unwrap()
            .into_iter()
            .next()
            .unwrap();
        stop.send(true).unwrap();
        assert!(service.prepare_run(&intent, &root).unwrap().is_none());
        assert_eq!(service.dispatch_tick().unwrap(), 0);
        let snapshot = rig.snapshot();
        let run = &snapshot.runs[0];
        assert_eq!(run.state, RunState::Prepared);
        assert_eq!(run.dispatch_state, RunDispatchState::Unsent);
        assert!(run.started_at.is_none());
        assert!(snapshot.workspaces.is_empty());
        let report = rig.service.recover_on_startup().unwrap();
        assert_eq!(report.inspect, 0);
        assert_eq!(
            (report.dispatch, report.held),
            if allowed { (1, 0) } else { (0, 1) }
        );
        assert_eq!(rig.snapshot().runs[0].id, run.id);
    }
}

#[test]
fn shutdown_after_claim_preserves_proof_that_no_provider_request_was_sent() {
    for allowed in [false, true] {
        let rig = Rig::with_recovery_policy(true, &["status", "--short"], allowed);
        let root = rig.dir.path().join("missions");
        let (stop, shutdown) = tokio::sync::watch::channel(false);
        let service = MissionService::new(
            rig.storage.clone(),
            ArtifactStore::new(rig.storage.clone(), root.clone()),
        )
        .with_shutdown(shutdown);
        let make = factory(Arc::new(Mutex::new(vec![])));
        let mut actor = MissionActor::new(
            Arc::new(service),
            root,
            Arc::new(move |run| {
                stop.send(true).unwrap();
                make(run)
            }),
        );
        actor.tick().unwrap();
        actor.shutdown();
        let snapshot = rig.snapshot();
        let run = &snapshot.runs[0];
        assert_eq!(run.state, RunState::Failed);
        assert!(matches!(
            &run.retry_evidence,
            Some(RetryEvidence::RequestNotSubmitted { .. })
        ));
        assert!(run.exec_id.is_none());
        assert_eq!(
            term_core::mission::retry::retry_deadline(run).is_some(),
            allowed
        );
        assert_eq!(rig.service.recover_on_startup().unwrap().inspect, 0);
    }
}

#[test]
fn shutdown_publishes_a_pending_plan_without_starting_its_writers() {
    let rig = Rig::new(true, &["status", "--short"]);
    let seen = Arc::new(Mutex::new(vec![]));
    let make = factory(seen.clone());
    let adapter = Arc::new(Mutex::new(None));
    let saved = adapter.clone();
    let mut actor = rig.actor(Arc::new(move |run| {
        let fake = make(run)?;
        *saved.lock().unwrap() = Some(fake.clone());
        Ok(fake)
    }));
    let db = rusqlite::Connection::open(rig.dir.path().join("state.db")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER hold_plan BEFORE UPDATE ON orch_runs
         WHEN NEW.state = 'succeeded'
         BEGIN SELECT RAISE(ABORT, 'plan commit outage'); END;",
    )
    .unwrap();
    // The terminal result has been read once the fake adapter is closed.
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().any(|r| {
            r.state == RunState::Running
                && adapter.lock().unwrap().as_ref().is_some_and(|fake| {
                    matches!(
                        fake.inspect(&r.id),
                        iyagi_termd_lib::agent_runtime::RunProbe::Absent
                    )
                })
        })
    });
    db.execute_batch("DROP TRIGGER hold_plan;").unwrap();
    actor.shutdown();
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.runs.len(), 1);
    assert_eq!(snapshot.runs[0].state, RunState::Succeeded);
    assert_eq!(snapshot.mission.plan_revision, 1);
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[test]
fn shutdown_saves_a_completion_that_was_waiting_for_the_next_actor_pass() {
    let rig = Rig::new(true, &["status", "--short"]);
    let mut actor = rig.actor(Arc::new(|_| Err(std::io::Error::other("adapter missing"))));
    actor.tick().unwrap();
    actor.shutdown();
    let snapshot = rig.snapshot();
    let run = &snapshot.runs[0];
    assert_eq!(run.state, RunState::Failed);
    assert_eq!(
        run.failure_code,
        Some(term_contracts::mission::MissionErrorCode::CapabilityUnsupported)
    );
    assert_eq!(rig.service.recover_on_startup().unwrap().inspect, 0);
}

#[test]
fn explicit_unsent_recovery_authorization_survives_another_restart() {
    let rig = Rig::with_recovery_policy(true, &["status", "--short"], false);
    rig.service.dispatch_tick().unwrap();
    let original_run = rig.snapshot().runs[0].id.clone();
    assert_eq!(rig.service.recover_on_startup().unwrap().held, 1);
    let snapshot = rig.snapshot();
    assert_eq!(
        snapshot.tasks[0].blocked_code.as_deref(),
        Some("recovery_held")
    );
    let decision = snapshot
        .decisions
        .iter()
        .find(|d| d.kind == DecisionKind::Recovery)
        .unwrap();
    let mut held_actor = rig.actor(Arc::new(|_| panic!("unsent policy requires a decision")));
    held_actor.tick().unwrap();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.decision.answer",
        json!({"request_id":Id::generate(),"mission_id":rig.id,
        "expected_revision":snapshot.mission.revision,"decision_id":decision.id,"option_id":"resume_unsent","answer_ref":null}),
    );
    let answered_revision = rig.snapshot().mission.revision;
    assert_eq!(rig.service.recover_on_startup().unwrap().dispatch, 1);
    assert_eq!(
        rig.snapshot().mission.revision,
        answered_revision,
        "do not ask twice for the same authorization"
    );
    let seen = Arc::new(Mutex::new(vec![]));
    let mut actor = rig.actor(factory(seen.clone()));
    actor.tick().unwrap();
    assert_eq!(seen.lock().unwrap().len(), 1);
    assert_eq!(
        rig.snapshot().runs[0].id,
        original_run,
        "resume the same intent without incrementing attempt"
    );
    actor.shutdown();
}

#[test]
fn pause_and_cancel_before_send_never_launch_a_provider() {
    let rig = Rig::new(true, &["status", "--short"]);
    rig.service.dispatch_tick().unwrap();
    let run_id = rig.snapshot().runs[0].id.clone();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.control",
        json!({"request_id":Id::generate(),"mission_id":rig.id,
        "expected_revision":rig.snapshot().mission.revision,"action":"pause"}),
    );
    assert_eq!(rig.snapshot().mission.state, MissionState::Paused);
    let mut actor = rig.actor(Arc::new(|_| panic!("pause/cancel forbids sending")));
    actor.tick().unwrap();
    assert_eq!(rig.snapshot().runs[0].state, RunState::Prepared);
    assert_eq!(rig.snapshot().runs[0].id, run_id);
    rpc(
        &rig.service,
        &rig.conn,
        "mission.control",
        json!({"request_id":Id::generate(),"mission_id":rig.id,
        "expected_revision":rig.snapshot().mission.revision,"action":"cancel"}),
    );
    actor.tick().unwrap();
    assert_eq!(rig.snapshot().mission.state, MissionState::Cancelled);
    assert_eq!(rig.snapshot().runs[0].state, RunState::Cancelled);
    assert!(rig.snapshot().tasks[0].active_run_id.is_none());
    assert!(
        rig.storage.mission_outbox().unwrap().is_empty(),
        "no abandoned prepared intents"
    );
}

#[test]
fn dependent_writers_receive_transitive_patches_from_multiple_branches() {
    let rig = Rig::new(
        true,
        &[
            "ls-files",
            "--error-unmatch",
            "api.txt",
            "ui.txt",
            "summary.txt",
        ],
    );
    let seen = Arc::new(Mutex::new(vec![]));
    let normal = factory(seen);
    let provider: AdapterFactory = Arc::new(move |run| {
        let ctx = context(run);
        if ctx["task_kind"] == "plan" {
            let specs = [
                ("api", "api.txt", vec![]),
                ("ui", "ui.txt", vec![]),
                ("refine", "api.txt", vec!["api"]),
                ("combine", "summary.txt", vec!["ui", "refine"]),
            ];
            let tasks = specs.into_iter().map(|(key,path,deps)| serde_json::from_value(json!({"local_key":key,"title":key,
                "kind":"implement","role":"builder","required":true,"parent_key":null,"depends_on_keys":deps,
                "objective_text":key,"requirement_ids":[ctx["requirements"][0]["id"]],"input_artifact_ids":[],
                "allowed_paths":[path],"expected_outputs":["patch"],"verification_ids":[],"specialty":null,"binding_id":null,"replacement_of":null})).unwrap()).collect();
            return Ok(scripted(script(ProviderResult::Plan {
                based_on_plan_revision: 0,
                tasks,
                retire_task_ids: vec![],
                rationale_text: "A dependent writer needs both branches of the DAG.".into(),
            })));
        }
        if ctx["objective"] == "refine" || ctx["objective"] == "combine" {
            let path = run.workspace.as_ref().unwrap();
            let api = std::fs::read_to_string(path.join("api.txt"))
                .expect("dependency file in actual workspace");
            if ctx["objective"] == "refine" {
                assert_eq!(api, "api.txt works\n");
                std::fs::write(path.join("api.txt"), "refined API\n").unwrap();
            } else {
                assert_eq!(api, "refined API\n", "transitive patch order");
                assert!(path.join("ui.txt").is_file(), "second branch also applied");
                std::fs::write(
                    path.join("summary.txt"),
                    "Both dependency branches are present.\n",
                )
                .unwrap();
            }
            return Ok(scripted(script(ProviderResult::Patch {
                report_text: "Applied dependent work.".into(),
                verification_claims: vec![],
            })));
        }
        normal(run)
    });
    let mut actor = rig.actor(provider);
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let snapshot = rig.snapshot();
    assert_eq!(
        snapshot
            .tasks
            .iter()
            .filter(|t| t.kind == TaskKind::Implement && t.state == TaskState::Succeeded)
            .count(),
        4
    );
    assert!(snapshot
        .verifications
        .iter()
        .all(|v| v.status == VerificationStatus::Passed));
    let candidate = snapshot
        .candidates
        .iter()
        .find(|c| Some(&c.id) == snapshot.mission.candidate_id.as_ref())
        .unwrap();
    assert_eq!(
        git(
            rig.repo.path(),
            &["show", &format!("{}:api.txt", candidate.commit_oid)]
        ),
        "refined API"
    );
    assert_eq!(git(rig.repo.path(), &["rev-parse", "HEAD"]), rig.base);
    assert!(git(rig.repo.path(), &["status", "--porcelain"]).is_empty());
}

#[test]
fn observed_model_survives_reopen_and_ignores_stale_or_terminal_events() {
    use iyagi_termd_lib::agent_runtime::AdapterEvent;
    let rig = Rig::new(true, &["status", "--short"]);
    rig.service.dispatch_tick().unwrap();
    let intent = rig
        .storage
        .mission_outbox()
        .unwrap()
        .into_iter()
        .next()
        .unwrap();
    let prepared = rig
        .service
        .prepare_run(&intent, &rig.dir.path().join("missions"))
        .unwrap()
        .unwrap();
    let run_id = prepared.start.run_id;
    let token = prepared.start.fencing_token;
    let event = |token, model: &str| AdapterEvent::ModelObserved {
        run_id: run_id.clone(),
        fencing_token: token,
        model: model.into(),
    };
    let revision = rig.snapshot().mission.revision;
    assert!(!rig
        .service
        .apply_adapter_event(&rig.id, &event(token + 1, "stale"), None)
        .unwrap());
    assert_eq!(rig.snapshot().mission.revision, revision);
    // The return value denotes a terminal event, not whether a write occurred.
    assert!(!rig
        .service
        .apply_adapter_event(&rig.id, &event(token, "confirmed-model"), None)
        .unwrap());
    let reopened = Storage::open(rig.dir.path().join("state.db")).unwrap();
    let snapshot = workflow::load_entities(&reopened, &rig.id).unwrap();
    let run = snapshot.runs.iter().find(|run| run.id == run_id).unwrap();
    assert_eq!(run.observed_model.as_deref(), Some("confirmed-model"));
    assert_eq!(run.requested_model.as_deref(), Some("fake-model"));
    assert!(rig
        .service
        .apply_adapter_event(
            &rig.id,
            &AdapterEvent::Failed {
                run_id: run_id.clone(),
                fencing_token: token,
                code: term_contracts::mission::MissionErrorCode::ModelUnavailable,
                message: "test ended".into(),
            },
            Some(&prepared.workspace)
        )
        .unwrap());
    let revision = rig.snapshot().mission.revision;
    assert!(!rig
        .service
        .apply_adapter_event(&rig.id, &event(token, "late"), None)
        .unwrap());
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.mission.revision, revision);
    assert_eq!(
        snapshot
            .runs
            .iter()
            .find(|run| run.id == run_id)
            .unwrap()
            .observed_model
            .as_deref(),
        Some("confirmed-model")
    );
}

#[test]
fn durable_activity_is_bounded_paginated_and_fenced_without_per_delta_revisions() {
    use iyagi_termd_lib::agent_runtime::AdapterEvent;
    let rig = Rig::new(true, &["status", "--short"]);
    rig.service.dispatch_tick().unwrap();
    let intent = rig
        .storage
        .mission_outbox()
        .unwrap()
        .into_iter()
        .next()
        .unwrap();
    let prepared = rig
        .service
        .prepare_run(&intent, &rig.dir.path().join("missions"))
        .unwrap()
        .unwrap();
    let revision = rig.snapshot().mission.revision.get();
    let id = prepared.start.run_id.clone();
    let token = prepared.start.fencing_token;
    for _ in 0..50 {
        rig.service
            .apply_adapter_event(
                &rig.id,
                &AdapterEvent::Activity {
                    run_id: id.clone(),
                    fencing_token: token,
                    chunk: "\u{1b}[31mactivity\u{1b}[0m\n".into(),
                },
                Some(&prepared.workspace),
            )
            .unwrap();
    }
    assert!(
        rig.snapshot().mission.revision.get() - revision < 5,
        "text does not change mission revision for each delta"
    );
    let first = rpc(
        &rig.service,
        &rig.conn,
        "mission.activity",
        json!({"mission_id":rig.id,"run_id":id,"after_offset":"0","max_bytes":16}),
    );
    assert_eq!(first["next_offset"], "16");
    assert_eq!(first["complete"], false);
    let body = rpc(
        &rig.service,
        &rig.conn,
        "artifact.read",
        json!({"artifact_id":first["body_ref"]["id"],"offset":"0","max_bytes":4096}),
    );
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(body["data_b64"].as_str().unwrap())
            .unwrap(),
        b"activity\nactivit"
    );
    let long = "\u{ac00}".repeat(400000);
    rig.service
        .apply_adapter_event(
            &rig.id,
            &AdapterEvent::Activity {
                run_id: id.clone(),
                fencing_token: token,
                chunk: long,
            },
            Some(&prepared.workspace),
        )
        .unwrap();
    let reopened = MissionService::new(
        rig.storage.clone(),
        ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions")),
    );
    let mut offset = "0".to_string();
    let mut total = 0;
    loop {
        let page = rpc(
            &reopened,
            &rig.conn,
            "mission.activity",
            json!({"mission_id":rig.id,"run_id":id,"after_offset":offset,"max_bytes":65536}),
        );
        let next = page["next_offset"].as_str().unwrap().to_string();
        if page["body_ref"].is_null() {
            assert_eq!(next, offset);
            break;
        }
        total += page["body_ref"]["bytes"]
            .as_str()
            .unwrap()
            .parse::<usize>()
            .unwrap();
        offset = next;
    }
    assert!((1024 * 1024 - 4..=1024 * 1024).contains(&total));
    let end = offset.clone();
    rig.service
        .apply_adapter_event(
            &rig.id,
            &AdapterEvent::Failed {
                run_id: id.clone(),
                fencing_token: token,
                code: term_contracts::mission::MissionErrorCode::ProviderUnavailable,
                message: "closed for test".into(),
            },
            Some(&prepared.workspace),
        )
        .unwrap();
    assert!(!rig
        .service
        .apply_adapter_event(
            &rig.id,
            &AdapterEvent::Activity {
                run_id: id.clone(),
                fencing_token: token,
                chunk: "late".into()
            },
            None
        )
        .unwrap());
    let final_page = rpc(
        &reopened,
        &rig.conn,
        "mission.activity",
        json!({"mission_id":rig.id,"run_id":id,"after_offset":end,"max_bytes":65536}),
    );
    assert_eq!(final_page["complete"], true);
    assert!(final_page["body_ref"].is_null());

    // Retention: a fresh window stays; a day-old one loses its file, keeps its
    // metadata, and the same poll publishes it again from the durable tail.
    let poll = json!({"mission_id":rig.id,"run_id":id,"after_offset":"300000","max_bytes":4096});
    let page = rpc(&reopened, &rig.conn, "mission.activity", poll.clone());
    let stale = page["body_ref"]["id"].as_str().unwrap().to_string();
    let file = |id: &str| {
        let root = rig.dir.path().join("missions/artifacts");
        root.join(&id[..2]).join(id)
    };
    // Sweep through the other service so the reader still has its cached ID.
    assert_eq!(rig.service.sweep_display_bodies().unwrap(), 0);
    assert!(file(&stale).is_file());
    let db = rusqlite::Connection::open(rig.dir.path().join("state.db")).unwrap();
    db.execute(
        "UPDATE orch_artifacts SET created_at = '2020-01-01T00:00:00.000Z'",
        [],
    )
    .unwrap();
    let evidence = || -> i64 {
        db.query_row(
            "SELECT COUNT(*) FROM orch_artifacts AS a WHERE content_state = 'available'
             AND NOT EXISTS (SELECT 1 FROM orch_uploads AS u
                             WHERE u.committed_artifact_id = a.id AND u.client_id = 'daemon.display')",
            [],
            |row| row.get(0),
        )
        .unwrap()
    };
    let kept = evidence();
    assert!(kept > 0, "the mission holds evidence artifacts too");
    assert!(rig.service.sweep_display_bodies().unwrap() > 1);
    assert!(!file(&stale).exists());
    assert_eq!(evidence(), kept, "mission evidence never expires here");
    let read = json!({"artifact_id":stale,"offset":"0","max_bytes":4096});
    let error = reopened
        .handle(&rig.conn, "artifact.read", &read)
        .err()
        .unwrap();
    assert_eq!(
        error.code,
        term_contracts::mission::MissionErrorCode::ContentExpired
    );
    assert_eq!(rig.service.sweep_display_bodies().unwrap(), 0);
    let again = rpc(&reopened, &rig.conn, "mission.activity", poll.clone());
    assert_ne!(again["body_ref"]["id"], page["body_ref"]["id"]);
    assert_eq!(again["next_offset"], page["next_offset"]);
    assert_eq!(again["body_ref"]["sha256"], page["body_ref"]["sha256"]);
    assert!(file(again["body_ref"]["id"].as_str().unwrap()).is_file());
    // A delayed read of the expired ID must not evict its replacement.
    assert!(reopened.handle(&rig.conn, "artifact.read", &read).is_err());
    let cached = rpc(&reopened, &rig.conn, "mission.activity", poll.clone());
    assert_eq!(cached["body_ref"]["id"], again["body_ref"]["id"]);

    // A broken display file must not pin retries to an unreadable window.
    let mut window = again;
    for truncate in [false, true] {
        let id = window["body_ref"]["id"].as_str().unwrap();
        if truncate {
            std::fs::write(file(id), b"x").unwrap();
        } else {
            std::fs::remove_file(file(id)).unwrap();
        }
        let read = json!({"artifact_id":id,"offset":"0","max_bytes":4096});
        assert!(reopened.handle(&rig.conn, "artifact.read", &read).is_err());
        window = rpc(&reopened, &rig.conn, "mission.activity", poll.clone());
        assert_eq!(window["next_offset"], page["next_offset"]);
        assert_eq!(window["body_ref"]["sha256"], page["body_ref"]["sha256"]);
        let body = rpc(
            &reopened,
            &rig.conn,
            "artifact.read",
            json!({"artifact_id":window["body_ref"]["id"],"offset":"0","max_bytes":4096}),
        );
        assert_eq!(body["complete"], true);
    }

    // A display-only client never calls artifact.begin. Retention must also
    // reclaim failed publications without touching the last readable window.
    let readable = file(window["body_ref"]["id"].as_str().unwrap());
    reopened.sweep_display_bodies().unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_window BEFORE INSERT ON orch_artifacts
         BEGIN SELECT RAISE(ABORT, 'display publication outage'); END;",
    )
    .unwrap();
    assert!(reopened
        .handle(&rig.conn, "mission.activity", &poll)
        .is_err());
    db.execute_batch("DROP TRIGGER reject_window").unwrap();
    let pending: String = db
        .query_row(
            "SELECT id FROM orch_uploads WHERE client_id = 'daemon.display'
             AND committed_artifact_id IS NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    reopened.sweep_display_bodies().unwrap();
    assert!(file(&pending).is_file(), "unexpired upload is recoverable");
    // Simulate the partial staging file left by an interrupted write.
    let partial = rig
        .dir
        .path()
        .join(format!("missions/artifacts/uploads/{pending}.part"));
    std::fs::write(&partial, b"partial").unwrap();
    db.execute(
        "UPDATE orch_uploads SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?1",
        [&pending],
    )
    .unwrap();
    reopened.sweep_display_bodies().unwrap();
    assert!(!file(&pending).exists());
    assert!(!partial.exists());
    assert!(readable.is_file());
    let restored = rpc(&reopened, &rig.conn, "mission.activity", poll);
    assert_eq!(restored["body_ref"]["sha256"], page["body_ref"]["sha256"]);
}

#[test]
fn policy_updates_preserve_reserved_run_snapshots_and_replay_after_cancellation() {
    let rig = Rig::new(true, &["status", "--short"]);
    rig.service.dispatch_tick().unwrap();
    let before = rig.snapshot();
    let binding_snapshot = before.runs[0].binding_snapshot.clone();
    let mut policy = before.mission.policy.clone();
    policy.run_time_limit_ms = term_contracts::ids::U64String::new(1000).unwrap();
    let reduced = json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":before.mission.revision,
        "policy":policy,"role_bindings":before.mission.role_bindings});
    let error = rig
        .service
        .handle(&rig.conn, "mission.policy.update", &reduced)
        .err()
        .expect("unsafe reduction rejected");
    assert_eq!(
        error.code,
        term_contracts::mission::MissionErrorCode::InvalidState
    );
    assert_eq!(rig.snapshot().mission.revision, before.mission.revision);
    policy = before.mission.policy.clone();
    policy.max_attempts_per_task += 1;
    let expanded = json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":before.mission.revision,
        "policy":policy,"role_bindings":before.mission.role_bindings});
    let applied = rpc(
        &rig.service,
        &rig.conn,
        "mission.policy.update",
        expanded.clone(),
    );
    assert_eq!(rig.snapshot().mission.policy.max_attempts_per_task, 4);
    assert_eq!(rig.snapshot().runs[0].binding_snapshot, binding_snapshot);
    rpc(
        &rig.service,
        &rig.conn,
        "mission.control",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":rig.snapshot().mission.revision,"action":"cancel"}),
    );
    assert_eq!(
        rpc(&rig.service, &rig.conn, "mission.policy.update", expanded),
        applied,
        "replay precedes terminal-state validation"
    );
}

#[test]
fn current_finding_dismissal_requires_owned_reason_and_is_idempotent() {
    let rig = Rig::new(true, &["ls-files", "--error-unmatch", "api.txt", "ui.txt"]);
    let normal = factory(Arc::new(Mutex::new(vec![])));
    let provider: AdapterFactory = Arc::new(move |run| {
        let ctx = context(run);
        if ctx["task_kind"] == "review" {
            return Ok(scripted(script(ProviderResult::Review {
                candidate_id: serde_json::from_value(ctx["candidate"]["id"].clone()).unwrap(),
                report_text: "One optional naming suggestion.".into(),
                findings: vec![ProviderFindingDraft {
                    severity: FindingSeverity::Minor,
                    path: Some("api.txt".into()),
                    line: Some(1),
                    evidence_text: "Consider a more specific name.".into(),
                    requirement_id: None,
                }],
            })));
        }
        normal(run)
    });
    let mut actor = rig.actor(provider);
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let snapshot = rig.snapshot();
    let store = ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions"));
    let reason = workflow::store_artifact(
        &store,
        &rig.id,
        "text/plain",
        b"The current name is required by our public API.",
    )
    .unwrap();
    let answer = json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":snapshot.mission.revision,
        "finding_id":snapshot.findings[0].id,"resolution":"dismissed","reason_ref":reason});
    let mut forged = answer.clone();
    forged["reason_ref"]["sha256"] = json!("0".repeat(64));
    assert!(rig
        .service
        .handle(&rig.conn, "mission.finding.resolve", &forged)
        .is_err());
    assert_eq!(
        rig.snapshot().findings[0].resolution,
        FindingResolution::Open
    );
    let applied = rpc(
        &rig.service,
        &rig.conn,
        "mission.finding.resolve",
        answer.clone(),
    );
    assert_eq!(
        rig.snapshot().findings[0].resolution,
        FindingResolution::Dismissed
    );
    assert_eq!(
        rig.snapshot().findings[0].resolution_ref.as_ref(),
        Some(&reason)
    );
    assert_eq!(
        rpc(&rig.service, &rig.conn, "mission.finding.resolve", answer),
        applied
    );
    assert_eq!(
        rig.snapshot().mission.candidate_id,
        snapshot.mission.candidate_id
    );
}

#[test]
fn uncertain_approval_receipt_is_persisted_unknown_without_retransmission() {
    uncertain_answer_parked();
}

/// Runs an approval whose provider receipt is lost, leaving its answer row parked as `unknown`.
fn uncertain_answer_parked() -> (Rig, MissionActor, Arc<std::sync::atomic::AtomicUsize>) {
    use iyagi_termd_lib::agent_runtime::{CancelReceipt, DeliveryReceipt, EventStream, RunProbe};
    use std::sync::atomic::{AtomicUsize, Ordering};
    struct UncertainAnswer {
        inner: Arc<dyn AgentAdapter>,
        calls: Arc<AtomicUsize>,
    }
    impl AgentAdapter for UncertainAnswer {
        fn name(&self) -> &'static str {
            "uncertain-answer-fixture"
        }
        fn start(&self, run: RunStart) -> std::io::Result<()> {
            self.inner.start(run)
        }
        fn send_message(&self, id: &Id, body: &str) -> DeliveryReceipt {
            self.inner.send_message(id, body)
        }
        fn answer(&self, id: &Id, request: &str, answer: &str) -> DeliveryReceipt {
            self.calls.fetch_add(1, Ordering::SeqCst);
            assert!(matches!(
                self.inner.answer(id, request, answer),
                DeliveryReceipt::Delivered { .. }
            ));
            DeliveryReceipt::Unknown {
                reason: "response lost after provider accepted",
            }
        }
        fn interrupt(&self, id: &Id) -> CancelReceipt {
            self.inner.interrupt(id)
        }
        fn inspect(&self, id: &Id) -> RunProbe {
            self.inner.inspect(id)
        }
        fn close(&self, id: &Id) -> CancelReceipt {
            self.inner.close(id)
        }
        fn subscribe(&self) -> EventStream {
            self.inner.subscribe()
        }
    }
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let factory: AdapterFactory = Arc::new(move |_| {
        Ok(Arc::new(UncertainAnswer {
            calls: count.clone(),
            inner: scripted(FakeScript {
                steps: vec![
                    FakeStep::Started {
                        session_id: Some("receipt-test".into()),
                        turn_id: None,
                    },
                    FakeStep::Approval {
                        request_id: "request-uncertain".into(),
                        question: "Read permitted file?".into(),
                    },
                    FakeStep::Result {
                        value: ProviderResult::Blocked {
                            code: "fixture_finished".into(),
                            report_text: "Finished after receiving approval".into(),
                        },
                    },
                ],
                ..Default::default()
            }),
        }))
    });
    let mut actor = rig.actor(factory);
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().any(|r| r.state == RunState::AwaitingInput)
    });
    let snapshot = rig.snapshot();
    let answer = json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":snapshot.mission.revision,"decision_id":snapshot.decisions[0].id,"option_id":"accept","answer_ref":null});
    let initial = rpc(
        &rig.service,
        &rig.conn,
        "mission.decision.answer",
        answer.clone(),
    );
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().all(|r| r.state == RunState::Succeeded)
    });
    for _ in 0..3 {
        actor.tick().unwrap();
    }
    assert_eq!(
        rpc(&rig.service, &rig.conn, "mission.decision.answer", answer),
        initial
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let stored = rig.storage.mission_snapshot(&rig.id).unwrap().unwrap();
    assert!(stored
        .entities
        .iter()
        .any(|e| matches!(e,Entity::Message(m)if m.delivery==MessageDelivery::Unknown)));
    assert!(rig
        .storage
        .mission_outbox()
        .unwrap()
        .iter()
        .any(
            |o| o.operation == term_storage::mission::types::OutboxOperation::Answer
                && o.state == term_storage::mission::types::OutboxState::Unknown
        ));
    (rig, actor, calls)
}

#[test]
fn idle_turns_back_off_on_an_unknown_outbox_row_but_never_on_prepared_or_sending() {
    use iyagi_termd_lib::mission::actor::IdleBackoff;
    use std::sync::atomic::Ordering;
    use term_storage::mission::types::OutboxState;
    let (rig, mut actor, calls) = uncertain_answer_parked();
    let parked = rig.storage.mission_outbox().unwrap();
    assert_eq!(parked.len(), 1);
    assert_eq!(parked[0].state, OutboxState::Unknown);
    // A fixed clock and recovery gate: only the backoff decides whether a turn runs a pass.
    let gate = (true, false, Some(0));
    let mut backoff = IdleBackoff::default();
    let mut settling = 0;
    while actor.turn(&mut backoff, gate, 0) {
        settling += 1;
        assert!(
            settling < 5,
            "only an unknown row is left, yet the loop never backed off"
        );
    }
    // That was the first skipped turn: six more, one bounded pass, then the same again.
    let ran: Vec<bool> = (0..15).map(|_| actor.turn(&mut backoff, gate, 0)).collect();
    let expected = [vec![false; 6], vec![true], vec![false; 7], vec![true]].concat();
    assert_eq!(
        ran, expected,
        "one full pass per eight turns, not a busy loop"
    );
    // Real Prepared/Sending rows come with a live run; parking this row isolates the outbox
    // rule. A fresh backoff stands in for the wake of the commit that leaves such a row.
    let park = |state| {
        rig.storage
            .set_mission_outbox_state(parked[0].id.clone(), state, parked[0].updated_at.clone())
            .unwrap()
    };
    park(OutboxState::Sending);
    let mut woken = IdleBackoff::default();
    let ran: Vec<bool> = (0..16).map(|_| actor.turn(&mut woken, gate, 0)).collect();
    assert!(
        ran.iter().all(|ran| *ran),
        "a Sending row waited behind the backoff: {ran:?}"
    );
    // A Prepared answer whose run already ended is closed unsent by the very next pass.
    park(OutboxState::Prepared);
    let mut woken = IdleBackoff::default();
    assert!(actor.turn(&mut woken, gate, 0));
    assert!(rig.storage.mission_outbox().unwrap().is_empty());
    assert_eq!(calls.load(Ordering::SeqCst), 1, "no turn resent the answer");
}

#[test]
fn queued_message_waits_for_the_next_run_without_keeping_the_idle_actor_busy() {
    use iyagi_termd_lib::mission::actor::IdleBackoff;
    use term_storage::mission::types::{OutboxOperation, OutboxState};
    let rig = Rig::new(true, &["ls-files", "--error-unmatch", "api.txt", "ui.txt"]);
    let control = |action: &str| {
        rpc(
            &rig.service,
            &rig.conn,
            "mission.control",
            json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":rig.snapshot().mission.revision,"action":action}),
        )
    };
    control("pause");
    let mut actor = rig.actor(factory(Arc::new(Mutex::new(vec![]))));
    rig.tick_until(&mut actor, |s| s.mission.state == MissionState::Paused);
    assert!(
        rig.snapshot().runs.is_empty(),
        "paused before the first run"
    );
    let body = b"Also keep a changelog.";
    let upload = rpc(
        &rig.service,
        &rig.conn,
        "artifact.begin",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"media_type":"text/plain","bytes":body.len().to_string(),"sha256":format!("{:x}", Sha256::digest(body))}),
    );
    rpc(
        &rig.service,
        &rig.conn,
        "artifact.write",
        json!({"upload_id":upload["upload_id"],"offset":"0","data_b64":base64::engine::general_purpose::STANDARD.encode(body)}),
    );
    let body_ref = rpc(
        &rig.service,
        &rig.conn,
        "artifact.commit",
        json!({"upload_id":upload["upload_id"]}),
    );
    rpc(
        &rig.service,
        &rig.conn,
        "mission.message",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":rig.snapshot().mission.revision,"target_task_id":null,"body_ref":body_ref}),
    );
    let queued = |rig: &Rig| {
        rig.storage
            .mission_outbox()
            .unwrap()
            .into_iter()
            .filter(|i| i.operation == OutboxOperation::Message)
            .collect::<Vec<_>>()
    };
    let route = queued(&rig);
    assert_eq!(route.len(), 1);
    assert_eq!(route[0].state, OutboxState::Prepared);
    assert_eq!(route[0].payload["mode"], "route");
    // Only the run-less route row may wait for a wake: a steer bound to a run still needs a pass.
    let mut steer = route[0].clone();
    steer.payload["mode"] = json!("steer");
    assert!(outbox_settled(&route) && !outbox_settled(&[steer]));
    // Nothing can take the message until the mission resumes: the loop backs off meanwhile.
    let gate = (true, false, Some(0));
    let mut backoff = IdleBackoff::default();
    let mut settling = 0;
    while actor.turn(&mut backoff, gate, 0) {
        settling += 1;
        assert!(settling < 5, "a queued message kept the idle actor busy");
    }
    let ran: Vec<bool> = (0..15).map(|_| actor.turn(&mut backoff, gate, 0)).collect();
    let expected = [vec![false; 6], vec![true], vec![false; 7], vec![true]].concat();
    assert_eq!(ran, expected, "one full pass per eight turns");
    assert_eq!(
        queued(&rig)[0].state,
        OutboxState::Prepared,
        "still waiting"
    );
    // Resuming is an RPC: it wakes the loop at once, and the message rides the next run.
    control("resume");
    assert!(actor.turn(&mut backoff, gate, 0), "the resume waited");
    let delivered = |rig: &Rig| {
        let stored = rig.storage.mission_snapshot(&rig.id).unwrap().unwrap();
        stored.entities.iter().any(|e| {
            matches!(e, Entity::Message(m)
                if m.role == MessageRole::User && m.delivery == MessageDelivery::Delivered)
        })
    };
    rig.tick_until(&mut actor, |_| delivered(&rig));
}

#[test]
fn one_review_cannot_advance_past_another_required_dependent_review() {
    let rig = Rig::new(true, &["ls-files", "--error-unmatch", "api.txt", "ui.txt"]);
    let seen = Arc::new(Mutex::new(vec![]));
    let base = factory(seen.clone());
    let factory: AdapterFactory = Arc::new(move |run| {
        let ctx = context(run);
        if ctx["task_kind"] != "plan" {
            return base(run);
        }
        let mut tasks = vec![];
        for key in ["api", "ui", "review_one", "review_two"] {
            let review = key.starts_with("review");
            let deps = match key {
                "review_one" => vec!["api", "ui"],
                "review_two" => vec!["review_one"],
                _ => vec![],
            };
            tasks.push(serde_json::from_value(json!({"local_key":key,"title":key,"kind":if review{"review"}else{"implement"},"role":if review{"reviewer"}else{"builder"},"required":true,"parent_key":null,"depends_on_keys":deps,"objective_text":key,"requirement_ids":[ctx["requirements"][0]["id"]],"input_artifact_ids":[],"allowed_paths":if review{vec![]}else{vec![format!("{key}.txt")]},"expected_outputs":[if review{"review"}else{"patch"}],"verification_ids":[],"specialty":null,"binding_id":null,"replacement_of":null})).unwrap());
        }
        Ok(scripted(script(ProviderResult::Plan {
            based_on_plan_revision: ctx["plan_revision"].as_u64().unwrap() as u32,
            tasks,
            retire_task_ids: vec![],
            rationale_text: "Both required reviews must complete in dependency order".into(),
        })))
    });
    let mut actor = rig.actor(factory);
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    let snapshot = rig.snapshot();
    let reviews: Vec<_> = snapshot
        .tasks
        .iter()
        .filter(|t| t.kind == TaskKind::Review)
        .collect();
    assert_eq!(reviews.len(), 2);
    assert!(reviews.iter().all(|t| t.state == TaskState::Succeeded));
    assert_eq!(
        seen.lock()
            .unwrap()
            .iter()
            .filter(|(kind, _)| kind == "review")
            .count(),
        2
    );
    assert_eq!(actor.live_count(), 0);
}

fn prepared_exec(rig: &Rig) -> (ExecRecord, Vec<u8>) {
    assert_eq!(rig.service.dispatch_tick().unwrap(), 1);
    let intent = rig
        .storage
        .mission_outbox()
        .unwrap()
        .into_iter()
        .find(|o| o.mission_id == rig.id)
        .unwrap();
    let prepared = rig
        .service
        .prepare_run(&intent, &rig.dir.path().join("missions"))
        .unwrap()
        .unwrap();
    fixture_exec(&prepared.start)
}

fn fixture_exec(start: &RunStart) -> (ExecRecord, Vec<u8>) {
    let body = serde_json::to_vec(&json!({"program":start.binding.program,"argv":["--fixture"],"cwd":start.workspace,"env_keys":["PRIVATE_TOKEN"]})).unwrap();
    let record = ExecRecord {
        id: Id::generate(),
        mission_id: start.mission_id.clone(),
        run_id: start.run_id.clone(),
        state: ExecState::Prepared,
        identity: None,
        group_kind: None,
        group_reference: None,
        group_identity: None,
        resource_policy: start.binding.resource_policy.clone(),
        launch_manifest_ref: ArtifactRef {
            id: Id::generate(),
            sha256: format!("{:x}", Sha256::digest(&body)),
            bytes: term_contracts::ids::U64String::new(body.len() as u64).unwrap(),
            media_type: "application/json".into(),
        },
        owner_daemon_id: start.owner_daemon_id.clone(),
        started_at: None,
        ended_at: None,
        exit_code: None,
    };
    (record, body)
}
fn observed_spawn(mut record: ExecRecord) -> ExecRecord {
    record.state = ExecState::Spawned;
    record.identity =
        Some(term_platform::current_process_identity().expect("test process identity"));
    record.group_kind = Some(ExecGroupKind::ObservedTree);
    record.group_reference = Some(format!("owned-test-group:{}", record.id));
    record.started_at = Some(term_storage::time::now_iso8601());
    record
}
#[test]
fn exec_store_preparation_links_run_and_real_manifest_atomically_and_replays() {
    let rig = Rig::new(false, &["status", "--porcelain"]);
    let (mut record, body) = prepared_exec(&rig);
    let store = rig.service.exec_persistence();
    let reference = store.prepare(record.clone(), &body).unwrap();
    assert_ne!(reference.id, record.launch_manifest_ref.id);
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.execs.len(), 1);
    assert_eq!(snapshot.runs[0].exec_id.as_ref(), Some(&record.id));
    assert_eq!(snapshot.execs[0].launch_manifest_ref, reference);
    let artifacts = ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions"));
    assert_eq!(
        artifacts
            .read_mission_body(&rig.id, &reference, 256 * 1024)
            .unwrap(),
        body
    );
    assert!(artifacts
        .read_mission_body(&Id::generate(), &reference, 256 * 1024)
        .is_err());
    let revision = snapshot.mission.revision;
    assert_eq!(store.prepare(record.clone(), &body).unwrap(), reference);
    assert_eq!(
        rig.snapshot().mission.revision,
        revision,
        "retry created another event"
    );
    record.launch_manifest_ref = reference;
    let spawned = observed_spawn(record.clone());
    store.update(spawned.clone()).unwrap();
    let revision = rig.snapshot().mission.revision;
    store.update(spawned.clone()).unwrap();
    assert_eq!(rig.snapshot().mission.revision, revision);
    let mut changed = spawned.clone();
    changed
        .identity
        .as_mut()
        .unwrap()
        .start_token
        .push_str("-different");
    assert!(store.update(changed).is_err());
    let mut changed = spawned.clone();
    changed.started_at = Some("2099-01-01T00:00:00Z".into());
    assert!(store.update(changed).is_err());
    let mut exited = spawned.clone();
    exited.state = ExecState::Exited;
    exited.ended_at = Some(term_storage::time::now_iso8601());
    exited.exit_code = Some(0);
    store.update(exited.clone()).unwrap();
    let revision = rig.snapshot().mission.revision;
    exited.ended_at = Some("2099-01-01T00:00:00Z".into());
    store.update(exited).unwrap();
    assert_eq!(rig.snapshot().mission.revision, revision);
    assert!(
        store.update(spawned).is_err(),
        "Exited regressed to Spawned"
    );
    record.id = Id::generate();
    assert!(
        store.prepare(record, &body).is_err(),
        "run acquired a second exec"
    );
}
#[test]
fn exec_store_cancel_between_preparation_and_release_denies_launch_but_allows_cleanup() {
    let rig = Rig::new(false, &["status", "--porcelain"]);
    let (mut record, body) = prepared_exec(&rig);
    let store = rig.service.exec_persistence();
    record.launch_manifest_ref = store.prepare(record.clone(), &body).unwrap();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.control",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":rig.snapshot().mission.revision,"action":"cancel"}),
    );
    let mut observed = observed_spawn(record);
    assert!(
        store.update(observed.clone()).is_err(),
        "cancelled run released its launch gate"
    );
    observed.state = ExecState::Exited;
    observed.ended_at = Some(term_storage::time::now_iso8601());
    store.update(observed).unwrap();
    assert_eq!(rig.snapshot().execs[0].state, ExecState::Exited);
}
#[test]
fn exec_store_rejects_unowned_mismatched_and_secret_bearing_manifests() {
    let rig = Rig::new(false, &["status", "--porcelain"]);
    let (record, body) = prepared_exec(&rig);
    let store = rig.service.exec_persistence();
    for field in ["owner", "run", "hash", "program", "env", "cwd"] {
        let mut changed = record.clone();
        let mut document: Value = serde_json::from_slice(&body).unwrap();
        match field {
            "owner" => changed.owner_daemon_id = Id::generate(),
            "run" => changed.run_id = Id::generate(),
            "hash" => changed.launch_manifest_ref.sha256 = "0".repeat(64),
            "program" => document["program"] = json!("/other/program"),
            "cwd" => document["cwd"] = json!(rig.repo.path()),
            "env" => document["env_values"] = json!({"PRIVATE_TOKEN":"should-not-store"}),
            _ => unreachable!(),
        }
        let modified = serde_json::to_vec(&document).unwrap();
        if field != "hash" {
            changed.launch_manifest_ref.sha256 = format!("{:x}", Sha256::digest(&modified));
            changed.launch_manifest_ref.bytes =
                term_contracts::ids::U64String::new(modified.len() as u64).unwrap();
        }
        assert!(
            store.prepare(changed, &modified).is_err(),
            "accepted invalid {field}"
        );
        assert!(rig.snapshot().execs.is_empty());
        assert!(rig.snapshot().runs[0].exec_id.is_none());
    }
}

struct SlowStart {
    inner: Arc<dyn AgentAdapter>,
    entered: std::sync::mpsc::Sender<std::sync::mpsc::SyncSender<()>>,
    interrupts: std::sync::mpsc::Sender<iyagi_termd_lib::agent_runtime::CancelReceipt>,
}
impl AgentAdapter for SlowStart {
    fn name(&self) -> &'static str {
        "slow-start-fixture"
    }
    fn start(&self, run: RunStart) -> std::io::Result<()> {
        // Only the test can release registration, after the actor handles cancel.
        let (release, wait) = std::sync::mpsc::sync_channel(0);
        self.entered.send(release).unwrap();
        wait.recv_timeout(Duration::from_secs(15))
            .expect("actor did not process cancellation while start was pending");
        self.inner.start(run)
    }
    fn send_message(&self, id: &Id, body: &str) -> iyagi_termd_lib::agent_runtime::DeliveryReceipt {
        self.inner.send_message(id, body)
    }
    fn answer(
        &self,
        id: &Id,
        request: &str,
        answer: &str,
    ) -> iyagi_termd_lib::agent_runtime::DeliveryReceipt {
        self.inner.answer(id, request, answer)
    }
    fn interrupt(&self, id: &Id) -> iyagi_termd_lib::agent_runtime::CancelReceipt {
        let receipt = self.inner.interrupt(id);
        self.interrupts.send(receipt.clone()).unwrap();
        receipt
    }
    fn close(&self, id: &Id) -> iyagi_termd_lib::agent_runtime::CancelReceipt {
        self.inner.close(id)
    }
    fn inspect(&self, id: &Id) -> iyagi_termd_lib::agent_runtime::RunProbe {
        self.inner.inspect(id)
    }
    fn subscribe(&self) -> iyagi_termd_lib::agent_runtime::EventStream {
        self.inner.subscribe()
    }
}
#[test]
fn slow_start_does_not_block_actor_and_cancel_is_reissued_after_registration() {
    use iyagi_termd_lib::agent_runtime::{CancelReceipt, CancelRejected};
    let rig = Rig::new(false, &["status", "--porcelain"]);
    let (entered, started) = std::sync::mpsc::channel();
    let (interrupts, receipts) = std::sync::mpsc::channel();
    let factory: AdapterFactory = Arc::new(move |_| {
        Ok(Arc::new(SlowStart {
            inner: scripted(FakeScript {
                steps: vec![
                    FakeStep::Started {
                        session_id: None,
                        turn_id: None,
                    },
                    FakeStep::Approval {
                        request_id: "wait-for-cancel".into(),
                        question: "cancel fixture".into(),
                    },
                ],
                ..Default::default()
            }),
            entered: entered.clone(),
            interrupts: interrupts.clone(),
        }))
    });
    let mut actor = rig.actor(factory);
    actor.tick().unwrap();
    let release = started.recv_timeout(Duration::from_secs(15)).unwrap();
    rpc(
        &rig.service,
        &rig.conn,
        "mission.control",
        json!({"request_id":Id::generate(),"mission_id":rig.id,"expected_revision":rig.snapshot().mission.revision,"action":"cancel"}),
    );
    actor.tick().unwrap();
    assert_eq!(rig.snapshot().mission.state, MissionState::Stopping);
    assert_eq!(
        actor.live_count(),
        1,
        "starting worker lost its reservation"
    );
    assert_eq!(
        receipts.try_recv().unwrap(),
        CancelReceipt::Rejected {
            reason: CancelRejected::UnknownRun,
        }
    );
    release.send(()).expect("provider start already returned");
    rig.tick_until(&mut actor, |s| s.mission.state == MissionState::Cancelled);
    assert_eq!(receipts.try_recv().unwrap(), CancelReceipt::Accepted);
    assert!(receipts.try_recv().is_err(), "unexpected extra interrupt");
    assert_eq!(actor.live_count(), 0);
    assert!(rig
        .snapshot()
        .runs
        .iter()
        .all(|r| r.state == RunState::Cancelled));
}

#[tokio::test]
async fn durable_exec_store_and_native_gate_run_together_with_real_owned_artifact() {
    use iyagi_termd_lib::exec::{gated::GateConfig, ExecSupervisor, SpawnRequest};
    let rig = Rig::new(false, &["status", "--porcelain"]);
    let daemon = std::path::PathBuf::from(env!("CARGO_BIN_EXE_iyagi-termd"));
    let fixture = daemon.parent().unwrap().join(if cfg!(windows) {
        "term-fixture.exe"
    } else {
        "term-fixture"
    });
    let mut binding: Binding =
        serde_json::from_value(rig.storage.mission_bindings().unwrap().remove(0)).unwrap();
    binding.program = fixture.to_string_lossy().into_owned();
    rpc(
        &rig.service,
        &rig.conn,
        "binding.save",
        json!({"request_id":Id::generate(),"expected_revision":binding.revision,"binding":binding}),
    );
    let (record, body) = prepared_exec(&rig);
    let manifest: Value = serde_json::from_slice(&body).unwrap();
    let gate_dir = tempfile::tempdir().unwrap();
    let supervisor = ExecSupervisor::persistent(
        term_core::AdmissionConfig {
            logical_cpus: 8,
            managed_concurrency: 2,
            telemetry_stale_ms: 3000,
            host_reserve_min_bytes: 2 << 30,
            host_reserve_percent: 15,
            managed_budget_percent: 50,
        },
        rig.service.exec_persistence(),
        term_core::AdmissionHost {
            total_bytes: 16 << 30,
            available_bytes: Some(10 << 30),
            sample_age_ms: 0,
            reconciliation_required: false,
            pressure: term_contracts::metrics::PressureLevel::Normal,
        },
        GateConfig {
            helper_program: daemon,
            directory: gate_dir.path().into(),
            platform: Arc::from(term_platform::group::select_backend()),
            // 게이트 핸드셰이크 기한: 병렬 시험 폭풍에서 helper 기동이 밀려도
            // 실패가 아니라 느림으로만 보이게 넉넉히 잡는다.
            timeout: Duration::from_secs(15),
        },
    );
    let marker = rig.dir.path().join("target-ran");
    supervisor.refresh_recovery().unwrap();
    let exec = supervisor
        .spawn(SpawnRequest {
            exec_id: record.id.clone(),
            mission_id: rig.id.clone(),
            run_id: record.run_id.clone(),
            owner_daemon_id: record.owner_daemon_id,
            program: fixture,
            argv: vec![
                "gate-observer".into(),
                "--marker".into(),
                marker.to_string_lossy().into_owned(),
            ],
            cwd: manifest["cwd"].as_str().unwrap().into(),
            env_overrides: Default::default(),
            env_clear: false,
            stdin: None,
            resource_policy: record.resource_policy,
            spool_bytes: 1024,
            redactor: None,
            sink: Arc::new(|_, _| {}),
            validate_path: None,
        })
        .await
        .unwrap();
    assert_eq!(exec.wait().await.unwrap().code, Some(0));
    assert!(marker.exists());
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.execs.len(), 1);
    assert_eq!(snapshot.execs[0].state, ExecState::Exited);
    assert!(snapshot.execs[0].identity.is_some());
    assert_eq!(snapshot.runs[0].exec_id.as_ref(), Some(&record.id));
    let artifacts = ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions"));
    let actual = artifacts
        .read_mission_body(&rig.id, &snapshot.execs[0].launch_manifest_ref, 256 * 1024)
        .unwrap();
    let actual: Value = serde_json::from_slice(&actual).unwrap();
    assert_eq!(actual["argv"][0], "gate-observer");
    assert_eq!(actual["cwd"], manifest["cwd"]);
    assert_eq!(supervisor.ledger().active_count(), 0);
    // Lose the provider result after real native cleanup. A replacement
    // service must recover from the persisted Exec, not an in-memory handle.
    let old = snapshot.runs[0].clone();
    rig.service
        .apply_adapter_event(
            &rig.id,
            &iyagi_termd_lib::agent_runtime::AdapterEvent::Disconnected {
                run_id: old.id.clone(),
                fencing_token: old.fencing_token.get(),
            },
            None,
        )
        .unwrap();
    let restarted = MissionService::new(
        rig.storage.clone(),
        ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions")),
    );
    restarted.recover_on_startup().unwrap();
    assert_eq!(restarted.dispatch_tick().unwrap(), 0);
    let after = rig.snapshot();
    assert_eq!(after.runs[0].state, RunState::Unknown);
    assert!(after.runs[0].reconciliation_ref.is_some());
    assert!(!after.runs[0].holds_execution_slot());
    assert!(after.tasks[0].active_run_id.is_none());
    assert_eq!(after.workspaces[0].state, WorkspaceState::Quarantined);
    assert!(after.workspaces[0].writer_run_id.is_none());
    assert!(after
        .decisions
        .iter()
        .any(|d| d.state == DecisionState::Open
            && d.options.iter().any(|o| o.id == "retry_reconciled_task")));
}
