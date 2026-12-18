//! Independent HTTP samples. A trusted collector attests sampling units,
//! windows and the local target cohort. No private key is read by the daemon.
use super::*;
use iroh::{PublicKey, SecretKey, Signature};
use std::collections::BTreeSet;
use term_core::reservation::{Evidence, ResourceClass, MODEL_TTL_MS};
use zeroize::Zeroizing;
mod anchor;
mod assessment;
mod batch;
pub use batch::{BatchPair, BatchReport};
mod collect;
mod freshness;
pub use collect::collect_capture;
pub(in crate::model_history) use collect::recording;
pub(crate) use freshness::Probe;
pub use freshness::{monitor_witnesses, prove_freshness, publish_revocations};
mod rollout;
mod source;
pub(crate) mod transport;
mod trust;
pub(crate) use anchor::matches as witnesses_unchanged;
pub use anchor::{certify_registry, recover_witness, witness_registry};
use assessment::{Assessment, Selection};
pub(crate) use source::deployment;
use term_core::reservation::{Coverage, StudySample};

const DOMAIN: &[u8] = b"iyagi/independent-capture/ed25519/v1\0";
const LIMIT: u64 = MAX_BYTES + 128 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Role {
    Reference,
    Holdout,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    collection: Option<u32>,
    payload_sha256: [u8; 32],
    study: [u8; 16],
    role: Role,
    start_ms: u64,
    end_ms: u64,
    target: usize,
    // Input: local random unit IDs. Output: study-scoped blind tags only.
    units: Vec<[u8; 16]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    origin: Option<trust::Origin>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Signed {
    capture: Envelope,
    manifest: Manifest,
    signature: Signature,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    proof: Option<source::Proof>,
}

fn read(path: &Path, limit: u64) -> io::Result<Vec<u8>> {
    let mut data = Vec::new();
    std::fs::File::open(path)?
        .take(limit + 1)
        .read_to_end(&mut data)?;
    if data.len() as u64 > limit {
        return Err(invalid());
    }
    Ok(data)
}

fn key_bytes(path: &Path) -> io::Result<Zeroizing<[u8; 32]>> {
    let mut data = Zeroizing::new([0u8; 32]);
    let mut file = std::fs::File::open(path)?;
    file.read_exact(&mut *data)?;
    if file.read(&mut [0u8; 1])? != 0 {
        return Err(invalid());
    }
    Ok(data)
}

impl Manifest {
    fn message(&self) -> io::Result<Vec<u8>> {
        let mut bytes = if self.collection == Some(2) {
            b"iyagi/collected-capture/v2\0".to_vec()
        } else if self.collection.is_some() {
            b"iyagi/collected-capture/v1\0".to_vec()
        } else if self.origin.is_some() {
            b"iyagi/independent-capture/ed25519/v2\0".to_vec()
        } else {
            DOMAIN.to_vec()
        };
        serde_json::to_writer(&mut bytes, self)?;
        Ok(bytes)
    }

    fn check(&self, c: &Envelope) -> io::Result<()> {
        if self.collection.is_some_and(|v| {
            !matches!(v, 1 | 2)
                || (v == 2 && c.payload.source != CaptureSource::Operational)
                || self.origin.is_none()
        }) {
            return Err(invalid());
        }
        if let Some(origin) = &self.origin {
            origin.check(self, c)?;
        }
        if !(c.payload.version == FORMAT || (c.payload.version == 4 && self.origin.is_none()))
            || c.payload.mission.is_some()
            || c.sha256 != self.payload_sha256
            || self.study == [0; 16]
            || self.start_ms >= self.end_ms
            || self.end_ms - self.start_ms > MODEL_TTL_MS
            || self.units.is_empty()
            || self.units.len() > 512
            || self.units.contains(&[0; 16])
            || self.units.iter().collect::<BTreeSet<_>>().len() != self.units.len()
            || !c
                .payload
                .history
                .study_window(self.units.len(), self.end_ms - self.start_ms)
        {
            return Err(invalid());
        }
        Ok(())
    }
}

pub fn sign_capture(
    input: &Path,
    manifest: &Path,
    signing_key: &Path,
    output: &Path,
) -> io::Result<()> {
    sign_from_journal(input, manifest, signing_key, output, None)
}

pub fn sign_from_journal(
    input: &Path,
    manifest: &Path,
    signing_key: &Path,
    output: &Path,
    origin: Option<(&Path, &Path)>,
) -> io::Result<()> {
    let capture = import_capture(input)?.0;
    let mut manifest: Manifest =
        serde_json::from_slice(&read(manifest, 128 * 1024)?).map_err(|_| invalid())?;
    if manifest.collection.is_some() {
        return Err(invalid());
    }
    manifest.check(&capture)?;
    let signer = SecretKey::from_bytes(&*key_bytes(signing_key)?);
    if let Some(origin) = &mut manifest.origin {
        origin.redact(manifest.study, &signer)?;
    }
    for tag in &mut manifest.units {
        if manifest.origin.is_some() {
            trust::blind(b"attempt", manifest.study, tag);
            continue;
        }
        let mut message = b"iyagi/sampling-unit/v1\0".to_vec();
        message.extend_from_slice(&manifest.study);
        message.extend_from_slice(tag);
        tag.copy_from_slice(&Sha256::digest(signer.sign(&message).to_bytes())[..16]);
    }
    let proof = origin
        .map(|(root, key)| source::attest(root, key, &mut manifest, &capture))
        .transpose()?;
    store_signed(output, signer, capture, manifest, proof)
}

fn store_signed(
    output: &Path,
    signer: SecretKey,
    capture: Envelope,
    manifest: Manifest,
    proof: Option<source::Proof>,
) -> io::Result<()> {
    let signature = signer.sign(&manifest.message()?);
    let bytes = serde_json::to_vec(&Signed {
        capture,
        manifest,
        signature,
        proof,
    })?;
    if bytes.len() as u64 > LIMIT {
        return Err(invalid());
    }
    persist(output, &bytes)
}

#[derive(Debug, Serialize)]
pub struct Sample {
    /// Provider, model and revision aliases are scoped to this capture.
    pub cohort: term_core::reservation::Cohort,
    pub origin: Option<trust::Provenance>,
    pub signer_sha256: [u8; 32],
    pub distinct_sessions: Option<usize>,
    pub sha256: [u8; 32],
    pub units: usize,
    pub availability: Option<term_core::reservation::Interval>,
    pub assigned: u32,
    pub verifiable: u32,
    pub verifiable_bps: u32,
    pub selection: Selection,
    pub evidence: Evidence,
    pub sufficient: bool,
    pub class: ResourceClass,
    pub bucket: u8,
    pub streaming: bool,
}

#[derive(Debug, Serialize)]
pub struct StudyReport {
    pub history: Option<rollout::History>,
    pub batch: Option<BatchReport>,
    pub anchor: Option<anchor::Anchor>,
    pub assessment: Assessment,
    pub valid_until_ms: Option<u64>,
    pub registry_sha256: [u8; 32],
    pub rotated: bool,
    pub independent_sessions: bool,
    pub collected: bool,
    pub external_collection: bool,
    pub coverage: Option<Coverage>,
    pub version: u32,
    pub source: CaptureSource,
    pub synthetic: bool,
    pub study: [u8; 16],
    pub signer_sha256: [u8; 32],
    pub signatures_verified: bool,
    pub deidentified: bool,
    pub disjoint: bool,
    pub reference: Sample,
    pub holdout: Sample,
    pub holdout_end_ms: u64,
    pub policy_cap_bps: Option<u32>,
}

struct Verified {
    manifest: Manifest,
    source: CaptureSource,
    sample: Sample,
    stats: StudySample,
}

#[test]
fn capture_input_errors_identify_the_sample_without_disclosing_its_path() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("private-sample");
    let trust = trust::Trust::load(SecretKey::generate().public().as_bytes()).unwrap();
    for (role, option) in [
        (Role::Reference, "--reference"),
        (Role::Holdout, "--holdout"),
    ] {
        let missing = verified_input(&path, &trust, role).err().unwrap();
        assert_eq!(missing.kind(), io::ErrorKind::NotFound);
        assert!(missing.to_string().contains(option));
        std::fs::write(&path, b"{broken").unwrap();
        let damaged = verified_input(&path, &trust, role).err().unwrap();
        assert_eq!(damaged.kind(), io::ErrorKind::InvalidData);
        assert!(damaged.to_string().contains(option));
        assert!(!damaged.to_string().contains("private-sample"));
        std::fs::remove_file(&path).unwrap();
    }
}

