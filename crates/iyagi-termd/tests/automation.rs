//! `automation` — 자동 입력 규칙(automation/mod.rs).
//!
//! 계약:
//! * 출력 문구 조건: 문구가 새로 나타나면 사람이 친 뒤의 유예(5 s)가 지나고
//!   출력이 가라앉은 뒤 텍스트와 Enter를 입력한다(`fired`). 최대 횟수에 닿으면
//!   그 터미널은 끝나고, 고른 터미널이 모두 끝나면 규칙도 끝난다(`completed`).
//! * CLI hook이 그 터미널의 승인 요청을 알리면(PTY 환경 변수로 귀속) 보내지
//!   않고 한 번 알린다(`held`/`approval-pending`). 사람이 답하면 다시 보낸다.
//! * "응답이 끝나면" 조건: 차례 신호를 받기 전에는 보내지 않고 그렇다고
//!   보인다(`no-turn-signal`). CLI의 `Stop` hook이 그 터미널의 응답 끝을
//!   알리면(PTY 환경 변수로 귀속) 유예가 지난 뒤 보낸다.
//! * 자기 문구를 스스로 입력하는 규칙·없는 터미널을 겨누는 규칙은 만들어지지
//!   않는다.
//! * 데몬 재시작: 고른 터미널을 겨누던 규칙은 `daemon-restart`로 끝나고(PTY가
//!   함께 죽는다), 모든 터미널 규칙은 살아남는다.

mod common;

use serde_json::{json, Value};
use std::time::{Duration, Instant};

use common::{b64, uuid_v4, Client, DaemonProc};

const SETTLE: Duration = Duration::from_secs(30);

fn spawn(tag: &str) -> DaemonProc {
    DaemonProc::spawn(tag, Some(common::relaxed_admission(json!({}))))
}

/// 살아 있는 echo 픽스처 셸 — 입력을 그대로 출력으로 되돌린다.
fn live_echo_shell(control: &mut Client) -> String {
    let launch = control
        .request(
            "workload.launch",
            common::launch_request("shell", &["echo"], "1048576"),
        )
        .expect("shell launch");
    assert_eq!(launch["state"], "RUNNING", "shell launches never queue");
    launch["session_id"]
        .as_str()
        .expect("session id")
        .to_string()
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
            let list = control.request("automation.list", json!({}));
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

fn wait_journal(control: &mut Client, session: &str, needle: &str) {
    let deadline = Instant::now() + SETTLE;
    loop {
        let found = control
            .request(
                "session.search",
                json!({ "query": needle, "session_id": session }),
            )
            .expect("session.search")["matches"]
            .as_array()
            .is_some_and(|matches| !matches.is_empty());
        if found {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "`{needle}` never reached the journal"
        );
        std::thread::sleep(Duration::from_millis(200));
    }
}

fn create(control: &mut Client, spec: Value) -> Result<Value, Value> {
    control
        .request("automation.create", json!({ "spec": spec }))
        .map(|result| result["rule"].clone())
}

#[test]
fn output_phrase_rule_types_after_the_typing_grace_and_completes_at_max_runs() {
    let daemon = spawn("automation-fire");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    let (view, epoch) = attach_writer(&mut control, &session);

    let rule = create(
        &mut control,
        json!({
            "name": "next step",
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "output", "phrase": "READY-FOR-NEXT" },
            "text": "ping-from-rule",
            "submit": true,
            "max_fires": 1,
            "pause_on_user_input": true,
        }),
    )
    .expect("automation.create");
    assert_eq!(rule["status"], "active", "{rule}");
    assert_eq!(rule["targets"][0]["phase"], "watching", "{rule}");
    let rule_id = rule["rule_id"].as_str().expect("rule id").to_string();

    // 에코 픽스처가 입력을 출력으로 돌려준다 — 문구가 화면에 나타난다. 이
    // 입력은 사람이 친 것이므로 유예가 지나기 전에는 보내지 않는다.
    let typed_at = Instant::now();
    send_input(&mut control, &session, &epoch, &view, "READY-FOR-NEXT\r");
    let fired = wait_change(&mut control, "fired", &["held", "failed", "paused"]);
    assert!(
        typed_at.elapsed() >= Duration::from_millis(4_500),
        "fired {:?} after the person typed — inside the typing grace",
        typed_at.elapsed()
    );
    assert_eq!(fired["rule_id"], json!(rule_id));
    assert_eq!(fired["session_id"], json!(session));
    assert_eq!(fired["text"], "ping-from-rule");
    assert_eq!(fired["name"], "next step");

    let done = wait_change(&mut control, "target_done", &["fired"]);
    assert_eq!(done["reason_code"], "max-fires", "{done}");
    let ended = wait_change(&mut control, "ended", &["fired"]);
    assert_eq!(ended["reason_code"], "completed", "{ended}");

    // 텍스트가 실제로 PTY에 들어갔다(에코가 돌려준 출력).
    wait_journal(&mut control, &session, "ping-from-rule");

    let list = control
        .request("automation.list", json!({}))
        .expect("automation.list");
    let listed = &list["rules"][0];
    assert_eq!(listed["status"], "ended", "{list}");
    assert_eq!(listed["ended_reason"], "completed", "{list}");
    assert_eq!(listed["targets"][0]["fires"], 1, "{list}");
    assert_eq!(listed["targets"][0]["phase"], "done", "{list}");
    assert!(listed["targets"][0]["last_fired_at_ms"].is_u64(), "{list}");
    let history = list["history"].as_array().expect("history");
    assert_eq!(history[0]["change"], "ended", "newest first: {list}");
    assert!(history.iter().any(|event| event["change"] == "fired"));
}

