//! `automation` — 자동 입력 규칙(automation/mod.rs).
//!
//! 계약:
//! * 위임한 입력은 대상 PTY로 직접 보낸다. 보호 모드의 AI 입력은 승인 절차를 거친다.
//! * 출력 문구 조건: 문구가 새로 나타나면 사람이 친 뒤의 유예(5 s)가 지나고
//!   출력이 가라앉은 뒤 보낼 글을 알린다. 최대 횟수에 닿으면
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
/// AI CLI가 끝난 뒤의 셸 대신: 읽은 줄마다 `LINE[…]`을 찍는다(입력 모드와 무관하게 줄 단위로 읽는다).
const LINE_SHELL: &str =
    "exec /bin/sh -c 'while IFS= read -r l; do printf \"LINE[%s]\\n\" \"$l\"; done'";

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

#[cfg(unix)]
fn live_line_shell(control: &mut Client) -> String {
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    launch["argv"] = json!(["-c", LINE_SHELL]);
    control.request("workload.launch", launch).unwrap()["session_id"]
        .as_str()
        .unwrap()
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

/// 대상 터미널에 실제로 전송한 이벤트를 기다린다.
fn wait_fired(control: &mut Client, forbid: &[&str]) -> Value {
    wait_change(control, "fired", forbid)
}

fn create(control: &mut Client, spec: Value) -> Result<Value, Value> {
    control
        .request("automation.create", json!({ "spec": spec }))
        .map(|result| result["rule"].clone())
}

#[test]
fn create_deduplicates_an_identical_live_rule_across_connections() {
    let daemon = spawn("automation-create-duplicate");
    let (mut first, _) = Client::control(&daemon.endpoint, &daemon.token);
    let (mut second, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut first);
    let spec = json!({
        "name": "duplicate", "target": { "kind": "sessions", "session_ids": [session] },
        "trigger": { "kind": "idle", "quiet_ms": 300_000 }, "text": "continue", "submit": true
    });
    let barrier = std::sync::Barrier::new(2);
    let parallel_spec = spec.clone();
    let parallel_barrier = &barrier;
    let (left, right) = std::thread::scope(|scope| {
        let parallel = scope.spawn(move || {
            parallel_barrier.wait();
            create(&mut second, parallel_spec).unwrap()
        });
        barrier.wait();
        let local = create(&mut first, spec).unwrap();
        (local, parallel.join().unwrap())
    });
    assert_eq!(left["rule_id"], right["rule_id"]);
    let list = first.request("automation.list", json!({})).unwrap();
    assert_eq!(list["rules"].as_array().unwrap().len(), 1, "{list}");
}

#[cfg(unix)]
#[test]
fn queued_automation_input_does_not_complete_a_one_shot_rule() {
    let daemon = spawn("automation-queued");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    launch["argv"] = json!(["-c", "stty raw -echo; echo READY; exec sleep 30"]);
    let launched = control.request("workload.launch", launch).unwrap();
    let session = launched["session_id"].as_str().unwrap();
    let (view, epoch) = attach_writer(&mut control, session);
    wait_journal(&mut control, session, "READY");
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "pending-body", "submit": false, "max_fires": 1
        }),
    )
    .unwrap();

    // PTY 버퍼 크기는 OS마다 다르다. 읽지 않는 프로그램 앞에서 실제로 쓰기가 막힐 때까지 채운다.
    let filled = (0..16).any(|_| {
        let reply = control
            .request(
                "session.input",
                json!({
                    "session_id": session, "epoch": epoch, "view_id": view,
                    "input_id": uuid_v4(), "data_b64": b64(&[b'x'; 4096]),
                }),
            )
            .unwrap();
        reply["queued"] == true
    });
    assert!(filled, "PTY input did not stall");
    control
        .request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": "fire_now" }),
        )
        .unwrap();

    let event = wait_change(&mut control, "failed", &["fired", "target_done", "ended"]);
    assert_eq!(event["reason_code"], "delivery-unconfirmed", "{event}");
    let list = control.request("automation.list", json!({})).unwrap();
    let listed = &list["rules"][0];
    assert_eq!(listed["status"], "active");
    assert_eq!(listed["targets"][0]["reason_code"], "delivery-unconfirmed");
    assert_eq!(listed["targets"][0]["fires"], 0);
    assert!(listed["targets"][0]["last_fired_at_ms"].is_null());
}

#[test]
fn output_phrase_rule_fires_without_an_input_approval_delay_and_completes_at_max_runs() {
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
            // 옛 설정(직접 입력하면 멈춤·다시 시작)은 예전 범위 밖의 값이어도 받고, 아무것도 바꾸지 않는다.
            "pause_on_user_input": true,
            "resume_after_input_ms": 5,
        }),
    )
    .expect("automation.create");
    assert_eq!(rule["status"], "active", "{rule}");
    assert_eq!(rule["targets"][0]["phase"], "watching", "{rule}");
    let rule_id = rule["rule_id"].as_str().expect("rule id").to_string();

    // 에코 픽스처가 입력을 출력으로 돌려준다 — 문구가 화면에 나타난다. 이
    // 입력은 사람이 친 것이므로 유예가 지나기 전에는 알리지 않는다.
    send_input(&mut control, &session, &epoch, &view, "READY-FOR-NEXT\r");
    let fired = wait_change(&mut control, "fired", &["held", "failed", "paused"]);
    assert_eq!(fired["rule_id"], json!(rule_id));
    assert_eq!(fired["session_id"], json!(session));
    assert_eq!(fired["text"], "ping-from-rule");
    assert_eq!(fired["name"], "next step");

    let done = wait_change(&mut control, "target_done", &["failed", "paused"]);
    assert_eq!(done["reason_code"], "max-fires", "{done}");
    let ended = wait_change(&mut control, "ended", &["failed", "paused"]);
    assert_eq!(ended["reason_code"], "completed", "{ended}");

    // 보낼 글은 PTY에 들어가지 않았다(에코가 돌려주지 않았다).
    assert_typed_once(&mut control, &session, "ping-from-rule");

    let list = control
        .request("automation.list", json!({}))
        .expect("automation.list");
    let listed = &list["rules"][0];
    assert_eq!(listed["status"], "ended", "{list}");
    assert_eq!(listed["ended_reason"], "completed", "{list}");
    assert_eq!(listed["targets"][0]["fires"], 1, "{list}");
    assert_eq!(listed["targets"][0]["phase"], "done", "{list}");
    assert!(listed["targets"][0]["last_fired_at_ms"].is_u64(), "{list}");
    assert_eq!(
        listed["spec"]["resume_after_input_ms"], 5,
        "kept as stored: {list}"
    );
    let history = list["history"].as_array().expect("history");
    assert_eq!(history[0]["change"], "ended", "newest first: {list}");
    assert!(history
        .iter()
        .any(|event| event["change"] == "fired" && event["text"] == "ping-from-rule"));
}

#[test]
fn a_hook_approval_request_does_not_hold_a_delegated_rule() {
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

    let fired = wait_change(&mut control, "fired", &["held", "failed", "paused"]);
    assert_eq!(fired["session_id"], json!(session));
    assert_eq!(fired["text"], "go on");
    assert_typed_once(&mut control, &session, "go on");

    // 사람이 메뉴에 답했다 — 보류가 풀리고, 유예가 지나면 보낼 글을 알린다.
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

    let draft = wait_fired(&mut control, &["held", "failed", "paused"]);
    assert_eq!(draft["text"], "next-turn-please");
    let done = wait_change(&mut control, "target_done", &["fired"]);
    assert_eq!(done["reason_code"], "max-fires", "{done}");
    assert_typed_once(&mut control, &session, "next-turn-please");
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
fn a_failed_rule_restore_recovers_the_original_schedule_once() {
    let dir = tempfile::tempdir().unwrap();
    let config = Some(common::relaxed_admission(json!({})));
    let (rule_id, previous_session) =
        {
            let mut first = DaemonProc::spawn_on(
                dir.path().into(),
                "automation-before-restore",
                config.clone(),
            );
            let (mut control, _) = Client::control(&first.endpoint, &first.token);
            let session = live_echo_shell(&mut control);
            let rule = create(&mut control, json!({
            "target": { "kind": "all" }, "trigger": { "kind": "every", "interval_ms": 10_000 },
            "text": "restored-rule-input", "submit": true, "max_fires": 1
        })).unwrap();
            control
                .request(
                    "automation.update",
                    json!({ "rule_id": rule["rule_id"], "action": "fire_now" }),
                )
                .unwrap();
            let draft = wait_fired(&mut control, &["failed", "paused"]);
            assert_eq!(draft["session_id"], session);
            first.kill();
            (rule["rule_id"].clone(), session)
        };

    // Make just the first rule reads fail while preserving the stored row and history.
    let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
    db.execute_batch("ALTER TABLE automation_rules RENAME TO saved_rules")
        .unwrap();
    let second = DaemonProc::spawn_on(dir.path().into(), "automation-after-restore", config);
    let (mut control, _) = Client::control(&second.endpoint, &second.token);
    let error = control
        .request("automation.list", json!({}))
        .expect_err("an unreadable schedule must not appear empty");
    assert_eq!(error["code"], "BUSY", "{error}");
    assert_eq!(error["retryable"], true);
    let pause = control
        .request(
            "automation.update",
            json!({ "rule_id": rule_id, "action": "pause" }),
        )
        .expect_err("an unrestored rule must not be treated as missing");
    assert_eq!(pause["code"], "BUSY", "{pause}");
    let probe = control.request("automation.health", json!({})).unwrap();
    assert_eq!(probe["ready"], false);
    assert_eq!(probe["live"], true);
    assert!(matches!(
        probe["condition"].as_str(),
        Some("starting" | "restore_failed")
    ));
    db.execute_batch("ALTER TABLE saved_rules RENAME TO automation_rules")
        .unwrap();

    // No automation RPC should be needed to restart the schedule.
    let started = Instant::now();
    let session = live_echo_shell(&mut control);
    let draft = wait_fired(&mut control, &["failed", "paused"]);
    assert_eq!(draft["rule_id"], rule_id);
    assert_eq!(draft["session_id"], session);
    assert_eq!(
        control.request("automation.health", json!({})).unwrap()["ready"],
        true
    );
    assert!(started.elapsed() >= Duration::from_secs(10));
    assert_typed_once(&mut control, &session, "restored-rule-input");
    let list = control.request("automation.list", json!({})).unwrap();
    assert_eq!(list["rules"].as_array().unwrap().len(), 1);
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["session_id"], session);
    assert_eq!(target["fires"], 1);
    assert_eq!(target["phase"], "done");
    let drafted_sessions: Vec<_> = list["history"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|event| event["rule_id"] == rule_id && event["change"] == "fired")
        .map(|event| event["session_id"].as_str().unwrap())
        .collect();
    assert_eq!(drafted_sessions, [session, previous_session]);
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

/// 가짜 OpenAI 호환 서버: 받은 요청 본문을 모으고, 연결 확인에는 OK, 그 밖에는
/// 정해 둔 답을 차례로 준다(다 쓰면 HOLD).
struct FakeAi {
    base_url: String,
    requests: std::sync::Arc<std::sync::Mutex<Vec<(String, Value)>>>,
}

fn fake_ai(replies: &[&str]) -> FakeAi {
    let mut script: std::collections::VecDeque<String> =
        replies.iter().map(|reply| reply.to_string()).collect();
    fake_ai_with(move || {
        script
            .pop_front()
            .unwrap_or_else(|| "HOLD: the script ran out".into())
    })
}

fn fake_ai_with(mut next_reply: impl FnMut() -> String + Send + 'static) -> FakeAi {
    fake_ai_outcomes_with(move || Ok(next_reply()))
}

fn fake_ai_outcomes_with(
    mut next_outcome: impl FnMut() -> Result<String, (u16, u64)> + Send + 'static,
) -> FakeAi {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind fake AI");
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = std::sync::Arc::clone(&requests);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let mut reader = BufReader::new(stream);
            let mut head = String::new();
            let mut length = 0usize;
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    break;
                }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap_or(0);
                }
                head.push_str(&line);
                if line == "\r\n" {
                    break;
                }
            }
            let mut body = vec![0; length];
            if reader.read_exact(&mut body).is_err() {
                continue;
            }
            let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let system = body["messages"][0]["content"].as_str().unwrap_or_default();
            let outcome = if system.contains("connection test") {
                Ok("OK".to_string())
            } else {
                next_outcome()
            };
            seen.lock().unwrap().push((head, body));
            let (status, retry_after, answer) = match outcome {
                Ok(reply) => (
                    200,
                    None,
                    json!({
                        "choices": [{ "message": { "role": "assistant", "content": reply } }]
                    })
                    .to_string(),
                ),
                Err((status, retry_after)) => (
                    status,
                    Some(retry_after),
                    json!({"error":{"type":"insufficient_quota"}}).to_string(),
                ),
            };
            let retry = retry_after
                .map(|seconds| format!("Retry-After: {seconds}\r\n"))
                .unwrap_or_default();
            let status_text = if status == 200 {
                "OK"
            } else {
                "Too Many Requests"
            };
            let response = format!(
                "HTTP/1.1 {status} {status_text}\r\nContent-Type: application/json\r\n{retry}Content-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                answer.len()
            );
            let _ = reader.get_mut().write_all(response.as_bytes());
        }
    });
    FakeAi { base_url, requests }
}

/// 단일 설정을 읽어 목록에 추가하고 재시작해도 선택과 주소별 삭제 범위가 유지된다.
#[test]
fn saved_ai_connections_are_queryable_across_restart_and_clear_by_address() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("automation-ai.json");
    let first = json!({"base_url":"https://example.test/a", "model":"original", "has_key":false});
    let second =
        json!({"base_url":"https://example.test/b", "model":"other", "has_key":false, "label":"B"});
    let config = Some(common::relaxed_admission(json!({})));
    std::fs::write(&path, b"{").unwrap();
    {
        let mut daemon =
            DaemonProc::spawn_on(dir.path().to_owned(), "ai-settings-1", config.clone());
        let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
        client
            .request("automation.ai.get", json!({}))
            .expect_err("not an empty list");
        std::fs::write(&path, first.to_string()).unwrap();
        let old = client.request("automation.ai.get", json!({})).unwrap();
        assert_eq!(old["config"], first);
        assert_eq!(old["endpoints"], json!([first]));
        let created = client
            .request(
                "automation.ai.set",
                json!({
                    "mode":"create", "base_url":"https://example.test/b/chat/completions/",
                    "model":"other", "label":"B"
                }),
            )
            .unwrap();
        assert_eq!(created["config"], second);
        assert_eq!(created["endpoints"], json!([first, second]));
        client
            .request(
                "automation.ai.set",
                json!({
                    "mode":"select", "base_url":first["base_url"], "model":"original"
                }),
            )
            .unwrap();
        daemon.kill();
    }
    let daemon = DaemonProc::spawn_on(dir.path().to_owned(), "ai-settings-2", config);
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let loaded = client.request("automation.ai.get", json!({})).unwrap();
    assert_eq!(loaded["config"], first);
    assert_eq!(loaded["endpoints"], json!([first, second]));
    let result = client
        .request(
            "automation.ai.clear",
            json!({"base_url":second["base_url"]}),
        )
        .unwrap();
    assert_eq!(result["config"], first);
    assert_eq!(result["endpoints"], json!([first]));
    let empty = client.request("automation.ai.clear", json!({})).unwrap();
    assert_eq!(empty["config"], Value::Null);
    assert_eq!(empty["endpoints"], json!([]));
}

#[test]
fn automation_ai_outline_accepts_the_editor_request_and_checks_dependencies_before_sending() {
    let proposal = json!({
        "goal": "검색 기능 개선",
        "steps": [{"text":"검색 구현","after":[]}, {"text":"결과 확인","after":[1]}],
        "requirements": ["검색 결과에 제목 표시"],
        "advice": "기존 설정 유지"
    });
    let ai = fake_ai(&[&proposal.to_string()]);
    let daemon = spawn("automation-ai-outline");
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    client
        .request(
            "automation.ai.set",
            json!({"base_url": ai.base_url, "model": "local"}),
        )
        .unwrap();
    let settings = client.request("automation.ai.get", json!({})).unwrap();
    assert_eq!(settings["supports_outline_generation"], true);
    let request = json!({
        "current": {"goal":"검색 기능 개선", "steps":[], "requirements":[]},
        "instruction": "검증 단계 추가",
        "language": "ko",
        "model": settings["config"]["model"],
        "base_url": settings["config"]["base_url"],
        "repository": null,
        "generation": "f15f6702-82a9-45c2-a127-9c5227a22e8e"
    });
    let mut invalid = request.clone();
    invalid["current"]["steps"] = json!([{"text":"검색 구현","after":[1]}]);
    let error = client
        .request("automation.ai.outline", invalid)
        .unwrap_err();
    assert_eq!(error["code"], "INVALID_ARGUMENT");
    assert!(ai.requests.lock().unwrap().is_empty());

    let result = client
        .request("automation.ai.outline", request.clone())
        .unwrap();
    assert_eq!(result, proposal);
    let calls = ai.requests.lock().unwrap();
    assert_eq!(calls.len(), 1);
    let body = &calls[0].1;
    assert_eq!(body["model"], request["model"]);
    let input: Value =
        serde_json::from_str(body["messages"][1]["content"].as_str().unwrap()).unwrap();
    assert_eq!(input["current"], request["current"]);
    assert_eq!(input["requested_change"], request["instruction"]);
    assert!(input.get("generation").is_none());
}

/// AI 작성기: 연결이 없으면 규칙을 만들지 않는다. 연결하면 정한 때마다 목표와 그
/// 터미널의 최근 출력을 API에 보내 받은 지시를 초안으로 알리고(치지 않는다), 사람이 그
/// 터미널에서 보낸 뒤의 다음 부름에는 알린 지시를 함께 준다. `DONE`이면 그 터미널을 끝내고
/// 규칙을 마친다. 키 없이(로컬 서버) 쓰므로 OS 자격 증명 저장소는 건드리지 않는다.
#[test]
fn an_ai_writer_rule_sends_what_the_api_answers_until_it_says_done() {
    let ai = fake_ai(&["ai-step-one", "DONE: all set"]);
    let daemon = spawn("automation-ai-writer");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    let (view, epoch) = attach_writer(&mut control, &session);
    let spec = json!({
        "name": "ai driver",
        "target": { "kind": "sessions", "session_ids": [session] },
        "trigger": { "kind": "every", "interval_ms": 10_000 },
        "text": "",
        "writer": { "goal": "Finish the CSV importer" },
        "submit": true,
        "max_fires": 5,
        "pause_on_user_input": false,
    });

    let empty = control
        .request("automation.ai.get", json!({}))
        .expect("automation.ai.get");
    assert_eq!(empty["config"], Value::Null);
    let refused = create(&mut control, spec.clone()).expect_err("no AI connection yet");
    assert_eq!(refused["code"], "INVALID_STATE", "{refused}");

    let saved = control
        .request(
            "automation.ai.set",
            json!({ "base_url": format!("{}/chat/completions", ai.base_url), "model": "fake-model" }),
        )
        .expect("automation.ai.set");
    assert_eq!(saved["config"]["base_url"], json!(ai.base_url), "{saved}");
    assert_eq!(saved["config"]["model"], "fake-model");
    assert_eq!(saved["config"]["has_key"], false);
    let tested = control
        .request("automation.ai.test", json!({}))
        .expect("automation.ai.test");
    assert_eq!(tested["ok"], true, "{tested}");
    assert_eq!(tested["message"], "OK", "{tested}");

    // 화면에 문맥이 될 글을 하나 남기고 규칙을 만든다.
    send_input(&mut control, &session, &epoch, &view, "context-marker-42\r");
    wait_journal(&mut control, &session, "context-marker-42");
    let rule = create(&mut control, spec).expect("automation.create");
    assert_eq!(rule["spec"]["writer"]["goal"], "Finish the CSV importer");

    let draft = wait_fired(&mut control, &["failed", "held", "paused"]);
    assert_eq!(draft["text"], "ai-step-one", "{draft}");
    assert_typed_once(&mut control, &session, "ai-step-one");
    // 사람이 그 터미널에서 보내야 다음 차례에 다시 묻는다.
    send_input(&mut control, &session, &epoch, &view, "by-hand\r");
    let done = wait_change(&mut control, "target_done", &["fired", "failed", "paused"]);
    assert_eq!(done["reason_code"], "ai-done", "{done}");
    assert_eq!(done["detail"], "all set", "{done}");
    let ended = wait_change(&mut control, "ended", &["fired"]);
    assert_eq!(ended["reason_code"], "completed", "{ended}");

    // 재연결한 제어 클라이언트가 같은 결과를 여러 번 읽어도 방송과 동일한 이벤트만
    // 남아야 한다. 조회로 실행·입력이나 AI 호출이 다시 시작되지 않는다.
    // PTY와 echo 프로그램이 같은 글을 돌려줄 수 있으므로 재접속 직전과 비교한다.
    let before_replay = records(&mut control, &session, "ai-step-one");
    assert!(before_replay > 0);
    for _ in 0..2 {
        let (mut peer, _) = Client::control(&daemon.endpoint, &daemon.token);
        let replay = peer.request("automation.list", json!({})).unwrap();
        let history = replay["history"].as_array().unwrap();
        for original in [&draft, &ended] {
            let matching: Vec<_> = history
                .iter()
                .filter(|event| event["change"] == original["change"])
                .collect();
            assert_eq!(matching, vec![original]);
        }
        assert_eq!(replay["rules"][0]["targets"][0]["fires"], 1);
        assert_eq!(records(&mut peer, &session, "ai-step-one"), before_replay);
    }

    let requests = ai.requests.lock().unwrap().clone();
    let calls: Vec<&(String, Value)> = requests
        .iter()
        .filter(|(_, body)| {
            !body["messages"][0]["content"]
                .as_str()
                .unwrap_or_default()
                .contains("connection test")
        })
        .collect();
    assert_eq!(calls.len(), 2, "{requests:?}");
    for (head, body) in &calls {
        assert!(head.starts_with("POST /v1/chat/completions "), "{head}");
        assert!(
            !head.to_ascii_lowercase().contains("authorization"),
            "{head}"
        );
        assert_eq!(body["model"], "fake-model");
    }
    let first = calls[0].1["messages"][1]["content"].as_str().unwrap();
    assert!(first.contains("Finish the CSV importer"), "{first}");
    assert!(
        first.contains("context-marker-42"),
        "the screen goes along: {first}"
    );
    assert!(first.contains("(none yet)"), "{first}");
    let second = calls[1].1["messages"][1]["content"].as_str().unwrap();
    assert!(second.contains("1. ai-step-one"), "{second}");

    let list = control
        .request("automation.list", json!({}))
        .expect("automation.list");
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["fires"], 1, "{list}");
    assert_eq!(target["reason_code"], "ai-done", "{list}");
    assert_eq!(target["detail"], "all set", "{list}");

    let cleared = control
        .request("automation.ai.clear", json!({}))
        .expect("automation.ai.clear");
    assert_eq!(cleared["config"], Value::Null);
    let after = control
        .request("automation.ai.get", json!({}))
        .expect("automation.ai.get");
    assert_eq!(after["config"], Value::Null);
}

