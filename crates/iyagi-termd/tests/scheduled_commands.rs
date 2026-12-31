//! `schedule.*` — 예약 명령(지정 시각에 세션 PTY에 one-shot 입력).
//!
//! 계약:
//! * 만료된 예약은 데몬 루프가 actor 경로로 쓰고 `schedule.fired`(outcome
//!   `fired`)를 방송한다 — view/epoch 소유권과 무관하다,
//! * 세션이 먼저 끝나면 finalize 훅이 pending을 `skipped("session-exited")`로,
//! * 셸이 아닌 프로그램이 입력을 받는 동안에는 치지 않고 `skipped("program-running")`으로 알린다
//!   (뒤의 작업은 막지 않는다), 친 뒤 비밀번호 칸이 뜨거나 셸이 앞을 다른 프로그램에 넘겼으면 Enter를
//!   치지 않는다(`failed("left-unsent")`) — 판정과 쓰기 사이의 틈은 줄일 뿐 없애지 못한다,
//! * 취소는 pending일 때만,
//! * 과거 시각·없는 세션·이미 끝난 세션·빈 명령은 생성 단계에서 거절,
//! * 클레임된 `firing` 행은 두 번 발사되지 않는다(스토리지 클레임 원자성).

mod common;

use common::{launch_request, Client, DaemonProc};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const SETTLE: Duration = Duration::from_secs(30);
/// 읽은 줄마다 `LINE[…]`을 찍는 셸(입력 모드와 무관하게 줄 단위로 읽는다).
#[cfg(unix)]
const LINE_SHELL: &str =
    "exec /bin/sh -c 'while IFS= read -r l; do printf \"LINE[%s]\\n\" \"$l\"; done'";

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("wall clock after epoch")
        .as_millis() as u64
}

/// 살아 있는 echo 픽스처 셸 하나를 띄워 세션 id를 돌려준다. stdin을
/// 기다리므로 시험 내내 RUNNING이다.
fn live_shell(control: &mut Client) -> (Value, String) {
    let launch = control
        .request(
            "workload.launch",
            launch_request("shell", &["echo"], "1048576"),
        )
        .expect("shell launch");
    assert_eq!(launch["state"], "RUNNING", "shell launches never queue");
    let session = launch["session_id"]
        .as_str()
        .expect("session id")
        .to_string();
    (launch["workload_id"].clone(), session)
}

fn schedule(control: &mut Client, session: &str, command: &str, fire_at_ms: u64) -> Value {
    control
        .request(
            "schedule.create",
            json!({ "session_id": session, "command": command, "fire_at_ms": fire_at_ms }),
        )
        .expect("schedule.create")
}

