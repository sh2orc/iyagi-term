use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use term_contracts::error::{ErrorCode, RpcError};
use term_contracts::ids::{SessionId, U64String};
use term_contracts::rpc::RpcEventKind;
use term_contracts::summary::{SummaryConfig, SummaryRecord, SummaryStatus};

use crate::automation::{mask_secrets, writer};
use crate::paths::Paths;
use crate::state::DaemonState;

const CONFIG_MAX: u64 = 4096;
const RECORD_MAX: u64 = 512 * 1024;
const HISTORY_MAX: usize = 20;
const CALL_TIMEOUT: Duration = Duration::from_secs(45);
const SUMMARY_OUTPUT_TOKENS: u32 = 4_096;

struct RequestOptions<'a> {
    timeout: Duration,
    keep_going: Option<&'a dyn Fn() -> bool>,
    max_output_tokens: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredSummary {
    record: SummaryRecord,
    last_summarized_seq: U64String,
    #[serde(default)]
    history: Vec<SummaryRecord>,
}

impl StoredSummary {
    fn new(session_id: SessionId) -> Self {
        Self {
            record: SummaryRecord::empty(session_id),
            last_summarized_seq: U64String::new(0).expect("zero"),
            history: Vec::new(),
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
struct CallBudget {
    calls: VecDeque<u64>,
}

impl CallBudget {
    fn allow(&mut self, now_ms: u64, maximum: u32) -> bool {
        // After the clock moves back, a call stamped "later" still counts, but
        // only for an hour from now; otherwise the stored budget blocks until then.
        for at in self.calls.iter_mut() {
            *at = (*at).min(now_ms);
        }
        while self
            .calls
            .front()
            .is_some_and(|at| now_ms.saturating_sub(*at) >= 3_600_000)
        {
            self.calls.pop_front();
        }
        if self.calls.len() >= maximum as usize {
            return false;
        }
        self.calls.push_back(now_ms);
        true
    }
}

struct StaleCursor {
    source_seq: u64,
    checked_seq: u64,
    stale: bool,
}

pub struct SummaryService {
    pub(crate) requests: Arc<crate::automation::outline::Requests>,
    root: PathBuf,
    config: Mutex<SummaryConfig>,
    records: Mutex<HashMap<SessionId, StoredSummary>>,
    stale_cursors: Mutex<HashMap<SessionId, StaleCursor>>,
    budget: Mutex<Option<CallBudget>>,
    in_flight: Mutex<HashSet<SessionId>>,
}

impl SummaryService {
    pub fn open(paths: &Paths) -> Self {
        let root = paths.root().to_path_buf();
        let config = read_json(&root.join("summary.json"), CONFIG_MAX).unwrap_or_default();
        let mut records = HashMap::new();
        if let Ok(entries) = std::fs::read_dir(root.join("summaries")) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|value| value.to_str()) != Some("json") {
                    continue;
                }
                if let Some(stored) = read_json::<StoredSummary>(&path, RECORD_MAX) {
                    records.insert(stored.record.session_id.clone(), stored);
                }
            }
        }
        let budget_path = root.join("summary-budget.json");
        let budget = match std::fs::metadata(&budget_path) {
            Ok(_) => read_json(&budget_path, 64 * 1024),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                Some(CallBudget::default())
            }
            Err(_) => None,
        };
        Self {
            root,
            config: Mutex::new(config),
            records: Mutex::new(records),
            stale_cursors: Mutex::new(HashMap::new()),
            budget: Mutex::new(budget),
            in_flight: Mutex::new(HashSet::new()),
            requests: Arc::default(),
        }
    }

    fn config_path(&self) -> PathBuf {
        self.root.join("summary.json")
    }

    /// Reserve durably before the HTTP request; unavailable or corrupt state fails closed.
    fn reserve_call(&self, now_ms: u64, maximum: u32) -> Result<bool, RpcError> {
        let mut slot = self.budget.lock().unwrap_or_else(|p| p.into_inner());
        let budget = slot
            .as_mut()
            .ok_or_else(|| invalid("summary call budget is unavailable"))?;
        if !budget.allow(now_ms, maximum) {
            return Ok(false);
        }
        if let Err(error) = save_json(&self.root.join("summary-budget.json"), budget) {
            // No request was sent. Undo only the reservation just appended by allow().
            budget.calls.pop_back();
            return Err(error);
        }
        Ok(true)
    }

    fn record_path(&self, session_id: &SessionId) -> PathBuf {
        self.root
            .join("summaries")
            .join(format!("{session_id}.json"))
    }

    pub fn config(&self) -> SummaryConfig {
        self.config
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    pub fn set_config(&self, config: SummaryConfig) -> Result<SummaryConfig, RpcError> {
        if !(1..=1440).contains(&config.interval_min)
            || !(1..=120).contains(&config.max_calls_per_hour)
        {
            return Err(invalid(
                "summary interval or call limit is outside its allowed range",
            ));
        }
        save_json(&self.config_path(), &config)?;
        *self.config.lock().unwrap_or_else(|p| p.into_inner()) = config.clone();
        Ok(config)
    }

    pub fn set_enabled(
        &self,
        state: &DaemonState,
        session_id: SessionId,
        enabled: bool,
    ) -> Result<SummaryRecord, RpcError> {
        if state.session(&session_id).is_none() {
            return Err(invalid("session not found"));
        }
        let mut records = self.records.lock().unwrap_or_else(|p| p.into_inner());
        let stored = records
            .entry(session_id.clone())
            .or_insert_with(|| StoredSummary::new(session_id));
        let was_enabled = stored.record.enabled;
        let previous_error = stored.record.error.take();
        stored.record.enabled = enabled;
        if let Err(error) = save_json(&self.record_path(&stored.record.session_id), stored) {
            // Never start summarizing on a failed opt-in, or resume on a failed opt-out.
            stored.record.enabled = was_enabled && enabled;
            stored.record.error = previous_error;
            return Err(error);
        }
        Ok(stored.record.clone())
    }

    /// Delete the summaries of the sessions `keep` refuses.
    pub fn retain_sessions(&self, keep: impl Fn(&SessionId) -> bool) {
        let mut records = self.records.lock().unwrap_or_else(|p| p.into_inner());
        records.retain(|id, _| {
            keep(id)
                || match std::fs::remove_file(self.record_path(id)) {
                    Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                        // Kept in the list, so the next sweep tries again.
                        tracing::warn!(session = %id, %error, "summary delete failed");
                        true
                    }
                    _ => false,
                }
        });
        self.stale_cursors
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|id, _| records.contains_key(id));
    }

    pub fn list(
        &self,
        state: &DaemonState,
        session_ids: Option<Vec<SessionId>>,
    ) -> Vec<SummaryRecord> {
        let records = self.records.lock().unwrap_or_else(|p| p.into_inner());
        let ids = session_ids.unwrap_or_else(|| records.keys().cloned().collect());
        let mut result = Vec::new();
        for id in ids {
            let mut record = match records.get(&id) {
                Some(stored) => stored.record.clone(),
                None => StoredSummary::new(id.clone()).record,
            };
            if record.updated_at_ms > 0 {
                record.stale = state
                    .session(&id)
                    .is_some_and(|session| self.has_new_output(&session, record.source_seq.get()));
            }
            result.push(record);
        }
        result.sort_by(|a, b| a.session_id.as_str().cmp(b.session_id.as_str()));
        result
    }

    // Resize records share the journal sequence with output, but do not make
    // a suggestion stale. Incremental checks avoid rescanning old records.
    fn has_new_output(&self, session: &crate::sessions::SessionEntry, source_seq: u64) -> bool {
        let through = session.last_seq.load(Ordering::Acquire);
        if through <= source_seq {
            return false;
        }
        let mut cursors = self.stale_cursors.lock().unwrap_or_else(|p| p.into_inner());
        let cursor = cursors
            .entry(session.session_id.clone())
            .or_insert(StaleCursor {
                source_seq,
                checked_seq: source_seq,
                stale: false,
            });
        if cursor.source_seq != source_seq {
            *cursor = StaleCursor {
                source_seq,
                checked_seq: source_seq,
                stale: false,
            };
        }
        if cursor.stale {
            return true;
        }
        if through <= cursor.checked_seq {
            return false;
        }
        let writer = session
            .journal_inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        if let Some(writer) = writer {
            writer.lock().unwrap_or_else(|p| p.into_inner()).flush_now();
        }
        let head = session.journal_segments.snapshot();
        let mut next = cursor.checked_seq.saturating_add(1);
        while next <= through {
            let records = match crate::sessions::read_journal_range(
                &session.journal_path,
                &head,
                next,
                through,
                &session.journal_offsets,
            ) {
                Ok(records) if !records.is_empty() => records,
                // Missing, trimmed or unreadable records cannot prove freshness;
                // retry on the next check instead of caching a transient error.
                _ => return true,
            };
            for record in records {
                if record.seq != next {
                    return true;
                }
                cursor.checked_seq = record.seq;
                if record.output_bytes().is_some_and(|bytes| !bytes.is_empty()) {
                    cursor.stale = true;
                    return true;
                }
                if record.seq == through {
                    return false;
                }
                next = next.saturating_add(1);
            }
        }
        false
    }

    pub fn run_now(
        &self,
        state: &DaemonState,
        session_id: SessionId,
    ) -> Result<SummaryRecord, RpcError> {
        self.run(state, session_id, true, None)
    }

    pub(crate) fn run(
        &self,
        state: &DaemonState,
        session_id: SessionId,
        explicit: bool,
        keep_going: Option<&dyn Fn() -> bool>,
    ) -> Result<SummaryRecord, RpcError> {
        let check_cancelled = || {
            if keep_going.is_some_and(|wanted| !wanted()) {
                return Err(RpcError::new(
                    ErrorCode::CapabilityUnavailable,
                    "summary_cancelled",
                ));
            }
            Ok(())
        };
        check_cancelled()?;
        let session = state
            .session(&session_id)
            .ok_or_else(|| invalid("session not found"))?;
        let (previous, last_summarized, enabled) = {
            let records = self.records.lock().unwrap_or_else(|p| p.into_inner());
            let stored = records
                .get(&session_id)
                .cloned()
                .unwrap_or_else(|| StoredSummary::new(session_id.clone()));
            (
                stored.record.clone(),
                stored.last_summarized_seq,
                stored.record.enabled,
            )
        };
        if !enabled {
            return Err(invalid("summary is disabled for this session"));
        }
        if !explicit && !self.config().enabled {
            return Ok(previous);
        }
        let current_seq = session.last_seq.load(Ordering::Acquire);
        if current_seq == 0 || current_seq <= last_summarized.get() {
            return Ok(previous);
        }
        {
            let mut running = self.in_flight.lock().unwrap_or_else(|p| p.into_inner());
            if !running.insert(session_id.clone()) {
                return Ok(previous);
            }
        }
        struct RunningGuard<'a> {
            running: &'a Mutex<HashSet<SessionId>>,
            session_id: SessionId,
        }
        impl Drop for RunningGuard<'_> {
            fn drop(&mut self) {
                self.running
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&self.session_id);
            }
        }
        let _guard = RunningGuard {
            running: &self.in_flight,
            session_id: session_id.clone(),
        };

        let after = U64String::new(last_summarized.get()).expect("stored sequence");
        let handoff = match crate::handoff::prepare(
            state,
            json!({"session_id": session_id, "after_seq": after}),
        ) {
            Ok(value) => value,
            Err(error) => return self.commit_error(state, session_id, error.message),
        };
        let source_seq = handoff
            .get("last_seq")
            .and_then(Value::as_str)
            .unwrap_or("0")
            .to_owned();
        let agent = state
            .storage
            .list_agent_sessions_filtered(4, None, Some(&session.workload_id), Some(&session_id))
            .ok()
            .unwrap_or_default()
            .into_iter()
            .map(|record| {
                json!({
                    "agent": record.agent,
                    "title": record.title,
                    "cwd": record.cwd,
                    "end_reason": record.end_reason,
                })
            })
            .collect::<Vec<_>>();
        let terminal = handoff.get("recent").and_then(Value::as_str).unwrap_or("");
        if terminal.trim().is_empty() {
            return Ok(previous);
        }
        let endpoint = match writer::endpoint(state) {
            Ok(Some(endpoint)) => endpoint,
            Ok(None) => {
                return self.commit_error(state, session_id, "no AI connection is saved".to_owned())
            }
            Err(reason) => return self.commit_error(state, session_id, mask_secrets(&reason)),
        };
        let user_content = endpoint.mask_request_fields(json!({
            "new_terminal_output": terminal,
            "agent_sessions": agent,
            "previous_summary": previous.summary,
        }));
        let messages = json!([
            {"role": "system", "content": SUMMARY_PROMPT},
            {"role": "user", "content": serde_json::to_string_pretty(&user_content).unwrap_or_default()}
        ]);
        let result = self.request_inner(
            state,
            &endpoint,
            &messages,
            RequestOptions {
                timeout: CALL_TIMEOUT,
                keep_going,
                max_output_tokens: Some(SUMMARY_OUTPUT_TOKENS),
            },
            parse_answer,
        );
        // A cancelled manual request must not publish a provider failure.
        check_cancelled()?;
        let mut record = match result {
            Ok(record) => record,
            Err(error) => return self.commit_error(state, session_id, mask_secrets(&error)),
        };
        record.session_id = session_id.clone();
        record.enabled = true;
        record.source_seq =
            U64String::parse(&source_seq).map_err(|_| invalid("invalid source sequence"))?;
        record.updated_at_ms = wall_now_ms();
        record.stale = self.has_new_output(&session, record.source_seq.get());

        let mut records = self.records.lock().unwrap_or_else(|p| p.into_inner());
        let stored = records
            .entry(session_id.clone())
            .or_insert_with(|| StoredSummary::new(session_id.clone()));
        if !stored.record.enabled {
            return Ok(stored.record.clone());
        }
        record.enabled = stored.record.enabled;
        stored.last_summarized_seq = record.source_seq.clone();
        stored.history.insert(0, record.clone());
        stored.history.truncate(HISTORY_MAX);
        stored.record = record.clone();
        let stored = stored.clone();
        drop(records);
        save_json(&self.record_path(&session_id), &stored)?;
        state.broadcast_control(RpcEventKind::SummaryUpdated, json!({"record": record}));
        Ok(record)
    }

    /// One-shot handoffs share the model admission and hourly call budget, but never
    /// enable periodic summaries, write a summary record or advance its journal cursor.
    pub(crate) fn request<T>(
        &self,
        state: &DaemonState,
        endpoint: &writer::Endpoint,
        messages: &Value,
        timeout: Duration,
        parse: impl FnOnce(&str) -> Result<T, String>,
    ) -> Result<T, String> {
        self.request_with_cancel(state, endpoint, messages, timeout, None, parse)
    }

    pub(crate) fn request_with_cancel<T>(
        &self,
        state: &DaemonState,
        endpoint: &writer::Endpoint,
        messages: &Value,
        timeout: Duration,
        keep_going: Option<&dyn Fn() -> bool>,
        parse: impl FnOnce(&str) -> Result<T, String>,
    ) -> Result<T, String> {
        // Handoffs and outline rewrites share admission and the hourly budget,
        // but do not inherit the terminal summary output limit.
        self.request_inner(
            state,
            endpoint,
            messages,
            RequestOptions {
                timeout,
                keep_going,
                max_output_tokens: None,
            },
            parse,
        )
    }

    fn request_inner<T>(
        &self,
        state: &DaemonState,
        endpoint: &writer::Endpoint,
        messages: &Value,
        options: RequestOptions<'_>,
        parse: impl FnOnce(&str) -> Result<T, String>,
    ) -> Result<T, String> {
        let RequestOptions {
            timeout,
            keep_going,
            max_output_tokens,
        } = options;
        if keep_going.is_some_and(|wanted| !wanted()) {
            return Err("request cancelled".into());
        }
        let lease = state.acquire_call(
            &mut state.ledger.waiter(),
            term_core::reservation::ResourceClass::Summary,
            Some(endpoint.profile(messages)),
            Some(timeout),
        )?;
        if keep_going.is_some_and(|wanted| !wanted()) {
            return Err("request cancelled".into());
        }
        if !self
            .reserve_call(wall_now_ms(), self.config().max_calls_per_hour)
            .map_err(|error| error.message)?
        {
            return Err("hourly summary call limit reached".into());
        }
        let response = writer::post_chat(
            endpoint,
            messages,
            max_output_tokens,
            lease.remaining().unwrap_or(timeout),
            keep_going,
            Some(&lease),
        )
        .map_err(|error| error.message);
        let received = response.is_ok();
        let result = response
            .and_then(|answer| {
                answer_content(&answer)
                    .ok_or_else(|| "summary response has no message content".to_owned())
            })
            .and_then(|content| parse(&content));
        if received {
            lease.outcome(if result.is_ok() {
                term_core::reservation::CallOutcome::Valid
            } else {
                term_core::reservation::CallOutcome::Invalid
            });
        }
        if result.is_err() {
            lease.discard_sample();
        }
        result
    }

    fn commit_error(
        &self,
        state: &DaemonState,
        session_id: SessionId,
        error: String,
    ) -> Result<SummaryRecord, RpcError> {
        let mut records = self.records.lock().unwrap_or_else(|p| p.into_inner());
        let stored = records
            .entry(session_id.clone())
            .or_insert_with(|| StoredSummary::new(session_id.clone()));
        // Match the success path: a disabled session must not publish a late round.
        if !stored.record.enabled {
            return Ok(stored.record.clone());
        }
        stored.record.status = SummaryStatus::Error;
        stored.record.error = Some(error);
        let record = stored.record.clone();
        let stored = stored.clone();
        drop(records);
        save_json(&self.record_path(&session_id), &stored)?;
        state.broadcast_control(RpcEventKind::SummaryUpdated, json!({"record": record}));
        Ok(record)
    }

    fn enabled_sessions(&self) -> Vec<SessionId> {
        self.records
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .filter(|stored| stored.record.enabled)
            .map(|stored| stored.record.session_id.clone())
            .collect()
    }

    /// One scheduled round: only the terminals turned on, and nothing while
    /// summaries are off. `stopped` is checked between terminals.
    pub fn run_round(&self, state: &DaemonState, stopped: impl Fn() -> bool) {
        for session_id in self.enabled_sessions() {
            if stopped() {
                return;
            }
            if let Err(error) = self.run(state, session_id.clone(), false, None) {
                tracing::debug!(session = %session_id, %error, "summary round skipped");
            }
        }
    }
}

