//! 이어 받을 대화를 적어 보낸 셸 실행(`… <cli> --resume <id>`)은 그 대화를 실행 시점에 싣는다.
//!
//! 화면의 "이어서 열기"는 셸 모드 실행이다. 감시 루프는 CLI가 자기 세션 기록을 쓴 뒤에야 대화 id를
//! 알아내므로, 예전에는 실행 뒤 몇 초 동안 스냅샷이 "어느 대화의 터미널인지"를 말하지 못했다. 그 사이
//! 새로고침한 화면은 자기가 보낸 실행을 찾지 못해 같은 대화를 한 번 더 띄웠다.
//!
//! 실제 AI CLI는 쓰지 않는다. 가짜 CLI는 화면이 보내는 `env -u …` 런처 모양으로 띄우고, 데몬과 PTY의
//! `CLAUDE_CONFIG_DIR`·`CODEX_HOME`은 임시 폴더다 — 개발자의 진짜 홈은 읽지도 쓰지도 않는다.

#![cfg(unix)]

mod common;

use common::{Client, DaemonProc};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// 화면이 이어 받으려는 대화.
const SESSION_ID: &str = "5b1c2f0e-7a44-4c1b-9d3e-2f6a8b0c4d11";

/// 가짜 CLI가 자기 세션 기록을 남기기까지(또는 제 모습을 갖추기까지) 걸리는 시간. 감시 틱(1초)이 두
/// 번은 지나야 "실행 시점에 실은 값이 그동안 유지된다"를 볼 수 있다.
const LATE_SECS: u64 = 3;

fn write_script(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;

    std::fs::create_dir_all(path.parent().expect("script dir")).expect("fixture dir");
    std::fs::write(path, body).expect("write fixture");
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("chmod fixture");
}

/// 세션 기록을 늦게 남기는 가짜 `claude`. 루트 프로세스가 곧 CLI다(npm 설치 경로의 표식으로 감지된다).
fn write_late_claude(root: &Path) -> PathBuf {
    let script = root.join("node_modules/@anthropic-ai/claude-code/claude");
    write_script(
        &script,
        &format!(
            r#"#!/bin/sh
set -e
echo start >> launches
sessions="$CLAUDE_CONFIG_DIR/sessions"
mkdir -p "$sessions"
registry="$sessions/$$.json"
trap 'rm -f "$registry"' EXIT HUP INT TERM
sleep {LATE_SECS}
cwd=$(pwd -P)
printf '{{"pid":%s,"sessionId":"%s","cwd":"%s","name":"late","status":"idle","kind":"interactive","entrypoint":"cli"}}' \
  "$$" "{SESSION_ID}" "$cwd" > "$registry"
while : ; do sleep 1 ; done
"#
        ),
    );
    script
}

/// 런처가 CLI를 자식으로 띄우는 가짜 `codex`(npm 설치본의 모양). 루트는 이름만 `codex`인 셸이라
/// 트리에서는 에이전트로 보이지 않고, `child`가 있으면 잠시 뒤에 뜨는 그 자식이 다른 pid로 잡힌다.
fn write_codex_launcher(root: &Path, child: bool) -> PathBuf {
    let cli = root.join("node_modules/@openai/codex/run");
    write_script(&cli, "#!/bin/sh\nwhile : ; do sleep 1 ; done\n");
    let launcher = root.join("bin/codex");
    let start = if child {
        format!("sleep {LATE_SECS}\n\"{}\"\n", cli.display())
    } else {
        String::new()
    };
    write_script(
        &launcher,
        &format!("#!/bin/sh\necho start >> launches\n{start}while : ; do sleep 1 ; done\n"),
    );
    launcher
}

/// 이름만 `codex`인 프로그램. 감시의 판정으로는 끝내 AI CLI가 아니지만, AI CLI처럼 터미널 앞에서 키
/// 단위로 입력을 읽는다(읽은 글을 그대로 되비춘다) — 자동 입력이 쓰기 직전에 하는 검사를 모두 지난다.
fn write_codex_lookalike(root: &Path) -> PathBuf {
    let launcher = root.join("bin/codex");
    write_script(
        &launcher,
        &format!(
            "#!/bin/sh\necho start >> launches\nstty -icanon -echo\nexec '{}' echo\n",
            common::fixture_bin()
        ),
    );
    launcher
}

