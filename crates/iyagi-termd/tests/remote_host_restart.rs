//! A paired device gets back to a host whose daemon restarted: after an app
//! update or `systemctl --user restart` (SIGTERM), or after a crash (SIGKILL)
//! that systemd's `Restart=always` or the app follows with a new daemon.
//!
//! The device keeps its pairing (no new code) and the host its identity, the
//! remote listener reopens by itself, a revoked device stays revoked, and the
//! terminal that ran before the restart is reported as interrupted under the
//! session id it had, so a device can still open its output.
//!
//! The app keeps one QUIC connection per host (`IrohTransport`). A phone that
//! was connected during the restart must get back through it at once: a
//! stopping host closes its connections, or the phone would wait for the QUIC
//! idle timeout, and a failed `remote::connect` drops the dead connection so
//! the next try dials again (`11-remaining-work.md`). Nothing tells the phone
//! about a crash, so it notices by that idle timeout, which a device's
//! endpoint shortens to `DEVICE_IDLE_TIMEOUT` (QUIC's default is 30 s).

mod common;

use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use common::{Client as LocalClient, DaemonProc};
use serde_json::{json, Value};
use term_client::transport::DEVICE_IDLE_TIMEOUT;
use term_client::{remote, Connection, IrohTransport};
use term_contracts::rpc::{Frame, RpcEventKind};
use tokio::sync::mpsc::UnboundedReceiver;
use uuid::Uuid;

async fn call(connection: &Arc<Connection>, method: &str, params: Value) -> Value {
    connection
        .call(&Uuid::new_v4().to_string(), method, params)
        .await
        .unwrap_or_else(|error| panic!("{method}: {error}"))
}

