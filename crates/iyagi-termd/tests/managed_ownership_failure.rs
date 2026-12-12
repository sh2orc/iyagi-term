//! A managed target must not start without durable process ownership.
#![cfg(unix)]

mod common;

use common::{launch_request, Client, DaemonProc};
use serde_json::json;
use std::time::{Duration, Instant};

#[test]
fn ownership_write_failure_aborts_managed_target_before_release() {
    let daemon = DaemonProc::spawn(
        "managed-ownership-failure",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let db = rusqlite::Connection::open(daemon.data_dir.join("data/iyagi.db")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_ownership BEFORE INSERT ON process_ownership \
         BEGIN SELECT RAISE(ABORT, 'injected ownership failure'); END;",
    )
    .unwrap();
    let marker = daemon.data_dir.join("managed-target-started");
    let mut request = launch_request("managed", &[], "1048576");
    request["program"] = json!("/bin/sh");
    request["argv"] = json!(["-c", "printf started > \"$IYAGI_TEST_MARKER\"; sleep 5"]);
    request["env_overrides"] = json!({"IYAGI_TEST_MARKER": marker});

    let error = client
        .request("workload.launch", request.clone())
        .expect_err("ownership write must fail");
    assert_eq!(error["code"], "DAEMON_UNAVAILABLE");
    assert!(error["message"]
        .as_str()
        .unwrap()
        .contains("injected ownership failure"));
    assert!(
        !marker.exists(),
        "the target ran before ownership was recorded"
    );
    let snapshot = client.request("system.snapshot", json!({})).unwrap();
    let workloads = snapshot["workloads"].as_array().unwrap();
    assert_eq!(workloads.len(), 1);
    assert_eq!(workloads[0]["state"], "FAILED");

    // A different request may start once the failed launch has been cleaned up.
    db.execute_batch("DROP TRIGGER reject_ownership;").unwrap();
    request["request_id"] = json!(common::uuid_v4());
    let running = client
        .request("workload.launch", request)
        .expect("next launch");
    let deadline = Instant::now() + Duration::from_secs(5);
    while !marker.exists() {
        assert!(Instant::now() < deadline, "the next target did not start");
        std::thread::sleep(Duration::from_millis(25));
    }
    client
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": running["workload_id"]}),
        )
        .unwrap();
}