#[test]
fn ai_prompts_keep_terminal_context_and_history_separate() {
    fn prompt(body: &Value) -> &str {
        body["messages"][1]["content"].as_str().unwrap()
    }
    let plan = |name: &str| {
        format!(
            r#"{{"outcome":"success","evidence":"{name}-context passed","completed":"{name}-complete","remaining":"{name}-remaining","blocker":"","basis":"{name}-basis","task":"{name}-task","next":"{name}-step"}}"#
        )
    };
    let ai = fake_ai(&[&plan("alpha"), &plan("beta"), "DONE", "DONE"]);
    let daemon = spawn("automation-ai-context-isolation");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let alpha = live_echo_shell(&mut control);
    let beta = live_echo_shell(&mut control);
    for (session, marker) in [
        (&alpha, "alpha-context passed"),
        (&beta, "beta-context passed"),
    ] {
        let (view, epoch) = attach_writer(&mut control, session);
        send_input(&mut control, session, &epoch, &view, &format!("{marker}\r"));
        wait_journal(&mut control, session, marker);
    }
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "test" }),
        )
        .unwrap();
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [alpha.clone(), beta.clone()] },
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "writer": { "goal": "Review both terminals" },
            "text": "", "submit": true, "full_access": true
        }),
    )
    .unwrap();
    control
        .request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": "fire_now" }),
        )
        .unwrap();
    let wait_for_calls = |count| {
        let deadline = Instant::now() + SETTLE;
        while ai.requests.lock().unwrap().len() < count {
            assert!(
                Instant::now() < deadline,
                "only {} AI calls arrived",
                ai.requests.lock().unwrap().len()
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    wait_for_calls(2);
    let initial = ai.requests.lock().unwrap().clone();
    assert_eq!(initial.len(), 2);
    let mut alpha_step = None;
    let mut beta_step = None;
    for (index, (_, body)) in initial.iter().enumerate() {
        let text = prompt(body);
        let is_alpha = text.contains("alpha-context passed");
        let is_beta = text.contains("beta-context passed");
        assert_ne!(is_alpha, is_beta, "initial prompt mixes sessions: {text}");
        assert!(
            text.contains("(none yet)"),
            "unexpected initial history: {text}"
        );
        let step = if index == 0 {
            "alpha-step"
        } else {
            "beta-step"
        };
        if is_alpha {
            assert!(
                alpha_step.replace(step).is_none(),
                "duplicate alpha context"
            );
        } else {
            assert!(beta_step.replace(step).is_none(), "duplicate beta context");
        }
    }
    let alpha_step = alpha_step.expect("alpha screen is missing");
    let beta_step = beta_step.expect("beta screen is missing");
    wait_journal(&mut control, &alpha, alpha_step);
    wait_journal(&mut control, &beta, beta_step);
    let deadline = Instant::now() + SETTLE;
    loop {
        let list = control.request("automation.list", json!({})).unwrap();
        if list["rules"][0]["targets"]
            .as_array()
            .unwrap()
            .iter()
            .all(|target| target["in_flight"] != true)
        {
            break;
        }
        assert!(Instant::now() < deadline, "first writes did not finish");
        std::thread::sleep(Duration::from_millis(100));
    }
    std::thread::sleep(Duration::from_millis(750));

    control
        .request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": "fire_now" }),
        )
        .unwrap_or_else(|error| {
            let state = control.request("automation.list", json!({}));
            panic!("second fire failed: {error:?}; targets: {state:?}");
        });
    wait_for_calls(4);
    let requests = ai.requests.lock().unwrap();
    for (name, own_step, other_step) in [
        ("alpha", alpha_step, beta_step),
        ("beta", beta_step, alpha_step),
    ] {
        let own_marker = format!("{name}-context passed");
        let other_marker = if name == "alpha" {
            "beta-context passed"
        } else {
            "alpha-context passed"
        };
        let matching: Vec<_> = requests[2..]
            .iter()
            .filter(|(_, body)| {
                let text = prompt(body);
                text.contains(&own_marker) && !text.contains(other_marker)
            })
            .collect();
        assert_eq!(matching.len(), 1, "missing or mixed {name} prompt");
        let text = prompt(&matching[0].1);
        // 가짜 AI는 도착 순서대로 답한다 — 두 요청이 뒤바뀌어 오면 이 터미널이 받은 답은 다른 이름의 계획이다.
        // 그 답의 완료 근거는 이 화면에 없어 완료 항목은 버려지므로, 받은 계획과 이름이 같을 때만 본다.
        let own_plan = own_step.trim_end_matches("-step");
        let other_plan = other_step.trim_end_matches("-step");
        let mut expected = vec![own_step.to_string(), format!("{own_plan}-remaining")];
        if own_plan == name {
            expected.push(format!("{name}-complete"));
        }
        for expected in &expected {
            assert!(
                text.contains(expected.as_str()),
                "{name} prompt lost its own context: {text}"
            );
        }
        for unexpected in [
            other_step,
            &format!("{other_plan}-complete"),
            &format!("{other_plan}-remaining"),
        ] {
            assert!(
                !text.contains(unexpected),
                "{name} prompt includes the other session: {text}"
            );
        }
    }
}

#[test]
fn retry_one_failed_ai_target_leaves_the_other_sent_target_untouched() {
    let saved_goal = "Review both terminals";
    let ai = fake_ai(&["first-pane-draft", "HOLD", "HOLD", "second-pane-draft"]);
    let daemon = spawn("automation-ai-retry-target");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let first = live_echo_shell(&mut control);
    let second = live_echo_shell(&mut control);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [first, second] },
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "", "writer": { "goal": saved_goal }, "submit": true
        }),
    )
    .unwrap();
    let rule_id = rule["rule_id"].as_str().unwrap();
    control
        .request(
            "automation.update",
            json!({ "rule_id": rule_id, "action": "fire_now" }),
        )
        .unwrap();

    let deadline = Instant::now() + SETTLE;
    let (ready, failed) = loop {
        let list = control.request("automation.list", json!({})).unwrap();
        let targets = list["rules"][0]["targets"].as_array().unwrap();
        let ready = targets.iter().find(|target| target["fires"] == 1);
        let failed = targets
            .iter()
            .find(|target| target["reason_code"] == "ai-error");
        if let (Some(ready), Some(failed)) = (ready, failed) {
            break (
                ready["session_id"].as_str().unwrap().to_string(),
                failed["session_id"].as_str().unwrap().to_string(),
            );
        }
        assert!(Instant::now() < deadline, "no partial AI result: {list}");
        std::thread::sleep(Duration::from_millis(100));
    };
    assert_ne!(ready, failed);
    let report = control
        .request("automation.diagnostics", json!({}))
        .unwrap();
    let issue = report["recent"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["operation"] == "writer" && e["fault"] == "provider")
        .unwrap();
    let matches = control
        .request(
            "automation.history_query",
            json!({"search":issue["correlation_id"]}),
        )
        .unwrap();
    assert_eq!(matches["matched"], 1);
    assert_eq!(matches["history"][0]["session_id"], failed);
    assert_eq!(matches["history"][0]["reason_code"], "ai-error");
    assert!(
        control
            .request(
                "automation.update",
                json!({
                    "rule_id": rule_id, "action": "retry_target", "session_id": ready
                })
            )
            .is_err(),
        "an existing draft is not retryable"
    );
    let before_retry = ai.requests.lock().unwrap().len();
    assert_eq!(before_retry, 3);
    control
        .request(
            "automation.update",
            json!({
                "rule_id": rule_id, "action": "retry_target", "session_id": failed
            }),
        )
        .expect("retry only the failed terminal");

    let deadline = Instant::now() + SETTLE;
    loop {
        let list = control.request("automation.list", json!({})).unwrap();
        let targets = list["rules"][0]["targets"].as_array().unwrap();
        let retried = targets
            .iter()
            .find(|target| target["session_id"] == failed.as_str())
            .unwrap();
        if retried["fires"] == 1 {
            let original = targets
                .iter()
                .find(|target| target["session_id"] == ready.as_str())
                .unwrap();
            assert_ne!(original["reason_code"], "ai-error");
            assert_eq!(original["fires"], 1);
            assert_eq!(retried["fires"], 1);
            break;
        }
        assert!(
            Instant::now() < deadline,
            "the failed target did not produce a draft: {list}"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
    {
        let requests = ai.requests.lock().unwrap();
        assert_eq!(requests.len(), 4);
        let message = &requests[before_retry].1["messages"][1];
        assert_eq!(message["role"], "user");
        let prompt = message["content"].as_str().unwrap();
        assert_eq!(
            prompt.split_once("\n\n").unwrap().0,
            format!("Goal from the user:\n{saved_goal}")
        );
    }
    assert!(records(&mut control, &ready, "first-pane-draft") >= 1);
    assert!(records(&mut control, &failed, "second-pane-draft") >= 1);
}

#[test]
fn overlapping_turn_rules_wait_for_the_pending_writer_on_its_terminal() {
    let (started, writing) = std::sync::mpsc::channel();
    let (release, response) = std::sync::mpsc::channel();
    let ai = fake_ai_with(move || {
        started.send(()).unwrap();
        response.recv_timeout(SETTLE).unwrap();
        "first-rule-input".into()
    });
    let daemon = spawn("automation-overlapping-turn");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let shared = live_echo_shell(&mut control);
    let independent = live_echo_shell(&mut control);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let report_stop = |client: &mut Client, session: &str| {
        let report = client
            .request(
                "agent_session.report",
                json!({
                    "agent": "codex", "session_id": session, "event": "stop",
                    "pty_session_id": session, "source": "codex-hook"
                }),
            )
            .unwrap();
        assert_eq!(report["recorded"], true);
    };
    create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [shared] },
            "trigger": { "kind": "agent_done" }, "writer": { "goal": "Plan the next step" },
            "text": "", "submit": true, "max_fires": 1
        }),
    )
    .unwrap();
    report_stop(&mut control, &shared);
    writing.recv_timeout(SETTLE).expect("first writer started");
    drop(control);

    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [shared, independent] },
            "trigger": { "kind": "agent_done" }, "text": "second-rule-input",
            "submit": true, "max_fires": 1
        }),
    )
    .unwrap();
    report_stop(&mut control, &independent);
    let draft = wait_fired(&mut control, &["paused", "failed"]);
    assert_eq!(
        (draft["session_id"].as_str(), draft["text"].as_str()),
        (Some(independent.as_str()), Some("second-rule-input")),
        "another rule answered the same turn while the AI writer was composing: {draft}"
    );
    release.send(()).unwrap();
    let draft = wait_fired(&mut control, &["paused", "failed"]);
    assert_eq!(
        (draft["session_id"].as_str(), draft["text"].as_str()),
        (Some(shared.as_str()), Some("first-rule-input")),
        "{draft}"
    );
    for (session, text) in [
        (&shared, "first-rule-input"),
        (&independent, "second-rule-input"),
    ] {
        assert!(records(&mut control, session, text) >= 1);
    }

    // 한 차례에 초안 하나: 사람이 shared에서 보내기 전에는 새 차례가 끝나도 두 번째 규칙이 또 알리지 않는다.
    report_stop(&mut control, &shared);
    let draft = wait_fired(&mut control, &["paused", "failed"]);
    assert_eq!(
        (draft["session_id"].as_str(), draft["text"].as_str()),
        (Some(shared.as_str()), Some("second-rule-input")),
        "{draft}"
    );
    assert_eq!(ai.requests.lock().unwrap().len(), 1);
}

#[test]
fn ending_a_session_while_ai_is_replying_discards_the_pending_draft() {
    check_session_close(false);
}

#[test]
fn ending_a_session_rejects_done_as_soon_as_cancel_returns() {
    check_session_close(true);
}

fn check_session_close(reply_during_stop: bool) {
    let (started, request) = std::sync::mpsc::channel();
    let (release, response) = std::sync::mpsc::channel();
    let ai = fake_ai_with(move || {
        started.send(()).unwrap();
        response.recv_timeout(SETTLE).unwrap();
        if reply_during_stop {
            "DONE: obsolete-session-instruction".into()
        } else {
            "obsolete-session-instruction".into()
        }
    });
    let daemon = spawn("automation-ai-session-ended");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let launch = control
        .request(
            "workload.launch",
            common::launch_request("shell", &["echo"], "1048576"),
        )
        .expect("launch shell");
    let session = launch["session_id"].as_str().unwrap();
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "", "writer": { "goal": "Review the build" }, "submit": true
        }),
    )
    .unwrap();
    control
        .request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": "fire_now" }),
        )
        .unwrap();
    request
        .recv_timeout(SETTLE)
        .expect("AI request is in flight");
    control
        .request(
            "workload.cancel",
            json!({
                "request_id": uuid_v4(), "workload_id": launch["workload_id"], "force": true
            }),
        )
        .expect("cancel the target workload");
    if reply_during_stop {
        // CANCELLED나 HTTP 연결 해제를 기다리면 종료 요청 직후의 경쟁을 놓친다.
        release.send(()).unwrap();
        let stopped = wait_change(&mut control, "target_done", &["paused", "failed", "fired"]);
        assert_eq!(stopped["session_id"], session);
        assert_eq!(stopped["reason_code"], "ai-session-ended");
        assert!(stopped["text"].is_null() && stopped["detail"].is_null());
        let list = control.request("automation.list", json!({})).unwrap();
        assert!(!list.to_string().contains("obsolete-session-instruction"));
        return;
    }
    common::wait_workload_state(&mut control, &launch["workload_id"], &["CANCELLED"], SETTLE);
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let list = control.request("automation.list", json!({})).unwrap();
        let target = &list["rules"][0]["targets"][0];
        if target["in_flight"] != true {
            assert_eq!(target["reason_code"], "ai-session-ended");
            assert_eq!(list["rules"][0]["ended_reason"], "ai-session-ended");
            let stopped: Vec<_> = list["history"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|event| event["session_id"] == session)
                .collect();
            assert_eq!(stopped.len(), 1);
            assert_eq!(stopped[0]["change"], "target_done");
            assert_eq!(stopped[0]["reason_code"], "ai-session-ended");
            assert!(stopped[0]["text"].is_null() && stopped[0]["detail"].is_null());
            assert_eq!(
                target["fires"], 0,
                "stale draft advanced the rule: {target}"
            );
            assert!(
                !list.to_string().contains("obsolete-session-instruction"),
                "stale draft was published: {list}"
            );
            break;
        }
        assert!(
            Instant::now() < deadline,
            "session cancellation kept the target busy while the server was still blocked"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    release.send(()).unwrap();
    assert_eq!(
        records(&mut control, session, "obsolete-session-instruction"),
        0
    );
    let deadline = Instant::now() + SETTLE;
    while ai.requests.lock().unwrap().is_empty() {
        assert!(
            Instant::now() < deadline,
            "released AI response never drained"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(ai.requests.lock().unwrap().len(), 1);
}

#[test]
fn quitting_with_sessions_kept_does_not_replay_ai_on_reconnect_or_restart() {
    let dir = tempfile::tempdir().unwrap();
    let config = Some(common::relaxed_admission(json!({})));
    let (started, request) = std::sync::mpsc::channel();
    let (release, response) = std::sync::mpsc::channel();
    let ai = fake_ai_with(move || {
        started.send(()).unwrap();
        response.recv_timeout(SETTLE).unwrap();
        "only-for-first-session".into()
    });
    let mut daemon = DaemonProc::spawn_on(dir.path().into(), "ai-quit", config.clone());
    let (mut app, _) = Client::control(&daemon.endpoint, &daemon.token);
    // Disable kernel echo so each submitted instruction appears just once in the journal.
    let launch = app
        .request(
            "workload.launch",
            common::launch_request("shell", &["echo", "--raw"], "1048576"),
        )
        .unwrap();
    let session = launch["session_id"].as_str().unwrap();
    let other = live_echo_shell(&mut app);
    app.request(
        "automation.ai.set",
        json!({ "base_url": ai.base_url, "model": "fake" }),
    )
    .unwrap();
    let rule = create(
        &mut app,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "", "writer": { "goal": "Review the build" }, "submit": true
        }),
    )
    .unwrap();
    let fire = json!({ "rule_id": rule["rule_id"], "action": "fire_now" });
    app.request("automation.update", fire.clone()).unwrap();
    request.recv_timeout(SETTLE).unwrap();
    app.kill();
    release.send(()).unwrap();
    let (mut app, _) = Client::control(&daemon.endpoint, &daemon.token);
    wait_journal(&mut app, session, "only-for-first-session");
    // Observe through the three-second refire cooldown before requesting another send.
    assert!(request.recv_timeout(Duration::from_millis(3500)).is_err());
    let list = app.request("automation.list", json!({})).unwrap();
    assert_eq!(list["rules"][0]["targets"][0]["fires"], 1);
    assert_eq!(records(&mut app, session, "only-for-first-session"), 1);
    assert_eq!(records(&mut app, &other, "only-for-first-session"), 0);
    assert_eq!(ai.requests.lock().unwrap().len(), 1);

    app.request("automation.update", fire).unwrap();
    request.recv_timeout(SETTLE).unwrap();
    daemon.kill();
    release.send(()).unwrap();
    let next = DaemonProc::spawn_on(dir.path().into(), "ai-reconnect", config);
    let (mut app, _) = Client::control(&next.endpoint, &next.token);
    let fresh = live_echo_shell(&mut app);
    let list = app.request("automation.list", json!({})).unwrap();
    assert_eq!(list["rules"][0]["status"], "ended");
    assert_eq!(list["rules"][0]["ended_reason"], "daemon-restart");
    assert_eq!(records(&mut app, &fresh, "only-for-first-session"), 0);
    assert_eq!(ai.requests.lock().unwrap().len(), 2);
    assert!(request.recv_timeout(Duration::from_secs(1)).is_err());
}

fn reject_pause_writes(dir: &std::path::Path) -> rusqlite::Connection {
    let db = rusqlite::Connection::open(dir.join("data/iyagi.db")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_pause BEFORE UPDATE ON automation_rules
        WHEN NEW.status = 'paused' BEGIN SELECT RAISE(FAIL, 'pause unavailable'); END;",
    )
    .unwrap();
    db
}

#[test]
fn acknowledged_pause_survives_a_failed_rule_write_and_daemon_crash() {
    let dir = tempfile::tempdir().unwrap();
    let config = Some(common::relaxed_admission(json!({})));
    let (started, request) = std::sync::mpsc::channel();
    let (release, response) = std::sync::mpsc::channel();
    let mut first_call = true;
    let ai = fake_ai_with(move || {
        if std::mem::take(&mut first_call) {
            started.send(()).unwrap();
            let _ = response.recv_timeout(SETTLE);
            "old-session-only".into()
        } else {
            "fresh-only-after-resume".into()
        }
    });
    let mut first = DaemonProc::spawn_on(dir.path().into(), "ai-before-crash", config.clone());
    let (mut app, _) = Client::control(&first.endpoint, &first.token);
    let old = live_echo_shell(&mut app);
    let (view, epoch) = attach_writer(&mut app, &old);
    send_input(&mut app, &old, &epoch, &view, "OLD-CONTEXT-ONLY\r");
    wait_journal(&mut app, &old, "OLD-CONTEXT-ONLY");
    app.request(
        "automation.ai.set",
        json!({ "base_url": ai.base_url, "model": "fake" }),
    )
    .unwrap();
    let rule = create(
        &mut app,
        json!({
            "target": { "kind": "all" }, "trigger": { "kind": "output", "phrase": "BUILD-READY" },
            "text": "", "writer": { "goal": "Review the build" }, "submit": true
        }),
    )
    .unwrap();
    let action = |c: &mut Client, name: &str| {
        c.request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": name }),
        )
    };
    action(&mut app, "fire_now").unwrap();
    request
        .recv_timeout(SETTLE)
        .expect("AI request in progress");
    // Only the rule write fails. The history and the rest of the daemon are healthy.
    let db = reject_pause_writes(dir.path());
    let paused = action(&mut app, "pause").expect("pause acknowledged");
    assert_eq!(paused["rule"]["status"], "paused");
    let marker = dir.path().join(format!(
        "data/automation-{}.paused",
        rule["rule_id"].as_str().unwrap()
    ));
    assert!(std::fs::read(&marker).unwrap().is_empty());
    app.kill();
    first.kill();
    release.send(()).unwrap();
    db.execute_batch("DROP TRIGGER reject_pause").unwrap();
    drop(db);

    let mut second = DaemonProc::spawn_on(dir.path().into(), "ai-after-crash", config.clone());
    let (mut app, _) = Client::control(&second.endpoint, &second.token);
    let fresh = live_echo_shell(&mut app);
    assert_ne!(fresh, old);
    let (view, epoch) = attach_writer(&mut app, &fresh);
    send_input(&mut app, &fresh, &epoch, &view, "BUILD-READY\r");
    wait_journal(&mut app, &fresh, "BUILD-READY");
    let fired = app.wait_event("automation.changed", Duration::from_secs(3));
    let list = app.request("automation.list", json!({})).unwrap();
    let writes = records(&mut app, &fresh, "fresh-only-after-resume");
    assert_eq!(
        list["rules"][0]["status"], "paused",
        "acknowledged pause lost: writes={writes}, event={fired:?}"
    );
    assert_eq!(writes, 0);
    assert_eq!(records(&mut app, &fresh, "old-session-only"), 0);
    assert_eq!(ai.requests.lock().unwrap().len(), 1);
    assert!(!marker.exists(), "healthy DB should absorb the pause");
    let resumed = action(&mut app, "resume").unwrap();
    assert!(resumed["rule"]["rule_revision"].is_string());
    app.request(
        "automation.update",
        json!({
            "rule_id": rule["rule_id"], "action": "fire_now",
            "expected_rule_revision": resumed["rule"]["rule_revision"]
        }),
    )
    .unwrap();
    let sent = wait_fired(&mut app, &["failed", "paused"]);
    assert_eq!(sent["session_id"], fresh);
    wait_journal(&mut app, &fresh, "fresh-only-after-resume");
    let requests = ai.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests[0].1.to_string().contains("OLD-CONTEXT-ONLY"));
    assert!(!requests[1].1.to_string().contains("OLD-CONTEXT-ONLY"));
    drop(requests);
    app.kill();
    second.kill();
    let third = DaemonProc::spawn_on(dir.path().into(), "ai-after-resume", config);
    let (mut app, _) = Client::control(&third.endpoint, &third.token);
    let list = app.request("automation.list", json!({})).unwrap();
    assert_eq!(list["rules"][0]["status"], "active");
    assert_eq!(ai.requests.lock().unwrap().len(), 2);
}

#[test]
fn pause_is_not_acknowledged_when_both_stores_fail() {
    let dir = tempfile::tempdir().unwrap();
    let daemon = DaemonProc::spawn_on(
        dir.path().into(),
        "pause-no-storage",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut app, _) = Client::control(&daemon.endpoint, &daemon.token);
    let rule = create(
        &mut app,
        json!({
            "target": { "kind": "all" }, "trigger": { "kind": "every", "interval_ms": 600_000 },
            "text": "continue", "submit": true
        }),
    )
    .unwrap();
    let db = reject_pause_writes(dir.path());
    let id = rule["rule_id"].as_str().unwrap();
    let marker = dir.path().join(format!("data/automation-{id}.paused"));
    let pause = json!({ "rule_id": id, "action": "pause" });
    std::fs::create_dir(marker.with_extension("tmp")).unwrap();
    let error = app.request("automation.update", pause.clone()).unwrap_err();
    assert_eq!(error["code"], "BUSY");
    let list = app.request("automation.list", json!({})).unwrap();
    assert_eq!(list["rules"][0]["status"], "paused");

    std::fs::remove_dir(marker.with_extension("tmp")).unwrap();
    let mut spec = rule["spec"].clone();
    spec["text"] = json!("changed");
    let edit = json!({ "rule_id": id, "spec": spec });
    let error = app.request("automation.update", edit).unwrap_err();
    assert_eq!(error["code"], "BUSY", "a marker cannot save edits");
    assert!(marker.exists());
    db.execute_batch("DROP TRIGGER reject_pause").unwrap();
    app.request("automation.update", pause).unwrap();
    assert!(!marker.exists());
}

#[test]
fn fire_now_deduplicates_across_connections_without_consuming_rejected_ids() {
    let (started, request) = std::sync::mpsc::channel();
    let (release, response) = std::sync::mpsc::channel();
    let mut first = true;
    let ai = fake_ai_with(move || {
        if std::mem::take(&mut first) {
            started.send(()).unwrap();
            response.recv_timeout(SETTLE).unwrap();
            "accepted-once".into()
        } else {
            "new-explicit-send".into()
        }
    });
    let daemon = spawn("fire-once");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let (mut peer, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "", "writer": { "goal": "Review" }, "submit": true
        }),
    )
    .unwrap();
    let fire = json!({
        "rule_id": rule["rule_id"], "action": "fire_now",
        "expected_rule_revision": rule["rule_revision"], "request_id": uuid_v4()
    });
    let send = |c: &mut Client, p: &Value| c.request("automation.update", p.clone());
    let mut invalid = fire.clone();
    invalid["request_id"] = json!("bad-id");
    assert_eq!(
        send(&mut control, &invalid).unwrap_err()["code"],
        "INVALID_ARGUMENT"
    );

    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        let parallel = scope.spawn(|| {
            barrier.wait();
            send(&mut peer, &fire).unwrap();
        });
        barrier.wait();
        send(&mut control, &fire).unwrap();
        parallel.join().unwrap();
    });
    request.recv_timeout(SETTLE).unwrap();
    // 같은 ID면 작성 중에도 성공이다. 다른 ID는 지금 실패해도 소모되면 안 된다.
    send(&mut peer, &fire).unwrap();
    let mut next = fire.clone();
    next["request_id"] = json!(uuid_v4());
    assert_eq!(send(&mut peer, &next).unwrap_err()["code"], "INVALID_STATE");
    release.send(()).unwrap();
    let fired = wait_fired(&mut control, &["failed", "held"]);
    assert_eq!(fired["text"], "accepted-once");
    std::thread::sleep(Duration::from_millis(3200));
    send(&mut control, &next).unwrap();
    let fired = wait_fired(&mut control, &["failed", "held"]);
    assert_eq!(fired["text"], "new-explicit-send");

    // 마지막 ID 하나만 기억하면 이전 요청이 다시 실행된다.
    let current = send(&mut peer, &fire).unwrap();
    assert_eq!(current["rule"]["targets"][0]["fires"], 2);
    let saved = send(
        &mut control,
        &json!({ "rule_id": rule["rule_id"], "spec": rule["spec"] }),
    )
    .unwrap();
    assert_eq!(
        send(&mut peer, &fire).unwrap_err()["code"],
        "REVISION_CONFLICT"
    );
    let mut reused = fire.clone();
    reused["expected_rule_revision"] = saved["rule"]["rule_revision"].clone();
    assert_eq!(
        send(&mut peer, &reused).unwrap_err()["code"],
        "REQUEST_CONFLICT"
    );
    assert_eq!(ai.requests.lock().unwrap().len(), 2);
}

