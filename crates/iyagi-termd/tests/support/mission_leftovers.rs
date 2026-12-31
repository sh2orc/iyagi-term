//! Retention of what missions left behind (04 §8).
use super::*;
use std::time::Duration;

struct Left {
    rig: Rig,
    store: ArtifactStore,
    candidate: Candidate,
}

/// A mission that still waits for the user, with real results and evidence.
fn left() -> Left {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let mut actor = rig.actor(factory(Arc::new(Mutex::new(vec![]))));
    rig.tick_until(&mut actor, |s| s.mission.phase == Phase::AwaitingAcceptance);
    actor.shutdown();
    let store = ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions"));
    let candidate = rig.snapshot().candidates[0].clone();
    Left {
        rig,
        store,
        candidate,
    }
}

impl Left {
    fn body(&self, text: &str) -> Id {
        workflow::store_artifact(&self.store, &self.rig.id, "text/plain", text.as_bytes())
            .unwrap()
            .id
    }
    fn file(&self, id: &Id) -> std::path::PathBuf {
        let root = self.rig.dir.path().join("missions/artifacts");
        root.join(&id.as_str()[..2]).join(id.as_str())
    }
    fn receipt(&self, text: &str) {
        let dir = self
            .rig
            .dir
            .path()
            .join("missions")
            .join(self.rig.id.as_str())
            .join("pending");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("{}.json", Id::generate())), text).unwrap();
    }
    fn sql(&self, sql: &str) {
        let db = rusqlite::Connection::open(self.rig.dir.path().join("state.db")).unwrap();
        db.execute_batch(sql).unwrap();
    }
    fn pin(&self, mission: &Id, commit: &str) -> String {
        let name = format!(
            "refs/iyagi/missions/{mission}/candidates/{}",
            Id::generate()
        );
        git(self.rig.repo.path(), &["update-ref", &name, commit]);
        name
    }
    fn refs(&self) -> String {
        git(
            self.rig.repo.path(),
            &["for-each-ref", "--format=%(refname) %(objectname)"],
        )
    }
}

#[test]
fn leftover_bodies_go_only_when_old_unpinned_and_named_nowhere() {
    let left = left();
    let lost = left.body("a save that lost its revision race");
    let pinned = left.body("pinned by the user");
    let waiting = left.body("the result of a run whose receipt is still on disk");
    left.receipt(&json!({ "result": waiting }).to_string());
    left.sql(&format!(
        "UPDATE orch_artifacts SET pinned = 1 WHERE id = '{pinned}'"
    ));
    // The report is named only inside the body of the run's result.
    let snapshot = left.rig.snapshot();
    let run = snapshot
        .runs
        .iter()
        .find(|r| left.candidate.source_run_ids.contains(&r.id));
    let result = std::fs::read(left.file(&run.unwrap().result_ref.as_ref().unwrap().id)).unwrap();
    let AgentResult::Patch { report_ref, .. } = serde_json::from_slice(&result).unwrap() else {
        panic!("a builder returns a patch");
    };

    let young = left
        .rig
        .service
        .sweep_leftovers(Duration::from_secs(3600))
        .unwrap();
    assert_eq!(
        (young.artifacts, young.refs),
        (0, 0),
        "young items may belong to a live save"
    );

    left.sql("UPDATE orch_artifacts SET created_at = '2020-01-01T00:00:00.000Z'");
    let swept = left
        .rig
        .service
        .sweep_leftovers(Duration::from_secs(3600))
        .unwrap();
    assert!(swept.artifacts >= 1 && swept.bytes >= 34, "{swept:?}");
    assert!(!left.file(&lost).exists());
    for (id, why) in [
        (&pinned, "pinned"),
        (&waiting, "named by a receipt"),
        (&report_ref.id, "named by a named body"),
        (&snapshot.mission.goal_ref.id, "named by the mission"),
    ] {
        assert!(left.file(id).is_file(), "{why}");
        let read = json!({"artifact_id":id,"offset":"0","max_bytes":4096});
        rpc(&left.rig.service, &left.rig.conn, "artifact.read", read);
    }
    let again = left
        .rig
        .service
        .sweep_leftovers(Duration::from_secs(3600))
        .unwrap();
    assert_eq!((again.artifacts, again.bytes), (0, 0));

    // A mission that cannot be read still has its receipts honoured.
    left.sql("UPDATE orch_entities SET document_json = '{}' WHERE kind = 'workspace'");
    assert!(workflow::load_entities(&left.rig.storage, &left.rig.id).is_err());
    left.rig
        .service
        .sweep_leftovers(Duration::from_secs(3600))
        .unwrap();
    assert!(left.file(&waiting).is_file());
}

