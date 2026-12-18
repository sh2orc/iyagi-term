//! 초안 적용을 가드가 막으면 RPC 응답에 그 사유가 실린다(draft.rs의 blocked_reason).
//! 예전에는 승인 메뉴가 떠 있든, 입력 줄에 글이 남아 있든 모두 REVISION_CONFLICT에
//! "draft or terminal changed" 하나로 답해 화면이 무엇을 먼저 처리해야 하는지 알 수 없었다.
mod common;

use common::{b64, uuid_v4, Client, DaemonProc};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::time::Duration;

/// 초안 검토가 열리기 직전까지 데몬을 준비한다. 가짜 AI의 HTTP 응답은 아직 보류돼 있다.
struct Review {
    _daemon: DaemonProc,
    control: Client,
    pane: Client,
    session: Value,
    stream: std::net::TcpStream,
    request_body: String,
    rule: Value,
    list: Value,
}

fn hold_review() -> Review {
    hold_review_with_setup(|_, _| {})
}

fn hold_review_with_setup(setup: impl FnOnce(&mut Client, &Value)) -> Review {
    let ai = TcpListener::bind("127.0.0.1:0").unwrap();
    let daemon = DaemonProc::spawn("guard-refusal", Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let (mut pane, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = control
        .request(
            "workload.launch",
            common::launch_request("shell", &["echo"], "1048576"),
        )
        .unwrap()["session_id"]
        .clone();
    setup(&mut control, &session);
    control
        .request(
            "automation.ai.set",
            json!({
                "base_url": format!("http://{}/v1", ai.local_addr().unwrap()), "model": "local"
            }),
        )
        .unwrap();
    let created = control
        .request(
            "automation.create",
            json!({
                "spec": {
                    "target": {"kind": "sessions", "session_ids": [session]},
                    "trigger": {"kind": "idle", "quiet_ms": 300_000},
                    "text": "", "writer": {"goal": "review the build"}, "submit": true
                }
            }),
        )
        .unwrap();
    let rule = created["rule"].clone();
    control
        .request(
            "automation.update",
            json!({
                "rule_id": rule["rule_id"], "action": "fire_now", "request_id": uuid_v4(),
                "expected_rule_revision": rule["rule_revision"]
            }),
        )
        .unwrap();

    // Hold the real HTTP response until the second connection has taken control.
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let (stream, _) = ai.accept().unwrap();
        let _ = send.send(stream);
    });
    let timeout = Duration::from_secs(10);
    let stream = receive.recv_timeout(timeout).unwrap();
    stream.set_read_timeout(Some(timeout)).unwrap();
    let mut reader = BufReader::new(&stream);
    let mut size = 0;
    for line in reader.by_ref().lines() {
        let line = line.unwrap();
        if line.is_empty() {
            break;
        }
        if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            size = value.trim().parse().unwrap();
        }
    }
    let mut body = vec![0; size];
    reader.read_exact(&mut body).unwrap();
    let list = pane.request("automation.list", json!({})).unwrap();
    let active = &list["rules"][0];
    assert_eq!(active["targets"][0]["reason_code"], "ai-writing");
    assert_eq!(active["targets"][0]["in_flight"], true);
    Review {
        _daemon: daemon,
        control,
        pane,
        session,
        stream,
        request_body: String::from_utf8(body).unwrap(),
        rule,
        list,
    }
}

