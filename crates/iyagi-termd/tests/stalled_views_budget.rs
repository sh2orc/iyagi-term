//! Views that stop acknowledging share one output budget across the whole
//! daemon (`OUTPUT_RAW_GLOBAL_BYTES`, 8 MiB). Each holds up to its own window
//! (`OUTPUT_HIGH_BYTES`, 256 KiB), so 32 of them can take all of it. A view
//! that acknowledges must still get its output: each view keeps a share of its
//! window that the shared budget never withholds (`term_pty::flow`).

mod common;

use common::{Client, DaemonProc};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::{Duration, Instant};

const STOPPED_SESSIONS: usize = 18;
const STOPPED_BYTES: u64 = 1024 * 1024;
const LIVE_BYTES: u64 = 4 * 1024 * 1024;
const WINDOW: u64 = 256 * 1024;

/// One device: a control and a data connection with a view on each of
/// several terminals, as the app keeps one view per pane.
struct Device {
    control: Client,
    data: Client,
    /// Session → (view id, epoch, last seq, raw bytes received).
    views: HashMap<String, (String, String, u64, u64)>,
    /// Records that did not follow the view's last seq.
    gaps: usize,
    /// Views the daemon dropped (`session.replay_required`).
    dropped: usize,
}

impl Device {
    fn connect(daemon: &DaemonProc) -> Device {
        let (control, _) = Client::control(&daemon.endpoint, &daemon.token);
        let data = Client::data(
            &daemon.endpoint,
            control.data_token.as_deref().expect("data token"),
        );
        Device {
            control,
            data,
            views: HashMap::new(),
            gaps: 0,
            dropped: 0,
        }
    }

    fn attach(&mut self, session: &str) {
        let view_id = common::uuid_v4();
        let attach = self
            .control
            .request(
                "session.attach",
                json!({"session_id": session, "view_id": view_id, "access": "reader"}),
            )
            .expect("attach");
        let epoch = attach["epoch"].as_str().expect("epoch").to_owned();
        self.views
            .insert(session.to_owned(), (view_id, epoch, 0, 0));
    }

    /// Takes what has arrived and, with `ack`, acknowledges it as the app
    /// does. Returns the raw bytes taken.
    fn drain(&mut self, wait: Duration, ack: bool) -> u64 {
        let (mut got, mut wait) = (0, wait);
        while let Some(frame) = self.data.recv_any(wait) {
            wait = Duration::ZERO;
            if frame["event"] != "session.output" {
                continue;
            }
            let payload = &frame["payload"];
            let Some((_, epoch, last, raw)) = payload["session_id"]
                .as_str()
                .and_then(|session| self.views.get_mut(session))
            else {
                continue;
            };
            assert_eq!(payload["epoch"], epoch.as_str());
            let seq: u64 = payload["seq"]
                .as_str()
                .and_then(|seq| seq.parse().ok())
                .expect("seq");
            if seq != *last + 1 {
                self.gaps += 1;
            }
            *last = seq;
            if payload["kind"] == "output" {
                let bytes = payload["raw_len"].as_u64().unwrap_or(0);
                *raw += bytes;
                got += bytes;
            }
        }
        // The clients keep every event they read; only drops matter here.
        self.data.events.lock().expect("events").clear();
        while self.control.recv_any(Duration::ZERO).is_some() {}
        let mut events = self.control.events.lock().expect("events");
        let dropped = events
            .iter()
            .filter(|(kind, payload)| {
                kind == "session.replay_required"
                    && self
                        .views
                        .values()
                        .any(|(view_id, ..)| payload["view_id"] == view_id.as_str())
            })
            .count();
        events.clear();
        drop(events);
        self.dropped += dropped;
        if ack && got > 0 {
            for (session, (_, epoch, last, _)) in &self.views {
                self.data.send_ack(session, epoch, *last);
            }
        }
        got
    }

    fn raw(&self) -> u64 {
        self.views.values().map(|view| view.3).sum()
    }

    /// Views holding their whole window.
    fn full(&self) -> usize {
        self.views.values().filter(|view| view.3 >= WINDOW).count()
    }
}

/// A terminal whose program writes `bytes` (then a 106-byte checksum line on
/// stderr) and exits.
fn launch_flood(control: &mut Client, bytes: u64, seed: usize) -> (String, Value) {
    let (bytes, seed) = (bytes.to_string(), seed.to_string());
    let argv = [
        "flood",
        "--bytes",
        bytes.as_str(),
        "--chunk",
        "16384",
        "--seed",
        seed.as_str(),
    ];
    let launch = control
        .request(
            "workload.launch",
            common::launch_request("shell", &argv, "1048576"),
        )
        .expect("launch flood");
    let session = launch["session_id"].as_str().expect("session").to_owned();
    (session, launch)
}