#[test]
fn an_unreadable_named_body_stops_the_sweep() {
    let left = left();
    let lost = left.body("nothing names this");
    left.sql("UPDATE orch_artifacts SET created_at = '2020-01-01T00:00:00.000Z'");
    let goal = left.file(&left.rig.snapshot().mission.goal_ref.id);
    std::fs::remove_file(&goal).unwrap();
    std::fs::create_dir(&goal).unwrap();
    assert!(left.rig.service.sweep_leftovers(Duration::ZERO).is_err());
    assert!(left.file(&lost).is_file());
}

#[test]
fn duplicate_candidate_refs_go_but_every_commit_stays_pinned() {
    let left = left();
    let (id, commit) = (&left.rig.id, &left.candidate.commit_oid);
    let duplicate = left.pin(id, commit);
    let waiting = left.pin(id, commit);
    left.receipt(waiting.rsplit('/').next().unwrap());
    // A result that was never recorded is the only copy of its commit.
    let parent = format!("{commit}^");
    let unrecorded = git(left.rig.repo.path(), &["rev-parse", &parent]);
    let mut orphans = [left.pin(id, &unrecorded), left.pin(id, &unrecorded)];
    orphans.sort();
    let stranger = left.pin(&Id::generate(), commit);
    git(left.rig.repo.path(), &["branch", "mine", commit]);
    let link = left.pin(id, commit);
    git(
        left.rig.repo.path(),
        &["symbolic-ref", &link, "refs/heads/mine"],
    );
    let before = left.refs();

    let young = left
        .rig
        .service
        .sweep_leftovers(Duration::from_secs(3600))
        .unwrap();
    assert_eq!((young.refs, left.refs()), (0, before.clone()));

    let swept = left.rig.service.sweep_leftovers(Duration::ZERO).unwrap();
    assert_eq!(swept.refs, 3);
    let gone = [&duplicate, &orphans[1], &link];
    let expected: Vec<&str> = before
        .lines()
        .filter(|line| !gone.iter().any(|name| line.starts_with(*name)))
        .collect();
    assert_eq!(left.refs().lines().collect::<Vec<_>>(), expected);
    assert!([waiting, orphans[0].clone(), stranger]
        .iter()
        .all(|name| left.refs().contains(name)));
    assert_eq!(
        left.rig
            .service
            .sweep_leftovers(Duration::ZERO)
            .unwrap()
            .refs,
        0
    );
}

/// Later than every stored time.
const FAR: &str = "9999-01-01T00:00:00.000Z";

impl Left {
    fn control(&self, action: &str) {
        let revision = self.rig.snapshot().mission.revision;
        rpc(
            &self.rig.service,
            &self.rig.conn,
            "mission.control",
            json!({"request_id":Id::generate(),"mission_id":self.rig.id,"expected_revision":revision,"action":action}),
        );
    }
    fn refused(&self, action: &str, revision: u64) -> term_contracts::mission::MissionErrorCode {
        let params = json!({"request_id":Id::generate(),"mission_id":self.rig.id,"expected_revision":revision.to_string(),"action":action});
        self.rig
            .service
            .handle(&self.rig.conn, "mission.control", &params)
            .err()
            .unwrap()
            .code
    }
    /// The user accepts the result. Returns when the mission ended.
    fn accept(&self) -> String {
        let snapshot = self.rig.snapshot();
        rpc(
            &self.rig.service,
            &self.rig.conn,
            "mission.accept",
            json!({"request_id":Id::generate(),"mission_id":self.rig.id,"expected_revision":snapshot.mission.revision,"candidate_id":snapshot.mission.candidate_id,"acknowledged_verification_ids":[snapshot.verifications[0].id],"human_requirement_ids":[]}),
        );
        self.rig.snapshot().mission.accepted_at.unwrap()
    }
    fn set_state(&self, table: &str, state: &str) {
        self.sql(&format!(
            "UPDATE {table} SET state = '{state}', document_json = json_set(document_json, '$.state', '{state}')"
        ));
    }
    fn expire(&self, cutoff: &str) -> usize {
        self.rig.service.expire_ended_content(cutoff).unwrap().0
    }
    fn rows(&self, sql: &str) -> Vec<String> {
        let db = rusqlite::Connection::open(self.rig.dir.path().join("state.db")).unwrap();
        let mut statement = db.prepare(sql).unwrap();
        let rows = statement.query_map([], |row| row.get(0)).unwrap();
        rows.collect::<Result<_, _>>().unwrap()
    }
    /// The mission's bodies that expiry may take.
    fn content(&self) -> Vec<Id> {
        self.rows("SELECT id FROM orch_artifacts WHERE content_state = 'available' AND pinned = 0 AND mission_id IS NOT NULL")
            .iter()
            .map(|id| Id::parse(id).unwrap())
            .collect()
    }
    fn uploads(&self) -> usize {
        self.rows("SELECT id FROM orch_uploads").len()
    }
    fn readable(&self, id: &Id) -> bool {
        let read = json!({"artifact_id":id,"offset":"0","max_bytes":4096});
        match self
            .rig
            .service
            .handle(&self.rig.conn, "artifact.read", &read)
        {
            Ok(_) => true,
            Err(error) => {
                assert_eq!(
                    error.code,
                    term_contracts::mission::MissionErrorCode::ContentExpired
                );
                false
            }
        }
    }
}

