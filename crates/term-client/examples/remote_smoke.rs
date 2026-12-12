use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};
use term_client::{remote, Connection, IrohTransport};
use term_contracts::rpc::{Frame, RpcEventKind};
use uuid::Uuid;

const MARKER: &str = "iyagi-remote-ok";

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 4 {
        eprintln!("usage: remote_smoke <host_id> <addr> <code>");
        std::process::exit(2);
    }
    let host_id: iroh::EndpointId = args[1].parse()?;
    let addr: std::net::SocketAddr = args[2].parse()?;
    let transport = IrohTransport::new(iroh::SecretKey::generate(), host_id, addr).await?;
    let paired = term_client::pair(
        term_client::Transport::connect(&transport, "iroh").await?,
        &args[3],
        "remote-smoke",
    )
    .await?;
    if paired.host_id != host_id.to_string()
        || paired.device_id != transport.device_id().to_string()
    {
        return Err("pairing returned an unexpected host or device identity".into());
    }

    let mut remote = remote::connect(&transport).await?;
    let launch = call(&remote.control, "workload.launch", launch_request()).await?;
    let workload_id = launch["workload_id"]
        .as_str()
        .expect("workload id")
        .to_owned();
    let session_id = launch["session_id"].as_str().expect("session id");
    let view_id = Uuid::new_v4().to_string();
    let attached = call(
        &remote.control,
        "session.attach",
        json!({"session_id": session_id, "view_id": view_id, "access": "writer", "client_label": "remote-smoke"}),
    )
    .await?;
    let epoch = attached["epoch"].as_str().expect("attach epoch");
    // The terminal echoes the typed line back as output. Quote part of the
    // marker so that only the shell's answer can contain it.
    let input = "echo iyagi-remote-'o'k\n";
    call(
        &remote.control,
        "session.input",
        json!({
            "session_id": session_id,
            "epoch": epoch,
            "input_id": Uuid::new_v4().to_string(),
            "data_b64": base64::engine::general_purpose::STANDARD.encode(input),
        }),
    )
    .await?;
    let seen = wait_for_output(&mut remote.data_events, MARKER, Duration::from_secs(15)).await;

    // Close the smoke shell even when the check failed, so the host keeps no stray terminal.
    let _ = call(
        &remote.control,
        "workload.cancel",
        json!({"request_id": Uuid::new_v4().to_string(), "workload_id": workload_id}),
    )
    .await;
    remote.close();
    seen?;
    println!("remote smoke ok: {MARKER}");
    Ok(())
}

async fn call(
    connection: &Connection,
    method: &str,
    params: Value,
) -> Result<Value, Box<dyn std::error::Error>> {
    let response = connection
        .call(&Uuid::new_v4().to_string(), method, params)
        .await?;
    Ok(response)
}

async fn wait_for_output(
    events: &mut tokio::sync::mpsc::UnboundedReceiver<Frame>,
    marker: &str,
    timeout: Duration,
) -> Result<(), Box<dyn std::error::Error>> {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut output = String::new();
    while tokio::time::Instant::now() < deadline {
        let frame = tokio::time::timeout_at(deadline, events.recv())
            .await
            .map_err(|_| format!("no {marker} within {timeout:?}; the terminal sent {output:?}"))?
            .ok_or("remote data connection closed")?;
        let Frame::Event(event) = frame else {
            continue;
        };
        if event.event != RpcEventKind::SessionOutput {
            continue;
        }
        let data = event.payload["data_b64"].as_str().unwrap_or_default();
        let bytes = base64::engine::general_purpose::STANDARD.decode(data)?;
        output.push_str(&String::from_utf8_lossy(&bytes));
        if output.contains(marker) {
            return Ok(());
        }
    }
    Err("remote output did not contain the marker".into())
}

fn launch_request() -> Value {
    json!({
        "request_id": Uuid::new_v4().to_string(),
        "profile_id": Uuid::new_v4().to_string(),
        "cwd": std::env::temp_dir().to_string_lossy(),
        "program": std::env::var("IYAGI_REMOTE_SHELL").unwrap_or_else(|_| "/bin/sh".to_owned()),
        "argv": [],
        "env_overrides": {},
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
