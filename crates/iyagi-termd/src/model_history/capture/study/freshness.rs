//! Nonce-bound external freshness. The server reads its own current status;
//! a client never supplies a checkpoint for the server to endorse.
use super::*;
use rand::RngCore;
mod feed;
mod monitor;
pub use feed::publish_revocations;
pub use monitor::monitor_witnesses;
use std::time::Duration;

type Hash = [u8; 32];
const MAX_LAG: u64 = 8000;
const LIFE: u64 = 6000;
const LIMIT_BYTES: u64 = 8192;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Prover {
    pub(super) endpoint: String,
    pub(super) tls: Option<transport::Tls>,
    public_key: Hash,
}
impl Prover {
    pub(super) fn validate(&self) -> io::Result<()> {
        PublicKey::from_bytes(&self.public_key).map_err(|_| invalid())?;
        let u = reqwest::Url::parse(&self.endpoint).map_err(|_| invalid())?;
        let local = matches!(u.host_str(), Some("127.0.0.1" | "[::1]"));
        if !(u.scheme() == "https" || (local && u.scheme() == "http"))
            || u.host().is_none()
            || !u.username().is_empty()
            || u.password().is_some()
            || u.fragment().is_some()
            || u.query().is_some()
        {
            return Err(invalid());
        }
        Ok(())
    }
    pub(super) fn id(&self) -> Hash {
        Sha256::digest(self.public_key).into()
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Subject {
    pub(super) study: [u8; 16],
    pub(super) source: CaptureSource,
    pub(super) generation: u64,
    pub(super) checkpoint: Hash,
    pub(super) witnesses: Vec<Hash>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Challenge {
    version: u32,
    study: [u8; 16],
    source: CaptureSource,
    nonce: Hash,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    published_ms: u64,
    applied_ms: u64,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Status {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    observations: Vec<monitor::Observation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    feed: Option<feed::Seal>,
    version: u32,
    subject: Subject,
    revoked: bool,
    through_ms: u64,
    last_revocation: Option<Change>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Statement {
    status: Status,
    issued_ms: u64,
    nonce: Hash,
}
impl Statement {
    fn message(&self) -> io::Result<Vec<u8>> {
        let mut buf = b"iyagi/freshness/v1\0".to_vec();
        serde_json::to_writer(&mut buf, self)?;
        Ok(buf)
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Response {
    statement: Statement,
    signature: Signature,
}

fn sign(req: Challenge, status: Status, key: &SecretKey, issued_ms: u64) -> io::Result<Response> {
    if req.version != 1
        || status.version != 1
        || req.nonce == [0; 32]
        || req.study != status.subject.study
        || req.source != status.subject.source
    {
        return Err(invalid());
    }
    let statement = Statement {
        status,
        issued_ms,
        nonce: req.nonce,
    };
    let signature = key.sign(&statement.message()?);
    Ok(Response {
        statement,
        signature,
    })
}

/// Reference prover for a TLS front end. Only the trusted server owns this
/// state file and seed. A stale status stays stale even under a new nonce.
pub fn prove_freshness(state: &Path, seed: &Path, request: &[u8]) -> io::Result<Vec<u8>> {
    if request.len() > LIMIT_BYTES as usize {
        return Err(invalid());
    }
    let status: Status =
        serde_json::from_slice(&read(state, LIMIT_BYTES)?).map_err(|_| invalid())?;
    let req = serde_json::from_slice(request).map_err(|_| invalid())?;
    let key = SecretKey::from_bytes(&*key_bytes(seed)?);
    Ok(serde_json::to_vec(&sign(
        req,
        status,
        &key,
        anchor::now()?,
    )?)?)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    salt: Hash,
    received_ms: u64,
    response: Response,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Freshness {
    pub generation: u64,
    pub checkpoint: Hash,
    pub received_ms: u64,
    pub expires_ms: u64,
    pub watermark_age_ms: u64,
    pub revocation_delay_ms: Option<u64>,
    pub availability_lower_bps: Option<u32>,
    pub verifiable_bps: u32,
    pub policy_cap_bps: Option<u32>,
    pub synthetic: bool,
}

pub(crate) struct Probe {
    checkpoints: Vec<Hash>,
    batch: Hash,
    feed: Option<Hash>,
    prover: Prover,
    subject: Subject,
    until: u64,
    verifiable: u32,
    availability: Option<u32>,
    base: Option<u32>,
}

impl StudyReport {
    pub(crate) fn probe(&self) -> io::Result<Probe> {
        let consensus = self
            .anchor
            .as_ref()
            .and_then(|a| a.consensus.as_ref())
            .ok_or_else(invalid)?;
        let last = consensus.history.last().ok_or_else(invalid)?;
        if consensus.witnesses.len() != 3 || consensus.agreeing < 2 || !self.collected {
            return Err(invalid());
        }
        let subject = Subject {
            study: self.study,
            source: self.source,
            generation: last.generation,
            checkpoint: last.checkpoint,
            witnesses: consensus.witnesses.clone(),
        };
        let operational = !self.synthetic && self.source == CaptureSource::Operational;
        let feed = last.verifiers.and_then(|v| v.feed);
        if operational && (!self.external_collection || !consensus.remote || feed.is_none()) {
            return Err(io::Error::other(
                "operational dispatch requires remote witnesses and an external collection",
            ));
        }
        let batch = self.batch.as_ref().ok_or_else(invalid)?;
        let history = self
            .history
            .as_ref()
            .filter(|h| operational && h.operational && h.max_share_bps > 0);
        let availability = history.and_then(|h| h.availability_bps);
        Ok(Probe {
            checkpoints: history.map(|h| h.checkpoints.clone()).unwrap_or_default(),
            batch: batch.digest,
            feed,
            availability,
            prover: consensus.prover.clone().ok_or_else(invalid)?,
            subject,
            until: self.valid_until_ms.ok_or_else(invalid)?,
            verifiable: history
                .and_then(|h| h.verifiable_bps)
                .unwrap_or(batch.verifiable_bps),
            base: history.and_then(|h| h.quality_bps),
        })
    }

    /// Re-evaluate at the recorded receive time. There is no path from this
    /// offline result to a live gate.
    pub fn replay_freshness(&self, path: &Path) -> io::Result<Freshness> {
        let record: Record =
            serde_json::from_slice(&read(path, LIMIT_BYTES)?).map_err(|_| invalid())?;
        let probe = self.probe()?;
        probe.check(&record, probe.nonce(record.salt))
    }

    pub fn record_freshness(&self, output: &Path) -> io::Result<Freshness> {
        let probe = self.probe()?;
        let (record, metrics) = probe.fetch(None)?;
        persist(output, &serde_json::to_vec(&record)?)?;
        Ok(metrics)
    }
}

impl Probe {
    fn nonce(&self, salt: Hash) -> Hash {
        Sha256::new()
            .chain_update(b"iyagi/batch-challenge/v1\0")
            .chain_update(self.batch)
            .chain_update(salt)
            .finalize()
            .into()
    }
    pub(crate) fn current(&self, root: &Path) -> bool {
        anchor::current(root, &self.subject, &self.checkpoints).is_ok()
    }
    fn check(&self, record: &Record, nonce: Hash) -> io::Result<Freshness> {
        self.verify(record, nonce, None)
    }
    fn verify(&self, record: &Record, nonce: Hash, live: Option<&Path>) -> io::Result<Freshness> {
        let s = &record.response.statement;
        PublicKey::from_bytes(&self.prover.public_key)
            .map_err(|_| invalid())?
            .verify(&s.message()?, &record.response.signature)
            .map_err(|_| invalid())?;
        let t = &s.status;
        let now = record.received_ms;
        if s.nonce != nonce
            || nonce == [0; 32]
            || t.version != 1
            || t.subject != self.subject
            || s.issued_ms > now
            || t.through_ms > s.issued_ms
        {
            return Err(invalid());
        }
        if let Some(id) = self.feed {
            feed::verify(t, id)?;
            if let Some(root) = live.filter(|_| t.subject.source == CaptureSource::Operational) {
                feed::observe(root, t)?;
            }
        } else if self.subject.source == CaptureSource::Operational || t.feed.is_some() {
            return Err(invalid());
        }
        if t.revoked {
            return Err(io::Error::other("revoked checkpoint"));
        }
        let expires_ms = self
            .until
            .min(monitor::expiry(t, s.issued_ms)?)
            .min(s.issued_ms.saturating_add(LIFE))
            .min(t.through_ms.saturating_add(MAX_LAG));
        if now >= expires_ms {
            return Err(io::Error::other("stale freshness proof"));
        }
        let delay = match &t.last_revocation {
            Some(change) if change.applied_ms <= t.through_ms => Some(
                change
                    .applied_ms
                    .checked_sub(change.published_ms)
                    .ok_or_else(invalid)?,
            ),
            None => None,
            _ => return Err(invalid()),
        };
        let age = now - t.through_ms;
        let lag = age.max(delay.unwrap_or_default());
        let policy_cap_bps = if self.subject.source == CaptureSource::Synthetic {
            None
        } else {
            self.base
                .zip(self.availability)
                .map(|(base, up)| adjusted_cap(base, self.verifiable, lag) * up / 10000)
        };
        Ok(Freshness {
            generation: self.subject.generation,
            checkpoint: self.subject.checkpoint,
            received_ms: now,
            expires_ms,
            watermark_age_ms: age,
            revocation_delay_ms: delay,
            availability_lower_bps: self.availability,
            verifiable_bps: self.verifiable,
            policy_cap_bps,
            synthetic: self.subject.source == CaptureSource::Synthetic,
        })
    }

    fn fetch(&self, live: Option<&Path>) -> io::Result<(Record, Freshness)> {
        self.prover.validate()?;
        let mut salt = [0; 32];
        rand::thread_rng().fill_bytes(&mut salt);
        let nonce = self.nonce(salt);
        let req = Challenge {
            version: 1,
            study: self.subject.study,
            source: self.subject.source,
            nonce,
        };
        let data = if let Some(tls) = &self.prover.tls {
            tls.request(
                &self.prover.endpoint,
                Some(serde_json::to_vec(&req)?),
                LIMIT_BYTES,
            )?
        } else {
            if self.subject.source != CaptureSource::Synthetic {
                return Err(invalid());
            }
            let client = reqwest::blocking::Client::builder()
                .timeout(Duration::from_millis(1500))
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .build()
                .map_err(|_| invalid())?;
            let response = client
                .post(&self.prover.endpoint)
                .json(&req)
                .send()
                .map_err(|_| invalid())?;
            transport::bounded(response, LIMIT_BYTES)?
        };
        let record = Record {
            salt,
            response: serde_json::from_slice(&data).map_err(|_| invalid())?,
            received_ms: anchor::now()?,
        };
        let metrics = self.verify(&record, nonce, live)?;
        Ok((record, metrics))
    }
    pub(crate) fn fresh(&self, root: &Path) -> io::Result<Freshness> {
        self.fetch(Some(root)).map(|(_, result)| result)
    }
}

fn adjusted_cap(base: u32, verifiable: u32, lag: u64) -> u32 {
    if lag >= MAX_LAG || verifiable < 8000 {
        return 0;
    }
    let bound = base * verifiable / 10000;
    if lag > 2000 {
        bound.min(3499)
    } else {
        bound
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn verifiability_and_revocation_lag_can_only_tighten_policy() {
        assert_eq!(adjusted_cap(8000, 9000, 2000), 7200);
        assert_eq!(adjusted_cap(8000, 7999, 1), 0);
        assert_eq!(adjusted_cap(8000, 9000, 2001), 3499);
        assert_eq!(adjusted_cap(2000, 9000, 3000), 1800);
        assert_eq!(adjusted_cap(9000, 10000, 8000), 0);
    }

    #[test]
    fn stale_forked_revoked_or_replayed_proof_is_rejected() {
        let signer = SecretKey::generate();
        let subject = Subject {
            study: [7; 16],
            source: CaptureSource::Synthetic,
            generation: 4,
            checkpoint: [9; 32],
            witnesses: vec![[1; 32], [2; 32], [3; 32]],
        };
        let mut probe = Probe {
            checkpoints: vec![],
            batch: [7; 32],
            feed: None,
            prover: Prover {
                public_key: *signer.public().as_bytes(),
                endpoint: "https://proof.invalid".into(),
                tls: None,
            },
            subject: subject.clone(),
            until: 20000,
            verifiable: 10000,
            availability: None,
            base: Some(10000),
        };
        let challenge = || Challenge {
            version: 1,
            study: subject.study,
            source: subject.source,
            nonce: [5; 32],
        };
        let record = |through, revoked| Record {
            salt: [8; 32],
            received_ms: 10000,
            response: sign(
                challenge(),
                Status {
                    observations: vec![],
                    feed: None,
                    version: 1,
                    subject: subject.clone(),
                    revoked,
                    through_ms: through,
                    last_revocation: None,
                },
                &signer,
                9900,
            )
            .unwrap(),
        };
        let good = record(9800, false);
        assert!(probe
            .check(&good, [5; 32])
            .unwrap()
            .policy_cap_bps
            .is_none());
        assert!(probe.check(&good, [6; 32]).is_err());
        assert!(probe.check(&record(2000, false), [5; 32]).is_err());
        assert!(probe.check(&record(9800, true), [5; 32]).is_err());
        let mut expired = record(9800, false);
        expired.received_ms = 15900;
        assert!(probe.check(&expired, [5; 32]).is_err());
        let mut forged = record(9800, false);
        forged.response.statement.status.through_ms = 9801;
        assert!(probe.check(&forged, [5; 32]).is_err());
        probe.subject.checkpoint = [0; 32];
        assert!(probe.check(&good, [5; 32]).is_err());
    }
}
