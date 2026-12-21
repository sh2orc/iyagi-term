//! One-shot terminal handoffs belong to the daemon. Store only the launch settings
//! and reader instructions. Read the excerpt from the source journal at firing time.
use crate::{
    automation::handoff as automation_handoff, orchestrator, scheduled_commands::wall_now_ms,
    state::DaemonState,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use term_contracts::{
    error::ErrorCode,
    ids::{AutomationId, ProcessIdentity, RequestId, SessionId, WorkloadId},
    launch::{launch_fingerprint, ClaudeProvider, LaunchMode, LaunchRequest, LaunchValidation},
    snapshot::AgentUsageLimits,
    RpcError, U64String,
};
use term_integrations::subscriptions::ProviderUsage;
use term_storage::RequestResolution;

#[derive(Clone, Deserialize, Serialize)]
struct Reservation {
    source_id: SessionId,
    pid: u32,
    agent: String,
    conversation: Option<String>,
    after_seq: U64String,
    #[serde(default)]
    resume_on_exit: bool,
    /// Switch once the source has this much quota left or less (0 = at the limit).
    #[serde(default)]
    switch_at_percent: u8,
    provider: String,
    model: String,
    request: LaunchRequest,
    prompt_header: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    summary_language: Option<crate::handoff::brief::Language>,
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "status", rename_all = "lowercase")]
enum Status {
    Armed,
    Review,
    Launching {
        fingerprint: String,
    },
    Interrupted {
        session_id: SessionId,
        workload_id: WorkloadId,
    },
    Completed {
        session_id: SessionId,
        workload_id: WorkloadId,
    },
    Failed {
        error: String,
    },
}

// Only journal coordinates and process identities cross a reboot. Never store
// CLI output or reuse a PID to reopen a source process.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
struct Checkpoint {
    through: u64,
    #[serde(default)]
    conversation: Option<String>,
    workload: WorkloadId,
    directory: String,
    quota: bool,
    children: Option<Vec<ProcessIdentity>>,
    #[serde(default)]
    shell: Option<ProcessIdentity>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Rule {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    automation: Option<automation_handoff::Binding>,
    reservation: Reservation,
    identity: ProcessIdentity,
    #[serde(default)]
    checkpoint: Option<Checkpoint>,
    #[serde(default)]
    attempt_id: Option<RequestId>,
    state: Status,
}

type Rules = HashMap<SessionId, Rule>;
pub(crate) struct Store {
    path: PathBuf,
    rules: Option<Rules>,
}

fn invalid(message: &str) -> RpcError {
    RpcError::new(ErrorCode::InvalidState, message)
}
fn storage_error() -> RpcError {
    invalid("handoff reservation storage unavailable")
}

impl Store {
    pub fn new(root: &Path) -> Self {
        Self {
            path: root.join("data/handoff-rules.json"),
            rules: None,
        }
    }

    pub fn has_pending(&mut self) -> bool {
        self.load().is_ok_and(|rules| {
            rules
                .values()
                .any(|r| matches!(r.state, Status::Armed | Status::Launching { .. }))
        })
    }

    fn load(&mut self) -> Result<&Rules, RpcError> {
        if self.rules.is_none() {
            self.rules = Some(match fs::read(&self.path) {
                Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| storage_error())?,
                Err(e) if e.kind() == io::ErrorKind::NotFound => Rules::new(),
                Err(_) => return Err(storage_error()),
            });
        }
        Ok(self.rules.as_ref().unwrap())
    }

    fn save(&mut self, rules: Rules) -> Result<(), RpcError> {
        let bytes = serde_json::to_vec(&rules).map_err(|_| storage_error())?;
        crate::paths::atomic_write(&self.path, &bytes).map_err(|_| storage_error())?;
        // A power failure must not roll back an acknowledged cancel or claim.
        #[cfg(unix)]
        if fs::File::open(self.path.parent().unwrap())
            .and_then(|dir| dir.sync_all())
            .is_err()
        {
            self.rules = None;
            return Err(storage_error());
        }
        self.rules = Some(rules);
        Ok(())
    }
}

fn bounded_file(path: PathBuf) -> Option<String> {
    use io::Read;
    let mut bytes = String::new();
    fs::File::open(path)
        .ok()?
        .take(512 * 1024 + 1)
        .read_to_string(&mut bytes)
        .ok()?;
    (bytes.len() <= 512 * 1024).then_some(bytes)
}

#[derive(Default, Serialize)]
struct Routes {
    opencode_openai: bool,
    kimi_models: Vec<String>,
    kimi_catalog: Vec<String>,
}

fn matching_accounts(open: &Value, codex: &Value) -> bool {
    open["openai"]["type"] == "oauth"
        && open["openai"]["accountId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .is_some_and(|id| codex["tokens"]["account_id"].as_str() == Some(id))
}

fn routes() -> Routes {
    let data = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(|p| PathBuf::from(p).join(".local/share"))
        });
    let open = std::env::var("OPENCODE_AUTH_CONTENT")
        .ok()
        .or_else(|| bounded_file(data?.join("opencode/auth.json")));
    let codex =
        crate::agent_session::codex_home().and_then(|dir| bounded_file(dir.join("auth.json")));
    let json = |s: Option<String>| {
        s.and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .unwrap_or_default()
    };
    let opencode_openai = matching_accounts(&json(open), &json(codex));
    let config = crate::agent_session::kimi_code_home()
        .and_then(|dir| bounded_file(dir.join("config.toml")))
        .and_then(|s| toml::from_str::<toml::Table>(&s).ok());
    let mut kimi_models = vec![];
    let mut kimi_catalog = vec![];
    if let Some(config) = config {
        let default = config.get("default_model").and_then(|v| v.as_str());
        if let Some(models) = config.get("models").and_then(|v| v.as_table()) {
            for (alias, entry) in models {
                if alias.len() > 128 || kimi_catalog.len() >= 128 {
                    continue;
                }
                kimi_catalog.push(alias.clone());
                if entry.get("provider").and_then(|v| v.as_str()) == Some("managed:kimi-code") {
                    kimi_models.push(alias.clone());
                    if Some(alias.as_str()) == default
                        && std::env::var_os("KIMI_MODEL_NAME").is_none()
                    {
                        kimi_models.push(String::new());
                    }
                }
            }
        }
    }
    Routes {
        opencode_openai,
        kimi_models,
        kimi_catalog,
    }
}

fn verified_route(provider: &str, model: &str) -> bool {
    match provider {
        "opencode" => model.starts_with("openai/") && routes().opencode_openai,
        "kimi" => routes().kimi_models.iter().any(|alias| alias == model),
        "codex" | "claude" | "zai" | "minimax" => true,
        _ => false,
    }
}

/// Z.ai and MiniMax run inside Claude Code.
fn target_agent(provider: &str) -> &str {
    match provider {
        "zai" | "minimax" => "claude",
        other => other,
    }
}

/// Whether the launch selector names the provider whose quota the rule checks.
/// A mismatch would send the work, and the bill, to another account.
fn selector_matches(r: &Reservation) -> bool {
    match &r.request.claude_provider {
        None => !matches!(r.provider.as_str(), "zai" | "minimax"),
        Some(ClaudeProvider::ZaiCodingPlan { .. }) => r.provider == "zai",
        Some(ClaudeProvider::MinimaxMPlan { main_model }) => {
            r.provider == "minimax" && (r.model.is_empty() || &r.model == main_model)
        }
    }
}

