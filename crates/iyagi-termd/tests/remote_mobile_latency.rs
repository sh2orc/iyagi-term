//! A phone on a slow mobile network (design §12: are the 2 s hello and 5 s
//! RPC timeouts and the QUIC handshake enough at a few hundred ms?). A UDP
//! relay holds every datagram back half a round trip in each direction
//! between the app's own iroh transport and a real daemon. Pairing, a
//! reconnect on a fresh QUIC connection (the app coming back from the
//! background), RPCs and shell input/output must all work through it.

mod common;

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use common::{Client as LocalClient, DaemonProc};
use serde_json::{json, Value};
use term_client::transport::device_transport_config;
use term_client::{remote, Connection, IrohTransport};
use term_contracts::rpc::{Frame, RpcEventKind};
use tokio::net::UdpSocket;
use uuid::Uuid;

/// A poor but usable mobile link (3G, or a crowded cell).
const ROUND_TRIP: Duration = Duration::from_millis(800);

/// Relays datagrams between one client and `target`, holding each back
/// `one_way` in both directions. Returns the address the client dials: on
/// IPv6 loopback, while `target` is IPv4.
async fn delay_relay(target: SocketAddr, one_way: Duration) -> SocketAddr {
    let outer = Arc::new(UdpSocket::bind("[::1]:0").await.expect("relay"));
    let inner = Arc::new(UdpSocket::bind("127.0.0.1:0").await.expect("relay"));
    inner.connect(target).await.expect("relay target");
    let client: Arc<Mutex<Option<SocketAddr>>> = Arc::default();
    let (to_host, from_client, client_seen) = (inner.clone(), outer.clone(), client.clone());
    tokio::spawn(async move {
        let mut buf = vec![0u8; 65_536];
        loop {
            // A refused send comes back as an error here; keep relaying.
            let Ok((len, from)) = from_client.recv_from(&mut buf).await else {
                continue;
            };
            *client_seen.lock().unwrap() = Some(from);
            let (to_host, packet) = (to_host.clone(), buf[..len].to_vec());
            tokio::spawn(async move {
                tokio::time::sleep(one_way).await;
                let _ = to_host.send(&packet).await;
            });
        }
    });
    let relay = outer.local_addr().expect("relay address");
    tokio::spawn(async move {
        let mut buf = vec![0u8; 65_536];
        loop {
            let Ok(len) = inner.recv(&mut buf).await else {
                continue;
            };
            let Some(to) = *client.lock().unwrap() else {
                continue;
            };
            let (to_client, packet) = (outer.clone(), buf[..len].to_vec());
            tokio::spawn(async move {
                tokio::time::sleep(one_way).await;
                let _ = to_client.send_to(&packet, to).await;
            });
        }
    });
    relay
}

/// The phone's endpoint, on IPv6 loopback only. The daemon listens on IPv4
/// only, so iroh cannot find a direct path around the relay (on one IPv4
/// loopback it does, at once).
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
        .unwrap_or_else(|error| panic!("{method} over a slow link: {error}"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_on_a_slow_network_pairs_reconnects_and_types() {
    let mut daemon =
        DaemonProc::spawn("remote-latency", Some(common::relaxed_admission(json!({}))));
    let (mut local, _) = LocalClient::control(&daemon.endpoint, &daemon.token);
    let listen = {
        let socket = std::net::UdpSocket::bind("127.0.0.1:0").expect("UDP probe");
        socket.local_addr().expect("UDP address")
    };
    let enabled = local
        .request("remote.enable", json!({"listen": listen.to_string()}))
        .expect("enable remote");
    let host_id = enabled["host_id"].as_str().expect("host id").to_owned();
    for _ in 0..100 {
        if local.request("remote.status", json!({})).unwrap()["listener"]["state"] == "open" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let code = local.request("remote.pair_begin", json!({})).unwrap()["code"]
        .as_str()
        .expect("pairing code")
        .to_owned();
    let host_key: iroh::EndpointId = host_id.parse().expect("host key");
    let device_key = iroh::SecretKey::generate();

    // First use: QUIC handshake, the control hello the app tries first (an
    // unknown device is refused), then the pairing hello.
    let relay = delay_relay(listen, ROUND_TRIP / 2).await;
    let started = Instant::now();
    let first = phone_transport(device_key.clone(), host_key, relay).await;
    remote::authorize_or_pair(&first, &host_id, &code, "phone")
        .await
        .expect("pairs over a slow link");
    let paired_in = started.elapsed();
    drop(first);

    // Back from the background: a new endpoint and QUIC connection, then
    // the control and data hellos. Its own relay, so late datagrams of the
    // dropped endpoint cannot redirect this one's.
    let relay = delay_relay(listen, ROUND_TRIP / 2).await;
    let started = Instant::now();
    let transport = phone_transport(device_key, host_key, relay).await;
    let mut phone = remote::connect(&transport)
        .await
        .expect("reconnects over a slow link");
    let reconnected_in = started.elapsed();

    let started = Instant::now();
    call(&phone.control, "host.info", json!({})).await;
    let rpc_in = started.elapsed();
    assert!(
        rpc_in >= ROUND_TRIP * 3 / 4,
        "the RPC must cross the relay, took {rpc_in:?}"
    );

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
    let started = Instant::now();
    call(
        &phone.control,
        "session.input",
        json!({
            "session_id": session,
            "epoch": attached["epoch"],
            "input_id": Uuid::new_v4().to_string(),
            "data_b64": base64::engine::general_purpose::STANDARD.encode("echo slow-$((40+2))\n"),
        }),
    )
    .await;
    let output = tokio::time::timeout(Duration::from_secs(30), async {
        let mut output = String::new();
        while let Some(frame) = phone.data_events.recv().await {
            let Frame::Event(event) = frame else {
                continue;
            };
            if event.event == RpcEventKind::SessionOutput {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(event.payload["data_b64"].as_str().unwrap_or_default())
                    .expect("output base64");
                output.push_str(&String::from_utf8_lossy(&bytes));
                if output.contains("slow-42") {
                    return;
                }
            }
        }
        panic!("the data connection closed before the shell answered");
    })
    .await;
    assert!(
        output.is_ok(),
        "no shell output within 30 s over a slow link"
    );
    let typed_in = started.elapsed();
    eprintln!(
        "round trip {ROUND_TRIP:?}: pairing {paired_in:?}, reconnect {reconnected_in:?}, \
         host.info {rpc_in:?}, input to shell output {typed_in:?}"
    );

    phone.close();
    drop(local);
    daemon.kill();
    let _ = std::fs::remove_dir_all(&daemon.data_dir);
    let _ = std::fs::remove_file(daemon.data_dir.with_extension("test-config.json"));
}
