//! Registers the API key of an AI-mission connection typed into the settings form.
//!
//! It runs the daemon binary's own `connection add`, the local command the guide
//! documents, so there is no second writer: the key travels on stdin only (never argv,
//! environment, RPC or a log), and the program that reads the OS credential store item
//! back is the one that created it.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::State;
use term_contracts::error::{ErrorCode, RpcError};
use tokio::io::AsyncWriteExt;

use super::daemon_manager::{effective_daemon_binary, locate_daemon_binary};
use super::state::BridgeState;

/// The OS may stop to ask the user to unlock its credential store.
const TIMEOUT: Duration = Duration::from_secs(60);
const FAILED: &str = "connection_add_failed";

/// What the form needs from the command's answer, which never contains the key.
#[derive(Debug, PartialEq, Serialize, Deserialize)]
pub struct ConnectionRefs {
    endpoint_ref: String,
    credential_ref: String,
    provider_id: String,
    auth_route: String,
}

#[tauri::command]
pub async fn connection_key_add(
    state: State<'_, BridgeState>,
    preset: String,
    api_key: String,
) -> Result<ConnectionRefs, RpcError> {
    let refused = |reason| RpcError::new(ErrorCode::InvalidArgument, reason);
    let data_dir = state.effective_data_dir().map_err(|_| refused(FAILED))?;
    let binary = locate_daemon_binary().ok_or_else(|| refused(FAILED))?;
    let binary = effective_daemon_binary(binary, &data_dir);
    add(&binary, &data_dir, &preset, &api_key)
        .await
        .map_err(refused)
}

/// The error is a fixed name the form has a sentence for, never the command's own text.
async fn add(
    binary: &Path,
    data_dir: &Path,
    preset: &str,
    api_key: &str,
) -> Result<ConnectionRefs, &'static str> {
    let mut command = tokio::process::Command::new(binary);
    command
        .arg("--data-dir")
        .arg(data_dir)
        .args(["connection", "add", "--key-stdin"])
        .arg(format!("--preset={preset}"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    super::system::hide_console(&mut command);
    let mut child = command.spawn().map_err(|_| FAILED)?;
    let run = async {
        if let Some(mut stdin) = child.stdin.take() {
            // A command that refused its arguments no longer reads; its exit status tells.
            let _ = stdin.write_all(api_key.as_bytes()).await;
        }
        child.wait_with_output().await
    };
    let output = tokio::time::timeout(TIMEOUT, run)
        .await
        .map_err(|_| FAILED)?
        .map_err(|_| FAILED)?;
    if !output.status.success() {
        let text = String::from_utf8_lossy(&output.stderr);
        return Err([
            "credential_locked",
            "credential_denied",
            "credential_unavailable",
        ]
        .into_iter()
        .find(|reason| text.contains(reason))
        .unwrap_or(FAILED));
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .find_map(|line| serde_json::from_str(line).ok())
        .ok_or(FAILED)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn program(dir: &Path, body: &str) -> std::path::PathBuf {
        let path = dir.join("iyagi-termd");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[tokio::test]
    async fn the_key_reaches_the_command_on_stdin_only() {
        let dir = tempfile::tempdir().unwrap();
        let id = "11111111-1111-4111-8111-111111111111";
        let binary = program(
            dir.path(),
            &format!(
                r#"printf '%s\n' "$@" > "$2/argv"; env > "$2/env"; cat > "$2/stdin"; echo 'warning: wrapper'
echo '{{"endpoint_ref":"{id}","credential_ref":"keyring:{id}","runtime":"opencode","provider_id":"zai-coding-plan","auth_route":"subscription","base_url":"https://example.test"}}'"#
            ),
        );
        let refs = add(&binary, dir.path(), "zai-coding", "not-a-real-key")
            .await
            .unwrap();
        assert_eq!(
            refs,
            ConnectionRefs {
                endpoint_ref: id.into(),
                credential_ref: format!("keyring:{id}"),
                provider_id: "zai-coding-plan".into(),
                auth_route: "subscription".into(),
            }
        );
        let read = |name: &str| std::fs::read_to_string(dir.path().join(name)).unwrap();
        assert_eq!(read("stdin"), "not-a-real-key");
        assert_eq!(
            read("argv").lines().collect::<Vec<_>>(),
            [
                "--data-dir",
                dir.path().to_str().unwrap(),
                "connection",
                "add",
                "--key-stdin",
                "--preset=zai-coding"
            ]
        );
        assert!(!read("env").contains("not-a-real-key"));
    }

    #[tokio::test]
    async fn a_refusal_becomes_a_fixed_reason_without_the_command_text() {
        let dir = tempfile::tempdir().unwrap();
        for (body, reason) in [
            (
                "cat >/dev/null; echo 'connection: the OS credential store is locked (credential_locked, OS status -25308)' >&2; exit 1",
                "credential_locked",
            ),
            ("echo 'connection: secret detail' >&2; exit 1", FAILED),
            ("cat >/dev/null; echo 'no json here'", FAILED),
        ] {
            let binary = program(dir.path(), body);
            let result = add(&binary, dir.path(), "zai-coding", "not-a-real-key").await;
            assert_eq!(result, Err(reason));
        }
        let missing = dir.path().join("missing");
        assert_eq!(
            add(&missing, dir.path(), "zai-coding", "not-a-real-key").await,
            Err(FAILED)
        );
    }
}
