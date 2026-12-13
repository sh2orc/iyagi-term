//! The quorum commits to ordered signed manifests, never to a locally editable
//! aggregate. Rebuild each window under today's trust before using its bounds.
use super::*;
use anchor::Generation;
use std::fs;
type Hash = [u8; 32];

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Deploy,
    Hold,
    Rollback,
    Recover,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rollout {
    pub version: u32,
    pub environment: [u8; 16],
    pub release: Hash,
    pub action: Action,
    pub target: Option<Hash>,
    pub batch_sha256: Hash,
    pub pairs: u32,
    pub max_share_bps: u32,
}

pub(super) fn transition(
    history: &[Generation],
    next: Option<Rollout>,
    revoked: &BTreeSet<Hash>,
) -> io::Result<()> {
    let previous = history.last().and_then(|g| g.rollout);
    let Some(r) = next else {
        return if previous.is_some() {
            Err(invalid())
        } else {
            Ok(())
        };
    };
    if r.version != 1
        || r.environment == [0; 16]
        || r.release == [0; 32]
        || previous.is_some_and(|p| p.environment != r.environment)
    {
        return Err(invalid());
    }
    if r.action == Action::Hold {
        return if r.target.is_none()
            && r.max_share_bps == 0
            && r.pairs == 0
            && r.batch_sha256 == [0; 32]
            && previous.is_none_or(|p| p.release == r.release)
        {
            Ok(())
        } else {
            Err(invalid())
        };
    }
    if !(2..=8).contains(&r.pairs)
        || r.batch_sha256 == [0; 32]
        || !(1..=10000).contains(&r.max_share_bps)
        || history
            .iter()
            .any(|g| g.rollout.is_some_and(|p| p.batch_sha256 == r.batch_sha256))
    {
        return Err(invalid());
    }
    let valid = match r.action {
        Action::Hold => false,
        Action::Deploy => {
            r.target.is_none()
                && previous.is_none_or(|p| p.action != Action::Hold)
                && (previous.is_some_and(|p| p.release == r.release)
                    || !history
                        .iter()
                        .any(|g| g.rollout.is_some_and(|p| p.release == r.release)))
        }
        Action::Recover => {
            previous.is_some_and(|p| p.action == Action::Hold && p.release == r.release)
                && r.target == history.last().map(|g| g.checkpoint)
                && r.max_share_bps <= 500
        }
        Action::Rollback => {
            r.max_share_bps <= 500
                && previous.is_some_and(|p| p.release != r.release)
                && history.iter().any(|g| {
                    Some(g.checkpoint) == r.target
                        && !revoked.contains(&g.authority_sha256)
                        && !revoked.contains(&g.source_key_sha256)
                        && g.rollout
                            .is_some_and(|p| p.release == r.release && p.action != Action::Hold)
                })
        }
    };
    if valid {
        Ok(())
    } else {
        Err(invalid())
    }
}

#[derive(Debug, Serialize)]
pub struct History {
    pub version: u32,
    pub environment: [u8; 16],
    pub release: Hash,
    pub checkpoints: Vec<Hash>,
    pub sessions: usize,
    pub coverage_hits: u32,
    pub coverage_trials: u32,
    pub span_ms: u64,
    pub exposure_drift_bps: u32,
    pub selection_drift_bps: u32,
    pub operational: bool,
    pub quality_bps: Option<u32>,
    pub availability_bps: Option<u32>,
    pub verifiable_bps: Option<u32>,
    pub max_share_bps: u32,
    pub fallback: bool,
}

impl History {
    pub(crate) fn allows(
        &self,
        environment: [u8; 16],
        release: Hash,
        policy: term_core::reservation::CanaryPolicy,
    ) -> bool {
        self.operational
            && self.environment == environment
            && self.release == release
            && self.quality_bps.is_some_and(|v| v > 0)
            && self
                .availability_bps
                .is_some_and(|v| v >= policy.min_availability_bps)
            && policy.share_bps <= self.max_share_bps
            && (self.fallback || policy.max_fallback_bps == 0)
    }
}

