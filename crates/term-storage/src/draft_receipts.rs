//! A separate, synchronous journal for reviewed PTY inserts. Only the random
//! draft ID and a digest of the request are stored, never the command.
use rusqlite::{params, Connection, OptionalExtension};
use std::{path::Path, time::Duration};

pub struct DraftReceipt {
    db: Connection,
    token: String,
    binding: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Missing,
    Conflict,
    Uncertain,
    Applied,
}

impl DraftReceipt {
    pub fn open(path: &Path, token: &str, binding: &str) -> rusqlite::Result<Self> {
        let db = Connection::open(path)?;
        db.busy_timeout(Duration::from_secs(2))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=FULL;
             CREATE TABLE IF NOT EXISTS receipts(
                 draft_id TEXT PRIMARY KEY NOT NULL,
                 binding TEXT NOT NULL,
                 applied INTEGER NOT NULL CHECK(applied IN (0,1))
             ) WITHOUT ROWID;",
        )?;
        Ok(Self {
            db,
            token: token.into(),
            binding: binding.into(),
        })
    }

    pub fn outcome(&self) -> rusqlite::Result<Outcome> {
        self.db
            .query_row(
                "SELECT binding, applied FROM receipts WHERE draft_id=?1",
                [&self.token],
                |row| {
                    Ok(if row.get::<_, String>(0)? != self.binding {
                        Outcome::Conflict
                    } else if row.get::<_, i64>(1)? == 1 {
                        Outcome::Applied
                    } else {
                        Outcome::Uncertain
                    })
                },
            )
            .optional()
            .map(|result| result.unwrap_or(Outcome::Missing))
    }

    /// Autocommit MUST complete before any PTY side effect. There is no
    /// timeout or takeover of a reservation left by a previous process.
    pub fn claim(&self) -> rusqlite::Result<bool> {
        self.change(
            "INSERT INTO receipts(draft_id,binding,applied) VALUES(?1,?2,0)
                     ON CONFLICT(draft_id) DO NOTHING",
        )
    }

    pub fn complete(&self) -> rusqlite::Result<bool> {
        self.change("UPDATE receipts SET applied=1 WHERE draft_id=?1 AND binding=?2 AND applied=0")
    }

    /// Only for rejection before the PTY queue has accepted any bytes.
    pub fn release_unqueued(&self) -> rusqlite::Result<bool> {
        self.change("DELETE FROM receipts WHERE draft_id=?1 AND binding=?2 AND applied=0")
    }

    fn change(&self, sql: &str) -> rusqlite::Result<bool> {
        Ok(self.db.execute(sql, params![self.token, self.binding])? == 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_claim_survives_reopen_and_never_expires_into_a_new_write() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("drafts.db");
        let open = || DraftReceipt::open(&path, "token", "binding").unwrap();
        let first = open();
        assert_eq!(first.outcome().unwrap(), Outcome::Missing);
        assert!(first.claim().unwrap());
        assert!(!open().claim().unwrap());
        drop(first);
        let replay = open();
        assert_eq!(replay.outcome().unwrap(), Outcome::Uncertain);
        assert!(!replay.claim().unwrap());
        let other = DraftReceipt::open(&path, "token", "different").unwrap();
        assert_eq!(other.outcome().unwrap(), Outcome::Conflict);
        assert!(!other.claim().unwrap());
        assert!(!other.release_unqueued().unwrap());
        assert!(!other.complete().unwrap());
    }

    #[test]
    fn only_proven_non_delivery_can_release_a_claim() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("drafts.db");
        let receipt = DraftReceipt::open(&path, "token", "binding").unwrap();
        assert!(receipt.claim().unwrap());
        assert!(receipt.release_unqueued().unwrap());
        assert!(receipt.claim().unwrap());
        assert!(receipt.complete().unwrap());
        drop(receipt);
        let replay = DraftReceipt::open(&path, "token", "binding").unwrap();
        assert_eq!(replay.outcome().unwrap(), Outcome::Applied);
        assert!(!replay.release_unqueued().unwrap());
        assert!(!replay.claim().unwrap());
    }
}