#[test]
fn accepted_content_stays_for_the_whole_period_then_only_its_bodies_go() {
    let left = left();
    let ended = left.accept();
    // Archiving changes the record, not the end of the mission.
    std::thread::sleep(Duration::from_millis(5));
    left.control("archive");
    let mission = left.rig.snapshot().mission;
    assert!(mission.updated_at > ended);

    let content = left.content();
    assert!(content.len() >= 10, "{}", content.len());
    let metadata = "SELECT id || sha256 || bytes || media_type || relative_path || mission_id || pinned || created_at FROM orch_artifacts ORDER BY id";
    let (rows, refs, uploads) = (left.rows(metadata), left.refs(), left.uploads());

    assert_eq!(left.expire(&ended), 0, "exactly at the end of the period");
    assert!(content.iter().all(|id| left.readable(id)));

    // The next longer string is the next instant.
    assert_eq!(left.expire(&format!("{ended}+")), content.len());
    assert!(content
        .iter()
        .all(|id| !left.readable(id) && !left.file(id).exists()));
    assert!(left.readable(&mission.goal_ref.id), "the goal is pinned");
    assert_eq!(left.rows(metadata), rows, "metadata and hashes stay");
    assert_eq!(left.uploads(), uploads - content.len());
    assert_eq!(left.rig.snapshot().mission, mission);
    assert_eq!(left.refs(), refs, "the accepted commit stays");

    assert_eq!(left.expire(FAR), 0);
    // Expired bodies do not disturb the 7-day sweep of the same hour.
    let swept = left.rig.service.sweep_leftovers(Duration::ZERO).unwrap();
    assert_eq!(swept.artifacts, 0);
}

#[test]
fn cancelled_content_stays_for_the_period_after_the_last_change() {
    let left = left();
    left.control("cancel");
    let mission = left.rig.snapshot().mission;
    assert_eq!(mission.state, MissionState::Cancelled);
    let content = left.content();
    assert_eq!(left.expire(&mission.updated_at), 0);
    assert_eq!(
        left.expire(&format!("{}+", mission.updated_at)),
        content.len()
    );
}

#[test]
fn missions_that_have_not_settled_keep_their_content() {
    let left = left();
    let content = left.content();
    for state in ["draft", "running", "pausing", "paused", "stopping"] {
        left.set_state("orch_missions", state);
        assert_eq!(left.expire(FAR), 0, "{state}");
    }
    left.set_state("orch_missions", "failed");
    // The process may still run, or its proof still has to be read.
    left.set_state("orch_runs", "unknown");
    assert_eq!(left.expire(FAR), 0, "unreconciled run");
    left.set_state("orch_runs", "failed");
    let run = left.rig.snapshot().runs[0].clone();
    let exec = ExecRecord {
        id: Id::generate(),
        mission_id: run.mission_id,
        run_id: run.id,
        state: ExecState::Spawned,
        identity: None,
        group_kind: None,
        group_reference: None,
        group_identity: None,
        resource_policy: run.binding_snapshot.unwrap().resource_policy,
        launch_manifest_ref: run.context_ref,
        owner_daemon_id: Id::generate(),
        started_at: None,
        ended_at: None,
        exit_code: None,
    };
    left.sql(&format!(
        "INSERT INTO orch_execs (id, mission_id, run_id, state, document_json) VALUES ('{}', '{}', '{}', 'spawned', '{}')",
        exec.id,
        exec.mission_id,
        exec.run_id,
        serde_json::to_string(&exec).unwrap()
    ));
    assert_eq!(left.expire(FAR), 0, "unfinished process");
    assert!(content.iter().all(|id| left.readable(id)));
    left.set_state("orch_execs", "exited");
    assert_eq!(left.expire(FAR), content.len());
}

