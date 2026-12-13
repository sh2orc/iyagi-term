//! Same units and eligibility rules for model calls and mission tools.
//! A quote is per attempt, never a substitute for the mission's total budget.
use super::*;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Preference {
    #[default]
    Primary,
    Cost,
    Throughput,
    Balanced,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct DispatchSlo {
    pub prefer: Preference,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_quality_bps: Option<u32>,
    pub max_cost_usd_micros: Option<u64>,
    pub min_calls_per_minute: Option<u32>,
    pub max_reservation_bytes: Option<u64>,
}

#[derive(Clone, Copy, Default, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Quote {
    pub cost_usd_micros: Option<u64>,
    pub bootstrap_ms: Option<u64>,
}

/// Refreshed outside the ledger. Both the wall clock and a monotonic
/// deadline bound each proof, including when a refresh worker stalls.
#[derive(Default)]
pub struct ProofGate(Mutex<Option<(u64, u64, std::time::Instant, u32)>>);
impl ProofGate {
    pub fn renew(&self, now: u64, expires: u64, score: u32) {
        let mut state = self.0.lock().unwrap_or_else(|p| p.into_inner());
        *state = expires
            .checked_sub(now)
            .filter(|ms| (1..=10000).contains(ms) && score <= 10000)
            .map(|ms| {
                (
                    now,
                    expires,
                    std::time::Instant::now() + std::time::Duration::from_millis(ms),
                    score,
                )
            });
    }
    pub fn close(&self) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }
    fn ceiling(&self, now: u64) -> u32 {
        let mut state = self.0.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((from, until, deadline, score)) = *state {
            if (from..until).contains(&now) && std::time::Instant::now() < deadline {
                return score;
            }
            *state = None;
        }
        0
    }
}

struct Ceiling {
    proof: Option<Arc<ProofGate>>,
    revision: ModelRevision,
    end_ms: u64,
    expires_ms: u64,
    score: u32,
    trusted: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct DispatchPolicy {
    pub http: DispatchSlo,
    pub mission: DispatchSlo,
    pub mission_bootstrap_ms: Option<u64>,
    canaries: HashMap<([u8; 16], [u8; 32]), Arc<Canary>>,
    protected: HashSet<([u8; 16], [u8; 32])>,
    validation: HashMap<(ModelKey, ResourceClass), Ceiling>,
    quotes: HashMap<([u8; 16], [u8; 32]), Quote>,
}

impl DispatchPolicy {
    /// The daemon pins the route and verifies both independently collected
    /// windows before installing a time-limited, downward-only ceiling.
    pub fn cap_quality(
        &mut self,
        key: ModelKey,
        class: ResourceClass,
        revision: ModelRevision,
        end_ms: u64,
        cap_bps: u32,
    ) -> bool {
        self.cap_quality_window(
            key,
            class,
            revision,
            end_ms..end_ms.saturating_add(MODEL_TTL_MS),
            cap_bps,
        )
    }

    pub fn cap_quality_window(
        &mut self,
        key: ModelKey,
        class: ResourceClass,
        revision: ModelRevision,
        window: std::ops::Range<u64>,
        cap_bps: u32,
    ) -> bool {
        if window.is_empty()
            || cap_bps > 10000
            || revision.provider.is_none()
            || revision.model.is_none()
        {
            return false;
        }
        let std::collections::hash_map::Entry::Vacant(entry) = self.validation.entry((key, class))
        else {
            return false;
        };
        entry.insert(Ceiling {
            proof: None,
            revision,
            end_ms: window.start,
            expires_ms: window.end,
            score: cap_bps,
            trusted: Arc::new(AtomicBool::new(true)),
        });
        true
    }

    /// Once a route requires proof, unstudied profiles and revisions cannot
    /// bypass it via a new input size, streaming flag or resource class.
    pub fn require_proof(&mut self, key: ModelKey, class: ResourceClass) -> Option<Arc<ProofGate>> {
        let ceiling = self.validation.get_mut(&(key, class))?;
        self.protected.insert((key.provider, key.fingerprint));
        Some(ceiling.proof.get_or_insert_default().clone())
    }
    pub fn protect_canary(
        &mut self,
        key: ModelKey,
        policy: CanaryPolicy,
        now: u64,
    ) -> Option<Arc<Canary>> {
        if !policy.valid() || self.canary(key).is_some() {
            return None;
        }
        let route = (key.provider, key.fingerprint);
        self.protected.insert(route);
        let canary = Arc::new(Canary::new(policy, now));
        self.canaries.insert(route, canary.clone());
        Some(canary)
    }
    pub(super) fn canary(&self, key: ModelKey) -> Option<&Canary> {
        self.canaries
            .get(&(key.provider, key.fingerprint))
            .map(Arc::as_ref)
    }
    pub fn canary_snapshots(&self, now: u64) -> Vec<([u8; 32], CanarySnapshot)> {
        let mut entries: Vec<_> = self
            .canaries
            .iter()
            .map(|((_, id), v)| (*id, v.snapshot(now)))
            .collect();
        entries.sort_by_key(|(id, _)| *id);
        entries
    }
    pub fn has_protected_routes(&self) -> bool {
        !self.protected.is_empty()
    }

    pub(super) fn checks(&self, key: ModelKey, class: ResourceClass) -> bool {
        self.protected.contains(&(key.provider, key.fingerprint))
            || self.validation.contains_key(&(key, class))
    }