/// 받지 않은 터미널만 보내기: 터미널 하나만 보내고 받은 터미널에는 다시 가지 않는다. 텍스트 규칙에는 설정 버전이
/// 없어 지금 보내기처럼 요청 ID 없이 보낸다. 대상이 없는 요청과 규칙에 없는 터미널은 거절하고, 예약된 대상과
/// 받은 대상은 다시 예약하지 않는다.
#[test]
fn fire_unreceived_arms_one_terminal_and_never_resends_to_a_terminal_that_received() {
    let daemon = spawn("fire-unreceived");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let first = live_echo_shell(&mut control);
    let second = live_echo_shell(&mut control);
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [first.clone(), second.clone()] },
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "unreceived-once", "submit": true
        }),
    )
    .unwrap();
    assert_eq!(
        rule["rule_revision"],
        Value::Null,
        "텍스트 규칙에는 설정 버전이 없다"
    );
    macro_rules! send {
        ($params:expr) => {
            control.request("automation.update", $params.clone())
        };
    }
    let request = json!({
        "rule_id": rule["rule_id"], "action": "fire_unreceived", "session_id": first
    });

    // 지정한 터미널 하나만 예약한다 — 다른 터미널은 받지 않는다.
    send!(request).unwrap();
    // 예약된(또는 이미 쓰는 중인) 대상은 다시 예약하지 않는다.
    let queued = send!(request).unwrap_err();
    assert_eq!(
        queued["details"]["reason_code"], "automation_target_not_ready",
        "{queued}"
    );
    let fired = wait_fired(&mut control, &["failed", "paused"]);
    assert_eq!(fired["session_id"], first, "{fired}");
    assert_eq!(fired["text"], "unreceived-once", "{fired}");
    // 터미널 간격(3초)이 지나도 두 번 다시 가지 않는다 — 보낸 기록은 한 번뿐이고 다른 터미널에는 가지 않았다.
    std::thread::sleep(Duration::from_millis(3_300));
    let sent_count = |control: &mut Client, session: &str| {
        control.request("automation.history", json!({})).unwrap()["history"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|event| event["change"] == "fired" && event["session_id"] == session)
            .count()
    };
    assert_eq!(sent_count(&mut control, &first), 1);
    assert_eq!(sent_count(&mut control, &second), 0);

    // 받은 터미널에는 다시 보내지 않는다.
    let refused = send!(request).unwrap_err();
    assert_eq!(
        refused["details"]["reason_code"], "automation_target_received",
        "{refused}"
    );
    // 요청 ID는 버전이 있는 실행에만 쓴다 — 텍스트 규칙의 지금 보내기와 같다.
    let mut versioned = request.clone();
    versioned["request_id"] = json!(uuid_v4());
    assert_eq!(send!(versioned).unwrap_err()["code"], "INVALID_ARGUMENT");
    // 대상이 없는 요청과 규칙에 없는 터미널은 받지 않는다.
    let mut no_target = request.clone();
    no_target.as_object_mut().unwrap().remove("session_id");
    assert_eq!(send!(no_target).unwrap_err()["code"], "INVALID_ARGUMENT");
    let mut unknown = request.clone();
    unknown["session_id"] = json!(uuid_v4());
    let refused = send!(unknown).unwrap_err();
    assert_eq!(refused["code"], "INVALID_ARGUMENT", "{refused}");
    assert_eq!(
        refused["details"]["reason_code"],
        "automation_target_missing"
    );

    // 아직 받지 못한 다른 터미널은 보낸다.
    let mut other = request.clone();
    other["session_id"] = json!(second);
    send!(other).unwrap();
    let fired = wait_fired(&mut control, &["failed", "paused"]);
    assert_eq!(fired["session_id"], second, "{fired}");
    let list = control.request("automation.list", json!({})).unwrap();
    let fires = |session: &str| {
        list["rules"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["rule_id"] == rule["rule_id"])
            .and_then(|item| item["targets"].as_array())
            .and_then(|targets| {
                targets
                    .iter()
                    .find(|target| target["session_id"] == session)
            })
            .map(|target| target["fires"].clone())
            .unwrap()
    };
    assert_eq!(fires(&first), 1);
    assert_eq!(fires(&second), 1);
}

#[test]
fn fire_now_claim_survives_restart_and_storage_failure_never_arms_a_target() {
    let dir = tempfile::tempdir().unwrap();
    let config = Some(common::relaxed_admission(json!({})));
    let ai = fake_ai(&["before-restart", "after-restart"]);
    let mut first = DaemonProc::spawn_on(dir.path().into(), "fire-id", config.clone());
    let (mut client, _) = Client::control(&first.endpoint, &first.token);
    live_echo_shell(&mut client);
    client
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let rule = create(
        &mut client,
        json!({
            "target": { "kind": "all" },
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "", "writer": { "goal": "Review" }, "submit": true
        }),
    )
    .unwrap();
    let mut fire = json!({
        "rule_id": rule["rule_id"], "action": "fire_now",
        "expected_rule_revision": rule["rule_revision"], "request_id": uuid_v4()
    });
    let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_claim BEFORE INSERT ON automation_fire_requests
        BEGIN SELECT RAISE(ABORT, 'claim storage unavailable'); END;",
    )
    .unwrap();
    let error = client
        .request("automation.update", fire.clone())
        .unwrap_err();
    assert_eq!(error["code"], "DAEMON_UNAVAILABLE");
    std::thread::sleep(Duration::from_millis(1200));
    assert!(ai.requests.lock().unwrap().is_empty());
    db.execute_batch("DROP TRIGGER reject_claim").unwrap();
    drop(db);
    client.request("automation.update", fire.clone()).unwrap();
    assert_eq!(
        wait_fired(&mut client, &["failed", "held"])["text"],
        "before-restart"
    );
    first.kill();

    let second = DaemonProc::spawn_on(dir.path().into(), "fire-id-restored", config);
    let (mut peer, _) = Client::control(&second.endpoint, &second.token);
    let fresh = live_echo_shell(&mut peer);
    let restored = peer.request("automation.list", json!({})).unwrap();
    let send = |c: &mut Client, p: &Value| c.request("automation.update", p.clone());
    assert_eq!(
        send(&mut peer, &fire).unwrap_err()["code"],
        "REVISION_CONFLICT"
    );
    fire["expected_rule_revision"] = restored["rules"][0]["rule_revision"].clone();
    assert_eq!(
        send(&mut peer, &fire).unwrap_err()["code"],
        "REQUEST_CONFLICT"
    );
    assert_eq!(ai.requests.lock().unwrap().len(), 1);
    fire["request_id"] = json!(uuid_v4());
    send(&mut peer, &fire).unwrap();
    let fired = wait_fired(&mut peer, &["failed", "held"]);
    assert_eq!(fired["session_id"], fresh);
    assert_eq!(fired["text"], "after-restart");
    assert_eq!(ai.requests.lock().unwrap().len(), 2);
}

#[test]
fn fire_now_cannot_reuse_a_revision_after_daemon_restart() {
    let dir = tempfile::tempdir().unwrap();
    let config = Some(common::relaxed_admission(json!({})));
    let ai = fake_ai(&[]);
    let rule = {
        let mut first = DaemonProc::spawn_on(dir.path().into(), "fire-before", config.clone());
        let (mut editor, _) = Client::control(&first.endpoint, &first.token);
        editor
            .request(
                "automation.ai.set",
                json!({ "base_url": ai.base_url, "model": "fake" }),
            )
            .unwrap();
        let created = create(
            &mut editor,
            json!({
                "target": { "kind": "all" },
                "trigger": { "kind": "every", "interval_ms": 3_600_000 },
                "text": "", "writer": { "goal": "Review" }, "submit": true
            }),
        )
        .unwrap();
        first.kill();
        created
    };
    let second = DaemonProc::spawn_on(dir.path().into(), "fire-after", config);
    let (mut runner, _) = Client::control(&second.endpoint, &second.token);
    let list = runner.request("automation.list", json!({})).unwrap();
    let restored = &list["rules"][0];
    assert_eq!(restored["rule_id"], rule["rule_id"]);
    assert_ne!(restored["rule_revision"], rule["rule_revision"]);
    let error = runner.request("automation.update", json!({
        "rule_id": rule["rule_id"], "action": "fire_now", "expected_rule_revision": rule["rule_revision"]
    })).unwrap_err();
    assert_eq!(error["code"], "REVISION_CONFLICT");
}

#[test]
fn fire_now_rejects_pre_edit_tokens_even_after_returning_to_the_same_goal() {
    let ai = fake_ai(&["current-instruction"]);
    let daemon = spawn("automation-fire-revision");
    let (mut editor, _) = Client::control(&daemon.endpoint, &daemon.token);
    let (mut runner, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut editor);
    editor
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let original = create(
        &mut editor,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "", "writer": { "goal": "Review" }, "submit": true
        }),
    )
    .unwrap();
    let id = &original["rule_id"];
    let mut spec = original["spec"].clone();
    let mut revisions = vec![original["rule_revision"].clone()];
    for goal in ["Other", "Review"] {
        spec["writer"]["goal"] = json!(goal);
        let saved = editor
            .request("automation.update", json!({ "rule_id": id, "spec": spec }))
            .unwrap();
        revisions.push(saved["rule"]["rule_revision"].clone());
    }
    let current = revisions.pop().unwrap();
    assert!(current.is_string());
    let before = runner.request("automation.list", json!({})).unwrap();
    assert_eq!(before["rules"][0]["rule_revision"], current);
    let mut send = json!({ "rule_id": id, "action": "fire_now" });
    for old in [None, Some(&revisions[0]), Some(&revisions[1])] {
        if let Some(old) = old {
            send["expected_rule_revision"] = old.clone();
        }
        let error = runner
            .request("automation.update", send.clone())
            .unwrap_err();
        assert_eq!(error["code"], "REVISION_CONFLICT");
        assert_eq!(error["retryable"], false);
        assert_eq!(error["details"]["reason_code"], "automation_rule_changed");
        assert_eq!(error["details"]["current_revision"], current);
    }
    let after = runner.request("automation.list", json!({})).unwrap();
    assert_eq!(before["history"], after["history"]);
    assert_eq!(after["rules"][0]["targets"][0]["fires"], 0);
    assert!(ai.requests.lock().unwrap().is_empty());

    for action in ["pause", "resume"] {
        let reply = editor
            .request(
                "automation.update",
                json!({ "rule_id": id, "action": action }),
            )
            .unwrap();
        assert_eq!(reply["rule"]["rule_revision"], current);
    }
    send["expected_rule_revision"] = current;
    runner.request("automation.update", send).unwrap();
    let fired = wait_fired(&mut runner, &["failed", "held"]);
    assert_eq!(fired["text"], "current-instruction");
    assert_eq!(ai.requests.lock().unwrap().len(), 1);
}

#[cfg(unix)]
#[test]
fn full_access_recomposes_after_input_and_submits_exactly_one_fresh_line() {
    let (started, writing) = std::sync::mpsc::channel();
    let (release, response) = std::sync::mpsc::channel();
    let mut first = true;
    let ai = fake_ai_with(move || {
        if std::mem::take(&mut first) {
            started.send(()).unwrap();
            response.recv_timeout(SETTLE).unwrap();
            "obsolete-instruction".into()
        } else {
            "fresh-instruction".into()
        }
    });
    let daemon = spawn("automation-full-access");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_line_shell(&mut control);
    let (view, epoch) = attach_writer(&mut control, &session);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "", "writer": { "goal": "Continue" },
            "full_access": true, "protected": true, "submit": false
        }),
    )
    .unwrap();
    let request = uuid_v4();
    control
        .request(
            "automation.update",
            json!({
                "action": "fire_now", "rule_id": rule["rule_id"], "request_id": request,
                "expected_rule_revision": rule["rule_revision"], "expected_session_ids": [session]
            }),
        )
        .unwrap();
    writing.recv_timeout(SETTLE).unwrap();
    send_input(&mut control, &session, &epoch, &view, "my-edits\r");
    wait_journal(&mut control, &session, "LINE[my-edits]");
    release.send(()).unwrap();
    let fired = wait_fired(&mut control, &["paused", "failed"]);
    assert_eq!(fired["text"], "fresh-instruction", "{fired}");
    // Only a real Enter reaches read(1). A PTY echo alone cannot satisfy this check.
    wait_journal(&mut control, &session, "LINE[fresh-instruction]");
    assert_eq!(
        records(&mut control, &session, "LINE[fresh-instruction]"),
        1
    );
    assert_eq!(records(&mut control, &session, "obsolete-instruction"), 0);
    let list = control.request("automation.list", json!({})).unwrap();
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["fires"], 1);
    assert_eq!(target["manual_fire"]["request_id"], request);
    assert_eq!(target["manual_fire"]["status"], "completed");
    assert_eq!(ai.requests.lock().unwrap().len(), 2);
}

/// 답이 올 때마다 입력줄이 바뀌어 받은 답을 연달아 버리면, 두 번째 폐기부터 실패와 같은
/// 쉬는 시간(30초부터)을 둔다 — 1.5초마다 유료 호출을 되풀이하지 않는다.
#[cfg(unix)]
#[test]
fn full_access_waits_before_asking_again_after_two_dropped_replies() {
    let (started, writing) = std::sync::mpsc::channel();
    let (release, response) = std::sync::mpsc::channel::<()>();
    let mut calls = 0;
    let ai = fake_ai_with(move || {
        calls += 1;
        if calls <= 2 {
            started.send(()).unwrap();
            response.recv_timeout(SETTLE).unwrap();
            format!("obsolete-{calls}")
        } else {
            "fresh-instruction".into()
        }
    });
    let daemon = spawn("automation-full-access-dropped");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_line_shell(&mut control);
    let (view, epoch) = attach_writer(&mut control, &session);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    // 수동 실행(지금 보내기)은 backoff를 받지 않는다 — 자동 차례(10초마다)로 부른다.
    create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 10_000 },
            "text": "", "writer": { "goal": "Continue" },
            "full_access": true, "protected": true, "submit": false
        }),
    )
    .unwrap();
    for edit in ["edit-1", "edit-2"] {
        writing.recv_timeout(SETTLE).unwrap();
        send_input(&mut control, &session, &epoch, &view, &format!("{edit}\r"));
        wait_journal(&mut control, &session, &format!("LINE[{edit}]"));
        release.send(()).unwrap();
    }
    // 두 번째 폐기 뒤의 다음 부름은 OUTPUT_SETTLE(1.5초)이 아니라 backoff 뒤로 잡힌다.
    let deadline = Instant::now() + Duration::from_secs(10);
    let wait_ms = loop {
        let list = control.request("automation.list", json!({})).unwrap();
        let target = &list["rules"][0]["targets"][0];
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let wait = target["next_fire_at_ms"]
            .as_u64()
            .map(|at| at.saturating_sub(now));
        if target["reason_code"] == "retry-wait" && wait.is_some_and(|ms| ms >= 20_000) {
            break wait.unwrap();
        }
        assert!(
            Instant::now() < deadline,
            "no backoff after two dropped replies ({} AI requests): {target}",
            ai.requests.lock().unwrap().len()
        );
        std::thread::sleep(Duration::from_millis(100));
    };
    assert!(
        wait_ms <= 31_000,
        "backoff longer than the first step: {wait_ms} ms"
    );
    std::thread::sleep(Duration::from_secs(3));
    assert_eq!(
        ai.requests.lock().unwrap().len(),
        2,
        "asked the AI again during the backoff"
    );
    assert_eq!(records(&mut control, &session, "obsolete-"), 0);
}

/// 앱을 다시 켜면 새 화면이 붙어 입력 권한이 옮겨 간다. 사람이 멈춘 것이 아니므로 이전 답만 버리고
/// 새로 쓴다 — 예전에는 `ai-owner-changed`로 멈춘 채 사람이 재개할 때까지 남았다.
#[cfg(unix)]
#[test]
fn full_access_keeps_going_when_the_app_reattaches_while_the_ai_writes() {
    let (started, writing) = std::sync::mpsc::channel();
    let (release, response) = std::sync::mpsc::channel();
    let mut first = true;
    let ai = fake_ai_with(move || {
        if std::mem::take(&mut first) {
            started.send(()).unwrap();
            response.recv_timeout(SETTLE).unwrap();
            "obsolete-instruction".into()
        } else {
            "fresh-instruction".into()
        }
    });
    let daemon = spawn("automation-full-access-reattach");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_line_shell(&mut control);
    attach_writer(&mut control, &session);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 10_000 },
            "text": "", "writer": { "goal": "Continue" }, "full_access": true, "submit": true
        }),
    )
    .unwrap();
    writing.recv_timeout(SETTLE).unwrap();
    attach_writer(&mut control, &session);
    release.send(()).unwrap();
    let fired = wait_fired(&mut control, &["paused", "failed"]);
    assert_eq!(fired["text"], "fresh-instruction", "{fired}");
    wait_journal(&mut control, &session, "LINE[fresh-instruction]");
    assert_eq!(records(&mut control, &session, "obsolete-instruction"), 0);
}

#[cfg(unix)]
#[test]
fn full_access_submits_once_to_the_original_terminal_after_switching_tabs() {
    let (started, writing) = std::sync::mpsc::channel();
    let (release, response) = std::sync::mpsc::channel();
    let ai = fake_ai_with(move || {
        started.send(()).unwrap();
        response.recv_timeout(SETTLE).unwrap();
        "original-target-only".into()
    });
    let daemon = spawn("automation-full-access-focus");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let original = live_line_shell(&mut control);
    let other = live_line_shell(&mut control);
    attach_writer(&mut control, &original);
    attach_writer(&mut control, &other);
    control
        .request("session.focus", json!({ "session_id": original }))
        .unwrap();
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [original] },
            "trigger": { "kind": "every", "interval_ms": 10_000 },
            "text": "", "writer": { "goal": "Continue" },
            "full_access": true, "submit": true, "max_fires": 1
        }),
    )
    .unwrap();

    // 실제 주기 실행의 응답이 오기 전에 같은 창에서 다른 터미널로 이동한다.
    writing.recv_timeout(SETTLE).unwrap();
    control
        .request("session.focus", json!({ "session_id": other }))
        .unwrap();
    release.send(()).unwrap();
    let fired = wait_fired(&mut control, &["paused", "failed"]);
    assert_eq!(fired["session_id"], original);
    wait_journal(&mut control, &original, "LINE[original-target-only]");
    assert_eq!(
        records(&mut control, &original, "LINE[original-target-only]"),
        1
    );
    assert_eq!(records(&mut control, &other, "original-target-only"), 0);
    assert_eq!(ai.requests.lock().unwrap().len(), 1);
}

#[test]
fn overlapping_ai_request_never_submits_the_users_unfinished_line() {
    let (started, writing) = std::sync::mpsc::channel();
    let (release, response) = std::sync::mpsc::channel();
    let ai = fake_ai_with(move || {
        started.send(()).unwrap();
        response.recv_timeout(SETTLE).unwrap();
        "obsolete-instruction".into()
    });
    let daemon = spawn("automation-ai-session-owner");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let (mut peer, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    let (view, epoch) = attach_writer(&mut control, &session);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let rule = |client: &mut Client, goal: &str| {
        let saved = create(
            client,
            json!({
                "target": { "kind": "sessions", "session_ids": [session] },
                "trigger": { "kind": "every", "interval_ms": 3_600_000 },
                "text": "", "writer": { "goal": goal }, "submit": true
            }),
        )
        .unwrap();
        json!({
            "action": "fire_now", "rule_id": saved["rule_id"], "request_id": uuid_v4(),
            "expected_rule_revision": saved["rule_revision"], "expected_session_ids": [session]
        })
    };
    let first = rule(&mut control, "First");
    let second = rule(&mut peer, "Second");
    control.request("automation.update", first.clone()).unwrap();
    writing.recv_timeout(SETTLE).unwrap();
    // 같은 요청의 재전달은 조회만 한다.
    peer.request("automation.update", first).unwrap();
    // 비보호 요청은 거절하지 않고 예약을 남긴다 — 소유자가 끝나면 그때 보낸다.
    let queued = peer.request("automation.update", second).unwrap();
    let armed = &queued["rule"]["targets"][0];
    assert_eq!(armed["manual_fire"]["status"], "pending");
    assert_eq!(armed["phase"], "watching");
    send_input(&mut control, &session, &epoch, &view, "my-edits");
    release.send(()).unwrap();
    wait_journal(&mut control, &session, "my-edits");
    assert!(writing.recv_timeout(Duration::from_millis(1200)).is_err());
    let list = control.request("automation.list", json!({})).unwrap();
    for rule in list["rules"].as_array().unwrap() {
        let target = &rule["targets"][0];
        assert_ne!(target["in_flight"], true);
        assert_eq!(target["fires"], 0);
    }
    assert_eq!(records(&mut control, &session, "obsolete-instruction"), 0);
}

#[test]
fn pause_then_resume_discards_a_pending_ai_instruction_before_sending_again() {
    let (started, request) = std::sync::mpsc::channel();
    let (release, response) = std::sync::mpsc::channel();
    let mut first = true;
    let ai = fake_ai_with(move || {
        if std::mem::take(&mut first) {
            started.send(()).unwrap();
            response.recv_timeout(SETTLE).unwrap();
            "obsolete-instruction".into()
        } else {
            "fresh-instruction".into()
        }
    });
    let daemon = spawn("automation-ai-pause-resume");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "", "writer": { "goal": "Review the build" }, "submit": true
        }),
    )
    .unwrap();
    let action = |c: &mut Client, name: &str| {
        c.request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": name }),
        )
    };
    let request_id = uuid_v4();
    control
        .request(
            "automation.update",
            json!({
                "rule_id": rule["rule_id"], "action": "fire_now",
                "expected_rule_revision": rule["rule_revision"], "request_id": request_id
            }),
        )
        .unwrap();
    request
        .recv_timeout(SETTLE)
        .expect("first AI call in progress");
    action(&mut control, "pause").unwrap();
    action(&mut control, "resume").unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let list = control.request("automation.list", json!({})).unwrap();
        let target = &list["rules"][0]["targets"][0];
        if target["in_flight"] != true {
            assert_eq!(target["fires"], 0, "the cancelled instruction was sent");
            assert_eq!(target["manual_fire"]["request_id"], request_id);
            assert_eq!(target["manual_fire"]["status"], "cancelled");
            break;
        }
        assert!(
            Instant::now() < deadline,
            "pause and resume stayed busy until the obsolete server replied"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    // 첫 서버는 아직 답하지 않았다. 그 응답을 기다리지 않고 새 실행을 받아들인다.
    action(&mut control, "fire_now").unwrap();
    release.send(()).unwrap();
    // 취소한 지시는 알리지도 않는다 — 처음 오는 초안이 새 지시다.
    let draft = wait_fired(&mut control, &["failed", "ended", "paused"]);
    assert_eq!(draft["text"], "fresh-instruction");
    assert_typed_once(&mut control, &session, "fresh-instruction");
    assert_eq!(records(&mut control, &session, "obsolete-instruction"), 0);
    assert_eq!(ai.requests.lock().unwrap().len(), 2);
}

#[test]
fn changing_ai_connection_discards_a_pending_reply_from_the_previous_server() {
    let (started, request) = std::sync::mpsc::channel();
    let (release, response) = std::sync::mpsc::channel();
    let previous = fake_ai_with(move || {
        started.send(()).unwrap();
        response.recv_timeout(SETTLE).unwrap();
        "obsolete-server-instruction".into()
    });
    let current = fake_ai(&["current-server-instruction"]);
    let daemon = spawn("automation-ai-connection-generation");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": previous.base_url, "model": "previous-model" }),
        )
        .unwrap();
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "", "writer": { "goal": "Review the build" }, "submit": true
        }),
    )
    .unwrap();
    let action = |c: &mut Client, name: &str| {
        c.request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": name }),
        )
    };
    action(&mut control, "fire_now").unwrap();
    request
        .recv_timeout(SETTLE)
        .expect("previous AI call in progress");

    control
        .request(
            "automation.ai.set",
            json!({ "base_url": current.base_url, "model": "current-model" }),
        )
        .expect("replace the AI connection while the old call is running");
    release.send(()).unwrap();
    let deadline = Instant::now() + SETTLE;
    loop {
        let list = control.request("automation.list", json!({})).unwrap();
        let target = &list["rules"][0]["targets"][0];
        if target["in_flight"] != true {
            assert_ne!(
                target["reason_code"], "cli-draft",
                "the previous server supplied a draft: {target}"
            );
            assert_eq!(
                target["fires"], 0,
                "the discarded draft must not advance the rule"
            );
            break;
        }
        assert!(Instant::now() < deadline, "the previous call never drained");
        std::thread::sleep(Duration::from_millis(50));
    }

    action(&mut control, "fire_now").expect("retry with the current connection");
    let draft = wait_fired(&mut control, &["failed", "ended", "paused"]);
    assert_eq!(draft["text"], "current-server-instruction");
    assert_eq!(
        records(&mut control, &session, "current-server-instruction"),
        1
    );
    assert_eq!(
        records(&mut control, &session, "obsolete-server-instruction"),
        0
    );
    assert_eq!(previous.requests.lock().unwrap().len(), 1);
    assert_eq!(current.requests.lock().unwrap().len(), 1);
}

#[test]
fn an_exhausted_writer_api_reconnects_after_retry_after_without_manual_resume() {
    let mut first = true;
    let ai = fake_ai_outcomes_with(move || {
        if std::mem::take(&mut first) {
            Err((429, 1))
        } else {
            Ok("restored-after-quota".into())
        }
    });
    let daemon = spawn("automation-ai-quota-recovery");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "", "writer": { "goal": "Recover after the quota reset" }, "submit": true
        }),
    )
    .unwrap();
    control
        .request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": "fire_now" }),
        )
        .unwrap();

    let paused = wait_change(&mut control, "paused", &["failed", "fired"]);
    assert_eq!(paused["reason_code"], "ai-quota");
    let waiting = control.request("automation.list", json!({})).unwrap();
    assert!(waiting["rules"][0]["targets"][0]["next_fire_at_ms"].is_u64());
    let restored = wait_change(&mut control, "fired", &["failed", "ended"]);
    assert_eq!(restored["text"], "restored-after-quota");
    assert_eq!(ai.requests.lock().unwrap().len(), 2);
    assert!(records(&mut control, &session, "restored-after-quota") >= 1);
}