#[test]
fn a_hook_approval_request_holds_the_rule_until_the_person_answers() {
    let daemon = spawn("automation-held");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    let (view, epoch) = attach_writer(&mut control, &session);

    create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "output", "phrase": "NEXT-STEP" },
            "text": "go on",
            "submit": true,
        }),
    )
    .expect("automation.create");
    send_input(&mut control, &session, &epoch, &view, "NEXT-STEP\r");
    // 에코가 먼저 지나가게 둔다(사람의 입력은 이전 승인 요청을 지운다).
    std::thread::sleep(Duration::from_millis(500));

    // Claude의 권한 요청 hook — PTY 환경 변수로 이 터미널에 귀속된다.
    control
        .request(
            "intervention.report",
            json!({
                "report_id": uuid_v4(),
                "kind": "permission",
                "title": "Claude needs your permission to use Bash",
                "source": "claude-code-hook",
                "pty_session_id": session,
            }),
        )
        .expect("intervention.report");

    let held = wait_change(&mut control, "held", &["fired"]);
    assert_eq!(held["reason_code"], "approval-pending", "{held}");
    assert_eq!(held["session_id"], json!(session));
    assert_eq!(held["text"], "go on");
    let list = control
        .request("automation.list", json!({}))
        .expect("automation.list");
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["phase"], "held", "{list}");
    assert_eq!(target["reason_code"], "approval-pending", "{list}");
    assert_eq!(target["fires"], 0, "{list}");

    // 사람이 메뉴에 답했다 — 보류가 풀리고, 유예가 지나면 보낸다.
    send_input(&mut control, &session, &epoch, &view, "y\r");
    let fired = wait_change(&mut control, "fired", &["failed"]);
    assert_eq!(fired["text"], "go on");
    wait_journal(&mut control, &session, "go on");
}

