//! Only the automation writer goes through this circuit. Never persist prompts,
//! URLs, credentials, upstream errors, or response bodies here.
use super::{
    engine, ensure_loaded, history, rejected, unavailable, wall_now_ms, writer, DaemonState,
    ErrorCode, FireState, RpcError,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::Instant,
};
use term_contracts::automation::{
    AutomationCallBudget, AutomationProviderEvent as Event, AutomationProviderMetrics as Metrics,
    AutomationProviderOutcome as Outcome, AutomationProviderReport as Report,
    AutomationProviderRequest as Request,
};
use term_contracts::ids::AutomationId;
use uuid::Uuid;

const MAX_PROVIDERS: usize = 64;
const MAX_EVENTS: usize = 100;
const OPEN_MS: u64 = 60_000;
const THRESHOLD: u32 = 3;
/// FULL ACCESS 이외의 규칙 하나에 짧은 작업 32단계와 단계마다 한 번 더 물을 여유를 준다.
/// 재시도·대체 공급자·여러 터미널을 합쳐 64회, 출력은 최대 64 × 4,096토큰이다.
const RULE_CALL_LIMIT: u32 = 64;

// Keep the wire report unchanged. Persist counts alongside Started, independently
// of the bounded event history, so a restart cannot replenish a rule.
#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Stored {
    #[serde(flatten)]
    report: Report,
    #[serde(default)]
    rule_calls: HashMap<AutomationId, u32>,
}

impl Stored {
    pub(super) fn budget(&self, id: &AutomationId) -> AutomationCallBudget {
        AutomationCallBudget {
            remaining: RULE_CALL_LIMIT
                .saturating_sub(self.rule_calls.get(id).copied().unwrap_or(0)),
            limit: RULE_CALL_LIMIT,
        }
    }

    pub(super) fn exhausted(&self, id: &AutomationId) -> bool {
        self.budget(id).remaining == 0
    }

    // Bound the map even when rules are repeatedly deleted or aged out.
    // Keep ended rules that can still be resumed. The next save persists the cleanup.
    pub(super) fn prune(&mut self, rules: &[super::RuleRt]) {
        if self.rule_calls.len() > rules.len() {
            self.rule_calls
                .retain(|id, _| rules.iter().any(|rt| &rt.rule.rule_id == id));
        }
    }
}

pub(crate) struct Store {
    pub(crate) daemon: std::sync::OnceLock<std::sync::Weak<DaemonState>>,
    path: PathBuf,
    // None means the state could not be restored. Never reset a pause on a read error.
    stored: Mutex<Option<Stored>>,
}

fn record(report: &mut Report, event: Event) {
    report.recent.insert(0, event);
    report.recent.truncate(MAX_EVENTS);
}

fn provider(endpoint: &writer::Endpoint) -> Metrics {
    let hash = Sha256::digest(format!("{}\0{}", endpoint.base_url, endpoint.model));
    let origin = reqwest::Url::parse(&endpoint.base_url)
        .map(|u| u.origin().ascii_serialization())
        .unwrap_or_default();
    let label = format!("{} · {}", origin, endpoint.model);
    Metrics {
        provider_id: format!("{hash:x}")[..16].into(),
        label: if label.len() > 180
            || history::sensitive(&label)
            || endpoint
                .key
                .as_ref()
                .is_some_and(|key| !key.is_empty() && label.contains(key.as_str()))
            || label.contains(['@', '?', '#'])
            || label.chars().any(char::is_control)
        {
            "[redacted]".into()
        } else {
            label
        },
        ..Default::default()
    }
}

impl Store {
    pub(crate) fn open(root: &Path) -> Self {
        let path = root.join("automation-providers.json");
        let mut stored = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<Stored>(&bytes).ok(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(Stored::default()),
            _ => None,
        };
        if let Some(Stored { report: r, .. }) = &mut stored {
            // A request without a durable completion is never replayed on restart.
            for event in &mut r.recent {
                if event.outcome == Outcome::Started {
                    event.outcome = Outcome::Cancelled;
                }
            }
            for row in &mut r.providers {
                row.in_flight = 0;
            }
        }
        Self {
            daemon: Default::default(),
            path,
            stored: Mutex::new(stored),
        }
    }

