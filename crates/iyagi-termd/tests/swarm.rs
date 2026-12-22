//! 스웜 — 실제 데몬과 실제 `iyagi-termd hook`·`iyagi-termd swarm` 프로세스로 본다.
//!
//! 같은 디렉터리의 두 터미널 A·B에서: B가 읽은 파일을 A가 고치면 (1) B 터미널에
//! 붙은 알림이 화면으로 가고, (2) B의 다음 hook 호출이 그 사실을 CLI가 읽는
//! `additionalContext`로 받는다. A가 보낸 메시지도 같은 길로 간다. iyagi 터미널이
//! 아닌 곳의 hook은 아무것도 남기지 않는다.

mod common;

use common::{launch_request, Client, DaemonProc};
use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Output, Stdio};
use std::time::Duration;

fn live_shell(control: &mut Client) -> String {
    let launch = control
        .request(
            "workload.launch",
            launch_request("shell", &["echo"], "1048576"),
        )
        .expect("shell launch");
    assert_eq!(launch["state"], "RUNNING");
    launch["session_id"].as_str().expect("session id").into()
}

/// 데몬 바이너리의 하위 명령을 그 터미널 안에서 돈 것처럼(`IYAGI_SESSION_ID`) 실행한다.
fn run(daemon: &DaemonProc, session: Option<&str>, args: &[&str], stdin: &str) -> Output {
    let mut command = Command::new(common::daemon_bin());
    command
        .arg("--data-dir")
        .arg(&daemon.data_dir)
        .args(args)
        .env_remove("IYAGI_SESSION_ID")
        .env_remove("IYAGI_WORKLOAD_ID")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(session) = session {
        command.env("IYAGI_SESSION_ID", session);
    }
    let mut child = command.spawn().expect("spawn iyagi-termd");
    child
        .stdin
        .take()
        .expect("stdin")
        .write_all(stdin.as_bytes())
        .expect("write stdin");
    child.wait_with_output().expect("wait")
}

/// hook을 한 번 돌리고 CLI에 덧붙을 (이벤트 이름, 컨텍스트)를 돌려준다 — 없으면 None.
/// hook은 언제나 0으로 끝난다.
fn hook(
    daemon: &DaemonProc,
    session: Option<&str>,
    agent: &str,
    payload: Value,
) -> Option<(String, String)> {
    let output = run(
        daemon,
        session,
        &["hook", "--agent", agent],
        &payload.to_string(),
    );
    assert!(output.status.success(), "hook exits 0: {output:?}");
    let stdout = String::from_utf8(output.stdout).expect("utf-8");
    if stdout.trim().is_empty() {
        return None;
    }
    let parsed: Value = serde_json::from_str(stdout.trim()).expect("hook output is JSON");
    let specific = &parsed["hookSpecificOutput"];
    Some((
        specific["hookEventName"].as_str().expect("event").into(),
        specific["additionalContext"]
            .as_str()
            .expect("context")
            .into(),
    ))
}

/// Claude Code의 `PostToolUse` 페이로드 모양.
fn post_tool_use(
    daemon: &DaemonProc,
    session: Option<&str>,
    cwd: &str,
    tool: &str,
    input: Value,
) -> Option<String> {
    let payload = json!({
        "hook_event_name": "PostToolUse",
        "session_id": "0f0e0d0c-0000-4000-8000-000000000001",
        "cwd": cwd,
        "tool_name": tool,
        "tool_input": input,
        "tool_response": { "ok": true },
    });
    hook(daemon, session, "claude", payload).map(|(event, context)| {
        assert_eq!(event, "PostToolUse");
        context
    })
}