#[test]
fn an_agent_done_rule_answers_the_turn_end_a_cli_hook_reports() {
    let daemon = spawn("automation-turn");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    let (view, epoch) = attach_writer(&mut control, &session);
    // 사람이 프롬프트를 제출했다(에코가 화면에 돌려준다).
    send_input(&mut control, &session, &epoch, &view, "first-prompt\r");
    wait_journal(&mut control, &session, "first-prompt");

    create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "agent_done" },
            "text": "next-turn-please",
            "submit": true,
            "max_fires": 1,
        }),
    )
    .expect("automation.create");

    // 차례 신호(상태 보고·hook)가 없으면 보내지 않고 그렇다고 보인다.
    std::thread::sleep(Duration::from_millis(1_500));
    let list = control
        .request("automation.list", json!({}))
        .expect("automation.list");
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["phase"], "watching", "{list}");
    assert_eq!(target["reason_code"], "no-turn-signal", "{list}");
    assert_eq!(target["fires"], 0, "{list}");

    // CLI의 Stop hook — PTY 환경 변수로 이 터미널에 귀속된다.
    let report = control
        .request(
            "agent_session.report",
            json!({
                "agent": "codex",
                "session_id": "019a7d3c-5f1e-7b20-9c4d-2e8f6a1b3c5d",
                "event": "stop",
                "pty_session_id": session,
                "source": "codex-hook",
            }),
        )
        .expect("agent_session.report");
    assert_eq!(report["recorded"], true, "{report}");

    let fired = wait_change(&mut control, "fired", &["held", "failed", "paused"]);
    assert_eq!(fired["text"], "next-turn-please");
    wait_journal(&mut control, &session, "next-turn-please");
    let done = wait_change(&mut control, "target_done", &["fired"]);
    assert_eq!(done["reason_code"], "max-fires", "{done}");
}

#[test]
fn self_triggering_rules_and_dead_targets_are_rejected() {
    let daemon = spawn("automation-reject");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);

    // 보낸 텍스트의 에코가 다시 조건을 채우면 끝없이 돈다.
    let err = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "output", "phrase": "Continue" },
            "text": "please continue",
            "submit": true,
        }),
    )
    .expect_err("text containing the trigger phrase is rejected");
    assert_eq!(err["code"], "INVALID_ARGUMENT", "{err}");
    // 같은 이유로 멈춤 문구도 텍스트에 들어 있으면 안 된다.
    let err = create(
        &mut control,
        json!({
            "target": { "kind": "all" },
            "trigger": { "kind": "every", "interval_ms": 60_000 },
            "text": "run until DONE",
            "submit": true,
            "stop_phrase": "done",
        }),
    )
    .expect_err("text containing the stop phrase is rejected");
    assert_eq!(err["code"], "INVALID_ARGUMENT", "{err}");
    // 너무 잦은 반복.
    let err = create(
        &mut control,
        json!({
            "target": { "kind": "all" },
            "trigger": { "kind": "every", "interval_ms": 1_000 },
            "text": "x",
            "submit": true,
        }),
    )
    .expect_err("an interval below the minimum is rejected");
    assert_eq!(err["code"], "INVALID_ARGUMENT", "{err}");
    // 없는 터미널.
    let err = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [uuid_v4()] },
            "trigger": { "kind": "idle", "quiet_ms": 60_000 },
            "text": "continue",
            "submit": true,
        }),
    )
    .expect_err("an unknown terminal is rejected");
    assert_eq!(err["code"], "INVALID_ARGUMENT", "{err}");

    let list = control
        .request("automation.list", json!({}))
        .expect("automation.list");
    assert!(
        list["rules"].as_array().is_some_and(Vec::is_empty),
        "{list}"
    );
}

