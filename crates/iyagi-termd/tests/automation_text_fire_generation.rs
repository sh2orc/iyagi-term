//! 한 글 규칙 "지금 보내기"의 세대를 진짜 데몬에서(`automation/text_fire.rs`).
//!
//! 한 글 규칙의 요청에는 설정 버전도 요청 ID도 없다. 받을 수 있는 터미널만 적어 보내면, 그 터미널이 모두 이미
//! 받은 뒤의 늦은 누름·재전송은 목록이 같아 같은 글을 한 번 더 썼다. 규칙 목록의 `fire_generation`을
//! `expected_fire_generation`으로 돌려주면 데몬이 예약과 같은 잠금에서 견줘 거절한다.
#![cfg(unix)]

mod common;

use common::{Client, DaemonProc};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

const SETTLE: Duration = Duration::from_secs(30);
/// 틱(500 ms) 두 번보다 길게 — 거절된 요청이 그래도 예약됐다면 그 안에 쓴다.
const TWO_TICKS: Duration = Duration::from_millis(1_500);
const TEXT: &str = "gen-probe";
/// Enter까지 받은 줄만 센다(터미널의 메아리는 이 꼴이 아니다).
const DELIVERED: &str = "LINE[gen-probe]";
const SUPERSEDED: &str = "automation_request_superseded";

fn spawn(tag: &str) -> DaemonProc {
    DaemonProc::spawn(tag, Some(common::relaxed_admission(json!({}))))
}