#[test]
fn due_command_is_written_and_broadcast() {
    let daemon = DaemonProc::spawn("schedule-fire", Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);

    let (_workload, session) = live_shell(&mut control);
    // 만료까지 데몬 틱(500ms) 여유를 두되 시험을 느리게 하지 않는 창.
    let created = schedule(&mut control, &session, "cargo test", now_ms() + 1_500);

    let schedule_id = created["schedule_id"]
        .as_str()
        .expect("schedule id")
        .to_string();
    // wait_event는 프레임이 아니라 payload를 돌려준다.
    let event = control
        .wait_event("schedule.fired", SETTLE)
        .expect("fired event");
    assert_eq!(event["schedule_id"], json!(schedule_id));
    assert_eq!(event["outcome"], "fired", "payload: {event}");
    assert_eq!(event["session_id"], json!(session));
    assert_eq!(event["command"], "cargo test");

    let list = control.request("schedule.list", json!({})).expect("list");
    let row = list["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|row| row["schedule_id"] == json!(schedule_id))
        .expect("row present");
    assert_eq!(row["status"], "fired");
    assert_eq!(row["attempts"], 1, "한 번의 클레임으로 끝난다: {row}");
    assert!(
        row["fired_at_ms"].as_u64().expect("fired_at_ms") >= row["fire_at_ms"].as_u64().unwrap()
    );
}

/// 줄 단위 셸은 첫 출력 전에도 입력이 커널 큐에서 안전하게 기다린다 — 프롬프트 출력을
/// 만들지 않는 셸이 영원히 initializing에 갇히지 않는다.
#[cfg(unix)]
#[test]
fn a_command_can_queue_before_the_shells_first_output() {
    let daemon = DaemonProc::spawn(
        "schedule-before-first-output",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut launch = launch_request("shell", &["-c", LINE_SHELL], "1048576");
    launch["program"] = json!("/bin/sh");
    let session = launch_shell(&mut control, launch);
    schedule(
        &mut control,
        &session,
        "before-first-output",
        now_ms() + 500,
    );

    let event = control
        .wait_event("schedule.fired", SETTLE)
        .expect("fired event");
    assert_eq!(event["outcome"], "fired", "payload: {event}");
    wait_found(&mut control, &session, "LINE[before-first-output]");
}

fn found(control: &mut Client, session: &str, query: &str) -> bool {
    let search = control
        .request(
            "session.search",
            json!({ "session_id": session, "query": query }),
        )
        .expect("session.search");
    !search["matches"].as_array().unwrap().is_empty()
}

fn wait_found(control: &mut Client, session: &str, query: &str) {
    let deadline = std::time::Instant::now() + SETTLE;
    while !found(control, session, query) {
        assert!(
            std::time::Instant::now() < deadline,
            "`{query}` never reached the journal"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// 사람이 친 것처럼 `data`를 보낸다.
fn type_by_hand(control: &mut Client, session: &str, data: &[u8]) {
    let view = common::uuid_v4();
    let attach = control
        .request(
            "session.attach",
            json!({ "session_id": session, "view_id": view, "access": "writer" }),
        )
        .expect("attach");
    control
        .request(
            "session.input",
            json!({
                "session_id": session, "epoch": attach["epoch"], "view_id": view,
                "input_id": common::uuid_v4(), "data_b64": common::b64(data),
            }),
        )
        .expect("session.input");
}

fn launch_shell(control: &mut Client, launch: Value) -> String {
    let launched = control.request("workload.launch", launch).expect("launch");
    launched["session_id"].as_str().unwrap().to_string()
}

/// `launch`의 셸 아래 프로그램이 입력을 읽어 되비춘 뒤에 예약이 돈다 — 치지 않고 건너뛰어 알린다(알림에
/// 명령이 실린다).
fn skipped_while_a_program_reads(tag: &str, launch: Value) {
    let daemon = DaemonProc::spawn(tag, Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let session = launch_shell(&mut control, launch);
    type_by_hand(&mut control, &session, b"program-reads\r");
    wait_found(&mut control, &session, "program-reads");
    schedule(&mut control, &session, "rm -rf scratch", now_ms() + 500);
    let event = control
        .wait_event("schedule.fired", SETTLE)
        .expect("skipped event");
    assert_eq!(event["outcome"], "skipped", "payload: {event}");
    assert_eq!(event["reason_code"], "program-running", "payload: {event}");
    assert_eq!(event["command"], "rm -rf scratch");
    std::thread::sleep(Duration::from_millis(500));
    assert!(
        !found(&mut control, &session, "scratch"),
        "the command was typed"
    );
}

/// 셸 아래의 프로그램이 입력을 받는 동안에는 예약 명령을 치지 않는다 — 그 프로그램이 읽기 전에 끝나면 셸이
/// 실행한다. 셸만 읽는 터미널에는 친다(위의 시험). 셸 그룹 안의 자식(잡 제어 없음).
#[test]
fn a_command_is_not_typed_while_another_program_reads() {
    let fixture = common::fixture_bin();
    skipped_while_a_program_reads(
        "schedule-program-running",
        launch_request("shell", &["then", &fixture, "echo"], "1048576"),
    );
}

/// 대화형 셸처럼 잡 제어가 명령을 따로 그룹에 두고 터미널 앞을 넘긴 경우도 같다.
#[cfg(unix)]
#[test]
fn a_command_is_not_typed_while_a_foreground_job_reads() {
    let mut launch = launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/bash");
    launch["argv"] = json!([
        "-c",
        format!("set -m; '{}' echo; {LINE_SHELL}", common::fixture_bin())
    ]);
    skipped_while_a_program_reads("schedule-foreground-job", launch);
}

/// 셸 뒤에서 도는 작업(잡 제어 셸의 `&`, gitstatusd 같은 도우미)은 터미널 입력을 읽지 못한다 — 셸만 읽으므로
/// 명령을 친다.
#[cfg(unix)]
#[test]
fn a_background_job_does_not_stop_a_command() {
    let daemon = DaemonProc::spawn(
        "schedule-background-job",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut launch = launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    launch["argv"] = json!(["-c", format!("set -m; sleep 30 & {LINE_SHELL}")]);
    let session = launch_shell(&mut control, launch);
    schedule(&mut control, &session, "shell-command", now_ms() + 1_500);
    let event = control
        .wait_event("schedule.fired", SETTLE)
        .expect("fired event");
    assert_eq!(event["outcome"], "fired", "payload: {event}");
    wait_found(&mut control, &session, "LINE[shell-command]");
}

/// 명령을 친 뒤 화면이 비밀번호 칸으로 바뀌면 Enter를 치지 않는다 — 사람의 Enter만 그 칸을 넘긴다. 셸이
/// 직접(내장 `read -n`) 명령 네 바이트를 Enter 없이 읽고 비밀번호 칸을 연다.
#[cfg(unix)]
#[test]
fn a_password_prompt_after_the_command_withholds_the_enter() {
    let daemon = DaemonProc::spawn(
        "schedule-late-prompt",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let script = "stty -echo -icanon min 1 time 0 && printf 'READY\\n' && \
                  read -r -n 4 _ && stty icanon && \
                  printf 'Password:' && IFS= read -r answer && printf 'PROMPT-ANSWERED\\n'";
    let mut launch = launch_request("shell", &["-c", script], "1048576");
    launch["program"] = json!("/bin/bash");
    let session = launch_shell(&mut control, launch);
    wait_found(&mut control, &session, "READY");
    schedule(&mut control, &session, "next", now_ms() + 500);
    let event = control
        .wait_event("schedule.fired", SETTLE)
        .expect("schedule event");
    assert_eq!(event["outcome"], "failed", "payload: {event}");
    assert_eq!(event["reason_code"], "left-unsent", "payload: {event}");
    assert!(!found(&mut control, &session, "PROMPT-ANSWERED"));
    type_by_hand(&mut control, &session, b"\r");
    wait_found(&mut control, &session, "PROMPT-ANSWERED");
}

/// 판정 뒤 셸이 앞을 프로그램에 넘기면(잡 제어) 그 프로그램에 Enter를 치지 않는다 — 글자는 그 프로그램 입력 칸에
/// 남았을 수 있어 `failed("left-unsent")`로 알린다. 셸이 내장 `read -n`으로 명령 네 바이트를 읽은 뒤 줄 단위로
/// 읽는 프로그램을 앞에 띄운다(셸만 읽던 때 판정했다). 끝의 `:`가 없으면 bash 5는 마지막 명령을 자식 없이 셸
/// 자리에서 실행해 앞에 있는 프로그램이 바뀌지 않는다.
#[cfg(unix)]
#[test]
fn a_program_taking_the_terminal_after_the_check_gets_no_enter() {
    let daemon = DaemonProc::spawn(
        "schedule-late-program",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let script = "set -m; stty -icanon min 1 time 0; printf 'READY\\n'; read -r -n 4 _; \
                  stty icanon; /bin/sh -c 'IFS= read -r l; printf \"CHILD-GOT\\n\"'; :";
    let mut launch = launch_request("shell", &["-c", script], "1048576");
    launch["program"] = json!("/bin/bash");
    let session = launch_shell(&mut control, launch);
    wait_found(&mut control, &session, "READY");
    schedule(&mut control, &session, "next", now_ms() + 500);
    let event = control
        .wait_event("schedule.fired", SETTLE)
        .expect("schedule event");
    assert_eq!(event["outcome"], "failed", "payload: {event}");
    assert_eq!(event["reason_code"], "left-unsent", "payload: {event}");
    std::thread::sleep(Duration::from_millis(300));
    assert!(
        !found(&mut control, &session, "CHILD-GOT"),
        "the Enter reached the program"
    );
    // 그 프로그램은 읽고 있었다 — 사람의 Enter는 받는다.
    type_by_hand(&mut control, &session, b"\r");
    wait_found(&mut control, &session, "CHILD-GOT");
}

#[test]
fn cancel_only_works_while_pending() {
    let daemon = DaemonProc::spawn(
        "schedule-cancel",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);

    let (_workload, session) = live_shell(&mut control);
    // 아직 만료되지 않은 미래 시각.
    let created = schedule(&mut control, &session, "echo hi", now_ms() + 60_000);
    let schedule_id = created["schedule_id"]
        .as_str()
        .expect("schedule id")
        .to_string();

    let cancelled = control
        .request("schedule.cancel", json!({ "schedule_id": schedule_id }))
        .expect("cancel");
    assert_eq!(cancelled["cancelled"], true);
    // 두 번째 취소는 조용히 false.
    let again = control
        .request("schedule.cancel", json!({ "schedule_id": schedule_id }))
        .expect("cancel again");
    assert_eq!(again["cancelled"], false);

    // 시간이 흘러도(스윕 주기보다 멀리서 종료) 취소된 예약은 발사하지 않는다.
    let list = control.request("schedule.list", json!({})).expect("list");
    let row = list["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|row| row["schedule_id"] == json!(schedule_id))
        .expect("row present");
    assert_eq!(row["status"], "cancelled");
    assert!(
        control
            .wait_event("schedule.fired", Duration::from_secs(2))
            .is_none(),
        "취소된 예약은 이벤트를 내지 않는다"
    );
}

#[test]
fn session_exit_skips_pending_schedules() {
    let daemon = DaemonProc::spawn("schedule-exit", Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);

    let (workload, session) = live_shell(&mut control);
    schedule(&mut control, &session, "echo late", now_ms() + 60_000);

    // 세션이 먼저 끝난다 — finalize 훅이 pending을 건너뛴다.
    control
        .request(
            "workload.cancel",
            json!({ "workload_id": workload, "force": true }),
        )
        .expect("cancel workload");
    let event = control
        .wait_event("schedule.fired", SETTLE)
        .expect("skip event");
    assert_eq!(event["outcome"], "skipped", "payload: {event}");
    assert_eq!(event["reason_code"], "session-exited");

    let list = control
        .request("schedule.list", json!({ "session_id": session }))
        .expect("list");
    let row = list["items"]
        .as_array()
        .expect("items")
        .first()
        .expect("row");
    assert_eq!(row["status"], "skipped");
    assert_eq!(row["reason_code"], "session-exited");
}

#[test]
fn create_validates_command_time_and_session() {
    let daemon = DaemonProc::spawn(
        "schedule-create-validation",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);

    let (_workload, session) = live_shell(&mut control);
    let now = now_ms();

    // 과거 시각.
    let err = control
        .request(
            "schedule.create",
            json!({ "session_id": session, "command": "ls", "fire_at_ms": now - 1 }),
        )
        .expect_err("past fire time rejected");
    assert_eq!(err["code"], "INVALID_ARGUMENT", "{err}");
    // 1년 horizon 밖.
    let err = control
        .request("schedule.create", json!({ "session_id": session, "command": "ls", "fire_at_ms": now + 366 * 24 * 3600 * 1000 }))
        .expect_err("far future rejected");
    assert_eq!(err["code"], "INVALID_ARGUMENT", "{err}");
    // 빈 명령.
    let err = control
        .request(
            "schedule.create",
            json!({ "session_id": session, "command": "", "fire_at_ms": now + 60_000 }),
        )
        .expect_err("empty command rejected");
    assert_eq!(err["code"], "INVALID_ARGUMENT", "{err}");
    // 모르는 세션.
    let err = control
        .request(
            "schedule.create",
            json!({
                "session_id": "00000000-0000-4000-8000-000000000000",
                "command": "ls",
                "fire_at_ms": now + 60_000,
            }),
        )
        .expect_err("unknown session rejected");
    assert_eq!(err["code"], "INVALID_ARGUMENT", "{err}");
}

/// 종료 훅은 이미 지나갔다 — 끝난 세션에 받은 예약은 만료 시각까지 pending으로 남는다.
#[test]
fn create_rejects_a_session_that_already_ended() {
    let daemon = DaemonProc::spawn(
        "schedule-create-ended",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);

    let (workload, session) = live_shell(&mut control);
    control
        .request(
            "workload.cancel",
            json!({ "workload_id": workload, "force": true }),
        )
        .expect("cancel workload");
    control
        .wait_event("session.exited", SETTLE)
        .expect("session exited");

    let err = control
        .request(
            "schedule.create",
            json!({ "session_id": session, "command": "echo late", "fire_at_ms": now_ms() + 60_000 }),
        )
        .expect_err("ended session rejected");
    assert_eq!(err["code"], "INVALID_ARGUMENT", "{err}");
    let list = control
        .request("schedule.list", json!({ "session_id": session }))
        .expect("list");
    assert_eq!(list["items"], json!([]), "pending 예약이 남지 않는다");
}

#[test]
fn pages_cover_large_commands_and_validate_cursor_scope() {
    let daemon = DaemonProc::spawn("schedule-pages", Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let (_workload, session) = live_shell(&mut control);
    let fire_at = now_ms() + 3_600_000;
    let mut expected = HashSet::new();
    // 길이가 긴 명령은 행 수보다 먼저 48 KiB 응답 예산을 채운다.
    for index in 0..34 {
        let command = format!("{index:02}{}", "x".repeat(3_000));
        let created = schedule(&mut control, &session, &command, fire_at);
        expected.insert(created["schedule_id"].as_str().unwrap().to_owned());
    }

    let mut cursor = String::new();
    let mut seen = HashSet::new();
    let mut pages = 0;
    loop {
        let page = control
            .request("schedule.list", json!({ "cursor": cursor }))
            .expect("page");
        assert_eq!(page["pagination_supported"], true);
        let rows = page["items"].as_array().unwrap();
        assert!(!rows.is_empty());
        assert!(rows.len() <= 50);
        assert!(serde_json::to_vec(&page).unwrap().len() < 64 * 1024);
        for row in rows {
            assert!(
                seen.insert(row["schedule_id"].as_str().unwrap().to_owned()),
                "duplicate row"
            );
        }
        pages += 1;
        let Some(next) = page["next_cursor"].as_str() else {
            break;
        };
        if pages == 1 {
            let error = control
                .request(
                    "schedule.list",
                    json!({ "cursor": next, "session_id": session }),
                )
                .expect_err("a global cursor cannot be reused with a session filter");
            assert_eq!(error["code"], "INVALID_ARGUMENT");
        }
        assert_ne!(next, cursor);
        cursor = next.to_owned();
        assert!(pages < 10, "cursor must advance");
    }
    assert!(pages > 1);
    assert_eq!(seen, expected);

    let legacy = control
        .request("schedule.list", json!({}))
        .expect("legacy params");
    assert!(!legacy["items"].as_array().unwrap().is_empty());
    assert_eq!(legacy["pagination_supported"], true);
}

/// AI CLI 입력 칸 흉내(`term-fixture paste-prompt`, Unix 전용)에 보내는 예약 명령.
#[cfg(unix)]
mod paste_prompt {
    use super::*;
    use std::time::Instant;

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
        while !journal_has(control, session, needle) {
            assert!(
                Instant::now() < deadline,
                "`{needle}` never reached the journal"
            );
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    /// AI CLI(Claude Code·Codex)는 한 번에 읽은 글자 뒤의 Enter를 붙여넣은 줄바꿈으로
    /// 받는다 — 예약 명령은 명령을 먼저 쓰고 앱이 받아 그린 뒤 Enter를 따로 쳐야
    /// 제출된다. 앱이 바빠 읽기가 늦어도(읽기 사이 300ms) 둘이 한 덩이로 읽히지 않는다.
    #[test]
    fn due_command_is_submitted_into_a_prompt_that_detects_pastes() {
        let daemon =
            DaemonProc::spawn("schedule-paste", Some(common::relaxed_admission(json!({}))));
        let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
        let launch = control
            .request(
                "workload.launch",
                launch_request("shell", &["paste-prompt", "--poll-ms", "300"], "1048576"),
            )
            .expect("prompt launch");
        assert_eq!(launch["state"], "RUNNING", "shell launches never queue");
        let session = launch["session_id"]
            .as_str()
            .expect("session id")
            .to_string();
        // 입력 칸이 raw 모드로 선 뒤에 예약이 닿게 한다.
        wait_journal(&mut control, &session, "PROMPT-READY");

        schedule(&mut control, &session, "cargo test", now_ms() + 1_000);
        let event = control
            .wait_event("schedule.fired", SETTLE)
            .expect("fired event");
        assert_eq!(event["outcome"], "fired", "payload: {event}");

        wait_journal(&mut control, &session, "SUBMIT[cargo test]");
        assert!(
            !journal_has(&mut control, &session, "⏎"),
            "Enter가 붙여넣은 줄바꿈으로 삼켜졌다"
        );
    }
}
