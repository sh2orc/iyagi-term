mod common;

use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use common::{Client as LocalClient, DaemonProc};
use serde_json::{json, Value};
use term_client::{remote, BridgeError, Connection, IrohTransport, Transport};
use term_contracts::rpc::{Frame, PairHelloResult, RpcEventKind};
use uuid::Uuid;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ephemeral_listener_reports_a_usable_allocated_port() {
    let mut daemon = DaemonProc::spawn("remote-ephemeral", None);
    let (mut local, _) = LocalClient::control(&daemon.endpoint, &daemon.token);
    let enabled = local
        .request("remote.enable", json!({"listen": "127.0.0.1:0"}))
        .expect("enable remote");
    let host_id = enabled["host_id"].as_str().expect("host id").to_owned();
    let mut bound = None;
    for _ in 0..100 {
        let status = local.request("remote.status", json!({})).expect("status");
        if status["listener"]["state"] == "open" {
            bound = Some(
                status["listener"]["address"]
                    .as_str()
                    .unwrap()
                    .parse::<std::net::SocketAddr>()
                    .unwrap(),
            );
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let bound = bound.expect("remote listener opened");
    assert!(bound.ip().is_loopback());
    assert_ne!(bound.port(), 0);
    let (transport, _) = paired_transport(&mut local, &host_id, bound, "ephemeral").await;
    let connection = remote::connect(&transport)
        .await
        .expect("connect using reported address");
    call(&connection.control, "system.snapshot", json!({}))
        .await
        .expect("remote snapshot");
    connection.close();
    daemon.kill();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn loopback_iroh_pair_control_data_shell_takeover_and_revoke() {
    let mut daemon = DaemonProc::spawn("remote-iroh", Some(common::relaxed_admission(json!({}))));
    let (mut local, _) = LocalClient::control(&daemon.endpoint, &daemon.token);
    let listen = free_udp_addr();
    let enabled = local
        .request("remote.enable", json!({"listen": listen.to_string()}))
        .expect("enable remote");
    let host_id = enabled["host_id"].as_str().expect("host id").to_owned();
    for _ in 0..100 {
        let status = local.request("remote.status", json!({})).expect("status");
        if status["listener"]["state"] == "open" {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    let (transport_one, paired_one) = paired_transport(&mut local, &host_id, listen, "one").await;
    let (transport_two, paired_two) = paired_transport(&mut local, &host_id, listen, "two").await;
    assert_ne!(paired_one.device_id, paired_two.device_id);
    let mut one = remote::connect(&transport_one).await.expect("remote one");
    let mut two = remote::connect(&transport_two).await.expect("remote two");

    let info = call(&one.control, "host.info", json!({}))
        .await
        .expect("host info");
    assert!(info.get("journal_disk_mount").is_some());

    let launch = call(&one.control, "workload.launch", launch_request())
        .await
        .expect("remote shell launch");
    let workload_id = launch["workload_id"]
        .as_str()
        .expect("workload id")
        .to_owned();
    let session_id = launch["session_id"]
        .as_str()
        .expect("session id")
        .to_owned();
    let view_one = Uuid::new_v4().to_string();
    let view_two = Uuid::new_v4().to_string();
    let attach_one = call(
        &one.control,
        "session.attach",
        json!({"session_id": session_id, "view_id": view_one, "access": "writer", "client_label": "one"}),
    )
    .await
    .expect("writer attach");
    let reader = call(
        &two.control,
        "session.attach",
        json!({"session_id": session_id, "view_id": view_two, "access": "reader", "client_label": "two"}),
    )
    .await
    .expect("reader attach");
    assert_eq!(reader["owner_view_id"], view_one);
    assert_eq!(reader["owner_label"], "one");

    send_input(
        &one.control,
        &session_id,
        attach_one["epoch"].as_str().expect("epoch one"),
        "echo remote-one\n",
    )
    .await
    .expect("writer input");
    wait_for_output(&mut one.data_events, "remote-one").await;
    wait_for_output(&mut two.data_events, "remote-one").await;

    let takeover = call(
        &two.control,
        "session.take_control",
        json!({"session_id": session_id, "view_id": view_two, "expected_owner": view_one}),
    )
    .await
    .expect("take control");
    let changed = wait_for_owner_changed(&mut two.control_events).await;
    assert_eq!(changed["new_owner"], view_two);
    assert_eq!(changed["new_owner_label"], "two");
    let reattach_error = call(
        &one.control,
        "session.attach",
        json!({"session_id": session_id, "view_id": view_one, "access": "writer", "require_current_owner": true}),
    )
    .await
    .expect_err("a demoted view cannot reclaim control by reattaching");
    assert_eq!(
        reattach_error.into_rpc().code,
        term_contracts::ErrorCode::InvalidState
    );
    let error = send_input(
        &one.control,
        &session_id,
        attach_one["epoch"].as_str().expect("epoch one"),
        "echo should-not-run\n",
    )
    .await
    .expect_err("old writer must be demoted");
    assert_eq!(
        error.into_rpc().code,
        term_contracts::ErrorCode::NotInputOwner
    );
    send_input(
        &two.control,
        &session_id,
        takeover["epoch"].as_str().expect("epoch two"),
        "echo remote-two\n",
    )
    .await
    .expect("new writer input");
    wait_for_output(&mut one.data_events, "remote-two").await;
    wait_for_output(&mut two.data_events, "remote-two").await;

    let revoked = local
        .request("remote.revoke", json!({"device_id": paired_one.device_id}))
        .expect("revoke one");
    assert_eq!(revoked["revoked"], true);
    tokio::time::timeout(Duration::from_secs(5), async {
        while !one.control.is_closed() || !one.data.is_closed() {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("revoked control and data connections close promptly");
    assert!(!two.control.is_closed() && !two.data.is_closed());
    assert!(
        remote::connect(&transport_one).await.is_err(),
        "revoked key cannot reconnect"
    );
    let devices = local.request("remote.devices", json!({})).expect("devices");
    assert_eq!(devices["devices"].as_array().expect("device list").len(), 1);
    assert_eq!(devices["devices"][0]["device_id"], paired_two.device_id);

    let _ = local.request(
        "workload.cancel",
        json!({"request_id": Uuid::new_v4().to_string(), "workload_id": workload_id}),
    );
    let _ = local.request("remote.revoke", json!({"device_id": paired_two.device_id}));
    one.close();
    two.close();
    drop(local);
    daemon.kill();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn authorized_device_recovers_without_repairing_or_consuming_a_code() {
    let mut daemon = DaemonProc::spawn(
        "remote-recover-host",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut local, _) = LocalClient::control(&daemon.endpoint, &daemon.token);
    let listen = free_udp_addr();
    let enabled = local
        .request("remote.enable", json!({"listen": listen.to_string()}))
        .unwrap();
    let host_id = enabled["host_id"].as_str().unwrap().to_owned();
    for _ in 0..100 {
        if local.request("remote.status", json!({})).unwrap()["listener"]["state"] == "open" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let host_key = host_id.parse().unwrap();
    let transport = IrohTransport::new(iroh::SecretKey::generate(), host_key, listen)
        .await
        .unwrap();

    // An unknown key cannot gain access merely by leaving the code empty.
    assert!(
        remote::authorize_or_pair(&transport, &host_id, "", "macbook")
            .await
            .is_err()
    );
    assert!(
        local.request("remote.devices", json!({})).unwrap()["devices"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let first = local.request("remote.pair_begin", json!({})).unwrap();
    assert!(
        remote::authorize_or_pair(&transport, &host_id, "BADCODE", "macbook")
            .await
            .is_err()
    );
    let code = first["code"].as_str().unwrap();
    assert!(
        remote::authorize_or_pair(&transport, &host_id, code, "macbook")
            .await
            .is_ok()
    );

    // Model a lost local hosts.json or removal after the server accepted pairing.
    let second = local.request("remote.pair_begin", json!({})).unwrap();
    let recovered_name = remote::authorize_or_pair(&transport, &host_id, "", "macbook")
        .await
        .unwrap();
    assert!(recovered_name.is_some());
    assert_eq!(
        local.request("remote.devices", json!({})).unwrap()["devices"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let other = IrohTransport::new(iroh::SecretKey::generate(), host_key, listen)
        .await
        .unwrap();
    let paired = term_client::pair(
        other.connect("iroh").await.unwrap(),
        second["code"].as_str().unwrap(),
        "second",
    )
    .await
    .unwrap();
    assert_eq!(
        paired.device_id,
        other.device_id().to_string(),
        "recovery must not spend a pending pairing code"
    );

    let wrong_host = iroh::SecretKey::generate().public().to_string();
    assert!(
        remote::authorize_or_pair(&transport, &wrong_host, "", "macbook")
            .await
            .is_err()
    );
    local
        .request(
            "remote.revoke",
            json!({"device_id": transport.device_id().to_string()}),
        )
        .unwrap();
    assert!(
        remote::authorize_or_pair(&transport, &host_id, "", "macbook")
            .await
            .is_err(),
        "revoked device must not recover without a fresh pairing code"
    );
    drop(local);
    daemon.kill();
}

async fn paired_transport(
    local: &mut LocalClient,
    host_id: &str,
    listen: std::net::SocketAddr,
    name: &str,
) -> (IrohTransport, PairHelloResult) {
    let host_id: iroh::EndpointId = host_id.parse().expect("host EndpointId");
    let transport = IrohTransport::new(iroh::SecretKey::generate(), host_id, listen)
        .await
        .expect("client transport");
    let challenge = local
        .request("remote.pair_begin", json!({"device_name": name}))
        .expect("pair begin");
    let code = challenge["code"].as_str().unwrap();
    let expiry = challenge["expires_at_ms"].as_u64().unwrap();
    assert_eq!(challenge["listen"], listen.to_string());
    assert_eq!(
        challenge["invite"],
        format!("IYAGI1/{host_id}/{listen}/{code}/{expiry}").to_ascii_uppercase()
    );
    let status = local.request("remote.status", json!({})).unwrap();
    assert_eq!(status["pairing_expires_at_ms"], expiry);
    assert!(status.get("invite").is_none() && status.get("code").is_none());
    let paired = term_client::pair(
        transport.connect("iroh").await.expect("pair stream"),
        code,
        name,
    )
    .await
    .expect("pair");
    assert_eq!(paired.host_id, host_id.to_string());
    assert_eq!(paired.device_id, transport.device_id().to_string());
    assert!(local.request("remote.status", json!({})).unwrap()["pairing_expires_at_ms"].is_null());
    (transport, paired)
}

async fn call(
    connection: &Arc<Connection>,
    method: &str,
    params: Value,
) -> Result<Value, BridgeError> {
    connection
        .call(&Uuid::new_v4().to_string(), method, params)
        .await
}

async fn send_input(
    connection: &Arc<Connection>,
    session_id: &str,
    epoch: &str,
    input: &str,
) -> Result<Value, BridgeError> {
    call(
        connection,
        "session.input",
        json!({
            "session_id": session_id,
            "epoch": epoch,
            "input_id": Uuid::new_v4().to_string(),
            "data_b64": base64::engine::general_purpose::STANDARD.encode(input),
        }),
    )
    .await
}

async fn wait_for_output(events: &mut tokio::sync::mpsc::UnboundedReceiver<Frame>, marker: &str) {
    let result = tokio::time::timeout(Duration::from_secs(15), async {
        let mut output = String::new();
        while let Some(frame) = events.recv().await {
            let Frame::Event(event) = frame else {
                continue;
            };
            if event.event != RpcEventKind::SessionOutput {
                continue;
            }
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(event.payload["data_b64"].as_str().unwrap_or_default())
                .expect("output base64");
            output.push_str(&String::from_utf8_lossy(&bytes));
            if output.contains(marker) {
                return;
            }
        }
        panic!("data connection closed before {marker}");
    })
    .await;
    assert!(result.is_ok(), "output did not contain {marker}");
}

async fn wait_for_owner_changed(events: &mut tokio::sync::mpsc::UnboundedReceiver<Frame>) -> Value {
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(frame) = events.recv().await {
            let Frame::Event(event) = frame else {
                continue;
            };
            if event.event == RpcEventKind::SessionOwnerChanged {
                return event.payload;
            }
        }
        panic!("control connection closed before owner_changed");
    })
    .await
    .expect("owner_changed event")
}

fn free_udp_addr() -> std::net::SocketAddr {
    let socket = std::net::UdpSocket::bind("127.0.0.1:0").expect("UDP probe");
    socket.local_addr().expect("UDP address")
}

fn launch_request() -> Value {
    json!({
        "request_id": Uuid::new_v4().to_string(),
        "profile_id": Uuid::new_v4().to_string(),
        "cwd": std::env::temp_dir().to_string_lossy(),
        "program": "/bin/sh",
        "argv": [],
        // Keep the typed test lines out of the developer's real shell history.
        "env_overrides": {"HISTFILE": "/dev/null"},
        "mode": "shell",
        "cols": 80,
        "rows": 24,
        "priority": 1,
        "policy": {
            "reservation_bytes": "1048576",
            "cpu_slots": 1,
            "enforcement": "observe",
            "memory_max_bytes": null,
            "cpu_max_cores": null,
            "pids_max": null,
        },
    })
}
