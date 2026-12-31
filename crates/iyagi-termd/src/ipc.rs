//! IPC surface: local platform listener (UDS / named pipe), remote iroh/QUIC
//! streams, async frame codec (length-prefixed JSON per `01-contracts.md` §3), and the per-connection
//! loop (hello handshake, request dispatch, event fan-out).
//!
//! Violations — oversize frame, invalid UTF-8, nesting depth > 32, invalid
//! JSON, hello timeout — close THAT connection only; the daemon survives.
//! Tokens are never logged.

use std::io::Cursor;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use iroh::EndpointId;
use serde_json::json;

use term_contracts::ids::ConnectionId;
use term_contracts::rpc::{
    decode_frame, encode_frame, Frame, FrameError, HelloParams, HelloResult, HelloRole,
    RpcResponse, MAX_FRAME_BYTES, PROTOCOL_VERSION,
};
use term_contracts::{ErrorCode, RpcError};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::futures::Notified;
use tokio::sync::mpsc;

use crate::auth::constant_time_eq;
use crate::dispatch;
use crate::state::{CoalescedOut, ConnHandle, ConnRole, DaemonState};

pub(crate) mod input_ledger;

/// This daemon's build id, reported in `HelloResult.daemon_version`: the crate
/// version plus the commit/source fingerprint stamped at build time by `build.rs`
/// (`IYAGI_GIT_SHA`). The app builds the same-shaped string from its own
/// `env!`s and compares them to detect a stale, still-running daemon. The sha
/// includes uncommitted source changes, which `CARGO_PKG_VERSION` alone does not.
pub fn build_version() -> String {
    format!("{} ({})", env!("CARGO_PKG_VERSION"), env!("IYAGI_GIT_SHA"))
}

/// Async frame reader: reads `u32 LE len + body` with the hard cap, then
/// reuses the contracts' synchronous validator for UTF-8/JSON/depth.
pub async fn read_frame<S: AsyncRead + Unpin>(stream: &mut S) -> Result<Frame, FrameError> {
    read_frame_limited(stream, MAX_FRAME_BYTES).await
}

async fn read_frame_limited<S: AsyncRead + Unpin>(
    stream: &mut S,
    limit: usize,
) -> Result<Frame, FrameError> {
    let mut header = [0u8; 4];
    stream
        .read_exact(&mut header)
        .await
        .map_err(|_| FrameError::Truncated)?;
    let len = u32::from_le_bytes(header);
    if len as usize > limit - 4 {
        return Err(FrameError::TooLarge(len, limit as u32));
    }
    // Whole frame (header + body): the contracts' decoder re-reads the
    // length prefix, so hand it the complete byte stream.
    let mut frame = header.to_vec();
    frame.resize(4 + len as usize, 0);
    stream
        .read_exact(&mut frame[4..])
        .await
        .map_err(|_| FrameError::Truncated)?;
    let value = decode_frame(&mut Cursor::new(frame))?;
    Frame::from_json(value)
}

/// Async frame writer.
pub async fn write_frame<S: AsyncWrite + Unpin>(
    stream: &mut S,
    value: &serde_json::Value,
) -> Result<(), FrameError> {
    let bytes = encode_frame(value)?;
    stream
        .write_all(&bytes)
        .await
        .map_err(|e| FrameError::Io(e.to_string()))?;
    stream
        .flush()
        .await
        .map_err(|e| FrameError::Io(e.to_string()))
}

/// How long a peer may accept no byte at all before its connection closes.
/// The data link needs this: its queue backs off instead of overflowing, so
/// a peer that stopped reading while its control link stayed alive kept the
/// link (and its views, frozen) forever. Generous on purpose — flow control
/// already pauses a merely slow view long before the socket fills.
const PEER_STALL: Duration = Duration::from_secs(120);

/// Write already-encoded bytes and flush. Fails with `TimedOut` once the
/// peer takes nothing for [`PEER_STALL`]; a slow peer that keeps taking
/// bytes is never cut off.
async fn write_bytes<S: AsyncWrite + Unpin>(
    stream: &mut S,
    mut bytes: &[u8],
) -> std::io::Result<()> {
    let stalled = |_| {
        tracing::warn!(
            stall_s = PEER_STALL.as_secs(),
            "peer stopped reading; closing its connection"
        );
        std::io::Error::from(std::io::ErrorKind::TimedOut)
    };
    while !bytes.is_empty() {
        let written = tokio::time::timeout(PEER_STALL, stream.write(bytes))
            .await
            .map_err(stalled)??;
        if written == 0 {
            return Err(std::io::ErrorKind::WriteZero.into());
        }
        bytes = &bytes[written..];
    }
    tokio::time::timeout(PEER_STALL, stream.flush())
        .await
        .map_err(stalled)?
}

/// Write one encoded frame, raced against the connection's close wake.
///
/// A `select!` arm body is not raced against the other branches: a peer
/// that stopped reading leaves `write_all`/`flush` pending forever, so a
/// close signalled from outside the writer (control queue overflow in
/// `ConnHandle::send`, or control teardown closing its data link) would
/// never be observed and the connection would outlive its views. Returns
/// false when the write failed or the connection was closed meanwhile.
async fn write_raced<S: AsyncWrite + Unpin>(
    stream: &mut S,
    bytes: &[u8],
    closed: Pin<&mut Notified<'_>>,
) -> bool {
    tokio::select! {
        written = write_bytes(stream, bytes) => written.is_ok(),
        _ = closed => false,
    }
}

