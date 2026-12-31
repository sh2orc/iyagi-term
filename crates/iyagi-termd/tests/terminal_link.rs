//! 터미널 연결(`terminal.link`)을 진짜 데몬에서: 가짜 `claude` 둘이 실제 CLI처럼 레지스트리에 상태를,
//! 대화 기록에 답을 남기고, 붙여넣은 글을 파일로 남긴다.
#![cfg(unix)]

mod common;

use common::{b64, uuid_v4, Client, DaemonProc};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use term_contracts::session::limits::INPUT_CHUNK_BYTES;

const SETTLE: Duration = Duration::from_secs(45);

/// 붙여넣기 하나를 받을 때마다 `got-<이름>-<번호>`에 적고 일한 뒤 `<이름> reply <번호>`라고 답한다.
/// 작업 중이라는 표시는 실제 CLI처럼 조금(1초) 늦게 올린다 — 그동안 막는 것은 쿨다운뿐이다.
/// 제출되지 않은 글까지 읽은 줄은 모두 `raw-<이름>`에 쌓는다. `nap` 파일이 있으면 첫 줄만 읽고 그 안의
/// 초만큼 입력을 읽지 않는다.
const FAKE_CLAUDE: &str = r#"#!/bin/sh
stty -icanon -echo
home="$CLAUDE_CONFIG_DIR"; log="$home/projects/fixture/$FAKE_ID.jsonl"; n=0; text=
mkdir -p "$home/sessions" "$home/projects/fixture"
status() {
  printf '{"pid":%s,"sessionId":"%s","cwd":"/","status":"%s","kind":"interactive","entrypoint":"cli"}' \
    "$$" "$FAKE_ID" "$1" > "$home/$$.tmp" && mv "$home/$$.tmp" "$home/sessions/$$.json"
}
say() {
  printf '{"type":"user","message":{"content":"go"}}\n' >> "$log"
  printf '{"type":"assistant","timestamp":"%s","message":{"content":[{"type":"text","text":"%s"}]}}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$log"
}
say '!first answer\nof '"$FAKE_NAME"
status idle
printf '\033[?2004hREADY'
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$home/raw-$FAKE_NAME"
  [ -z "$text" ] && [ -f "$home/nap" ] && { sleep "$(cat "$home/nap")"; rm "$home/nap"; }
  text="$text$line
"
  case "$line" in *201~*)
    n=$((n+1)); printf %s "$text" > "$home/$$.tmp"; mv "$home/$$.tmp" "$home/got-$FAKE_NAME-$n"; text=
    sleep 1; status busy; sleep 2.5; say "$FAKE_NAME reply $n"; status idle ;;
  esac
done
"#;

struct Pair {
    control: Client,
    home: PathBuf,
    a: Value,
    b: Value,
    _daemon: DaemonProc,
    _dirs: [tempfile::TempDir; 2],
}

