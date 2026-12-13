//! Policy v3. These are historical inclusion frequencies conditional on a
//! published pair, not randomized assignment probabilities. Freeze them before
//! admission so a vote can never influence its own weight.
use super::*;

const MIN: u32 = QualityScore::MIN_SAMPLES;
const FLOOR_BPS: u32 = 1000;
pub const QUALITY_POLICY: &str = "snipw10_session_bootstrap95_v3";

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Propensity {
    pub bucket: u8,
    pub streaming: bool,
    pub offered: u32,
    pub exposed: u32,
    pub comparable: u32,
    pub selected: u32,
    pub exposure_bps: Option<u32>,
    pub selection_bps: Option<u32>,
    pub joint_bps: Option<u32>,
}

impl Propensity {
    fn finish(mut self) -> Self {
        self.exposure_bps = ratio(self.exposed, self.offered);
        self.selection_bps = ratio(self.selected, self.comparable);
        self.joint_bps = self
            .exposure_bps
            .zip(self.selection_bps)
            .map(|(e, s)| e * s / 10000);
        self
    }

    pub(super) fn valid(self) -> bool {
        self.bucket <= 4
            && self.offered <= 64
            && self.exposed <= self.offered
            && self.comparable <= self.exposed
            && self.selected <= self.comparable
            && self == self.finish()
    }

    fn support(self) -> Option<u32> {
        self.joint_bps.filter(|p| *p > 0 && self.comparable >= MIN)
    }
}

// A retry cannot erase an outage or add an independent observation.
fn session_availability(sessions: BTreeMap<[u8; 16], bool>) -> Option<Interval> {
    let mut m = Moments::default();
    for up in sessions.into_values() {
        m.add(u32::from(up) * 10000, 10000);
    }
    m.interval()
}

impl ModelHistory {
    /// One attested sampling unit per attempt, in journal completion order.
    pub fn study_window(&self, units: usize, duration_ms: u64) -> bool {
        self.attempts.len() == units
            && self.attempts.iter().all(|a| {
                a.completion().is_some() && a.at <= duration_ms && a.elapsed <= duration_ms
            })
    }

    /// Freeze all completions in a class window. Reject a potentially
    /// truncated window or missing identities instead of dropping bad rows.
    pub fn collection_window(
        &self,
        class: ResourceClass,
        start: u64,
        end: u64,
    ) -> Option<(Self, Vec<[u64; 2]>)> {
        if start >= end
            || !self.is_valid()
            || (self.attempts.len() == 512 && self.attempts.front()?.at >= start)
        {
            return None;
        }
        let mut slice = self.clone();
        slice.retain_window_costs(class, start, end);
        slice
            .attempts
            .retain(|a| a.class == class && (start..=end).contains(&a.at));
        if slice.attempts.is_empty() {
            return None;
        }
        slice.study_sessions(start, end)?;
        let ids = slice
            .attempts
            .iter()
            .map(|a| Some([a.at, a.completion()?]))
            .collect::<Option<Vec<_>>>()?;
        Some((slice, ids))
    }

    /// Reject the entire window on a foreign candidate or local response.
    /// Failed connections can contribute outages only for predeclared routes.
    pub fn external_window(&self, routes: &[ModelKey]) -> bool {
        let registered = |provider, model| {
            routes
                .iter()
                .any(|r| r.provider == provider && r.fingerprint == model)
        };
        // A transport failure may have no peer. Count it only if the same
        // deployment has an observed external response in this window.
        let observed: std::collections::BTreeSet<_> = self
            .attempts
            .iter()
            .filter_map(|a| {
                let p = a.profile.as_ref()?;
                (p.external_peer == Some(true)).then_some((a.provider, p.model))
            })
            .collect();
        !observed.is_empty()
            && self.attempts.iter().all(|a| {
                a.profile.as_ref().is_some_and(|p| {
                    registered(a.provider, p.model)
                        && match p.external_peer {
                            Some(remote) => remote,
                            None => {
                                observed.contains(&(a.provider, p.model))
                                    && matches!(
                                        a.outcome,
                                        CallOutcome::Timeout
                                            | CallOutcome::Failed
                                            | CallOutcome::Cancelled
                                            | CallOutcome::NotSent
                                    )
                            }
                        }
                }) && a.decision.as_ref().is_none_or(|d| {
                    d.candidates
                        .iter()
                        .all(|c| c.model.is_some_and(|m| registered(c.provider, m)))
                })
            })
    }

