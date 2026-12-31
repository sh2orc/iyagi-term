//! Daemon-owned, immutable provider connections. Only opaque refs and public
//! endpoint metadata leave this module. API keys are provisioned locally on
//! stdin, never through the mission RPC. Headless Linux can use encrypted
//! local storage when the OS credential store is unavailable.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use term_contracts::mission::types::{AuthRoute, Binding, Id, RuntimeKind};
use zeroize::Zeroizing;

const MAX_KEY: usize = 4096;
const MAX_METADATA: u64 = 8192;

/// Z.ai Coding Plan의 Anthropic 호환 엔드포인트. 미션 바인딩 프리셋
/// (`ConnectionPreset::ClaudeZaiCoding`)과 터미널 `claude_provider` 라우팅
/// (`ANTHROPIC_BASE_URL`)이 같은 값을 쓴다.
pub const CLAUDE_ZAI_BASE_URL: &str = "https://api.z.ai/api/anthropic";

#[derive(Clone, Copy, Debug, clap::ValueEnum)]
pub enum ConnectionPreset {
    OpenaiApi,
    AnthropicApi,
    ZaiApi,
    ZaiCoding,
    CodexApi,
    ClaudeApi,
    ClaudeSubscription,
    ClaudeZaiCoding,
}
impl ConnectionPreset {
    fn runtime(self) -> RuntimeKind {
        match self {
            Self::CodexApi => RuntimeKind::Codex,
            Self::ClaudeApi | Self::ClaudeSubscription | Self::ClaudeZaiCoding => {
                RuntimeKind::Claude
            }
            _ => RuntimeKind::Opencode,
        }
    }
    fn values(self) -> (&'static str, AuthRoute, &'static str) {
        match self {
            Self::OpenaiApi | Self::CodexApi => {
                ("openai", AuthRoute::ApiKey, "https://api.openai.com/v1")
            }
            Self::AnthropicApi => (
                "anthropic",
                AuthRoute::ApiKey,
                "https://api.anthropic.com/v1",
            ),
            Self::ClaudeApi => ("anthropic", AuthRoute::ApiKey, "https://api.anthropic.com"),
            Self::ClaudeSubscription => (
                "anthropic",
                AuthRoute::Subscription,
                "https://api.anthropic.com",
            ),
            Self::ClaudeZaiCoding => (
                "zai-coding-plan",
                AuthRoute::Subscription,
                CLAUDE_ZAI_BASE_URL,
            ),
            Self::ZaiApi => ("zai", AuthRoute::ApiKey, "https://api.z.ai/api/paas/v4"),
            Self::ZaiCoding => (
                "zai-coding-plan",
                AuthRoute::Subscription,
                "https://api.z.ai/api/coding/paas/v4",
            ),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConnectionInfo {
    pub endpoint_ref: Id,
    pub credential_ref: String,
    pub runtime: RuntimeKind,
    pub provider_id: String,
    pub auth_route: AuthRoute,
    pub base_url: String,
}
impl ConnectionInfo {
    fn validate(&self) -> io::Result<()> {
        if credential_id(&self.credential_ref).ok().as_ref() != Some(&self.endpoint_ref) {
            return Err(invalid("unsupported connection metadata"));
        }
        let valid = [
            ConnectionPreset::OpenaiApi,
            ConnectionPreset::AnthropicApi,
            ConnectionPreset::ZaiApi,
            ConnectionPreset::ZaiCoding,
            ConnectionPreset::CodexApi,
            ConnectionPreset::ClaudeApi,
            ConnectionPreset::ClaudeSubscription,
            ConnectionPreset::ClaudeZaiCoding,
        ]
        .iter()
        .any(|p| {
            let (provider, route, url) = p.values();
            self.runtime == p.runtime()
                && self.provider_id == provider
                && self.auth_route == route
                && self.base_url == url
        });
        if !valid {
            return Err(invalid(
                "provider, authentication route and endpoint do not match a supported connection",
            ));
        }
        Ok(())
    }
}

/// Test backends can be injected without reading the developer's keychain.
/// Implementations must return normalized errors, never OS diagnostic text.
pub trait CredentialStore: Send + Sync {
    fn put(&self, account: &str, value: &str) -> io::Result<()>;
    fn get(&self, account: &str) -> io::Result<Zeroizing<String>>;
    fn delete(&self, account: &str) -> io::Result<()>;
}

/// 자격 증명 저장소가 실패한 방식 — OS 진단 문구 대신 로그·클라이언트에 전하는 분류.
/// 화면은 `reason_code`로 언어별 원인과 할 일을 고른다. 예전에는 어떤 실패든 "사용할 수
/// 없음" 한 가지였고 OS 오류는 버려져서, 사용자도 로그도 원인을 알 수 없었다.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialFailure {
    /// 쓸 수 있는 저장소가 없다(플랫폼 저장소 없음·키체인 없음·읽기 전용).
    Unavailable,
    /// 잠겨 있거나 승인 창을 띄울 수 없어 사용자의 허락을 받지 못했다.
    Locked,
    /// 이 프로그램의 접근이나 사용자의 승인이 거절됐다(다른 프로그램이 만든 항목 포함).
    Denied,
    /// 저장소가 요청을 처리하지 못했다(그 밖의 실패).
    Failed,
    /// 그 항목이 저장소에 없다.
    Missing,
}

impl CredentialFailure {
    /// 클라이언트가 문구를 고르는 이름(RPC `details.reason_code`).
    pub fn reason_code(self) -> &'static str {
        match self {
            Self::Unavailable => "credential_unavailable",
            Self::Locked => "credential_locked",
            Self::Denied => "credential_denied",
            Self::Failed => "credential_failed",
            Self::Missing => "credential_missing",
        }
    }
}

/// 자격 증명 저장소 오류의 내용 — 분류와 OS 상태 코드(macOS Security의 것, 있을 때만).
/// 비밀도 OS 진단 문구도 들어 있지 않다. 같은 값이 로그와 클라이언트에 간다.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CredentialError {
    pub failure: CredentialFailure,
    pub os_status: Option<i32>,
}
impl std::fmt::Display for CredentialError {
    /// 정해진 영어 문장과 분류 이름·OS 상태 코드 — OS 진단 문구는 없다.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let sentence = match self.failure {
            CredentialFailure::Unavailable => "the OS credential store is unavailable",
            CredentialFailure::Locked => {
                "the OS credential store is locked or cannot ask for the user's approval"
            }
            CredentialFailure::Denied => "the OS credential store denied access to the credential",
            CredentialFailure::Failed => "the OS credential store failed",
            CredentialFailure::Missing => "the credential is missing from the OS credential store",
        };
        write!(f, "{sentence} ({}", self.failure.reason_code())?;
        if let Some(status) = self.os_status {
            write!(f, ", OS status {status}")?;
        }
        f.write_str(")")
    }
}
impl std::error::Error for CredentialError {}

