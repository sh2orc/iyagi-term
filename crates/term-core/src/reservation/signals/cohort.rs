//! Offline, versioned evaluation. The split and label availability use
//! serialized ledger order, not wall-clock comparisons or the replay date.
use super::*;

pub const ANALYSIS_VERSION: u32 = 4;
const MIN_TRAIN: usize = 8;

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Cohort {
    pub provider: [u8; 16],
    pub model: [u8; 32],
    pub revision: ModelRevision,
    pub class: ResourceClass,
    pub bucket: u8,
    pub streaming: bool,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
pub struct Thresholds {
    pub min_samples: u32,
    pub prior_bps: u32,
    pub fallback_bps: u32,
}

impl Default for Thresholds {
    fn default() -> Self {
        Self {
            min_samples: QualityScore::MIN_SAMPLES,
            prior_bps: QualityScore::PRIOR,
            fallback_bps: QualityScore::FALLBACK,
        }
    }
}

#[derive(Debug, Serialize, Default)]
pub struct Metrics {
    pub stats: ProviderStats,
    pub raw_quality_bps: Option<u32>,
    pub label_coverage_bps: Option<u32>,
    pub observed_span_ms: Option<u64>,
    pub milli_calls_per_second: Option<u64>,
}

fn metrics(rows: &[&Attempt]) -> Metrics {
    let mut rollup = Rollup::default();
    let mut start = i128::MAX;
    let mut end = i128::MIN;
    let mut labels = Vec::new();
    for a in rows {
        rollup.add(a);
        if !matches!(a.outcome, CallOutcome::NotSent | CallOutcome::Cancelled) {
            start = start.min(i128::from(a.at) - i128::from(a.elapsed));
            end = end.max(i128::from(a.at));
            if let Some(p) = &a.profile {
                labels.push(p.labels);
            }
        }
    }
    let mut stats = rollup.finish();
    stats.quality = QualityScore::from_labels(labels.iter().copied());
    let raw_quality_bps = labels
        .into_iter()
        .filter_map(OutcomeLabels::vote)
        .sum::<u32>()
        .checked_div(stats.quality.samples);
    let span = (end > start).then(|| u64::try_from(end - start).unwrap_or(u64::MAX));
    Metrics {
        stats,
        raw_quality_bps,
        label_coverage_bps: ratio(stats.quality.samples, stats.completed),
        observed_span_ms: span,
        milli_calls_per_second: span.map(|ms| u64::from(stats.completed) * 1_000_000 / ms),
    }
}

#[derive(Debug, Serialize)]
pub struct Calibration {
    pub evidence: Evidence,
    pub decision_quality_bps: Option<u32>,
    pub key: Cohort,
    pub observed: Metrics,
    pub train_labels: usize,
    pub holdout_labels: usize,
    pub delayed_labels: usize,
    pub fitted: bool,
    pub thresholds: Thresholds,
    pub baseline_bps: u32,
    pub calibrated_bps: u32,
    pub baseline_holdout_mae_bps: Option<u32>,
    pub calibrated_holdout_mae_bps: Option<u32>,
}

#[derive(Clone, Copy)]
struct Sample {
    admitted_after: u64,
    available: u64,
    score: u32,
}

impl Thresholds {
    fn predict(self, n: u32, sum: u32) -> u32 {
        let q = (sum + self.prior_bps * self.min_samples) / (n + self.min_samples);
        if n < self.min_samples {
            q.min(self.prior_bps)
        } else {
            q
        }
    }
    fn avoid(self, n: u32, score: u32) -> bool {
        n >= self.min_samples && score < self.fallback_bps
    }
}

// Walk forward within the training partition. Unknown or delayed feedback
// is never counted as a negative. Ties retain the existing policy.
fn fit(train: &[Sample]) -> (Thresholds, bool) {
    let default = Thresholds::default();
    if train.len() < MIN_TRAIN {
        return (default, false);
    }
    let points: Vec<_> = train
        .iter()
        .filter_map(|target| {
            let (n, sum) = train
                .iter()
                .filter(|other| other.available <= target.admitted_after)
                .fold((0, 0), |(n, sum), v| (n + 1, sum + v.score));
            (n >= QualityScore::MIN_SAMPLES).then_some((n, sum, target.score))
        })
        .collect();
    if points.len() < 4 {
        return (default, false);
    }
    let loss = |t: Thresholds| -> u64 {
        points
            .iter()
            .map(|&(n, sum, actual)| {
                let forecast = t.predict(n, sum);
                let blocked = t.avoid(n, forecast);
                let mistake = match (blocked, actual < 5000) {
                    (true, false) => 1000,
                    (false, true) => 2000,
                    _ => 0,
                };
                u64::from(forecast.abs_diff(actual)) + mistake
            })
            .sum()
    };
    let mut best = default;
    let mut error = loss(best);
    for min_samples in [4, 6, 8] {
        for prior_bps in [4000, 3000, 5000] {
            for fallback_bps in [3500, 3000, 4500] {
                let trial = Thresholds {
                    min_samples,
                    prior_bps,
                    fallback_bps,
                };
                let value = loss(trial);
                if value < error {
                    best = trial;
                    error = value;
                }
            }
        }
    }
    (best, true)
}

fn calibrate(key: Cohort, rows: &[&Attempt], cut: u64) -> Calibration {
    let mut train = vec![];
    let mut test = vec![];
    let mut delayed_labels = 0;
    for a in rows {
        let Some(p) = &a.profile else { continue };
        let Some(s) = &p.sequence else { continue };
        let (Some(available), Some(score)) = (s.labeled, p.labels.vote()) else {
            continue;
        };
        if available <= cut {
            train.push(Sample {
                admitted_after: s.admitted_after,
                available,
                score,
            });
        } else if s.admitted_after >= cut {
            test.push(score);
        } else {
            delayed_labels += 1;
        }
    }
    let (thresholds, fitted) = fit(&train);
    let n = train.len() as u32;
    let sum = train.iter().map(|v| v.score).sum();
    let baseline_bps = Thresholds::default().predict(n, sum);
    let calibrated_bps = thresholds.predict(n, sum);
    let mae = |pred: u32| {
        test.iter()
            .map(|v| pred.abs_diff(*v))
            .sum::<u32>()
            .checked_div(test.len() as u32)
    };
    let evidence = Evidence::from_attempts(rows.iter().copied());
    Calibration {
        evidence,
        decision_quality_bps: evidence.policy_bps().or_else(|| {
            QualityScore::from_labels(rows.iter().filter_map(|a| Some(a.profile.as_ref()?.labels)))
                .score_bps
        }),
        key,
        observed: metrics(rows),
        train_labels: train.len(),
        holdout_labels: test.len(),
        delayed_labels,
        fitted,
        thresholds,
        baseline_bps,
        calibrated_bps,
        baseline_holdout_mae_bps: mae(baseline_bps),
        calibrated_holdout_mae_bps: mae(calibrated_bps),
    }
}

#[derive(Debug, Default, Serialize)]
pub struct Exposure {
    pub offered: u32,
    pub eligible: u32,
    pub selected: u32,
    // Counts in pairs where both options passed the gates and neither
    // was waiting for capacity. A provider may own both candidate slots.
    pub competitive_slots: u32,
    pub competitive_wins: u32,
    pub eligible_share_bps: Option<u32>,
    pub selected_share_bps: Option<u32>,
    pub selection_gap_bps: Option<i32>,
    pub observed: Metrics,
}

#[derive(Default)]
struct Counts<'a> {
    exposure: Exposure,
    rows: Vec<&'a Attempt>,
}

