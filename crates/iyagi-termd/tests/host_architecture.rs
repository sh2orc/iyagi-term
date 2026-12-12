//! Host information reports the daemon target architecture to placement clients.

mod common;

use common::{Client, DaemonProc};
use serde_json::json;
use std::time::Duration;

#[test]
fn host_info_reports_the_daemon_target_architecture() {
    let daemon = DaemonProc::spawn("host-architecture", None);
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let info = client.request("host.info", json!({})).expect("host info");
    assert_eq!(info["arch"], std::env::consts::ARCH);
}

#[test]
fn reserved_launch_rejects_missing_unknown_and_mismatched_architectures() {
    let daemon = DaemonProc::spawn("guarded-host-architecture", None);
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let current = std::env::consts::ARCH;
    let other = if current == "aarch64" {
        "x86_64"
    } else {
        "aarch64"
    };
    for required in [None, Some("unknown"), Some(other)] {
        let mut request = common::launch_request("shell", &["echo"], "1048576");
        if let Some(required) = required {
            request["required_architecture"] = json!(required);
        }
        let error = client
            .request("workload.launch_reserved_shell_arch", request)
            .unwrap_err();
        let expected = if required == Some(other) {
            "CAPABILITY_UNAVAILABLE"
        } else {
            "INVALID_ARGUMENT"
        };
        assert_eq!(error["code"], expected, "{required:?}: {error}");
    }
    let mut legacy = common::launch_request("shell", &["echo"], "1048576");
    legacy["required_architecture"] = json!(other);
    let error = client
        .request("workload.launch_reserved_shell", legacy)
        .unwrap_err();
    assert_eq!(error["code"], "INVALID_ARGUMENT");
    let snapshot = client
        .request("system.snapshot", json!({}))
        .expect("snapshot");
    assert!(snapshot["workloads"].as_array().unwrap().is_empty());
}

#[test]
fn matching_architecture_is_admitted_and_the_shell_can_be_cancelled() {
    if !matches!(std::env::consts::ARCH, "aarch64" | "x86_64") {
        return;
    }
    let daemon = DaemonProc::spawn(
        "matching-host-architecture",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let mut request = common::launch_request("shell", &["echo"], "1048576");
    request["required_architecture"] = json!(std::env::consts::ARCH);
    let result = client
        .request("workload.launch_reserved_shell_arch", request.clone())
        .expect("matching architecture");
    assert_eq!(result["state"], "RUNNING");
    let replay = client
        .request("workload.launch_reserved_shell_arch", request.clone())
        .expect("guarded replay");
    assert_eq!(replay["workload_id"], result["workload_id"]);
    request
        .as_object_mut()
        .unwrap()
        .remove("required_architecture");
    let error = client
        .request("workload.launch_reserved_shell", request)
        .unwrap_err();
    assert_eq!(error["code"], "REQUEST_CONFLICT");
    let id = &result["workload_id"];
    client
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": id}),
        )
        .expect("cancel");
    common::wait_workload_state(
        &mut client,
        id,
        &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
        Duration::from_secs(10),
    );
    let mut unguarded = common::launch_request("shell", &["echo"], "1048576");
    let ordinary = client
        .request("workload.launch_reserved_shell", unguarded.clone())
        .expect("ordinary reservation");
    unguarded["required_architecture"] = json!(std::env::consts::ARCH);
    let error = client
        .request("workload.launch_reserved_shell_arch", unguarded)
        .unwrap_err();
    assert_eq!(error["code"], "REQUEST_CONFLICT");
    let ordinary_id = &ordinary["workload_id"];
    client
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": ordinary_id}),
        )
        .expect("cancel ordinary");
    common::wait_workload_state(
        &mut client,
        ordinary_id,
        &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
        Duration::from_secs(10),
    );
}