/// `io::Error`가 자격 증명 저장소의 실패인가 — 그렇으면 분류와 OS 상태 코드.
pub fn credential_failure(error: &io::Error) -> Option<CredentialError> {
    error.get_ref()?.downcast_ref::<CredentialError>().copied()
}

pub struct OsCredentialStore {
    service: String,
}
impl OsCredentialStore {
    pub fn for_directory(root: &Path) -> io::Result<Self> {
        Self::named("com.iyagi.connections", root)
    }
    /// 자동 입력 AI 연결의 키 — 데이터 폴더마다, 미션 연결과 다른 서비스 이름으로 둔다.
    pub fn for_automation(root: &Path) -> io::Result<Self> {
        Self::named("com.iyagi.automation", root)
    }
    fn named(prefix: &str, root: &Path) -> io::Result<Self> {
        let canonical = std::fs::canonicalize(root)
            .map_err(|_| invalid("connection directory is unavailable"))?;
        Ok(Self {
            service: format!(
                "{prefix}.{:x}",
                Sha256::digest(canonical.to_string_lossy().as_bytes())
            ),
        })
    }
    fn entry(&self, account: &str) -> io::Result<keyring::v1::Entry> {
        // Entry::new collapses even a D-Bus access denial into NoDefaultStore.
        #[cfg(target_os = "linux")]
        if let Err(error) = keyring::v1::Entry::store_status() {
            let failure = linux_initialization_failure(error);
            tracing::warn!(
                failure = failure.reason_code(),
                "OS credential store initialization failed"
            );
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                CredentialError {
                    failure,
                    os_status: None,
                },
            ));
        }
        keyring::v1::Entry::new(&self.service, account).map_err(|error| store_error("open", &error))
    }
}
impl CredentialStore for OsCredentialStore {
    fn put(&self, account: &str, value: &str) -> io::Result<()> {
        self.entry(account)?
            .set_password(value)
            .map_err(|error| store_error("save", &error))
    }
    fn get(&self, account: &str) -> io::Result<Zeroizing<String>> {
        self.entry(account)?
            .get_password()
            .map(Zeroizing::new)
            .map_err(|error| store_error("read", &error))
    }
    fn delete(&self, account: &str) -> io::Result<()> {
        match self.entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::v1::Error::NoEntry) => Ok(()),
            Err(error) => Err(store_error("delete", &error)),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredCredential {
    connection: ConnectionInfo,
    key: Zeroizing<String>,
}

// Each connection gets a fresh immutable ID. A key is written once, to one
// backend only. Never bypass a locked store or an explicit access denial.
#[cfg(any(target_os = "linux", test))]
struct LinuxConnectionCredentials {
    primary: Arc<dyn CredentialStore>,
    data_root: PathBuf,
}

#[cfg(any(target_os = "linux", test))]
impl LinuxConnectionCredentials {
    fn unavailable(error: &io::Error) -> bool {
        credential_failure(error).is_some_and(|e| e.failure == CredentialFailure::Unavailable)
    }

    fn local(&self, account: &str) -> io::Result<term_secrets::LocalSecretStore> {
        let id = credential_id(account)?;
        let uuid =
            uuid::Uuid::parse_str(id.as_str()).map_err(|_| invalid("invalid connection id"))?;
        Ok(term_secrets::LocalSecretStore::mission_connection(
            &self.data_root,
            uuid,
        ))
    }
}

#[cfg(any(target_os = "linux", test))]
impl CredentialStore for LinuxConnectionCredentials {
    fn put(&self, account: &str, value: &str) -> io::Result<()> {
        match self.primary.put(account, value) {
            Err(error) if Self::unavailable(&error) => {
                self.local(account)?.write(value).map_err(io::Error::other)
            }
            result => result,
        }
    }

    fn get(&self, account: &str) -> io::Result<Zeroizing<String>> {
        let error = match self.primary.get(account) {
            Ok(value) => return Ok(value),
            Err(error) => error,
        };
        if !matches!(
            credential_failure(&error).map(|e| e.failure),
            Some(CredentialFailure::Unavailable | CredentialFailure::Missing)
        ) {
            return Err(error);
        }
        self.local(account)?
            .read_zeroizing()
            .map_err(io::Error::other)?
            .ok_or(error)
    }

