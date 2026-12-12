//! A phone that goes to sleep (or out of coverage) while it watches a
//! terminal stops answering without closing its connection, so nothing tells
//! the daemon. The daemon must notice by itself, through the QUIC idle
//! timeout (the phones ask for `DEVICE_IDLE_TIMEOUT`, as the app does), and
//! give back the phone's view (4 per session) and the input it held.
//! Otherwise every sleep and wake leaves a view behind until the terminal
//! takes no more viewers. A phone that is only idle must stay, also past that
//! timeout: iroh's keep-alives keep its connection open.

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
use term_contracts::rpc::{Frame, RpcEventKind};
use tokio::net::UdpSocket;
use tokio::sync::mpsc::UnboundedReceiver;
use uuid::Uuid;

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

/// The phone's endpoint, with the app's QUIC settings, on IPv6 loopback only
/// (see [`sleep_relay`]).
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

async fn type_line(connection: &Arc<Connection>, session: &str, epoch: &Value, line: &str) {
    call(
        connection,
        "session.input",
        json!({
            "session_id": session,
            "epoch": epoch,
            "input_id": Uuid::new_v4().to_string(),
            "data_b64": base64::engine::general_purpose::STANDARD.encode(line),
        }),
    )
    .await;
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

fn attach(session: &str, view: &str, access: &str) -> Value {
    json!({"session_id": session, "view_id": view, "access": access})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sleeping_phone_gives_back_its_view_and_input_while_an_idle_one_stays() {
    let mut daemon = DaemonProc::spawn(
        "remote-sleeping-phone",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut desktop, _) = LocalClient::control(&daemon.endpoint, &daemon.token);
    let listen = {
        let socket = std::net::UdpSocket::bind("127.0.0.1:0").expect("UDP probe");
        socket.local_addr().expect("UDP address")
    };
    let enabled = desktop
        .request("remote.enable", json!({"listen": listen.to_string()}))
        .expect("enable remote");
    let host_id = enabled["host_id"].as_str().expect("host id").to_owned();
    for _ in 0..100 {
        if desktop.request("remote.status", json!({})).unwrap()["listener"]["state"] == "open" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let host_key: iroh::EndpointId = host_id.parse().expect("host key");

    let mut shells = Vec::new();
    for _ in 0..2 {
        let mut launch = common::launch_request("shell", &[], "1048576");
        launch["program"] = json!("/bin/sh");
        // Keep the typed test lines out of the developer's real shell history.
        launch["env_overrides"] = json!({"HISTFILE": "/dev/null"});
        let launched = desktop.request("workload.launch", launch).expect("shell");
        shells.push(launched["session_id"].as_str().expect("session").to_owned());
    }
    let (busy, quiet) = (shells[0].clone(), shells[1].clone());

    // Two paired phones, each behind its own relay.
    let mut phones = Vec::new();
    for name in ["idle", "sleeping"] {
        let code = desktop.request("remote.pair_begin", json!({})).unwrap()["code"]
            .as_str()
            .expect("pairing code")
            .to_owned();
        let key = iroh::SecretKey::generate();
        // Pairing and later use are separate QUIC connections in the app.
        // Each gets its own relay, so late datagrams of the first cannot
        // redirect the second's.
        let relay = sleep_relay(listen, Arc::default(), Arc::default()).await;
        let pairing = phone_transport(key.clone(), host_key, relay).await;
        remote::authorize_or_pair(&pairing, &host_id, &code, name)
            .await
            .expect("pairs");
        drop(pairing);
        let asleep = Arc::new(AtomicBool::new(false));
        let relayed = Arc::new(AtomicU64::new(0));
        let relay = sleep_relay(listen, asleep.clone(), relayed.clone()).await;
        let transport = phone_transport(key.clone(), host_key, relay).await;
        let connection = remote::connect(&transport).await.expect("connects");
        phones.push((key, transport, connection, asleep, relayed));
    }
    // The transports stay alive: an asleep phone does not close anything.
    let (sleeping_key, _sleeping_transport, mut sleeping, asleep, sleeping_relayed) =
        phones.pop().expect("sleeping phone");
    let (_, _idle_transport, mut idle, _, idle_relayed) = phones.pop().expect("idle phone");

    // The idle phone holds the quiet terminal's input and then sends nothing.
    let idle_view = Uuid::new_v4().to_string();
    let idle_attach = call(
        &idle.control,
        "session.attach",
        attach(&quiet, &idle_view, "writer"),
    )
    .await;
    let idle_since = Instant::now();

    // The sleeping phone holds the busy terminal's input and watches its
    // output stream in.
    let sleeping_view = Uuid::new_v4().to_string();
    let sleeping_attach = call(
        &sleeping.control,
        "session.attach",
        attach(&busy, &sleeping_view, "writer"),
    )
    .await;
    type_line(
        &sleeping.control,
        &busy,
        &sleeping_attach["epoch"],
        "while :; do echo tick-$((40+2)); sleep 0.2; done\n",
    )
    .await;
    wait_for_text(&mut sleeping.data_events, "tick-42").await;

    // The desktop fills the busy terminal's other three views.
    for _ in 0..3 {
        let view = Uuid::new_v4().to_string();
        let attached = desktop
            .request("session.attach", attach(&busy, &view, "reader"))
            .expect("desktop view");
        assert_eq!(attached["owner_view_id"], sleeping_view.as_str());
    }
    let late_view = Uuid::new_v4().to_string();
    let full = desktop
        .request("session.attach", attach(&busy, &late_view, "reader"))
        .expect_err("a fifth view is refused");
    assert_eq!(full["code"], "INVALID_STATE", "{full}");

    // The phone goes to sleep: from now on not one datagram gets through.
    assert!(
        sleeping_relayed.load(Ordering::Relaxed) > 0,
        "the phone talks through its relay"
    );
    asleep.store(true, Ordering::Release);
    let slept = Instant::now();
    let freed = loop {
        match desktop.request("session.attach", attach(&busy, &late_view, "reader")) {
            Ok(attached) => break attached,
            Err(error) => {
                assert_eq!(error["code"], "INVALID_STATE", "{error}");
                assert!(
                    slept.elapsed() < Duration::from_secs(90),
                    "the sleeping phone still holds its view after {:?}",
                    slept.elapsed()
                );
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        }
    };
    let freed_in = slept.elapsed();
    assert!(
        freed["owner_view_id"].is_null(),
        "the sleeping phone still holds the input: {freed}"
    );

    // The idle phone, silent all this time and past the idle timeout and one
    // more keep-alive, still types and sees the echo.
    let quiet_until = idle_since + DEVICE_IDLE_TIMEOUT + Duration::from_secs(5);
    tokio::time::sleep_until(quiet_until.into()).await;
    let idle_for = idle_since.elapsed();
    type_line(
        &idle.control,
        &quiet,
        &idle_attach["epoch"],
        "echo idle-$((20+22))\n",
    )
    .await;
    wait_for_text(&mut idle.data_events, "idle-42").await;

    // Awake again, the app reconnects on a new endpoint and QUIC connection
    // and gets the view back once the desktop has let one go.
    desktop
        .request(
            "session.detach",
            json!({"session_id": busy, "view_id": late_view}),
        )
        .expect("desktop lets a view go");
    let relay = sleep_relay(listen, Arc::default(), Arc::default()).await;
    let woken_transport = phone_transport(sleeping_key, host_key, relay).await;
    let mut woken = remote::connect(&woken_transport)
        .await
        .expect("reconnects after waking");
    let woken_view = Uuid::new_v4().to_string();
    let reattached = call(
        &woken.control,
        "session.attach",
        attach(&busy, &woken_view, "writer"),
    )
    .await;
    assert_eq!(reattached["owner_view_id"], woken_view.as_str());
    wait_for_text(&mut woken.data_events, "tick-42").await;

    let log =
        std::fs::read_to_string(daemon.data_dir.join("daemon-stderr.log")).unwrap_or_default();
    eprintln!(
        "sleeping phone's view and input freed {freed_in:?} after its last datagram; \
         idle phone answered after {idle_for:?} of silence; datagrams relayed: idle {}, \
         sleeping {}; daemon log: {} \"control queue full\", {} WARN",
        idle_relayed.load(Ordering::Relaxed),
        sleeping_relayed.load(Ordering::Relaxed),
        log.matches("control queue full").count(),
        log.matches("WARN").count(),
    );
    // The daemon's idle timer may start again once, at its next keep-alive.
    assert!(
        freed_in <= DEVICE_IDLE_TIMEOUT + Duration::from_secs(10),
        "a sleeping phone must be let go within the idle timeout ({DEVICE_IDLE_TIMEOUT:?}), \
         took {freed_in:?}"
    );

    idle.close();
    sleeping.close();
    woken.close();
    drop(desktop);
    daemon.kill();
    let _ = std::fs::remove_dir_all(&daemon.data_dir);
    let _ = std::fs::remove_file(daemon.data_dir.with_extension("test-config.json"));
}