    /// Local collector only. Check absolute times before replacing identifiers
    /// and subtracting the capture epoch. Never publish these digests.
    pub fn study_sessions(&self, start: u64, end: u64) -> Option<Vec<[u8; 16]>> {
        self.attempts
            .iter()
            .map(|a| {
                if a.at > end || a.at.checked_sub(a.elapsed)? < start {
                    return None;
                }
                a.profile.as_ref()?.session
            })
            .collect()
    }

    /// Target is the zero-based index of an assigned attempt, not a global
    /// provider identifier. Include every assignment to its pre-call cohort
    /// in the coverage denominator. Never silently select only positive votes.
    pub fn study_sample(&self, target: usize) -> Option<StudySample> {
        let t = self.attempts.get(target)?;
        let choice = t.decision.as_ref()?;
        let key = choice.candidates.get(choice.selected)?;
        let revision = key.known_revision?;
        revision.provider?;
        revision.model?;
        let p = key.propensity?;
        let mut availability = BTreeMap::new();
        let mut assigned = 0;
        let mut verifiable = 0;
        let mut offered = 0;
        let mut eligible = 0;
        let mut acc = Accumulator::default();
        for a in &self.attempts {
            let Some(d) = &a.decision else { continue };
            let matches_target = |c: &Candidate| {
                a.class == t.class
                    && c.provider == key.provider
                    && c.model == key.model
                    && c.known_revision == Some(revision)
                    && c.propensity
                        .is_some_and(|q| q.bucket == p.bucket && q.streaming == p.streaming)
            };
            let Some(candidate) = d.candidates.iter().find(|c| matches_target(c)) else {
                continue;
            };
            offered += 1;
            eligible += u32::from(candidate.ready());
            let c = d.candidates.get(d.selected)?;
            let Some(q) = c.propensity else { continue };
            if !matches_target(c) {
                continue;
            }
            assigned += 1;
            let profile = a.profile.as_ref()?;
            if let Some(session) = profile.session {
                let up = availability.entry(session).or_insert(true);
                *up &= a.outcome.success();
            }
            if profile.retired || (a.outcome.success() && profile.revision != revision) {
                return None;
            }
            let score = match a.outcome {
                CallOutcome::Failed | CallOutcome::Timeout | CallOutcome::Invalid => Some(0),
                _ => profile.labels.vote(),
            };
            if let Some(v) = score {
                let supported = q.support().filter(|_| {
                    d.candidates.iter().all(Candidate::ready) && q.selected < q.comparable
                });
                if supported.is_some()
                    && (profile.labels.verified.is_some()
                        || matches!(
                            a.outcome,
                            CallOutcome::Failed | CallOutcome::Timeout | CallOutcome::Invalid
                        ))
                {
                    verifiable += 1;
                }
                acc.add_session(profile.session, v, supported, true);
            }
        }
        let groups = acc.clusters.groups();
        Some(StudySample {
            cohort: cohort::Cohort {
                class: t.class,
                bucket: p.bucket,
                streaming: p.streaming,
                provider: key.provider,
                model: key.model?,
                revision,
            },
            availability: session_availability(availability),
            assigned,
            verifiable,
            offered,
            eligible,
            evidence: acc.finish(),
            groups,
        })
    }

    pub fn has_session_tags(&self) -> bool {
        self.attempts
            .iter()
            .any(|a| a.profile.as_ref().is_some_and(|p| p.session.is_some()))
    }

    /// No tag may split one captured session or merge distinct sessions.
    pub fn session_partition_matches(&self, tags: &[[u8; 16]]) -> bool {
        let mut forward = BTreeMap::new();
        let mut reverse = BTreeMap::new();
        tags.len() == self.attempts.len()
            && self.attempts.iter().zip(tags).all(|(a, tag)| {
                let Some(local) = a.profile.as_ref().and_then(|p| p.session) else {
                    return false;
                };
                *forward.entry(local).or_insert(*tag) == *tag
                    && *reverse.entry(*tag).or_insert(local) == local
            })
    }

