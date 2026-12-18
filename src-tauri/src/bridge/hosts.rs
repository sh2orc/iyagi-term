use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::State;
use term_contracts::error::{ErrorCode, RpcError};

use super::connection::BridgeError;
use super::state::BridgeState;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostEntry {
    pub host_id: String,
    pub name: String,
    pub direct_addr: String,
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HostView {
    #[serde(flatten)]
    pub host: HostEntry,
    pub control_alive: bool,
    pub data_alive: bool,
    pub daemon_version: Option<String>,
}

fn invalid(message: impl Into<String>) -> RpcError {
    RpcError::new(ErrorCode::InvalidArgument, message)
}

fn unavailable(error: BridgeError) -> RpcError {
    error.into_rpc()
}

fn hosts_path(state: &BridgeState) -> Result<PathBuf, RpcError> {
    Ok(state
        .effective_data_dir()
        .map_err(unavailable)?
        .join("hosts.json"))
}

fn allowed_direct_addr(address: &std::net::SocketAddr) -> bool {
    if address.port() == 0 {
        return false;
    }
    match address.ip() {
        std::net::IpAddr::V4(ip) if ip.is_loopback() => true,
        std::net::IpAddr::V4(ip) => {
            let octets = ip.octets();
            octets[0] == 100 && (64..=127).contains(&octets[1])
        }
        std::net::IpAddr::V6(ip) if ip.is_loopback() => true,
        std::net::IpAddr::V6(ip) => {
            let segments = ip.segments();
            segments[0] == 0xfd7a && segments[1] == 0x115c && segments[2] == 0xa1e0
        }
    }
}

fn validate(entry: &HostEntry) -> Result<(), RpcError> {
    if entry.host_id == "local" || entry.host_id.parse::<iroh::EndpointId>().is_err() {
        return Err(invalid("host_id must be a remote iroh EndpointId"));
    }
    if entry.name.trim().is_empty() || entry.name.chars().count() > 64 {
        return Err(invalid("host name must contain 1..=64 characters"));
    }
    let Ok(address) = entry.direct_addr.parse::<std::net::SocketAddr>() else {
        return Err(invalid("direct_addr must be an IP socket address"));
    };
    if !allowed_direct_addr(&address) {
        return Err(invalid(
            "direct_addr must be a Tailscale or loopback address",
        ));
    }
    if entry.color.len() != 7
        || !entry.color.starts_with('#')
        || !entry.color[1..].chars().all(|c| c.is_ascii_hexdigit())
    {
        return Err(invalid("color must be #rrggbb"));
    }
    Ok(())
}

fn default_color(host_id: &str) -> String {
    const COLORS: [&str; 6] = [
        "#5b8def", "#9b7ede", "#3aa981", "#d98e32", "#d66578", "#3b9aaa",
    ];
    let hash = host_id
        .bytes()
        .fold(0usize, |sum, byte| sum.wrapping_add(byte as usize));
    COLORS[hash % COLORS.len()].into()
}

fn read_entries(path: &Path) -> Result<Vec<HostEntry>, RpcError> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(invalid(format!("hosts read failed: {error}"))),
    };
    if bytes.len() > 256 * 1024 {
        return Err(invalid("hosts file is too large"));
    }
    let entries: Vec<HostEntry> = serde_json::from_slice(&bytes)
        .map_err(|error| invalid(format!("hosts file is invalid: {error}")))?;
    if entries.len() > 64 || entries.iter().any(|entry| validate(entry).is_err()) {
        return Err(invalid("hosts file contains an invalid entry"));
    }
    let mut ids = std::collections::HashSet::new();
    if entries
        .iter()
        .any(|entry| !ids.insert(entry.host_id.clone()))
    {
        return Err(invalid("hosts file contains duplicate host ids"));
    }
    Ok(entries)
}