/// 화면이 보내는 모양의 셸 실행: `/usr/bin/env -u NO_COLOR … <cli> <args>`.
fn launch_request(cli: &Path, cli_args: &[&str], cwd: &Path, home: &Path) -> Value {
    let mut argv: Vec<String> = [
        "-u",
        "NO_COLOR",
        "-u",
        "FORCE_COLOR",
        "-u",
        "CLICOLOR",
        "-u",
        "CLICOLOR_FORCE",
    ]
    .map(String::from)
    .to_vec();
    argv.push(cli.to_string_lossy().into_owned());
    argv.extend(cli_args.iter().map(|arg| arg.to_string()));
    json!({
        "request_id": common::uuid_v4(),
        "profile_id": common::uuid_v4(),
        "cwd": cwd.to_string_lossy(),
        "program": "/usr/bin/env",
        "argv": argv,
        // 시스템 경로만 준다 — 가짜 CLI가 진짜 CLI를 찾아 띄울 길이 없다.
        "env_overrides": {
            "CLAUDE_CONFIG_DIR": home.to_string_lossy(),
            "CODEX_HOME": home.to_string_lossy(),
            "PATH": "/usr/bin:/bin",
        },
        "mode": "shell",
        "cols": 80,
        "rows": 24,
        "priority": 1,
        "policy": {
            "reservation_bytes": "2147483648",
            "cpu_slots": 1,
            "enforcement": "observe",
            "memory_max_bytes": null,
            "cpu_max_cores": null,
            "pids_max": null,
        },
    })
}

struct Bench {
    daemon: DaemonProc,
    control: Client,
    fixtures: tempfile::TempDir,
    home: tempfile::TempDir,
    cwd: tempfile::TempDir,
}

impl Bench {
    fn start(tag: &str) -> Bench {
        let home = tempfile::tempdir().expect("agent home");
        let home_str = home.path().to_string_lossy().into_owned();
        // 이어 받을 대화의 저장 파일: 데몬은 없는 대화의 `--resume`을 띄우기 전에 거절한다.
        let project = home.path().join("projects/fixture");
        std::fs::create_dir_all(&project).expect("project dir");
        std::fs::write(project.join(format!("{SESSION_ID}.jsonl")), "{}\n").expect("transcript");

        let daemon = DaemonProc::spawn_with_env(
            tempfile::tempdir().expect("data dir").keep(),
            tag,
            None,
            &[
                ("CLAUDE_CONFIG_DIR", home_str.as_str()),
                ("CODEX_HOME", home_str.as_str()),
            ],
        );
        let (control, _) = Client::control(&daemon.endpoint, &daemon.token);
        Bench {
            daemon,
            control,
            fixtures: tempfile::tempdir().expect("fixture root"),
            home,
            cwd: tempfile::tempdir().expect("launch cwd"),
        }
    }

    fn launch(&mut self, cli: &Path, cli_args: &[&str]) -> Value {
        let request = launch_request(cli, cli_args, self.cwd.path(), self.home.path());
        let launch = self
            .control
            .request("workload.launch", request)
            .expect("shell launch");
        assert_eq!(launch["state"], "RUNNING", "got {launch}");
        launch
    }

    /// 새로고침한 화면: 아무것도 기억하지 못하는 새 연결.
    fn reloaded_page(&self) -> Client {
        Client::control(&self.daemon.endpoint, &self.daemon.token).0
    }

    /// 가짜 CLI가 몇 번 떴나.
    fn starts(&self) -> usize {
        std::fs::read_to_string(self.cwd.path().join("launches"))
            .unwrap_or_default()
            .lines()
            .count()
    }
}

/// 스냅샷의 이 워크로드.
fn workload_of(client: &mut Client, workload_id: &Value) -> Value {
    common::snapshot_workload(client, workload_id).expect("workload in the snapshot")
}

/// 요약의 한 칸(`agent` = 확정된 AI 터미널, `launch_stamp` = 확인 전의 임시 식별). 없으면 None.
fn block(workload: &Value, field: &str) -> Option<Value> {
    workload.get(field).filter(|v| !v.is_null()).cloned()
}

