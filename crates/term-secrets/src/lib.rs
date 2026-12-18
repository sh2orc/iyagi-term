//! Local authenticated encryption. This store never calls an OS keychain.
//! The random key and ciphertext live in owner-only files, outside settings.
//!
//! Shared by the Tauri shell (Z.ai and Kimi Code key settings) and by
//! `iyagi-termd` (resolves keys at launch time). Both sides open the
//! same `<data_dir>/secrets/` directory; the on-disk format
//! (`FORMAT`/per-slot context/`LIMIT`) is frozen so ciphertext written by an
//! older app build still decrypts here.
#[cfg(unix)]
use std::fs::File;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::rand::{SecureRandom, SystemRandom};
use zeroize::Zeroizing;

pub(crate) const FORMAT: &[u8] = b"IYAGI-SECRET-1\0";
const CONTEXT: &[u8] = b"iyagi:zai-coding-plan-api-key:v1";
const KIMI_CODE_CONTEXT: &[u8] = b"iyagi:kimi-code-api-key:v1";
const MINIMAX_CONTEXT: &[u8] = b"iyagi:minimax-m-plan-api-key:v1";
const IROH_ENDPOINT_CONTEXT: &[u8] = b"iyagi:iroh-endpoint-key:v1";
const AUTOMATION_AI_CONTEXT: &[u8] = b"iyagi:automation-ai-api-key:v1";
pub(crate) const LIMIT: u64 = 4096;
static ACCESS: Mutex<()> = Mutex::new(());

pub mod pool;
pub use pool::{KeyPoolStore, PoolKeyInfo};

pub struct LocalSecretStore {
    directory: PathBuf,
    file_name: String,
    context: Vec<u8>,
    max_secret_bytes: usize,
}

impl LocalSecretStore {
    pub fn new(data_dir: &Path) -> Self {
        Self::slot(data_dir, "zai.enc", CONTEXT)
    }

    pub fn kimi_code(data_dir: &Path) -> Self {
        Self::slot(data_dir, "kimi-code.enc", KIMI_CODE_CONTEXT)
    }

    /// MiniMax M Plan subscription key (usage gauge and `ccm`).
    pub fn minimax(data_dir: &Path) -> Self {
        Self::slot(data_dir, "minimax.enc", MINIMAX_CONTEXT)
    }

    pub fn automation_ai(data_dir: &Path) -> Self {
        Self::slot(data_dir, "automation-ai.enc", AUTOMATION_AI_CONTEXT)
    }

    /// 각 자동 입력 키는 별도 파일에 두고 암호문도 그 슬롯에서만 열 수 있게 한다.
    pub fn automation_ai_endpoint(data_dir: &Path, id: uuid::Uuid) -> Self {
        let mut store = Self::automation_ai(data_dir);
        store.file_name = format!("automation-ai-{id}.enc");
        store.context.extend_from_slice(id.as_bytes());
        store.max_secret_bytes = 4096;
        store
    }

    pub fn iroh_endpoint(data_dir: &Path) -> Self {
        Self::slot(data_dir, "iroh-endpoint.enc", IROH_ENDPOINT_CONTEXT)
    }

    /// The encrypted value includes both the escaped key and its immutable destination.
    pub fn mission_connection(data_dir: &Path, id: uuid::Uuid) -> Self {
        let mut store = Self::slot(data_dir, "mission.enc", b"iyagi:mission-connection:v1");
        store.file_name = format!("mission-{id}.enc");
        store.context.extend_from_slice(id.as_bytes());
        store.max_secret_bytes = 16 * 1024;
        store
    }

    fn slot(data_dir: &Path, file_name: &'static str, context: &'static [u8]) -> Self {
        Self {
            directory: data_dir.join("secrets"),
            file_name: file_name.into(),
            context: context.into(),
            max_secret_bytes: 1024,
        }
    }

    fn path(&self) -> PathBuf {
        self.directory.join(&self.file_name)
    }

