//! A plan longer than the removed 140-character limit must still reach the PTY.
//! Real daemon binary + loopback provider, no API key.
mod common;

use common::{Client, DaemonProc};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::TcpListener;
use std::time::{Duration, Instant};

#[test]
fn a_long_plan_is_typed_into_the_terminal_without_a_revision() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let daemon = DaemonProc::spawn("ai-long-plan", Some(common::relaxed_admission(json!({}))));
    let (mut client, _hello) = Client::control(&daemon.endpoint, &daemon.token);
    let shell = client
        .request(
            "workload.launch",
            common::launch_request("shell", &["echo", "--raw"], "1048576"),
        )
        .unwrap();
    assert_eq!(shell["state"], "RUNNING");
    client
        .request("automation.ai.set", json!({"base_url":url,"model":"local"}))
        .unwrap();

    let rule = client
        .request(
            "automation.create",
            json!({"spec":{
                "target":{"kind":"sessions","session_ids":[shell["session_id"]]},
                "trigger":{"kind":"every","interval_ms":3_600_000},
                "text":"", "submit":true, "full_access":true,
                "writer":{"goal":"Check the build"}
            }}),
        )
        .unwrap();
    let rule_id = rule["rule"]["rule_id"].clone();
    client
        .request(
            "automation.update",
            json!({"rule_id":rule_id,"action":"fire_now"}),
        )
        .unwrap();

    let deadline = Instant::now() + Duration::from_secs(10);
    let stream = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(e) if e.kind() == ErrorKind::WouldBlock && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(e) => panic!("no provider request: {e}"),
        }
    };
    stream.set_nonblocking(false).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut reader = BufReader::new(stream);
    let mut length = None;
    for line in reader.by_ref().lines() {
        let line = line.unwrap();
        if line.is_empty() {
            break;
        }
        if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            length = Some(n.trim().parse::<usize>().unwrap());
        }
    }
    let mut body = vec![0; length.expect("provider request length")];
    reader.read_exact(&mut body).unwrap();
    let request: Value = serde_json::from_slice(&body).unwrap();
    assert!(request["messages"][1]["content"]
        .as_str()
        .unwrap()
        .contains("Check the build"));

    // Far over the removed limit: 260 characters in the instruction itself.
    let long = "가".repeat(260);
    let plan = json!({
        "outcome":"unknown","evidence":"","completed":"","remaining":"",
        "blocker":"","basis":"","task":"check the build","next":long.clone()
    });
    let answer =
        json!({"choices":[{"message":{"role":"assistant","content":plan.to_string()}}]})
            .to_string();
    write!(
        reader.get_mut(),
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
        answer.len()
    )
    .unwrap();

    let fired = loop {
        let event = client
            .wait_event("automation.changed", Duration::from_secs(10))
            .expect("missing automation event");
        match event["change"].as_str() {
            Some("fired") => break event,
            Some("failed") => panic!("a long plan must not fail: {event}"),
            _ => {}
        }
    };
    assert_eq!(fired["rule_id"], rule_id);
    assert_eq!(fired["session_id"], shell["session_id"]);
    assert_eq!(fired["text"], long);
    // Exactly one provider request: the long plan was used as it arrived.
    assert_eq!(listener.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
}
