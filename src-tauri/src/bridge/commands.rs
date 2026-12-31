//! Tauri command surface of the bridge (command table in done/I04-bridge.md).
//!
//! Every argument is validated before it reaches the daemon connection:
//! ids must be UUID v4 strings, epochs printable bounded strings, the RPC
//! method must be in the allowlist (transport-owned `hello` and data-only
//! `session.ack` excluded), and tokens are never logged or echoed.

use std::time::Duration;

use serde_json::Value;
use tauri::ipc::Channel;
use tauri::State;
use uuid::Uuid;

use term_contracts::error::{ErrorCode, RpcError};
use term_contracts::ids::{SessionId, U64String};
use term_contracts::mission::rpc::methods as mission_methods;
use term_contracts::rpc::{methods, HelloResult, RpcRequest};
use term_contracts::session::SessionAck;
use term_integrations::powershell_profiles;

use super::connection::{BridgeError, RPC_TIMEOUT};
use super::shell_profiles::{self, ShellProfileTarget, ShellProfilesError};
use super::state::BridgeState;
use super::system::{self, CliCandidate};

/// Frontend-callable RPC methods. `hello` is bridge-owned (always the first
/// frame, 01 §3) and `session.ack` is data-connection-only (`bridge_ack`).
/// `agent_session.report` is deliberately absent: only the hook CLI's own
/// connection reports captures — the UI just lists and forgets them.
/// The O1 mission surface (O04) rides the same control connection; the
/// daemon answers unimplemented methods with CAPABILITY_UNSUPPORTED.
pub fn is_allowed_method(method: &str) -> bool {
    matches!(
        method,
        methods::SYSTEM_SNAPSHOT
            | methods::WORKLOAD_LAUNCH
            | methods::WORKLOAD_LAUNCH_RESERVED_SHELL
            | methods::WORKLOAD_LAUNCH_RESERVED_SHELL_ARCH
            | methods::WORKLOAD_LAUNCH_RESERVED_SHELL_GPU
            | methods::WORKLOAD_LAUNCH_RESERVED_SHELL_RESOURCES
            | methods::WORKLOAD_CANCEL
            | methods::WORKLOAD_CANCEL_QUEUED
            | methods::WORKLOAD_REPRIORITIZE
            | methods::WORKLOAD_UPDATE_POLICY
            | methods::WORKLOAD_PROCESSES
            | methods::SESSION_ATTACH
            | methods::SESSION_DETACH
            | methods::SESSION_INPUT
            | methods::SESSION_RESIZE
            | methods::SESSION_TAKE_CONTROL
            | methods::SESSION_FOCUS
            | methods::SESSION_RELIEF
            | methods::RELIEF_SET_POLICY
            | methods::WORKLOAD_SUSPEND
            | methods::WORKLOAD_RESUME
            | methods::GUARD_SET_POLICY
            | methods::SESSION_HANDOFF_RULES
            | methods::SESSION_HANDOFF
            | methods::SESSION_SEARCH
            | methods::INTERVENTION_LIST
            | methods::AGENT_SESSION_LIST
            | methods::AGENT_SESSION_FORGET
            | methods::SCHEDULE_CREATE
            | methods::SCHEDULE_LIST
            | methods::SCHEDULE_CANCEL
            | methods::AUTOMATION_CREATE
            | methods::AUTOMATION_CREATE_PROTECTED
            | methods::AUTOMATION_UPDATE_PROTECTED
            | methods::AUTOMATION_HISTORY
            | methods::AUTOMATION_VERSIONS
            | methods::AUTOMATION_HEALTH
            | methods::TERMINAL_PROJECT
            | methods::TERMINAL_PALETTE
            | methods::TERMINAL_LINK
            | methods::AUTOMATION_FIELDS
            | methods::AUTOMATION_CONTEXT
            | methods::AUTOMATION_COMMIT
            | methods::AUTOMATION_PROVIDERS
            | methods::AUTOMATION_DIAGNOSTICS
            | methods::AUTOMATION_QUALITY
            | methods::AUTOMATION_HISTORY_QUERY
            | methods::AUTOMATION_HISTORY_MANAGE
            | methods::AUTOMATION_LIST
            | methods::AUTOMATION_UPDATE
            | methods::AUTOMATION_DELETE
            | methods::AUTOMATION_AI_GET
            | methods::AUTOMATION_AI_SET
            | methods::AUTOMATION_AI_CLEAR
            | methods::AUTOMATION_AI_OUTLINE
            | methods::AUTOMATION_AI_OUTLINE_CANCEL
            | methods::AUTOMATION_AI_TEST
            | methods::AUTOMATION_AI_MODELS
            | methods::SUMMARY_LIST
            | methods::SUMMARY_SET
            | methods::SUMMARY_RUN_NOW
            | methods::SUMMARY_CANCEL
            | methods::SUMMARY_DRAFT_SEND
            | methods::SUMMARY_CONFIG_GET
            | methods::SUMMARY_CONFIG_SET
            | methods::GATEWAY_STATUS
            | methods::GATEWAY_SET_POLICY
            | methods::REMOTE_STATUS
            | methods::REMOTE_ENABLE
            | methods::REMOTE_DISABLE
            | methods::REMOTE_PAIR_BEGIN
            | methods::REMOTE_PAIR_CANCEL
            | methods::REMOTE_DEVICES
            | methods::REMOTE_REVOKE
            | methods::REMOTE_INPUT_SOURCES
            | methods::HOST_INFO
            | methods::HOST_LIST_CLIS
            | methods::HOST_LOCATE_PROGRAM
            | methods::HOST_LIST_SHELLS
            | methods::HOST_QUERY_VERSION
            | methods::HOST_GIT_BRANCH
            | methods::HOST_UPLOAD_BEGIN
            | methods::HOST_UPLOAD_CHUNK
            | methods::HOST_UPLOAD_END
            | methods::RETENTION_SET_LIMIT
            | methods::DAEMON_SHUTDOWN
            | mission_methods::MISSION_CREATE
            | mission_methods::MISSION_LIST
            | mission_methods::MISSION_PROGRESS
            | mission_methods::MISSION_SNAPSHOT
            | mission_methods::MISSION_EVENTS
            | mission_methods::MISSION_CONTROL
            | mission_methods::MISSION_ACCEPT
            | mission_methods::MISSION_MESSAGE
            | mission_methods::MISSION_PLAN_APPLY
            | mission_methods::MISSION_TASK_CONTROL
            | mission_methods::MISSION_POLICY_UPDATE
            | mission_methods::MISSION_FINDING_RESOLVE
            | mission_methods::MISSION_DECISION_ANSWER
            | mission_methods::MISSION_REQUEST_GET
            | mission_methods::MISSION_ACTIVITY
            | mission_methods::MISSION_RUN_SAVE_STATUS
            | mission_methods::MISSION_RUN_RETRY_SAVE
            | mission_methods::BINDING_LIST
            | mission_methods::BINDING_SAVE
            | mission_methods::BINDING_PROBE
            | mission_methods::RUNTIME_DETECT
            | mission_methods::REPOSITORY_INSPECT
            | mission_methods::TEMPLATE_LIST
            | mission_methods::TEMPLATE_SAVE
            | mission_methods::VERIFICATION_LIST
            | mission_methods::VERIFICATION_SAVE
            | mission_methods::ARTIFACT_BEGIN
            | mission_methods::ARTIFACT_WRITE
            | mission_methods::ARTIFACT_COMMIT
            | mission_methods::ARTIFACT_READ
            | mission_methods::MISSION_RUN_ATTEST_EXITED
            | mission_methods::WORKSPACE_USAGE
            | mission_methods::WORKSPACE_CLEANUP
    )
}

fn invalid_argument(message: &str) -> RpcError {
    RpcError::new(ErrorCode::InvalidArgument, message)
}

fn validate_rpc_id(id: &str) -> Result<(), RpcError> {
    // Graphic ASCII only (0x21..=0x7e): no spaces, controls, or non-ASCII.
    let printable =
        !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| (0x21..0x7f).contains(&b));
    if printable {
        Ok(())
    } else {
        Err(invalid_argument(
            "id must be 1..=128 printable ASCII characters",
        ))
    }
}