    pub fn read(&self) -> Result<Option<String>, &'static str> {
        let _guard = ACCESS.lock().map_err(|_| "credential_store_error")?;
        let limit =
            LIMIT.max((self.max_secret_bytes + FORMAT.len() + 12 + AES_256_GCM.tag_len()) as u64);
        let Some(bytes) = read_private_limited(&self.path(), limit)? else {
            return Ok(None);
        };
        let key = load_master_key(&self.directory)?;
        if !bytes.starts_with(FORMAT) || bytes.len() < FORMAT.len() + 12 + AES_256_GCM.tag_len() {
            return Err("credential_store_error");
        }
        let nonce: [u8; 12] = bytes[FORMAT.len()..FORMAT.len() + 12]
            .try_into()
            .map_err(|_| "credential_store_error")?;
        // The in-place open turns this buffer into plaintext; wipe it on drop
        // so the only surviving copy is the one handed to the caller.
        let mut ciphertext = Zeroizing::new(bytes[FORMAT.len() + 12..].to_vec());
        let plain = cipher(&key)?
            .open_in_place(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(self.context.as_slice()),
                ciphertext.as_mut_slice(),
            )
            .map_err(|_| "credential_store_error")?;
        let secret = String::from_utf8(plain.to_vec()).map_err(|_| "credential_store_error")?;
        Ok(Some(secret))
    }

    /// [`Self::read`] with the plaintext wrapped in [`Zeroizing`] so it is
    /// wiped from memory when the caller drops it. The daemon's launch path
    /// uses this: the token must only ever live in the child's env map.
    pub fn read_zeroizing(&self) -> Result<Option<Zeroizing<String>>, &'static str> {
        // `String` moves by pointer, so wrapping here leaves no stray copy.
        self.read().map(|secret| secret.map(Zeroizing::new))
    }

    pub fn write(&self, secret: &str) -> Result<(), &'static str> {
        let _guard = ACCESS.lock().map_err(|_| "credential_store_error")?;
        if secret.is_empty() || secret.len() > self.max_secret_bytes {
            return Err("api_key_invalid");
        }
        prepare_directory(&self.directory)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            // 권한이 열린 암호문은 교체하지 않는다. 폐기는 계속 허용한다.
            if private_entry_metadata(&self.path())?.is_some_and(|meta| meta.mode() & 0o077 != 0) {
                return Err("credential_store_error");
            }
        }
        ensure_master_key(&self.directory)?;
        let key = load_master_key(&self.directory)?;
        let mut nonce = [0u8; 12];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| "credential_store_error")?;
        let mut encrypted = secret.as_bytes().to_vec();
        cipher(&key)?
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(self.context.as_slice()),
                &mut encrypted,
            )
            .map_err(|_| "credential_store_error")?;
        let mut envelope = FORMAT.to_vec();
        envelope.extend_from_slice(&nonce);
        envelope.extend_from_slice(&encrypted);
        let temp = write_private_temp(&self.directory, &envelope)?;
        let result = fs::rename(&temp, self.path());
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result.map_err(|_| "credential_store_error")
    }

    pub fn remove(&self) -> Result<(), &'static str> {
        self.remove_if_present().map(|_| ())
    }

    /// 키체인을 쓸 수 없을 때 실제로 로컬 키를 지웠는지 구분한다.
    pub fn remove_if_present(&self) -> Result<bool, &'static str> {
        let _guard = ACCESS.lock().map_err(|_| "credential_store_error")?;
        #[cfg(unix)]
        if !private_entry_exists(&self.path())? {
            return Ok(false);
        }
        match fs::remove_file(self.path()) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(_) => Err("credential_store_error"),
        }
    }
}

#[cfg(unix)]
fn owned_by_user(metadata: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    // SAFETY: geteuid has no arguments or preconditions.
    metadata.uid() == unsafe { libc::geteuid() }
}

#[cfg(unix)]
fn open_directory(directory: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(directory)
}

fn prepare_directory(directory: &Path) -> Result<(), &'static str> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .recursive(true)
        .create(directory)
        .map_err(|_| "credential_store_error")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Set permissions on the verified directory itself, never a link target.
        let dir = open_directory(directory).map_err(|_| "credential_store_error")?;
        if !owned_by_user(&dir.metadata().map_err(|_| "credential_store_error")?) {
            return Err("credential_store_error");
        }
        dir.set_permissions(fs::Permissions::from_mode(0o700))
            .map_err(|_| "credential_store_error")?;
    }
    Ok(())
}

#[cfg(unix)]
fn private_entry_exists(path: &Path) -> Result<bool, &'static str> {
    Ok(private_entry_metadata(path)?.is_some())
}