    fn save(&self, stored: &Stored) -> Result<(), RpcError> {
        writer::write_private(
            &self.path,
            &serde_json::to_vec(stored).map_err(unavailable)?,
        )
        .map_err(unavailable)
    }

    // As in request(), always take this lock before ENGINE, never inside it.
    pub(super) fn lock(&self) -> MutexGuard<'_, Option<Stored>> {
        self.stored.lock().unwrap_or_else(|p| p.into_inner())
    }

    #[cfg(test)]
    pub(super) fn set_remaining(&self, id: &AutomationId, remaining: u32) {
        self.lock()
            .as_mut()
            .unwrap()
            .rule_calls
            .insert(id.clone(), RULE_CALL_LIMIT - remaining);
    }

    pub(super) fn paused(&self) -> Result<bool, RpcError> {
        self.lock()
            .as_ref()
            .map(|s| s.report.paused)
            .ok_or_else(|| unavailable("restore"))
    }

    pub(super) fn renew(&self, stored: &mut Stored, id: &AutomationId) -> Result<(), RpcError> {
        if stored.exhausted(id) {
            let mut next = stored.clone();
            next.rule_calls.remove(id);
            self.save(&next)?;
            *stored = next;
        }
        Ok(())
    }

    /// Read-only routing hint. begin() still owns the durable breaker probe.
    pub(crate) fn available(&self, endpoint: &writer::Endpoint) -> bool {
        let id = provider(endpoint).provider_id;
        let guard = self.lock();
        guard.as_ref().is_some_and(|Stored { report, .. }| {
            !report.paused
                && report
                    .providers
                    .iter()
                    .find(|row| row.provider_id == id)
                    .is_none_or(|row| {
                        row.open_until_ms
                            .is_none_or(|until| until <= wall_now_ms() && row.in_flight == 0)
                    })
        })
    }

    pub(super) fn begin(
        &self,
        budget_rule: Option<&AutomationId>,
        endpoint: &writer::Endpoint,
        correlation_id: Uuid,
        fallback: bool,
        attempt: u8,
    ) -> Result<Attempt, writer::Failure> {
        let mut guard = self.lock();
        let stored = guard
            .as_mut()
            .filter(|s| !s.report.paused)
            .ok_or_else(writer::Failure::interrupted)?;
        if budget_rule.is_some_and(|id| stored.exhausted(id)) {
            return Err(writer::Failure::new(
                writer::FailureKind::BudgetExhausted,
                "automation rule AI call budget exhausted",
            ));
        }
        let report = &mut stored.report;
        let provider = provider(endpoint);
        let now = wall_now_ms();
        let mut event = Event {
            provider_id: Some(provider.provider_id.clone()),
            request_id: Uuid::new_v4().to_string(),
            correlation_id: correlation_id.to_string(),
            at_ms: now,
            fallback,
            attempt,
            elapsed_ms: 0,
            outcome: Outcome::CircuitOpen,
        };
        let row = match report
            .providers
            .iter()
            .position(|r| r.provider_id == provider.provider_id)
        {
            Some(index) => report.providers.remove(index),
            None => {
                if report.providers.len() >= MAX_PROVIDERS {
                    let index = report
                        .providers
                        .iter()
                        .rposition(|r| r.in_flight == 0 && r.open_until_ms.unwrap_or(0) <= now)
                        .ok_or_else(writer::Failure::interrupted)?;
                    report.providers.remove(index);
                }
                provider
            }
        };
        report.providers.insert(0, row);
        let row = &mut report.providers[0];
        if !admit(row, now) {
            let wait = row
                .open_until_ms
                .unwrap_or(now)
                .saturating_sub(now)
                .max(1000);
            record(report, event);
            self.save(stored)
                .map_err(|_| writer::Failure::interrupted())?;
            return Err(writer::Failure::circuit(wait));
        }
        let probe = row.open_until_ms.is_some();
        event.outcome = Outcome::Started;
        // Persist the trace before any network disclosure. A storage failure
        // prevents both the request and any fallback for this attempt.
        record(report, event.clone());
        // Reserve under the same lock as admission. An open circuit costs
        // nothing. Once admitted, even a cancelled or timed-out call counts.
        // FULL ACCESS keeps the same provider trace, breaker and global pause.
        if let Some(id) = budget_rule {
            *stored.rule_calls.entry(id.clone()).or_default() += 1;
        }
        if self.save(stored).is_err() {
            if let Some(id) = budget_rule {
                *stored.rule_calls.get_mut(id).expect("reserved call") -= 1;
            }
            stored.report.providers[0].in_flight -= 1;
            stored.report.recent[0].outcome = Outcome::Cancelled;
            return Err(writer::Failure::interrupted());
        }
        Ok(Attempt {
            event,
            started: Instant::now(),
            probe,
        })
    }

    pub(super) fn finish(
        &self,
        mut call: Attempt,
        outcome: Outcome,
        answer: Option<&serde_json::Value>,
        retry_ms: u64,
    ) -> Result<(), writer::Failure> {
        call.event.elapsed_ms = call.started.elapsed().as_millis() as u64;
        call.event.outcome = outcome;
        let mut guard = self.lock();
        let stored = guard.as_mut().ok_or_else(writer::Failure::interrupted)?;
        let report = &mut stored.report;
        let row = report
            .providers
            .iter_mut()
            .find(|row| Some(&row.provider_id) == call.event.provider_id.as_ref())
            .ok_or_else(writer::Failure::interrupted)?;
        complete(row, &call, answer, retry_ms, wall_now_ms());
        tracing::info!(request_id = %call.event.request_id, correlation_id = %call.event.correlation_id,
            provider = %row.provider_id, fallback = call.event.fallback, attempt = call.event.attempt,
            elapsed_ms = call.event.elapsed_ms, ?outcome, "automation provider request");
        if let Some(event) = report
            .recent
            .iter_mut()
            .find(|e| e.request_id == call.event.request_id)
        {
            *event = call.event;
        } else {
            record(report, call.event);
        }
        self.save(stored)
            .map_err(|_| writer::Failure::interrupted())
    }
}

