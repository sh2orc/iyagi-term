//! Daemon-local telemetry. Probes never wait for ENGINE, a database or an AI call.
//! Only daemon-generated identifiers and fixed codes cross the logging boundary.
use super::*;
use std::time::Instant;
use term_contracts::automation::{
    AutomationCondition as Condition, AutomationDiagnostics, AutomationFault as Fault,
    AutomationHealth, AutomationIncident, AutomationMetrics,
};
use uuid::Uuid;

const STALLED_MS: u64 = 5_000;
const SAMPLES: usize = 128;
const INCIDENTS: usize = 20;
const MAX_AGE_MS: u64 = 24 * 60 * 60 * 1000;

#[derive(Default)]
pub(crate) struct Monitor(Mutex<Stats>);

#[derive(Default)]
struct Stats {
    last_tick: Option<u64>,
    restore_failed: bool,
    metrics: AutomationMetrics,
    jobs: Window,
    calls: Window,
    recent: VecDeque<(u64, AutomationIncident)>,
}

#[derive(Default)]
struct Window(VecDeque<u64>);

impl Window {
    fn push(&mut self, ms: u64) {
        if self.0.len() == SAMPLES {
            self.0.pop_front();
        }
        self.0.push_back(ms);
    }

    fn p95(&self) -> Option<u64> {
        let mut sorted: Vec<_> = self.0.iter().copied().collect();
        sorted.sort_unstable();
        sorted
            .get((sorted.len() * 95).div_ceil(100).checked_sub(1)?)
            .copied()
    }
}

impl Stats {
    fn health(&self, now: u64, stopping: bool, pending: bool) -> AutomationHealth {
        let age = self.last_tick.map(|tick| now.saturating_sub(tick));
        let condition = if stopping {
            Condition::Stopping
        } else if self.restore_failed {
            Condition::RestoreFailed
        } else if age.unwrap_or(now) > STALLED_MS {
            Condition::Stalled
        } else if age.is_none() {
            Condition::Starting
        } else if pending {
            Condition::AuditBlocked
        } else {
            Condition::Ready
        };
        AutomationHealth {
            live: !matches!(condition, Condition::Stopping | Condition::Stalled),
            ready: condition == Condition::Ready,
            condition,
            last_tick_age_ms: age,
            history_pending: pending,
        }
    }

    fn expire(&mut self, now: u64) {
        self.recent
            .retain(|(at, _)| now.saturating_sub(*at) < MAX_AGE_MS);
    }

    fn incident(&mut self, now: u64, id: Uuid, operation: &str, fault: Fault, elapsed_ms: u64) {
        self.expire(now);
        self.recent.push_front((
            now,
            AutomationIncident {
                at_ms: wall_now_ms(),
                correlation_id: id.to_string(),
                operation: operation.into(),
                fault,
                elapsed_ms,
            },
        ));
        self.recent.truncate(INCIDENTS);
    }
}

