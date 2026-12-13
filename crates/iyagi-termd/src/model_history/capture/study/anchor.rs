//! The authority is pinned outside the registry. A verified generation is
//! durable even when it revokes the key needed to verify this study.
use super::*;
mod witness;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use trust::{fingerprint, Registry, Trust};
pub(crate) use witness::matches;
pub(super) use witness::observed_head;
pub(super) use witness::Generation;
pub use witness::{recover_witness, witness_registry};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Seal {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rollout: Option<rollout::Rollout>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    verifiers: Option<witness::Verifiers>,
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
    pub source_public_key: [u8; 32],
    pub deployment_sha256: [u8; 32],
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Certified {
    registry: Registry,
    signature: Signature,
}

#[derive(Debug, Serialize)]
pub struct Anchor {
    pub consensus: Option<witness::Consensus>,
    pub version: u32,
    pub generation: u64,
    pub authority_sha256: [u8; 32],
    pub source_key_sha256: [u8; 32],
    pub deployment_sha256: [u8; 32],
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
}

fn message(r: &Registry) -> io::Result<Vec<u8>> {
    let mut bytes = b"iyagi/collector-registry/v2\0".to_vec();
    serde_json::to_writer(&mut bytes, r)?;
    Ok(bytes)
}

pub fn certify_registry(input: &Path, authority_seed: &Path, output: &Path) -> io::Result<()> {
    let registry: Registry = serde_json::from_slice(&read(input, 65536)?).map_err(|_| invalid())?;
    let signer = SecretKey::from_bytes(&*key_bytes(authority_seed)?);
    let signature = signer.sign(&message(&registry)?);
    let bytes = serde_json::to_vec(&Certified {
        registry,
        signature,
    })?;
    authenticate(&bytes, &signer.public())?;
    persist(output, &bytes)
}

fn authenticate(bytes: &[u8], authority: &PublicKey) -> io::Result<Registry> {
    let signed: Certified = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    if bytes.len() > 65536 || serde_json::to_vec(&signed)? != bytes {
        return Err(invalid());
    }
    let r = signed.registry;
    authority
        .verify(&message(&r)?, &signed.signature)
        .map_err(|_| invalid())?;
    let seal = r.seal.as_ref().ok_or_else(invalid)?;
    let source = PublicKey::from_bytes(&seal.source_public_key).map_err(|_| invalid())?;
    if r.version != 2
        || seal.deployment_sha256 == [0; 32]
        || source == *authority
        || seal.expires_at_ms <= seal.issued_at_ms
        || seal.expires_at_ms - seal.issued_at_ms > MODEL_TTL_MS
        || r.keys.iter().any(|k| {
            k.public_key == seal.source_public_key
                || k.public_key == *authority.as_bytes()
                || k.revoked_at_ms.is_some_and(|at| at > seal.issued_at_ms)
        })
    {
        return Err(invalid());
    }
    Trust::check(&r)?;
    Ok(r)
}

fn successor(old: &Registry, new: &Registry) -> bool {
    let (Some(a), Some(b)) = (&old.seal, &new.seal) else {
        return false;
    };
    new.version >= old.version
        && new.generation > old.generation
        && b.issued_at_ms >= a.issued_at_ms
        && new.study == old.study
        && new.source == old.source
        && new.collector_id == old.collector_id
        && a.deployment_sha256 == b.deployment_sha256
        && new.keys.len() >= old.keys.len()
        && old.keys.iter().zip(&new.keys).all(|(x, y)| {
            x.key_id == y.key_id
                && x.valid_from_ms == y.valid_from_ms
                && y.valid_until_ms <= x.valid_until_ms
                && (x.revoked_at_ms.is_none() || x.revoked_at_ms == y.revoked_at_ms)
        })
}

pub(crate) fn now() -> io::Result<u64> {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|t| t.as_millis() as u64)
        .map_err(io::Error::other)
}

pub(super) const REVOCATION_TABLE: &str = "CREATE TABLE IF NOT EXISTS revocation_floor(
        checkpoint BLOB PRIMARY KEY, watermark INTEGER NOT NULL, applied INTEGER NOT NULL,
        revoked INTEGER NOT NULL, digest BLOB NOT NULL)";

