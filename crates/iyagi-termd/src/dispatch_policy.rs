//! Operator-provided SLOs are filters on existing permissions. Quotes
//! never introduce a new destination or credentials.
mod restart;
use crate::model_history::capture::study;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::{
    io::{self, Read},
    path::Path,
};
use term_core::reservation::{
    Canary, CanaryPolicy, CanarySnapshot, DispatchPolicy, DispatchSlo, Quote,
};

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Config {
    http: DispatchSlo,
    mission: DispatchSlo,
    mission_bootstrap_ms: Option<u64>,
    routes: Vec<Route>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Route {
    endpoint: String,
    model: String,
    gateway_path: Option<String>,
    quote: Quote,
    #[serde(default)]
    validation: Vec<Validation>,
    #[serde(default)]
    require_external: bool,
    canary: Option<CanaryPolicy>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Validation {
    production_permit: Option<std::path::PathBuf>,
    study: [u8; 16],
    revision: term_core::reservation::ModelRevision,
    reference: std::path::PathBuf,
    holdout: std::path::PathBuf,
    #[serde(default)]
    batches: Vec<study::BatchPair>,
    #[serde(alias = "keyring")]
    public_key: std::path::PathBuf,
    authority_key: std::path::PathBuf,
    witnesses: Option<std::path::PathBuf>,
}

// This operator pin is provisioned separately from the daemon's restore set.
// It can only narrow a signed rollout; removing it closes the live route.
#[derive(Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Permit {
    version: u32,
    environment: [u8; 16],
    release: [u8; 32],
    checkpoint: [u8; 32],
    pins_sha256: [u8; 32],
    operators: [[u8; 16]; 6],
}

impl Permit {
    fn read(root: &Path, path: &Path) -> io::Result<Self> {
        let invalid = || io::Error::other("missing or invalid external deployment permit");
        if !path.is_absolute()
            || path.canonicalize()?.starts_with(root.canonicalize()?)
            || !path.is_file()
        {
            return Err(invalid());
        }
        let mut bytes = Vec::new();
        std::fs::File::open(path)?
            .take(4097)
            .read_to_end(&mut bytes)?;
        if bytes.len() > 4096 {
            return Err(invalid());
        }
        let value: Self = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        if value.version != 1
            || value.environment == [0; 16]
            || value.release == [0; 32]
            || value.checkpoint == [0; 32]
            || value.pins_sha256 == [0; 32]
            || value.operators.contains(&[0; 16])
            || value
                .operators
                .iter()
                .collect::<std::collections::BTreeSet<_>>()
                .len()
                != 6
        {
            return Err(invalid());
        }
        Ok(value)
    }
    fn snapshot(&self) -> [u8; 32] {
        Sha256::new()
            .chain_update(self.pins_sha256)
            .chain_update(self.checkpoint)
            .finalize()
            .into()
    }
}

struct ExternalWatch {
    permit_path: std::path::PathBuf,
    permit: Permit,
    run: restart::Run,
    canary: Arc<Canary>,
    probe: study::Probe,
    gate: Arc<term_core::reservation::ProofGate>,
    root: std::path::PathBuf,
    authority: std::path::PathBuf,
    issuer: [u8; 32],
    pins: std::path::PathBuf,
    snapshot: [u8; 32],
    files: [u8; 32],
}

pub(crate) struct KeyWatch {
    path: std::path::PathBuf,
    expected: [u8; 32],
    external: Option<ExternalWatch>,
    active: Arc<AtomicBool>,
}

impl KeyWatch {
    pub(crate) fn refresh(&mut self) -> bool {
        let mut until = 0;
        let retain = self.refresh_inner(&mut until);
        if let Some(w) = &self.external {
            w.canary.refresh(now(), until);
        }
        retain
    }
    fn refresh_inner(&mut self, until: &mut u64) -> bool {
        if let Some(retain) = self.suspend_if_needed() {
            return retain;
        }
        let Some(w) = &self.external else {
            return false;
        };
        let Ok(result) = w.probe.fresh(&w.root) else {
            w.gate.close();
            return true;
        };
        // Network I/O can overlap a revocation. Never renew an obsolete view.
        if let Some(retain) = self.suspend_if_needed() {
            return retain;
        }
        let Some(w) = &self.external else {
            return false;
        };
        if let Some(cap) = result.policy_cap_bps {
            if cap > 0 {
                *until = result.expires_ms;
            }
            w.gate.renew(result.received_ms, result.expires_ms, cap);
        } else {
            w.gate.close();
        }
        true
    }

    fn suspend_if_needed(&mut self) -> Option<bool> {
        let mut data = Vec::new();
        let matches = std::fs::File::open(&self.path)
            .and_then(|f| f.take(65537).read_to_end(&mut data))
            .is_ok()
            && data.len() <= 65536
            && <[u8; 32]>::from(Sha256::digest(&data)) == self.expected;
        if !matches {
            return Some(false);
        }
        let w = self.external.as_mut()?;
        if !Permit::read(&w.root, &w.permit_path).is_ok_and(|p| p == w.permit)
            || !study::issuer_unchanged(&w.authority, w.issuer)
            || !w.probe.current(&w.root)
        {
            return Some(false);
        }
        match study::witnesses_unchanged(&w.root, &w.pins, w.snapshot, &mut w.files, false) {
            Some(true) => None,
            Some(false) => Some(false),
            None => {
                w.gate.close();
                Some(true)
            }
        }
    }
}

impl Drop for KeyWatch {
    fn drop(&mut self) {
        self.active.store(false, Ordering::Release);
        if let Some(w) = &self.external {
            w.gate.close();
            if w.run.finish(&w.root, w.canary.snapshot(now())).is_err() {
                tracing::warn!("canary shutdown state unavailable");
            }
        }
    }
}

pub(crate) fn load(root: &Path) -> io::Result<(DispatchPolicy, Vec<KeyWatch>)> {
    let mut watches = Vec::new();
    let file = match std::fs::File::open(root.join("config/dispatch-slo.json")) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return Ok((DispatchPolicy::default(), watches))
        }
        Err(e) => return Err(e),
    };
    let mut bytes = Vec::new();
    file.take(65537).read_to_end(&mut bytes)?;
    if bytes.len() > 65536 {
        return Err(io::Error::other("oversized dispatch SLO configuration"));
    }
    let config: Config = serde_json::from_slice(&bytes)
        .map_err(|_| io::Error::other("invalid dispatch SLO configuration"))?;
    let mut policy = DispatchPolicy::default();
    policy.http = config.http;
    policy.mission = config.mission;
    policy.mission_bootstrap_ms = config.mission_bootstrap_ms;
    for route in config.routes {
        let key = match &route.gateway_path {
            Some(path) => {
                crate::model_history::gateway_key(&route.endpoint, path, &route.model, false, 0)
            }
            None => crate::model_history::key(&route.endpoint, &route.model, 0),
        };
        if route.model.is_empty() || route.endpoint.is_empty() || !policy.quote(key, route.quote) {
            return Err(io::Error::other("empty or duplicate dispatch route"));
        }
        let canary = if let Some(settings) = route.canary {
            let traffic = policy
                .protect_canary(key, settings, now())
                .ok_or_else(|| io::Error::other("invalid canary limits"))?;
            if route.validation.len() != 1
                || route.validation[0].witnesses.is_none()
                || route.validation[0].batches.is_empty()
            {
                traffic.refresh(now(), 0);
                continue;
            }
            Some(traffic)
        } else {
            None
        };
        if route.require_external && route.validation.is_empty() {
            return Err(io::Error::other(
                "protected dispatch route missing validation",
            ));
        }
        for v in route.validation {
            let install = (|| -> io::Result<()> {
                let permit = if canary.is_some() {
                    let path = v
                        .production_permit
                        .ok_or_else(|| io::Error::other("missing external deployment permit"))?;
                    let permit = Permit::read(root, &path)?;
                    let pins = v
                        .witnesses
                        .as_ref()
                        .ok_or_else(|| io::Error::other("missing pins"))?;
                    let mut bytes = Vec::new();
                    std::fs::File::open(pins)?
                        .take(8193)
                        .read_to_end(&mut bytes)?;
                    if bytes.len() > 8192
                        || <[u8; 32]>::from(Sha256::digest(&bytes)) != permit.pins_sha256
                    {
                        return Err(io::Error::other("deployment pin mismatch"));
                    }
                    Some((path, permit))
                } else {
                    None
                };
                let base = root.join("config");
                let authority = base.join(v.authority_key);
                let reference = base.join(v.reference);
                let holdout = base.join(v.holdout);
                let registry = base.join(&v.public_key);
                let mut batches = v.batches;
                for pair in &mut batches {
                    pair.reference = base.join(&pair.reference);
                    pair.holdout = base.join(&pair.holdout);
                }
                let report = match &v.witnesses {
                    Some(pins) => crate::validate_batches(
                        &reference, &holdout, &registry, &authority, root, pins, &batches,
                    )?,
                    None => crate::validate_pinned_study(
                        &reference, &holdout, &registry, &authority, root,
                    )?,
                };
                if !report.synthetic && report.anchor.as_ref().is_none_or(|a| a.consensus.is_none())
                {
                    return Err(io::Error::other(
                        "operational validation requires external witnesses",
                    ));
                }
                if report.study != v.study {
                    return Err(io::Error::other("wrong dispatch study"));
                }
                let sample = &report.holdout;
                let anchor = report
                    .anchor
                    .as_ref()
                    .ok_or_else(|| io::Error::other("missing authority"))?;
                let scoped = key
                    .with_input_profile(sample.bucket, sample.streaming)
                    .ok_or_else(|| io::Error::other("invalid study input profile"))?;
                if study::deployment(v.study, scoped, sample.class, v.revision)?
                    != anchor.deployment_sha256
                {
                    return Err(io::Error::other("wrong capture deployment"));
                }
                if report.synthetic {
                    if route.require_external || canary.is_some() {
                        return Err(io::Error::other(
                            "synthetic study cannot authorize protected dispatch",
                        ));
                    }
                    return Ok(());
                }
                let settings = route.canary.ok_or_else(|| {
                    io::Error::other("operational rollout requires a bounded canary")
                })?;
                let (permit_path, permit) =
                    permit.ok_or_else(|| io::Error::other("missing deployment permit"))?;
                if anchor
                    .consensus
                    .as_ref()
                    .is_none_or(|c| c.snapshot != permit.snapshot())
                    || report
                        .history
                        .as_ref()
                        .is_none_or(|h| !h.allows(permit.environment, permit.release, settings))
                {
                    return Err(io::Error::other(
                        "unverified rollout or excessive traffic limits",
                    ));
                }
                let probe = report.probe()?;
                let until = report
                    .valid_until_ms
                    .ok_or_else(|| io::Error::other("missing expiry"))?;
                if !policy.cap_quality_window(
                    scoped,
                    sample.class,
                    v.revision,
                    report.holdout_end_ms..until,
                    10000,
                ) {
                    return Err(io::Error::other("invalid or duplicate quality ceiling"));
                }
                let gate = policy
                    .require_proof(scoped, sample.class)
                    .expect("installed above");
                let run = restart::Run::begin(root, permit.checkpoint)?;
                watches.push(KeyWatch {
                    path: base.join(v.public_key),
                    expected: report.registry_sha256,
                    external: Some(ExternalWatch {
                        permit_path,
                        permit,
                        run,
                        canary: canary.clone().expect("canary permit checked"),
                        probe,
                        gate,
                        root: root.to_owned(),
                        authority,
                        issuer: anchor.authority_sha256,
                        pins: v
                            .witnesses
                            .ok_or_else(|| io::Error::other("missing external pins"))?,
                        files: anchor
                            .consensus
                            .as_ref()
                            .ok_or_else(|| io::Error::other("missing checkpoint"))?
                            .files,
                        snapshot: anchor
                            .consensus
                            .as_ref()
                            .ok_or_else(|| io::Error::other("missing witness checkpoint"))?
                            .snapshot,
                    }),
                    active: policy
                        .validation_guard(scoped, sample.class)
                        .expect("bound above"),
                });
                Ok(())
            })();
            if let Err(error) = install {
                if let Some(g) = &canary {
                    g.refresh(now(), 0);
                    tracing::warn!("canary validation unavailable; route closed");
                } else {
                    return Err(error);
                }
            }
        }
    }
    Ok((policy, watches))
}

