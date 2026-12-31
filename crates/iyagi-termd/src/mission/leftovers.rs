//! Hourly removal of what missions left behind (04 §8): artifact bodies and
//! duplicate candidate refs that nothing names any more.
//!
//! A save that lost its revision race, or a capture that never published,
//! leaves a stored body or a pinned commit that no screen and no agent can
//! ask for. An item goes only when it is older than `age` and its id appears
//! in no database record, no pending receipt and no body that is itself named.
//! The mission's state does not matter: a live save holds only young items.
use std::{
    collections::{HashMap, HashSet},
    io::{Error, ErrorKind, Result},
    path::Path,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use term_contracts::mission::types::Id;
use term_storage::mission::artifacts::{collect_ids, named_ids, unnamed_artifacts};

use super::{service::MissionService, workflow};
use crate::workspace::git::{self, PrivateRef};

/// One pass ends here and the next hour continues: the retention thread also
/// checks free disk space every minute.
pub(super) const BUDGET: Duration = Duration::from_secs(60);
/// Items per transaction. The database writer and the repository's ref lock
/// are shared with running missions and the user's own Git commands.
const BATCH: usize = 500;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Leftovers {
    pub artifacts: usize,
    pub bytes: u64,
    pub refs: usize,
}

/// The candidate id in a ref of one of `missions`.
fn candidate_of<'a>(name: &'a str, missions: &HashSet<String>) -> Option<&'a str> {
    let (mission, candidate) = name
        .strip_prefix("refs/iyagi/missions/")?
        .split_once("/candidates/")?;
    missions.contains(mission).then_some(candidate)
}

/// Old refs of unnamed candidates whose commit another remaining ref pins.
/// The first ref of a commit nothing else pins stays, so no commit is ever
/// left for Git to collect.
fn duplicates(
    refs: Vec<PrivateRef>,
    missions: &HashSet<String>,
    named: &HashSet<String>,
    cutoff: i64,
) -> Vec<PrivateRef> {
    let mut pinned = HashSet::new();
    let mut unnamed = Vec::new();
    for item in refs {
        match candidate_of(&item.name, missions) {
            None => {}
            Some(id) if item.committed_at <= cutoff && !named.contains(id) => unnamed.push(item),
            Some(_) => {
                pinned.insert(item.commit);
            }
        }
    }
    unnamed.retain(|item| !pinned.insert(item.commit.clone()));
    unnamed
}

impl MissionService {
    pub fn sweep_leftovers(&self, age: Duration) -> Result<Leftovers> {
        let deadline = Instant::now() + BUDGET;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(Error::other)?;
        let cutoff = now.saturating_sub(age).as_secs() as i64;

        let ids = self
            .storage
            .mission_ids_with_workspaces()
            .map_err(Error::other)?;
        let mut repositories: HashMap<String, HashSet<String>> = HashMap::new();
        for id in &ids {
            if let Ok(found) = workflow::load_entities(&self.storage, id) {
                let missions = repositories
                    .entry(found.mission.repository_path)
                    .or_default();
                missions.insert(id.to_string());
            }
        }
        // A capture pins its ref, then writes its receipt, then publishes.
        // Reading in that order meets its id in at least one of them.
        let mut listed = Vec::new();
        for (repository, missions) in &repositories {
            let repository = Path::new(repository);
            // A repository that is offline or slow waits for the next pass.
            let left = deadline.saturating_duration_since(Instant::now());
            if let Some(Ok(refs)) = git::private_refs(repository, left) {
                listed.push((repository, missions, refs));
            }
        }
        let mut named = HashSet::new();
        for id in &ids {
            self.receipt_ids(id, &mut named)?;
        }
        named.extend(self.storage.read_mission(named_ids).map_err(Error::other)?);
        self.follow_bodies(&mut named)?;

        let mut swept = Leftovers::default();
        for (repository, missions, refs) in listed {
            for batch in duplicates(refs, missions, &named, cutoff).chunks(BATCH) {
                if Instant::now() >= deadline {
                    break;
                }
                if let Err(error) = git::delete_listed_refs(repository, batch) {
                    tracing::warn!(%error, "duplicate candidate refs were not deleted");
                    break;
                }
                swept.refs += batch.len();
            }
        }
        let cutoff = term_storage::time::iso8601_from_unix(cutoff, 0);
        let unnamed = self
            .storage
            .read_mission(|conn| unnamed_artifacts(conn, &cutoff, &named))
            .map_err(Error::other)?;
        (swept.artifacts, swept.bytes) = self.delete_bodies(&unnamed, deadline)?;
        Ok(swept)
    }

    /// Delete body files, then finish their rows: a row whose file is gone is
    /// found again next time. Returns how many went and their bytes.
    pub(super) fn delete_bodies(
        &self,
        bodies: &[(Id, u64)],
        deadline: Instant,
    ) -> Result<(usize, u64)> {
        let mut deleted = (0, 0);
        for batch in bodies.chunks(BATCH) {
            if Instant::now() >= deadline {
                break;
            }
            let mut gone = Vec::with_capacity(batch.len());
            for (id, bytes) in batch {
                match std::fs::remove_file(self.artifacts.body_path(id)) {
                    Err(error) if error.kind() != ErrorKind::NotFound => {
                        tracing::warn!(artifact_id = %id, %error, "stored body was not deleted");
                        continue;
                    }
                    _ => {}
                }
                deleted.1 += bytes;
                gone.push(id.clone());
            }
            deleted.0 += gone.len();
            self.storage
                .mission_artifacts_expire(gone)
                .map_err(Error::other)?;
        }
        Ok(deleted)
    }

    /// Ids named by results that wait on disk for the database to come back.
    fn receipt_ids(&self, mission: &Id, named: &mut HashSet<String>) -> Result<()> {
        let receipt = self.artifacts.pending_patch_path(mission, mission);
        let entries = match std::fs::read_dir(receipt.parent().expect("pending directory")) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };
        for entry in entries {
            match std::fs::read(entry?.path()) {
                Ok(receipt) => collect_ids(&receipt, named),
                // Published and removed meanwhile: the database names it now.
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    /// A named body can name others (a result names its report). One that
    /// cannot be read may hide such a name, so it stops the whole pass.
    fn follow_bodies(&self, named: &mut HashSet<String>) -> Result<()> {
        let mut queue: Vec<String> = named.iter().cloned().collect();
        while let Some(id) = queue.pop() {
            let Ok(id) = Id::parse(&id) else { continue };
            let mut found = HashSet::new();
            match std::fs::read(self.artifacts.body_path(&id)) {
                Ok(body) => collect_ids(&body, &mut found),
                Err(error) if error.kind() == ErrorKind::NotFound => {} // not an artifact
                Err(error) => return Err(error),
            }
            queue.extend(found.into_iter().filter(|id| named.insert(id.clone())));
        }
        Ok(())
    }
}