fn verified_input(path: &Path, trust: &trust::Trust, role: Role) -> io::Result<Verified> {
    let option = match role {
        Role::Reference => "--reference",
        Role::Holdout => "--holdout",
    };
    verified(path, trust, role)
        .map_err(|error| io::Error::new(error.kind(), format!("{option}: {error}")))
}

fn verified(path: &Path, trust: &trust::Trust, role: Role) -> io::Result<Verified> {
    let bytes = read(path, LIMIT)?;
    let signed: Signed = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    // A signed input has exactly one byte representation, including nested
    // fields that a legacy deserializer might otherwise ignore.
    if serde_json::to_vec(&signed)? != bytes {
        return Err(invalid());
    }
    let Signed {
        capture,
        manifest,
        signature,
        proof,
    } = signed;
    source::verify(trust, proof, &manifest, capture.payload.source)?;
    let (signer_sha256, origin) = trust.verify(&manifest, capture.payload.source, &signature)?;
    if manifest.role != role {
        return Err(invalid());
    }
    let c = validate(capture)?.0;
    manifest.check(&c)?;
    let stats = c
        .payload
        .history
        .study_sample(manifest.target)
        .ok_or_else(invalid)?;
    let StudySample {
        cohort,
        assigned,
        evidence,
        ..
    } = stats;
    let distinct_sessions = manifest
        .origin
        .as_ref()
        .map(|o| o.sessions.iter().collect::<BTreeSet<_>>().len());
    let sufficient = evidence.paired >= 8
        && evidence.paired * 5 >= assigned * 4
        && evidence
            .ipw
            .is_some_and(|ci| ci.effective_milli >= 8000 && ci.bootstrap.is_some())
        && (origin.is_none()
            || evidence.cluster.is_some_and(|c| {
                c.independent(evidence.samples)
                    && c.interval
                        .is_some_and(|i| i.effective_milli >= 8000 && i.bootstrap.is_some())
            }));
    let sample = Sample {
        availability: if manifest.collection == Some(2) {
            stats.availability
        } else {
            None
        },
        verifiable: stats.verifiable,
        verifiable_bps: (stats.verifiable * 10000)
            .checked_div(assigned)
            .unwrap_or(0),
        selection: Selection::from_sample(&stats),
        origin,
        signer_sha256,
        distinct_sessions,
        sha256: c.sha256,
        units: manifest.units.len(),
        assigned,
        evidence,
        sufficient,
        class: cohort.class,
        bucket: cohort.bucket,
        streaming: cohort.streaming,
        cohort,
    };
    Ok(Verified {
        manifest,
        source: c.payload.source,
        sample,
        stats,
    })
}