/// Encode `value` and write it raced against the close wake
/// ([`write_raced`]). A value that cannot be encoded fails like a write —
/// except a response over the frame limit, which fails only its own call:
/// closing would drop every view and input on the connection with it.
async fn write_value_raced<S: AsyncWrite + Unpin>(
    stream: &mut S,
    value: &serde_json::Value,
    closed: Pin<&mut Notified<'_>>,
) -> bool {
    let bytes = match encode_frame(value) {
        Ok(bytes) => bytes,
        Err(FrameError::TooLarge(size, _)) => {
            let Some(error) = oversized_response_error(value) else {
                return false;
            };
            tracing::warn!(
                size,
                "rpc response exceeds the frame limit; answering with an error"
            );
            match encode_frame(&error) {
                Ok(bytes) => bytes,
                Err(_) => return false,
            }
        }
        Err(_) => return false,
    };
    write_raced(stream, &bytes, closed).await
}

/// The error answer for a response too large for one frame (None if `value`
/// is not a response).
fn oversized_response_error(value: &serde_json::Value) -> Option<serde_json::Value> {
    if value.get("event").is_some() || value.get("method").is_some() {
        return None;
    }
    let id = value.get("id")?.as_str()?;
    let error = RpcError::new(ErrorCode::InvalidState, "response too large for one frame");
    serde_json::to_value(RpcResponse::err(id, error)).ok()
}

/// Outbound frames taken off a connection's queue while its request loop is
/// inside an inline dispatch, written after that request's reply. Bounded:
/// past [`HeldOutbound::CAP`] frames the queue is left to fill and the
/// ordinary slow-reader close applies.
#[derive(Default)]
struct HeldOutbound {
    frames: Vec<Vec<u8>>,
    /// A wake sentinel was taken: flush the latest-only frames afterwards.
    wake: bool,
}

impl HeldOutbound {
    const CAP: usize = 4_096;

    fn has_room(&self) -> bool {
        self.frames.len() < Self::CAP
    }

