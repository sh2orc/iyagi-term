//! `workspace.usage`가 컨트롤 연결의 요청 루프를 붙잡지 않는지, 그래서 겹쳐 돌게 된 일과 안전한지 진짜 데몬에서 본다.
//!
//! 이 요청은 작업 공간의 크기를 걷고(상한 1.5초) Git에 묻는다(질의마다 0.75초, 모두 3초). 요청 루프에서
//! 기다리면 그동안 같은 연결의 뒤 요청(입력, attach, 자동 입력)이 모두 선다 — 설치된 데몬의 기록으로 1.1–1.5초.
//! 답하지 않는 Git으로 그 시간을 만들고, 같은 연결의 가벼운 요청이 곧바로 돌아오는지 본다
//! (`slow_rpc_off_loop.rs`와 같은 방법).
//!
//! 요청 루프 밖에서 답하므로 조회는 다른 조회, 시간당 자동 정리(`retention.rs`)와 겹쳐 돈다. 늦게 답하는
//! Git으로 그 겹침을 만들고 응답의 주인, 정리가 지운 것과 남긴 것을 본다.
//!
//! 작업 요청(`mission.*`)도 같은 데몬으로 본다. 시작은 Git에 여러 번 묻고 작업 트리를 기록한다(변경이 많은
//! 저장소에서 건당 0.35초쯤). 요청 루프 밖에서 답하되 같은 연결의 작업 요청끼리는 보낸 순서를 지킨다
//! (`src/dispatch/mission_lane.rs`).
#![cfg(unix)]

mod common;

use common::{Client, DaemonProc};
use serde_json::{json, Value};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

fn uuid() -> String {
    common::uuid_v4()
}

/// 표시 파일로 Git의 빠르기를 바꾸는 데몬과 그 표시 파일의 폴더. `silent`가 있으면 Git이 답하지 않고
/// `slow`가 있으면 0.3초 늦게 답한다. 둘 다 없으면 진짜 git 그대로다(작업을 만들 때 데몬이 쓴다).
fn daemon_with_git_markers(tag: &str, config: Option<Value>) -> (DaemonProc, tempfile::TempDir) {
    let tools = tempfile::tempdir().expect("tools dir");
    let path = std::env::var("PATH").expect("PATH");
    let real = std::env::split_paths(&path)
        .map(|dir| dir.join("git"))
        .find(|git| git.is_file())
        .expect("git on PATH");
    let fake = tools.path().join("git");
    std::fs::write(
        &fake,
        format!(
            "#!/bin/sh\nif [ -e '{0}/silent' ]; then exec sleep 20; fi\n\
             if [ -e '{0}/slow' ]; then sleep 0.3; fi\nexec '{1}' \"$@\"\n",
            tools.path().display(),
            real.display()
        ),
    )
    .expect("fake git");
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    let path = format!("{}:{path}", tools.path().display());
    let data_dir = tempfile::tempdir().expect("temp data dir").keep();
    let daemon = DaemonProc::spawn_with_env(data_dir, tag, config, &[("PATH", path.as_str())]);
    (daemon, tools)
}

/// 작업 목표 본문을 올린다(`mission.create`가 요구한다).
fn upload_goal(client: &mut Client) -> Value {
    use base64::Engine;
    use sha2::{Digest, Sha256};
    let body = b"goal";
    let digest: String = Sha256::digest(body)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let begin = client
        .request(
            "artifact.begin",
            json!({
                "request_id": uuid(), "mission_id": null, "media_type": "text/plain",
                "bytes": body.len().to_string(), "sha256": digest,
            }),
        )
        .expect("artifact.begin");
    client
        .request(
            "artifact.write",
            json!({
                "upload_id": begin["upload_id"], "offset": "0",
                "data_b64": base64::engine::general_purpose::STANDARD.encode(body),
            }),
        )
        .expect("artifact.write");
    client
        .request(
            "artifact.commit",
            json!({ "upload_id": begin["upload_id"] }),
        )
        .expect("artifact.commit")
}

