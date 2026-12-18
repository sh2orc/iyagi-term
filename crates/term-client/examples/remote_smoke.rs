use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};
use term_client::{remote, Connection, IrohTransport, Transport};
use term_contracts::rpc::{methods, Frame, HelloRole, RpcEventKind};
use uuid::Uuid;

const MARKER: &str = "iyagi-remote-ok";

fn probe_command(input_id: &str) -> String {
    // Split the marker so the terminal's echo of the command cannot match.
    format!("echo iyagi-remote-'o'k-{input_id}\n")
}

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
    let paired =
        term_client::pair(transport.connect("iroh").await?, &args[3], "remote-smoke").await?;
    if paired.host_id != host_id.to_string()
        || paired.device_id != transport.device_id().to_string()
    {
        return Err("pairing returned an unexpected host or device identity".into());
    }

    let mut remote = remote::connect(&transport).await?;
    let result = run_smoke(&mut remote, &transport).await;
    remote.close();
    result?;
    println!("remote smoke ok: {MARKER}");
    Ok(())
}

async fn run_smoke(
    remote: &mut remote::RemoteConnection,
    transport: &IrohTransport,
) -> Result<(), Box<dyn std::error::Error>> {
    let info = call(&remote.control, methods::HOST_INFO, json!({})).await?;
    let request = launch_request(&info)?;
    let launch = call(&remote.control, "workload.launch", request).await?;
    let workload_id = launch["workload_id"]
        .as_str()
        .ok_or("launch response missing workload id; cannot cancel smoke shell")?;
    // Once we have the workload id, every check must return through cleanup.
    let check = check_shell(remote, &launch).await;
    let cleanup = cancel_shell(&remote.control, transport, workload_id).await;
    if let Err(error) = cleanup {
        let message = format!("could not cancel smoke workload {workload_id}: {error}");
        return match check {
            Err(original) => Err(format!("{original}; {message}").into()),
            Ok(()) => Err(message.into()),
        };
    }
    check
}

async fn cancel_shell(
    control: &Connection,
    transport: &IrohTransport,
    workload_id: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let params = json!({"request_id": Uuid::new_v4().to_string(), "workload_id": workload_id});
    if control.is_closed() {
        // Reconnect for cleanup only. Never repeat the launch or terminal input.
        transport.forget_connection().await;
        let stream = transport.connect("iroh").await?;
        let (fresh, _, _events) = Connection::open(stream, "", HelloRole::Control).await?;
        let result = call(&fresh, "workload.cancel", params).await;
        fresh.close();
        result?;
    } else {
        call(control, "workload.cancel", params).await?;
    }
    Ok(())
}

async fn check_shell(
    remote: &mut remote::RemoteConnection,
    launch: &Value,
) -> Result<(), Box<dyn std::error::Error>> {
    let session_id = launch["session_id"].as_str().ok_or("missing session id")?;
    let view_id = Uuid::new_v4().to_string();
    let attached = call(
        &remote.control,
        "session.attach",
        json!({"session_id": session_id, "view_id": view_id, "access": "writer", "client_label": "remote-smoke"}),
    )
    .await?;
    let epoch = attached["epoch"].as_str().ok_or("missing attach epoch")?;
    // Startup output can already be queued for this attachment.
    let input_id = Uuid::new_v4().to_string();
    call(
        &remote.control,
        "session.input",
        json!({
            "session_id": session_id,
            "epoch": epoch,
            "input_id": input_id,
            "data_b64": base64::engine::general_purpose::STANDARD.encode(probe_command(&input_id)),
        }),
    )
    .await?;
    wait_for_output(
        &mut remote.data_events,
        session_id,
        epoch,
        &input_id,
        Duration::from_secs(15),
    )
    .await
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
    session_id: &str,
    epoch: &str,
    input_id: &str,
    timeout: Duration,
) -> Result<(), Box<dyn std::error::Error>> {
    let deadline = tokio::time::Instant::now() + timeout;
    let expected = format!("{MARKER}-{input_id}");
    let mut output = String::new();
    let mut next_seq = None;
    while tokio::time::Instant::now() < deadline {
        let frame = tokio::time::timeout_at(deadline, events.recv())
            .await
            .map_err(|_| format!("no {MARKER} within {timeout:?}; the terminal sent {output:?}"))?
            .ok_or("remote data connection closed")?;
        let Frame::Event(event) = frame else {
            continue;
        };
        // Only join fragments from the writer attachment that received the command.
        if event.event != RpcEventKind::SessionOutput
            || event.payload["session_id"].as_str() != Some(session_id)
            || event.payload["epoch"].as_str() != Some(epoch)
        {
            continue;
        }
        let seq = event.payload["seq"]
            .as_str()
            .ok_or("missing output sequence")?
            .parse::<u64>()?;
        // Resize frames advance the journal without adding bytes. Never
        // assemble a successful reply across missing or reordered output.
        if next_seq != Some(seq) {
            output.clear();
        }
        next_seq = seq.checked_add(1);
        let data = event.payload["data_b64"].as_str().unwrap_or_default();
        let bytes = base64::engine::general_purpose::STANDARD.decode(data)?;
        if event.payload["raw_len"].as_u64() != Some(bytes.len() as u64) {
            return Err("terminal frame byte length mismatch".into());
        }
        match event.payload["kind"].as_str() {
            Some("resize") if bytes.is_empty() => continue,
            Some("output") => {}
            _ => return Err("invalid terminal frame".into()),
        }
        output.push_str(&String::from_utf8_lossy(&bytes));
        if output.contains(&expected) {
            return Ok(());
        }
    }
    Err("remote output did not contain the marker".into())
}