pub(super) struct Attempt {
    pub event: Event,
    started: Instant,
    probe: bool,
}

fn admit(row: &mut Metrics, now: u64) -> bool {
    if row
        .open_until_ms
        .is_some_and(|end| end > now || row.in_flight != 0)
    {
        return false;
    }
    row.in_flight += 1;
    true
}

fn complete(
    row: &mut Metrics,
    call: &Attempt,
    answer: Option<&serde_json::Value>,
    retry_ms: u64,
    now: u64,
) {
    row.in_flight = row.in_flight.saturating_sub(1);
    row.requests += 1;
    row.elapsed_ms = row.elapsed_ms.saturating_add(call.event.elapsed_ms);
    if let Some(usage) = answer.and_then(|a| a.get("usage")) {
        if let (Some(input), Some(output)) = (
            usage["prompt_tokens"].as_u64(),
            usage["completion_tokens"].as_u64(),
        ) {
            row.input_tokens = row.input_tokens.saturating_add(input);
            row.output_tokens = row.output_tokens.saturating_add(output);
            row.token_samples += 1;
        }
        if let Some(cost) = crate::model_history::cost_micros(usage) {
            row.cost_microusd = row.cost_microusd.saturating_add(cost);
            row.cost_samples += 1;
        }
    }
    let outcome = call.event.outcome;
    if outcome == Outcome::Cancelled {
        return;
    }
    if outcome != Outcome::Success {
        row.errors += 1;
    }
    // Late responses from before the circuit opened cannot close it.
    if row.open_until_ms.is_some() && !call.probe {
        return;
    }
    row.last_outcome = Some(outcome);
    if matches!(
        outcome,
        Outcome::Unavailable | Outcome::RateLimit | Outcome::Timeout
    ) {
        row.consecutive_failures = row.consecutive_failures.saturating_add(1);
        if row.consecutive_failures >= THRESHOLD || retry_ms > 20_000 {
            row.open_until_ms = Some(now.saturating_add(OPEN_MS.max(retry_ms)));
        }
    } else {
        row.consecutive_failures = 0;
        row.open_until_ms = None;
    }
}

