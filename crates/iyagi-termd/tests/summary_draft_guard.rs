//! `summary.draft_send`: a person's reviewed draft reaches the PTY only when
//! the terminal printed nothing after the reviewed seq, from the view that
//! still owns input — and a repeated request never writes twice.
#![cfg(unix)]

mod common;

use common::{b64, unb64, Client, DaemonProc};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use term_contracts::session::limits::INPUT_DEDUP_ENTRIES;

/// Follows `session.output` on the data connection like a client screen.
struct Screen {
    data: Client,
    session: String,
    text: String,
    last_output_seq: u64,
}

impl Screen {
    fn pump(&mut self, wait: Duration) {
        while let Some(frame) = self.data.recv_any(wait) {
            if frame["event"] != "session.output" {
                continue;
            }
            let payload = &frame["payload"];
            let seq: u64 = payload["seq"]
                .as_str()
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            if payload["kind"] == "output" {
                self.text.push_str(&String::from_utf8_lossy(&unb64(
                    payload["data_b64"].as_str().unwrap_or(""),
                )));
                self.last_output_seq = self.last_output_seq.max(seq);
            }
            let epoch = payload["epoch"].as_str().unwrap_or("").to_string();
            self.data.send_ack(&self.session.clone(), &epoch, seq);
        }
    }

    fn wait_for(&mut self, needle: &str) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !self.text.contains(needle) {
            assert!(
                Instant::now() < deadline,
                "never saw {needle:?} in {:?}",
                self.text
            );
            self.pump(Duration::from_millis(50));
        }
    }

    /// Everything printed so far is on screen and nothing new arrives.
    fn settle(&mut self) -> u64 {
        self.pump(Duration::from_millis(300));
        self.last_output_seq
    }
}

fn draft(
    client: &mut Client,
    session: &str,
    epoch: &str,
    id: &str,
    text: &str,
    seen: u64,
) -> Result<Value, Value> {
    client.request(
        "summary.draft_send",
        json!({
            "session_id": session, "epoch": epoch, "input_id": id,
            "data_b64": b64(text.as_bytes()), "expected_output_seq": seen.to_string(),
        }),
    )
}

#[test]
fn reviewed_draft_is_sent_only_while_the_screen_is_unchanged() {
    let daemon = DaemonProc::spawn("summary-draft-guard", None);
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let dir = tempfile::tempdir().unwrap();
    let script = "stty -echo; echo READY; while read line; do echo \"GOT:$line\"; done";
    let launched = client.request("workload.launch", json!({
        "request_id": common::uuid_v4(), "profile_id": common::uuid_v4(),
        "cwd": dir.path(), "program": "/bin/sh", "argv": ["-c", script], "env_overrides": {},
        "mode": "shell", "cols": 80, "rows": 24, "priority": 1,
        "policy": {"reservation_bytes": "2147483648", "cpu_slots": 1,
            "enforcement": "observe", "memory_max_bytes": null, "cpu_max_cores": null, "pids_max": null}
    })).unwrap();
    let session = launched["session_id"].as_str().unwrap().to_string();
    let attached = client
        .request(
            "session.attach",
            json!({
                "session_id": session, "view_id": common::uuid_v4(), "access": "writer"
            }),
        )
        .unwrap();
    let epoch = attached["epoch"].as_str().unwrap().to_string();
    let data = Client::data(&daemon.endpoint, client.data_token.as_deref().unwrap());
    let mut screen = Screen {
        data,
        session: session.clone(),
        text: String::new(),
        last_output_seq: 0,
    };
    screen.wait_for("READY");
    let seen = screen.settle();

    // Unchanged screen: the reviewed draft goes in exactly once.
    let sent =
        draft(&mut client, &session, &epoch, "draft-1", "first\r", seen).expect("draft sent");
    assert_eq!(sent["accepted_bytes"], 6);
    assert_eq!(sent["queued"], false);
    screen.wait_for("GOT:first");
    let replay =
        draft(&mut client, &session, &epoch, "draft-1", "first\r", seen).expect("replayed");
    assert_eq!(replay["accepted_bytes"], 6);
    screen.settle();
    assert_eq!(
        screen.text.matches("GOT:first").count(),
        1,
        "a replay never writes again"
    );

    // New output the person has not seen: refused, never written.
    let seen = screen.settle();
    client
        .request(
            "session.input",
            json!({
                "session_id": session, "epoch": epoch, "input_id": "person-1",
                "data_b64": b64(b"person\r"),
            }),
        )
        .expect("ordinary input still works");
    std::thread::sleep(Duration::from_millis(300));
    let refused =
        draft(&mut client, &session, &epoch, "draft-2", "stale\r", seen).expect_err("stale draft");
    assert_eq!(refused["code"], "INVALID_STATE", "{refused}");
    assert_eq!(
        refused["details"]["reason_code"], "OUTPUT_CHANGED",
        "{refused}"
    );
    screen.wait_for("GOT:person");

    // A seq the journal never reached is a client bug, not a review.
    let ahead =
        draft(&mut client, &session, &epoch, "draft-3", "ahead\r", 1 << 40).expect_err("ahead");
    assert_eq!(ahead["code"], "INVALID_ARGUMENT", "{ahead}");

    // Another device took input: the old view's draft is refused.
    let seen = screen.settle();
    let other = client
        .request(
            "session.attach",
            json!({
                "session_id": session, "view_id": common::uuid_v4(), "access": "writer"
            }),
        )
        .unwrap();
    let refused =
        draft(&mut client, &session, &epoch, "draft-4", "owner\r", seen).expect_err("not owner");
    assert_eq!(refused["code"], "NOT_INPUT_OWNER", "{refused}");

    // The refusals left the input path usable (no stuck in-flight slot).
    let other_epoch = other["epoch"].as_str().unwrap();
    client
        .request(
            "session.input",
            json!({
                "session_id": session, "epoch": other_epoch, "input_id": "person-2",
                "data_b64": b64(b"after\r"),
            }),
        )
        .expect("input after refusals");
    screen.wait_for("GOT:after");
    screen.settle();
    for never in ["GOT:stale", "GOT:ahead", "GOT:owner"] {
        assert!(
            !screen.text.contains(never),
            "{never} reached the PTY: {:?}",
            screen.text
        );
    }
}