impl Monitor {
    fn stats(&self) -> MutexGuard<'_, Stats> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn health(&self, state: &DaemonState) -> AutomationHealth {
        self.stats().health(
            state.now_ms(),
            *state.shutdown.borrow(),
            HISTORY_PENDING.load(Ordering::Acquire),
        )
    }

    pub(crate) fn snapshot(&self, state: &DaemonState) -> AutomationDiagnostics {
        let now = state.now_ms();
        let mut stats = self.stats();
        stats.expire(now);
        let mut metrics = stats.metrics.clone();
        metrics.job_p95_ms = stats.jobs.p95();
        metrics.rpc_p95_ms = stats.calls.p95();
        AutomationDiagnostics {
            health: stats.health(
                now,
                *state.shutdown.borrow(),
                HISTORY_PENDING.load(Ordering::Acquire),
            ),
            metrics,
            recent: stats.recent.iter().map(|(_, item)| item.clone()).collect(),
            uptime_ms: now,
        }
    }

    pub(super) fn heartbeat(&self, now: u64) {
        let mut stats = self.stats();
        stats.restore_failed = false;
        stats.last_tick = Some(now);
        stats.expire(now);
    }

    pub(super) fn storage_error(&self, now: u64, operation: &'static str) {
        let id = Uuid::new_v4();
        let mut stats = self.stats();
        if operation == "restore" {
            stats.restore_failed = true;
        }
        stats.incident(now, id, operation, Fault::Storage, 0);
        drop(stats);
        tracing::warn!(correlation_id = %id, operation, fault = "storage", "automation.storage");
    }

    pub(super) fn decision(&self, event: &AutomationChangedPayload) {
        let outcome = match (event.change, event.reason_code.as_deref()) {
            (AutomationChange::Updated, Some("rejected")) => {
                self.stats().metrics.rejected += 1;
                "rejected"
            }
            (AutomationChange::Updated, Some("approved")) => "approved",
            (AutomationChange::Held, _) => {
                self.stats().metrics.held += 1;
                "held"
            }
            _ => return,
        };
        if let Some(id) = event
            .audit
            .as_ref()
            .map(|a| &a.proposal_id)
            .or(event.event_id.as_ref())
            .and_then(|id| Uuid::parse_str(id).ok())
        {
            tracing::info!(correlation_id = %id, outcome, "automation.decision");
        }
    }

    pub(super) fn start(&self, job: &FireJob) {
        let mut stats = self.stats();
        stats.metrics.attempts += 1;
        stats.metrics.in_flight += 1;
        drop(stats);
        tracing::info!(correlation_id = %job.correlation_id, operation = operation(job), "automation.started");
    }

    pub(super) fn finish(&self, job: &FireJob, result: Result<(), &'static str>, now: u64) {
        let elapsed_ms = job.started.elapsed().as_millis() as u64;
        let mut stats = self.stats();
        stats.metrics.in_flight = stats.metrics.in_flight.saturating_sub(1);
        stats.jobs.push(elapsed_ms);
        let outcome = match result {
            Ok(()) => {
                stats.metrics.sent += 1;
                "sent"
            }
            Err(AI_APPROVAL | CLI_DRAFT) => "draft",
            Err(AI_DONE | NO_PROGRESS) => "ended",
            Err(AI_NO_STEP) => "held",
            Err(DEFERRED) if !job.approved => "deferred",
            Err(reason) => {
                let fault = classify(reason);
                stats.metrics.failed += 1;
                stats.incident(now, job.correlation_id, operation(job), fault, elapsed_ms);
                drop(stats);
                tracing::warn!(correlation_id = %job.correlation_id, operation = operation(job), ?fault, elapsed_ms, "automation.failed");
                return;
            }
        };
        drop(stats);
        tracing::info!(correlation_id = %job.correlation_id, operation = operation(job), outcome, elapsed_ms, "automation.completed");
    }
}

fn operation(job: &FireJob) -> &'static str {
    if job.approved {
        "delivery"
    } else if job.writer.is_some() {
        "writer"
    } else {
        "input"
    }
}

fn classify(reason: &str) -> Fault {
    match reason {
        AI_AUTH | AI_NOT_CONFIGURED => Fault::Authentication,
        AI_QUOTA | AI_RATE_LIMITED => Fault::RateLimit,
        AI_ERROR | AI_EMPTY_REPLY | AI_REJECTED | AI_MAX_TOKENS | AI_REPLY_TOO_LONG => {
            Fault::Provider
        }
        "submit-timeout" => Fault::Timeout,
        "left-unsent" => Fault::Partial,
        "audit-unavailable" | "automation_history_unavailable" => Fault::Storage,
        DEFERRED | PROMPT_CHANGED | "approval-interrupted" => Fault::Conflict,
        _ => Fault::Terminal,
    }
}

type ResultValue = Result<Option<serde_json::Value>, RpcError>;