#[cfg(unix)]
fn private_entry_metadata(path: &Path) -> Result<Option<fs::Metadata>, &'static str> {
    use std::os::unix::fs::MetadataExt;
    let directory = path.parent().ok_or("credential_store_error")?;
    let dir = match open_directory(directory) {
        Ok(dir) => dir,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("credential_store_error"),
    };
    let metadata = dir.metadata().map_err(|_| "credential_store_error")?;
    if !owned_by_user(&metadata) || metadata.mode() & 0o077 != 0 {
        return Err("credential_store_error");
    }
    match fs::symlink_metadata(path) {
        // Publishing master.key briefly leaves the temporary hard link in place.
        Ok(meta)
            if meta.is_file()
                && owned_by_user(&meta)
                && (meta.nlink() == 1
                    || path.file_name() == Some(std::ffi::OsStr::new("master.key"))) =>
        {
            Ok(Some(meta))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        _ => Err("credential_store_error"),
    }
}

/// master.key로 암호화하는 저장소 파일(단일 키, 키 풀).
const MASTER_KEY_USERS: [&str; 6] = [
    "zai.enc",
    "keys.enc",
    "kimi-code.enc",
    "minimax.enc",
    "iroh-endpoint.enc",
    "automation-ai.enc",
];

/// 더는 쓰지 않는 슬롯. 0.1.8의 Kimi Open Platform(종량제) 키가 여기 남는다.
const RETIRED_SLOTS: [&str; 1] = ["kimi-open-platform.enc"];

/// 은퇴한 슬롯의 암호문을 지운다. 없으면 아무것도 하지 않는다.
pub fn remove_retired_slots(data_dir: &Path) {
    let _guard = ACCESS.lock();
    for file in RETIRED_SLOTS {
        let path = data_dir.join("secrets").join(file);
        #[cfg(unix)]
        if private_entry_exists(&path) != Ok(true) {
            continue;
        }
        let _ = fs::remove_file(path);
    }
}

/// master.key가 없으면 만든다. **이미 암호문([`MASTER_KEY_USERS`] 중
/// 하나)이 있는데 키가 없는 상태에서는 새 키를 만들지 않는다** — 그렇게
/// 만들면 옛 암호문을 영영 못 여는 상태가 되므로 오류로 지킨다.
pub(crate) fn ensure_master_key(directory: &Path) -> Result<(), &'static str> {
    let key_path = directory.join("master.key");
    if key_path.exists() {
        return Ok(());
    }
    // 같은 master.key를 쓰는 저장소 어느 쪽이든 암호문이 남아 있으면 새 키를
    // 만들지 않는다 — 만들면 그 암호문은 영구히 열 수 없게 된다.
    // 끊어진 링크나 조회 오류를 빈 슬롯으로 간주하지 않는다.
    for file in MASTER_KEY_USERS {
        match fs::symlink_metadata(directory.join(file)) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            _ => return Err("credential_store_error"),
        }
    }
    if fs::read_dir(directory)
        .map_err(|_| "credential_store_error")?
        .any(|entry| {
            entry.map_or(true, |entry| {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                (name.starts_with("automation-ai-") || name.starts_with("mission-"))
                    && name.ends_with(".enc")
            })
        })
    {
        return Err("credential_store_error");
    }
    let mut key = [0u8; 32];
    SystemRandom::new()
        .fill(&mut key)
        .map_err(|_| "credential_store_error")?;
    let temp = write_private_temp(directory, &key)?;
    // Publish a complete key without overwriting a concurrent creator.
    let result = fs::hard_link(&temp, &key_path);
    let _ = fs::remove_file(&temp);
    if let Err(error) = result {
        if error.kind() != std::io::ErrorKind::AlreadyExists {
            return Err("credential_store_error");
        }
    }
    Ok(())
}

/// 디렉터리의 master.key(32바이트). 풀 저장소(`pool.rs`)가 같은 키를
/// 다른 AEAD 컨텍스트로 재사용한다.
pub(crate) fn load_master_key(directory: &Path) -> Result<[u8; 32], &'static str> {
    read_private(&directory.join("master.key"))?
        .ok_or("credential_store_error")?
        .try_into()
        .map_err(|_| "credential_store_error")
}

/// 0600 temp 파일 쓰기 + rename 공개 직전까지(호출자가 rename한다).
pub(crate) fn write_private_temp(directory: &Path, bytes: &[u8]) -> Result<PathBuf, &'static str> {
    let path = directory.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // 생성 시 umask가 제거한 소유자 권한을 게시 전에 복원한다.
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(bytes)?;
        file.sync_all()
    })();
    if result.is_err() {
        let _ = fs::remove_file(&path);
    }
    result
        .map(|()| path)
        .map_err(|_: std::io::Error| "credential_store_error")
}

pub(crate) fn cipher(key: &[u8; 32]) -> Result<LessSafeKey, &'static str> {
    UnboundKey::new(&AES_256_GCM, key)
        .map(LessSafeKey::new)
        .map_err(|_| "credential_store_error")
}