/// MiniMax-M4 draws on the weekly allowance only, so the 5-hour window says
/// nothing about it. Other models and an unknown model keep both windows.
fn for_model(mut usage: ProviderUsage, model: &str) -> ProviderUsage {
    if usage.provider == "minimax" && model.to_ascii_lowercase().starts_with("minimax-m4") {
        usage.windows.retain(|w| w.id != "5h");
    }
    usage
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
enum Action {
    Routes,
    List,
    Arm(Reservation),
    #[serde(rename = "arm_automation")]
    ArmAutomation {
        rule_id: AutomationId,
        #[serde(flatten)]
        reservation: Reservation,
    },
    Resume {
        source_id: SessionId,
        request_id: RequestId,
    },
    Cancel {
        source_id: SessionId,
        request_id: RequestId,
    },
    Ack {
        source_id: SessionId,
        request_id: RequestId,
    },
    Clear {
        source_id: SessionId,
        after_seq: U64String,
    },
}

fn report(rules: &Rules) -> Value {
    Value::Array(rules.values().map(|rule| {
        let r = &rule.reservation;
        let mut row = json!({"source_id":r.source_id,"request_id":r.request.request_id,"provider":r.provider,"cwd":r.request.cwd});
        if let Some(binding) = &rule.automation {
            row["automation_rule_id"] = json!(binding.rule_id);
        }
        match &rule.state {
            Status::Review => row["status"] = json!("review"),
            Status::Armed => row["status"] = json!("armed"),
            Status::Launching { .. } => row["status"] = json!("launching"),
            Status::Failed { error } => { row["status"] = json!("failed"); row["error"] = json!(error); }
            Status::Interrupted { session_id, workload_id } => {
                row["status"] = json!("interrupted");
                row["session_id"] = json!(session_id); row["workload_id"] = json!(workload_id);
            }
            Status::Completed { session_id, workload_id } => {
                row["status"] = json!("completed"); row["session_id"] = json!(session_id); row["workload_id"] = json!(workload_id);
            }
        }
        row
    }).collect())
}

pub(crate) fn rpc(state: &DaemonState, params: Value) -> Result<Value, RpcError> {
    let action: Action = serde_json::from_value(params)
        .map_err(|_| RpcError::new(ErrorCode::InvalidArgument, "invalid handoff action"))?;
    if matches!(action, Action::Routes) {
        return Ok(json!(routes()));
    }
    let mut store = state.handoffs.lock().unwrap_or_else(|p| p.into_inner());
    let rules = store.load()?;
    if matches!(action, Action::List) {
        return Ok(report(rules));
    }
    let mut rules = rules.clone();
    let (action, automation_rule) = match action {
        Action::ArmAutomation {
            rule_id,
            reservation,
        } => (Action::Arm(reservation), Some(rule_id)),
        other => (other, None),
    };
    let cancel_action = matches!(action, Action::Cancel { .. });
    match action {
        Action::Arm(r) => {
            if let Some(current) = rules.get(&r.source_id) {
                if current.reservation.request.request_id == r.request.request_id
                    && current.automation.as_ref().map(|b| &b.rule_id) == automation_rule.as_ref()
                {
                    return Ok(report(&rules));
                }
                return Err(invalid("source already has a handoff"));
            }
            let kind = target_agent(&r.provider);
            if !matches!(r.agent.as_str(), "claude" | "codex" | "opencode" | "kimi")
                || kind == r.agent
                || r.request.mode != LaunchMode::Shell
                || r.request.validate() != LaunchValidation::Valid
                || r.request.profile_id != format!("iyagi-handoff-{kind}")
                || !selector_matches(&r)
                || r.prompt_header.len() > 8192
                || r.switch_at_percent > 100
                || !r.request.env_overrides.iter().all(|(k, v)| {
                    kind == "kimi" && k == "KIMI_MODEL_THINKING_EFFORT" && v.len() <= 32
                })
                || crate::agent_watch::detect_agent_in_command(&r.request.program, &r.request.argv)
                    != Some(kind)
                || !verified_route(&r.provider, &r.model)
            {
                return Err(invalid("unsupported handoff route"));
            }
            // A reservation checks quota for the model it will actually launch.
            let mut models = r
                .request
                .argv
                .windows(2)
                .filter(|pair| pair[0] == "--model")
                .map(|pair| pair[1].as_str());
            let expected = if r.model.is_empty() {
                None
            } else if matches!(r.provider.as_str(), "zai" | "minimax") {
                Some("sonnet")
            } else {
                Some(r.model.as_str())
            };
            if models.next() != expected || models.next().is_some() {
                return Err(invalid("handoff model does not match launch settings"));
            }
            let identity = term_platform::identity::process_identity(r.pid)
                .ok_or_else(|| invalid("source process ended"))?;
            let mut rule = Rule {
                automation: automation_rule
                    .map(|id| automation_handoff::Binding::new(state, id, &r.source_id, &r.agent))
                    .transpose()?,
                attempt_id: None,
                checkpoint: None,
                reservation: r,
                identity,
                state: Status::Armed,
            };
            let entry = state
                .session(&rule.reservation.source_id)
                .and_then(|s| state.workload_entry(&s.workload_id));
            if !entry.is_some_and(|e| {
                e.lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .agent
                    .as_ref()
                    .is_some_and(|a| {
                        a.pid == rule.identity.pid
                            && a.agent == rule.reservation.agent
                            && (rule.reservation.conversation.is_none()
                                || a.session_id == rule.reservation.conversation)
                    })
            }) {
                return Err(invalid("source agent changed"));
            }
            source_ready(state, &rule, false)?;
            rule.checkpoint = Some(
                observe_source(state, &rule)?
                    .ok_or_else(|| invalid("cannot verify source for recovery"))?,
            );
            rules.insert(rule.reservation.source_id.clone(), rule);
        }
        Action::Resume {
            source_id,
            request_id,
        } => {
            let rule = rules
                .get_mut(&source_id)
                .ok_or_else(|| invalid("handoff changed"))?;
            if rule.reservation.request.request_id != request_id {
                return Err(invalid("handoff changed"));
            }
            if rule.state == Status::Review {
                rule.reservation.resume_on_exit = true;
                rule.state = Status::Armed;
            } else if !rule.reservation.resume_on_exit {
                return Err(invalid("handoff changed"));
            }
        }
        Action::Cancel {
            source_id,
            request_id,
        }
        | Action::Ack {
            source_id,
            request_id,
        } => {
            if let Some(rule) = rules.get(&source_id) {
                let allowed = match &rule.state {
                    Status::Armed | Status::Review => cancel_action,
                    Status::Failed { .. }
                    | Status::Completed { .. }
                    | Status::Interrupted { .. } => !cancel_action,
                    Status::Launching { .. } => false,
                };
                if rule.reservation.request.request_id != request_id || !allowed {
                    return Err(invalid("handoff changed"));
                }
                rules.remove(&source_id);
            } else if cancel_action {
                return Err(invalid("handoff already finished or cancelled"));
            } else {
                return Ok(report(&rules));
            }
        }
        Action::Clear {
            source_id,
            after_seq,
        } => {
            let Some(rule) = rules.get_mut(&source_id) else {
                return Ok(report(&rules));
            };
            if !matches!(rule.state, Status::Armed | Status::Review)
                || rule.reservation.after_seq >= after_seq
            {
                return Ok(report(&rules));
            }
            rule.reservation.after_seq = after_seq;
        }
        _ => unreachable!(),
    }
    store.save(rules)?;
    Ok(report(store.load()?))
}

pub(crate) const LIMIT_FRESH_MS: u64 = 300_000;

/// A CLI without turn reports (Kimi without its hooks) counts as idle after this
/// much silence with no child process running.
const HOOKLESS_QUIET_MS: u64 = 10_000;
/// The status bar polls subscriptions once a minute. These probes are uncached requests.
const SOURCE_PROBE_EVERY: Duration = Duration::from_secs(60);

#[derive(Default)]
struct SourceUsageCache {
    checked_at: Option<Instant>,
    usage: Option<ProviderUsage>,
}

impl SourceUsageCache {
    fn read(&mut self, probe: impl FnOnce() -> Option<ProviderUsage>) -> Option<&ProviderUsage> {
        if self
            .checked_at
            .is_none_or(|at| at.elapsed() >= SOURCE_PROBE_EVERY)
        {
            self.usage = probe();
            self.checked_at = Some(Instant::now());
        }
        self.usage.as_ref()
    }
}

fn exhausted(limits: AgentUsageLimits, switch_at_percent: u8, now: u64) -> bool {
    [limits.five_hour, limits.seven_day, limits.provider_window]
        .into_iter()
        .flatten()
        .any(|w| {
            w.used_percent.saturating_add(switch_at_percent) >= 100
                && w.resets_at_unix_ms.map_or(
                    now.saturating_sub(limits.observed_at_unix_ms) < LIMIT_FRESH_MS,
                    |reset| reset > now,
                )
        })
}

/// The source's account quota, read like the status bar does, is at or below the
/// threshold. Only Kimi and Claude Code on MiniMax: Claude and Codex report their
/// own limits to the daemon, and an OpenCode source does not say which account it uses.
fn subscription_below(usage: &ProviderUsage, switch_at_percent: u8, now: u64) -> bool {
    usage.status == "ready"
        && usage
            .observed_at
            .is_some_and(|at| now.saturating_sub(at) <= 300)
        && usage.windows.iter().any(|w| {
            !w.id.starts_with("model-scoped:")
                && w.remaining_percent <= f64::from(switch_at_percent)
                && w.resets_at.is_none_or(|at| at > now)
        })
}

/// Claude Code 안의 z.ai·MiniMax는 실제 실행 경로로 식별한다. Claude가 이 경로의
/// 한도를 직접 보고하지 않으므로 해당 계정의 사용량을 읽는다.
fn external_source(state: &DaemonState, r: &Reservation) -> Option<(&'static str, Option<String>)> {
    if r.agent == "kimi" {
        return Some(("kimi", None));
    }
    if r.agent != "claude" {
        return None;
    }
    let session = state.session(&r.source_id)?;
    let entry = state.workload_entry(&session.workload_id)?;
    let entry = entry.lock().unwrap_or_else(|p| p.into_inner());
    if entry.agent.as_ref().is_none_or(|agent| agent.pid != r.pid) {
        return None;
    }
    match entry.claude_provider.as_ref()? {
        ClaudeProvider::ZaiCodingPlan { .. } => Some(("zai", None)),
        ClaudeProvider::MinimaxMPlan { main_model } => Some(("minimax", Some(main_model.clone()))),
    }
}

/// The source reports its own limits (Claude's status line) at or past the threshold.
fn reported_low(state: &DaemonState, rule: &Rule) -> bool {
    let r = &rule.reservation;
    state
        .session(&r.source_id)
        .and_then(|s| state.workload_entry(&s.workload_id))
        .is_some_and(|entry| {
            let entry = entry.lock().unwrap_or_else(|p| p.into_inner());
            entry.agent.as_ref().is_some_and(|a| {
                a.pid == r.pid
                    && a.usage_limits
                        .is_some_and(|l| exhausted(l, r.switch_at_percent, wall_now_ms()))
            })
        })
}

fn source_ready(
    state: &DaemonState,
    rule: &Rule,
    external_quota_low: bool,
) -> Result<bool, RpcError> {
    let r = &rule.reservation;
    let Some(session) = state.session(&r.source_id) else {
        return Ok(false);
    };
    if session.actor_finalized.load(Ordering::Acquire)
        || term_platform::identity::process_identity(r.pid).as_ref() != Some(&rule.identity)
    {
        return Ok(false);
    }
    if state.guard_view(&session.workload_id).0.is_suspended() {
        return Ok(false);
    }
    // Read before the workload lock: never hold both.
    let quiet = rule.automation.is_some()
        && automation_handoff::screen_quiet(state, &r.source_id, HOOKLESS_QUIET_MS);
    let entry = state
        .workload_entry(&session.workload_id)
        .ok_or_else(|| invalid("source workload ended"))?;
    let entry = entry.lock().unwrap_or_else(|p| p.into_inner());
    let Some(agent) = &entry.agent else {
        return Ok(false);
    };
    let conversation = r
        .conversation
        .as_ref()
        .or_else(|| rule.checkpoint.as_ref()?.conversation.as_ref());
    if agent.pid != r.pid
        || agent.agent != r.agent
        || conversation
            .zip(agent.session_id.as_ref())
            .is_some_and(|(a, b)| a != b)
    {
        return Err(invalid("source conversation changed"));
    }
    // A rule target without turn reports is held from writing while the quota is
    // low, so silence there means the CLI finished its turn.
    let idle = agent.session_status.as_deref() == Some("idle")
        || (agent.session_status.is_none() && quiet);
    Ok(
        (conversation.is_none() || agent.session_id.as_ref() == conversation)
            && idle
            && (external_quota_low
                || agent
                    .usage_limits
                    .is_some_and(|limits| exhausted(limits, r.switch_at_percent, wall_now_ms()))),
    )
}

fn directory_id(path: &str) -> Option<String> {
    let metadata = fs::metadata(path).ok().filter(|m| m.is_dir())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(format!("{}:{}", metadata.dev(), metadata.ino()))
    }
    #[cfg(not(unix))]
    {
        let created = metadata
            .created()
            .ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?;
        Some(format!(
            "{}:{}",
            created.as_nanos(),
            fs::canonicalize(path).ok()?.display()
        ))
    }
}