#[test]
fn views_that_stop_acknowledging_do_not_stall_other_terminals() {
    let mut daemon = DaemonProc::spawn("stalled-views", Some(common::relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);

    // A desktop window left in the background shows 18 busy terminals. Its
    // views receive but never acknowledge, so each stops at its window.
    let mut window = Device::connect(&daemon);
    let mut sessions = Vec::new();
    for seed in 0..STOPPED_SESSIONS {
        let (session, _) = launch_flood(&mut control, STOPPED_BYTES, seed);
        window.attach(&session);
        sessions.push(session);
    }
    let started = Instant::now();
    while window.full() < STOPPED_SESSIONS {
        assert!(
            started.elapsed() < Duration::from_secs(60),
            "only {} of {STOPPED_SESSIONS} views reached their window",
            window.full()
        );
        window.drain(Duration::from_millis(10), false);
    }

    // A phone in the background then shows the same terminals and takes what
    // budget is left.
    let mut phone = Device::connect(&daemon);
    for session in &sessions {
        phone.attach(session);
    }
    let started = Instant::now();
    let mut quiet_since = Instant::now();
    while quiet_since.elapsed() < Duration::from_millis(1500) {
        assert!(
            started.elapsed() < Duration::from_secs(60),
            "the phone's views kept receiving for a minute"
        );
        if phone.drain(Duration::from_millis(10), false) + window.drain(Duration::ZERO, false) > 0 {
            quiet_since = Instant::now();
        }
    }
    let setup = format!(
        "{} stopped views held {} B (the window {} B, the phone {} B in {} full views)",
        2 * STOPPED_SESSIONS,
        window.raw() + phone.raw(),
        window.raw(),
        phone.raw(),
        phone.full(),
    );

    // Another terminal, viewed by a device that acknowledges at once.
    let (session, launch) = launch_flood(&mut control, LIVE_BYTES, 99);
    let mut live = Device::connect(&daemon);
    live.attach(&session);
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline && live.raw() < LIVE_BYTES {
        live.drain(Duration::from_millis(20), true);
        window.drain(Duration::ZERO, false);
        phone.drain(Duration::ZERO, false);
    }
    let while_stopped = live.raw();
    // SUCCEEDED means its program had written everything: only delivery waited.
    let state = common::snapshot_workload(&mut control, &launch["workload_id"])
        .map_or(Value::Null, |workload| workload["state"].clone());
    eprintln!(
        "stalled views: {setup}; an acknowledging view of another terminal got \
         {while_stopped} of {LIVE_BYTES} B in 10 s (its workload {state})"
    );

    // The window closes: its views go, and their budget with them. Dropping a
    // client leaves its socket open (the reader thread holds a copy).
    window.data.kill();
    window.control.kill();
    let started = Instant::now();
    while live.raw() < LIVE_BYTES {
        assert!(
            started.elapsed() < Duration::from_secs(60),
            "the acknowledging view still stalled at {} of {LIVE_BYTES} B after the window closed",
            live.raw()
        );
        live.drain(Duration::from_millis(20), true);
        phone.drain(Duration::ZERO, false);
    }
    let largest = window
        .views
        .values()
        .chain(phone.views.values())
        .map(|view| view.3)
        .max()
        .unwrap_or(0);
    eprintln!(
        "stalled views: the rest came {:?} after the window closed; largest stopped view \
         {largest} B; stopped gaps {}, dropped {}",
        started.elapsed(),
        window.gaps + phone.gaps,
        window.dropped + phone.dropped,
    );
    assert_eq!(
        window.gaps + window.dropped + phone.gaps + phone.dropped,
        0,
        "the stopped views lost nothing"
    );
    assert_eq!(
        live.gaps + live.dropped,
        0,
        "the acknowledging view lost nothing"
    );
    assert!(
        largest <= WINDOW + 16 * 1024,
        "a stopped view holds no more than its window (got {largest} B)"
    );
    assert!(
        while_stopped >= LIVE_BYTES,
        "views that stop acknowledging on other terminals stalled this one: it got \
         {while_stopped} of {LIVE_BYTES} B in 10 s"
    );

    drop((phone, live, control));
    daemon.kill();
    let _ = std::fs::remove_dir_all(&daemon.data_dir);
    let _ = std::fs::remove_file(daemon.data_dir.with_extension("test-config.json"));
}