pub fn run(state: Arc<DaemonState>) {
    let shutdown = state.shutdown.subscribe();
    let mut last_run = Instant::now();
    loop {
        if *shutdown.borrow() {
            return;
        }
        let config = state.summary.config();
        if config.enabled
            && last_run.elapsed() >= Duration::from_secs(config.interval_min as u64 * 60)
        {
            state.summary.run_round(&state, || *shutdown.borrow());
            last_run = Instant::now();
        }
        std::thread::sleep(Duration::from_secs(1));
    }
}

pub(crate) fn parse_json_answer(content: &str) -> Result<Value, String> {
    let trimmed = content.trim();
    let without_fence = trimmed
        .strip_prefix("```")
        .and_then(|value| value.strip_suffix("```"))
        .map(|value| {
            let body = value.trim_start_matches([' ', '\t']);
            match body.get(..4) {
                Some(label) if label.eq_ignore_ascii_case("json") => &body[4..],
                _ => body,
            }
        })
        .unwrap_or(trimmed)
        .trim();
    serde_json::from_str(without_fence).map_err(|_| "summary response is not valid JSON".to_owned())
}

fn parse_answer(content: &str) -> Result<SummaryRecord, String> {
    let value = parse_json_answer(content)?;
    let object = value
        .as_object()
        .ok_or_else(|| "summary response must be an object".to_owned())?;
    let status = match object.get("status").and_then(Value::as_str) {
        Some("working") => SummaryStatus::Working,
        Some("waiting_input") => SummaryStatus::WaitingInput,
        Some("done") => SummaryStatus::Done,
        Some("error") => SummaryStatus::Error,
        Some("idle") => SummaryStatus::Idle,
        _ => return Err("summary response has an unknown status".into()),
    };
    let summary = object
        .get("summary")
        .and_then(Value::as_str)
        .ok_or_else(|| "summary text is missing".to_owned())?;
    let summary = mask_secrets(summary)
        .lines()
        .take(3)
        .collect::<Vec<_>>()
        .join("\n");
    if summary.trim().is_empty() {
        return Err("summary text is empty".into());
    }
    if summary.chars().count() > 4096 {
        return Err("summary text is too long".into());
    }
    let needs_attention = object
        .get("needs_attention")
        .and_then(Value::as_bool)
        .ok_or_else(|| "needs_attention must be boolean".to_owned())?;
    let suggested_input = match object.get("suggested_input") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(mask_secrets(text)),
        Some(_) => return Err("suggested_input is invalid".into()),
    };
    if suggested_input
        .as_ref()
        .is_some_and(|value| value.len() > 4096 || value.chars().any(|c| c == '\0'))
    {
        return Err("suggested_input is invalid".into());
    }
    Ok(SummaryRecord {
        session_id: SessionId::generate(),
        enabled: true,
        status,
        summary,
        needs_attention,
        suggested_input,
        source_seq: U64String::new(0).expect("zero"),
        updated_at_ms: 0,
        error: None,
        stale: false,
    })
}

