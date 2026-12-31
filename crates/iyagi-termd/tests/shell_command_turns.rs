//! 셸 명령(예약 명령·명령 팔레트)이 늦게 읽히는 동안 자동 입력 규칙이 같은 줄에 끼어들지 않는다.
//! 둘은 터미널 연결과 같은 길(`inject::type_versioned`)로 쓴다 — 연결의 시험은 `terminal_link.rs`에 있다.

#![cfg(unix)]

mod common;

use common::{Client, DaemonProc};
use serde_json::json;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const SETTLE: Duration = Duration::from_secs(30);
const COMMAND: &str = "echo the-command";

/// 줄 편집기처럼 글자마다 받아 되비추는 셸. 누가 `go`에 쓸 때까지 자식 없이 멈춰 입력을 읽지 않는다.
/// 제출된 줄은 `lines`에 쌓는다.
const LATE_SHELL: &str = r#"mkfifo "$1/go"; stty -icanon -echo min 1 time 0; printf 'READY\n'
read -r _ < "$1/go"; line=
while IFS= read -r -n 1 key; do
  if [ -n "$key" ]; then line="$line$key"; printf %s "$key"
  else printf '%s\n' "$line" >> "$1/lines"; printf '\n'; line=; fi
done"#;

/// `send`는 `COMMAND`를 보내고 끝까지 닿았는지 확인한다.
fn a_rule_waits_until_the_command_is_submitted(tag: &str, send: fn(&mut Client, &str)) {
    let dir = tempfile::tempdir().unwrap();
    let daemon = DaemonProc::spawn(tag, Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/bash");
    launch["argv"] = json!(["-c", LATE_SHELL, "bash", dir.path()]);
    let launched = control.request("workload.launch", launch).unwrap();
    let session = launched["session_id"].as_str().unwrap().to_owned();
    let deadline = Instant::now() + SETTLE;
    let ready = json!({ "session_id": session, "query": "READY" });
    while control.request("session.search", ready.clone()).unwrap()["matches"] == json!([]) {
        assert!(Instant::now() < deadline, "the shell never started");
        std::thread::sleep(Duration::from_millis(50));
    }
    let spec = json!({
        "target": { "kind": "sessions", "session_ids": [session] },
        "trigger": { "kind": "every", "interval_ms": 3_600_000 },
        "text": "from the rule", "submit": true
    });
    let created = control
        .request("automation.create", json!({ "spec": spec }))
        .unwrap();

    let (endpoint, token) = (daemon.endpoint.clone(), daemon.token.clone());
    let sending = std::thread::spawn(move || {
        let (mut control, _) = Client::control(&endpoint, &token);
        send(&mut control, &session);
    });
    // 명령을 친 지 쿨다운(3초)이 넘었지만 셸이 읽지 않아 Enter는 아직이다.
    std::thread::sleep(Duration::from_secs(5));
    let fire = json!({ "rule_id": created["rule"]["rule_id"], "action": "fire_now" });
    control.request("automation.update", fire).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let list = control.request("automation.list", json!({})).unwrap();
        let target = &list["rules"][0]["targets"][0];
        if target["reason_code"] == "cooldown" {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "the rule did not wait for the command: {target}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }

    std::fs::write(dir.path().join("go"), "\n").unwrap();
    sending.join().unwrap();
    let deadline = Instant::now() + SETTLE;
    let lines = loop {
        let lines = std::fs::read_to_string(dir.path().join("lines")).unwrap_or_default();
        if lines.contains("from the rule\n") {
            break lines;
        }
        assert!(Instant::now() < deadline, "the rule never typed: {lines:?}");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(lines, format!("{COMMAND}\nfrom the rule\n"));
}

#[test]
fn a_rule_waits_until_a_slow_scheduled_command_is_submitted() {
    a_rule_waits_until_the_command_is_submitted("schedule-then-rule", |control, session| {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        let fire_at_ms = now.as_millis() as u64 + 500;
        let request =
            json!({ "session_id": session, "command": COMMAND, "fire_at_ms": fire_at_ms });
        control.request("schedule.create", request).unwrap();
        let event = control.wait_event("schedule.fired", SETTLE).unwrap();
        assert_eq!(event["outcome"], "fired", "{event}");
    });
}

#[test]
fn a_rule_waits_until_a_slow_palette_command_is_submitted() {
    a_rule_waits_until_the_command_is_submitted("palette-then-rule", |control, session| {
        let preview = json!({
            "action": "preview", "session_id": session, "name": "Echo",
            "pattern": COMMAND, "values": {}
        });
        let ticket = control.request("terminal.palette", preview).unwrap()["ticket"].clone();
        let run = json!({
            "action": "execute", "session_id": session, "ticket": ticket, "risk_confirmed": true
        });
        let done = control.request("terminal.palette", run).unwrap();
        assert_eq!(done["outcome"], "sent", "{done}");
    });
}
