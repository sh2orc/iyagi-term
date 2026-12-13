//! The prover attests a nonce. A different key attests the revocation feed.
//! Only live observations can advance the per-checkpoint high water mark.
use super::*;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Seal {
    public_key: Hash,
    signature: Signature,
}

fn message(s: &Status) -> io::Result<Vec<u8>> {
    let mut bytes = b"iyagi/revocations/v1\0".to_vec();
    serde_json::to_writer(
        &mut bytes,
        &(
            s.version,
            &s.subject,
            s.revoked,
            s.through_ms,
            &s.last_revocation,
        ),
    )?;
    if !s.observations.is_empty() {
        serde_json::to_writer(&mut bytes, &s.observations)?;
    }
    Ok(bytes)
}

pub fn publish_revocations(input: &Path, feed_seed: &Path, output: &Path) -> io::Result<()> {
    let mut status: Status =
        serde_json::from_slice(&read(input, LIMIT_BYTES)?).map_err(|_| invalid())?;
    if status.version != 1
        || status.feed.is_some()
        || status.through_ms > anchor::now()?
        || status.subject.witnesses.len() != 3
        || status.subject.generation == 0
        || status
            .last_revocation
            .as_ref()
            .is_some_and(|c| c.applied_ms > status.through_ms || c.published_ms > c.applied_ms)
    {
        return Err(invalid());
    }
    monitor::expiry(&status, anchor::now()?)?;
    let signer = SecretKey::from_bytes(&*key_bytes(feed_seed)?);
    status.feed = Some(Seal {
        public_key: *signer.public().as_bytes(),
        signature: signer.sign(&message(&status)?),
    });
    let bytes = serde_json::to_vec(&status)?;
    if bytes.len() as u64 > LIMIT_BYTES {
        return Err(invalid());
    }
    persist(output, &bytes)
}

pub(super) fn verify(s: &Status, expected: Hash) -> io::Result<()> {
    let seal = s.feed.as_ref().ok_or_else(invalid)?;
    let key = PublicKey::from_bytes(&seal.public_key).map_err(|_| invalid())?;
    if trust::fingerprint(&key) != expected {
        return Err(invalid());
    }
    key.verify(&message(s)?, &seal.signature)
        .map_err(|_| invalid())
}

pub(super) fn observe(root: &Path, s: &Status) -> io::Result<()> {
    let db = rusqlite::Connection::open(root.join("capture-authorities-v2.sqlite"))
        .map_err(io::Error::other)?;
    db.busy_timeout(Duration::from_millis(250))
        .map_err(io::Error::other)?;
    db.execute_batch(anchor::REVOCATION_TABLE)
        .map_err(io::Error::other)?;
    let applied = s.last_revocation.as_ref().map_or(0, |c| c.applied_ms);
    let digest = Hash::from(Sha256::digest(message(s)?));
    let rows=db.execute("INSERT INTO revocation_floor VALUES(?1,?2,?3,?4,?5)
        ON CONFLICT(checkpoint) DO UPDATE SET
        watermark=excluded.watermark, applied=excluded.applied, revoked=excluded.revoked, digest=excluded.digest
        WHERE excluded.revoked>revoked OR (excluded.revoked = revoked AND excluded.applied >= applied AND
        (excluded.watermark>watermark OR (excluded.watermark=watermark AND excluded.digest=digest)))",
        rusqlite::params![s.subject.checkpoint.as_slice(),s.through_ms,applied,s.revoked,digest.as_slice()]).map_err(io::Error::other)?;
    if rows != 1 {
        return Err(io::Error::other("revocation feed rollback or fork"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic(watermark: u64, revoked: bool) -> Status {
        Status {
            observations: vec![],
            version: 1,
            feed: None,
            subject: Subject {
                study: [1; 16],
                source: CaptureSource::Synthetic,
                generation: 7,
                checkpoint: [2; 32],
                witnesses: vec![[3; 32], [4; 32], [5; 32]],
            },
            through_ms: watermark,
            revoked,
            last_revocation: None,
        }
    }
    #[test]
    fn concurrent_watermarks_cannot_undo_revocation_or_fork() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        observe(root, &synthetic(10, false)).unwrap();
        std::thread::scope(|scope| {
            let writes =
                [12, 13, 14, 15].map(|w| scope.spawn(move || observe(root, &synthetic(w, false))));
            for (i, write) in writes.into_iter().enumerate() {
                let result = write.join().unwrap();
                if i == 3 {
                    result.unwrap();
                }
            }
        });
        assert!(observe(root, &synthetic(14, false)).is_err());
        let mut fork = synthetic(15, false);
        fork.last_revocation = Some(Change {
            published_ms: 9,
            applied_ms: 10,
        });
        assert!(observe(root, &fork).is_err());
        observe(root, &synthetic(15, false)).unwrap();
        observe(root, &synthetic(15, true)).unwrap();
        assert!(observe(root, &synthetic(16, false)).is_err());
    }

    #[test]
    fn prover_cannot_rewrite_published_status_or_rotate_its_feed() {
        let signer = SecretKey::generate();
        let id = trust::fingerprint(&signer.public());
        let mut s = synthetic(12, true);
        s.feed = Some(Seal {
            public_key: *signer.public().as_bytes(),
            signature: signer.sign(&message(&s).unwrap()),
        });
        verify(&s, id).unwrap();
        assert!(verify(&s, [1; 32]).is_err());
        s.revoked = false;
        assert!(verify(&s, id).is_err());
    }
}
