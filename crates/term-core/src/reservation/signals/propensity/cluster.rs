//! Resample the whole session's IPW numerator and denominator together.
//! No resampling of individual calls inside the chosen session.
use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionEstimate {
    pub tagged: u32,
    pub sessions: u32,
    pub supported: u32,
    pub interval: Option<Interval>,
}

impl SessionEstimate {
    pub fn independent(self, samples: u32) -> bool {
        self.tagged == samples
            && self
                .interval
                .is_some_and(|i| i.effective_milli >= MIN * 1000)
    }
}

#[derive(Default)]
pub(super) struct Clusters {
    index: BTreeMap<[u8; 16], usize>,
    totals: Vec<(f64, f64)>,
    tagged: u32,
}

fn summarize(groups: &[(f64, f64)]) -> Option<Interval> {
    let mut m = Moments::default();
    for &(sum, w) in groups {
        m.push(sum, w);
    }
    m.interval()
}

impl Clusters {
    pub(super) fn add(&mut self, id: [u8; 16], score: u32, prob: Option<u32>) {
        self.tagged += 1;
        let i = *self.index.entry(id).or_insert_with(|| {
            self.totals.push((0.0, 0.0));
            self.totals.len() - 1
        });
        if let Some(p) = prob {
            let w = 10000.0 / f64::from(p.max(FLOOR_BPS));
            self.totals[i].0 += w * f64::from(score);
            self.totals[i].1 += w;
        }
    }

    pub(super) fn groups(&self) -> Vec<(f64, f64)> {
        self.totals.iter().copied().filter(|v| v.1 > 0.0).collect()
    }

    pub(super) fn estimate(&self) -> Option<SessionEstimate> {
        if self.tagged == 0 {
            return None;
        }
        let groups = self.groups();
        Some(SessionEstimate {
            tagged: self.tagged,
            sessions: self.totals.len() as u32,
            supported: groups.len() as u32,
            interval: summarize(&groups),
        })
    }
}

pub struct StudySample {
    pub cohort: cohort::Cohort,
    pub offered: u32,
    pub eligible: u32,
    pub availability: Option<Interval>,
    pub assigned: u32,
    pub verifiable: u32,
    pub evidence: Evidence,
    pub(super) groups: Vec<(f64, f64)>,
}

/// Agreement with independent holdout means. Not a claim that the
/// unknown population mean falls in the interval with this probability.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Coverage {
    pub block_sessions: usize,
    pub weak_blocks: u32,
    pub trials: u32,
    pub hits: u32,
    pub coverage_bps: Option<u32>,
    pub passes: bool,
}
impl StudySample {
    pub fn coverage(&self, holdout: &Self) -> Coverage {
        let block_sessions = BOOT_MIN as usize;
        let mut trials = 0;
        let mut hits = 0;
        let mut weak_blocks = 0;
        // A bootstrap interval over eight tags dominated by one session
        // cannot validate coverage. Require Kish ESS >= half on each side.
        let independent = |block: &[(f64, f64)]| {
            let (w, w2) = block
                .iter()
                .fold((0.0, 0.0), |(w, w2), &(_, v)| (w + v, w2 + v * v));
            w > 0.0 && 2.0 * w * w >= block.len() as f64 * w2
        };
        // Disjoint blocks in first-observation order, never rolling windows.
        for (a, b) in self
            .groups
            .chunks_exact(block_sessions)
            .zip(holdout.groups.chunks_exact(block_sessions))
        {
            if !independent(a) || !independent(b) {
                weak_blocks += 1;
                continue;
            }
            let Some(ci) = summarize(a).and_then(|i| i.bootstrap) else {
                continue;
            };
            let (s, w) = b.iter().fold((0.0, 0.0), |(s, w), &(x, y)| (s + x, w + y));
            let mean = (s / w).round() as u32;
            trials += 1;
            hits += u32::from((ci.lower_bps..=ci.upper_bps).contains(&mean));
        }
        let coverage_bps = ratio(hits, trials);
        Coverage {
            block_sessions,
            weak_blocks,
            trials,
            hits,
            coverage_bps,
            passes: weak_blocks == 0 && trials >= 3 && coverage_bps.is_some_and(|v| v >= 8000),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn repeated_calls_preserve_cluster_weight_and_do_not_multiply_support() {
        let mut c = Clusters::default();
        for _ in 0..12 {
            c.add([7; 16], 10000, Some(10000));
        }
        c.add([8; 16], 0, Some(5000));
        let e = c.estimate().unwrap();
        assert_eq!((e.tagged, e.sessions, e.supported), (13, 2, 2));
        assert_eq!(e.interval.unwrap().mean_bps, 8571);
        assert!(!e.independent(13));
        assert_eq!(e.interval.unwrap().bootstrap, None);
    }
    #[test]
    fn coverage_uses_complete_nonoverlapping_blocks() {
        let sample = |n, score| StudySample {
            cohort: cohort::Cohort {
                class: ResourceClass::Writer,
                bucket: 0,
                streaming: false,
                model: [0; 32],
                provider: [0; 16],
                revision: ModelRevision::default(),
            },
            offered: n,
            eligible: n,
            availability: None,
            assigned: n,
            verifiable: n,
            evidence: Evidence::default(),
            groups: vec![(score, 1.0); n as usize],
        };
        let baseline = sample(31, 9000.0);
        let short = baseline.coverage(&sample(23, 9000.0));
        assert_eq!((short.trials, short.hits, short.passes), (2, 2, false));
        assert!(baseline.coverage(&sample(24, 9000.0)).passes);
        let mut dominated = sample(32, 9000.0);
        dominated.groups[0] = (900000.0, 100.0);
        let weak = sample(32, 9000.0).coverage(&dominated);
        assert_eq!((weak.hits, weak.trials, weak.weak_blocks), (3, 3, 1));
        assert!(!weak.passes);
        assert!(!dominated.coverage(&sample(32, 9000.0)).passes);
        let shifted = baseline.coverage(&sample(24, 2000.0));
        assert_eq!(shifted.coverage_bps, Some(0));
        assert!(!shifted.passes);
    }
}