    pub(in crate::reservation) fn propensity(
        &self,
        key: ModelKey,
        class: ResourceClass,
        revision: Option<ModelRevision>,
        competitive: bool,
        now: u64,
    ) -> Propensity {
        let mut p = Propensity {
            bucket: key.bucket,
            streaming: key.streaming,
            ..Default::default()
        };
        if revision.is_none() {
            return p;
        }
        for a in self
            .attempts
            .iter()
            .rev()
            .filter(|a| a.class == class && a.fresh(now))
        {
            // A rollback to the same revision starts a new exposure window.
            if a.provider == key.provider
                && a.outcome.success()
                && a.profile.as_ref().is_some_and(|v| {
                    v.retired
                        && (v.model == key.fingerprint
                            || Some(v.revision.provider) != revision.map(|r| r.provider))
                })
            {
                break;
            }
            let Some(d) = &a.decision else { continue };
            let Some(i) = d.candidates.iter().position(|c| {
                c.provider == key.provider
                    && c.model == Some(key.fingerprint)
                    && c.known_revision == revision
                    && c.propensity
                        .is_some_and(|s| s.bucket == key.bucket && s.streaming == key.streaming)
            }) else {
                continue;
            };
            p.offered += 1;
            if d.candidates[i].ready() {
                p.exposed += 1;
                if d.candidates[1 - i].ready() == competitive {
                    p.comparable += 1;
                    p.selected += u32::from(d.selected == i);
                }
            }
            if p.offered == 64 {
                break;
            }
        }
        p.finish()
    }
}

impl Candidate {
    pub(in crate::reservation) fn ready(&self) -> bool {
        self.eligible && !self.waiting
    }
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Bootstrap {
    pub lower_bps: u32,
    pub upper_bps: u32,
    pub replicates: u32,
}

const REPLICATES: usize = 400;
const BOOT_MIN: u32 = 8;

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Interval {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bootstrap: Option<Bootstrap>,
    pub mean_bps: u32,
    pub lower_bps: u32,
    pub upper_bps: u32,
    pub effective_milli: u32,
}

impl Interval {
    pub fn conservative_bps(self) -> u32 {
        self.bootstrap
            .map_or(self.lower_bps, |b| b.lower_bps.min(self.lower_bps))
    }
}

#[derive(Default)]
struct Moments {
    points: Vec<(f64, f64)>,
    weight: f64,
    squared: f64,
    votes: f64,
}
impl Moments {
    fn add(&mut self, score: u32, probability: u32) {
        let probability = probability.max(FLOOR_BPS);
        let weight = 10000.0 / f64::from(probability);
        self.push(weight * f64::from(score), weight);
    }
    fn push(&mut self, votes: f64, weight: f64) {
        self.points.push((votes, weight));
        self.weight += weight;
        self.squared += weight * weight;
        self.votes += votes;
    }