fn validate_epoch(epoch: &str) -> Result<(), RpcError> {
    let printable =
        !epoch.is_empty() && epoch.len() <= 128 && epoch.bytes().all(|b| (0x21..0x7f).contains(&b));
    if printable {
        Ok(())
    } else {
        Err(invalid_argument(
            "epoch must be 1..=128 printable ASCII characters",
        ))
    }
}

/// Connect the control connection: resolve the data dir, spawn the daemon if
/// its runtime files are missing, retry until ready, then hello. Returns the
/// daemon capabilities and the one-shot data token (consumed by
/// `bridge_open_data` within its 5 s TTL — return promptly).
#[tauri::command]
pub async fn bridge_connect(
    state: State<'_, BridgeState>,
    data_dir: Option<String>,
    host_id: Option<String>,
) -> Result<HelloResult, RpcError> {
    let host = state
        .host(host_id.as_deref())
        .await
        .map_err(BridgeError::into_rpc)?;
    let mut inner = host.lock().await;
    inner
        .connect(data_dir.as_deref())
        .await
        .map_err(BridgeError::into_rpc)
}

/// Open the data connection using the single-use data token minted by
/// `bridge_connect`. Idempotent while the data connection is alive.
#[tauri::command]
pub async fn bridge_open_data(
    state: State<'_, BridgeState>,
    host_id: Option<String>,
) -> Result<(), RpcError> {
    let host = state
        .host(host_id.as_deref())
        .await
        .map_err(BridgeError::into_rpc)?;
    let mut inner = host.lock().await;
    inner.open_data().await.map_err(BridgeError::into_rpc)
}

/// How long one RPC may take. Most answer at once; the AI writer's connection
/// calls wait on the OS credential store (which can ask the user) or on the
/// external API itself (`automation.ai.test` gives up after 30 s daemon-side),
/// so a 5 s limit would report a healthy daemon as gone and reconnect.
/// `binding.probe` runs the CLI itself: installation probe, local self-check
/// (12 s budget) and a Codex model listing (8 s), one after another.
fn rpc_timeout(method: &str) -> Duration {
    match method {
        methods::AUTOMATION_AI_OUTLINE => Duration::from_secs(60),
        methods::AUTOMATION_AI_TEST | methods::AUTOMATION_AI_MODELS => Duration::from_secs(50),
        methods::AUTOMATION_AI_SET | methods::AUTOMATION_AI_CLEAR => Duration::from_secs(60),
        // `runtime.detect`: version probes, a 2 s self-check, then model
        // listings (Codex up to 8 s), one stage after another.
        mission_methods::BINDING_PROBE | mission_methods::RUNTIME_DETECT => Duration::from_secs(30),
        // A confirmed handoff can wait for credentials and a bounded model call.
        methods::SESSION_HANDOFF => Duration::from_secs(30),
        methods::SUMMARY_RUN_NOW => Duration::from_secs(55),
        _ => RPC_TIMEOUT,
    }
}

/// O1/future error codes (REVISION_CONFLICT, DIRTY_WORKTREE, ...) are not R1
/// `ErrorCode`s: they go to the webview verbatim so the mission client still
/// sees code, retryable and `details` (01 §7). Everything else is typed.
fn rpc_error_to_wire(error: BridgeError) -> Value {
    match error {
        BridgeError::RpcRaw(raw) => raw,
        other => serde_json::to_value(other.into_rpc()).unwrap_or_default(),
    }
}

/// One RPC over the control connection: id-matched response, 5 s timeout
/// (longer for the few calls `rpc_timeout` names) → `DAEMON_UNAVAILABLE`
/// (retryable). Holds no lock while awaiting.
#[tauri::command]
pub async fn bridge_rpc(
    state: State<'_, BridgeState>,
    id: String,
    method: String,
    params: Value,
    host_id: Option<String>,
) -> Result<Value, Value> {
    // Typed R1 errors and raw O1 errors share one wire shape for the webview.
    let wire = |error: RpcError| serde_json::to_value(error).unwrap_or_default();
    validate_rpc_id(&id).map_err(wire)?;
    if !is_allowed_method(&method) {
        return Err(wire(invalid_argument(
            "method is not allowed through the bridge",
        )));
    }
    let conn = {
        let host = state
            .host(host_id.as_deref())
            .await
            .map_err(|error| wire(error.into_rpc()))?;
        let inner = host.lock().await;
        inner.control().ok_or_else(|| {
            wire(RpcError::new(
                ErrorCode::DaemonUnavailable,
                "bridge is not connected",
            ))
        })?
    };
    let result = match conn
        .call_with_timeout(&id, &method, params, rpc_timeout(&method))
        .await
    {
        Ok(result) => result,
        Err(error) => return Err(rpc_error_to_wire(error)),
    };
    if method == methods::SYSTEM_SNAPSHOT {
        if let Some(rev) = result.get("revision").and_then(|v| v.as_u64()) {
            state
                .revision
                .fetch_max(rev, std::sync::atomic::Ordering::SeqCst);
        }
    }
    Ok(result)
}

/// Route `session.output` frames of one session to a frontend channel for
/// `view_id`. Re-subscribing a view replaces its channel (never appends).
/// Channel delivery is NOT an ACK (01 §3) — ACKs come back via `bridge_ack`.
#[tauri::command]
pub async fn bridge_subscribe_session(
    state: State<'_, BridgeState>,
    session_id: String,
    view_id: String,
    on_output: Channel<Value>,
    guarded: Option<bool>,
    host_id: Option<String>,
) -> Result<(), RpcError> {
    let host = state
        .host(host_id.as_deref())
        .await
        .map_err(BridgeError::into_rpc)?;
    let inner = host.lock().await;
    if inner.data().is_none() {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "data connection is not open",
        ));
    }
    if guarded.unwrap_or(false) {
        inner.subscribe_session_with_guard(&session_id, &view_id, on_output, true)
    } else {
        inner.subscribe_session(&session_id, &view_id, on_output)
    }
    .map_err(BridgeError::into_rpc)
}

/// Release the output channel of one view (pane closed/retried/disposed).
/// Always succeeds — unknown ids are a no-op.
#[tauri::command]
pub async fn bridge_unsubscribe_session(
    state: State<'_, BridgeState>,
    session_id: String,
    view_id: String,
    channel_id: Option<u32>,
    host_id: Option<String>,
) -> Result<(), RpcError> {
    let host = state
        .host(host_id.as_deref())
        .await
        .map_err(BridgeError::into_rpc)?;
    let inner = host.lock().await;
    if let Some(channel_id) = channel_id {
        inner.unsubscribe_session(&session_id, &view_id, channel_id);
    } else {
        inner.unsubscribe_legacy_session(&session_id, &view_id);
    }
    Ok(())
}

/// Subscribe to control-connection events (workload.changed etc.).
#[tauri::command]
pub async fn bridge_subscribe_events(
    state: State<'_, BridgeState>,
    on_event: Channel<Value>,
    host_id: Option<String>,
) -> Result<(), RpcError> {
    let host = state
        .host(host_id.as_deref())
        .await
        .map_err(BridgeError::into_rpc)?;
    let inner = host.lock().await;
    inner.push_event_channel(on_event);
    Ok(())
}

/// Send `session.ack` on the data connection (정상 처리 시 별도 응답 없음).
#[tauri::command]
pub async fn bridge_ack(
    state: State<'_, BridgeState>,
    session_id: String,
    epoch: String,
    through_seq: String,
    host_id: Option<String>,
) -> Result<(), RpcError> {
    let session = SessionId::parse(&session_id)
        .map_err(|_| invalid_argument("session_id must be a UUID v4"))?;
    let through = U64String::parse(&through_seq)
        .map_err(|_| invalid_argument("through_seq must be a decimal U64String"))?;
    validate_epoch(&epoch)?;
    let ack = SessionAck {
        session_id: session,
        epoch,
        through_seq: through,
    };
    let conn = {
        let host = state
            .host(host_id.as_deref())
            .await
            .map_err(BridgeError::into_rpc)?;
        let inner = host.lock().await;
        inner.data().ok_or_else(|| {
            RpcError::new(ErrorCode::DaemonUnavailable, "data connection is not open")
        })?
    };
    let request = RpcRequest::new(
        Uuid::new_v4().to_string(),
        methods::SESSION_ACK,
        serde_json::to_value(&ack).expect("session ack serializes"),
    );
    conn.send_only(request).await.map_err(BridgeError::into_rpc)
}

