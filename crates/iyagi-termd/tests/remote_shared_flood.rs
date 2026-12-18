//! The Mac app and a phone (over iroh) watch the same busy terminal.
//!
//! While output pours in, both must get every record in order, and the daemon
//! must not drop either for a replay. When the phone falls asleep, the desktop
//! must keep streaming as fast as on a terminal no phone watches, and the
//! app's QUIC idle timeout must give the phone's view back.
//!
//! The first test is the control: a phone alone gets every record. The other
//! two guard the delivery defect in `11-remaining-work.md`: the view that fell
//! behind got records past its cursor ("send stream gap") and was dropped for
//! a replay. With both devices awake that was the phone's view; with the phone
//! asleep it was the desktop's.

mod common;

use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use common::{Client as LocalClient, DaemonProc};
use serde_json::{json, Value};
use term_client::transport::{device_transport_config, DEVICE_IDLE_TIMEOUT};
use term_client::{remote, Connection, IrohTransport};
use term_contracts::rpc::{methods, Frame, RpcEventKind, RpcRequest};
use tokio::net::UdpSocket;
use uuid::Uuid;

/// Bytes of `yes` output per flood. The terminal turns each "\n" into
/// "\r\n", so the raw output is larger.
const FLOOD_BYTES: u64 = 8 * 1024 * 1024;

/// Relays datagrams between one client and `target`, and drops every one in
/// both directions while `asleep` is set. The client dials the returned
/// address, on IPv6 loopback while `target` is IPv4, so iroh finds no path
/// around the relay. `relayed` counts the datagrams passed on.
async fn sleep_relay(
    target: SocketAddr,
    asleep: Arc<AtomicBool>,
    relayed: Arc<AtomicU64>,
) -> SocketAddr {
    let outer = Arc::new(UdpSocket::bind("[::1]:0").await.expect("relay"));
    let inner = Arc::new(UdpSocket::bind("127.0.0.1:0").await.expect("relay"));
    inner.connect(target).await.expect("relay target");
    let client: Arc<Mutex<Option<SocketAddr>>> = Arc::default();
    let (to_host, from_client) = (inner.clone(), outer.clone());
    let (client_seen, asleep_out, relayed_out) = (client.clone(), asleep.clone(), relayed.clone());
    tokio::spawn(async move {
        let mut buf = vec![0u8; 65_536];
        loop {
            let Ok((len, from)) = from_client.recv_from(&mut buf).await else {
                continue;
            };
            if asleep_out.load(Ordering::Acquire) {
                continue;
            }
            *client_seen.lock().unwrap() = Some(from);
            relayed_out.fetch_add(1, Ordering::Relaxed);
            let _ = to_host.send(&buf[..len]).await;
        }
    });
    let relay = outer.local_addr().expect("relay address");
    tokio::spawn(async move {
        let mut buf = vec![0u8; 65_536];
        loop {
            // A refused send comes back as an error here; keep relaying.
            let Ok(len) = inner.recv(&mut buf).await else {
                continue;
            };
            let Some(to) = *client.lock().unwrap() else {
                continue;
            };
            if asleep.load(Ordering::Acquire) {
                continue;
            }
            relayed.fetch_add(1, Ordering::Relaxed);
            let _ = outer.send_to(&buf[..len], to).await;
        }
    });
    relay
}

/// The phone's endpoint, on IPv6 loopback only (see [`sleep_relay`]).
async fn phone_transport(
    key: iroh::SecretKey,
    host: iroh::EndpointId,
    relay: SocketAddr,
) -> IrohTransport {
    let endpoint = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
        .secret_key(key)
        .transport_config(device_transport_config())
        .clear_ip_transports()
        .bind_addr("[::1]:0")
        .expect("IPv6 loopback")
        .bind()
        .await
        .expect("phone endpoint");
    IrohTransport::from_shared_endpoint(endpoint, host, relay)
}

async fn call(connection: &Arc<Connection>, method: &str, params: Value) -> Value {
    connection
        .call(&Uuid::new_v4().to_string(), method, params)
        .await
        .unwrap_or_else(|error| panic!("{method}: {error}"))
}

/// What one view has received. Records must come in order, none lost.
#[derive(Default)]
struct Stream {
    last_seq: u64,
    raw: u64,
    tail: Vec<u8>,
    last_record: Option<Instant>,
    /// The longest wait between two records: a stall shows up here.
    longest_wait: Duration,
}