// Serialize compare-and-advance across CLI invocations and the daemon.
// Retain the signed bytes, so corruption is never interpreted as a lower floor.
fn advance(
    root: &Path,
    r: &Registry,
    local: Option<(&PublicKey, &[u8])>,
    external: Option<(&[witness::Generation], &[[u8; 32]])>,
) -> io::Result<()> {
    let mut db =
        Connection::open(root.join("capture-authorities-v2.sqlite")).map_err(io::Error::other)?;
    db.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(io::Error::other)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(io::Error::other)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS authority(
        study BLOB NOT NULL, synthetic INTEGER NOT NULL, signed BLOB NOT NULL,
        PRIMARY KEY(study,synthetic));
        CREATE TABLE IF NOT EXISTS witnessed(
        study BLOB NOT NULL, synthetic INTEGER NOT NULL, head BLOB NOT NULL,
        PRIMARY KEY(study,synthetic))",
    )
    .map_err(io::Error::other)?;
    let synthetic = r.source == CaptureSource::Synthetic;
    let prev: Option<Vec<u8>> = tx
        .query_row(
            "SELECT signed FROM authority WHERE study=?1 AND synthetic=?2",
            params![r.study.as_slice(), synthetic],
            |row| row.get(0),
        )
        .optional()
        .map_err(io::Error::other)?;
    let floor: Option<Vec<u8>> = tx
        .query_row(
            "SELECT head FROM witnessed WHERE study=?1 AND synthetic=?2",
            params![r.study.as_slice(), synthetic],
            |row| row.get(0),
        )
        .optional()
        .map_err(io::Error::other)?;
    if let Some((history, witnesses)) = external {
        tx.execute_batch(REVOCATION_TABLE)
            .map_err(io::Error::other)?;
        // A prior v2 pin must occur on this chain. Bind the local watermark
        // to both external identities as well as the complete ancestry.
        let stamp = |g: &witness::Generation, ids: &[[u8; 32]]| {
            let mut h = Sha256::new();
            // Historical membership survives a signed external key rotation.
            let ids = g
                .verifiers
                .as_ref()
                .map_or(ids, |set| set.witnesses.as_slice());
            for id in ids {
                h.update(id);
            }
            h.update(g.checkpoint);
            <[u8; 32]>::from(h.finalize())
        };
        if let Some(raw) = prev {
            let digest = <[u8; 32]>::from(Sha256::digest(raw));
            if !history.iter().any(|v| v.registry_sha256 == digest) {
                return Err(io::Error::other(
                    "prior registry missing from witness history",
                ));
            }
        }
        // Retain the canonical generation record even after key rotation.
        // A different record for an archived generation is a fork.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS generation_history(
            study BLOB NOT NULL, synthetic INTEGER NOT NULL, generation BLOB NOT NULL,
            entry BLOB NOT NULL, PRIMARY KEY(study,synthetic,generation))",
        )
        .map_err(io::Error::other)?;
        for g in history {
            let entry = serde_json::to_vec(g)?;
            let generation = g.generation.to_be_bytes();
            let changed = tx
                .execute(
                    "INSERT OR IGNORE INTO generation_history VALUES(?1,?2,?3,?4)",
                    params![r.study.as_slice(), synthetic, generation.as_slice(), &entry],
                )
                .map_err(io::Error::other)?;
            if changed == 0 {
                let current:Vec<u8>=tx.query_row("SELECT entry FROM generation_history WHERE study=?1 AND synthetic=?2 AND generation=?3",
                    params![r.study.as_slice(),synthetic,generation.as_slice()],|row|row.get(0)).map_err(io::Error::other)?;
                if current != entry {
                    return Err(io::Error::other("conflicting archived generation"));
                }
            }
        }
        let head = stamp(history.last().ok_or_else(invalid)?, witnesses);
        if let Some(old) = floor {
            if old == head {
                return tx.commit().map_err(io::Error::other);
            }
            if !history.iter().any(|v| {
                stamp(v, witnesses).as_slice() == old
                    || (witnesses.len() == 3 && stamp(v, &witnesses[..2]).as_slice() == old)
            }) {
                return Err(io::Error::other(
                    "external generation ledger rollback or fork",
                ));
            }
        }
        tx.execute(
            "INSERT OR REPLACE INTO witnessed VALUES (?1,?2,?3)",
            params![r.study.as_slice(), synthetic, head.as_slice()],
        )
        .map_err(io::Error::other)?;
        return tx.commit().map_err(io::Error::other);
    }
    if floor.is_some() {
        return Err(io::Error::other(
            "external witnesses required for this study",
        ));
    }
    let (authority, bytes) = local.ok_or_else(invalid)?;
    if let Some(old) = prev {
        if bytes == old {
            return Ok(());
        }
        let previous = authenticate(&old, authority)?;
        if !successor(&previous, r)
            || previous.seal.as_ref().map(|s| s.source_public_key)
                != r.seal.as_ref().map(|s| s.source_public_key)
        {
            return Err(io::Error::other("stale or conflicting capture registry"));
        }
    }
    tx.execute(
        "INSERT OR REPLACE INTO authority VALUES (?1,?2,?3)",
        params![r.study.as_slice(), synthetic, bytes],
    )
    .map_err(io::Error::other)?;
    tx.commit().map_err(io::Error::other)
}