    fn delete(&self, account: &str) -> io::Result<()> {
        let local = self.local(account)?;
        let unavailable = match self.primary.delete(account) {
            Ok(()) => return local.remove().map_err(io::Error::other),
            Err(error) if Self::unavailable(&error) => error,
            Err(error) => return Err(error),
        };
        // A missing OS entry counts as success in OsCredentialStore. When
        // offline, only confirm revocation if we actually removed a local key.
        if local.remove_if_present().map_err(io::Error::other)? {
            Ok(())
        } else {
            Err(unavailable)
        }
    }
}

pub struct ConnectionStore {
    root: PathBuf,
    credentials: Arc<dyn CredentialStore>,
}
impl ConnectionStore {
    pub fn production(data_root: &Path) -> io::Result<Self> {
        let root = data_root.join("config/connections");
        private_directory(&root)?;
        let credentials = Arc::new(OsCredentialStore::for_directory(&root)?);
        #[cfg(target_os = "linux")]
        let credentials = Arc::new(LinuxConnectionCredentials {
            primary: credentials,
            data_root: data_root.to_owned(),
        });
        Ok(Self::with_credentials(root, credentials))
    }
    pub fn with_credentials(root: PathBuf, credentials: Arc<dyn CredentialStore>) -> Self {
        Self { root, credentials }
    }
    pub fn create(
        &self,
        preset: ConnectionPreset,
        key: Zeroizing<String>,
    ) -> io::Result<ConnectionInfo> {
        validate_key(&key)?;
        private_directory(&self.root)?;
        let (provider, auth_route, base_url) = preset.values();
        let endpoint_ref = Id::generate();
        let info = ConnectionInfo {
            credential_ref: format!("keyring:{endpoint_ref}"),
            endpoint_ref,
            runtime: preset.runtime(),
            provider_id: provider.into(),
            auth_route,
            base_url: base_url.into(),
        };
        let credential = StoredCredential {
            connection: info.clone(),
            key,
        };
        let encoded = Zeroizing::new(
            serde_json::to_string(&credential)
                .map_err(|_| invalid("credential could not be encoded"))?,
        );
        self.credentials.put(&info.credential_ref, &encoded)?;
        let saved = (|| {
            let mut file = tempfile::NamedTempFile::new_in(&self.root)?;
            serde_json::to_writer(&mut file, &info)?;
            file.as_file().sync_all()?;
            file.persist_noclobber(self.path(&info.endpoint_ref))
                .map_err(|e| e.error)?;
            #[cfg(unix)]
            std::fs::File::open(&self.root)?.sync_all()?;
            io::Result::Ok(())
        })();
        if saved.is_err() {
            self.credentials.delete(&info.credential_ref)?;
            return Err(invalid(
                "connection metadata could not be saved; credential removed",
            ));
        }
        Ok(info)
    }
    fn path(&self, id: &Id) -> PathBuf {
        self.root.join(format!("{id}.json"))
    }
    pub fn info(&self, id: &Id) -> io::Result<ConnectionInfo> {
        let path = self.path(id);
        let meta =
            std::fs::symlink_metadata(&path).map_err(|_| invalid("connection was not found"))?;
        if !meta.is_file() || meta.len() > MAX_METADATA {
            return Err(invalid("invalid connection metadata file"));
        }
        let mut bytes = Vec::new();
        std::fs::File::open(&path)
            .map_err(|_| invalid("connection could not be read"))?
            .take(MAX_METADATA + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| invalid("connection could not be read"))?;
        if bytes.len() as u64 > MAX_METADATA {
            return Err(invalid("connection metadata exceeds its byte limit"));
        }
        let info: ConnectionInfo =
            serde_json::from_slice(&bytes).map_err(|_| invalid("invalid connection metadata"))?;
        info.validate()?;
        if &info.endpoint_ref != id {
            return Err(invalid("connection identity mismatch"));
        }
        Ok(info)
    }
    pub fn list(&self) -> io::Result<Vec<ConnectionInfo>> {
        let mut result = vec![];
        for (index, entry) in std::fs::read_dir(&self.root)
            .map_err(|_| invalid("connection directory is unavailable"))?
            .enumerate()
        {
            if index >= 1000 {
                return Err(invalid("too many saved connection files"));
            }
            let entry = entry.map_err(|_| invalid("connection directory could not be read"))?;
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let id: Id = path
                .file_stem()
                .and_then(|s| s.to_str())
                .and_then(|s| Id::parse(s).ok())
                .ok_or_else(|| invalid("invalid connection file name"))?;
            result.push(self.info(&id)?);
            if result.len() > 1000 {
                return Err(invalid("too many saved connections"));
            }
        }
        result.sort_by_key(|info| info.endpoint_ref.to_string());
        Ok(result)
    }
    pub fn revoke(&self, id: &Id) -> io::Result<()> {
        let info = self.info(id)?;
        // Keep immutable metadata so existing run snapshots remain readable.
        self.credentials.delete(&info.credential_ref)
    }
    pub fn resolve_opencode(&self, binding: &Binding) -> io::Result<ResolvedConnection> {
        self.resolve(binding, RuntimeKind::Opencode)
    }
    pub fn resolve_codex(&self, binding: &Binding) -> io::Result<ResolvedConnection> {
        self.resolve(binding, RuntimeKind::Codex)
    }

