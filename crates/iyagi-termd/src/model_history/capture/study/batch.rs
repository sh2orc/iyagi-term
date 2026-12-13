//! Additional chronological pairs share one verified source, deployment and
//! trust snapshot. Tags are compared before discarding the blinded identities.
use super::*;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BatchPair {
    pub reference: PathBuf,
    pub holdout: PathBuf,
}

#[derive(Debug, Serialize)]
pub struct BatchReport {
    pub start_ms: u64,
    #[serde(skip)]
    pub(super) distinct: Distinct,
    pub pairs: u32,
    pub sessions: usize,
    pub assignments: u32,
    pub coverage_hits: u32,
    pub coverage_trials: u32,
    pub max_exposure_drift_bps: u32,
    pub max_selection_drift_bps: u32,
    pub verifiable_bps: u32,
    pub availability_lower_bps: Option<u32>,
    pub supported: bool,
    pub quality_bound_bps: Option<u32>,
    pub digest: [u8; 32],
    pub end_ms: u64,
}

#[derive(Default)]
pub(super) struct Distinct {
    exposure: Range,
    selection: Range,
    units: BTreeSet<[u8; 16]>,
    sessions: BTreeSet<[u8; 16]>,
    payloads: BTreeSet<[u8; 32]>,
    last_signed: u64,
}

impl std::fmt::Debug for Distinct {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Distinct")
            .field("sessions", &self.sessions.len())
            .finish_non_exhaustive()
    }
}

impl Distinct {
    pub(super) fn drift(&self) -> (u32, u32) {
        (self.exposure.drift(), self.selection.drift())
    }

    pub(super) fn merge(&mut self, batch: &BatchReport) -> io::Result<()> {
        let next = &batch.distinct;
        if self.last_signed > batch.start_ms
            || !self.units.is_disjoint(&next.units)
            || !self.sessions.is_disjoint(&next.sessions)
            || !self.payloads.is_disjoint(&next.payloads)
        {
            return Err(invalid());
        }
        self.exposure.merge(&next.exposure);
        self.selection.merge(&next.selection);
        self.sessions.extend(&next.sessions);
        self.units.extend(&next.units);
        self.payloads.extend(&next.payloads);
        self.last_signed = next.last_signed;
        Ok(())
    }

    fn add(&mut self, m: &Manifest) -> io::Result<()> {
        let origin = m.origin.as_ref().ok_or_else(invalid)?;
        let sessions: BTreeSet<_> = origin.sessions.iter().copied().collect();
        if self.last_signed > m.start_ms
            || !self.sessions.is_disjoint(&sessions)
            || !self.payloads.insert(m.payload_sha256)
            || m.units.iter().any(|id| !self.units.insert(*id))
        {
            return Err(invalid());
        }
        self.sessions.extend(sessions);
        self.last_signed = origin.signed_at_ms;
        Ok(())
    }
}
#[derive(Default)]
struct Range(Option<(u32, u32)>);
impl Range {
    fn merge(&mut self, other: &Self) {
        self.widen(other.0.map(|r| r.0));
        self.widen(other.0.map(|r| r.1));
    }

    fn widen(&mut self, value: Option<u32>) {
        let (lo, hi) = self.0.unwrap_or((10000, 0));
        self.0 = Some(value.map_or((0, 10000), |n| (n.min(lo), n.max(hi))));
    }
    fn drift(&self) -> u32 {
        self.0.map_or(10000, |(lo, hi)| hi - lo)
    }
}

