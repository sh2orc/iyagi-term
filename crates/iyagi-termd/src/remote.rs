use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::net::{IpAddr, SocketAddr};
#[cfg(unix)]
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use iroh::{EndpointId, SecretKey};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use term_contracts::rpc::PairHelloResult;

use crate::auth::{PairingCode, RemoteAuthLimiter};
use crate::paths::{atomic_write, Paths};

pub const DEFAULT_REMOTE_PORT: u16 = 47391;
pub use term_contracts::rpc::IROH_ALPN;
const REMOTE_CONFIG_FILE: &str = "remote.json";
const ENDPOINT_KEY_FILE: &str = "endpoint.key";
const DEVICES_FILE: &str = "devices.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RemoteConfig {
    pub enabled: bool,
    pub listen: String,
    pub host_name: String,
}

impl Default for RemoteConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            listen: String::new(),
            host_name: default_host_name(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteDevice {
    pub device_id: String,
    pub name: String,
    pub paired_at_ms: u64,
    pub last_seen_ms: u64,
}

pub struct RemoteStore {
    root: PathBuf,
}

impl RemoteStore {
    pub fn new(paths: &Paths) -> Self {
        Self {
            root: paths.remote_dir(),
        }
    }

    pub fn config_path(&self) -> PathBuf {
        self.root.join(REMOTE_CONFIG_FILE)
    }

    pub fn devices_path(&self) -> PathBuf {
        self.root.join(DEVICES_FILE)
    }

    pub fn endpoint_key_path(&self) -> PathBuf {
        self.root.join(ENDPOINT_KEY_FILE)
    }

    pub fn load_or_create_secret_key(&self) -> io::Result<SecretKey> {
        let path = self.endpoint_key_path();
        match fs::read(&path) {
            Ok(bytes) => {
                let bytes: [u8; 32] = bytes.try_into().map_err(|_| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        "iroh endpoint key must be 32 bytes",
                    )
                })?;
                Ok(SecretKey::from_bytes(&bytes))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let key = SecretKey::generate();
                atomic_write(&path, &key.to_bytes())?;
                Ok(key)
            }
            Err(error) => Err(error),
        }
    }

    pub fn load_config(&self) -> io::Result<RemoteConfig> {
        Ok(read_json(&self.config_path())?.unwrap_or_default())
    }

    pub fn save_config(&self, config: &RemoteConfig) -> io::Result<()> {
        write_json(&self.config_path(), config)
    }

    pub fn load_devices(&self) -> io::Result<Vec<RemoteDevice>> {
        Ok(read_json(&self.devices_path())?.unwrap_or_default())
    }

    pub fn save_devices(&self, devices: &[RemoteDevice]) -> io::Result<()> {
        write_json(&self.devices_path(), devices)
    }
}

fn read_json<T: DeserializeOwned>(path: &PathBuf) -> io::Result<Option<T>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

fn write_json<T: Serialize + ?Sized>(path: &Path, value: &T) -> io::Result<()> {
    let mut bytes = serde_json::to_vec_pretty(value).map_err(io::Error::other)?;
    bytes.push(b'\n');
    atomic_write(path, &bytes)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteListenerStatus {
    Disabled,
    Open(SocketAddr),
    Stopped,
    AddressRejected(String),
    BindFailed(String),
}

struct ListenerStatusState {
    status: RemoteListenerStatus,
    generation: u64,
}

pub(crate) struct RemoteListenerGuard<'a> {
    service: &'a RemoteService,
    generation: u64,
}

impl Drop for RemoteListenerGuard<'_> {
    fn drop(&mut self) {
        let mut current = self
            .service
            .listener_status
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if current.generation == self.generation
            && matches!(current.status, RemoteListenerStatus::Open(_))
        {
            current.status = RemoteListenerStatus::Stopped;
            current.generation = current.generation.wrapping_add(1);
        }
    }
}