    // Percentile bootstrap of (outcome, frozen probability) pairs. Sorting
    // makes the seed independent of ingestion order. Draws are uniform over
    // observations; applying IPW again during sampling would square the bias.
    fn bootstrap(&self) -> Option<Bootstrap> {
        if self.points.len() < BOOT_MIN as usize {
            return None;
        }
        let mut weighted = self.points.clone();
        weighted.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1)));
        let mut draws = [0u32; REPLICATES];
        if weighted.first()? == weighted.last()? {
            draws.fill((weighted[0].0 / weighted[0].1).round() as u32);
        } else {
            // SplitMix64 with a version-fixed stream, never used for keys.
            let mut state = 0x37db_ceca_6071_4457u64;
            for draw in &mut draws {
                let (mut sum, mut weights) = (0.0, 0.0);
                for _ in 0..weighted.len() {
                    state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
                    let mut x = state;
                    x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
                    x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
                    let i = ((u128::from(x ^ (x >> 31)) * weighted.len() as u128) >> 64) as usize;
                    sum += weighted[i].0;
                    weights += weighted[i].1;
                }
                *draw = (sum / weights).round() as u32;
            }
            draws.sort_unstable();
        }
        Some(Bootstrap {
            lower_bps: draws[REPLICATES / 40 - 1],
            upper_bps: draws[REPLICATES - REPLICATES / 40 - 1],
            replicates: REPLICATES as u32,
        })
    }

    // Kish effective sample size. Wilson is approximate for estimated
    // probabilities and fractional outcomes. Round the endpoints outwards.
    fn interval(&self) -> Option<Interval> {
        if self.weight == 0.0 {
            return None;
        }
        let n = self.weight * self.weight / self.squared;
        let p = (self.votes / self.weight / 10000.0).clamp(0.0, 1.0);
        let z = 1.96;
        let z2 = z * z;
        let center = (p * n + z2 / 2.0) / (n + z2);
        let margin = z * (n * p * (1.0 - p) + z2 / 4.0).sqrt() / (n + z2);
        Some(Interval {
            bootstrap: self.bootstrap(),
            mean_bps: (p * 10000.0).round() as u32,
            lower_bps: ((center - margin).max(0.0) * 10000.0).floor() as u32,
            upper_bps: ((center + margin).min(1.0) * 10000.0).ceil() as u32,
            effective_milli: (n * 1000.0 + 1e-8).floor() as u32,
        })
    }
}

#[derive(Default, Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Evidence {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cluster: Option<SessionEstimate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub validation_cap_bps: Option<u32>,
    pub samples: u32,
    pub unsupported: u32,
    pub clipped: u32,
    pub paired: u32,
    pub observed: Option<Interval>,
    pub ipw: Option<Interval>,
}

mod cluster;
pub use cluster::{Coverage, SessionEstimate, StudySample};

#[derive(Default)]
struct Accumulator {
    clusters: cluster::Clusters,
    raw: Moments,
    ipw: Moments,
    evidence: Evidence,
}
impl Accumulator {
    fn add_session(&mut self, id: Option<[u8; 16]>, score: u32, p: Option<u32>, paired: bool) {
        self.add(score, p, paired);
        if let Some(id) = id {
            self.clusters.add(id, score, p);
        }
    }
    fn add(&mut self, score: u32, propensity: Option<u32>, paired: bool) {
        self.raw.add(score, 10000);
        self.evidence.samples += 1;
        if let Some(p) = propensity {
            self.ipw.add(score, p);
            self.evidence.clipped += u32::from(p < FLOOR_BPS);
            self.evidence.paired += u32::from(paired);
        } else {
            self.evidence.unsupported += 1;
        }
    }

    fn finish(mut self) -> Evidence {
        self.evidence.cluster = self.clusters.estimate();
        self.evidence.observed = self.raw.interval();
        self.evidence.ipw = if self.raw.points == self.ipw.points {
            self.evidence.observed
        } else {
            self.ipw.interval()
        };
        self.evidence
    }
}

impl Evidence {
    /// A fixed binding has no route lottery. Do not infer propensity from the
    /// outcomes of verification tasks.
    pub fn fixed(labels: impl IntoIterator<Item = OutcomeLabels>) -> Self {
        let mut a = Accumulator::default();
        for v in labels.into_iter().take(64).filter_map(OutcomeLabels::vote) {
            a.add(v, Some(10000), false);
        }
        a.finish()
    }

