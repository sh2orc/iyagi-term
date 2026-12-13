//! A local counter can veto re-entry but can never grant traffic. Leave an
//! unfinished row on crash, storage failure, or an unhealthy shutdown.
use super::*;
use rusqlite::{params, Connection};

fn open(root: &Path) -> io::Result<Connection> {
    let db =
        Connection::open(root.join("capture-authorities-v2.sqlite")).map_err(io::Error::other)?;
    db.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(io::Error::other)?;
    Ok(db)
}

pub(super) struct Run {
    id: i64,
    checkpoint: [u8; 32],
}

impl Run {
    pub(super) fn begin(root: &Path, checkpoint: [u8; 32]) -> io::Result<Self> {
        let db = open(root)?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS canary_runs_v1(
            id INTEGER PRIMARY KEY, checkpoint BLOB NOT NULL, started_ms INTEGER NOT NULL,
            finished_ms INTEGER, snapshot BLOB, clean INTEGER NOT NULL DEFAULT 0);
            CREATE UNIQUE INDEX IF NOT EXISTS canary_unfinished ON canary_runs_v1(checkpoint) WHERE clean=0;")
            .map_err(io::Error::other)?;
        db.execute(
            "INSERT INTO canary_runs_v1(checkpoint,started_ms) VALUES(?1,?2)",
            params![checkpoint.as_slice(), now()],
        )
        .map_err(io::Error::other)?;
        Ok(Self {
            id: db.last_insert_rowid(),
            checkpoint,
        })
    }

    pub(super) fn finish(&self, root: &Path, snapshot: CanarySnapshot) -> io::Result<()> {
        let report = snapshot
            .replay()
            .ok_or_else(|| io::Error::other("invalid final canary observation"))?;
        let counts = snapshot.counts;
        let policy = snapshot.policy;
        let clean = counts.admitted == counts.completed
            && counts.excluded == 0
            && report
                .availability_bps
                .is_none_or(|v| v >= policy.min_availability_bps)
            && report
                .fallback_availability_bps
                .is_none_or(|v| v >= policy.min_availability_bps)
            && report
                .fallback_bps
                .is_none_or(|v| v <= policy.max_fallback_bps);
        let updated = open(root)?
            .execute(
                "UPDATE canary_runs_v1 SET finished_ms=?1,snapshot=?2,clean=?3
             WHERE id=?4 AND checkpoint=?5 AND finished_ms IS NULL",
                params![
                    now(),
                    serde_json::to_vec(&snapshot)?,
                    clean,
                    self.id,
                    self.checkpoint.as_slice()
                ],
            )
            .map_err(io::Error::other)?;
        if updated != 1 {
            return Err(io::Error::other("canary run changed"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn concurrent_start_crash_and_unhealthy_shutdown_require_a_new_checkpoint() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path();
        let runs = std::thread::scope(|s| {
            [0, 1]
                .map(|_| s.spawn(|| Run::begin(path, [1; 32])))
                .map(|j| j.join().unwrap())
        });
        assert_eq!(runs.iter().filter(|r| r.is_ok()).count(), 1);
        assert!(Run::begin(path, [1; 32]).is_err());
        let mut snapshot = CanarySnapshot {
            version: 1,
            policy: CanaryPolicy {
                share_bps: 500,
                min_availability_bps: 9000,
                max_fallback_bps: 0,
            },
            counts: Default::default(),
            proof_current: false,
        };
        let run = Run::begin(path, [2; 32]).unwrap();
        run.finish(path, snapshot).unwrap();
        let next = Run::begin(path, [2; 32]).unwrap();
        assert!(run.finish(path, snapshot).is_err());
        snapshot.counts.admitted = 1;
        snapshot.counts.completed = 1;
        next.finish(path, snapshot).unwrap();
        assert!(Run::begin(path, [2; 32]).is_err());
        assert!(Run::begin(path, [3; 32]).is_ok());
    }
}