struct RemoteInner {
    config: RemoteConfig,
    devices: Vec<RemoteDevice>,
    pairing: Option<PairingCode>,
    next_pairing_ms: u64,
}

pub struct RemoteService {
    store: RemoteStore,
    secret_key: SecretKey,
    inner: Mutex<RemoteInner>,
    listener_status: Mutex<ListenerStatusState>,
    auth_limiter: RemoteAuthLimiter,
    config_watch: tokio::sync::watch::Sender<RemoteConfig>,
}

pub(crate) enum PairAttempt {
    Paired(PairHelloResult),
    Rejected { remaining_attempts: u8 },
}

impl RemoteService {
    pub fn open(paths: &Paths) -> io::Result<Self> {
        let store = RemoteStore::new(paths);
        let config = store.load_config()?;
        let devices = store.load_devices()?;
        let secret_key = store.load_or_create_secret_key()?;
        let config_watch = tokio::sync::watch::channel(config.clone()).0;
        Ok(Self {
            store,
            secret_key,
            inner: Mutex::new(RemoteInner {
                config,
                devices,
                pairing: None,
                next_pairing_ms: 0,
            }),
            listener_status: Mutex::new(ListenerStatusState {
                status: RemoteListenerStatus::Disabled,
                generation: 0,
            }),
            auth_limiter: RemoteAuthLimiter::default(),
            config_watch,
        })
    }

    pub fn host_id(&self) -> EndpointId {
        self.secret_key.public()
    }

    pub(crate) fn secret_key(&self) -> SecretKey {
        self.secret_key.clone()
    }

    pub fn config(&self) -> RemoteConfig {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .config
            .clone()
    }

    pub fn subscribe_config(&self) -> tokio::sync::watch::Receiver<RemoteConfig> {
        self.config_watch.subscribe()
    }

    pub fn set_enabled(&self, enabled: bool, listen: Option<String>) -> io::Result<RemoteConfig> {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let mut config = inner.config.clone();
        config.enabled = enabled;
        if let Some(listen) = listen {
            config.listen = listen;
        }
        self.store.save_config(&config)?;
        // A code must never survive disabling or rebinding the listener.
        inner.pairing = None;
        self.set_listener_status(RemoteListenerStatus::Disabled);
        inner.config = config.clone();
        drop(inner);
        self.config_watch.send_replace(config.clone());
        Ok(config)
    }

    pub fn devices(&self) -> Vec<RemoteDevice> {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .devices
            .clone()
    }

    pub fn revoke(&self, device_id: &EndpointId) -> io::Result<bool> {
        let device_id = device_id.to_string();
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let Some(index) = inner
            .devices
            .iter()
            .position(|device| device.device_id == device_id)
        else {
            return Ok(false);
        };
        let previous = inner.devices.clone();
        inner.devices.remove(index);
        if let Err(error) = self.store.save_devices(&inner.devices) {
            inner.devices = previous;
            return Err(error);
        }
        Ok(true)
    }

    pub fn listener_status(&self) -> RemoteListenerStatus {
        self.listener_status
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .status
            .clone()
    }

    pub(crate) fn set_listener_status(&self, status: RemoteListenerStatus) {
        let mut current = self
            .listener_status
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        current.status = status;
        current.generation = current.generation.wrapping_add(1);
    }