fn replay(
    dir: &Path,
    r: Rollout,
    trust: &trust::Trust,
    source: CaptureSource,
) -> io::Result<BatchReport> {
    let mut pairs = (0..r.pairs).map(|n| BatchPair {
        reference: dir.join(format!("{n}.reference")),
        holdout: dir.join(format!("{n}.holdout")),
    });
    let first = pairs.next().ok_or_else(invalid)?;
    let x = verified(&first.reference, trust, Role::Reference)?;
    let y = verified(&first.holdout, trust, Role::Holdout)?;
    if x.source != source
        || y.source != source
        || (source == CaptureSource::Operational && x.manifest.collection != Some(2))
    {
        return Err(invalid());
    }
    let batch = batch::evaluate(
        (&x.manifest, &x.sample),
        (&y.manifest, &y.sample),
        Some(&x.stats.coverage(&y.stats)),
        &pairs.collect::<Vec<_>>(),
        trust,
        source,
    )?
    .ok_or_else(invalid)?;
    if batch.digest != r.batch_sha256
        || batch.pairs != r.pairs
        || batch.end_ms.saturating_sub(batch.start_ms) >= MODEL_TTL_MS
    {
        return Err(invalid());
    }
    Ok(batch)
}

fn directory(root: &Path, checkpoint: Hash) -> PathBuf {
    use std::fmt::Write;
    let mut name = String::with_capacity(64);
    for byte in checkpoint {
        write!(name, "{byte:02x}").expect("write to string");
    }
    root.join("capture-windows-v1").join(name)
}

// Publish a complete, reverified window with a single directory rename.
// Racing writers must independently verify the winner before returning.
fn archive<'a>(
    dir: &Path,
    inputs: impl Iterator<Item = (&'a Path, &'a Path)>,
    r: Rollout,
    trust: &trust::Trust,
    source: CaptureSource,
) -> io::Result<()> {
    if !dir.try_exists()? {
        let parent = dir.parent().ok_or_else(invalid)?;
        fs::create_dir_all(parent)?;
        let staging = tempfile::tempdir_in(parent)?;
        for (i, (a, b)) in inputs.enumerate() {
            for (role, path) in [("reference", a), ("holdout", b)] {
                persist(
                    &staging.path().join(format!("{i}.{role}")),
                    &read(path, LIMIT)?,
                )?;
            }
        }
        replay(staging.path(), r, trust, source)?;
        #[cfg(unix)]
        fs::File::open(staging.path())?.sync_all()?;
        match fs::rename(staging.path(), dir) {
            Ok(()) => {
                #[cfg(unix)]
                fs::File::open(parent)?.sync_all()?;
                return Ok(());
            }
            Err(e) if !dir.is_dir() => return Err(e),
            Err(_) => {}
        }
    }
    replay(dir, r, trust, source)?;
    Ok(())
}

pub(super) fn evaluate<'a>(
    root: &Path,
    history: &[Generation],
    current: &BatchReport,
    inputs: impl Iterator<Item = (&'a Path, &'a Path)>,
    trust: &trust::Trust,
    source: CaptureSource,
    remote: bool,
) -> io::Result<Option<History>> {
    let head = history.last().ok_or_else(invalid)?;
    let Some(r) = head.rollout else {
        return Ok(None);
    };
    let operational = source == CaptureSource::Operational;
    // A draft for the next issuance can be inspected without publishing it.
    if r.action == Action::Hold
        || r.batch_sha256 != current.digest
        || r.pairs != current.pairs
        || (operational
            && (!remote
                || head.verifiers.and_then(|v| v.feed).is_none()
                || current.quality_bound_bps.is_none()))
    {
        return Ok(None);
    }
    let mut chain = Vec::new();
    for g in history.iter().rev().take(30) {
        let Some(p) = g.rollout else { break };
        if p.release != r.release
            || p.action == Action::Hold
            || g.authority_sha256 != head.authority_sha256
            || g.source_key_sha256 != head.source_key_sha256
            || g.collector_keys_sha256 != head.collector_keys_sha256
            || g.verifiers != head.verifiers
        {
            break;
        }
        chain.push((g, p));
        if p.action != Action::Deploy {
            break;
        }
    }
    let mut distinct = batch::Distinct::default();
    let mut stats = History {
        version: 1,
        environment: r.environment,
        release: r.release,
        checkpoints: Vec::new(),
        sessions: 0,
        coverage_hits: 0,
        coverage_trials: 0,
        span_ms: 0,
        exposure_drift_bps: 0,
        selection_drift_bps: 0,
        operational,
        quality_bps: operational.then_some(10000),
        availability_bps: operational.then_some(10000),
        verifiable_bps: operational.then_some(10000),
        max_share_bps: 0,
        fallback: false,
    };
    let mut days = BTreeSet::new();
    let mut supported = true;
    for (g, p) in chain.into_iter().rev() {
        let old;
        let b = if g.checkpoint == head.checkpoint {
            current
        } else {
            old = replay(&directory(root, g.checkpoint), p, trust, source)?;
            &old
        };
        let issued = g.rollout_issued_ms.ok_or_else(invalid)?;
        if b.end_ms > issued || issued.saturating_sub(b.start_ms) >= MODEL_TTL_MS {
            return Err(invalid());
        }
        let span = current.end_ms.checked_sub(b.start_ms).ok_or_else(invalid)?;
        if span > 30 * MODEL_TTL_MS {
            continue;
        }
        distinct.merge(b)?;
        stats.span_ms = stats.span_ms.max(span);
        stats.checkpoints.push(g.checkpoint);
        stats.sessions += b.sessions;
        stats.coverage_hits += b.coverage_hits;
        stats.coverage_trials += b.coverage_trials;
        days.insert(b.end_ms / MODEL_TTL_MS);
        supported &= b.supported;
        stats.quality_bps = stats
            .quality_bps
            .zip(b.quality_bound_bps)
            .map(|(a, b)| a.min(b));
        stats.availability_bps = stats
            .availability_bps
            .zip(b.availability_lower_bps)
            .map(|(a, b)| a.min(b));
        stats.verifiable_bps = stats.verifiable_bps.map(|v| v.min(b.verifiable_bps));
    }
    archive(&directory(root, head.checkpoint), inputs, r, trust, source)?;
    (stats.exposure_drift_bps, stats.selection_drift_bps) = distinct.drift();
    if operational
        && supported
        && stats.exposure_drift_bps <= 2000
        && stats.selection_drift_bps <= 2000
    {
        stats.fallback = expanded(days.len(), stats.span_ms);
        stats.max_share_bps = r
            .max_share_bps
            .min(if stats.fallback { 10000 } else { 500 });
    }
    Ok(Some(stats))
}