fn answer_content(answer: &Value) -> Option<String> {
    let choice = answer.get("choices")?.get(0)?;
    // A truncated or failed response can still contain syntactically valid JSON.
    // Providers name a cut differently (`max_tokens`, `sensitive`, …): only `stop` or none is whole.
    let finish = &choice["finish_reason"];
    if !answer["error"].is_null()
        || !choice["error"].is_null()
        || !(finish.is_null()
            || finish
                .as_str()
                .is_some_and(|reason| reason.eq_ignore_ascii_case("stop")))
    {
        return None;
    }
    let content = choice.get("message")?.get("content")?;
    let text = match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .map(|part| part.get("text")?.as_str())
            .collect::<Option<String>>()?,
        _ => return None,
    };
    (!text.trim().is_empty()).then_some(text)
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path, maximum: u64) -> Option<T> {
    use std::io::Read as _;
    let file = std::fs::File::open(path).ok()?;
    let mut bytes = Vec::new();
    file.take(maximum + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > maximum {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

fn save_json<T: Serialize>(path: &Path, value: &T) -> Result<(), RpcError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(io_error)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
                .map_err(io_error)?;
        }
    }
    let bytes = serde_json::to_vec_pretty(value).map_err(|error| invalid(error.to_string()))?;
    crate::paths::atomic_write(path, &bytes).map_err(io_error)
}