    pub(crate) fn listener_opened(
        &self,
        addr: SocketAddr,
        expected: &RemoteConfig,
    ) -> Option<RemoteListenerGuard<'_>> {
        // Serialize registration with configuration changes. A bind that
        // completed after disable or reconfiguration must not publish Open.
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if !inner.config.enabled || inner.config != *expected {
            return None;
        }
        let mut current = self
            .listener_status
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        current.status = RemoteListenerStatus::Open(addr);
        current.generation = current.generation.wrapping_add(1);
        Some(RemoteListenerGuard {
            service: self,
            generation: current.generation,
        })
    }

    pub fn begin_pairing(&self, now_ms: u64) -> Option<(String, u64, SocketAddr)> {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let RemoteListenerStatus::Open(address) = self.listener_status() else {
            return None;
        };
        if !inner.config.enabled {
            return None;
        }
        let code = generate_pairing_code();
        // Expiry also identifies a cancellation. Concurrent local callers can
        // issue replacements during the same millisecond, even after a cancel.
        let issued_ms = now_ms.max(inner.next_pairing_ms);
        inner.next_pairing_ms = issued_ms.saturating_add(1);
        let pairing = PairingCode::new(code.clone(), issued_ms);
        let expires_at_ms = pairing.expires_at_ms();
        inner.pairing = Some(pairing);
        Some((code, expires_at_ms, address))
    }

    pub fn pairing_expiry(&self, now_ms: u64) -> Option<u64> {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner
            .pairing
            .as_ref()
            .map(PairingCode::expires_at_ms)
            .filter(|&end| end > now_ms)
    }

    pub fn cancel_pairing(&self, expires_at_ms: u64) -> bool {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if inner.pairing.as_ref().map(PairingCode::expires_at_ms) != Some(expires_at_ms) {
            return false;
        }
        inner.pairing = None;
        true
    }

    pub fn pair_at(
        &self,
        device_id: &EndpointId,
        pairing_code: &str,
        device_name: &str,
        now_ms: u64,
    ) -> io::Result<Option<PairHelloResult>> {
        match self.pair_attempt_at(device_id, pairing_code, device_name, now_ms)? {
            PairAttempt::Paired(result) => Ok(Some(result)),
            PairAttempt::Rejected { .. } => Ok(None),
        }
    }

    // Read the remaining budget under the same lock as redemption. A new
    // invitation issued concurrently must not change this attempt's answer.
    pub(crate) fn pair_attempt_at(
        &self,
        device_id: &EndpointId,
        pairing_code: &str,
        device_name: &str,
        now_ms: u64,
    ) -> io::Result<PairAttempt> {
        let device_id_text = device_id.to_string();
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if inner
            .devices
            .iter()
            .any(|device| device.device_id == device_id_text)
        {
            return Ok(PairAttempt::Rejected {
                remaining_attempts: 0,
            });
        }
        let previous_pairing = inner.pairing.clone();
        let Some(pairing) = inner.pairing.as_mut() else {
            return Ok(PairAttempt::Rejected {
                remaining_attempts: 0,
            });
        };
        if let Err(error) = pairing.redeem(pairing_code, now_ms) {
            let remaining_attempts = if error == crate::auth::PairingCodeError::Invalid {
                pairing.remaining_attempts()
            } else {
                inner.pairing = None;
                0
            };
            return Ok(PairAttempt::Rejected { remaining_attempts });
        }
        inner.pairing = None;

        let device = RemoteDevice {
            device_id: device_id_text,
            name: device_name.trim().to_owned(),
            paired_at_ms: now_ms,
            last_seen_ms: now_ms,
        };
        let previous_devices = inner.devices.clone();
        inner.devices.push(device.clone());
        if let Err(error) = self.store.save_devices(&inner.devices) {
            inner.devices = previous_devices;
            inner.pairing = previous_pairing;
            return Err(error);
        }
        Ok(PairAttempt::Paired(PairHelloResult {
            device_id: device.device_id,
            host_id: self.host_id().to_string(),
            host_name: inner.config.host_name.clone(),
        }))
    }

    pub fn authenticate_at(&self, device_id: &EndpointId, now_ms: u64) -> bool {
        let device_id = device_id.to_string();
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let Some(index) = inner
            .devices
            .iter()
            .position(|device| device.device_id == device_id)
        else {
            return false;
        };
        inner.devices[index].last_seen_ms = now_ms;
        // Only the last-seen time is lost: a full disk must not lock out a
        // paired device.
        if let Err(error) = self.store.save_devices(&inner.devices) {
            tracing::warn!(%error, "could not store a remote device's last-seen time");
        }
        true
    }

    pub(crate) fn is_blocked(&self, peer: &EndpointId, now: Instant) -> bool {
        self.auth_limiter.is_blocked(peer, now)
    }

    pub(crate) fn record_auth_failure(&self, peer: &EndpointId, now: Instant) -> bool {
        self.auth_limiter.record_failure(peer, now)
    }
}