impl Stream {
    fn take(&mut self, payload: &Value, epoch: &str) -> Result<(), String> {
        if payload["epoch"] != epoch {
            return Err(format!(
                "output of epoch {} in view of {epoch}",
                payload["epoch"]
            ));
        }
        let seq: u64 = payload["seq"]
            .as_str()
            .and_then(|seq| seq.parse().ok())
            .ok_or("output without a sequence number")?;
        if seq != self.last_seq + 1 {
            return Err(format!("record {seq} came after record {}", self.last_seq));
        }
        self.last_seq = seq;
        let now = Instant::now();
        if let Some(previous) = self.last_record.replace(now) {
            self.longest_wait = self.longest_wait.max(now - previous);
        }
        if payload["kind"] == "output" {
            self.raw += payload["raw_len"].as_u64().unwrap_or(0);
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(payload["data_b64"].as_str().unwrap_or_default())
                .map_err(|error| error.to_string())?;
            self.tail.extend_from_slice(&bytes);
            if self.tail.len() > 4096 {
                self.tail.drain(..self.tail.len() - 256);
            }
        }
        Ok(())
    }

    fn has(&self, marker: &str) -> bool {
        self.tail
            .windows(marker.len())
            .any(|window| window == marker.as_bytes())
    }

    fn report(&self) -> String {
        format!(
            "{} records, {} raw bytes, longest wait {:?}",
            self.last_seq, self.raw, self.longest_wait
        )
    }
}

/// The Mac app's view, on its own local control and data connections.
struct DesktopView {
    control: LocalClient,
    data: LocalClient,
    session: String,
    view_id: String,
    epoch: String,
    stream: Stream,
}

impl DesktopView {
    fn attach(daemon: &DaemonProc, session: &str, access: &str) -> DesktopView {
        let (mut control, _) = LocalClient::control(&daemon.endpoint, &daemon.token);
        let view_id = common::uuid_v4();
        let attached = control
            .request(
                "session.attach",
                json!({"session_id": session, "view_id": view_id, "access": access}),
            )
            .expect("desktop attach");
        let epoch = attached["epoch"].as_str().expect("epoch").to_owned();
        let data = LocalClient::data(
            &daemon.endpoint,
            control.data_token.as_deref().expect("data token"),
        );
        DesktopView {
            control,
            data,
            session: session.to_owned(),
            view_id,
            epoch,
            stream: Stream::default(),
        }
    }

    fn type_line(&mut self, line: &str) {
        self.control
            .request(
                "session.input",
                json!({
                    "session_id": self.session,
                    "epoch": self.epoch,
                    "input_id": common::uuid_v4(),
                    "data_b64": base64::engine::general_purpose::STANDARD.encode(line),
                }),
            )
            .expect("desktop types");
    }

    /// Reads output and acknowledges what arrived, as the app does, until
    /// `marker` shows up.
    fn stream_until(&mut self, marker: &str, timeout: Duration) -> Result<Duration, String> {
        let started = Instant::now();
        loop {
            let mut wait = Duration::from_millis(100);
            let mut got = false;
            while let Some(frame) = self.data.recv_any(wait) {
                wait = Duration::ZERO;
                if frame["event"] == "session.output" {
                    self.stream.take(&frame["payload"], &self.epoch)?;
                    got = true;
                }
            }
            // The client keeps every event it reads; this test needs none.
            self.data.events.lock().expect("events").clear();
            if got {
                self.data
                    .send_ack(&self.session, &self.epoch, self.stream.last_seq);
            }
            while self.control.recv_any(Duration::ZERO).is_some() {}
            // Replay notices go to every control connection: count only this view's.
            let dropped =
                self.control
                    .events
                    .lock()
                    .expect("events")
                    .drain(..)
                    .find(|(kind, payload)| {
                        kind == "session.replay_required"
                            && payload["view_id"] == self.view_id.as_str()
                    });
            if let Some((_, dropped)) = dropped {
                return Err(format!("dropped for a replay: {dropped}"));
            }
            if self.stream.has(marker) {
                return Ok(started.elapsed());
            }
            if started.elapsed() > timeout {
                return Err(format!("{marker:?} did not arrive within {timeout:?}"));
            }
        }
    }
}

/// The phone's view of the same terminal.
struct PhoneView {
    session: String,
    view_id: String,
    epoch: String,
    stream: Stream,
}

