//! `input_sources`: who sent terminal input over the daemon's connections, counted per minute.
//! The table holds counts and origins, never the text, and forgets what is past the retention.

mod common;

use std::path::Path;

use common::{open, raw_conn};
use term_contracts::ids::{SessionId, WorkloadId};
use term_storage::{InputOrigin, InputSource, InputSourceTotal, Storage};

const DAY_MS: u64 = 86_400_000;
const START_MS: u64 = 1_700_000_640_000; // a round minute

fn source(minute_ms: u64, origin: InputOrigin, inputs: u32, bytes: u64) -> InputSource {
    InputSource {
        minute_ms,
        session_id: SessionId::generate(),
        workload_id: WorkloadId::generate(),
        origin,
        device_id: origin
            .eq(&InputOrigin::Remote)
            .then(|| "device-a".to_string()),
        inputs,
        bytes,
    }
}

fn open_storage(path: &Path) -> Storage {
    open(path).expect("open")
}

#[test]
fn minutes_are_saved_with_their_origin_and_read_oldest_first() {
    let dir = tempfile::tempdir().unwrap();
    let storage = open_storage(&dir.path().join("meta.db3"));
    let remote = source(START_MS, InputOrigin::Remote, 12, 345);
    let local = source(START_MS + 60_000, InputOrigin::Local, 3, 10);
    let later = source(START_MS + 5 * DAY_MS, InputOrigin::Local, 1, 2);
    for row in [&remote, &local, &later] {
        storage.record_input_source(row.clone()).expect("record");
    }

    let rows = storage.list_input_sources(0, 100).expect("list");
    assert_eq!(rows, vec![remote.clone(), local.clone(), later.clone()]);
    // A lower bound leaves out the earlier minutes; the limit caps what is read.
    assert_eq!(
        storage
            .list_input_sources(START_MS + 60_000, 100)
            .expect("list"),
        vec![local.clone(), later.clone()]
    );
    assert_eq!(
        storage.list_input_sources(0, 1).expect("list"),
        vec![remote.clone()]
    );
}

#[test]
fn totals_add_up_per_source_since_a_moment_with_this_computer_first() {
    let dir = tempfile::tempdir().unwrap();
    let storage = open_storage(&dir.path().join("meta.db3"));
    assert!(storage.input_source_totals(0).expect("totals").is_empty());
    // Two minutes from this computer, one from a paired device, and an older minute
    // from a device that is no longer paired.
    for row in [
        source(START_MS, InputOrigin::Local, 2, 20),
        source(START_MS + 60_000, InputOrigin::Local, 3, 30),
        source(START_MS + 30_000, InputOrigin::Remote, 5, 50),
        source(START_MS - DAY_MS, InputOrigin::Remote, 100, 9_000),
    ] {
        storage.record_input_source(row).expect("record");
    }

    let totals = storage.input_source_totals(START_MS).expect("totals");
    assert_eq!(
        totals,
        vec![
            InputSourceTotal {
                origin: InputOrigin::Local,
                device_id: None,
                inputs: 5,
                bytes: 50,
                first_minute_ms: START_MS,
                last_minute_ms: START_MS + 60_000,
            },
            InputSourceTotal {
                origin: InputOrigin::Remote,
                device_id: Some("device-a".into()),
                inputs: 5,
                bytes: 50,
                first_minute_ms: START_MS + 30_000,
                last_minute_ms: START_MS + 30_000,
            },
        ]
    );
    // Without a lower bound the older minute counts too.
    let all = storage.input_source_totals(0).expect("totals");
    assert_eq!(all.len(), 2);
    assert_eq!((all[1].inputs, all[1].bytes), (105, 9_050));
    assert_eq!(all[1].first_minute_ms, START_MS - DAY_MS);
}

#[test]
fn a_write_drops_the_minutes_past_the_retention() {
    let dir = tempfile::tempdir().unwrap();
    let storage = open_storage(&dir.path().join("meta.db3"));
    let old = source(START_MS, InputOrigin::Remote, 5, 50);
    let kept = source(START_MS + 29 * DAY_MS, InputOrigin::Local, 2, 20);
    storage.record_input_source(old).expect("record");
    storage.record_input_source(kept).expect("record");
    assert_eq!(storage.list_input_sources(0, 100).expect("list").len(), 2);

    // Thirty days later the first minute is gone and the second one still there.
    storage
        .record_input_source(source(START_MS + 30 * DAY_MS, InputOrigin::Local, 1, 1))
        .expect("record");
    let rows = storage.list_input_sources(0, 100).expect("list");
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].minute_ms, START_MS + 29 * DAY_MS);
}

#[test]
fn the_table_refuses_what_it_does_not_hold() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("meta.db3");
    drop(open_storage(&path));
    let conn = raw_conn(&path);
    let session = SessionId::generate();
    let workload = WorkloadId::generate();
    let insert = |origin: &str, device: Option<&str>, inputs: i64| {
        conn.execute(
            "INSERT INTO input_sources
                (minute_ms, session_id, workload_id, origin, device_id, inputs, bytes)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
            rusqlite::params![
                START_MS as i64,
                session.as_str(),
                workload.as_str(),
                origin,
                device,
                inputs
            ],
        )
    };
    insert("remote", Some("device-a"), 1).expect("a paired device's minute");
    insert("local", None, 1).expect("a local minute");
    // Only the two origins, and a minute counts at least one input.
    assert!(insert("daemon", None, 1).is_err());
    assert!(insert("local", None, 0).is_err());
    assert!(insert("local", None, -1).is_err());
}