#[derive(Debug, Serialize)]
pub struct Distribution {
    pub provider: [u8; 16],
    pub model: Option<[u8; 32]>,
    pub counts: Exposure,
}

type Route = ([u8; 16], Option<[u8; 32]>);
fn distribution(map: BTreeMap<Route, Counts<'_>>) -> Vec<Distribution> {
    let eligible = map.values().map(|v| v.exposure.eligible).sum();
    let selected = map.values().map(|v| v.exposure.selected).sum();
    map.into_iter()
        .map(|((provider, model), mut v)| {
            let c = &mut v.exposure;
            c.eligible_share_bps = ratio(c.eligible, eligible);
            c.selected_share_bps = ratio(c.selected, selected);
            c.selection_gap_bps = c
                .selected_share_bps
                .zip(c.eligible_share_bps)
                .map(|(s, e)| s as i32 - e as i32);
            c.observed = metrics(&v.rows);
            Distribution {
                provider,
                model,
                counts: v.exposure,
            }
        })
        .collect()
}

#[derive(Debug, Serialize)]
pub struct Shadow {
    pub completion: u64,
    pub providers: [[u8; 16]; 2],
    pub models: [Option<[u8; 32]>; 2],
    pub known_revisions: [Option<ModelRevision>; 2],
    pub recorded_scores: [Option<u64>; 2],
    pub recorded: usize,
    pub proposed: usize,
    pub scores: [Option<u64>; 2],
    pub adjusted: [bool; 2],
    pub fallback_allowed: bool,
}

