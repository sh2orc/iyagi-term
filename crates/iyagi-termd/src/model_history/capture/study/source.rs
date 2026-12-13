//! Bind the redacted capture to a local journal before export of the proof.
//! File-local cohort aliases alone do not identify a deployment.
use super::*;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Proof {
    deployment_sha256: [u8; 32],
    signature: Signature,
}

pub(crate) fn deployment(
    study: [u8; 16],
    key: ModelKey,
    class: ResourceClass,
    revision: ModelRevision,
) -> io::Result<[u8; 32]> {
    let mut hash = Sha256::new();
    hash.update(b"iyagi/deployment/v1\0");
    hash.update(study);
    hash.update(serde_json::to_vec(&(key, class, revision))?);
    Ok(hash.finalize().into())
}

fn message(m: &Manifest, source: CaptureSource, scope: [u8; 32]) -> io::Result<Vec<u8>> {
    let mut bytes = b"iyagi/journal-origin/v1\0".to_vec();
    serde_json::to_writer(&mut bytes, &(source, scope, m))?;
    Ok(bytes)
}

pub(super) fn attest(root: &Path, key: &Path, m: &mut Manifest, c: &Envelope) -> io::Result<Proof> {
    let journal = Journal::read(root)?.1.ok_or_else(invalid)?;
    let signer = SecretKey::from_bytes(&*key_bytes(key)?);
    attest_snapshot(&journal, &signer, m, c)
}

pub(super) fn attest_snapshot(
    journal: &ModelHistory,
    signer: &SecretKey,
    m: &mut Manifest,
    c: &Envelope,
) -> io::Result<Proof> {
    let original = journal.study_sample(m.target).ok_or_else(invalid)?;
    let sessions = journal
        .study_sessions(m.start_ms, m.end_ms)
        .ok_or_else(invalid)?;
    let history = journal.deidentified().ok_or_else(invalid)?;
    if serde_json::to_vec(&history)? != serde_json::to_vec(&c.payload.history)? {
        return Err(invalid());
    }
    let origin = m.origin.as_mut().ok_or_else(invalid)?;
    if origin.signed_at_ms > anchor::now()? {
        return Err(invalid());
    }
    // The same local session cannot be renamed across windows or rotations.
    for (tag, id) in origin.sessions.iter_mut().zip(sessions) {
        let mut msg = b"iyagi/source-session/v1\0".to_vec();
        msg.extend_from_slice(&m.study);
        msg.extend_from_slice(&id);
        tag.copy_from_slice(&Sha256::digest(signer.sign(&msg).to_bytes())[..16]);
    }
    m.check(c)?;
    let cohort = original.cohort;
    let key = ModelKey::route(cohort.provider, cohort.model, cohort.streaming, 0)
        .with_input_profile(cohort.bucket, cohort.streaming)
        .ok_or_else(invalid)?;
    let deployment_sha256 = deployment(m.study, key, cohort.class, cohort.revision)?;
    let signature = signer.sign(&message(m, c.payload.source, deployment_sha256)?);
    Ok(Proof {
        deployment_sha256,
        signature,
    })
}

pub(super) fn verify(
    trust: &trust::Trust,
    proof: Option<Proof>,
    m: &Manifest,
    source: CaptureSource,
) -> io::Result<()> {
    let seal = match trust {
        trust::Trust::Registry(r) => r.seal.as_ref(),
        trust::Trust::Legacy(_) => None,
    };
    match (seal, proof) {
        (None, None) => Ok(()),
        (Some(s), Some(p)) if s.deployment_sha256 == p.deployment_sha256 => {
            PublicKey::from_bytes(&s.source_public_key)
                .map_err(|_| invalid())?
                .verify(&message(m, source, p.deployment_sha256)?, &p.signature)
                .map_err(|_| invalid())
        }
        _ => Err(invalid()),
    }
}
