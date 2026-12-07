//! 저장 실패 알림이 통신 계약을 그대로 타고 접속한 화면까지 전달되는지 — 디스크는
//! 채우지 않는다. 실제 쓰기 실패에서 알림 한 건까지는 단위 시험이 본다(저널은
//! `sessions::flush_failure_tests`, 감사 원장은
//! `retention::storage_failure_report_tests`). 여기서는 데몬의 유지보수 루프가
//! 만드는 것과 같은 모양의 알림이 (1) 접속한 클라이언트에 `intervention.reported`로
//! 도착하고, (2) 같은 id의 재전송은 중복으로 묵살되며, (3) 나중에 붙은 클라이언트는
//! `intervention.list`로 받는지를 종류마다 본다.

mod common;

use common::{Client, DaemonProc};
use serde_json::{json, Value};
use std::time::Duration;

/// `retention::storage_failure_report(StorageFailure::Journal, …)`와 같은 모양.
fn journal_failure_report(session: &str, now_ms: u64) -> Value {
    json!({
        "report_id": format!("journal-flush-failed:{session}:{now_ms}"),
        "kind": "notification",
        "title": "Terminal history is not being saved",
        "detail": "disk full while writing journal /data/journals/x.mtj",
        "notification_type": "journal_flush_failed",
        "source": "iyagi-termd",
        "pty_session_id": session,
    })
}

/// `retention::storage_failure_report(StorageFailure::Ledger, …)`와 같은 모양.
/// 세션이 없다는 것만 저널과 다르다.
fn ledger_failure_report(now_ms: u64) -> Value {
    json!({
        "report_id": format!("ledger-write-failed:{now_ms}"),
        "kind": "notification",
        "title": "The resource ledger is not being saved",
        "detail": "disk full while writing ledger /data/governance-ledger.json",
        "notification_type": "ledger_write_failed",
        "source": "iyagi-termd",
    })
}

/// 알림 한 건이 접속한 클라이언트에 전달되는지 — 이벤트, 중복 묵살, 늦게 붙은
/// 클라이언트의 목록.
fn assert_delivered(daemon: &DaemonProc, report: Value) {
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let accepted = control
        .request("intervention.report", report.clone())
        .expect("intervention.report");
    assert_eq!(accepted["notification_type"], report["notification_type"]);
    let event = control
        .wait_event("intervention.reported", Duration::from_secs(5))
        .expect("the notice is broadcast to the connected client");
    assert_eq!(event["kind"], report["kind"], "{event}");
    assert_eq!(
        event["notification_type"], report["notification_type"],
        "{event}"
    );
    assert_eq!(event["pty_session_id"], report["pty_session_id"], "{event}");
    assert_eq!(event["detail"], report["detail"], "{event}");

    // 같은 id의 재전송은 중복이다 — 화면에 같은 알림이 두 번 놓이지 않는다.
    let again = control
        .request("intervention.report", report.clone())
        .expect("a duplicate is refused without an error");
    assert_eq!(again["deduplicated"], json!(true), "{again}");
    std::thread::sleep(Duration::from_millis(300));
    assert!(
        control.pop_event("intervention.reported").is_none(),
        "no second event"
    );

    // 이벤트를 놓친 화면(다시 붙은 클라이언트)은 목록으로 받는다.
    let (mut late, _) = Client::control(&daemon.endpoint, &daemon.token);
    let list = late
        .request("intervention.list", json!({}))
        .expect("intervention.list");
    let found = list
        .as_array()
        .and_then(|items| {
            items
                .iter()
                .find(|notice| notice["report_id"] == report["report_id"])
        })
        .expect("listed for a client that connects later");
    assert_eq!(
        found["notification_type"], report["notification_type"],
        "{found}"
    );
}

#[test]
fn journal_flush_failure_notice_reaches_connected_clients() {
    let daemon = DaemonProc::spawn("storage-notice-journal", None);
    let session = common::uuid_v4();
    assert_delivered(&daemon, journal_failure_report(&session, 1_700_000_000_000));
}

#[test]
fn ledger_write_failure_notice_reaches_connected_clients() {
    let daemon = DaemonProc::spawn("storage-notice-ledger", None);
    assert_delivered(&daemon, ledger_failure_report(1_700_000_000_000));
}