pub(super) fn pin(
    root: &Path,
    key: &Path,
    bytes: &[u8],
    pins: Option<&Path>,
) -> io::Result<(Trust, Anchor)> {
    let authority = PublicKey::from_bytes(&*key_bytes(key)?).map_err(|_| invalid())?;
    let r = authenticate(bytes, &authority)?;
    let seal = r.seal.as_ref().ok_or_else(invalid)?;
    let time = now()?;
    if time < seal.issued_at_ms {
        return Err(invalid());
    }
    let consensus = if let Some(path) = pins {
        Some(witness::confirm(root, path, &r, bytes, &authority)?)
    } else {
        advance(root, &r, Some((&authority, bytes)), None)?;
        None
    };
    // A newer expired revocation must still bar older generations.
    if time >= seal.expires_at_ms {
        return Err(io::Error::other("expired capture registry"));
    }
    let anchor = Anchor {
        consensus,
        version: r.version,
        generation: r.generation,
        authority_sha256: fingerprint(&authority),
        source_key_sha256: Sha256::digest(seal.source_public_key).into(),
        deployment_sha256: seal.deployment_sha256,
        issued_at_ms: seal.issued_at_ms,
        expires_at_ms: seal.expires_at_ms,
    };
    Ok((Trust::Registry(Box::new(r)), anchor))
}

pub(super) fn current(
    root: &Path,
    s: &freshness::Subject,
    checkpoints: &[[u8; 32]],
) -> io::Result<()> {
    let mut hash = Sha256::new();
    for id in &s.witnesses {
        hash.update(id);
    }
    hash.update(s.checkpoint);
    let expected = <[u8; 32]>::from(hash.finalize());
    let db = Connection::open_with_flags(
        root.join("capture-authorities-v2.sqlite"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(io::Error::other)?;
    let current: Vec<u8> = db
        .query_row(
            "SELECT head FROM witnessed WHERE study=?1 AND synthetic=?2",
            params![s.study.as_slice(), s.source == CaptureSource::Synthetic],
            |row| row.get(0),
        )
        .map_err(io::Error::other)?;
    if current != expected {
        return Err(io::Error::other("local witness checkpoint advanced"));
    }
    // A feed revocation observed for any contributing window survives a restart.
    let mut revoked = db
        .prepare("SELECT EXISTS(SELECT 1 FROM revocation_floor WHERE checkpoint=?1 AND revoked<>0)")
        .map_err(io::Error::other)?;
    for checkpoint in checkpoints {
        if revoked
            .query_row([checkpoint.as_slice()], |row| row.get::<_, bool>(0))
            .map_err(io::Error::other)?
        {
            return Err(io::Error::other("revoked rollout evidence"));
        }
    }
    Ok(())
}