/// 무장한 규칙의 체크포인트 fsync 주기(소유자 결정 2026-12-22). 그 아래에서는
/// 지난 체크포인트를 그대로 돌려준다 — 저널 fsync와 규칙 파일 재기록이
/// 출력 경로를 세우는 폭이 이 창마다 한 번으로 줄고, 크래시 복구 지점은
/// 최대 이만큼 늦아진다.
const CHECKPOINT_SYNC_EVERY: Duration = Duration::from_secs(10);

/// 세션별 마지막 체크포인트 동기화 시각(프로세스 수명 동안).
fn checkpoint_syncs() -> &'static Mutex<HashMap<SessionId, Instant>> {
    static SYNCS: OnceLock<Mutex<HashMap<SessionId, Instant>>> = OnceLock::new();
    SYNCS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 순수 판정: 마지막 동기화가 없거나 창을 넘었으면 지금이 동기화 차례다.
fn checkpoint_sync_due(last: Option<Instant>, now: Instant) -> bool {
    last.is_none_or(|at| now.duration_since(at) >= CHECKPOINT_SYNC_EVERY)
}

fn observe_source(state: &DaemonState, rule: &Rule) -> Result<Option<Checkpoint>, RpcError> {
    let r = &rule.reservation;
    let Some(session) = state.session(&r.source_id) else {
        return Ok(None);
    };
    if session.actor_finalized.load(Ordering::Acquire) {
        return Ok(None);
    }
    let Some(entry) = state.workload_entry(&session.workload_id) else {
        return Ok(None);
    };
    let through = session.last_seq.load(Ordering::Acquire);
    let (quota, conversation) = {
        let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        let Some(agent) = &guard.agent else {
            return Ok(None);
        };
        if agent.pid != r.pid || agent.agent != r.agent {
            return Ok(None);
        }
        if let Some(expected) = r
            .conversation
            .as_ref()
            .or_else(|| rule.checkpoint.as_ref()?.conversation.as_ref())
        {
            let Some(current) = &agent.session_id else {
                return Ok(None);
            };
            if current != expected {
                return Err(invalid("source conversation changed"));
            }
        }
        (
            agent.session_status.as_deref() == Some("idle")
                && agent
                    .usage_limits
                    .is_some_and(|l| exhausted(l, r.switch_at_percent, wall_now_ms())),
            agent.session_id.clone(),
        )
    };
    if term_platform::identity::process_identity(r.pid).as_ref() != Some(&rule.identity) {
        return Ok(None);
    }
    let Some(cwd) = term_platform::proc_scan::process_cwd(r.pid) else {
        return Ok(None);
    };
    if cwd != r.request.cwd {
        return Err(invalid("source directory changed"));
    }
    let directory = directory_id(&cwd).ok_or_else(|| invalid("source directory unavailable"))?;
    if rule
        .checkpoint
        .as_ref()
        .is_some_and(|cp| cp.directory != directory)
    {
        return Err(invalid("source directory changed"));
    }
    let children = term_platform::proc_scan::scan_tree_identities(&[r.pid], Duration::ZERO)
        .remove(&r.pid)
        .filter(|tree| tree.len() <= 128 && tree.contains(&rule.identity))
        .map(|mut tree| {
            tree.retain(|id| id != &rule.identity);
            tree.sort_by_key(|id| id.pid);
            tree
        });
    if rule
        .checkpoint
        .as_ref()
        .is_none_or(|old| old.through < through)
    {
        // 체크포인트가 없는 첫 관찰(무장)은 언제나 곧바로 동기화한다 — 돌려줄
        // 지난 지점이 없기 때문이다. 그 뒤로만 창 스로틀이 붙는다.
        if rule.checkpoint.is_some() {
            let now = Instant::now();
            let mut syncs = checkpoint_syncs()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if !checkpoint_sync_due(syncs.get(&r.source_id).copied(), now) {
                // 창 안이면 마지막 체크포인트가 아직 정확하다 — fsync도 규칙 파일
                // 재기록도 생략하고 그대로 돌려준다(관찰 기록도 바뀌지 않는다).
                drop(syncs);
                return Ok(rule.checkpoint.clone());
            }
            syncs.insert(r.source_id.clone(), now);
            drop(syncs);
        }
        let writer = session
            .journal_inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        if let Some(writer) = writer {
            writer
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .sync_handoff_checkpoint()
                .map_err(|_| storage_error())?;
        }
    }
    Ok(Some(Checkpoint {
        through,
        conversation,
        workload: session.workload_id.clone(),
        shell: state
            .shell_identity(&session.workload_id)
            .filter(|root| root != &rule.identity),
        directory,
        quota,
        children,
    }))
}

