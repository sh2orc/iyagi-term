//! 자동 입력 규칙은 자기가 남긴 글자 위에 다시 쓰지 않는다(`automation`의 "치다 만 입력" 보류 가운데
//! 규칙이 남긴 글에 대한 것). 위임 규칙은 화면 상태를 보지 않고 입력하지만, 글자를 쓴 뒤 Enter를
//! 보내지 못했을 때 같은 글을 그 아래에 또 쓰면 두 번 겹친 글이 한 번에 제출된다.
//!
//! * 글자는 썼는데 Enter를 보내지 못하면(`left-unsent`) 다음 보냄은 사람이 그 줄을 보내거나 지울 때까지
//!   보류된다. "지금 보내기"도 뚫지 못한다.
//! * 사람이 그 줄을 처리하면 규칙은 자기 글을 한 번만 다시 쓴다.
//! * 규칙은 사람의 글을 지우지도 덮어쓰지도 않는다 — 지우는 키를 치지 않으므로 사람이 쓴 글은 그대로다.
//! * "입력 후 Enter 누르기"를 끈 규칙이 글자만 남긴 경우도 같다.
#![cfg(unix)]

mod common;

use common::{b64, uuid_v4, Client, DaemonProc};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

const SETTLE: Duration = Duration::from_secs(30);

/// 가짜 AI CLI의 입력 칸. `READY`를 찍고 첫 덩어리(규칙의 글)를 `READ1[…]`로 보여 주고, 읽기를 멈춘
/// CLI처럼 터미널을 줄 단위 모드로 되돌린다 — 그래서 규칙의 Enter는 쓰이지 못한다(`left-unsent`).
/// 2초 뒤 다시 키 단위 모드로 돌아와(`AGAIN`) 읽은 것을 `READ[…]`로 보여 준다. Enter만 단독으로 오면
/// `READ[]`다. 바깥 `sh -c '…'`에 그대로 들어가므로 작은따옴표를 쓰지 않는다.
const FAKE_CLI: &str = "printf READY; \
     first=$(dd bs=4096 count=1 2>/dev/null | tr -d \"\\r\\n\"); printf \"READ1[%s]\" \"$first\"; \
     stty icanon; sleep 2; stty -icanon; printf AGAIN; \
     n=0; while [ $n -lt 20000 ]; do n=$((n+1)); \
       chunk=$(dd bs=4096 count=1 2>/dev/null | tr -d \"\\r\\n\"); printf \"READ[%s]\" \"$chunk\"; \
     done";

/// 잠깐 멈춘 AI CLI: `READY`를 찍고 5초 동안 입력을 읽지 않다가(바쁜 mcode의 막힌 이벤트 루프처럼) 읽은
/// 덩어리를 `READ[…]`로 보여 준다. Enter만 따로 오면 `READ[]`다.
const FROZEN_CLI: &str = "printf READY; sleep 5; \
     n=0; while [ $n -lt 20000 ]; do n=$((n+1)); \
       chunk=$(dd bs=4096 count=1 2>/dev/null | tr -d \"\\r\\n\"); printf \"READ[%s]\" \"$chunk\"; \
     done";

/// 가짜 AI CLI 하나를 띄운 데몬과, 고정 글 "rule-payload"를 보내는 규칙. 끝나면 CLI를 치운다(실패해도).
struct Prompt {
    control: Client,
    session: String,
    rule: Value,
    cli_pid: u64,
    _daemon: DaemonProc,
}

impl Drop for Prompt {
    fn drop(&mut self) {
        let _ = std::process::Command::new("kill")
            .arg(self.cli_pid.to_string())
            .stderr(std::process::Stdio::null())
            .status();
    }
}

/// CLI를 띄워 입력 칸이 준비될 때까지 기다린 뒤 규칙을 만든다(아직 보내지 않는다).
fn spawn_prompt(tag: &str, submit: bool) -> Prompt {
    spawn_cli(tag, submit, FAKE_CLI)
}