/// Close both connections. The daemon itself stays alive (02 §1-5).
#[tauri::command]
pub async fn bridge_disconnect(
    state: State<'_, BridgeState>,
    host_id: Option<String>,
) -> Result<(), RpcError> {
    let host = state
        .host(host_id.as_deref())
        .await
        .map_err(BridgeError::into_rpc)?;
    let mut inner = host.lock().await;
    inner.shutdown();
    Ok(())
}

/// Cheap revision getter for UI staleness checks (01 §4: UI discards older
/// snapshots). Lock-free — never blocks connection work.
#[tauri::command]
pub async fn bridge_revision(
    state: State<'_, BridgeState>,
    host_id: Option<String>,
) -> Result<u64, RpcError> {
    let host = state
        .host(host_id.as_deref())
        .await
        .map_err(BridgeError::into_rpc)?;
    let inner = host.lock().await;
    Ok(inner.revision())
}

/// Read-only liveness probe used by the frontend watchdog. This distinguishes
/// a silently closed data stream from a healthy control RPC connection.
#[tauri::command]
pub async fn bridge_connection_status(
    state: State<'_, BridgeState>,
    host_id: Option<String>,
) -> Result<Value, RpcError> {
    let host = state
        .host(host_id.as_deref())
        .await
        .map_err(BridgeError::into_rpc)?;
    let inner = host.lock().await;
    let (control_alive, data_alive) = inner.connection_status();
    Ok(serde_json::json!({
        "control_alive": control_alive,
        "data_alive": data_alive,
        // Build/version handshake: the connected daemon predates this app
        // build. Drives the non-blocking "outdated — restart" banner.
        "daemon_outdated": inner.daemon_outdated(),
        // Binds an automatic placement to this connection (daemon-checked).
        "connection_id": inner.connection_id(),
    }))
}

/// Scan PATH and common install dirs for the supported CLIs (04 §5).
#[tauri::command]
pub async fn system_list_clis() -> Result<Vec<CliCandidate>, RpcError> {
    // PATH and every node-version dir are walked synchronously: keep the
    // scan off the async workers.
    tokio::task::spawn_blocking(system::scan_clis)
        .await
        .map_err(|e| RpcError::new(ErrorCode::InvalidState, format!("cli scan failed: {e}")))
}

/// Locate a bare program name (e.g. `node`) on PATH — the interpreter for
/// an npm shim's `cli.js` (04 §5). Paths are refused so this never probes
/// arbitrary locations; unknown → `null`, never a guess.
#[tauri::command]
pub async fn system_locate_program(name: String) -> Result<Option<String>, RpcError> {
    if !system::is_bare_program_name(&name) {
        return Err(invalid_argument("program name must be a bare file name"));
    }
    tokio::task::spawn_blocking(move || system::locate_program(&name))
        .await
        .map_err(|e| {
            RpcError::new(
                ErrorCode::InvalidState,
                format!("program lookup failed: {e}"),
            )
        })
}

/// Detect shells for the profile picker (PowerShell/pwsh/CMD/WSL distros).
#[tauri::command]
pub async fn system_list_shells() -> Result<Vec<system::DetectedShell>, RpcError> {
    // `wsl -l -q` can take seconds (cold WSL service) — blocking pool, and
    // the probe itself kills the child after its 2 s deadline.
    tokio::task::spawn_blocking(system::detect_shells)
        .await
        .map_err(|e| {
            RpcError::new(
                ErrorCode::InvalidState,
                format!("shell detection failed: {e}"),
            )
        })
}

/// Resolve the Git branch for a terminal's current working directory.
#[tauri::command]
pub async fn system_git_branch(cwd: String) -> Result<Option<system::GitBranch>, RpcError> {
    system::git_branch(&cwd)
        .await
        .map_err(BridgeError::into_rpc)
}

/// Verified version query: fixed argv, 2 s timeout, 8 KiB output cap.
#[tauri::command]
pub async fn system_query_version(
    program: String,
    arg: String,
) -> Result<Option<String>, RpcError> {
    system::query_version(&program, &arg)
        .await
        .map_err(BridgeError::into_rpc)
}

/// Read subscription allowance from each provider. A provider failure is
/// represented in that provider's row instead of failing the whole panel.
/// Two data roots, each matching its writer: the Claude fallback cache is
/// written by the `claude-usage` hook, whose command line carries no
/// `--data-dir` (platform default, the same root `claude_usage_call` keeps
/// the status-line backup under), while Z.ai and Kimi key slots are read back
/// under the daemon's root (`effective_data_dir`, the same resolution the
/// `zai_api_key_*` and `kimi_api_key_*` commands write through).
/// CLI-backed rows are served from a short result cache; `force` (an explicit
/// user refresh) bypasses it.
#[tauri::command]
pub async fn subscription_usage_refresh(
    state: State<'_, BridgeState>,
    force: Option<bool>,
) -> Result<Vec<crate::bridge::subscriptions::ProviderUsage>, RpcError> {
    let hook_data_dir =
        crate::bridge::daemon_manager::default_data_dir().map_err(BridgeError::into_rpc)?;
    let secrets_data_dir = state.effective_data_dir().map_err(BridgeError::into_rpc)?;
    Ok(crate::bridge::subscriptions::refresh(
        &hook_data_dir,
        &secrets_data_dir,
        force.unwrap_or(false),
    )
    .await)
}

/// Shared secret data root: the Z.ai key saved from Settings is the one
/// provider routing and `claude-exec` resolve at launch, and the Kimi key is
/// read back by the usage gauge. A resolution failure surfaces as the generic
/// `credential_store_error` code — never a path or OS detail.
fn secret_data_dir(state: &BridgeState) -> Result<std::path::PathBuf, RpcError> {
    state
        .effective_data_dir()
        .map_err(|_| invalid_argument("credential_store_error"))
}

#[tauri::command]
pub async fn zai_api_key_status(
    state: State<'_, BridgeState>,
) -> Result<crate::bridge::subscriptions::KeyStatus, RpcError> {
    let data_dir = secret_data_dir(&state)?;
    tokio::task::spawn_blocking(move || crate::bridge::subscriptions::key_status(&data_dir))
        .await
        .map_err(|_| invalid_argument("credential_store_error"))?
        .map_err(invalid_argument)
}

#[tauri::command]
pub async fn zai_api_key_set(
    state: State<'_, BridgeState>,
    api_key: String,
) -> Result<crate::bridge::subscriptions::KeyStatus, RpcError> {
    let data_dir = secret_data_dir(&state)?;
    tokio::task::spawn_blocking(move || {
        crate::bridge::subscriptions::set_zai_key(&data_dir, &api_key)
    })
    .await
    .map_err(|_| invalid_argument("credential_store_error"))?
    .map_err(invalid_argument)?;
    // The atomic encrypted-file write is authoritative; no OS keychain call
    // or additional read is needed to acknowledge a completed save.
    Ok(crate::bridge::subscriptions::KeyStatus { configured: true })
}

#[tauri::command]
pub async fn zai_api_key_remove(
    state: State<'_, BridgeState>,
) -> Result<crate::bridge::subscriptions::KeyStatus, RpcError> {
    let data_dir = secret_data_dir(&state)?;
    tokio::task::spawn_blocking(move || crate::bridge::subscriptions::remove_zai_key(&data_dir))
        .await
        .map_err(|_| invalid_argument("credential_store_error"))?
        .map_err(invalid_argument)?;
    Ok(crate::bridge::subscriptions::KeyStatus { configured: false })
}

#[tauri::command]
pub async fn kimi_api_key_status(
    state: State<'_, BridgeState>,
) -> Result<crate::bridge::subscriptions::KeyStatus, RpcError> {
    let data_dir = secret_data_dir(&state)?;
    tokio::task::spawn_blocking(move || crate::bridge::kimi::key_status(&data_dir))
        .await
        .map_err(|_| invalid_argument("credential_store_error"))?
        .map_err(invalid_argument)
}

