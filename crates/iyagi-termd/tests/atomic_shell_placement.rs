//! Atomic shell admission uses a distinct RPC that old daemons cannot ignore.
//! Ordinary shell launches intentionally remain available under pressure.

mod common;

use common::{launch_request, Client, DaemonProc};
use serde_json::{json, Value};
use std::sync::{Arc, Barrier};
use std::time::Duration;

/// `limits.managed_concurrency` from the spec defaults (`relaxed_admission` keeps it).
const DEFAULT_CONCURRENCY: u64 = 2;

/// The daemon's CPU slot capacity: half the CPUs it may use. It runs as this
/// test's child, so it sees the same CPUs (affinity, cgroup quota).
fn slot_capacity() -> u64 {
    u64::from(common::fixture_logical_cpus() / 2)
}

fn assert_relaxed_placement(info: &Value, host: &Value, bytes: u64, slots: u64, active: u64) {
    let budget = host["physical_total_bytes"]["value"]
        .as_str()
        .expect("host physical memory");
    assert_eq!(
        info["reservation_placement_v1"],
        json!({
            "reservation_bytes": bytes.to_string(), "cpu_slots": slots, "active": active,
            "concurrency": DEFAULT_CONCURRENCY, "cpu_slot_capacity": slot_capacity(),
            "host_reserve_bytes": "1", "managed_budget_bytes": budget,
        })
    );
}