fn generate_pairing_code() -> String {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let random = rand::random::<[u8; 5]>();
    let mut buffer = 0u64;
    let mut bits = 0u32;
    let mut code = String::with_capacity(8);
    for byte in random {
        buffer = (buffer << 8) | u64::from(byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            code.push(ALPHABET[((buffer >> bits) & 31) as usize] as char);
        }
    }
    code
}

pub(crate) fn wall_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

pub fn is_tailscale_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let octets = ip.octets();
            octets[0] == 100 && (64..=127).contains(&octets[1])
        }
        IpAddr::V6(ip) => {
            let segments = ip.segments();
            segments[..3] == [0xfd7a, 0x115c, 0xa1e0]
        }
    }
}

pub fn is_allowed_listen_ip(ip: IpAddr) -> bool {
    ip.is_loopback() || is_tailscale_ip(ip)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InterfaceAddress {
    pub name: String,
    pub ip: IpAddr,
}

pub fn resolve_listen_addr(configured: &str) -> io::Result<SocketAddr> {
    let configured = configured.trim();
    if configured.is_empty() {
        return automatic_listen_addr(&tailscale_interface_addresses()?);
    }
    let addr: SocketAddr = configured
        .parse()
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
    if !is_allowed_listen_ip(addr.ip()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("listen address is outside Tailscale and loopback ranges: {addr}"),
        ));
    }
    Ok(addr)
}

fn automatic_listen_addr(addresses: &[InterfaceAddress]) -> io::Result<SocketAddr> {
    let candidates: BTreeSet<IpAddr> = addresses
        .iter()
        .map(|address| address.ip)
        .filter(|ip| is_tailscale_ip(*ip))
        .collect();
    match candidates.len() {
        0 => Err(io::Error::new(
            io::ErrorKind::NotFound,
            "no Tailscale interface address found",
        )),
        1 => Ok(SocketAddr::new(
            *candidates.first().expect("one candidate"),
            DEFAULT_REMOTE_PORT,
        )),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "multiple Tailscale interface addresses found; configure listen explicitly",
        )),
    }
}

#[cfg(unix)]
pub fn tailscale_interface_addresses() -> io::Result<Vec<InterfaceAddress>> {
    use std::ffi::CStr;
    use std::ptr;

    let mut head = ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut head) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let _guard = IfAddrsGuard(head);
    let mut addresses = Vec::new();
    let mut current = head;
    while !current.is_null() {
        let entry = unsafe { &*current };
        if !entry.ifa_name.is_null()
            && !entry.ifa_addr.is_null()
            && entry.ifa_flags & (libc::IFF_UP as libc::c_uint) != 0
        {
            let ip = unsafe { ip_from_sockaddr(entry.ifa_addr) };
            if let Some(ip) = ip.filter(|ip| is_tailscale_ip(*ip)) {
                let name = unsafe { CStr::from_ptr(entry.ifa_name) }
                    .to_string_lossy()
                    .into_owned();
                addresses.push(InterfaceAddress { name, ip });
            }
        }
        current = entry.ifa_next;
    }
    addresses.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.ip.cmp(&b.ip)));
    addresses.dedup();
    Ok(addresses)
}