#[test]
fn continuous_ai_keeps_firing_after_done_and_a_stored_cap_until_paused_or_stopped() {
    let ai = fake_ai(&[
        "DONE",
        "first-milestone",
        "first-milestone",
        "next-milestone",
    ]);
    let daemon = spawn("automation-continuous");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    let (view, epoch) = attach_writer(&mut control, &session);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "test" }),
        )
        .expect("save AI connection");
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 10_000 },
            "writer": { "goal": "Implement the milestones", "continuous": true },
            "text": "",
            "submit": true,
            "max_fires": 1,
            "stop_phrase": "END THIS RUN"
        }),
    )
    .expect("create continuous rule");

    let unexpected = ["paused", "failed", "target_done", "ended"];
    let first = wait_fired(&mut control, &unexpected);
    assert_eq!(first["text"], "first-milestone");
    assert_typed_once(&mut control, &session, "first-milestone");
    // 사람이 그 터미널에서 보내야 다음 차례로 간다.
    send_input(&mut control, &session, &epoch, &view, "by-hand\r");
    let second = wait_fired(&mut control, &unexpected);
    assert_eq!(second["text"], "next-milestone");
    let list = control.request("automation.list", json!({})).unwrap();
    let fired = list["history"].as_array().unwrap();
    // 저널에는 입력 에코와 결과 출력이 모두 있다. 실제 실행 중복은 fired 기록으로 구분한다.
    assert_eq!(
        fired
            .iter()
            .filter(|event| event["text"] == "first-milestone")
            .count(),
        1
    );
    assert_eq!(
        fired
            .iter()
            .filter(|event| event["text"] == "next-milestone")
            .count(),
        1
    );
    assert!(records(&mut control, &session, "first-milestone") >= 1);
    assert!(records(&mut control, &session, "next-milestone") >= 1);

    let id = &rule["rule_id"];
    let paused = control
        .request(
            "automation.update",
            json!({ "rule_id": id, "action": "pause" }),
        )
        .expect("pause continuous rule");
    assert_eq!(paused["rule"]["status"], "paused");
    assert_eq!(paused["rule"]["targets"][0]["fires"], 2);
    let blocked = control
        .request(
            "automation.update",
            json!({ "rule_id": id, "action": "fire_now" }),
        )
        .expect_err("a manual pause takes precedence");
    assert_eq!(blocked["code"], "INVALID_STATE");
    send_input(&mut control, &session, &epoch, &view, "END THIS RUN\r");
    let stopped = wait_change(&mut control, "target_done", &["fired"]);
    assert_eq!(stopped["reason_code"], "stop-phrase");
    wait_change(&mut control, "ended", &["fired"]);
}

#[cfg(unix)]
#[test]
fn empty_ai_reply_never_types_text_or_enter() {
    let ai = fake_ai(&["<think>private-thought</think>   "]);
    let daemon = spawn("automation-empty-reply");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_line_shell(&mut control);
    let (view, epoch) = attach_writer(&mut control, &session);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "test" }),
        )
        .unwrap();
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "writer": { "goal": "Review the next step" },
            "text": "", "submit": true
        }),
    )
    .unwrap();
    control
        .request(
            "automation.update",
            json!({
                "rule_id": rule["rule_id"], "action": "fire_now"
            }),
        )
        .unwrap();
    let failed = wait_change(&mut control, "failed", &["fired", "held"]);
    assert_eq!(failed["reason_code"], "ai-empty-reply", "{failed}");
    assert!(failed["text"].is_null() && failed["detail"].is_null());
    assert_eq!(fires(&mut control), 0);

    // A manual line flushes any pending text. A stray Enter would add a second LINE.
    send_input(&mut control, &session, &epoch, &view, "manual-marker\r");
    wait_journal(&mut control, &session, "LINE[manual-marker]");
    assert_eq!(records(&mut control, &session, "LINE["), 1);
    assert_eq!(records(&mut control, &session, "private-thought"), 0);
}

#[test]
fn continuous_ai_reaches_the_provider_again_after_a_no_step_wait() {
    let ai = fake_ai(&["NO_STEP", "NO_STEP", "next-after-no-step"]);
    let daemon = spawn("automation-continuous-no-step");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    attach_writer(&mut control, &session);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "test" }),
        )
        .unwrap();
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 10_000 },
            "writer": { "goal": "Implement the milestones", "continuous": true },
            "text": "", "submit": true, "full_access": true
        }),
    )
    .unwrap();
    let waiting = wait_change(
        &mut control,
        "updated",
        &["held", "fired", "failed", "paused"],
    );
    assert_eq!(waiting["reason_code"], "ai-no-step");
    assert_eq!(ai.requests.lock().unwrap().len(), 2);

    let deadline = Instant::now() + Duration::from_secs(65);
    while ai.requests.lock().unwrap().len() < 3 {
        assert!(
            Instant::now() < deadline,
            "the scheduled retry never reached the local HTTP server"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
    let fired = wait_fired(&mut control, &["failed", "paused"]);
    assert_eq!(fired["text"], "next-after-no-step");
    assert_typed_once(&mut control, &session, "next-after-no-step");
    let requests = ai.requests.lock().unwrap();
    assert!(requests[2].0.starts_with("POST /v1/chat/completions "));
    assert_eq!(requests[1].1["messages"][2]["content"], "NO_STEP");
    assert!(requests[2].1["messages"][1]["content"]
        .as_str()
        .unwrap()
        .contains("one unresolved gap"));
    drop(requests);
    control
        .request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": "pause" }),
        )
        .unwrap();
}

/// AI가 지시를 쓰는 동안 그 터미널의 AI CLI가 끝나게 하고, 남은 맨 셸(echo)에 그 지시가 쳐졌는지
/// 돌려준다. `claude`라는 이름으로 도는 프로세스를 감시가 AI CLI로 보고, 끝나면 echo 셸이 남는다.
#[cfg(unix)]
fn cli_exits_while_the_ai_writes(tag: &str, agents: Value) -> (Value, bool) {
    let (started, request) = std::sync::mpsc::channel();
    let (release, response) = std::sync::mpsc::channel();
    let ai = fake_ai_with(move || {
        started.send(()).unwrap();
        response.recv_timeout(SETTLE).unwrap();
        "bare-shell-command".into()
    });
    let dir = std::env::temp_dir().join(format!("iyagi-fake-claude-{}", uuid_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let claude = dir.join("claude");
    std::os::unix::fs::symlink("/bin/sleep", &claude).unwrap();
    let daemon = spawn(tag);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    // `claude`는 AI CLI처럼 키 단위 입력 모드에서 돈다(줄 단위면 데몬이 CLI가 읽지 않는다고 본다).
    launch["argv"] = json!([
        "-c",
        format!(
            "stty -icanon; '{}' 600; exec '{}' echo",
            claude.display(),
            common::fixture_bin()
        )
    ]);
    let launched = control.request("workload.launch", launch).unwrap();
    let session = launched["session_id"].as_str().unwrap().to_string();
    let workload = launched["workload_id"].clone();
    let agent_pid = |c: &mut Client| {
        common::snapshot_workload(c, &workload).and_then(|w| w["agent"]["pid"].as_u64())
    };
    let deadline = Instant::now() + SETTLE;
    let pid = loop {
        if let Some(pid) = agent_pid(&mut control) {
            break pid;
        }
        assert!(
            Instant::now() < deadline,
            "the fake claude was never detected"
        );
        std::thread::sleep(Duration::from_millis(100));
    };
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "agents": agents,
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "", "writer": { "goal": "Keep the build green" }, "submit": true
        }),
    )
    .unwrap();
    control
        .request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": "fire_now" }),
        )
        .unwrap();
    request.recv_timeout(SETTLE).expect("AI call in progress");

    // AI가 쓰는 동안 CLI가 끝난다 — 감시가 알아챌 때까지 기다린 뒤 답을 돌려준다.
    let killed = std::process::Command::new("kill")
        .arg(pid.to_string())
        .status()
        .unwrap();
    assert!(killed.success());
    let deadline = Instant::now() + SETTLE;
    while agent_pid(&mut control).is_some() {
        assert!(Instant::now() < deadline, "the exit was never noticed");
        std::thread::sleep(Duration::from_millis(100));
    }
    release.send(()).unwrap();

    let deadline = Instant::now() + SETTLE;
    let target = loop {
        let list = control.request("automation.list", json!({})).unwrap();
        let target = list["rules"][0]["targets"][0].clone();
        if target["in_flight"] != true {
            break target;
        }
        assert!(Instant::now() < deadline, "the AI call never drained");
        std::thread::sleep(Duration::from_millis(50));
    };
    // 셸은 살아 있다 — 쳤다면 echo가 저널에 남겼을 것이다.
    let (view, epoch) = attach_writer(&mut control, &session);
    send_input(
        &mut control,
        &session,
        &epoch,
        &view,
        "shell-still-echoes\r",
    );
    wait_journal(&mut control, &session, "shell-still-echoes");
    let typed = control
        .request(
            "session.search",
            json!({ "session_id": session, "query": "bare-shell-command" }),
        )
        .unwrap()["matches"]
        .as_array()
        .is_some_and(|matches| !matches.is_empty());
    let _ = std::fs::remove_dir_all(&dir);
    (target, typed)
}

/// "AI CLI가 돌 때만"(`agents: []`): 정한 뒤 AI가 지시를 쓰는 동안 CLI가 끝나면 남은 맨 셸에
/// 그 지시를 치지 않는다 — 셸에서는 명령으로 실행된다. 보낸 것으로 세지도 않는다.
#[cfg(unix)]
#[test]
fn an_ai_cli_only_rule_never_types_into_the_bare_shell_left_after_the_cli_exits() {
    let (target, typed) = cli_exits_while_the_ai_writes("automation-agent-exits", json!([]));
    assert!(
        !typed,
        "the AI instruction reached the bare shell: {target}"
    );
    assert_eq!(target["fires"], 0, "{target}");
}

/// "가리지 않음"(`agents: null`)에서도 CLI가 바뀌면 이전 문맥의 AI 응답을 버린다.
#[cfg(unix)]
#[test]
fn an_any_program_rule_discards_the_ai_reply_after_the_cli_exits() {
    let (target, typed) = cli_exits_while_the_ai_writes("automation-any-program", Value::Null);
    assert!(
        !typed,
        "the AI instruction reached the bare shell: {target}"
    );
    assert_eq!(target["fires"], 0, "{target}");
    assert_ne!(target["reason_code"], "cli-draft", "{target}");
}

/// 자동 입력 직전 입력 줄을 지우는 키는 치지 않는다: AI CLI가 끝나는 중이면(프로세스는 있지만 더는
/// 읽지 않는다) 그 키는 남은 셸에 닿아 사람의 줄을 지운다. 치다 만 글이 있으면 "unsent-input"으로
/// 기다리고 알린다 — CLI가 끝나도 사람의 줄은 셸에 그대로 가고, 규칙의 글은 닿지 않는다.
#[cfg(unix)]
#[test]
fn a_half_typed_line_is_never_erased_into_the_shell_when_the_cli_exits() {
    // `claude`는 읽지 않는다 — 끝나는 중인 CLI처럼 받은 키가 줄 단위 입력에 쌓였다가 뒤의 셸로 간다.
    let dir = std::env::temp_dir().join(format!("iyagi-fake-claude-{}", uuid_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let claude = dir.join("claude");
    std::os::unix::fs::symlink("/bin/sleep", &claude).unwrap();
    let daemon = spawn("automation-draft-cli-exits");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    launch["argv"] = json!(["-c", format!("'{}' 600; {}", claude.display(), LINE_SHELL)]);
    let launched = control.request("workload.launch", launch).unwrap();
    let session = launched["session_id"].as_str().unwrap().to_string();
    let workload = launched["workload_id"].clone();
    let deadline = Instant::now() + SETTLE;
    let pid = loop {
        if let Some(pid) = common::snapshot_workload(&mut control, &workload)
            .and_then(|w| w["agent"]["pid"].as_u64())
        {
            break pid;
        }
        assert!(
            Instant::now() < deadline,
            "the fake claude was never detected"
        );
        std::thread::sleep(Duration::from_millis(100));
    };
    let (view, epoch) = attach_writer(&mut control, &session);
    send_input(&mut control, &session, &epoch, &view, "draft-in-cli");
    let typed_at = Instant::now();
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "agents": [],
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "bare-shell-command", "submit": true
        }),
    )
    .unwrap();
    // 치는 동안(5초)이 지나 보낼 때가 됐다.
    std::thread::sleep(Duration::from_millis(5_500).saturating_sub(typed_at.elapsed()));
    control
        .request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": "fire_now" }),
        )
        .unwrap();
    let failure = wait_change(&mut control, "failed", &["fired", "paused"]);
    assert_eq!(failure["reason_code"], "cli-not-reading", "{failure}");

    // CLI가 끝나고 셸이 사람의 줄을 받는다.
    assert!(std::process::Command::new("kill")
        .arg(pid.to_string())
        .status()
        .unwrap()
        .success());
    let deadline = Instant::now() + SETTLE;
    while std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stderr(std::process::Stdio::null())
        .status()
        .unwrap()
        .success()
    {
        assert!(Instant::now() < deadline, "the fake claude never exited");
        std::thread::sleep(Duration::from_millis(5));
    }
    send_input(&mut control, &session, &epoch, &view, "-done\r");
    let records = |c: &mut Client, query: &str| {
        c.request(
            "session.search",
            json!({ "session_id": session, "query": query }),
        )
        .unwrap()["matches"]
            .as_array()
            .unwrap()
            .len()
    };
    // 셸이 읽은 줄만 LINE[…]으로 찍힌다 — 터미널 에코와 같은 레코드로 합쳐져도 구분된다.
    // (에코와 셸 출력이 한 레코드에 들어가면 `-done`은 한 건으로만 세진다 — 예전 대기
    //  조건은 셸이 줄을 읽었는데도 시간 초과로 끝났다.)
    while records(&mut control, "LINE[") == 0 {
        assert!(Instant::now() < deadline, "the shell never read a line");
        std::thread::sleep(Duration::from_millis(50));
    }
    // 셸이 읽은 한 줄이 사람이 친 그대로다 — 지우는 키도 규칙의 글도 끼지 않았다.
    assert_eq!(
        records(&mut control, "LINE[draft-in-cli-done]"),
        1,
        "the person's line was erased or mixed"
    );
    assert_eq!(
        records(&mut control, "LINE["),
        1,
        "the shell read another line"
    );
    assert_eq!(records(&mut control, "bare-shell-command"), 0);
    let list = control.request("automation.list", json!({})).unwrap();
    assert_eq!(list["rules"][0]["targets"][0]["fires"], 0, "{list}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// 가짜 AI CLI(`claude` 이름의 링크) 하나를 띄운 데몬. 끝나면 CLI 프로세스와 링크를 치운다(실패해도).
#[cfg(unix)]
struct FakeCli {
    control: Client,
    session: String,
    pid: u64,
    dir: std::path::PathBuf,
    _daemon: DaemonProc,
}

#[cfg(unix)]
impl Drop for FakeCli {
    fn drop(&mut self) {
        let _ = std::process::Command::new("kill")
            .arg(self.pid.to_string())
            .stderr(std::process::Stdio::null())
            .status();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// `script`의 `{claude}`를 `program`을 가리키는 `claude` 링크로 바꿔 띄우고, 감시가 알아본 뒤 고정 글을
/// 보내는 "AI CLI가 돌 때만" 규칙을 곧바로 보낸다.
#[cfg(unix)]
fn fire_ai_at_fake_cli(tag: &str, program: &str, script: &str, ai: &FakeAi) -> FakeCli {
    let dir = std::env::temp_dir().join(format!("iyagi-fake-claude-{}", uuid_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let claude = dir.join("claude");
    std::os::unix::fs::symlink(program, &claude).unwrap();
    let daemon = spawn(tag);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    launch["argv"] = json!([
        "-c",
        script.replace("{claude}", &format!("'{}'", claude.display()))
    ]);
    let launched = control.request("workload.launch", launch).unwrap();
    let session = launched["session_id"].as_str().unwrap().to_string();
    let workload = launched["workload_id"].clone();
    let deadline = Instant::now() + SETTLE;
    let pid = loop {
        if let Some(pid) = common::snapshot_workload(&mut control, &workload)
            .and_then(|w| w["agent"]["pid"].as_u64())
        {
            break pid;
        }
        assert!(
            Instant::now() < deadline,
            "the fake claude was never detected"
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "agents": [],
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "", "writer": { "goal": "Review the next step" },
            "protected": true, "submit": true
        }),
    )
    .unwrap();
    control
        .request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": "fire_now" }),
        )
        .unwrap();
    FakeCli {
        control,
        session,
        pid,
        dir,
        _daemon: daemon,
    }
}

#[cfg(unix)]
fn fire_at_a_fake_cli(tag: &str, program: &str, script: &str) -> FakeCli {
    let dir = std::env::temp_dir().join(format!("iyagi-fake-claude-{}", uuid_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let claude = dir.join("claude");
    std::os::unix::fs::symlink(program, &claude).unwrap();
    let daemon = spawn(tag);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    launch["argv"] = json!([
        "-c",
        script.replace("{claude}", &format!("'{}'", claude.display()))
    ]);
    let launched = control.request("workload.launch", launch).unwrap();
    let session = launched["session_id"].as_str().unwrap().to_string();
    let workload = launched["workload_id"].clone();
    let deadline = Instant::now() + SETTLE;
    let pid = loop {
        if let Some(pid) = common::snapshot_workload(&mut control, &workload)
            .and_then(|w| w["agent"]["pid"].as_u64())
        {
            break pid;
        }
        assert!(
            Instant::now() < deadline,
            "the fake claude was never detected"
        );
        std::thread::sleep(Duration::from_millis(100));
    };
    let rule = create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "agents": [],
            "trigger": { "kind": "every", "interval_ms": 3_600_000 },
            "text": "bare-shell-command", "submit": true
        }),
    )
    .unwrap();
    control
        .request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": "fire_now" }),
        )
        .unwrap();
    FakeCli {
        control,
        session,
        pid,
        dir,
        _daemon: daemon,
    }
}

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

/// The terminal's own echo and the line the fixture writes back after Enter: one record or
/// two, depending on whether the second had arrived by now.
fn assert_typed_once(control: &mut Client, session: &str, text: &str) {
    let found = records(control, session, text);
    assert!((1..=2).contains(&found), "{text}: {found} records");
}

#[cfg(unix)]
fn fires(control: &mut Client) -> u64 {
    let list = control.request("automation.list", json!({})).unwrap();
    list["rules"][0]["targets"][0]["fires"].as_u64().unwrap()
}

#[cfg(unix)]
#[test]
fn full_size_multibyte_ai_reply_reaches_the_pty_as_one_paste() {
    let first = format!("HEAD-{}", "한".repeat(1330));
    let reply = format!("{first}\r\n🧪");
    let ai = fake_ai(&[&reply]);
    // Record exactly what the CLI received, without the PTY translating CR to LF.
    let mut cli = fire_ai_at_fake_cli(
        "automation-full-size-paste",
        "/usr/bin/tee",
        "stty raw -echo; printf '\\033[?2004hREADY\\n'; exec {claude} {claude}.input",
        &ai,
    );
    let pending = wait_change(&mut cli.control, "paused", &["fired", "failed"]);
    assert_eq!(pending["text"], format!("{first}\n🧪"));
    let list = cli.control.request("automation.list", json!({})).unwrap();
    let rule = &list["rules"][0];
    cli.control
        .request(
            "automation.update",
            json!({
                "rule_id": rule["rule_id"], "action": "approve", "risk_confirmed": true,
                "session_id": cli.session, "review_id": rule["targets"][0]["review_id"]
            }),
        )
        .unwrap();
    let expected = format!("\x1b[200~{first}\r🧪\x1b[201~\r");
    let path = cli.dir.join("claude.input");
    wait_fired(&mut cli.control, &["failed"]);
    let deadline = Instant::now() + SETTLE;
    while std::fs::metadata(&path).unwrap().len() < expected.len() as u64
        && Instant::now() < deadline
    {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(std::fs::read_to_string(path).unwrap(), expected);
}

#[cfg(unix)]
#[test]
fn protected_ai_blocks_raw_newlines_and_consumes_each_review_id_once() {
    let ai = fake_ai(&["first-line\nsecond-line"]);
    let mut cli = fire_ai_at_fake_cli(
        "automation-review-newlines",
        &common::fixture_bin(),
        "printf 'READY\\n'; stty -icanon -echo; exec {claude} echo",
        &ai,
    );
    let pending = wait_change(&mut cli.control, "paused", &["fired", "failed"]);
    assert_eq!(pending["text"], "first-line\nsecond-line");
    let list = cli.control.request("automation.list", json!({})).unwrap();
    let rule = &list["rules"][0];
    let approve = json!({"rule_id":rule["rule_id"], "action":"approve","risk_confirmed":true, "session_id":cli.session,
        "review_id":rule["targets"][0]["review_id"]});
    cli.control
        .request("automation.update", approve.clone())
        .unwrap();
    let failure = wait_change(&mut cli.control, "failed", &["fired"]);
    assert_eq!(failure["reason_code"], "multiline-unprotected");
    let error = cli
        .control
        .request("automation.update", approve.clone())
        .unwrap_err();
    assert_eq!(error["details"]["reason_code"], "automation_review_changed");
    let list = cli.control.request("automation.list", json!({})).unwrap();
    let target = &list["rules"][0]["targets"][0];
    assert_ne!(target["review_id"], approve["review_id"]);
    assert_eq!(target["review_status"], "pending");
    assert_eq!(target["pending_text"], "first-line\nsecond-line");
    assert_eq!(target["pending_submit"], true);
    assert_eq!(target["fires"], 0);
    assert_eq!(records(&mut cli.control, &cli.session, "first-line"), 0);
    assert_eq!(list["history"][0]["reason_code"], "multiline-unprotected");
    assert_eq!(list["history"][1]["reason_code"], "approved");

    // 한 바이트도 쓰지 못한 제안을 한 줄로 고치고 새로 승인하면 한 번만 전송한다.
    cli.control
        .request(
            "automation.fields",
            json!({"rule_id":rule["rule_id"], "session_id":cli.session, "review_id":target["review_id"],
                "action":"apply", "choices":[{"kind":"accept"},{"kind":"reject"}], "submit":true}),
        )
        .unwrap();
    let edited = cli.control.request("automation.list", json!({})).unwrap();
    let next = &edited["rules"][0]["targets"][0];
    assert_eq!(next["pending_text"], "first-line");
    let mut retry = approve;
    retry["review_id"] = next["review_id"].clone();
    cli.control
        .request("automation.update", retry.clone())
        .unwrap();
    let fired = wait_fired(&mut cli.control, &["failed"]);
    assert_eq!(
        fired["audit"]["proposal_id"],
        pending["audit"]["proposal_id"]
    );
    assert!(cli.control.request("automation.update", retry).is_err());
    assert_eq!(fires(&mut cli.control), 1);
    assert_eq!(records(&mut cli.control, &cli.session, "first-line"), 1);
    assert_eq!(records(&mut cli.control, &cli.session, "second-line"), 0);
}

#[cfg(unix)]
#[test]
fn protected_ai_echo_timeout_withholds_enter_and_blocks_replay() {
    let ai = fake_ai(&["unconfirmed-input"]);
    let mut cli = fire_ai_at_fake_cli(
        "automation-review-timeout",
        "/bin/sleep",
        "printf 'READY\\n'; stty -icanon -echo; exec {claude} 600",
        &ai,
    );
    wait_change(&mut cli.control, "paused", &["fired", "failed"]);
    let list = cli.control.request("automation.list", json!({})).unwrap();
    let rule = &list["rules"][0];
    let approve = json!({"rule_id":rule["rule_id"], "action":"approve", "session_id":cli.session,
        "review_id":rule["targets"][0]["review_id"]});
    let accepted = cli
        .control
        .request("automation.update", approve.clone())
        .unwrap();
    assert!(cli
        .control
        .request("automation.update", approve.clone())
        .is_err());
    let failure = wait_change(&mut cli.control, "failed", &["fired"]);
    assert_eq!(failure["reason_code"], "submit-timeout", "{failure}");
    let diagnostics = cli
        .control
        .request("automation.diagnostics", json!({}))
        .unwrap();
    assert!(accepted["correlation_id"].is_string());
    assert_eq!(accepted["correlation_id"], failure["audit"]["proposal_id"]);
    assert_eq!(diagnostics["metrics"]["attempts"], 2);
    assert_eq!(diagnostics["metrics"]["failed"], 1);
    assert_eq!(diagnostics["metrics"]["in_flight"], 0);
    assert_eq!(diagnostics["metrics"]["sent"], 0);
    assert_eq!(diagnostics["metrics"]["rpc_rejected"], 1);
    assert!(diagnostics["metrics"]["job_p95_ms"].as_u64().unwrap() >= 1000);
    let timeout = diagnostics["recent"]
        .as_array()
        .unwrap()
        .iter()
        .find(|event| event["fault"] == "timeout")
        .unwrap();
    assert_eq!(timeout["correlation_id"], accepted["correlation_id"]);
    assert_eq!(timeout["operation"], "delivery");
    assert!(!diagnostics.to_string().contains("unconfirmed-input"));
    let list = cli.control.request("automation.list", json!({})).unwrap();
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["review_status"], "partial");
    assert_eq!(target["reason_code"], "left-unsent");
    assert_eq!(target["pending_text"], "unconfirmed-input");
    assert_eq!(target["fires"], 0);
    assert!(cli.control.request("automation.update", approve).is_err());
}

#[cfg(unix)]
#[test]
fn partial_ai_input_can_be_undone_once_and_then_resumed() {
    let ai = fake_ai(&["partial-ai-input", "fresh-ai-input"]);
    let mut cli = fire_ai_at_fake_cli(
        "automation-partial-undo",
        &common::fixture_bin(),
        "printf 'READY\\n'; stty -icanon -echo; exec {claude} echo",
        &ai,
    );
    let rule_id = cli.control.request("automation.list", json!({})).unwrap()["rules"][0]["rule_id"]
        .as_str()
        .unwrap()
        .to_string();
    let pending = wait_change(&mut cli.control, "paused", &["fired", "failed"]);
    assert_eq!(pending["reason_code"], "ai-approval");
    let review_id = cli.control.request("automation.list", json!({})).unwrap()["rules"][0]
        ["targets"][0]["review_id"]
        .as_str()
        .unwrap()
        .to_string();
    cli.control.request(
        "automation.update",
        json!({ "rule_id": rule_id, "action": "approve", "session_id": cli.session, "review_id": review_id }),
    ).unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while records(&mut cli.control, &cli.session, "partial-ai-input") == 0 {
        assert!(
            Instant::now() < deadline,
            "partial AI text never reached the terminal: {:?}",
            cli.control.request("automation.list", json!({})).unwrap()
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    cli.control
        .request(
            "automation.update",
            json!({ "rule_id": rule_id, "action": "pause" }),
        )
        .unwrap();
    let failure = wait_change(&mut cli.control, "failed", &["fired", "paused"]);
    assert_eq!(failure["reason_code"], "left-unsent", "{failure}");
    let list = cli.control.request("automation.list", json!({})).unwrap();
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["review_status"], "partial");
    assert_eq!(target["pending_text"], "partial-ai-input");
    assert_eq!(target["fires"], 0);
    let review_id = target["review_id"].as_str().unwrap().to_string();

    let undone = cli.control.request(
        "automation.update",
        json!({ "rule_id": rule_id, "action": "undo", "session_id": cli.session, "review_id": review_id }),
    ).expect("undo the partial AI input");
    assert_eq!(undone["rule"]["targets"][0]["review_status"], "undone");
    let again = cli.control.request(
        "automation.update",
        json!({ "rule_id": rule_id, "action": "undo", "session_id": cli.session, "review_id": review_id }),
    ).unwrap_err();
    assert_eq!(again["details"]["reason_code"], "automation_undo_missing");

    cli.control
        .request(
            "automation.update",
            json!({ "rule_id": rule_id, "action": "resume" }),
        )
        .unwrap();
    std::thread::sleep(Duration::from_millis(3_100));
    cli.control
        .request(
            "automation.update",
            json!({ "rule_id": rule_id, "action": "fire_now" }),
        )
        .unwrap();
    let pending = wait_change(&mut cli.control, "paused", &["fired", "failed"]);
    assert_eq!(pending["reason_code"], "ai-approval");
    assert_eq!(pending["text"], "fresh-ai-input");
    let review_id = cli.control.request("automation.list", json!({})).unwrap()["rules"][0]
        ["targets"][0]["review_id"]
        .as_str()
        .unwrap()
        .to_string();
    cli.control.request(
        "automation.update",
        json!({ "rule_id": rule_id, "action": "approve", "session_id": cli.session, "review_id": review_id }),
    ).unwrap();
    let fired = wait_fired(&mut cli.control, &["failed", "paused"]);
    assert_eq!(fired["text"], "fresh-ai-input");
    assert_eq!(records(&mut cli.control, &cli.session, "fresh-ai-input"), 1);
    assert_eq!(
        records(&mut cli.control, &cli.session, "partial-ai-input"),
        1
    );
}

/// "AI CLI가 돌 때만" 규칙은 입력을 읽는 CLI에 직접 쓴다.
#[cfg(unix)]
#[test]
fn an_ai_cli_rule_types_and_submits_directly() {
    let mut cli = fire_at_a_fake_cli(
        "automation-cli-draft",
        &common::fixture_bin(),
        "stty -icanon -echo; exec {claude} echo",
    );
    let fired = wait_change(&mut cli.control, "fired", &["paused", "failed", "held"]);
    assert_eq!(fired["text"], "bare-shell-command", "{fired}");
    assert_eq!(fires(&mut cli.control), 1);
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(
        records(&mut cli.control, &cli.session, "bare-shell-command"),
        1
    );
}

/// 끝나기 시작한 CLI: 터미널을 줄 단위로 되돌렸다(프로세스는 아직 있다) — 아무것도 치지 않는다.
#[cfg(unix)]
#[test]
fn a_cli_back_in_line_mode_gets_nothing_typed() {
    let mut cli = fire_at_a_fake_cli(
        "automation-cli-line-mode",
        "/bin/sleep",
        &format!("{{claude}} 600; {LINE_SHELL}"),
    );
    let failure = wait_change(&mut cli.control, "failed", &["fired"]);
    assert_eq!(failure["reason_code"], "cli-not-reading", "{failure}");
    assert_eq!(fires(&mut cli.control), 0);
    // 터미널이 친 글을 되비추는 모드다 — 쳤다면 저널에 남았다.
    assert_eq!(
        records(&mut cli.control, &cli.session, "bare-shell-command"),
        0
    );
}

/// 검사로는 읽는 것처럼 보이는 CLI(앞 그룹·키 단위 모드·쌓인 입력 없음)가 곧 끝나도 남은 셸에는 아무것도
/// 가지 않는다 — 데몬은 AI CLI에 바이트를 쓰지 않는다. 셸이 읽은 줄은 사람이 친 그대로다.
#[cfg(unix)]
#[test]
fn a_cli_exit_after_the_text_write_reports_left_unsent() {
    let mut cli = fire_at_a_fake_cli(
        "automation-cli-exits-after-check",
        "/bin/sleep",
        &format!("stty -icanon -echo; {{claude}} 600; {LINE_SHELL}"),
    );
    let failure = wait_change(&mut cli.control, "failed", &["fired", "paused"]);
    assert_eq!(failure["reason_code"], "left-unsent", "{failure}");
    assert_eq!(fires(&mut cli.control), 0);
    assert!(std::process::Command::new("kill")
        .arg(cli.pid.to_string())
        .status()
        .unwrap()
        .success());
    let (view, epoch) = attach_writer(&mut cli.control, &cli.session);
    send_input(&mut cli.control, &cli.session, &epoch, &view, "-done\r");
    let deadline = Instant::now() + SETTLE;
    while records(
        &mut cli.control,
        &cli.session,
        "LINE[bare-shell-command-done]",
    ) == 0
    {
        assert!(Instant::now() < deadline, "the shell never read the line");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// 멈추거나(Ctrl-Z) 뒤로 보낸 CLI: 프로세스는 살아 있지만 터미널 입력은 앞의 셸이 받는다 — 셸도 키 단위
/// 모드(zsh 줄 편집기처럼)여서 앞(foreground) 그룹만이 가른다. 아무것도 치지 않는다.
#[cfg(unix)]
#[test]
fn a_suspended_or_background_cli_gets_nothing_typed() {
    let mut cli = fire_at_a_fake_cli(
        "automation-cli-in-background",
        "/bin/sleep",
        "set -m; {claude} 600 & stty -icanon; wait",
    );
    let failure = wait_change(&mut cli.control, "failed", &["fired"]);
    assert_eq!(failure["reason_code"], "cli-not-reading", "{failure}");
    assert_eq!(fires(&mut cli.control), 0);
    assert_eq!(
        records(&mut cli.control, &cli.session, "bare-shell-command"),
        0
    );
}

#[test]
fn protected_ai_input_waits_for_approval_and_rejection_never_writes() {
    let ai = fake_ai(&[
        "outdated-instruction",
        "approved-instruction",
        "rejected-instruction",
    ]);
    let daemon = spawn("automation-protected-ai");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    let (view, epoch) = attach_writer(&mut control, &session);
    send_input(&mut control, &session, &epoch, &view, "review-context\r");
    wait_journal(&mut control, &session, "review-context");
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .expect("automation.ai.set");
    let rule = create(
        &mut control,
        json!({
            "name": "protected AI",
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "every", "interval_ms": 10_000 },
            "text": "",
            "writer": { "goal": "Review each step" },
            "protected": true,
            "submit": true,
            "max_fires": 10,
        }),
    )
    .expect("automation.create");
    let rule_id = rule["rule_id"].as_str().unwrap();

    let pending = wait_change(&mut control, "paused", &["fired", "failed"]);
    assert_eq!(pending["reason_code"], "ai-approval");
    assert_eq!(pending["text"], "outdated-instruction");
    let list = control.request("automation.list", json!({})).unwrap();
    let old_id = &list["rules"][0]["targets"][0]["review_id"];
    send_input(&mut control, &session, &epoch, &view, "new-context\r");
    wait_journal(&mut control, &session, "new-context");
    let stale = control.request("automation.list", json!({})).unwrap();
    assert_eq!(stale["rules"][0]["targets"][0]["draft_stale"], true);
    for (action, id) in [("approve", old_id), ("regenerate", &Value::Null)] {
        assert!(control.request(
            "automation.update",
            json!({ "rule_id": rule_id, "action": action, "session_id": session, "review_id": id }),
        ).is_err());
    }
    control.request(
        "automation.update",
        json!({ "rule_id": rule_id, "action": "regenerate", "session_id": session, "review_id": old_id }),
    ).expect("regenerate the stale proposal");
    let pending = wait_change(&mut control, "paused", &["fired", "failed"]);
    assert_eq!(records(&mut control, &session, "outdated-instruction"), 0);
    assert_eq!(pending["text"], "approved-instruction");
    assert_eq!(records(&mut control, &session, "approved-instruction"), 0);
    let list = control.request("automation.list", json!({})).unwrap();
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["fires"], 0);
    assert_eq!(target["review_status"], "pending");
    assert_eq!(target["pending_text"], "approved-instruction");

    assert!(target["review_id"].is_string());
    let approved = control
        .request(
            "automation.update",
            json!({ "rule_id": rule_id, "action": "approve", "session_id": session, "review_id": target["review_id"] }),
        )
        .expect("approve");
    assert_eq!(
        approved["rule"]["targets"][0]["review_status"], "approved",
        "{approved}"
    );
    let fired = wait_fired(&mut control, &["failed"]);
    assert_eq!(fired["text"], "approved-instruction");
    assert_typed_once(&mut control, &session, "approved-instruction");

    // The PTY echo of the previous instruction is not new evidence.
    send_input(
        &mut control,
        &session,
        &epoch,
        &view,
        "validation completed, review next task\r",
    );
    wait_journal(&mut control, &session, "validation completed");
    let pending = wait_change(&mut control, "paused", &["fired", "failed"]);
    assert_eq!(pending["text"], "rejected-instruction");
    let next = control.request("automation.list", json!({})).unwrap();
    let review_id = &next["rules"][0]["targets"][0]["review_id"];
    assert_ne!(review_id, &target["review_id"]);
    assert!(control
        .request(
            "automation.update",
            json!({ "rule_id": rule_id, "action": "approve", "session_id": session, "review_id": target["review_id"] }),
        )
        .is_err());
    control
        .request(
            "automation.update",
            json!({ "rule_id": rule_id, "action": "reject", "session_id": session, "review_id": review_id }),
        )
        .expect("reject");
    assert_eq!(records(&mut control, &session, "rejected-instruction"), 0);
    let list = control.request("automation.list", json!({})).unwrap();
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["fires"], 1);
    assert_eq!(target["review_status"], "rejected");
    assert_eq!(ai.requests.lock().unwrap().len(), 3);
    let start = Instant::now();
    let budget = term_core::AdmissionRequest {
        reservation_bytes: 32 << 20,
        cpu_slots: 2,
    };
    loop {
        let report = iyagi_termd_lib::replay_model_history(&daemon.data_dir, budget, 2).unwrap();
        let q = report.routing.providers[0].stats.quality;
        if q.samples == 3 {
            assert_eq!((q.reviews, q.adopted, q.reworked, q.checks), (2, 1, 1, 0));
            assert_eq!(q.verification_bps, None);
            break;
        }
        assert!(
            start.elapsed() < Duration::from_secs(3),
            "missing proposal labels: {q:?}"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn protected_rule_holds_a_password_prompt_and_releases_after_it_clears() {
    let daemon = spawn("automation-protected-password");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    let (view, epoch) = attach_writer(&mut control, &session);
    create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "output", "phrase": "NEXT-INPUT" },
            "text": "protected-command",
            "protected": true,
            "submit": true,
            "max_fires": 1,
        }),
    )
    .unwrap();
    send_input(&mut control, &session, &epoch, &view, "NEXT-INPUT\r");
    wait_journal(&mut control, &session, "NEXT-INPUT");
    send_input(&mut control, &session, &epoch, &view, "Password:");
    wait_journal(&mut control, &session, "Password:");
    send_input(&mut control, &session, &epoch, &view, "\x15");

    let held = wait_change(&mut control, "held", &["fired", "failed"]);
    assert_eq!(held["reason_code"], "secret-prompt");
    assert_eq!(records(&mut control, &session, "protected-command"), 0);
    send_input(&mut control, &session, &epoch, &view, "safe\r");
    let fired = wait_fired(&mut control, &["failed"]);
    assert_eq!(fired["text"], "protected-command");
    assert_typed_once(&mut control, &session, "protected-command");
    let list = control.request("automation.list", json!({})).unwrap();
    assert!(list["history"]
        .as_array()
        .unwrap()
        .iter()
        .any(|event| { event["change"] == "updated" && event["reason_code"] == "released" }));
}