    pub fn resolve_claude(&self, binding: &Binding) -> io::Result<ResolvedConnection> {
        self.resolve(binding, RuntimeKind::Claude)
    }
    fn resolve(&self, binding: &Binding, runtime: RuntimeKind) -> io::Result<ResolvedConnection> {
        if binding.runtime != runtime {
            return Err(invalid("connection resolver runtime mismatch"));
        }
        let id = binding
            .endpoint_ref
            .as_ref()
            .ok_or_else(|| invalid("binding requires an endpoint reference"))?;
        let info = self.info(id)?;
        if binding.runtime != info.runtime
            || binding.provider_id != info.provider_id
            || binding.auth_route != info.auth_route
            || binding.credential_ref.as_ref() != Some(&info.credential_ref)
        {
            return Err(invalid("binding does not match its saved connection"));
        }
        let raw = self.credentials.get(&info.credential_ref)?;
        if raw.len() > MAX_KEY * 2 + MAX_METADATA as usize {
            return Err(invalid("credential exceeds its byte limit"));
        }
        let stored: StoredCredential =
            serde_json::from_str(&raw).map_err(|_| invalid("invalid stored credential"))?;
        // The credential itself binds the complete destination. Editing the
        // public metadata cannot redirect this key to another endpoint.
        if stored.connection != info {
            return Err(invalid("credential destination mismatch"));
        }
        validate_key(&stored.key)?;
        Ok(ResolvedConnection {
            info,
            key: stored.key,
        })
    }
}

/// Deliberately no Debug/Serialize implementation: this is child-only data.
pub struct ResolvedConnection {
    pub info: ConnectionInfo,
    key: Zeroizing<String>,
}
impl ResolvedConnection {
    pub fn into_api_key(self) -> Zeroizing<String> {
        self.key
    }
    pub fn environment(&self) -> BTreeMap<String, String> {
        BTreeMap::from([
            ("IYAGI_PROVIDER_API_KEY".into(), self.key.to_string()),
            (
                "OPENCODE_CONFIG_CONTENT".into(),
                serde_json::json!({
                    "provider": { &self.info.provider_id: { "options": {
                        "baseURL": self.info.base_url, "apiKey": "{env:IYAGI_PROVIDER_API_KEY}"
                    }}}
                })
                .to_string(),
            ),
        ])
    }
    pub fn verify_config(&self, config: &serde_json::Value) -> io::Result<()> {
        let options = &config["provider"][&self.info.provider_id]["options"];
        if options["baseURL"].as_str() != Some(&self.info.base_url)
            || options["apiKey"].as_str() != Some(self.key.as_str())
        {
            return Err(invalid(
                "OpenCode effective credentials or endpoint differ from the saved connection",
            ));
        }
        let expected = serde_json::json!({&self.info.provider_id: {"options": {
            "baseURL": self.info.base_url, "apiKey": self.key.as_str()
        }}});
        if config["provider"] != expected
            || config
                .get("mcp")
                .is_some_and(|v| v.as_object().is_none_or(|m| !m.is_empty()))
            || config
                .get("plugin")
                .is_some_and(|v| v.as_array().is_none_or(|a| !a.is_empty()))
        {
            return Err(invalid(
                "OpenCode loaded unexpected provider or extension configuration",
            ));
        }
        Ok(())
    }
    pub fn redactor(&self) -> Arc<SecretRedactor> {
        self.redactor_with(vec![])
    }
    pub fn redactor_with(&self, mut secrets: Vec<String>) -> Arc<SecretRedactor> {
        secrets.push(self.key.to_string());
        Arc::new(SecretRedactor::new(secrets))
    }
}

pub struct SecretRedactor {
    secrets: Vec<Zeroizing<String>>,
}
impl SecretRedactor {
    pub fn new(secrets: impl IntoIterator<Item = String>) -> Self {
        let mut values: Vec<String> = secrets.into_iter().filter(|s| !s.is_empty()).collect();
        let escaped: Vec<_> = values
            .iter()
            .filter_map(|s| serde_json::to_string(s).ok())
            .map(|s| s[1..s.len() - 1].to_owned())
            .collect();
        values.extend(escaped);
        values.sort_by_key(|s| std::cmp::Reverse(s.len()));
        values.dedup();
        Self {
            secrets: values.into_iter().map(Zeroizing::new).collect(),
        }
    }
    pub fn redact_json(&self, value: &mut serde_json::Value) {
        self.redact_value(value, 0);
    }
    /// 바이트 슬라이스에 등록된 비밀(JSON 이스케이프 변형 포함)이 하나라도
    /// 들어 있는지. UTF-8 검사 없이 돌아가므로 PTY 청크의 빠른 경로에
    /// 쓴다 — `false`면 복사 없이 그대로 흘려도 된다.
    pub fn contains_secret(&self, haystack: &[u8]) -> bool {
        self.secrets.iter().any(|secret| {
            let needle = secret.as_bytes();
            !needle.is_empty()
                && haystack.len() >= needle.len()
                && haystack.windows(needle.len()).any(|window| {
                    // PTY 청크마다 도는 길이다: 전체 비교는 첫 바이트가 같은 자리에서만.
                    window[0] == needle[0] && window == needle
                })
        })
    }
    /// PTY 청크용: 부분 문자열 치환만 한다(JSON 재직렬화 없음). 터미널
    /// 바이트는 사용자가 보는 그대로 저널에 남아야 하므로 `redact_text`의
    /// JSON 분기(비밀이 드러나면 `Value::to_string()`으로 공백·줄바꿈을
    /// 다시 찍는다)를 타지 않는다. 이스케이프 변형은 `new`가 이미 needle로
    /// 등록해 두었으니 JSON 문자열 안의 토큰도 여기서 잡힌다.
    pub fn redact_plain(&self, text: &mut String) {
        for secret in &self.secrets {
            if text.contains(secret.as_str()) {
                *text = text.replace(secret.as_str(), "[redacted]");
            }
        }
    }
    fn redact_value(&self, value: &mut serde_json::Value, depth: usize) -> bool {
        let mut changed = false;
        match value {
            serde_json::Value::String(s) => changed |= self.redact_text(s, depth + 1),
            serde_json::Value::Array(items) => {
                for value in items {
                    changed |= self.redact_value(value, depth + 1);
                }
            }
            serde_json::Value::Object(map) => {
                let old = std::mem::take(map);
                for (mut key, mut value) in old {
                    changed |= self.redact_text(&mut key, depth + 1);
                    changed |= self.redact_value(&mut value, depth + 1);
                    map.insert(key, value);
                }
            }
            _ => {}
        }
        changed
    }
    fn redact_text(&self, text: &mut String, depth: usize) -> bool {
        let mut changed = false;
        for secret in &self.secrets {
            if text.contains(secret.as_str()) {
                *text = text.replace(secret.as_str(), "[redacted]");
                changed = true;
            }
        }
        // Codex structured results are JSON encoded inside JSON strings.
        // Decode those layers before scrubbing, then re-encode only when a
        // secret changed. Ordinary output retains its original formatting.
        if depth < 128
            && matches!(
                text.trim_start().as_bytes().first(),
                Some(b'{' | b'[' | b'"')
            )
        {
            if let Ok(mut value) = serde_json::from_str::<serde_json::Value>(text) {
                if self.redact_value(&mut value, depth + 1) {
                    *text = value.to_string();
                    changed = true;
                }
            }
        }
        changed
    }
}
impl crate::exec::output::Redactor for SecretRedactor {
    fn redact(&self, text: &mut String) {
        self.redact_text(text, 0);
    }
}

#[cfg(test)]
mod secret_search_tests {
    use super::SecretRedactor;

