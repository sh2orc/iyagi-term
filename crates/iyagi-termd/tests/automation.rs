//! `automation` — 자동 입력 규칙(automation/mod.rs).
//!
//! 계약:
//! * 규칙은 터미널에 치지 않는다: 보낼 때가 되면 보낼 글을 알리고(`paused`/`cli-draft`, 보낸 것으로
//!   센다) 그 터미널에서 멈춘다. 사람이 거기서 보내면 다음 차례를 기다린다.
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
#[cfg(unix)]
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

/// 규칙이 치지 않고 알린 초안(`paused`/`cli-draft`)을 기다린다 — 손으로 멈춘 `paused`는 건너뛴다.
fn wait_fired(control: &mut Client, forbid: &[&str]) -> Value {
    wait_change(control, "fired", forbid)
}

fn create(control: &mut Client, spec: Value) -> Result<Value, Value> {
    control
        .request("automation.create", json!({ "spec": spec }))
        .map(|result| result["rule"].clone())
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
    assert_eq!(records(&mut control, &session, "ping-from-rule"), 1);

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
    assert_eq!(records(&mut control, &session, "go on"), 1);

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
    assert_eq!(records(&mut control, &session, "next-turn-please"), 1);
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
    db.execute_batch("ALTER TABLE saved_rules RENAME TO automation_rules")
        .unwrap();

    // No automation RPC should be needed to restart the schedule.
    let started = Instant::now();
    let session = live_echo_shell(&mut control);
    let draft = wait_fired(&mut control, &["failed", "paused"]);
    assert_eq!(draft["rule_id"], rule_id);
    assert_eq!(draft["session_id"], session);
    assert!(started.elapsed() >= Duration::from_secs(10));
    assert_eq!(records(&mut control, &session, "restored-rule-input"), 1);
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
            let reply = if system.contains("connection test") {
                "OK".to_string()
            } else {
                next_reply()
            };
            seen.lock().unwrap().push((head, body));
            let answer = json!({
                "choices": [{ "message": { "role": "assistant", "content": reply } }]
            })
            .to_string();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                answer.len()
            );
            let _ = reader.get_mut().write_all(response.as_bytes());
        }
    });
    FakeAi { base_url, requests }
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
    assert_eq!(records(&mut control, &session, "ai-step-one"), 1);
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
fn retry_one_failed_ai_target_leaves_the_other_sent_target_untouched() {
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
            "text": "", "writer": { "goal": "Review both terminals" }, "submit": true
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
    assert_eq!(ai.requests.lock().unwrap().len(), 4);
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
    assert!(
        ai.requests.lock().unwrap().is_empty(),
        "the fake server must not have released its response yet"
    );
    // 응답을 보류한 채 데몬이 먼저 취소를 마치는지 확인한다.
    let deadline = Instant::now() + Duration::from_secs(3);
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
            "pending AI request never drained"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    release.send(()).unwrap();
    assert_eq!(
        records(&mut control, session, "obsolete-session-instruction"),
        0
    );
    assert_eq!(ai.requests.lock().unwrap().len(), 1);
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
    // 같은 요청의 재전달은 조회만 한다. 다른 요청은 소유자가 끝나도 대기열에 남지 않는다.
    peer.request("automation.update", first).unwrap();
    let err = peer.request("automation.update", second).unwrap_err();
    assert_eq!(err["details"]["reason_code"], "automation_session_busy");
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
    // 이전 HTTP 응답이 도착하지 않아도 재개한 규칙의 입력 잠금은 풀려야 한다.
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let list = control.request("automation.list", json!({})).unwrap();
        let target = &list["rules"][0]["targets"][0];
        if target["in_flight"] != true {
            assert_eq!(target["fires"], 0, "the cancelled instruction was sent");
            assert_eq!(target["manual_fire"]["request_id"], request_id);
            assert_eq!(target["manual_fire"]["status"], "cancelled");
            break;
        }
        assert!(Instant::now() < deadline, "cancelled call never drained");
        std::thread::sleep(Duration::from_millis(50));
    }
    release.send(()).unwrap();
    action(&mut control, "fire_now").unwrap();
    // 취소한 지시는 알리지도 않는다 — 처음 오는 초안이 새 지시다.
    let draft = wait_fired(&mut control, &["failed", "ended", "paused"]);
    assert_eq!(draft["text"], "fresh-instruction");
    assert_eq!(records(&mut control, &session, "fresh-instruction"), 1);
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
fn continuous_ai_keeps_firing_after_done_and_a_stored_cap_until_paused_or_stopped() {
    let ai = fake_ai(&["DONE", "DONE", "next-milestone"]);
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
    let instruction = first["text"].as_str().expect("continuation instruction");
    assert!(!instruction.is_empty() && !instruction.contains("DONE"));
    assert_eq!(records(&mut control, &session, instruction), 1);
    // 사람이 그 터미널에서 보내야 다음 차례로 간다.
    send_input(&mut control, &session, &epoch, &view, "by-hand\r");
    let second = wait_fired(&mut control, &unexpected);
    assert_eq!(second["text"], "next-milestone");
    assert_eq!(records(&mut control, &session, "next-milestone"), 1);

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
    launch["argv"] = json!([
        "-c",
        format!(
            "'{}' 600; exec '{}' echo",
            claude.display(),
            common::fixture_bin()
        )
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
    while records(&mut control, "-done") < 2 {
        assert!(Instant::now() < deadline, "the shell never read the line");
        std::thread::sleep(Duration::from_millis(50));
    }
    // echo 셸이 읽은 한 줄이 사람이 친 그대로다 — 지우는 키도 규칙의 글도 끼지 않았다.
    assert_eq!(
        records(&mut control, "draft-in-cli-done"),
        1,
        "the person's line was erased or mixed"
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

#[cfg(unix)]
fn fires(control: &mut Client) -> u64 {
    let list = control.request("automation.list", json!({})).unwrap();
    list["rules"][0]["targets"][0]["fires"].as_u64().unwrap()
}

/// "AI CLI가 돌 때만" 규칙은 읽는 CLI(키 단위 모드에서 읽은 바이트를 되비춘다)에도 치지 않는다 — 보낼 글을
/// 초안으로 알리고(`paused`·`cli-draft`) 그 터미널에서 멈춘다. 사람이 거기서 보내면 다시 돈다.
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