#[derive(Debug, Serialize)]
pub struct Analysis {
    pub itt: Vec<propensity::Assignment>,
    pub quality_policy: &'static str,
    pub version: u32,
    pub training_cutoff: Option<u64>,
    pub legacy_attempts: usize,
    pub observed: Metrics,
    pub providers: Vec<Distribution>,
    pub models: Vec<Distribution>,
    pub cohorts: Vec<Calibration>,
    pub paired_decisions: u32,
    pub both_eligible: u32,
    pub both_ready: u32,
    pub shadow: Vec<Shadow>,
    pub recorded_holdout: Metrics,
    pub matched: Metrics,
    pub unobserved_alternatives: u32,
}

impl Default for Analysis {
    fn default() -> Self {
        analyze(&ModelHistory::default())
    }
}

fn shadow(a: &Attempt, cut: u64, fits: &BTreeMap<Cohort, Calibration>) -> Option<Shadow> {
    let d = a.decision.as_ref()?;
    let s = a.profile.as_ref()?.sequence.as_ref()?;
    if s.admitted_after < cut {
        return None;
    }
    let recorded_scores = d.scores();
    let mut scores = recorded_scores;
    let mut adjusted = [false; 2];
    let mut allowed = d.candidates.map(|c| !c.stats.avoid_fallback());
    for (i, c) in d.candidates.iter().enumerate() {
        let (Some(score), Some(model), Some(revision)) = (scores[i], c.model, c.known_revision)
        else {
            continue;
        };
        let key = Cohort {
            provider: c.provider,
            model,
            revision,
            class: a.class,
            bucket: c.propensity.map_or(s.bucket, |p| p.bucket),
            streaming: c.propensity.map_or(s.streaming, |p| p.streaming),
        };
        let Some(fit) = fits.get(&key).filter(|fit| fit.fitted) else {
            continue;
        };
        // Keep the live confidence guard even when the training partition
        // suggests a more optimistic calibration.
        let conservative = c
            .stats
            .evidence
            .and_then(Evidence::policy_bps)
            .map_or(fit.calibrated_bps, |limit| limit.min(fit.calibrated_bps));
        scores[i] = Some(
            score.saturating_sub(c.stats.quality_penalty()) + 4 * u64::from(10_000 - conservative),
        );
        adjusted[i] = true;
        allowed[i] &= !fit.thresholds.avoid(fit.train_labels as u32, conservative);
    }
    let proposed = (0..2)
        .filter(|&i| scores[i].is_some())
        .min_by_key(|&i| d.rank_key(i, scores[i]))?;
    let other = 1 - proposed;
    Some(Shadow {
        completion: s.completed,
        providers: d.candidates.map(|c| c.provider),
        models: d.candidates.map(|c| c.model),
        known_revisions: d.candidates.map(|c| c.known_revision),
        recorded_scores,
        recorded: d.selected,
        proposed,
        scores,
        adjusted,
        fallback_allowed: scores[other].is_some() && allowed[other],
    })
}

