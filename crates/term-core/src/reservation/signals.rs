//! Outcome telemetry is independent from memory learning. A failed attempt
//! counts toward reliability even when its allocator sample was lost.
use super::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
pub(super) mod cohort;
pub(super) mod propensity;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CallOutcome {
    NotSent,
    Cancelled,
    Timeout,
    Failed,
    Invalid,
    Valid,
    Unrated,
}

impl CallOutcome {
    pub(super) fn success(self) -> bool {
        matches!(self, Self::Valid | Self::Unrated)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
enum Compliance {
    None,
    Unknown,
    Met,
    Miss,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Sequence {
    bucket: u8,
    streaming: bool,
    admitted_after: u64,
    completed: u64,
    // Use the latest label update as the availability of the entire vote.
    labeled: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    external_peer: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session: Option<[u8; 16]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sequence: Option<Sequence>,
    model: [u8; 32],
    revision: ModelRevision,
    retired: bool,
    #[serde(skip)]
    order: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    proposal: Option<[u8; 16]>,
    labels: OutcomeLabels,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Attempt {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    profile: Option<Profile>,
    pub(super) at: u64,
    provider: [u8; 16],
    class: ResourceClass,
    outcome: CallOutcome,
    elapsed: u64,
    cost: Option<u64>,
    compliance: Compliance,
    measured: bool,
    backup: bool,
    failover: bool,
    decision: Option<Box<RouteDecision>>,
}

#[derive(Default, Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProviderStats {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Evidence>,
    #[serde(default, skip_serializing_if = "QualityScore::empty")]
    pub quality: QualityScore,
    pub reservations: u32,
    pub not_sent: u32,
    pub cancelled: u32,
    pub completed: u32,
    pub failures: u32,
    pub timeouts: u32,
    pub valid: u32,
    pub invalid: u32,
    pub unmeasured: u32,
    pub slo_checked: u32,
    pub slo_missed: u32,
    pub slo_unknown: u32,
    pub backup_attempts: u32,
    pub failover_attempts: u32,
    pub service_calls_per_minute: Option<u64>,
    pub cost_samples: u32,
    pub total_cost_usd_micros: u64,
    pub failure_bps: Option<u32>,
    pub quality_bps: Option<u32>,
    pub violation_bps: Option<u32>,
    pub latency_p95_ms: Option<u64>,
}

#[derive(Default)]
pub(super) struct Rollup {
    stats: ProviderStats,
    times: Vec<u64>,
}

fn ratio(n: u32, d: u32) -> Option<u32> {
    n.saturating_mul(10_000).checked_div(d)
}

impl Rollup {
    fn add(&mut self, attempt: &Attempt) {
        if attempt.failover && attempt.outcome != CallOutcome::NotSent {
            self.stats.failover_attempts += 1;
        }
        self.push(
            attempt.outcome,
            attempt.elapsed,
            attempt.cost,
            attempt.compliance,
            attempt.measured,
            attempt.backup,
        );
    }

    fn push(
        &mut self,
        outcome: CallOutcome,
        elapsed: u64,
        cost: Option<u64>,
        compliance: Compliance,
        measured: bool,
        backup: bool,
    ) {
        let s = &mut self.stats;
        s.reservations += 1;
        if outcome == CallOutcome::NotSent {
            s.not_sent += 1;
            return;
        }
        s.backup_attempts += u32::from(backup);
        if let Some(cost) = cost {
            s.total_cost_usd_micros = s.total_cost_usd_micros.saturating_add(cost);
            s.cost_samples += 1;
        }
        if outcome == CallOutcome::Cancelled {
            s.cancelled += 1;
            return;
        }
        s.completed += 1;
        s.unmeasured += u32::from(!measured);
        s.failures += u32::from(!outcome.success());
        s.timeouts += u32::from(outcome == CallOutcome::Timeout);
        s.valid += u32::from(outcome == CallOutcome::Valid);
        s.invalid += u32::from(outcome == CallOutcome::Invalid);
        self.times.push(elapsed);
        match compliance {
            Compliance::None => (),
            Compliance::Unknown => s.slo_unknown += 1,
            Compliance::Met => s.slo_checked += 1,
            Compliance::Miss => {
                s.slo_checked += 1;
                s.slo_missed += 1;
            }
        }
    }

    fn finish(mut self) -> ProviderStats {
        let s = &mut self.stats;
        s.failure_bps = ratio(s.failures, s.completed);
        s.quality_bps = ratio(s.valid, s.valid + s.invalid);
        s.violation_bps = ratio(s.slo_missed, s.slo_checked);
        let service_ms = self.times.iter().copied().fold(0_u64, u64::saturating_add);
        s.service_calls_per_minute = (60_000 * u64::from(s.completed)).checked_div(service_ms);
        self.times.sort_unstable();
        s.latency_p95_ms = self
            .times
            .get((self.times.len() * 95).div_ceil(100).saturating_sub(1))
            .copied();
        self.stats
    }
}

fn compliance(
    slo: DispatchSlo,
    outcome: CallOutcome,
    elapsed: u64,
    cost: Option<u64>,
    peak: Option<u64>,
) -> Compliance {
    let measured = peak.is_some();
    if slo.max_cost_usd_micros.is_none()
        && slo.min_calls_per_minute.is_none()
        && slo.max_reservation_bytes.is_none()
    {
        Compliance::None
    } else if !outcome.success()
        || slo
            .max_cost_usd_micros
            .zip(cost)
            .is_some_and(|(limit, v)| v > limit)
        || slo
            .min_calls_per_minute
            .is_some_and(|rpm| elapsed.saturating_mul(u64::from(rpm)) > 60_000)
        || (measured
            && slo
                .max_reservation_bytes
                .is_some_and(|limit| peak.unwrap_or_default() > limit))
    {
        Compliance::Miss
    } else if (slo.max_cost_usd_micros.is_some() && cost.is_none())
        || (slo.max_reservation_bytes.is_some() && !measured)
    {
        Compliance::Unknown
    } else {
        Compliance::Met
    }
}

impl ModelHistory {
    pub(super) fn observe_attempt(
        &mut self,
        meter: &Meter,
        usage: UsageSnapshot,
        now: u64,
        slo: DispatchSlo,
        trained: bool,
    ) {
        let Some(key) = meter.model else { return };
        let outcome = meter.outcome(usage);
        let elapsed = u64::try_from(usage.wall_time.as_millis())
            .unwrap_or(u64::MAX)
            .max(1);
        let measured =
            usage.last.is_some() && usage.peak_bytes > 0 && !usage.heap.is_some_and(|h| h.fallback);
        let compliance = compliance(
            slo,
            outcome,
            elapsed,
            meter.cost_usd_micros,
            measured.then_some(usage.peak_bytes),
        );
        if !trained {
            self.bump_generation();
        }
        self.attempts.retain(|a| a.fresh(now));
        if self.attempts.len() >= 512 {
            self.attempts.pop_front();
        }
        let mut profile = Profile {
            external_peer: meter.external_peer,
            session: meter.session,
            sequence: Some(Sequence {
                bucket: key.bucket,
                streaming: key.streaming,
                admitted_after: meter.admitted_after,
                completed: self.generation(),
                labeled: None,
            }),
            model: key.fingerprint,
            revision: meter.revision,
            order: meter.order,
            proposal: meter.proposal,
            retired: false,
            labels: OutcomeLabels::default(),
        };
        // A late older response must not retire evidence for a newer deployment.
        if outcome.success() {
            let conflicts = |a: &Attempt| {
                a.provider == key.provider
                    && a.outcome.success()
                    && a.profile.as_ref().is_some_and(|p| {
                        !p.retired
                            && (p.revision.provider != meter.revision.provider
                                || (p.model == key.fingerprint
                                    && p.revision.model != meter.revision.model))
                    })
            };
            profile.retired = self
                .attempts
                .iter()
                .any(|a| conflicts(a) && a.profile.as_ref().is_some_and(|p| p.order > meter.order));
            if !profile.retired {
                for a in self.attempts.iter_mut().filter(|a| conflicts(a)) {
                    if let Some(p) = &mut a.profile {
                        p.retired = true;
                    }
                }
            }
        }
        self.attempts.push_back(Attempt {
            profile: Some(profile),
            at: now,
            provider: key.provider,
            class: usage.options.class,
            outcome,
            elapsed,
            cost: meter.cost_usd_micros,
            compliance,
            measured,
            backup: meter.backup,
            failover: meter.failover,
            decision: meter.decision.clone(),
        });
    }

    pub(super) fn label(&mut self, token: [u8; 16], labels: OutcomeLabels, now: u64) -> bool {
        let next = self.generation().saturating_add(1);
        self.attempts
            .iter_mut()
            .rev()
            .filter(|a| a.outcome.success() && a.fresh(now))
            .filter_map(|a| a.profile.as_mut())
            .find(|p| p.proposal == Some(token))
            .is_some_and(|p| {
                if p.retired || !p.labels.merge(labels) {
                    return false;
                }
                if let Some(s) = &mut p.sequence {
                    s.labeled = Some(next);
                }
                true
            })
    }

    pub fn has_propensity_data(&self) -> bool {
        self.attempts
            .iter()
            .filter_map(|a| a.decision.as_ref())
            .any(|d| {
                d.candidates
                    .iter()
                    .any(|c| c.propensity.is_some() || c.stats.evidence.is_some())
            })
    }

    pub(super) fn latest_revision(&self, key: ModelKey, now: u64) -> Option<ModelRevision> {
        self.attempts
            .iter()
            .rev()
            .filter(|a| a.provider == key.provider && a.outcome.success() && a.fresh(now))
            .filter_map(|a| a.profile.as_ref())
            .find(|p| p.model == key.fingerprint && !p.retired)
            .map(|p| p.revision)
    }

    pub(super) fn recent_stats(
        &self,
        key: ModelKey,
        class: ResourceClass,
        now: u64,
    ) -> ProviderStats {
        let mut rollup = Rollup::default();
        for a in self
            .attempts
            .iter()
            .rev()
            .filter(|a| a.provider == key.provider && a.class == class && a.fresh(now))
            .take(64)
        {
            rollup.add(a);
        }
        let mut stats = rollup.finish();
        let cohort = self
            .attempts
            .iter()
            .rev()
            .filter(|a| a.provider == key.provider && a.class == class && a.fresh(now))
            .filter(|a| {
                a.profile.as_ref().is_some_and(|p| {
                    !p.retired
                        && p.model == key.fingerprint
                        && p.sequence
                            .as_ref()
                            .is_some_and(|s| s.bucket == key.bucket && s.streaming == key.streaming)
                })
            })
            .take(64);
        stats.quality = QualityScore::from_labels(
            cohort
                .clone()
                .filter_map(|a| Some(a.profile.as_ref()?.labels)),
        );
        stats.evidence = Some(Evidence::from_attempts(cohort));
        stats
    }

    pub(super) fn report(&self, now: u64) -> RoutingReport {
        let mut providers = BTreeMap::<_, Rollup>::new();
        let mut rankings = Vec::new();
        let mut models = BTreeMap::new();
        for a in self.attempts.iter().filter(|a| a.fresh(now)) {
            providers.entry(a.provider).or_default().add(a);
            if let Some(profile) = a
                .profile
                .as_ref()
                .filter(|p| !p.retired && a.outcome.success())
            {
                models
                    .entry((a.provider, profile.model))
                    .or_insert_with(Vec::new)
                    .push(profile.labels);
            }
            if let Some(decision) = &a.decision {
                rankings.push(decision.replay());
            }
        }
        RoutingReport {
            providers: providers
                .into_iter()
                .map(|(provider, rollup)| {
                    let mut stats = rollup.finish();
                    stats.quality = QualityScore::from_labels(
                        models
                            .iter()
                            .filter(|((id, _), _)| *id == provider)
                            .flat_map(|(_, labels)| labels.iter().copied()),
                    );
                    ProviderReport { provider, stats }
                })
                .collect(),
            models: models
                .into_iter()
                .map(|((provider, model), labels)| ModelQuality {
                    provider,
                    model,
                    quality: QualityScore::from_labels(labels),
                })
                .collect(),
            rankings,
        }
    }
}

impl Attempt {
    pub(super) fn reset_order(&mut self) {
        if let Some(p) = &mut self.profile {
            p.order = 0;
        }
    }
    pub(super) fn completion(&self) -> Option<u64> {
        self.profile
            .as_ref()?
            .sequence
            .as_ref()
            .map(|s| s.completed)
    }

    pub(super) fn last_event(&self) -> u64 {
        self.profile
            .as_ref()
            .and_then(|p| p.sequence.as_ref())
            .map_or(0, |s| s.labeled.unwrap_or(s.completed))
    }

    pub(super) fn deidentify(
        &mut self,
        ids: &mut profile::capture::Aliases,
        epoch: u64,
        base: u64,
    ) {
        self.at -= epoch;
        ids.provider(&mut self.provider);
        if let Some(p) = &mut self.profile {
            ids.model(&mut p.model);
            ids.revision(&mut p.revision);
            if let Some(id) = &mut p.session {
                ids.session(id);
            }
            p.external_peer = None;
            p.proposal = None;
            if let Some(s) = &mut p.sequence {
                s.admitted_after = s.admitted_after.saturating_sub(base);
                s.completed -= base;
                s.labeled = s.labeled.map(|n| n - base);
            }
            p.order = 0;
        }
        if let Some(d) = &mut self.decision {
            for c in &mut d.candidates {
                ids.provider(&mut c.provider);
                if let Some(r) = &mut c.known_revision {
                    ids.revision(r);
                }
                if let Some(model) = &mut c.model {
                    ids.model(model)
                }
            }
        }
    }

    pub(super) fn valid(&self) -> bool {
        self.elapsed > 0
            && self.profile.as_ref().is_none_or(|p| {
                p.sequence.as_ref().is_none_or(|s| {
                    s.bucket <= 4
                        && s.admitted_after < s.completed
                        && s.labeled.is_none_or(|n| n > s.completed)
                        && s.labeled.is_some() == (p.labels != OutcomeLabels::default())
                })
            })
            && self
                .profile
                .as_ref()
                .is_none_or(|p| self.outcome.success() || p.labels == OutcomeLabels::default())
            && !matches!(self.class, ResourceClass::Exec | ResourceClass::Terminal)
            && self.decision.as_ref().is_none_or(|d| {
                d.candidates.get(d.selected).is_some_and(|c| {
                    c.eligible
                        && !c.waiting
                        && c.provider == self.provider
                        && c.model == self.profile.as_ref().map(|p| p.model)
                        && c.propensity.is_none_or(|p| {
                            self.profile
                                .as_ref()
                                .and_then(|v| v.sequence.as_ref())
                                .is_some_and(|s| s.bucket == p.bucket && s.streaming == p.streaming)
                        })
                        && d.candidates[1 - d.selected].propensity.is_some()
                            == c.propensity.is_some()
                }) && d.slo.min_quality_bps.is_none_or(|min| min <= 10_000)
                    && d.candidates.iter().all(|c| {
                        c.stats.reservations <= 64
                            && c.stats.quality.valid()
                            && c.propensity.is_some() == c.stats.evidence.is_some()
                            && c.propensity.is_none_or(|p| {
                                p.valid() && (c.known_revision.is_some() || p.offered == 0)
                            })
                            && c.stats
                                .evidence
                                .is_none_or(|e| e.valid() && e.samples == c.stats.quality.samples)
                    })
            })
    }

    pub(super) fn fresh(&self, now: u64) -> bool {
        now.checked_sub(self.at)
            .is_some_and(|age| age < MODEL_TTL_MS)
    }
}

#[derive(Debug, Serialize)]
pub struct ProviderReport {
    pub provider: [u8; 16],
    pub stats: ProviderStats,
}

#[derive(Debug, Serialize)]
pub struct ModelQuality {
    pub provider: [u8; 16],
    pub model: [u8; 32],
    pub quality: QualityScore,
}

#[derive(Default, Debug, Serialize)]
pub struct RoutingReport {
    pub models: Vec<ModelQuality>,
    pub providers: Vec<ProviderReport>,
    pub rankings: Vec<Ranking>,
}

impl ReservationLedger {
    pub fn clear_proposal_labels(&self) {
        let mut state = self.lock();
        let history = &mut state.resources.history;
        let mut changed = false;
        for a in history
            .models
            .attempts
            .iter_mut()
            .filter(|a| a.class == ResourceClass::Writer)
        {
            if let Some(p) = &mut a.profile {
                changed |= p.session.take().is_some();
                if p.proposal.take().is_some() {
                    p.labels = OutcomeLabels::default();
                    if let Some(s) = &mut p.sequence {
                        s.labeled = None;
                    }
                    changed = true;
                }
            }
            // A saved ranking may contain earlier proposal aggregates.
            changed |= a.decision.take().is_some();
        }
        if changed {
            history.models.bump_generation();
            if let Some(dirty) = &history.dirty {
                let _ = dirty.try_send(());
            }
        }
    }

    pub fn routing_report(&self) -> RoutingReport {
        self.model_history().report((self.model_time)())
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Candidate {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub propensity: Option<Propensity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub known_revision: Option<ModelRevision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<[u8; 32]>,
    pub provider: [u8; 16],
    pub cost: Option<u64>,
    pub duration: Option<u64>,
    pub waiting: bool,
    pub eligible: bool,
    pub in_flight: u32,
    pub stats: ProviderStats,
}

// Capture the information available at admission, never the eventual
// outcome as a feature. Replay compares policies on the same accessible set.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RouteDecision {
    pub candidates: [Candidate; 2],
    pub slo: DispatchSlo,
    pub selected: usize,
}

#[derive(Debug, Serialize)]
pub struct Ranking {
    pub providers: [[u8; 16]; 2],
    pub models: [Option<[u8; 32]>; 2],
    pub cost_usd_micros: [Option<u64>; 2],
    pub duration_ms: [Option<u64>; 2],
    pub in_flight: [u32; 2],
    pub prior_stats: [ProviderStats; 2],
    pub propensities: [Option<Propensity>; 2],
    pub decision_quality_bps: [Option<u32>; 2],
    pub selected: usize,
    pub baseline_order: Vec<usize>,
    pub scores: [Option<u64>; 2],
    pub order: Vec<usize>,
    pub fallback_allowed: bool,
}

fn scaled(value: Option<u64>, target: u64) -> u64 {
    value.map_or(5000, |v| {
        (u128::from(v) * 10_000 / (u128::from(v) + u128::from(target.max(1)))) as u64
    })
}

impl ProviderStats {
    /// Apply the same denominator rules to the mission's durable Run records.
    pub fn from_executions(
        slo: DispatchSlo,
        attempts: impl IntoIterator<Item = (CallOutcome, u64, Option<u64>)>,
    ) -> Self {
        let mut rollup = Rollup::default();
        for (outcome, elapsed, cost) in attempts.into_iter().take(64) {
            rollup.push(
                outcome,
                elapsed,
                cost,
                compliance(slo, outcome, elapsed, cost, None),
                false,
                false,
            );
        }
        rollup.finish()
    }

    pub fn avoid_fallback(self) -> bool {
        self.evidence
            .and_then(|e| e.validation_cap_bps)
            .is_some_and(|cap| cap < QualityScore::FALLBACK)
            || (self.quality.samples >= QualityScore::MIN_SAMPLES
                && !self.meets_quality(QualityScore::FALLBACK))
            || (self.completed >= 4 && self.failure_bps.is_some_and(|n| n >= 7500))
            || (self.slo_checked >= 4 && self.violation_bps.is_some_and(|n| n >= 7500))
            || (self.valid.saturating_add(self.invalid) >= 4
                && self.quality_bps.is_some_and(|n| n <= 2500))
    }

    pub fn penalty(
        self,
        slo: DispatchSlo,
        cost: Option<u64>,
        duration: Option<u64>,
        in_flight: u32,
    ) -> u64 {
        // Shrink empirical error rates towards zero for sparse observations.
        let risk = |bad: u32, total: u32| u64::from(bad) * 10_000 / (u64::from(total) + 4);
        let price = scaled(cost, slo.max_cost_usd_micros.unwrap_or(1000));
        // Keep the request-specific duration and aggregate throughput in
        // the score even after a provider has a measured latency tail.
        let rpm = u64::from(slo.min_calls_per_minute.unwrap_or(60).max(1));
        let target = 60_000 / rpm;
        let predicted = scaled(duration.or(self.latency_p95_ms), target);
        let tail = scaled(self.latency_p95_ms.or(duration), target);
        let capacity = self.service_calls_per_minute.map_or(predicted, |rate| {
            (u128::from(rpm) * 10_000 / (u128::from(rpm) + u128::from(rate))) as u64
        });
        let latency = (predicted + capacity + 2 * tail) / 4;
        let (price_weight, time_weight) = match slo.prefer {
            Preference::Cost => (4, 1),
            Preference::Throughput => (1, 4),
            _ => (2, 2),
        };
        self.quality_penalty()
            + price * price_weight
            + latency * time_weight
            + 5 * risk(self.failures, self.completed)
            + 3 * risk(self.invalid, self.valid.saturating_add(self.invalid))
            + 4 * risk(self.slo_missed, self.slo_checked)
            + u64::from(in_flight.min(16)) * 2000
    }
}

impl RouteDecision {
    fn scores(&self) -> [Option<u64>; 2] {
        self.candidates.map(|candidate| {
            candidate.eligible.then(|| {
                candidate.stats.penalty(
                    self.slo,
                    candidate.cost,
                    candidate.duration,
                    candidate.in_flight,
                )
            })
        })
    }

    fn rank_key(&self, i: usize, score: Option<u64>) -> (bool, Option<u64>, usize) {
        let score = if self.slo.prefer == Preference::Primary {
            None
        } else {
            score
        };
        (self.candidates[i].waiting, score, i)
    }

    // Called with the ledger locked. Avoid allocating a replay report here.
    pub(super) fn winner(&self) -> Option<usize> {
        let scores = self.scores();
        (0..2)
            .filter(|&i| scores[i].is_some())
            .min_by_key(|&i| self.rank_key(i, scores[i]))
    }

    fn replay(&self) -> Ranking {
        let scores = self.scores();
        let mut order: Vec<_> = (0..2).filter(|&i| scores[i].is_some()).collect();
        let mut baseline_order = order.clone();
        baseline_order.sort_by_key(|&i| {
            let c = self.candidates[i];
            let price = c.cost.unwrap_or(u64::MAX);
            let time = c.duration.unwrap_or(u64::MAX);
            let rank = match self.slo.prefer {
                Preference::Throughput => (time, price),
                Preference::Primary => (0, 0),
                _ => (price, time),
            };
            (c.waiting, rank, i)
        });
        order.sort_by_key(|&i| self.rank_key(i, scores[i]));
        let fallback_allowed = order
            .get(1)
            .is_some_and(|&i| !self.candidates[i].stats.avoid_fallback());
        Ranking {
            providers: self.candidates.map(|c| c.provider),
            models: self.candidates.map(|c| c.model),
            cost_usd_micros: self.candidates.map(|c| c.cost),
            duration_ms: self.candidates.map(|c| c.duration),
            in_flight: self.candidates.map(|c| c.in_flight),
            prior_stats: self.candidates.map(|c| c.stats),
            propensities: self.candidates.map(|c| c.propensity),
            decision_quality_bps: self.candidates.map(|c| c.stats.decision_quality()),
            selected: self.selected,
            baseline_order,
            scores,
            order,
            fallback_allowed,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn p95_failure_quality_and_slo_have_independent_denominators() {
        use CallOutcome::*;
        let slo = DispatchSlo {
            max_cost_usd_micros: Some(100),
            min_calls_per_minute: Some(4000),
            ..Default::default()
        };
        let mut attempts: Vec<_> = (1..=20).map(|ms| (Unrated, ms, Some(5))).collect();
        attempts[0] = (Valid, 1, None);
        attempts[1] = (Invalid, 2, Some(5));
        attempts[2] = (Failed, 3, None);
        attempts[3] = (Timeout, 4, None);
        attempts[4] = (Valid, 5, Some(101));
        attempts.extend([(NotSent, 2000, None), (Cancelled, 2000, None)]);
        let stats = ProviderStats::from_executions(slo, attempts);
        assert_eq!(
            (stats.reservations, stats.completed, stats.timeouts),
            (22, 20, 1)
        );
        assert_eq!(stats.latency_p95_ms, Some(19));
        assert_eq!(stats.service_calls_per_minute, Some(5714));
        assert_eq!(stats.failure_bps, Some(1500));
        assert_eq!(stats.quality_bps, Some(6666));
        assert_eq!(
            (stats.slo_checked, stats.slo_missed, stats.slo_unknown),
            (19, 9, 1)
        );
        assert_eq!(stats.violation_bps, Some(4736));
        assert!(!stats.avoid_fallback());
        assert_eq!(ProviderStats::default().quality_bps, None);
    }

    #[test]
    fn each_observed_risk_and_inflight_load_increases_balanced_penalty() {
        let slo = DispatchSlo {
            prefer: Preference::Balanced,
            ..Default::default()
        };
        let score = |s: ProviderStats| s.penalty(slo, Some(10), Some(10), 0);
        let base = ProviderStats::default();
        for stats in [
            ProviderStats {
                failures: 1,
                completed: 8,
                ..base
            },
            ProviderStats {
                invalid: 1,
                valid: 7,
                ..base
            },
            ProviderStats {
                slo_missed: 1,
                slo_checked: 8,
                ..base
            },
            ProviderStats {
                latency_p95_ms: Some(1000),
                ..base
            },
        ] {
            assert!(score(stats) > score(base));
        }
        let slow = ProviderStats {
            service_calls_per_minute: Some(5),
            latency_p95_ms: Some(1000),
            ..base
        };
        let fast = ProviderStats {
            service_calls_per_minute: Some(500),
            ..slow
        };
        assert!(score(slow) > score(fast));
        assert!(fast.penalty(slo, Some(10), Some(200), 0) > score(fast));
        assert!(base.penalty(slo, Some(10), Some(10), 1) > score(base));
        assert!(base.penalty(slo, Some(100), Some(10), 0) > score(base));
        for n in [3, 4] {
            let bad =
                ProviderStats::from_executions(slo, vec![(CallOutcome::Invalid, 10, None); n]);
            assert_eq!(bad.avoid_fallback(), n >= 4);
        }
    }
}