#[test]
fn protected_rule_holds_an_unsent_line_and_releases_after_ctrl_u() {
    let daemon = spawn("automation-protected-unsent");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    let (view, epoch) = attach_writer(&mut control, &session);
    create(
        &mut control,
        json!({
            "target": { "kind": "sessions", "session_ids": [session] },
            "trigger": { "kind": "output", "phrase": "NEXT-INPUT" },
            "text": "protected-command",
            "protected": true,
            "submit": true,
            "max_fires": 1,
        }),
    )
    .unwrap();
    send_input(&mut control, &session, &epoch, &view, "NEXT-INPUT\r");
    wait_journal(&mut control, &session, "NEXT-INPUT");
    send_input(&mut control, &session, &epoch, &view, "half-typed");

    let held = wait_change(&mut control, "held", &["fired", "failed"]);
    assert_eq!(held["reason_code"], "unsent-input");
    assert_eq!(records(&mut control, &session, "protected-command"), 0);
    send_input(&mut control, &session, &epoch, &view, "\x15");
    wait_fired(&mut control, &["failed"]);
    assert_typed_once(&mut control, &session, "protected-command");
}

#[test]
fn protected_save_methods_require_protection_on_both_create_and_edit() {
    let daemon = spawn("automation-protected-save");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut spec = json!({
        "name": "protected",
        "target": { "kind": "all" },
        "trigger": { "kind": "every", "interval_ms": 60_000 },
        "text": "continue",
        "submit": true,
    });
    assert!(control
        .request("automation.create_protected", json!({ "spec": spec }))
        .is_err());
    spec["protected"] = json!(true);
    let created = control
        .request("automation.create_protected", json!({ "spec": spec }))
        .unwrap();
    let id = &created["rule"]["rule_id"];
    assert_eq!(created["rule"]["spec"]["protected"], true);
    spec["text"] = json!("next step");
    let updated = control
        .request(
            "automation.update_protected",
            json!({ "rule_id": id, "spec": spec }),
        )
        .unwrap();
    assert_eq!(updated["rule"]["spec"]["text"], "next step");
    spec["protected"] = json!(false);
    assert!(control
        .request(
            "automation.update_protected",
            json!({ "rule_id": id, "spec": spec }),
        )
        .is_err());
    let list = control.request("automation.list", json!({})).unwrap();
    assert_eq!(list["rules"].as_array().unwrap().len(), 1);
    assert_eq!(list["rules"][0]["spec"]["protected"], true);
}

#[test]
fn audit_survives_restart_and_storage_failure_without_replaying_approval() {
    let dir = tempfile::tempdir().unwrap();
    let config = Some(common::relaxed_admission(json!({})));
    // Secrets are now blocked before review. Exercise audit masking on
    // metadata and use non-sensitive proposals for the delivery retry.
    let ai = fake_ai(&["review-one", "review-two"]);
    let mut daemon = DaemonProc::spawn_on(dir.path().into(), "audit-first", config.clone());
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut client);
    let (view, epoch) = attach_writer(&mut client, &session);
    send_input(&mut client, &session, &epoch, &view, "audit-ready\r");
    wait_journal(&mut client, &session, "audit-ready");
    client
        .request(
            "automation.ai.set",
            json!({"base_url":ai.base_url,"model":"fake"}),
        )
        .unwrap();
    let rule = create(
        &mut client,
        json!({
            "target":{"kind":"sessions","session_ids":[session]},
            "trigger":{"kind":"every","interval_ms":3_600_000}, "text":"",
            "writer":{"goal":"inspect changes"}, "protected":true,"submit":true,
            "name":"API_KEY=hidden-one"
        }),
    )
    .unwrap();
    let id = &rule["rule_id"];
    assert_eq!(rule["spec"]["name"], "[redacted]");
    let action = |c: &mut Client, name: &str| {
        let target = &c.request("automation.list", json!({})).unwrap()["rules"][0]["targets"][0];
        c.request("automation.update",json!({"rule_id":id,"action":name,"session_id":session,"review_id":target["review_id"]}))
    };
    let draft = |c: &mut Client| {
        c.request(
            "automation.update",
            json!({"rule_id":id,"action":"fire_now"}),
        )
        .unwrap();
        let pending = wait_change(c, "paused", &["failed", "fired"]);
        assert_eq!(pending["name"], "[redacted]");
        pending["audit"]["proposal_id"]
            .as_str()
            .unwrap()
            .to_string()
    };
    // Respect the manual input guard after the readiness probe.
    std::thread::sleep(Duration::from_millis(5_100));
    let first = draft(&mut client);
    let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
    db.execute_batch("CREATE TRIGGER block_log BEFORE INSERT ON automation_history BEGIN SELECT RAISE(FAIL, 'offline'); END;").unwrap();
    let err = action(&mut client, "approve").unwrap_err();
    assert_eq!(
        err["details"]["reason_code"],
        "automation_history_unavailable"
    );
    assert_eq!(
        client.request("automation.history", json!({})).unwrap()["pending_save"],
        true
    );
    assert_eq!(records(&mut client, &session, "review-one"), 0);
    assert_eq!(err["details"]["correlation_id"], first);
    let blocked = client.request("automation.health", json!({})).unwrap();
    assert_eq!(blocked["condition"], "audit_blocked");
    assert_eq!(blocked["live"], true);
    assert_eq!(blocked["ready"], false);
    let report = client.request("automation.diagnostics", json!({})).unwrap();
    assert!(report["recent"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["fault"] == "storage" && e["correlation_id"] == first));
    assert!(!report.to_string().contains("hidden-"));
    db.execute_batch("DROP TRIGGER block_log").unwrap();
    action(&mut client, "approve").unwrap();
    let fired = wait_fired(&mut client, &[]);
    assert_eq!(fired["audit"]["proposal_id"], first);
    assert_eq!(fired["name"], "[redacted]");
    assert_eq!(records(&mut client, &session, "review-one"), 1);
    std::thread::sleep(Duration::from_millis(3100));
    let second = draft(&mut client);
    assert_ne!(first, second);
    let rejected = action(&mut client, "reject").unwrap();
    assert_eq!(rejected["correlation_id"], second);
    let recovered = client.request("automation.diagnostics", json!({})).unwrap();
    assert_eq!(recovered["health"]["ready"], true);
    assert_eq!(recovered["metrics"]["rejected"], 1);
    assert_eq!(recovered["metrics"]["sent"], 1);
    assert_eq!(recovered["metrics"]["failed"], 1);
    let before = client.request("automation.history", json!({})).unwrap();
    assert_eq!(before["pending_save"], false);
    assert!(!before.to_string().contains("hidden-"));
    assert_eq!(before["history"][0]["audit"]["proposal_id"], second);
    assert_eq!(before["history"][0]["reason_code"], "rejected");
    let events = before["history"].as_array().unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|e| e["reason_code"] == "approved")
            .count(),
        2
    );
    assert_eq!(events.iter().filter(|e| e["change"] == "fired").count(), 1);
    assert!(events
        .iter()
        .any(|e| e["reason_code"] == "audit-unavailable"));
    drop(client);
    daemon.kill();
    let legacy =
        json!({"rule_id":id, "at_ms":123, "change":"failed", "detail":"password=hidden-legacy"});
    db.execute(
        "INSERT INTO automation_history(event_json) VALUES (?1)",
        [legacy.to_string()],
    )
    .unwrap();
    let restarted = DaemonProc::spawn_on(dir.path().into(), "audit-next", config);
    let (mut restored, _) = Client::control(&restarted.endpoint, &restarted.token);
    let page = restored.request("automation.history", json!({})).unwrap();
    assert_eq!(page["history"][0]["detail"], "[redacted]");
    let earlier = restored
        .request(
            "automation.history",
            json!({"before":page["history"][0]["event_id"]}),
        )
        .unwrap();
    assert_eq!(earlier, before);
    let raw: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM automation_history WHERE event_json LIKE '%hidden-%'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(raw, 0);
}

