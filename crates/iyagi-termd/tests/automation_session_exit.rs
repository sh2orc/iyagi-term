//! A의 AI 응답을 기다리는 동안 A가 종료돼도 활성 PTY B에 입력하지 않는다.
#![cfg(unix)]
mod common;

use common::{b64, uuid_v4, Client, DaemonProc};
use serde_json::json;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::time::{Duration, Instant};

const TIMEOUT: Duration = Duration::from_secs(15);

#[test]
fn late_reply_after_target_exit_never_reaches_focused_pty() {
    let daemon = DaemonProc::spawn("ai-exit-pty", Some(common::relaxed_admission(json!({}))));
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let a = client
        .request(
            "workload.launch",
            common::launch_request("shell", &["echo"], "1048576"),
        )
        .unwrap();

    // B는 셸 명령을 실행하지 않고 PTY에서 받은 바이트를 그대로 기록한다.
    let capture = daemon.data_dir.join("b-input");
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    launch["argv"] = json!([
        "-c",
        r#"stty raw -echo && exec cat > "$1""#,
        "capture",
        capture
    ]);
    let b = client.request("workload.launch", launch).unwrap();
    assert_ne!(a["session_id"], b["session_id"]);
    let deadline = Instant::now() + TIMEOUT;
    while !capture.exists() {
        assert!(Instant::now() < deadline, "B capture not ready");
        std::thread::sleep(Duration::from_millis(20));
    }
    let view = uuid_v4();
    let attached = client
        .request(
            "session.attach",
            json!({
                "session_id":b["session_id"], "view_id":view, "access":"writer"
            }),
        )
        .unwrap();
    client
        .request("session.focus", json!({"session_id":a["session_id"]}))
        .unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    client
        .request("automation.ai.set", json!({"base_url":url,"model":"local"}))
        .unwrap();
    let created = client
        .request(
            "automation.create",
            json!({"spec":{
                "target":{"kind":"sessions","session_ids":[a["session_id"]]},
                "trigger":{"kind":"every","interval_ms":3_600_000},
                "text":"","writer":{"goal":"Review the build"},"submit":true
            }}),
        )
        .unwrap();
    client
        .request(
            "automation.update",
            json!({
                "rule_id":created["rule"]["rule_id"],"action":"fire_now"
            }),
        )
        .unwrap();

    // 요청 본문이 모두 도착한 뒤에만 포커스를 옮기고 A를 종료한다.
    listener.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + TIMEOUT;
    let mut stream = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(Instant::now() < deadline, "AI request not received");
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => panic!("{e}"),
        }
    };
    stream.set_nonblocking(false).unwrap();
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
    assert!(std::fs::read(&capture).unwrap().is_empty());
    client
        .request("session.focus", json!({"session_id":b["session_id"]}))
        .unwrap();
    client
        .request(
            "workload.cancel",
            json!({
                "request_id":uuid_v4(),"workload_id":a["workload_id"],"force":true
            }),
        )
        .unwrap();
    common::wait_workload_state(&mut client, &a["workload_id"], &["CANCELLED"], TIMEOUT);

    let body = json!({"choices":[{"message":{"role":"assistant","content":"obsolete-A-only"}}]})
        .to_string();
    let reply = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    // 종료된 요청의 소켓을 데몬이 이미 닫았을 수도 있다.
    if let Err(e) = stream.write_all(reply.as_bytes()) {
        assert!(
            matches!(
                e.kind(),
                std::io::ErrorKind::BrokenPipe | std::io::ErrorKind::ConnectionReset
            ),
            "{e}"
        );
    }
    drop(stream);
    let deadline = Instant::now() + TIMEOUT;
    loop {
        let list = client.request("automation.list", json!({})).unwrap();
        let target = &list["rules"][0]["targets"][0];
        if target["in_flight"] != true && target["reason_code"] == "ai-session-ended" {
            assert_eq!(target["session_id"], a["session_id"]);
            assert_eq!(target["fires"], 0);
            break;
        }
        assert!(Instant::now() < deadline, "{list}");
        std::thread::sleep(Duration::from_millis(20));
    }

    // 수신기가 실제로 작동하며 B에 보낸 확인용 입력만 도착했는지 확인한다.
    let marker = b"probe-B";
    client
        .request(
            "session.input",
            json!({
                "session_id":b["session_id"],"view_id":view,"epoch":attached["epoch"],
                "input_id":uuid_v4(),"data_b64":b64(marker)
            }),
        )
        .unwrap();
    let deadline = Instant::now() + TIMEOUT;
    while std::fs::read(&capture).unwrap().len() < marker.len() {
        assert!(Instant::now() < deadline, "B did not receive its probe");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(std::fs::read(capture).unwrap(), marker);
}