#[tauri::command]
pub async fn kimi_api_key_set(
    state: State<'_, BridgeState>,
    api_key: String,
) -> Result<crate::bridge::subscriptions::KeyStatus, RpcError> {
    let data_dir = secret_data_dir(&state)?;
    tokio::task::spawn_blocking(move || crate::bridge::kimi::set_key(&data_dir, &api_key))
        .await
        .map_err(|_| invalid_argument("credential_store_error"))?
        .map_err(invalid_argument)?;
    Ok(crate::bridge::subscriptions::KeyStatus { configured: true })
}

#[tauri::command]
pub async fn kimi_api_key_remove(
    state: State<'_, BridgeState>,
) -> Result<crate::bridge::subscriptions::KeyStatus, RpcError> {
    let data_dir = secret_data_dir(&state)?;
    tokio::task::spawn_blocking(move || crate::bridge::kimi::remove_key(&data_dir))
        .await
        .map_err(|_| invalid_argument("credential_store_error"))?
        .map_err(invalid_argument)?;
    Ok(crate::bridge::subscriptions::KeyStatus { configured: false })
}

#[tauri::command]
pub async fn minimax_api_key_status(
    state: State<'_, BridgeState>,
) -> Result<crate::bridge::subscriptions::KeyStatus, RpcError> {
    let data_dir = secret_data_dir(&state)?;
    tokio::task::spawn_blocking(move || crate::bridge::subscriptions::minimax_key_status(&data_dir))
        .await
        .map_err(|_| invalid_argument("credential_store_error"))?
        .map_err(invalid_argument)
}

#[tauri::command]
pub async fn minimax_api_key_set(
    state: State<'_, BridgeState>,
    api_key: String,
) -> Result<crate::bridge::subscriptions::KeyStatus, RpcError> {
    let data_dir = secret_data_dir(&state)?;
    tokio::task::spawn_blocking(move || {
        crate::bridge::subscriptions::set_minimax_key(&data_dir, &api_key)
    })
    .await
    .map_err(|_| invalid_argument("credential_store_error"))?
    .map_err(invalid_argument)?;
    Ok(crate::bridge::subscriptions::KeyStatus { configured: true })
}

#[tauri::command]
pub async fn minimax_api_key_remove(
    state: State<'_, BridgeState>,
) -> Result<crate::bridge::subscriptions::KeyStatus, RpcError> {
    let data_dir = secret_data_dir(&state)?;
    tokio::task::spawn_blocking(move || {
        crate::bridge::subscriptions::remove_minimax_key(&data_dir)
    })
    .await
    .map_err(|_| invalid_argument("credential_store_error"))?
    .map_err(invalid_argument)?;
    Ok(crate::bridge::subscriptions::KeyStatus { configured: false })
}

#[tauri::command]
pub async fn zai_key_pool_list(
    state: State<'_, BridgeState>,
) -> Result<Vec<crate::bridge::subscriptions::PoolKeyView>, RpcError> {
    let data_dir = secret_data_dir(&state)?;
    tokio::task::spawn_blocking(move || crate::bridge::subscriptions::pool_list(&data_dir))
        .await
        .map_err(|_| invalid_argument("credential_store_error"))?
        .map_err(invalid_argument)
}

#[tauri::command]
pub async fn zai_key_pool_add(
    state: State<'_, BridgeState>,
    label: String,
    api_key: String,
) -> Result<Vec<crate::bridge::subscriptions::PoolKeyView>, RpcError> {
    let data_dir = secret_data_dir(&state)?;
    tokio::task::spawn_blocking(move || {
        crate::bridge::subscriptions::pool_add(&data_dir, &label, &api_key)
    })
    .await
    .map_err(|_| invalid_argument("credential_store_error"))?
    .map_err(invalid_argument)
}

#[tauri::command]
pub async fn zai_key_pool_remove(
    state: State<'_, BridgeState>,
    id: String,
) -> Result<Vec<crate::bridge::subscriptions::PoolKeyView>, RpcError> {
    let data_dir = secret_data_dir(&state)?;
    tokio::task::spawn_blocking(move || crate::bridge::subscriptions::pool_remove(&data_dir, &id))
        .await
        .map_err(|_| invalid_argument("credential_store_error"))?
        .map_err(invalid_argument)
}

#[tauri::command]
pub fn claude_usage_status() -> Result<crate::bridge::claude_usage::Status, RpcError> {
    claude_usage_call(|path, data_dir, command| {
        let _ = data_dir;
        crate::bridge::claude_usage::status(path, command)
    })
}

#[tauri::command]
pub fn claude_usage_apply() -> Result<crate::bridge::claude_usage::Status, RpcError> {
    claude_usage_call(crate::bridge::claude_usage::apply)
}

#[tauri::command]
pub fn claude_usage_remove() -> Result<crate::bridge::claude_usage::Status, RpcError> {
    claude_usage_call(crate::bridge::claude_usage::remove)
}