/// Called only from the exact method arms of the control router. Start the
/// clock before enqueueing, so a busy blocking pool is visible in latency.
pub(crate) fn observed(
    state: Arc<DaemonState>,
    method: &str,
    work: impl FnOnce(&Arc<DaemonState>) -> ResultValue,
) -> impl FnOnce() -> ResultValue {
    let started = Instant::now();
    let method = method.to_owned();
    move || {
        let mut result = work(&state);
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let mut stats = state.automation_monitor.stats();
        stats.metrics.rpc_calls += 1;
        stats.calls.push(elapsed_ms);
        let (id, fault) = match &mut result {
            Err(error) => {
                let details = error.details.get_or_insert_with(|| serde_json::json!({}));
                let id = details
                    .get("correlation_id")
                    .and_then(|v| v.as_str())
                    .and_then(|v| Uuid::parse_str(v).ok())
                    .unwrap_or_else(Uuid::new_v4);
                if let Some(fields) = details.as_object_mut() {
                    fields.insert("correlation_id".into(), id.to_string().into());
                }
                let fault = match error.code {
                    ErrorCode::InvalidArgument => Fault::Request,
                    ErrorCode::InvalidState | ErrorCode::RequestConflict => Fault::Conflict,
                    ErrorCode::CapabilityUnavailable => Fault::Authentication,
                    ErrorCode::DaemonUnavailable | ErrorCode::DiskFull => Fault::Storage,
                    ErrorCode::Busy
                        if matches!(
                            details["reason_code"].as_str(),
                            Some("automation_history_unavailable" | "automation_restore_failed")
                        ) =>
                    {
                        Fault::Storage
                    }
                    _ => Fault::Internal,
                };
                (id, Some(fault))
            }
            Ok(Some(value)) => {
                let id = value
                    .get("correlation_id")
                    .and_then(|v| v.as_str())
                    .and_then(|v| Uuid::parse_str(v).ok())
                    .unwrap_or_else(Uuid::new_v4);
                let fault = (value.get("ok").and_then(|v| v.as_bool()) == Some(false))
                    .then_some(Fault::Provider);
                if fault.is_some() {
                    value["correlation_id"] = id.to_string().into();
                }
                (id, fault)
            }
            Ok(None) => (Uuid::new_v4(), None),
        };
        if let Some(fault) = fault {
            if matches!(fault, Fault::Request | Fault::Conflict) {
                stats.metrics.rpc_rejected += 1;
            } else {
                stats.metrics.rpc_failed += 1;
            }
            stats.incident(state.now_ms(), id, &method, fault, elapsed_ms);
            drop(stats);
            tracing::warn!(correlation_id = %id, %method, ?fault, elapsed_ms, "automation.rpc");
        } else {
            drop(stats);
            tracing::debug!(correlation_id = %id, %method, elapsed_ms, "automation.rpc");
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changed_prompt_points_to_review_instead_of_terminal_repair() {
        assert_eq!(classify(PROMPT_CHANGED), Fault::Conflict);
        assert_eq!(classify("write-failed"), Fault::Terminal);
    }

    #[test]
    fn readiness_requires_completed_tick_and_a_writable_audit() {
        let monitor = Monitor::default();
        assert_eq!(
            monitor.stats().health(0, false, false).condition,
            Condition::Starting
        );
        monitor.storage_error(100, "restore");
        assert_eq!(
            monitor.stats().health(101, false, false).condition,
            Condition::RestoreFailed
        );
        monitor.heartbeat(200);
        let stats = monitor.stats();
        assert!(stats.health(201, false, false).ready);
        assert!(!stats.health(201, true, false).live);
        assert_eq!(
            stats.health(201, false, true).condition,
            Condition::AuditBlocked
        );
        let stalled = stats.health(201 + STALLED_MS, false, false);
        assert!(!stalled.live && !stalled.ready);
    }

    #[test]
    fn latency_uses_nearest_rank_and_evicts_old_samples() {
        let mut samples = Window::default();
        assert_eq!(samples.p95(), None);
        for value in (1..=20).rev() {
            samples.push(value);
        }
        assert_eq!(samples.p95(), Some(19));
        for _ in 0..SAMPLES {
            samples.push(0);
        }
        assert_eq!(samples.p95(), Some(0));
        assert_eq!(samples.0.len(), SAMPLES);
    }

    #[test]
    fn incidents_are_newest_first_and_bounded_by_count_and_monotonic_age() {
        let mut stats = Stats::default();
        for i in 0..25 {
            stats.incident(i, Uuid::new_v4(), "delivery", Fault::Timeout, i);
        }
        assert_eq!(stats.recent.len(), INCIDENTS);
        assert_eq!(stats.recent.front().unwrap().1.elapsed_ms, 24);
        stats.expire(MAX_AGE_MS + 23);
        assert_eq!(stats.recent.len(), 1);
        stats.expire(MAX_AGE_MS + 24);
        assert!(stats.recent.is_empty());
    }
}
