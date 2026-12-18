//! A queued managed launch whose STARTING write fails after the scheduler
//! picked it, and whose conditional INTERRUPTED write fails too, in the real
//! daemon with its own scheduler loop and clock: the reservation is returned
//! at once, the program never runs, the loop keeps retrying the interruption
//! until storage recovers, a cancel that lands first is never overwritten,
//! and a restart reconciles the row without running it. A launch admitted
//! directly (never queued) takes the same path. The storage failure is a
//! SQLite trigger on that one workload's state writes (as in the
//! orchestrator unit tests), not a full-disk simulation.

mod common;

use common::{Client, DaemonProc};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const FAILED_PICK: &str = "queued workload failed to start";
const FAILED_INTERRUPT: &str = "could not interrupt queued workload after starting write failure";

fn spawn(data_dir: &Path, tag: &str) -> DaemonProc {
    let config = common::relaxed_admission(json!({
        "limits": { "managed_concurrency": 1 },
        "timing_ms": { "idle_daemon_exit": 2000 },
    }));
    DaemonProc::spawn_on(data_dir.to_path_buf(), tag, Some(config))
}

fn open_db(data_dir: &Path) -> rusqlite::Connection {
    let db = rusqlite::Connection::open(data_dir.join("data/iyagi.db")).expect("daemon db");
    db.busy_timeout(Duration::from_secs(10)).unwrap();
    db
}

/// Make writes of these states fail for one workload (replaces the last injection).
fn fail_state_writes(db: &rusqlite::Connection, workload: &str, states: &[&str]) {
    fail_state_writes_where(db, &format!("NEW.id = '{workload}'"), states);
}

fn fail_state_writes_where(db: &rusqlite::Connection, target: &str, states: &[&str]) {
    let states = states
        .iter()
        .map(|s| format!("'{s}'"))
        .collect::<Vec<_>>()
        .join(", ");
    db.execute_batch(&format!(
        "DROP TRIGGER IF EXISTS inject_storage_failure;
         CREATE TRIGGER inject_storage_failure BEFORE UPDATE OF state ON workloads
         WHEN {target} AND NEW.state IN ({states})
         BEGIN SELECT RAISE(ABORT, 'injected storage failure'); END;"
    ))
    .unwrap();
}

fn recover_storage(db: &rusqlite::Connection) {
    db.execute_batch("DROP TRIGGER inject_storage_failure;")
        .unwrap();
}