    pub(super) fn from_attempts<'a>(rows: impl IntoIterator<Item = &'a Attempt>) -> Self {
        let mut acc = Accumulator::default();
        for a in rows {
            let Some(p) = &a.profile else { continue };
            let Some(vote) = p.labels.vote() else {
                continue;
            };
            let prob = match &a.decision {
                Some(d) => {
                    let c = d.candidates[d.selected];
                    c.propensity
                        .filter(|_| c.known_revision == Some(p.revision))
                        .and_then(Propensity::support)
                }
                None if a.failover => None,
                None => Some(10000),
            };
            acc.add_session(p.session, vote, prob, a.decision.is_some());
        }
        acc.finish()
    }

    pub fn uses_ipw(self) -> bool {
        self.paired >= MIN && self.ipw.is_some_and(|ci| ci.effective_milli >= MIN * 1000)
    }

    pub fn policy_bps(self) -> Option<u32> {
        if self.samples < MIN {
            return None;
        }
        let raw = self.observed?.conservative_bps();
        let lower = if self.uses_ipw() {
            self.ipw?.conservative_bps()
        } else {
            // Sparse overlap must not improve the observed lower bound.
            self.ipw.map_or(raw, |ci| raw.min(ci.conservative_bps()))
        };
        let lower = match self.cluster {
            None => lower,
            Some(c) => lower
                .min(
                    c.interval
                        .map_or(QualityScore::PRIOR, Interval::conservative_bps),
                )
                .min(if c.independent(self.samples) {
                    10000
                } else {
                    QualityScore::PRIOR
                }),
        };
        Some(self.validation_cap_bps.map_or(lower, |cap| cap.min(lower)))
    }

    pub(super) fn valid(self) -> bool {
        let valid = |ci: Option<Interval>, n: u32| match ci {
            None => n == 0,
            Some(i) => {
                i.lower_bps <= i.mean_bps
                    && i.mean_bps <= i.upper_bps
                    && i.upper_bps <= 10000
                    && i.bootstrap.is_none_or(|b| {
                        n >= BOOT_MIN
                            && b.lower_bps <= b.upper_bps
                            && b.upper_bps <= 10000
                            && b.replicates == REPLICATES as u32
                    })
                    && (1000..=n * 1000).contains(&i.effective_milli)
            }
        };
        self.validation_cap_bps.is_none_or(|cap| cap <= 10000)
            && self.samples <= 64
            && self.cluster.is_none_or(|c| {
                c.tagged <= self.samples
                    && c.sessions > 0
                    && c.sessions <= c.tagged
                    && c.supported <= c.sessions
                    && valid(c.interval, c.supported)
            })
            && self.unsupported <= self.samples
            && self.paired <= self.samples - self.unsupported
            && self.clipped <= self.paired
            && valid(self.observed, self.samples)
            && valid(self.ipw, self.samples - self.unsupported)
    }
}

impl ProviderStats {
    pub fn decision_quality(self) -> Option<u32> {
        let local = self
            .evidence
            .and_then(Evidence::policy_bps)
            .or(self.quality.score_bps);
        match self.evidence.and_then(|e| e.validation_cap_bps) {
            Some(0) => Some(0), // Unqualified signed study: explicit quality and fallback veto.
            Some(cap) => local.map(|v| v.min(cap)),
            None => local,
        }
    }

    pub(in crate::reservation) fn meets_quality(self, floor: u32) -> bool {
        if self.evidence.is_some_and(|e| {
            e.validation_cap_bps == Some(0) || e.cluster.is_some_and(|c| !c.independent(e.samples))
        }) {
            return false;
        }
        QualityScore {
            score_bps: self.decision_quality(),
            ..self.quality
        }
        .meets(floor)
    }

    pub(super) fn quality_penalty(self) -> u64 {
        QualityScore {
            score_bps: self.decision_quality(),
            ..self.quality
        }
        .penalty()
    }
}

// Intention to treat: retain the original choice even on cancellation, failure
// or a changed response revision. Subsequent failover is not a new assignment.
// Bounds on missing feedback are a sensitivity analysis, not confidence limits.
#[derive(Debug, Serialize)]
pub struct Assignment {
    pub key: cohort::Cohort,
    pub revision_known: bool,
    pub offered: u32,
    pub exposed: u32,
    pub assigned: u32,
    pub failures: u32,
    pub missing: u32,
    pub cancelled_or_unsent: u32,
    pub revision_changes: u32,
    pub evidence: Evidence,
    pub worst_bps: Option<u32>,
    pub best_bps: Option<u32>,
}

