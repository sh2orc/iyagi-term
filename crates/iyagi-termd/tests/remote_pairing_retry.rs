//! Pairing retry over a real loopback iroh connection, through the app's own
//! pairing call (`term_client::remote::authorize_or_pair`, used by
//! `hosts_add`). That call first asks whether this device is already paired,
//! so a new device makes that request before every code it sends.
mod common;

use std::time::Duration;

use common::{Client as LocalClient, DaemonProc};
use serde_json::json;
use term_client::{remote, BridgeError, IrohTransport};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mistyped_pairing_codes_keep_every_attempt_the_code_allows() {
    let mut daemon = DaemonProc::spawn(
        "remote-pair-retry",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut local, _) = LocalClient::control(&daemon.endpoint, &daemon.token);
    let listen = {
        let socket = std::net::UdpSocket::bind("127.0.0.1:0").expect("UDP probe");
        socket.local_addr().expect("UDP address")
    };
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
    let host_key: iroh::EndpointId = host_id.parse().unwrap();
    let mut code = || {
        local.request("remote.pair_begin", json!({})).unwrap()["code"]
            .as_str()
            .unwrap()
            .to_owned()
    };

    // A code takes four mistakes; the right code still pairs on the fifth try.
    let first = IrohTransport::new(iroh::SecretKey::generate(), host_key, listen)
        .await
        .unwrap();
    let right = code();
    for attempt in 1..=4 {
        refused(&first, &host_id, attempt).await;
    }
    remote::authorize_or_pair(&first, &host_id, &right, "macbook")
        .await
        .expect("the right code after four typos");

    // Five mistakes spend a code; a fresh one pairs right away.
    let second = IrohTransport::new(iroh::SecretKey::generate(), host_key, listen)
        .await
        .unwrap();
    code();
    for attempt in 1..=5 {
        refused(&second, &host_id, attempt).await;
    }
    let fresh = code();
    remote::authorize_or_pair(&second, &host_id, &fresh, "mac mini")
        .await
        .expect("a fresh code after a spent one");

    // Guessing is still limited: a sixth wrong code within a minute shuts
    // that device out, even with a valid code, and only that device.
    let guesser = IrohTransport::new(iroh::SecretKey::generate(), host_key, listen)
        .await
        .unwrap();
    code();
    for attempt in 1..=6 {
        refused(&guesser, &host_id, attempt).await;
    }
    let valid = code();
    let blocked = remote::authorize_or_pair(&guesser, &host_id, &valid, "guesser")
        .await
        .expect_err("blocked device");
    let BridgeError::Rpc(rpc) = blocked else {
        panic!("expected a blocked hello response: {blocked:?}");
    };
    assert_eq!(rpc.code, term_contracts::ErrorCode::InvalidArgument);
    assert_eq!(rpc.message, "pairing failed");
    assert_eq!(rpc.details, Some(json!({ "temporarily_blocked": true })));
    let other = IrohTransport::new(iroh::SecretKey::generate(), host_key, listen)
        .await
        .unwrap();
    remote::authorize_or_pair(&other, &host_id, &valid, "other")
        .await
        .expect("another device is not blocked");

    assert_eq!(
        local.request("remote.devices", json!({})).unwrap()["devices"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    drop(local);
    daemon.kill();
    let _ = std::fs::remove_dir_all(&daemon.data_dir);
    let _ = std::fs::remove_file(daemon.data_dir.with_extension("test-config.json"));
}

/// The refusal must be the code's own answer, not a connection the daemon
/// closed because it stopped listening to this device.
async fn refused(transport: &IrohTransport, host_id: &str, attempt: usize) {
    let error = remote::authorize_or_pair(transport, host_id, "WRONGCOD", "macbook")
        .await
        .expect_err("a wrong code pairs nothing");
    let BridgeError::Rpc(rpc) = error else {
        panic!("attempt {attempt}: {error:?}");
    };
    assert_eq!(rpc.message, "pairing failed");
    let details = rpc.details.expect("pairing retry guidance");
    assert_eq!(
        details["remaining_attempts"],
        json!(5usize.saturating_sub(attempt))
    );
    assert_eq!(details["temporarily_blocked"], json!(attempt == 6));
}