/// 이 워크로드의 확정된 `agent` 블록(없으면 None).
fn agent_of(client: &mut Client, workload_id: &Value) -> Option<Value> {
    block(&workload_of(client, workload_id), "agent")
}

/// 이 워크로드의 임시 식별(없으면 None).
fn stamp_of(client: &mut Client, workload_id: &Value) -> Option<Value> {
    block(&workload_of(client, workload_id), "launch_stamp")
}

/// 이 워크로드가 붙든 대화: 확정됐으면 `agent`, 아니면 임시 식별. 화면이 "이미 열린 대화"를 가릴 때 보는 값이다.
fn held(workload: &Value) -> Option<Value> {
    block(workload, "agent").or_else(|| block(workload, "launch_stamp"))
}

/// 실행 시점에 실린 대화인가.
fn assert_launch_stamp(agent: Option<Value>, name: &str, when: &str) -> Value {
    let agent = agent.unwrap_or_else(|| panic!("{when}: no agent in the snapshot"));
    assert_eq!(agent["agent"], name, "{when}: {agent}");
    assert_eq!(agent["session_id"], SESSION_ID, "{when}: {agent}");
    assert_eq!(agent["session_source"], "launch", "{when}: {agent}");
    agent
}

/// 살아 있는 터미널 가운데 이 대화를 붙들고 있는 것 — 새로고침한 화면이 "내가 보낸 실행"을 찾는 기준.
fn terminals_of_conversation(client: &mut Client, agent: &str) -> Vec<Value> {
    let snapshot = client
        .request("system.snapshot", json!({}))
        .expect("snapshot");
    snapshot["workloads"]
        .as_array()
        .expect("workloads array")
        .iter()
        .filter(|w| matches!(w["state"].as_str(), Some("STARTING" | "RUNNING")))
        .filter(|w| {
            held(w).is_some_and(|held| held["agent"] == agent && held["session_id"] == SESSION_ID)
        })
        .cloned()
        .collect()
}

/// 이 대화의 기록 목록.
fn records(client: &mut Client) -> Vec<Value> {
    client
        .request("agent_session.list", json!({}))
        .expect("agent_session.list")
        .as_array()
        .expect("list returns an array")
        .iter()
        .filter(|record| record["agent_session_id"] == SESSION_ID)
        .cloned()
        .collect()
}

/// 실행 응답을 받은 화면이 본 RUNNING 통지.
fn running_notice(control: &mut Client, workload_id: &Value) -> Value {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let event = control
            .wait_event("workload.changed", remaining)
            .expect("the RUNNING notice of the launch");
        if event["workload_id"] == *workload_id && event["state"] == "RUNNING" {
            return event;
        }
    }
}

