//! A plan longer than the removed 140-character limit must still reach the PTY.
//! Real daemon binary + loopback provider, no API key.
mod common;

use common::{Client, DaemonProc};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::TcpListener;
use std::time::{Duration, Instant};

/// Both ends of the instruction. The journal search is a substring match, so
/// the tail is what proves the whole text arrived and nothing was cut.
const HEAD: &str = "LONGPLAN-HEAD";
const TAIL: &str = "LONGPLAN-TAIL-END";

/// 가짜 AI CLI: 괄호 붙여넣기를 켜고(`?2004h`) 준비 표시를 찍은 뒤 읽은 것을 그대로 되돌린다.
/// `cat -v`가 표식을 `^[[200~`·`^[[201~`로 보여 주므로 저널에서 찾을 수 있다. 바깥
/// `sh -c '…'`에 그대로 들어가므로 작은따옴표를 쓰지 않는다.
// These drive the two `#[cfg(unix)]` paste tests only; ungated they are
// dead code on Windows (`clippy -D warnings` over --all-targets).
#[cfg(unix)]
const PASTE_CLI: &str = "printf \"\\033[?2004hREADY\"; cat -v";

/// 가짜 AI CLI: 붙여넣기를 켜고 첫 덩어리(4 KiB)만 읽어 보여 준 뒤 읽기를 멈춘다 — 그래서
/// 다음 청크는 "CLI가 입력을 받지 않는다"는 가드에 걸린다. 3초 뒤 다시 읽어, 규칙이 붙여넣기를
/// 닫았는지 저널에 남긴다. `exec`로 바꾸지 않는다 — 에이전트 감시가 보는 프로세스 이름이
/// `claude`여야 한다.
#[cfg(unix)]
const STALL_CLI: &str = "printf \"\\033[?2004hREADY\"; head -c 4096 | cat -v; sleep 3; cat -v";

/// 가짜 AI CLI: 첫 줄을 읽고 0.3초 쉰 뒤 나머지를 읽으며, 받은 줄마다 길이를 찍는다 — 바쁘지만
/// 멈추지는 않은 CLI다. 셸이 직접 읽는다: 읽는 프로세스가 바뀌면 규칙이 다른 까닭으로 멈춘다.
#[cfg(target_os = "linux")]
const SLOW_CLI: &str = "printf \"\\033[?2004hREADY\"; nap=0.3; while IFS= read -r line; do echo \"LEN-${#line}.\"; [ $nap = 0 ] || sleep $nap </dev/null; nap=0; done";

/// One AI-written fire against a live echo shell: the loopback provider answers
/// with a plan whose `next` is `instruction`, and the daemon must type it.
struct Fired {
    // Held so the daemon outlives the assertions below.
    _daemon: DaemonProc,
    client: Client,
    session: Value,
    rule_id: Value,
    event: Value,
}

fn fire_plan(tag: &str, instruction: &str) -> Fired {
    fire_plan_with(tag, instruction, None)
}

/// The `cli` shell arm only runs from `#[cfg(unix)]` tests, but the helper
/// body compiles on every target — keep the unix-only symlink out of it.
/// (windows-check clippy --all-targets failed on this line before.)
#[cfg(unix)]
fn fake_claude_at(path: &std::path::Path) {
    std::os::unix::fs::symlink("/bin/sh", path).unwrap();
}

#[cfg(not(unix))]
fn fake_claude_at(path: &std::path::Path) {
    std::fs::write(path, b"").unwrap();
}