#[test]
fn expiry_leaves_pinned_young_and_foreign_bodies() {
    let left = left();
    let ended = left.accept();
    let cutoff = format!("{ended}+");
    let [pinned, young, other, staged] = [
        "pinned",
        "written after the end",
        "another mission",
        "staged",
    ]
    .map(|text| left.body(text));
    left.sql("UPDATE orch_artifacts SET created_at = '2020-01-01T00:00:00.000Z'");
    let running = Id::generate();
    left.sql(&format!(
        "INSERT INTO orch_missions SELECT '{running}', revision, event_seq, 'running',
             json_set(document_json, '$.id', '{running}', '$.state', 'running'), created_at, updated_at, archived_at
             FROM orch_missions;
         UPDATE orch_artifacts SET pinned = 1 WHERE id = '{pinned}';
         UPDATE orch_artifacts SET created_at = '{cutoff}' WHERE id = '{young}';
         UPDATE orch_artifacts SET mission_id = '{running}' WHERE id = '{other}';
         UPDATE orch_artifacts SET mission_id = NULL, staging_client_id = '{}' WHERE id = '{staged}';",
        left.rig.conn
    ));
    let due = left.content().len() - 2; // `young` and `other` are listed too
    assert_eq!(left.expire(&cutoff), due);
    for id in [&pinned, &young, &other, &staged] {
        assert!(left.file(id).is_file() && left.readable(id));
    }
}

#[test]
fn content_the_user_pinned_stays_until_it_is_unpinned() {
    use term_contracts::mission::MissionErrorCode::{
        ContentExpired, InvalidState, RevisionConflict,
    };
    let left = left();
    left.control("pin");
    let pinned_at = left.rig.snapshot().mission.content_pinned_at;
    assert!(pinned_at.is_some());
    // Neither the end of the mission nor a change of its record drops the pin.
    left.accept();
    left.control("archive");
    left.control("unarchive");
    let mission = left.rig.snapshot().mission;
    assert_eq!(mission.content_pinned_at, pinned_at);

    let (content, revision) = (left.content(), mission.revision.get());
    assert!(content.len() >= 10, "{}", content.len());
    assert_eq!(left.expire(FAR), 0);
    // The user pins after the sweep read its list, before it closes the rows.
    left.rig
        .storage
        .mission_bodies_close(mission.id.clone(), FAR.to_owned())
        .unwrap();
    assert!(content
        .iter()
        .all(|id| left.readable(id) && left.file(id).is_file()));
    assert_eq!(left.refused("pin", revision), InvalidState);
    assert_eq!(left.refused("unpin", revision - 1), RevisionConflict);
    assert_eq!(left.rig.snapshot().mission, mission);

    left.control("unpin");
    assert_eq!(left.rig.snapshot().mission.content_pinned_at, None);
    assert_eq!(left.refused("unpin", revision + 1), InvalidState);
    assert_eq!(left.expire(FAR), content.len());
    assert!(
        left.readable(&mission.goal_ref.id),
        "the goal's own pin stays"
    );
    // A pin cannot bring the bodies back, so it does not claim to.
    assert_eq!(left.refused("pin", revision + 1), ContentExpired);
}

#[test]
fn a_body_is_never_missing_without_its_expired_state() {
    let left = left();
    let ended = left.accept();
    left.rig.service.sweep_leftovers(Duration::ZERO).unwrap();
    let (content, uploads) = (left.content(), left.uploads());
    let first = &content[0];

    // The state cannot be saved: nothing is deleted.
    left.sql("CREATE TRIGGER refuse BEFORE UPDATE OF content_state ON orch_artifacts BEGIN SELECT RAISE(ABORT, 'refused'); END;");
    assert!(left.rig.service.expire_ended_content(FAR).is_err());
    assert!(content.iter().all(|id| left.readable(id)));
    left.sql("DROP TRIGGER refuse");

    // What a daemon that stopped before the first deletion leaves behind.
    left.sql(&format!(
        "UPDATE orch_artifacts SET content_state = 'expired' WHERE id = '{first}'"
    ));
    assert!(left.file(first).is_file() && !left.readable(first));
    left.rig.service.sweep_leftovers(Duration::ZERO).unwrap();
    assert_eq!(left.expire(&ended), 1, "the next pass finishes it");
    assert!(!left.file(first).exists());

    // It stops again after the files went: every reader is told.
    left.sql("CREATE TRIGGER refuse BEFORE DELETE ON orch_uploads BEGIN SELECT RAISE(ABORT, 'refused'); END;");
    assert!(left.rig.service.expire_ended_content(FAR).is_err());
    assert!(content.iter().all(|id| !left.readable(id)));
    left.sql("DROP TRIGGER refuse");
    assert_eq!(left.expire(FAR), content.len() - 1);
    assert_eq!(left.uploads(), uploads - content.len());
}