/// The trusted key comes from a separate operator-controlled path. Local
/// aliases are never compared across files. The study names one deployment.
pub fn validate_study(
    reference: &Path,
    holdout: &Path,
    public_key: &Path,
) -> io::Result<StudyReport> {
    validate_inner(reference, holdout, public_key, None, &[])
}

pub fn validate_pinned_study(
    reference: &Path,
    holdout: &Path,
    registry: &Path,
    authority_key: &Path,
    root: &Path,
) -> io::Result<StudyReport> {
    validate_inner(
        reference,
        holdout,
        registry,
        Some((root, authority_key, None)),
        &[],
    )
}

pub fn validate_witnessed_study(
    reference: &Path,
    holdout: &Path,
    registry: &Path,
    authority_key: &Path,
    root: &Path,
    witnesses: &Path,
) -> io::Result<StudyReport> {
    validate_inner(
        reference,
        holdout,
        registry,
        Some((root, authority_key, Some(witnesses))),
        &[],
    )
}

pub fn validate_batches(
    reference: &Path,
    holdout: &Path,
    registry: &Path,
    authority: &Path,
    root: &Path,
    pins: &Path,
    extra: &[BatchPair],
) -> io::Result<StudyReport> {
    validate_inner(
        reference,
        holdout,
        registry,
        Some((root, authority, Some(pins))),
        extra,
    )
}

pub(crate) fn issuer_unchanged(key: &Path, expected: [u8; 32]) -> bool {
    key_bytes(key).is_ok_and(|v| <[u8; 32]>::from(Sha256::digest(*v)) == expected)
}