    #[test]
    fn secret_search_matches_only_whole_needles() {
        let redactor = SecretRedactor::new(["tok-123".to_string()]);
        let mut haystack = vec![b'x'; 5_000];
        haystack.extend_from_slice(b"tok-12");
        assert!(!redactor.contains_secret(&haystack));
        haystack.extend_from_slice(b"3");
        assert!(redactor.contains_secret(&haystack));
        assert!(!redactor.contains_secret(b""));
    }
}

pub(crate) fn credential_id(reference: &str) -> io::Result<Id> {
    reference
        .strip_prefix("keyring:")
        .and_then(|id| Id::parse(id).ok())
        .ok_or_else(|| invalid("invalid credential reference"))
}
fn validate_key(key: &str) -> io::Result<()> {
    if !(8..=MAX_KEY).contains(&key.len()) || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(invalid(
            "API key must contain 8 to 4096 non-whitespace ASCII bytes",
        ));
    }
    Ok(())
}
pub(crate) fn private_directory(path: &Path) -> io::Result<()> {
    std::fs::create_dir_all(path)
        .map_err(|_| invalid("private connection directory could not be created"))?;
    if !std::fs::symlink_metadata(path)
        .map_err(|_| invalid("private directory is unavailable"))?
        .is_dir()
    {
        return Err(invalid("private directory must not be a symlink"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| invalid("private directory permissions could not be set"))?;
    }
    Ok(())
}
#[cfg(target_os = "linux")]
fn linux_initialization_failure(error: &keyring::v1::Error) -> CredentialFailure {
    use secret_service::Error as ServiceError;
    use zbus::DBusError;
    use CredentialFailure::{Denied, Failed, Locked, Unavailable};

    let keyring::v1::Error::PlatformFailure(cause) = error else {
        return classify(error).0;
    };
    // Match protocol identifiers, never localized diagnostics or secret data.
    let bus_failure = |name: &str| match name {
        "org.freedesktop.DBus.Error.ServiceUnknown"
        | "org.freedesktop.DBus.Error.NameHasNoOwner" => Unavailable,
        "org.freedesktop.DBus.Error.AccessDenied" | "org.freedesktop.DBus.Error.AuthFailed" => {
            Denied
        }
        "org.freedesktop.Secret.Error.IsLocked" => Locked,
        _ => Failed,
    };
    match cause.downcast_ref::<ServiceError>() {
        Some(ServiceError::Unavailable) => Unavailable,
        Some(ServiceError::Locked) => Locked,
        Some(ServiceError::Prompt) => Denied,
        Some(ServiceError::Zbus(
            zbus::Error::InputOutput(err) | zbus::Error::Connection(err, _),
        )) => match err.kind() {
            io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused => Unavailable,
            io::ErrorKind::PermissionDenied => Denied,
            _ if err.raw_os_error() == Some(libc::ENOTSOCK) => Unavailable,
            _ => Failed,
        },
        Some(ServiceError::Zbus(zbus::Error::MethodError(name, ..))) => bus_failure(name.as_str()),
        Some(ServiceError::Zbus(zbus::Error::FDO(err))) => bus_failure(err.name().as_str()),
        Some(ServiceError::ZbusFdo(err)) => bus_failure(err.name().as_str()),
        _ => Failed,
    }
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}
/// 저장소 오류를 분류해 로그에 남기고, 정해진 형태(분류·OS 상태 코드)로 바꾼다. 로그는 여기
/// 한 곳에 남긴다 — 저장·읽기·지우기를 부르는 쪽마다 적지 않는다. `error`는 `Display`로만
/// 적는다: keyring 오류의 `{:?}`에는 읽어 온 키의 원본 바이트를 싣는 변형이 있다.
fn store_error(operation: &str, error: &keyring::v1::Error) -> io::Error {
    let (failure, kind, os_status) = classify(error);
    tracing::warn!(
        operation,
        failure = failure.reason_code(),
        kind,
        os_status = ?os_status,
        error = %error,
        "OS credential store refused the request",
    );
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        CredentialError { failure, os_status },
    )
}

/// keyring 오류 → 분류·keyring 종류 이름·OS 상태 코드. 종류 이름은 정해진 것만 쓴다 —
/// `other`는 원문 바이트나 저장소 형식 설명을 담은 변형이다.
fn classify(error: &keyring::v1::Error) -> (CredentialFailure, &'static str, Option<i32>) {
    use keyring::v1::Error as StoreError;
    let (failure, kind) = match error {
        StoreError::NoEntry => (CredentialFailure::Missing, "no_entry"),
        StoreError::NoStorageAccess(_) => (CredentialFailure::Denied, "no_storage_access"),
        StoreError::NoDefaultStore => (CredentialFailure::Unavailable, "no_default_store"),
        StoreError::PlatformFailure(_) => (CredentialFailure::Failed, "platform_failure"),
        StoreError::TooLong(..) => (CredentialFailure::Failed, "too_long"),
        StoreError::Invalid(..) => (CredentialFailure::Failed, "invalid"),
        StoreError::BadStoreFormat(_) => (CredentialFailure::Failed, "bad_store_format"),
        StoreError::NotSupportedByStore(_) => (CredentialFailure::Unavailable, "not_supported"),
        _ => (CredentialFailure::Failed, "other"),
    };
    let os_status = os_status(error);
    (refine(failure, os_status), kind, os_status)
}