#[cfg(windows)]
pub fn tailscale_interface_addresses() -> io::Result<Vec<InterfaceAddress>> {
    let networks = sysinfo::Networks::new_with_refreshed_list();
    let mut addresses = Vec::new();
    for (name, network) in &networks {
        for subnet in network.ip_networks() {
            if is_tailscale_ip(subnet.addr) {
                addresses.push(InterfaceAddress {
                    name: name.clone(),
                    ip: subnet.addr,
                });
            }
        }
    }
    Ok(addresses)
}

#[cfg(not(any(unix, windows)))]
pub fn tailscale_interface_addresses() -> io::Result<Vec<InterfaceAddress>> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "Tailscale interface discovery is not supported on this platform",
    ))
}

#[cfg(unix)]
struct IfAddrsGuard(*mut libc::ifaddrs);

#[cfg(unix)]
impl Drop for IfAddrsGuard {
    fn drop(&mut self) {
        unsafe { libc::freeifaddrs(self.0) };
    }
}

#[cfg(unix)]
unsafe fn ip_from_sockaddr(addr: *const libc::sockaddr) -> Option<IpAddr> {
    match unsafe { (*addr).sa_family as i32 } {
        libc::AF_INET => {
            let addr = unsafe { &*(addr as *const libc::sockaddr_in) };
            Some(IpAddr::V4(Ipv4Addr::from(
                addr.sin_addr.s_addr.to_ne_bytes(),
            )))
        }
        libc::AF_INET6 => {
            let addr = unsafe { &*(addr as *const libc::sockaddr_in6) };
            Some(IpAddr::V6(Ipv6Addr::from(addr.sin6_addr.s6_addr)))
        }
        _ => None,
    }
}

#[cfg(unix)]
fn default_host_name() -> String {
    let mut buffer = [0u8; 256];
    let result = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len() - 1) };
    if result == 0 {
        let len = buffer
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(buffer.len());
        let name = String::from_utf8_lossy(&buffer[..len]).trim().to_owned();
        if !name.is_empty() {
            return name;
        }
    }
    "iyagi-host".to_owned()
}