pub(super) fn evaluate(
    first: (&Manifest, &Sample),
    second: (&Manifest, &Sample),
    coverage: Option<&Coverage>,
    extra: &[BatchPair],
    trust: &trust::Trust,
    source: CaptureSource,
) -> io::Result<Option<BatchReport>> {
    let (a, reference) = first;
    let (b, holdout) = second;
    if extra.len() > 7 || (!extra.is_empty() && a.collection.is_none()) {
        return Err(invalid());
    }
    if a.collection.is_none() {
        return Ok(None);
    }
    let mut distinct = Distinct::default();
    let mut quality = 10000;
    let mut up = 10000;
    let mut hashes = Sha256::new();
    hashes.update(b"iyagi/batch/v1\0");
    let mut report = BatchReport {
        start_ms: a.start_ms,
        distinct: Distinct::default(),
        pairs: 0,
        sessions: 0,
        assignments: 0,
        coverage_hits: 0,
        coverage_trials: 0,
        max_exposure_drift_bps: 0,
        max_selection_drift_bps: 0,
        verifiable_bps: 10000,
        supported: true,
        quality_bound_bps: None,
        availability_lower_bps: None,
        digest: [0; 32],
        end_ms: 0,
    };
    let mut add = |x: &Manifest,
                   left: &Sample,
                   y: &Manifest,
                   right: &Sample,
                   c: &Coverage|
     -> io::Result<()> {
        for (m, s) in [(x, left), (y, right)] {
            if m.study != a.study
                || m.collection != a.collection
                || s.class != reference.class
                || s.streaming != reference.streaming
                || s.bucket != reference.bucket
            {
                return Err(invalid());
            }
            distinct.add(m)?;
            hashes.update(m.message()?);
            distinct.exposure.widen(s.selection.exposure_bps);
            distinct.selection.widen(s.selection.selected_bps);
            report.assignments += s.assigned;
            report.verifiable_bps = report.verifiable_bps.min(s.verifiable_bps);
            up = up.min(
                s.availability
                    .filter(|i| i.effective_milli >= 8000)
                    .map_or(0, |i| i.conservative_bps()),
            );
        }
        let assessment = Assessment::evaluate(left, right, Some(c));
        report.supported &= assessment.verdict == assessment::Verdict::Supported;
        quality = quality.min(assessment.bound(left.evidence, right.evidence));
        report.pairs += 1;
        report.coverage_hits += c.hits;
        report.coverage_trials += c.trials;
        report.end_ms = y.end_ms;
        Ok(())
    };
    add(a, reference, b, holdout, coverage.ok_or_else(invalid)?)?;
    for paths in extra {
        let x = verified(&paths.reference, trust, Role::Reference)?;
        let y = verified(&paths.holdout, trust, Role::Holdout)?;
        if x.source != source || y.source != source {
            return Err(invalid());
        }
        add(
            &x.manifest,
            &x.sample,
            &y.manifest,
            &y.sample,
            &x.stats.coverage(&y.stats),
        )?;
    }
    if distinct.last_signed > anchor::now()? {
        return Err(invalid());
    }
    report.sessions = distinct.sessions.len();
    report.distinct = distinct;
    report.digest = hashes.finalize().into();
    (
        report.max_exposure_drift_bps,
        report.max_selection_drift_bps,
    ) = report.distinct.drift();
    report.supported &= report.pairs >= 2
        && report.max_exposure_drift_bps <= 2000
        && report.max_selection_drift_bps <= 2000;
    if source == CaptureSource::Operational && a.collection == Some(2) {
        report.availability_lower_bps = Some(up);
        report.quality_bound_bps = Some(if report.supported { quality } else { 0 });
    }
    Ok(Some(report))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stable_individual_windows_can_drift_across_generations() {
        let mut early = Range(Some((2000, 2100)));
        let later = Range(Some((4000, 4100)));
        early.merge(&later);
        assert_eq!(early.drift(), 2100);
        early.merge(&Range::default());
        assert_eq!(early.drift(), 10000);
    }
    #[test]
    fn cross_batch_selection_drift_and_missing_data_are_conservative() {
        let mut r = Range::default();
        for v in [4000, 4100, 6001, 6100] {
            r.widen(Some(v));
        }
        assert_eq!(r.drift(), 2100);
        r.widen(None);
        assert_eq!(r.drift(), 10000);
    }
}
