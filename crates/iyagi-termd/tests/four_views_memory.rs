//! Four views on one busy session (`VIEWS_PER_SESSION` = 4; design §12 left
//! their memory unmeasured). One view keeps acknowledging; the other three
//! stop, as a sleeping laptop or a backgrounded phone would. Each stopped view
//! must halt at its own window without holding back the fourth, and the daemon
//! must not keep what the stopped views have not taken: the same flood may
//! cost little more memory with three stopped views than with one view.

mod common;

use common::{launch_request, Client, DaemonProc};
use serde_json::json;
use std::time::{Duration, Instant};

const FLOOD_BYTES: u64 = 16 * 1024 * 1024;

/// The daemon's resident memory in bytes (`ps` reports KiB).
fn resident_bytes(pid: u32) -> u64 {
    let out = std::process::Command::new("ps")
        .args(["-o", "rss=", "-p", &pid.to_string()])
        .output()
        .expect("ps");
    let kib: u64 = String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse()
        .expect("resident size from ps");
    kib * 1024
}

/// One device's view, on its own control and data connections.
struct View {
    control: Client,
    data: Client,
    view_id: String,
    epoch: String,
    last_seq: u64,
    raw: u64,
}

impl View {
    fn attach(daemon: &DaemonProc, session: &str) -> View {
        let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
        let view_id = common::uuid_v4();
        let attach = control
            .request(
                "session.attach",
                json!({"session_id": session, "view_id": view_id, "access": "reader"}),
            )
            .expect("attach");
        let epoch = attach["epoch"].as_str().expect("epoch").to_owned();
        let data = Client::data(
            &daemon.endpoint,
            control.data_token.as_deref().expect("data token"),
        );
        View {
            control,
            data,
            view_id,
            epoch,
            last_seq: 0,
            raw: 0,
        }
    }

    /// Takes the output that has arrived; true when there was any.
    fn drain(&mut self, wait: Duration) -> bool {
        let mut got = false;
        let mut wait = wait;
        while let Some(frame) = self.data.recv_any(wait) {
            wait = Duration::ZERO;
            if frame["event"] != "session.output" {
                continue;
            }
            let payload = &frame["payload"];
            assert_eq!(payload["epoch"], self.epoch.as_str());
            let seq: u64 = payload["seq"]
                .as_str()
                .and_then(|seq| seq.parse().ok())
                .expect("seq");
            assert_eq!(seq, self.last_seq + 1, "records arrive in order, none lost");
            self.last_seq = seq;
            if payload["kind"] == "output" {
                self.raw += payload["raw_len"].as_u64().unwrap_or(0);
            }
            got = true;
        }
        // The client keeps every event it reads; this test needs none of them.
        self.data.events.lock().expect("events").clear();
        got
    }

    /// Fails at once if the daemon dropped this view, instead of waiting
    /// out the deadline for output that will not come.
    fn assert_still_attached(&self) {
        while self.control.recv_any(Duration::ZERO).is_some() {}
        let mut events = self.control.events.lock().expect("events");
        let dropped = events.iter().find(|(kind, payload)| {
            kind == "session.replay_required" && payload["view_id"] == self.view_id.as_str()
        });
        assert!(
            dropped.is_none(),
            "the daemon dropped the acknowledging view after seq {}: {dropped:?}",
            self.last_seq
        );
        events.clear();
    }
}