/// One AI-written fire: the loopback provider answers with a plan whose `next` is
/// `instruction`, and the daemon must type it. Without `cli` the terminal is a live
/// echo shell; with it, a fake AI CLI that turns bracketed paste on.
fn fire_plan_with(tag: &str, instruction: &str, cli: Option<&str>) -> Fired {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let daemon = DaemonProc::spawn(tag, Some(common::relaxed_admission(json!({}))));
    let (mut client, _hello) = Client::control(&daemon.endpoint, &daemon.token);
    let shell = match cli {
        None => client
            .request(
                "workload.launch",
                common::launch_request("shell", &["echo", "--raw"], "1048576"),
            )
            .unwrap(),
        Some(script) => {
            // 가짜 `claude` — 에이전트 감시가 이 CLI를 알아봐야 `cli_reads_input`이 그 CLI를 본다.
            let dir =
                std::env::temp_dir().join(format!("iyagi-paste-claude-{}", common::uuid_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let claude = dir.join("claude");
            fake_claude_at(&claude);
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
            let launched = client.request("workload.launch", launch).unwrap();
            let deadline = Instant::now() + Duration::from_secs(20);
            loop {
                if common::snapshot_workload(&mut client, &launched["workload_id"])
                    .and_then(|workload| workload["agent"]["pid"].as_u64())
                    .is_some()
                {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "the fake claude was never detected"
                );
                std::thread::sleep(Duration::from_millis(50));
            }
            // CLI는 이미 실행됐다 — 링크는 더 필요 없다.
            let _ = std::fs::remove_dir_all(&dir);
            launched
        }
    };
    assert_eq!(shell["state"], "RUNNING");
    if cli.is_some() {
        // 괄호 붙여넣기를 켠 출력이 데몬에 닿은 뒤에 쏜다.
        wait_journal(&mut client, &shell["session_id"], "READY");
    }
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

    let plan = json!({
        "outcome":"unknown","evidence":"","completed":"","remaining":"",
        "blocker":"","basis":"","task":"check the build","next":instruction
    });
    let answer = json!({"choices":[{"message":{"role":"assistant","content":plan.to_string()}}]})
        .to_string();
    write!(
        reader.get_mut(),
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
        answer.len()
    )
    .unwrap();

    let event = loop {
        let event = client
            .wait_event("automation.changed", Duration::from_secs(10))
            .expect("missing automation event");
        if let Some("fired" | "failed") = event["change"].as_str() {
            break event;
        }
    };
    // Exactly one provider request: the plan was used as it arrived.
    assert_eq!(listener.accept().unwrap_err().kind(), ErrorKind::WouldBlock);

    Fired {
        _daemon: daemon,
        client,
        session: shell["session_id"].clone(),
        rule_id,
        event,
    }
}

/// The terminal's own journal contains `query` (bounded substring search).
fn journal_has(client: &mut Client, session: &Value, query: &str) -> bool {
    client
        .request(
            "session.search",
            json!({"session_id":session,"query":query}),
        )
        .expect("session.search")["matches"]
        .as_array()
        .is_some_and(|matches| !matches.is_empty())
}

fn wait_journal(client: &mut Client, session: &Value, query: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !journal_has(client, session, query) {
        assert!(
            Instant::now() < deadline,
            "the terminal never received {query:?}"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn fires(client: &mut Client, rule_id: &Value) -> u64 {
    let list = client.request("automation.list", json!({})).unwrap();
    list["rules"]
        .as_array()
        .expect("rules")
        .iter()
        .find(|rule| rule["rule_id"] == *rule_id)
        .and_then(|rule| rule["targets"].as_array())
        .and_then(|targets| targets.first())
        .and_then(|target| target["fires"].as_u64())
        .expect("the rule's target")
}

#[test]
fn a_long_plan_is_typed_into_the_terminal_without_a_revision() {
    // Far over the removed limit: 260 characters in the instruction itself.
    let long = format!("{HEAD} {} {TAIL}", "가".repeat(260));
    let mut fired = fire_plan("ai-long-plan", &long);
    assert_eq!(fired.event["change"], "fired", "{}", fired.event);
    assert_eq!(fired.event["rule_id"], fired.rule_id);
    assert_eq!(fired.event["session_id"], fired.session);
    assert_eq!(fired.event["text"], long);
    // The whole instruction reached the terminal, not just the event.
    wait_journal(&mut fired.client, &fired.session, HEAD);
    wait_journal(&mut fired.client, &fired.session, TAIL);
    assert_eq!(fires(&mut fired.client, &fired.rule_id), 1);
}

#[test]
fn a_plan_next_longer_than_one_input_chunk_reaches_the_terminal_in_full() {
    // 6,000 bytes: the input queue takes 4 KiB per write, so this only arrives
    // when the body is split — and the tail proves nothing was cut.
    let long = format!("{HEAD} {} {TAIL}", "가".repeat(2_000));
    assert!(long.len() > 4_096, "longer than one input chunk");
    let mut fired = fire_plan("ai-long-plan-chunked", &long);
    assert_eq!(fired.event["change"], "fired", "{}", fired.event);
    let shown = fired.event["text"]
        .as_str()
        .expect("the fired text")
        .to_owned();
    assert!(shown.starts_with(HEAD), "{shown}");
    // The event carries a clipped copy for display; the terminal gets all of it.
    assert!(shown.ends_with('…'), "the event text is clipped: {shown}");
    wait_journal(&mut fired.client, &fired.session, HEAD);
    wait_journal(&mut fired.client, &fired.session, TAIL);
    assert_eq!(fires(&mut fired.client, &fired.rule_id), 1);
}

/// 여러 줄짜리 장문 지시는 괄호 붙여넣기 하나로 들어간다 — 나눠 써도 시작·종료 표식이 각각
/// 닿고, 본문은 전부 닿는다.
#[cfg(unix)]
#[test]
fn a_long_multiline_plan_is_typed_as_one_bracketed_paste() {
    let long = format!("{HEAD}\n{}\n{TAIL}", "x".repeat(12_000));
    assert!(long.len() > 4_096 * 2, "several input chunks");
    let mut fired = fire_plan_with("ai-long-plan-paste", &long, Some(PASTE_CLI));
    assert_eq!(fired.event["change"], "fired", "{}", fired.event);
    wait_journal(&mut fired.client, &fired.session, HEAD);
    wait_journal(&mut fired.client, &fired.session, TAIL);
    // `cat -v`가 표식을 `^[[200~`·`^[[201~`로 보여 준다.
    wait_journal(&mut fired.client, &fired.session, "^[[200~");
    wait_journal(&mut fired.client, &fired.session, "^[[201~");
    assert_eq!(fires(&mut fired.client, &fired.rule_id), 1);
}

/// CLI가 앞 청크를 아직 읽는 중이면 규칙은 읽기를 기다렸다가 이어 쓴다 — 글을 반쯤 남기고 멈추지
/// 않고, 같은 글자를 두 번 쓰지도 않는다. Linux의 PTY는 읽기 전에 쓰기를 끝내 늘 이 틈이 생긴다
/// (macOS에서는 이 CLI가 쉬려고 띄우는 `sleep`이 AI 입력의 소유권 확인에 걸린다. 막힌 쓰기는
/// `terminal_link`의 긴 답 시험이 본다).
#[cfg(target_os = "linux")]
#[test]
fn a_long_paste_continues_after_a_busy_cli_catches_up() {
    let long = format!("{HEAD}\n{}\n{TAIL}", "x".repeat(12_000));
    let mut fired = fire_plan_with("ai-long-plan-busy-cli", &long, Some(SLOW_CLI));
    assert_eq!(fired.event["change"], "fired", "{}", fired.event);
    // 가운데 줄은 정확히 12,000자, 마지막 줄은 TAIL과 붙여넣기 종료 표식(6바이트)이다.
    wait_journal(&mut fired.client, &fired.session, "LEN-12000.");
    let last = format!("LEN-{}.", TAIL.len() + 6);
    wait_journal(&mut fired.client, &fired.session, &last);
    assert_eq!(fires(&mut fired.client, &fired.rule_id), 1);
}

/// 나눠 쓰다가 둘째 청크에서 막히면 규칙은 남은 글자를 다시 보내지 않고 멈춘다 — 대신 자기가
/// 연 괄호 붙여넣기를 닫는다. 종료 표식이 없으면 앱이 붙여넣기 모드에 갇혀 사람의 다음
/// 입력까지 삼키고 Ctrl-U로도 지워지지 않는다.
#[cfg(unix)]
#[test]
fn a_paste_left_open_by_a_failed_chunk_is_closed_before_the_rule_gives_up() {
    let long = format!("{HEAD}\n{}\n{TAIL}", "x".repeat(12_000));
    let mut fired = fire_plan_with("ai-long-plan-paste-open", &long, Some(STALL_CLI));
    assert_eq!(fired.event["change"], "failed", "{}", fired.event);
    assert_eq!(fired.event["reason_code"], "left-unsent", "{}", fired.event);
    // 붙여넣기는 열렸다(첫 덩어리가 CLI에 닿았다) — 그리고 규칙이 닫았다.
    wait_journal(&mut fired.client, &fired.session, "^[[200~");
    wait_journal(&mut fired.client, &fired.session, "^[[201~");
    // 남은 글자는 다시 보내지 않는다 — 끝까지 닿지 않는다.
    assert!(
        !journal_has(&mut fired.client, &fired.session, TAIL),
        "the rule typed the rest after it stopped"
    );
    assert_eq!(fires(&mut fired.client, &fired.rule_id), 0);
}