fn write_entries(path: &Path, entries: &[HostEntry]) -> Result<(), RpcError> {
    let parent = path
        .parent()
        .ok_or_else(|| invalid("hosts path has no parent"))?;
    std::fs::create_dir_all(parent)
        .map_err(|error| invalid(format!("hosts directory failed: {error}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| invalid(format!("hosts directory permissions failed: {error}")))?;
    }
    let bytes = serde_json::to_vec_pretty(entries).map_err(|error| invalid(error.to_string()))?;
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    {
        use std::io::Write as _;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let mut file = options
            .open(&temp)
            .map_err(|error| invalid(format!("hosts write failed: {error}")))?;
        file.write_all(&bytes)
            .map_err(|error| invalid(format!("hosts write failed: {error}")))?;
        file.sync_all()
            .map_err(|error| invalid(format!("hosts sync failed: {error}")))?;
    }
    if let Err(error) = std::fs::rename(&temp, path) {
        let _ = std::fs::remove_file(&temp);
        return Err(invalid(format!("hosts replace failed: {error}")));
    }
    Ok(())
}

/// Validate everything under local control before a one-use code is redeemed.
fn prepare_entry(
    path: &Path,
    host_id: String,
    direct_addr: String,
    name: Option<String>,
) -> Result<(usize, Vec<HostEntry>, bool), RpcError> {
    let mut entries = read_entries(path)?;
    let index = entries
        .iter()
        .position(|item| item.host_id == host_id)
        .unwrap_or(entries.len());
    let existing = entries.get(index);
    let supplied = name
        .filter(|value| !value.trim().is_empty())
        .or_else(|| existing.map(|item| item.name.clone()));
    let has_name = supplied.is_some();
    let entry = HostEntry {
        color: existing.map_or_else(|| default_color(&host_id), |item| item.color.clone()),
        name: supplied.unwrap_or_else(|| host_id.clone()),
        host_id,
        direct_addr,
    };
    validate(&entry)?;
    // Match the host picker's insertion order across invitation renewals and reloads.
    if let Some(current) = entries.get_mut(index) {
        *current = entry;
    } else {
        if entries.len() >= 64 {
            return Err(invalid("host limit reached"));
        }
        entries.push(entry);
    }
    Ok((index, entries, has_name))
}

async fn view(state: &BridgeState, host: HostEntry) -> HostView {
    let connection = state.host(Some(&host.host_id)).await.ok();
    let inner = connection.map(|inner| {
        let guard = inner.try_lock();
        guard.map(|inner| {
            let (control_alive, data_alive) = inner.connection_status();
            (control_alive, data_alive, inner.daemon_version())
        })
    });
    let (control_alive, data_alive, daemon_version) = match inner {
        Some(Ok(values)) => values,
        _ => (false, false, None),
    };
    HostView {
        host,
        control_alive,
        data_alive,
        daemon_version,
    }
}

#[tauri::command]
pub async fn hosts_list(state: State<'_, BridgeState>) -> Result<Vec<HostView>, RpcError> {
    let _guard = state.hosts_file.lock().await;
    let entries = read_entries(&hosts_path(&state)?)?;
    let mut result = Vec::with_capacity(entries.len());
    for entry in entries {
        if state.host(Some(&entry.host_id)).await.is_err() {
            let addr = entry
                .direct_addr
                .parse()
                .map_err(|_| invalid("invalid saved direct_addr"))?;
            let transport = state
                .remote_transport(&entry.host_id, addr)
                .await
                .map_err(unavailable)?;
            state
                .insert_remote(entry.host_id.clone(), transport)
                .await
                .map_err(unavailable)?;
        }
        result.push(view(&state, entry).await);
    }
    Ok(result)
}

#[tauri::command]
pub async fn hosts_add(
    state: State<'_, BridgeState>,
    host_id: String,
    direct_addr: String,
    pairing_code: String,
    name: Option<String>,
) -> Result<HostView, RpcError> {
    let _guard = state.hosts_file.lock().await;
    let path = hosts_path(&state)?;
    let (index, mut entries, has_name) = prepare_entry(&path, host_id, direct_addr, name)?;
    let entry = &mut entries[index];
    let addr = entry
        .direct_addr
        .parse::<std::net::SocketAddr>()
        .map_err(|_| invalid("direct_addr must be an IP socket address"))?;
    if !allowed_direct_addr(&addr) {
        return Err(invalid(
            "direct_addr must be a Tailscale or loopback address",
        ));
    }
    let transport = state
        .remote_transport(&entry.host_id, addr)
        .await
        .map_err(unavailable)?;
    let remote_name = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        term_client::remote::authorize_or_pair(
            transport.as_ref(),
            &entry.host_id,
            &pairing_code,
            &format!("IYAGI · {}", std::env::consts::OS),
        ),
    )
    .await
    .map_err(|_| unavailable(BridgeError::daemon_unavailable("host connection timed out")))?
    .map_err(unavailable)?;
    if !has_name {
        if let Some(name) =
            remote_name.filter(|value| !value.trim().is_empty() && value.chars().count() <= 64)
        {
            entry.name = name;
        }
    }
    let entry = entry.clone();
    write_entries(&path, &entries)?;
    state
        .insert_remote(entry.host_id.clone(), transport)
        .await
        .map_err(unavailable)?;
    Ok(view(&state, entry).await)
}

#[tauri::command]
pub async fn hosts_remove(
    state: State<'_, BridgeState>,
    host_id: String,
) -> Result<bool, RpcError> {
    let _guard = state.hosts_file.lock().await;
    let path = hosts_path(&state)?;
    let mut entries = read_entries(&path)?;
    let before = entries.len();
    entries.retain(|entry| entry.host_id != host_id);
    if entries.len() == before {
        return Ok(false);
    }
    write_entries(&path, &entries)?;
    state.remove_remote(&host_id).await;
    Ok(true)
}

#[tauri::command]
pub async fn hosts_rename(
    state: State<'_, BridgeState>,
    host_id: String,
    name: String,
) -> Result<HostView, RpcError> {
    let _guard = state.hosts_file.lock().await;
    let path = hosts_path(&state)?;
    let mut entries = read_entries(&path)?;
    let entry = entries
        .iter_mut()
        .find(|entry| entry.host_id == host_id)
        .ok_or_else(|| invalid("host is not registered"))?;
    entry.name = name;
    validate(entry)?;
    let entry = entry.clone();
    write_entries(&path, &entries)?;
    Ok(view(&state, entry).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry() -> HostEntry {
        let key = iroh::SecretKey::generate();
        HostEntry {
            host_id: key.public().to_string(),
            name: "ec2".into(),
            direct_addr: "127.0.0.1:47391".into(),
            color: "#5b8def".into(),
        }
    }

    #[test]
    fn persistent_host_entries_round_trip_and_replace_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hosts.json");
        let original = entry();
        write_entries(&path, std::slice::from_ref(&original)).unwrap();
        assert_eq!(read_entries(&path).unwrap(), vec![original.clone()]);
        let mut renamed = original;
        renamed.name = "linux".into();
        write_entries(&path, &[renamed.clone()]).unwrap();
        assert_eq!(read_entries(&path).unwrap(), vec![renamed]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(
                std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn local_preflight_rejects_invalid_names_and_full_registry_before_pairing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hosts.json");
        let host = entry();
        assert!(prepare_entry(
            &path,
            host.host_id.clone(),
            host.direct_addr.clone(),
            Some("x".repeat(65))
        )
        .is_err());
        let entries: Vec<_> = (0..64).map(|_| entry()).collect();
        write_entries(&path, &entries).unwrap();
        assert!(
            prepare_entry(&path, host.host_id.clone(), host.direct_addr.clone(), None).is_err()
        );
        let existing = &entries[0];
        assert!(prepare_entry(
            &path,
            existing.host_id.clone(),
            existing.direct_addr.clone(),
            None
        )
        .is_ok());
        assert_eq!(read_entries(&path).unwrap(), entries);
    }

    #[test]
    fn local_save_failure_can_be_retried_without_corrupting_other_hosts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hosts.json");
        let existing = entry();
        write_entries(&path, std::slice::from_ref(&existing)).unwrap();
        let next = entry();
        let (_, entries, _) =
            prepare_entry(&path, next.host_id.clone(), next.direct_addr.clone(), None).unwrap();
        // Simulate the destination changing after preflight and remote pairing.
        let backup = dir.path().join("hosts.backup");
        std::fs::rename(&path, &backup).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(write_entries(&path, &entries).is_err());
        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(&backup, &path).unwrap();
        assert_eq!(read_entries(&path).unwrap(), vec![existing.clone()]);
        let (_, entries, _) = prepare_entry(&path, next.host_id, next.direct_addr, None).unwrap();
        write_entries(&path, &entries).unwrap();
        assert_eq!(read_entries(&path).unwrap().len(), 2);
        assert!(read_entries(&path).unwrap().contains(&existing));
    }

    #[test]
    fn renewing_an_invitation_keeps_the_host_in_place_after_reload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hosts.json");
        let mut hosts = vec![entry(), entry(), entry()];
        write_entries(&path, &hosts).unwrap();
        hosts[1].direct_addr = "100.64.1.2:47391".into();
        let (index, entries, _) = prepare_entry(
            &path,
            hosts[1].host_id.clone(),
            hosts[1].direct_addr.clone(),
            None,
        )
        .unwrap();
        assert_eq!(index, 1);
        write_entries(&path, &entries).unwrap();
        assert_eq!(read_entries(&path).unwrap(), hosts);
    }

    #[test]
    fn invitation_updates_the_address_without_losing_local_edits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hosts.json");
        let original = entry();
        write_entries(&path, std::slice::from_ref(&original)).unwrap();
        let (index, entries, keep_name) =
            prepare_entry(&path, original.host_id, "100.64.1.2:47391".into(), None).unwrap();
        assert!(keep_name);
        assert_eq!(entries.len(), 1);
        let next = &entries[index];
        assert_eq!(next.name, original.name);
        assert_eq!(next.color, original.color);
        assert_eq!(next.direct_addr, "100.64.1.2:47391");
    }

    #[test]
    fn rejects_secret_like_or_ambiguous_host_shapes() {
        let mut host = entry();
        host.direct_addr = "example.com:47391".into();
        assert!(validate(&host).is_err());
        host.direct_addr = "127.0.0.1:47391".into();
        host.color = "red".into();
        assert!(validate(&host).is_err());
        host.color = "#5b8def".into();
        host.name = " ".into();
        assert!(validate(&host).is_err());
        host.name = "ec2".into();
        host.direct_addr = "8.8.8.8:47391".into();
        assert!(validate(&host).is_err());
        host.direct_addr = "100.64.1.2:47391".into();
        assert!(validate(&host).is_ok());
        host.direct_addr = "[fd7a:115c:a1e0::1]:47391".into();
        assert!(validate(&host).is_ok());
    }
}
