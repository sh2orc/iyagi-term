//! Monotonic execution time, physical usage and bounded per-class learning.
//! OS counters are read by the owner, never while holding the ledger lock.
use super::*;
use std::time::{Duration, Instant};
use term_contracts::launch::Priority;

#[derive(
    Debug,
    Clone,
    Copy,
    Default,
    PartialEq,
    Eq,
    PartialOrd,
    Ord,
    Hash,
    serde::Serialize,
    serde::Deserialize,
)]
pub enum ResourceClass {
    #[default]
    Exec,
    Terminal,
    Writer,
    Gateway,
    Summary,
    Probe,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReservationOptions {
    pub priority: Priority,
    pub max_duration: Option<Duration>,
    pub class: ResourceClass,
}

impl Default for ReservationOptions {
    fn default() -> Self {
        Self {
            priority: Priority(1),
            max_duration: None,
            class: ResourceClass::Exec,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UsageSample {
    /// CPU time since execution began, not a percentage.
    pub cpu_ms: u64,
    pub resident_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UsageSnapshot {
    pub options: ReservationOptions,
    pub wall_time: Duration,
    pub active_time: Duration,
    pub peak_bytes: u64,
    pub last: Option<UsageSample>,
    pub expired: bool,
    pub heap: Option<HeapUsage>,
}

#[derive(Debug)]
pub(super) struct Meter {
    pub(super) model: Option<ModelKey>,
    pub(super) outcome: Option<CallOutcome>,
    pub(super) session: Option<[u8; 16]>,
    pub(super) proposal: Option<[u8; 16]>,
    pub(super) backup: bool,
    pub(super) failover: bool,
    pub(super) canary_fallback: bool,
    pub(super) decision: Option<Box<RouteDecision>>,
    pub(super) revision: ModelRevision,
    pub(super) external_peer: Option<bool>,
    pub(super) response_streaming: Option<bool>,
    pub(super) cost_usd_micros: Option<u64>,
    pub(super) arrival_ms: u64,
    pub(super) admitted_after: u64,
    pub(super) order: u64,
    pub(super) heap: Option<heap::HeapMeter>,
    pub options: ReservationOptions,
    started: Instant,
    paused: Option<Instant>,
    excluded: Duration,
    last: Option<(Instant, UsageSample)>,
    peak: u64,
    terminal_cpu: Option<(Instant, u64)>,
    pub carried: Duration,
}
impl Meter {
    pub fn new(options: ReservationOptions) -> Self {
        Self {
            options,
            model: None,
            outcome: None,
            session: None,
            proposal: None,
            backup: false,
            failover: false,
            canary_fallback: false,
            decision: None,
            revision: ModelRevision::default(),
            external_peer: None,
            response_streaming: None,
            cost_usd_micros: None,
            arrival_ms: 0,
            admitted_after: 0,
            order: 0,
            heap: None,
            started: Instant::now(),
            paused: None,
            excluded: Duration::ZERO,
            last: None,
            peak: 0,
            terminal_cpu: None,
            carried: Duration::ZERO,
        }
    }
    pub(super) fn outcome(&self, usage: UsageSnapshot) -> CallOutcome {
        if usage.expired && self.outcome != Some(CallOutcome::NotSent) {
            CallOutcome::Timeout
        } else {
            self.outcome.unwrap_or(if usage.last.is_some() {
                CallOutcome::Unrated
            } else {
                CallOutcome::Cancelled
            })
        }
    }

    /// Reset preparation counters without losing the provider, routing
    /// decision or heap tracker attached at admission.
    pub(super) fn begin_execution(&mut self, options: ReservationOptions) {
        self.options = options;
        self.started = Instant::now();
        self.paused = None;
        self.excluded = Duration::ZERO;
        self.last = None;
        self.peak = 0;
        self.terminal_cpu = None;
    }

    pub fn terminal(options: ReservationOptions) -> Self {
        Self::new(ReservationOptions {
            class: ResourceClass::Terminal,
            ..options
        })
    }
    pub fn pause(&mut self, paused: bool) {
        if paused {
            self.paused.get_or_insert_with(Instant::now);
        } else if let Some(since) = self.paused.take() {
            self.excluded = self.excluded.saturating_add(since.elapsed());
        }
    }
    pub fn record(&mut self, sample: Option<UsageSample>) {
        self.last = sample.map(|s| {
            self.peak = self.peak.max(s.resident_bytes);
            (Instant::now(), s)
        });
    }
    pub fn snapshot(&self) -> UsageSnapshot {
        let now = Instant::now();
        let wall_time = self
            .carried
            .saturating_add(now.duration_since(self.started));
        let active_time = self
            .paused
            .unwrap_or(now)
            .duration_since(self.started)
            .saturating_sub(self.excluded)
            .saturating_add(self.carried);
        let heap = self.heap.as_ref().map(heap::HeapMeter::snapshot);
        UsageSnapshot {
            heap,
            options: self.options,
            wall_time,
            active_time,
            peak_bytes: self
                .peak
                .max(heap.and_then(|h| h.peak_bytes).unwrap_or_default()),
            last: self
                .last
                .filter(|(at, _)| now.duration_since(*at) <= Duration::from_secs(3))
                .map(|(_, s)| s),
            expired: self
                .options
                .max_duration
                .is_some_and(|max| active_time >= max),
        }
    }
    pub fn active(&self, request: AdmissionRequest) -> ActiveWorkload {
        let snapshot = self.snapshot();
        let mut active = ActiveWorkload {
            reservation_bytes: request.reservation_bytes,
            cpu_slots: request.cpu_slots,
            resident_bytes: None,
        };
        if let Some(sample) = snapshot.last {
            active.resident_bytes = Some(sample.resident_bytes);
            active.reservation_bytes = active.reservation_bytes.max(sample.resident_bytes);
            let elapsed = snapshot.wall_time.saturating_sub(self.carried);
            if elapsed >= Duration::from_millis(100) {
                active.cpu_slots = active.cpu_slots.max(cpu_slots(sample.cpu_ms, elapsed));
            }
        }
        if let Some(heap) = snapshot.heap {
            // Allocated bytes are not necessarily resident. Grant at most
            // the fresh, exclusive RSS growth. Do not add buffer sizes to
            // heap totals: those buffers can be part of the same allocation.
            active.resident_bytes = heap.resident_credit;
            active.reservation_bytes = active
                .reservation_bytes
                .max(heap.current_bytes.unwrap_or_default());
            if heap.fallback {
                active.reservation_bytes = active
                    .reservation_bytes
                    .max(COLD_CALL_BYTES)
                    .max(snapshot.peak_bytes);
            }
        }
        active
    }
}

fn cpu_slots(cpu_ms: u64, elapsed: Duration) -> u32 {
    u32::try_from(u128::from(cpu_ms).div_ceil(elapsed.as_millis().max(1)))
        .unwrap_or(u32::MAX)
        .max(1)
}

/// Errors are computed against the bytes actually reserved at admission,
/// even if another concurrent call changed the forecast before release.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PredictionStats {
    pub samples: u64,
    pub underestimates: u64,
    pub last_reserved_bytes: u64,
    pub last_observed_bytes: u64,
    pub mean_absolute_error_bytes: u64,
}

#[derive(Default)]
pub(super) struct Forecast {
    stats: PredictionStats,
    absolute_error: u128,
    deviation: u64,
    pub(super) estimate: Option<AdmissionRequest>,
}

impl Forecast {
    pub(super) fn observe(&mut self, reserved: u64, peak: u64, cpu_ms: u64, wall_time: Duration) {
        let margin = self.update(reserved, peak);
        let mut observed = AdmissionRequest {
            reservation_bytes: peak.saturating_add(margin).clamp(4 << 20, 256 << 20),
            cpu_slots: if wall_time >= Duration::from_millis(100) {
                cpu_slots(cpu_ms, wall_time)
            } else {
                1
            },
        };
        if let Some(old) = self.estimate {
            // Raise immediately, decay 25% per observation on decreases.
            observed.reservation_bytes = observed
                .reservation_bytes
                .max((old.reservation_bytes * 3 + observed.reservation_bytes) / 4);
        }
        self.estimate = Some(observed);
    }

    fn update(&mut self, reserved: u64, peak: u64) -> u64 {
        let stats = &mut self.stats;
        self.absolute_error = self
            .absolute_error
            .saturating_add(u128::from(peak.abs_diff(reserved)));
        self.deviation = if stats.samples == 0 {
            peak / 4
        } else {
            // EWMA of changes in observed peaks. Repeated similar calls
            // need less headroom than alternating large and small calls.
            self.deviation / 2 + peak.abs_diff(stats.last_observed_bytes) / 2
        };
        stats.samples = stats.samples.saturating_add(1);
        stats.underestimates = stats
            .underestimates
            .saturating_add(u64::from(peak > reserved));
        stats.last_reserved_bytes = reserved;
        stats.last_observed_bytes = peak;
        stats.mean_absolute_error_bytes = (self.absolute_error / u128::from(stats.samples)) as u64;
        self.deviation.clamp(peak / 16, peak / 4)
    }
}

#[derive(Default)]
pub(super) struct History {
    last: HashMap<ResourceClass, UsageSnapshot>,

    forecasts: HashMap<ResourceClass, Forecast>,
    pub(super) fallback: HashSet<ResourceClass>,
    pub(super) models: ModelHistory,
    pub(super) dirty: Option<std::sync::mpsc::SyncSender<()>>,
}
impl History {
    pub fn finish(&mut self, meter: Meter, reserved: u64, now: u64, slo: DispatchSlo) {
        let usage = meter.snapshot();
        let class = usage.options.class;
        self.last.insert(class, usage);
        // User-specified manifests stay authoritative. Only an attributable
        // sample trains local-call estimates. Missing data is never zero.
        if matches!(class, ResourceClass::Terminal | ResourceClass::Exec) {
            return;
        }
        let reliable = !usage.heap.is_some_and(|h| h.fallback);
        if !reliable {
            self.fallback.insert(class);
        }
        let valid = usage.last.filter(|_| {
            reliable && !usage.expired && usage.peak_bytes > 0 && meter.outcome(usage).success()
        });
        if let Some(key) = meter.model {
            let trained = valid.is_some_and(|sample| {
                self.models
                    .record(key, &meter, reserved, usage, sample, now)
            });
            self.models
                .observe_attempt(&meter, usage, now, slo, trained);
            if let Some(dirty) = &self.dirty {
                let _ = dirty.try_send(());
            }
            if !trained {
                return;
            }
        }
        let Some(sample) = valid else { return };
        self.fallback.remove(&class);
        self.forecasts.entry(class).or_default().observe(
            reserved,
            usage.peak_bytes,
            sample.cpu_ms,
            // CPU counters cover only this attempt, as in Meter::active.
            usage.wall_time.saturating_sub(meter.carried),
        );
    }
}

impl ReservationLedger {
    pub fn last_usage(&self, class: ResourceClass) -> Option<UsageSnapshot> {
        self.lock().resources.history.last.get(&class).copied()
    }
    pub fn prediction_stats(&self, class: ResourceClass) -> PredictionStats {
        self.lock()
            .resources
            .history
            .forecasts
            .get(&class)
            .map(|f| f.stats)
            .unwrap_or_default()
    }

    pub fn estimate(&self, class: ResourceClass) -> AdmissionRequest {
        let state = self.lock();
        let history = &state.resources.history;
        let mut request = history
            .forecasts
            .get(&class)
            .and_then(|forecast| forecast.estimate)
            .unwrap_or(AdmissionRequest {
                reservation_bytes: COLD_CALL_BYTES,
                cpu_slots: 1,
            });
        if history.fallback.contains(&class) {
            request.reservation_bytes = request.reservation_bytes.max(COLD_CALL_BYTES);
        }
        request.cpu_slots = request.cpu_slots.min(self.config.cpu_slot_capacity());
        request
    }
    pub fn terminal_usage(&self, id: &WorkloadId) -> Option<UsageSnapshot> {
        self.lock().slots.get(id).map(|slot| slot.meter.snapshot())
    }
    /// Arm once on transition to RUNNING. Queueing and gate setup are free.
    pub fn start_terminal(
        &self,
        id: &WorkloadId,
        priority: Priority,
        max_duration: Option<Duration>,
    ) {
        if let Some(slot) = self.lock().slots.get_mut(id) {
            slot.meter = Meter::terminal(ReservationOptions {
                priority,
                max_duration,
                ..Default::default()
            });
        }
    }

    pub fn expired_terminals(&self) -> Vec<WorkloadId> {
        self.lock()
            .slots
            .iter()
            .filter(|(_, slot)| slot.meter.snapshot().expired)
            .map(|(id, _)| id.clone())
            .collect()
    }
    /// The terminal sampler reports cores over the preceding interval.
    pub fn record_terminal(
        &self,
        id: &WorkloadId,
        resident: Option<u64>,
        cores: Option<f64>,
    ) -> bool {
        let mut state = self.lock();
        let Some(slot) = state.slots.get_mut(id) else {
            return false;
        };
        let meter = &mut slot.meter;
        let (at, cpu) = meter.terminal_cpu.unwrap_or((meter.started, 0));
        let now = Instant::now();
        let delta = cores
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map(|v| (v * now.duration_since(at).as_secs_f64() * 1000.0) as u64)
            .unwrap_or(0);
        let cpu_ms = cpu.saturating_add(delta);
        meter.terminal_cpu = Some((now, cpu_ms));
        meter.record(resident.map(|resident_bytes| UsageSample {
            resident_bytes,
            cpu_ms,
        }));
        true
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn terminal_uses_fresh_samples_only_and_preserves_its_policy_floor() {
        let mut slot = ReservedSlot {
            meter: Meter::terminal(Default::default()),
            reservation_bytes: 32 << 20,
            cpu_slots: 1,
            gpu_device: None,
            disk: None,
        };
        slot.meter.started -= Duration::from_secs(1);
        slot.meter.record(Some(UsageSample {
            cpu_ms: 1500,
            resident_bytes: 64 << 20,
        }));
        let active = slot.active();
        assert_eq!((active.cpu_slots, active.reservation_bytes), (2, 64 << 20));
        slot.meter.last.as_mut().unwrap().0 -= Duration::from_secs(4);
        let active = slot.active();
        assert_eq!((active.cpu_slots, active.reservation_bytes), (1, 32 << 20));
        assert_eq!(active.resident_bytes, None);
    }

    #[test]
    fn cpu_pressure_and_learning_follow_measured_cores() {
        let mut meter = Meter::new(ReservationOptions {
            class: ResourceClass::Writer,
            ..Default::default()
        });
        meter.started = Instant::now() - Duration::from_secs(1);
        meter.record(Some(UsageSample {
            cpu_ms: 1650,
            resident_bytes: 50 << 20,
        }));
        let original = AdmissionRequest {
            reservation_bytes: 32 << 20,
            cpu_slots: 1,
        };
        let active = meter.active(original);
        assert_eq!((active.cpu_slots, active.reservation_bytes), (2, 50 << 20));
        let mut history = History::default();
        history.finish(meter, COLD_CALL_BYTES, 0, DispatchSlo::default());
        assert_eq!(
            history.forecasts[&ResourceClass::Writer]
                .estimate
                .unwrap()
                .cpu_slots,
            2
        );
        assert!(!history.forecasts.contains_key(&ResourceClass::Summary));
    }

    #[test]
    fn resumed_work_learns_cpu_slots_from_the_current_attempt() {
        let class = ResourceClass::Summary;
        let mut meter = Meter::new(ReservationOptions {
            class,
            ..Default::default()
        });
        meter.carried = Duration::from_secs(30);
        meter.started = Instant::now() - Duration::from_secs(1);
        meter.record(Some(UsageSample {
            cpu_ms: 1650,
            resident_bytes: 8 << 20,
        }));
        let active = meter.active(AdmissionRequest {
            reservation_bytes: COLD_CALL_BYTES,
            cpu_slots: 1,
        });
        assert_eq!(active.cpu_slots, 2);
        let mut history = History::default();
        history.finish(meter, COLD_CALL_BYTES, 0, DispatchSlo::default());
        assert_eq!(history.forecasts[&class].estimate.unwrap().cpu_slots, 2);
        assert!(history.last[&class].wall_time >= Duration::from_secs(31));
    }

    #[test]
    fn approval_time_is_excluded_but_wall_time_keeps_running() {
        let mut meter = Meter::new(ReservationOptions {
            max_duration: Some(Duration::from_secs(2)),
            ..Default::default()
        });
        meter.started = Instant::now() - Duration::from_secs(10);
        meter.paused = Some(meter.started + Duration::from_secs(1));
        let usage = meter.snapshot();
        assert!(usage.wall_time >= Duration::from_secs(10));
        assert_eq!(usage.active_time, Duration::from_secs(1));
        assert!(!usage.expired);
        meter.pause(false);
        assert!(!meter.snapshot().expired);
        meter.started -= Duration::from_secs(2);
        assert!(meter.snapshot().expired);
    }

    #[test]
    fn stale_credit_expires_and_cannot_train_the_estimate() {
        let mut meter = Meter::new(ReservationOptions {
            class: ResourceClass::Gateway,
            ..Default::default()
        });
        let sample = UsageSample {
            cpu_ms: 3,
            resident_bytes: 40 << 20,
        };
        meter.last = Some((Instant::now() - Duration::from_secs(5), sample));
        assert_eq!(meter.snapshot().last, None);

        let mut history = History::default();
        history.finish(meter, COLD_CALL_BYTES, 0, DispatchSlo::default());
        assert!(history.forecasts.is_empty());
    }
}
