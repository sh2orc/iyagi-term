//! Bridge session state: the control/data connection pair, the revision
//! cache, and the channel fan-out toward the frontend.
//!
//! Lifecycle (`02-runner.md` §1): resolve data dir → spawn daemon if its
//! runtime files are missing → poll endpoint/token (20 ms initially, then 100 ms, ≤ 10 s) →
//! connect + hello (control) → `bridge_open_data` consumes the single-use
//! `data_token` (TTL 5 s, `01-contracts.md` §3).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::ipc::Channel;
use tokio::sync::{mpsc, Mutex as AsyncMutex};

use term_contracts::error::ErrorCode;
use term_contracts::ids::SessionId;
use term_contracts::rpc::{Frame, HelloResult, HelloRole, RpcEventKind};

use super::connection::{BridgeError, Connection, IrohTransport, OsTransport, Transport};
use super::daemon_manager::{self, DaemonSpawner, OsDaemonSpawner, READY_POLL, READY_TIMEOUT};
use base64::Engine as _;

/// Frontend channel for control-connection events (`{event, payload}`).
pub type EventChannel = Channel<Value>;
type EventChannels = std::sync::Mutex<Vec<EventChannel>>;
/// session_id → view_id → output channel (data connection routing).
///
/// Keyed by view on purpose: a re-attach of the same view REPLACES its
/// channel instead of appending. Dropping the superseded Rust `Channel`
/// is what makes Tauri eval `{end:true}` in the webview, which unregisters
/// the matching JS callback — without that, every re-attach pinned one more
/// channel on both heaps and every output record was serialized once per
/// stale channel (the "grows forever while running" leak).
struct SessionChannel {
    channel: EventChannel,
    guarded: bool,
}

impl std::ops::Deref for SessionChannel {
    type Target = EventChannel;

    fn deref(&self) -> &Self::Target {
        &self.channel
    }
}

type SessionChannels = std::sync::Mutex<HashMap<String, HashMap<String, Arc<SessionChannel>>>>;

/// Grace before an exited session's channels are dropped bridge-side. The
/// data socket may still carry the tail of its output when the control
/// socket delivers `session.exited` (two sockets, no cross ordering); the
/// daemon drains output for at most `exit_drain` (2 s), so 10 s is ample.
/// The frontend normally unsubscribes explicitly when the pane goes away —
/// this is the backstop for panes left open on an exited session.
const EXITED_SESSION_GRACE: Duration = Duration::from_secs(10);

/// Failed connect attempts (runtime files present, nobody answering) before
/// the first stale-endpoint respawn, and between later ones. A retiring
/// daemon (`daemon.shutdown` on restart) closes its listener first but keeps
/// the singleton lock while it drains — seconds, not polls — so a respawn
/// inside that window exits at once as a redundant instance. Retrying at
/// this pace until the deadline lets the spawn that comes after the old
/// daemon is gone take over (singleton-safe, 02 §1-2).
const RESPAWN_FIRST_AFTER_FAILURES: usize = 5;
const RESPAWN_EVERY_FAILURES: usize = 10;

/// Daemon data root as resolved at `connect`, shared between `BridgeInner`
/// (writer) and [`BridgeState::effective_data_dir`] (reader). Lives outside
/// the async mutex like `revision`: a Settings read of the Z.ai key must not
/// queue behind a connect that is still waiting for the daemon to come up.
pub type ResolvedDataDir = Arc<std::sync::Mutex<Option<PathBuf>>>;

/// Managed Tauri state. `revision` sits outside the async mutex so
/// `bridge_revision` never contends with connection work.
pub struct BridgeState {
    pub revision: Arc<AtomicU64>,
    /// `None` until the first `connect` resolved a dir
    /// (see [`BridgeState::effective_data_dir`]).
    data_dir: ResolvedDataDir,
    /// Local bridge remains directly reachable for existing native tests.
    pub inner: Arc<AsyncMutex<BridgeInner>>,
    remotes: AsyncMutex<HashMap<String, Arc<AsyncMutex<BridgeInner>>>>,
    remote_endpoint: AsyncMutex<Option<iroh::Endpoint>>,
    /// Serialize host-list changes, including the network round trip in add.
    pub(crate) hosts_file: AsyncMutex<()>,
}

impl BridgeState {
    pub fn new() -> Self {
        Self::with_io(
            Arc::new(OsTransport),
            Arc::new(OsDaemonSpawner),
            Arc::new(daemon_manager::locate_daemon_binary),
        )
    }

    pub fn with_io(
        transport: Arc<dyn Transport>,
        spawner: Arc<dyn DaemonSpawner>,
        locate: Arc<dyn Fn() -> Option<PathBuf> + Send + Sync>,
    ) -> Self {
        let revision = Arc::new(AtomicU64::new(0));
        let inner = BridgeInner::new(
            transport,
            spawner,
            locate,
            Arc::new(EventChannels::default()),
            Arc::new(SessionChannels::default()),
            Arc::clone(&revision),
        );
        let data_dir = inner.resolved_data_dir();
        Self {
            revision,
            data_dir,
            inner: Arc::new(AsyncMutex::new(inner)),
            remotes: AsyncMutex::new(HashMap::new()),
            remote_endpoint: AsyncMutex::new(None),
            hosts_file: AsyncMutex::new(()),
        }
    }

    pub async fn host(
        &self,
        host_id: Option<&str>,
    ) -> Result<Arc<AsyncMutex<BridgeInner>>, BridgeError> {
        let host_id = host_id.unwrap_or("local");
        if host_id == "local" {
            return Ok(Arc::clone(&self.inner));
        }
        if host_id.parse::<iroh::EndpointId>().is_err() {
            return Err(BridgeError::invalid_argument(
                "host_id must be an iroh EndpointId",
            ));
        }
        self.remotes
            .lock()
            .await
            .get(host_id)
            .cloned()
            .ok_or_else(|| BridgeError::daemon_unavailable("remote host is not registered"))
    }

    pub async fn remote_transport(
        &self,
        host_id: &str,
        direct_addr: std::net::SocketAddr,
    ) -> Result<Arc<IrohTransport>, BridgeError> {
        let host_id = host_id
            .parse::<iroh::EndpointId>()
            .map_err(|_| BridgeError::invalid_argument("host_id must be an iroh EndpointId"))?;
        let mut slot = self.remote_endpoint.lock().await;
        if slot.is_none() {
            let data_dir = self.effective_data_dir()?;
            let store = term_secrets::LocalSecretStore::iroh_endpoint(&data_dir);
            let secret = match store.read().map_err(BridgeError::invalid_argument)? {
                Some(encoded) => {
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(encoded)
                        .map_err(|_| BridgeError::invalid_argument("credential_store_error"))?;
                    let bytes: [u8; 32] = bytes
                        .try_into()
                        .map_err(|_| BridgeError::invalid_argument("credential_store_error"))?;
                    iroh::SecretKey::from_bytes(&bytes)
                }
                None => {
                    let secret = iroh::SecretKey::generate();
                    let encoded =
                        base64::engine::general_purpose::STANDARD.encode(secret.to_bytes());
                    store
                        .write(&encoded)
                        .map_err(BridgeError::invalid_argument)?;
                    secret
                }
            };
            // Its idle timeout (`DEVICE_IDLE_TIMEOUT`) is how soon a crashed host is noticed.
            let endpoint = term_client::transport::bind_device_endpoint(secret).await?;
            *slot = Some(endpoint);
        }
        Ok(Arc::new(IrohTransport::from_shared_endpoint(
            slot.as_ref().expect("remote endpoint initialized").clone(),
            host_id,
            direct_addr,
        )))
    }

    pub async fn insert_remote(
        &self,
        host_id: String,
        transport: Arc<IrohTransport>,
    ) -> Result<(), BridgeError> {
        if host_id.parse::<iroh::EndpointId>().is_err() || host_id == "local" {
            return Err(BridgeError::invalid_argument(
                "host_id must be a remote EndpointId",
            ));
        }
        let mut remotes = self.remotes.lock().await;
        if let Some(existing) = remotes.remove(&host_id) {
            existing.lock().await.shutdown();
        }
        remotes.insert(
            host_id.clone(),
            Arc::new(AsyncMutex::new(BridgeInner::remote(
                host_id,
                transport,
                Arc::new(AtomicU64::new(0)),
            ))),
        );
        Ok(())
    }

    pub async fn remove_remote(&self, host_id: &str) -> bool {
        let removed = self.remotes.lock().await.remove(host_id);
        if let Some(inner) = &removed {
            inner.lock().await.shutdown();
        }
        removed.is_some()
    }

    /// The daemon's data root: the dir the bridge resolved at `connect` (the
    /// `--data-dir` the daemon was spawned with, or the override the
    /// frontend passed), falling back to the platform default before any
    /// connect. `<data_dir>/secrets` (the Z.ai key, which the daemon reads
    /// back for `claude_provider` routing) and `<data_dir>/data` (daemon-
    /// written caches) both hang off it, so commands touching either resolve
    /// through here instead of calling `default_data_dir` themselves.
    /// Never waits on `inner`.
    pub fn effective_data_dir(&self) -> Result<PathBuf, BridgeError> {
        let resolved = self
            .data_dir
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        match resolved {
            Some(dir) => Ok(dir),
            None => daemon_manager::default_data_dir(),
        }
    }
}

impl Default for BridgeState {
    fn default() -> Self {
        Self::new()
    }
}

/// Single-use data token minted by the control hello (`01-contracts.md` §3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DataToken {
    Minted(String),
    Consumed,
}