fn io_error(error: std::io::Error) -> RpcError {
    RpcError::new(
        ErrorCode::DaemonUnavailable,
        format!("summary storage failed: {error}"),
    )
}

fn invalid(message: impl Into<String>) -> RpcError {
    RpcError::new(ErrorCode::InvalidArgument, message)
}

fn wall_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

const SUMMARY_PROMPT: &str = "Summarize the terminal in at most three lines. Reply only with JSON: {status: working|waiting_input|done|error|idle, summary: string, needs_attention: boolean, suggested_input?: string}. Never execute or ask to execute secrets. suggested_input is only a draft for a human, never an automatic instruction.";

#[cfg(test)]
mod tests {
    use super::*;

    fn paths() -> (tempfile::TempDir, Paths) {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::init(dir.path()).unwrap();
        (dir, paths)
    }

    #[test]
    fn config_is_opt_in_and_persistent_with_validation() {
        let (_dir, paths) = paths();
        let service = SummaryService::open(&paths);
        assert_eq!(service.config(), SummaryConfig::default());
        assert!(service
            .set_config(SummaryConfig {
                enabled: true,
                interval_min: 0,
                max_calls_per_hour: 12
            })
            .is_err());
        let expected = SummaryConfig {
            enabled: true,
            interval_min: 5,
            max_calls_per_hour: 3,
        };
        service.set_config(expected.clone()).unwrap();
        assert_eq!(SummaryService::open(&paths).config(), expected);
    }

