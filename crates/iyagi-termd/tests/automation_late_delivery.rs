//! 쓰기 확인을 기다리다 시간이 지난 자동 입력(`delivery-unconfirmed`)은 PTY 입력 큐에 남아 있다가
//! 프로그램이 다시 읽기 시작하면 늦게 닿는다. 규칙이 그 시도를 "안 간 것"으로 보고 실패 대기(30초)
//! 뒤 같은 기회에 다시 보내면, 한 번만 보내야 할 글이 터미널에 두 번 들어간다.
//!
//! * `max_fires: 1` 규칙의 글은 첫 쓰기가 늦게 닿았어도 터미널에 한 번만 들어간다.
//! * AI 답을 기다리는 동안 사람이 치면, 그 뒤 도착한 답은 터미널에 들어가지 않고 새로 묻는다.
#![cfg(unix)]

mod common;

use common::{b64, uuid_v4, Client, DaemonProc};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const SETTLE: Duration = Duration::from_secs(30);
/// 실패 뒤 다시 보내기까지의 대기(30초)와 엔진의 틱을 넘겨 지켜보는 시간.
const RESEND_WINDOW: Duration = Duration::from_secs(40);
const BODY: &str = "late-body";

/// 끝나면(실패해도) 신호 파일과 받은 바이트 파일을 치운다.
struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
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

fn journal_has(control: &mut Client, session: &str, needle: &str) -> bool {
    control
        .request(
            "session.search",
            json!({ "query": needle, "session_id": session }),
        )
        .expect("session.search")["matches"]
        .as_array()
        .is_some_and(|matches| !matches.is_empty())
}