fn start_shell(
    tag: &str,
) -> (
    DaemonProc,
    tempfile::TempDir,
    Client,
    String,
    String,
    Screen,
) {
    let daemon = DaemonProc::spawn(tag, None);
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let dir = tempfile::tempdir().unwrap();
    let script = "stty -echo; echo READY; while read line; do echo \"GOT:$line\"; done";
    let launched = client
        .request(
            "workload.launch",
            json!({
                "request_id": common::uuid_v4(), "profile_id": common::uuid_v4(),
                "cwd": dir.path(), "program": "/bin/sh", "argv": ["-c", script], "env_overrides": {},
                "mode": "shell", "cols": 80, "rows": 24, "priority": 1,
                "policy": {"reservation_bytes": "2147483648", "cpu_slots": 1,
                    "enforcement": "observe", "memory_max_bytes": null, "cpu_max_cores": null, "pids_max": null}
            }),
        )
        .unwrap();
    let session = launched["session_id"].as_str().unwrap().to_string();
    let attached = client
        .request(
            "session.attach",
            json!({
                "session_id": session, "view_id": common::uuid_v4(), "access": "writer"
            }),
        )
        .unwrap();
    let epoch = attached["epoch"].as_str().unwrap().to_string();
    let data = Client::data(&daemon.endpoint, client.data_token.as_deref().unwrap());
    let mut screen = Screen {
        data,
        session: session.clone(),
        text: String::new(),
        last_output_seq: 0,
    };
    screen.wait_for("READY");
    (daemon, dir, client, session, epoch, screen)
}

#[test]
fn full_draft_history_refuses_new_ids_and_preserves_the_first_result() {
    let (_daemon, _dir, mut client, session, epoch, mut screen) = start_shell("summary-draft-full");
    let seen = screen.settle();

    // Fill 1 MiB with 32 entries including the 64-byte overhead per ID.
    // Stale requests record a refusal without producing more PTY output.
    let prefix = "x".repeat(32 * 1024 - 64 - 2);
    let id = |index: usize| format!("{prefix}{index:02}");
    let first = draft(&mut client, &session, &epoch, &id(0), "first\r", seen).unwrap();
    assert_eq!(first["accepted_bytes"], 6);
    screen.wait_for("GOT:first");
    let latest = screen.settle();
    for i in 1..32 {
        let error = draft(&mut client, &session, &epoch, &id(i), "stale\r", seen).unwrap_err();
        assert_eq!(error["details"]["reason_code"], "OUTPUT_CHANGED");
    }

    let error = draft(&mut client, &session, &epoch, "extra", "extra\r", latest).unwrap_err();
    assert_eq!(error["code"], "INVALID_STATE");
    assert_eq!(error["details"]["reason_code"], "DRAFT_HISTORY_FULL");

    let replay = draft(&mut client, &session, &epoch, &id(0), "first\r", seen).unwrap();
    assert_eq!(replay, first);
    screen.settle();
    assert_eq!(screen.text.matches("GOT:first").count(), 1);
    assert!(!screen.text.contains("GOT:extra"));
    assert!(!screen.text.contains("GOT:stale"));
}

/// The same draft id must never write twice, even after the person typed more
/// input ids than the idempotency ring remembers: ordinary input rotates in
/// its own ring and cannot evict a reviewed send (R5, 설계 §8).
#[test]
fn a_retried_draft_is_never_written_twice_after_ordinary_typing() {
    let (_daemon, _dir, mut client, session, epoch, mut screen) =
        start_shell("summary-draft-typing");
    let seen = screen.settle();

    let sent =
        draft(&mut client, &session, &epoch, "draft-keep", "keep\r", seen).expect("draft sent");
    assert_eq!(sent["accepted_bytes"], 5);
    screen.wait_for("GOT:keep");

    // The person keeps typing: twice the ids the ring remembers.
    for i in 0..(INPUT_DEDUP_ENTRIES * 2) {
        client
            .request(
                "session.input",
                json!({
                    "session_id": session, "epoch": epoch, "input_id": format!("key-{i}"),
                    "data_b64": b64(b"x"),
                }),
            )
            .expect("ordinary input still works");
    }
    screen.settle();

    // The answer was lost (connection drop, ambiguous outcome): the same id
    // again replays and never writes.
    let replay =
        draft(&mut client, &session, &epoch, "draft-keep", "keep\r", seen).expect("replayed");
    assert_eq!(replay["accepted_bytes"], 5);
    screen.settle();
    assert_eq!(
        screen.text.matches("GOT:keep").count(),
        1,
        "a retried draft never writes twice: {:?}",
        screen.text
    );
}