#[cfg(not(unix))]
fn default_host_name() -> String {
    std::env::var("COMPUTERNAME")
        .ok()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "iyagi-host".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn interface(name: &str, ip: &str) -> InterfaceAddress {
        InterfaceAddress {
            name: name.to_owned(),
            ip: ip.parse().expect("IP address"),
        }
    }

    #[test]
    fn address_filter_accepts_only_tailscale_and_loopback() {
        for ip in [
            "100.64.0.0",
            "100.100.10.20",
            "100.127.255.255",
            "127.0.0.1",
            "127.0.0.53",
            "fd7a:115c:a1e0::1",
            "fd7a:115c:a1e0:ffff::1",
            "::1",
        ] {
            assert!(
                is_allowed_listen_ip(ip.parse().expect("IP address")),
                "{ip}"
            );
        }
        for ip in [
            "0.0.0.0",
            "100.63.255.255",
            "100.128.0.0",
            "10.0.0.1",
            "192.168.1.2",
            "::",
            "fd7a:115c:a1df:ffff::1",
            "fd7a:115c:a1e1::1",
            "2001:4860:4860::8888",
        ] {
            assert!(
                !is_allowed_listen_ip(ip.parse().expect("IP address")),
                "{ip}"
            );
        }
        assert!(!is_tailscale_ip("127.0.0.1".parse().expect("loopback")));
        assert!(!is_tailscale_ip("::1".parse().expect("loopback")));
    }

    #[test]
    fn configured_listen_address_is_validated() {
        assert_eq!(
            resolve_listen_addr("100.100.1.2:47391").expect("Tailscale address"),
            "100.100.1.2:47391".parse().expect("socket address")
        );
        assert_eq!(
            resolve_listen_addr("127.0.0.1:0").expect("loopback address"),
            "127.0.0.1:0".parse().expect("socket address")
        );
        assert!(resolve_listen_addr("192.168.1.2:47391").is_err());
        assert!(resolve_listen_addr("not-an-address").is_err());
    }

    #[test]
    fn automatic_listen_requires_one_unique_tailscale_address() {
        assert_eq!(
            automatic_listen_addr(&[]).expect_err("no candidate").kind(),
            io::ErrorKind::NotFound
        );
        assert_eq!(
            automatic_listen_addr(&[interface("tailscale0", "100.100.1.2")])
                .expect("one candidate"),
            "100.100.1.2:47391".parse().expect("socket address")
        );
        assert_eq!(
            automatic_listen_addr(&[
                interface("utun3", "100.100.1.2"),
                interface("utun4", "100.100.1.2"),
            ])
            .expect("duplicate address"),
            "100.100.1.2:47391".parse().expect("socket address")
        );
        assert_eq!(
            automatic_listen_addr(&[
                interface("utun3", "100.100.1.2"),
                interface("utun4", "100.100.1.3"),
            ])
            .expect_err("ambiguous candidates")
            .kind(),
            io::ErrorKind::InvalidInput
        );
    }

    #[test]
    fn config_devices_and_identity_round_trip_with_private_permissions() {
        let temp = tempfile::tempdir().expect("tempdir");
        let paths = Paths::init(temp.path()).expect("paths");
        let store = RemoteStore::new(&paths);
        let mut config = store.load_config().expect("default config");
        assert!(!config.enabled);
        assert!(config.listen.is_empty());
        assert!(!config.host_name.is_empty());
        let key = store.load_or_create_secret_key().expect("endpoint key");
        assert_eq!(
            store
                .load_or_create_secret_key()
                .expect("reload endpoint key")
                .public(),
            key.public()
        );

        config.enabled = true;
        config.listen = "100.100.1.2:47391".to_owned();
        store.save_config(&config).expect("save config");
        let devices = vec![RemoteDevice {
            device_id: SecretKey::generate().public().to_string(),
            name: "macbook".to_owned(),
            paired_at_ms: 100,
            last_seen_ms: 200,
        }];
        store.save_devices(&devices).expect("save devices");

        assert_eq!(store.load_config().expect("reload config"), config);
        assert_eq!(store.load_devices().expect("reload devices"), devices);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(paths.remote_dir())
                    .expect("remote directory")
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
            for path in [
                store.config_path(),
                store.devices_path(),
                store.endpoint_key_path(),
            ] {
                assert_eq!(
                    fs::metadata(path)
                        .expect("remote file")
                        .permissions()
                        .mode()
                        & 0o777,
                    0o600
                );
            }
        }
    }

    #[test]
    fn malformed_remote_files_are_reported() {
        let temp = tempfile::tempdir().expect("tempdir");
        let paths = Paths::init(temp.path()).expect("paths");
        let store = RemoteStore::new(&paths);
        fs::write(store.config_path(), b"{not json").expect("write malformed config");
        assert_eq!(
            store.load_config().expect_err("malformed config").kind(),
            io::ErrorKind::InvalidData
        );
        fs::write(store.devices_path(), b"{}").expect("write malformed devices");
        assert_eq!(
            store.load_devices().expect_err("malformed devices").kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn system_interface_scan_returns_only_tailscale_addresses() {
        let addresses = tailscale_interface_addresses().expect("scan system interfaces");
        for address in addresses {
            assert!(!address.name.is_empty());
            assert!(is_tailscale_ip(address.ip));
        }
    }

    fn remote_service() -> (tempfile::TempDir, RemoteService) {
        let temp = tempfile::tempdir().expect("tempdir");
        let paths = Paths::init(temp.path()).expect("paths");
        let service = RemoteService::open(&paths).expect("remote service");
        (temp, service)
    }

    #[test]
    fn listener_guard_only_clears_its_own_registration() {
        let (_temp, service) = remote_service();
        let addr: SocketAddr = "127.0.0.1:47391".parse().unwrap();
        let config = service.set_enabled(true, Some(addr.to_string())).unwrap();
        let old = service.listener_opened(addr, &config).unwrap();
        let replacement = service.listener_opened(addr, &config).unwrap();
        drop(old);
        assert_eq!(service.listener_status(), RemoteListenerStatus::Open(addr));
        drop(replacement);
        assert_eq!(service.listener_status(), RemoteListenerStatus::Stopped);

        let disabled = service.listener_opened(addr, &config).unwrap();
        service.set_listener_status(RemoteListenerStatus::Disabled);
        drop(disabled);
        assert_eq!(service.listener_status(), RemoteListenerStatus::Disabled);
    }

    #[test]
    fn stale_bind_cannot_publish_after_disable_or_reconfigure() {
        let (_temp, service) = remote_service();
        let addr: SocketAddr = "127.0.0.1:47391".parse().unwrap();
        let old = service.set_enabled(true, Some(addr.to_string())).unwrap();
        service.set_enabled(false, None).unwrap();
        service.set_listener_status(RemoteListenerStatus::Disabled);
        assert!(service.listener_opened(addr, &old).is_none());
        assert_eq!(service.listener_status(), RemoteListenerStatus::Disabled);

        let replacement = service
            .set_enabled(true, Some("127.0.0.1:47392".to_string()))
            .unwrap();
        assert!(service.listener_opened(addr, &old).is_none());
        let replacement_addr = "127.0.0.1:47392".parse().unwrap();
        let guard = service
            .listener_opened(replacement_addr, &replacement)
            .unwrap();
        assert_eq!(
            service.listener_status(),
            RemoteListenerStatus::Open(replacement_addr)
        );
        drop(guard);
    }

    fn begin_test_pairing(service: &RemoteService) -> (String, u64) {
        let addr = "127.0.0.1:47391";
        service.set_enabled(true, Some(addr.into())).unwrap();
        service.set_listener_status(RemoteListenerStatus::Open(addr.parse().unwrap()));
        let (code, end, _) = service.begin_pairing(1_000).unwrap();
        (code, end)
    }

    #[test]
    fn invitations_require_an_open_listener_and_end_on_disable() {
        let (_temp, service) = remote_service();
        assert!(service.begin_pairing(1_000).is_none());
        let (code, end) = begin_test_pairing(&service);
        assert_eq!(service.pairing_expiry(1_001), Some(end));
        service.set_enabled(false, None).unwrap();
        assert_eq!(service.pairing_expiry(1_002), None);
        assert!(service
            .pair_at(&SecretKey::generate().public(), &code, "phone", 1_003)
            .unwrap()
            .is_none());
    }

    #[test]
    fn stale_cancel_does_not_clear_a_replacement_invitation() {
        let (_temp, service) = remote_service();
        let (_, first) = begin_test_pairing(&service);
        let (code, second, _) = service.begin_pairing(1_000).unwrap();
        assert_ne!(first, second);
        assert!(!service.cancel_pairing(first));
        assert_eq!(service.pairing_expiry(1_002), Some(second));
        assert!(service.cancel_pairing(second));
        assert!(service
            .pair_at(&SecretKey::generate().public(), &code, "phone", 1_003)
            .unwrap()
            .is_none());
    }

    #[test]
    fn pairing_is_single_use_and_registers_the_transport_endpoint_id() {
        let (temp, service) = remote_service();
        let device_id = SecretKey::generate().public();
        let other_device = SecretKey::generate().public();
        let (code, expires_at_ms) = begin_test_pairing(&service);
        assert_eq!(code.len(), 8);
        assert!(code
            .bytes()
            .all(|byte| b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".contains(&byte)));
        assert_eq!(expires_at_ms, 1_000 + crate::auth::PAIRING_CODE_TTL_MS);
        let paired = service
            .pair_at(&device_id, &code, "macbook", 1_001)
            .expect("pairing write")
            .expect("valid pairing code");
        assert_eq!(paired.host_id, service.host_id().to_string());
        assert_eq!(paired.device_id, device_id.to_string());
        assert!(service
            .pair_at(&other_device, &code, "phone", 1_002)
            .expect("write")
            .is_none());
        assert!(service.authenticate_at(&device_id, 2_000));
        assert!(!service.authenticate_at(&other_device, 2_001));

        let paths = Paths::init(temp.path()).expect("paths");
        let devices = RemoteStore::new(&paths)
            .load_devices()
            .expect("stored devices");
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].device_id, device_id.to_string());
        assert_eq!(devices[0].last_seen_ms, 2_000);
        let stored = fs::read_to_string(paths.remote_dir().join("devices.json")).expect("JSON");
        assert!(!stored.contains("token"));
        let reopened = RemoteService::open(&paths).expect("reopen service");
        assert_eq!(reopened.host_id(), service.host_id());
        assert!(reopened.authenticate_at(&device_id, 2_002));
    }

    #[test]
    fn a_paired_device_connects_when_its_last_seen_time_cannot_be_saved() {
        let (temp, service) = remote_service();
        let device_id = SecretKey::generate().public();
        let (code, _) = begin_test_pairing(&service);
        service
            .pair_at(&device_id, &code, "phone", 1_001)
            .expect("pairing write")
            .expect("paired");
        // A directory in the file's place makes every save fail.
        let path = Paths::init(temp.path())
            .expect("paths")
            .remote_dir()
            .join("devices.json");
        fs::remove_file(&path).expect("remove the device list");
        fs::create_dir(&path).expect("block the device list");
        assert!(service.store.save_devices(&service.devices()).is_err());
        assert!(service.authenticate_at(&device_id, 2_000));
    }

    #[test]
    fn pairing_service_enforces_expiry_and_five_failure_discard() {
        let (_temp, expired) = remote_service();
        let expired_device = SecretKey::generate().public();
        let (code, expires_at_ms) = begin_test_pairing(&expired);
        assert!(expired
            .pair_at(&expired_device, &code, "phone", expires_at_ms)
            .expect("write")
            .is_none());

        let (_temp, discarded) = remote_service();
        let discarded_device = SecretKey::generate().public();
        let (code, _) = begin_test_pairing(&discarded);
        for offset in 0..5 {
            assert!(discarded
                .pair_at(&discarded_device, "BADBADBA", "phone", 1_001 + offset)
                .expect("write")
                .is_none());
        }
        assert!(discarded
            .pair_at(&discarded_device, &code, "phone", 1_010)
            .expect("write")
            .is_none());
    }

    #[test]
    fn config_updates_persist_and_notify_the_listener() {
        let (temp, service) = remote_service();
        let updates = service.subscribe_config();
        let config = service
            .set_enabled(true, Some("127.0.0.1:47391".to_owned()))
            .expect("enable");
        assert!(config.enabled);
        assert_eq!(config.listen, "127.0.0.1:47391");
        assert!(updates.has_changed().expect("watch connected"));
        let paths = Paths::init(temp.path()).expect("paths");
        assert_eq!(
            RemoteStore::new(&paths).load_config().expect("saved"),
            config
        );
        let disabled = service.set_enabled(false, None).expect("disable");
        assert!(!disabled.enabled);
        assert_eq!(disabled.listen, config.listen);
    }

    #[test]
    fn revoke_removes_the_endpoint_and_blocks_future_auth() {
        let (_temp, service) = remote_service();
        let device_id = SecretKey::generate().public();
        let (code, _) = begin_test_pairing(&service);
        service
            .pair_at(&device_id, &code, "phone", 1_001)
            .expect("pairing write")
            .expect("paired");
        assert!(service.revoke(&device_id).expect("revoke"));
        assert!(!service.revoke(&device_id).expect("already revoked"));
        assert!(service.devices().is_empty());
        assert!(!service.authenticate_at(&device_id, 2_000));
    }
}
