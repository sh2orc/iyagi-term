//! 셸에서 도는 빌드 감지(`WorkloadSummary.heavy_task`): 실제 데몬과 셸에서
//! `cargo`라는 이름의 프로세스로 켜짐·꺼짐을 본다. 데몬은 보기만 하므로 그
//! 프로세스는 정지·양보 없이 끝까지 돈다.
#![cfg(unix)]

mod common;

use common::{b64, snapshot_workload, uuid_v4, Client, DaemonProc};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

fn type_line(control: &mut Client, session: &Value, epoch: &Value, line: &str) {
    control
        .request(
            "session.input",
            json!({
                "session_id": session,
                "epoch": epoch,
                "input_id": uuid_v4(),
                "data_b64": b64(format!("{line}\n").as_bytes()),
            }),
        )
        .expect("session.input");
}

/// `seconds` 안에 heavy_task가 `wanted`가 되는 요약(안 되면 `None`).
fn wait_heavy(
    control: &mut Client,
    workload: &Value,
    wanted: Value,
    seconds: u64,
) -> Option<Value> {
    let deadline = Instant::now() + Duration::from_secs(seconds);
    while Instant::now() < deadline {
        let summary = snapshot_workload(control, workload).expect("workload");
        if summary["heavy_task"] == wanted {
            return Some(summary);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    None
}

#[test]
#[ignore]
fn placement_fixture_daemon() {
    common::run_placement_fixture_daemon();
}

#[test]
fn a_working_build_is_reported_and_left_alone_while_an_idle_one_is_not() {
    let data_dir = tempfile::tempdir().expect("heavy task data dir").keep();
    std::fs::write(data_dir.join("fixed-cpu"), "8 0\n").expect("normal host CPU");
    std::fs::write(data_dir.join("fixed-memory"), "17179869184 8589934592\n")
        .expect("normal host memory");
    let daemon = DaemonProc::spawn_placement_fixture_on(
        data_dir,
        "heavy-task",
        Some(common::relaxed_admission(
            json!({"relief": {"auto_yield": true}}),
        )),
    );
    if std::env::var_os("IYAGI_TEST_DEBUG").is_some() {
        eprintln!("heavy-task daemon dir: {:?}", daemon.data_dir);
    }
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    common::wait_for_cpu_headroom(&mut control, Duration::from_secs(10));
    let initial = control
        .request("system.snapshot", json!({}))
        .expect("initial host");
    assert_eq!(initial["host"]["cpu_pressure"], "NORMAL");
    assert_eq!(initial["host"]["cpu_cores_used"]["value"], 0.0);
    let cargo = daemon.data_dir.join("cargo");
    std::fs::copy(common::fixture_bin(), &cargo).expect("copy fixture as cargo");
    let cargo = cargo.display();

    let launch = control
        .request(
            "workload.launch",
            json!({
                "request_id": uuid_v4(),
                "profile_id": uuid_v4(),
                "cwd": daemon.data_dir.to_string_lossy(),
                "program": "/bin/sh",
                "argv": [],
                "env_overrides": {"HISTFILE": "/dev/null"},
                "mode": "shell",
                "cols": 80,
                "rows": 24,
                "priority": 1,
                "policy": {
                    "reservation_bytes": "2147483648",
                    "cpu_slots": 1,
                    "enforcement": "observe",
                    "memory_max_bytes": null,
                    "cpu_max_cores": null,
                    "pids_max": null,
                },
            }),
        )
        .expect("launch shell");
    let (workload, session) = (&launch["workload_id"], &launch["session_id"]);
    let attach = control
        .request(
            "session.attach",
            json!({"session_id": session, "view_id": uuid_v4(), "access": "writer"}),
        )
        .expect("attach");
    let epoch = &attach["epoch"];

    // 이름만 cargo이고 일하지 않는다(빌드 잠금 대기·watch 모드).
    let marker = daemon.data_dir.join("idle-done");
    type_line(
        &mut control,
        session,
        epoch,
        &format!(
            "'{cargo}' exit --delay-ms 6000 && : > '{}'",
            marker.display()
        ),
    );
    assert!(
        wait_heavy(&mut control, workload, json!("cargo"), 6).is_none(),
        "an idle cargo was reported as working"
    );
    let deadline = Instant::now() + Duration::from_secs(20);
    while !marker.exists() {
        assert!(Instant::now() < deadline, "the idle cargo never finished");
        std::thread::sleep(Duration::from_millis(50));
    }

    let marker = daemon.data_dir.join("build-done");
    type_line(
        &mut control,
        session,
        epoch,
        &format!(
            "'{cargo}' cpu --workers 2 --duration-ms 12000 && : > '{}'",
            marker.display()
        ),
    );
    let working = wait_heavy(&mut control, workload, json!("cargo"), 11)
        .expect("a working cargo was not reported");
    assert_eq!(working["guard"]["kind"], "NONE", "{working}");
    assert_eq!(working["relief"]["kind"], "NONE", "{working}");

    // 앱은 이 이벤트로 안다(스냅샷을 다시 받지 않는다).
    let mut told = false;
    while let Some(event) = control.pop_event("workload.changed") {
        told |= event["workload_id"] == *workload && event["heavy_task"] == "cargo";
    }
    assert!(told, "the change was not announced");

    // 스스로 끝나고, 끝나면 표시가 사라진다.
    let cleared = wait_heavy(&mut control, workload, Value::Null, 30);
    assert!(cleared.is_some(), "the report outlived the build");
    assert!(marker.exists(), "the build did not finish by itself");
}