impl DataToken {
    /// Consume the token exactly once; `None` afterwards forever.
    pub fn take(&mut self) -> Option<String> {
        match std::mem::replace(self, DataToken::Consumed) {
            DataToken::Minted(token) => Some(token),
            DataToken::Consumed => None,
        }
    }

    fn mint(token: String) -> Self {
        DataToken::Minted(token)
    }
}

pub struct BridgeInner {
    host_id: String,
    remote: bool,
    transport: Arc<dyn Transport>,
    /// A remote host's `transport`, kept to drop its cached QUIC connection.
    iroh: Option<Arc<IrohTransport>>,
    spawner: Arc<dyn DaemonSpawner>,
    locate: Arc<dyn Fn() -> Option<PathBuf> + Send + Sync>,
    ready_timeout: Duration,
    control: Option<Arc<Connection>>,
    data: Option<Arc<Connection>>,
    token: DataToken,
    hello: Option<HelloResult>,
    data_dir: PathBuf,
    /// Mirror of `data_dir` published for [`BridgeState::effective_data_dir`].
    resolved_data_dir: ResolvedDataDir,
    event_channels: Arc<EventChannels>,
    session_channels: Arc<SessionChannels>,
    revision: Arc<AtomicU64>,
    /// Build/version handshake: the connected daemon's build id differs from
    /// this app's (or is empty — an OLD daemon that predates the field).
    /// Recorded at connect and surfaced to the UI via `connection_status`;
    /// it never blocks the connection.
    daemon_outdated: bool,
    /// daemon_id of the current control connection. A change means a new
    /// daemon took over, which resets the snapshot revision baseline the UI
    /// tracks (OOM postmortem 2026-09-15 defect #2: the new daemon restarts
    /// revisions at 1, and the bridge's `fetch_max` cache would otherwise
    /// keep the retired daemon's higher baseline).
    last_daemon_id: Option<String>,
}

impl BridgeInner {
    fn new(
        transport: Arc<dyn Transport>,
        spawner: Arc<dyn DaemonSpawner>,
        locate: Arc<dyn Fn() -> Option<PathBuf> + Send + Sync>,
        event_channels: Arc<EventChannels>,
        session_channels: Arc<SessionChannels>,
        revision: Arc<AtomicU64>,
    ) -> Self {
        Self {
            host_id: "local".into(),
            remote: false,
            transport,
            iroh: None,
            spawner,
            locate,
            ready_timeout: READY_TIMEOUT,
            control: None,
            data: None,
            token: DataToken::Consumed,
            hello: None,
            data_dir: PathBuf::new(),
            resolved_data_dir: Arc::new(std::sync::Mutex::new(None)),
            event_channels,
            session_channels,
            revision,
            daemon_outdated: false,
            last_daemon_id: None,
        }
    }

    fn remote(host_id: String, transport: Arc<IrohTransport>, revision: Arc<AtomicU64>) -> Self {
        let mut inner = Self::new(
            transport.clone(),
            Arc::new(OsDaemonSpawner),
            Arc::new(|| None),
            Arc::new(EventChannels::default()),
            Arc::new(SessionChannels::default()),
            revision,
        );
        inner.host_id = host_id;
        inner.remote = true;
        inner.iroh = Some(transport);
        inner
    }

    /// Test-only: shrink the spawn/ready budget.
    #[cfg(test)]
    fn with_ready_timeout(mut self, timeout: Duration) -> Self {
        self.ready_timeout = timeout;
        self
    }

    /// Handle to the resolved-data-dir slot `BridgeState` reads without the
    /// async mutex.
    fn resolved_data_dir(&self) -> ResolvedDataDir {
        Arc::clone(&self.resolved_data_dir)
    }

    pub fn control(&self) -> Option<Arc<Connection>> {
        self.control.clone()
    }

    pub fn data(&self) -> Option<Arc<Connection>> {
        self.data.clone()
    }

    pub fn connection_status(&self) -> (bool, bool) {
        let control_alive = self
            .control
            .as_ref()
            .is_some_and(|connection| !connection.is_closed());
        let data_alive = self
            .data
            .as_ref()
            .is_some_and(|connection| !connection.is_closed());
        (control_alive, data_alive)
    }

    /// Whether the connected daemon's build id differs from this app's
    /// (`true` also for an OLD daemon that never reported one). Set at connect,
    /// read by `bridge_connection_status` for the frontend outdated banner.
    pub fn daemon_outdated(&self) -> bool {
        self.daemon_outdated
    }

    pub fn revision(&self) -> u64 {
        self.revision.load(Ordering::SeqCst)
    }

    pub fn daemon_version(&self) -> Option<String> {
        self.hello
            .as_ref()
            .map(|hello| hello.daemon_version.clone())
    }

    /// Daemon-assigned id of the live control connection (from its hello).
    pub fn connection_id(&self) -> Option<String> {
        self.control
            .as_ref()
            .filter(|connection| !connection.is_closed())?;
        self.hello
            .as_ref()
            .map(|hello| hello.connection_id.as_str().to_string())
    }

    /// Establish the control connection. Returns the cached hello while the
    /// control connection stays alive. Never logs the token.
    pub async fn connect(
        &mut self,
        data_dir_override: Option<&str>,
    ) -> Result<HelloResult, BridgeError> {
        if let Some(conn) = &self.control {
            if !conn.is_closed() {
                if let Some(hello) = &self.hello {
                    return Ok(hello.clone());
                }
            } else {
                self.shutdown();
            }
        }

        if self.remote {
            return self.connect_remote().await;
        }

        let data_dir = daemon_manager::resolve_data_dir(data_dir_override)?;
        self.data_dir = data_dir.clone();
        // Published before the spawn/ready wait: even if the daemon never
        // comes up, the key store must follow the dir it was asked to use.
        *self
            .resolved_data_dir
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(data_dir.clone());
        let deadline = Instant::now() + self.ready_timeout;
        let mut spawn_attempted = false;
        let mut connect_failures = 0usize;
        let mut next_respawn_at = RESPAWN_FIRST_AFTER_FAILURES;

        loop {
            let files_present = daemon_manager::endpoint_file(&data_dir).is_file()
                && daemon_manager::token_file(&data_dir).is_file();
            if !files_present {
                if !spawn_attempted {
                    spawn_attempted = true;
                    daemon_manager::spawn_daemon_with(
                        &*self.locate,
                        self.spawner.as_ref(),
                        &data_dir,
                    )?;
                    if !daemon_manager::wait_ready(&data_dir, deadline).await {
                        return Err(BridgeError::daemon_unavailable(
                            "daemon did not become ready within the timeout",
                        ));
                    }
                } else {
                    if Instant::now() >= deadline {
                        return Err(BridgeError::daemon_unavailable(
                            "daemon runtime files did not appear within the timeout",
                        ));
                    }
                    tokio::time::sleep(READY_POLL).await;
                    continue;
                }
            }

            let endpoint =
                daemon_manager::read_runtime_file(&daemon_manager::endpoint_file(&data_dir));
            let token = daemon_manager::read_runtime_file(&daemon_manager::token_file(&data_dir));
            if let (Some(endpoint), Some(token)) = (endpoint, token) {
                match self.transport.connect(&endpoint).await {
                    Ok(stream) => {
                        match Connection::open(stream, &token, HelloRole::Control).await {
                            Ok((conn, hello, event_rx)) => {
                                let hello = hello.expect("control handshake returns HelloResult");
                                // OOM postmortem defect #2: a new daemon
                                // (new daemon_id) restarts revisions at 1, so
                                // reset the bridge's revision baseline on
                                // takeover — otherwise `fetch_max` keeps the
                                // retired daemon's higher value and discards
                                // the new authoritative snapshots.
                                if self.last_daemon_id.as_deref() != Some(hello.daemon_id.as_str())
                                {
                                    self.revision.store(0, Ordering::SeqCst);
                                    self.last_daemon_id = Some(hello.daemon_id.clone());
                                }
                                // Build/version handshake (never fatal): record
                                // whether a restart would bring up a newer daemon
                                // so the UI can offer one.
                                // 기준은 디스크의(다음에 띄울) 데몬 바이너리가 보고하는 빌드
                                // id다 — 데몬만 다시 빌드하고 옛 프로세스가 계속 도는 개발
                                // 함정을 잡고, 이미 그 바이너리가 돌고 있으면(앱 id만 다름)
                                // 재시작해도 같은 데몬이라 권하지 않는다. 바이너리의 id를
                                // 모르면 이 앱의 빌드 id와 비교한다.
                                let on_disk = match (self.locate)() {
                                    Some(binary) => {
                                        daemon_manager::binary_build_version(&binary).await
                                    }
                                    None => None,
                                };
                                self.daemon_outdated = super::connection::restart_would_update(
                                    &super::connection::app_build_version(),
                                    on_disk.as_deref(),
                                    &hello.daemon_version,
                                );
                                spawn_control_forwarder(
                                    event_rx,
                                    Arc::clone(&self.event_channels),
                                    Arc::clone(&self.session_channels),
                                    Arc::clone(&self.revision),
                                    EXITED_SESSION_GRACE,
                                    self.host_id.clone(),
                                );
                                self.control = Some(Arc::new(conn));
                                self.token = DataToken::mint(hello.data_token.clone());
                                self.hello = Some(hello.clone());
                                return Ok(hello);
                            }
                            Err(err) => {
                                tracing::warn!(error = %err, "bridge: control connect attempt failed");
                                connect_failures += 1;
                            }
                        }
                    }
                    Err(err) => {
                        tracing::warn!(error = %err, "bridge: transport connect attempt failed");
                        connect_failures += 1;
                    }
                }
                // Stale-endpoint recovery: after repeated failures with files
                // present, respawn — and keep respawning at a slower pace while
                // the deadline allows (see RESPAWN_EVERY_FAILURES).
                if connect_failures >= next_respawn_at {
                    next_respawn_at = connect_failures + RESPAWN_EVERY_FAILURES;
                    let _ = daemon_manager::spawn_daemon_with(
                        &*self.locate,
                        self.spawner.as_ref(),
                        &data_dir,
                    );
                }
            }

            if Instant::now() >= deadline {
                return Err(BridgeError::daemon_unavailable(
                    "daemon endpoint was not reachable within the timeout",
                ));
            }
            tokio::time::sleep(READY_POLL).await;
        }
    }