/// 초안 작업 하나를 만드는 요청(`mission.create`의 인자)과 그 저장소의 처음 커밋.
fn draft_request(client: &mut Client, repo: &Path) -> (Value, String) {
    let git = iyagi_termd_lib::workspace::git::run_git_for_test;
    git(repo, &["init", "-q"]);
    git(repo, &["commit", "--allow-empty", "-m", "base", "-q"]);
    let base = iyagi_termd_lib::workspace::repository_identity(repo)
        .expect("repository")
        .head_oid;
    let mut binding = iyagi_termd_lib::agent_runtime::fake::fake_binding();
    binding.id = term_contracts::mission::types::Id::generate();
    client
        .request(
            "binding.save",
            json!({ "request_id": uuid(), "expected_revision": "0", "binding": binding }),
        )
        .expect("binding.save");
    let role = |role: &str| json!({ "role": role, "primary_binding_id": binding.id, "fallback_binding_ids": [] });
    let goal = upload_goal(client);
    let params = json!({
        "request_id": uuid(),
        "title": "usage",
        "repository_path": repo,
        "expected_base_oid": base,
        "goal_ref": goal,
        "requirements": [{
            "id": uuid(), "text": "check", "verification_ids": [], "human_check": false,
        }],
        "policy": {
            "max_parallel_runs": 4,
            "max_attempts_per_task": 3,
            "max_repair_cycles": 3,
            "max_automatic_starts": 64,
            "active_time_limit_ms": "14400000",
            "run_time_limit_ms": "2700000",
            "max_cost_usd_micros": null,
            "unknown_cost": "allow_with_notice",
            "allow_network": false,
            "allow_automatic_plan_apply": true,
            "allow_recovery_of_unsent": true,
            "allowed_binding_ids": [binding.id],
            "allowed_roles": ["lead", "builder", "reviewer", "integrator"],
            "allowed_verification_ids": [],
            "require_independent_review": true,
            "require_enforced_verification": false,
        },
        "role_bindings": [role("lead"), role("builder"), role("reviewer")],
    });
    (params, base)
}

/// 초안 작업 하나(시작할 수 있는 상태), 그 개정과 저장소의 처음 커밋.
fn draft_mission(client: &mut Client, repo: &Path) -> (String, Value, String) {
    let (params, base) = draft_request(client, repo);
    let created = client
        .request("mission.create", params)
        .expect("mission.create");
    let id = created["mission_id"]
        .as_str()
        .expect("mission id")
        .to_string();
    (id, created["revision"].clone(), base)
}

/// `mission.list`의 인자: 보관하지 않은 작업 모두.
fn list_all() -> Value {
    json!({ "cursor": null, "limit": 10, "archived": false })
}

/// 작업 제어 요청 하나를 기다리지 않고 보낸다. 돌려주는 것은 그 요청의 ID.
fn fire_control(client: &mut Client, mission: &str, revision: &Value, action: &str) -> String {
    let id = client.next_request_id();
    client.fire(
        "mission.control",
        json!({
            "request_id": uuid(), "mission_id": mission,
            "expected_revision": revision, "action": action,
        }),
    );
    id
}

/// 실행한 적 없이 취소한 작업 하나(정리할 수 있는 상태)와 그 저장소의 처음 커밋.
fn cancelled_mission(client: &mut Client, repo: &Path) -> (String, String) {
    let (id, revision, base) = draft_mission(client, repo);
    let cancel = fire_control(client, &id, &revision, "cancel");
    client
        .wait_fired(&cancel, Duration::from_secs(10))
        .expect("cancel answered")
        .expect("cancel");
    (id, base)
}