pub(crate) fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |t| t.as_millis() as u64)
}

const SNAPSHOT: &str = "canary-v1.json";
pub(crate) fn save_canaries(root: &Path, policy: &DispatchPolicy) -> io::Result<()> {
    let entries = policy.canary_snapshots(now());
    if !entries.is_empty() {
        crate::paths::atomic_write(&root.join(SNAPSHOT), &serde_json::to_vec(&entries)?)?;
    }
    Ok(())
}

/// Local metrics only. Never deserialize a live policy or renew a gate.
pub fn replay_canaries(input: &Path) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    std::fs::File::open(input)?
        .take(1048577)
        .read_to_end(&mut bytes)?;
    if bytes.len() > 1048576 {
        return Err(io::Error::other("oversized canary replay"));
    }
    let rows: Vec<([u8; 32], CanarySnapshot)> = serde_json::from_slice(&bytes)?;
    let mut reports = std::collections::BTreeMap::new();
    for (id, v) in rows {
        let report = v
            .replay()
            .ok_or_else(|| io::Error::other("invalid canary counters"))?;
        if reports.insert(id, (v, report)).is_some() {
            return Err(io::Error::other("duplicate canary"));
        }
    }
    Ok(serde_json::to_vec(
        &reports.into_iter().collect::<Vec<_>>(),
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn deployment_permit_must_be_external_distinct_and_bound_to_the_checkpoint() {
        let root = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let path = external.path().join("permit");
        assert!(Permit::read(root.path(), &path).is_err());
        let mut data = serde_json::json!({"version":1,"operators":([1u8,2,3,4,5,6].map(|i|[i;16])),
            "release":vec![2u8;32],"environment":vec![3u8;16],"checkpoint":vec![4u8;32],"pins_sha256":vec![5u8;32]});
        std::fs::write(&path, data.to_string()).unwrap();
        assert!(Permit::read(external.path(), &path).is_err());
        let pin = Permit::read(root.path(), &path).unwrap();
        data["checkpoint"] = serde_json::json!(vec![6u8; 32]);
        std::fs::write(&path, data.to_string()).unwrap();
        assert_ne!(
            pin.snapshot(),
            Permit::read(root.path(), &path).unwrap().snapshot()
        );
        data["operators"][1] = data["operators"][0].clone();
        std::fs::write(&path, data.to_string()).unwrap();
        assert!(Permit::read(root.path(), &path).is_err());
    }

    #[test]
    fn required_external_route_without_validation_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("config")).unwrap();
        let config = serde_json::json!({"routes":[{"endpoint":"https://model.invalid","model":"sim","quote":{},"require_external":true}]});
        std::fs::write(
            dir.path().join("config/dispatch-slo.json"),
            config.to_string(),
        )
        .unwrap();
        assert!(load(dir.path()).is_err());
    }

    #[test]
    fn registry_replacement_deactivates_only_the_installed_ceiling() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("registry.json");
        std::fs::write(&path, b"one").unwrap();
        let active = Arc::new(AtomicBool::new(true));
        let mut watches = vec![KeyWatch {
            path: path.clone(),
            active: active.clone(),
            expected: Sha256::digest(b"one").into(),
            external: None,
        }];
        watches.retain_mut(|w| w.suspend_if_needed() != Some(false));
        assert!(active.load(Ordering::Acquire));
        std::fs::write(&path, b"two").unwrap();
        watches.retain_mut(|w| w.suspend_if_needed() != Some(false));
        assert!(!active.load(Ordering::Acquire));
        std::fs::write(&path, b"one").unwrap();
        watches.retain_mut(|w| w.suspend_if_needed() != Some(false));
        assert!(!active.load(Ordering::Acquire));
    }
}