fn remote_cwd(home: Option<&str>) -> Result<&str, &'static str> {
    // The POSIX shell runs on the daemon. Only that host can resolve its home.
    home.filter(|path| path.starts_with('/') && !path.contains('\0'))
        .ok_or("host.info did not return an absolute remote home_dir")
}

fn launch_request(info: &Value) -> Result<Value, &'static str> {
    let cwd = remote_cwd(info["home_dir"].as_str())?;
    Ok(json!({
        "request_id": Uuid::new_v4().to_string(),
        "profile_id": Uuid::new_v4().to_string(),
        "cwd": cwd,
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
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const COMMAND: &str = "echo iyagi-remote-'o'k-current-input\n";
    const REPLY: &str = "iyagi-remote-ok-current-input";

    async fn accepts_output(chunks: &[(&str, &str, &str)]) -> bool {
        let mut sequences = std::collections::HashMap::new();
        let frames: Vec<_> = chunks
            .iter()
            .map(|&(session, epoch, text)| {
                let seq = sequences.entry((session, epoch)).or_insert(0);
                *seq += 1;
                (session, epoch, *seq, "output", text)
            })
            .collect();
        accepts_frames(&frames).await
    }

    async fn accepts_frames(frames: &[(&str, &str, u64, &str, &str)]) -> bool {
        accepts_payloads(frames.iter().map(|&(session, epoch, seq, kind, text)| {
            json!({
                "session_id": session, "epoch": epoch, "kind": kind,
                "seq": seq.to_string(), "raw_len": text.len(),
                "data_b64": base64::engine::general_purpose::STANDARD.encode(text),
            })
        }))
        .await
    }

    async fn accepts_payloads(payloads: impl IntoIterator<Item = Value>) -> bool {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        for payload in payloads {
            tx.send(Frame::Event(term_contracts::rpc::RpcEvent {
                v: 1,
                event: RpcEventKind::SessionOutput,
                payload,
            }))
            .unwrap();
        }
        // Close the fixture stream so negative cases never wait for a timeout.
        drop(tx);
        wait_for_output(
            &mut rx,
            "shell",
            "current",
            "current-input",
            Duration::from_secs(1),
        )
        .await
        .is_ok()
    }

    #[tokio::test]
    async fn startup_output_and_an_earlier_probe_cannot_confirm_this_input() {
        assert!(!accepts_output(&[("shell", "current", "iyagi-remote-ok\r\n")]).await);
        assert!(!accepts_output(&[("shell", "current", "iyagi-remote-ok-previous\r\n")]).await);
    }

    #[tokio::test]
    async fn command_echo_alone_cannot_confirm_shell_execution() {
        assert_eq!(probe_command("current-input"), COMMAND);
        assert!(!accepts_output(&[("shell", "current", COMMAND)]).await);
    }

    #[tokio::test]
    async fn ignores_output_from_other_sessions_and_previous_attachments() {
        assert!(!accepts_output(&[("other", "current", REPLY)]).await);
        assert!(!accepts_output(&[("shell", "old", REPLY)]).await);
        let mixed = [
            ("shell", "current", "iyagi-"),
            ("other", "current", "remote-ok-current-input"),
        ];
        assert!(!accepts_output(&mixed).await);
    }

    #[tokio::test]
    async fn reply_requires_the_declared_output_byte_length() {
        let text = format!("한글\r\n{REPLY}");
        let mut payload = json!({
            "session_id": "shell", "epoch": "current", "kind": "output", "seq": "1",
            "data_b64": base64::engine::general_purpose::STANDARD.encode(&text),
        });
        assert!(!accepts_payloads([payload.clone()]).await);
        payload["raw_len"] = json!(text.chars().count());
        assert!(!accepts_payloads([payload.clone()]).await);
        payload["raw_len"] = json!(text.len());
        assert!(accepts_payloads([payload]).await);
    }

    #[tokio::test]
    async fn split_reply_requires_consecutive_attachment_frames() {
        let start = ("shell", "current", 7, "output", "iyagi-remote-");
        let end = ("shell", "current", 9, "output", "ok-current-input");
        assert!(!accepts_frames(&[start, end]).await);
        let resize = ("shell", "current", 8, "resize", "");
        assert!(accepts_frames(&[start, resize, end]).await);
        let invalid = ("shell", "current", 8, "resize", "unexpected");
        assert!(!accepts_frames(&[start, invalid, end]).await);
    }

    #[tokio::test]
    async fn accepts_split_shell_reply_among_unrelated_events() {
        assert!(
            accepts_output(&[
                ("shell", "current", COMMAND),
                ("shell", "current", "iyagi-remote-"),
                ("other", "current", "noise"),
                ("shell", "current", "ok-current-input\r\n"),
            ])
            .await
        );
    }

    #[test]
    fn launch_uses_the_remote_home_verbatim() {
        let home = "/home/remote smoke/사용자";
        let request = launch_request(&json!({ "home_dir": home })).unwrap();
        assert_eq!(request["cwd"], home);
    }

    #[test]
    fn non_string_home_prevents_launch() {
        assert!(launch_request(&json!({ "home_dir": 42 })).is_err());
    }

    #[test]
    fn remote_paths_are_independent_of_the_client_filesystem() {
        for home in ["/", "/home/ec2-user", "/home/remote smoke/사용자"] {
            assert_eq!(remote_cwd(Some(home)), Ok(home));
        }
    }

    #[test]
    fn invalid_remote_home_has_no_local_fallback() {
        for home in [
            None,
            Some(""),
            Some("relative/path"),
            Some("/home/bad\0path"),
        ] {
            assert!(remote_cwd(home).is_err());
        }
    }
}