fn validate_inner(
    reference: &Path,
    holdout: &Path,
    public_key: &Path,
    pin: Option<(&Path, &Path, Option<&Path>)>,
    extra: &[BatchPair],
) -> io::Result<StudyReport> {
    let (reference_path, holdout_path) = (reference, holdout);
    let registry = read(public_key, 65536)?;
    let registry_sha256 = Sha256::digest(&registry).into();
    let (trust, anchor) = if let Some((root, key, pins)) = pin {
        let (trust, proof) = anchor::pin(root, key, &registry, pins)?;
        (trust, Some(proof))
    } else {
        (trust::Trust::load(&registry)?, None)
    };
    let Verified {
        manifest: a,
        source,
        sample: reference,
        stats: left,
    } = verified_input(reference, &trust, Role::Reference)?;
    let Verified {
        manifest: b,
        source: other,
        sample: holdout,
        stats: right,
    } = verified_input(holdout, &trust, Role::Holdout)?;
    let coverage = if let (Some(x), Some(y)) = (&a.origin, &b.origin) {
        let sessions: BTreeSet<_> = x.sessions.iter().collect();
        if y.sessions.iter().any(|id| sessions.contains(id)) || x.signed_at_ms > b.start_ms {
            return Err(invalid());
        }
        Some(left.coverage(&right))
    } else {
        None
    };
    let seen: BTreeSet<_> = a.units.iter().collect();
    if a.study != b.study
        || a.collection != b.collection
        || source != other
        || a.end_ms > b.start_ms
        || a.payload_sha256 == b.payload_sha256
        || b.units.iter().any(|v| seen.contains(v))
        || reference.class != holdout.class
        || reference.bucket != holdout.bucket
        || reference.streaming != holdout.streaming
    {
        return Err(invalid());
    }
    let synthetic = source == CaptureSource::Synthetic;
    let independent_sessions = coverage.as_ref().is_some_and(|c| c.weak_blocks == 0)
        && reference.sufficient
        && holdout.sufficient;
    let assessment = Assessment::evaluate(&reference, &holdout, coverage.as_ref());
    let valid_until_ms = if let Some(seal) = &anchor {
        let now = anchor::now()?;
        let until = seal
            .expires_at_ms
            .min(a.start_ms.saturating_add(MODEL_TTL_MS));
        if now >= until || b.origin.as_ref().is_none_or(|o| o.signed_at_ms > now) {
            return Err(invalid());
        }
        Some(until)
    } else {
        None
    };
    let mut batch = batch::evaluate(
        (&a, &reference),
        (&b, &holdout),
        coverage.as_ref(),
        extra,
        &trust,
        source,
    )?;
    let history = match (
        pin,
        anchor.as_ref().and_then(|a| a.consensus.as_ref()),
        &batch,
    ) {
        (Some((root, _, _)), Some(view), Some(current)) => {
            let inputs = std::iter::once((reference_path, holdout_path)).chain(
                extra
                    .iter()
                    .map(|pair| (pair.reference.as_path(), pair.holdout.as_path())),
            );
            rollout::evaluate(
                root,
                &view.history,
                current,
                inputs,
                &trust,
                source,
                view.remote,
            )?
        }
        _ => None,
    };
    if let Some(b) = &mut batch {
        b.distinct = Default::default();
    }
    // Signature and cluster evaluation may overlap a rotation. Re-read the
    // pinned bytes before releasing a report or handing a cap to dispatch.
    if let Some((root, key, Some(pins))) = pin {
        let sealed = anchor.as_ref().ok_or_else(invalid)?;
        let state = sealed.consensus.as_ref().ok_or_else(invalid)?;
        let mut files = state.files;
        if !issuer_unchanged(key, sealed.authority_sha256)
            || read(public_key, 65536)? != registry
            || witnesses_unchanged(root, pins, state.snapshot, &mut files, synthetic) != Some(true)
        {
            return Err(io::Error::other("capture trust changed during validation"));
        }
    }
    // Offline validation never authorizes a live route.
    let policy_cap_bps = None;
    Ok(StudyReport {
        version: 8,
        history,
        holdout_end_ms: batch.as_ref().map_or(b.end_ms, |v| v.end_ms),
        batch,
        collected: a.collection.is_some(),
        external_collection: a.collection == Some(2),
        anchor,
        assessment,
        valid_until_ms,
        registry_sha256,
        rotated: reference.signer_sha256 != holdout.signer_sha256,
        coverage,
        independent_sessions,
        source,
        synthetic,
        study: a.study,
        signer_sha256: holdout.signer_sha256,
        signatures_verified: true,
        deidentified: true,
        disjoint: true,
        reference,
        holdout,

        policy_cap_bps,
    })
}