/// macOS Security의 상태 코드 — keyring의 macOS 저장소가 그대로 싣는다. 다른 플랫폼은 없다.
#[cfg(target_os = "macos")]
fn os_status(error: &keyring::v1::Error) -> Option<i32> {
    Some(
        std::error::Error::source(error)?
            .downcast_ref::<security_framework::base::Error>()?
            .code(),
    )
}
#[cfg(not(target_os = "macos"))]
fn os_status(_error: &keyring::v1::Error) -> Option<i32> {
    None
}

/// macOS Security의 상태 코드로 분류를 가린다(Security.framework `SecBase.h`). keyring은
/// "접근 규칙" 실패와 그 밖의 실패만 가르므로, 잠김·거절·키체인 없음은 코드로 알 수 있다.
/// 모르는 코드는 keyring이 가른 대로 둔다.
#[cfg(target_os = "macos")]
fn refine(failure: CredentialFailure, os_status: Option<i32>) -> CredentialFailure {
    match os_status {
        // 키체인 없음·읽기 전용·기본 키체인 없음
        Some(-25291 | -25292 | -25294 | -25295 | -25307) => CredentialFailure::Unavailable,
        // 승인 창을 띄울 수 없음(잠김·백그라운드·닫힌 덮개의 유지보수 깨어남)
        Some(-25308 | -25315 | -25320) => CredentialFailure::Locked,
        // 사용자가 취소·거절, 소유자·접근 제어·쓰기 권한
        Some(-61 | -128 | -25243 | -25244 | -25293) => CredentialFailure::Denied,
        _ => failure,
    }
}
#[cfg(not(target_os = "macos"))]
fn refine(failure: CredentialFailure, _os_status: Option<i32>) -> CredentialFailure {
    failure
}

#[derive(Debug, clap::Subcommand)]
pub enum ConnectionCommand {
    /// Create an immutable provider connection. Reads the key only from stdin.
    Add {
        #[arg(long)]
        preset: ConnectionPreset,
        #[arg(long, required = true)]
        key_stdin: bool,
    },
    /// List public endpoint metadata and opaque credential refs (never keys).
    List,
    /// Delete a saved key; retain connection metadata for existing snapshots.
    Revoke {
        #[arg(long, value_parser = parse_endpoint)]
        endpoint: Id,
    },
}
fn parse_endpoint(text: &str) -> Result<Id, String> {
    Id::parse(text).map_err(|_| "endpoint must be a UUID v4".into())
}
pub fn run_cli(root: &Path, command: ConnectionCommand) -> i32 {
    run_with(
        ConnectionStore::production(root),
        command,
        io::stdin(),
        io::stdout(),
    )
}
/// `run_cli` on a given store and streams, so a test never needs the OS store.
pub fn run_with(
    store: io::Result<ConnectionStore>,
    command: ConnectionCommand,
    input: impl Read + io::IsTerminal,
    mut out: impl Write,
) -> i32 {
    let result = (|| {
        let store = store?;
        let output = match command {
            ConnectionCommand::Add {
                preset,
                key_stdin: _,
            } => {
                if input.is_terminal() {
                    return Err(invalid(
                        "pipe the API key on stdin; terminal input would echo the secret",
                    ));
                }
                let mut raw = Zeroizing::new(Vec::new());
                input
                    .take((MAX_KEY + 3) as u64)
                    .read_to_end(&mut raw)
                    .map_err(|_| invalid("API key stdin could not be read"))?;
                if raw.ends_with(b"\n") {
                    raw.pop();
                    if raw.ends_with(b"\r") {
                        raw.pop();
                    }
                }
                let key = Zeroizing::new(
                    std::str::from_utf8(&raw)
                        .map_err(|_| invalid("API key must be UTF-8"))?
                        .to_owned(),
                );
                serde_json::to_value(store.create(preset, key)?)
                    .map_err(|_| invalid("connection response could not be encoded"))?
            }
            ConnectionCommand::List => serde_json::to_value(store.list()?)
                .map_err(|_| invalid("connection list could not be encoded"))?,
            ConnectionCommand::Revoke { endpoint } => {
                store.revoke(&endpoint)?;
                serde_json::json!({"credential_removed":true,"endpoint_ref":endpoint})
            }
        };
        writeln!(out, "{output}").map_err(|_| invalid("connection response could not be written"))
    })();
    match result {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("connection: {error}");
            1
        }
    }
}

/// 저장소 실패의 분류와 전달. 실제 키체인은 건드리지 않는다 — keyring 오류를 직접 만든다.
/// 2026-12-07에 키 저장이 실패했을 때는 어떤 코드였는지 사용자도 로그도 알 수 없었다.
#[cfg(test)]
mod credential_failure_tests {
    use super::*;
    use keyring::v1::Error as StoreError;