/// `script`를 가짜 AI CLI로 띄운다 — 나머지는 [`spawn_prompt`]와 같다.
fn spawn_cli(tag: &str, submit: bool, script: &str) -> Prompt {
    let dir = std::env::temp_dir().join(format!("iyagi-unsent-claude-{}", uuid_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let claude = dir.join("claude");
    std::os::unix::fs::symlink("/bin/sh", &claude).unwrap();
    let daemon = DaemonProc::spawn(tag, Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    launch["argv"] = json!([
        "-c",
        format!(
            "stty -icanon -echo; exec '{}' -c '{}'",
            claude.display(),
            script
        )
    ]);
    let launched = control.request("workload.launch", launch).unwrap();
    assert_eq!(launched["state"], "RUNNING", "{launched}");
    let session = launched["session_id"].as_str().unwrap().to_string();
    let workload = launched["workload_id"].clone();
    let deadline = Instant::now() + SETTLE;
    let cli_pid = loop {
        if let Some(pid) = common::snapshot_workload(&mut control, &workload)
            .and_then(|workload| workload["agent"]["pid"].as_u64())
        {
            break pid;
        }
        assert!(
            Instant::now() < deadline,
            "the fake claude was never detected"
        );
        std::thread::sleep(Duration::from_millis(100));
    };
    // CLI는 이미 실행됐다 — 링크는 더 필요 없다.
    let _ = std::fs::remove_dir_all(&dir);
    wait_records(&mut control, &session, "READY", 1);
    let rule = control
        .request(
            "automation.create",
            json!({
                "spec": {
                    "target": { "kind": "sessions", "session_ids": [session] },
                    "agents": [],
                    "trigger": { "kind": "every", "interval_ms": 3_600_000 },
                    "text": "rule-payload",
                    "submit": submit
                }
            }),
        )
        .unwrap()["rule"]
        .clone();
    Prompt {
        control,
        session,
        rule,
        cli_pid,
        _daemon: daemon,
    }
}

fn fire_now(control: &mut Client, rule: &Value) {
    control
        .request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": "fire_now" }),
        )
        .expect("fire_now");
}

fn attach_writer(control: &mut Client, session: &str) -> (String, String) {
    let view = uuid_v4();
    let attach = control
        .request(
            "session.attach",
            json!({ "session_id": session, "view_id": view, "access": "writer" }),
        )
        .expect("attach");
    let epoch = attach["epoch"].as_str().expect("epoch").to_string();
    (view, epoch)
}

/// 사람이 직접 친다(`session.input`).
fn send_input(control: &mut Client, session: &str, epoch: &str, view: &str, text: &str) {
    control
        .request(
            "session.input",
            json!({
                "session_id": session,
                "epoch": epoch,
                "view_id": view,
                "input_id": uuid_v4(),
                "data_b64": b64(text.as_bytes()),
            }),
        )
        .expect("session.input");
}

/// `automation.changed` 중 `change`인 것을 기다린다. `forbid`가 먼저 오면 실패.
fn wait_change(control: &mut Client, change: &str, forbid: &[&str]) -> Value {
    let deadline = Instant::now() + SETTLE;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let Some(event) = control.wait_event("automation.changed", remaining) else {
            let list = control.request("automation.list", json!({})).unwrap();
            panic!("no `{change}` automation event within {SETTLE:?}; engine view: {list:?}");
        };
        let seen = event["change"].as_str().unwrap_or_default();
        assert!(
            !forbid.contains(&seen),
            "`{seen}` arrived before `{change}`: {event}"
        );
        if seen == change {
            return event;
        }
    }
}

/// CLI가 읽은 것 가운데 `query`를 담은 출력의 수.
fn records(control: &mut Client, session: &str, query: &str) -> usize {
    control
        .request(
            "session.search",
            json!({ "session_id": session, "query": query }),
        )
        .unwrap()["matches"]
        .as_array()
        .unwrap()
        .len()
}

/// 저널에서 `query`를 담은 출력이 `count`개 이상이 될 때까지 기다린다.
fn wait_records(control: &mut Client, session: &str, query: &str, count: usize) -> usize {
    let deadline = Instant::now() + SETTLE;
    loop {
        let found = records(control, session, query);
        if found >= count {
            return found;
        }
        assert!(
            Instant::now() < deadline,
            "`{query}` reached the journal only {found} times, expected {count}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn fires(control: &mut Client, rule: &Value) -> u64 {
    let list = control.request("automation.list", json!({})).unwrap();
    let rule = list["rules"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["rule_id"] == rule["rule_id"])
        .expect("the rule is listed");
    rule["targets"][0]["fires"].as_u64().unwrap()
}

/// 사람이 친 `keys`가 CLI에 닿을 때까지 기다린다(출력이 하나 더 생긴다).
fn person_types(prompt: &mut Prompt, view: &str, epoch: &str, keys: &str) {
    let before = records(&mut prompt.control, &prompt.session, "READ[");
    send_input(&mut prompt.control, &prompt.session, epoch, view, keys);
    wait_records(&mut prompt.control, &prompt.session, "READ[", before + 1);
}

/// 규칙이 "치다 만 입력"으로 보류되기를 기다린다. 다른 이유의 잠깐 보류는 지나가되, 그 전에 규칙이
/// 또 쓰거나(`fired`) 실패하면 그 자리에서 실패한다.
fn wait_unsent_hold(control: &mut Client) -> Value {
    let deadline = Instant::now() + SETTLE;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let Some(event) = control.wait_event("automation.changed", remaining) else {
            let list = control.request("automation.list", json!({})).unwrap();
            panic!("no `unsent-input` hold within {SETTLE:?}; engine view: {list:?}");
        };
        match event["change"].as_str().unwrap_or_default() {
            "held" if event["reason_code"] == "unsent-input" => return event,
            "held" => {}
            "failed" => panic!("the rule failed instead of waiting: {event}"),
            other => panic!(
                "`{other}` (the rule wrote again) arrived before the `unsent-input` hold: {event}"
            ),
        }
    }
}

/// Enter를 쓰지 못한 규칙(`left-unsent`)이 다시 보내려 할 때 "치다 만 입력"으로 보류되기까지.
fn left_unsent_then_held(tag: &str) -> (Prompt, Value) {
    let mut prompt = spawn_prompt(tag, true);
    fire_now(&mut prompt.control, &prompt.rule);
    let failure = wait_change(&mut prompt.control, "failed", &["fired", "held"]);
    let failed_at = Instant::now();
    assert_eq!(failure["reason_code"], "left-unsent", "{failure}");
    assert_eq!(fires(&mut prompt.control, &prompt.rule), 0);
    wait_records(&mut prompt.control, &prompt.session, "AGAIN", 1);
    assert_eq!(
        records(&mut prompt.control, &prompt.session, "rule-payload"),
        1
    );
    // 같은 터미널에 잇달아 치지 않는 시간(3초)이 지나면 보낼 수 있다 — CLI도 다시 읽는다. 그래도 규칙은
    // 자기가 남긴 글 아래에 또 쓰지 않고 보류한다.
    std::thread::sleep(
        (failed_at + Duration::from_millis(4_000)).saturating_duration_since(Instant::now()),
    );
    fire_now(&mut prompt.control, &prompt.rule);
    let held = wait_unsent_hold(&mut prompt.control);
    std::thread::sleep(Duration::from_millis(700));
    assert_eq!(
        records(&mut prompt.control, &prompt.session, "rule-payload"),
        1,
        "the rule typed under its own text"
    );
    (prompt, held)
}

/// 글자는 썼는데 Enter를 보내지 못한 규칙은 그 글이 줄에 남아 있는 동안 다시 쓰지 않는다. 사람이 그
/// 줄을 지우면(Ctrl-U) 자기 글을 한 번만 다시 쓰고 Enter까지 보낸다.
#[test]
fn a_rule_does_not_type_under_its_own_unsent_text() {
    let (mut prompt, held) = left_unsent_then_held("automation-unsent-waits");
    assert_eq!(held["text"], "rule-payload", "{held}");
    assert_eq!(fires(&mut prompt.control, &prompt.rule), 0);

    // 보류는 저절로 풀리지 않는다 — "지금 보내기"를 또 눌러도 이유만 다시 보인다.
    fire_now(&mut prompt.control, &prompt.rule);
    wait_unsent_hold(&mut prompt.control);

    // 사람이 그 줄을 지운다. 지우는 키는 사람이 친 것 — 규칙은 치지 않는다.
    let (view, epoch) = attach_writer(&mut prompt.control, &prompt.session);
    person_types(&mut prompt, &view, &epoch, "\x15");

    // 이제 규칙 글을 한 번만 다시 쓰고 Enter를 보낸다.
    let enters = records(&mut prompt.control, &prompt.session, "READ[]");
    fire_now(&mut prompt.control, &prompt.rule);
    let fired = wait_change(&mut prompt.control, "fired", &["held", "failed"]);
    assert_eq!(fired["text"], "rule-payload", "{fired}");
    wait_records(&mut prompt.control, &prompt.session, "READ[]", enters + 1);
    std::thread::sleep(Duration::from_millis(500));
    let payload = records(&mut prompt.control, &prompt.session, "rule-payload");
    assert_eq!(payload, 2, "READ1[…] and one new READ[…]: {payload}");
    assert_eq!(
        records(&mut prompt.control, &prompt.session, "payloadrule"),
        0
    );
    assert_eq!(fires(&mut prompt.control, &prompt.rule), 1);
}

/// 규칙이 기다리는 동안 사람이 쓴 글은 그대로 CLI에 닿는다 — 규칙은 사람의 글을 지우거나 거기에
/// 붙여 쓰지 않는다. 사람이 Enter로 보내면 규칙은 그 뒤에 자기 글을 한 번 쓴다.
#[test]
fn a_person_s_text_is_never_erased_or_joined_while_the_rule_waits() {
    let (mut prompt, _held) = left_unsent_then_held("automation-unsent-person");
    let (view, epoch) = attach_writer(&mut prompt.control, &prompt.session);
    person_types(&mut prompt, &view, &epoch, "by-hand");
    // 사람이 쓰는 중에도 규칙은 또 쓰지 않는다.
    fire_now(&mut prompt.control, &prompt.rule);
    wait_unsent_hold(&mut prompt.control);

    // 사람이 자기 글을 보낸다(Enter). 줄에 남아 있던 규칙의 글과 함께 제출된다.
    person_types(&mut prompt, &view, &epoch, "\r");
    let enters = records(&mut prompt.control, &prompt.session, "READ[]");

    fire_now(&mut prompt.control, &prompt.rule);
    let fired = wait_change(&mut prompt.control, "fired", &["held", "failed"]);
    assert_eq!(fired["text"], "rule-payload", "{fired}");
    wait_records(&mut prompt.control, &prompt.session, "READ[]", enters + 1);
    let session = prompt.session.clone();
    let hand = records(&mut prompt.control, &session, "by-hand");
    assert_eq!(hand, 1, "the person's text reached the CLI once: {hand}");
    assert_eq!(
        records(&mut prompt.control, &session, "by-handrule"),
        0,
        "the rule's text was glued to the person's"
    );
    assert_eq!(
        records(&mut prompt.control, &session, "rule-payloadby"),
        0,
        "the rule's text was glued to the person's"
    );
    assert_eq!(fires(&mut prompt.control, &prompt.rule), 1);
}

/// "입력 후 Enter 누르기"를 끈 규칙이 글자만 남겼다면, 사람이 그 줄을 처리하기 전에는 또 쓰지 않는다.
#[test]
fn text_typed_without_enter_is_not_typed_again_until_the_person_submits() {
    let mut prompt = spawn_prompt("automation-unsent-no-enter", false);
    fire_now(&mut prompt.control, &prompt.rule);
    let fired = wait_change(&mut prompt.control, "fired", &["held", "failed"]);
    let fired_at = Instant::now();
    assert_eq!(fired["text"], "rule-payload", "{fired}");
    wait_records(&mut prompt.control, &prompt.session, "AGAIN", 1);
    assert_eq!(
        records(&mut prompt.control, &prompt.session, "rule-payload"),
        1
    );
    assert_eq!(records(&mut prompt.control, &prompt.session, "READ[]"), 0);
    // 잇달아 치지 않는 시간(3초)이 지난 뒤 다시 보낸다 — 줄에 남은 첫 글 아래에 또 쓰지 않고 보류한다.
    std::thread::sleep(
        (fired_at + Duration::from_millis(4_000)).saturating_duration_since(Instant::now()),
    );

    fire_now(&mut prompt.control, &prompt.rule);
    wait_unsent_hold(&mut prompt.control);
    std::thread::sleep(Duration::from_millis(700));
    assert_eq!(
        records(&mut prompt.control, &prompt.session, "rule-payload"),
        1,
        "a second copy was typed under the first"
    );

    let (view, epoch) = attach_writer(&mut prompt.control, &prompt.session);
    person_types(&mut prompt, &view, &epoch, "\r");
    fire_now(&mut prompt.control, &prompt.rule);
    wait_change(&mut prompt.control, "fired", &["held", "failed"]);
    wait_records(&mut prompt.control, &prompt.session, "rule-payload", 2);
    assert_eq!(fires(&mut prompt.control, &prompt.rule), 2);
}

/// 글자를 쓴 뒤 CLI가 잠깐 멈춰 읽지 않아도(바쁜 mcode는 이벤트 루프가 20초쯤 멈췄다) 규칙은 Enter를
/// 버리지 않는다 — CLI가 글자를 읽고 그릴 때까지 기다렸다가 Enter를 따로 보낸다. 전에는 2초 뒤 Enter 앞
/// 검사가 읽지 않은 입력을 보고 막아 글자만 입력 칸에 남았다(`left-unsent`).
#[test]
fn a_rule_sends_enter_once_a_frozen_cli_reads_its_text() {
    let mut prompt = spawn_cli("automation-unsent-frozen", true, FROZEN_CLI);
    fire_now(&mut prompt.control, &prompt.rule);
    let fired = wait_change(&mut prompt.control, "fired", &["failed"]);
    assert_eq!(fired["text"], "rule-payload", "{fired}");
    wait_records(&mut prompt.control, &prompt.session, "READ[]", 1);
    assert_eq!(
        records(&mut prompt.control, &prompt.session, "READ[rule-payload]"),
        1
    );
    assert_eq!(fires(&mut prompt.control, &prompt.rule), 1);
}
