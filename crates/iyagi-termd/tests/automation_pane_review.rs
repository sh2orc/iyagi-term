//! Recovery states must distinguish a draft from a failed request awaiting retry.
mod common;

use common::{uuid_v4, Client, DaemonProc};
use serde_json::json;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::time::Duration;

#[test]
fn pane_review_preserves_the_draft_and_never_types_it() {
    exercise_writer(false, false);
}

#[test]
fn pane_review_rate_limit_reports_failed_attempt_and_waits_without_typing() {
    exercise_writer(true, false);
}

#[test]
fn writer_transfer_invalidates_a_silent_draft_and_allows_one_review_only_request() {
    exercise_writer(false, true);
}

fn exercise_writer(rate_limited: bool, transfer: bool) {
    let ai = TcpListener::bind("127.0.0.1:0").unwrap();
    let daemon = DaemonProc::spawn("pane-review", Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let (mut pane, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = control
        .request(
            "workload.launch",
            common::launch_request("shell", &["echo"], "1048576"),
        )
        .unwrap()["session_id"]
        .clone();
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
            json!({"spec": {
                "target": {"kind": "sessions", "session_ids": [session]},
                "trigger": {"kind": "idle", "quiet_ms": 300_000},
                "text": "", "writer": {"goal": "review the build"}, "submit": true
            }}),
        )
        .unwrap();
    let rule = &created["rule"];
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
    let mut stream = receive.recv_timeout(timeout).unwrap();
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
    reader.read_exact(&mut vec![0; size]).unwrap();
    let list = pane.request("automation.list", json!({})).unwrap();
    let active = &list["rules"][0];
    assert_eq!(active["targets"][0]["reason_code"], "ai-writing");
    assert_eq!(active["targets"][0]["in_flight"], true);
    if rate_limited {
        write!(stream, "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 120\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}").unwrap();
        let deadline = std::time::Instant::now() + timeout;
        loop {
            let snapshot = pane.request("automation.list", json!({})).unwrap();
            let rule = &snapshot["rules"][0];
            let target = &rule["targets"][0];
            assert_eq!(target["fires"], 0);
            if target["reason_code"] == "ai-rate-limited" {
                assert_eq!(rule["status"], "active");
                assert_eq!(target["phase"], "watching");
                assert_eq!(target["manual_fire"]["status"], "failed");
                assert_ne!(target["in_flight"], true);
                assert!(target["last_pty_submitted"].is_null());
                break;
            }
            assert!(std::time::Instant::now() < deadline, "{target}");
            std::thread::sleep(Duration::from_millis(50));
        }
        return;
    }
    let mut action = json!({"action": "pause_for_review", "rule_id": active["rule_id"],
        "expected_rule_revision": "stale"});
    let stale = pane
        .request("automation.update", action.clone())
        .unwrap_err();
    assert_eq!(stale["code"], "REVISION_CONFLICT");
    action["expected_rule_revision"] = active["rule_revision"].clone();
    let paused = pane.request("automation.update", action).unwrap();
    assert_eq!(paused["rule"]["status"], "paused");
    assert_eq!(
        paused["rule"]["targets"][0]["reason_code"],
        "ai-review-writing"
    );

    let draft = "pane-review-only";
    let body = json!({"choices":[{"message":{"role":"assistant","content":draft}}]}).to_string();
    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
    let deadline = std::time::Instant::now() + timeout;
    loop {
        let event = control
            .wait_event(
                "automation.changed",
                deadline.saturating_duration_since(std::time::Instant::now()),
            )
            .unwrap();
        assert_ne!(event["change"], "fired");
        if event["reason_code"] == "cli-draft" {
            assert_eq!(event["text"], draft);
            assert_eq!(event["session_id"], session);
            break;
        }
    }
    let list = pane.request("automation.list", json!({})).unwrap();
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["reason_code"], "cli-draft");
    assert_eq!(target["fires"], 0);
    assert_ne!(target["in_flight"], true);
    let found = control
        .request(
            "session.search",
            json!({"session_id":session,"query":draft}),
        )
        .unwrap();
    assert_eq!(found["matches"], json!([]));

    assert_eq!(target["draft_preview"], draft);
    assert!(target["draft_id"].is_string());
    let action = json!({
        "action":"apply_draft", "session_id":session, "rule_id":rule["rule_id"],
        "expected_rule_revision":list["rules"][0]["rule_revision"],
        "draft_id":target["draft_id"], "draft_text":"edited line"
    });
    for (key, value) in [
        ("draft_id", "wrong"),
        ("expected_rule_revision", "old"),
        ("draft_text", "edited\rline"),
    ] {
        let mut invalid = action.clone();
        invalid[key] = json!(value);
        assert!(control.request("automation.update", invalid).is_err());
    }
    if transfer {
        assert_ne!(target["draft_stale"], true);
        pane.request(
            "session.attach",
            json!({"session_id":session, "view_id":uuid_v4(), "access":"writer"}),
        )
        .unwrap();
        let stale = control.request("automation.list", json!({})).unwrap();
        assert_eq!(stale["rules"][0]["targets"][0]["draft_stale"], true);
        let error = control.request("automation.update", action).unwrap_err();
        assert_eq!(error["code"], "REVISION_CONFLICT");
        let renew = json!({
            "action":"regenerate", "session_id":session, "rule_id":rule["rule_id"],
            "expected_rule_revision":list["rules"][0]["rule_revision"], "draft_id":target["draft_id"]
        });
        for key in ["session_id", "draft_id", "expected_rule_revision"] {
            let mut wrong = renew.clone();
            wrong[key] = json!(uuid_v4());
            assert!(control.request("automation.update", wrong).is_err());
        }
        let next = pane.request("automation.update", renew.clone()).unwrap();
        let pending = &next["rule"]["targets"][0];
        assert_eq!(next["rule"]["status"], "paused");
        assert_eq!(pending["reason_code"], "ai-review-writing");
        assert_eq!(pending["fires"], 0);
        assert!(pending["draft_id"].is_null());
        assert!(control.request("automation.update", renew).is_err());
        return;
    }
    // Bypass the UI. Neither an omitted acknowledgement nor one for a
    // different command may consume the token or reach the PTY.
    let mut risky = action.clone();
    risky["draft_text"] = json!("git status && rm -rf ./fixture-sample");
    for _ in 0..2 {
        let refused = control
            .request("automation.update", risky.clone())
            .unwrap_err();
        assert_eq!(
            refused["details"]["reason_code"],
            "draft_confirmation_required"
        );
        risky["draft_confirmation_sha256"] = json!("0".repeat(64));
    }
    let unchanged = control.request("automation.list", json!({})).unwrap();
    assert_eq!(
        unchanged["rules"][0]["targets"][0]["draft_id"],
        target["draft_id"]
    );
    let found = control
        .request(
            "session.search",
            json!({"session_id": session, "query": "fixture-sample"}),
        )
        .unwrap();
    assert_eq!(found["matches"], json!([]));

    // Fail the write-ahead commit. Even an otherwise valid edit must not
    // reach the PTY or consume the review while durability is unavailable.
    let db = rusqlite::Connection::open(daemon.data_dir.join("data/draft-receipts.db")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER fail_claim BEFORE INSERT ON receipts
         BEGIN SELECT RAISE(ABORT, 'claim failed'); END;",
    )
    .unwrap();
    let mut refused = action.clone();
    refused["draft_text"] = json!("must-not-arrive");
    let error = pane.request("automation.update", refused).unwrap_err();
    assert_eq!(error["code"], "DAEMON_UNAVAILABLE");
    db.execute_batch("DROP TRIGGER fail_claim").unwrap();
    let unchanged = control.request("automation.list", json!({})).unwrap();
    assert_eq!(
        unchanged["rules"][0]["targets"][0]["draft_id"],
        target["draft_id"]
    );

    // Lose the first reply, then replay over a different connection. The
    // terminal is now dirty, but a receipt lookup needs no new write.
    let applied = pane.request("automation.update", action.clone()).unwrap();
    let replay = control
        .request("automation.update", action.clone())
        .unwrap();
    let first = &applied["rule"]["targets"][0];
    let repeated = &replay["rule"]["targets"][0];
    assert_eq!(repeated["reason_code"], "ai-draft-applied");
    assert_eq!(repeated["last_pty_submitted"], false);
    assert_eq!(first["applied_draft_key"], repeated["applied_draft_key"]);
    assert_eq!(first["applied_draft_key"].as_str().unwrap().len(), 64);
    assert!(!replay.to_string().contains("edited line"));
    assert_eq!(
        replay["rule"]["applied_draft_key"],
        first["applied_draft_key"]
    );
    let mut lookup = action.clone();
    lookup["action"] = json!("draft_status");
    lookup["draft_apply_key"] = first["applied_draft_key"].clone();
    assert!(control
        .request("automation.update", lookup.clone())
        .is_err());
    lookup.as_object_mut().unwrap().remove("draft_text");
    let status = control
        .request("automation.update", lookup.clone())
        .unwrap();
    assert_eq!(
        status["rule"]["applied_draft_key"],
        first["applied_draft_key"]
    );
    lookup["session_id"] = json!(uuid_v4());
    assert!(control.request("automation.update", lookup).is_err());
    let found = control
        .request(
            "session.search",
            json!({"session_id":session,"query":"must-not-arrive"}),
        )
        .unwrap();
    assert_eq!(found["matches"], json!([]));
    for (key, value) in [
        ("draft_id", "other"),
        ("draft_text", "edited line "),
        ("expected_rule_revision", "old"),
    ] {
        let mut changed = action.clone();
        changed[key] = json!(value);
        let error = control.request("automation.update", changed).unwrap_err();
        assert_eq!(error["code"], "REVISION_CONFLICT");
    }
    let after = control.request("automation.list", json!({})).unwrap();
    let resolved = &after["rules"][0]["targets"][0];
    assert_eq!(resolved["reason_code"], "ai-draft-applied");
    assert_eq!(resolved["last_pty_submitted"], false);
    assert!(resolved.get("draft_id").is_none());
    assert!(resolved.get("draft_preview").is_none());
    assert_eq!(after["rules"][0]["status"], "paused");

    let mut undo = json!({
        "action":"undo", "session_id":session, "rule_id":rule["rule_id"],
        "expected_rule_revision":action["expected_rule_revision"],
        "draft_id":action["draft_id"], "draft_apply_key":first["applied_draft_key"],
        "draft_output_seq":"0"
    });
    assert!(control.request("automation.update", undo.clone()).is_err());
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    loop {
        let found = control
            .request(
                "session.search",
                json!({"session_id":session,"query":"edited line"}),
            )
            .unwrap();
        if found["matches"][0]["seq"].is_string() {
            undo["draft_output_seq"] = found["matches"][0]["seq"].clone();
            break;
        }
        assert!(std::time::Instant::now() < deadline, "{found}");
        std::thread::sleep(Duration::from_millis(20));
    }
    let undone = control.request("automation.update", undo.clone()).unwrap();
    assert_eq!(
        undone["rule"]["targets"][0]["reason_code"],
        "ai-draft-undo-sent"
    );
    assert!(control.request("automation.update", undo).is_err());
}