/// Reads the phone's output and acknowledges what arrived, as the app does,
/// until `marker` shows up.
async fn phone_stream_until(
    phone: &mut remote::RemoteConnection,
    view: &mut PhoneView,
    marker: &str,
    timeout: Duration,
) -> Result<Duration, String> {
    let started = Instant::now();
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let first = tokio::select! {
            frame = phone.control_events.recv() => {
                match frame {
                    Some(Frame::Event(event))
                        if event.event == RpcEventKind::SessionReplayRequired
                            && event.payload["view_id"] == view.view_id.as_str() =>
                    {
                        return Err(format!("dropped for a replay: {}", event.payload));
                    }
                    Some(_) => continue,
                    None => return Err("the phone's control connection closed".into()),
                }
            }
            frame = phone.data_events.recv() => {
                frame.ok_or("the phone's data connection closed")?
            }
            _ = tokio::time::sleep_until(deadline) => {
                return Err(format!("{marker:?} did not arrive within {timeout:?}"));
            }
        };
        let mut frames = vec![first];
        while let Ok(frame) = phone.data_events.try_recv() {
            frames.push(frame);
        }
        let mut got = false;
        for frame in frames {
            if let Frame::Event(event) = frame {
                if event.event == RpcEventKind::SessionOutput {
                    view.stream.take(&event.payload, &view.epoch)?;
                    got = true;
                }
            }
        }
        if got {
            let ack = RpcRequest::new(
                Uuid::new_v4().to_string(),
                methods::SESSION_ACK,
                json!({
                    "session_id": view.session,
                    "epoch": view.epoch,
                    "through_seq": view.stream.last_seq.to_string(),
                }),
            );
            phone
                .data
                .send_only(ack)
                .await
                .map_err(|error| error.to_string())?;
        }
        if view.stream.has(marker) {
            return Ok(started.elapsed());
        }
    }
}

fn flood(round: u32) -> (String, String) {
    (
        format!("yes iyagi-flood | head -c {FLOOD_BYTES}; echo flood-$((40+{round}))-done\n"),
        format!("flood-{}-done", 40 + round),
    )
}

/// Runs the desktop's reader on a blocking thread while the test does
/// something else, and hands the view back with the result.
fn desktop_round(
    mut view: DesktopView,
    marker: String,
) -> tokio::task::JoinHandle<(DesktopView, Result<Duration, String>)> {
    tokio::task::spawn_blocking(move || {
        let result = view.stream_until(&marker, Duration::from_secs(60));
        (view, result)
    })
}

/// The "expected seq …, sent …" of every view the daemon dropped for a gap.
fn gaps(log: &str) -> Vec<&str> {
    log.lines()
        .filter_map(|line| line.split("send stream gap: ").nth(1))
        .collect()
}

/// A daemon with remote access on, `shells` shells, and a paired phone
/// connected behind a relay that can cut it off.
struct Setup {
    daemon: DaemonProc,
    desktop: LocalClient,
    shells: Vec<String>,
    phone: remote::RemoteConnection,
    // An asleep phone closes nothing: its endpoint stays up.
    _transport: IrohTransport,
    asleep: Arc<AtomicBool>,
    relayed: Arc<AtomicU64>,
}