    #[cfg(target_os = "linux")]
    #[test]
    fn headless_initialization_only_falls_back_for_an_absent_service() {
        use secret_service::Error as ServiceError;
        use zbus::fdo::Error as BusError;
        use CredentialFailure::{Denied, Failed, Locked, Unavailable};

        let connection = |code| {
            ServiceError::Zbus(zbus::Error::Connection(
                io::Error::from_raw_os_error(code).into(),
                "unix:path=/dev/null".parse().unwrap(),
            ))
        };
        for (cause, expected) in [
            (connection(libc::EACCES), Denied),
            (connection(libc::ENOENT), Unavailable),
            (connection(libc::ECONNREFUSED), Unavailable),
            (connection(libc::ENOTSOCK), Unavailable),
            (ServiceError::Unavailable, Unavailable),
            (ServiceError::Locked, Locked),
            (ServiceError::Prompt, Denied),
            (ServiceError::PromptDisconnected, Failed),
            (
                ServiceError::ZbusFdo(BusError::ServiceUnknown(String::new())),
                Unavailable,
            ),
            (
                ServiceError::ZbusFdo(BusError::AccessDenied(String::new())),
                Denied,
            ),
            (
                ServiceError::Zbus(io::Error::from(io::ErrorKind::PermissionDenied).into()),
                Denied,
            ),
            (
                ServiceError::Zbus(io::Error::from(io::ErrorKind::ConnectionRefused).into()),
                Unavailable,
            ),
        ] {
            let error = StoreError::PlatformFailure(Box::new(cause));
            assert_eq!(linux_initialization_failure(&error), expected);
        }
    }

    struct RefusingStore(CredentialFailure);

    impl RefusingStore {
        fn error(&self) -> io::Error {
            io::Error::other(CredentialError {
                failure: self.0,
                os_status: None,
            })
        }
    }

    impl CredentialStore for RefusingStore {
        fn put(&self, _: &str, _: &str) -> io::Result<()> {
            Err(self.error())
        }
        fn get(&self, _: &str) -> io::Result<Zeroizing<String>> {
            Err(self.error())
        }
        fn delete(&self, _: &str) -> io::Result<()> {
            Err(self.error())
        }
    }

    #[test]
    fn headless_connections_survive_reopen_and_respect_os_denials() {
        let dir = tempfile::tempdir().unwrap();
        let open = |failure| {
            ConnectionStore::with_credentials(
                dir.path().join("config/connections"),
                Arc::new(LinuxConnectionCredentials {
                    primary: Arc::new(RefusingStore(failure)),
                    data_root: dir.path().to_owned(),
                }),
            )
        };
        let key = "\"".repeat(MAX_KEY);
        let info = open(CredentialFailure::Unavailable)
            .create(ConnectionPreset::ZaiCoding, Zeroizing::new(key.clone()))
            .unwrap();
        let mut binding = crate::agent_runtime::fake::fake_binding();
        binding.runtime = RuntimeKind::Opencode;
        binding.provider_id = info.provider_id;
        binding.auth_route = info.auth_route;
        binding.credential_ref = Some(info.credential_ref);
        binding.endpoint_ref = Some(info.endpoint_ref.clone());
        for failure in [
            CredentialFailure::Locked,
            CredentialFailure::Denied,
            CredentialFailure::Failed,
        ] {
            let store = open(failure);
            assert!(store
                .create(ConnectionPreset::ZaiCoding, Zeroizing::new(key.clone()))
                .is_err());
            assert!(store.resolve_opencode(&binding).is_err());
            assert!(store.revoke(&info.endpoint_ref).is_err());
        }
        for failure in [CredentialFailure::Unavailable, CredentialFailure::Missing] {
            let resolved = open(failure).resolve_opencode(&binding).unwrap();
            assert_eq!(resolved.environment()["IYAGI_PROVIDER_API_KEY"], key);
        }
        let store = open(CredentialFailure::Unavailable);
        store.revoke(&info.endpoint_ref).unwrap();
        assert!(store.resolve_opencode(&binding).is_err());
        assert!(store.revoke(&info.endpoint_ref).is_err());
    }

    /// 잡은 로그(이 스레드의 기본 구독자 — 다른 시험과 섞이지 않는다).
    #[derive(Clone, Default)]
    struct LogBuffer(Arc<std::sync::Mutex<Vec<u8>>>);
    impl io::Write for LogBuffer {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    fn capture<T>(run: impl FnOnce() -> T) -> (T, String) {
        let buffer = LogBuffer::default();
        let writer = buffer.clone();
        let subscriber = tracing_subscriber::fmt::Subscriber::builder()
            .with_max_level(tracing::Level::WARN)
            .with_ansi(false)
            .with_writer(move || writer.clone())
            .finish();
        let output = tracing::subscriber::with_default(subscriber, run);
        let text = buffer.0.lock().unwrap().clone();
        (output, String::from_utf8(text).unwrap())
    }

    /// keyring의 macOS 저장소가 돌려주는 모양 그대로 — OS 상태 코드를 담은 실패.
    #[cfg(target_os = "macos")]
    fn refused(status: i32) -> StoreError {
        use security_framework::base::Error;
        // 저장소의 분배: 접근 규칙 코드는 NoStorageAccess, 그 밖은 PlatformFailure.
        match status {
            -61 | -25244 | -25291 | -25292 | -25294 | -25295 => {
                StoreError::NoStorageAccess(Box::new(Error::from_code(status)))
            }
            other => StoreError::PlatformFailure(Box::new(Error::from_code(other))),
        }
    }

    /// macOS Security의 상태 코드가 말하는 거절 방식대로 가른다.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_os_status_code_tells_how_the_keychain_refused() {
        let locked = [-25308, -25315, -25320]; // 승인 창을 띄울 수 없음
        let denied = [-128, -25293, -25244, -25243, -61]; // 사용자·소유자·권한의 거절
        let unavailable = [-25291, -25292, -25294, -25295, -25307]; // 키체인 없음·읽기 전용
        for status in locked {
            assert_eq!(
                classify(&refused(status)).0,
                CredentialFailure::Locked,
                "{status}"
            );
        }
        for status in denied {
            assert_eq!(
                classify(&refused(status)).0,
                CredentialFailure::Denied,
                "{status}"
            );
        }
        for status in unavailable {
            assert_eq!(
                classify(&refused(status)).0,
                CredentialFailure::Unavailable,
                "{status}"
            );
        }
        // 모르는 코드는 keyring이 가른 대로(그 밖의 실패) — 짐작하여 거절이라고 하지 않는다.
        assert_eq!(classify(&refused(-999)).0, CredentialFailure::Failed);
        assert_eq!(
            classify(&refused(-25300)),
            (CredentialFailure::Failed, "platform_failure", Some(-25300))
        );
    }

