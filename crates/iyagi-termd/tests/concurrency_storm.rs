//! B25 (spec `06-verification.md` §3): 100 managed launches competing with
//! `managed_concurrency=2`.
//!
//! At no observation may the number of active (STARTING/RUNNING/STOPPING/
//! DRAINING) workloads exceed 2 — the reservation ledger enforces the cap —
//! and all 100 must eventually run to completion with exactly one
//! side-effect process each (no lost queue entries, no double starts).
//! Retries after transient named-pipe connection loss reuse the SAME
//! request id, which the daemon resolves idempotently to one workload.

mod common;

use common::{launch_request, Client, DaemonProc, RetryClient};
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, Instant};

const TOTAL: usize = 100;

#[test]
fn b25_hundred_competing_launches_never_exceed_the_concurrency_cap() {
    let mut daemon = DaemonProc::spawn(
        "b25-storm",
        Some(common::relaxed_admission(json!({
            "limits": {
                "sessions": TOTAL as u32 + 20,
                "queued_workloads": TOTAL as u32 + 28,
                "managed_concurrency": 2
            }
        }))),
    );
    let endpoint = daemon.endpoint.clone();
    let token = daemon.token.clone();

    // Each launch runs a side-effect fixture with its OWN exclusive file:
    // the file count after the storm proves every workload started exactly
    // once (O_EXCL semantics — a duplicate run cannot create a second file,
    // a lost queue entry creates none).
    let effect_dir = tempfile::tempdir().expect("effect dir");
    let effect_root = effect_dir.path().to_path_buf();

    // Poller: sample snapshots continuously; active workloads (starting
    // included) must never exceed the cap of 2. The named-pipe connection
    // can drop transiently (mid-disconnect instance quirk) — reconnect and
    // continue; only persistent failures count.
    let stop = Arc::new(AtomicBool::new(false));
    let (violations_tx, violations_rx) = mpsc::channel::<String>();
    let poller = {
        let stop = Arc::clone(&stop);
        let endpoint = endpoint.clone();
        let token = token.clone();
        std::thread::spawn(move || {
            let mut watcher = Client::control(&endpoint, &token).0;
            let mut samples = 0u64;
            let mut max_active = 0usize;
            let mut reconnects = 0u64;
            while !stop.load(Ordering::Acquire) {
                let snapshot = match watcher.request_timeout(
                    "system.snapshot",
                    json!({}),
                    Duration::from_secs(5),
                ) {
                    Some(Ok(value)) => value,
                    // 프레임 예산 초과 BUSY는 위반이 아니다(01 §2) — 이
                    // 플랫폼에선 100 workloads가 상시 예산을 넘는다.
                    Some(Err(error))
                        if error.get("code").and_then(|c| c.as_str()) == Some("BUSY") =>
                    {
                        std::thread::sleep(Duration::from_millis(250));
                        continue;
                    }
                    Some(Err(error)) => {
                        let _ = violations_tx.send(format!("snapshot error: {error}"));
                        break;
                    }
                    None => {
                        reconnects += 1;
                        if reconnects > 10 {
                            let _ =
                                violations_tx.send("snapshot requests kept timing out".to_string());
                            break;
                        }
                        watcher = Client::control(&endpoint, &token).0;
                        continue;
                    }
                };
                let active = snapshot["workloads"]
                    .as_array()
                    .map(|list| {
                        list.iter()
                            .filter(|w| {
                                matches!(
                                    w["state"].as_str(),
                                    Some("STARTING" | "RUNNING" | "STOPPING" | "DRAINING")
                                )
                            })
                            .count()
                    })
                    .unwrap_or(0);
                samples += 1;
                max_active = max_active.max(active);
                if active > 2 {
                    let _ = violations_tx.send(format!(
                        "active count {active} exceeds the managed_concurrency cap of 2"
                    ));
                }
                std::thread::sleep(Duration::from_millis(30));
            }
            eprintln!(
                "b25: poller samples={samples} max_active={max_active} reconnects={reconnects}"
            );
            let _ = violations_tx.send(format!("DONE:max_active={max_active}"));
        })
    };

    // Launchers: 8 connections submit all 100 launches concurrently (the
    // first threads take the remainder).
    let launchers = 8;
    let per_thread = TOTAL / launchers;
    let mut handles = Vec::new();
    for t in 0..launchers {
        let count = per_thread + usize::from(t < TOTAL % launchers);
        let endpoint = endpoint.clone();
        let token = token.clone();
        let effect_root = effect_root.clone();
        handles.push(std::thread::spawn(move || {
            let mut client = RetryClient::new(&endpoint, &token);
            let mut ids = Vec::new();
            for i in 0..count {
                let file = effect_root.join(format!("effect-{t:02}-{i:02}.txt"));
                let argv = [
                    "side-effect".to_string(),
                    "--file".to_string(),
                    file.to_string_lossy().into_owned(),
                ];
                let argv_ref: Vec<&str> = argv.iter().map(String::as_str).collect();
                let request = launch_request("managed", &argv_ref, "1048576");
                let request_id = request["request_id"].as_str().expect("id").to_string();
                let launched = client
                    .request("workload.launch", request)
                    .unwrap_or_else(|e| panic!("launch t{t}/{i} failed: {e}"));
                assert!(
                    launched["state"] == "RUNNING" || launched["state"] == "QUEUED",
                    "launch t{t}/{i}: {launched}"
                );
                ids.push((
                    request_id,
                    launched["workload_id"].as_str().expect("wid").to_string(),
                ));
            }
            ids
        }));
    }
    let mut all: Vec<(String, String)> = Vec::new();
    for handle in handles {
        all.extend(handle.join().expect("launcher thread"));
    }
    assert_eq!(all.len(), TOTAL);
    let unique_workloads: std::collections::HashSet<_> =
        all.iter().map(|(_, w)| w.clone()).collect();
    let unique_requests: std::collections::HashSet<_> =
        all.iter().map(|(r, _)| r.clone()).collect();
    assert_eq!(unique_workloads.len(), TOTAL, "workload ids must be unique");
    assert_eq!(unique_requests.len(), TOTAL, "request ids must be unique");

    // All 100 must reach SUCCEEDED (each side-effect file created exactly
    // once by exactly one process).
    // 성공 수는 이력의 진실 원본인 스토리지에서 센다. 스냅샷은 종료 워크로드를
    // 64건만 붙들고(`state::FINISHED_WORKLOADS_RETAINED`) 100건이면 프레임
    // 예산을 넘어 BUSY가 되기도 해서, 먼저 끝난 항목을 영영 못 볼 수 있다.
    let db = rusqlite::Connection::open(daemon.data_dir.join("data/iyagi.db")).expect("open db");
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        let mut states = db
            .prepare("SELECT state, COUNT(*) FROM workloads GROUP BY state")
            .expect("prepare");
        let states: Vec<(String, usize)> = states
            .query_map([], |row| Ok((row.get(0)?, row.get::<_, i64>(1)? as usize)))
            .expect("query states")
            .collect::<Result<_, _>>()
            .expect("read states");
        if states == [("SUCCEEDED".to_string(), TOTAL)] {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "storm did not drain (daemon exited: {:?}): {states:?}",
            daemon.child.try_wait().expect("try_wait")
        );
        std::thread::sleep(Duration::from_millis(250));
    }

    stop.store(true, Ordering::Release);
    let _ = poller.join();
    let mut max_active_reported = 0usize;
    for message in violations_rx.try_iter() {
        if let Some(rest) = message.strip_prefix("DONE:max_active=") {
            max_active_reported = rest.parse().unwrap_or(0);
            continue;
        }
        panic!("concurrency violation: {message}");
    }
    assert!(
        max_active_reported <= 2,
        "observed active count {max_active_reported} > 2"
    );
    let files = common::count_entries(&effect_root);
    assert_eq!(
        files, TOTAL,
        "every workload must have started its target exactly once"
    );
}