/// Runs one flood through a view that acknowledges, with `stopped` more views
/// that never do. With `stopped_first` the acknowledging view attaches only
/// once the others sit at their windows; otherwise right after them. Returns
/// the daemon's peak resident memory and the stopped views.
fn flood(
    control: &mut Client,
    daemon: &DaemonProc,
    stopped: usize,
    stopped_first: bool,
) -> (u64, Vec<View>) {
    let pid = daemon.child.id();
    let bytes = FLOOD_BYTES.to_string();
    let launch = control
        .request(
            "workload.launch",
            launch_request(
                "managed",
                &[
                    "flood",
                    "--bytes",
                    bytes.as_str(),
                    "--chunk",
                    "16384",
                    "--seed",
                    "7",
                ],
                "1048576",
            ),
        )
        .expect("launch flood");
    common::ensure_running(control, &launch, Duration::from_secs(15));
    let session = launch["session_id"].as_str().expect("session").to_owned();
    let mut stopped: Vec<View> = (0..stopped)
        .map(|_| View::attach(daemon, &session))
        .collect();
    if stopped_first {
        let mut held = std::collections::HashSet::new();
        let deadline = Instant::now() + Duration::from_secs(10);
        while held.len() < stopped.len() {
            assert!(
                Instant::now() < deadline,
                "a view that stops acknowledging is held at its window ({} of {} held)",
                held.len(),
                stopped.len()
            );
            for view in &mut stopped {
                view.drain(Duration::ZERO);
            }
            let Some(event) = control.wait_event("session.flow_blocked", Duration::from_millis(10))
            else {
                continue;
            };
            if event["blocked"] == true
                && stopped
                    .iter()
                    .any(|view| event["view_id"] == view.view_id.as_str())
            {
                held.insert(event["view_id"].to_string());
            }
        }
    }
    let mut live = View::attach(daemon, &session);

    let mut peak = resident_bytes(pid);
    let mut sampled = Instant::now();
    let deadline = Instant::now() + Duration::from_secs(120);
    while live.raw < FLOOD_BYTES {
        assert!(
            Instant::now() < deadline,
            "the acknowledging view stalled at {} of {FLOOD_BYTES} bytes",
            live.raw
        );
        // As the app does: acknowledge only what has newly arrived.
        if live.drain(Duration::from_millis(20)) {
            live.data.send_ack(&session, &live.epoch, live.last_seq);
        }
        live.assert_still_attached();
        for view in &mut stopped {
            view.drain(Duration::ZERO);
        }
        if sampled.elapsed() >= Duration::from_millis(100) {
            peak = peak.max(resident_bytes(pid));
            sampled = Instant::now();
        }
    }
    common::wait_workload_state(
        control,
        &launch["workload_id"],
        &["SUCCEEDED"],
        Duration::from_secs(30),
    );
    peak = peak.max(resident_bytes(pid));
    (peak, stopped)
}

#[test]
fn three_stopped_views_hold_back_neither_the_fourth_nor_daemon_memory() {
    let mut daemon = DaemonProc::spawn("four-views", Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let idle = resident_bytes(daemon.child.id());

    let (one_view_peak, _) = flood(&mut control, &daemon, 0, true);
    let (four_view_peak, mut stopped) = flood(&mut control, &daemon, 3, true);

    for view in &mut stopped {
        view.drain(Duration::from_millis(200));
        assert!(
            view.raw < 1024 * 1024,
            "a stopped view takes no more than its window (got {} bytes)",
            view.raw
        );
    }
    // Keeping everything the three views have not taken would need about
    // 3 × 16 MiB; their windows hold under 1 MiB in all.
    let extra = four_view_peak.saturating_sub(one_view_peak);
    eprintln!(
        "four views: idle {idle} B, peak with one view {one_view_peak} B, \
         peak with three stopped views {four_view_peak} B, extra {extra} B"
    );
    assert!(
        extra < 16 * 1024 * 1024,
        "three stopped views cost {extra} bytes of daemon memory"
    );

    drop(stopped);
    drop(control);
    daemon.kill();
    let _ = std::fs::remove_dir_all(&daemon.data_dir);
    let _ = std::fs::remove_file(daemon.data_dir.with_extension("test-config.json"));
}

/// The same flood with the acknowledging view attached while the other three
/// still stream. The pump starts its read window at the lowest cursor among
/// the views it can send to right then. A view left out for a moment (queue
/// full, window shut, data link not yet up) must get nothing from a window
/// past its own cursor: the flow ledger would refuse the gap and the daemon
/// drop the view (`session.replay_required`), or, for a view with nothing sent
/// yet, accept it and the replay skip records.
#[test]
fn a_view_attached_while_others_stream_misses_no_record() {
    let mut daemon = DaemonProc::spawn(
        "four-views-race",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    for _ in 0..5 {
        flood(&mut control, &daemon, 3, false);
    }
    drop(control);
    daemon.kill();
    let _ = std::fs::remove_dir_all(&daemon.data_dir);
    let _ = std::fs::remove_file(daemon.data_dir.with_extension("test-config.json"));
}