// Called after releasing the workload lock, including before a quota hook
// is acknowledged. A later prompt supersedes its earlier limit observation.
pub(crate) fn observe(state: &DaemonState, session: &SessionId) -> Result<(), RpcError> {
    let mut store = state.handoffs.lock().unwrap_or_else(|p| p.into_inner());
    let rules = store.load()?;
    let Some(rule) = rules.get(session).filter(|r| r.state == Status::Armed) else {
        return Ok(());
    };
    let update = observe_source(state, rule);
    if update.as_ref().err() == Some(&storage_error()) {
        return Err(storage_error());
    }
    let mut rules = match &update {
        Ok(None) => return Ok(()),
        Ok(point) if point == &rule.checkpoint => return Ok(()),
        _ => rules.clone(),
    };
    let rule = rules.get_mut(session).unwrap();
    match update {
        Ok(point) => rule.checkpoint = point,
        Err(e) => rule.state = Status::Failed { error: e.message },
    }
    store.save(rules)
}

fn still_present(identity: &ProcessIdentity) -> bool {
    if term_platform::identity::boot_id_reliable()
        && term_platform::identity::boot_id() != identity.boot_id
    {
        return false;
    }
    match term_platform::identity::process_identity(identity.pid) {
        Some(current) => current == *identity,
        None => term_platform::proc_scan::process_exists(identity.pid),
    }
}

// Only the old source's journal range can be handed over, even if the
// enclosing shell has since printed other commands or started another CLI.
fn recovery_context(state: &Arc<DaemonState>, rule: &Rule) -> Result<Option<Value>, RpcError> {
    let r = &rule.reservation;
    let cp = rule
        .checkpoint
        .as_ref()
        .ok_or_else(|| invalid("no verified source checkpoint"))?;
    if directory_id(&r.request.cwd).as_ref() != Some(&cp.directory) {
        return Err(invalid("source directory moved or replaced"));
    }
    if still_present(&rule.identity) || state.reconciliation_required.load(Ordering::Acquire) {
        return Ok(None);
    }
    let new_boot = term_platform::identity::boot_id_reliable()
        && term_platform::identity::boot_id() != rule.identity.boot_id;
    if !new_boot {
        let children = cp
            .children
            .as_ref()
            .ok_or_else(|| invalid("source children could not be verified"))?;
        if children.iter().any(still_present) {
            return Ok(None);
        }
        if let Some(root) = cp.shell.as_ref().filter(|id| still_present(id)) {
            let tree = term_platform::proc_scan::scan_tree_identities(&[root.pid], Duration::ZERO);
            if !tree
                .get(&root.pid)
                .is_some_and(|ids| ids.as_slice() == std::slice::from_ref(root))
            {
                return Ok(None);
            }
        }
    }
    let session = crate::session_recovery::load(state, &r.source_id)?;
    if session.workload_id != cp.workload {
        return Err(invalid("source workload changed"));
    }
    // An operator may already have reopened this conversation elsewhere.
    let entries: Vec<_> = state
        .workloads
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .values()
        .cloned()
        .collect();
    for entry in entries {
        let entry = entry.lock().unwrap_or_else(|p| p.into_inner());
        if !entry.state.is_terminal()
            && entry.agent.as_ref().is_some_and(|a| {
                (a.pid != r.pid || entry.workload_id != cp.workload)
                    && (entry.workload_id == cp.workload
                        || (cp.conversation.is_some()
                            && a.agent == r.agent
                            && a.session_id == cp.conversation))
            })
        {
            return Ok(None);
        }
    }
    let first = session
        .journal_segments
        .snapshot()
        .first_seq
        .max(r.after_seq.get().saturating_add(1));
    let through = session.last_seq.load(Ordering::Acquire).min(cp.through);
    let from = first.max(through.saturating_sub(127));
    if first > through {
        return Err(invalid("no retained output in source checkpoint"));
    }
    let page = crate::handoff::read_page(&session.journal_path, from, through)?;
    if page.trim().is_empty() {
        return Err(invalid("source checkpoint has no output"));
    }
    Ok(Some(
        json!({"first_seq": first.to_string(), "last_seq": through.to_string(), "recent": crate::automation::screen_digest(&page, 3500)}),
    ))
}

fn available(
    usage: &term_integrations::subscriptions::ProviderUsage,
    model: &str,
    now: u64,
) -> bool {
    if usage.status != "ready"
        || usage
            .observed_at
            .is_none_or(|at| now.saturating_sub(at) > 300)
    {
        return false;
    }
    let model = model
        .strip_prefix("openai/")
        .unwrap_or(model)
        .split('[')
        .next()
        .unwrap_or("")
        .to_lowercase()
        .replace('_', "-");
    let mut account = false;
    for w in &usage.windows {
        if let Some(bucket) = w.id.strip_prefix("model-scoped:") {
            let bucket = bucket
                .trim_end_matches("-primary")
                .trim_end_matches("-secondary")
                .to_lowercase()
                .replace('_', "-");
            if bucket.is_empty() || !format!("-{model}-").contains(&format!("-{bucket}-")) {
                continue;
            }
        } else if usage.provider == "zai" && !w.id.starts_with("tokens_limit") {
            continue;
        } else {
            account = true;
        }
        if w.remaining_percent <= 0.0 || w.resets_at.is_some_and(|at| at <= now) {
            return false;
        }
    }
    account
}

// Compare-and-set protects against cancellation, a clear, and replacement
// during a slow quota probe. The fingerprint is durable before starting the CLI.
fn transition(state: &DaemonState, old: &Rule, next: Status) -> Result<bool, RpcError> {
    commit_transition(state, old, next, old.attempt_id.clone())
}

