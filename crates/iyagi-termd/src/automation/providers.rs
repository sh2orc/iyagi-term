//! Only the automation writer goes through this circuit. Never persist prompts,
//! URLs, credentials, upstream errors, or response bodies here.
use super::{
    engine, ensure_loaded, history, rejected, unavailable, wall_now_ms, writer, DaemonState,
    ErrorCode, FireState, RpcError,
};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Instant,
};
use term_contracts::automation::{
    AutomationProviderEvent as Event, AutomationProviderMetrics as Metrics,
    AutomationProviderOutcome as Outcome, AutomationProviderReport as Report,
    AutomationProviderRequest as Request,
};
use uuid::Uuid;

const MAX_PROVIDERS: usize = 64;
const MAX_EVENTS: usize = 100;
const OPEN_MS: u64 = 60_000;
const THRESHOLD: u32 = 3;

pub(crate) struct Store {
    pub(crate) daemon: std::sync::OnceLock<std::sync::Weak<DaemonState>>,
    path: PathBuf,
    // None means the state could not be restored. Never reset a pause on a read error.
    report: Mutex<Option<Report>>,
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
        let mut report = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<Report>(&bytes).ok(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(Report::default()),
            _ => None,
        };
        if let Some(r) = &mut report {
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
            report: Mutex::new(report),
        }
    }

    fn save(&self, report: &Report) -> Result<(), RpcError> {
        writer::write_private(
            &self.path,
            &serde_json::to_vec(report).map_err(unavailable)?,
        )
        .map_err(unavailable)
    }

    pub(super) fn paused(&self) -> Result<bool, RpcError> {
        self.report
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|r| r.paused)
            .ok_or_else(|| unavailable("restore"))
    }

    /// Read-only routing hint. begin() still owns the durable breaker probe.
    pub(super) fn available(&self, endpoint: &writer::Endpoint) -> bool {
        let id = provider(endpoint).provider_id;
        let guard = self.report.lock().unwrap_or_else(|p| p.into_inner());
        guard.as_ref().is_some_and(|report| {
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
        endpoint: &writer::Endpoint,
        correlation_id: Uuid,
        fallback: bool,
        attempt: u8,
    ) -> Result<Attempt, writer::Failure> {
        let mut guard = self.report.lock().unwrap_or_else(|p| p.into_inner());
        let report = guard
            .as_mut()
            .filter(|r| !r.paused)
            .ok_or_else(writer::Failure::interrupted)?;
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
            self.save(report)
                .map_err(|_| writer::Failure::interrupted())?;
            return Err(writer::Failure::circuit(wait));
        }
        let probe = row.open_until_ms.is_some();
        event.outcome = Outcome::Started;
        // Persist the trace before any network disclosure. A storage failure
        // prevents both the request and any fallback for this attempt.
        record(report, event.clone());
        if self.save(report).is_err() {
            report.providers[0].in_flight -= 1;
            report.recent[0].outcome = Outcome::Cancelled;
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
        let mut guard = self.report.lock().unwrap_or_else(|p| p.into_inner());
        let report = guard.as_mut().ok_or_else(writer::Failure::interrupted)?;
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
        self.save(report)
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
    let mut guard = store.report.lock().unwrap_or_else(|p| p.into_inner());
    let report = guard.as_mut().ok_or_else(|| unavailable("restore"))?;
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
    let mut next = report.clone();
    next.paused = paused;
    next.revision = revision
        .checked_add(1)
        .ok_or_else(|| unavailable("revision"))?;
    let id = Uuid::new_v4().to_string();
    record(
        &mut next,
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
    *report = next;
    Ok(report.clone())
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
    fn circuit_survives_restart_allows_one_probe_and_recovers() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path());
        let id = Uuid::new_v4();
        for i in 1..=3 {
            let call = store.begin(&endpoint(), id, false, i).unwrap();
            store.finish(call, Outcome::Unavailable, None, 0).unwrap();
        }
        let store = Store::open(root.path());
        assert!(store.begin(&endpoint(), id, false, 1).is_err());
        store.report.lock().unwrap().as_mut().unwrap().providers[0].open_until_ms = Some(1);
        let call = store.begin(&endpoint(), id, false, 1).unwrap();
        assert!(call.probe);
        assert!(store.begin(&endpoint(), id, false, 1).is_err());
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
        let call = store.begin(&endpoint(), Uuid::new_v4(), true, 1).unwrap();
        let restored = Store::open(root.path());
        let status = restored.report.lock().unwrap();
        let report = status.as_ref().unwrap();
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
        assert!(store.begin(&endpoint(), Uuid::new_v4(), false, 1).is_err());
    }
}