    async fn connect_remote(&mut self) -> Result<HelloResult, BridgeError> {
        // Dial anew: QUIC keeps a crashed host's connection until its idle
        // timeout, and a hello on it only times out. Data reuses the new one.
        if let Some(transport) = &self.iroh {
            transport.forget_connection().await;
        }
        let stream = self.transport.connect("iroh").await?;
        let (connection, hello, event_rx) =
            Connection::open(stream, "", HelloRole::Control).await?;
        let hello =
            hello.ok_or_else(|| BridgeError::daemon_unavailable("missing control hello"))?;
        if self.last_daemon_id.as_deref() != Some(hello.daemon_id.as_str()) {
            self.revision.store(0, Ordering::SeqCst);
            self.last_daemon_id = Some(hello.daemon_id.clone());
        }
        self.daemon_outdated = super::connection::daemon_is_outdated(
            &super::connection::app_build_version(),
            &hello.daemon_version,
        );
        spawn_control_forwarder(
            event_rx,
            Arc::clone(&self.event_channels),
            Arc::clone(&self.session_channels),
            Arc::clone(&self.revision),
            EXITED_SESSION_GRACE,
            self.host_id.clone(),
        );
        self.control = Some(Arc::new(connection));
        self.token = DataToken::mint(hello.data_token.clone());
        self.hello = Some(hello.clone());
        Ok(hello)
    }

    /// Open the data connection by consuming the single-use data token.
    /// Idempotent while alive; the token can never be reused afterwards.
    /// The TTL is 5 s — callers must open the data connection promptly
    /// after `bridge_connect` returns (`01-contracts.md` §3).
    pub async fn open_data(&mut self) -> Result<(), BridgeError> {
        if let Some(conn) = &self.data {
            if !conn.is_closed() {
                return Ok(());
            }
            // `is_closed` is set by EITHER loop. If only the writer died the
            // reader (and with it the data forwarder holding this map) would
            // outlive the handle and duplicate every record once a new data
            // connection opens. Abort both before letting the handle go.
            conn.close();
            self.data = None;
        }
        let control_alive = self
            .control
            .as_ref()
            .map(|c| !c.is_closed())
            .unwrap_or(false);
        if !control_alive {
            return Err(BridgeError::Rpc(term_contracts::error::RpcError::new(
                ErrorCode::InvalidState,
                "control connection required before opening the data connection",
            )));
        }
        let token_consumed = || {
            BridgeError::Rpc(term_contracts::error::RpcError::new(
                ErrorCode::InvalidState,
                "data token already consumed — reconnect via bridge_disconnect + bridge_connect",
            ))
        };
        if !matches!(self.token, DataToken::Minted(_)) {
            return Err(token_consumed());
        }
        let endpoint = if self.remote {
            "iroh".to_owned()
        } else {
            daemon_manager::read_runtime_file(&daemon_manager::endpoint_file(&self.data_dir))
                .ok_or_else(|| BridgeError::daemon_unavailable("daemon endpoint file missing"))?
        };
        let stream = self.transport.connect(&endpoint).await?;
        // The daemon burns the token on the data hello, so consume it only
        // once the transport is up: a transient connect failure must leave
        // the minted token usable by the next bridge_open_data.
        let token = self.token.take().ok_or_else(token_consumed)?;
        let (conn, _hello, event_rx) = Connection::open(stream, &token, HelloRole::Data).await?;
        spawn_data_forwarder(
            event_rx,
            Arc::clone(&self.session_channels),
            Arc::clone(&self.event_channels),
            self.host_id.clone(),
        );
        self.data = Some(Arc::new(conn));
        Ok(())
    }

    /// Route `session.output` frames for `session_id` to `channel` on behalf
    /// of `view_id`. Re-subscribing the same view replaces (and drops) the
    /// previous channel — see `SessionChannels`.
    pub fn subscribe_session(
        &self,
        session_id: &str,
        view_id: &str,
        channel: EventChannel,
    ) -> Result<(), BridgeError> {
        self.subscribe_session_with_guard(session_id, view_id, channel, false)
    }

    pub fn subscribe_session_with_guard(
        &self,
        session_id: &str,
        view_id: &str,
        channel: EventChannel,
        guarded: bool,
    ) -> Result<(), BridgeError> {
        let id = SessionId::parse(session_id)
            .map_err(|_| BridgeError::invalid_argument("session_id must be a UUID v4 string"))?;
        let view = SessionId::parse(view_id)
            .map_err(|_| BridgeError::invalid_argument("view_id must be a UUID v4 string"))?;
        let superseded = self
            .session_channels
            .lock()
            .expect("session channel lock")
            .entry(String::from(id))
            .or_default()
            .insert(
                String::from(view),
                Arc::new(SessionChannel { channel, guarded }),
            );
        // Drop outside the lock: the Channel's on_drop evals into the webview.
        drop(superseded);
        Ok(())
    }

    /// Forget one view's channel (pane closed / retried / disposed). Unknown
    /// ids are a no-op — the frontend may unsubscribe after a reconnect
    /// already cleared the map.
    pub fn unsubscribe_session(&self, session_id: &str, view_id: &str, channel_id: u32) {
        self.unsubscribe_session_inner(session_id, view_id, Some(channel_id));
    }

    pub fn unsubscribe_legacy_session(&self, session_id: &str, view_id: &str) {
        self.unsubscribe_session_inner(session_id, view_id, None);
    }

    fn unsubscribe_session_inner(&self, session_id: &str, view_id: &str, channel_id: Option<u32>) {
        let removed = {
            let mut guard = self.session_channels.lock().expect("session channel lock");
            let removed = guard.get_mut(session_id).and_then(|views| {
                if views.get(view_id).is_some_and(|channel| match channel_id {
                    Some(id) => channel.id() == id,
                    None => !channel.guarded,
                }) {
                    views.remove(view_id)
                } else {
                    None
                }
            });
            if guard.get(session_id).is_some_and(HashMap::is_empty) {
                guard.remove(session_id);
            }
            removed
        };
        drop(removed);
    }

    /// Number of registered output channels across all sessions (시험용).
    #[cfg(test)]
    pub fn session_channel_count(&self) -> usize {
        self.session_channels
            .lock()
            .expect("session channel lock")
            .values()
            .map(HashMap::len)
            .sum()
    }

    pub fn push_event_channel(&self, channel: EventChannel) {
        self.event_channels
            .lock()
            .expect("event channel lock")
            .push(channel);
    }

    /// Close both connections and drop frontend channels. A reconnect always
    /// re-subscribes before `session.attach`; retaining old WebView channels
    /// would duplicate every replay record after HMR. The daemon itself stays
    /// alive (02 §1-5).
    pub fn shutdown(&mut self) {
        if let Some(conn) = &self.control {
            conn.close();
        }
        if let Some(conn) = &self.data {
            conn.close();
        }
        self.event_channels
            .lock()
            .expect("event channel lock")
            .clear();
        self.session_channels
            .lock()
            .expect("session channel lock")
            .clear();
        self.control = None;
        self.data = None;
        self.token = DataToken::Consumed;
        self.hello = None;
        // Cleared so a disconnected bridge never reports "outdated"; it is
        // recomputed on the next control hello. `last_daemon_id` is kept on
        // purpose so a reconnect to the SAME daemon does not look like a
        // takeover and needlessly reset the revision baseline.
        self.daemon_outdated = false;
    }
}

/// Control-connection forwarder: events → all frontend event channels,
/// revision-bearing payloads → revision cache, `session.exited` → the
/// session's output channels are released after a grace period (backstop
/// for panes the frontend never explicitly unsubscribes).
fn spawn_control_forwarder(
    mut events: mpsc::UnboundedReceiver<Frame>,
    channels: Arc<EventChannels>,
    session_channels: Arc<SessionChannels>,
    revision: Arc<AtomicU64>,
    exited_grace: Duration,
    host_id: String,
) {
    tokio::spawn(async move {
        while let Some(frame) = events.recv().await {
            let Frame::Event(event) = frame else { continue };
            let Ok(kind) = serde_json::to_value(event.event) else {
                continue;
            };
            if let Some(rev) = event.payload.get("revision").and_then(|v| v.as_u64()) {
                revision.fetch_max(rev, Ordering::SeqCst);
            }
            if event.event == RpcEventKind::SessionExited {
                if let Some(session_id) = event.payload.get("session_id").and_then(|v| v.as_str()) {
                    schedule_session_release(
                        Arc::clone(&session_channels),
                        session_id.to_string(),
                        exited_grace,
                    );
                }
            }
            dispatch_to_channels(
                &channels,
                json!({ "event": kind, "payload": event.payload, "host_id": host_id.clone() }),
            );
        }
    });
}