fn spawn_pair(tag: &str) -> Pair {
    use std::os::unix::fs::PermissionsExt;
    let (root, home_dir) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let dir = root.path().join("node_modules/@anthropic-ai/claude-code");
    std::fs::create_dir_all(&dir).unwrap();
    let program = dir.join("claude");
    std::fs::write(&program, FAKE_CLAUDE).unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    let home = home_dir.path().to_path_buf();
    let home_text = home.to_string_lossy().into_owned();
    let daemon = DaemonProc::spawn_with_env(
        tempfile::tempdir().unwrap().keep(),
        tag,
        Some(common::relaxed_admission(json!({}))),
        &[("CLAUDE_CONFIG_DIR", home_text.as_str())],
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut launch = |name: &str, id: &str| {
        let mut request = common::launch_request("shell", &[], "1048576");
        request["program"] = json!(program);
        request["argv"] = json!([]);
        request["env_overrides"] =
            json!({ "CLAUDE_CONFIG_DIR": home_text, "FAKE_NAME": name, "FAKE_ID": id });
        let launched = control.request("workload.launch", request).unwrap();
        let deadline = Instant::now() + SETTLE;
        while common::snapshot_workload(&mut control, &launched["workload_id"])
            .is_none_or(|w| w["agent"]["session_status"] != "idle")
        {
            assert!(Instant::now() < deadline, "the fake claude was never seen");
            std::thread::sleep(Duration::from_millis(100));
        }
        launched["session_id"].clone()
    };
    let a = launch("a", "7db2598e-c360-48fe-a2d5-0240993c9f7a");
    let b = launch("b", "8db2598e-c360-48fe-a2d5-0240993c9f7b");
    Pair {
        control,
        home,
        a,
        b,
        _daemon: daemon,
        _dirs: [root, home_dir],
    }
}

fn spec(source: &Value, target: &Value, mode: &str, max_sends: u32) -> Value {
    json!({
        "source": source, "target": target, "mode": mode, "note": "", "max_sends": max_sends,
        "submit": true, "language": "en"
    })
}

fn call(control: &mut Client, request: Value) -> Vec<Value> {
    control.request("terminal.link", request).unwrap()["links"]
        .as_array()
        .unwrap()
        .clone()
}

/// `at`번째 연결이 `done`일 때까지 기다린다.
fn wait_link(control: &mut Client, at: usize, done: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + SETTLE;
    loop {
        let links = call(control, json!({ "action": "list" }));
        if done(&links[at]) {
            return links[at].clone();
        }
        assert!(Instant::now() < deadline, "{links:#?}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn got(home: &Path, name: &str) -> Vec<String> {
    (1..)
        .map_while(|n| std::fs::read_to_string(home.join(format!("got-{name}-{n}"))).ok())
        .collect()
}

fn wait_got(home: &Path, name: &str, count: usize) -> Vec<String> {
    let deadline = Instant::now() + SETTLE;
    loop {
        let all = got(home, name);
        if all.len() >= count {
            return all;
        }
        assert!(Instant::now() < deadline, "{all:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn two_linked_terminals_pass_each_turn_once_until_the_send_limit() {
    let mut pair = spawn_pair("terminal-link-raw");
    let (a, b) = (pair.a.clone(), pair.b.clone());
    call(
        &mut pair.control,
        json!({ "action": "create", "spec": spec(&a, &b, "raw", 2), "send_last": true }),
    );
    call(
        &mut pair.control,
        json!({ "action": "create", "spec": spec(&b, &a, "raw", 1), "send_last": false }),
    );
    let again = pair
        .control
        .request(
            "terminal.link",
            json!({ "action": "create", "spec": spec(&a, &b, "raw", 2), "send_last": false }),
        )
        .expect_err("the same pair cannot be linked twice");
    assert_eq!(again["details"]["reason_code"], "link-exists", "{again}");

    let first = wait_link(&mut pair.control, 0, |link| link["status"] == "ended");
    assert_eq!(
        (first["sent"].as_u64(), first["reason"].as_str()),
        (Some(2), Some("max-fires"))
    );
    let back = wait_link(&mut pair.control, 1, |link| link["status"] == "ended");
    assert_eq!(back["sent"], 1, "{back}");
    // b가 두 번째 글에 답해도 a로 돌아가는 연결은 이미 끝났다.
    std::thread::sleep(Duration::from_secs(5));
    let (to_a, to_b) = (got(&pair.home, "a"), got(&pair.home, "b"));
    assert_eq!((to_a.len(), to_b.len()), (1, 2), "{to_a:?} {to_b:?}");
    let head = "Output from another terminal (Claude Code).\n\n";
    // 여러 줄이 한 번의 붙여넣기로 닿고, `!`로 시작하는 답은 머리말 뒤에 있다.
    assert!(
        to_b[0].contains(&format!("200~{head}!first answer\nof a\u{1b}[201~")),
        "{to_b:?}"
    );
    assert!(to_a[0].contains(&format!("{head}b reply 1")), "{to_a:?}");
    assert!(to_b[1].contains(&format!("{head}a reply 1")), "{to_b:?}");
}

#[test]
fn a_busy_target_gets_the_held_answer_once_and_a_closed_one_ends_the_link() {
    let mut pair = spawn_pair("terminal-link-held");
    let (a, b) = (pair.a.clone(), pair.b.clone());
    let link = call(
        &mut pair.control,
        json!({ "action": "create", "spec": spec(&a, &b, "raw", 5), "send_last": true }),
    )[0]["link_id"]
        .clone();
    wait_link(&mut pair.control, 0, |link| link["sent"] == 1);
    let deadline = Instant::now() + SETTLE;
    while got(&pair.home, "b").is_empty() {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(50));
    }
    // b는 이제 3.5초 동안 일한다. 그동안 거듭 눌러도 한 번만 간다.
    let send = json!({ "action": "send", "link_id": link });
    call(&mut pair.control, send.clone());
    let held = wait_link(&mut pair.control, 0, |link| link["status"] == "holding");
    // 데몬이 b의 상태를 다시 읽기 전이면 방금 보냈다는 이유로, 읽은 뒤면 작업 중이라 기다린다.
    assert!(
        ["cooldown", "agent-busy"].contains(&held["reason"].as_str().unwrap()),
        "{held}"
    );
    call(&mut pair.control, send);
    wait_link(&mut pair.control, 0, |link| link["sent"] == 2);
    std::thread::sleep(Duration::from_secs(5));
    let links = call(&mut pair.control, json!({ "action": "list" }));
    // 다시 보내려고 준비하거나 기다리지도 않는다.
    assert_eq!(links[0]["status"], "waiting", "{links:?}");
    assert_eq!(links[0]["sent"], 2, "{links:?}");
    assert_eq!(got(&pair.home, "b").len(), 2);

    let registry = std::fs::read_dir(pair.home.join("sessions"))
        .unwrap()
        .flatten()
        .map(|entry| std::fs::read_to_string(entry.path()).unwrap())
        .find(|text| text.contains("8db2598e"))
        .unwrap();
    let pid = serde_json::from_str::<Value>(&registry).unwrap()["pid"].clone();
    std::process::Command::new("kill")
        .args(["-9", &pid.to_string()])
        .status()
        .unwrap();
    let ended = wait_link(&mut pair.control, 0, |link| link["status"] == "ended");
    assert_eq!(ended["reason"], "session-exited", "{ended}");
    let refused = pair
        .control
        .request(
            "terminal.link",
            json!({ "action": "resume", "link_id": link }),
        )
        .expect_err("the terminal is gone");
    assert_eq!(
        refused["details"]["reason_code"], "session-gone",
        "{refused}"
    );
}

#[test]
fn an_answer_behind_cli_commands_is_sent_on_request_but_never_again_by_itself() {
    let mut pair = spawn_pair("terminal-link-command");
    let (a, b) = (pair.a.clone(), pair.b.clone());
    let link = call(
        &mut pair.control,
        json!({ "action": "create", "spec": spec(&a, &b, "raw", 5), "send_last": false }),
    )[0]["link_id"]
        .clone();
    // a에서 `/compact`를 친 것처럼: 잠깐 작업 중이 됐다가 답 없이 명령 기록만 남기고 끝난다.
    let id = "7db2598e-c360-48fe-a2d5-0240993c9f7a";
    let registry = std::fs::read_dir(pair.home.join("sessions"))
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .find(|path| std::fs::read_to_string(path).unwrap().contains(id))
        .unwrap();
    let idle = std::fs::read_to_string(&registry).unwrap();
    std::fs::write(&registry, idle.replace("idle", "busy")).unwrap();
    std::thread::sleep(Duration::from_millis(2_500));
    let mut log = std::fs::OpenOptions::new()
        .append(true)
        .open(pair.home.join(format!("projects/fixture/{id}.jsonl")))
        .unwrap();
    for text in [
        "<command-name>/compact</command-name>",
        "<local-command-stdout>Compacted</local-command-stdout>",
    ] {
        let row = json!({ "type": "user", "message": { "content": text } });
        writeln!(log, "{row}").unwrap();
    }
    std::fs::write(&registry, idle).unwrap();
    wait_link(&mut pair.control, 0, |link| link["reason"] == "no-answer");
    assert!(got(&pair.home, "b").is_empty());

    call(
        &mut pair.control,
        json!({ "action": "send", "link_id": link }),
    );
    wait_link(&mut pair.control, 0, |link| link["sent"] == 1);
    let deadline = Instant::now() + SETTLE;
    while got(&pair.home, "b").is_empty() {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(50));
    }
    let to_b = got(&pair.home, "b");
    assert!(to_b[0].contains("!first answer\nof a"), "{to_b:?}");
}

/// a의 마지막 답을 400줄로 바꾸고, 그 답을 넘길 때 b가 받을 글(붙여넣기 종료 표식 앞까지)을 돌려준다.
fn give_long_answer(home: &Path) -> String {
    let lines = (1..=400)
        .map(|n| format!("line {n:03} of the long answer"))
        .collect::<Vec<_>>();
    let log = home.join("projects/fixture/7db2598e-c360-48fe-a2d5-0240993c9f7a.jsonl");
    let first = std::fs::read_to_string(&log).unwrap();
    let answer = first.replace("!first answer\\nof a", &lines.join("\\n"));
    assert_ne!(first, answer);
    std::fs::write(&log, answer).unwrap();
    format!(
        "\u{1b}[200~Output from another terminal (Claude Code).\n\n{}",
        lines.join("\n")
    )
}

/// macOS의 PTY는 읽지 않은 입력을 1 KiB쯤만 받아, CLI가 쉬면 긴 글의 쓰기가 도중에 막힌다. `short`초
/// 쉬면 전부 한 번에 닿고, 본문 예산(5초)보다 긴 `long`초를 쉬면 Enter 없이 멈춘다.
fn a_long_answer_meets_a_target_that_stops_reading(tag: &str, short: &str, long: &str) {
    let mut pair = spawn_pair(tag);
    let (a, b) = (pair.a.clone(), pair.b.clone());
    let typed = give_long_answer(&pair.home);
    let whole = format!("{typed}\u{1b}[201~\n");

    let nap = pair.home.join("nap");
    std::fs::write(&nap, short).unwrap();
    let link = call(
        &mut pair.control,
        json!({ "action": "create", "spec": spec(&a, &b, "raw", 5), "send_last": true }),
    )[0]["link_id"]
        .clone();
    let sent = wait_link(&mut pair.control, 0, |link| {
        link["sent"] == 1 || link["status"] == "paused"
    });
    assert_eq!(sent["sent"], 1, "{sent}");
    assert!(!nap.exists(), "the target never stopped reading");
    wait_got(&pair.home, "b", 1);

    // 방금 제출한 CLI에는 잇달아 치지 않는다 — 쿨다운은 글이 늦게 닿았어도 Enter부터 센다.
    let send = json!({ "action": "send", "link_id": link });
    call(&mut pair.control, send.clone());
    let held = wait_link(&mut pair.control, 0, |link| {
        link["status"] == "holding" || link["status"] == "paused" || link["sent"] == 2
    });
    assert!(
        held["status"] == "holding"
            && ["cooldown", "agent-busy"].contains(&held["reason"].as_str().unwrap()),
        "{held}"
    );
    let to_b = wait_got(&pair.home, "b", 2);
    assert!(to_b == [whole.as_str(), whole.as_str()], "{to_b:?}");

    // 답을 마친 CLI는 바로 읽는다 — 이제 막는 것은 `long`초의 멈춤뿐이다.
    let replies = pair
        .home
        .join("projects/fixture/8db2598e-c360-48fe-a2d5-0240993c9f7b.jsonl");
    let deadline = Instant::now() + SETTLE;
    while !std::fs::read_to_string(&replies)
        .unwrap()
        .contains("b reply 2")
    {
        assert!(Instant::now() < deadline, "b never answered");
        std::thread::sleep(Duration::from_millis(50));
    }
    std::fs::write(&nap, long).unwrap();
    let began = Instant::now();
    call(&mut pair.control, send);
    let paused = wait_link(&mut pair.control, 0, |link| link["status"] == "paused");
    // Linux의 PTY는 첫 조각을 다 받아 두므로 다음 조각 앞에서 멈춘다.
    assert!(
        paused["reason"] == "delivery-unconfirmed"
            || (!cfg!(target_os = "macos") && paused["reason"] == "left-unsent"),
        "{paused}"
    );
    assert!(
        began.elapsed() >= Duration::from_secs(5),
        "it stopped before the budget ran out: {paused}"
    );
    while nap.exists() {
        std::thread::sleep(Duration::from_millis(100));
    }
    // 다시 읽기 시작한 뒤에도 제출하거나 다시 보내지 않는다.
    std::thread::sleep(Duration::from_secs(3));
    let links = call(&mut pair.control, json!({ "action": "list" }));
    assert_eq!(
        (&links[0]["status"], &links[0]["sent"]),
        (&json!("paused"), &json!(2)),
        "{links:?}"
    );
    assert_eq!(got(&pair.home, "b").len(), 2, "nothing was submitted");

    // 사람의 Enter는 입력의 맨 뒤에 놓인다 — 그 앞에 닿은 것이 모두 드러난다.
    let view = uuid_v4();
    let attach = json!({ "session_id": b, "view_id": view, "access": "writer" });
    let epoch = pair.control.request("session.attach", attach).unwrap()["epoch"].clone();
    let enter = json!({
        "session_id": b, "view_id": view, "epoch": epoch, "input_id": uuid_v4(), "data_b64": b64(b"\r"),
    });
    pair.control.request("session.input", enter).unwrap();
    wait_got(&pair.home, "b", 3);
    let raw = std::fs::read_to_string(pair.home.join("raw-b")).unwrap();
    let part = &typed[..INPUT_CHUNK_BYTES];
    assert!(
        raw == format!("{whole}{whole}{part}\u{1b}[201~\n"),
        "{raw:?}"
    );
}

#[test]
fn a_long_answer_waits_for_a_busy_target_and_stops_unsubmitted_when_it_stays_busy() {
    a_long_answer_meets_a_target_that_stops_reading("terminal-link-long", "1.5", "8");
}

/// 본문 예산(5초)의 바로 앞뒤.
#[test]
fn a_long_answer_survives_a_four_second_pause_but_not_a_six_second_one() {
    a_long_answer_meets_a_target_that_stops_reading("terminal-link-limit", "4", "6");
}

/// 글이 쿨다운(3초)보다 오래 걸려 닿아도, Enter를 치기 전에 다른 규칙이 그 줄에 끼어들지 않는다.
#[test]
fn a_rule_waits_until_a_slow_answer_is_submitted() {
    let mut pair = spawn_pair("terminal-link-rule");
    let (a, b) = (pair.a.clone(), pair.b.clone());
    let typed = give_long_answer(&pair.home);
    let rule = json!({ "spec": {
        "target": { "kind": "sessions", "session_ids": [b] },
        "trigger": { "kind": "every", "interval_ms": 3_600_000 },
        "text": "from the rule", "submit": true
    } });
    let rule = pair.control.request("automation.create", rule).unwrap()["rule"]["rule_id"].clone();
    let nap = pair.home.join("nap");
    std::fs::write(&nap, "4").unwrap();
    call(
        &mut pair.control,
        json!({ "action": "create", "spec": spec(&a, &b, "raw", 5), "send_last": true }),
    );
    // b가 다시 읽었지만, 연결은 글이 화면에 나타나기를 기다리느라 아직 Enter를 치지 않았다.
    let deadline = Instant::now() + SETTLE;
    while nap.exists() {
        assert!(Instant::now() < deadline, "b never read the answer");
        std::thread::sleep(Duration::from_millis(50));
    }
    let fire = json!({ "rule_id": rule, "action": "fire_now" });
    pair.control.request("automation.update", fire).unwrap();
    let raw = loop {
        let raw = std::fs::read_to_string(pair.home.join("raw-b")).unwrap_or_default();
        if raw.contains("from the rule\n") {
            break raw;
        }
        assert!(Instant::now() < deadline, "the rule never typed: {raw:?}");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(
        raw == format!("{typed}\u{1b}[201~\nfrom the rule\n"),
        "{raw:?}"
    );
    let links = call(&mut pair.control, json!({ "action": "list" }));
    assert_eq!(
        (&links[0]["status"], &links[0]["sent"]),
        (&json!("waiting"), &json!(1)),
        "{links:?}"
    );
}

/// 요청 본문을 남기고 `replies`를 차례로 답하는 OpenAI 호환 서버.
fn fake_ai(replies: Vec<Value>) -> (String, std::sync::mpsc::Receiver<Value>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let (seen, requests) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for reply in replies {
            let mut reader = BufReader::new(listener.accept().unwrap().0);
            let (mut line, mut length) = (String::new(), 0);
            while reader.read_line(&mut line).unwrap() > 2 {
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                line.clear();
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let _ = seen.send(serde_json::from_slice(&body).unwrap());
            let answer =
                json!({ "choices": [{ "message": { "content": reply.to_string() } }] }).to_string();
            let _ = write!(
                reader.get_mut(),
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                answer.len()
            );
        }
    });
    (url, requests)
}

#[test]
fn the_chosen_llm_writes_the_next_instruction_until_nothing_is_left() {
    let (url, requests) = fake_ai(vec![
        json!({ "summary": "First step is done.", "next": "Run the tests." }),
        json!({ "summary": "Everything is done.", "next": "" }),
    ]);
    let mut pair = spawn_pair("terminal-link-next");
    let (a, b) = (pair.a.clone(), pair.b.clone());
    pair.control
        .request(
            "automation.ai.set",
            json!({ "base_url": url, "model": "default-model" }),
        )
        .unwrap();
    let mut wanted = spec(&a, &b, "next", 5);
    wanted["note"] = json!("Ship it");
    wanted["llm"] = json!({ "base_url": url, "model": "chosen-model" });
    let link = call(
        &mut pair.control,
        json!({ "action": "create", "spec": wanted, "send_last": true }),
    )[0]["link_id"]
        .clone();
    wait_link(&mut pair.control, 0, |link| {
        link["status"] == "waiting" && link["sent"] == 1
    });
    let request = requests.recv_timeout(SETTLE).unwrap();
    assert_eq!(request["model"], "chosen-model", "{request}");
    let input: Value =
        serde_json::from_str(request["messages"][1]["content"].as_str().unwrap()).unwrap();
    assert_eq!(input["source_output"], "!first answer\nof a");
    assert_eq!(input["user_goal"], "Ship it");

    // 할 일이 없다는 답은 연결을 끝내고 아무것도 치지 않는다.
    call(
        &mut pair.control,
        json!({ "action": "send", "link_id": link }),
    );
    let ended = wait_link(&mut pair.control, 0, |link| link["status"] == "ended");
    assert_eq!(ended["reason"], "ai-done", "{ended}");
    let to_b = got(&pair.home, "b");
    assert_eq!(to_b.len(), 1, "{to_b:?}");
    assert!(
        to_b[0].contains(
            "Work summary from another terminal (Claude Code).\n\nFirst step is done.\n\nNext task:\nRun the tests."
        ),
        "{to_b:?}"
    );

    // 고른 AI 연결을 지우면 묻지 않고 멈춘다.
    pair.control
        .request("automation.ai.clear", json!({}))
        .unwrap();
    call(
        &mut pair.control,
        json!({ "action": "resume", "link_id": link }),
    );
    call(
        &mut pair.control,
        json!({ "action": "send", "link_id": link }),
    );
    let paused = wait_link(&mut pair.control, 0, |link| link["status"] == "paused");
    assert_eq!(paused["reason"], "ai-not-configured", "{paused}");
    assert_eq!(got(&pair.home, "b").len(), 1);
}