#[test]
fn history_management_is_confirmed_filtered_and_persistent() {
    let dir = tempfile::tempdir().unwrap();
    let config = Some(common::relaxed_admission(json!({})));
    let mut initial = DaemonProc::spawn_on(dir.path().into(), "archive-init", config.clone());
    let (mut client, _) = Client::control(&initial.endpoint, &initial.token);
    client.request("automation.list", json!({})).unwrap();
    drop(client);
    initial.kill();
    let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
    let id = term_contracts::ids::AutomationId::generate();
    let target = term_contracts::ids::SessionId::generate();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    for index in 0..1003 {
        let entry = json!({"event_id":format!("existing-{index}"),"rule_id":id,"session_id":target,"at_ms":if index < 1000 { index } else {now},
            "change":"updated", "reason_code":if index == 1002 {"rejected"} else {"approved"},
            "text":if index==1001 {"--token PRIVATE-VALUE".to_string()} else {format!("build {index}")}});
        db.execute(
            "INSERT INTO automation_history(event_json) VALUES (?1)",
            [entry.to_string()],
        )
        .unwrap();
    }
    let mut daemon = DaemonProc::spawn_on(dir.path().into(), "archive-query", config.clone());
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let query = "automation.history_query";
    let manage = "automation.history_manage";
    let first = c
        .request(query, json!({"catalog_offset":0,"oldest_first":true}))
        .unwrap();
    let count: usize = db
        .query_row("SELECT count(*) FROM automation_history", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(count, 1000);
    let list = c.request("automation.list", json!({})).unwrap();
    assert_eq!(list["history_revision"], first["revision"]);
    assert_eq!(list["history_total"], 1000);
    assert!(list["history"].as_array().unwrap().len() <= 50);
    assert!(!list.to_string().contains("PRIVATE-VALUE"));
    assert_eq!(first["total"], 1000);
    assert_eq!(first["history"][0]["text"], "build 3");
    assert_eq!(first["history"].as_array().unwrap().len(), 50);
    let second = c
        .request(
            query,
            json!({"oldest_first":true,"before":first["next_before"],"revision":first["revision"]}),
        )
        .unwrap();
    assert_eq!(second["history"][0]["text"], "build 53");
    let found = c
        .request(
            query,
            json!({"search":"BUILD", "session_id":target, "rule_id":id,"status":"rejected"}),
        )
        .unwrap();
    assert_eq!(found["matched"], 1);
    assert_eq!(found["history"][0]["text"], "build 1002");
    assert_eq!(
        c.request(query, json!({"search":"PRIVATE-VALUE"})).unwrap()["matched"],
        0
    );
    for request in [
        json!({"action":"clear","revision":first["revision"],"confirm":false}),
        json!({"action":"clear","revision":"wrong","confirm":true}),
        json!({"action":"retention","revision":first["revision"],"days":99999,"confirm":true}),
    ] {
        assert!(c.request(manage, request).is_err());
    }
    let set = json!({"action":"retention","days":7,"confirm":true,"revision":first["revision"]});
    db.execute_batch("CREATE TRIGGER refuse_clear BEFORE DELETE ON automation_history BEGIN SELECT RAISE(FAIL, 'fault'); END;").unwrap();
    assert!(c.request(manage, set.clone()).is_err());
    assert_eq!(c.request(query, json!({})).unwrap()["total"], 1000);
    let stored_days: u32 = db
        .query_row("SELECT days FROM automation_history_policy", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(stored_days, 0);
    db.execute_batch("DROP TRIGGER refuse_clear").unwrap();
    c.request(manage, set).unwrap();
    assert_eq!(c.request(query, json!({})).unwrap()["total"], 3);
    drop(c);
    daemon.kill();
    db.execute(
        "INSERT INTO automation_history(event_json) VALUES (?1)",
        [json!({"rule_id":id, "change":"failed", "at_ms":1}).to_string()],
    )
    .unwrap();
    let mut restored = DaemonProc::spawn_on(dir.path().into(), "archive-restore", config.clone());
    let (mut c, _) = Client::control(&restored.endpoint, &restored.token);
    let page = c.request(query, json!({})).unwrap();
    assert_eq!(page["retention_days"], 7);
    assert_eq!(page["total"], 3);
    let clear = json!({"action":"clear","confirm":true,"revision":page["revision"]});
    assert_eq!(c.request(manage, clear.clone()).unwrap(), 3);
    assert!(c.request(manage, clear).is_err());
    assert_eq!(
        c.request("automation.list", json!({})).unwrap()["history"],
        json!([])
    );
    drop(c);
    restored.kill();
    let last = DaemonProc::spawn_on(dir.path().into(), "archive-cleared", config);
    let (mut c, _) = Client::control(&last.endpoint, &last.token);
    assert_eq!(c.request(query, json!({})).unwrap()["total"], 0);
}

#[test]
fn quality_feedback_blocks_repeats_and_survives_restart_until_erased() {
    let dir = tempfile::tempdir().unwrap();
    let config = Some(common::relaxed_admission(json!({})));
    let ai = fake_ai(&["same-instruction"; 3]);
    let mut daemon = DaemonProc::spawn_on(dir.path().into(), "quality", config.clone());
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut c);
    let (view, epoch) = attach_writer(&mut c, &session);
    send_input(&mut c, &session, &epoch, &view, "quality-ready\r");
    wait_journal(&mut c, &session, "quality-ready");
    c.request(
        "automation.ai.set",
        json!({"base_url":ai.base_url,"model":"fake"}),
    )
    .unwrap();
    let rule = create(
        &mut c,
        json!({
            "name":"API_KEY=hidden-rule",
            "target":{"kind":"sessions","session_ids":[session]},
            "trigger":{"kind":"every","interval_ms":10000},"text":"",
            "writer":{"goal":"Inspect progress"},"protected":true,"submit":true
        }),
    )
    .unwrap();
    let id = &rule["rule_id"];
    let first = wait_change(&mut c, "paused", &["fired", "failed"]);
    assert_eq!(first["reason_code"], "ai-approval");
    let list = c.request("automation.list", json!({})).unwrap();
    let review = &list["rules"][0]["targets"][0]["review_id"];
    for (action, reason) in [("approve", "duplicate"), ("reject", "password=private")] {
        let error = c
            .request(
                "automation.update",
                json!({"rule_id":id,"action":action,"feedback":reason,
            "session_id":session,"review_id":review}),
            )
            .unwrap_err();
        assert!(!error.to_string().contains("private"));
    }
    let reject = json!({"rule_id":id,"action":"reject","session_id":session,"review_id":review,"feedback":"already_done"});
    c.request("automation.update", reject.clone()).unwrap();
    assert!(c.request("automation.update", reject).is_err());
    let held = wait_change(&mut c, "held", &["paused", "failed", "fired"]);
    assert_eq!(held["reason_code"], "ai-duplicate");
    assert!(held["text"].is_null());
    assert_eq!(records(&mut c, &session, "same-instruction"), 0);
    let page = c.request("automation.quality", json!({})).unwrap();
    assert_eq!(page["rows"][0]["already_done"], 1);
    assert_eq!(page["rows"][0]["false_positive_rate"], 100);
    assert_eq!(page["rows"][0]["suppressed"], 1);
    assert_eq!(page["rows"][0]["proposed"], 1);
    assert_eq!(page["rows"][0]["name"], "[redacted]");
    assert!(!page.to_string().contains("same-instruction"));
    assert!(!page.to_string().contains("hidden-rule"));
    c.request(
        "automation.update",
        json!({"rule_id":id,"action":"fire_now"}),
    )
    .unwrap();
    let manual = wait_change(&mut c, "paused", &["fired", "failed"]);
    assert_eq!(manual["audit"]["duplicate"], true);
    let list = c.request("automation.list", json!({})).unwrap();
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["duplicate_proposal"], true);
    assert_ne!(target["review_id"], *review);
    c.request("automation.update",json!({"rule_id":id,"action":"approve","session_id":session,"review_id":target["review_id"]})).unwrap();
    wait_fired(&mut c, &[]);
    assert_eq!(records(&mut c, &session, "same-instruction"), 1);
    let before = c.request("automation.quality", json!({})).unwrap();
    assert_eq!(before["rows"][0]["approval_rate"], 50);
    assert_eq!(before["rows"][0]["rejection_rate"], 50);
    assert_eq!(before["rows"][0]["failure_rate"], 0);
    assert_eq!(before["rows"][0]["duplicates"], 2);
    assert!(c
        .request("automation.quality", json!({"revision":page["revision"]}))
        .is_err());
    drop(c);
    daemon.kill();
    let next = DaemonProc::spawn_on(dir.path().into(), "quality-restored", config);
    let (mut c, _) = Client::control(&next.endpoint, &next.token);
    let after = c.request("automation.quality", json!({})).unwrap();
    assert_eq!(before["rows"], after["rows"]);
    c.request(
        "automation.history_manage",
        json!({"action":"clear","confirm":true,"revision":after["revision"]}),
    )
    .unwrap();
    assert_eq!(
        c.request("automation.quality", json!({})).unwrap()["total"],
        0
    );
}

#[test]
fn diagnostics_bound_failed_requests_and_never_log_payloads() {
    let dir = tempfile::tempdir().unwrap();
    let daemon = DaemonProc::spawn_with_env(
        dir.path().into(),
        "monitor",
        None,
        &[("RUST_LOG", "iyagi_termd_lib=info")],
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut last = Value::Null;
    for _ in 0..22 {
        last = control.request("automation.update", json!({"action":"secret-never-copy","review_id":"sensitive-review","api_key":"private-key-value"})).unwrap_err();
        assert!(!last.to_string().contains("secret-never-copy"));
    }
    let id = last["details"]["correlation_id"].as_str().unwrap();
    uuid::Uuid::parse_str(id).unwrap();
    let report = control
        .request("automation.diagnostics", json!({}))
        .unwrap();
    assert_eq!(report["recent"].as_array().unwrap().len(), 20);
    assert_eq!(report["recent"][0]["correlation_id"], id);
    assert_eq!(report["recent"][0]["fault"], "request");
    assert_eq!(report["metrics"]["rpc_rejected"], 22);
    assert_eq!(report["metrics"]["rejected"], 0);
    assert!(report["metrics"]["rpc_p95_ms"].is_number());
    let stderr = std::fs::read_to_string(dir.path().join("daemon-stderr.log")).unwrap();
    assert!(stderr.lines().any(|line| line.contains(id)
        && line.contains("automation.rpc")
        && line.contains("elapsed_ms")));
    for secret in ["secret-never-copy", "sensitive-review", "private-key-value"] {
        assert!(!stderr.contains(secret));
        assert!(!report.to_string().contains(secret));
    }
}

#[cfg(unix)]
fn version_step(
    c: &mut Client,
    book: &Value,
    action: &str,
    mut input: Value,
) -> Result<Value, Value> {
    input["action"] = json!(action);
    input["rule_id"] = book["rule_id"].clone();
    input["revision"] = book["revision"].clone();
    c.request("automation.versions", input)
}

#[cfg(unix)]
fn approve_version(c: &mut Client, mut book: Value) -> Value {
    for action in ["validate", "compare", "approve"] {
        book = version_step(c, &book, action, json!({})).unwrap();
    }
    book
}

#[cfg(unix)]
#[test]
fn versions_are_atomic_recoverable_and_drive_real_ai_execution() {
    let dir = tempfile::tempdir().unwrap();
    let config = Some(common::relaxed_admission(json!({})));
    let mut daemon = DaemonProc::spawn_on(dir.path().into(), "versions", config.clone());
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let baseline = fake_ai(&[]);
    let alternate = fake_ai(&["safe instruction"]);
    c.request(
        "automation.ai.set",
        json!({"base_url":baseline.base_url,"model":"global"}),
    )
    .unwrap();
    let spec = json!({"target":{"kind":"all"},"trigger":{"kind":"every","interval_ms":3600000},
        "name":"version one","text":"","submit":false,"protected":true,"writer":{
            "goal":"Check workspace","policy":{"base_url":alternate.base_url,"model":"first","threshold":"always","safety":{"low":"auto","medium":"approve","high":"block","min_confidence":80}}}});
    let empty = c
        .request("automation.versions", json!({"action":"read"}))
        .unwrap();
    let mut private = spec.clone();
    private["writer"]["goal"] = json!("API_KEY=never-in-history");
    let error = version_step(&mut c, &empty, "save", json!({"spec":private})).unwrap_err();
    assert!(!error.to_string().contains("never-in-history"));
    assert_eq!(error["details"]["reason_code"], "version_sensitive");
    let draft = version_step(&mut c, &empty, "save", json!({"spec":spec})).unwrap();
    assert!(version_step(&mut c, &draft, "publish", json!({})).is_err());
    assert!(version_step(&mut c, &draft, "approve", json!({})).is_err());
    assert!(c.request("automation.list", json!({})).unwrap()["rules"]
        .as_array()
        .unwrap()
        .is_empty());
    let approved = approve_version(&mut c, draft.clone());
    assert!(version_step(&mut c, &draft, "validate", json!({})).is_err());
    let first = version_step(&mut c, &approved, "publish", json!({})).unwrap();
    assert!(version_step(&mut c, &approved, "publish", json!({})).is_err());
    let id = first["rule_id"].clone();
    let mut second = spec.clone();
    second["writer"]["goal"] = json!("Another goal");
    second["writer"]["policy"]["model"] = json!("second");
    second["writer"]["policy"]["threshold"] = json!("submit");
    second["writer"]["policy"]["safety"]["low"] = json!("preview");
    second["name"] = json!("version two");
    let changed = version_step(&mut c, &first, "save", json!({"spec":second})).unwrap();
    let ready = approve_version(&mut c, changed);
    let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
    db.execute_batch("CREATE TRIGGER block_book BEFORE UPDATE ON automation_versions BEGIN SELECT RAISE(FAIL,'blocked'); END;").unwrap();
    assert!(version_step(&mut c, &ready, "publish", json!({})).is_err());
    let persisted: String = db
        .query_row("SELECT spec_json FROM automation_rules", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert!(persisted.contains("version one") && !persisted.contains("version two"));
    let active = c.request("automation.list", json!({})).unwrap();
    assert_eq!(active["rules"][0]["spec"]["name"], "version one");
    assert_eq!(
        active["rules"][0]["spec"]["writer"]["policy"],
        spec["writer"]["policy"]
    );
    assert_eq!(active["rules"][0]["status"], "paused");
    db.execute_batch("DROP TRIGGER block_book").unwrap();
    drop(c);
    daemon.kill();
    let restarted = DaemonProc::spawn_on(dir.path().into(), "versions-next", config);
    let (mut c, _) = Client::control(&restarted.endpoint, &restarted.token);
    let restored = c
        .request("automation.versions", json!({"rule_id":id,"action":"read"}))
        .unwrap();
    assert_eq!(restored, ready);
    let published = version_step(&mut c, &ready, "publish", json!({})).unwrap();
    assert_eq!(published["current"]["writer"]["goal"], "Another goal");
    let rollback = version_step(&mut c, &published, "rollback", json!({"version":1})).unwrap();
    assert_eq!(rollback["stage"], "draft");
    assert_eq!(rollback["current"], published["current"]);
    let ready = approve_version(&mut c, rollback);
    let restored = version_step(&mut c, &ready, "publish", json!({})).unwrap();
    assert_eq!(restored["current"], first["current"]);
    assert_eq!(restored["history"][0]["rollback_from"], 1);
    assert_eq!(restored["history"][0]["version"], 3);
    let mut bypass = spec.clone();
    bypass["writer"].as_object_mut().unwrap().remove("policy");
    assert!(c
        .request("automation.update", json!({"rule_id":id,"spec":bypass}))
        .is_err());
    let session = live_echo_shell(&mut c);
    let (view, epoch) = attach_writer(&mut c, &session);
    send_input(&mut c, &session, &epoch, &view, "version-ready\r");
    wait_journal(&mut c, &session, "version-ready");
    std::thread::sleep(Duration::from_millis(5100));
    let resumed = c
        .request("automation.update", json!({"rule_id":id,"action":"resume"}))
        .unwrap();
    assert!(resumed["rule"]["rule_revision"].is_string());
    c.request(
        "automation.update",
        json!({
            "rule_id": id, "action": "fire_now",
            "expected_rule_revision": resumed["rule"]["rule_revision"]
        }),
    )
    .unwrap();
    wait_change(&mut c, "paused", &["fired", "failed"]);
    let list = c.request("automation.list", json!({})).unwrap();
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["risk_confirmation_required"], true);
    assert_eq!(target["pending_text"], "safe instruction");
    let mut approval = json!({
        "action":"approve", "rule_id":id, "session_id":session, "review_id":target["review_id"],
        "expected_rule_revision":list["rules"][0]["rule_revision"]
    });
    assert_eq!(
        c.request("automation.update", approval.clone())
            .unwrap_err()["details"]["reason_code"],
        "version_risk"
    );
    approval["risk_confirmed"] = json!(true);
    c.request("automation.update", approval).unwrap();
    wait_fired(&mut c, &["failed"]);
    assert!(baseline.requests.lock().unwrap().is_empty());
    let requests = alternate.requests.lock().unwrap();
    assert_eq!(requests[0].1["model"], "first");
    assert!(requests[0].1.to_string().contains("Check workspace"));
    assert!(!requests[0]
        .0
        .to_ascii_lowercase()
        .contains("authorization:"));
    c.request("automation.delete", json!({"rule_id":id}))
        .unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM automation_versions", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[cfg(unix)]
#[test]
fn staged_rollout_routes_two_terminals_stops_and_reverts_without_replaying() {
    exercise_staged_rollout(false);
}

#[cfg(unix)]
#[test]
fn automatic_rollout_compares_live_cohorts_and_preserves_the_decision() {
    exercise_staged_rollout(true);
}

#[cfg(unix)]
fn exercise_staged_rollout(auto: bool) {
    let dir = tempfile::tempdir().unwrap();
    let config = Some(common::relaxed_admission(json!({})));
    let mut daemon = DaemonProc::spawn_on(dir.path().into(), "pilot", config.clone());
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let a = live_echo_shell(&mut c);
    let b = live_echo_shell(&mut c);
    for session in [&a, &b] {
        let (view, epoch) = attach_writer(&mut c, session);
        send_input(&mut c, session, &epoch, &view, "ready\r");
        wait_journal(&mut c, session, "ready");
    }
    let stable = fake_ai(&[
        "stable review",
        "stable again",
        "stable third",
        "stable fourth",
    ]);
    let candidate = fake_ai(&[
        "candidate review",
        "candidate again",
        "candidate third",
        "candidate fourth",
    ]);
    c.request(
        "automation.ai.set",
        json!({"base_url":stable.base_url,"model":"main"}),
    )
    .unwrap();
    let mut spec = json!({"target":{"kind":"all"},"trigger":{"kind":"every","interval_ms":3600000},
        "name":"staged","text":"","submit":true,"protected":true,"writer":{
            "goal":"Check workspace","policy":{"base_url":stable.base_url,"model":"main","threshold":"risky"}}});
    let empty = c
        .request("automation.versions", json!({"action":"read"}))
        .unwrap();
    let saved = version_step(&mut c, &empty, "save", json!({"spec":spec})).unwrap();
    let approved = approve_version(&mut c, saved);
    let first = version_step(&mut c, &approved, "publish", json!({})).unwrap();
    let id = &first["rule_id"];
    let read = |c: &mut Client| {
        c.request("automation.versions", json!({"action":"read","rule_id":id}))
            .unwrap()
    };
    spec["writer"]["policy"]["base_url"] = json!(candidate.base_url);
    spec["writer"]["policy"]["threshold"] = json!("always");
    spec["writer"]["goal"] = json!("Pilot goal");
    let prepare = |c: &mut Client, book: &Value| {
        let saved = version_step(c, book, "save", json!({"spec":spec})).unwrap();
        approve_version(c, saved)
    };
    let ready = prepare(&mut c, &first);
    let plan =
        json!({"plan":{"sessions":[a],"observe_seconds":1,"max_errors":1,"max_rejections":1}});
    let mut plan = plan;
    if auto {
        plan["plan"]["max_rejections"] = json!(5);
        plan["plan"]["auto"] = json!({"min_samples":2,"min_approval_pct":80,"max_error_pct":10,"max_rejection_pct":20,
            "max_approval_drop_pp":10,"max_error_increase_pp":5,"max_rejection_increase_pp":10});
        let mut bad = plan.clone();
        bad["plan"]["auto"]["max_error_pct"] = json!(101);
        assert!(version_step(&mut c, &ready, "canary", bad).is_err());
    }
    let mut invalid = plan.clone();
    invalid["plan"]["sessions"] = json!([a, b]);
    assert!(version_step(&mut c, &ready, "canary", invalid).is_err());
    std::thread::sleep(Duration::from_millis(5100));
    let pilot = version_step(&mut c, &ready, "canary", plan.clone()).unwrap();
    assert_eq!(pilot["active_version"], 1);
    assert_eq!(pilot["rollout"]["candidate"], 2);
    let duplicate = version_step(&mut c, &ready, "canary", plan.clone()).unwrap();
    assert_eq!(duplicate["revision"], pilot["revision"]);
    assert_eq!(duplicate["history"].as_array().unwrap().len(), 2);
    assert!(version_step(&mut c, &pilot, "promote", json!({})).is_err());
    c.request("automation.update", json!({"rule_id":id,"action":"resume"}))
        .unwrap();
    let fire = |c: &mut Client| {
        c.request(
            "automation.update",
            json!({"rule_id":id,"action":"fire_now"}),
        )
        .unwrap();
        let deadline = Instant::now() + SETTLE;
        loop {
            let list = c.request("automation.list", json!({})).unwrap();
            let targets = list["rules"][0]["targets"].as_array().unwrap();
            if targets.len() == 2 && targets.iter().all(|t| t["review_id"].is_string()) {
                let target = |session: &str| {
                    targets
                        .iter()
                        .find(|t| t["session_id"] == session)
                        .unwrap()
                        .clone()
                };
                return (target(&a), target(&b));
            }
            assert!(
                Instant::now() < deadline,
                "expected two pending reviews: {targets:?}"
            );
            std::thread::sleep(Duration::from_millis(60));
        }
    };
    let review = |c: &mut Client, t: &Value, action: &str| {
        let mut request = json!({"action":action,"rule_id":id,"session_id":t["session_id"],"review_id":t["review_id"]});
        if action == "approve" {
            request["risk_confirmed"] = json!(true);
        }
        c.request("automation.update", request)
    };
    if auto {
        let wait_for = |c: &mut Client, reason: &str| {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let current = read(c);
                let d = &current["history"][0]["decision"];
                if d["reason"] == reason
                    && (reason == "samples" || current["rollout"]["phase"] != "observing")
                {
                    return current;
                }
                assert!(Instant::now() < deadline, "waiting for {reason}: {d}");
                std::thread::sleep(Duration::from_millis(90));
            }
        };
        let waiting = wait_for(&mut c, "samples");
        assert_eq!(waiting["active_version"], 1);
        for round in 1..=2 {
            let (one, two) = fire(&mut c);
            review(&mut c, &one, "approve").unwrap();
            wait_fired(&mut c, &["failed"]);
            assert!(review(&mut c, &one, "approve").is_err());
            assert_eq!(read(&mut c)["history"][0]["decision"]["reason"], "pending");
            review(&mut c, &two, "approve").unwrap();
            wait_fired(&mut c, &["failed"]);
            if round == 1 {
                let held = wait_for(&mut c, "samples");
                assert_eq!(held["history"][0]["decision"]["control"]["approved"], 1);
                assert!(version_step(&mut c, &held, "promote", json!({})).is_err());
            }
            // Give the daemon its observation tick without reading the version API.
            std::thread::sleep(Duration::from_millis(3200));
        }
        let promoted = read(&mut c);
        assert_eq!(promoted["rollout"]["phase"], "promoted");
        assert_eq!(promoted["active_version"], 2);
        let decision = promoted["history"][0]["decision"].clone();
        assert_eq!(decision["reason"], "passed");
        assert_eq!(decision["candidate"]["executed"], 2);
        assert!(version_step(&mut c, &pilot, "promote", json!({})).is_err());
        let base = version_step(&mut c, &promoted, "revert", json!({})).unwrap();
        let approved = prepare(&mut c, &base);
        plan["plan"]["auto"]["min_samples"] = json!(1);
        plan["plan"]["auto"]["min_approval_pct"] = json!(0);
        plan["plan"]["auto"]["max_rejection_pct"] = json!(100);
        version_step(&mut c, &approved, "canary", plan.clone()).unwrap();
        let (one, two) = fire(&mut c);
        review(&mut c, &one, "reject").unwrap();
        review(&mut c, &two, "approve").unwrap();
        wait_fired(&mut c, &["failed"]);
        let restored = wait_for(&mut c, "control_approval");
        assert_eq!(restored["rollout"]["phase"], "rolled_back");
        assert_eq!(restored["current"], first["current"]);
        assert_eq!(restored["history"][0]["decision"]["control"]["approved"], 1);
        assert_eq!(restored["history"][1]["decision"], decision);
        assert!(!restored["history"].to_string().contains("Pilot goal"));
        assert_eq!(stable.requests.lock().unwrap().len(), 3);
        assert_eq!(candidate.requests.lock().unwrap().len(), 3);

        // Simulate losing the daemon after a hard stop was saved but before
        // rollback could commit. Neither the time nor sample floor is met.
        std::thread::sleep(Duration::from_millis(3200));
        let approved = prepare(&mut c, &restored);
        plan["plan"]["observe_seconds"] = json!(3600);
        plan["plan"]["max_rejections"] = json!(1);
        plan["plan"]["auto"]["min_samples"] = json!(10);
        let pending = version_step(&mut c, &approved, "canary", plan).unwrap();
        let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
        db.execute_batch(
            "CREATE TRIGGER block_revert BEFORE UPDATE ON automation_versions
          WHEN json_extract(NEW.book, '$.rollout.phase') = 'rolled_back'
          BEGIN SELECT RAISE(FAIL,'blocked'); END;",
        )
        .unwrap();
        let (one, _) = fire(&mut c);
        review(&mut c, &one, "reject").unwrap();
        let halted = wait_for(&mut c, "rejections");
        assert_eq!(halted["rollout"]["phase"], "stopped");
        assert_eq!(halted["current"], first["current"]);
        assert!(review(&mut c, &one, "approve").is_err());
        drop(c);
        daemon.kill();
        db.execute_batch("DROP TRIGGER block_revert").unwrap();
        let restarted = DaemonProc::spawn_on(dir.path().into(), "auto-next", config);
        let (mut c, _) = Client::control(&restarted.endpoint, &restarted.token);
        let recovered = read(&mut c);
        assert_eq!(recovered["rollout"]["phase"], "rolled_back");
        assert_eq!(recovered["current"], first["current"]);
        assert_eq!(recovered["history"][0]["decision"]["reason"], "rejections");
        assert_eq!(
            recovered["history"][0]["decision"]["candidate"]["rejected"],
            1
        );
        assert_eq!(
            &recovered["history"].as_array().unwrap()[1..],
            restored["history"].as_array().unwrap()
        );
        assert!(version_step(&mut c, &pending, "promote", json!({})).is_err());
        assert_eq!(stable.requests.lock().unwrap().len(), 4);
        assert_eq!(candidate.requests.lock().unwrap().len(), 4);
        return;
    }
    let (one, two) = fire(&mut c);
    assert_eq!(one["pending_text"], "candidate review");
    assert_eq!(one["risk_confirmation_required"], true);
    assert_eq!(two["pending_text"], "stable review");
    review(&mut c, &two, "reject").unwrap();
    review(&mut c, &one, "approve").unwrap();
    assert!(review(&mut c, &one, "approve").is_err());
    wait_fired(&mut c, &["failed"]);
    // Respect the existing terminal-wide 3s duplicate-send guard across publications.
    std::thread::sleep(Duration::from_millis(3200));
    let observed = read(&mut c);
    assert_eq!(observed["rollout"]["ready"], true);
    assert_eq!(observed["metrics"][0]["executed"], 1);
    assert_eq!(observed["metrics"][0]["approved"], 1);
    assert_eq!(observed["metrics"][1]["rejected"], 1);
    let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
    db.execute_batch("CREATE TRIGGER block_promotion BEFORE UPDATE ON automation_versions BEGIN SELECT RAISE(FAIL,'blocked'); END;").unwrap();
    assert!(version_step(&mut c, &pilot, "promote", json!({})).is_err());
    assert_eq!(read(&mut c), observed);
    db.execute_batch("DROP TRIGGER block_promotion").unwrap();
    let promoted = version_step(&mut c, &pilot, "promote", json!({})).unwrap();
    assert_eq!(promoted["active_version"], 2);
    assert_eq!(
        version_step(&mut c, &pilot, "promote", json!({})).unwrap(),
        promoted
    );
    let reverted = version_step(&mut c, &promoted, "revert", json!({})).unwrap();
    assert_eq!(reverted["current"], first["current"]);
    let next = prepare(&mut c, &reverted);
    let pilot = version_step(&mut c, &next, "canary", plan.clone()).unwrap();
    let (old_pilot, old_stable) = fire(&mut c);
    let stopped = version_step(&mut c, &pilot, "stop", json!({})).unwrap();
    assert_eq!(stopped["rollout"]["stop_reason"], "manual");
    assert_eq!(
        version_step(&mut c, &pilot, "stop", json!({})).unwrap(),
        stopped
    );
    assert!(review(&mut c, &old_pilot, "approve").is_err());
    review(&mut c, &old_stable, "reject").unwrap();
    let reverted = version_step(&mut c, &stopped, "revert", json!({})).unwrap();
    let next = prepare(&mut c, &reverted);
    let pilot = version_step(&mut c, &next, "canary", plan.clone()).unwrap();
    assert_eq!(pilot["candidate_policy"]["base_url"], candidate.base_url);
    db.execute_batch("CREATE TRIGGER block_stop BEFORE UPDATE ON automation_versions BEGIN SELECT RAISE(FAIL,'blocked'); END;").unwrap();
    let failed = version_step(&mut c, &pilot, "stop", json!({})).unwrap_err();
    assert_eq!(failed["details"]["reason_code"], "rollout_stop_unsaved");
    let halted = read(&mut c);
    assert_eq!(halted["rollout"]["phase"], "stopped");
    db.execute_batch("DROP TRIGGER block_stop").unwrap();
    let reverted = version_step(&mut c, &halted, "revert", json!({})).unwrap();
    let next = prepare(&mut c, &reverted);
    version_step(&mut c, &next, "canary", plan).unwrap();
    let (one, two) = fire(&mut c);
    review(&mut c, &one, "reject").unwrap();
    let stopped = read(&mut c);
    assert_eq!(stopped["rollout"]["stop_reason"], "rejections");
    assert!(version_step(&mut c, &stopped, "promote", json!({})).is_err());
    review(&mut c, &two, "reject").unwrap();
    assert_eq!(stable.requests.lock().unwrap().len(), 3);
    assert_eq!(candidate.requests.lock().unwrap().len(), 3);
    drop(c);
    daemon.kill();
    let restarted = DaemonProc::spawn_on(dir.path().into(), "pilot-next", config);
    let (mut c, _) = Client::control(&restarted.endpoint, &restarted.token);
    let restored = read(&mut c);
    assert_eq!(restored["rollout"]["stop_reason"], "rejections");
    assert_eq!(restored["metrics"][0]["rejected"], 1);
    assert_eq!(
        version_step(&mut c, &restored, "revert", json!({})).unwrap()["active_version"],
        1
    );
}

#[cfg(unix)]
#[test]
fn execution_safety_is_enforced_before_write_and_survives_restart() {
    let dir = tempfile::tempdir().unwrap();
    let config = Some(common::relaxed_admission(json!({})));
    let ai = fake_ai(&[
        "pwd",
        "pwd",
        "pwd",
        "inspect changes",
        "git push",
        "API_KEY=hidden-proposal",
        "pwd",
        "pwd",
    ]);
    let mut daemon = DaemonProc::spawn_on(dir.path().into(), "safety", config.clone());
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut c);
    let (view, epoch) = attach_writer(&mut c, &session);
    send_input(&mut c, &session, &epoch, &view, "ready\r");
    wait_journal(&mut c, &session, "ready");
    c.request(
        "automation.ai.set",
        json!({"base_url":ai.base_url,"model":"local"}),
    )
    .unwrap();
    let policy = json!({"low":"auto","medium":"preview","high":"approve","min_confidence":75});
    let spec = json!({"target":{"kind":"all"},"trigger":{"kind":"every","interval_ms":3600000},
        "text":"","submit":true,"protected":true,"writer":{"goal":"inspect","policy":{
            "base_url":ai.base_url,"model":"local","threshold":"risky","safety":policy}}});
    let book = c
        .request("automation.versions", json!({"action":"read"}))
        .unwrap();
    let mut legacy = spec.clone();
    legacy["writer"].as_object_mut().unwrap().remove("policy");
    legacy["writer"]["goal"] = json!("password=hidden-goal");
    let err = create(&mut c, legacy).unwrap_err();
    assert_eq!(err["details"]["reason_code"], "automation_sensitive_goal");
    assert!(!err.to_string().contains("hidden-goal"));
    let mut bad = spec.clone();
    bad["writer"]["policy"]["safety"]["high"] = json!("auto");
    let err = version_step(&mut c, &book, "save", json!({"spec":bad})).unwrap_err();
    assert_eq!(err["details"]["reason_code"], "version_safety");
    let draft = version_step(&mut c, &book, "save", json!({"spec":spec})).unwrap();
    let approved = approve_version(&mut c, draft);
    let published = version_step(&mut c, &approved, "publish", json!({})).unwrap();
    let id = &published["rule_id"];
    let action = |c: &mut Client, a: &str| {
        c.request("automation.update", json!({"rule_id":id,"action":a}))
            .unwrap()
    };
    let target = |c: &mut Client| {
        c.request("automation.list", json!({})).unwrap()["rules"][0]["targets"][0].clone()
    };
    let review = |t: &Value, a: &str| json!({"rule_id":id,"action":a,"session_id":session,"review_id":t["review_id"]});
    std::thread::sleep(Duration::from_millis(5100));
    action(&mut c, "resume");
    for n in 0..2 {
        action(&mut c, "fire_now");
        wait_change(&mut c, "paused", &["fired", "failed"]);
        let t = target(&mut c);
        assert_eq!(t["safety"]["successes"], n);
        assert_eq!(t["safety"]["reason"], "low_confidence");
        let mut req = review(&t, "approve");
        assert!(c.request("automation.update", req.clone()).is_err());
        req["risk_confirmed"] = json!(true);
        c.request("automation.update", req.clone()).unwrap();
        assert!(c.request("automation.update", req).is_err());
        wait_fired(&mut c, &["failed"]);
        std::thread::sleep(Duration::from_millis(3150));
    }
    action(&mut c, "fire_now");
    let fired = wait_fired(&mut c, &["failed", "paused"]);
    assert_eq!(fired["audit"]["safety"]["action"], "auto");
    assert_eq!(fired["audit"]["safety"]["confidence"], 75);
    assert_eq!(fires(&mut c), 3);
    std::thread::sleep(Duration::from_millis(3150));
    for reason in ["policy", "high_risk"] {
        action(&mut c, "fire_now");
        wait_change(&mut c, "paused", &["fired", "failed"]);
        let t = target(&mut c);
        assert_eq!(t["safety"]["reason"], reason);
        let mut req = review(&t, "approve");
        if reason == "policy" {
            req["risk_confirmed"] = json!(true);
        }
        assert!(c.request("automation.update", req).is_err());
        c.request("automation.update", review(&t, "reject"))
            .unwrap();
    }
    action(&mut c, "fire_now");
    let blocked = wait_change(&mut c, "paused", &["fired", "failed"]);
    assert_eq!(blocked["reason_code"], "ai-sensitive");
    assert!(blocked["text"].is_null());
    let t = target(&mut c);
    assert!(t["pending_text"].is_null() && t["review_id"].is_null());
    assert_eq!(records(&mut c, &session, "hidden-proposal"), 0);
    assert!(!c
        .request("automation.list", json!({}))
        .unwrap()
        .to_string()
        .contains("hidden-proposal"));
    action(&mut c, "pause");
    action(&mut c, "resume");
    action(&mut c, "fire_now");
    wait_fired(&mut c, &["failed", "paused"]);
    assert_eq!(fires(&mut c), 4);
    std::thread::sleep(Duration::from_millis(3150));
    let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER block_auto BEFORE INSERT ON automation_history
        WHEN json_extract(NEW.event_json,'$.reason_code') = 'auto-authorized'
        BEGIN SELECT RAISE(FAIL,'offline'); END;",
    )
    .unwrap();
    action(&mut c, "fire_now");
    let missed = wait_change(&mut c, "failed", &["fired"]);
    assert_eq!(missed["reason_code"], "audit-unavailable");
    let t = target(&mut c);
    assert_eq!(t["fires"], 4);
    assert_eq!(t["safety"]["reason"], "interrupted");
    assert_eq!(t["risk_confirmation_required"], true);
    db.execute_batch("DROP TRIGGER block_auto").unwrap();
    let mut req = review(&t, "approve");
    assert!(c.request("automation.update", req.clone()).is_err());
    req["risk_confirmed"] = json!(true);
    c.request("automation.update", req.clone()).unwrap();
    assert!(c.request("automation.update", req).is_err());
    wait_fired(&mut c, &["failed"]);
    assert_eq!(fires(&mut c), 5);
    let before = c.request("automation.history", json!({})).unwrap();
    assert!(!before.to_string().contains("hidden-proposal"));
    assert_eq!(
        before["history"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["reason_code"] == "auto-authorized")
            .count(),
        3
    );
    drop(c);
    daemon.kill();
    let restarted = DaemonProc::spawn_on(dir.path().into(), "safety-restored", config);
    let (mut c, _) = Client::control(&restarted.endpoint, &restarted.token);
    let restored = c
        .request("automation.versions", json!({"rule_id":id,"action":"read"}))
        .unwrap();
    assert_eq!(restored["current"]["writer"]["policy"]["safety"], policy);
    assert_eq!(c.request("automation.history", json!({})).unwrap(), before);
    assert_eq!(ai.requests.lock().unwrap().len(), 8);
}