fn commit_transition(
    state: &DaemonState,
    old: &Rule,
    next: Status,
    attempt: Option<RequestId>,
) -> Result<bool, RpcError> {
    let mut store = state.handoffs.lock().unwrap_or_else(|p| p.into_inner());
    let mut rules = store.load()?.clone();
    let Some(rule) = rules.get_mut(&old.reservation.source_id) else {
        return Ok(false);
    };
    if rule.reservation.request.request_id != old.reservation.request.request_id
        || rule.reservation.after_seq != old.reservation.after_seq
        || rule.attempt_id != old.attempt_id
        || rule.checkpoint != old.checkpoint
        || rule.reservation.resume_on_exit != old.reservation.resume_on_exit
        || rule.state != old.state
    {
        return Ok(false);
    }
    let leaves_armed = !matches!(next, Status::Armed);
    rule.attempt_id = attempt;
    rule.state = next;
    store.save(rules)?;
    // 무장 상태를 벗어났으면 동기화 시각 기록도 버린다.
    if leaves_armed {
        checkpoint_syncs()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&old.reservation.source_id);
    }
    Ok(true)
}

fn completed(outcome: orchestrator::LaunchOutcome) -> Status {
    use term_contracts::state::WorkloadState;
    if outcome.state == WorkloadState::Interrupted {
        return Status::Interrupted {
            session_id: outcome.session_id,
            workload_id: outcome.workload_id,
        };
    }
    if matches!(
        outcome.state,
        WorkloadState::Failed | WorkloadState::Cancelled
    ) {
        return Status::Failed {
            error: "target workload ended unsuccessfully".into(),
        };
    }
    Status::Completed {
        session_id: outcome.session_id,
        workload_id: outcome.workload_id,
    }
}

fn resolve_launch(state: &Arc<DaemonState>, rule: &Rule, result: Status) -> Result<(), RpcError> {
    if let Some(binding) = &rule.automation {
        let r = &rule.reservation;
        if let Status::Completed { session_id, .. } = &result {
            binding.transfer(state, &r.source_id, session_id, target_agent(&r.provider));
        } else {
            binding.release(state, &r.source_id);
        }
    }
    transition(state, rule, result)?;
    Ok(())
}

fn tick(
    state: &Arc<DaemonState>,
    rule: &mut Rule,
    source_usage: Option<&ProviderUsage>,
    target_available: impl FnOnce(&Reservation) -> bool,
) -> Result<(), RpcError> {
    let r = &rule.reservation;
    let attempt_id = rule.attempt_id.as_ref().unwrap_or(&r.request.request_id);
    if let Status::Launching { fingerprint } = &rule.state {
        // A restart or a failed receipt write may follow a successful launch.
        let result = match state
            .storage
            .resolve_request(attempt_id, fingerprint)
            .map_err(|_| storage_error())?
        {
            RequestResolution::Existing {
                workload_id,
                state: ws,
                ..
            } => {
                if ws == term_contracts::state::WorkloadState::Interrupted
                    && state
                        .storage
                        .shell_interrupted_before_spawn(&workload_id)
                        .map_err(|_| storage_error())?
                {
                    if let Some(binding) = &rule.automation {
                        binding.release(state, &r.source_id);
                    }
                    commit_transition(state, rule, Status::Armed, Some(RequestId::generate()))?;
                    return Ok(());
                }
                completed(orchestrator::existing_outcome(state, &workload_id, ws)?)
            }
            RequestResolution::New => Status::Armed,
            RequestResolution::Conflict => Status::Failed {
                error: "handoff request conflict".into(),
            },
        };
        return resolve_launch(state, rule, result);
    }
    let recovering = !still_present(&rule.identity);
    let intent = if let Some(binding) = &rule.automation {
        if recovering && !rule.checkpoint.as_ref().is_some_and(|cp| cp.quota) {
            return Err(invalid(
                "AI automation source ended before its limit was observed",
            ));
        }
        let Some(intent) = binding.intent(state, &r.source_id, false)? else {
            return Ok(());
        };
        if !automation_handoff::input_clear(state, &r.source_id) {
            return Ok(());
        }
        Some(intent)
    } else {
        None
    };
    let writer_exhausted = intent.as_ref().is_some_and(|i| i.writer_exhausted);
    let source_at_threshold = || {
        writer_exhausted
            || source_usage.is_some_and(|usage| {
                subscription_below(usage, r.switch_at_percent, wall_now_ms() / 1000)
            })
    };
    let context = if recovering {
        let cp = rule
            .checkpoint
            .as_ref()
            .ok_or_else(|| invalid("no verified source checkpoint"))?;
        if !r.resume_on_exit && !cp.quota {
            transition(state, rule, Status::Review)?;
            return Ok(());
        }
        let Some(context) = recovery_context(state, rule)? else {
            return Ok(());
        };
        context
    } else {
        // A surviving process owned by the previous daemon cannot be attached
        // to the new daemon. Wait for it to end instead of running both CLIs.
        if state
            .session(&r.source_id)
            .is_none_or(|s| s.actor_finalized.load(Ordering::Acquire))
        {
            return Ok(());
        }
        if !source_ready(state, rule, source_at_threshold())? {
            return Ok(());
        }
        let context = crate::handoff::prepare(
            state,
            json!({"session_id":r.source_id,"after_seq":r.after_seq}),
        )?;
        if !still_present(&rule.identity) {
            return Ok(());
        }
        if context["source_pid"] != r.pid
            || context["cwd"].as_str() != Some(&r.request.cwd)
            || !context["children"].is_array()
        {
            return Err(invalid("source directory or child processes changed"));
        }
        if !context["children"].as_array().unwrap().is_empty() {
            return Ok(());
        }
        context
    };
    if !target_available(r) {
        return Err(invalid("target subscription unavailable"));
    }
    // Use the firing-time snapshot, including a recovered checkpoint. Never ask
    // an exhausted writer to summarize its own handoff. Recheck readiness below.
    let recent = context["recent"].as_str().unwrap();
    let brief = r
        .summary_language
        .filter(|_| !writer_exhausted)
        .and_then(|lang| {
            let goal = intent.as_ref().map(|i| i.goal.as_str());
            crate::handoff::brief::generate(state, lang, recent, goal)
        });
    if recovering {
        if recovery_context(state, rule)?.is_none() {
            return Ok(());
        }
    } else if !source_ready(state, rule, source_at_threshold())?
        || crate::handoff::process_children(r.pid).is_none_or(|c| !c.is_empty())
    {
        return Ok(());
    }
    let mut request = r.request.clone();
    request.request_id = attempt_id.clone();
    let mut prompt = r
        .prompt_header
        .replace("{first_seq}", context["first_seq"].as_str().unwrap())
        .replace("{last_seq}", context["last_seq"].as_str().unwrap())
        .replace(
            "{reader_argv}",
            &crate::handoff::reader_argv(state, &r.source_id)?.to_string(),
        )
        + recent;
    if let Some(brief) = brief {
        prompt.push_str("\n\n");
        prompt.push_str(&brief);
    }
    if let Some(intent) = &intent {
        prompt = format!(
            "User goal (AI auto-input rule):\n{}\n\n{}",
            intent.goal, prompt
        );
        if let Some(note) = &intent.commit_note {
            prompt.push_str("\n\n");
            prompt.push_str(note);
        }
    }
    request.argv.push(prompt);
    let claimed = Status::Launching {
        fingerprint: launch_fingerprint(&request),
    };
    if *state.shutdown.borrow() || !transition(state, rule, claimed.clone())? {
        return Ok(());
    }
    rule.state = claimed;
    if *state.shutdown.borrow() {
        // Leave the claim for the next daemon, before touching the launch ledger.
        return Ok(());
    }
    if let Some(binding) = &rule.automation {
        // Claim the rule target after the slow probe and the durable launch claim.
        // An edit, pause or connection repair during the probe supersedes the intent.
        if !automation_handoff::input_clear(state, &r.source_id)
            || !binding.intent(state, &r.source_id, true)?.is_some_and(|i| {
                (!writer_exhausted || i.writer_exhausted)
                    && intent
                        .as_ref()
                        .is_some_and(|old| old.commit_note == i.commit_note)
            })
        {
            binding.release(state, &r.source_id);
            transition(state, rule, Status::Armed)?;
            return Ok(());
        }
    }
    let outcome = match orchestrator::launch(state.clone(), request) {
        Ok(outcome) => outcome,
        Err(error) => {
            // Recording the request and creating the PTY straddle a process
            // boundary. An error after the SQLite commit must use its receipt.
            if let Status::Launching { fingerprint } = &rule.state {
                match state.storage.resolve_request(attempt_id, fingerprint) {
                    Ok(RequestResolution::New) => {
                        if let Some(binding) = &rule.automation {
                            binding.release(state, &r.source_id);
                        }
                        return Err(error);
                    }
                    Ok(_) => return Ok(()),
                    Err(_) => return Err(storage_error()),
                }
            }
            return Err(error);
        }
    };
    resolve_launch(state, rule, completed(outcome))
}