/// 그 작업의 작업 공간 기록 하나와 그 자리(폴더는 만들지 않는다): 데몬이 만드는 이름과 자리, 통합용(소유
/// 표시 파일이 없는 종류).
fn seed_workspace(daemon: &DaemonProc, mission: &str, base: &str) -> PathBuf {
    let workspace = uuid();
    let dir = daemon
        .data_dir
        .join("data/missions")
        .join(mission)
        .join("workspaces")
        .join(&workspace);
    let document = json!({
        "id": workspace, "mission_id": mission, "path": dir, "kind": "integration",
        "base_oid": base, "head_oid": base, "writer_run_id": null, "lease_token": "0",
        "state": "retained", "owned_by_daemon": true,
    });
    let db = rusqlite::Connection::open(daemon.data_dir.join("data/iyagi.db")).expect("db");
    db.busy_timeout(Duration::from_secs(5))
        .expect("busy timeout");
    db.execute(
        "INSERT INTO orch_entities (mission_id, kind, id, document_json)
         VALUES (?1, 'workspace', ?2, ?3)",
        [mission, workspace.as_str(), &document.to_string()],
    )
    .expect("workspace row");
    dir
}

#[test]
fn workspace_usage_does_not_hold_later_requests() {
    let (daemon, tools) = daemon_with_git_markers("usage-off-loop", None);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let repo = tempfile::tempdir().expect("repo dir");
    let repo = repo.path().canonicalize().expect("repo path");
    let (mission, base) = cancelled_mission(&mut control, &repo);
    let dir = seed_workspace(&daemon, &mission, &base);
    std::fs::create_dir_all(&dir).expect("workspace dir");

    // Git이 답하는 동안의 조회는 곧 끝난다: 작업 공간 하나, 저장소가 모르는 폴더라 정리 대상이 아니다.
    let usage = json!({ "mission_id": mission });
    let listed = control
        .request("workspace.usage", usage.clone())
        .expect("usage");
    assert_eq!(listed["missions"][0]["workspaces"], 1, "{listed}");
    assert_eq!(listed["missions"][0]["cleanable"], false, "{listed}");

    // 이제 Git이 답하지 않는다: 조회는 질의마다 제 상한(0.75초)까지 기다린다.
    std::fs::write(tools.path().join("silent"), "").expect("marker");
    let slow = control.next_request_id();
    let fired = Instant::now();
    control.fire("workspace.usage", usage);
    // 요청이 데몬에 닿아 Git을 기다리는 중이 될 시간.
    std::thread::sleep(Duration::from_millis(200));

    let started = Instant::now();
    control
        .request_timeout("system.snapshot", json!(null), Duration::from_secs(5))
        .expect("snapshot must not wait behind workspace.usage")
        .expect("snapshot ok");
    let waited = started.elapsed();

    // 느린 조회도 제 응답을 받는다. Git이 답하지 않아 모르는 작업 공간은 정리 대상으로 남긴다.
    let reply = control
        .wait_fired(&slow, Duration::from_secs(10))
        .expect("usage answered")
        .expect("usage ok");
    let took = fired.elapsed();
    assert_eq!(reply["missions"][0]["workspaces"], 1, "{reply}");
    assert_eq!(reply["missions"][0]["cleanable"], true, "{reply}");
    // 전제: 조회가 정말 오래 걸렸다 — 아니면 아래 단언은 아무것도 보지 못했다.
    assert!(took >= Duration::from_millis(700), "usage took {took:?}");
    assert!(
        waited < Duration::from_millis(500),
        "a later request waited {waited:?} behind a workspace.usage of {took:?}"
    );
}

/// 두 작업의 조회를 기다리지 않고 보낸다. 돌려주는 것은 두 요청의 ID.
fn fire_usage(control: &mut Client, missions: [&str; 2]) -> [String; 2] {
    missions.map(|mission| {
        let id = control.next_request_id();
        control.fire("workspace.usage", json!({ "mission_id": mission }));
        id
    })
}