pub(super) fn assignments(rows: &[&Attempt]) -> Vec<Assignment> {
    let mut map = BTreeMap::new();
    for &a in rows {
        let Some(d) = &a.decision else { continue };
        for (i, c) in d.candidates.iter().enumerate() {
            let (Some(p), Some(model)) = (c.propensity, c.model) else {
                continue;
            };
            let key = cohort::Cohort {
                class: a.class,
                provider: c.provider,
                model,
                revision: c.known_revision.unwrap_or_default(),
                bucket: p.bucket,
                streaming: p.streaming,
            };
            let known = c.known_revision.is_some();
            let (row, acc, sum) = map.entry((key, known)).or_insert_with(|| {
                (
                    Assignment {
                        key,
                        revision_known: known,
                        offered: 0,
                        exposed: 0,
                        assigned: 0,
                        failures: 0,
                        missing: 0,
                        cancelled_or_unsent: 0,
                        revision_changes: 0,
                        evidence: Evidence::default(),
                        worst_bps: None,
                        best_bps: None,
                    },
                    Accumulator::default(),
                    0u32,
                )
            });
            row.offered += 1;
            row.exposed += u32::from(c.ready());
            if i != d.selected {
                continue;
            }
            row.assigned += 1;
            let vote = match a.outcome {
                CallOutcome::NotSent | CallOutcome::Cancelled => {
                    row.cancelled_or_unsent += 1;
                    None
                }
                CallOutcome::Timeout | CallOutcome::Invalid | CallOutcome::Failed => {
                    row.failures += 1;
                    Some(0)
                }
                _ => a.profile.as_ref().and_then(|v| {
                    row.revision_changes += u32::from(known && key.revision != v.revision);
                    v.labels.vote()
                }),
            };
            if let Some(v) = vote {
                acc.add_session(
                    a.profile.as_ref().and_then(|p| p.session),
                    v,
                    p.support(),
                    true,
                );
                *sum += v;
            } else {
                row.missing += 1;
            }
        }
    }
    map.into_values()
        .map(|(mut row, acc, sum)| {
            row.evidence = acc.finish();
            row.worst_bps = sum.checked_div(row.assigned);
            row.best_bps = (sum + row.missing * 10000).checked_div(row.assigned);
            row
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bootstrap_is_order_invariant_and_preserves_sparse_wilson() {
        let mut m = Moments::default();
        for i in 0..7 {
            m.add(if i < 3 { 0 } else { 10000 }, 9000);
        }
        let sparse = m.interval().unwrap();
        assert_eq!(sparse.bootstrap, None);
        assert_eq!(sparse.conservative_bps(), sparse.lower_bps);
        m.add(0, 1000);
        let ci = m.interval().unwrap();
        let b = ci.bootstrap.unwrap();
        assert!(b.lower_bps <= ci.mean_bps && ci.mean_bps <= b.upper_bps);
        m.points.reverse();
        assert_eq!(m.bootstrap(), Some(b));
        assert_eq!(ci.conservative_bps(), b.lower_bps.min(ci.lower_bps));
    }

    #[test]
    fn unequal_support_and_clipping_reduce_effective_size() {
        let mut a = Accumulator::default();
        for _ in 0..4 {
            a.add(10000, Some(10000), true);
            a.add(0, Some(100), true);
        }
        let e = a.finish();
        assert_eq!(e.clipped, 4);
        assert_eq!(e.observed.unwrap().mean_bps, 5000);
        let ci = e.ipw.unwrap();
        assert_eq!((ci.mean_bps, ci.effective_milli), (909, 4792));
        assert!(e.uses_ipw() && e.valid());
        assert_eq!(e.policy_bps(), Some(ci.conservative_bps()));
        assert_eq!(ci.bootstrap.unwrap().replicates, 400);
        assert!(ci.upper_bps > 909 && ci.lower_bps < 909);
        assert_eq!(Propensity::default().support(), None);
    }
    #[test]
    fn unsupported_and_sparse_evidence_do_not_inflate_the_lower_bound() {
        let mut a = Accumulator::default();
        for _ in 0..3 {
            a.add(10000, Some(10000), true);
        }
        a.add(0, None, true);
        let e = a.finish();
        assert!(!e.uses_ipw());
        assert_eq!(e.policy_bps(), Some(3006));
        assert_eq!(e.unsupported, 1);
        assert_eq!(Evidence::fixed([]).observed, None);
    }
}