#[test]
fn reloaded_page_finds_the_resume_launch_before_the_cli_records_its_session() {
    let mut bench = Bench::start("resume-stamp-claude");
    let cli = write_late_claude(bench.fixtures.path());
    let launch = bench.launch(
        &cli,
        &["--dangerously-skip-permissions", "--resume", SESSION_ID],
    );
    let workload_id = launch["workload_id"].clone();

    // 새로고침한 화면이 실행 직후에 읽은 스냅샷: 이 대화의 터미널이 이미 하나 있다. 화면은 그 세션에
    // 붙으면 되고, 같은 대화를 다시 띄울 이유가 없다.
    let mut reloaded = bench.reloaded_page();
    let found = terminals_of_conversation(&mut reloaded, "claude");
    assert_eq!(
        found.len(),
        1,
        "the reloaded page must find its launch: {found:?}"
    );
    assert_eq!(found[0]["workload_id"], workload_id);
    assert_eq!(found[0]["session_id"], launch["session_id"]);
    assert_launch_stamp(held(&found[0]), "claude", "right after the launch");
    reloaded
        .request(
            "session.attach",
            json!({"session_id": launch["session_id"], "view_id": common::uuid_v4(), "access": "writer"}),
        )
        .expect("the reloaded page attaches to the launched session");

    // RUNNING 통지도 처음부터 싣는다 — 아직 확인 전이므로 AI 터미널(`agent`)이 아니라 임시 식별로.
    let notice = running_notice(&mut bench.control, &workload_id);
    assert_launch_stamp(
        block(&notice, "launch_stamp"),
        "claude",
        "the RUNNING notice",
    );
    assert_eq!(block(&notice, "agent"), None, "got {notice}");

    // 대화 기록도 실행 시점에 생긴다. "지금 열려 있음"(`active`)은 감시가 그 CLI를 확인한 뒤부터다(아래) —
    // 그 전의 중복 실행은 화면이 위의 스냅샷으로 막는다.
    let listed = records(&mut reloaded);
    assert_eq!(listed.len(), 1, "got {listed:?}");
    assert_eq!(listed[0]["workload_id"], workload_id);
    assert_eq!(listed[0]["pty_session_id"], launch["session_id"]);
    assert_eq!(listed[0]["source"], "launch");
    assert_eq!(listed[0]["program"], &*cli.to_string_lossy());
    let record_id = listed[0]["id"].clone();

    // 지연 기록: CLI가 자기 기록을 남기기 전까지 감시 틱이 지나도 실린 대화가 그대로다. 감시가 CLI를 보면
    // 임시 식별이 확정(`agent`)으로 바뀐다 — 둘이 함께 오지 않고, 확정된 뒤 되돌아가지 않는다.
    let until = Instant::now() + Duration::from_millis(2200);
    let mut confirmed = false;
    while Instant::now() < until {
        let workload = workload_of(&mut reloaded, &workload_id);
        assert_launch_stamp(held(&workload), "claude", "before the CLI recorded");
        let agent = block(&workload, "agent");
        assert!(
            agent.is_none() || block(&workload, "launch_stamp").is_none(),
            "a terminal is either confirmed or not: {workload}"
        );
        assert!(agent.is_some() || !confirmed, "went back: {workload}");
        confirmed = agent.is_some();
        std::thread::sleep(Duration::from_millis(150));
    }

    // CLI가 기록을 남기면 관찰이 같은 대화를 같은 기록에 이어 쓴다(두 번째 기록이 생기지 않는다).
    let deadline = Instant::now() + Duration::from_secs(20);
    let observed = loop {
        let workload = workload_of(&mut reloaded, &workload_id);
        let now = held(&workload).expect("the conversation stays in the snapshot");
        assert_eq!(now["session_id"], SESSION_ID, "got {workload}");
        if let Some(agent) = block(&workload, "agent").filter(|a| a["session_source"] == "registry")
        {
            assert_eq!(block(&workload, "launch_stamp"), None, "got {workload}");
            break agent;
        }
        assert!(
            Instant::now() < deadline,
            "the registry was never observed: {workload}"
        );
        std::thread::sleep(Duration::from_millis(150));
    };
    assert_eq!(observed["session_name"], "late");
    let listed = records(&mut reloaded);
    assert_eq!(listed.len(), 1, "got {listed:?}");
    assert_eq!(listed[0]["id"], record_id);
    assert_eq!(listed[0]["workload_id"], workload_id);
    assert_eq!(listed[0]["source"], "registry");
    assert_eq!(listed[0]["active"], true);

    assert_eq!(bench.starts(), 1, "the conversation was started once");
}