pub(crate) fn read_private(path: &Path) -> Result<Option<Vec<u8>>, &'static str> {
    read_private_limited(path, LIMIT)
}

#[cfg(unix)]
fn valid_private_links(path: &Path, file: &File, meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    if meta.nlink() == 1 {
        return true;
    }
    if meta.nlink() != 2 || path.file_name() != Some(std::ffi::OsStr::new("master.key")) {
        return false;
    }
    // ensure_master_key publishes the key from a private .<uuid>.tmp file.
    let Some(entries) = path.parent().and_then(|dir| fs::read_dir(dir).ok()) else {
        return false;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(id) = name
            .to_str()
            .and_then(|s| s.strip_prefix('.')?.strip_suffix(".tmp"))
        else {
            continue;
        };
        // Only the canonical v4 names generated by write_private_temp qualify.
        let Ok(parsed) = uuid::Uuid::try_parse(id) else {
            continue;
        };
        if parsed.get_version() == Some(uuid::Version::Random)
            && parsed.get_variant() == uuid::Variant::RFC4122
            && parsed.to_string() == id
            && entry
                .metadata()
                .is_ok_and(|other| other.dev() == meta.dev() && other.ino() == meta.ino())
        {
            return true;
        }
    }
    // The publisher may have removed the temporary name during the scan.
    file.metadata().is_ok_and(|current| current.nlink() == 1)
}