pub(in crate::reservation) fn analyze(history: &ModelHistory) -> Analysis {
    let rows: Vec<_> = history.attempts.iter().collect();
    let completions: Vec<_> = rows.iter().filter_map(|a| a.completion()).collect();
    let cutoff = (completions.len() * 2 / 3)
        .checked_sub(1)
        .map(|i| completions[i]);
    let mut models = BTreeMap::<Route, Counts>::new();
    let mut providers = BTreeMap::<Route, Counts>::new();
    let mut groups = BTreeMap::<Cohort, Vec<&Attempt>>::new();
    let mut paired_decisions = 0;
    let mut both_eligible = 0;
    let mut both_ready = 0;
    for &a in &rows {
        let model = a.profile.as_ref().map(|p| p.model);
        providers
            .entry((a.provider, None))
            .or_default()
            .rows
            .push(a);
        models.entry((a.provider, model)).or_default().rows.push(a);
        if let Some(p) = &a.profile {
            if let Some(s) = &p.sequence {
                groups
                    .entry(Cohort {
                        provider: a.provider,
                        model: p.model,
                        revision: p.revision,
                        class: a.class,
                        bucket: s.bucket,
                        streaming: s.streaming,
                    })
                    .or_default()
                    .push(a);
            }
        }
        if let Some(d) = &a.decision {
            paired_decisions += 1;
            both_eligible += u32::from(d.candidates.iter().all(|c| c.eligible));
            let competitive = d.candidates.iter().all(|c| c.eligible && !c.waiting);
            both_ready += u32::from(competitive);
            for (i, c) in d.candidates.iter().enumerate() {
                for counts in [
                    providers.entry((c.provider, None)).or_default(),
                    models.entry((c.provider, c.model)).or_default(),
                ] {
                    counts.exposure.offered += 1;
                    counts.exposure.eligible += u32::from(c.eligible);
                    counts.exposure.selected += u32::from(i == d.selected);
                    if competitive {
                        counts.exposure.competitive_slots += 1;
                        counts.exposure.competitive_wins += u32::from(i == d.selected);
                    }
                }
            }
        }
    }
    let cut = cutoff.unwrap_or_default();
    let fits: BTreeMap<_, _> = groups
        .into_iter()
        .map(|(key, group)| (key, calibrate(key, &group, cut)))
        .collect();
    let mut recorded = vec![];
    let mut matched = vec![];
    let mut unobserved_alternatives = 0;
    let mut shadow_rows = vec![];
    for &a in &rows {
        if let Some(choice) = shadow(a, cut, &fits) {
            recorded.push(a);
            if choice.proposed == choice.recorded {
                matched.push(a);
            } else {
                unobserved_alternatives += 1;
            }
            shadow_rows.push(choice);
        }
    }
    Analysis {
        version: ANALYSIS_VERSION,
        quality_policy: QUALITY_POLICY,
        itt: propensity::assignments(&rows),
        training_cutoff: cutoff,
        legacy_attempts: rows.len() - completions.len(),
        observed: metrics(&rows),
        providers: distribution(providers),
        models: distribution(models),
        cohorts: fits.into_values().collect(),
        paired_decisions,
        both_eligible,
        both_ready,
        recorded_holdout: metrics(&recorded),
        shadow: shadow_rows,
        matched: metrics(&matched),
        unobserved_alternatives,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sparse_and_concurrent_training_cannot_fit_future_labels() {
        let mut train: Vec<_> = (0..12)
            .map(|i| Sample {
                admitted_after: i,
                available: i + 1,
                score: 10_000,
            })
            .collect();
        assert_eq!(fit(&train[..7]), (Thresholds::default(), false));
        let (params, fitted) = fit(&train);
        assert!(fitted);
        assert_eq!(params.prior_bps, 5000);
        for s in &mut train {
            s.available = 14;
        }
        assert_eq!(fit(&train), (Thresholds::default(), false));
    }

    #[test]
    fn changed_choice_has_no_counterfactual_cost_or_quality() {
        let mut history = ModelHistory::default();
        // An inexpensive route looks good in aggregate, but consistently
        // fails verification for this particular input bucket.
        let candidate = |id| Candidate {
            propensity: None,
            known_revision: Some(ModelRevision::default()),
            model: Some([id; 32]),
            provider: [id; 16],
            cost: Some(u64::from(id) * 10),
            duration: Some(1),
            waiting: false,
            eligible: true,
            in_flight: 0,
            stats: ProviderStats::default(),
        };
        for i in 0..15 {
            let mut decision = RouteDecision {
                candidates: [candidate(1), candidate(2)],
                slo: DispatchSlo {
                    prefer: Preference::Balanced,
                    ..Default::default()
                },
                selected: 0,
            };
            decision.candidates[1].waiting = i == 14;
            assert_eq!(decision.winner(), Some(0));
            history.attempts.push_back(Attempt {
                profile: Some(Profile {
                    external_peer: None,
                    session: None,
                    sequence: Some(Sequence {
                        bucket: 1,
                        streaming: false,
                        admitted_after: i * 2,
                        completed: i * 2 + 1,
                        labeled: Some(i * 2 + 2),
                    }),
                    model: [1; 32],
                    revision: ModelRevision::default(),
                    retired: false,
                    order: 0,
                    proposal: None,
                    labels: OutcomeLabels {
                        verified: Some(false),
                        ..Default::default()
                    },
                }),
                at: i * 10,
                provider: [1; 16],
                class: ResourceClass::Writer,
                outcome: CallOutcome::Valid,
                elapsed: 10,
                cost: Some(10),
                compliance: Compliance::None,
                measured: true,
                backup: false,
                failover: false,
                decision: Some(Box::new(decision)),
            });
        }
        let a = analyze(&history);
        assert_eq!(a.both_ready, 14);
        assert_eq!(a.unobserved_alternatives, 4);
        assert_eq!(a.recorded_holdout.stats.total_cost_usd_micros, 50);
        assert_eq!(a.matched.stats.total_cost_usd_micros, 10);
        assert_eq!(a.matched.stats.quality.samples, 1);
        assert!(a.shadow[..4]
            .iter()
            .all(|s| s.proposed == 1 && !s.fallback_allowed));
        assert_eq!(a.shadow[4].proposed, 0);
    }

    #[test]
    fn latency_span_counts_overlap_and_excludes_unsent_work() {
        let trace = |outcome, elapsed, at, cost| Attempt {
            profile: None,
            provider: [0; 16],
            class: ResourceClass::Writer,
            elapsed,
            at,
            cost,
            outcome,
            measured: false,
            compliance: Compliance::None,
            backup: false,
            failover: false,
            decision: None,
        };
        let m = metrics(&[
            &trace(CallOutcome::Valid, 100, 100, Some(17)),
            &trace(CallOutcome::Timeout, 80, 100, None),
            &trace(CallOutcome::NotSent, 900, 900, Some(3)),
        ]);
        assert_eq!(
            (m.observed_span_ms, m.milli_calls_per_second),
            (Some(100), Some(20_000))
        );
        assert_eq!(m.stats.latency_p95_ms, Some(100));
        assert_eq!(
            (m.stats.cost_samples, m.stats.total_cost_usd_micros),
            (1, 17)
        );
        assert_eq!(m.raw_quality_bps, None);
    }
}