    #[test]
    fn late_failure_preserves_a_disabled_summary() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let service = &state.summary;
        let id = SessionId::generate();
        let mut stored = StoredSummary::new(id.clone());
        stored.record.summary = "previous summary".into();
        stored.record.status = SummaryStatus::Working;
        stored.record.updated_at_ms = 42;
        // The session was switched off while a round was in flight.
        let path = service.record_path(&id);
        save_json(&path, &stored).unwrap();
        let before = std::fs::read(&path).unwrap();
        service
            .records
            .lock()
            .unwrap()
            .insert(id.clone(), stored.clone());
        let result = service
            .commit_error(&state, id.clone(), "late failure".into())
            .unwrap();
        assert_eq!(result, stored.record);
        assert_eq!(
            service.list(&state, Some(vec![id.clone()])),
            vec![stored.record.clone()]
        );
        assert_eq!(std::fs::read(&path).unwrap(), before);

        stored.record.enabled = true;
        service.records.lock().unwrap().insert(id.clone(), stored);
        let result = service
            .commit_error(&state, id, "current failure".into())
            .unwrap();
        assert_eq!(result.error.as_deref(), Some("current failure"));
        let _ = state.shutdown.send(true);
    }

    #[test]
    fn call_budget_rejects_over_limit_and_ages_old_calls() {
        let mut budget = CallBudget::default();
        assert!(budget.allow(1_000, 2));
        assert!(budget.allow(2_000, 2));
        assert!(!budget.allow(3_000, 2));
        assert!(budget.allow(3_601_000, 2));
    }

    #[test]
    fn call_budget_keeps_its_limit_but_recovers_after_the_clock_moves_back() {
        let mut budget = CallBudget::default();
        let day = 86_400_000;
        assert!(budget.allow(10 * day, 2));
        assert!(budget.allow(10 * day + 1_000, 2));
        // The clock moved back a day: both calls still count...
        assert!(!budget.allow(9 * day, 2));
        // ...for an hour from now, not until the clock reaches day 10 again.
        assert!(budget.allow(9 * day + 3_600_000, 2));
    }

    #[test]
    fn call_budget_survives_restart_and_corruption_fails_closed() {
        let (_dir, paths) = paths();
        let service = SummaryService::open(&paths);
        assert!(service.reserve_call(1_000, 1).unwrap());
        drop(service);
        let restarted = SummaryService::open(&paths);
        assert!(!restarted.reserve_call(2_000, 1).unwrap());
        assert!(restarted.reserve_call(3_601_000, 1).unwrap());
        drop(restarted);
        std::fs::write(paths.root().join("summary-budget.json"), "invalid").unwrap();
        assert!(SummaryService::open(&paths)
            .reserve_call(4_000_000, 1)
            .is_err());
    }

    #[test]
    fn summary_accepts_json_fence_label_variants_only() {
        let body = r#"{"status":"idle","summary":"quiet","needs_attention":false}"#;
        for label in ["", "json", "JSON", "Json", " jSoN "] {
            let reply = format!("```{label}\r\n{body}\r\n```");
            assert_eq!(parse_answer(&reply).unwrap().summary, "quiet", "{label:?}");
        }
        assert!(parse_answer(&format!("```yaml\n{body}\n```")).is_err());
        assert!(parse_answer(&format!("```Json\n{body}")).is_err());
    }

    #[test]
    fn parses_bounded_json_and_masks_secrets_in_summary_and_draft() {
        let record = parse_answer("```json\n{\"status\":\"waiting_input\",\"summary\":\"one\\ntwo\\nthree\\nfour\",\"needs_attention\":true,\"suggested_input\":\"API_KEY=sk-12345678901234567890\"}\n```").unwrap();
        assert_eq!(record.status, SummaryStatus::WaitingInput);
        assert_eq!(record.summary, "one\ntwo\nthree");
        assert!(record.needs_attention);
        assert!(!record
            .suggested_input
            .unwrap()
            .contains("sk-12345678901234567890"));
        assert!(parse_answer("not json").is_err());
        assert!(parse_answer("{\"status\":\"unknown\"}").is_err());
    }

    #[test]
    fn incomplete_or_failed_reply_does_not_supply_applicable_outline_content() {
        let content = json!({
            "goal": "Replace original goal",
            "steps": [{"text": "Review", "after": []}],
            "requirements": ["Reviewed"]
        })
        .to_string();
        let mut reply = json!({"choices": [{
            "finish_reason": "stop", "message": {"content": content}
        }]});
        assert_eq!(answer_content(&reply).as_ref(), Some(&content));
        for reason in ["length", "content_filter", "error"] {
            reply["choices"][0]["finish_reason"] = json!(reason);
            assert_eq!(answer_content(&reply), None, "{reason}");
        }
        reply["choices"][0]["finish_reason"] = json!("stop");
        reply["choices"][0]["error"] = json!({"message": "generation failed"});
        assert_eq!(answer_content(&reply), None);
        reply["choices"][0]["error"] = Value::Null;
        reply["error"] = json!({"message": "generation failed"});
        assert_eq!(answer_content(&reply), None);
    }

    /// 끝 이유의 이름은 주소마다 다르다(Z.ai·MiniMax `sensitive`·`network_error`, Anthropic 계열
    /// `max_tokens`) — writer.rs `read_reply`처럼 `stop`이 아니면 문법이 맞아도 쓰지 않는다.
    #[test]
    fn a_reply_cut_off_under_another_finish_reason_supplies_no_content() {
        let content = json!({"status":"waiting_input", "summary":"asks", "needs_attention":true,
            "suggested_input":"yes"})
        .to_string();
        let reply = |reason: Value| json!({"choices": [{"finish_reason": reason, "message": {"content": content}}]});
        for reason in [
            json!("max_tokens"),
            json!("sensitive"),
            json!("network_error"),
            json!("overlength"),
            json!("unknown"),
            json!(""),
            json!(42),
            json!(["stop"]),
        ] {
            assert_eq!(answer_content(&reply(reason.clone())), None, "{reason}");
        }
        for reason in [json!("stop"), json!("STOP"), Value::Null] {
            assert_eq!(
                answer_content(&reply(reason.clone())).as_ref(),
                Some(&content),
                "{reason}"
            );
        }
        let missing = json!({"choices": [{"message": {"content": content}}]});
        assert_eq!(answer_content(&missing).as_ref(), Some(&content));
    }

    /// 끝 이유를 빼는 제공자도 받는다. 그때 잘린 제안을 막는 것은 온전한 JSON과 닫힌 펜스뿐이다.
    #[test]
    fn a_reply_without_finish_reason_still_needs_a_whole_json_answer() {
        let whole = r#"{"status":"waiting_input","summary":"asks","needs_attention":true,"suggested_input":"git push --force-with-lease origin main"}"#;
        let read = |content: &str| {
            let answer = json!({"choices": [{"message": {"content": content}}]});
            parse_answer(&answer_content(&answer).expect("no finish reason is accepted"))
        };
        assert_eq!(
            read(whole).unwrap().suggested_input.as_deref(),
            Some("git push --force-with-lease origin main")
        );
        for cut in [
            whole[..whole.len() - 20].to_owned(),
            whole[..whole.len() - 1].to_owned(),
            format!("```json\n{whole}\n``"),
            format!("```json\n{whole}\n"),
        ] {
            assert!(read(&cut).is_err(), "{cut}");
        }
    }

    #[test]
    fn summary_rejects_blank_display_text() {
        for text in ["", "  \t\n", "\n\n\nfourth line"] {
            let body = json!({"status":"done", "summary":text, "needs_attention":false});
            assert!(parse_answer(&body.to_string()).is_err(), "{text:?}");
        }
    }

    #[test]
    fn summary_checks_required_fields_and_optional_input_type() {
        let valid = json!({"status":"idle", "summary":"quiet", "needs_attention":false});
        assert!(parse_answer(&valid.to_string()).is_ok());
        for field in ["status", "summary", "needs_attention"] {
            let mut body = valid.clone();
            body.as_object_mut().unwrap().remove(field);
            assert!(parse_answer(&body.to_string()).is_err(), "{field}");
        }
        let mut body = valid;
        body["suggested_input"] = Value::Null;
        assert!(parse_answer(&body.to_string()).is_ok());
        body["suggested_input"] = json!(["unexpected"]);
        assert!(parse_answer(&body.to_string()).is_err());
    }

    #[test]
    fn summary_rejects_missing_empty_or_malformed_message_content() {
        assert!(answer_content(&json!({"choices":[{"message":{}}]})).is_none());
        let body = json!({"status":"done", "summary":"ready", "needs_attention":false});
        for content in [
            json!([{"text":body.to_string()}, {"text":42}]),
            json!([{"text":body.to_string()}, {}]),
            json!([]),
            json!(" \n"),
            json!([{"text":" "}]),
        ] {
            let answer = json!({"choices":[{"message":{"content":content}}]});
            assert!(answer_content(&answer).is_none(), "{content}");
        }
    }

    #[test]
    fn array_content_is_accepted() {
        let answer = json!({
            "choices": [{
                "message": {"content": [
                    {"text": "{\"status\":\"idle\""},
                    {"text": ",\"summary\":\"quiet\",\"needs_attention\":false}"}
                ]}
            }]
        });
        let content = answer_content(&answer).unwrap();
        assert_eq!(parse_answer(&content).unwrap().summary, "quiet");
    }

    #[test]
    fn masks_all_summary_request_fields_before_serialization() {
        let secret = "sk-12345678901234567890";
        let endpoint = writer::Endpoint {
            base_url: "https://example.test".into(),
            model: "fixture".into(),
            key: Some("opaque-summary-key".to_owned().into()),
        };
        let request = endpoint.mask_request_fields(json!({
            "new_terminal_output": format!("API_KEY={secret}\nclient -p SummaryDummy42"),
            "agent_sessions": [{"title": format!("token={secret}"), "cwd": format!("/work/{secret}/opaque-summary-key"), "end_reason": format!("Bearer {secret}")}],
            "previous_summary": format!("password={secret}"),
        }));
        let serialized = serde_json::to_string(&request).unwrap();
        assert!(!serialized.contains(secret));
        assert!(!serialized.contains("SummaryDummy42"));
        assert!(!serialized.contains("opaque-summary-key"));
        assert!(serialized.contains("[redacted]"));
    }
}