/// Drop only channels present at exit. A newly attached or replaced view
/// must survive the older session-exit timer, even if its IDs are reused.
fn schedule_session_release(sessions: Arc<SessionChannels>, session_id: String, grace: Duration) {
    let exiting: Vec<_> = {
        let guard = sessions.lock().expect("session channel lock");
        guard
            .get(&session_id)
            .map(|views| {
                views
                    .iter()
                    .map(|(view_id, channel)| (view_id.clone(), Arc::downgrade(channel)))
                    .collect()
            })
            .unwrap_or_default()
    };
    if exiting.is_empty() {
        return;
    }
    tokio::spawn(async move {
        tokio::time::sleep(grace).await;
        let removed = {
            let mut guard = sessions.lock().expect("session channel lock");
            let mut removed = Vec::new();
            if let Some(views) = guard.get_mut(&session_id) {
                for (view_id, old) in exiting {
                    let same = old.upgrade().is_some_and(|old| {
                        views
                            .get(&view_id)
                            .is_some_and(|current| Arc::ptr_eq(&old, current))
                    });
                    if same {
                        if let Some(channel) = views.remove(&view_id) {
                            removed.push(channel);
                        }
                    }
                }
                if views.is_empty() {
                    guard.remove(&session_id);
                }
            }
            removed
        };
        drop(removed);
    });
}

/// Data-connection forwarder: `session.output` → the per-session channel
/// registered by `bridge_subscribe_session`; anything else (not expected on
/// the data connection, 01 §3) is forwarded to the global event channels.
fn spawn_data_forwarder(
    mut events: mpsc::UnboundedReceiver<Frame>,
    session_channels: Arc<SessionChannels>,
    event_channels: Arc<EventChannels>,
    host_id: String,
) {
    tokio::spawn(async move {
        const MAX_RECORDS: usize = 128;
        const MAX_BYTES: usize = 64 * 1024;
        let mut frames = Vec::with_capacity(MAX_RECORDS);
        while events.recv_many(&mut frames, MAX_RECORDS).await > 0 {
            // A history redraw is hundreds of small PTY records. One WKWebView
            // eval per record serializes their delivery over many UI turns.
            // Let the socket reader finish its ready burst, without a timer
            // that would delay an isolated keystroke or resize.
            tokio::task::yield_now().await;
            while frames.len() < MAX_RECORDS {
                let Ok(frame) = events.try_recv() else { break };
                frames.push(frame);
            }
            let mut batch: HashMap<String, Vec<Value>> = HashMap::new();
            let mut bytes = 0;
            for frame in frames.drain(..) {
                let Frame::Event(event) = frame else { continue };
                if event.event == RpcEventKind::SessionOutput {
                    let Some(session_id) = event.payload.get("session_id").and_then(|v| v.as_str())
                    else {
                        continue;
                    };
                    let session_id = session_id.to_owned();
                    let raw_len = event
                        .payload
                        .get("raw_len")
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as usize;
                    if bytes + raw_len > MAX_BYTES {
                        flush_session_batch(&session_channels, &mut batch, &host_id);
                        bytes = 0;
                    }
                    bytes += raw_len;
                    batch.entry(session_id).or_default().push(event.payload);
                } else {
                    // Keep non-output notifications behind preceding records.
                    flush_session_batch(&session_channels, &mut batch, &host_id);
                    bytes = 0;
                    let Ok(kind) = serde_json::to_value(event.event) else {
                        continue;
                    };
                    dispatch_to_channels(
                        &event_channels,
                        json!({ "event": kind, "payload": event.payload, "host_id": host_id.clone() }),
                    );
                }
            }
            flush_session_batch(&session_channels, &mut batch, &host_id);
        }
    });
}

fn flush_session_batch(
    sessions: &Arc<SessionChannels>,
    batch: &mut HashMap<String, Vec<Value>>,
    host_id: &str,
) {
    for (session_id, mut records) in batch.drain() {
        let payload = if records.len() == 1 {
            json!({ "event": "session.output", "payload": records.pop().unwrap(), "host_id": host_id })
        } else {
            json!({ "event": "session.output.batch", "payload": records, "host_id": host_id })
        };
        route_session_output(sessions, &session_id, payload);
    }
}

fn dispatch_to_channels(channels: &Arc<EventChannels>, payload: Value) {
    let mut guard = channels.lock().expect("event channel lock");
    let mut remaining = guard.len();
    let mut payload = payload;
    guard.retain(|channel| {
        remaining -= 1;
        channel.send(for_channel(&mut payload, remaining)).is_ok()
    });
}

/// What to hand the next of `remaining + 1` channels: a copy, except that the
/// last one takes the payload itself (one view is the common case).
fn for_channel(payload: &mut Value, remaining: usize) -> Value {
    if remaining == 0 {
        std::mem::take(payload)
    } else {
        payload.clone()
    }
}