#[test]
fn stamp_follows_the_cli_a_launcher_starts_later() {
    let mut bench = Bench::start("resume-stamp-launcher");
    let cli = write_codex_launcher(bench.fixtures.path(), true);
    let launch = bench.launch(&cli, &["resume", SESSION_ID]);
    let workload_id = launch["workload_id"].clone();

    let stamped = assert_launch_stamp(
        stamp_of(&mut bench.control, &workload_id),
        "codex",
        "right after the launch",
    );
    let root_pid = stamped["pid"].clone();
    assert_ne!(root_pid, 0, "the stamp names the shell root: {stamped}");

    // 런처가 아직 CLI를 띄우지 않았다: 트리에 codex가 없어도 방금 실은 값을 내리지 않고, 그동안은 AI
    // 터미널(`agent`)이 아니다. 뜬 뒤에는 다른 pid로 잡힌 그 CLI가 같은 대화의 AI 터미널이 된다.
    let started = Instant::now();
    let deadline = started + Duration::from_secs(20);
    let followed = loop {
        let workload = workload_of(&mut bench.control, &workload_id);
        if let Some(agent) = block(&workload, "agent") {
            assert_eq!(block(&workload, "launch_stamp"), None, "got {workload}");
            break assert_launch_stamp(Some(agent), "codex", "once the launched CLI is seen");
        }
        assert_launch_stamp(
            block(&workload, "launch_stamp"),
            "codex",
            "while the launcher starts the CLI",
        );
        assert!(
            Instant::now() < deadline,
            "the launched CLI was never detected: {workload}"
        );
        std::thread::sleep(Duration::from_millis(150));
    };
    assert_ne!(followed["pid"], root_pid, "the CLI is the launcher's child");
    assert!(
        started.elapsed() >= Duration::from_secs(LATE_SECS - 1),
        "watcher ticks passed before the CLI showed up: {:?}",
        started.elapsed()
    );
    assert_eq!(followed["session_id"], SESSION_ID);

    let found = terminals_of_conversation(&mut bench.reloaded_page(), "codex");
    assert_eq!(found.len(), 1, "got {found:?}");
    assert_eq!(found[0]["workload_id"], workload_id);
    let listed = records(&mut bench.control);
    assert_eq!(listed.len(), 1, "got {listed:?}");
    assert_eq!(listed[0]["workload_id"], workload_id);
    assert_eq!(listed[0]["active"], true);
    assert_eq!(bench.starts(), 1);
}

#[test]
fn stamp_is_dropped_when_the_cli_never_shows_up() {
    let mut bench = Bench::start("resume-stamp-grace");
    let cli = write_codex_launcher(bench.fixtures.path(), false);
    let launch = bench.launch(&cli, &["resume", SESSION_ID]);
    let workload_id = launch["workload_id"].clone();
    assert_launch_stamp(
        stamp_of(&mut bench.control, &workload_id),
        "codex",
        "right after the launch",
    );

    // 확인 전에는 데몬이 이 터미널을 AI 터미널로 세지 않는다.
    assert_eq!(records(&mut bench.control)[0]["active"], false);

    // 명령만 보고 실은 값은 임시다: 감시가 끝내 그 CLI를 못 보면 내린다. 그동안에도 그 뒤에도 AI
    // 터미널(`agent`)인 적이 없다.
    let started = Instant::now();
    let deadline = started + Duration::from_secs(25);
    loop {
        let workload = workload_of(&mut bench.control, &workload_id);
        assert_eq!(block(&workload, "agent"), None, "got {workload}");
        if block(&workload, "launch_stamp").is_none() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "an unconfirmed launch stamp must not stay"
        );
        std::thread::sleep(Duration::from_millis(250));
    }
    assert!(
        started.elapsed() >= Duration::from_secs(5),
        "the stamp was dropped before the CLI had time to show up: {:?}",
        started.elapsed()
    );
    let workload = workload_of(&mut bench.control, &workload_id);
    assert_eq!(workload["state"], "RUNNING");
    assert_eq!(held(&workload), None, "got {workload}");
    assert!(terminals_of_conversation(&mut bench.control, "codex").is_empty());
    let listed = records(&mut bench.control);
    assert_eq!(listed.len(), 1, "got {listed:?}");
    assert_eq!(listed[0]["active"], false);
}

/// 그 터미널의 기록에서 `text`가 나온 횟수.
fn seen_in_terminal(client: &mut Client, session: &Value, text: &str) -> usize {
    client
        .request(
            "session.search",
            json!({ "session_id": session, "query": text }),
        )
        .expect("session.search")["matches"]
        .as_array()
        .expect("matches array")
        .len()
}

