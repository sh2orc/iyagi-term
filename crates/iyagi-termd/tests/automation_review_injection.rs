//! 보호 모드의 검토 결과를 실제 PTY의 수신 바이트로 확인한다.
#![cfg(unix)]
mod common;

use common::{b64, uuid_v4, Client, DaemonProc};
use serde_json::json;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::time::{Duration, Instant};

const BODY: &str = "검토한 본문  only";
const TIMEOUT: Duration = Duration::from_secs(15);

fn local_ai() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream.set_read_timeout(Some(TIMEOUT)).unwrap();
        let mut reader = BufReader::new(&stream);
        let mut length = None;
        for line in reader.by_ref().lines() {
            let line = line.unwrap();
            if line.is_empty() {
                break;
            }
            if let Some(size) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                length = Some(size.trim().parse::<usize>().unwrap());
            }
        }
        reader.read_exact(&mut vec![0; length.unwrap()]).unwrap();
        let body = json!({"choices":[{"message":{"role":"assistant","content":BODY}}]}).to_string();
        write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
    });
    url
}

#[test]
fn reject_leaves_pty_untouched() {
    review("reject", "rejected", "");
}

#[test]
fn approve_types_only_the_reviewed_body_without_enter() {
    review("approve", "approved", BODY);
}

fn review(action: &str, status: &str, expected: &str) {
    let daemon = DaemonProc::spawn(action, Some(common::relaxed_admission(json!({}))));
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    // 줄 단위 버퍼링과 CR 변환 없이 입력을 기록한다. 본문은 명령으로 실행되지 않는다.
    let capture = daemon.data_dir.join("pty-input");
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    launch["argv"] = json!([
        "-c",
        r#"stty raw echo && printf 'review ready\n' && exec cat > "$1""#,
        "review",
        capture
    ]);
    let session = client.request("workload.launch", launch).unwrap()["session_id"].clone();
    let view = uuid_v4();
    let attached = client
        .request(
            "session.attach",
            json!({
                "session_id":session, "view_id":view, "access":"writer"
            }),
        )
        .unwrap();
    client
        .request(
            "automation.ai.set",
            json!({"base_url":local_ai(), "model":"local"}),
        )
        .unwrap();
    let created = client
        .request(
            "automation.create",
            json!({"spec":{
                "target":{"kind":"sessions","session_ids":[session]},
                "trigger":{"kind":"idle","quiet_ms":300_000},
                "text":"", "writer":{"goal":"review the build"}, "protected":true, "submit":false
            }}),
        )
        .unwrap();
    let rule = &created["rule"];
    client
        .request(
            "automation.update",
            json!({
                "rule_id":rule["rule_id"], "action":"fire_now", "request_id":uuid_v4(),
                "expected_rule_revision":rule["rule_revision"]
            }),
        )
        .unwrap();
    let deadline = Instant::now() + TIMEOUT;
    let review_id = loop {
        let list = client.request("automation.list", json!({})).unwrap();
        let target = &list["rules"][0]["targets"][0];
        assert_eq!(target["fires"], 0);
        if target["review_status"] == "pending" {
            assert_eq!(target["pending_text"], BODY);
            assert_eq!(target["pending_submit"], false);
            break target["review_id"].as_str().unwrap().to_owned();
        }
        assert!(Instant::now() < deadline, "{list}");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(std::fs::read(&capture).unwrap().is_empty());
    let result = client.request("automation.update", json!({
        "rule_id":rule["rule_id"], "session_id":session, "review_id":review_id, "action":action
    })).unwrap();
    assert_eq!(result["rule"]["targets"][0]["review_status"], status);
    if action == "approve" {
        let deadline = Instant::now() + TIMEOUT;
        loop {
            let event = client
                .wait_event(
                    "automation.changed",
                    deadline.saturating_duration_since(Instant::now()),
                )
                .unwrap();
            assert_ne!(event["change"], "failed", "{event}");
            if event["change"] == "fired" {
                assert_eq!(event["text"], BODY);
                break;
            }
        }
    }
    // 같은 PTY의 뒤따르는 표식까지 읽어, 아직 도착하지 않은 입력을 빈 결과로 오인하지 않는다.
    let marker = uuid_v4();
    client
        .request(
            "session.input",
            json!({
                "session_id":session, "epoch":attached["epoch"], "view_id":view,
                "input_id":uuid_v4(), "data_b64":b64(marker.as_bytes())
            }),
        )
        .unwrap();
    let deadline = Instant::now() + TIMEOUT;
    loop {
        let bytes = std::fs::read(&capture).unwrap();
        if bytes.ends_with(marker.as_bytes()) {
            assert_eq!(&bytes[..bytes.len() - marker.len()], expected.as_bytes());
            break;
        }
        assert!(Instant::now() < deadline, "{bytes:?}");
        std::thread::sleep(Duration::from_millis(20));
    }
}