/// 보류한 AI 응답을 보내 초안을 만들고, 그 초안을 적용하는 요청과 대상 상태를 돌려준다.
fn open_review(review: &mut Review, draft: &str) -> (Value, Value) {
    let timeout = Duration::from_secs(10);
    let active = &review.list["rules"][0];
    let mut pause = json!({"action": "pause_for_review", "rule_id": active["rule_id"],
        "expected_rule_revision": "stale"});
    let stale = review
        .pane
        .request("automation.update", pause.clone())
        .unwrap_err();
    assert_eq!(stale["code"], "REVISION_CONFLICT");
    pause["expected_rule_revision"] = active["rule_revision"].clone();
    let paused = review.pane.request("automation.update", pause).unwrap();
    assert_eq!(paused["rule"]["status"], "paused");
    assert_eq!(
        paused["rule"]["targets"][0]["reason_code"],
        "ai-review-writing"
    );

    let body = json!({"choices":[{"message":{"role":"assistant","content":draft}}]}).to_string();
    write!(review.stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
    let deadline = std::time::Instant::now() + timeout;
    loop {
        let event = review
            .control
            .wait_event(
                "automation.changed",
                deadline.saturating_duration_since(std::time::Instant::now()),
            )
            .unwrap();
        assert_ne!(event["change"], "fired");
        if event["reason_code"] == "cli-draft" {
            assert_eq!(event["text"], draft);
            assert_eq!(event["session_id"], review.session);
            break;
        }
    }
    let list = review.pane.request("automation.list", json!({})).unwrap();
    let target = list["rules"][0]["targets"][0].clone();
    assert_eq!(target["reason_code"], "cli-draft");
    assert_eq!(target["fires"], 0);
    assert_ne!(target["in_flight"], true);
    assert_eq!(target["draft_preview"], draft);
    assert!(target["draft_id"].is_string());
    let action = json!({
        "action":"apply_draft", "session_id": review.session, "rule_id": review.rule["rule_id"],
        "expected_rule_revision": list["rules"][0]["rule_revision"],
        "draft_id": target["draft_id"], "draft_text": "edited line"
    });
    (action, target)
}

/// 사람이 직접 친다(session.input). echo 픽스처는 stdin을 그대로 되돌려주므로 화면에 보인다.
fn type_text(control: &mut Client, session: &Value, epoch: &str, view: &str, text: &str) {
    control
        .request(
            "session.input",
            json!({
                "session_id": session, "epoch": epoch, "view_id": view,
                "input_id": uuid_v4(), "data_b64": b64(text.as_bytes()),
            }),
        )
        .expect("session.input");
}

#[test]
fn terminal_secrets_are_masked_in_the_http_request_body() {
    let pem = "U3ludGhldGljUGVtRml4dHVyZQ==";
    let aws = "AKIAIOSFODNN7EXAMPLE";
    let password = "SyntheticDbPass42";
    let review = hold_review_with_setup(|control, session| {
        let view = uuid_v4();
        let attached = control
            .request(
                "session.attach",
                json!({"session_id": session, "view_id": view, "access": "writer"}),
            )
            .unwrap();
        let output = format!(
            "-----BEGIN PRIVATE KEY-----\r{pem}\r-----END PRIVATE KEY-----\r\
             aws {aws}\rpostgres://app:{password}@db.invalid/jobs\rfixture complete\r"
        );
        type_text(
            control,
            session,
            attached["epoch"].as_str().unwrap(),
            &view,
            &output,
        );
        // echo 픽스처에 입력한 뒤 사용자 입력 보호 시간(5초)이 지나야 요청할 수 있다.
        std::thread::sleep(Duration::from_millis(5_100));
    });

    let body = &review.request_body;
    let request: Value = serde_json::from_str(body).unwrap();
    let message = &request["messages"][1];
    assert_eq!(message["role"], "user");
    let prompt = message["content"].as_str().unwrap();
    assert!(prompt.contains("fixture complete"));
    for secret in [pem, aws, password] {
        assert!(!body.contains(secret));
    }
    assert!(prompt.contains("[redacted private key]"));
    assert!(prompt.contains("aws AKIA[redacted]"));
    assert!(prompt.contains("postgres://app:[redacted]@db.invalid/jobs"));
}

/// 가드가 막은 사유가 REVISION_CONFLICT 응답의 details.reason_code로 실리는지 확인한다.
#[test]
fn a_guard_refusal_reports_the_reason_it_held_for() {
    let mut review = hold_review();
    let (action, target) = open_review(&mut review, "guard-review-only");
    let session = review.session.clone();

    // attach는 초안의 소유자를 바꾸지만, 가드 판정이 그보다 먼저다.
    let view = uuid_v4();
    let attached = review
        .control
        .request(
            "session.attach",
            json!({"session_id": session, "view_id": view, "access": "writer"}),
        )
        .unwrap();
    let epoch = attached["epoch"].as_str().expect("epoch").to_string();

    // 방금 친 키가 있다 — 유예(5초) 안에는 "입력 중"이다.
    type_text(&mut review.control, &session, &epoch, &view, "half-typed");
    let refused = review
        .control
        .request("automation.update", action.clone())
        .unwrap_err();
    assert_eq!(refused["code"], "REVISION_CONFLICT");
    assert_eq!(
        refused["details"]["reason_code"], "user-typing",
        "{refused}"
    );

    // 유예가 지나도 줄에 보내지 않은 글이 남아 있다.
    std::thread::sleep(Duration::from_millis(5_500));
    let refused = review
        .control
        .request("automation.update", action.clone())
        .unwrap_err();
    assert_eq!(refused["code"], "REVISION_CONFLICT");
    assert_eq!(
        refused["details"]["reason_code"], "unsent-input",
        "{refused}"
    );

    // 줄을 보내고 승인 메뉴를 띄우면 화면 끝 판정이 막는다.
    type_text(&mut review.control, &session, &epoch, &view, "\r");
    type_text(
        &mut review.control,
        &session,
        &epoch,
        &view,
        "Do you want to proceed?\r",
    );
    std::thread::sleep(Duration::from_millis(5_500));
    let refused = review
        .control
        .request("automation.update", action)
        .unwrap_err();
    assert_eq!(refused["code"], "REVISION_CONFLICT");
    assert_eq!(
        refused["details"]["reason_code"], "approval-pending",
        "{refused}"
    );

    // 아무것도 입력되지 않았다 — 초안은 그대로 남아 있고 적용 글은 터미널에 없다.
    let after = review
        .control
        .request("automation.list", json!({}))
        .unwrap();
    assert_eq!(
        after["rules"][0]["targets"][0]["draft_id"],
        target["draft_id"]
    );
    let found = review
        .control
        .request(
            "session.search",
            json!({"session_id": session, "query": "edited line"}),
        )
        .unwrap();
    assert_eq!(found["matches"], json!([]));
}