fn wait_journal(control: &mut Client, session: &str, needle: &str) {
    let deadline = Instant::now() + SETTLE;
    loop {
        if journal_has(control, session, needle) {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "`{needle}` never reached the journal"
        );
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// 프로그램이 지금까지 읽은 바이트에 규칙의 글이 몇 번 있는가.
fn copies(received: &Path) -> usize {
    std::fs::read(received)
        .map(|bytes| String::from_utf8_lossy(&bytes).matches(BODY).count())
        .unwrap_or(0)
}

#[test]
fn a_one_shot_rule_types_its_text_once_even_when_the_first_write_lands_late() {
    let dir = TempDir(std::env::temp_dir().join(format!("iyagi-late-delivery-{}", uuid_v4())));
    std::fs::create_dir_all(&dir.0).unwrap();
    let go = dir.0.join("go");
    let received = dir.0.join("received");
    let daemon = DaemonProc::spawn(
        "automation-late-delivery",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    // 신호 파일이 생길 때까지 입력을 읽지 않는다(PTY 쓰기가 막힌다). 그 뒤 읽은 바이트를 그대로 파일에 적는다.
    launch["argv"] = json!([
        "-c",
        format!(
            "stty raw -echo; echo READY; while [ ! -e '{}' ]; do sleep 0.1; done; exec cat > '{}'",
            go.display(),
            received.display()
        )
    ]);
    let launched = control.request("workload.launch", launch).unwrap();
    assert_eq!(launched["state"], "RUNNING", "{launched}");
    let session = launched["session_id"].as_str().unwrap().to_string();
    let (view, epoch) = attach_writer(&mut control, &session);
    wait_journal(&mut control, &session, "READY");
    // 조건(10초마다)은 실패 대기가 끝나는 즉시 다시 찬다 — 다시 보낼 기회가 늘 있다.
    let rule = control
        .request(
            "automation.create",
            json!({
                "spec": {
                    "target": { "kind": "sessions", "session_ids": [session] },
                    "trigger": { "kind": "every", "interval_ms": 10_000 },
                    "text": BODY, "submit": false, "max_fires": 1
                }
            }),
        )
        .unwrap()["rule"]
        .clone();

    // PTY 버퍼 크기는 OS마다 다르다. 읽지 않는 프로그램 앞에서 실제로 쓰기가 막힐 때까지 채운다.
    // 막힌 지 2초가 지나면 새 입력은 큐에 들어가지도 못하므로 곧바로 보낸다.
    let filled = (0..16).any(|_| {
        control
            .request(
                "session.input",
                json!({
                    "session_id": session, "epoch": epoch, "view_id": view,
                    "input_id": uuid_v4(), "data_b64": b64(&[b'x'; 4096]),
                }),
            )
            .unwrap()["queued"]
            == true
    });
    assert!(filled, "PTY input did not stall");
    control
        .request(
            "automation.update",
            json!({ "rule_id": rule["rule_id"], "action": "fire_now" }),
        )
        .expect("fire_now");
    let event = wait_change(&mut control, "failed", &["fired", "target_done", "ended"]);
    assert_eq!(event["reason_code"], "delivery-unconfirmed", "{event}");

    // 프로그램이 읽기 시작한다 — 큐에 남아 있던 규칙의 글이 늦게 닿는다.
    std::fs::write(&go, b"").unwrap();
    let deadline = Instant::now() + SETTLE;
    while copies(&received) == 0 {
        assert!(
            Instant::now() < deadline,
            "the queued rule text never reached the program"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
    let landed = Instant::now();
    while landed.elapsed() < RESEND_WINDOW {
        assert_eq!(
            copies(&received),
            1,
            "the one-shot rule typed its text again {:?} after the first write landed late",
            landed.elapsed()
        );
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// 기다리는 동안 사람이 친 뒤에야 도착한 AI 답의 `next`.
const LATE_REPLY: &str = "late-reply-mark";
/// 새로 물은 요청의 답 — 답을 실제로 친다는 대조군.
const FRESH_REPLY: &str = "fresh-reply-mark";

/// 가짜 AI 제공자로 온 요청 하나를 받아 본문까지 읽는다. 답은 아직 쓰지 않는다.
fn accept_provider(listener: &TcpListener, within: Duration) -> Option<BufReader<TcpStream>> {
    let deadline = Instant::now() + within;
    let stream = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(e) if e.kind() == ErrorKind::WouldBlock && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock => return None,
            Err(e) => panic!("provider accept: {e}"),
        }
    };
    stream.set_nonblocking(false).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut reader = BufReader::new(stream);
    let mut length = None;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            length = Some(n.trim().parse::<usize>().unwrap());
        }
    }
    let mut body = vec![0; length.expect("provider request length")];
    reader.read_exact(&mut body).unwrap();
    Some(reader)
}

/// 다음 지시가 `next`인 계획으로 답한다.
fn answer_plan(reader: &mut BufReader<TcpStream>, next: &str) {
    let plan = json!({
        "outcome":"unknown","evidence":"","completed":"","remaining":"",
        "blocker":"","basis":"","task":"check the build","next":next
    });
    let answer = json!({"choices":[{"message":{"role":"assistant","content":plan.to_string()}}]})
        .to_string();
    write!(
        reader.get_mut(),
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
        answer.len()
    )
    .unwrap();
}

#[test]
fn a_reply_that_arrives_after_the_person_typed_is_never_typed_and_is_asked_again() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let daemon = DaemonProc::spawn(
        "automation-late-reply-input",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    // 반향을 켜 둔다(macOS의 `stty raw`는 반향도 끈다) — PTY에 닿은 글자는 사람이 친 것도,
    // 규칙이 친 것도 모두 저널에 남는다.
    launch["argv"] = json!(["-c", "stty raw echo; echo READY; exec cat > /dev/null"]);
    let launched = control.request("workload.launch", launch).unwrap();
    assert_eq!(launched["state"], "RUNNING", "{launched}");
    let session = launched["session_id"].as_str().unwrap().to_string();
    let (view, epoch) = attach_writer(&mut control, &session);
    wait_journal(&mut control, &session, "READY");
    control
        .request("automation.ai.set", json!({"base_url":url,"model":"local"}))
        .unwrap();
    let rule = control
        .request(
            "automation.create",
            json!({"spec":{
                "target":{"kind":"sessions","session_ids":[session]},
                "trigger":{"kind":"every","interval_ms":3_600_000},
                "text":"", "submit":true, "full_access":true,
                "writer":{"goal":"Check the build"}
            }}),
        )
        .unwrap()["rule"]
        .clone();
    control
        .request(
            "automation.update",
            json!({"rule_id":rule["rule_id"],"action":"fire_now"}),
        )
        .expect("fire_now");

    // 답을 붙잡아 둔 채 사람이 한 줄을 친다(Enter까지 — 치다 만 줄이 재요청을 막지 않게).
    let mut late = accept_provider(&listener, SETTLE).expect("no provider request");
    control
        .request(
            "session.input",
            json!({
                "session_id": session, "epoch": epoch, "view_id": view,
                "input_id": uuid_v4(), "data_b64": b64(b"person-typed\r"),
            }),
        )
        .expect("session.input");
    wait_journal(&mut control, &session, "person-typed");
    answer_plan(&mut late, LATE_REPLY);

    // 그 답으로는 보내지 않고 같은 대상의 최신 화면으로 다시 묻는다.
    let deadline = Instant::now() + SETTLE;
    let mut fresh = loop {
        if let Some(event) = control.wait_event("automation.changed", Duration::from_millis(100)) {
            assert_ne!(
                event["change"], "fired",
                "the reply that arrived after the person typed was sent: {event}"
            );
        }
        if let Some(request) = accept_provider(&listener, Duration::from_millis(100)) {
            break request;
        }
        assert!(
            Instant::now() < deadline,
            "the writer never asked again after dropping the late reply"
        );
    };
    assert!(
        !journal_has(&mut control, &session, LATE_REPLY),
        "the late reply reached the terminal"
    );

    // 대조군: 새 요청의 답은 실제로 터미널에 들어간다. 늦은 답은 끝까지 들어가지 않는다.
    answer_plan(&mut fresh, FRESH_REPLY);
    wait_journal(&mut control, &session, FRESH_REPLY);
    assert!(
        !journal_has(&mut control, &session, LATE_REPLY),
        "the late reply reached the terminal after the fresh one"
    );
}