/// 읽은 줄마다 `LINE[…]`을 찍는 셸.
fn line_shell(control: &mut Client) -> String {
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    launch["argv"] = json!([
        "-c",
        "printf 'ready\\n'; while IFS= read -r l; do printf 'LINE[%s]\\n' \"$l\"; done"
    ]);
    let session = control.request("workload.launch", launch).unwrap()["session_id"]
        .as_str()
        .unwrap()
        .to_string();
    wait_until("the shell to start", || {
        records(control, &session, "ready") > 0
    });
    session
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

fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + SETTLE;
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn listed(control: &mut Client, rule_id: &Value) -> Value {
    let list = control.request("automation.list", json!({})).unwrap();
    list["rules"]
        .as_array()
        .unwrap()
        .iter()
        .find(|rule| &rule["rule_id"] == rule_id)
        .cloned()
        .expect("the rule is listed")
}

fn fires(control: &mut Client, rule_id: &Value) -> Vec<u64> {
    listed(control, rule_id)["targets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|target| target["fires"].as_u64().unwrap())
        .collect()
}

/// 두 터미널에 한 글을 보내는 규칙(스스로는 한 시간 안에 보내지 않는다)과 화면이 누를 때 보낼 요청.
struct Setup {
    daemon: DaemonProc,
    control: Client,
    sessions: [String; 2],
    rule_id: Value,
}

impl Setup {
    fn new(tag: &str) -> Setup {
        let daemon = spawn(tag);
        let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
        let sessions = [line_shell(&mut control), line_shell(&mut control)];
        let rule = control
            .request(
                "automation.create",
                json!({ "spec": {
                    "target": { "kind": "sessions", "session_ids": sessions },
                    "trigger": { "kind": "every", "interval_ms": 3_600_000 },
                    "text": TEXT, "submit": true
                } }),
            )
            .unwrap()["rule"]
            .clone();
        Setup {
            daemon,
            control,
            sessions,
            rule_id: rule["rule_id"].clone(),
        }
    }

    /// 화면이 지금 목록에서 읽는 세대.
    fn generation(&mut self) -> String {
        listed(&mut self.control, &self.rule_id)["fire_generation"]
            .as_str()
            .expect("a text rule lists its fire generation")
            .to_string()
    }

    /// 그 세대를 보고 두 터미널에 누른 "지금 보내기".
    fn press(&self, generation: &str) -> Value {
        json!({
            "rule_id": self.rule_id, "action": "fire_now",
            "expected_session_ids": self.sessions, "expected_fire_generation": generation
        })
    }

    fn delivered(&mut self) -> Vec<usize> {
        let sessions = self.sessions.clone();
        sessions
            .iter()
            .map(|session| records(&mut self.control, session, DELIVERED))
            .collect()
    }

    fn wait_delivered(&mut self, each: usize) {
        wait_until("both terminals to read the line", || {
            self.delivered() == [each, each]
                && fires(&mut self.control, &self.rule_id) == [each as u64, each as u64]
        });
    }
}

#[test]
fn a_press_on_a_view_from_before_the_send_is_refused_and_writes_nothing() {
    let mut s = Setup::new("text-fire-stale");
    // 한 글 규칙은 지금처럼 설정·실행 버전 없이, 전송 세대만 싣는다.
    let shown = listed(&mut s.control, &s.rule_id);
    assert!(shown["rule_revision"].is_null(), "{shown}");
    assert!(shown["execution_revision"].is_null(), "{shown}");
    let seen = s.generation();

    let accepted = s
        .control
        .request("automation.update", s.press(&seen))
        .unwrap();
    // 예약은 세대를 올리지 않는다 — 올리는 것은 쓰기의 결과다(쓰기 전의 같은 요청은 한 예약으로 합쳐진다).
    assert_eq!(accepted["rule"]["fire_generation"], seen.as_str());
    s.wait_delivered(1);

    // 화면은 아직 보내기 전의 목록이다. 두 터미널 모두 다시 받을 수 있어 대상 목록은 그때와 같다.
    let refused = s
        .control
        .request("automation.update", s.press(&seen))
        .unwrap_err();
    assert_eq!(refused["details"]["reason_code"], SUPERSEDED, "{refused}");
    // 세대만 적은 요청은 받지 않는다: 어느 터미널을 보고 누른 것인지 없이는 견주지 않는다.
    let current = s.generation();
    let lone = s
        .control
        .request(
            "automation.update",
            json!({
                "rule_id": s.rule_id, "action": "fire_now", "expected_fire_generation": current
            }),
        )
        .unwrap_err();
    assert_eq!(lone["code"], "INVALID_ARGUMENT", "{lone}");
    // 거절은 어느 터미널에도 예약하지 않는다.
    std::thread::sleep(TWO_TICKS);
    assert_eq!(s.delivered(), [1, 1]);
    assert_eq!(fires(&mut s.control, &s.rule_id), [1, 1]);

    // 목록을 다시 읽고 누른 것은 새 실행이다.
    let fresh = s.generation();
    assert_ne!(fresh, seen);
    s.control
        .request("automation.update", s.press(&fresh))
        .unwrap();
    s.wait_delivered(2);
}

#[test]
fn one_generation_pressed_over_and_over_from_several_connections_writes_once_per_terminal() {
    const CLIENTS: usize = 3;
    let mut s = Setup::new("text-fire-race");
    let generation = s.generation();
    let press = s.press(&generation);
    let (endpoint, token) = (s.daemon.endpoint.clone(), s.daemon.token.clone());

    // 같은 요청을 여러 연결이 동시에, 쓰기 전·쓰는 중·쓴 뒤에 걸쳐 되풀이한다.
    let barrier = std::sync::Barrier::new(CLIENTS);
    let outcomes: Vec<Result<(), String>> = std::thread::scope(|scope| {
        let resend = || {
            let (mut client, _) = Client::control(&endpoint, &token);
            barrier.wait();
            let deadline = Instant::now() + SETTLE;
            let mut seen: Vec<Result<(), String>> = Vec::new();
            // 쓴 뒤의 거절을 몇 번 볼 때까지 — 기계가 느려도 세 구간을 모두 지난다.
            let after_the_write =
                |outcome: &&Result<(), String>| **outcome == Err(SUPERSEDED.to_string());
            while seen.iter().filter(after_the_write).count() < 5 {
                assert!(
                    Instant::now() < deadline,
                    "the send never finished: {seen:?}"
                );
                seen.push(
                    client
                        .request("automation.update", press.clone())
                        .map(|_| ())
                        .map_err(|error| {
                            error["details"]["reason_code"]
                                .as_str()
                                .map_or_else(|| error.to_string(), str::to_string)
                        }),
                );
                // 쓰기가 끝나 터미널이 다시 받을 수 있게 된 바로 그 순간을 겨눈다 — 그때 세대가 이미 달라야 한다.
                std::thread::sleep(Duration::from_millis(2));
            }
            seen
        };
        let handles: Vec<_> = (0..CLIENTS).map(|_| scope.spawn(resend)).collect();
        handles
            .into_iter()
            .flat_map(|handle| handle.join().unwrap())
            .collect()
    });

    assert!(outcomes.iter().any(Result::is_ok), "{outcomes:?}");
    // 접수되지 않은 요청은 쓰는 중(받을 수 있는 터미널이 다름)이거나 쓴 뒤(세대가 다름)의 거절뿐이다.
    for reason in outcomes.iter().filter_map(|outcome| outcome.as_ref().err()) {
        assert!(
            ["automation_targets_changed", SUPERSEDED].contains(&reason.as_str()),
            "unexpected refusal {reason}: {outcomes:?}"
        );
    }

    s.wait_delivered(1);
    std::thread::sleep(TWO_TICKS);
    assert_eq!(s.delivered(), [1, 1], "{outcomes:?}");
    assert_eq!(fires(&mut s.control, &s.rule_id), [1, 1]);
}