    /// OS 상태 코드가 없어도(다른 플랫폼·keyring 자체의 실패) keyring이 가른 대로 분류한다.
    #[test]
    fn the_keyring_kind_classifies_without_an_os_status() {
        let denied = StoreError::NoStorageAccess(Box::new(io::Error::other("access rule")));
        assert_eq!(
            classify(&denied),
            (CredentialFailure::Denied, "no_storage_access", None)
        );
        let platform = StoreError::PlatformFailure(Box::new(io::Error::other("hr")));
        assert_eq!(
            classify(&platform),
            (CredentialFailure::Failed, "platform_failure", None)
        );
        assert_eq!(
            classify(&StoreError::NoEntry),
            (CredentialFailure::Missing, "no_entry", None)
        );
        assert_eq!(
            classify(&StoreError::NoDefaultStore),
            (CredentialFailure::Unavailable, "no_default_store", None)
        );
        assert_eq!(
            classify(&StoreError::TooLong("password".into(), 1)),
            (CredentialFailure::Failed, "too_long", None)
        );
        assert_eq!(
            classify(&StoreError::Invalid("service".into(), "nul".into())),
            (CredentialFailure::Failed, "invalid", None)
        );
        assert_eq!(
            classify(&StoreError::BadStoreFormat("db".into())),
            (CredentialFailure::Failed, "bad_store_format", None)
        );
        assert_eq!(
            classify(&StoreError::NotSupportedByStore("no store".into())),
            (CredentialFailure::Unavailable, "not_supported", None)
        );
        // 원문 바이트를 담는 변형 — 종류 이름은 정해진 `other`로만.
        assert_eq!(classify(&StoreError::BadEncoding(vec![0xff])).1, "other");
    }

    /// 분류 이름은 계약이다 — 화면(`automation.ai.storeError.*`)이 이 이름으로 문구를 고른다.
    #[test]
    fn reason_codes_are_stable_names() {
        assert_eq!(
            CredentialFailure::Unavailable.reason_code(),
            "credential_unavailable"
        );
        assert_eq!(CredentialFailure::Locked.reason_code(), "credential_locked");
        assert_eq!(CredentialFailure::Denied.reason_code(), "credential_denied");
        assert_eq!(CredentialFailure::Failed.reason_code(), "credential_failed");
        assert_eq!(
            CredentialFailure::Missing.reason_code(),
            "credential_missing"
        );
    }

    /// 저장소가 돌려주는 오류에는 분류와 OS 상태 코드만 있다 — OS 진단 문구도, 다른 내용도 없다.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_returned_error_carries_the_cause_and_no_os_text() {
        let error = store_error("save", &refused(-25308));
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(
            credential_failure(&error),
            Some(CredentialError {
                failure: CredentialFailure::Locked,
                os_status: Some(-25308)
            })
        );
        assert_eq!(
            error.to_string(),
            "the OS credential store is locked or cannot ask for the user's approval (credential_locked, OS status -25308)"
        );
        // OS가 붙이는 설명("User interaction is not allowed.")은 클라이언트로 가지 않는다.
        assert!(!error.to_string().to_lowercase().contains("interaction"));
    }

    /// 저장소가 아니라 다른 곳의 io 오류를 저장소 실패로 둔갑시키지 않는다.
    #[test]
    fn other_io_errors_are_not_store_failures() {
        assert_eq!(credential_failure(&io::Error::other("missing")), None);
        assert_eq!(
            credential_failure(&invalid("unsupported connection metadata")),
            None
        );
    }

    /// 로그는 원인을 말하고 키의 원문 바이트는 적지 않는다 — keyring 오류를 `{:?}`로
    /// 적으면 읽어 온 키 바이트가 그대로 나간다.
    #[test]
    fn the_log_names_the_cause_and_never_the_key_bytes() {
        let secret = b"sk-live-raw-key-bytes".to_vec();
        let (error, log) =
            capture(|| store_error("read", &StoreError::BadEncoding(secret.clone())));
        assert_eq!(
            credential_failure(&error).map(|failure| failure.failure),
            Some(CredentialFailure::Failed)
        );
        assert!(
            log.contains("OS credential store refused the request"),
            "{log}"
        );
        assert!(log.contains(r#"operation="read""#), "{log}");
        assert!(log.contains(r#"failure="credential_failed""#), "{log}");
        assert!(log.contains(r#"kind="other""#), "{log}");
        assert!(!log.contains("raw-key"), "{log}");
        let raw = String::from_utf8_lossy(&secret).into_owned();
        assert!(!log.contains(&raw), "{log}");

        // 분류를 싣지 않은 io 오류는 로그에만 적는다(writer.rs) — 여기서는 저장소가 아니므로 없다.
        let (error, quiet) = capture(|| io::Error::other("not a store failure"));
        assert!(credential_failure(&error).is_none());
        assert!(quiet.is_empty(), "{quiet}");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_log_carries_the_os_status_code() {
        let (_, log) = capture(|| store_error("save", &refused(-25244)));
        assert!(log.contains(r#"os_status=Some(-25244)"#), "{log}");
        assert!(log.contains(r#"failure="credential_denied""#), "{log}");
        assert!(log.contains(r#"operation="save""#), "{log}");
    }
}