fn expanded(days: usize, span_ms: u64) -> bool {
    days >= 3 && span_ms >= 2 * MODEL_TTL_MS
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(action: Action, release: u8, batch: u8, target: Option<Hash>) -> Rollout {
        Rollout {
            version: 1,
            environment: [1; 16],
            release: [release; 32],
            action,
            target,
            batch_sha256: [batch; 32],
            pairs: if batch == 0 { 0 } else { 2 },
            max_share_bps: if batch == 0 { 0 } else { 500 },
        }
    }
    fn generation(n: u8, rollout: Rollout) -> Generation {
        Generation {
            rollout_issued_ms: Some(1),
            rollout: Some(rollout),
            verifiers: None,
            generation: n.into(),
            checkpoint: [n; 32],
            registry_sha256: [2; 32],
            authority_sha256: [3; 32],
            source_key_sha256: [4; 32],
            collector_keys_sha256: [5; 32],
            revoked: vec![],
        }
    }
    #[test]
    fn rollback_requires_known_release_fresh_evidence_and_unrevoked_ancestry() {
        let history = [
            generation(1, plan(Action::Deploy, 1, 1, None)),
            generation(2, plan(Action::Deploy, 2, 2, None)),
        ];
        let rollback = plan(Action::Rollback, 1, 3, Some([1; 32]));
        let ok = |r| transition(&history, Some(r), &BTreeSet::new()).is_ok();
        assert!(ok(rollback));
        assert!(!ok(Rollout {
            target: Some([2; 32]),
            ..rollback
        }));
        assert!(!ok(Rollout {
            batch_sha256: [1; 32],
            ..rollback
        }));
        assert!(!ok(Rollout {
            environment: [2; 16],
            ..rollback
        }));
        assert!(!ok(Rollout {
            max_share_bps: 501,
            ..rollback
        }));
        assert!(!ok(plan(Action::Deploy, 1, 3, None)));
        for key in [3, 4] {
            assert!(transition(&history, Some(rollback), &BTreeSet::from([[key; 32]])).is_err());
        }
    }

    #[test]
    fn restart_cannot_skip_hold_or_expand_on_short_observations() {
        let history = [generation(1, plan(Action::Hold, 1, 0, None))];
        let ok = |r| transition(&history, r, &BTreeSet::new()).is_ok();
        assert!(!ok(None));
        assert!(!ok(Some(plan(Action::Deploy, 1, 2, None))));
        assert!(!ok(Some(plan(Action::Recover, 1, 2, Some([2; 32])))));
        assert!(ok(Some(plan(Action::Recover, 1, 2, Some([1; 32])))));
        assert!(!expanded(2, 3 * MODEL_TTL_MS));
        assert!(!expanded(3, 2 * MODEL_TTL_MS - 1));
        assert!(expanded(3, 2 * MODEL_TTL_MS));
    }
}