fn claude_usage_call(
    op: fn(
        &std::path::Path,
        &std::path::Path,
        &str,
    ) -> Result<crate::bridge::claude_usage::Status, crate::bridge::claude_usage::Error>,
) -> Result<crate::bridge::claude_usage::Status, RpcError> {
    let settings = crate::bridge::claude_hooks::claude_settings_path()
        .map_err(|error| hooks_rpc_error(&error))?;
    // 일부러 default_data_dir(): settings.json에 적히는 `claude-usage` 훅 명령은
    // `--data-dir`를 싣지 않으므로 데몬 바이너리는 원본 statusLine 백업을
    // 플랫폼 기본 루트(`config/claude-statusline-original.json`)에서 찾는다.
    // 백업도 같은 곳에 써야 복원이 맞물린다 — `effective_data_dir`가 아니다.
    let data_dir =
        crate::bridge::daemon_manager::default_data_dir().map_err(BridgeError::into_rpc)?;
    // hook 명령과 같은 해석(인용 + 상대경로 절대화 + PATH 폴백)을 쓴다.
    let binary = hook_binary_token(crate::bridge::daemon_manager::hook_daemon_binary());
    let command = format!("{binary} claude-usage");
    op(&settings, &data_dir, &command).map_err(|error| {
        RpcError::new(
            ErrorCode::InvalidState,
            format!("claude usage integration: {error}"),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The daemon runs the installation probe, a local self-check (12 s budget)
    /// and, for Codex, a model listing (8 s) in a row. Cutting it at 5 s showed
    /// BUSY and the transparent retry ran the whole probe a second time.
    #[test]
    fn binding_probe_outlasts_the_daemon_side_probe_budget() {
        assert!(rpc_timeout(mission_methods::BINDING_PROBE) >= Duration::from_secs(2 + 12 + 8));
        assert_eq!(rpc_timeout("system.snapshot"), RPC_TIMEOUT);
    }

    #[test]
    fn mission_error_codes_reach_the_webview_with_their_details() {
        let raw = serde_json::json!({"code":"REVISION_CONFLICT","message":"stale","retryable":false,
            "details":{"current_revision":"7","reason_code":"revision_mismatch"}});
        assert_eq!(rpc_error_to_wire(BridgeError::RpcRaw(raw.clone())), raw);
        let typed = rpc_error_to_wire(BridgeError::Rpc(RpcError::new(ErrorCode::Busy, "busy")));
        assert_eq!(typed["code"], "BUSY");
        assert_eq!(typed["retryable"], true);
        assert!(rpc_timeout(mission_methods::RUNTIME_DETECT) >= Duration::from_secs(2 + 2 + 8));
    }

    /// Build the atomic_shell_placement test and set IYAGI_PLACEMENT_TEST_BINARY to it.
    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "requires the daemon placement fixture and native PTY support"]
    async fn native_multi_resource_launch_passes_through_bridge_commands() {
        use std::process::{Child, Command, Stdio};
        use tauri::Manager as _;

        const MEMORY_BYTES: u64 = 64 * 1024 * 1024;
        const DISK_BYTES: u64 = 16 * 1024 * 1024;

        struct DaemonProcess(Child);
        impl Drop for DaemonProcess {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let binary = std::env::var_os("IYAGI_PLACEMENT_TEST_BINARY")
            .expect("set IYAGI_PLACEMENT_TEST_BINARY to the atomic_shell_placement test binary");
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        std::fs::write(
            dir.path().join("fixed-memory"),
            format!(
                "{} {}",
                64u64 * 1024 * 1024 * 1024,
                48u64 * 1024 * 1024 * 1024
            ),
        )
        .unwrap();
        std::fs::write(dir.path().join("fixed-cpu"), "8 1").unwrap();
        std::fs::write(dir.path().join("mock-gpu"), "").unwrap();
        let config_path = dir.path().join("test-config.json");
        std::fs::write(
            &config_path,
            serde_json::json!({
                "admission": {
                    "host_reserve_min_bytes": 1,
                    "host_reserve_percent": 0,
                    "managed_budget_percent": 100,
                    "critical_available_percent": 0,
                    "critical_available_bytes": 0,
                    "warning_available_percent": 0,
                    "recovery_available_percent": 0,
                }
            })
            .to_string(),
        )
        .unwrap();
        let stderr = std::fs::File::create(dir.path().join("daemon-stderr.log")).unwrap();
        let _daemon = DaemonProcess(
            Command::new(binary)
                .args([
                    "--exact",
                    "placement_fixture_daemon",
                    "--ignored",
                    "--nocapture",
                ])
                .env("IYAGI_PLACEMENT_FIXTURE_DIR", dir.path())
                .env("IYAGI_TEST_CONFIG", &config_path)
                .env("HISTFILE", "/dev/null")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::from(stderr))
                .spawn()
                .unwrap(),
        );
        assert!(
            super::super::daemon_manager::wait_ready(
                dir.path(),
                std::time::Instant::now() + super::super::daemon_manager::READY_TIMEOUT,
            )
            .await
        );

        let app = tauri::test::mock_app();
        app.manage(BridgeState::new());
        let hello = bridge_connect(
            app.state::<BridgeState>(),
            Some(dir.path().to_string_lossy().into_owned()),
            None,
        )
        .await
        .unwrap();
        let rpc = |id: &str, method: &str, params: Value| {
            bridge_rpc(
                app.state::<BridgeState>(),
                id.to_owned(),
                method.to_owned(),
                params,
                None,
            )
        };
        let disk_before = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let info = rpc("host-before", methods::HOST_INFO, serde_json::json!({}))
                    .await
                    .unwrap();
                if let Some(bytes) = info["journal_disk_placement_v1"]["available_bytes"].as_str() {
                    return bytes.parse::<u64>().unwrap();
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("journal disk telemetry did not become ready");
        assert_eq!(disk_before, 8 * 1024 * 1024 * 1024);
        let marker = dir.path().join("native-resources-ok");
        let request_id = Uuid::new_v4().to_string();
        let launch = serde_json::json!({
            "request_id": request_id,
            "profile_id": "shell",
            "cwd": dir.path(),
            "program": "/bin/sh",
            "argv": [
                "-c",
                "printf '%s' \"$CUDA_VISIBLE_DEVICES\" > \"$1\"; exec sleep 60",
                "sh",
                marker,
            ],
            "env_overrides": {},
            "mode": "shell",
            "executor": {"kind": "local"},
            "cols": 80,
            "rows": 24,
            "priority": 1,
            "policy": {
                "reservation_bytes": MEMORY_BYTES.to_string(),
                "cpu_slots": 1,
                "enforcement": "observe",
                "memory_max_bytes": null,
                "cpu_max_cores": null,
                "pids_max": null,
            },
            "required_disk_bytes": DISK_BYTES.to_string(),
            "require_gpu": true,
            "expected_connection_id": hello.connection_id,
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        let launched = loop {
            match rpc(
                &Uuid::new_v4().to_string(),
                methods::WORKLOAD_LAUNCH_RESERVED_SHELL_RESOURCES,
                launch.clone(),
            )
            .await
            {
                Ok(value) => break value,
                Err(error)
                    if matches!(
                        error["details"]["reason_code"].as_str(),
                        Some("WAIT_TELEMETRY" | "PLACEMENT_CPU_HEADROOM")
                    ) && std::time::Instant::now() < deadline =>
                {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                Err(error) => panic!("native resource launch failed: {error}"),
            }
        };
        assert_eq!(launched["state"], "RUNNING");
        assert_eq!(
            launched["effective_policy"]["reservation_bytes"],
            MEMORY_BYTES.to_string()
        );
        assert_eq!(launched["effective_policy"]["cpu_slots"], 1);
        assert_eq!(launched["gpu_device_id"], "mock-gpu-0");
        assert_eq!(
            launched["disk_reservation"]["bytes"],
            DISK_BYTES.to_string()
        );
        assert!(launched["disk_reservation"]["mount"].is_string());

        tokio::time::timeout(Duration::from_secs(5), async {
            while !marker.exists() {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("the reserved shell did not execute");
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "mock-gpu-0");

        let running = rpc("host-running", methods::HOST_INFO, serde_json::json!({}))
            .await
            .unwrap();
        assert_eq!(
            running["reservation_placement_v1"]["reservation_bytes"],
            MEMORY_BYTES.to_string()
        );
        assert_eq!(running["reservation_placement_v1"]["cpu_slots"], 1);
        assert_eq!(running["reservation_placement_v1"]["active"], 1);
        assert_eq!(running["gpu_placement_v1"]["available"], 0);
        assert_eq!(
            running["journal_disk_placement_v1"]["available_bytes"],
            (disk_before - DISK_BYTES).to_string()
        );

        rpc(
            "cancel-resources",
            methods::WORKLOAD_CANCEL,
            serde_json::json!({
                "request_id": Uuid::new_v4().to_string(),
                "workload_id": launched["workload_id"],
            }),
        )
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let info = rpc("host-released", methods::HOST_INFO, serde_json::json!({}))
                    .await
                    .unwrap();
                let disk = info["journal_disk_placement_v1"]["available_bytes"]
                    .as_str()
                    .and_then(|bytes| bytes.parse::<u64>().ok());
                if info["reservation_placement_v1"]["reservation_bytes"] == "0"
                    && info["reservation_placement_v1"]["cpu_slots"] == 0
                    && info["reservation_placement_v1"]["active"] == 0
                    && info["gpu_placement_v1"]["available"] == 1
                    && disk == Some(disk_before)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("CPU, memory, journal disk, and GPU reservations were not released");
        let snapshot = rpc(
            "released-snapshot",
            methods::SYSTEM_SNAPSHOT,
            serde_json::json!({}),
        )
        .await
        .unwrap();
        let workload = snapshot["workloads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|workload| workload["workload_id"] == launched["workload_id"])
            .unwrap();
        assert!(matches!(
            workload["state"].as_str(),
            Some("CANCELLED" | "STOPPING")
        ));
        bridge_disconnect(app.state::<BridgeState>(), None)
            .await
            .unwrap();
    }

    #[test]
    fn method_allowlist_excludes_hello_and_session_ack() {
        assert!(!is_allowed_method("hello"));
        assert!(!is_allowed_method("session.ack"));
        assert!(is_allowed_method("system.snapshot"));
        assert!(is_allowed_method("workload.launch"));
        assert!(is_allowed_method("workload.launch_reserved_shell"));
        assert!(is_allowed_method("workload.launch_reserved_shell_arch"));
        assert!(is_allowed_method("workload.launch_reserved_shell_gpu_v1"));
        assert!(is_allowed_method(
            "workload.launch_reserved_shell_resources_v1"
        ));
        assert!(is_allowed_method("workload.cancel_queued_v1"));
        assert!(is_allowed_method("gateway.status"));
        assert!(is_allowed_method("gateway.set_policy"));
        assert!(is_allowed_method("session.attach"));
        assert!(is_allowed_method("session.input"));
        // A person's reviewed draft (guarded write); without it the app's
        // send button fails at the bridge while mocks and daemon tests pass.
        assert!(is_allowed_method("summary.draft_send"));
        assert!(is_allowed_method("session.resize"));
        assert!(is_allowed_method("session.take_control"));
        // 창이 보고 있는 세션 보고(08 §1): 없으면 압력 완화가 보이는 pane을
        // 건드리게 된다 — mock 경로는 이 구멍을 가려 준다.
        assert!(is_allowed_method(methods::SESSION_FOCUS));
        assert!(is_allowed_method("session.focus"));
        // 압력 완화 수동 조작(08 §2): 없으면 UI의 양보/복원/보호 버튼이
        // 브리지에서 조용히 막힌다.
        assert!(is_allowed_method(methods::SESSION_RELIEF));
        assert!(is_allowed_method("session.relief"));
        assert!(is_allowed_method(methods::RELIEF_SET_POLICY));
        assert!(is_allowed_method(methods::WORKLOAD_SUSPEND));
        assert!(is_allowed_method(methods::WORKLOAD_RESUME));
        assert!(is_allowed_method(methods::GUARD_SET_POLICY));
        assert!(is_allowed_method("relief.set_policy"));
        assert!(is_allowed_method("retention.set_limit"));
        // Both are called by the real client (notification restore, journal
        // search); the mock path hides a missing allowlist entry.
        assert!(is_allowed_method("session.search"));
        assert!(is_allowed_method("intervention.list"));
        // Agent session capture/resume: the UI lists and forgets captures, so
        // both must pass the bridge. Without them every `bridge_rpc` call for
        // the resume picker failed and the feature was silently dead.
        assert!(is_allowed_method(methods::AGENT_SESSION_LIST));
        assert!(is_allowed_method(methods::AGENT_SESSION_FORGET));
        assert!(is_allowed_method("agent_session.list"));
        assert!(is_allowed_method("agent_session.forget"));
        // Scheduled commands: the UI creates, lists, and cancels through the
        // same control connection — a missing entry silently kills the
        // feature exactly like the agent-session gap above.
        assert!(is_allowed_method(methods::SCHEDULE_CREATE));
        assert!(is_allowed_method(methods::SCHEDULE_LIST));
        assert!(is_allowed_method(methods::SCHEDULE_CANCEL));
        assert!(is_allowed_method("schedule.create"));
        assert!(is_allowed_method("schedule.list"));
        assert!(is_allowed_method("schedule.cancel"));
        // Settings › hosts shows who typed into the terminals.
        assert!(is_allowed_method("remote.input_sources"));
        // Automation rules: the page creates, lists, edits, and deletes them.
        assert!(is_allowed_method("automation.create"));
        assert!(is_allowed_method("automation.create_protected"));
        assert!(is_allowed_method("automation.update_protected"));
        assert!(is_allowed_method("automation.history"));
        assert!(is_allowed_method("automation.quality"));
        assert!(is_allowed_method("automation.versions"));
        assert!(is_allowed_method("automation.health"));
        assert!(is_allowed_method("terminal.project"));
        assert!(is_allowed_method("terminal.palette"));
        assert!(is_allowed_method("terminal.link"));
        assert!(is_allowed_method("automation.fields"));
        assert!(is_allowed_method("automation.context"));
        assert!(is_allowed_method("automation.commit"));
        assert!(is_allowed_method("automation.providers"));
        assert!(is_allowed_method("automation.diagnostics"));
        assert!(is_allowed_method("automation.history_query"));
        assert!(is_allowed_method("automation.history_manage"));
        assert!(is_allowed_method("automation.list"));
        assert!(is_allowed_method("automation.update"));
        assert!(is_allowed_method("automation.delete"));
        // ... and the AI writer's connection (address, model, key, test call).
        assert!(is_allowed_method("automation.ai.get"));
        assert!(is_allowed_method("automation.ai.set"));
        assert!(is_allowed_method("automation.ai.clear"));
        assert!(is_allowed_method("automation.ai.outline"));
        assert!(is_allowed_method("automation.ai.outline_cancel"));
        assert!(is_allowed_method("automation.ai.test"));
        assert!(is_allowed_method("automation.ai.models"));
        // Reports come from the hook CLI's own connection, never the UI.
        assert!(!is_allowed_method(methods::AGENT_SESSION_REPORT));
        // O1 mission surface (O04): the UI drives missions through the same
        // control connection — a missing entry silently kills the whole
        // feature exactly like the agent-session gap above.
        for method in [
            mission_methods::MISSION_CREATE,
            mission_methods::MISSION_LIST,
            mission_methods::MISSION_PROGRESS,
            mission_methods::MISSION_SNAPSHOT,
            mission_methods::MISSION_EVENTS,
            mission_methods::MISSION_CONTROL,
            mission_methods::MISSION_ACCEPT,
            mission_methods::MISSION_MESSAGE,
            mission_methods::MISSION_PLAN_APPLY,
            mission_methods::MISSION_TASK_CONTROL,
            mission_methods::MISSION_POLICY_UPDATE,
            mission_methods::MISSION_FINDING_RESOLVE,
            mission_methods::MISSION_DECISION_ANSWER,
            mission_methods::MISSION_REQUEST_GET,
            mission_methods::MISSION_ACTIVITY,
            mission_methods::MISSION_RUN_SAVE_STATUS,
            mission_methods::MISSION_RUN_RETRY_SAVE,
            mission_methods::BINDING_LIST,
            mission_methods::BINDING_SAVE,
            mission_methods::BINDING_PROBE,
            mission_methods::RUNTIME_DETECT,
            mission_methods::REPOSITORY_INSPECT,
            mission_methods::TEMPLATE_LIST,
            mission_methods::TEMPLATE_SAVE,
            mission_methods::VERIFICATION_LIST,
            mission_methods::VERIFICATION_SAVE,
            mission_methods::ARTIFACT_BEGIN,
            mission_methods::ARTIFACT_WRITE,
            mission_methods::ARTIFACT_COMMIT,
            mission_methods::ARTIFACT_READ,
            mission_methods::MISSION_RUN_ATTEST_EXITED,
            mission_methods::WORKSPACE_USAGE,
            mission_methods::WORKSPACE_CLEANUP,
        ] {
            assert!(
                is_allowed_method(method),
                "mission method blocked: {method}"
            );
        }
        // Near-misses still land outside the allowlist.
        assert!(!is_allowed_method("mission.create "));
        assert!(!is_allowed_method("artifact.begin/extra"));
        assert!(!is_allowed_method("arbitrary.method"));
        assert!(!is_allowed_method(""));
    }

    /// 설치본은 공백이 든 경로에 있다 — 인용하지 않으면 셸이 명령을
    /// `/Applications/IYAGI`로 읽어 훅이 아예 실행되지 않는다.
    #[test]
    fn hook_command_quotes_a_path_with_spaces_and_keeps_the_agent_suffix() {
        let installed = if cfg!(windows) {
            "C:\\Program Files\\IYAGI\\iyagi-termd.exe"
        } else {
            "/Applications/IYAGI.app/Contents/MacOS/iyagi-termd"
        };
        let binary = hook_binary_token(Some(std::path::PathBuf::from(installed)));
        #[cfg(unix)]
        assert_eq!(
            binary,
            "'/Applications/IYAGI.app/Contents/MacOS/iyagi-termd'"
        );
        #[cfg(windows)]
        assert_eq!(binary, "\"C:\\Program Files\\IYAGI\\iyagi-termd.exe\"");

        let claude = hook_command_from(&binary, None);
        let codex = hook_command_from(&binary, Some("codex"));
        assert_eq!(claude, format!("{binary} hook"));
        assert_eq!(codex, format!("{binary} hook --agent codex"));

        // 그리고 그 명령을 hooks_json 판정자가 되돌려 읽을 수 있어야 한다
        // (등록/감지/제거가 같은 문자열 위에서 맞물리는 지점).
        use crate::bridge::hooks_json::is_managed_command;
        assert!(is_managed_command(&claude, None));
        assert!(!is_managed_command(&claude, Some("codex")));
        assert!(is_managed_command(&codex, Some("codex")));
        assert!(!is_managed_command(&codex, None));
    }

    /// 절대화할 수 없는 상대경로(데몬을 못 찾은 dev 후보)는 PATH 폴백.
    #[test]
    fn hook_command_falls_back_to_path_form_for_unresolvable_paths() {
        let missing = std::path::PathBuf::from("target/debug/iyagi-termd-does-not-exist");
        assert_eq!(
            hook_binary_token(Some(missing)),
            crate::bridge::daemon_manager::daemon_binary_name()
        );
        assert_eq!(
            hook_binary_token(None),
            crate::bridge::daemon_manager::daemon_binary_name()
        );
        assert_eq!(hook_command_from("iyagi-termd", None), "iyagi-termd hook");
    }

    #[cfg(windows)]
    #[test]
    fn hook_command_uses_unquoted_safe_windows_path() {
        let path = r"C:\Users\seen\AppData\Local\Iyagi\bin\iyagi-termd.exe";
        let token = hook_binary_token(Some(std::path::PathBuf::from(path)));
        assert_eq!(token, path);
        assert!(crate::bridge::hooks_json::is_managed_command(
            &hook_command_from(&token, Some("codex")),
            Some("codex")
        ));
    }

    /// 절대경로는 심볼릭 링크를 따라가지 않고 그대로(인용만) 쓴다 —
    /// `.app` 번들 경로가 canonicalize로 바뀌면 사용자가 보는 경로와
    /// 등록된 경로가 달라진다. 상대경로만 절대화 대상이다.
    #[test]
    fn hook_command_keeps_an_absolute_path_verbatim() {
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("iyagi-termd");
        std::fs::write(&binary, b"#!/bin/sh\n").unwrap();
        let token = hook_binary_token(Some(binary.clone()));
        assert!(
            token.contains(binary.to_string_lossy().as_ref()),
            "absolute candidate must survive verbatim: {token}"
        );
        let command = hook_command_from(&token, None);
        use crate::bridge::hooks_json::is_managed_command;
        assert!(is_managed_command(&command, None));
    }

    #[test]
    fn rpc_id_validation_rejects_bad_shapes() {
        assert!(validate_rpc_id("0a1b2c3d-uuid").is_ok());
        assert!(validate_rpc_id("").is_err());
        assert!(validate_rpc_id(&"x".repeat(129)).is_err());
        assert!(validate_rpc_id("has space").is_err());
        assert!(validate_rpc_id("has\nnewline").is_err());
        assert!(validate_rpc_id("라인").is_err());
    }

    #[test]
    fn epoch_validation_rejects_bad_shapes() {
        assert!(validate_epoch("epoch-1").is_ok());
        assert!(validate_epoch("").is_err());
        assert!(validate_epoch(&"e".repeat(129)).is_err());
        assert!(validate_epoch("tab\tepoch").is_err());
    }
}

/// Claude Code hooks 연동 상태(W1-5): 현재 내용 + 적용 제안. 파일은
/// 건드리지 않는다 — 동의(diff 확인)는 프론트에서 이뤄진다.
#[tauri::command]
pub fn claude_hooks_status() -> Result<serde_json::Value, RpcError> {
    claude_hooks_call(crate::bridge::claude_hooks::status)
}

/// 동의 후 적용(백업 + atomic 쓰기, 중복 주입 금지).
#[tauri::command]
pub fn claude_hooks_apply() -> Result<serde_json::Value, RpcError> {
    claude_hooks_call(crate::bridge::claude_hooks::apply)
}

/// 우리가 넣은 훅만 제거(사용자 hook은 불가침).
#[tauri::command]
pub fn claude_hooks_remove() -> Result<serde_json::Value, RpcError> {
    claude_hooks_call(crate::bridge::claude_hooks::remove)
}

/// Codex hooks 연동 상태(SessionStart/SessionEnd): 현재 내용 + 적용 제안.
/// 파일은 건드리지 않는다 — 동의(diff 확인)는 프론트에서 이뤄진다.
#[tauri::command]
pub fn codex_hooks_status() -> Result<serde_json::Value, RpcError> {
    codex_hooks_call(crate::bridge::codex_hooks::status)
}

/// 동의 후 적용(백업 + atomic 쓰기, 이미 등록된 이벤트는 건드리지 않음).
#[tauri::command]
pub fn codex_hooks_apply() -> Result<serde_json::Value, RpcError> {
    codex_hooks_call(crate::bridge::codex_hooks::apply)
}

/// 우리가 넣은 훅만 제거(사용자 hook은 불가침).
#[tauri::command]
pub fn codex_hooks_remove() -> Result<serde_json::Value, RpcError> {
    codex_hooks_call(crate::bridge::codex_hooks::remove)
}

/// hook이 부를 명령: 데몬 바이너리를 절대경로로(없으면 PATH 폴백).
/// `agent`가 있으면 등록 주체를 구분하는 `--agent <name>`을 덧붙인다
/// (Codex 등 — 데몬이 hook 소스를 안다, `iyagi-termd hook --agent codex`).
fn hook_command(agent: Option<&str>) -> String {
    // Linux AppImage: the stable per-user copy, never the transient mount
    // (daemon_manager::hook_daemon_binary).
    let binary = hook_binary_token(crate::bridge::daemon_manager::hook_daemon_binary());
    hook_command_from(&binary, agent)
}

/// 명령 조립(순수): 이미 셸용으로 인용된 바이너리 토큰 + 서브커맨드.
fn hook_command_from(binary: &str, agent: Option<&str>) -> String {
    term_integrations::hook_command::from_token(binary, agent)
}

/// 데몬 바이너리를 hook 명령에 박을 셸 토큰으로 만든다.
///
/// Claude/Codex는 hook `command`를 **셸을 거쳐** 실행한다. 설치본 경로에는
/// 공백이 있으므로(`/Applications/IYAGI.app/Contents/MacOS/iyagi-termd`)
/// 반드시 인용해야 한다 — 인용이 없으면 설치 빌드에서 훅이 아예 실행되지
/// 않았다. 또 `IYAGI_TERMD_PATH`는 상대경로일 수 있는데, hook은 CLI의 작업 디렉터리에서 돌기 때문에 상대경로는 의미가
/// 없다 — `canonicalize`로 절대화하고, 그마저 실패하면 PATH에 의존하는
/// 맨몸 `iyagi-termd`로 폴백한다.
fn hook_binary_token(located: Option<std::path::PathBuf>) -> String {
    match absolute_daemon_binary(located) {
        Some(path) => term_integrations::hook_command::shell_quote(&path.to_string_lossy()),
        None => crate::bridge::daemon_manager::daemon_binary_name().to_string(),
    }
}

/// 위 인용 규칙의 앞단(절대경로 해석)만 떼어 낸 것. 셸 토큰이 아니라 **날
/// 경로**가 필요한 곳(`shell_profiles`의 zsh 스크립트는 경로를 겹따옴표 안에
/// 직접 박고, 못 찾으면 PATH 폴백 대신 설치 자체를 막는다)이 같은 해석을
/// 공유한다.
fn absolute_daemon_binary(located: Option<std::path::PathBuf>) -> Option<std::path::PathBuf> {
    let path = located?;
    if path.is_absolute() {
        Some(path)
    } else {
        std::fs::canonicalize(&path).ok()
    }
}

/// 세 명령의 공통 형태: 경로·명령 해결 → 순수 로직 → 직렬화.
fn claude_hooks_call(
    op: fn(
        &std::path::Path,
        &str,
    ) -> Result<
        crate::bridge::claude_hooks::HooksStatus,
        crate::bridge::claude_hooks::HooksError,
    >,
) -> Result<serde_json::Value, RpcError> {
    let path =
        crate::bridge::claude_hooks::claude_settings_path().map_err(|e| hooks_rpc_error(&e))?;
    let command = hook_command(None);
    let status = op(&path, &command).map_err(|e| hooks_rpc_error(&e))?;
    serde_json::to_value(status)
        .map_err(|e| RpcError::new(ErrorCode::InvalidState, format!("serialize: {e}")))
}

/// Claude와 같은 형태(공용 `hooks_json` 위에 얹힌 Codex 어댑터) — 경로
/// 해석과 `--agent codex` 명령만 다르다.
fn codex_hooks_call(
    op: fn(
        &std::path::Path,
        &str,
    ) -> Result<
        crate::bridge::codex_hooks::HooksStatus,
        crate::bridge::codex_hooks::HooksError,
    >,
) -> Result<serde_json::Value, RpcError> {
    let path = crate::bridge::codex_hooks::codex_hooks_path().map_err(|e| hooks_rpc_error(&e))?;
    let command = hook_command(Some("codex"));
    let status = op(&path, &command).map_err(|e| hooks_rpc_error(&e))?;
    serde_json::to_value(status)
        .map_err(|e| RpcError::new(ErrorCode::InvalidState, format!("serialize: {e}")))
}

/// Claude·Codex 공용 오류 매핑 — 두 모듈의 `HooksError`는 `hooks_json`의
/// 재수출이라 실제로는 같은 타입이다.
fn hooks_rpc_error(e: &crate::bridge::hooks_json::HooksError) -> RpcError {
    use crate::bridge::hooks_json::HooksError as E;
    let code = match e {
        E::NoHome => ErrorCode::InvalidArgument,
        E::Read(_) | E::InvalidJson(_) => ErrorCode::InvalidArgument,
        E::Write(_) => ErrorCode::InvalidState,
    };
    RpcError::new(code, format!("{}: {e}", e.code()))
}

/// zsh/PowerShell 런치 프로필(`ccd`/`ccg`) 상태: 설치 여부 + 적용될
/// 블록·스크립트 미리보기 + 이미 존재하는 정의(충돌). 파일은 건드리지 않는다 —
/// 동의는 프론트에서 미리보기를 보고 이뤄진다(hooks 연동과 같은 계약).
///
/// `main_model`은 미리보기용이라 모르는 값이면 조용히 기본 모델로 되돌린다
/// (`apply`는 같은 값을 거절한다 — 데몬이 받지 않을 모델을 rc에 박지 않는다).
#[tauri::command]
pub async fn shell_profiles_status(
    state: State<'_, BridgeState>,
    main_model: Option<String>,
    minimax_model: Option<String>,
    target: Option<ShellProfileTarget>,
) -> Result<shell_profiles::ShellProfilesStatus, RpcError> {
    let data_dir = state.effective_data_dir().map_err(BridgeError::into_rpc)?;
    let binary = shell_profiles_binary();
    let minimax = shell_profiles::sanitize_minimax_model(minimax_model);
    let model = shell_profiles::sanitize_main_model(main_model);
    // 프로필 스캔과 셸 탐지는 최대 수 초까지 막힐 수 있다 — 워커 스레드로.
    tokio::task::spawn_blocking(move || {
        let home = shell_profiles::home_dir();
        if cfg!(windows) {
            powershell_profiles::status(
                home.as_deref(),
                &data_dir,
                binary.as_deref(),
                &model,
                &minimax,
                target,
            )
        } else {
            shell_profiles::status(
                home.as_deref(),
                &data_dir,
                binary.as_deref(),
                &model,
                &minimax,
            )
        }
    })
    .await
    .map_err(|_| shell_profiles_task_error())
}

/// 동의 후 적용: 스크립트를 쓰고 선택한 셸 프로필에 마커 블록을 넣는다(백업 +
/// atomic 쓰기). 이미 `ccd`/`ccg`가 있으면 거절한다 — 단 `replace_existing`
/// (사용자가 "교체"를 고름)이면 그 줄은 남긴 채 블록을 rc 끝으로 옮겨 가린다.
#[tauri::command]
pub async fn shell_profiles_apply(
    state: State<'_, BridgeState>,
    main_model: String,
    minimax_model: Option<String>,
    replace_existing: Option<bool>,
    target: Option<ShellProfileTarget>,
) -> Result<shell_profiles::ShellProfilesStatus, RpcError> {
    let replace_existing = replace_existing.unwrap_or(false);
    let data_dir = state.effective_data_dir().map_err(BridgeError::into_rpc)?;
    let binary = shell_profiles_binary();
    let minimax = shell_profiles::sanitize_minimax_model(minimax_model);
    tokio::task::spawn_blocking(move || {
        let home = shell_profiles::home_dir().ok_or(ShellProfilesError::NoHome)?;
        if cfg!(windows) {
            powershell_profiles::apply(
                &home,
                &data_dir,
                binary.as_deref(),
                &main_model,
                &minimax,
                replace_existing,
                target,
            )
        } else {
            shell_profiles::apply(
                &home,
                &data_dir,
                binary.as_deref(),
                &main_model,
                &minimax,
                replace_existing,
            )
        }
    })
    .await
    .map_err(|_| shell_profiles_task_error())?
    .map_err(|error| shell_profiles_rpc_error(&error))
}

/// 우리 블록과 스크립트만 제거(사용자가 직접 쓴 정의는 불가침).
///
/// `main_model`은 반환되는 상태(`ShellProfilesStatus.main_model`)에만
/// 쓰인다 — 제거 자체는 모델과 무관하지만, 이 값이 없으면 응답이 항상
/// `DEFAULT_MAIN_MODEL`로 되돌아가 사용자가 고른 모델과 어긋난 상태를
/// 돌려주게 된다. `shell_profiles_status`와 같은 sanitize 규칙을 쓴다.
#[tauri::command]
pub async fn shell_profiles_remove(
    state: State<'_, BridgeState>,
    main_model: Option<String>,
    minimax_model: Option<String>,
    target: Option<ShellProfileTarget>,
) -> Result<shell_profiles::ShellProfilesStatus, RpcError> {
    let data_dir = state.effective_data_dir().map_err(BridgeError::into_rpc)?;
    let binary = shell_profiles_binary();
    let minimax = shell_profiles::sanitize_minimax_model(minimax_model);
    let model = shell_profiles::sanitize_main_model(main_model);
    tokio::task::spawn_blocking(move || {
        let home = shell_profiles::home_dir().ok_or(ShellProfilesError::NoHome)?;
        if cfg!(windows) {
            powershell_profiles::remove(
                &home,
                &data_dir,
                binary.as_deref(),
                &model,
                &minimax,
                target,
            )
        } else {
            shell_profiles::remove(&home, &data_dir, binary.as_deref(), &model, &minimax)
        }
    })
    .await
    .map_err(|_| shell_profiles_task_error())?
    .map_err(|error| shell_profiles_rpc_error(&error))
}

/// 스크립트에 박을 데몬 경로. hook 명령과 **같은** 해석을 쓴다: 무조건
/// 사용자별 안정 복사본을 만들어 그 경로를 박는다(`hook_daemon_binary`) —
/// 개발 빌드의 repo 경로는 이사하는 순간 죽고, AppImage의 마운트는 실행마다
/// 바뀐다. 앱 기동 때 사본이 갱신되므로 repo를 옮겨도 이 스크립트는 살아
/// 있다. 상대경로는 절대화(`absolute_daemon_binary`)한다. 이 스크립트는
/// 선택한 셸의 프로필이 새 세션마다 불러오므로, 실행마다 바뀌는 경로를 박으면
/// 다음 세션부터 `ccd`/`ccg`가 죽는다.
fn shell_profiles_binary() -> Option<std::path::PathBuf> {
    absolute_daemon_binary(crate::bridge::daemon_manager::hook_daemon_binary())
}

/// 워커 스레드가 죽은 경우(패닉·런타임 종료). 경로나 OS 세부는 싣지 않는다.
fn shell_profiles_task_error() -> RpcError {
    RpcError::new(ErrorCode::InvalidState, "shell_profiles: task failed")
}

/// `shell_profiles` 오류 → RPC 오류. 충돌은 목록을 `details`에 그대로 실어
/// UI가 "어느 파일 몇 번째 줄"을 보여 줄 수 있게 한다(경로 외 비밀은 없다).
fn shell_profiles_rpc_error(error: &ShellProfilesError) -> RpcError {
    use crate::bridge::shell_profiles::ShellProfilesError as E;
    let code = match error {
        E::NoHome | E::InvalidModel => ErrorCode::InvalidArgument,
        E::Unsupported(_) | E::Read(_) | E::Write(_) | E::Conflict(_) | E::Unreplaceable(_) => {
            ErrorCode::InvalidState
        }
    };
    let rpc = RpcError::new(code, format!("{}: {error}", error.code()));
    match error {
        E::Conflict(items) | E::Unreplaceable(items) => {
            let details = serde_json::json!({ "code": error.code(), "conflicts": items });
            rpc.with_details(details)
        }
        E::Unsupported(reason) => {
            let details = serde_json::json!({ "code": error.code(), "reason": reason });
            rpc.with_details(details)
        }
        _ => rpc,
    }
}