async fn setup(tag: &str, shells: usize) -> Setup {
    let daemon = DaemonProc::spawn(tag, Some(common::relaxed_admission(json!({}))));
    let (mut desktop, _) = LocalClient::control(&daemon.endpoint, &daemon.token);
    let listen = {
        let socket = std::net::UdpSocket::bind("127.0.0.1:0").expect("UDP probe");
        socket.local_addr().expect("UDP address")
    };
    let enabled = desktop
        .request("remote.enable", json!({"listen": listen.to_string()}))
        .expect("enable remote");
    let host_id = enabled["host_id"].as_str().expect("host id").to_owned();
    let mut listener = serde_json::Value::Null;
    for _ in 0..600 {
        listener = desktop.request("remote.status", json!({})).unwrap()["listener"].clone();
        if listener["state"] == "open" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(
        listener["state"], "open",
        "remote listener did not open: {listener}"
    );
    let host_key: iroh::EndpointId = host_id.parse().expect("host key");

    let mut launched = Vec::new();
    for _ in 0..shells {
        let mut launch = common::launch_request("shell", &[], "1048576");
        launch["program"] = json!("/bin/sh");
        // Keep the typed test lines out of the developer's real shell history.
        launch["env_overrides"] = json!({"HISTFILE": "/dev/null"});
        let session = desktop.request("workload.launch", launch).expect("shell")["session_id"]
            .as_str()
            .expect("session")
            .to_owned();
        launched.push(session);
    }

    let code = desktop.request("remote.pair_begin", json!({})).unwrap()["code"]
        .as_str()
        .expect("pairing code")
        .to_owned();
    let key = iroh::SecretKey::generate();
    // Pairing and later use are separate QUIC connections in the app.
    let relay = sleep_relay(listen, Arc::default(), Arc::default()).await;
    let pairing = phone_transport(key.clone(), host_key, relay).await;
    remote::authorize_or_pair(&pairing, &host_id, &code, "phone")
        .await
        .expect("pairs");
    drop(pairing);
    let asleep = Arc::new(AtomicBool::new(false));
    let relayed = Arc::new(AtomicU64::new(0));
    let relay = sleep_relay(listen, asleep.clone(), relayed.clone()).await;
    let transport = phone_transport(key, host_key, relay).await;
    let phone = remote::connect(&transport).await.expect("connects");
    Setup {
        daemon,
        desktop,
        shells: launched,
        phone,
        _transport: transport,
        asleep,
        relayed,
    }
}

impl Setup {
    async fn phone_view(&mut self, session: &str, owner: &str) -> PhoneView {
        let view_id = Uuid::new_v4().to_string();
        let attached = call(
            &self.phone.control,
            "session.attach",
            json!({"session_id": session, "view_id": view_id, "access": "reader"}),
        )
        .await;
        assert_eq!(attached["owner_view_id"], owner);
        PhoneView {
            session: session.to_owned(),
            view_id,
            epoch: attached["epoch"].as_str().expect("epoch").to_owned(),
            stream: Stream::default(),
        }
    }

    /// Stops everything and returns the daemon's log.
    fn finish(mut self) -> String {
        let log = std::fs::read_to_string(self.daemon.data_dir.join("daemon-stderr.log"))
            .unwrap_or_default();
        self.phone.close();
        drop(self.desktop);
        self.daemon.kill();
        let _ = std::fs::remove_dir_all(&self.daemon.data_dir);
        let _ = std::fs::remove_file(self.daemon.data_dir.with_extension("test-config.json"));
        log
    }
}

/// The control for the two tests below: a phone alone on a flooding terminal
/// gets every record, so they fail only because a second view watches the
/// same terminal.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_alone_on_a_flooding_terminal_gets_every_record() {
    let mut setup = setup("remote-phone-flood", 1).await;
    let session = setup.shells[0].clone();
    // The phone holds the input itself, so no desktop view exists.
    let view_id = Uuid::new_v4().to_string();
    let attached = call(
        &setup.phone.control,
        "session.attach",
        json!({"session_id": session, "view_id": view_id, "access": "writer"}),
    )
    .await;
    assert_eq!(attached["owner_view_id"], view_id.as_str());
    let mut alone = PhoneView {
        session: session.clone(),
        view_id,
        epoch: attached["epoch"].as_str().expect("epoch").to_owned(),
        stream: Stream::default(),
    };
    let (line, marker) = flood(2);
    call(
        &setup.phone.control,
        "session.input",
        json!({
            "session_id": session,
            "epoch": alone.epoch,
            "input_id": Uuid::new_v4().to_string(),
            "data_b64": base64::engine::general_purpose::STANDARD.encode(line),
        }),
    )
    .await;
    let result = phone_stream_until(
        &mut setup.phone,
        &mut alone,
        &marker,
        Duration::from_secs(60),
    )
    .await;
    let log = setup.finish();
    let report = format!("phone alone {result:?} ({})", alone.stream.report());
    eprintln!("{report}; daemon dropped views for gaps: {:?}", gaps(&log));
    assert!(
        result.is_ok(),
        "the phone gets the whole flood in order: {report}"
    );
}

/// Both devices read and acknowledge one flood together, as the Mac app and
/// a phone do.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_and_the_desktop_on_one_flooding_terminal_both_get_every_record() {
    let mut setup = setup("remote-shared-flood", 1).await;
    let session = setup.shells[0].clone();
    let mut mac = DesktopView::attach(&setup.daemon, &session, "writer");
    let mut watched = setup.phone_view(&session, &mac.view_id).await;
    let (line, marker) = flood(2);
    mac.type_line(&line);
    let desktop = desktop_round(mac, marker.clone());
    let phone = phone_stream_until(
        &mut setup.phone,
        &mut watched,
        &marker,
        Duration::from_secs(60),
    )
    .await;
    let (mac, desktop) = desktop.await.expect("desktop reader");
    let report = format!(
        "desktop {desktop:?} ({}), phone {phone:?} ({})",
        mac.stream.report(),
        watched.stream.report()
    );
    drop(mac);
    let log = setup.finish();
    eprintln!("{report}; daemon dropped views for gaps: {:?}", gaps(&log));
    assert!(
        desktop.is_ok() && phone.is_ok(),
        "both views get the whole flood in order: {report}"
    );
}