/// Waits until the daemon's remote listener is open.
async fn wait_listener_open(local: &mut LocalClient) {
    let started = Instant::now();
    loop {
        let status = local
            .request("remote.status", json!({}))
            .expect("remote status");
        if status["listener"]["state"] == "open" {
            return;
        }
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "the remote listener did not open: {status}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Starts a shell from the phone and takes its input, as the phone app does.
/// Returns the workload id, the session and the view's epoch.
async fn start_shell(phone: &remote::RemoteConnection) -> (Value, String, Value) {
    let mut launch = common::launch_request("shell", &[], "1048576");
    launch["program"] = json!("/bin/sh");
    // Keep the typed test lines out of the developer's real shell history.
    launch["env_overrides"] = json!({"HISTFILE": "/dev/null"});
    let launched = call(&phone.control, "workload.launch", launch).await;
    let session = launched["session_id"].as_str().expect("session").to_owned();
    let attached = call(
        &phone.control,
        "session.attach",
        json!({"session_id": session, "view_id": Uuid::new_v4().to_string(), "access": "writer"}),
    )
    .await;
    (
        launched["workload_id"].clone(),
        session,
        attached["epoch"].clone(),
    )
}

/// Types `echo <word>-$((40+n))` and waits for the shell's answer. The
/// terminal echoes the typed line as is, so only the shell prints the sum.
async fn shell_answers(
    phone: &mut remote::RemoteConnection,
    session: &str,
    epoch: &Value,
    word: &str,
    n: u32,
) {
    call(
        &phone.control,
        "session.input",
        json!({
            "session_id": session,
            "epoch": epoch,
            "input_id": Uuid::new_v4().to_string(),
            "data_b64": base64::engine::general_purpose::STANDARD
                .encode(format!("echo {word}-$((40+{n}))\n")),
        }),
    )
    .await;
    wait_for_text(&mut phone.data_events, &format!("{word}-{}", 40 + n)).await;
}

/// Reads session output until `text` shows up.
async fn wait_for_text(events: &mut UnboundedReceiver<Frame>, text: &str) {
    let seen = tokio::time::timeout(Duration::from_secs(15), async {
        let mut output = String::new();
        while let Some(frame) = events.recv().await {
            let Frame::Event(event) = frame else {
                continue;
            };
            if event.event == RpcEventKind::SessionOutput {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(event.payload["data_b64"].as_str().unwrap_or_default())
                    .expect("output base64");
                output.push_str(&String::from_utf8_lossy(&bytes));
                if output.contains(text) {
                    return;
                }
            }
        }
        panic!("the data connection closed before {text:?} arrived");
    })
    .await;
    assert!(seen.is_ok(), "{text:?} did not arrive within 15 s");
}

#[derive(Clone, Copy, Debug)]
enum Stop {
    /// SIGTERM: an app update or `systemctl --user restart`.
    Graceful,
    /// SIGKILL: a crash.
    Crash,
    /// SIGKILL with no proactive retry until the old connection reports closure.
    CrashWaitForNotice,
}

/// What one restart took.
struct Restart {
    /// From the new daemon's ready until its remote listener was open.
    reopened: Duration,
    /// From the listener's opening until a paired tablet that dials with a
    /// new endpoint was connected.
    fresh: Duration,
    /// From the stop until the phone's old connection closed, if within a
    /// minute. Nothing tells the phone about a crash, so the idle timeout does.
    noticed: Option<Duration>,
    /// From the listener's opening until the phone was connected again
    /// through the transport it already had, retrying as the app does.
    reconnected: Duration,
    /// From the stop through a successful RPC on the recovered phone connection.
    recovered: Duration,
    attempts: u32,
    /// Why the last failed attempt failed.
    last_error: String,
}

/// Restarts the daemon under a connected, paired phone, brings the phone
/// back through the transport it already had, and checks the host through a
/// paired tablet with a new endpoint.
async fn restart_under_a_paired_phone(stop: Stop) -> Restart {
    let overrides = common::relaxed_admission(json!({}));
    let mut first = DaemonProc::spawn("remote-host-restart", Some(overrides.clone()));
    let data_dir = first.data_dir.clone();
    let (mut local, _) = LocalClient::control(&first.endpoint, &first.token);
    let listen = {
        let socket = std::net::UdpSocket::bind("127.0.0.1:0").expect("UDP probe");
        socket.local_addr().expect("UDP address")
    };
    let host_id = local
        .request("remote.enable", json!({"listen": listen.to_string()}))
        .expect("enable remote")["host_id"]
        .as_str()
        .expect("host id")
        .to_owned();
    wait_listener_open(&mut local).await;
    let host_key: iroh::EndpointId = host_id.parse().expect("host key");

    // The phone under test, an old phone that gets revoked, and a tablet.
    let keys: Vec<iroh::SecretKey> = (0..3).map(|_| iroh::SecretKey::generate()).collect();
    for (key, name) in keys.iter().zip(["phone", "old phone", "tablet"]) {
        let code = local.request("remote.pair_begin", json!({})).unwrap()["code"]
            .as_str()
            .expect("pairing code")
            .to_owned();
        let pairing = IrohTransport::new(key.clone(), host_key, listen)
            .await
            .expect("pairing endpoint");
        remote::authorize_or_pair(&pairing, &host_id, &code, name)
            .await
            .expect("pairs");
    }
    let revoked = local
        .request(
            "remote.revoke",
            json!({"device_id": keys[1].public().to_string()}),
        )
        .expect("revoke");
    assert_eq!(revoked["revoked"], true);
    drop(local);

    // The app keeps this transport, and the QUIC connection in it, across
    // reconnects.
    let transport = IrohTransport::new(keys[0].clone(), host_key, listen)
        .await
        .expect("phone endpoint");
    let mut phone = remote::connect(&transport).await.expect("connects");
    let (before, session, epoch) = start_shell(&phone).await;
    shell_answers(&mut phone, &session, &epoch, "before", 2).await;

    // Stop the daemon while watching the phone's connection.
    let stopped = Instant::now();
    let watcher = tokio::spawn(async move {
        let closed = tokio::time::timeout(Duration::from_secs(60), async {
            while phone.control_events.recv().await.is_some() {}
        })
        .await;
        phone.close();
        closed.ok().map(|()| stopped.elapsed())
    });
    match stop {
        Stop::Graceful => {
            let sent = Command::new("kill")
                .args(["-TERM", &first.child.id().to_string()])
                .status()
                .expect("kill");
            assert!(sent.success(), "SIGTERM was not sent");
        }
        Stop::Crash | Stop::CrashWaitForNotice => first.child.kill().expect("SIGKILL"),
    }
    let exit = common::wait_exit(&mut first.child, Duration::from_secs(30)).expect("stops");
    let exited = stopped.elapsed();
    let first_log = std::fs::read_to_string(data_dir.join("daemon-stderr.log")).unwrap_or_default();
    drop(first);

    // A new daemon on the same data directory, as systemd or the app starts it.
    let mut second = DaemonProc::spawn_on(data_dir.clone(), "remote-host-restart", Some(overrides));
    let (mut local, _) = LocalClient::control(&second.endpoint, &second.token);
    let ready = Instant::now();
    wait_listener_open(&mut local).await;
    let reopened = ready.elapsed();
    let status = local.request("remote.status", json!({})).unwrap();
    assert_eq!(
        status["host_id"],
        host_id.as_str(),
        "the host keeps its identity"
    );
    let open_at = Instant::now();

    // A paired tablet with a new endpoint gets in at once, without a code.
    let tablet_transport = IrohTransport::new(keys[2].clone(), host_key, listen)
        .await
        .expect("tablet endpoint");
    let mut tablet =
        tokio::time::timeout(Duration::from_secs(10), remote::connect(&tablet_transport))
            .await
            .expect("the tablet connects within 10 s")
            .expect("the tablet keeps its pairing");
    let fresh = open_at.elapsed();

    // The existing proactive retry can finish before the old connection closes.
    // Also exercise a phone that learns of the crash only from its event stream.
    let mut watcher = Some(watcher);
    let mut noticed = None;
    if matches!(stop, Stop::CrashWaitForNotice) {
        noticed = watcher.take().unwrap().await.expect("watcher");
        assert!(noticed.is_some(), "phone never noticed the crash");
        // Allow a full foreground poll interval before the app discovers closure.
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    // The phone reconnects through the transport it already had, retrying.
    let mut attempts = 0;
    let mut last_error = String::new();
    let connection = loop {
        attempts += 1;
        match tokio::time::timeout(Duration::from_secs(5), remote::connect(&transport)).await {
            Ok(Ok(connection)) => break connection,
            Ok(Err(error)) => last_error = error.to_string(),
            Err(_) => last_error = "no answer within 5 s".to_owned(),
        }
        assert!(
            open_at.elapsed() < Duration::from_secs(90),
            "the phone did not reconnect within 90 s: {last_error}"
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    };
    let reconnected = open_at.elapsed();
    call(&connection.control, "host.info", json!({})).await;
    let recovered = stopped.elapsed();
    connection.close();
    if let Some(watcher) = watcher {
        noticed = watcher.await.expect("watcher");
    }

    // The terminal from before the restart is over.
    let snapshot = call(&tablet.control, "system.snapshot", json!({})).await;
    let old_terminal = snapshot["workloads"]
        .as_array()
        .expect("workloads")
        .iter()
        .find(|workload| workload["workload_id"] == before)
        .cloned()
        .expect("the old terminal is listed");
    assert_eq!(old_terminal["state"], "INTERRUPTED", "{old_terminal}");

    // It keeps its session id: a device's saved pane opens what it printed.
    assert_eq!(
        old_terminal["session_id"],
        session.as_str(),
        "{old_terminal}"
    );
    let attached = call(
        &tablet.control,
        "session.attach",
        json!({"session_id": session, "view_id": Uuid::new_v4().to_string(), "access": "reader"}),
    )
    .await;
    assert_eq!(attached["exited"], true, "{attached}");
    wait_for_text(&mut tablet.data_events, "before-42").await;

    // A new terminal works.
    let (_, session, epoch) = start_shell(&tablet).await;
    shell_answers(&mut tablet, &session, &epoch, "after", 3).await;
    tablet.close();

    // A revoked device stays revoked.
    let old_phone = IrohTransport::new(keys[1].clone(), host_key, listen)
        .await
        .expect("old phone endpoint");
    let refused = remote::authorize_or_pair(&old_phone, &host_id, "", "old phone")
        .await
        .err()
        .map(|error| error.to_string());
    assert!(
        refused
            .as_deref()
            .is_some_and(|error| error.contains("pairing code required")),
        "a revoked device must need a new code: {refused:?}"
    );

    let second_log =
        std::fs::read_to_string(data_dir.join("daemon-stderr.log")).unwrap_or_default();
    eprintln!(
        "{stop:?}: first daemon {exit} after {exited:?}; listener open {reopened:?} after \
         ready; tablet in {fresh:?}; phone noticed {noticed:?}, back in {reconnected:?} \
         after {attempts} attempts (last error: {last_error}); stop to host.info {recovered:?}; WARN lines {} then {}",
        first_log.matches(" WARN ").count(),
        second_log.matches(" WARN ").count(),
    );

    drop(local);
    second.kill();
    let _ = std::fs::remove_dir_all(&data_dir);
    let _ = std::fs::remove_file(data_dir.with_extension("test-config.json"));
    Restart {
        reopened,
        fresh,
        noticed,
        reconnected,
        recovered,
        attempts,
        last_error,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_waiting_for_disconnect_recovers_within_twenty_seconds_of_crash() {
    let restart = restart_under_a_paired_phone(Stop::CrashWaitForNotice).await;
    assert!(
        restart.recovered <= Duration::from_secs(20),
        "SIGKILL to host.info took {:?}, disconnect noticed at {:?}, attempts: {}, last error: {}",
        restart.recovered,
        restart.noticed,
        restart.attempts,
        restart.last_error
    );
}

fn assert_devices_get_back_in(restart: &Restart) {
    assert!(
        restart.reopened < Duration::from_secs(5),
        "the remote listener reopened {:?} after the daemon was ready",
        restart.reopened
    );
    assert!(
        restart.fresh < Duration::from_secs(5),
        "a paired device got in {:?} after the listener reopened",
        restart.fresh
    );
    assert!(
        restart.reconnected < Duration::from_secs(5),
        "the phone got back {:?} after the listener reopened, in {} attempts (last error: {})",
        restart.reconnected,
        restart.attempts,
        restart.last_error
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_connected_phone_notices_a_graceful_restart_and_gets_back_at_once() {
    let restart = restart_under_a_paired_phone(Stop::Graceful).await;
    assert_devices_get_back_in(&restart);
    assert!(
        restart
            .noticed
            .is_some_and(|noticed| noticed < Duration::from_secs(5)),
        "the phone noticed the restart after {:?}",
        restart.noticed
    );
}

/// Nothing tells the phone about a crash: it notices by its endpoint's idle
/// timeout, not QUIC's 30 s default. Once it tries again, the host is back,
/// so it must get in at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_retrying_after_the_host_daemon_crashes_gets_back_at_once() {
    let restart = restart_under_a_paired_phone(Stop::Crash).await;
    assert_devices_get_back_in(&restart);
    // The idle timer may start again once, at the phone's next keep-alive (5 s).
    let limit = DEVICE_IDLE_TIMEOUT + Duration::from_secs(10);
    assert!(
        restart.noticed.is_some_and(|noticed| noticed < limit),
        "the phone noticed the crash after {:?}, not within {limit:?}",
        restart.noticed
    );
}