pub(crate) fn request(state: &Arc<DaemonState>, request: Request) -> Result<Report, RpcError> {
    ensure_loaded(state)?;
    let store = &state.providers;
    let mut guard = store.lock();
    let stored = guard.as_mut().ok_or_else(|| unavailable("restore"))?;
    let report = &stored.report;
    let (paused, revision) = match request {
        Request::Read {} => return Ok(report.clone()),
        Request::Pause { revision } => (true, revision),
        Request::Resume { revision } => (false, revision),
    };
    if report.paused == paused {
        return Ok(report.clone());
    }
    if revision != report.revision {
        return Err(rejected(
            ErrorCode::RequestConflict,
            "refresh provider status",
            "provider_conflict",
        ));
    }
    let mut next = stored.clone();
    next.report.paused = paused;
    next.report.revision = revision
        .checked_add(1)
        .ok_or_else(|| unavailable("revision"))?;
    let id = Uuid::new_v4().to_string();
    record(
        &mut next.report,
        Event {
            at_ms: wall_now_ms(),
            correlation_id: id.clone(),
            request_id: id,
            provider_id: None,
            fallback: false,
            attempt: 0,
            elapsed_ms: 0,
            outcome: if paused {
                Outcome::Paused
            } else {
                Outcome::Resumed
            },
        },
    );
    store.save(&next)?;
    // Hold the control lock through the switch, but never do I/O under ENGINE.
    let mut guard = engine();
    let e = guard.as_mut().expect("loaded engine");
    e.paused = paused;
    if paused {
        for target in e
            .rules
            .iter_mut()
            .flat_map(|r| r.targets.iter_mut().chain(&mut r.parked))
        {
            if target.fire_state == FireState::Running {
                target.fire_state = FireState::Cancelled;
            }
            target.clear_context();
            target.fire_now = false;
        }
    }
    *stored = next;
    Ok(stored.report.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn endpoint() -> writer::Endpoint {
        writer::Endpoint {
            base_url: "https://example.test/v1/private-path".into(),
            model: "example".into(),
            key: None,
        }
    }

    #[test]
    fn unmetered_calls_still_record_usage_and_respect_global_pause() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path());
        let id = Uuid::new_v4();
        for fallback in [false, true] {
            let call = store.begin(None, &endpoint(), id, fallback, 1).unwrap();
            store.finish(call, Outcome::Success, None, 0).unwrap();
        }
        {
            let mut guard = store.lock();
            let stored = guard.as_mut().unwrap();
            assert!(stored.rule_calls.is_empty());
            assert_eq!(stored.report.providers[0].requests, 2);
            stored.report.paused = true;
        }
        assert!(store.begin(None, &endpoint(), id, false, 1).is_err());
    }

    #[test]
    fn the_last_budget_slot_cannot_be_shared_or_replenished_early() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path());
        let rule = AutomationId::generate();
        let full = AutomationCallBudget {
            remaining: RULE_CALL_LIMIT,
            limit: RULE_CALL_LIMIT,
        };
        assert_eq!(store.lock().as_ref().unwrap().budget(&rule), full);
        store.set_remaining(&rule, 1);
        store.renew(store.lock().as_mut().unwrap(), &rule).unwrap();
        assert_eq!(store.lock().as_ref().unwrap().budget(&rule).remaining, 1);
        let first = store
            .begin(Some(&rule), &endpoint(), Uuid::new_v4(), false, 1)
            .unwrap();
        // Reservation counts before delivery, and remains scoped to this rule.
        assert_eq!(store.lock().as_ref().unwrap().budget(&rule).remaining, 0);
        assert_eq!(
            store
                .lock()
                .as_ref()
                .unwrap()
                .budget(&AutomationId::generate()),
            full
        );
        let mut backup = endpoint();
        backup.model = "backup".into();
        let blocked = store
            .begin(Some(&rule), &backup, Uuid::new_v4(), true, 1)
            .err()
            .expect("the first target already reserved the last call");
        assert_eq!(blocked.kind, writer::FailureKind::BudgetExhausted);
        store.finish(first, Outcome::Cancelled, None, 0).unwrap();
        assert!(store.lock().as_ref().unwrap().exhausted(&rule));
        let reopened = Store::open(dir.path());
        assert_eq!(reopened.lock().as_ref().unwrap().budget(&rule).remaining, 0);
        store.renew(store.lock().as_mut().unwrap(), &rule).unwrap();
        let restored = Store::open(dir.path());
        assert_eq!(restored.lock().as_ref().unwrap().budget(&rule), full);
    }

    #[test]
    fn circuit_survives_restart_allows_one_probe_and_recovers() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path());
        let id = Uuid::new_v4();
        let rule = AutomationId::generate();
        for i in 1..=3 {
            let call = store.begin(Some(&rule), &endpoint(), id, false, i).unwrap();
            store.finish(call, Outcome::Unavailable, None, 0).unwrap();
        }
        let store = Store::open(root.path());
        assert!(store.begin(Some(&rule), &endpoint(), id, false, 1).is_err());
        store.lock().as_mut().unwrap().report.providers[0].open_until_ms = Some(1);
        let call = store.begin(Some(&rule), &endpoint(), id, false, 1).unwrap();
        assert!(call.probe);
        assert!(store.begin(Some(&rule), &endpoint(), id, false, 1).is_err());
        assert_eq!(store.lock().as_ref().unwrap().rule_calls[&rule], 4);
        let answer = serde_json::json!({"usage":{"prompt_tokens":45,"completion_tokens":6,"cost":0.000123},"message":"secret-response"});
        store
            .finish(call, Outcome::Success, Some(&answer), 0)
            .unwrap();
        let raw = std::fs::read_to_string(&store.path).unwrap();
        assert!(!raw.contains("private-path") && !raw.contains("secret-response"));
        let report: Report = serde_json::from_str(&raw).unwrap();
        let row = &report.providers[0];
        assert_eq!((row.requests, row.errors, row.open_until_ms), (4, 3, None));
        assert_eq!(
            (row.input_tokens, row.output_tokens, row.cost_microusd),
            (45, 6, 123)
        );
        assert_eq!((row.token_samples, row.cost_samples), (1, 1));
    }

    #[test]
    fn abandoned_request_is_audited_without_replay_or_a_stuck_probe() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path());
        let rule = AutomationId::generate();
        let call = store
            .begin(Some(&rule), &endpoint(), Uuid::new_v4(), true, 1)
            .unwrap();
        let restored = Store::open(root.path());
        let status = restored.lock();
        let report = &status.as_ref().unwrap().report;
        assert_eq!(report.recent[0].request_id, call.event.request_id);
        assert_eq!(report.recent[0].outcome, Outcome::Cancelled);
        assert_eq!(report.providers[0].in_flight, 0);
    }

    #[test]
    fn malformed_state_cannot_silently_enable_requests() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("automation-providers.json"), b"{").unwrap();
        let store = Store::open(root.path());
        assert!(store.paused().is_err());
        let rule = AutomationId::generate();
        assert!(store
            .begin(Some(&rule), &endpoint(), Uuid::new_v4(), false, 1)
            .is_err());
    }
}