    fn push(&mut self, bytes: Vec<u8>) {
        if bytes.is_empty() {
            self.wake = true;
        } else {
            self.frames.push(bytes);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Origin {
    Local,
    Remote { device_id: EndpointId },
}

impl Origin {
    fn remote_device_id(&self) -> Option<&EndpointId> {
        match self {
            Origin::Local => None,
            Origin::Remote { device_id } => Some(device_id),
        }
    }
}

/// Bind the main IPC endpoint and serve connections until shutdown.
pub async fn serve(state: Arc<DaemonState>) -> std::io::Result<()> {
    let endpoint = state.paths.main_endpoint();
    #[cfg(unix)]
    {
        use tokio::net::UnixListener;
        if std::path::Path::new(&endpoint).exists() {
            let _ = std::fs::remove_file(&endpoint);
        }
        let listener = UnixListener::bind(&endpoint)?;
        state.paths.write_endpoint(&endpoint)?;
        tracing::info!(endpoint = %endpoint, "ipc listening (uds)");
        loop {
            let (stream, _) = match listener.accept().await {
                Ok(ok) => ok,
                Err(e) => {
                    tracing::warn!(error = %e, "uds accept failed");
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
            };
            let state = Arc::clone(&state);
            tokio::spawn(async move {
                handle_connection(state, stream, Origin::Local).await;
            });
        }
    }
    #[cfg(windows)]
    {
        use tokio::net::windows::named_pipe::ServerOptions;
        state.paths.write_endpoint(&endpoint)?;
        tracing::info!(endpoint = %endpoint, "ipc listening (named pipe)");
        let mut first = true;
        // The first-instance claim can also fail transiently while a
        // previous daemon's pipe handles are still being torn down. Retry
        // briefly (~2 s) before treating the name as squatted: a squat must
        // end this daemon (caller signals shutdown), not zombify it while
        // it holds the singleton lock.
        let mut first_attempts = 20u32;
        loop {
            let server = match ServerOptions::new()
                .first_pipe_instance(first)
                .create(&endpoint)
            {
                Ok(s) => s,
                Err(e) => {
                    if first {
                        if first_attempts > 1 {
                            first_attempts -= 1;
                            tokio::time::sleep(Duration::from_millis(100)).await;
                            continue;
                        }
                        // The very first instance failing means another
                        // process owns this pipe name — never serve.
                        return Err(std::io::Error::other(format!(
                            "named pipe create failed ({e}); another daemon may own the endpoint"
                        )));
                    }
                    tracing::warn!(error = %e, "named pipe create failed");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            };
            first = false;
            if let Err(e) = server.connect().await {
                tracing::warn!(error = %e, "named pipe connect failed");
                continue;
            }
            let state = Arc::clone(&state);
            tokio::spawn(async move {
                handle_connection(state, server, Origin::Local).await;
            });
        }
    }
}

/// How often a listener that could not open tries again. After a reboot the
/// daemon can start before Tailscale has its address.
const REMOTE_LISTEN_RETRY: Duration = Duration::from_secs(5);

pub async fn serve_remote(state: Arc<DaemonState>) -> std::io::Result<()> {
    let mut configs = state.remote.subscribe_config();
    let mut shutdown = state.shutdown.subscribe();
    loop {
        let config = configs.borrow_and_update().clone();
        if !config.enabled {
            state.close_remote_connections();
            state
                .remote
                .set_listener_status(crate::remote::RemoteListenerStatus::Disabled);
            if configs.changed().await.is_err() {
                return Ok(());
            }
            continue;
        }
        let (endpoint, bound_addr) = match open_remote_endpoint(&state, &config.listen).await {
            Ok(opened) => opened,
            Err(status) => {
                // Report a failure once, not at every retry.
                if state.remote.listener_status() != status {
                    tracing::warn!(?status, "remote listener did not open; retrying");
                    state.remote.set_listener_status(status);
                    state.notify_remote_changed();
                }
                tokio::select! {
                    changed = configs.changed() => {
                        if changed.is_err() {
                            return Ok(());
                        }
                    }
                    _ = tokio::time::sleep(REMOTE_LISTEN_RETRY) => {}
                }
                continue;
            }
        };
        let Some(_listener_guard) = state.remote.listener_opened(bound_addr, &config) else {
            endpoint.close().await;
            continue;
        };
        tracing::info!(addr = %bound_addr, host_id = %state.remote.host_id(), "ipc listening (iroh quic)");
        state.notify_remote_changed();
        loop {
            tokio::select! {
                // Close devices' connections now, or they notice only at QUIC's
                // idle timeout (15 s for the app). `wait_for` also sees a shutdown
                // sent before this task subscribed; the block drops its
                // non-`Send` guard.
                _ = async { shutdown.wait_for(|stop| *stop).await.map(drop) } => {
                    state.close_remote_connections();
                    endpoint.close().await;
                    return Ok(());
                }
                changed = configs.changed() => {
                    state.close_remote_connections();
                    endpoint.close().await;
                    if changed.is_err() {
                        return Ok(());
                    }
                    break;
                }
                connecting = endpoint.accept() => {
                    let Some(connecting) = connecting else {
                        return Ok(());
                    };
                    let state = Arc::clone(&state);
                    tokio::spawn(async move {
                        let connection = match connecting.await {
                            Ok(connection) => connection,
                            Err(error) => {
                                tracing::debug!(error = %error, "iroh handshake failed");
                                return;
                            }
                        };
                        let origin = Origin::Remote {
                            device_id: connection.remote_id(),
                        };
                        handle_iroh_connection(state, connection, origin).await;
                    });
                }
            }
        }
    }
}

/// Resolve the listen address and bind it, or say why the listener is not open.
async fn open_remote_endpoint(
    state: &DaemonState,
    listen: &str,
) -> Result<(iroh::Endpoint, std::net::SocketAddr), crate::remote::RemoteListenerStatus> {
    use crate::remote::RemoteListenerStatus::{AddressRejected, BindFailed};
    let addr = crate::remote::resolve_listen_addr(listen)
        .map_err(|error| AddressRejected(error.to_string()))?;
    let endpoint = bind_remote_endpoint(state, addr)
        .await
        .map_err(|error| BindFailed(format!("{addr}: {error}")))?;
    let Some(bound_addr) = matching_bound_remote_addr(addr, endpoint.bound_sockets()) else {
        endpoint.close().await;
        return Err(BindFailed(format!("{addr}: no matching bound socket")));
    };
    Ok((endpoint, bound_addr))
}

fn matching_bound_remote_addr(
    requested: std::net::SocketAddr,
    bound: impl IntoIterator<Item = std::net::SocketAddr>,
) -> Option<std::net::SocketAddr> {
    bound.into_iter().find(|address| {
        address.ip() == requested.ip()
            && address.port() != 0
            && (requested.port() == 0 || address.port() == requested.port())
    })
}

async fn bind_remote_endpoint(
    state: &DaemonState,
    addr: std::net::SocketAddr,
) -> std::io::Result<iroh::Endpoint> {
    remote_endpoint_builder(state.remote.secret_key(), addr)?
        .bind()
        .await
        .map_err(std::io::Error::other)
}

fn remote_endpoint_builder(
    secret_key: iroh::SecretKey,
    addr: std::net::SocketAddr,
) -> std::io::Result<iroh::endpoint::Builder> {
    iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
        .secret_key(secret_key)
        .alpns(vec![crate::remote::IROH_ALPN.to_vec()])
        .clear_ip_transports()
        .bind_addr(addr)
        .map_err(std::io::Error::other)
}

async fn handle_iroh_connection(
    state: Arc<DaemonState>,
    connection: iroh::endpoint::Connection,
    origin: Origin,
) {
    loop {
        let (send, recv) = match connection.accept_bi().await {
            Ok(stream) => stream,
            Err(_) => return,
        };
        let stream = tokio::io::join(recv, send);
        let state = Arc::clone(&state);
        let origin = origin.clone();
        tokio::spawn(async move {
            handle_connection(state, stream, origin).await;
        });
    }
}

/// A paired device may type into terminals, so it gets the session RPCs. It
/// does not set up the host's automation: a rule, terminal link or AI key it
/// saved would outlive its revocation.
fn method_allowed_for_origin(origin: &Origin, method: &str) -> bool {
    use term_contracts::rpc::methods;
    if !matches!(origin, Origin::Remote { .. }) {
        return true;
    }
    !method.starts_with("remote.")
        && !matches!(
            method,
            methods::AUTOMATION_CREATE
                | methods::AUTOMATION_CREATE_PROTECTED
                | methods::AUTOMATION_UPDATE
                | methods::AUTOMATION_UPDATE_PROTECTED
                | methods::AUTOMATION_AI_SET
                | methods::AUTOMATION_AI_CLEAR
                | methods::TERMINAL_LINK
        )
}

// A blocked device first sends a control hello when adding a host. Read only
// a small frame to correlate the rejection, without checking any credentials.
async fn reject_blocked_hello<S: AsyncRead + AsyncWrite + Unpin>(mut stream: S) {
    let Ok(Frame::Request(request)) = read_frame_limited(&mut stream, 1024).await else {
        return;
    };
    if request.method != term_contracts::rpc::methods::HELLO || request.v != PROTOCOL_VERSION {
        return;
    }
    let response = RpcResponse::err(
        request.id,
        RpcError::new(ErrorCode::InvalidArgument, "pairing failed")
            .with_details(json!({ "temporarily_blocked": true })),
    );
    let _ = write_frame(&mut stream, &json!(response)).await;
}

/// One connection: hello within `hello_timeout`, then request/response +
/// event fan-out until the peer goes away or a violation closes us.
async fn handle_connection<S>(state: Arc<DaemonState>, stream: S, origin: Origin)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    if let Some(device_id) = origin.remote_device_id() {
        if state.remote.is_blocked(device_id, Instant::now()) {
            let _ = tokio::time::timeout(Duration::from_millis(250), reject_blocked_hello(stream))
                .await;
            return;
        }
    }
    let (mut read_half, mut write_half) = tokio::io::split(stream);

    // -- hello handshake (2 s) ---------------------------------------------
    let hello_timeout = state.config.hello_timeout();
    let first = match tokio::time::timeout(hello_timeout, read_frame(&mut read_half)).await {
        Err(_) => return,
        Ok(Err(_)) => return,
        Ok(Ok(frame)) => frame,
    };

    let Frame::Request(request) = first else {
        return; // first message must be a request
    };
    if request.method != term_contracts::rpc::methods::HELLO {
        let err = RpcResponse::err(
            request.id,
            RpcError::new(ErrorCode::InvalidArgument, "first message must be hello"),
        );
        let _ = write_frame(
            &mut write_half,
            &serde_json::to_value(&err).unwrap_or_default(),
        )
        .await;
        return;
    }
    if request.v != PROTOCOL_VERSION {
        let err = RpcResponse::err(
            request.id,
            RpcError::new(ErrorCode::ProtocolMismatch, "protocol version mismatch"),
        );
        let _ = write_frame(
            &mut write_half,
            &serde_json::to_value(&err).unwrap_or_default(),
        )
        .await;
        return; // no further methods on mismatch (spec §3)
    }
    let hello: HelloParams = match serde_json::from_value(request.params) {
        Ok(p) => p,
        Err(_) => return,
    };

    if hello.role == HelloRole::Pair {
        let Some(device_id) = origin.remote_device_id() else {
            let err = RpcResponse::err(
                request.id,
                RpcError::new(
                    ErrorCode::InvalidArgument,
                    "pair hello requires a remote origin",
                ),
            );
            let _ = write_frame(
                &mut write_half,
                &serde_json::to_value(&err).unwrap_or_default(),
            )
            .await;
            return;
        };
        let now = crate::remote::wall_now_ms();
        let pending = state.remote.pairing_expiry(now);
        match state.remote.pair_attempt_at(
            device_id,
            hello.pairing_code.as_deref().unwrap_or_default(),
            hello.device_name.as_deref().unwrap_or_default(),
            now,
        ) {
            Ok(crate::remote::PairAttempt::Paired(result)) => {
                state.notify_remote_changed();
                let response =
                    RpcResponse::ok(request.id, serde_json::to_value(result).unwrap_or_default());
                let _ = write_frame(
                    &mut write_half,
                    &serde_json::to_value(&response).unwrap_or_default(),
                )
                .await;
            }
            Ok(crate::remote::PairAttempt::Rejected { remaining_attempts }) => {
                if pending.is_some() && state.remote.pairing_expiry(now).is_none() {
                    state.notify_remote_changed();
                }
                let blocked = state.remote.record_auth_failure(device_id, Instant::now());
                let err = RpcResponse::err(
                    request.id,
                    RpcError::new(ErrorCode::InvalidArgument, "pairing failed").with_details(
                        json!({
                            "remaining_attempts": remaining_attempts,
                            "temporarily_blocked": blocked,
                        }),
                    ),
                );
                let _ = write_frame(
                    &mut write_half,
                    &serde_json::to_value(&err).unwrap_or_default(),
                )
                .await;
            }
            Err(_) => {
                let err = RpcResponse::err(
                    request.id,
                    RpcError::new(ErrorCode::DaemonUnavailable, "could not save paired device"),
                );
                let _ = write_frame(
                    &mut write_half,
                    &serde_json::to_value(&err).unwrap_or_default(),
                )
                .await;
            }
        }
        return;
    }

    let conn_id = ConnectionId::generate();
    let (role, linked_control) = match hello.role {
        HelloRole::Control => {
            let authenticated = match &origin {
                Origin::Local => {
                    let expected = state.paths.read_token();
                    !expected.is_empty() && constant_time_eq(&hello.token, &expected)
                }
                // Not counted as an auth failure: the transport already proved
                // this key, so an unpaired one guesses no secret here. The app
                // asks this before every pairing code it sends, and counting it
                // would block the right code after three typos.
                Origin::Remote { device_id } => state
                    .remote
                    .authenticate_at(device_id, crate::remote::wall_now_ms()),
            };
            if !authenticated {
                let err = RpcResponse::err(
                    request.id,
                    RpcError::new(ErrorCode::InvalidArgument, "authentication failed"),
                );
                let _ = write_frame(
                    &mut write_half,
                    &serde_json::to_value(&err).unwrap_or_default(),
                )
                .await;
                return;
            }
            (ConnRole::Control, None)
        }
        HelloRole::Data => {
            let Some(control) = state.data_tokens.redeem(&hello.token) else {
                if let Some(device_id) = origin.remote_device_id() {
                    state.remote.record_auth_failure(device_id, Instant::now());
                }
                let err = RpcResponse::err(
                    request.id,
                    RpcError::new(ErrorCode::InvalidArgument, "data token invalid or expired"),
                );
                let _ = write_frame(
                    &mut write_half,
                    &serde_json::to_value(&err).unwrap_or_default(),
                )
                .await;
                return;
            };
            (ConnRole::Data, Some(control))
        }
        HelloRole::Pair => unreachable!("pair hello returned before connection registration"),
    };

    // Outbound FIFO bound (defaults.json `limits.control_queue_entries`):
    // a control peer that stops draining gets this connection closed by the
    // overflow path in `ConnHandle::send` instead of growing daemon memory
    // unbounded. A data connection shares the entry bound but not the close:
    // its budget is byte-based (02-runner §2, per-view flow credit), so the
    // session pumps reserve a slot and back off on a full queue
    // (`ConnHandle::reserve_frame`) — a replay burst never drops the link.
    let queue_entries = state.config.defaults.limits.control_queue_entries.max(1) as usize;
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(queue_entries);
    let handle = Arc::new(ConnHandle {
        conn_id: conn_id.clone(),
        role,
        origin: origin.clone(),
        linked_control: linked_control.clone(),
        tx,
        coalesced: std::sync::Mutex::new(CoalescedOut::default()),
        closed: std::sync::atomic::AtomicBool::new(false),
        close_wake: tokio::sync::Notify::new(),
    });
    state.register_connection(Arc::clone(&handle));

    // Closing this connection from outside the writer (control queue
    // overflow in `ConnHandle::send`, or control teardown closing its data
    // link) wakes this future. Every socket write from here on is raced
    // against it (`write_raced`) as well as the select below, so teardown
    // never waits on a peer that stopped reading. Pinned once, before the
    // first write: a wake that races a winning arm or a write is not lost.
    let closed_wait = handle.close_wake.notified();
    tokio::pin!(closed_wait);

    // hello result (control only carries the fresh data token).
    match role {
        ConnRole::Control => {
            let data_token = state.data_tokens.issue(conn_id.clone());
            let caps = state.caps.lock().unwrap_or_else(|p| p.into_inner()).clone();
            let result = HelloResult {
                daemon_id: state.daemon_id.clone(),
                protocol: PROTOCOL_VERSION,
                connection_id: conn_id.clone(),
                data_token,
                capabilities: caps,
                daemon_version: build_version(),
            };
            let response = RpcResponse::ok(
                request.id,
                serde_json::to_value(&result).unwrap_or_default(),
            );
            let value = serde_json::to_value(&response).unwrap_or_default();
            if !write_value_raced(&mut write_half, &value, closed_wait.as_mut()).await {
                state.remove_connection(&conn_id);
                return;
            }
        }
        ConnRole::Data => {
            // Spec §3: no formal hello result shape for data; ack the link.
            let response = RpcResponse::ok(
                request.id,
                serde_json::json!({ "connection_id": conn_id, "role": "data" }),
            );
            let value = serde_json::to_value(&response).unwrap_or_default();
            if !write_value_raced(&mut write_half, &value, closed_wait.as_mut()).await {
                state.remove_connection(&conn_id);
                return;
            }
        }
    }

    // -- request/event loop ---------------------------------------------------
    let state_for_loop = Arc::clone(&state);
    let conn_for_loop = conn_id.clone();
    let role_for_loop = role;
    let linked_for_loop = linked_control.clone();
    let mut violations: u32 = 0;

    // Bound completion tasks even for a peer flooding many sessions. A
    // single session also allows only one outstanding resize. Inputs get
    // their OWN budget: they count against the input cap, not the resize
    // budget — otherwise a connection with many stalled-input panes (each
    // waiting up to 750 ms) starves every legitimate resize into Busy. Both
    // caps default to 64 and are test-lowered via `limits.max_pending_*`.
    let max_pending_resizes = state.config.max_pending_resizes.max(1);
    let max_pending_inputs = state.config.max_pending_inputs.max(1);
    let pending_resizes = Arc::new(AtomicUsize::new(0));
    let pending_inputs = Arc::new(AtomicUsize::new(0));
    let mut completions = tokio::task::JoinSet::<serde_json::Value>::new();
    'connection: loop {
        // read_exact is not cancellation-safe. Keep the same future alive
        // when an event or resize completion wins the select mid-frame.
        let incoming = read_frame(&mut read_half);
        tokio::pin!(incoming);
        loop {
            tokio::select! {
                completed = completions.join_next(), if !completions.is_empty() => {
                    match completed {
                        Some(Ok(value)) => {
                            let closed = closed_wait.as_mut();
                            if !write_value_raced(&mut write_half, &value, closed).await {
                                break 'connection;
                            }
                        }
                        // A panic cannot leave a caller waiting indefinitely.
                        _ => break 'connection,
                    }
                }
                outbound = rx.recv() => {
                    // Every write races the close wake (`write_raced`): an arm
                    // body is not raced against `closed_wait` below.
                    match outbound {
                        Some(bytes) if bytes.is_empty() => {
                            // Wake sentinel: drain any backlog first, then
                            // flush latest-only snapshot events.
                            while let Ok(bytes) = rx.try_recv() {
                                if bytes.is_empty() {
                                    continue;
                                }
                                let closed = closed_wait.as_mut();
                                if !write_raced(&mut write_half, &bytes, closed).await {
                                    break 'connection;
                                }
                            }
                            for bytes in handle.take_coalesced() {
                                let closed = closed_wait.as_mut();
                                if !write_raced(&mut write_half, &bytes, closed).await {
                                    break 'connection;
                                }
                            }
                        }
                        Some(bytes) => {
                            let closed = closed_wait.as_mut();
                            if !write_raced(&mut write_half, &bytes, closed).await {
                                break 'connection;
                            }
                        }
                        None => break 'connection,
                    }
                }
                _ = &mut closed_wait => {
                    // Closed from outside the writer (control queue overflow,
                    // or control teardown closing this data link): stop
                    // serving it (slow-reader semantics — only this
                    // connection goes away, spec §3).
                    break 'connection;
                }
                frame = &mut incoming => {
                    let frame = match frame {
                        Ok(f) => f,
                        Err(e) => {
                            // Violation: close this connection only; the daemon
                            // survives (spec §3).
                            // 프레임 경계 어긋남의 사후 진단: 헤더가 65536을 초과하면
                            // 바이트 정렬이 깨진 것이므로 경고 레벨로 승격한다.
                            if matches!(
                                &e,
                                term_contracts::rpc::FrameError::TooLarge(n, _)
                                    if *n > 0x0010_0000 // 1 MiB — 어떤 정상 프레임도 이렇게 크지 않다
                            ) {
                                tracing::warn!(
                                    conn = %conn_for_loop,
                                    role = ?role_for_loop,
                                    error = %e,
                                    "ipc frame boundary corruption (suspicious header); closing connection"
                                );
                            } else {
                                tracing::debug!(conn = %conn_for_loop, error = %e, "ipc frame violation; closing connection");
                            }
                            break 'connection;
                        }
                    };
                    let Frame::Request(req) = frame else {
                        // Clients do not send events/responses.
                        violations += 1;
                        if violations >= 2 {
                            break 'connection;
                        }
                        continue 'connection;
                    };
                    if !method_allowed_for_origin(&origin, &req.method) {
                        let error = RpcResponse::err(
                            req.id,
                            RpcError::new(
                                ErrorCode::InvalidArgument,
                                "this RPC needs a local connection (not available to a paired device)",
                            ),
                        );
                        let value = serde_json::to_value(error).unwrap_or_default();
                        let closed = closed_wait.as_mut();
                        if !write_value_raced(&mut write_half, &value, closed).await {
                            break 'connection;
                        }
                        continue 'connection;
                    }
                    if role_for_loop == ConnRole::Control {
                        // Per-kind budgets, checked in wire order before the
                        // deferred work is even created.
                        let over_limit = match req.method.as_str() {
                            term_contracts::rpc::methods::SESSION_RESIZE => {
                                pending_resizes.load(Ordering::Acquire) >= max_pending_resizes
                            }
                            term_contracts::rpc::methods::SESSION_INPUT
                            | term_contracts::rpc::methods::SUMMARY_DRAFT_SEND => {
                                pending_inputs.load(Ordering::Acquire) >= max_pending_inputs
                            }
                            _ => false,
                        };
                        if over_limit {
                            let error = RpcResponse::err(req.id, RpcError::new(
                                ErrorCode::Busy, "too many pending session requests",
                            )
                            // 거절은 dispatch **전**에 내렸다 — 입력은 세션에
                            // 닿지 않았으므로 클라이언트는 이 간격 뒤 안전하게
                            // 다시 보낼 수 있다(완료들은 최대 750 ms 안에 빠진다).
                            .with_details(json!({
                                "reason_code": dispatch::REASON_PENDING_BUDGET,
                                "retry_after_ms": 250,
                            })));
                            let value = serde_json::to_value(error).unwrap_or_default();
                            let closed = closed_wait.as_mut();
                            if !write_value_raced(&mut write_half, &value, closed).await {
                                break 'connection;
                            }
                            continue 'connection;
                        }
                    }
                    // Who sent this input — a person at this computer or a paired device — is
                    // counted per minute before the input goes on.
                    if role_for_loop == ConnRole::Control
                        && req.method == term_contracts::rpc::methods::SESSION_INPUT
                    {
                        input_ledger::note(&state_for_loop, &req.params, &origin);
                    }
                    let started = std::time::Instant::now();
                    // 인라인 처리 동안에도 보낼 프레임은 큐에서 꺼내 둔다 — 그러지 않으면
                    // 느린 요청 하나(잠금·디스크 대기) 사이에 쌓인 이벤트가 컨트롤 큐
                    // 상한을 넘겨, 느린 독자가 아닌 연결이 닫히고 모든 pane이 떨어졌다.
                    // 순서는 그대로다: 꺼낸 프레임은 이 요청의 응답 뒤에 쓴다.
                    let mut held_out = HeldOutbound::default();
                    let outcome = {
                        let route = dispatch::route(
                            Arc::clone(&state_for_loop),
                            &conn_for_loop,
                            role_for_loop,
                            linked_for_loop.clone(),
                            &req,
                            &mut violations,
                        );
                        tokio::pin!(route);
                        loop {
                            tokio::select! {
                                biased;
                                outcome = &mut route => break outcome,
                                outbound = rx.recv(), if held_out.has_room() => match outbound {
                                    Some(bytes) => held_out.push(bytes),
                                    None => break 'connection,
                                },
                                _ = &mut closed_wait => break 'connection,
                            }
                        }
                    };
                    // 인라인 처리 동안 이 연결의 다음 요청은 모두 기다린다 — 범인을 남긴다.
                    let held = started.elapsed();
                    if held >= Duration::from_secs(1) {
                        tracing::warn!(method = %req.method, held_ms = held.as_millis() as u64,
                            "rpc held the connection's request loop");
                    }
                    match outcome {
                        dispatch::Outcome::Reply(value) => {
                            let closed = closed_wait.as_mut();
                            if !write_value_raced(&mut write_half, &value, closed).await {
                                break 'connection;
                            }
                        }
                        dispatch::Outcome::Deferred(completion) => {
                            // Count deferred inputs/resizes against their own
                            // budgets for as long as they run, so the gates
                            // above see live pressure, not total spawn count.
                            match req.method.as_str() {
                                term_contracts::rpc::methods::SESSION_INPUT
                                | term_contracts::rpc::methods::SUMMARY_DRAFT_SEND => {
                                    pending_inputs.fetch_add(1, Ordering::AcqRel);
                                    let counter = Arc::clone(&pending_inputs);
                                    completions.spawn(async move {
                                        let value = completion.await;
                                        counter.fetch_sub(1, Ordering::AcqRel);
                                        value
                                    });
                                }
                                term_contracts::rpc::methods::SESSION_RESIZE => {
                                    pending_resizes.fetch_add(1, Ordering::AcqRel);
                                    let counter = Arc::clone(&pending_resizes);
                                    completions.spawn(async move {
                                        let value = completion.await;
                                        counter.fetch_sub(1, Ordering::AcqRel);
                                        value
                                    });
                                }
                                _ => {
                                    completions.spawn(completion);
                                }
                            }
                        }
                        dispatch::Outcome::None => {
                            // session.ack: no response on success (spec §4).
                        }
                        dispatch::Outcome::Close(Some(value)) => {
                            let closed = closed_wait.as_mut();
                            let _ = write_value_raced(&mut write_half, &value, closed).await;
                            break 'connection;
                        }
                        dispatch::Outcome::Close(None) => break 'connection,
                    }
                    for bytes in held_out.frames {
                        let closed = closed_wait.as_mut();
                        if !write_raced(&mut write_half, &bytes, closed).await {
                            break 'connection;
                        }
                    }
                    if held_out.wake {
                        for bytes in handle.take_coalesced() {
                            let closed = closed_wait.as_mut();
                            if !write_raced(&mut write_half, &bytes, closed).await {
                                break 'connection;
                            }
                        }
                    }
                    continue 'connection;
                }
            }
        }
    }
    // Cancels waits and releases per-session guards on disconnect.
    completions.shutdown().await;

    // Connection teardown: detach views owned by this control connection
    // (slow-reader semantics: only the connection goes away, spec §4).
    handle.closed.store(true, Ordering::Release);
    state.remove_connection(&conn_id);
    if role == ConnRole::Control {
        dispatch::detach_all_views_of(&state, &conn_id);
        // Its data link now serves nothing; closing it wakes that writer
        // even when blocked on a peer that stopped reading (data queues
        // back off instead of overflow-closing).
        state.close_linked_data(&conn_id);
    }
    if role == ConnRole::Data {
        // 데이터 연결이 죽었다(컨트롤 연결은 살아 있을 수 있다). 그
        // 컨트롤의 뷰는 프레임을 받을 길이 영원히 사라졌다 — 놔두면 펌프가
        // 매 패스 조용히 건너뛰기만 하고 클라이언트의 "기록 재생 중…"
        // 갇힘이 된다. 뷰를 떼고 다시 붙으라고 알린다. 컨트롤 연결이
        // 먼저 죽은 경우 detach_all_views_of가 이미 정리했으므로 여기서
        // 건드릴 것이 없다.
        if let Some(control) = linked_control.as_ref() {
            crate::sessions::shed_views_of_control(&state, control);
        }
    }
    tracing::debug!(conn = %conn_id, role = ?role, "ipc connection closed");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn held_outbound_keeps_order_and_remembers_the_wake() {
        let mut held = HeldOutbound::default();
        held.push(b"one".to_vec());
        held.push(Vec::new());
        held.push(b"two".to_vec());
        assert_eq!(held.frames, vec![b"one".to_vec(), b"two".to_vec()]);
        assert!(held.wake && held.has_room());
        held.frames.resize(HeldOutbound::CAP, Vec::new());
        assert!(!held.has_room());
    }

    #[tokio::test]
    async fn oversized_response_fails_its_call_not_the_connection() {
        let huge =
            serde_json::json!({"v":1,"id":"r1","result":{"blob":"x".repeat(MAX_FRAME_BYTES)}});
        let mut out = Vec::new();
        let closed = tokio::sync::Notify::new();
        let wait = closed.notified();
        tokio::pin!(wait);
        assert!(write_value_raced(&mut out, &huge, wait.as_mut()).await);
        let mut cursor = tokio::io::BufReader::new(std::io::Cursor::new(out));
        let Frame::Response(resp) = read_frame(&mut cursor).await.expect("decode") else {
            panic!("expected a response frame");
        };
        assert_eq!(resp.id, "r1");
        assert_eq!(
            resp.error.expect("error answer").code,
            ErrorCode::InvalidState
        );
        // An oversized event has no call to fail: it still closes.
        let event = serde_json::json!({"v":1,"event":"x","payload":"x".repeat(MAX_FRAME_BYTES)});
        assert!(oversized_response_error(&event).is_none());
    }

    #[tokio::test]
    async fn frame_roundtrip_over_async_cursor() {
        let value = serde_json::json!({"v":1,"id":"x","method":"hello","params":{}});
        let bytes = encode_frame(&value).expect("encode");
        let mut cursor = tokio::io::BufReader::new(std::io::Cursor::new(bytes));
        let frame = read_frame(&mut cursor).await.expect("decode");
        assert!(matches!(frame, Frame::Request(_)));
    }

    #[tokio::test]
    async fn oversize_header_is_rejected() {
        let mut poison: Vec<u8> = 70_000u32.to_le_bytes().to_vec();
        poison.extend_from_slice(&[0u8; 8]);
        let mut cursor = tokio::io::BufReader::new(std::io::Cursor::new(poison));
        let err = read_frame(&mut cursor).await.expect_err("must reject");
        assert!(matches!(err, FrameError::TooLarge(_, _)));
    }

    /// A write blocked on a peer that stopped reading still ends once the
    /// connection is closed from outside the writer: the close wake is
    /// raced against the socket write instead of waiting behind it.
    #[tokio::test]
    async fn blocked_write_observes_the_close_wake() {
        // An 8-byte pipe nobody reads: a 64-byte frame can never finish.
        let (mut stalled, _peer) = tokio::io::duplex(8);
        let wake = tokio::sync::Notify::new();
        let closed = wake.notified();
        tokio::pin!(closed);
        wake.notify_one();
        let frame = vec![0u8; 64];
        let write = write_raced(&mut stalled, &frame, closed.as_mut());
        let written = tokio::time::timeout(Duration::from_secs(5), write)
            .await
            .expect("the close wake must end a blocked write");
        assert!(!written);
    }

    /// A peer that reads nothing is dropped after [`PEER_STALL`]; one that
    /// keeps reading, however slowly, is not.
    #[tokio::test(start_paused = true)]
    async fn a_peer_that_stops_reading_is_dropped_but_a_slow_one_is_not() {
        let wake = tokio::sync::Notify::new();
        let frame = vec![7u8; 64];

        let (mut ours, _peer) = tokio::io::duplex(8);
        let closed = wake.notified();
        tokio::pin!(closed);
        let began = tokio::time::Instant::now();
        assert!(!write_raced(&mut ours, &frame, closed.as_mut()).await);
        assert_eq!(began.elapsed().as_secs(), PEER_STALL.as_secs());

        let (mut ours, mut peer) = tokio::io::duplex(8);
        let reader = tokio::spawn(async move {
            let mut got = vec![0u8; 64];
            for chunk in got.chunks_mut(8) {
                tokio::time::sleep(PEER_STALL / 2).await;
                peer.read_exact(chunk).await.expect("slow read");
            }
            got
        });
        assert!(write_raced(&mut ours, &frame, closed.as_mut()).await);
        assert_eq!(reader.await.expect("reader"), frame);
    }

    /// With a reading peer and no close, the raced write completes.
    #[tokio::test]
    async fn raced_write_completes_for_a_reading_peer() {
        let (mut ours, mut peer) = tokio::io::duplex(1024);
        let wake = tokio::sync::Notify::new();
        let closed = wake.notified();
        tokio::pin!(closed);
        assert!(write_raced(&mut ours, b"frame", closed.as_mut()).await);
        let mut got = [0u8; 5];
        peer.read_exact(&mut got)
            .await
            .expect("peer reads the frame");
        assert_eq!(&got, b"frame");
    }

    #[test]
    fn remote_management_methods_require_a_local_origin() {
        use term_contracts::rpc::methods;
        let remote = Origin::Remote {
            device_id: iroh::SecretKey::generate().public(),
        };
        assert!(method_allowed_for_origin(&Origin::Local, "remote.status"));
        assert!(method_allowed_for_origin(&Origin::Local, "system.snapshot"));
        assert!(!method_allowed_for_origin(&remote, "remote.status"));
        assert!(!method_allowed_for_origin(&remote, "remote.revoke"));
        assert!(method_allowed_for_origin(&remote, "system.snapshot"));
        // What a paired device saved here would outlive its revocation.
        for method in [
            methods::AUTOMATION_CREATE,
            methods::AUTOMATION_CREATE_PROTECTED,
            methods::AUTOMATION_UPDATE,
            methods::AUTOMATION_UPDATE_PROTECTED,
            methods::AUTOMATION_AI_SET,
            methods::AUTOMATION_AI_CLEAR,
            methods::TERMINAL_LINK,
        ] {
            assert!(
                method_allowed_for_origin(&Origin::Local, method),
                "{method}"
            );
            assert!(!method_allowed_for_origin(&remote, method), "{method}");
        }
        assert!(method_allowed_for_origin(&remote, "automation.list"));
    }

    #[tokio::test]
    async fn aborted_remote_listener_does_not_remain_open() {
        let dir = tempfile::tempdir().unwrap();
        let state = crate::Daemon::start(dir.path().into(), tokio::runtime::Handle::current())
            .unwrap()
            .state;
        state
            .remote
            .set_enabled(true, Some("127.0.0.1:0".to_owned()))
            .unwrap();
        let task = tokio::spawn(serve_remote(Arc::clone(&state)));
        tokio::time::timeout(Duration::from_secs(5), async {
            while !matches!(
                state.remote.listener_status(),
                crate::remote::RemoteListenerStatus::Open(_)
            ) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("remote listener opened");
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert_eq!(
            state.remote.listener_status(),
            crate::remote::RemoteListenerStatus::Stopped
        );
    }

    /// After a reboot the daemon can start before the listen address is usable.
    #[tokio::test]
    async fn remote_listener_opens_once_its_address_becomes_usable() {
        use crate::remote::RemoteListenerStatus::{BindFailed, Open};
        let dir = tempfile::tempdir().unwrap();
        let state = crate::Daemon::start(dir.path().into(), tokio::runtime::Handle::current())
            .unwrap()
            .state;
        let holder = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = holder.local_addr().unwrap();
        state
            .remote
            .set_enabled(true, Some(addr.to_string()))
            .unwrap();
        let task = tokio::spawn(serve_remote(Arc::clone(&state)));
        let wait_for = |expected: fn(&crate::remote::RemoteListenerStatus) -> bool| {
            let state = Arc::clone(&state);
            tokio::time::timeout(REMOTE_LISTEN_RETRY * 3, async move {
                while !expected(&state.remote.listener_status()) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
        };
        wait_for(|status| matches!(status, BindFailed(_)))
            .await
            .expect("the taken port is reported");
        drop(holder);
        wait_for(|status| matches!(status, Open(_)))
            .await
            .expect("the listener opens without a settings change");
        task.abort();
    }

    #[tokio::test]
    async fn direct_only_remote_endpoint_binds_loopback() {
        let key = iroh::SecretKey::generate();
        let addr = "127.0.0.1:0".parse().expect("loopback address");
        let endpoint = remote_endpoint_builder(key.clone(), addr)
            .expect("builder")
            .bind()
            .await
            .expect("bind with configured crypto provider");
        assert_eq!(endpoint.id(), key.public());
        let bound = matching_bound_remote_addr(addr, endpoint.bound_sockets())
            .expect("allocated loopback address");
        assert_eq!(bound.ip(), addr.ip());
        assert_ne!(bound.port(), 0);
        endpoint.close().await;
    }

    #[test]
    fn remote_bound_address_requires_matching_ip_and_allocated_port() {
        let ephemeral = "127.0.0.1:0".parse().unwrap();
        let wrong_ip = "127.0.0.2:47391".parse().unwrap();
        let not_allocated = "127.0.0.1:0".parse().unwrap();
        let allocated = "127.0.0.1:47391".parse().unwrap();
        assert_eq!(
            matching_bound_remote_addr(ephemeral, [wrong_ip, not_allocated]),
            None
        );
        assert_eq!(
            matching_bound_remote_addr(ephemeral, [wrong_ip, allocated]),
            Some(allocated)
        );
        let fixed = "127.0.0.1:47392".parse().unwrap();
        assert_eq!(matching_bound_remote_addr(fixed, [allocated]), None);
        assert_eq!(matching_bound_remote_addr(fixed, [fixed]), Some(fixed));
    }
}