pub(crate) fn run(state: Arc<DaemonState>) {
    let shutdown = state.shutdown.subscribe();
    let mut retry_after = HashMap::new();
    // Reservations can share a provider while using different thresholds and models.
    let mut source_usage_cache = HashMap::<&'static str, SourceUsageCache>::new();
    while !*shutdown.borrow() {
        let rules: Vec<_> = state
            .handoffs
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .load()
            .into_iter()
            .flat_map(|map| map.values())
            .filter(|r| matches!(r.state, Status::Armed | Status::Launching { .. }))
            .cloned()
            .collect();
        retry_after.retain(|id, _| {
            rules
                .iter()
                .any(|r| &r.reservation.request.request_id == id)
        });
        for mut rule in rules {
            if *shutdown.borrow() {
                return;
            }
            let mut source_usage = None;
            if rule.state == Status::Armed {
                if observe(&state, &rule.reservation.source_id).is_err() {
                    continue;
                }
                let current = state
                    .handoffs
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .load()
                    .ok()
                    .and_then(|rules| rules.get(&rule.reservation.source_id).cloned());
                let Some(current) = current.filter(|c| c.state == Status::Armed) else {
                    continue;
                };
                rule = current;
                let r = &rule.reservation;
                let probe = |provider: &str| {
                    state
                        .runtime
                        .block_on(term_integrations::subscriptions::handoff_usage(
                            provider,
                            &crate::paths::default_data_dir(),
                            state.paths.root(),
                        ))
                };
                if let Some((provider, model)) = external_source(&state, r) {
                    source_usage = source_usage_cache
                        .entry(provider)
                        .or_default()
                        .read(|| probe(provider))
                        .cloned()
                        .map(|usage| for_model(usage, model.as_deref().unwrap_or("")));
                }
                // Only the destination probe backs off. The source writer must
                // stay held between attempts while its allowance is low.
                if let Some(binding) = &rule.automation {
                    let low = source_usage.as_ref().is_some_and(|usage| {
                        subscription_below(usage, r.switch_at_percent, wall_now_ms() / 1000)
                    });
                    if low
                        || reported_low(&state, &rule)
                        || binding.writer_exhausted(&state, &r.source_id)
                    {
                        binding.hold(&state, &r.source_id);
                    }
                }
                if retry_after
                    .get(&r.request.request_id)
                    .is_some_and(|until| Instant::now() < *until)
                {
                    continue;
                }
            }
            if let Err(e) = tick(&state, &mut rule, source_usage.as_ref(), |r| {
                if !verified_route(&r.provider, &r.model) {
                    return false;
                }
                let model = match &r.request.claude_provider {
                    Some(ClaudeProvider::MinimaxMPlan { main_model }) => main_model,
                    _ => &r.model,
                };
                state
                    .runtime
                    .block_on(term_integrations::subscriptions::handoff_usage(
                        &r.provider,
                        &crate::paths::default_data_dir(),
                        state.paths.root(),
                    ))
                    .is_some_and(|u| available(&for_model(u, model), model, wall_now_ms() / 1000))
            }) {
                if e == invalid("target subscription unavailable") {
                    retry_after.insert(
                        rule.reservation.request.request_id.clone(),
                        Instant::now() + Duration::from_secs(60),
                    );
                } else if e != storage_error() {
                    let _ = transition(&state, &rule, Status::Failed { error: e.message });
                }
            }
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use term_contracts::snapshot::AgentUsageLimitWindow;

    #[test]
    fn checkpoint_sync_opens_only_outside_the_window() {
        let t0 = Instant::now();
        // 첫 관찰은 곧바로, 창 안의 재쓰기는 기다리고, 창이 지나면 다시.
        assert!(checkpoint_sync_due(None, t0));
        assert!(!checkpoint_sync_due(Some(t0), t0 + Duration::from_secs(5)));
        assert!(checkpoint_sync_due(Some(t0), t0 + CHECKPOINT_SYNC_EVERY));
    }

    fn limit(observed_at: u64, reset: Option<u64>) -> AgentUsageLimits {
        AgentUsageLimits {
            provider_window: None,
            five_hour: Some(AgentUsageLimitWindow {
                used_percent: 100,
                resets_at_unix_ms: reset,
            }),
            seven_day: None,
            observed_at_unix_ms: observed_at,
        }
    }

    #[test]
    fn expired_source_limits_and_unmatched_opencode_logins_do_not_qualify() {
        assert!(exhausted(limit(100, Some(200)), 0, 199));
        assert!(!exhausted(limit(100, Some(200)), 0, 200));
        assert!(!exhausted(limit(100, None), 0, 300_100));
        let open = json!({"openai":{"type":"oauth","accountId":"one"}});
        assert!(!matching_accounts(
            &open,
            &json!({"tokens":{"account_id":"two"}})
        ));
        assert!(!matching_accounts(&Value::Null, &Value::Null));
        assert!(matching_accounts(
            &open,
            &json!({"tokens":{"account_id":"one"}})
        ));
    }

    #[test]
    fn target_quota_requires_a_fresh_account_window_and_checks_the_selected_model() {
        use term_integrations::subscriptions::{ProviderUsage, UsageWindow};
        let window = |id: &str, remaining| UsageWindow {
            id: id.into(),
            label: id.into(),
            used_percent: 100.0 - remaining,
            remaining_percent: remaining,
            window_duration_minutes: None,
            resets_at: None,
            used: None,
            limit: None,
        };
        let mut usage = ProviderUsage {
            provider: "codex",
            display_name: "Codex",
            status: "ready",
            reason_code: None,
            detail: None,
            plan: None,
            observed_at: Some(1000),
            windows: vec![
                window("primary", 50.0),
                window("model-scoped:demo-primary", 0.0),
            ],
        };
        assert!(available(&usage, "openai/different", 1000));
        assert!(!available(&usage, "openai/demo", 1000));
        assert!(!available(&usage, "different", 1301));
        usage.windows.remove(0);
        assert!(!available(&usage, "different", 1000));
    }

    #[test]
    fn the_switch_threshold_applies_to_reported_limits_and_the_source_subscription() {
        use term_integrations::subscriptions::{ProviderUsage, UsageWindow};
        let mut limits = limit(100, Some(200));
        limits.five_hour.as_mut().unwrap().used_percent = 96;
        assert!(!exhausted(limits, 0, 150));
        assert!(exhausted(limits, 5, 150));
        assert!(!exhausted(limits, 3, 150));
        let window = |id: &str, remaining| UsageWindow {
            id: id.into(),
            label: id.into(),
            used_percent: 100.0 - remaining,
            remaining_percent: remaining,
            window_duration_minutes: None,
            resets_at: None,
            used: None,
            limit: None,
        };
        let mut usage = ProviderUsage {
            provider: "kimi",
            display_name: "Kimi Code",
            status: "ready",
            reason_code: None,
            detail: None,
            plan: None,
            observed_at: Some(1000),
            windows: vec![window("weekly", 40.0), window("five-hour", 4.0)],
        };
        let mut cache = SourceUsageCache::default();
        let first = cache.read(|| Some(usage.clone())).unwrap();
        assert!(subscription_below(first, 5, 1000));
        let second = cache
            .read(|| panic!("same account was probed twice"))
            .unwrap();
        assert!(!subscription_below(second, 3, 1000));
        cache.checked_at = Instant::now().checked_sub(SOURCE_PROBE_EVERY);
        assert!(cache.read(|| None).is_none());
        assert!(cache
            .read(|| panic!("failed probe repeated without waiting"))
            .is_none());
        // A stale reading or an elapsed reset says nothing about the quota now.
        assert!(!subscription_below(&usage, 5, 1301));
        usage.windows[1].resets_at = Some(900);
        assert!(!subscription_below(&usage, 5, 1000));
        // Model-scoped buckets do not describe the whole account.
        usage.windows = vec![window("model-scoped:k3-primary", 0.0)];
        assert!(!subscription_below(&usage, 5, 1000));
    }

    #[test]
    fn minimax_quota_follows_the_model_the_rule_runs() {
        use term_integrations::subscriptions::UsageWindow;
        let window = |id: &str, remaining| UsageWindow {
            id: id.into(),
            label: id.into(),
            used_percent: 100.0 - remaining,
            remaining_percent: remaining,
            window_duration_minutes: None,
            resets_at: None,
            used: None,
            limit: None,
        };
        let usage = |five_hour, weekly| ProviderUsage {
            provider: "minimax",
            display_name: "MiniMax",
            status: "ready",
            reason_code: None,
            detail: None,
            plan: None,
            observed_at: Some(1000),
            windows: vec![window("5h", five_hour), window("7d", weekly)],
        };
        let target =
            |five, week, model: &str| available(&for_model(usage(five, week), model), model, 1000);
        assert!(target(0.0, 40.0, "MiniMax-M4[1m]"));
        assert!(!target(40.0, 0.0, "MiniMax-M4[1m]"));
        assert!(!target(0.0, 40.0, "MiniMax-M3.1-Flash"));
        let source =
            |five, week, model| subscription_below(&for_model(usage(five, week), model), 5, 1000);
        assert!(!source(0.0, 40.0, "MiniMax-M4"));
        assert!(source(40.0, 4.0, "MiniMax-M4"));
        assert!(source(0.0, 40.0, "MiniMax-M3.1-Flash"));
        // Without a weekly window nothing proves that M4 has allowance left.
        let mut five_only = usage(40.0, 40.0);
        five_only.windows.truncate(1);
        assert!(!available(
            &for_model(five_only, "MiniMax-M4"),
            "MiniMax-M4",
            1000
        ));
        // Only MiniMax names its window this way; nobody else loses one.
        let mut other = usage(0.0, 40.0);
        other.provider = "codex";
        assert_eq!(for_model(other, "MiniMax-M4").windows.len(), 2);
    }

    #[test]
    fn a_rule_runs_only_on_the_provider_whose_quota_it_checks() {
        let matches = |provider: &str, model: &str, selector: Value| {
            let mut request = json!({
                "request_id": RequestId::generate(), "profile_id": "iyagi-handoff-claude",
                "program": "/bin/claude", "argv": [], "cwd": "/", "mode": "shell", "env_overrides": {},
                "cols": 80, "rows": 24, "priority": 1,
                "policy": {"reservation_bytes": "1048576", "cpu_slots": 1, "enforcement": "observe"}
            });
            if !selector.is_null() {
                request["claude_provider"] = selector;
            }
            selector_matches(
                &serde_json::from_value(json!({
                    "source_id": SessionId::generate(), "pid": 1, "agent": "codex", "after_seq": "0",
                    "provider": provider, "model": model, "request": request, "prompt_header": ""
                }))
                .unwrap(),
            )
        };
        let minimax = json!({"kind": "minimax_m_plan", "main_model": "MiniMax-M4[1m]"});
        let zai = json!({"kind": "zai_coding_plan", "main_model": "glm-5.3[1m]"});
        for (provider, selector) in [
            ("claude", Value::Null),
            ("zai", zai.clone()),
            ("minimax", minimax.clone()),
        ] {
            for named in ["claude", "codex", "zai", "minimax"] {
                let expected = named == provider
                    || (selector.is_null() && matches!(named, "claude" | "codex"));
                assert_eq!(
                    matches(named, "", selector.clone()),
                    expected,
                    "{named} {selector}"
                );
            }
        }
        assert!(matches("minimax", "MiniMax-M4[1m]", minimax.clone()));
        assert!(!matches("minimax", "MiniMax-M3.1-Flash", minimax));
        assert_eq!(target_agent("minimax"), "claude");
        assert_eq!(target_agent("zai"), "claude");
        assert_eq!(target_agent("kimi"), "kimi");
    }

    #[test]
    fn corrupt_reservations_are_preserved() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("data")).unwrap();
        let mut store = Store::new(root.path());
        fs::write(&store.path, "{").unwrap();
        assert!(store.load().is_err());
        assert_eq!(fs::read_to_string(&store.path).unwrap(), "{");
    }

    #[cfg(unix)]
    #[test]
    fn an_armed_minimax_rule_launches_claude_code_on_minimax() {
        use std::os::unix::fs::PermissionsExt;
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().canonicalize().unwrap();
        let daemon = crate::Daemon::start(dir.clone(), runtime.handle().clone()).unwrap();
        let state = &daemon.state;
        term_secrets::LocalSecretStore::new(state.paths.root())
            .write("zai-handoff-key")
            .unwrap();
        term_secrets::LocalSecretStore::minimax(state.paths.root())
            .write("minimax-handoff-key")
            .unwrap();
        let launch = |profile: &str, program: &Path, argv: Value| {
            json!({
                "request_id": RequestId::generate(), "profile_id": profile,
                "program": program, "argv": argv, "cwd": dir, "mode": "shell", "env_overrides": {},
                "cols": 80, "rows": 24, "priority": 1,
                "policy": {"reservation_bytes": "1048576", "cpu_slots": 1, "enforcement": "observe"}
            })
        };
        let source = orchestrator::launch(
            state.clone(),
            serde_json::from_value(launch(
                "shell",
                Path::new("/bin/sh"),
                json!(["-c", "echo JOURNAL-MARKER; read line"]),
            ))
            .unwrap(),
        )
        .unwrap();
        let entry = state.workload_entry(&source.workload_id).unwrap();
        let pid = entry.lock().unwrap().shell_pid.unwrap();
        crate::agent_watch::stamp_command_agent(state, &source.workload_id, "codex", &[], pid);
        {
            let mut entry = entry.lock().unwrap();
            let agent = entry.agent.as_mut().unwrap();
            agent.session_status = Some("idle".into());
            agent.usage_limits = Some(limit(wall_now_ms(), None));
        }
        let claude = dir.join("claude");
        let seen = dir.join("seen");
        fs::write(
            &claude,
            format!(
                "#!/bin/sh\nprintf '%s ' \"$ANTHROPIC_BASE_URL\" \"$ANTHROPIC_AUTH_TOKEN\" \"$ANTHROPIC_DEFAULT_SONNET_MODEL\" \"$1\" \"$2\" > {0}.tmp\nmv {0}.tmp {0}\n",
                seen.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&claude, fs::Permissions::from_mode(0o755)).unwrap();
        let mut request = launch(
            "iyagi-handoff-claude",
            &claude,
            json!(["--model", "sonnet"]),
        );
        let arm = |request: &Value| {
            json!({"action": "arm", "source_id": source.session_id, "pid": pid, "agent": "codex",
                "after_seq": "0", "provider": "minimax", "model": "MiniMax-M4[1m]", "request": request,
                "prompt_header": "journal {first_seq}..{last_seq}\n"})
        };
        // Without the selector this would open on the Anthropic account.
        assert!(rpc(state, arm(&request)).is_err());
        request["claude_provider"] =
            json!({"kind": "minimax_m_plan", "main_model": "MiniMax-M4[1m]"});
        rpc(state, arm(&request)).unwrap();
        let mut source_rule = state.handoffs.lock().unwrap().load().unwrap()[&source.session_id]
            .reservation
            .clone();
        source_rule.agent = "claude".into();
        entry.lock().unwrap().claude_provider = Some(ClaudeProvider::ZaiCodingPlan {
            main_model: "glm-5.3".into(),
        });
        assert_eq!(external_source(state, &source_rule), Some(("zai", None)));
        entry.lock().unwrap().claude_provider = Some(ClaudeProvider::MinimaxMPlan {
            main_model: "MiniMax-M4[1m]".into(),
        });
        assert_eq!(
            external_source(state, &source_rule),
            Some(("minimax", Some("MiniMax-M4[1m]".into())))
        );
        let deadline = Instant::now() + Duration::from_secs(10);
        while !seen.is_file() {
            assert!(Instant::now() < deadline, "the switch did not launch");
            let rule = state.handoffs.lock().unwrap().load().unwrap()[&source.session_id].clone();
            if rule.state == Status::Armed {
                let _ = tick(state, &mut rule.clone(), None, |r| r.provider == "minimax");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            fs::read_to_string(&seen).unwrap().trim_end(),
            "https://api.minimax.io/anthropic minimax-handoff-key MiniMax-M4[1m] --model sonnet"
        );
        assert!(!fs::read_to_string(dir.join("data/handoff-rules.json"))
            .unwrap()
            .contains("minimax-handoff-key"));
        entry.lock().unwrap().actor.as_ref().unwrap().cancel();
    }

    #[cfg(unix)]
    #[test]
    fn offline_handoff_reads_current_journal_and_recovers_launch_receipt_once() {
        use std::time::Instant;
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().canonicalize().unwrap();
        let daemon = crate::Daemon::start(dir.clone(), runtime.handle().clone()).unwrap();
        let state = &daemon.state;
        let request = |program: &Path, argv: Vec<&str>| -> LaunchRequest {
            serde_json::from_value(json!({
                "request_id": RequestId::generate(), "profile_id":"iyagi-handoff-codex",
                "program": program, "argv": argv, "cwd":dir, "mode":"shell", "env_overrides": {},
                "cols":80,"rows":24,"priority":1,"policy":{"reservation_bytes":"1048576","cpu_slots":1,"enforcement":"observe"}
            })).unwrap()
        };
        let source = orchestrator::launch(
            state.clone(),
            request(
                Path::new("/bin/sh"),
                vec!["-c", "echo JOURNAL-MARKER; read line"],
            ),
        )
        .unwrap();
        let entry = state.workload_entry(&source.workload_id).unwrap();
        let pid = entry.lock().unwrap().shell_pid.unwrap();
        crate::agent_watch::stamp_command_agent(state, &source.workload_id, "claude", &[], pid);
        let set_status = |status: &str| {
            let mut entry = entry.lock().unwrap();
            let agent = entry.agent.as_mut().unwrap();
            agent.session_status = Some(status.into());
            agent.usage_limits = Some(limit(wall_now_ms(), None));
        };
        let fake = dir.join("codex");
        std::os::unix::fs::symlink("/bin/echo", &fake).unwrap();
        let mut target = request(&fake, vec![]);
        target.argv = vec![
            "-c".into(),
            "forced_login_method=\"chatgpt\"".into(),
            "-c".into(),
            "model_provider=\"openai\"".into(),
        ];
        let arm = json!({"action":"arm","source_id":source.session_id,"pid":pid,"agent":"claude","after_seq":"0",
            "provider":"codex","model":"","request":target,"prompt_header":"journal {first_seq}..{last_seq}\n"});
        rpc(state, arm.clone()).unwrap();
        rpc(state, arm.clone()).unwrap(); // lost arm response
        let current = || state.handoffs.lock().unwrap().load().unwrap()[&source.session_id].clone();
        let interrupted = current();
        let cancel =
            json!({"action":"cancel","source_id":source.session_id,"request_id":target.request_id});
        let committed = dir.join("data/handoff-rules.json");
        let old_image = fs::read(&committed).unwrap();
        rpc(state, cancel.clone()).unwrap();
        // Even a *complete* leftover staging file must not undo an acknowledged cancel.
        fs::write(committed.with_extension("tmp"), old_image).unwrap();
        *state.handoffs.lock().unwrap() = Store::new(&dir);
        assert_eq!(rpc(state, json!({"action":"list"})).unwrap(), json!([]));
        assert!(!transition(
            state,
            &interrupted,
            Status::Failed {
                error: "late check".into()
            }
        )
        .unwrap());
        rpc(state, arm.clone()).unwrap();
        *state.handoffs.lock().unwrap() = Store::new(&dir);
        set_status("busy");
        tick(state, &mut current(), None, |_| {
            panic!("busy source probed a target")
        })
        .unwrap();
        set_status("idle");
        let deadline = Instant::now() + Duration::from_secs(4);
        while !crate::handoff::prepare(
            state,
            json!({"session_id":source.session_id,"after_seq":"0"}),
        )
        .is_ok_and(|v| {
            v["recent"]
                .as_str()
                .unwrap_or("")
                .contains("JOURNAL-MARKER")
        }) {
            assert!(Instant::now() < deadline, "missing source output");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(tick(state, &mut current(), None, |_| false).is_err());
        tick(state, &mut current(), None, |_| {
            rpc(state, cancel).unwrap();
            true
        })
        .unwrap();
        assert_eq!(state.storage.sessions().unwrap().len(), 1);
        rpc(state, arm).unwrap();
        let mut launched = current();
        tick(state, &mut launched, None, |_| true).unwrap();
        let result = rpc(state, json!({"action":"list"})).unwrap();
        assert_eq!(result[0]["status"], "completed");
        let target_id = &result[0]["session_id"];
        let deadline = Instant::now() + Duration::from_secs(4);
        while !crate::handoff::prepare(state, json!({"session_id":target_id,"after_seq":"0"}))
            .is_ok_and(|v| {
                v["recent"]
                    .as_str()
                    .unwrap_or("")
                    .contains("JOURNAL-MARKER")
            })
        {
            assert!(
                Instant::now() < deadline,
                "receiving CLI did not get the excerpt"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        // Simulate losing the receipt after the launch was recorded in SQLite.
        assert!(matches!(launched.state, Status::Launching { .. }));
        assert!(transition(state, &current(), launched.state.clone()).unwrap());
        *state.handoffs.lock().unwrap() = Store::new(&dir);
        tick(state, &mut current(), None, |_| {
            panic!("replayed a committed launch")
        })
        .unwrap();
        assert_eq!(rpc(state, json!({"action":"list"})).unwrap(), result);
        assert_eq!(state.storage.sessions().unwrap().len(), 2);
        assert!(!fs::read_to_string(dir.join("data/handoff-rules.json"))
            .unwrap()
            .contains("JOURNAL-MARKER"));
        rpc(
            state,
            json!({"action":"ack","source_id":source.session_id,"request_id":target.request_id}),
        )
        .unwrap();
        assert!(Store::new(&dir).load().unwrap().is_empty());
        entry.lock().unwrap().actor.as_ref().unwrap().cancel();
    }
}