#[cfg(unix)]
#[test]
fn providers_timeout_fallback_pause_review_and_restore_are_bound_to_the_published_version() {
    let dir = tempfile::tempdir().unwrap();
    let config = Some(common::relaxed_admission(json!({})));
    let mut daemon = DaemonProc::spawn_on(dir.path().into(), "providers", config.clone());
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut c);
    let (view, epoch) = attach_writer(&mut c, &session);
    send_input(&mut c, &session, &epoch, &view, "ready\r");
    wait_journal(&mut c, &session, "ready");
    let (tx, rx) = std::sync::mpsc::channel();
    let primary = fake_ai_with(move || {
        tx.send(()).unwrap();
        std::thread::sleep(Duration::from_millis(1500));
        "late-primary-reply".into()
    });
    let backup = fake_ai(&["approved-backup"]);
    c.request(
        "automation.ai.set",
        json!({"base_url":primary.base_url,"model":"local"}),
    )
    .unwrap();
    let spec = json!({"target":{"kind":"all"},"trigger":{"kind":"every","interval_ms":3600000},
        "text":"","submit":true,"protected":true,"writer":{"goal":"inspect-provider-goal","policy":{
            "base_url":primary.base_url,"model":"local","threshold":"always","timeout_secs":1,
            "fallback":{"base_url":backup.base_url,"model":"standby"}}}});
    let empty = c
        .request("automation.versions", json!({"action":"read"}))
        .unwrap();
    let mut bad = spec.clone();
    bad["writer"]["policy"]["fallback"]["base_url"] =
        json!("https://example.test/v1?api_key=hidden-value");
    let err = version_step(&mut c, &empty, "save", json!({"spec":bad})).unwrap_err();
    assert!(!err.to_string().contains("hidden-value"));
    assert_eq!(err["details"]["reason_code"], "version_sensitive");
    assert!(create(&mut c, spec.clone()).is_err());
    let saved = version_step(&mut c, &empty, "save", json!({"spec":spec})).unwrap();
    assert!(version_step(&mut c, &saved, "publish", json!({})).is_err());
    let approved = approve_version(&mut c, saved);
    let published = version_step(&mut c, &approved, "publish", json!({})).unwrap();
    let id = &published["rule_id"];
    let action =
        |c: &mut Client, a: &str| c.request("automation.update", json!({"rule_id":id,"action":a}));
    let read = |c: &mut Client| {
        c.request("automation.providers", json!({"action":"read"}))
            .unwrap()
    };
    let set = |c: &mut Client, a: &str, n: u32| {
        c.request("automation.providers", json!({"action":a,"revision":n}))
    };
    assert!(c
        .request("automation.providers", json!({"action":"resume"}))
        .is_err());
    assert!(c
        .request(
            "automation.providers",
            json!({"action":"read","api_key":"no"})
        )
        .is_err());
    std::thread::sleep(Duration::from_millis(5100));
    action(&mut c, "resume").unwrap();
    action(&mut c, "fire_now").unwrap();
    rx.recv_timeout(SETTLE).unwrap();
    let paused = set(&mut c, "pause", 0).unwrap();
    assert_eq!(paused["paused"], true);
    assert_eq!(set(&mut c, "pause", 0).unwrap()["revision"], 1);
    assert!(action(&mut c, "fire_now").is_err());
    assert!(set(&mut c, "resume", 0).is_err());
    std::thread::sleep(Duration::from_millis(1700));
    assert!(backup.requests.lock().unwrap().is_empty());
    assert_eq!(fires(&mut c), 0);
    set(&mut c, "resume", 1).unwrap();
    action(&mut c, "fire_now").unwrap();
    rx.recv_timeout(SETTLE).unwrap();
    wait_change(&mut c, "paused", &["failed", "fired"]);
    let target = c.request("automation.list", json!({})).unwrap()["rules"][0]["targets"][0].clone();
    assert_eq!(target["pending_text"], "approved-backup");
    let status = read(&mut c);
    assert_eq!(status["providers"].as_array().unwrap().len(), 2);
    let events = &status["recent"];
    assert_eq!(events[0]["outcome"], "success");
    assert_eq!(events[0]["fallback"], true);
    assert_eq!(events[1]["outcome"], "timeout");
    assert_eq!(events[0]["correlation_id"], events[1]["correlation_id"]);
    assert_ne!(events[0]["request_id"], events[1]["request_id"]);
    assert!(!status.to_string().contains("inspect-provider-goal"));
    assert!(!status.to_string().contains("approved-backup"));
    {
        let seen = backup.requests.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].1["model"], "standby");
        let head = seen[0].0.to_lowercase();
        assert!(!head.contains("authorization:"));
        assert!(head.contains(events[0]["request_id"].as_str().unwrap()));
        assert!(head.contains(events[0]["correlation_id"].as_str().unwrap()));
    }
    let review = json!({"action":"approve","risk_confirmed":true,"session_id":session,"rule_id":id,"review_id":target["review_id"]});
    set(&mut c, "pause", 2).unwrap();
    assert!(c.request("automation.update", review.clone()).is_err());
    set(&mut c, "resume", 3).unwrap();
    c.request("automation.update", review.clone()).unwrap();
    assert!(c.request("automation.update", review).is_err());
    wait_fired(&mut c, &["failed"]);
    assert_eq!(fires(&mut c), 1);
    assert_eq!(backup.requests.lock().unwrap().len(), 1);
    let paused = set(&mut c, "pause", 4).unwrap();
    let tmp = dir.path().join("automation-providers.json.tmp");
    std::fs::create_dir(&tmp).unwrap();
    assert!(set(&mut c, "resume", 5).is_err());
    assert_eq!(read(&mut c), paused);
    std::fs::remove_dir(tmp).unwrap();
    drop(c);
    daemon.kill();
    let restarted = DaemonProc::spawn_on(dir.path().into(), "providers-restored", config);
    let (mut c, _) = Client::control(&restarted.endpoint, &restarted.token);
    assert_eq!(read(&mut c), paused);
    let current = c
        .request("automation.versions", json!({"action":"read","rule_id":id}))
        .unwrap();
    assert_eq!(
        current["current"]["writer"]["policy"],
        spec["writer"]["policy"]
    );
    assert!(action(&mut c, "fire_now").is_err());
    assert_eq!(set(&mut c, "resume", 5).unwrap()["paused"], false);
}

#[test]
fn fields_validate_commit_undo_calibrate_and_reject_replays() {
    let dir = tempfile::tempdir().unwrap();
    let config = Some(common::relaxed_admission(json!({})));
    let original = "keep-original\nremove-this\nedit-this";
    let ai = fake_ai(&[original, original]);
    let mut daemon = DaemonProc::spawn_on(dir.path().into(), "fields", config.clone());
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut c);
    let (view, epoch) = attach_writer(&mut c, &session);
    send_input(&mut c, &session, &epoch, &view, "ready-fields\r");
    wait_journal(&mut c, &session, "ready-fields");
    c.request(
        "automation.ai.set",
        json!({"base_url":ai.base_url,"model":"fake"}),
    )
    .unwrap();
    let rule = create(
        &mut c,
        json!({
            "target":{"kind":"sessions","session_ids":[session]},
            "trigger":{"kind":"every","interval_ms":3_600_000},"text":"",
            "writer":{"goal":"review changes"},"protected":true,"submit":true
        }),
    )
    .unwrap();
    let id = &rule["rule_id"];
    let target = |c: &mut Client| {
        c.request("automation.list", json!({})).unwrap()["rules"][0]["targets"][0].clone()
    };
    let draft = |c: &mut Client| {
        c.request(
            "automation.update",
            json!({"rule_id":id,"action":"fire_now"}),
        )
        .unwrap();
        assert_eq!(
            wait_change(c, "paused", &["failed", "fired"])["text"],
            original
        );
        target(c)
    };
    let fields = |t: &Value, action: &str| {
        json!({"rule_id":id,"session_id":session,"review_id":t["review_id"],
        "action":action,"choices":[{"kind":"reject"},{"kind":"reject"},{"kind":"edit","text":"selected-only"}],"submit":true})
    };
    let approve = |t: &Value| json!({"rule_id":id,"session_id":session,"review_id":t["review_id"],"action":"approve"});
    std::thread::sleep(Duration::from_millis(5100));
    let first = draft(&mut c);
    let mut bad = fields(&first, "apply");
    bad["choices"][2]["text"] = json!("api_key=hidden-input");
    let invalid = c.request("automation.fields", bad).unwrap();
    assert_eq!(invalid["issue"], "sensitive");
    assert!(!invalid.to_string().contains("hidden-input"));
    let report = c
        .request("automation.fields", fields(&first, "preview"))
        .unwrap();
    assert_eq!(report["text"], "selected-only");
    assert_eq!(report["rows"][0]["confidence"], 50);
    let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
    db.execute_batch("CREATE TRIGGER block_fields BEFORE INSERT ON automation_history BEGIN SELECT RAISE(FAIL, 'offline'); END;").unwrap();
    let apply = fields(&first, "apply");
    assert!(c.request("automation.fields", apply.clone()).is_err());
    assert_eq!(target(&mut c)["review_id"], first["review_id"]);
    assert_eq!(target(&mut c)["pending_text"], original);
    db.execute_batch("DROP TRIGGER block_fields").unwrap();
    let mut insert = apply.clone();
    insert["submit"] = json!(false);
    c.request("automation.fields", insert.clone()).unwrap();
    let applied = target(&mut c);
    assert_eq!(applied["pending_text"], "selected-only");
    assert_eq!(applied["pending_submit"], false);
    assert_eq!(applied["fields_applied"], true);
    assert!(c.request("automation.fields", insert).is_err());
    assert!(c.request("automation.update", approve(&first)).is_err());
    let undo = json!({"rule_id":id,"session_id":session,"review_id":applied["review_id"],"action":"undo","choices":[],"submit":false});
    c.request("automation.fields", undo.clone()).unwrap();
    assert!(c.request("automation.fields", undo).is_err());
    let restored = target(&mut c);
    assert_eq!(restored["pending_text"], original);
    assert_eq!(restored["pending_submit"], true);
    assert_ne!(restored["review_id"], first["review_id"]);
    assert_eq!(records(&mut c, &session, "selected-only"), 0);
    let mut keep = fields(&restored, "apply");
    keep["choices"] = json!([{"kind":"accept"},{"kind":"reject"},{"kind":"reject"}]);
    c.request("automation.fields", keep).unwrap();
    let current = target(&mut c);
    c.request("automation.update", approve(&current)).unwrap();
    assert_eq!(wait_fired(&mut c, &["failed"])["text"], "keep-original");
    assert!(c.request("automation.update", approve(&current)).is_err());
    assert_eq!(records(&mut c, &session, "keep-original"), 1);
    assert_eq!(records(&mut c, &session, "remove-this"), 0);
    std::thread::sleep(Duration::from_millis(3100));
    let second = draft(&mut c);
    let scores = c
        .request("automation.fields", fields(&second, "preview"))
        .unwrap();
    assert_eq!(scores["rows"][0]["confidence"], 66, "{scores}");
    assert_eq!(scores["rows"][1]["confidence"], 33);
    let mut risky = fields(&second, "apply");
    risky["choices"][2]["text"] = json!("deploy changes");
    let report = c.request("automation.fields", risky).unwrap();
    assert_eq!(report["confirmation"], true);
    let final_review = target(&mut c);
    assert_eq!(final_review["risk_confirmation_required"], true);
    assert!(c
        .request("automation.update", approve(&final_review))
        .is_err());
    assert_eq!(records(&mut c, &session, "deploy changes"), 0);
    drop(c);
    daemon.kill();
    let next = DaemonProc::spawn_on(dir.path().into(), "fields-next", config);
    let (mut c, _) = Client::control(&next.endpoint, &next.token);
    assert!(c
        .request("automation.fields", fields(&second, "apply"))
        .is_err());
    let page = c.request("automation.history", json!({})).unwrap();
    assert!(!page.to_string().contains("hidden-input"));
    let history = page["history"].as_array().unwrap();
    assert_eq!(
        history
            .iter()
            .filter(|e| e["reason_code"] == "fields-applied")
            .count(),
        3
    );
    assert_eq!(
        history
            .iter()
            .filter(|e| e["reason_code"] == "fields-undone")
            .count(),
        1
    );
    assert!(history.iter().any(|e| e["reason_code"] == "approved"
        && e["audit"]["fields"] == json!(["accepted", "rejected", "rejected"])));
}

#[test]
fn palette_approves_once_and_retains_only_the_pattern_across_restart() {
    let dir = tempfile::tempdir().unwrap();
    let config = Some(common::relaxed_admission(json!({})));
    let mut daemon = DaemonProc::spawn_on(dir.path().into(), "palette", config.clone());
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut c);
    let (view, epoch) = attach_writer(&mut c, &session);
    send_input(&mut c, &session, &epoch, &view, "palette-ready\r");
    wait_journal(&mut c, &session, "palette-ready");
    let method = "terminal.palette";
    let pattern = "echo deploy {{target}}";
    let save = json!({"action":"save","name":"Release","pattern":pattern,"pinned":false});
    let id = c.request(method, save.clone()).unwrap()["id"].clone();
    assert_eq!(c.request(method, save).unwrap()["id"], id);
    c.request(method, json!({"action":"pin","id":id,"pinned":true}))
        .unwrap();
    let secret = "API_KEY=secret-fixture-string";
    for action in ["save", "preview"] {
        let mut bad = json!({"action":action,"name":"sensitive","pattern":secret});
        if action == "save" {
            bad["pinned"] = json!(true)
        } else {
            bad["session_id"] = json!(session);
            bad["values"] = json!({});
        }
        let error = c.request(method, bad).unwrap_err();
        assert!(!error.to_string().contains("secret-fixture"));
        assert_eq!(error["details"]["reason_code"], "palette_sensitive");
    }
    let preview = json!({"action":"preview","session_id":session,"name":"Release","pattern":pattern,"values":{"target":"sample-runtime-arg"}});
    let checked = c.request(method, preview.clone()).unwrap();
    assert_eq!(checked["high_risk"], true);
    assert_eq!(checked["command"], "echo deploy sample-runtime-arg");
    let mut run = json!({"action":"execute","session_id":session,"ticket":checked["ticket"],"risk_confirmed":false});
    assert_eq!(
        c.request(method, run.clone()).unwrap_err()["details"]["reason_code"],
        "palette_confirm"
    );
    assert_eq!(records(&mut c, &session, "sample-runtime-arg"), 0);
    run["risk_confirmed"] = json!(true);
    std::thread::sleep(Duration::from_millis(5100));
    let result = c.request(method, run.clone()).unwrap();
    assert_eq!(result["outcome"], "sent");
    assert_eq!(c.request(method, run.clone()).unwrap(), result);
    wait_journal(&mut c, &session, "sample-runtime-arg");
    assert_eq!(records(&mut c, &session, "sample-runtime-arg"), 1);
    let unused = c.request(method, preview).unwrap();
    drop(c);
    daemon.kill();
    let next = DaemonProc::spawn_on(dir.path().into(), "palette-next", config);
    let (mut c, _) = Client::control(&next.endpoint, &next.token);
    assert_eq!(c.request(method, run.clone()).unwrap(), result);
    run["ticket"] = unused["ticket"].clone();
    assert!(c.request(method, run).is_err());
    for scope in ["templates", "recent"] {
        let page=c.request(method,json!({"action":"search","scope":scope,"query":"release DEPLOY","limit":20,"offset":0})).unwrap();
        assert_eq!(page["total"], 1);
        assert_eq!(page["entries"][0]["pattern"], pattern);
        assert_eq!(page["entries"][0]["pinned"], scope == "templates");
        assert!(!page.to_string().contains("sample-runtime-arg"));
    }
    let bytes = std::fs::read(dir.path().join("data/palette.db")).unwrap();
    for value in ["secret-fixture", "sample-runtime-arg"] {
        assert!(!String::from_utf8_lossy(&bytes).contains(value));
    }
    c.request(method, json!({"action":"delete","id":id}))
        .unwrap();
    assert_eq!(
        c.request(
            method,
            json!({"action":"search","scope":"templates","query":"","limit":10,"offset":0})
        )
        .unwrap()["total"],
        0
    );
}