/// (state, last_error_code, started_at) of the durable row.
fn stored(db: &rusqlite::Connection, workload: &str) -> (String, Option<String>, Option<String>) {
    db.query_row(
        "SELECT state, last_error_code, started_at FROM workloads WHERE id = ?1",
        [workload],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .unwrap()
}

fn log_count(data_dir: &Path, message: &str, workload: &str) -> usize {
    std::fs::read_to_string(data_dir.join("daemon-stderr.log"))
        .unwrap_or_default()
        .lines()
        .filter(|line| line.contains(message) && line.contains(workload))
        .count()
}

fn wait_log(data_dir: &Path, message: &str, workload: &str, at_least: usize, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    while log_count(data_dir, message, workload) < at_least {
        assert!(
            Instant::now() < deadline,
            "{message:?} for {workload} logged fewer than {at_least} times within {timeout:?}"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn summary(control: &mut Client, workload: &str) -> Value {
    common::snapshot_workload(control, &json!(workload)).expect("workload in snapshot")
}

fn in_queue(control: &mut Client, workload: &str) -> bool {
    let snapshot = control
        .request("system.snapshot", json!({}))
        .expect("snapshot");
    snapshot["queue"]
        .as_array()
        .expect("queue")
        .iter()
        .any(|entry| entry["workload_id"] == workload)
}

struct Stranded {
    daemon: DaemonProc,
    control: Client,
    db: rusqlite::Connection,
    /// The queued launch request, replayed verbatim to probe for re-runs.
    request: Value,
    workload: String,
    /// Created by the program if it ever runs.
    effect: PathBuf,
}

/// A RUNNING holder takes the only managed slot, a side-effect launch queues
/// behind it, and cancelling the holder lets the scheduler loop pick the
/// queued launch while its STARTING and INTERRUPTED writes fail.
fn strand(data_dir: &Path, effect_dir: &Path, tag: &str) -> Stranded {
    let daemon = spawn(data_dir, tag);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let holder = control
        .request(
            "workload.launch",
            common::launch_request("managed", &["echo"], "1048576"),
        )
        .expect("holder launch");
    common::ensure_running(&mut control, &holder, Duration::from_secs(20));

    let effect = effect_dir.join("ran.txt");
    let effect_arg = effect.to_string_lossy().into_owned();
    let request = common::launch_request(
        "managed",
        &["side-effect", "--file", &effect_arg],
        "1048576",
    );
    let queued = control
        .request("workload.launch", request.clone())
        .expect("queued launch");
    assert_eq!(queued["state"], "QUEUED", "{queued}");
    let workload = queued["workload_id"].as_str().unwrap().to_string();

    let db = open_db(data_dir);
    fail_state_writes(&db, &workload, &["STARTING", "INTERRUPTED"]);
    control
        .request(
            "workload.cancel",
            json!({ "workload_id": holder["workload_id"] }),
        )
        .expect("cancel holder");
    common::wait_workload_state(
        &mut control,
        &holder["workload_id"],
        &["CANCELLED"],
        Duration::from_secs(20),
    );
    wait_log(data_dir, FAILED_PICK, &workload, 1, Duration::from_secs(20));

    let pending = summary(&mut control, &workload);
    assert_eq!(pending["state"], "QUEUED");
    assert_eq!(pending["last_error_code"], "STARTING_RECOVERY_PENDING");
    assert!(
        !in_queue(&mut control, &workload),
        "a picked launch is not queued again"
    );
    assert_eq!(stored(&db, &workload), ("QUEUED".into(), None, None));
    assert!(!effect.exists(), "the program never started");
    Stranded {
        daemon,
        control,
        db,
        request,
        workload,
        effect,
    }
}

#[test]
fn the_scheduler_loop_interrupts_a_stranded_start_once_storage_recovers() {
    let dir = tempfile::tempdir().unwrap();
    let effects = tempfile::tempdir().unwrap();
    let Stranded {
        mut daemon,
        mut control,
        db,
        request,
        workload,
        effect,
    } = strand(dir.path(), effects.path(), "starting-recovery-loop");

    // The reservation came back: with one managed slot, a new launch runs.
    let other = control
        .request(
            "workload.launch",
            common::launch_request("managed", &["echo"], "1048576"),
        )
        .expect("launch while stranded");
    common::ensure_running(&mut control, &other, Duration::from_secs(20));
    control
        .request(
            "workload.cancel",
            json!({ "workload_id": other["workload_id"] }),
        )
        .expect("cancel");
    common::wait_workload_state(
        &mut control,
        &other["workload_id"],
        &["CANCELLED"],
        Duration::from_secs(20),
    );

    // Without clients the stranded entry still counts as active: no idle exit.
    drop(control);
    std::thread::sleep(Duration::from_secs(4));
    assert!(
        daemon.child.try_wait().unwrap().is_none(),
        "the daemon stays up while a start is stranded"
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);

    // Storage keeps failing: the loop retries on its own clock and the
    // workload stays QUEUED, out of the queue, never started.
    wait_log(
        dir.path(),
        FAILED_INTERRUPT,
        &workload,
        2,
        Duration::from_secs(15),
    );
    let pending = summary(&mut control, &workload);
    assert_eq!(pending["state"], "QUEUED");
    assert_eq!(pending["last_error_code"], "STARTING_RECOVERY_PENDING");
    assert!(!in_queue(&mut control, &workload));
    assert_eq!(stored(&db, &workload), ("QUEUED".into(), None, None));
    let replay = control
        .request("workload.launch", request.clone())
        .expect("replay");
    assert_eq!(
        (&replay["workload_id"], &replay["state"]),
        (&json!(workload), &json!("QUEUED")),
        "{replay}"
    );

    recover_storage(&db);
    let interrupted = common::wait_workload_state(
        &mut control,
        &json!(workload),
        &["INTERRUPTED"],
        Duration::from_secs(15),
    );
    assert_eq!(
        interrupted["last_error_code"], "STARTING_WRITE_FAILED",
        "{interrupted}"
    );
    assert_eq!(
        stored(&db, &workload),
        (
            "INTERRUPTED".into(),
            Some("STARTING_WRITE_FAILED".into()),
            None
        )
    );
    let replay = control
        .request("workload.launch", request)
        .expect("replay after recovery");
    assert_eq!(
        (&replay["workload_id"], &replay["state"]),
        (&json!(workload), &json!("INTERRUPTED")),
        "{replay}"
    );
    std::thread::sleep(Duration::from_secs(1));
    assert!(!in_queue(&mut control, &workload));
    assert!(
        !effect.exists(),
        "never ran, not even after recovery or a replay"
    );

    // Control for the idle check above: once nothing is stranded, the same
    // daemon does exit when its clients leave.
    drop(control);
    assert!(
        common::wait_exit(&mut daemon.child, Duration::from_secs(10)).is_some(),
        "an idle daemon exits once the stranded start is resolved"
    );
}

#[test]
fn a_cancel_before_storage_recovers_is_never_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let effects = tempfile::tempdir().unwrap();
    let Stranded {
        daemon: _daemon,
        mut control,
        db,
        request,
        workload,
        effect,
    } = strand(dir.path(), effects.path(), "starting-recovery-cancel");

    // A cancel that cannot be recorded changes nothing.
    fail_state_writes(&db, &workload, &["STARTING", "INTERRUPTED", "CANCELLED"]);
    let refused = control
        .request(
            "workload.cancel_queued_v1",
            json!({ "workload_id": workload }),
        )
        .expect_err("cancel while storage fails");
    assert_eq!(refused["code"], "DAEMON_UNAVAILABLE", "{refused}");
    let refused = control
        .request("workload.cancel", json!({ "workload_id": workload }))
        .expect_err("cancel while storage fails");
    assert_eq!(refused["code"], "DAEMON_UNAVAILABLE", "{refused}");
    let queued = summary(&mut control, &workload);
    assert_eq!(
        (&queued["state"], &queued["cancel_requested"]),
        (&json!("QUEUED"), &json!(false)),
        "{queued}"
    );

    // A recorded cancel wins over the pending interruption retry.
    fail_state_writes(&db, &workload, &["STARTING", "INTERRUPTED"]);
    let cancelled = control
        .request(
            "workload.cancel_queued_v1",
            json!({ "workload_id": workload }),
        )
        .expect("cancel");
    assert_eq!(cancelled["state"], "CANCELLED", "{cancelled}");
    let attempts = log_count(dir.path(), FAILED_INTERRUPT, &workload);
    recover_storage(&db);
    // Past the 5 s retry deadline the marker is dropped without a write.
    std::thread::sleep(Duration::from_millis(6_500));
    let after = summary(&mut control, &workload);
    assert_ne!(after["last_error_code"], "STARTING_RECOVERY_PENDING");
    assert_eq!(
        (&after["state"], &after["cancel_requested"]),
        (&json!("CANCELLED"), &json!(true)),
        "{after}"
    );
    let (state, code, started) = stored(&db, &workload);
    assert_eq!((state.as_str(), started), ("CANCELLED", None));
    assert_ne!(code.as_deref(), Some("STARTING_WRITE_FAILED"));
    assert_eq!(
        log_count(dir.path(), FAILED_INTERRUPT, &workload),
        attempts,
        "no retry after the cancel"
    );
    let replay = control.request("workload.launch", request).expect("replay");
    assert_eq!(replay["state"], "CANCELLED", "{replay}");
    assert!(!effect.exists());
}

#[test]
fn a_restart_reconciles_a_stranded_start_without_running_it() {
    let dir = tempfile::tempdir().unwrap();
    let effects = tempfile::tempdir().unwrap();
    let Stranded {
        mut daemon,
        control,
        db,
        request,
        workload,
        effect,
    } = strand(dir.path(), effects.path(), "starting-recovery-restart");
    drop(control);
    common::force_kill(&mut daemon.child);

    // Storage still failing at startup: reconciliation cannot record the
    // interruption, so the daemon refuses to start and the row stays QUEUED.
    let stderr = std::fs::File::create(dir.path().join("restart-stderr.log")).unwrap();
    let mut blocked = Command::new(common::daemon_bin())
        .arg("--data-dir")
        .arg(dir.path())
        .stdout(Stdio::null())
        .stderr(Stdio::from(stderr))
        .spawn()
        .expect("spawn daemon");
    let status = common::wait_exit(&mut blocked, Duration::from_secs(30)).expect("daemon gives up");
    assert!(!status.success(), "{status}");
    let log = std::fs::read_to_string(dir.path().join("restart-stderr.log")).unwrap();
    assert!(log.contains("storage open failed"), "{log}");
    assert_eq!(stored(&db, &workload), ("QUEUED".into(), None, None));

    recover_storage(&db);
    let restarted = spawn(dir.path(), "starting-recovery-restarted");
    let (mut control, _) = Client::control(&restarted.endpoint, &restarted.token);
    let reconciled = summary(&mut control, &workload);
    assert_eq!(
        (&reconciled["state"], &reconciled["last_error_code"]),
        (&json!("INTERRUPTED"), &json!("DAEMON_RESTART")),
        "{reconciled}"
    );
    assert_eq!(
        stored(&db, &workload),
        ("INTERRUPTED".into(), Some("DAEMON_RESTART".into()), None)
    );
    let replay = control.request("workload.launch", request).expect("replay");
    assert_eq!(
        (&replay["workload_id"], &replay["state"]),
        (&json!(workload), &json!("INTERRUPTED")),
        "{replay}"
    );
    std::thread::sleep(Duration::from_millis(1_500));
    let snapshot = control
        .request("system.snapshot", json!({}))
        .expect("snapshot");
    assert_eq!(snapshot["queue"], json!([]), "{snapshot}");
    assert!(snapshot["workloads"].as_array().unwrap().iter().all(|w| {
        matches!(
            w["state"].as_str(),
            Some("SUCCEEDED" | "FAILED" | "CANCELLED" | "INTERRUPTED")
        )
    }));
    assert!(!effect.exists(), "a restart does not run it");
}

#[test]
fn a_directly_admitted_start_that_cannot_be_recorded_never_runs() {
    let dir = tempfile::tempdir().unwrap();
    let effects = tempfile::tempdir().unwrap();
    let daemon = spawn(dir.path(), "starting-recovery-direct");
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let db = open_db(dir.path());
    let effect = effects.path().join("ran.txt");
    let effect_arg = effect.to_string_lossy().into_owned();
    let request = common::launch_request(
        "managed",
        &["side-effect", "--file", &effect_arg],
        "1048576",
    );
    // The workload id is unknown before the launch; its request row names it.
    let request_id = request["request_id"].as_str().unwrap();
    fail_state_writes_where(
        &db,
        &format!("NEW.id IN (SELECT workload_id FROM requests WHERE id = '{request_id}')"),
        &["STARTING", "INTERRUPTED"],
    );

    // Admitted at once, but the start cannot be recorded: an uncertain reply.
    let refused = control
        .request("workload.launch", request.clone())
        .expect_err("starting write fails");
    assert_eq!(refused["code"], "DAEMON_UNAVAILABLE", "{refused}");
    // A replay finds the intent: unstarted, outside the queue, never run.
    let replay = control
        .request("workload.launch", request.clone())
        .expect("replay");
    assert_eq!(replay["state"], "QUEUED", "{replay}");
    let workload = replay["workload_id"].as_str().unwrap().to_string();
    assert_eq!(
        summary(&mut control, &workload)["last_error_code"],
        "STARTING_RECOVERY_PENDING"
    );
    assert!(!in_queue(&mut control, &workload));
    assert_eq!(stored(&db, &workload), ("QUEUED".into(), None, None));

    // Its reservation came back: the single managed slot runs another launch.
    let other = control
        .request(
            "workload.launch",
            common::launch_request("managed", &["echo"], "1048576"),
        )
        .expect("launch while stranded");
    common::ensure_running(&mut control, &other, Duration::from_secs(20));
    control
        .request(
            "workload.cancel",
            json!({ "workload_id": other["workload_id"] }),
        )
        .expect("cancel");
    common::wait_workload_state(
        &mut control,
        &other["workload_id"],
        &["CANCELLED"],
        Duration::from_secs(20),
    );

    wait_log(
        dir.path(),
        FAILED_INTERRUPT,
        &workload,
        2,
        Duration::from_secs(15),
    );
    recover_storage(&db);
    let interrupted = common::wait_workload_state(
        &mut control,
        &json!(workload),
        &["INTERRUPTED"],
        Duration::from_secs(15),
    );
    assert_eq!(
        interrupted["last_error_code"], "STARTING_WRITE_FAILED",
        "{interrupted}"
    );
    assert_eq!(
        stored(&db, &workload),
        (
            "INTERRUPTED".into(),
            Some("STARTING_WRITE_FAILED".into()),
            None
        )
    );
    let replay = control
        .request("workload.launch", request)
        .expect("replay after recovery");
    assert_eq!(
        (&replay["workload_id"], &replay["state"]),
        (&json!(workload), &json!("INTERRUPTED")),
        "{replay}"
    );
    assert!(!effect.exists(), "never ran");
}