#[test]
fn rules_persist_and_restart_ends_the_ones_bound_to_terminals() {
    let dir = tempfile::tempdir().expect("temp data dir");
    let data_dir = dir.path().to_path_buf();
    let config = Some(common::relaxed_admission(json!({})));
    let (bound_id, all_id) = {
        let mut first =
            DaemonProc::spawn_on(data_dir.clone(), "automation-restart-1", config.clone());
        let (mut control, _) = Client::control(&first.endpoint, &first.token);
        let session = live_echo_shell(&mut control);
        let bound = create(
            &mut control,
            json!({
                "target": { "kind": "sessions", "session_ids": [session] },
                "trigger": { "kind": "every", "interval_ms": 600_000 },
                "text": "status",
                "submit": true,
            }),
        )
        .expect("bound rule");
        let all = create(
            &mut control,
            json!({
                "name": "nudge agents",
                "target": { "kind": "all" },
                "agents": [],
                "trigger": { "kind": "idle", "quiet_ms": 600_000 },
                "text": "continue",
                "submit": true,
                "pause_on_user_input": true,
            }),
        )
        .expect("all-terminal rule");
        // 멈춰 둔 상태도 살아남는다.
        let paused = control
            .request(
                "automation.update",
                json!({ "rule_id": all["rule_id"], "action": "pause" }),
            )
            .expect("pause");
        assert_eq!(paused["rule"]["status"], "paused", "{paused}");
        // 멈춘 규칙은 고쳐도 멈춘 채다 — 저장만으로 다시 입력하기 시작하지 않는다.
        let mut edited_spec = paused["rule"]["spec"].clone();
        edited_spec["text"] = json!("keep going");
        let edited = control
            .request(
                "automation.update",
                json!({ "rule_id": all["rule_id"], "spec": edited_spec }),
            )
            .expect("edit a paused rule");
        assert_eq!(edited["rule"]["status"], "paused", "{edited}");
        assert_eq!(edited["rule"]["spec"]["text"], "keep going", "{edited}");
        first.kill();
        (bound["rule_id"].clone(), all["rule_id"].clone())
    };

    let second = DaemonProc::spawn_on(data_dir, "automation-restart-2", config);
    let (mut control, _) = Client::control(&second.endpoint, &second.token);
    let list = control
        .request("automation.list", json!({}))
        .expect("automation.list");
    let rules = list["rules"].as_array().expect("rules");
    let find = |id: &Value| {
        rules
            .iter()
            .find(|rule| &rule["rule_id"] == id)
            .unwrap_or_else(|| panic!("rule {id} survived the restart: {list}"))
    };
    let bound = find(&bound_id);
    assert_eq!(bound["status"], "ended", "{list}");
    assert_eq!(bound["ended_reason"], "daemon-restart", "{list}");
    let all = find(&all_id);
    assert_eq!(all["status"], "paused", "{list}");
    assert_eq!(all["spec"]["name"], "nudge agents");
    assert_eq!(all["spec"]["agents"], json!([]));
    assert_eq!(
        all["spec"]["text"], "keep going",
        "the edit persisted: {list}"
    );

    // 끝난 규칙은 고치면 다시 돈다(사라진 터미널 대신 모든 터미널로 바꿔서).
    let mut revived_spec = bound["spec"].clone();
    revived_spec["target"] = json!({ "kind": "all" });
    let revived = control
        .request(
            "automation.update",
            json!({ "rule_id": bound_id, "spec": revived_spec }),
        )
        .expect("edit an ended rule");
    assert_eq!(revived["rule"]["status"], "active", "{revived}");
    assert_eq!(revived["rule"]["ended_reason"], Value::Null, "{revived}");

    // 끝난 규칙도 재개하면 다시 산다(모든 터미널 규칙이라 대상이 필요 없다).
    let resumed = control
        .request(
            "automation.update",
            json!({ "rule_id": all_id, "action": "resume" }),
        )
        .expect("resume");
    assert_eq!(resumed["rule"]["status"], "active", "{resumed}");
    let deleted = control
        .request("automation.delete", json!({ "rule_id": bound_id }))
        .expect("delete");
    assert_eq!(deleted["deleted"], true);
    let again = control
        .request("automation.delete", json!({ "rule_id": bound_id }))
        .expect("delete twice");
    assert_eq!(again["deleted"], false);
}