fn context_state(c: &mut Client, ticket: &Value, expected: &str) {
    let deadline = Instant::now() + SETTLE;
    loop {
        let status = c
            .request(
                "automation.context",
                json!({"action":"status","ticket":ticket}),
            )
            .unwrap();
        if status["status"] == expected {
            return;
        }
        assert!(
            Instant::now() < deadline
                && matches!(status["status"].as_str(), Some("queued" | "sending")),
            "unexpected context state {status}"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn reviewed_context_sends_only_the_exact_masked_preview_and_requires_pty_approval() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(
        root.path().join("README.md"),
        "DOCUMENT-HERE\nAPI_KEY=sample-sensitive-value",
    )
    .unwrap();
    let file = root.path().join("main.rs");
    std::fs::write(&file, "CODE-HERE").unwrap();
    let ai = fake_ai(&["next-instruction"]);
    let daemon = spawn("reviewed-context");
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut launch = common::launch_request("shell", &["echo"], "1048576");
    launch["cwd"] = json!(root.path());
    let session = c.request("workload.launch", launch).unwrap()["session_id"]
        .as_str()
        .unwrap()
        .to_string();
    let (view, epoch) = attach_writer(&mut c, &session);
    send_input(&mut c, &session, &epoch, &view, "OUTPUT-ONLY\r");
    wait_journal(&mut c, &session, "OUTPUT-ONLY");
    // End the five-second user-typing guard before testing the digest check.
    std::thread::sleep(Duration::from_millis(5100));
    c.request(
        "automation.ai.set",
        json!({"base_url":ai.base_url,"model":"local"}),
    )
    .unwrap();
    let rule=create(&mut c,json!({"target":{"kind":"sessions","session_ids":[session]},"trigger":{"kind":"manual_context"},"writer":{"goal":"Check tests"},"protected":true,"text":"","submit":true})).unwrap();
    let mut request = json!({"action":"preview","rule_id":rule["rule_id"],"revision":rule["rule_revision"],"session_id":session,"output":true,"files":[],"documents":[],"input_rate":1,"output_rate":4});
    let method = "automation.context";
    let output = c.request(method, request.clone()).unwrap();
    assert!(output["user"].as_str().unwrap().contains("OUTPUT-ONLY"));
    assert!(!output["user"].as_str().unwrap().contains("DOCUMENT-HERE"));
    assert!(!output["user"].as_str().unwrap().contains("editor:"));
    let cancelled = &output["ticket"];
    c.request(method, json!({"action":"cancel","ticket":cancelled}))
        .unwrap();
    assert_eq!(
        c.request(method, json!({"action":"approve","ticket":cancelled}))
            .unwrap()["status"],
        "cancelled"
    );
    assert!(c.request("automation.update",json!({"action":"fire_now","rule_id":rule["rule_id"],"expected_rule_revision":rule["rule_revision"]})).is_err());
    request["files"] = json!(["../main.rs"]);
    assert!(c.request(method, request.clone()).is_err());
    request["output"] = json!(false);
    request["files"] = json!([]);
    request["editor"] = json!({"name":"note.txt","text":"x".repeat(8193)});
    assert!(c.request(method, request.clone()).is_err());
    request["editor"] = json!({"name":"../main.rs","text":"unsafe"});
    assert!(c.request(method, request.clone()).is_err());
    request["editor"] = json!({"name":"first.txt","text":"FIRST-UNSAVED"});
    request["files"] = json!(["main.rs"]);
    request["documents"] = json!(["README.md"]);
    let initial = c.request(method, request.clone()).unwrap();
    assert!(initial["user"].as_str().unwrap().contains("FIRST-UNSAVED"));
    std::fs::write(&file, "CHANGED-CODE").unwrap();
    c.request(
        method,
        json!({"action":"approve","ticket":initial["ticket"]}),
    )
    .unwrap();
    context_state(&mut c, &initial["ticket"], "failed");
    assert!(ai.requests.lock().unwrap().is_empty());

    request["editor"] =
        json!({"name":"메모.txt","text":"LATEST-UNSAVED\nAPI_KEY=editor-sensitive-value"});
    let preview = c.request(method, request).unwrap();
    assert!(preview["user"]
        .as_str()
        .unwrap()
        .contains("editor: 메모.txt"));
    assert!(preview["user"].as_str().unwrap().contains("LATEST-UNSAVED"));
    assert!(!preview.to_string().contains("editor-sensitive-value"));
    assert!(!preview.to_string().contains("FIRST-UNSAVED"));
    assert!(!preview.to_string().contains("sample-sensitive-value"));
    assert!(preview["user"].as_str().unwrap().contains("[redacted]"));
    assert!(preview["user"].as_str().unwrap().contains("CHANGED-CODE"));
    assert!(preview["user"].as_str().unwrap().contains("DOCUMENT-HERE"));
    assert!(!preview["user"].as_str().unwrap().contains("OUTPUT-ONLY"));
    assert!(preview["cost_usd"].as_f64().unwrap() > 0.0);
    let approve = json!({"action":"approve","ticket":preview["ticket"]});
    c.request(method, approve.clone()).unwrap();
    c.request(method, approve.clone()).unwrap();
    context_state(&mut c, &preview["ticket"], "completed");
    assert_eq!(c.request(method, approve).unwrap()["status"], "completed");
    let list = c.request("automation.list", json!({})).unwrap();
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["pending_text"], "next-instruction");
    assert!(!list.to_string().contains("DOCUMENT-HERE"));
    assert!(!list.to_string().contains("LATEST-UNSAVED"));
    assert_eq!(records(&mut c, &session, "next-instruction"), 0);
    let review = json!({"action":"approve","rule_id":rule["rule_id"],"session_id":session,"review_id":target["review_id"]});
    c.request("automation.update", review.clone()).unwrap();
    assert!(c.request("automation.update", review).is_err());
    wait_journal(&mut c, &session, "next-instruction");
    let requests = ai.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(
        requests[0].1,
        json!({"model":preview["model"],"max_tokens":4096,"messages":[{"role":"system","content":preview["system"]},{"role":"user","content":preview["user"]}]})
    );
}

#[test]
fn reviewed_context_cancellation_discards_an_inflight_response() {
    let (started, request) = std::sync::mpsc::channel();
    let (release, response) = std::sync::mpsc::channel();
    let ai = fake_ai_with(move || {
        started.send(()).unwrap();
        let _ = response.recv_timeout(SETTLE);
        "late-reply".into()
    });
    let daemon = spawn("context-cancel");
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut c);
    c.request(
        "automation.ai.set",
        json!({"base_url":ai.base_url,"model":"local"}),
    )
    .unwrap();
    let rule=create(&mut c,json!({"target":{"kind":"all"},"trigger":{"kind":"manual_context"},"writer":{"goal":"Check tests"},"protected":true,"text":"","submit":true})).unwrap();
    let method = "automation.context";
    let p=c.request(method,json!({"action":"preview","rule_id":rule["rule_id"],"revision":rule["rule_revision"],"session_id":session,"output":false,"files":[],"documents":[],"input_rate":0,"output_rate":0})).unwrap();
    c.request(method, json!({"action":"approve","ticket":p["ticket"]}))
        .unwrap();
    request.recv_timeout(SETTLE).unwrap();
    c.request(method, json!({"action":"cancel","ticket":p["ticket"]}))
        .unwrap();
    release.send(()).unwrap();
    context_state(&mut c, &p["ticket"], "cancelled");
    std::thread::sleep(Duration::from_millis(1100));
    assert_eq!(ai.requests.lock().unwrap().len(), 1);
    assert!(!c
        .request("automation.list", json!({}))
        .unwrap()
        .to_string()
        .contains("late-reply"));
    assert_eq!(records(&mut c, &session, "late-reply"), 0);
    let budget = term_core::AdmissionRequest {
        reservation_bytes: 32 << 20,
        cpu_slots: 2,
    };
    let start = Instant::now();
    let replay = loop {
        match iyagi_termd_lib::replay_model_history(&daemon.data_dir, budget, 2) {
            Ok(report) => break report,
            Err(_) if start.elapsed() < Duration::from_secs(3) => {
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => panic!("missing cancellation capture: {e}"),
        }
    };
    assert_eq!(replay.calibrated_v3.admitted, 0);
    let stats = replay.routing.providers[0].stats;
    assert_eq!(
        (stats.reservations, stats.cancelled, stats.completed),
        (1, 1, 0)
    );
    assert_eq!(stats.failure_bps, None);
}

#[cfg(unix)]
#[test]
fn reviewed_context_resolves_the_selected_rollout_and_rejects_old_approvals() {
    let stable = fake_ai(&[]);
    let candidate = fake_ai(&["canary-only"]);
    let daemon = spawn("context-route");
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let a = live_echo_shell(&mut c);
    let b = live_echo_shell(&mut c);
    c.request(
        "automation.ai.set",
        json!({"base_url":stable.base_url,"model":"stable"}),
    )
    .unwrap();
    let mut spec = json!({"target":{"kind":"all"},"trigger":{"kind":"manual_context"},"text":"","submit":true,"protected":true,
        "writer":{"goal":"Check workspace","policy":{"base_url":stable.base_url,"model":"stable","threshold":"risky"}}});
    let empty = c
        .request("automation.versions", json!({"action":"read"}))
        .unwrap();
    let saved = version_step(&mut c, &empty, "save", json!({"spec":spec})).unwrap();
    let approved = approve_version(&mut c, saved);
    let current = version_step(&mut c, &approved, "publish", json!({})).unwrap();
    let id = &current["rule_id"];
    c.request("automation.update", json!({"action":"resume","rule_id":id}))
        .unwrap();
    let preview = |c: &mut Client, s: &str| {
        let list = c.request("automation.list", json!({})).unwrap();
        let revision = &list["rules"][0]["rule_revision"];
        assert!(revision.is_string());
        c.request("automation.context",json!({"action":"preview","rule_id":id,"revision":revision,"session_id":s,"output":false,"files":[],"documents":[],"input_rate":1,"output_rate":2})).unwrap()
    };
    let before = preview(&mut c, &a);
    assert_eq!(before["provider"], stable.base_url);
    spec["writer"]["goal"] = json!("Review pilot");
    spec["writer"]["policy"]["base_url"] = json!(candidate.base_url);
    spec["writer"]["policy"]["model"] = json!("pilot");
    let saved = version_step(&mut c, &current, "save", json!({"spec":spec})).unwrap();
    let ready = approve_version(&mut c, saved);
    version_step(
        &mut c,
        &ready,
        "canary",
        json!({"plan":{"sessions":[a],"observe_seconds":30,"max_errors":1,"max_rejections":1}}),
    )
    .unwrap();
    assert!(c
        .request(
            "automation.context",
            json!({"action":"approve","ticket":before["ticket"]})
        )
        .is_err());
    let control = preview(&mut c, &b);
    assert_eq!(control["provider"], stable.base_url);
    let selected = preview(&mut c, &a);
    assert_eq!(selected["provider"], candidate.base_url);
    assert_eq!(selected["model"], "pilot");
    assert!(selected["user"].as_str().unwrap().contains("Review pilot"));
    c.request(
        "automation.context",
        json!({"action":"approve","ticket":selected["ticket"]}),
    )
    .unwrap();
    context_state(&mut c, &selected["ticket"], "completed");
    assert!(stable.requests.lock().unwrap().is_empty());
    assert_eq!(candidate.requests.lock().unwrap().len(), 1);
}

#[test]
fn equal_context_rules_keep_the_same_priority_without_overwriting_the_first_review() {
    let ai = fake_ai(&["priority-review"]);
    let daemon = spawn("automation-equal-priority");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = live_echo_shell(&mut control);
    let (view, epoch) = attach_writer(&mut control, &session);
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let mut rules = Vec::new();
    for name in ["first-created", "second-created"] {
        let rule = create(
            &mut control,
            json!({
                "name": name, "target": { "kind": "sessions", "session_ids": [session] },
                "trigger": { "kind": "output", "phrase": "SHARED-MATCH" },
                "text": "", "writer": { "goal": name }, "protected": true, "submit": true,
            }),
        )
        .unwrap();
        rules.push(rule);
    }
    rules.sort_by(|a, b| {
        a["created_at_ms"]
            .as_u64()
            .cmp(&b["created_at_ms"].as_u64())
            .then_with(|| a["rule_id"].as_str().cmp(&b["rule_id"].as_str()))
    });
    let expected = &rules[0]["rule_id"];
    send_input(
        &mut control,
        &session,
        &epoch,
        &view,
        "printf 'SHARED-MATCH\\n'\r",
    );
    let pending = wait_change(&mut control, "paused", &["fired", "failed"]);
    assert_eq!(&pending["rule_id"], expected, "{pending}");
    assert_eq!(pending["text"], "priority-review");
    let list = control.request("automation.list", json!({})).unwrap();
    let listed: Vec<_> = list["rules"]
        .as_array()
        .unwrap()
        .iter()
        .map(|rule| &rule["rule_id"])
        .collect();
    assert_eq!(
        listed,
        rules
            .iter()
            .map(|rule| &rule["rule_id"])
            .collect::<Vec<_>>()
    );
    assert_eq!(
        list["rules"][0]["targets"][0]["pending_text"],
        "priority-review"
    );
    assert!(list["rules"][1]["targets"][0]["pending_text"].is_null());
    assert_eq!(ai.requests.lock().unwrap().len(), 1);
}

// Count submitted lines, not the PTY echo or shell errors containing the draft.
fn draft_review_shell(control: &mut Client) -> String {
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    launch["argv"] = json!(["-c", format!("printf 'READY> '; {LINE_SHELL}")]);
    control.request("workload.launch", launch).unwrap()["session_id"]
        .as_str()
        .unwrap()
        .to_string()
}

#[test]
fn deleting_a_rule_releases_its_draft_so_another_rule_can_run() {
    let ai = fake_ai(&["deleted-rule-draft", "continue-after-recovery"]);
    let daemon = spawn("automation-delete-draft-owner");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = draft_review_shell(&mut control);
    let (_view, _epoch) = attach_writer(&mut control, &session);
    wait_journal(&mut control, &session, "READY>");
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let mut make = |name: &str| {
        create(
            &mut control,
            json!({
                "name": name, "target": { "kind": "sessions", "session_ids": [session] },
                "trigger": { "kind": "every", "interval_ms": 3_600_000 },
                "text": "", "writer": { "goal": name }, "protected": true, "submit": true,
            }),
        )
        .unwrap()
    };
    let first = make("delete-first");
    let second = make("run-second");
    let fire = |rule: &Value| {
        json!({
            "rule_id": rule["rule_id"], "action": "fire_now",
            "expected_rule_revision": rule["rule_revision"],
        })
    };
    control.request("automation.update", fire(&first)).unwrap();
    let pending = wait_change(&mut control, "paused", &["fired", "failed"]);
    assert_eq!(pending["text"], "deleted-rule-draft");
    assert_eq!(records(&mut control, &session, "deleted-rule-draft"), 0);
    let deleted = control
        .request("automation.delete", json!({ "rule_id": first["rule_id"] }))
        .unwrap();
    assert_eq!(deleted["deleted"], true);

    control.request("automation.update", fire(&second)).unwrap();
    let pending = wait_change(&mut control, "paused", &["fired", "failed"]);
    assert_eq!(pending["rule_id"], second["rule_id"], "{pending}");
    assert_eq!(pending["text"], "continue-after-recovery");
    let list = control.request("automation.list", json!({})).unwrap();
    let review_id = list["rules"][0]["targets"][0]["review_id"].clone();
    control
        .request(
            "automation.update",
            json!({
                "rule_id": second["rule_id"], "action": "approve", "session_id": session,
                "review_id": review_id, "expected_rule_revision": second["rule_revision"],
            }),
        )
        .unwrap();
    let fired = wait_fired(&mut control, &["failed", "paused", "held"]);
    assert_eq!(fired["text"], "continue-after-recovery");
    wait_journal(&mut control, &session, "LINE[continue-after-recovery]");
    assert_eq!(
        records(&mut control, &session, "LINE[continue-after-recovery]"),
        1
    );
    assert_eq!(records(&mut control, &session, "deleted-rule-draft"), 0);
}

#[test]
fn pausing_a_rule_releases_its_cached_draft_without_replaying_it() {
    let ai = fake_ai(&["paused-rule-draft", "continue-after-recovery"]);
    let daemon = spawn("automation-pause-draft-owner");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = draft_review_shell(&mut control);
    let (_view, _epoch) = attach_writer(&mut control, &session);
    wait_journal(&mut control, &session, "READY>");
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let mut make = |name: &str| {
        create(
            &mut control,
            json!({
                "name": name, "target": { "kind": "sessions", "session_ids": [session] },
                "trigger": { "kind": "every", "interval_ms": 3_600_000 },
                "text": "", "writer": { "goal": name }, "protected": true, "submit": true,
            }),
        )
        .unwrap()
    };
    let first = make("pause-first");
    let second = make("run-second");
    control
        .request(
            "automation.update",
            json!({
                "rule_id": first["rule_id"], "action": "fire_now",
                "expected_rule_revision": first["rule_revision"],
            }),
        )
        .unwrap();
    let pending = wait_change(&mut control, "paused", &["fired", "failed"]);
    assert_eq!(pending["text"], "paused-rule-draft");
    let paused = control
        .request(
            "automation.update",
            json!({ "rule_id": first["rule_id"], "action": "pause" }),
        )
        .unwrap();
    assert_eq!(paused["rule"]["status"], "paused");
    assert_eq!(
        paused["rule"]["targets"][0]["pending_text"],
        "paused-rule-draft"
    );

    control
        .request(
            "automation.update",
            json!({
                "rule_id": second["rule_id"], "action": "fire_now",
                "expected_rule_revision": second["rule_revision"],
            }),
        )
        .unwrap();
    let pending = wait_change(&mut control, "paused", &["fired", "failed"]);
    assert_eq!(pending["rule_id"], second["rule_id"], "{pending}");
    assert_eq!(pending["text"], "continue-after-recovery");
    let list = control.request("automation.list", json!({})).unwrap();
    let review_id = list["rules"][1]["targets"][0]["review_id"].clone();
    control
        .request(
            "automation.update",
            json!({
                "rule_id": second["rule_id"], "action": "approve", "session_id": session,
                "review_id": review_id, "expected_rule_revision": second["rule_revision"],
            }),
        )
        .unwrap();
    let fired = wait_fired(&mut control, &["failed", "held"]);
    assert_eq!(fired["text"], "continue-after-recovery");
    wait_journal(&mut control, &session, "LINE[continue-after-recovery]");
    assert_eq!(
        records(&mut control, &session, "LINE[continue-after-recovery]"),
        1
    );
    assert_eq!(records(&mut control, &session, "paused-rule-draft"), 0);
    let list = control.request("automation.list", json!({})).unwrap();
    assert_eq!(list["rules"][0]["status"], "paused");
    assert_eq!(list["rules"][1]["targets"][0]["fires"], 1);
}

#[test]
fn editing_content_releases_stale_draft_and_does_not_replay_it() {
    let ai = fake_ai(&["stale-draft", "fresh-after-edit"]);
    let daemon = spawn("automation-edit-stale-draft");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = draft_review_shell(&mut control);
    let (_view, _epoch) = attach_writer(&mut control, &session);
    wait_journal(&mut control, &session, "READY>");
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let mut make = |name: &str| {
        create(
            &mut control,
            json!({
                "name": name, "target": { "kind": "sessions", "session_ids": [session] },
                "trigger": { "kind": "every", "interval_ms": 3_600_000 },
                "text": "", "writer": { "goal": name }, "protected": true, "submit": true,
            }),
        )
        .unwrap()
    };
    let first = make("edit-first");
    let second = make("run-second");
    control
        .request(
            "automation.update",
            json!({
                "rule_id": first["rule_id"], "action": "fire_now",
                "expected_rule_revision": first["rule_revision"],
            }),
        )
        .unwrap();
    let pending = wait_change(&mut control, "paused", &["fired", "failed"]);
    assert_eq!(pending["text"], "stale-draft");
    let mut edited = first["spec"].clone();
    edited["writer"]["goal"] = json!("fresh goal");
    control
        .request(
            "automation.update",
            json!({ "rule_id": first["rule_id"], "spec": edited }),
        )
        .unwrap();

    control
        .request(
            "automation.update",
            json!({
                "rule_id": second["rule_id"], "action": "fire_now",
                "expected_rule_revision": second["rule_revision"],
            }),
        )
        .unwrap();
    let pending = wait_change(&mut control, "paused", &["fired", "failed"]);
    assert_eq!(pending["rule_id"], second["rule_id"], "{pending}");
    assert_eq!(pending["text"], "fresh-after-edit");
    let list = control.request("automation.list", json!({})).unwrap();
    let review_id = list["rules"][1]["targets"][0]["review_id"].clone();
    control
        .request(
            "automation.update",
            json!({
                "rule_id": second["rule_id"], "action": "approve", "session_id": session,
                "review_id": review_id, "expected_rule_revision": second["rule_revision"],
            }),
        )
        .unwrap();
    let fired = wait_fired(&mut control, &["failed", "held"]);
    assert_eq!(fired["text"], "fresh-after-edit");
    wait_journal(&mut control, &session, "LINE[fresh-after-edit]");
    assert_eq!(records(&mut control, &session, "LINE[fresh-after-edit]"), 1);
    assert_eq!(records(&mut control, &session, "stale-draft"), 0);
    let list = control.request("automation.list", json!({})).unwrap();
    assert_eq!(list["rules"][0]["status"], "active");
    assert!(list["rules"][0]["targets"][0]["pending_text"].is_null());
    assert_eq!(list["rules"][1]["targets"][0]["fires"], 1);
}

#[test]
fn raising_priority_replaces_the_old_draft_order_and_rejects_its_approval() {
    let ai = fake_ai(&["old-order-draft", "new-order-draft"]);
    let daemon = spawn("automation-priority-stale-draft");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = draft_review_shell(&mut control);
    let (_view, _epoch) = attach_writer(&mut control, &session);
    wait_journal(&mut control, &session, "READY>");
    control
        .request(
            "automation.ai.set",
            json!({ "base_url": ai.base_url, "model": "fake" }),
        )
        .unwrap();
    let mut make = |name: &str| {
        create(
            &mut control,
            json!({
                "name": name, "target": { "kind": "sessions", "session_ids": [session] },
                "trigger": { "kind": "every", "interval_ms": 3_600_000 },
                "text": "", "writer": { "goal": name }, "protected": true, "submit": true,
            }),
        )
        .unwrap()
    };
    let first = make("old-first");
    let second = make("new-first");
    control
        .request(
            "automation.update",
            json!({
                "rule_id": first["rule_id"], "action": "fire_now",
                "expected_rule_revision": first["rule_revision"],
            }),
        )
        .unwrap();
    let pending = wait_change(&mut control, "paused", &["fired", "failed"]);
    assert_eq!(pending["text"], "old-order-draft");
    let old_review =
        control.request("automation.list", json!({})).unwrap()["rules"][0]["targets"][0].clone();
    let old_revision = old_review["review_id"].clone();
    let mut edited = second["spec"].clone();
    edited["priority"] = json!(-1);
    let promoted = control
        .request(
            "automation.update",
            json!({ "rule_id": second["rule_id"], "spec": edited }),
        )
        .unwrap()["rule"]
        .clone();
    let list = control.request("automation.list", json!({})).unwrap();
    assert_eq!(list["rules"][0]["rule_id"], second["rule_id"], "{list}");
    assert_eq!(list["rules"][0]["spec"]["priority"], -1);
    assert!(
        list["rules"][1]["targets"][0]["pending_text"].is_null(),
        "{list}"
    );
    let stale = control
        .request(
            "automation.update",
            json!({
                "rule_id": first["rule_id"], "action": "approve", "session_id": session,
                "review_id": old_revision, "expected_rule_revision": first["rule_revision"],
            }),
        )
        .unwrap_err();
    assert_eq!(stale["code"], "REVISION_CONFLICT");

    control
        .request(
            "automation.update",
            json!({
                "rule_id": second["rule_id"], "action": "fire_now",
                "expected_rule_revision": promoted["rule_revision"],
            }),
        )
        .unwrap();
    let pending = wait_change(&mut control, "paused", &["fired", "failed"]);
    assert_eq!(pending["rule_id"], second["rule_id"], "{pending}");
    assert_eq!(pending["text"], "new-order-draft");
    let current = control.request("automation.list", json!({})).unwrap();
    let review_id = current["rules"][0]["targets"][0]["review_id"].clone();
    control
        .request(
            "automation.update",
            json!({
                "rule_id": second["rule_id"], "action": "approve", "session_id": session,
                "review_id": review_id, "expected_rule_revision": promoted["rule_revision"],
            }),
        )
        .unwrap();
    let fired = wait_fired(&mut control, &["failed", "held"]);
    assert_eq!(fired["text"], "new-order-draft");
    wait_journal(&mut control, &session, "LINE[new-order-draft]");
    assert_eq!(records(&mut control, &session, "LINE[new-order-draft]"), 1);
    assert_eq!(records(&mut control, &session, "old-order-draft"), 0);
}

#[test]
fn context_order_protocol_is_classified_without_echoing_invalid_input() {
    let daemon = spawn("context-order-protocol");
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut request = json!({
        "action":"preview", "rule_id":uuid_v4(), "session_id":uuid_v4(), "revision":"0",
        "request_order":["invalid-order-marker",1], "output":false,
        "documents":[], "files":[], "input_rate":1, "output_rate":4
    });
    let error = c
        .request("automation.context", request.clone())
        .unwrap_err();
    assert_eq!(error["code"], "INVALID_ARGUMENT");
    assert_eq!(error["details"]["reason_code"], "context_incompatible");
    assert!(!error.to_string().contains("invalid-order-marker"));

    request["request_order"] = json!([uuid_v4(), 1]);
    let error = c.request("automation.context", request).unwrap_err();
    assert_eq!(error["code"], "REVISION_CONFLICT");
    assert_eq!(error["details"]["reason_code"], "automation_rule_changed");
}