#[test]
fn claude_and_codex_reserve_before_writing_and_release_on_stop() {
    let daemon = DaemonProc::spawn("swarm-claim", Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let a = live_shell(&mut control);
    let b = live_shell(&mut control);
    let repo = tempfile::tempdir().unwrap();
    let edit = json!({
        "hook_event_name": "PreToolUse", "cwd": repo.path(), "tool_name": "Edit",
        "tool_input": { "file_path": "./shared.rs", "old_string": "old", "new_string": "new" }
    });
    assert!(hook(&daemon, Some(&a), "claude", edit).is_none());
    let patch = json!({
        "hook_event_name": "PreToolUse", "cwd": repo.path(), "tool_name": "apply_patch",
        "tool_input": { "command": "*** Begin Patch\n*** Add File: other.rs\n+a\n*** Update File: shared.rs\n@@\n-a\n+b\n*** End Patch" }
    });
    let output = run(
        &daemon,
        Some(&b),
        &["hook", "--agent", "codex"],
        &patch.to_string(),
    );
    assert!(output.status.success());
    let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
    let answer = &reply["hookSpecificOutput"];
    assert_eq!(answer["permissionDecision"], "deny");
    assert!(answer["permissionDecisionReason"]
        .as_str()
        .unwrap()
        .contains(&a[..8]));
    let notice = control
        .wait_event("intervention.reported", Duration::from_secs(5))
        .unwrap();
    assert_eq!(notice["notification_type"], "swarm_edit_busy");
    assert_eq!(notice["pty_session_id"], json!(b));
    let stop = json!({ "hook_event_name": "Stop" });
    assert!(hook(&daemon, Some(&a), "claude", stop).is_none());
    assert!(hook(&daemon, Some(&b), "codex", patch).is_none());
    let released = run(&daemon, Some(&b), &["swarm", "release"], "");
    assert!(String::from_utf8_lossy(&released.stdout).contains("released 2"));
}

#[test]
fn an_edit_and_a_message_reach_the_peer_terminal_through_its_next_hook() {
    let daemon = DaemonProc::spawn("swarm", Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let a = live_shell(&mut control);
    let b = live_shell(&mut control);
    let repo = tempfile::tempdir().expect("repo");
    std::fs::create_dir(repo.path().join(".git")).expect(".git");
    let cwd = repo.path().to_str().expect("utf-8 path");
    let file = format!("{cwd}/src/lib.rs");

    // B가 읽는다 — 아직 알릴 것이 없다.
    assert_eq!(
        post_tool_use(&daemon, Some(&b), cwd, "Read", json!({ "file_path": file })),
        None
    );
    // iyagi 터미널이 아닌 곳에서 돈 CLI의 hook은 기록도 출력도 없다.
    assert_eq!(
        post_tool_use(&daemon, None, cwd, "Edit", json!({ "file_path": file })),
        None
    );
    assert!(control.pop_event("intervention.reported").is_none());

    // A가 그 파일을 고친다 — A에게는 조용하고, B 터미널에 알림이 붙는다.
    assert_eq!(
        post_tool_use(&daemon, Some(&a), cwd, "Edit", json!({ "file_path": file })),
        None
    );
    let event = control
        .wait_event("intervention.reported", Duration::from_secs(5))
        .expect("the peer's terminal gets a notice");
    assert_eq!(event["notification_type"], "swarm_file_edited", "{event}");
    assert_eq!(event["kind"], "notification", "{event}");
    assert_eq!(event["pty_session_id"], json!(b), "{event}");
    let detail = event["detail"].as_str().expect("detail");
    assert!(detail.ends_with(&format!("\n{file}")), "{detail}");
    assert!(
        detail.starts_with(&format!("claude {}", &a[..8])),
        "{detail}"
    );

    // B의 다음 도구 호출(파일 도구가 아니어도)이 그 사실을 받는다. 한 번만.
    let context = post_tool_use(&daemon, Some(&b), cwd, "Bash", json!({ "command": "ls" }))
        .expect("B is told on its next tool call");
    assert!(
        context.contains(&format!("claude {} ", &a[..8])) && context.contains(&file),
        "{context}"
    );
    assert!(context.contains("not from the user"), "{context}");
    assert_eq!(
        post_tool_use(&daemon, Some(&b), cwd, "Bash", json!({ "command": "ls" })),
        None
    );

    // 동료 목록: A에서 보면 B가 같은 저장소에 있다.
    let peers = run(&daemon, Some(&a), &["swarm", "peers"], "");
    let listing = String::from_utf8_lossy(&peers.stdout).into_owned();
    assert!(peers.status.success(), "{peers:?}");
    assert!(listing.contains(&b[..8]), "{listing}");
    assert!(!listing.contains("other repository"), "{listing}");

    // 메시지: A → 같은 저장소의 모두. B의 화면 알림과 B의 다음 hook으로 간다.
    let sent = run(
        &daemon,
        Some(&a),
        &["swarm", "send", "I", "am", "renaming", "Foo"],
        "",
    );
    assert!(sent.status.success(), "{sent:?}");
    assert!(String::from_utf8_lossy(&sent.stdout).contains(&b[..8]));
    let event = control
        .wait_event("intervention.reported", Duration::from_secs(5))
        .expect("the message is shown on the peer's terminal");
    assert_eq!(event["notification_type"], "swarm_message", "{event}");
    assert_eq!(event["pty_session_id"], json!(b), "{event}");
    let context = post_tool_use(&daemon, Some(&b), cwd, "Bash", json!({ "command": "ls" }))
        .expect("B reads the message on its next tool call");
    assert!(context.contains("I am renaming Foo"), "{context}");

    // hook이 없는 CLI는 수신함을 직접 읽는다. 받는 쪽을 못 찾으면 거절한다.
    let reply = run(
        &daemon,
        Some(&b),
        &["swarm", "send", "--to", &a[..8], "ok"],
        "",
    );
    assert!(reply.status.success(), "{reply:?}");
    let inbox = run(&daemon, Some(&a), &["swarm", "inbox"], "");
    assert!(
        String::from_utf8_lossy(&inbox.stdout).contains(": ok"),
        "{inbox:?}"
    );
    let nobody = run(
        &daemon,
        Some(&a),
        &["swarm", "send", "--to", "zzzzzzzz", "x"],
        "",
    );
    assert_eq!(nobody.status.code(), Some(1), "{nobody:?}");
    // CLI 설정에 등록된 명령에는 `--data-dir`가 없다 — 터미널의 `IYAGI_DATA_DIR`로
    // 그 터미널을 띄운 데몬을 찾는다(기본 위치의 다른 데몬으로 새지 않는다).
    let by_env = Command::new(common::daemon_bin())
        .args(["swarm", "peers"])
        .env("IYAGI_DATA_DIR", &daemon.data_dir)
        .env("IYAGI_SESSION_ID", &a)
        .output()
        .expect("swarm peers");
    assert!(by_env.status.success(), "{by_env:?}");
    assert!(
        String::from_utf8_lossy(&by_env.stdout).contains(&b[..8]),
        "{by_env:?}"
    );

    let outside = run(&daemon, None, &["swarm", "peers"], "");
    assert_eq!(outside.status.code(), Some(2), "{outside:?}");
}

/// Kimi Code와 Codex도 같은 판에 선다. Codex는 패치 하나로 여러 파일을 알리고, Kimi는
/// 도구 호출 뒤가 아니라 다음 프롬프트 제출 때 알림을 받는다. 동료가 고치는 파일을
/// 처음 여는 쪽은 그 사실을 먼저 듣는다.
#[test]
fn kimi_and_codex_terminals_take_part_with_their_own_hook_shapes() {
    let daemon = DaemonProc::spawn("swarm-clis", Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let kimi = live_shell(&mut control);
    let codex = live_shell(&mut control);
    let repo = tempfile::tempdir().expect("repo");
    std::fs::create_dir(repo.path().join(".git")).expect(".git");
    let cwd = repo.path().to_str().expect("utf-8 path");

    // Kimi가 상대 경로로 두 파일을 고친다(`path` 열쇠).
    for file in ["src/a.rs", "src/b.rs"] {
        let edit = json!({
            "hook_event_name": "PostToolUse", "session_id": "k1", "cwd": cwd,
            "tool_name": "Edit", "tool_input": { "path": file, "old_string": "x" },
            "tool_call_id": "c1", "tool_output": "ok",
        });
        assert_eq!(hook(&daemon, Some(&kimi), "kimi", edit), None);
    }

    // Codex의 패치가 그 둘을 함께 고친다 — Kimi 터미널에 파일마다 알림이 붙는다.
    let patch = "*** Begin Patch\n*** Update File: src/a.rs\n@@\n-x\n+y\n\
                 *** Update File: src/b.rs\n@@\n-x\n+y\n*** End Patch";
    let patched = json!({
        "hook_event_name": "PostToolUse", "session_id": "t1", "cwd": cwd,
        "tool_name": "apply_patch", "tool_input": { "command": patch },
    });
    // Codex는 그 파일들을 처음 만졌다 — Kimi가 고치던 중이라는 것을 이 응답으로 듣는다.
    let (event, context) =
        hook(&daemon, Some(&codex), "codex", patched).expect("codex is warned at once");
    assert_eq!(event, "PostToolUse");
    assert!(
        context.contains(&format!("kimi {}", &kimi[..8])) && context.contains("recently"),
        "{context}"
    );
    for _ in 0..2 {
        let event = control
            .wait_event("intervention.reported", Duration::from_secs(5))
            .expect("one notice per file on the Kimi terminal");
        assert_eq!(event["notification_type"], "swarm_file_edited", "{event}");
        assert_eq!(event["pty_session_id"], json!(kimi), "{event}");
        assert!(
            event["detail"]
                .as_str()
                .is_some_and(|d| d.starts_with(&format!("codex {}", &codex[..8]))),
            "{event}"
        );
    }

    // Kimi의 도구 호출 뒤 hook은 알림을 꺼내지 않는다(그 CLI가 읽지 않는다) …
    let bash = json!({
        "hook_event_name": "PostToolUse", "session_id": "k1", "cwd": cwd,
        "tool_name": "Bash", "tool_input": { "command": "ls" },
    });
    assert_eq!(hook(&daemon, Some(&kimi), "kimi", bash), None);
    // … 다음 프롬프트 제출 때 둘 다 받는다. 그 뒤에는 비어 있다.
    let prompt = json!({ "hook_event_name": "UserPromptSubmit", "session_id": "k1", "cwd": cwd });
    let (event, context) =
        hook(&daemon, Some(&kimi), "kimi", prompt.clone()).expect("kimi is told at its prompt");
    assert_eq!(event, "UserPromptSubmit");
    assert!(
        context.contains(&format!("{cwd}/src/a.rs"))
            && context.contains(&format!("{cwd}/src/b.rs")),
        "{context}"
    );
    assert_eq!(hook(&daemon, Some(&kimi), "kimi", prompt), None);
}

/// MiniMax Code는 hook에 터미널의 환경 변수를 넘기지 않는다. 그 터미널의 셸 아래에서
/// 돈 hook은 조상 pid로 제 터미널을 찾아 같은 판에 선다.
#[cfg(unix)]
#[test]
fn a_hook_without_terminal_env_is_matched_by_its_shell_ancestor() {
    let daemon = DaemonProc::spawn("swarm-mcode", Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let repo = tempfile::tempdir().expect("repo");
    std::fs::create_dir(repo.path().join(".git")).expect(".git");
    let cwd = repo.path().to_str().expect("utf-8 path");

    // 진짜 셸 터미널 — 그 안에서 친 명령의 조상에 이 셸이 있다.
    let mut request = launch_request("shell", &[], "1048576");
    request["program"] = json!("/bin/sh");
    request["env_overrides"] = json!({ "HISTFILE": "/dev/null" });
    let launch = control.request("workload.launch", request).expect("sh");
    assert_eq!(launch["state"], "RUNNING", "{launch}");
    let mcode: String = launch["session_id"].as_str().expect("session id").into();
    let attach = control
        .request(
            "session.attach",
            json!({ "session_id": mcode, "view_id": common::uuid_v4(), "access": "writer" }),
        )
        .expect("attach");
    let epoch = attach["epoch"].as_str().expect("epoch").to_string();

    // mcode가 하듯 터미널 환경 변수를 뺀 채로 hook을 돌린다. 출력은 파일로 받는다.
    let mut round = 0;
    let mut hook_in_shell = |control: &mut Client, payload: Value| -> String {
        round += 1;
        let input = repo.path().join(format!("in{round}.json"));
        let output = repo.path().join(format!("out{round}"));
        let done = repo.path().join(format!("done{round}"));
        std::fs::write(&input, payload.to_string()).expect("payload");
        let line = format!(
            "env -u IYAGI_SESSION_ID -u IYAGI_WORKLOAD_ID '{}' --data-dir '{}' hook --agent mcode \
             < '{}' > '{}'; : > '{}'\n",
            common::daemon_bin(),
            daemon.data_dir.display(),
            input.display(),
            output.display(),
            done.display(),
        );
        control
            .request(
                "session.input",
                json!({ "session_id": mcode, "epoch": epoch, "input_id": format!("hook{round}"),
                        "data_b64": common::b64(line.as_bytes()) }),
            )
            .expect("type the hook command");
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        while !done.exists() {
            assert!(
                std::time::Instant::now() < deadline,
                "the shell did not run the hook"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        std::fs::read_to_string(&output).expect("hook output")
    };

    // MiniMax Code의 write: 소문자 도구 이름, `path` 열쇠.
    let wrote = json!({
        "hook_event_name": "PostToolUse", "session_id": "m1", "cwd": cwd,
        "tool_name": "write", "tool_input": { "path": "src/m.rs", "content": "x" },
    });
    assert_eq!(hook_in_shell(&mut control, wrote), "");

    // 다른 터미널이 그 파일을 고친다 — 알림이 셸 터미널에 붙는다(조상으로 가려냈다).
    let claude = live_shell(&mut control);
    let file = format!("{cwd}/src/m.rs");
    let warned = post_tool_use(
        &daemon,
        Some(&claude),
        cwd,
        "Edit",
        json!({ "file_path": file }),
    )
    .expect("the newcomer hears that mcode is editing the file");
    assert!(
        warned.contains(&format!("mcode {}", &mcode[..8])),
        "{warned}"
    );
    let event = control
        .wait_event("intervention.reported", Duration::from_secs(5))
        .expect("a notice on the shell terminal");
    assert_eq!(event["notification_type"], "swarm_file_edited", "{event}");
    assert_eq!(event["pty_session_id"], json!(mcode), "{event}");

    // mcode의 다음 도구 호출이 그 알림을 컨텍스트로 받는다.
    let next = json!({
        "hook_event_name": "PostToolUse", "session_id": "m1", "cwd": cwd,
        "tool_name": "bash", "tool_input": { "command": "ls" },
    });
    let out = hook_in_shell(&mut control, next);
    let parsed: Value = serde_json::from_str(out.trim()).expect("hook output is JSON");
    assert_eq!(parsed["hookSpecificOutput"]["hookEventName"], "PostToolUse");
    let context = parsed["hookSpecificOutput"]["additionalContext"]
        .as_str()
        .expect("context");
    assert!(
        context.contains(&format!("claude {}", &claude[..8])) && context.contains(&file),
        "{context}"
    );
}

/// OpenCode에는 hook이 없다 — iyagi가 주입하는 플러그인(`session.mjs`)의
/// `tool.execute.after`가 같은 보고를 하고, 받은 알림을 도구 결과 끝에 붙인다.
/// 진짜 플러그인 파일을 node로 돌린다(node가 없으면 건너뛴다).
#[test]
fn the_opencode_plugin_reports_touches_and_appends_notes_to_the_tool_result() {
    if Command::new("node").arg("--version").output().is_err() {
        eprintln!("skipped: node is not on PATH");
        return;
    }
    let daemon = DaemonProc::spawn("swarm-opencode", Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let opencode = live_shell(&mut control);
    let claude = live_shell(&mut control);
    let repo = tempfile::tempdir().expect("repo");
    std::fs::create_dir(repo.path().join(".git")).expect(".git");
    let cwd = repo.path().to_str().expect("utf-8 path");
    let file = format!("{cwd}/src/o.rs");

    let plugin = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/opencode_integration/session.mjs"
    );
    let driver = repo.path().join("drive.mjs");
    std::fs::write(
        &driver,
        format!(
            r#"import plugin from {plugin:?};
const hooks = await plugin({{ client: {{ session: {{ get: async () => ({{ data: {{ id: "ses_a" }} }}) }} }}, directory: {cwd:?} }});
const call = JSON.parse(process.argv[2]);
// 진짜 OpenCode처럼 도구 호출 앞에 입력이 온다: 첫 번째는 SessionStart, 두 번째는 UserPromptSubmit으로 보고된다.
// 입력 보고가 알림을 꺼내면 플러그인이 그 출력을 읽지 않아 알림이 사라진다(진짜 실행에서 난 결함).
await hooks["chat.message"]({{ sessionID: "ses_a" }});
await hooks["chat.message"]({{ sessionID: "ses_a" }});
const result = {{ title: "t", output: "RESULT", metadata: {{}} }};
await hooks["tool.execute.after"]({{ tool: call.tool, sessionID: "ses_a", callID: "c1", args: call.args }}, result);
process.stdout.write(result.output);
"#
        ),
    )
    .expect("driver");
    let tool = |name: &str, args: Value| -> String {
        let output = Command::new("node")
            .arg(&driver)
            .arg(json!({ "tool": name, "args": args }).to_string())
            .env("IYAGI_DAEMON_BIN", common::daemon_bin())
            .env("IYAGI_DATA_DIR", &daemon.data_dir)
            .env("IYAGI_SESSION_ID", &opencode)
            .env("IYAGI_WORKLOAD_ID", common::uuid_v4())
            .output()
            .expect("node");
        assert!(output.status.success(), "{output:?}");
        String::from_utf8(output.stdout).expect("utf-8")
    };

    // OpenCode가 파일을 고친다 — 결과는 그대로다.
    assert_eq!(
        tool(
            "edit",
            json!({ "filePath": file, "oldString": "a", "newString": "b" })
        ),
        "RESULT"
    );
    // Claude가 같은 파일을 고친다: OpenCode가 고치던 중이라는 것을 듣고, 알림이 OpenCode로 간다.
    let warned = post_tool_use(
        &daemon,
        Some(&claude),
        cwd,
        "Edit",
        json!({ "file_path": file }),
    )
    .expect("claude hears that opencode is editing the file");
    assert!(
        warned.contains(&format!("opencode {}", &opencode[..8])),
        "{warned}"
    );
    let event = control
        .wait_event("intervention.reported", Duration::from_secs(5))
        .expect("a notice on the OpenCode terminal");
    assert_eq!(event["pty_session_id"], json!(opencode), "{event}");

    // OpenCode의 다음 도구 결과 끝에 알림이 붙는다. 그다음 결과는 다시 그대로다.
    let noted = tool("bash", json!({ "command": "ls" }));
    assert!(noted.starts_with("RESULT\n\n[iyagi swarm]"), "{noted}");
    assert!(
        noted.contains(&format!("claude {}", &claude[..8])) && noted.contains(&file),
        "{noted}"
    );
    assert_eq!(tool("bash", json!({ "command": "ls" })), "RESULT");
}
