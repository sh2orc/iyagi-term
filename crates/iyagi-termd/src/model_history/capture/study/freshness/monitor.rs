//! Each witness independently fetches and verifies the other signed chains.
//! Neither the feed publisher nor the prover can invent peer agreement.
use super::*;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Observation {
    signer: Hash,
    seen: u8,
    at_ms: u64,
    signature: Signature,
}
fn message(subject: &Subject, seen: u8, at: u64) -> io::Result<Vec<u8>> {
    let mut bytes = b"iyagi/witness-observation/v1\0".to_vec();
    serde_json::to_writer(&mut bytes, &(subject, seen, at))?;
    Ok(bytes)
}

pub fn monitor_witnesses(
    root: &Path,
    pins: &Path,
    seed: &Path,
    source: CaptureSource,
    output: &Path,
) -> io::Result<()> {
    let signer = SecretKey::from_bytes(&*key_bytes(seed)?);
    let (subject, seen) = anchor::observed_head(root, pins, source)?;
    let at_ms = anchor::now()?;
    let obs = Observation {
        signer: *signer.public().as_bytes(),
        seen,
        at_ms,
        signature: signer.sign(&message(&subject, seen, at_ms)?),
    };
    obs.index(&subject)?;
    persist(output, &serde_json::to_vec(&obs)?)
}

impl Observation {
    fn index(&self, subject: &Subject) -> io::Result<usize> {
        let public = PublicKey::from_bytes(&self.signer).map_err(|_| invalid())?;
        let i = subject
            .witnesses
            .iter()
            .position(|id| *id == trust::fingerprint(&public))
            .ok_or_else(invalid)?;
        if subject.witnesses.len() != 3
            || self.seen > 7
            || self.seen.count_ones() < 2
            || self.seen & (1 << i) == 0
        {
            return Err(invalid());
        }
        public
            .verify(&message(subject, self.seen, self.at_ms)?, &self.signature)
            .map_err(|_| invalid())?;
        Ok(i)
    }
}
pub(super) fn expiry(status: &Status, issued: u64) -> io::Result<u64> {
    if status.observations.is_empty()
        && (status.subject.source == CaptureSource::Synthetic || status.revoked)
    {
        return Ok(u64::MAX);
    }
    if !(2..=3).contains(&status.observations.len()) {
        return Err(invalid());
    }
    let mut seen = [0u8; 3];
    let mut expires = u64::MAX;
    for obs in &status.observations {
        let i = obs.index(&status.subject)?;
        if seen[i] != 0 || obs.at_ms > issued {
            return Err(invalid());
        }
        seen[i] = obs.seen;
        expires = expires.min(obs.at_ms.saturating_add(MAX_LAG));
    }
    let mutual = (0..3).any(|i| (0..i).any(|j| seen[i] & (1 << j) != 0 && seen[j] & (1 << i) != 0));
    if !mutual || issued >= expires {
        return Err(io::Error::other("missing fresh reciprocal observations"));
    }
    Ok(expires)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn synthetic_views_need_reciprocal_distinct_fresh_signatures() {
        let keys = [0; 3].map(|_| SecretKey::generate());
        let subject = Subject {
            study: [1; 16],
            source: CaptureSource::Synthetic,
            generation: 1,
            checkpoint: [2; 32],
            witnesses: keys
                .iter()
                .map(|k| trust::fingerprint(&k.public()))
                .collect(),
        };
        let obs = |i: usize, seen| Observation {
            signer: *keys[i].public().as_bytes(),
            seen,
            at_ms: 1000,
            signature: keys[i].sign(&message(&subject, seen, 1000).unwrap()),
        };
        let mut status = Status {
            version: 1,
            feed: None,
            subject: subject.clone(),
            observations: vec![obs(0, 3), obs(1, 3)],
            through_ms: 1000,
            last_revocation: None,
            revoked: false,
        };
        assert_eq!(expiry(&status, 1100).unwrap(), 9000);
        assert!(expiry(&status, 9000).is_err());
        status.observations[1] = obs(0, 3);
        assert!(expiry(&status, 1100).is_err());
        status.observations[1] = obs(1, 6);
        assert!(expiry(&status, 1100).is_err());
        status.observations[1] = obs(1, 3);
        status.subject.checkpoint = [0; 32];
        assert!(expiry(&status, 1100).is_err());
    }
}