/// 두 조회의 답을 각자의 요청 ID로 받는다. 답은 그 ID로 물은 작업의 것이어야 한다.
fn usage_replies(control: &mut Client, ids: &[String; 2], missions: [&str; 2]) -> [Value; 2] {
    [0, 1].map(|at| {
        let reply = control
            .wait_fired(&ids[at], Duration::from_secs(10))
            .expect("usage answered")
            .expect("usage ok");
        let entries = reply["missions"].as_array().expect("missions");
        assert_eq!(entries.len(), 1, "{reply}");
        assert_eq!(
            entries[0]["mission_id"], missions[at],
            "request {} got another request's answer: {reply}",
            ids[at]
        );
        entries[0].clone()
    })
}

/// 자동 정리가 느린 조회와 겹쳐도 조회는 제 ID로 제 작업의 답을 받고, 정리는 할 일만 한다: 오래 쉰 깨끗한
/// 작업 공간은 지우고, 커밋하지 않은 파일이 있는 작업 공간·아직 쉬지 않은 작업·결과 ref·작업 기록은 그대로
/// 둔다. 정리는 데몬의 정리 스레드가 제 주기로 돌린다: 시험 설정으로 그 주기만 1시간에서 1초로 줄였고
/// (`config.rs`의 `retention_sweep`), 무엇을 지울지는 제품 규칙 그대로다. 릴리스 빌드의 데몬은 그 설정을
/// 읽지 않는다: 거기서는 제품의 첫 스윕(시작 30초 뒤)을 기다리고, 정리가 그보다 일찍 오지 않았는지도 본다.
#[test]
fn slow_usage_overlapping_the_automatic_cleanup_keeps_ids_and_state() {
    let every_second = json!({ "timing_ms": { "retention_sweep": 1000 } });
    let fast = cfg!(debug_assertions);
    let spawned = Instant::now();
    let (daemon, tools) = daemon_with_git_markers("usage-sweep", Some(every_second));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let git = iyagi_termd_lib::workspace::git::run_git_for_test;
    let repos = tempfile::tempdir().expect("repo dir");
    let repos = repos.path().canonicalize().expect("repo path");
    let [old_repo, new_repo] = ["old", "new"].map(|name| repos.join(name));
    for repo in [&old_repo, &new_repo] {
        std::fs::create_dir(repo).expect("repository");
    }
    let (old, old_base) = cancelled_mission(&mut control, &old_repo);
    let (new, new_base) = cancelled_mission(&mut control, &new_repo);
    let missions = [old.as_str(), new.as_str()];

    // 오래 쉰 작업: 깨끗한 작업 공간, 커밋하지 않은 파일이 있는 작업 공간, 입력 ref와 결과 ref.
    // 아직 쉬지 않은 작업: 깨끗한 작업 공간 하나.
    let clean = seed_workspace(&daemon, &old, &old_base);
    let dirty = seed_workspace(&daemon, &old, &old_base);
    let fresh = seed_workspace(&daemon, &new, &new_base);
    for (repo, dir, base) in [
        (&old_repo, &clean, &old_base),
        (&old_repo, &dirty, &old_base),
        (&new_repo, &fresh, &new_base),
    ] {
        std::fs::create_dir_all(dir.parent().expect("workspaces")).expect("workspaces dir");
        let dir = dir.to_string_lossy();
        git(repo, &["worktree", "add", "--detach", "-q", &dir, base]);
    }
    std::fs::write(dirty.join("note.txt"), "unsaved").expect("unsaved file");
    let refs = format!("refs/iyagi/missions/{old}");
    for name in ["inputs/base", "candidates/kept"] {
        git(
            &old_repo,
            &["update-ref", &format!("{refs}/{name}"), &old_base],
        );
    }
    let records = |control: &mut Client| {
        missions.map(|mission| {
            let page = control
                .request(
                    "mission.snapshot",
                    json!({ "mission_id": mission, "snapshot_id": null, "cursor": null }),
                )
                .expect("mission.snapshot");
            (page["revision"].clone(), page["entities"].clone())
        })
    };
    let before = records(&mut control);

    // 이제 Git이 0.3초 늦게 답한다: 조회 하나가 0.6초쯤 걸리고 자동 정리의 Git 질의도 그만큼 늦다.
    std::fs::write(tools.path().join("slow"), "").expect("marker");
    // 조회를 끊이지 않게 걸어 둔다(앞 조회가 답하기 전에 다음 조회를 보낸다): 자동 정리가 작업 공간을 지우는
    // 순간에도 조회 하나는 가는 중이다.
    let mut flying = (fire_usage(&mut control, missions), true);
    // 첫 조회가 떠난 뒤에야 작업 공간들이 오래 쉰 것이 된다(자동 정리는 마지막 쓰기가 7일을 넘은 작업만 본다):
    // 그 전의 스윕은 이 작업을 건너뛰었고 다음 스윕이 지운다.
    let long_ago = SystemTime::now() - Duration::from_secs(8 * 24 * 3600);
    for dir in [&clean, &dirty] {
        let dir = std::fs::File::open(dir).expect("workspace dir");
        dir.set_modified(long_ago).expect("old write time");
    }
    // 줄인 주기의 정리는 제품의 첫 스윕(시작 30초 뒤)보다 먼저 온다: 그보다 짧게 기다린다.
    let deadline = Instant::now() + Duration::from_secs(if fast { 20 } else { 90 });
    let mut overlapped = false;
    loop {
        let present = clean.exists();
        let sent = fire_usage(&mut control, missions);
        let (ids, sent_before_removal) = std::mem::replace(&mut flying, (sent, present));
        let [stale, recent] = usage_replies(&mut control, &ids, missions);
        // 지워지는 동안의 답은 지우기 전(둘)이거나 뒤(하나)다. 쉬지 않은 작업의 것은 언제나 남는다.
        assert!(
            matches!(stale["workspaces"].as_u64(), Some(1 | 2)),
            "{stale}"
        );
        assert_eq!(recent["workspaces"], 1, "{recent}");
        overlapped |= sent_before_removal && !clean.exists();
        if !present {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "the automatic clean-up did not remove the idle clean workspace"
        );
    }
    usage_replies(&mut control, &flying.0, missions);
    // 릴리스 빌드: 줄인 주기가 먹지 않았다 — 지운 것은 제품의 첫 스윕이다.
    assert!(
        fast || spawned.elapsed() >= Duration::from_secs(30),
        "a release daemon swept {:?} after its start",
        spawned.elapsed()
    );
    // 전제: 조회가 정말 정리와 겹쳤다 — 아니면 위 단언은 겹침을 보지 못했다.
    assert!(
        overlapped,
        "no query was in flight while the workspace was removed"
    );
    std::fs::remove_file(tools.path().join("slow")).expect("marker");

    // 정리 동작: 오래 쉰 깨끗한 작업 공간이 저장소의 등록과 함께 사라졌고(폴더가 먼저, 등록이 곧 뒤따른다)
    // 입력 ref도 갔다.
    let name = |dir: &Path| {
        dir.file_name()
            .expect("name")
            .to_string_lossy()
            .into_owned()
    };
    let registered = loop {
        let listed = git(&old_repo, &["worktree", "list", "--porcelain"]);
        if !listed.contains(&name(&clean)) {
            break listed;
        }
        assert!(Instant::now() < deadline, "still registered: {listed}");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(registered.contains(&name(&dirty)), "{registered}");
    assert_eq!(
        git(&old_repo, &["for-each-ref", "--format=%(refname)", &refs]),
        format!("{refs}/candidates/kept")
    );

    // 상태 보존: 커밋하지 않은 파일, 아직 쉬지 않은 작업의 작업 공간, 저장소의 HEAD, 두 작업의 기록.
    assert_eq!(
        std::fs::read_to_string(dirty.join("note.txt")).expect("unsaved file"),
        "unsaved"
    );
    assert!(fresh.join(".git").exists());
    assert_eq!(git(&old_repo, &["rev-parse", "HEAD"]), old_base);
    assert_eq!(records(&mut control), before);
    // 정리 뒤의 조회도 같은 말을 한다: 남은 하나는 바뀐 파일 때문에 정리 대상이 아니고, 쉬지 않은 작업의
    // 작업 공간은 정리할 수 있다.
    let ids = fire_usage(&mut control, missions);
    let [stale, recent] = usage_replies(&mut control, &ids, missions);
    assert_eq!(stale["workspaces"], 1, "{stale}");
    assert_eq!(stale["cleanable"], false, "{stale}");
    assert_eq!(recent["workspaces"], 1, "{recent}");
    assert_eq!(recent["cleanable"], true, "{recent}");
}

/// 시작이 Git을 기다리는 동안 같은 연결의 입력·크기 조정·스냅샷은 곧바로 답을 받는다. 그러면서도 작업
/// 요청끼리는 보낸 순서대로 처리된다: 시작 바로 뒤에 초안 개정으로 보낸 취소는 시작을 앞지르지 못해
/// 거절되고(작업은 취소되지 않는다), 그 뒤의 목록은 시작된 작업을 보여 준다.
#[test]
fn a_mission_start_does_not_hold_input_or_resize_and_keeps_mission_order() {
    let (daemon, tools) = daemon_with_git_markers("start-off-loop", None);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let repo = tempfile::tempdir().expect("repo dir");
    let repo = repo.path().canonicalize().expect("repo path");
    let (mission, revision, _) = draft_mission(&mut control, &repo);

    // 입력과 크기 조정을 받을 터미널.
    let launched = control
        .request(
            "workload.launch",
            common::launch_request("shell", &["echo"], "1"),
        )
        .expect("launch");
    let session = launched["session_id"].clone();
    let attached = control
        .request(
            "session.attach",
            json!({ "session_id": session, "view_id": uuid(), "access": "writer" }),
        )
        .expect("attach");
    let epoch = attached["epoch"].clone();

    // 이제 Git이 질의마다 0.3초 늦다: 시작 한 건이 1초를 넘긴다.
    std::fs::write(tools.path().join("slow"), "").expect("marker");
    let fired = Instant::now();
    let start = fire_control(&mut control, &mission, &revision, "start");
    let cancel = fire_control(&mut control, &mission, &revision, "cancel");
    let list = control.next_request_id();
    control.fire("mission.list", list_all());
    // 시작이 데몬에 닿아 Git을 기다리는 중이 될 시간.
    std::thread::sleep(Duration::from_millis(200));

    let limit = Duration::from_secs(5);
    control
        .request_timeout(
            "session.input",
            json!({
                "session_id": session, "epoch": epoch,
                "input_id": "while-starting", "data_b64": common::b64(b"typed\n"),
            }),
            limit,
        )
        .expect("input must not wait behind the start")
        .expect("input ok");
    control
        .request_timeout(
            "session.resize",
            json!({
                "session_id": session, "epoch": epoch,
                "resize_id": "while-starting", "cols": 100, "rows": 30,
            }),
            limit,
        )
        .expect("resize must not wait behind the start")
        .expect("resize ok");
    control
        .request_timeout("system.snapshot", json!(null), limit)
        .expect("snapshot must not wait behind the start")
        .expect("snapshot ok");
    let waited = fired.elapsed();
    // 셋이 답을 받은 지금, 시작과 그 뒤의 작업 요청은 아직 답하지 않았다(먼저 지나간 응답은 받은 쪽에
    // 쌓이므로, 시작이 먼저 답했다면 여기서 보인다).
    for (name, id) in [("start", &start), ("cancel", &cancel), ("list", &list)] {
        assert!(
            control.wait_fired(id, Duration::ZERO).is_none(),
            "input, resize and snapshot were answered only after the {name} ({waited:?})"
        );
    }

    // 시작은 제 응답을 받는다.
    let wait = Duration::from_secs(30);
    let started = control
        .wait_fired(&start, wait)
        .expect("start answered")
        .expect("start ok");
    let took = fired.elapsed();
    assert_eq!(started["mission_id"], mission.as_str(), "{started}");
    // 전제: 시작이 정말 오래 걸렸다 — 아니면 위 단언은 아무것도 보지 못했다.
    assert!(took >= Duration::from_secs(1), "the start took {took:?}");
    // 취소는 시작 뒤에 처리됐다: 초안 개정은 이미 지난 것이라 거절되고, 작업은 취소되지 않았다.
    let refused = control
        .wait_fired(&cancel, wait)
        .expect("cancel answered")
        .expect_err("the cancel overtook the start");
    assert_eq!(refused["code"], "REVISION_CONFLICT", "{refused}");
    let listed = control
        .wait_fired(&list, wait)
        .expect("list answered")
        .expect("list ok");
    let items = listed["items"].as_array().expect("items");
    assert_eq!(items.len(), 1, "{listed}");
    assert_eq!(items[0]["id"], mission.as_str(), "{listed}");
    let state = items[0]["state"].as_str().expect("state");
    assert!(
        state != "draft" && state != "cancelled",
        "the list did not see the start: {listed}"
    );
}

/// 작업 요청을 보낸 연결이 처리 도중 닫혀도 그 요청은 끝까지 가고 다른 연결에 알려진다. 그 뒤에서 차례를
/// 기다리던 요청은 처리되지 않는다 — 요청 루프에서 기다리던 때와 같다(그때는 앞 요청의 응답을 닫힌 소켓에
/// 쓰지 못해 뒤 요청을 읽지 않았다).
#[test]
fn a_mission_request_cut_off_midway_is_announced_and_the_one_behind_it_does_not_run() {
    let (daemon, tools) = daemon_with_git_markers("start-cut-off", None);
    let (mut sender, _) = Client::control(&daemon.endpoint, &daemon.token);
    let (mut other, _) = Client::control(&daemon.endpoint, &daemon.token);
    let repos = [0, 1].map(|_| tempfile::tempdir().expect("repo dir"));
    let [first, second] = [0, 1].map(|at| {
        let repo = repos[at].path().canonicalize().expect("repo path");
        draft_request(&mut sender, &repo).0
    });

    // 이제 Git이 질의마다 0.3초 늦다: 만들기 한 건이 1초를 넘긴다. 초안은 데몬이 스스로 바꾸지 않으므로
    // 알림은 만들기 요청의 것뿐이다.
    std::fs::write(tools.path().join("slow"), "").expect("marker");
    sender.fire("mission.create", first);
    sender.fire("mission.create", second);
    std::thread::sleep(Duration::from_millis(200));
    // 앱이 끝날 때처럼 소켓을 완전히 닫는다(`kill`만으로는 읽는 쪽만 끝나 데몬의 쓰기가 성공한다).
    sender.kill();
    drop(sender);

    let announced = other
        .wait_event("mission.changed", Duration::from_secs(30))
        .expect("the cut-off request was not announced to the other connection");
    // 뒤의 요청이 처리된다면 걸릴 시간(이제 빠른 Git으로 만들기 한 건)을 넉넉히 기다린다.
    std::fs::remove_file(tools.path().join("slow")).expect("marker");
    std::thread::sleep(Duration::from_secs(1));
    let listed = other.request("mission.list", list_all()).expect("list");
    let items = listed["items"].as_array().expect("items");
    assert_eq!(
        items.len(),
        1,
        "the request behind the cut-off one ran: {listed}"
    );
    assert_eq!(items[0]["id"], announced["mission_id"], "{listed}");
    assert_eq!(items[0]["state"], "draft", "{listed}");
}