    pub fn validation_guard(&self, key: ModelKey, class: ResourceClass) -> Option<Arc<AtomicBool>> {
        self.validation
            .get(&(key, class))
            .map(|c| c.trusted.clone())
    }
    pub fn quote(&mut self, key: ModelKey, quote: Quote) -> bool {
        self.quotes
            .insert((key.provider, key.fingerprint), quote)
            .is_none()
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Offer {
    pub demand: AdmissionRequest,
    pub stats: ProviderStats,
    pub cost_usd_micros: Option<u64>,
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SloViolation {
    Cost,
    Throughput,
    Memory,
    Quality,
}

impl DispatchSlo {
    pub fn configured(self) -> bool {
        self.prefer != Preference::Primary || self.has_limits()
    }

    pub fn has_limits(self) -> bool {
        self.min_quality_bps.is_some()
            || self.max_cost_usd_micros.is_some()
            || self.min_calls_per_minute.is_some()
            || self.max_reservation_bytes.is_some()
    }

    /// Lower ranks win. Missing metrics cannot satisfy an explicit limit.
    /// Throughput is service capacity per serial worker, excluding queueing.
    pub fn rank(self, offer: Offer) -> Result<(u64, u64, u64), SloViolation> {
        if offer
            .stats
            .evidence
            .is_some_and(|e| e.validation_cap_bps == Some(0))
        {
            return Err(SloViolation::Quality);
        }
        let bytes = offer.demand.reservation_bytes;
        if self
            .max_reservation_bytes
            .is_some_and(|limit| bytes > limit)
        {
            return Err(SloViolation::Memory);
        }
        if self
            .max_cost_usd_micros
            .is_some_and(|limit| offer.cost_usd_micros.is_none_or(|cost| cost > limit))
        {
            return Err(SloViolation::Cost);
        }
        let duration = offer.duration_ms.filter(|ms| *ms > 0);
        if self.min_calls_per_minute.is_some_and(|rpm| {
            rpm > 0 && duration.is_none_or(|ms| ms.saturating_mul(u64::from(rpm)) > 60_000)
        }) {
            return Err(SloViolation::Throughput);
        }
        if self
            .min_quality_bps
            .is_some_and(|min| !offer.stats.meets_quality(min))
        {
            return Err(SloViolation::Quality);
        }
        let time = duration.unwrap_or(u64::MAX);
        let cost = offer.cost_usd_micros.unwrap_or(u64::MAX);
        Ok(match self.prefer {
            Preference::Primary => (0, 0, 0),
            Preference::Cost => (cost, time, bytes),
            Preference::Throughput => (time, cost, bytes),
            Preference::Balanced => (
                offer
                    .stats
                    .penalty(self, offer.cost_usd_micros, offer.duration_ms, 0),
                time,
                bytes,
            ),
        })
    }
}

pub fn p90(samples: &mut [u64]) -> Option<u64> {
    if samples.is_empty() {
        return None;
    }
    samples.sort_unstable();
    Some(samples[(samples.len() * 9).div_ceil(10) - 1])
}

impl ReservationLedger {
    pub fn with_dispatch_policy(mut self, policy: DispatchPolicy) -> Self {
        self.policy = Arc::new(policy);
        self
    }

    pub fn dispatch_policy(&self) -> &DispatchPolicy {
        &self.policy
    }

    pub(super) fn offer(
        &self,
        state: &LedgerState,
        class: ResourceClass,
        key: ModelKey,
        demand: AdmissionRequest,
        now: u64,
    ) -> Offer {
        let quote = self
            .policy
            .quotes
            .get(&(key.provider, key.fingerprint))
            .copied()
            .unwrap_or_default();
        let (duration, cost) = state
            .resources
            .history
            .models
            .observed_quote(class, key, now);
        let models = &state.resources.history.models;
        let mut stats = models.recent_stats(key, class, now);
        let required = self
            .policy
            .protected
            .contains(&(key.provider, key.fingerprint));
        if required {
            stats.evidence.get_or_insert_default().validation_cap_bps = Some(0);
        }
        if let Some(cap) = self.policy.validation.get(&(key, class)) {
            if now
                .checked_sub(cap.end_ms)
                .is_some_and(|elapsed| elapsed < MODEL_TTL_MS)
                && now < cap.expires_ms
                && models.latest_revision(key, now) == Some(cap.revision)
            {
                // Losing an external witness must never improve this route
                // during the affected study window. Do not reuse a stale score.
                let score = if cap.trusted.load(Ordering::Acquire) {
                    cap.proof
                        .as_ref()
                        .map_or(if required { 0 } else { cap.score }, |gate| {
                            gate.ceiling(now).min(cap.score)
                        })
                } else {
                    0
                };
                stats.evidence.get_or_insert_default().validation_cap_bps = Some(score);
            }
        }
        if let Some(gate) = self.policy.canary(key) {
            let health = gate
                .snapshot(now)
                .replay()
                .filter(|r| r.eligible)
                .map_or(0, |r| r.availability_bps.unwrap_or(10000));
            let evidence = stats.evidence.get_or_insert_default();
            evidence.validation_cap_bps =
                Some(health.min(evidence.validation_cap_bps.unwrap_or(0)));
        }
        Offer {
            stats,
            demand,
            cost_usd_micros: quote.cost_usd_micros.max(cost),
            duration_ms: duration.or(quote.bootstrap_ms),
        }
    }

    /// Advisory only. The waiter recomputes the estimate and checks SLOs
    /// under the same lock as the final allocation.
    pub fn model_offer(&self, class: ResourceClass, key: ModelKey) -> Offer {
        let state = self.lock();
        let now = (self.model_time)();
        let demand = state.resources.history.model_request(
            class,
            key,
            self.config.cpu_slot_capacity(),
            true,
            now,
        );
        self.offer(&state, class, key, demand, now)
    }
}
