use super::*;

#[derive(Debug, Serialize)]
pub struct Selection {
    pub offered: u32,
    pub eligible: u32,
    pub exposure_bps: Option<u32>,
    pub selected_bps: Option<u32>,
    pub ipw_shift_bps: Option<i32>,
}
impl Selection {
    pub(super) fn from_sample(s: &StudySample) -> Self {
        let ratio = |a: u32, b: u32| (a * 10000).checked_div(b);
        Self {
            offered: s.offered,
            eligible: s.eligible,
            exposure_bps: ratio(s.eligible, s.offered),
            selected_bps: ratio(s.assigned, s.eligible),
            ipw_shift_bps: s
                .evidence
                .ipw
                .zip(s.evidence.observed)
                .map(|(i, o)| i.mean_bps as i32 - o.mean_bps as i32),
        }
    }
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    Sparse,
    Dependent,
    PoorCoverage,
    SelectionRisk,
    Supported,
}

#[derive(Debug, Serialize)]
pub struct Assessment {
    pub verdict: Verdict,
    pub exposure_drift_bps: Option<u32>,
    pub selection_drift_bps: Option<u32>,
    pub largest_ipw_shift_bps: Option<u32>,
}

impl Assessment {
    pub(super) fn evaluate(a: &Sample, b: &Sample, coverage: Option<&Coverage>) -> Self {
        let left = &a.selection;
        let right = &b.selection;
        let exposure_drift_bps = left
            .exposure_bps
            .zip(right.exposure_bps)
            .map(|(x, y)| x.abs_diff(y));
        let selection_drift_bps = left
            .selected_bps
            .zip(right.selected_bps)
            .map(|(x, y)| x.abs_diff(y));
        let largest_ipw_shift_bps = left
            .ipw_shift_bps
            .zip(right.ipw_shift_bps)
            .map(|(x, y)| x.unsigned_abs().max(y.unsigned_abs()));
        let overlap = |s: &Sample| {
            s.selection
                .selected_bps
                .is_some_and(|v| (1000..=9000).contains(&v))
                && s.selection.exposure_bps.is_some_and(|v| v >= 1000)
                && s.evidence.clipped * 5 <= s.evidence.paired
        };
        let verdict = if a.verifiable_bps.min(b.verifiable_bps) < 8000
            || !a.sufficient
            || !b.sufficient
            || coverage.is_none_or(|c| c.trials < 3)
        {
            Verdict::Sparse
        } else if coverage.is_some_and(|c| c.weak_blocks > 0) {
            Verdict::Dependent
        } else if !coverage.is_some_and(|c| c.passes) {
            Verdict::PoorCoverage
        } else if !overlap(a)
            || !overlap(b)
            || selection_drift_bps.is_none_or(|v| v > 2000)
            || exposure_drift_bps.is_none_or(|v| v > 2000)
            || largest_ipw_shift_bps.is_none_or(|v| v > 1000)
        {
            Verdict::SelectionRisk
        } else {
            Verdict::Supported
        };
        Self {
            verdict,
            exposure_drift_bps,
            selection_drift_bps,
            largest_ipw_shift_bps,
        }
    }

    // Only called after both source attestations, time and provenance checks.
    pub(super) fn bound(&self, a: Evidence, b: Evidence) -> u32 {
        if self.verdict != Verdict::Supported {
            return 0;
        }
        a.policy_bps()
            .zip(b.policy_bps())
            .map(|(x, y)| {
                x.min(y)
                    .saturating_sub(self.largest_ipw_shift_bps.unwrap_or(10000))
            })
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use term_core::reservation::{Cohort, OutcomeLabels};

    fn synthetic_sample() -> Sample {
        let evidence = Evidence::fixed(
            [OutcomeLabels {
                verified: Some(true),
                ..Default::default()
            }; 16],
        );
        Sample {
            availability: None,
            cohort: Cohort {
                provider: [0; 16],
                model: [0; 32],
                revision: ModelRevision::default(),
                class: ResourceClass::Writer,
                bucket: 0,
                streaming: false,
            },
            origin: None,
            signer_sha256: [0; 32],
            distinct_sessions: Some(32),
            sha256: [0; 32],
            units: 64,
            assigned: 32,
            verifiable: 32,
            verifiable_bps: 10000,
            selection: Selection {
                offered: 64,
                eligible: 64,
                exposure_bps: Some(10000),
                selected_bps: Some(5000),
                ipw_shift_bps: Some(-520),
            },
            evidence: Evidence {
                paired: 16,
                ..evidence
            },
            sufficient: true,
            class: ResourceClass::Writer,
            bucket: 0,
            streaming: false,
        }
    }

    #[test]
    fn diagnostic_shifts_only_tighten_the_lower_bound() {
        let a = synthetic_sample();
        let mut b = synthetic_sample();
        let mut c = Coverage {
            block_sessions: 8,
            weak_blocks: 0,
            trials: 3,
            hits: 3,
            coverage_bps: Some(10000),
            passes: true,
        };
        let assess = |b: &Sample, c: &Coverage| Assessment::evaluate(&a, b, Some(c));
        let clean = assess(&b, &c);
        assert_eq!(clean.verdict, Verdict::Supported);
        assert_eq!(
            clean.bound(a.evidence, b.evidence),
            a.evidence.policy_bps().unwrap() - 520
        );
        b.selection.selected_bps = Some(7100);
        let biased = assess(&b, &c);
        assert_eq!(biased.verdict, Verdict::SelectionRisk);
        assert_eq!(biased.bound(a.evidence, b.evidence), 0);
        b.selection.selected_bps = Some(5000);
        b.selection.ipw_shift_bps = Some(1001);
        assert_eq!(assess(&b, &c).verdict, Verdict::SelectionRisk);
        b.selection.ipw_shift_bps = Some(0);
        c.weak_blocks = 1;
        assert_eq!(assess(&b, &c).verdict, Verdict::Dependent);
        assert_eq!(assess(&b, &c).bound(a.evidence, b.evidence), 0);
        c.weak_blocks = 0;
        c.hits = 2;
        c.coverage_bps = Some(6666);
        c.passes = false;
        assert_eq!(assess(&b, &c).verdict, Verdict::PoorCoverage);
        c.trials = 2;
        assert_eq!(assess(&b, &c).verdict, Verdict::Sparse);
        assert_eq!(assess(&b, &c).bound(a.evidence, b.evidence), 0);
    }
}
