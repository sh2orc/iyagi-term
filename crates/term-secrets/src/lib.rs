//! Local authenticated encryption. This store never calls an OS keychain.
//! The random key and ciphertext live in owner-only files, outside settings.
//!
//! Shared by the Tauri shell (Z.ai and Kimi Code key settings) and by
//! `iyagi-termd` (resolves keys at launch time). Both sides open the
//! same `<data_dir>/secrets/` directory; the on-disk format
//! (`FORMAT`/per-slot context/`LIMIT`) is frozen so ciphertext written by an
//! older app build still decrypts here.
use std::fs::{self, File, OpenOptions};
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
        let limit = LIMIT.max((self.max_secret_bytes + FORMAT.len() + 12 + AES_256_GCM.tag_len()) as u64);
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
        fs::create_dir_all(&self.directory).map_err(|_| "credential_store_error")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&self.directory, fs::Permissions::from_mode(0o700))
                .map_err(|_| "credential_store_error")?;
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
        match fs::remove_file(self.path()) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(_) => Err("credential_store_error"),
        }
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
        let _ = fs::remove_file(data_dir.join("secrets").join(file));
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
    if MASTER_KEY_USERS
        .iter()
        .any(|file| directory.join(file).exists())
        || fs::read_dir(directory)
            .map_err(|_| "credential_store_error")?
            .any(|entry| entry.map_or(true, |entry| {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                name.starts_with("automation-ai-") && name.ends_with(".enc")
            }))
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

/// [`read_private`] with a caller-chosen byte cap(풀 저장소는 항목 수가 많아
/// 더 큰 상한을 쓴다 — 09 §4).
pub(crate) fn read_private_limited(
    path: &Path,
    limit: u64,
) -> Result<Option<Vec<u8>>, &'static str> {
    let file = match File::open(path) {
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
        if metadata.permissions().mode() & 0o077 != 0 {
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
    fn private_file_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSecretStore::new(dir.path());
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
