//! The registry is operator-pinned, never accepted from the signed bundle.
//! A retired key verifies only its original epoch. Revocation invalidates
//! that key's earlier signatures as well.
use super::*;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Origin {
    pub(super) collector_id: [u8; 16],
    pub(super) key_id: [u8; 32],
    pub(super) signed_at_ms: u64,
    pub(super) sessions: Vec<[u8; 16]>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Registry {
    pub(super) version: u32,
    pub(super) generation: u64,
    pub(super) collector_id: [u8; 16],
    pub(super) study: [u8; 16],
    pub(super) source: CaptureSource,
    pub(super) keys: Vec<Epoch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) seal: Option<anchor::Seal>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Epoch {
    pub(super) key_id: [u8; 32],
    pub(super) public_key: [u8; 32],
    pub(super) valid_from_ms: u64,
    pub(super) valid_until_ms: u64,
    pub(super) revoked_at_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct Provenance {
    pub collector_id: [u8; 16],
    pub key_id: [u8; 32],
    pub generation: u64,
    pub epoch: usize,
    pub valid_from_ms: u64,
    pub valid_until_ms: u64,
    pub signed_at_ms: u64,
    pub revoked_at_ms: Option<u64>,
}

pub(super) fn fingerprint(key: &PublicKey) -> [u8; 32] {
    Sha256::digest(key.as_bytes()).into()
}

impl Origin {
    pub(super) fn check(&self, m: &Manifest, c: &Envelope) -> io::Result<()> {
        if self.collector_id == [0; 16]
            || self.key_id == [0; 32]
            || self.signed_at_ms < m.end_ms
            || self.signed_at_ms - m.end_ms >= MODEL_TTL_MS
            || self.sessions.contains(&[0; 16])
            || !c.payload.history.session_partition_matches(&self.sessions)
        {
            return Err(invalid());
        }
        Ok(())
    }

    pub(super) fn redact(&mut self, study: [u8; 16], signer: &SecretKey) -> io::Result<()> {
        if self.key_id != fingerprint(&signer.public()) {
            return Err(invalid());
        }
        for s in &mut self.sessions {
            blind(b"session", study, s);
        }
        Ok(())
    }
}

// Random, high-entropy collection IDs only. Session equality must survive
// rotation. The signed manifest authenticates the study-scoped tags.
pub(super) fn blind(domain: &[u8], study: [u8; 16], tag: &mut [u8; 16]) {
    let mut hash = Sha256::new();
    hash.update(b"iyagi/study-tag/v2\0");
    hash.update(domain);
    hash.update(study);
    hash.update(*tag);
    tag.copy_from_slice(&hash.finalize()[..16]);
}

pub(super) enum Trust {
    Legacy(PublicKey),
    Registry(Box<Registry>),
}
impl Trust {
    pub(super) fn load(bytes: &[u8]) -> io::Result<Self> {
        if let Ok(raw) = <&[u8; 32]>::try_from(bytes) {
            return Ok(Self::Legacy(
                PublicKey::from_bytes(raw).map_err(|_| invalid())?,
            ));
        }
        let r: Registry = serde_json::from_slice(bytes).map_err(|_| invalid())?;
        if r.version != 1 || r.seal.is_some() {
            return Err(invalid());
        }
        Self::check(&r)?;
        Ok(Self::Registry(Box::new(r)))
    }
    pub(super) fn check(r: &Registry) -> io::Result<()> {
        if r.study == [0; 16]
            || r.collector_id == [0; 16]
            || r.generation == 0
            || r.keys.is_empty()
            || r.keys.len() > 64
        {
            return Err(invalid());
        }
        let mut seen = BTreeSet::new();
        let mut previous = 0;
        for k in &r.keys {
            let key = PublicKey::from_bytes(&k.public_key).map_err(|_| invalid())?;
            if fingerprint(&key) != k.key_id
                || !seen.insert(k.key_id)
                || k.valid_from_ms < previous
                || k.valid_from_ms >= k.valid_until_ms
            {
                return Err(invalid());
            }
            previous = k.valid_until_ms;
        }
        Ok(())
    }

    pub(super) fn verify(
        &self,
        m: &Manifest,
        source: CaptureSource,
        sig: &Signature,
    ) -> io::Result<([u8; 32], Option<Provenance>)> {
        let (key, proof) = match (self, &m.origin) {
            (Self::Legacy(key), None) => (*key, None),
            (Self::Registry(r), Some(o)) => {
                if r.collector_id != o.collector_id || r.study != m.study || r.source != source {
                    return Err(invalid());
                }
                let (i, k) = r
                    .keys
                    .iter()
                    .enumerate()
                    .find(|(_, k)| k.key_id == o.key_id)
                    .ok_or_else(invalid)?;
                if k.revoked_at_ms.is_some()
                    || m.start_ms < k.valid_from_ms
                    || o.signed_at_ms >= k.valid_until_ms
                {
                    return Err(invalid());
                }
                let key = PublicKey::from_bytes(&k.public_key).map_err(|_| invalid())?;
                (
                    key,
                    Some(Provenance {
                        collector_id: o.collector_id,
                        key_id: o.key_id,
                        generation: r.generation,
                        epoch: i,
                        signed_at_ms: o.signed_at_ms,
                        valid_from_ms: k.valid_from_ms,
                        valid_until_ms: k.valid_until_ms,
                        revoked_at_ms: k.revoked_at_ms,
                    }),
                )
            }
            _ => return Err(invalid()),
        };
        key.verify(&m.message()?, sig).map_err(|_| invalid())?;
        Ok((fingerprint(&key), proof))
    }
}