#[test]
fn unconfirmed_launch_is_never_an_ai_input_target() {
    const RULE_TEXT: &str = "rule-text-for-an-ai-cli";
    const PERSON_TEXT: &str = "typed-by-a-person";

    let mut bench = Bench::start("resume-stamp-input");
    let cli = write_codex_lookalike(bench.fixtures.path());
    let launch = bench.launch(&cli, &["resume", SESSION_ID]);
    let workload_id = launch["workload_id"].clone();
    let session = launch["session_id"].clone();

    // 화면에는 임시 식별이 보인다 — 새로고침한 화면이 제가 보낸 실행을 찾는 데 쓴다.
    assert_launch_stamp(
        stamp_of(&mut bench.control, &workload_id),
        "codex",
        "right after the launch",
    );

    // "AI CLI가 돌 때만" 보내는 규칙을 그 터미널에 곧바로 보낸다.
    let rule = bench
        .control
        .request(
            "automation.create",
            json!({ "spec": {
                "target": { "kind": "sessions", "session_ids": [session] },
                "agents": [],
                "trigger": { "kind": "every", "interval_ms": 3_600_000 },
                "text": RULE_TEXT, "submit": true
            }}),
        )
        .expect("automation.create")["rule"]
        .clone();
    // 보낼 수 있는 터미널이 없다고 요청을 거절해도 된다 — 볼 것은 그 프로그램에 아무것도 가지 않는다는 것이다.
    let _ = bench.control.request(
        "automation.update",
        json!({ "rule_id": rule["rule_id"], "action": "fire_now" }),
    );

    // 임시 식별이 내려갈 때까지(확인을 기다리는 시간 내내) 한 글자도 가지 않는다.
    let deadline = Instant::now() + Duration::from_secs(25);
    while stamp_of(&mut bench.control, &workload_id).is_some() {
        assert_eq!(agent_of(&mut bench.control, &workload_id), None);
        assert_eq!(
            seen_in_terminal(&mut bench.control, &session, RULE_TEXT),
            0,
            "the rule typed into a program nobody confirmed as an AI CLI"
        );
        assert!(
            Instant::now() < deadline,
            "an unconfirmed launch stamp must not stay"
        );
        std::thread::sleep(Duration::from_millis(250));
    }
    assert_eq!(seen_in_terminal(&mut bench.control, &session, RULE_TEXT), 0);
    let list = bench
        .control
        .request("automation.list", json!({}))
        .expect("automation.list");
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["session_id"], session, "got {list}");
    assert_eq!(target["fires"], 0, "got {list}");

    // 그 프로그램은 내내 입력을 읽고 있었다: 사람이 친 글은 그대로 되비춘다(규칙이 쳤다면 위에서 보였다).
    let view = common::uuid_v4();
    let attach = bench
        .control
        .request(
            "session.attach",
            json!({ "session_id": session, "view_id": view, "access": "writer" }),
        )
        .expect("attach");
    bench
        .control
        .request(
            "session.input",
            json!({
                "session_id": session,
                "epoch": attach["epoch"],
                "view_id": view,
                "input_id": common::uuid_v4(),
                "data_b64": common::b64(format!("{PERSON_TEXT}\r").as_bytes()),
            }),
        )
        .expect("session.input");
    let deadline = Instant::now() + Duration::from_secs(10);
    while seen_in_terminal(&mut bench.control, &session, PERSON_TEXT) == 0 {
        assert!(
            Instant::now() < deadline,
            "the program never echoed what a person typed"
        );
        std::thread::sleep(Duration::from_millis(200));
    }
    assert_eq!(bench.starts(), 1);
}

#[test]
fn launches_that_name_no_conversation_are_not_stamped() {
    let mut bench = Bench::start("resume-stamp-none");
    // 새 대화로 띄운 CLI(대화 id를 적지 않았다)와 일반 셸.
    let cli = write_codex_launcher(bench.fixtures.path(), false);
    let fresh = bench.launch(&cli, &[]);
    let shell = bench.launch(Path::new("/bin/sh"), &["-c", "while : ; do sleep 1 ; done"]);

    let until = Instant::now() + Duration::from_millis(2200);
    while Instant::now() < until {
        for launch in [&fresh, &shell] {
            let workload = workload_of(&mut bench.control, &launch["workload_id"]);
            assert_eq!(held(&workload), None, "nothing names a conversation here");
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    let all = bench
        .control
        .request("agent_session.list", json!({}))
        .expect("agent_session.list");
    assert_eq!(all, json!([]), "no record without a conversation id");
}
