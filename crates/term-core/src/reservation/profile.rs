//! Replay bounded observations, never cached predictions. Admission and
//! completion use the same ledger lock, including concurrent model changes.
use super::*;
pub(super) mod capture;
mod replay;
pub use replay::{ReplayMetrics, ReplayReport};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::time::Duration;

const WINDOW: usize = 32;
const MIN_SAMPLES: usize = 3;
const MAX_ROWS: usize = 512;
pub const MODEL_TTL_MS: u64 = 24 * 60 * 60 * 1000;
const MAX_DISTANCE: u8 = 2;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelRevision {
    pub provider: Option<[u8; 16]>,
    pub model: Option<[u8; 16]>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelKey {
    pub(super) provider: [u8; 16],
    pub(super) fingerprint: [u8; 32],
    pub(super) streaming: bool,
    pub(super) bucket: u8,
}

impl ModelKey {
    pub fn with_input_profile(self, bucket: u8, streaming: bool) -> Option<Self> {
        (bucket <= 4).then_some(Self {
            bucket,
            streaming,
            ..self
        })
    }
    pub fn new(fingerprint: [u8; 32], input_bytes: usize) -> Self {
        Self::route([0; 16], fingerprint, false, input_bytes)
    }

    pub fn route(
        provider: [u8; 16],
        fingerprint: [u8; 32],
        streaming: bool,
        input_bytes: usize,
    ) -> Self {
        let bucket = [1024, 8192, 65536, 262144].partition_point(|&limit| limit < input_bytes);
        Self {
            provider,
            streaming,
            fingerprint,
            bucket: bucket as u8,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Observation {
    class: ResourceClass,
    key: ModelKey,
    revision: ModelRevision,
    requested_streaming: bool,
    retired: bool,
    arrival_ms: u64,
    completed_ms: u64,
    // Lease ids are strictly increasing within one daemon lifetime.
    // All restored observations precede every new lease.
    #[serde(skip)]
    order: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cost_usd_micros: Option<u64>,
    reserved: u64,
    peak: u64,
    cpu_ms: u64,
    wall_ms: u64,
}

impl Observation {
    fn fresh(&self, now: u64) -> bool {
        now.checked_sub(self.completed_ms)
            .is_some_and(|age| age < MODEL_TTL_MS)
    }

    fn conflicts(&self, other: &Self) -> bool {
        self.key.provider == other.key.provider
            && (self.revision.provider != other.revision.provider
                || (self.key.fingerprint == other.key.fingerprint
                    && self.revision.model != other.revision.model))
    }
}

#[derive(Clone, Default, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelHistory {
    generation: u64,
    rows: VecDeque<Observation>,
    #[serde(default, skip_serializing_if = "VecDeque::is_empty")]
    pub(super) attempts: VecDeque<signals::Attempt>,
}

impl ModelHistory {
    pub fn has_timed_attempts(&self) -> bool {
        self.attempts.iter().any(|a| a.completion().is_some())
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub(super) fn bump_generation(&mut self) {
        self.generation = self.generation.saturating_add(1);
    }

    pub fn is_valid(&self) -> bool {
        let mut counts = HashMap::new();
        let mut last = 0;
        self.attempts.len() <= 512
            && self.attempts.iter().all(|a| {
                let Some(done) = a.completion() else {
                    return last == 0;
                };
                let valid =
                    done > last && done <= self.generation && a.last_event() <= self.generation;
                last = done;
                valid
            })
            && self.attempts.iter().all(signals::Attempt::valid)
            && self.generation >= self.attempts.len() as u64
            && self.rows.len() <= MAX_ROWS
            && self.generation >= self.rows.len() as u64
            && self.generation < u64::MAX
            && self.rows.iter().all(|row| {
                let count = counts.entry((row.class, row.key)).or_insert(0);
                *count += 1;
                *count <= WINDOW
                    && row.key.bucket <= 4
                    && row.arrival_ms <= row.completed_ms
                    && row.reserved > 0
                    && row.peak > 0
                    && !matches!(row.class, ResourceClass::Exec | ResourceClass::Terminal)
            })
    }

    pub(super) fn record(
        &mut self,
        key: ModelKey,
        meter: &Meter,
        reserved: u64,
        usage: UsageSnapshot,
        sample: UsageSample,
        now: u64,
    ) -> bool {
        if now < meter.arrival_ms {
            return false;
        }
        self.insert(Observation {
            requested_streaming: key.streaming,
            key: ModelKey {
                streaming: meter.response_streaming.unwrap_or(key.streaming),
                ..key
            },
            class: usage.options.class,
            revision: meter.revision,
            retired: false,
            order: meter.order,
            arrival_ms: meter.arrival_ms,
            completed_ms: now,
            cost_usd_micros: meter.cost_usd_micros,
            reserved,
            peak: usage.peak_bytes,
            cpu_ms: sample.cpu_ms,
            wall_ms: usage.wall_time.as_millis().try_into().unwrap_or(u64::MAX),
        })
    }

    fn insert(&mut self, row: Observation) -> bool {
        self.update(row, true)
    }

    fn update(&mut self, row: Observation, calibrate: bool) -> bool {
        // An older request cannot roll back a revision observed by a
        // later admission, even if the older response arrives last.
        if self.rows.iter().any(|r| {
            !r.retired && r.fresh(row.completed_ms) && r.order > row.order && r.conflicts(&row)
        }) {
            return false;
        }
        self.rows.retain(|r| r.fresh(row.completed_ms));
        // Retain the old trace for replay, never for admission (even A→B→A).
        for prior in &mut self.rows {
            if prior.conflicts(&row) {
                prior.retired = true;
            }
        }
        let (class, key) = (row.class, row.key);
        self.append(row);
        if calibrate {
            self.detect_shift(class, key);
        }
        true
    }

    // Alias changes without revision metadata are not proof of a new
    // provider. Retire evidence only in the affected size/transport cohort.
    fn detect_shift(&mut self, class: ResourceClass, key: ModelKey) {
        let recent: Vec<_> = self
            .rows
            .iter()
            .rev()
            .filter(|r| !r.retired && r.key == key && r.class == class)
            .take(8)
            .map(|r| r.peak)
            .collect();
        if recent.len() < 8 {
            return;
        }
        let (tail, base) = recent.split_at(3);
        let low = *base.iter().min().unwrap();
        let high = *base.iter().max().unwrap();
        let changed = tail
            .iter()
            .all(|&peak| peak >= high.saturating_mul(2) && peak.saturating_sub(high) >= 4 << 20)
            || tail
                .iter()
                .all(|&peak| peak.saturating_mul(2) <= low && low.saturating_sub(peak) >= 4 << 20);
        if changed {
            for r in self
                .rows
                .iter_mut()
                .rev()
                .filter(|r| !r.retired && r.key == key && r.class == class)
                .skip(3)
            {
                r.retired = true;
            }
        }
    }

    pub(super) fn observed_quote(
        &self,
        class: ResourceClass,
        key: ModelKey,
        now: u64,
    ) -> (Option<u64>, Option<u64>) {
        let mut times = Vec::new();
        let mut costs = Vec::new();
        for row in self
            .rows
            .iter()
            .filter(|r| !r.retired && r.class == class && r.key == key && r.fresh(now))
        {
            times.push(row.wall_ms.max(1));
            if let Some(cost) = row.cost_usd_micros {
                costs.push(cost);
            }
        }
        (
            super::policy::p90(&mut times),
            super::policy::p90(&mut costs),
        )
    }

    fn append(&mut self, row: Observation) {
        let (key, class) = (row.key, row.class);
        if let Some((index, _)) = self
            .rows
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, r)| r.key == key && r.class == class)
            .nth(WINDOW - 1)
        {
            self.rows.remove(index);
        }
        if self.rows.len() == MAX_ROWS {
            self.rows.pop_front();
        }
        self.bump_generation();
        self.rows.push_back(row);
    }

    fn predict(
        &self,
        class: ResourceClass,
        key: ModelKey,
        capacity: u32,
        reliable: bool,
        now: u64,
        calibrate: bool,
    ) -> AdmissionRequest {
        let mut buckets: [Evidence; 5] = Default::default();
        for row in &self.rows {
            if !row.retired
                && row.class == class
                && row.key.provider == key.provider
                && row.key.fingerprint == key.fingerprint
                && row.key.streaming == key.streaming
                && row.fresh(now)
            {
                buckets[row.key.bucket as usize].observe(row);
            }
        }
        let exact = &buckets[key.bucket as usize];
        let mut cost = exact.conservative();
        if exact.count >= MIN_SAMPLES && reliable {
            cost = exact.forecast.estimate.unwrap_or(cost);
            if calibrate {
                // Correct systematic under-reservation with the recent upper
                // tail. The latest peak still raises the EWMA immediately.
                let mut peaks = exact.peaks.clone();
                if let Some(high) = super::policy::p90(&mut peaks) {
                    cost.reservation_bytes = cost.reservation_bytes.max(high.min(256 << 20));
                }
            }
        } else {
            if calibrate && reliable && (1..MIN_SAMPLES).contains(&exact.count) {
                // No discount on a first request or a large observation.
                // With one/two small successes, keep 2x headroom and a
                // 16/8 MiB floor while gathering evidence.
                let warm = (COLD_CALL_BYTES >> exact.count).max(exact.high_bytes * 2);
                cost.reservation_bytes = cost.reservation_bytes.min(warm);
            }
            // Neighbours can only raise the floor. Require twice as
            // many samples two buckets away and avoid long extrapolations.
            for (index, evidence) in buckets.iter().enumerate() {
                let distance = key.bucket.abs_diff(index as u8);
                if !(1..=MAX_DISTANCE).contains(&distance) || evidence.count < 2 * distance as usize
                {
                    continue;
                }
                let margin = 25 * u64::from(distance)
                    + if evidence.count < 2 * MIN_SAMPLES {
                        25
                    } else {
                        0
                    };
                let high = evidence.high_bytes;
                let padded = (high + high * margin / 100).min(256 << 20);
                cost.reservation_bytes = cost.reservation_bytes.max(padded);
                cost.cpu_slots = cost.cpu_slots.max(evidence.high_slots);
            }
        }
        cost.cpu_slots = cost.cpu_slots.min(capacity);
        cost
    }
}

#[derive(Default)]
struct Evidence {
    forecast: meter::Forecast,
    count: usize,
    high_bytes: u64,
    peaks: Vec<u64>,
    high_slots: u32,
}

impl Evidence {
    fn observe(&mut self, row: &Observation) {
        self.forecast.observe(
            row.reserved,
            row.peak,
            row.cpu_ms,
            Duration::from_millis(row.wall_ms),
        );
        if let Some(cost) = self.forecast.estimate {
            self.high_bytes = self.high_bytes.max(cost.reservation_bytes);
            self.high_slots = self.high_slots.max(cost.cpu_slots);
        }
        self.peaks.push(row.peak);
        self.count += 1;
    }

    fn conservative(&self) -> AdmissionRequest {
        AdmissionRequest {
            reservation_bytes: self.high_bytes.max(COLD_CALL_BYTES),
            cpu_slots: self.high_slots.max(1),
        }
    }
}

impl meter::History {
    pub(super) fn model_request(
        &self,
        class: ResourceClass,
        key: ModelKey,
        capacity: u32,
        rss_available: bool,
        now: u64,
    ) -> AdmissionRequest {
        self.models.predict(
            class,
            key,
            capacity,
            rss_available && !self.fallback.contains(&class),
            now,
            true,
        )
    }
}

impl ReservationLedger {
    /// Signal completed reservations, including failed attempts. The owner drains the channel on shutdown.
    pub fn set_model_notifier(&self, sender: Option<std::sync::mpsc::SyncSender<()>>) {
        self.lock().resources.history.dirty = sender;
    }

    pub fn model_history(&self) -> ModelHistory {
        self.lock().resources.history.models.clone()
    }

    /// Startup only. Never replace samples already received by this ledger.
    pub fn restore_model_history(&self, mut history: ModelHistory) -> bool {
        if !history.is_valid() {
            return false;
        }
        let mut state = self.lock();
        let models = &mut state.resources.history.models;
        if models.generation != 0 {
            return false;
        }
        let now = (self.model_time)();
        history.rows.retain(|row| row.fresh(now));
        history.attempts.retain(|a| a.fresh(now));
        history
            .attempts
            .iter_mut()
            .for_each(signals::Attempt::reset_order);
        for row in &mut history.rows {
            row.order = 0;
        }
        *models = history;
        true
    }

    pub fn estimate_model(&self, class: ResourceClass, key: ModelKey) -> AdmissionRequest {
        self.lock().resources.history.model_request(
            class,
            key,
            self.config.cpu_slot_capacity(),
            true,
            (self.model_time)(),
        )
    }
}