fn route_session_output(sessions: &Arc<SessionChannels>, session_id: &str, payload: Value) {
    let mut guard = sessions.lock().expect("session channel lock");
    if let Some(views) = guard.get_mut(session_id) {
        let mut remaining = views.len();
        let mut payload = payload;
        views.retain(|_, channel| {
            remaining -= 1;
            channel.send(for_channel(&mut payload, remaining)).is_ok()
        });
        if views.is_empty() {
            guard.remove(session_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::VecDeque;
    use tokio::io::DuplexStream;

    use super::super::connection::BoxedStream;
    use crate::bridge::daemon_manager::{endpoint_file, token_file};

    const DATA_TOKEN: &str = "integration-data-token";

    #[derive(Default)]
    struct FakeTransport {
        endpoints: std::sync::Mutex<VecDeque<BoxedStream>>,
    }

    impl FakeTransport {
        fn push(&self, stream: DuplexStream) {
            self.endpoints.lock().unwrap().push_back(Box::new(stream));
        }
    }

    impl Transport for FakeTransport {
        fn connect<'a>(
            &'a self,
            _endpoint: &'a str,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<BoxedStream, BridgeError>> + Send + 'a>,
        > {
            Box::pin(async move {
                self.endpoints
                    .lock()
                    .unwrap()
                    .pop_front()
                    .ok_or_else(|| BridgeError::daemon_unavailable("no fake endpoint queued"))
            })
        }
    }

    /// Spawner standing in for the real daemon: writes runtime files and
    /// queues one control + one data connection handled by an in-process
    /// fake daemon speaking the term-contracts wire protocol.
    struct FakeDaemonSpawner {
        transport: Arc<FakeTransport>,
        acks: Arc<AsyncMutex<Vec<Value>>>,
    }

    impl DaemonSpawner for FakeDaemonSpawner {
        fn spawn_detached(
            &self,
            _binary: &std::path::Path,
            data_dir: &std::path::Path,
        ) -> std::io::Result<()> {
            std::fs::create_dir_all(data_dir.join("runtime"))?;
            std::fs::write(endpoint_file(data_dir), "fake://daemon").unwrap();
            std::fs::write(token_file(data_dir), "runtime-auth-token").unwrap();

            for role in ["control", "data"] {
                let (client_end, mut daemon_end) = tokio::io::duplex(16 * 1024);
                self.transport.push(client_end);
                let acks = Arc::clone(&self.acks);
                let is_control = role == "control";
                tokio::spawn(async move {
                    // hello
                    let request = read_json_frame(&mut daemon_end).await.unwrap();
                    assert_eq!(request["method"], "hello");
                    let token_ok = if is_control {
                        request["params"]["token"] == json!("runtime-auth-token")
                            && request["params"]["role"] == json!("control")
                    } else {
                        request["params"]["token"] == json!(DATA_TOKEN)
                            && request["params"]["role"] == json!("data")
                    };
                    if token_ok {
                        write_json_frame(
                            &mut daemon_end,
                            json!({"v": 1, "id": request["id"], "result": if is_control { hello_result() } else { json!({"connection_id": uuid::Uuid::new_v4().to_string(), "role": "data"}) }}),
                        )
                        .await
                        .unwrap();
                    } else {
                        write_json_frame(
                            &mut daemon_end,
                            json!({"v": 1, "id": request["id"], "error": {
                                "code": "INVALID_ARGUMENT", "message": "auth failed", "retryable": false
                            }}),
                        )
                        .await
                        .unwrap();
                        return;
                    }
                    // request loop
                    while let Some(request) = read_json_frame(&mut daemon_end).await {
                        match request["method"].as_str().unwrap_or_default() {
                            "session.ack" => {
                                acks.lock().await.push(request["params"].clone());
                                // 01 §4: no response for ack.
                            }
                            "workload.launch" => {
                                // Push a revision-bearing event, then answer.
                                write_json_frame(
                                    &mut daemon_end,
                                    json!({"v": 1, "event": "queue.changed",
                                           "payload": {"queue": [], "revision": 7}}),
                                )
                                .await
                                .unwrap();
                                write_json_frame(
                                    &mut daemon_end,
                                    json!({"v": 1, "id": request["id"], "result": {
                                        "workload_id": "w-1", "session_id": null,
                                        "state": "QUEUED"}}),
                                )
                                .await
                                .unwrap();
                            }
                            other => {
                                write_json_frame(
                                    &mut daemon_end,
                                    json!({"v": 1, "id": request["id"], "result": {"method": other}}),
                                )
                                .await
                                .unwrap();
                            }
                        }
                    }
                });
            }
            Ok(())
        }
    }

    async fn read_json_frame(stream: &mut DuplexStream) -> Option<Value> {
        use tokio::io::AsyncReadExt;
        let mut header = [0u8; 4];
        stream.read_exact(&mut header).await.ok()?;
        let mut body = vec![0u8; u32::from_le_bytes(header) as usize];
        stream.read_exact(&mut body).await.ok()?;
        serde_json::from_slice(&body).ok()
    }

    async fn write_json_frame(stream: &mut DuplexStream, value: Value) -> std::io::Result<()> {
        use tokio::io::AsyncWriteExt;
        let bytes = term_contracts::rpc::encode_frame(&value).unwrap();
        stream.write_all(&bytes).await
    }

    fn hello_result() -> Value {
        json!({
            "daemon_id": "fake-daemon",
            "protocol": 1,
            "connection_id": "00000000-0000-4000-8000-000000000001",
            "data_token": DATA_TOKEN,
            "capabilities": {
                "memory_limit_kind": {"support": "unsupported", "reason": "fake"},
                "cpu_quota": {"support": "supported"},
                "process_count_limit": {"support": "supported"},
                "tree_accounting": {"support": "supported"},
                "reattach": {"support": "supported"},
                "resume": {"support": "unsupported", "reason": "fake"},
                "platform": "fake"
            }
        })
    }

    fn bridge_with_fake(
        transport: Arc<FakeTransport>,
        spawner: Arc<FakeDaemonSpawner>,
    ) -> BridgeState {
        BridgeState::with_io(
            transport,
            spawner,
            Arc::new(|| Some(PathBuf::from("fake-iyagi-termd"))),
        )
    }

    #[tokio::test]
    async fn remote_host_map_isolates_hosts_and_shares_device_identity() {
        let dir = tempfile::tempdir().unwrap();
        let bridge = BridgeState::new();
        *bridge.data_dir.lock().unwrap() = Some(dir.path().to_owned());
        let first_id = iroh::SecretKey::generate().public().to_string();
        let second_id = iroh::SecretKey::generate().public().to_string();
        let address = "127.0.0.1:47391".parse().unwrap();
        let first = bridge.remote_transport(&first_id, address).await.unwrap();
        let second = bridge.remote_transport(&second_id, address).await.unwrap();
        assert_eq!(first.device_id(), second.device_id());
        bridge.insert_remote(first_id.clone(), first).await.unwrap();
        bridge
            .insert_remote(second_id.clone(), second)
            .await
            .unwrap();

        let local = bridge.host(None).await.unwrap();
        let first_host = bridge.host(Some(&first_id)).await.unwrap();
        let second_host = bridge.host(Some(&second_id)).await.unwrap();
        assert!(Arc::ptr_eq(&local, &bridge.inner));
        assert!(!Arc::ptr_eq(&local, &first_host));
        assert!(!Arc::ptr_eq(&first_host, &second_host));
        assert!(bridge.remove_remote(&first_id).await);
        assert!(bridge.host(Some(&first_id)).await.is_err());
        assert!(Arc::ptr_eq(
            &second_host,
            &bridge.host(Some(&second_id)).await.unwrap()
        ));
        assert!(Arc::ptr_eq(&local, &bridge.host(None).await.unwrap()));
        assert!(bridge.remove_remote(&second_id).await);
        let endpoint = bridge.remote_endpoint.lock().await.take();
        if let Some(endpoint) = endpoint {
            endpoint.close().await;
        }
    }

    #[test]
    fn data_token_is_single_use() {
        let mut token = DataToken::mint("secret".into());
        assert_eq!(token.take().as_deref(), Some("secret"));
        assert!(token.take().is_none());
        assert_eq!(token, DataToken::Consumed);
        // Re-mint only happens with a fresh control hello.
        token = DataToken::mint("next".into());
        assert_eq!(token.take().as_deref(), Some("next"));
    }

    /// Build iyagi-termd first and set IYAGI_TERMD_TEST_BINARY to its absolute path.
    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "requires a built daemon binary and native PTY support"]
    async fn native_daemon_launches_shell_and_delivers_output() {
        use std::process::{Child, Command, Stdio};
        use tauri::ipc::InvokeResponseBody;

        const OUTPUT: &str = "iyagi-smoke-ok";

        struct DaemonProcess(Child);
        impl Drop for DaemonProcess {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let binary = std::env::var_os("IYAGI_TERMD_TEST_BINARY")
            .expect("set IYAGI_TERMD_TEST_BINARY to the built daemon");
        // Keep the Unix socket path below macOS's length limit.
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        let _daemon = DaemonProcess(
            Command::new(binary)
                .arg("--data-dir")
                .arg(dir.path())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .spawn()
                .unwrap(),
        );
        assert!(daemon_manager::wait_ready(dir.path(), Instant::now() + READY_TIMEOUT).await);

        let state = BridgeState::new();
        state
            .inner
            .lock()
            .await
            .connect(dir.path().to_str())
            .await
            .unwrap();
        state.inner.lock().await.open_data().await.unwrap();
        let conn = state.inner.lock().await.control().unwrap();
        let launched = conn
            .call(
                "launch-smoke",
                "workload.launch",
                json!({
                    "request_id": uuid::Uuid::new_v4().to_string(),
                    "profile_id": "shell", "mode": "shell", "executor": {"kind": "local"},
                    "cwd": dir.path(), "program": "/bin/sh",
                    "argv": ["-c", "printf '%s' \"$1\"", "sh", OUTPUT], "env_overrides": {},
                    "cols": 80, "rows": 24, "priority": 1,
                    "policy": {
                        "reservation_bytes": "2147483648", "cpu_slots": 1,
                        "enforcement": "observe", "memory_max_bytes": null,
                        "cpu_max_cores": null, "pids_max": null
                    }
                }),
            )
            .await
            .unwrap();
        let session_id = launched["session_id"].as_str().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
        let channel = Channel::new(move |body| {
            if let InvokeResponseBody::Json(text) = body {
                let _ = tx.send(serde_json::from_str(&text).unwrap());
            }
            Ok(())
        });
        let view_id = uuid::Uuid::new_v4().to_string();
        state
            .inner
            .lock()
            .await
            .subscribe_session(session_id, &view_id, channel)
            .unwrap();
        let attached = conn
            .call(
                "attach-smoke",
                "session.attach",
                json!({
                    "session_id": session_id, "view_id": view_id,
                    "access": "writer"
                }),
            )
            .await
            .unwrap();
        assert!(attached["epoch"].is_string());
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut received = Vec::new();
            while let Some(event) = rx.recv().await {
                let payload = &event["payload"];
                let records = match event["event"].as_str() {
                    Some("session.output") => std::slice::from_ref(payload),
                    Some("session.output.batch") => payload.as_array().unwrap().as_slice(),
                    _ => panic!("unexpected event on session channel"),
                };
                for record in records {
                    assert_eq!(record["session_id"], session_id);
                    if record["kind"] == "output" {
                        let bytes = base64::engine::general_purpose::STANDARD
                            .decode(record["data_b64"].as_str().unwrap())
                            .unwrap();
                        assert_eq!(record["raw_len"], bytes.len());
                        received.extend(bytes);
                    }
                }
                assert!(OUTPUT.as_bytes().starts_with(&received));
                if received == OUTPUT.as_bytes() {
                    return;
                }
            }
            panic!("output channel closed before shell output arrived");
        })
        .await
        .expect("shell output must reach the frontend channel");
        state.inner.lock().await.shutdown();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn version_check_preserves_existing_control_without_restart() {
        use std::os::unix::fs::PermissionsExt;

        struct NoSpawn;
        impl DaemonSpawner for NoSpawn {
            fn spawn_detached(
                &self,
                _: &std::path::Path,
                _: &std::path::Path,
            ) -> std::io::Result<()> {
                panic!("version checks must not start a replacement daemon");
            }
        }

        let app = crate::bridge::connection::app_build_version();
        for (output, running, outdated) in [
            ("warning only", app.as_str(), false),
            ("warning only", "0.1.0 (old)", true),
            ("iyagi-termd 99.0.0 (new)", app.as_str(), true),
        ] {
            let dir = tempfile::tempdir().unwrap();
            std::fs::create_dir(dir.path().join("runtime")).unwrap();
            std::fs::write(endpoint_file(dir.path()), "fake://existing").unwrap();
            std::fs::write(token_file(dir.path()), "fake-token").unwrap();
            let binary = dir.path().join("iyagi-termd");
            std::fs::write(&binary, format!("#!/bin/sh\necho '{output}'\n")).unwrap();
            std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();

            let transport = Arc::new(FakeTransport::default());
            let (client, mut daemon) = tokio::io::duplex(16 * 1024);
            transport.push(client);
            let state = BridgeState::with_io(
                transport,
                Arc::new(NoSpawn),
                Arc::new(move || Some(binary.clone())),
            );
            let mut hello = hello_result();
            hello["daemon_version"] = json!(running);
            let peer = tokio::spawn(async move {
                for (method, result) in [("hello", hello), ("automation.ai.get", json!({}))] {
                    let request = read_json_frame(&mut daemon).await.unwrap();
                    assert_eq!(request["method"], method);
                    write_json_frame(
                        &mut daemon,
                        json!({"v": 1, "id": request["id"], "result": result}),
                    )
                    .await
                    .unwrap();
                }
            });
            let mut inner = state.inner.lock().await;
            let data_dir = dir.path().to_str().unwrap();
            inner.connect(Some(data_dir)).await.unwrap();
            assert_eq!(inner.daemon_outdated(), outdated);
            let control = inner.control().unwrap();
            inner.connect(Some(data_dir)).await.unwrap();
            assert!(Arc::ptr_eq(&control, &inner.control().unwrap()));
            control
                .call("check", "automation.ai.get", json!({}))
                .await
                .unwrap();
            peer.await.unwrap();
        }
    }

    #[tokio::test]
    async fn connect_spawns_and_hellos_then_open_data_routes_acks() {
        let transport = Arc::new(FakeTransport::default());
        let spawner = Arc::new(FakeDaemonSpawner {
            transport: Arc::clone(&transport),
            acks: Arc::new(AsyncMutex::new(Vec::new())),
        });
        let acks = Arc::clone(&spawner.acks);
        let state = bridge_with_fake(Arc::clone(&transport), Arc::clone(&spawner));

        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().to_string_lossy().to_string();

        // 1. connect spawns the fake daemon (files missing) and performs hello.
        let hello = state
            .inner
            .lock()
            .await
            .connect(Some(&data_dir))
            .await
            .unwrap();
        assert_eq!(hello.protocol, 1);
        assert_eq!(hello.data_token, DATA_TOKEN);

        // 2. second connect with a live control connection returns the cached
        //    hello without consuming another transport endpoint.
        let cached = state
            .inner
            .lock()
            .await
            .connect(Some(&data_dir))
            .await
            .unwrap();
        assert_eq!(cached.data_token, DATA_TOKEN);

        // 3. open_data consumes the token, helloing with role=data.
        state.inner.lock().await.open_data().await.unwrap();

        // 4. RPC over control; the fake daemon pushes a revision event first.
        let conn = state.inner.lock().await.control().unwrap();
        let result = conn
            .call("req-launch", "workload.launch", json!({"mode": "managed"}))
            .await
            .unwrap();
        assert_eq!(result["workload_id"], "w-1");
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(state.revision.load(Ordering::SeqCst), 7);

        // 5. ACK over the data connection reaches the daemon.
        let session_id = uuid::Uuid::new_v4().to_string();
        let data_conn = state.inner.lock().await.data().unwrap();
        data_conn
            .send_only(term_contracts::rpc::RpcRequest::new(
                uuid::Uuid::new_v4().to_string(),
                "session.ack",
                json!({"session_id": session_id, "epoch": "e-1", "through_seq": "3"}),
            ))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let acks = acks.lock().await;
        assert_eq!(acks.len(), 1);
        assert_eq!(acks[0]["through_seq"], "3");
    }

    #[tokio::test]
    async fn effective_data_dir_follows_connect_and_survives_disconnect() {
        let transport = Arc::new(FakeTransport::default());
        let spawner = Arc::new(FakeDaemonSpawner {
            transport: Arc::clone(&transport),
            acks: Arc::new(AsyncMutex::new(Vec::new())),
        });
        let state = bridge_with_fake(Arc::clone(&transport), Arc::clone(&spawner));
        // Before any connect: the platform default, exactly what a daemon
        // started without `--data-dir` would use.
        assert_eq!(
            state.effective_data_dir().ok(),
            daemon_manager::default_data_dir().ok()
        );

        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().to_string_lossy().to_string();
        state
            .inner
            .lock()
            .await
            .connect(Some(&data_dir))
            .await
            .unwrap();
        assert_eq!(state.effective_data_dir().unwrap(), dir.path());

        // A disconnect keeps the resolved dir: the Z.ai key store must not
        // hop back to the default while the daemon (and its
        // `claude_provider` key lookup) still lives under the override.
        state.inner.lock().await.shutdown();
        assert_eq!(state.effective_data_dir().unwrap(), dir.path());
    }

    #[tokio::test]
    async fn data_token_cannot_open_twice_after_consumption() {
        let transport = Arc::new(FakeTransport::default());
        let spawner = Arc::new(FakeDaemonSpawner {
            transport: Arc::clone(&transport),
            acks: Arc::new(AsyncMutex::new(Vec::new())),
        });
        let state = bridge_with_fake(Arc::clone(&transport), Arc::clone(&spawner));
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().to_string_lossy().to_string();

        let mut inner = state.inner.lock().await;
        inner.connect(Some(&data_dir)).await.unwrap();
        inner.open_data().await.unwrap();
        assert_eq!(inner.connection_status(), (true, true));
        let first_data = inner.data().unwrap();

        // Kill the data connection, then try to open again: token consumed.
        first_data.close();
        assert_eq!(inner.connection_status(), (true, false));
        let err = inner.open_data().await.unwrap_err().into_rpc();
        assert_eq!(err.code, ErrorCode::InvalidState);
        assert!(inner.data().is_none());
    }

    #[tokio::test]
    async fn subscribe_session_validates_uuid_shape() {
        let transport = Arc::new(FakeTransport::default());
        let spawner = Arc::new(FakeDaemonSpawner {
            transport: Arc::clone(&transport),
            acks: Arc::new(AsyncMutex::new(Vec::new())),
        });
        let state = bridge_with_fake(transport, spawner);
        let inner = state.inner.lock().await;
        let view_id = uuid::Uuid::new_v4().to_string();

        let err = inner
            .subscribe_session("not-a-uuid", &view_id, capture_channel())
            .unwrap_err();
        assert_eq!(err.into_rpc().code, ErrorCode::InvalidArgument);

        let ok_id = uuid::Uuid::new_v4().to_string();
        assert!(inner
            .subscribe_session(&ok_id, &view_id, capture_channel())
            .is_ok());
        // v1-shaped UUID rejected too.
        let err = inner.subscribe_session(
            "e2f5c8e0-6b1a-11d0-a08c-0020af31e880",
            &view_id,
            capture_channel(),
        );
        assert!(err.is_err());
        // The view id is validated with the same shape rule.
        let err = inner.subscribe_session(&ok_id, "view-1", capture_channel());
        assert_eq!(err.unwrap_err().into_rpc().code, ErrorCode::InvalidArgument);
    }

    /// The leak this guards against: every attach used to append a channel
    /// and nothing ever removed it, so a long-running app pinned one Rust
    /// channel + one webview callback per attach forever.
    #[tokio::test]
    async fn resubscribe_replaces_and_unsubscribe_releases_channels() {
        let transport = Arc::new(FakeTransport::default());
        let spawner = Arc::new(FakeDaemonSpawner {
            transport: Arc::clone(&transport),
            acks: Arc::new(AsyncMutex::new(Vec::new())),
        });
        let state = bridge_with_fake(transport, spawner);
        let inner = state.inner.lock().await;
        let session = uuid::Uuid::new_v4().to_string();
        let view_a = uuid::Uuid::new_v4().to_string();
        let view_b = uuid::Uuid::new_v4().to_string();
        let dropped = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counting = |dropped: &Arc<std::sync::atomic::AtomicUsize>| -> EventChannel {
            struct DropCounter(Arc<std::sync::atomic::AtomicUsize>);
            impl Drop for DropCounter {
                fn drop(&mut self) {
                    self.0.fetch_add(1, Ordering::SeqCst);
                }
            }
            let guard = DropCounter(Arc::clone(dropped));
            Channel::new(move |_body| {
                let _keep = &guard;
                Ok(())
            })
        };

        // Re-attaching the same view three times keeps ONE channel and drops
        // the two superseded ones (Tauri's on_drop is what tells the webview
        // to unregister its callback).
        let mut channel_a = 0;
        for _ in 0..3 {
            let channel = counting(&dropped);
            channel_a = channel.id();
            inner.subscribe_session(&session, &view_a, channel).unwrap();
        }
        assert_eq!(inner.session_channel_count(), 1);
        assert_eq!(dropped.load(Ordering::SeqCst), 2);

        // A second view of the same session is independent.
        let channel = counting(&dropped);
        let channel_b = channel.id();
        inner.subscribe_session(&session, &view_b, channel).unwrap();
        assert_eq!(inner.session_channel_count(), 2);

        inner.unsubscribe_session(&session, &view_a, channel_a);
        assert_eq!(inner.session_channel_count(), 1);
        assert_eq!(dropped.load(Ordering::SeqCst), 3);
        // Unknown ids are a harmless no-op (post-reconnect unsubscribe).
        inner.unsubscribe_session(&session, &view_a, channel_a);
        inner.unsubscribe_session("nope", &view_b, channel_b);
        assert_eq!(inner.session_channel_count(), 1);

        inner.unsubscribe_session(&session, &view_b, channel_b);
        assert_eq!(inner.session_channel_count(), 0);
        assert_eq!(dropped.load(Ordering::SeqCst), 4);
        assert!(
            inner.session_channels.lock().unwrap().is_empty(),
            "empty session entries are removed too"
        );
    }

    #[tokio::test]
    async fn legacy_unsubscribe_releases_legacy_channel_but_keeps_guarded_replacement() {
        let transport = Arc::new(FakeTransport::default());
        let spawner = Arc::new(FakeDaemonSpawner {
            transport: Arc::clone(&transport),
            acks: Arc::new(AsyncMutex::new(Vec::new())),
        });
        let state = bridge_with_fake(transport, spawner);
        let inner = state.inner.lock().await;
        let session = uuid::Uuid::new_v4().to_string();
        let view = uuid::Uuid::new_v4().to_string();

        inner
            .subscribe_session(&session, &view, capture_channel())
            .unwrap();
        inner.unsubscribe_legacy_session(&session, &view);
        assert_eq!(inner.session_channel_count(), 0);

        inner
            .subscribe_session(&session, &view, capture_channel())
            .unwrap();
        let delivered = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let sink = Arc::clone(&delivered);
        let replacement = Channel::new(move |_body| {
            sink.fetch_add(1, Ordering::SeqCst);
            Ok(())
        });
        let replacement_id = replacement.id();
        inner
            .subscribe_session_with_guard(&session, &view, replacement, true)
            .unwrap();
        inner.unsubscribe_legacy_session(&session, &view);
        assert_eq!(inner.session_channel_count(), 1);
        route_session_output(
            &inner.session_channels,
            &session,
            json!({"event": "session.output"}),
        );
        assert_eq!(delivered.load(Ordering::SeqCst), 1);
        inner.unsubscribe_session(&session, &view, replacement_id);
        assert_eq!(inner.session_channel_count(), 0);
    }

    #[tokio::test]
    async fn stale_unsubscribe_keeps_replaced_channel_and_output() {
        let transport = Arc::new(FakeTransport::default());
        let spawner = Arc::new(FakeDaemonSpawner {
            transport: Arc::clone(&transport),
            acks: Arc::new(AsyncMutex::new(Vec::new())),
        });
        let state = bridge_with_fake(transport, spawner);
        let inner = state.inner.lock().await;
        let session = uuid::Uuid::new_v4().to_string();
        let view = uuid::Uuid::new_v4().to_string();
        let other_view = uuid::Uuid::new_v4().to_string();
        let old = capture_channel();
        let old_id = old.id();
        inner.subscribe_session(&session, &view, old).unwrap();

        let delivered = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let channel = || {
            let delivered = Arc::clone(&delivered);
            Channel::new(move |_body| {
                delivered.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        };
        let replacement = channel();
        let replacement_id = replacement.id();
        inner
            .subscribe_session(&session, &view, replacement)
            .unwrap();
        let other = channel();
        let other_id = other.id();
        inner
            .subscribe_session(&session, &other_view, other)
            .unwrap();

        inner.unsubscribe_session(&session, &view, old_id);
        assert_eq!(inner.session_channel_count(), 2);
        route_session_output(
            &inner.session_channels,
            &session,
            json!({"event": "session.output"}),
        );
        assert_eq!(delivered.load(Ordering::SeqCst), 2);

        inner.unsubscribe_session(&session, &view, replacement_id);
        assert_eq!(inner.session_channel_count(), 1);
        inner.unsubscribe_session(&session, &other_view, other_id);
        assert_eq!(inner.session_channel_count(), 0);
    }

    #[tokio::test]
    async fn session_exited_releases_output_channels_after_the_grace_period() {
        let sessions: Arc<SessionChannels> = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let events: Arc<EventChannels> = Arc::new(std::sync::Mutex::new(Vec::new()));
        let revision = Arc::new(AtomicU64::new(0));
        let session_id = uuid::Uuid::new_v4().to_string();
        let other_id = uuid::Uuid::new_v4().to_string();
        for id in [&session_id, &other_id] {
            sessions.lock().unwrap().insert(
                id.clone(),
                HashMap::from([(
                    uuid::Uuid::new_v4().to_string(),
                    test_session_channel(capture_channel()),
                )]),
            );
        }
        let (tx, rx) = mpsc::unbounded_channel();
        spawn_control_forwarder(
            rx,
            Arc::clone(&events),
            Arc::clone(&sessions),
            revision,
            Duration::from_millis(30),
            "local".into(),
        );
        tx.send(Frame::Event(term_contracts::rpc::RpcEvent {
            v: 1,
            event: RpcEventKind::SessionExited,
            payload: json!({"session_id": session_id, "exit_code": 0,
                            "descendants_remaining": false, "reason": "exited"}),
        }))
        .unwrap();
        // Still routable during the grace (the data socket may lag).
        tokio::time::sleep(Duration::from_millis(5)).await;
        assert!(sessions.lock().unwrap().contains_key(&session_id));
        tokio::time::sleep(Duration::from_millis(80)).await;
        let guard = sessions.lock().unwrap();
        assert!(!guard.contains_key(&session_id), "exited session released");
        assert!(
            guard.contains_key(&other_id),
            "unrelated sessions untouched"
        );
    }

    #[tokio::test]
    async fn session_exited_cleanup_keeps_replaced_and_new_views_routable() {
        let sessions = Arc::new(SessionChannels::default());
        let session_id = uuid::Uuid::new_v4().to_string();
        let old_view = uuid::Uuid::new_v4().to_string();
        let retired_view = uuid::Uuid::new_v4().to_string();
        let new_view = uuid::Uuid::new_v4().to_string();
        sessions.lock().unwrap().insert(
            session_id.clone(),
            HashMap::from([
                (old_view.clone(), test_session_channel(capture_channel())),
                (
                    retired_view.clone(),
                    test_session_channel(capture_channel()),
                ),
            ]),
        );
        schedule_session_release(
            Arc::clone(&sessions),
            session_id.clone(),
            Duration::from_millis(25),
        );

        let delivered = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let fresh_channel = || {
            let delivered = Arc::clone(&delivered);
            test_session_channel(Channel::new(move |_body| {
                delivered.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }))
        };
        {
            let mut guard = sessions.lock().unwrap();
            let views = guard.get_mut(&session_id).unwrap();
            views.insert(old_view.clone(), fresh_channel());
            views.insert(new_view.clone(), fresh_channel());
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
        {
            let guard = sessions.lock().unwrap();
            let views = guard
                .get(&session_id)
                .expect("new views must remain registered");
            assert!(views.contains_key(&old_view), "replacement must survive");
            assert!(views.contains_key(&new_view), "new view must survive");
            assert!(
                !views.contains_key(&retired_view),
                "old view must be released"
            );
        }
        route_session_output(&sessions, &session_id, json!({"event": "session.output"}));
        assert_eq!(delivered.load(Ordering::SeqCst), 2);
    }

    /// A Channel capturing deliveries into a shared buffer (the tauri
    /// Channel works headless: it just invokes the registered callback).
    fn capture_channel() -> EventChannel {
        Channel::new(|body| {
            let _ = body;
            Ok(())
        })
    }

    fn test_session_channel(channel: EventChannel) -> Arc<SessionChannel> {
        Arc::new(SessionChannel {
            channel,
            guarded: false,
        })
    }

    /// A channel whose sends always fail, standing in for a dead webview.
    fn dead_channel() -> EventChannel {
        Channel::new(|_body| Err(tauri::Error::AssetNotFound("dead-channel".into())))
    }

    #[test]
    fn the_last_channel_takes_the_payload_and_the_earlier_ones_get_copies() {
        let mut payload = json!({"a": 1});
        assert_eq!(for_channel(&mut payload, 2), json!({"a": 1}));
        assert_eq!(for_channel(&mut payload, 1), json!({"a": 1}));
        assert_eq!(for_channel(&mut payload, 0), json!({"a": 1}));
        assert_eq!(payload, Value::Null);
    }

    #[test]
    fn every_view_of_a_session_receives_the_whole_payload() {
        let delivered = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let view = || {
            let sink = Arc::clone(&delivered);
            test_session_channel(Channel::new(move |body| {
                if let tauri::ipc::InvokeResponseBody::Json(text) = body {
                    sink.lock()
                        .unwrap()
                        .push(serde_json::from_str(&text).unwrap());
                }
                Ok(())
            }))
        };
        let sessions = Arc::new(SessionChannels::default());
        sessions.lock().unwrap().insert(
            "session".into(),
            HashMap::from([("first".into(), view()), ("last".into(), view())]),
        );
        let payload = json!({"event": "session.output", "payload": {"data_b64": "aGk="}});
        route_session_output(&sessions, "session", payload.clone());
        assert_eq!(*delivered.lock().unwrap(), vec![payload.clone(), payload]);
        assert_eq!(sessions.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn data_forwarder_batches_bursts_with_bounded_size_and_per_session_order() {
        use tauri::ipc::InvokeResponseBody;
        const RECORDS: usize = 230;
        let delivered = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let done = Arc::new(tokio::sync::Notify::new());
        let sessions = Arc::new(SessionChannels::default());
        for session_id in ["left", "right"] {
            let sink = Arc::clone(&delivered);
            let count = Arc::clone(&count);
            let done = Arc::clone(&done);
            let channel = Channel::new(move |body| {
                if let InvokeResponseBody::Json(text) = body {
                    let value: Value = serde_json::from_str(&text).unwrap();
                    let size = value["payload"].as_array().map_or(1, Vec::len);
                    sink.lock().unwrap().push(value);
                    if count.fetch_add(size, Ordering::SeqCst) + size == RECORDS {
                        done.notify_one();
                    }
                }
                Ok(())
            });
            sessions.lock().unwrap().insert(
                session_id.into(),
                HashMap::from([("view".into(), test_session_channel(channel))]),
            );
        }
        let (tx, rx) = mpsc::unbounded_channel();
        let mut expected = HashMap::<String, Vec<Value>>::new();
        for index in 0..RECORDS {
            let session_id = if index % 2 == 0 { "left" } else { "right" };
            let resize = index % 23 == 0;
            let payload = json!({
                "session_id": session_id, "epoch": if index < 140 { "e1" } else { "e2" },
                "seq": (index + 1).to_string(), "kind": if resize { "resize" } else { "output" },
                "data_b64": "", "raw_len": if resize { 0 } else if index % 11 == 0 { 16384 } else { 1024 },
                "cols": 90, "rows": 30,
            });
            expected
                .entry(session_id.into())
                .or_default()
                .push(payload.clone());
            tx.send(Frame::Event(term_contracts::rpc::RpcEvent {
                v: 1,
                event: RpcEventKind::SessionOutput,
                payload,
            }))
            .unwrap();
        }
        drop(tx);
        spawn_data_forwarder(
            rx,
            sessions,
            Arc::new(EventChannels::default()),
            "local".into(),
        );
        tokio::time::timeout(Duration::from_secs(2), done.notified())
            .await
            .unwrap();
        let delivered = delivered.lock().unwrap();
        assert!(
            delivered.len() < RECORDS / 2,
            "bursts must avoid a WebView call per record"
        );
        let mut actual = HashMap::<String, Vec<Value>>::new();
        for envelope in delivered.iter() {
            let records = if envelope["event"] == "session.output.batch" {
                envelope["payload"].as_array().unwrap().clone()
            } else {
                vec![envelope["payload"].clone()]
            };
            assert!(records.len() <= 128);
            assert!(
                records
                    .iter()
                    .map(|r| r["raw_len"].as_u64().unwrap())
                    .sum::<u64>()
                    <= 64 * 1024
            );
            for record in records {
                actual
                    .entry(record["session_id"].as_str().unwrap().into())
                    .or_default()
                    .push(record);
            }
        }
        assert_eq!(
            actual, expected,
            "output, resize and epoch boundaries must retain their order"
        );
    }

    #[tokio::test]
    async fn data_forwarder_routes_session_output_by_session() {
        use tauri::ipc::InvokeResponseBody;

        let delivered: Arc<std::sync::Mutex<Vec<Value>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = Arc::clone(&delivered);
        let channel: EventChannel = Channel::new(move |body| {
            if let InvokeResponseBody::Json(text) = body {
                if let Ok(value) = serde_json::from_str::<Value>(&text) {
                    sink.lock().unwrap().push(value);
                }
            }
            Ok(())
        });

        let sessions: Arc<SessionChannels> = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let events: Arc<EventChannels> = Arc::new(std::sync::Mutex::new(Vec::new()));
        let session_id = uuid::Uuid::new_v4().to_string();
        sessions.lock().unwrap().insert(
            session_id.clone(),
            HashMap::from([(
                uuid::Uuid::new_v4().to_string(),
                test_session_channel(channel),
            )]),
        );
        // A dead channel for another session: pruned once that session gets
        // traffic (send fails → entry removed).
        let dead_session_id = uuid::Uuid::new_v4().to_string();
        sessions.lock().unwrap().insert(
            dead_session_id.clone(),
            HashMap::from([(
                uuid::Uuid::new_v4().to_string(),
                test_session_channel(dead_channel()),
            )]),
        );

        let (tx, rx) = mpsc::unbounded_channel();
        spawn_data_forwarder(
            rx,
            Arc::clone(&sessions),
            Arc::clone(&events),
            "local".into(),
        );

        let output_payload = json!({
            "session_id": session_id, "epoch": "e1", "seq": "2", "kind": "output",
            "data_b64": "aGk=", "raw_len": 2
        });
        tx.send(Frame::Event(term_contracts::rpc::RpcEvent {
            v: 1,
            event: RpcEventKind::SessionOutput,
            payload: output_payload.clone(),
        }))
        .unwrap();
        // Output for the dead session prunes its entry.
        tx.send(Frame::Event(term_contracts::rpc::RpcEvent {
            v: 1,
            event: RpcEventKind::SessionOutput,
            payload: json!({"session_id": dead_session_id, "epoch": "e1", "seq": "1",
                            "kind": "resize", "data_b64": "", "raw_len": 0,
                            "cols": 80, "rows": 24}),
        }))
        .unwrap();
        // Non-output events on the data connection go to the global channels.
        tx.send(Frame::Event(term_contracts::rpc::RpcEvent {
            v: 1,
            event: RpcEventKind::WorkloadChanged,
            payload: json!({"workload_id": "w-9", "state": "RUNNING"}),
        }))
        .unwrap();
        drop(tx);
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_millis(20)).await;

        let got = delivered.lock().unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0]["event"], "session.output");
        assert_eq!(got[0]["payload"], output_payload);
        drop(got);
        // Dead channel entry was pruned, live one kept.
        let sessions = sessions.lock().unwrap();
        assert!(sessions.contains_key(&session_id));
        assert_eq!(sessions.len(), 1);
    }

    #[tokio::test]
    async fn connect_fails_cleanly_when_daemon_never_becomes_ready() {
        struct NeverReadySpawner;
        impl DaemonSpawner for NeverReadySpawner {
            fn spawn_detached(
                &self,
                _binary: &std::path::Path,
                data_dir: &std::path::Path,
            ) -> std::io::Result<()> {
                std::fs::create_dir_all(data_dir.join("runtime"))
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().to_string_lossy().to_string();
        let mut inner = BridgeInner::new(
            Arc::new(FakeTransport::default()),
            Arc::new(NeverReadySpawner),
            Arc::new(|| Some(PathBuf::from("fake-iyagi-termd"))),
            Arc::new(std::sync::Mutex::new(Vec::new())),
            Arc::new(std::sync::Mutex::new(HashMap::new())),
            Arc::new(AtomicU64::new(0)),
        )
        .with_ready_timeout(Duration::from_millis(250));
        let err = inner.connect(Some(&data_dir)).await.unwrap_err().into_rpc();
        assert_eq!(err.code, ErrorCode::DaemonUnavailable);
        assert!(err.retryable);
        assert!(!err.message.contains("token"));
        // The dir is published even though the daemon never came up, so a
        // key saved meanwhile lands where the next successful connect looks.
        assert_eq!(
            inner.resolved_data_dir().lock().unwrap().as_deref(),
            Some(dir.path())
        );
    }

    #[tokio::test]
    async fn connect_keeps_respawning_while_a_retiring_daemon_holds_the_lock() {
        // Restart: the retired daemon left its runtime files behind and still
        // holds the singleton lock for a while, so the first respawn exits
        // as a redundant instance. A later respawn must still come up.
        struct HeldThenReadySpawner {
            calls: std::sync::atomic::AtomicUsize,
            ready: FakeDaemonSpawner,
        }
        impl DaemonSpawner for HeldThenReadySpawner {
            fn spawn_detached(
                &self,
                binary: &std::path::Path,
                data_dir: &std::path::Path,
            ) -> std::io::Result<()> {
                if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    return Ok(()); // lock held by the retiring daemon
                }
                self.ready.spawn_detached(binary, data_dir)
            }
        }
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("runtime")).unwrap();
        std::fs::write(endpoint_file(dir.path()), "fake://retired").unwrap();
        std::fs::write(token_file(dir.path()), "retired-token").unwrap();
        let transport = Arc::new(FakeTransport::default());
        let spawner = Arc::new(HeldThenReadySpawner {
            calls: std::sync::atomic::AtomicUsize::new(0),
            ready: FakeDaemonSpawner {
                transport: Arc::clone(&transport),
                acks: Arc::new(AsyncMutex::new(Vec::new())),
            },
        });
        let mut inner = BridgeInner::new(
            transport,
            Arc::clone(&spawner) as Arc<dyn DaemonSpawner>,
            Arc::new(|| Some(PathBuf::from("fake-iyagi-termd"))),
            Arc::new(std::sync::Mutex::new(Vec::new())),
            Arc::new(std::sync::Mutex::new(HashMap::new())),
            Arc::new(AtomicU64::new(0)),
        )
        .with_ready_timeout(Duration::from_secs(5));
        let data_dir = dir.path().to_string_lossy().to_string();
        let hello = inner.connect(Some(&data_dir)).await.unwrap();
        assert_eq!(hello.data_token, DATA_TOKEN);
        assert_eq!(spawner.calls.load(Ordering::SeqCst), 2);
    }

    /// A host daemon that crashed leaves its QUIC connection open on this side
    /// until the idle timeout, and a hello on it only times out. The app's
    /// reconnect must reach the restarted daemon instead.
    #[tokio::test]
    async fn remote_reconnect_after_a_host_crash_dials_anew() {
        use crate::bridge::codec::{read_frame, write_frame};

        let host = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
            .secret_key(iroh::SecretKey::generate())
            .alpns(vec![term_contracts::rpc::IROH_ALPN.to_vec()])
            .clear_ip_transports()
            .bind_addr("127.0.0.1:0")
            .unwrap()
            .bind()
            .await
            .unwrap();
        let host_addr = host
            .bound_sockets()
            .into_iter()
            .find(std::net::SocketAddr::is_ipv4)
            .unwrap();
        let host_id = host.id();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
        let daemons = host.clone();
        let host_task = tokio::spawn(async move {
            // The first daemon answers the control hello, then crashes: its
            // connection stays open, but nothing serves it any more.
            let (mut connections, mut streams) = (Vec::new(), Vec::new());
            for (daemon_id, hellos) in [("crashed-daemon", 1), ("restarted-daemon", 2)] {
                let connection = daemons.accept().await.unwrap().await.unwrap();
                for _ in 0..hellos {
                    let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                    let request = read_frame(&mut recv).await.unwrap();
                    let result = if request["params"]["role"] == json!("control") {
                        let mut hello = hello_result();
                        hello["daemon_id"] = json!(daemon_id);
                        hello
                    } else {
                        json!({"connection_id": uuid::Uuid::new_v4().to_string(), "role": "data"})
                    };
                    let reply = json!({"v": 1, "id": request["id"], "result": result});
                    write_frame(&mut send, &reply).await.unwrap();
                    streams.push((send, recv));
                }
                connections.push(connection);
            }
            done_rx.await.ok();
        });

        let device = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
            .secret_key(iroh::SecretKey::generate())
            .bind()
            .await
            .unwrap();
        let transport = Arc::new(IrohTransport::from_shared_endpoint(
            device.clone(),
            host_id,
            host_addr,
        ));
        let mut inner =
            BridgeInner::remote(host_id.to_string(), transport, Arc::new(AtomicU64::new(0)));
        let first = inner.connect(None).await.unwrap();
        assert_eq!(first.daemon_id, "crashed-daemon");

        // The app's reconnect: bridge_disconnect, then bridge_connect.
        inner.shutdown();
        let again = inner
            .connect(None)
            .await
            .expect("the reconnect reaches the restarted daemon");
        assert_eq!(again.daemon_id, "restarted-daemon");
        inner
            .open_data()
            .await
            .expect("data shares the new connection");
        assert_eq!(inner.connection_status(), (true, true));

        done_tx.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), host_task)
            .await
            .unwrap()
            .unwrap();
        inner.shutdown();
        device.close().await;
        host.close().await;
    }
}