fn wait_journal_available(client: &mut Client, expected: u64) {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let info = client.request("host.info", json!({})).unwrap();
        if info["journal_disk_placement_v1"]["available_bytes"].as_str()
            == Some(expected.to_string().as_str())
        {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "journal capacity did not reach {expected}: {info}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Runs only as a child of `spawn_placement_fixture`; production binaries never
/// accept or read this fixture. Tests may pin CPU and memory telemetry.
#[test]
#[ignore]
fn placement_fixture_daemon() {
    common::run_placement_fixture_daemon();
}

#[test]
fn mock_gpu_inventory_reports_capacity_and_reserves_exactly_one_shell() {
    let daemon = DaemonProc::spawn_placement_gpu_fixture(
        "gpu-capacity",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let info = client.request("host.info", json!({})).expect("host info");
    assert_eq!(
        info["gpu_placement_v1"],
        json!({"total": 1, "available": 1})
    );
    let request = launch_request("shell", &["echo"], "1048576");
    let first = client
        .request("workload.launch_reserved_shell_gpu_v1", request.clone())
        .expect("reserve mock GPU");
    assert_eq!(first["state"], "RUNNING");
    assert_eq!(first["gpu_device_id"], "mock-gpu-0");
    let replay = client
        .request("workload.launch_reserved_shell_gpu_v1", request.clone())
        .expect("idempotent replay");
    assert_eq!(replay["workload_id"], first["workload_id"]);
    assert_eq!(replay["gpu_device_id"], "mock-gpu-0");
    let conflict = client
        .request("workload.launch_reserved_shell", request)
        .expect_err("GPU requirement cannot be dropped on replay");
    assert_eq!(conflict["code"], "REQUEST_CONFLICT");
    let info = client.request("host.info", json!({})).expect("host info");
    assert_eq!(info["gpu_placement_v1"]["available"], 0);
    let second = client
        .request(
            "workload.launch_reserved_shell_gpu_v1",
            launch_request("shell", &["echo"], "1048576"),
        )
        .expect_err("no GPU remains");
    assert_eq!(second["code"], "BUSY");
    let id = &first["workload_id"];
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
    let info = client.request("host.info", json!({})).expect("host info");
    assert_eq!(info["gpu_placement_v1"]["available"], 1);
}

#[test]
fn gpu_reserved_rpc_requires_an_inventory_provider() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "gpu-unavailable",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    assert!(client
        .request("host.info", json!({}))
        .unwrap()
        .get("gpu_placement_v1")
        .is_none());
    let error = client
        .request(
            "workload.launch_reserved_shell_gpu_v1",
            launch_request("shell", &["echo"], "1048576"),
        )
        .expect_err("no provider");
    assert_eq!(error["code"], "CAPABILITY_UNAVAILABLE");
    assert!(
        client.request("system.snapshot", json!({})).unwrap()["workloads"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn reserved_shell_starting_write_failure_releases_resources_and_interrupts_intent() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "starting-write-failure",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let db = rusqlite::Connection::open(daemon.data_dir.join("data/iyagi.db")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_starting BEFORE UPDATE OF state ON workloads WHEN NEW.state = 'STARTING' BEGIN SELECT RAISE(ABORT, 'injected starting failure'); END;").unwrap();
    let mut request = launch_request("shell", &["echo"], "1048576");
    request["required_disk_bytes"] = json!((1u64 << 30).to_string());
    let error = client
        .request(
            "workload.launch_reserved_shell_resources_v1",
            request.clone(),
        )
        .expect_err("starting write must fail");
    assert_eq!(error["code"], "DAEMON_UNAVAILABLE");
    assert!(error["message"]
        .as_str()
        .unwrap()
        .contains("injected starting failure"));

    let snapshot = client.request("system.snapshot", json!({})).unwrap();
    let workloads = snapshot["workloads"].as_array().unwrap();
    assert_eq!(workloads.len(), 1);
    assert_eq!(workloads[0]["state"], "INTERRUPTED");
    assert_eq!(workloads[0]["last_error_code"], "STARTING_WRITE_FAILED");
    let workload_id = workloads[0]["workload_id"].clone();
    let stored: String = db
        .query_row(
            "SELECT state FROM workloads WHERE id = ?1",
            [workload_id.as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stored, "INTERRUPTED");
    let info = client.request("host.info", json!({})).unwrap();
    let snapshot = client.request("system.snapshot", json!({})).unwrap();
    assert_relaxed_placement(&info, &snapshot["host"], 0, 0, 0);
    assert_eq!(
        info["journal_disk_placement_v1"]["available_bytes"],
        (8u64 << 30).to_string()
    );

    db.execute_batch("DROP TRIGGER reject_starting;").unwrap();
    let replay = client
        .request("workload.launch_reserved_shell_resources_v1", request)
        .unwrap();
    assert_eq!(replay["workload_id"], workload_id);
    assert_eq!(replay["state"], "INTERRUPTED");
    let mut next = launch_request("shell", &["echo"], "1048576");
    next["required_disk_bytes"] = json!((1u64 << 30).to_string());
    let running = client
        .request("workload.launch_reserved_shell_resources_v1", next)
        .expect("resources can be reserved again");
    client
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": running["workload_id"]}),
        )
        .unwrap();
}

#[test]
fn reserved_shell_starting_and_terminal_write_failures_release_resources() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "starting-terminal-write-failure",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let db = rusqlite::Connection::open(daemon.data_dir.join("data/iyagi.db")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_starting_and_terminal BEFORE UPDATE OF state ON workloads WHEN NEW.state IN ('STARTING', 'INTERRUPTED') BEGIN SELECT RAISE(ABORT, 'injected state failure'); END;").unwrap();
    let mut request = launch_request("shell", &["echo"], "1048576");
    request["required_disk_bytes"] = json!((1u64 << 30).to_string());
    let error = client
        .request(
            "workload.launch_reserved_shell_resources_v1",
            request.clone(),
        )
        .expect_err("state write must fail");
    assert_eq!(error["code"], "DAEMON_UNAVAILABLE");
    assert!(error["message"]
        .as_str()
        .unwrap()
        .contains("injected state failure"));

    let snapshot = client.request("system.snapshot", json!({})).unwrap();
    let workloads = snapshot["workloads"].as_array().unwrap();
    assert_eq!(workloads.len(), 1);
    assert_eq!(workloads[0]["state"], "QUEUED");
    let workload_id = workloads[0]["workload_id"].clone();
    let stored: String = db
        .query_row(
            "SELECT state FROM workloads WHERE id = ?1",
            [workload_id.as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stored, "QUEUED");
    let info = client.request("host.info", json!({})).unwrap();
    let snapshot = client.request("system.snapshot", json!({})).unwrap();
    assert_relaxed_placement(&info, &snapshot["host"], 0, 0, 0);
    assert_eq!(
        info["journal_disk_placement_v1"]["available_bytes"],
        (8u64 << 30).to_string()
    );

    let replay = client
        .request("workload.launch_reserved_shell_resources_v1", request)
        .unwrap();
    assert_eq!(replay["workload_id"], workload_id);
    assert_eq!(replay["state"], "QUEUED");
    assert_eq!(
        client.request("system.snapshot", json!({})).unwrap()["workloads"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

/// A reserved shell can fail after its PTY exists (here: the ownership
/// write). Only the root is killed, so a child that ignores the hang-up
/// outlives the failed launch and the reservation must stay with it.
#[cfg(unix)]
#[test]
fn reserved_shell_that_fails_after_spawn_keeps_its_reservation_until_its_session_is_empty() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "failure-after-spawn",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let db = rusqlite::Connection::open(daemon.data_dir.join("data/iyagi.db")).unwrap();
    // The first write after the spawn fails, late enough for the shell to
    // have started a child: the 128 MiB blob takes well over 100 ms to build.
    db.execute_batch("CREATE TRIGGER reject_ownership BEFORE INSERT ON process_ownership BEGIN SELECT RAISE(ABORT, 'injected ownership failure') WHERE length(randomblob(134217728)) > 0; END;").unwrap();
    let mut request = launch_request(
        "shell",
        &["-c", "trap '' HUP; sleep 60 & echo $! > leftover.pid"],
        "1048576",
    );
    request["program"] = json!("/bin/sh");
    request["cwd"] = json!(daemon.data_dir.to_string_lossy());
    request["required_disk_bytes"] = json!((1u64 << 30).to_string());
    let error = client
        .request("workload.launch_reserved_shell_resources_v1", request)
        .expect_err("the ownership write must fail");
    assert_eq!(error["code"], "DAEMON_UNAVAILABLE");
    assert_eq!(
        client.request("system.snapshot", json!({})).unwrap()["workloads"][0]["state"],
        "FAILED"
    );
    struct Leftover(u32);
    impl Drop for Leftover {
        fn drop(&mut self) {
            unsafe {
                libc::kill(self.0 as libc::pid_t, libc::SIGKILL);
            }
        }
    }
    let pid = std::fs::read_to_string(daemon.data_dir.join("leftover.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let leftover = Leftover(pid);
    assert!(
        term_platform::identity::process_identity(leftover.0).is_some(),
        "the hang-up-immune child outlives the failed launch"
    );
    let snapshot = client.request("system.snapshot", json!({})).unwrap();
    let info = client.request("host.info", json!({})).unwrap();
    assert_relaxed_placement(&info, &snapshot["host"], 1 << 20, 1, 1);
    assert_eq!(
        info["journal_disk_placement_v1"]["available_bytes"],
        (7u64 << 30).to_string(),
        "the journal disk stays reserved with the session"
    );
    drop(leftover);
    wait_journal_available(&mut client, 8 << 30);
    let snapshot = client.request("system.snapshot", json!({})).unwrap();
    let info = client.request("host.info", json!({})).unwrap();
    assert_relaxed_placement(&info, &snapshot["host"], 0, 0, 0);
}

#[test]
fn journal_disk_inventory_reserves_and_releases_capacity() {
    // CPU headroom alone does not guarantee a fresh sample at admission.
    // Retry only an explicit pre-launch refusal, keeping the same request ID.
    let reserve = |client: &mut Client, params: &Value| {
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        loop {
            let result = client.request(
                "workload.launch_reserved_shell_resources_v1",
                params.clone(),
            );
            if !result.as_ref().is_err_and(|error| {
                error["code"] == "BUSY"
                    && error["retryable"] == true
                    && error["details"]["reason_code"] == "WAIT_TELEMETRY"
            }) || std::time::Instant::now() >= deadline
            {
                return result;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    };
    let daemon = DaemonProc::spawn_placement_fixture(
        "disk-reserved",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let info = client.request("host.info", json!({})).unwrap();
    assert_eq!(
        info["journal_disk_placement_v1"]["available_bytes"],
        (8u64 << 30).to_string()
    );
    let mut request = launch_request("shell", &["echo"], "1048576");
    request["required_disk_bytes"] = json!((6u64 << 30).to_string());
    let old = client
        .request("workload.launch_reserved_shell", request.clone())
        .expect_err("old route must not ignore disk requirements");
    assert_eq!(old["code"], "INVALID_ARGUMENT");
    let first = reserve(&mut client, &request).expect("disk reservation");
    let replay = client
        .request(
            "workload.launch_reserved_shell_resources_v1",
            request.clone(),
        )
        .expect("idempotent replay");
    assert_eq!(first["workload_id"], replay["workload_id"]);
    request["required_disk_bytes"] = json!((5u64 << 30).to_string());
    assert_eq!(
        client
            .request("workload.launch_reserved_shell_resources_v1", request)
            .unwrap_err()["code"],
        "REQUEST_CONFLICT"
    );
    assert_eq!(first["disk_reservation"]["bytes"], (6u64 << 30).to_string());
    let info = client.request("host.info", json!({})).unwrap();
    assert_eq!(
        info["journal_disk_placement_v1"]["available_bytes"],
        (2u64 << 30).to_string()
    );
    let mut second = launch_request("shell", &["echo"], "1048576");
    second["required_disk_bytes"] = json!((3u64 << 30).to_string());
    let error = reserve(&mut client, &second).expect_err("insufficient disk");
    assert_eq!(error["code"], "BUSY");
    assert_ne!(error["details"]["reason_code"], "WAIT_TELEMETRY");
    let id = &first["workload_id"];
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
    let next = reserve(&mut client, &second).expect("released disk");
    client
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": next["workload_id"]}),
        )
        .expect("cancel");
}

#[test]
fn disk_reservation_survives_control_disconnect_until_workload_ends() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "disk-disconnect",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut first, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut first, Duration::from_secs(15));
    let mut request = launch_request("shell", &["echo"], "1048576");
    request["required_disk_bytes"] = json!((6u64 << 30).to_string());
    let running = first
        .request("workload.launch_reserved_shell_resources_v1", request)
        .unwrap();
    first.kill();
    drop(first);
    let (mut second, _) = Client::control(&daemon.endpoint, &daemon.token);
    assert_eq!(
        second.request("host.info", json!({})).unwrap()["journal_disk_placement_v1"]
            ["available_bytes"],
        (2u64 << 30).to_string()
    );
    let id = &running["workload_id"];
    second
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": id}),
        )
        .unwrap();
    common::wait_workload_state(
        &mut second,
        id,
        &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
        Duration::from_secs(10),
    );
    wait_journal_available(&mut second, 8u64 << 30);
}

#[test]
fn disk_reservation_is_released_after_natural_exit() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "disk-exit",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let mut request = launch_request(
        "shell",
        &["exit", "--code", "0", "--delay-ms", "300"],
        "1048576",
    );
    request["required_disk_bytes"] = json!((6u64 << 30).to_string());
    let running = client
        .request("workload.launch_reserved_shell_resources_v1", request)
        .unwrap();
    common::wait_workload_state(
        &mut client,
        &running["workload_id"],
        &["SUCCEEDED"],
        Duration::from_secs(10),
    );
    wait_journal_available(&mut client, 8u64 << 30);
}

#[cfg(unix)]
#[test]
fn reserved_shell_survivor_blocks_admission_across_repeated_daemon_restarts() {
    struct OwnedRoot(term_contracts::ids::ProcessIdentity);
    impl Drop for OwnedRoot {
        fn drop(&mut self) {
            if term_platform::identity::process_identity(self.0.pid)
                .is_some_and(|live| live.same_process(&self.0))
            {
                unsafe {
                    libc::kill(self.0.pid as i32, libc::SIGKILL);
                }
            }
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("pid");
    let config = || Some(common::relaxed_admission(json!({})));
    let mut first = DaemonProc::spawn_placement_fixture("survivor", config());
    let data_dir = first.data_dir.clone();
    let (mut client, _) = Client::control(&first.endpoint, &first.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let mut request = launch_request("shell", &[], "1048576");
    request["program"] = json!("/bin/sh");
    request["argv"] = json!([
        "-c",
        "trap '' HUP; printf '%s' $$ > \"$IYAGI_TEST_PID\"; exec sleep 30"
    ]);
    request["env_overrides"] = json!({"IYAGI_TEST_PID": pid_file});
    request["required_disk_bytes"] = json!((1u64 << 30).to_string());
    client
        .request("workload.launch_reserved_shell_resources_v1", request)
        .expect("reserved shell");
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let pid = loop {
        if let Ok(value) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = value.parse::<u32>() {
                break pid;
            }
        }
        assert!(
            std::time::Instant::now() < deadline,
            "test shell did not start"
        );
        std::thread::sleep(Duration::from_millis(20));
    };
    let root =
        OwnedRoot(term_platform::identity::process_identity(pid).expect("test root identity"));
    first.kill();
    let mut second =
        DaemonProc::spawn_placement_fixture_on(data_dir.clone(), "survivor-restart", config());
    let (mut control, _) = Client::control(&second.endpoint, &second.token);
    assert_eq!(
        control.request("system.snapshot", json!({})).unwrap()["reconciliation_required"],
        true
    );
    second.kill();
    let third =
        DaemonProc::spawn_placement_fixture_on(data_dir, "survivor-restart-again", config());
    let (mut control, _) = Client::control(&third.endpoint, &third.token);
    assert_eq!(
        control.request("system.snapshot", json!({})).unwrap()["reconciliation_required"],
        true
    );
    let mut blocked = launch_request("shell", &["echo"], "1048576");
    blocked["required_disk_bytes"] = json!((1u64 << 30).to_string());
    assert_eq!(
        control
            .request(
                "workload.launch_reserved_shell_resources_v1",
                blocked.clone()
            )
            .unwrap_err()["code"],
        "BUSY"
    );
    drop(root);
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        if control.request("system.snapshot", json!({})).unwrap()["reconciliation_required"]
            == false
        {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "test root did not leave reconciliation"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
    common::wait_for_cpu_headroom(&mut control, Duration::from_secs(15));
    let next = control
        .request("workload.launch_reserved_shell_resources_v1", blocked)
        .expect("capacity is available after exit");
    control
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": next["workload_id"]}),
        )
        .unwrap();
}

#[cfg(unix)]
#[test]
#[ignore]
fn detached_child_fixture() {
    if let Ok(delay) = std::env::var("IYAGI_DETACHED_DELAY_MS") {
        std::fs::write(
            std::env::var_os("IYAGI_DETACHED_PID").unwrap(),
            std::process::id().to_string(),
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(delay.parse().unwrap()));
    }
    assert!(
        unsafe { libc::setsid() } > 0,
        "fixture must enter a separate session"
    );
    std::fs::write(
        std::env::var_os("IYAGI_DETACHED_PID").unwrap(),
        std::process::id().to_string(),
    )
    .unwrap();
    if let Some(marker) = std::env::var_os("IYAGI_DETACHED_MARKER") {
        std::fs::write(marker, "detached").unwrap();
    }
    let hold = std::env::var("IYAGI_DETACHED_HOLD_SECS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(30);
    std::thread::sleep(Duration::from_secs(hold));
}

#[cfg(unix)]
#[test]
fn observed_child_detaching_after_restart_keeps_admission_blocked() {
    struct OwnedChild(term_contracts::ids::ProcessIdentity);
    impl Drop for OwnedChild {
        fn drop(&mut self) {
            if term_platform::identity::process_identity(self.0.pid)
                .is_some_and(|live| live.same_process(&self.0))
            {
                unsafe {
                    libc::kill(self.0.pid as i32, libc::SIGKILL);
                }
            }
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("pid");
    let marker = dir.path().join("detached");
    let config = || Some(common::relaxed_admission(json!({})));
    let mut daemon = DaemonProc::spawn_placement_fixture("detach-after-restart", config());
    let data_dir = daemon.data_dir.clone();
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let mut request = launch_request("shell", &[], "1048576");
    request["program"] = json!("/bin/sh");
    request["argv"] = json!(["-c", "trap '' HUP; \"$FIXTURE\" --exact detached_child_fixture --ignored >/dev/null 2>&1 & sleep 2; exit 0"]);
    request["env_overrides"] = json!({"IYAGI_DETACHED_PID": pid_file, "IYAGI_DETACHED_MARKER": marker, "IYAGI_DETACHED_DELAY_MS": "6000", "FIXTURE": std::env::current_exe().unwrap()});
    request["required_disk_bytes"] = json!((6u64 << 30).to_string());
    client
        .request("workload.launch_reserved_shell_resources_v1", request)
        .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(8);
    let child_pid = loop {
        if let Ok(text) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = text.parse::<u32>() {
                break pid;
            }
        }
        assert!(
            std::time::Instant::now() < deadline,
            "fixture did not start"
        );
        std::thread::sleep(Duration::from_millis(30));
    };
    let child =
        OwnedChild(term_platform::identity::process_identity(child_pid).expect("child identity"));
    assert_ne!(unsafe { libc::getsid(child_pid as i32) }, child_pid as i32);
    std::thread::sleep(Duration::from_secs(3));
    daemon.kill();
    let restarted =
        DaemonProc::spawn_placement_fixture_on(data_dir, "detach-after-restart-again", config());
    let (mut control, _) = Client::control(&restarted.endpoint, &restarted.token);
    assert_eq!(
        control.request("system.snapshot", json!({})).unwrap()["reconciliation_required"],
        true
    );
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while !marker.exists() {
        assert!(
            std::time::Instant::now() < deadline,
            "fixture did not detach"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(unsafe { libc::getsid(child_pid as i32) }, child_pid as i32);
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!(
        control.request("system.snapshot", json!({})).unwrap()["reconciliation_required"],
        true
    );
    drop(child);
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while control.request("system.snapshot", json!({})).unwrap()["reconciliation_required"] != false
    {
        assert!(
            std::time::Instant::now() < deadline,
            "child did not leave reconciliation"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(unix)]
#[test]
fn observed_detached_child_survives_force_stop_timeout_without_releasing_reservation() {
    struct OwnedChild(term_contracts::ids::ProcessIdentity);
    impl Drop for OwnedChild {
        fn drop(&mut self) {
            if term_platform::identity::process_identity(self.0.pid)
                .is_some_and(|live| live.same_process(&self.0))
            {
                unsafe {
                    libc::kill(self.0.pid as i32, libc::SIGKILL);
                }
            }
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("detached-pid");
    let daemon = DaemonProc::spawn_placement_fixture(
        "detached-timeout",
        Some(common::relaxed_admission(
            json!({"timing_ms": {"stop_grace": 1}}),
        )),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let mut request = launch_request("shell", &[], "1048576");
    request["program"] = json!("/bin/sh");
    request["argv"] = json!(["-c", "trap '' HUP; \"$FIXTURE\" --exact detached_child_fixture --ignored >/dev/null 2>&1 & sleep 2; exit 0"]);
    request["env_overrides"] = json!({"IYAGI_DETACHED_PID": pid_file, "IYAGI_DETACHED_HOLD_SECS": "70", "FIXTURE": std::env::current_exe().unwrap()});
    request["required_disk_bytes"] = json!((6u64 << 30).to_string());
    let running = client
        .request("workload.launch_reserved_shell_resources_v1", request)
        .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(8);
    let child_pid = loop {
        if let Ok(text) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = text.parse::<u32>() {
                break pid;
            }
        }
        assert!(
            std::time::Instant::now() < deadline,
            "fixture did not start"
        );
        std::thread::sleep(Duration::from_millis(30));
    };
    let child =
        OwnedChild(term_platform::identity::process_identity(child_pid).expect("child identity"));
    std::thread::sleep(Duration::from_secs(4));
    client.request("workload.cancel", json!({"request_id": common::uuid_v4(), "workload_id": running["workload_id"], "force": true})).unwrap();
    // With a 1 ms grace period, the force-stop ladder finishes in just over
    // 5 seconds plus 3 × 10 seconds; check after that deadline.
    std::thread::sleep(Duration::from_secs(38));
    assert!(term_platform::identity::process_identity(child_pid).is_some());
    wait_journal_available(&mut client, 2u64 << 30);
    drop(child);
    common::wait_workload_state(
        &mut client,
        &running["workload_id"],
        &["CANCELLED"],
        Duration::from_secs(10),
    );
    wait_journal_available(&mut client, 8u64 << 30);
}

#[cfg(unix)]
#[test]
fn observed_detached_child_releases_reservation_when_it_exits() {
    struct OwnedChild(term_contracts::ids::ProcessIdentity);
    impl Drop for OwnedChild {
        fn drop(&mut self) {
            if term_platform::identity::process_identity(self.0.pid)
                .is_some_and(|live| live.same_process(&self.0))
            {
                unsafe {
                    libc::kill(self.0.pid as i32, libc::SIGKILL);
                }
            }
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("detached-pid");
    let daemon = DaemonProc::spawn_placement_fixture(
        "detached-release",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let mut request = launch_request("shell", &[], "1048576");
    request["program"] = json!("/bin/sh");
    request["argv"] = json!(["-c", "trap '' HUP; \"$FIXTURE\" --exact detached_child_fixture --ignored >/dev/null 2>&1 & sleep 2; exit 0"]);
    request["env_overrides"] =
        json!({"IYAGI_DETACHED_PID": pid_file, "FIXTURE": std::env::current_exe().unwrap()});
    request["required_disk_bytes"] = json!((6u64 << 30).to_string());
    let running = client
        .request("workload.launch_reserved_shell_resources_v1", request)
        .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(8);
    let child_pid = loop {
        if let Ok(text) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = text.parse::<u32>() {
                break pid;
            }
        }
        assert!(
            std::time::Instant::now() < deadline,
            "fixture did not start"
        );
        std::thread::sleep(Duration::from_millis(30));
    };
    let child =
        OwnedChild(term_platform::identity::process_identity(child_pid).expect("child identity"));
    std::thread::sleep(Duration::from_secs(4));
    wait_journal_available(&mut client, 2u64 << 30);
    let info = client.request("host.info", json!({})).unwrap();
    let snapshot = client.request("system.snapshot", json!({})).unwrap();
    assert_relaxed_placement(&info, &snapshot["host"], 1_048_576, 1, 1);
    client.request("workload.cancel", json!({"request_id": common::uuid_v4(), "workload_id": running["workload_id"], "force": true})).unwrap();
    std::thread::sleep(Duration::from_secs(1));
    wait_journal_available(&mut client, 2u64 << 30);
    drop(child);
    common::wait_workload_state(
        &mut client,
        &running["workload_id"],
        &["CANCELLED"],
        Duration::from_secs(10),
    );
    wait_journal_available(&mut client, 8u64 << 30);
    let info = client.request("host.info", json!({})).unwrap();
    let snapshot = client.request("system.snapshot", json!({})).unwrap();
    assert_relaxed_placement(&info, &snapshot["host"], 0, 0, 0);
}

#[cfg(unix)]
#[test]
fn observed_detached_child_holds_reservation_across_restart_until_exit() {
    struct OwnedChild(term_contracts::ids::ProcessIdentity);
    impl Drop for OwnedChild {
        fn drop(&mut self) {
            if term_platform::identity::process_identity(self.0.pid)
                .is_some_and(|live| live.same_process(&self.0))
            {
                unsafe {
                    libc::kill(self.0.pid as i32, libc::SIGKILL);
                }
            }
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("detached-pid");
    let root_file = dir.path().join("root-pid");
    let config = || Some(common::relaxed_admission(json!({})));
    let mut daemon = DaemonProc::spawn_placement_fixture("detached-reserved", config());
    let data_dir = daemon.data_dir.clone();
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let mut request = launch_request("shell", &[], "1048576");
    request["program"] = json!("/bin/sh");
    request["argv"] = json!(["-c", "trap '' HUP; printf '%s' $$ > \"$ROOT_PID\"; \"$FIXTURE\" --exact detached_child_fixture --ignored >/dev/null 2>&1 & sleep 2; exit 0"]);
    request["env_overrides"] = json!({"IYAGI_DETACHED_PID": pid_file, "ROOT_PID": root_file, "FIXTURE": std::env::current_exe().unwrap()});
    request["required_disk_bytes"] = json!((6u64 << 30).to_string());
    let running = client
        .request("workload.launch_reserved_shell_resources_v1", request)
        .unwrap();
    let read_pid = |path: &std::path::Path| {
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        loop {
            if let Ok(value) = std::fs::read_to_string(path) {
                if let Ok(pid) = value.parse::<u32>() {
                    break pid;
                }
            }
            assert!(
                std::time::Instant::now() < deadline,
                "fixture did not start"
            );
            std::thread::sleep(Duration::from_millis(30));
        }
    };
    let root = read_pid(&root_file);
    let child_pid = read_pid(&pid_file);
    let child =
        OwnedChild(term_platform::identity::process_identity(child_pid).expect("child identity"));
    assert_eq!(unsafe { libc::getsid(child_pid as i32) }, child_pid as i32);
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while term_platform::identity::process_identity(root).is_some() {
        assert!(std::time::Instant::now() < deadline, "root did not exit");
        std::thread::sleep(Duration::from_millis(50));
    }
    std::thread::sleep(Duration::from_secs(3));
    wait_journal_available(&mut client, 2u64 << 30);
    client.request("workload.cancel", json!({"request_id": common::uuid_v4(), "workload_id": running["workload_id"], "force": true})).unwrap();
    std::thread::sleep(Duration::from_secs(2));
    wait_journal_available(&mut client, 2u64 << 30);
    daemon.kill();
    let mut restarted =
        DaemonProc::spawn_placement_fixture_on(data_dir.clone(), "detached-restart", config());
    let (mut control, _) = Client::control(&restarted.endpoint, &restarted.token);
    assert_eq!(
        control.request("system.snapshot", json!({})).unwrap()["reconciliation_required"],
        true
    );
    restarted.kill();
    let again =
        DaemonProc::spawn_placement_fixture_on(data_dir, "detached-restart-again", config());
    let (mut control, _) = Client::control(&again.endpoint, &again.token);
    assert_eq!(
        control.request("system.snapshot", json!({})).unwrap()["reconciliation_required"],
        true
    );
    drop(child);
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while control.request("system.snapshot", json!({})).unwrap()["reconciliation_required"] != false
    {
        assert!(
            std::time::Instant::now() < deadline,
            "detached child did not leave reconciliation"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
    common::wait_for_cpu_headroom(&mut control, Duration::from_secs(15));
    let mut next = launch_request("shell", &["echo"], "1048576");
    next["required_disk_bytes"] = json!((3u64 << 30).to_string());
    let started = control
        .request("workload.launch_reserved_shell_resources_v1", next)
        .expect("capacity returns after child exit");
    control
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": started["workload_id"]}),
        )
        .unwrap();
}

#[cfg(unix)]
#[test]
fn reserved_shell_descendant_holds_disk_through_cancel_and_restarts() {
    struct OwnedChild(term_contracts::ids::ProcessIdentity);
    impl Drop for OwnedChild {
        fn drop(&mut self) {
            if term_platform::identity::process_identity(self.0.pid)
                .is_some_and(|live| live.same_process(&self.0))
            {
                unsafe {
                    libc::kill(self.0.pid as i32, libc::SIGKILL);
                }
            }
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let root_file = dir.path().join("root");
    let child_file = dir.path().join("child");
    let config = || Some(common::relaxed_admission(json!({})));
    let mut daemon = DaemonProc::spawn_placement_fixture("descendant", config());
    let data_dir = daemon.data_dir.clone();
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let mut request = launch_request("shell", &[], "1048576");
    request["program"] = json!("/bin/sh");
    request["argv"] = json!(["-c", "trap '' HUP; printf '%s' $$ > \"$ROOT_FILE\"; sleep 30 & printf '%s' $! > \"$CHILD_FILE\"; sleep 0.5; exit 0"]);
    request["env_overrides"] = json!({"ROOT_FILE": root_file, "CHILD_FILE": child_file});
    request["required_disk_bytes"] = json!((6u64 << 30).to_string());
    let running = client
        .request("workload.launch_reserved_shell_resources_v1", request)
        .expect("reserved shell");
    let read_pid = |path: &std::path::Path| {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            if let Ok(value) = std::fs::read_to_string(path) {
                if let Ok(pid) = value.parse::<u32>() {
                    break pid;
                }
            }
            assert!(
                std::time::Instant::now() < deadline,
                "test process did not start"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let root_pid = read_pid(&root_file);
    let child_pid = read_pid(&child_file);
    let child =
        OwnedChild(term_platform::identity::process_identity(child_pid).expect("child identity"));
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while term_platform::identity::process_identity(root_pid).is_some() {
        assert!(std::time::Instant::now() < deadline, "root did not exit");
        std::thread::sleep(Duration::from_millis(50));
    }
    std::thread::sleep(Duration::from_secs(3));
    assert!(term_platform::identity::process_identity(child_pid).is_some());
    wait_journal_available(&mut client, 2u64 << 30);
    let id = &running["workload_id"];
    client
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": id, "force": true}),
        )
        .expect("cancel");
    std::thread::sleep(Duration::from_secs(2));
    wait_journal_available(&mut client, 2u64 << 30);
    assert!(term_platform::identity::process_identity(child_pid).is_some());
    daemon.kill();
    let mut second =
        DaemonProc::spawn_placement_fixture_on(data_dir.clone(), "descendant-restart", config());
    let (mut control, _) = Client::control(&second.endpoint, &second.token);
    assert_eq!(
        control.request("system.snapshot", json!({})).unwrap()["reconciliation_required"],
        true
    );
    second.kill();
    let third =
        DaemonProc::spawn_placement_fixture_on(data_dir, "descendant-restart-again", config());
    let (mut control, _) = Client::control(&third.endpoint, &third.token);
    assert_eq!(
        control.request("system.snapshot", json!({})).unwrap()["reconciliation_required"],
        true
    );
    drop(child);
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        if control.request("system.snapshot", json!({})).unwrap()["reconciliation_required"]
            == false
        {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "child did not leave reconciliation"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
    common::wait_for_cpu_headroom(&mut control, Duration::from_secs(15));
    let mut next = launch_request("shell", &["echo"], "1048576");
    next["required_disk_bytes"] = json!((3u64 << 30).to_string());
    let started = control
        .request("workload.launch_reserved_shell_resources_v1", next)
        .expect("reservation after descendant exit");
    control
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": started["workload_id"]}),
        )
        .unwrap();
}

#[test]
fn full_managed_queue_rejects_without_creating_a_phantom_workload() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "queue-full",
        Some(common::relaxed_admission(json!({
            "limits": {"managed_concurrency": 1, "queued_workloads": 1}
        }))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let running = client
        .request(
            "workload.launch_reserved_shell",
            launch_request("shell", &["echo"], "1048576"),
        )
        .unwrap();
    common::ensure_running(&mut client, &running, Duration::from_secs(10));
    let second = launch_request("managed", &["echo"], "1048576");
    let queued = client.request("workload.launch", second.clone()).unwrap();
    assert_eq!(queued["state"], "QUEUED");
    let replay = client
        .request("workload.launch", second)
        .expect("a recorded request remains replayable while full");
    assert_eq!(replay["workload_id"], queued["workload_id"]);
    let third = launch_request("managed", &["echo"], "1048576");
    let error = client
        .request("workload.launch", third.clone())
        .expect_err("full queue must reject");
    assert_eq!(error["code"], "QUEUE_FULL");
    let snapshot = client.request("system.snapshot", json!({})).unwrap();
    assert_eq!(snapshot["workloads"].as_array().unwrap().len(), 2);
    client
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": queued["workload_id"]}),
        )
        .unwrap();
    let retry = client
        .request("workload.launch", third)
        .expect("same request may be retried after capacity returns");
    assert_eq!(retry["state"], "QUEUED");
    for workload in [&retry, &running] {
        client
            .request(
                "workload.cancel",
                json!({"request_id": common::uuid_v4(), "workload_id": workload["workload_id"]}),
            )
            .unwrap();
    }
}

#[test]
fn resources_rpc_reserves_gpu_memory_cpu_and_disk_together() {
    let daemon = DaemonProc::spawn_placement_gpu_fixture(
        "disk-gpu",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let mut request = launch_request("shell", &["echo"], "1048576");
    request["required_disk_bytes"] = json!((1u64 << 30).to_string());
    request["require_gpu"] = json!(true);
    let outcome = client
        .request(
            "workload.launch_reserved_shell_resources_v1",
            request.clone(),
        )
        .expect("combined reservation");
    assert_eq!(outcome["gpu_device_id"], "mock-gpu-0");
    assert_eq!(
        outcome["disk_reservation"]["bytes"],
        (1u64 << 30).to_string()
    );
    assert_eq!(outcome["effective_policy"]["reservation_bytes"], "1048576");
    assert_eq!(
        outcome["effective_policy"]["cpu_slots"],
        request["policy"]["cpu_slots"]
    );
    let mut competing = launch_request("shell", &["echo"], "1048576");
    competing["required_disk_bytes"] = json!((1u64 << 30).to_string());
    competing["require_gpu"] = json!(true);
    let gpu_error = client
        .request(
            "workload.launch_reserved_shell_resources_v1",
            competing.clone(),
        )
        .unwrap_err();
    assert_eq!(gpu_error["code"], "BUSY");
    assert_eq!(
        gpu_error["details"]["reason_code"],
        "PLACEMENT_GPU_INSUFFICIENT"
    );
    let info = client.request("host.info", json!({})).unwrap();
    assert_eq!(info["gpu_placement_v1"]["available"], 0);
    assert_eq!(
        info["journal_disk_placement_v1"]["available_bytes"],
        (7u64 << 30).to_string()
    );
    let id = &outcome["workload_id"];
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
    wait_journal_available(&mut client, 8u64 << 30);
    competing["required_disk_bytes"] = json!((9u64 << 30).to_string());
    let disk_error = client
        .request(
            "workload.launch_reserved_shell_resources_v1",
            competing.clone(),
        )
        .unwrap_err();
    assert_eq!(disk_error["code"], "BUSY");
    assert_eq!(
        disk_error["details"]["reason_code"],
        "PLACEMENT_DISK_INSUFFICIENT"
    );
    let info = client.request("host.info", json!({})).unwrap();
    assert_eq!(info["gpu_placement_v1"]["available"], 1);
    assert_eq!(
        info["journal_disk_placement_v1"]["available_bytes"],
        (8u64 << 30).to_string()
    );
    competing["required_disk_bytes"] = json!((1u64 << 30).to_string());
    let next = client
        .request("workload.launch_reserved_shell_resources_v1", competing)
        .expect("all resources reusable");
    client
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": next["workload_id"]}),
        )
        .expect("cancel");
}

#[cfg(unix)]
fn fake_nvidia_smi(dir: &std::path::Path, body: &str) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join("nvidia-smi");
    std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    path
}

#[cfg(unix)]
fn assert_gpu_probe_reaped(pid: libc::pid_t) {
    assert!(pid > 1);
    assert_eq!(
        unsafe { libc::kill(pid, 0) },
        -1,
        "probe {pid} still exists"
    );
    assert_eq!(
        std::io::Error::last_os_error().raw_os_error(),
        Some(libc::ESRCH)
    );
}

#[cfg(unix)]
#[test]
fn output_limit_reaps_a_live_gpu_probe_and_allows_the_next_query() {
    let dir = tempfile::tempdir().unwrap();
    let executable = fake_nvidia_smi(
        dir.path(),
        r#"if [ -f "$0.pid" ]; then
    echo 'GPU-8932f937-d72c-4106-c12f-20bd9faed9f6, Disabled'
    exit 0
fi
trap '' TERM
echo $$ > "$0.pid"
printf '%65537s' ''
exec /bin/sleep 20"#,
    );
    let daemon = DaemonProc::spawn_placement_nvidia_fixture(
        "nvidia-output-limit",
        Some(common::relaxed_admission(json!({}))),
        &executable,
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    // Exceed 64 KiB by one byte and keep stdout open. The probe must be
    // reaped before the normal two-second query timeout can mask a leak.
    let info = client
        .request_timeout("host.info", json!({}), Duration::from_millis(1500))
        .expect("output overflow waited for the query timeout")
        .expect("host.info failed");
    assert!(info.get("gpu_placement_v1").is_none());
    let pid = std::fs::read_to_string(executable.with_extension("pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_gpu_probe_reaped(pid);
    let recovered = client.request("host.info", json!({})).unwrap();
    assert_eq!(recovered["gpu_placement_v1"]["available"], 1);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn sigterm_reaps_an_in_flight_gpu_probe_before_daemon_exit() {
    let dir = tempfile::tempdir().unwrap();
    let executable = fake_nvidia_smi(
        dir.path(),
        r#"trap '' TERM
/bin/sleep 20 &
echo $! > "$0.child"
echo $$ > "$0.pid"
wait"#,
    );
    let mut daemon = DaemonProc::spawn_placement_nvidia_fixture(
        "nvidia-sigterm",
        Some(common::relaxed_admission(json!({}))),
        &executable,
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    client.fire("host.info", json!({}));

    let marker = executable.with_extension("pid");
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let pid = loop {
        if let Some(pid) = std::fs::read_to_string(&marker)
            .ok()
            .and_then(|s| s.trim().parse::<libc::pid_t>().ok())
        {
            break pid;
        }
        assert!(std::time::Instant::now() < deadline, "probe never started");
        std::thread::sleep(Duration::from_millis(10));
    };
    assert!(pid > 1);
    assert_eq!(unsafe { libc::kill(pid, 0) }, 0);
    let child_pid = std::fs::read_to_string(executable.with_extension("child"))
        .unwrap()
        .trim()
        .parse::<u32>()
        .unwrap();
    let descendant = term_platform::process_identity(child_pid).expect("probe child not running");
    let daemon_pid = daemon.child.id() as libc::pid_t;
    assert_eq!(unsafe { libc::kill(daemon_pid, libc::SIGTERM) }, 0);
    let status = common::wait_exit(&mut daemon.child, Duration::from_secs(10))
        .expect("daemon ignored SIGTERM");
    assert!(status.success(), "daemon exited with {status}");
    assert_gpu_probe_reaped(pid);
    // The daemon reaps the wrapper. The OS reaps the wrapper's own child.
    let deadline = std::time::Instant::now() + Duration::from_secs(1);
    while term_platform::process_identity(child_pid).is_some_and(|p| p.same_process(&descendant)) {
        assert!(
            std::time::Instant::now() < deadline,
            "probe descendant {child_pid} still running"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(unix)]
#[test]
fn fake_nvidia_smi_device_is_passed_to_the_actual_shell() {
    let dir = tempfile::tempdir().unwrap();
    let executable = fake_nvidia_smi(
        dir.path(),
        "printf '%s\\n' 'GPU-8932f937-d72c-4106-c12f-20bd9faed9f6, Disabled'",
    );
    let daemon = DaemonProc::spawn_placement_nvidia_fixture(
        "nvidia-shell",
        Some(common::relaxed_admission(json!({}))),
        &executable,
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    assert_eq!(
        client.request("host.info", json!({})).unwrap()["gpu_placement_v1"]["available"],
        1
    );
    let output = dir.path().join("cuda-visible");
    let mut request = launch_request("shell", &[], "1048576");
    request["program"] = json!("/bin/sh");
    request["argv"] = json!([
        "-c",
        "printf '%s' \"$CUDA_VISIBLE_DEVICES\" > \"$IYAGI_TEST_OUTPUT\"; exec sleep 10"
    ]);
    request["env_overrides"] = json!({"IYAGI_TEST_OUTPUT": output, "CUDA_VISIBLE_DEVICES": "0,1"});
    let launched = client
        .request("workload.launch_reserved_shell_gpu_v1", request)
        .expect("GPU shell");
    assert_eq!(
        launched["gpu_device_id"],
        "GPU-8932f937-d72c-4106-c12f-20bd9faed9f6"
    );
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while std::fs::read_to_string(&output).ok().as_deref()
        != Some("GPU-8932f937-d72c-4106-c12f-20bd9faed9f6")
        && std::time::Instant::now() < deadline
    {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(
        std::fs::read_to_string(&output).unwrap(),
        "GPU-8932f937-d72c-4106-c12f-20bd9faed9f6"
    );
    let id = &launched["workload_id"];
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
}

#[cfg(unix)]
#[test]
fn fake_nvidia_smi_no_device_or_failure_cannot_launch_a_gpu_shell() {
    for (body, code) in [("exit 0", "BUSY"), ("exit 9", "CAPABILITY_UNAVAILABLE")] {
        let dir = tempfile::tempdir().unwrap();
        let executable = fake_nvidia_smi(dir.path(), body);
        let daemon = DaemonProc::spawn_placement_nvidia_fixture(
            "nvidia-empty",
            Some(common::relaxed_admission(json!({}))),
            &executable,
        );
        let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
        common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
        let error = client
            .request(
                "workload.launch_reserved_shell_gpu_v1",
                launch_request("shell", &["echo"], "1048576"),
            )
            .expect_err("no usable GPU");
        assert_eq!(error["code"], code);
        assert!(
            client.request("system.snapshot", json!({})).unwrap()["workloads"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }
}

#[test]
fn reserved_shell_executes_with_two_cpu_slots_and_requested_memory() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "two-cpu-shell",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    loop {
        let snapshot = client
            .request("system.snapshot", json!({}))
            .expect("host snapshot");
        let host = &snapshot["host"];
        let cores = host["logical_cpu_count"].as_u64().unwrap_or(0);
        if cores < 4 {
            eprintln!("two CPU slots require at least four logical CPUs for the admission budget");
            return;
        }
        let used = host["cpu_cores_used"]["value"].as_f64();
        let quality = host["cpu_cores_used"]["quality"].as_str();
        if host["cpu_pressure"] == "NORMAL"
            && matches!(quality, Some("measured" | "estimated"))
            && used
                .is_some_and(|used| used.is_finite() && used >= 0.0 && cores as f64 - used >= 2.0)
        {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "two CPU slots never became available: {host}"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
    let mut request = launch_request("shell", &["echo"], "2147483648");
    request["policy"]["cpu_slots"] = json!(2);
    let outcome = client
        .request("workload.launch_reserved_shell", request)
        .expect("two-slot reserved shell");
    assert_eq!(outcome["state"], "RUNNING");
    assert_eq!(outcome["effective_policy"]["cpu_slots"], 2);
    assert_eq!(
        outcome["effective_policy"]["reservation_bytes"],
        "2147483648"
    );
    let id = &outcome["workload_id"];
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
}

#[test]
fn simultaneous_clients_cannot_both_reserve_the_last_slot() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "atomic-shell-race",
        Some(common::relaxed_admission(json!({
            "limits": {"managed_concurrency": 1}
        }))),
    );
    let (mut first, _) = Client::control(&daemon.endpoint, &daemon.token);
    let (second, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut first, Duration::from_secs(15));
    let barrier = Arc::new(Barrier::new(3));
    let spawn = |mut client: Client, barrier: Arc<Barrier>| {
        std::thread::spawn(move || {
            let request = launch_request("shell", &["echo"], "1048576");
            barrier.wait();
            client.request("workload.launch_reserved_shell", request)
        })
    };
    let first = spawn(first, Arc::clone(&barrier));
    let second = spawn(second, Arc::clone(&barrier));
    barrier.wait();
    let results = [first.join().unwrap(), second.join().unwrap()];
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let ids: Vec<_> = results
        .iter()
        .filter_map(|result| result.as_ref().ok())
        .filter_map(|result| result.get("workload_id"))
        .cloned()
        .collect();
    for id in &ids {
        let _ = control.request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": id}),
        );
    }
    for id in &ids {
        let _ = common::wait_workload_state(
            &mut control,
            id,
            &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
            Duration::from_secs(10),
        );
    }
    let running = results
        .iter()
        .filter(|result| {
            result
                .as_ref()
                .is_ok_and(|value| value["state"] == "RUNNING")
        })
        .count();
    assert_eq!(
        running, 1,
        "exactly one client must reserve the last slot: {results:?}"
    );
    for result in results {
        match result {
            Ok(value) => {
                assert!(
                    value["state"] == "RUNNING" || value["state"] == "QUEUED",
                    "unexpected launch state: {value}"
                );
                assert_eq!(value["effective_policy"]["reservation_bytes"], "1048576");
                assert_eq!(value["effective_policy"]["cpu_slots"], 1);
            }
            Err(error) => assert!(
                matches!(
                    error["code"].as_str(),
                    Some(
                        "CAPABILITY_UNAVAILABLE"
                            | "INVALID_ARGUMENT"
                            | "BUSY"
                            | "RESOURCE_UNSCHEDULABLE"
                    )
                ),
                "unexpected rejection: {error}"
            ),
        }
    }
}

#[test]
fn required_atomic_shell_cannot_start_when_managed_slot_is_reserved() {
    let daemon = DaemonProc::spawn(
        "atomic-shell-placement",
        Some(common::relaxed_admission(json!({
            "limits": {"managed_concurrency": 1}
        }))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    // Only the real daemon can start a managed workload, so the CPU reading is
    // the host's: on a 3-core runner it stays busy until the other tests end.
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(120));
    let managed = client
        .request(
            "workload.launch",
            launch_request("managed", &["echo"], "1048576"),
        )
        .expect("managed workload must start and hold the only admission slot");
    common::ensure_running(&mut client, &managed, Duration::from_secs(10));

    let requested = launch_request("shell", &["echo"], "1048576");
    let result = client.request("workload.launch_reserved_shell", requested);

    // Clean up before checking the result, including on the expected red path.
    let mut started = vec![managed["workload_id"].clone()];
    if let Ok(value) = &result {
        if value["workload_id"].is_string() {
            started.push(value["workload_id"].clone());
        }
    }
    for workload_id in &started {
        let _ = client.request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": workload_id}),
        );
    }
    for workload_id in &started {
        let _ = common::wait_workload_state(
            &mut client,
            workload_id,
            &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
            Duration::from_secs(10),
        );
    }
    match result {
        Ok(value) => assert_eq!(
            value["state"], "QUEUED",
            "unreserved shell started: {value}"
        ),
        Err(error) => assert!(
            matches!(
                error["code"].as_str(),
                Some(
                    "CAPABILITY_UNAVAILABLE"
                        | "INVALID_ARGUMENT"
                        | "BUSY"
                        | "RESOURCE_UNSCHEDULABLE"
                )
            ),
            "unexpected rejection: {error}"
        ),
    }
}

#[test]
fn ordinary_shell_remains_available_when_managed_slot_is_reserved() {
    let daemon = DaemonProc::spawn(
        "manual-shell-bypasses-managed-slot",
        Some(common::relaxed_admission(json!({
            "limits": {"managed_concurrency": 1}
        }))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let managed = client
        .request(
            "workload.launch",
            launch_request("managed", &["echo"], "1048576"),
        )
        .expect("managed launch");
    common::ensure_running(&mut client, &managed, Duration::from_secs(10));
    let shell = client
        .request(
            "workload.launch",
            launch_request("shell", &["echo"], "1048576"),
        )
        .expect("manual shell launch");
    for workload in [&managed, &shell] {
        let id: &Value = &workload["workload_id"];
        let _ = client.request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": id}),
        );
        let _ = common::wait_workload_state(
            &mut client,
            id,
            &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
            Duration::from_secs(10),
        );
    }
    assert_eq!(shell["state"], "RUNNING");
}

#[test]
fn launch_schema_rejects_unknown_nested_resource_fields_even_without_gpu_in_name() {
    let daemon = DaemonProc::spawn(
        "schema-resources",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut outcomes = Vec::new();
    for method in [
        "workload.launch",
        "workload.launch_reserved_shell",
        "workload.launch_reserved_shell_arch",
    ] {
        for scenario in 0..3 {
            let mut request = launch_request("shell", &["echo"], "1048576");
            if scenario == 0 {
                request["executor"] =
                    json!({"kind": "local", "accelerator": {"devices": ["cuda"]}});
            } else if scenario == 1 {
                request["policy"]["accelerator"] = json!({"devices": ["cuda"]});
            } else {
                request["claude_provider"] = json!({"kind": "zai_coding_plan", "main_model": "glm-5.4", "accelerator": {"devices": ["cuda"]}});
            }
            if method.ends_with("_arch") {
                request["required_architecture"] = json!(std::env::consts::ARCH);
            }
            let result = client.request(method, request);
            if let Ok(value) = &result {
                let id = &value["workload_id"];
                let _ = client.request(
                    "workload.cancel",
                    json!({"request_id": common::uuid_v4(), "workload_id": id}),
                );
                common::wait_workload_state(
                    &mut client,
                    id,
                    &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
                    Duration::from_secs(10),
                );
            }
            outcomes.push((method, scenario, result));
        }
    }
    for (method, scenario, result) in outcomes {
        let error = result.expect_err("unsupported nested field must not be ignored");
        assert_eq!(
            error["code"], "INVALID_ARGUMENT",
            "method={method}, scenario={scenario}"
        );
    }
    let snapshot = client
        .request("system.snapshot", json!({}))
        .expect("snapshot");
    assert!(snapshot["workloads"].as_array().unwrap().is_empty());
}

#[test]
fn nested_gpu_requirements_are_rejected_before_launch() {
    let daemon = DaemonProc::spawn("nested-gpu", Some(common::relaxed_admission(json!({}))));
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let methods = [
        "workload.launch",
        "workload.launch_reserved_shell",
        "workload.launch_reserved_shell_arch",
    ];
    let mut outcomes = Vec::new();
    for method in methods {
        for scenario in 0..3 {
            let mut request = launch_request("shell", &["echo"], "1048576");
            match scenario {
                0 => request["policy"]["resources"] = json!({"accelerators": [{"GPU_count": 1}]}),
                1 => request["requirements"] = json!([{ "limits": [{"requireGpu": true}] }]),
                _ => request["metadata"] = json!({"env_overrides": {"gpu_count": 1}}),
            }
            if method.ends_with("_arch") {
                request["required_architecture"] = json!(std::env::consts::ARCH);
            }
            let result = client.request(method, request);
            if let Ok(value) = &result {
                let id = &value["workload_id"];
                let _ = client.request(
                    "workload.cancel",
                    json!({"request_id": common::uuid_v4(), "workload_id": id}),
                );
                common::wait_workload_state(
                    &mut client,
                    id,
                    &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
                    Duration::from_secs(10),
                );
            }
            outcomes.push((method, scenario, result));
        }
    }
    for (method, scenario, result) in outcomes {
        let error = result.expect_err("nested GPU requirement must not be ignored");
        assert_eq!(
            error["code"], "INVALID_ARGUMENT",
            "method={method}, scenario={scenario}"
        );
    }
    let snapshot = client
        .request("system.snapshot", json!({}))
        .expect("snapshot");
    assert!(snapshot["workloads"].as_array().unwrap().is_empty());
}

#[test]
fn ordinary_launch_rejects_unrecognised_gpu_fields_without_starting_a_workload() {
    let daemon = DaemonProc::spawn(
        "unknown-gpu-ordinary",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut outcomes = Vec::new();
    for mode in ["shell", "managed"] {
        for nested in [false, true] {
            for field in ["gpu_devices", "requiredGPUCount"] {
                let mut request = launch_request(mode, &["echo"], "1048576");
                if nested {
                    request["policy"][field] = json!(1);
                } else {
                    request[field] = json!(1);
                }
                let result = client.request("workload.launch", request);
                if let Ok(value) = &result {
                    let id = &value["workload_id"];
                    let _ = client.request(
                        "workload.cancel",
                        json!({"request_id": common::uuid_v4(), "workload_id": id}),
                    );
                    common::wait_workload_state(
                        &mut client,
                        id,
                        &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
                        Duration::from_secs(10),
                    );
                }
                outcomes.push((mode, nested, field, result));
            }
        }
    }
    for (mode, nested, field, result) in outcomes {
        let error = result.expect_err("GPU requirements must not be ignored");
        assert_eq!(
            error["code"], "INVALID_ARGUMENT",
            "mode={mode}, nested={nested}, field={field}"
        );
    }
    let snapshot = client
        .request("system.snapshot", json!({}))
        .expect("snapshot");
    assert!(snapshot["workloads"].as_array().unwrap().is_empty());
    let mut plain = launch_request("shell", &["echo", "gpu_count"], "1048576");
    plain["env_overrides"]["GPU_MODE"] = json!("gpu_count is a string value");
    let launched = client
        .request("workload.launch", plain)
        .expect("environment variable is not a placement requirement");
    let id = &launched["workload_id"];
    let _ = client.request(
        "workload.cancel",
        json!({"request_id": common::uuid_v4(), "workload_id": id}),
    );
    common::wait_workload_state(
        &mut client,
        id,
        &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
        Duration::from_secs(10),
    );
}

#[test]
fn concurrent_unknown_gpu_requirements_cannot_launch_reserved_shells() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "unknown-gpu-requests",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut first, _) = Client::control(&daemon.endpoint, &daemon.token);
    let (second, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut first, Duration::from_secs(15));
    let barrier = Arc::new(Barrier::new(3));
    let spawn = |mut client: Client, nested: bool, barrier: Arc<Barrier>| {
        std::thread::spawn(move || {
            let mut request = launch_request("shell", &["echo"], "1048576");
            if nested {
                request["policy"]["gpu_devices"] = json!(1);
                request["required_architecture"] = json!(std::env::consts::ARCH);
            } else {
                request["gpu_devices"] = json!(1);
            }
            barrier.wait();
            client.request(
                if nested {
                    "workload.launch_reserved_shell_arch"
                } else {
                    "workload.launch_reserved_shell"
                },
                request,
            )
        })
    };
    let first = spawn(first, false, Arc::clone(&barrier));
    let second = spawn(second, true, Arc::clone(&barrier));
    barrier.wait();
    let results = [first.join().unwrap(), second.join().unwrap()];
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    for value in results.iter().filter_map(|r| r.as_ref().ok()) {
        let id = &value["workload_id"];
        let _ = control.request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": id}),
        );
        common::wait_workload_state(
            &mut control,
            id,
            &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
            Duration::from_secs(10),
        );
    }
    for result in results {
        let error = result.expect_err("an unknown GPU requirement must not be ignored");
        assert_eq!(error["code"], "INVALID_ARGUMENT");
    }
    let snapshot = control
        .request("system.snapshot", json!({}))
        .expect("snapshot");
    assert!(snapshot["workloads"].as_array().unwrap().is_empty());
}

#[test]
fn gpu_requirement_is_not_dropped_from_a_multi_resource_reserved_launch() {
    let daemon = DaemonProc::spawn("mixed-gpu", Some(common::relaxed_admission(json!({}))));
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut request = launch_request("shell", &["echo"], "2147483648");
    request["policy"]["cpu_slots"] = json!(2);
    request["policy"]["gpu_count"] = json!(1);
    request["required_architecture"] = json!(std::env::consts::ARCH);
    let error = client
        .request("workload.launch_reserved_shell_arch", request)
        .expect_err("GPU requirement must not be discarded");
    assert_eq!(error["code"], "INVALID_ARGUMENT");
    let snapshot = client
        .request("system.snapshot", json!({}))
        .expect("snapshot");
    assert!(snapshot["workloads"].as_array().unwrap().is_empty());
}

#[test]
fn gpu_requirements_are_never_ignored_by_shell_launch_methods() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "unsupported-gpu",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let methods = [
        "workload.launch",
        "workload.launch_reserved_shell",
        "workload.launch_reserved_shell_arch",
    ];
    let fields = [
        "required_gpu",
        "require_gpu",
        "requireGpu",
        "gpu",
        "gpu_count",
        "gpu_memory_bytes",
    ];
    let mut outcomes = Vec::new();
    for method in methods {
        for nested in [false, true] {
            for field in fields {
                let mut request = launch_request("shell", &["echo"], "1048576");
                if nested {
                    request["policy"][field] = json!(true);
                } else {
                    request[field] = json!(true);
                }
                if method.ends_with("_arch") {
                    request["required_architecture"] = json!(std::env::consts::ARCH);
                }
                let result = client.request(method, request);
                if let Ok(value) = &result {
                    let id = &value["workload_id"];
                    let _ = client.request(
                        "workload.cancel",
                        json!({"request_id": common::uuid_v4(), "workload_id": id}),
                    );
                    common::wait_workload_state(
                        &mut client,
                        id,
                        &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
                        Duration::from_secs(10),
                    );
                }
                outcomes.push((method, nested, field, result));
            }
        }
    }
    for (method, nested, field, result) in outcomes {
        let error = result.expect_err("GPU requirement must never launch an unreserved process");
        assert_eq!(
            error["code"], "INVALID_ARGUMENT",
            "method={method}, nested={nested}, field={field}: {error}"
        );
    }
    for value in [json!(null), json!(false), json!({})] {
        let mut request = launch_request("shell", &["echo"], "1048576");
        request["required_gpu"] = value;
        let error = client
            .request("workload.launch", request)
            .expect_err("unsupported GPU field");
        assert_eq!(error["code"], "INVALID_ARGUMENT");
    }
    let snapshot = client
        .request("system.snapshot", json!({}))
        .expect("snapshot");
    assert!(snapshot["workloads"].as_array().unwrap().is_empty());
}

#[test]
fn reserved_shell_releases_slot_on_cancel_and_replay_is_mode_bound() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "reserved-shell-replay",
        Some(common::relaxed_admission(json!({
            "limits": {"managed_concurrency": 1}
        }))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let request = launch_request("shell", &["echo"], "1048576");
    let first = client
        .request("workload.launch_reserved_shell", request.clone())
        .unwrap();
    let replay = client
        .request("workload.launch_reserved_shell", request.clone())
        .unwrap();
    assert_eq!(first["workload_id"], replay["workload_id"]);
    let conflict = client.request("workload.launch", request).unwrap_err();
    assert_eq!(conflict["code"], "REQUEST_CONFLICT");
    let id = &first["workload_id"];
    client
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": id}),
        )
        .unwrap();
    common::wait_workload_state(
        &mut client,
        id,
        &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
        Duration::from_secs(10),
    );
    let next = launch_request("shell", &["echo"], "1048576");
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let second = loop {
        match client.request("workload.launch_reserved_shell", next.clone()) {
            Ok(value) => break value,
            Err(error) if error["code"] == "BUSY" && std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50))
            }
            Err(error) => panic!("slot was not released after cancellation: {error}"),
        }
    };
    let second_id = &second["workload_id"];
    let _ = client.request(
        "workload.cancel",
        json!({"request_id": common::uuid_v4(), "workload_id": second_id}),
    );
    common::wait_workload_state(
        &mut client,
        second_id,
        &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
        Duration::from_secs(10),
    );
    assert_eq!(second["state"], "RUNNING");
}

#[test]
fn unsupported_atomic_flag_is_rejected_and_reserved_method_requires_shell_mode() {
    let daemon = DaemonProc::spawn(
        "reserved-shell-invalid",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut request = launch_request("shell", &["echo"], "1048576");
    request["atomic_placement"] = json!({"required": true});
    let error = client.request("workload.launch", request).unwrap_err();
    assert_eq!(error["code"], "INVALID_ARGUMENT");
    let managed = launch_request("managed", &["echo"], "1048576");
    let error = client
        .request("workload.launch_reserved_shell", managed)
        .unwrap_err();
    assert_eq!(error["code"], "INVALID_ARGUMENT");
}

#[test]
fn reserved_shell_releases_slot_after_natural_exit() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "reserved-shell-exit",
        Some(common::relaxed_admission(
            json!({"limits": {"managed_concurrency": 1}}),
        )),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let first = client
        .request(
            "workload.launch_reserved_shell",
            launch_request(
                "shell",
                &["exit", "--code", "0", "--delay-ms", "300"],
                "1048576",
            ),
        )
        .unwrap();
    common::wait_workload_state(
        &mut client,
        &first["workload_id"],
        &["SUCCEEDED"],
        Duration::from_secs(10),
    );
    let next = launch_request("shell", &["echo"], "1048576");
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let second = loop {
        match client.request("workload.launch_reserved_shell", next.clone()) {
            Ok(value) => break value,
            Err(error) if error["code"] == "BUSY" && std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50))
            }
            Err(error) => panic!("slot was not released after exit: {error}"),
        }
    };
    let id = &second["workload_id"];
    let _ = client.request(
        "workload.cancel",
        json!({"request_id": common::uuid_v4(), "workload_id": id}),
    );
    common::wait_workload_state(
        &mut client,
        id,
        &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
        Duration::from_secs(10),
    );
}

fn workload_count(client: &mut Client) -> usize {
    let snapshot = client
        .request("system.snapshot", json!({}))
        .expect("snapshot");
    snapshot["workloads"]
        .as_array()
        .expect("workloads array")
        .len()
}

/// Valid parameters for each reserved route, so a refusal can only come from
/// the connection check.
fn reserved_requests() -> Vec<(&'static str, Value)> {
    let base = || launch_request("shell", &["echo"], "1048576");
    let mut arch = base();
    arch["required_architecture"] = json!(std::env::consts::ARCH);
    let mut resources = base();
    resources["required_disk_bytes"] = json!("1048576");
    resources["require_gpu"] = json!(false);
    vec![
        ("workload.launch_reserved_shell", base()),
        ("workload.launch_reserved_shell_arch", arch),
        ("workload.launch_reserved_shell_gpu_v1", base()),
        ("workload.launch_reserved_shell_resources_v1", resources),
    ]
}

/// An automatic placement is decided on one control connection. Its reserved
/// launch names that connection (`expected_connection_id`) and the daemon runs
/// it only if the request arrives on it, so a reconnect between the client's
/// last check and the send cannot start a shell from stale placement data.
#[test]
fn a_reserved_launch_runs_only_on_the_connection_it_was_placed_on() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "placement-connection",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut placed, hello) = Client::control(&daemon.endpoint, &daemon.token);
    let placed_on = hello["connection_id"]
        .as_str()
        .expect("connection id")
        .to_string();
    common::wait_for_cpu_headroom(&mut placed, Duration::from_secs(15));
    // The bridge reconnected after placement: the launch leaves on a new connection.
    let (mut current, current_hello) = Client::control(&daemon.endpoint, &daemon.token);
    assert_ne!(current_hello["connection_id"], hello["connection_id"]);

    let mut shell_request = None;
    for (method, mut request) in reserved_requests() {
        request["expected_connection_id"] = json!(placed_on);
        let error = current.request(method, request.clone()).expect_err(method);
        assert_eq!(error["code"], "INVALID_STATE", "{method}: {error}");
        assert_eq!(
            error["details"]["reason_code"], "connection_changed",
            "{method}: {error}"
        );
        if shell_request.is_none() {
            shell_request = Some(request);
        }
    }
    assert_eq!(
        workload_count(&mut current),
        0,
        "a refused placement must not create a workload"
    );

    // The refusal recorded nothing: the same request runs on the placement's connection.
    let request = shell_request.unwrap();
    let ran = placed
        .request("workload.launch_reserved_shell", request.clone())
        .expect("the placement's own connection runs the launch");
    assert_eq!(ran["state"], "RUNNING", "{ran}");
    let mut workloads = vec![ran["workload_id"].clone()];

    // A launch bound to the connection it arrives on runs as well.
    let mut own = launch_request("shell", &["echo"], "1048576");
    own["expected_connection_id"] = current_hello["connection_id"].clone();
    let ran = current
        .request("workload.launch_reserved_shell", own)
        .expect("bound to its own connection");
    assert_eq!(ran["state"], "RUNNING", "{ran}");
    workloads.push(ran["workload_id"].clone());

    // Only reserved launches carry a placement; a malformed binding is refused.
    let mut ordinary = launch_request("shell", &["echo"], "1048576");
    ordinary["expected_connection_id"] = current_hello["connection_id"].clone();
    let error = current
        .request("workload.launch", ordinary)
        .expect_err("ordinary launch");
    assert_eq!(error["code"], "INVALID_ARGUMENT", "{error}");
    let mut malformed = launch_request("shell", &["echo"], "1048576");
    malformed["expected_connection_id"] = json!(7);
    let error = current
        .request("workload.launch_reserved_shell", malformed)
        .expect_err("non-string");
    assert_eq!(error["code"], "INVALID_ARGUMENT", "{error}");
    assert_eq!(workload_count(&mut current), 2);

    for workload_id in &workloads {
        current
            .request(
                "workload.cancel",
                json!({"request_id": common::uuid_v4(), "workload_id": workload_id}),
            )
            .expect("cancel");
        common::wait_workload_state(
            &mut current,
            workload_id,
            &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
            Duration::from_secs(10),
        );
    }
}

/// A reserved shell's measured tree is its own ledger slot's resident memory,
/// so admission keeps only the unused part of its reservation pending. When
/// the shell's root is gone its survivors are no longer measured and the
/// whole reservation counts again until they exit.
#[cfg(unix)]
#[test]
fn reserved_shell_resident_memory_offsets_only_its_own_reservation() {
    struct OwnedChild(term_contracts::ids::ProcessIdentity);
    impl Drop for OwnedChild {
        fn drop(&mut self) {
            if term_platform::identity::process_identity(self.0.pid)
                .is_some_and(|live| live.same_process(&self.0))
            {
                unsafe {
                    libc::kill(self.0.pid as i32, libc::SIGKILL);
                }
            }
        }
    }
    if slot_capacity() < 2 {
        eprintln!("two reserved shells require at least four logical CPUs");
        return;
    }
    const GIB: u64 = 1 << 30;
    let data_dir = tempfile::tempdir().expect("temp data dir").keep();
    // Pinned memory with relaxed admission (S = 1 byte): headroom = 6 GiB - P.
    std::fs::write(
        data_dir.join("fixed-memory"),
        format!("{} {}", 16 * GIB, 6 * GIB),
    )
    .unwrap();
    let daemon = DaemonProc::spawn_placement_fixture_on(
        data_dir.clone(),
        "reserved-shell-resident",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));

    // 1 GiB reserved; a child touches 768 MiB and outlives the shell's root.
    let pid_file = data_dir.join("memory-pid");
    let mut first = launch_request("shell", &[], &GIB.to_string());
    first["program"] = json!("/bin/sh");
    first["argv"] = json!(["-c", "trap '' HUP; \"$FIXTURE\" memory --mib 768 --hold-ms 90000 & echo $! > \"$PID_FILE\"; sleep 12; exit 0"]);
    first["env_overrides"] = json!({"FIXTURE": common::fixture_bin(), "PID_FILE": pid_file});
    let shell = client
        .request("workload.launch_reserved_shell", first)
        .expect("first reserved shell");
    let launched = std::time::Instant::now();
    let child_pid = loop {
        if let Ok(pid) = std::fs::read_to_string(&pid_file)
            .unwrap_or_default()
            .trim()
            .parse::<u32>()
        {
            break pid;
        }
        assert!(
            launched.elapsed() < Duration::from_secs(8),
            "memory child did not start"
        );
        std::thread::sleep(Duration::from_millis(30));
    };
    let child =
        OwnedChild(term_platform::identity::process_identity(child_pid).expect("child identity"));

    // 5.5 GiB fits only while the measured 768 MiB offsets the 1 GiB.
    let second = || launch_request("shell", &["echo"], &(11 * GIB / 2).to_string());
    let reason = |error: &Value| {
        error["details"]["reason_code"]
            .as_str()
            .unwrap_or_default()
            .to_string()
    };
    let admitted = loop {
        match client.request("workload.launch_reserved_shell", second()) {
            Ok(outcome) => break outcome,
            Err(error) => {
                // CPU headroom is real telemetry; only memory is pinned.
                assert!(
                    matches!(
                        reason(&error).as_str(),
                        "WAIT_MEMORY_HEADROOM" | "PLACEMENT_CPU_HEADROOM"
                    ),
                    "{error}"
                );
                assert!(
                    launched.elapsed() < Duration::from_secs(10),
                    "measured memory never offset the reservation: {error}"
                );
                std::thread::sleep(Duration::from_millis(250));
            }
        }
    };
    assert_eq!(admitted["state"], "RUNNING", "{admitted}");
    client
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": admitted["workload_id"]}),
        )
        .unwrap();
    common::wait_workload_state(
        &mut client,
        &admitted["workload_id"],
        &["CANCELLED"],
        Duration::from_secs(10),
    );

    // The root exits: its usage leaves the snapshot, the child keeps the slot.
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while common::snapshot_workload(&mut client, &shell["workload_id"])
        .is_some_and(|summary| summary["usage"].is_object())
    {
        assert!(
            std::time::Instant::now() < deadline,
            "the shell root never stopped being observed"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(term_platform::identity::process_identity(child_pid)
        .is_some_and(|live| live.same_process(&child.0)));
    assert_eq!(
        client.request("host.info", json!({})).unwrap()["reservation_placement_v1"]["active"],
        1
    );
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let error = client
            .request("workload.launch_reserved_shell", second())
            .expect_err("unmeasured survivors keep the whole reservation pending");
        if reason(&error) == "WAIT_MEMORY_HEADROOM" {
            break;
        }
        assert_eq!(reason(&error), "PLACEMENT_CPU_HEADROOM", "{error}");
        assert!(std::time::Instant::now() < deadline, "{error}");
        std::thread::sleep(Duration::from_millis(250));
    }

    drop(child);
    let _ = client.request("workload.cancel", json!({"request_id": common::uuid_v4(), "workload_id": shell["workload_id"], "force": true}));
    common::wait_workload_state(
        &mut client,
        &shell["workload_id"],
        &["CANCELLED", "SUCCEEDED", "FAILED"],
        Duration::from_secs(15),
    );
}

/// A placement whose host sample has expired is refused before anything is
/// reserved or created, and the same request runs once a fresh sample lands.
/// The telemetry loop samples at startup and then every 10 s, so 3.5 s after
/// startup that sample is past the 3 s staleness bound and the next is due.
#[test]
fn a_reserved_shell_waits_for_a_fresh_sample_without_reserving_anything() {
    let t0 = std::time::Instant::now();
    let config = common::relaxed_admission(json!({"timing_ms": {"telemetry": 10000}}));
    let daemon = DaemonProc::spawn_placement_fixture("placement-stale", Some(config));
    let ready = std::time::Instant::now();
    assert!(
        ready - t0 < Duration::from_secs(5),
        "startup took {:?}; the stale window is not reliably testable",
        ready - t0
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    while std::time::Instant::now() < ready + Duration::from_millis(3500) {
        std::thread::sleep(Duration::from_millis(50));
    }

    // GPU placement without a provider is refused for that reason first; its
    // stale check is covered by the orchestrator unit tests.
    let routes: Vec<_> = reserved_requests()
        .into_iter()
        .filter(|(method, _)| !method.ends_with("_gpu_v1"))
        .collect();
    for (method, request) in &routes {
        let error = client.request(method, request.clone()).expect_err(method);
        assert_eq!(
            (
                error["code"].as_str(),
                error["details"]["reason_code"].as_str()
            ),
            (Some("BUSY"), Some("WAIT_TELEMETRY")),
            "{method}: {error}"
        );
    }
    assert!(
        std::time::Instant::now() < t0 + Duration::from_secs(10),
        "the refusals left the stale window"
    );
    assert_eq!(
        workload_count(&mut client),
        0,
        "a stale placement must not create a workload"
    );
    let info = client.request("host.info", json!({})).unwrap();
    let snapshot = client.request("system.snapshot", json!({})).unwrap();
    assert_relaxed_placement(&info, &snapshot["host"], 0, 0, 0);

    // The refusal recorded nothing: the same request runs after a fresh sample.
    let (method, request) = &routes[0];
    let deadline = ready + Duration::from_secs(26);
    let ran = loop {
        match client.request(method, request.clone()) {
            Ok(outcome) => break outcome,
            Err(error) => {
                let reason = error["details"]["reason_code"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string();
                assert!(
                    matches!(reason.as_str(), "WAIT_TELEMETRY" | "PLACEMENT_CPU_HEADROOM"),
                    "{error}"
                );
                assert!(
                    std::time::Instant::now() < deadline,
                    "no fresh sample admitted the launch: {error}"
                );
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    };
    assert_eq!(ran["state"], "RUNNING", "{ran}");
    client
        .request(
            "workload.cancel",
            json!({"request_id": common::uuid_v4(), "workload_id": ran["workload_id"]}),
        )
        .expect("cancel");
    common::wait_workload_state(
        &mut client,
        &ran["workload_id"],
        &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
        Duration::from_secs(10),
    );
}

/// Where the contract has `<...>`, the daemon must answer a non-empty string.
#[cfg(unix)]
fn accept_per_launch_values(actual: &mut Value, expected: &Value) {
    match (actual, expected) {
        (Value::Object(actual), Value::Object(expected)) => {
            for (key, value) in expected {
                if let Some(slot) = actual.get_mut(key) {
                    accept_per_launch_values(slot, value);
                }
            }
        }
        (slot, Value::String(text)) if text.starts_with('<') && text.ends_with('>') => {
            assert!(
                slot.as_str().is_some_and(|value| !value.is_empty()),
                "{text}: {slot}"
            );
            *slot = Value::String(text.clone());
        }
        _ => {}
    }
}

/// The daemon half of the app's reserved launch contract: what each shell
/// picker choice sends (pinned by src/features/terminal/
/// reservedLaunchContract.dom.test.tsx) runs here as is, is answered exactly
/// as the app checks, holds exactly the requested resources, and releases all
/// of them when it ends.
#[cfg(unix)]
#[test]
fn the_apps_reserved_launch_requests_hold_exactly_the_requested_resources() {
    const GIB: u64 = 1 << 30;
    let contract: Value =
        serde_json::from_str(include_str!("fixtures/reserved_shell_launch_contract.json")).unwrap();
    let data_dir = tempfile::tempdir().expect("temp data dir").keep();
    std::fs::write(
        data_dir.join("fixed-memory"),
        format!("{} {}", 64 * GIB, 48 * GIB),
    )
    .unwrap();
    std::fs::write(data_dir.join("mock-gpu"), "").unwrap();
    let daemon = DaemonProc::spawn_placement_fixture_on(
        data_dir,
        "app-contract",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let capacity = slot_capacity();
    let cwd = tempfile::tempdir().unwrap();
    let connection = client.conn_id.clone();
    let launch_params = |template: &Value| {
        let mut params = template.clone();
        params["request_id"] = json!(common::uuid_v4());
        params["cwd"] = json!(cwd.path());
        params["program"] = json!("/bin/sh");
        params["argv"] = json!([]);
        params["expected_connection_id"] = json!(connection);
        params
    };
    let over_capacity = |error: &Value, what: &str| {
        assert_eq!(error["code"], "RESOURCE_UNSCHEDULABLE", "{what}: {error}");
        assert_eq!(
            error["details"]["reason_code"], "RESOURCE_UNSCHEDULABLE",
            "{what}: {error}"
        );
    };
    let idle = |info: &Value| {
        info["reservation_placement_v1"]
            == json!({"reservation_bytes": "0", "cpu_slots": 0, "active": 0, "concurrency": DEFAULT_CONCURRENCY, "cpu_slot_capacity": slot_capacity(), "host_reserve_bytes": "1", "managed_budget_bytes": (64 * GIB).to_string()})
            && info["gpu_placement_v1"]["available"] == 1
            && info["journal_disk_placement_v1"]["available_bytes"].as_str()
                == Some((8 * GIB).to_string().as_str())
    };
    let wait_idle = |client: &mut Client, choice: &str| {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let info = client.request("host.info", json!({})).unwrap();
            if idle(&info) {
                return;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "{choice}: resources not released: {info}"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    wait_idle(&mut client, "start");
    for case in contract["cases"].as_array().unwrap() {
        let choice = case["choice"].as_str().unwrap();
        let method = case["method"].as_str().unwrap();
        let params = launch_params(&case["params"]);
        // Refusals this host must give: nothing is reserved by them.
        let other_arch = params["required_architecture"]
            .as_str()
            .is_some_and(|arch| arch != std::env::consts::ARCH);
        if other_arch || params["policy"]["cpu_slots"].as_u64().unwrap() > capacity {
            let error = client.request(method, params).expect_err(choice);
            if other_arch {
                assert_eq!(error["code"], "CAPABILITY_UNAVAILABLE", "{choice}: {error}");
            } else {
                over_capacity(&error, choice);
            }
            wait_idle(&mut client, choice);
            continue;
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(60);
        let outcome = loop {
            match client.request(method, params.clone()) {
                // Momentary load from other processes is no part of the contract.
                Err(error)
                    if matches!(
                        error["details"]["reason_code"].as_str(),
                        Some("PLACEMENT_CPU_HEADROOM" | "WAIT_TELEMETRY")
                    ) && std::time::Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(200))
                }
                other => break other,
            }
        };
        let mut outcome = outcome.unwrap_or_else(|error| panic!("{choice}: {error}"));
        let workload = outcome["workload_id"].clone();
        let expected = &case["response"];
        accept_per_launch_values(&mut outcome, expected);
        assert_eq!(&outcome, expected, "{choice}");

        let info = client.request("host.info", json!({})).unwrap();
        let disk = params["required_disk_bytes"]
            .as_str()
            .map_or(0, |bytes| bytes.parse::<u64>().unwrap());
        assert_eq!(
            info["reservation_placement_v1"],
            json!({
                "reservation_bytes": params["policy"]["reservation_bytes"], "cpu_slots": params["policy"]["cpu_slots"],
                "active": 1, "concurrency": DEFAULT_CONCURRENCY, "cpu_slot_capacity": slot_capacity(),
                "host_reserve_bytes": "1", "managed_budget_bytes": (64 * GIB).to_string(),
            }),
            "{choice}"
        );
        assert_eq!(
            info["gpu_placement_v1"]["available"],
            if expected.get("gpu_device_id").is_some() {
                0
            } else {
                1
            },
            "{choice}"
        );
        assert_eq!(
            info["journal_disk_placement_v1"]["available_bytes"],
            (8 * GIB - disk).to_string(),
            "{choice}"
        );

        client
            .request(
                "workload.cancel",
                json!({"request_id": common::uuid_v4(), "workload_id": workload}),
            )
            .expect("cancel");
        common::wait_workload_state(
            &mut client,
            &workload,
            &["CANCELLED", "SUCCEEDED", "FAILED", "INTERRUPTED"],
            Duration::from_secs(10),
        );
        wait_idle(&mut client, choice);
    }
    // The capacity host.info reports (which the app's host choice reads) is
    // admission's: one slot more is refused.
    let mut params = launch_params(&contract["cases"][0]["params"]);
    params["policy"]["cpu_slots"] = json!(capacity + 1);
    over_capacity(
        &client
            .request("workload.launch_reserved_shell", params)
            .expect_err("over capacity"),
        "over capacity",
    );
    wait_idle(&mut client, "over capacity");
}

#[test]
fn over_capacity_requests_are_unschedulable_before_cpu_headroom() {
    const GIB: u64 = 1 << 30;
    let data_dir = tempfile::tempdir().expect("temp data dir").keep();
    std::fs::write(
        data_dir.join("fixed-memory"),
        format!("{} {}", 64 * GIB, 48 * GIB),
    )
    .unwrap();
    std::fs::write(data_dir.join("fixed-cpu"), "8 8").unwrap();
    let daemon = DaemonProc::spawn_placement_fixture_on(
        data_dir,
        "over-capacity-busy-cpu",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let info = client.request("host.info", json!({})).unwrap();
    let capacity = info["reservation_placement_v1"]["cpu_slot_capacity"]
        .as_u64()
        .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let snapshot = client.request("system.snapshot", json!({})).unwrap();
        if snapshot["host"]["logical_cpu_count"] == 8
            && snapshot["host"]["cpu_cores_used"]["value"].as_f64() == Some(8.0)
        {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "fixed CPU telemetry did not become available: {}",
            snapshot["host"]
        );
        std::thread::sleep(Duration::from_millis(50));
    }

    let mut over_capacity = launch_request("shell", &["echo"], "1048576");
    over_capacity["policy"]["cpu_slots"] = json!(capacity + 1);
    let mut resources = over_capacity.clone();
    resources["required_disk_bytes"] = json!("1048576");
    for (method, request) in [
        ("workload.launch_reserved_shell", over_capacity),
        ("workload.launch_reserved_shell_resources_v1", resources),
    ] {
        let error = client.request(method, request).expect_err(method);
        assert_eq!(error["code"], "RESOURCE_UNSCHEDULABLE", "{method}: {error}");
        assert_eq!(
            error["details"]["reason_code"], "RESOURCE_UNSCHEDULABLE",
            "{method}: {error}"
        );
    }

    let mut normal = launch_request("shell", &["echo"], "1048576");
    normal["policy"]["cpu_slots"] = json!(capacity);
    let mut resources = normal.clone();
    resources["required_disk_bytes"] = json!("1048576");
    for (method, request) in [
        ("workload.launch_reserved_shell", normal),
        ("workload.launch_reserved_shell_resources_v1", resources),
    ] {
        let error = client.request(method, request).expect_err(method);
        assert_eq!(error["code"], "BUSY", "{method}: {error}");
        assert_eq!(
            error["details"]["reason_code"], "PLACEMENT_CPU_HEADROOM",
            "{method}: {error}"
        );
    }
    let info = client.request("host.info", json!({})).unwrap();
    assert_eq!(info["reservation_placement_v1"]["reservation_bytes"], "0");
    assert_eq!(info["reservation_placement_v1"]["cpu_slots"], 0);
    assert_eq!(info["reservation_placement_v1"]["active"], 0);
    assert_eq!(
        info["journal_disk_placement_v1"]["available_bytes"],
        (8 * GIB).to_string()
    );
    assert!(
        client.request("system.snapshot", json!({})).unwrap()["workloads"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn host_info_reports_the_admission_limits_used_by_app_placement() {
    const GIB: u64 = 1 << 30;
    let data_dir = tempfile::tempdir().expect("temp data dir").keep();
    std::fs::write(
        data_dir.join("fixed-memory"),
        format!("{} {}", 64 * GIB, 48 * GIB),
    )
    .unwrap();
    let daemon = DaemonProc::spawn_placement_fixture_on(
        data_dir,
        "admission-limits",
        Some(json!({
            "admission": {
                "host_reserve_min_bytes": 1073741824u64,
                "host_reserve_percent": 0,
                "managed_budget_percent": 25,
                "critical_available_percent": 0,
                "critical_available_bytes": 0,
                "warning_available_percent": 0,
                "recovery_available_percent": 0,
            }
        })),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let info = client.request("host.info", json!({})).unwrap();
    assert_eq!(
        info["reservation_placement_v1"]["host_reserve_bytes"],
        (1u64 << 30).to_string()
    );
    assert_eq!(
        info["reservation_placement_v1"]["managed_budget_bytes"],
        (16u64 << 30).to_string()
    );
}

#[test]
fn snapshot_distinguishes_reserved_and_ordinary_shells() {
    const GIB: u64 = 1 << 30;
    let data_dir = tempfile::tempdir().expect("temp data dir").keep();
    std::fs::write(
        data_dir.join("fixed-memory"),
        format!("{} {}", 64 * GIB, 48 * GIB),
    )
    .unwrap();
    let daemon = DaemonProc::spawn_placement_fixture_on(
        data_dir,
        "snapshot-reserved-flag",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    let ordinary = client
        .request(
            "workload.launch",
            launch_request("shell", &["/bin/sh"], "1048576"),
        )
        .unwrap();
    let reserved = client
        .request(
            "workload.launch_reserved_shell",
            launch_request("shell", &["/bin/sh"], "1048576"),
        )
        .unwrap();
    let snapshot = client.request("system.snapshot", json!({})).unwrap();
    let reserved_flag = |workload_id: &str| {
        snapshot["workloads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|workload| workload["workload_id"] == workload_id)
            .unwrap()["reserved"]
            .as_bool()
            .unwrap()
    };
    assert!(!reserved_flag(ordinary["workload_id"].as_str().unwrap()));
    assert!(reserved_flag(reserved["workload_id"].as_str().unwrap()));
    for outcome in [ordinary, reserved] {
        client
            .request(
                "workload.cancel",
                json!({"request_id": common::uuid_v4(), "workload_id": outcome["workload_id"]}),
            )
            .unwrap();
    }
}

#[test]
fn terminal_rpc_deadline_cancels_reserved_and_ordinary_shells_without_renewal() {
    let daemon = DaemonProc::spawn_placement_fixture(
        "shell-deadline",
        Some(common::relaxed_admission(
            json!({"limits":{"managed_concurrency":1}}),
        )),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut client, Duration::from_secs(15));
    for method in [
        "workload.launch_reserved_shell",
        "workload.launch_reserved_shell",
        "workload.launch",
    ] {
        let mut request = launch_request("shell", &["echo"], "1048576");
        request["max_duration_ms"] = json!(0);
        assert_eq!(
            client.request(method, request.clone()).unwrap_err()["code"],
            "INVALID_ARGUMENT"
        );
        request["max_duration_ms"] = json!(600);
        let first = client.request(method, request.clone()).unwrap();
        let id = &first["workload_id"];
        assert_eq!(
            client.request(method, request.clone()).unwrap()["workload_id"],
            *id
        );
        request["max_duration_ms"] = json!(60_000);
        assert_eq!(
            client.request(method, request).unwrap_err()["code"],
            "REQUEST_CONFLICT"
        );
        common::wait_workload_state(&mut client, id, &["CANCELLED"], Duration::from_secs(10));
    }
}