/// [`read_private`] with a caller-chosen byte cap(풀 저장소는 항목 수가 많아
/// 더 큰 상한을 쓴다 — 09 §4).
pub(crate) fn read_private_limited(
    path: &Path,
    limit: u64,
) -> Result<Option<Vec<u8>>, &'static str> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        if !private_entry_exists(path)? {
            return Ok(None);
        }
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("credential_store_error"),
    };
    let metadata = file.metadata().map_err(|_| "credential_store_error")?;
    if !metadata.is_file() || metadata.len() > limit {
        return Err("credential_store_error");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if !owned_by_user(&metadata)
            || metadata.permissions().mode() & 0o077 != 0
            || !valid_private_links(path, &file, &metadata)
        {
            return Err("credential_store_error");
        }
    }
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "credential_store_error")?;
    if bytes.len() > limit as usize {
        return Err("credential_store_error");
    }
    Ok(Some(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_status_is_read_only() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSecretStore::new(dir.path());
        assert_eq!(store.read().unwrap(), None);
        assert!(store.read_zeroizing().unwrap().is_none());
        store.remove().unwrap();
        assert!(!dir.path().join("secrets").exists());
    }

    #[test]
    fn automation_endpoint_keys_are_isolated_and_support_the_full_key_limit() {
        let dir = tempfile::tempdir().unwrap();
        let a = LocalSecretStore::automation_ai_endpoint(dir.path(), uuid::Uuid::new_v4());
        let b = LocalSecretStore::automation_ai_endpoint(dir.path(), uuid::Uuid::new_v4());
        let key = "a".repeat(4096);
        a.write(&key).unwrap();
        b.write("other").unwrap();
        assert_eq!(a.read().unwrap().as_deref(), Some(key.as_str()));
        assert_eq!(b.read().unwrap().as_deref(), Some("other"));
        fs::copy(a.path(), b.path()).unwrap();
        assert!(b.read().is_err());
        assert!(b.remove_if_present().unwrap());
        assert!(!b.remove_if_present().unwrap());
        fs::remove_file(a.directory.join("master.key")).unwrap();
        assert!(b.write("another").is_err());
        assert!(!a.directory.join("master.key").exists());
    }

    #[test]
    fn mission_credentials_are_bound_to_one_endpoint_and_protect_the_master_key() {
        let dir = tempfile::tempdir().unwrap();
        let a = LocalSecretStore::mission_connection(dir.path(), uuid::Uuid::new_v4());
        let b = LocalSecretStore::mission_connection(dir.path(), uuid::Uuid::new_v4());
        a.write("test-connection").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for path in [a.path(), a.directory.join("master.key")] {
                assert_eq!(
                    fs::metadata(path).unwrap().permissions().mode() & 0o777,
                    0o600
                );
            }
            assert_eq!(
                fs::metadata(&a.directory).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        fs::copy(a.path(), b.path()).unwrap();
        assert!(b.read().is_err());
        fs::remove_file(a.directory.join("master.key")).unwrap();
        assert!(LocalSecretStore::automation_ai(dir.path())
            .write("another")
            .is_err());
        assert!(!a.directory.join("master.key").exists());
    }

    #[test]
    #[cfg(unix)]
    fn mission_storage_rejects_a_redirected_secrets_directory() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let root = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4();
        let original = LocalSecretStore::mission_connection(other.path(), id);
        original.write("test-connection").unwrap();
        let redirected = LocalSecretStore::mission_connection(root.path(), id);
        symlink(&original.directory, &redirected.directory).unwrap();
        assert!(redirected.read().is_err());
        assert!(redirected.remove_if_present().is_err());
        fs::set_permissions(&original.directory, fs::Permissions::from_mode(0o750)).unwrap();
        assert!(redirected.write("replacement").is_err());
        assert_eq!(
            fs::metadata(&original.directory)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o750
        );
        assert!(original.read().is_err());
        fs::set_permissions(&original.directory, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(original.read().unwrap().as_deref(), Some("test-connection"));
    }

    #[test]
    #[cfg(unix)]
    fn mission_storage_rejects_linked_or_public_files() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let root = tempfile::tempdir().unwrap();
        let store = LocalSecretStore::mission_connection(root.path(), uuid::Uuid::new_v4());
        store.write("test-connection").unwrap();
        for path in [store.path(), store.directory.join("master.key")] {
            let original = path.with_extension("saved");
            fs::rename(&path, &original).unwrap();
            symlink(&original, &path).unwrap();
            assert!(store.read().is_err());
            if path == store.path() {
                assert!(store.remove_if_present().is_err());
                assert_eq!(store.write("replacement"), Err("credential_store_error"));
                assert_eq!(fs::read_link(&path).unwrap(), original);
            }
            fs::remove_file(&path).unwrap();
            fs::rename(&original, &path).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(store.read().is_err());
            assert_eq!(store.write("replacement"), Err("credential_store_error"));
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
            assert_eq!(store.read().unwrap().as_deref(), Some("test-connection"));
        }
        let alias = root.path().join("linked.enc");
        for path in [store.path(), store.directory.join("master.key")] {
            fs::hard_link(path, &alias).unwrap();
            assert!(store.read().is_err());
            assert_eq!(store.write("replacement"), Err("credential_store_error"));
            fs::remove_file(&alias).unwrap();
        }
        assert_eq!(store.read().unwrap().as_deref(), Some("test-connection"));
        store.write("replacement").unwrap();
        assert_eq!(store.read().unwrap().as_deref(), Some("replacement"));
        fs::set_permissions(store.path(), fs::Permissions::from_mode(0o644)).unwrap();
        assert!(store.remove_if_present().unwrap());
        assert!(!store.remove_if_present().unwrap());
    }

    #[test]
    #[cfg(unix)]
    fn master_key_is_readable_during_atomic_publication() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("secrets");
        prepare_directory(&directory).unwrap();
        let temp = write_private_temp(&directory, &[42; 32]).unwrap();
        let master = directory.join("master.key");
        fs::hard_link(&temp, &master).unwrap();
        assert_eq!(load_master_key(&directory).unwrap(), [42; 32]);
        let alias = root.path().join("other");
        fs::hard_link(&master, &alias).unwrap();
        assert!(load_master_key(&directory).is_err());
        fs::remove_file(temp).unwrap();
        let _unrelated = write_private_temp(&directory, &[42; 32]).unwrap();
        assert!(load_master_key(&directory).is_err());
        fs::remove_file(alias).unwrap();
        assert_eq!(load_master_key(&directory).unwrap(), [42; 32]);

        // Neither name can be produced by write_private_temp.
        for id in [
            uuid::Uuid::nil().to_string(),
            uuid::Uuid::new_v4().simple().to_string(),
        ] {
            let alias = directory.join(format!(".{id}.tmp"));
            fs::hard_link(&master, &alias).unwrap();
            assert!(load_master_key(&directory).is_err());
            fs::remove_file(alias).unwrap();
            assert_eq!(load_master_key(&directory).unwrap(), [42; 32]);
        }
    }

    #[test]
    fn round_trip_restart_rotate_and_remove() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSecretStore::new(dir.path());
        store.write("test-zai-secret-one").unwrap();
        let bytes = fs::read(store.directory.join("zai.enc")).unwrap();
        assert!(!bytes.windows(19).any(|part| part == b"test-zai-secret-one"));
        let reopened = LocalSecretStore::new(dir.path());
        assert_eq!(
            reopened.read().unwrap().as_deref(),
            Some("test-zai-secret-one")
        );
        reopened.write("test-zai-secret-two").unwrap();
        assert_eq!(
            store.read().unwrap().as_deref(),
            Some("test-zai-secret-two")
        );
        assert_ne!(bytes, fs::read(store.directory.join("zai.enc")).unwrap());
        store.remove().unwrap();
        assert_eq!(reopened.read().unwrap(), None);
    }

    #[test]
    fn retired_open_platform_slot_is_removed_and_others_survive() {
        let dir = tempfile::tempdir().unwrap();
        let code = LocalSecretStore::kimi_code(dir.path());
        code.write("kimi-code-secret").unwrap();
        let retired = dir.path().join("secrets").join("kimi-open-platform.enc");
        fs::write(&retired, b"old ciphertext").unwrap();
        remove_retired_slots(dir.path());
        assert!(!retired.exists());
        assert_eq!(code.read().unwrap().as_deref(), Some("kimi-code-secret"));
        remove_retired_slots(dir.path());
    }

    /// `read_zeroizing`은 `read`와 같은 평문을 돌려주되 drop 시 지워지는
    /// 래퍼로 감싼다 — 데몬 실행 경로가 쓰는 API다.
    #[test]
    fn read_zeroizing_matches_read() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSecretStore::new(dir.path());
        store.write("test-zai-secret-zeroizing").unwrap();
        let secret = store.read_zeroizing().unwrap().expect("secret present");
        assert_eq!(secret.as_str(), "test-zai-secret-zeroizing");
        assert_eq!(store.read().unwrap().as_deref(), Some(secret.as_str()));
        store.remove().unwrap();
        assert!(store.read_zeroizing().unwrap().is_none());
    }

    #[test]
    fn corruption_is_rejected_and_missing_master_key_is_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSecretStore::new(dir.path());
        store.write("test-zai-secret").unwrap();
        let path = store.directory.join("zai.enc");
        let mut bytes = fs::read(&path).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 1;
        fs::write(&path, &bytes).unwrap();
        assert!(store.read().is_err());
        assert!(store.read_zeroizing().is_err());
        fs::remove_file(store.directory.join("master.key")).unwrap();
        assert!(store.write("replacement-secret").is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }

    #[cfg(unix)]
    #[test]
    fn missing_master_key_is_not_replaced_when_a_fixed_slot_is_a_dangling_link() {
        let root = tempfile::tempdir().unwrap();
        let original = LocalSecretStore::automation_ai(root.path());
        original.write("original").unwrap();
        let master = original.directory.join("master.key");
        let saved = root.path().join("saved.key");
        fs::rename(&master, &saved).unwrap();
        let ciphertext = root.path().join("offline.enc");
        fs::rename(original.path(), &ciphertext).unwrap();
        std::os::unix::fs::symlink(root.path().join("missing"), original.path()).unwrap();

        let other = LocalSecretStore::mission_connection(root.path(), uuid::Uuid::new_v4());
        assert_eq!(other.write("new"), Err("credential_store_error"));
        assert!(!master.exists());
        assert!(!other.path().exists());

        fs::remove_file(original.path()).unwrap();
        fs::rename(ciphertext, original.path()).unwrap();
        fs::rename(saved, master).unwrap();
        assert_eq!(original.read().unwrap().as_deref(), Some("original"));
        other.write("new").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn private_file_permissions_with_restrictive_umask() {
        // umask는 프로세스 전체에 적용되므로 기존 권한 시험만 별도로 실행한다.
        if std::env::var_os("TERM_SECRETS_TEST_RESTRICTIVE_UMASK").is_some() {
            return check_private_file_permissions(true);
        }
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", std::thread::current().name().unwrap()])
            .env("TERM_SECRETS_TEST_RESTRICTIVE_UMASK", "1")
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[cfg(unix)]
    #[test]
    fn private_file_permissions() {
        check_private_file_permissions(false);
    }

    #[cfg(unix)]
    fn check_private_file_permissions(restrictive: bool) {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSecretStore::new(dir.path());
        if restrictive {
            unsafe { libc::umask(0o277) };
        }
        store.write("test-zai-secret").unwrap();
        assert_eq!(
            fs::metadata(&store.directory).unwrap().permissions().mode() & 0o777,
            0o700
        );
        for name in ["master.key", "zai.enc"] {
            assert_eq!(
                fs::metadata(store.directory.join(name))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        fs::set_permissions(
            store.directory.join("master.key"),
            fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        assert!(store.read().is_err());
    }
}