/// A phone falls asleep on a terminal that then floods. The desktop must get
/// that flood about as fast as one on a terminal no phone watches, and the
/// daemon must give the phone's view back after iroh's idle timeout.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_desktop_keeps_streaming_while_a_phone_on_the_same_terminal_sleeps() {
    let mut setup = setup("remote-sleeping-flood", 2).await;
    let (alone, watched_session) = (setup.shells[0].clone(), setup.shells[1].clone());

    // A terminal no phone watches gives the desktop's own pace.
    let mut solo = DesktopView::attach(&setup.daemon, &alone, "writer");
    let (line, marker) = flood(2);
    solo.type_line(&line);
    let (solo, baseline) = desktop_round(solo, marker).await.expect("desktop reader");
    let baseline = baseline.expect("the desktop gets a flood no phone watches");

    // The phone watches the other terminal and sees it answer.
    let mut mac = DesktopView::attach(&setup.daemon, &watched_session, "writer");
    let mut watched = setup.phone_view(&watched_session, &mac.view_id).await;
    mac.type_line("echo ready-$((40+2))\n");
    let desktop_ready = desktop_round(mac, "ready-42".to_owned());
    phone_stream_until(
        &mut setup.phone,
        &mut watched,
        "ready-42",
        Duration::from_secs(15),
    )
    .await
    .expect("the phone sees the terminal");
    let (mut mac, ready) = desktop_ready.await.expect("desktop reader");
    ready.expect("the desktop sees the terminal");

    // The phone falls asleep, and that terminal floods.
    assert!(
        setup.relayed.load(Ordering::Relaxed) > 0,
        "the phone talks through its relay"
    );
    setup.asleep.store(true, Ordering::Release);
    let slept = Instant::now();
    mac.stream.longest_wait = Duration::ZERO;
    mac.stream.last_record = None;
    let (line, marker) = flood(3);
    mac.type_line(&line);
    let (mac, flooded) = desktop_round(mac, marker).await.expect("desktop reader");
    let report = format!(
        "alone {baseline:?} ({}); with the phone asleep {flooded:?} ({})",
        solo.stream.report(),
        mac.stream.report()
    );
    eprintln!("{report}");
    let flooded = match flooded {
        Ok(flooded) => flooded,
        Err(error) => {
            drop((solo, mac));
            let log = setup.finish();
            panic!(
                "the desktop keeps streaming while the phone sleeps: {error}; {report}; \
                 daemon dropped views for gaps: {:?}",
                gaps(&log)
            );
        }
    };

    // The daemon gives the sleeping phone's view back. Two more desktop views
    // fill the terminal's four, so a fifth attaches once the phone's is gone.
    for _ in 0..2 {
        setup
            .desktop
            .request(
                "session.attach",
                json!({"session_id": watched_session, "view_id": common::uuid_v4(), "access": "reader"}),
            )
            .expect("another desktop view");
    }
    let late_view = common::uuid_v4();
    // Match remote_sleeping_phone: allow one keep-alive and scheduling slack.
    let release_limit = DEVICE_IDLE_TIMEOUT + Duration::from_secs(10);
    let freed_in = loop {
        match setup.desktop.request(
            "session.attach",
            json!({"session_id": watched_session, "view_id": late_view, "access": "reader"}),
        ) {
            Ok(_) => break slept.elapsed(),
            Err(error) => {
                assert_eq!(error["code"], "INVALID_STATE", "{error}");
                assert!(
                    slept.elapsed() < release_limit,
                    "the sleeping phone still holds its view after {:?}",
                    slept.elapsed()
                );
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        }
    };

    let relayed = setup.relayed.load(Ordering::Relaxed);
    drop((solo, mac));
    let log = setup.finish();
    eprintln!(
        "the phone stopped at record {}; its view was freed {freed_in:?} after it fell asleep; \
         datagrams relayed {relayed}; daemon log: gaps {:?}, {} WARN",
        watched.stream.last_seq,
        gaps(&log),
        log.matches("WARN").count(),
    );
    // Waiting on the phone would stall the desktop for the idle timeout.
    assert!(
        flooded <= baseline * 3 + Duration::from_secs(2),
        "a sleeping phone slows the desktop down: {report}"
    );
    assert!(
        freed_in <= release_limit,
        "the sleeping phone's view was freed after {freed_in:?}, limit {release_limit:?}"
    );
}
