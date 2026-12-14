//! `automation_rules`(migration 0008) 저장 규칙: 정의 JSON 왕복, 덮어쓰기,
//! 삭제, 끝난 규칙 정리, 목록 정렬(살아 있는 것 먼저), 읽지 못하는 행 건너뛰기.

mod common;

use common::open;
use term_contracts::automation::{
    AutomationRule, AutomationSpec, AutomationStatus, AutomationTarget, AutomationTrigger,
    AutomationWriter,
};
use term_contracts::ids::{AutomationId, SessionId};

fn rule(created_at_ms: u64, status: AutomationStatus) -> AutomationRule {
    AutomationRule {
        rule_id: AutomationId::generate(),
        spec: AutomationSpec {
            name: "keep going".into(),
            priority: None,
            target: AutomationTarget::Sessions {
                session_ids: vec![SessionId::generate()],
            },
            agents: Some(vec!["claude".into()]),
            trigger: AutomationTrigger::Idle { quiet_ms: 600_000 },
            text: "continue".into(),
            steps: None,
            writer: None,
            submit: true,
            stop_phrase: Some("ALL DONE".into()),
            max_fires: Some(20),
            stall_limit: Some(3),
            end_at_ms: Some(1_900_000_000_000),
            protected: Some(true),
            full_access: None,
            pause_on_user_input: true,
            resume_after_input_ms: None,
        },
        status,
        created_at_ms,
        updated_at_ms: created_at_ms,
        ended_reason: None,
        targets: Vec::new(),
    }
}

#[test]
fn recovery_commits_with_audit_and_never_reopens_a_claimed_delivery() {
    use term_contracts::automation::{AutomationChangedPayload, AutomationRecovery};
    use term_contracts::ids::RequestId;

    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("automation.db3");
    let storage = open(&path).unwrap();
    let epoch = storage.begin_automation_epoch().unwrap();
    let rule = rule(10, AutomationStatus::Active);
    let id = rule.rule_id.clone();
    storage.insert_automation_rule(rule).unwrap();
    let key = RequestId::generate();
    let event =
        |proposal: &RequestId, change: &str, reason: Option<&str>| -> AutomationChangedPayload {
            serde_json::from_value(serde_json::json!({
                "rule_id": id, "change": change, "reason_code": reason, "at_ms": 1,
                "text": "never copy this body", "audit": {
                    "proposal_id": proposal, "submit": true, "trigger": "manual"
                }
            }))
            .unwrap()
        };
    let approval = event(&key, "updated", Some("approved"));
    storage
        .append_automation_history(vec![event(&key, "paused", Some("ai-approval"))], 1)
        .unwrap();
    assert_eq!(
        storage.recovered_approvals().unwrap()[&id],
        AutomationRecovery::Expired
    );
    let db = common::raw_conn(&path);
    db.execute_batch(
        "CREATE TRIGGER abort_approval BEFORE INSERT ON automation_history
        BEGIN SELECT RAISE(ABORT, 'audit offline'); END;",
    )
    .unwrap();
    assert!(storage
        .append_automation_history(vec![approval.clone()], 1)
        .is_err());
    assert_eq!(
        storage.recovered_approvals().unwrap()[&id],
        AutomationRecovery::Expired
    );
    db.execute_batch("DROP TRIGGER abort_approval").unwrap();
    storage
        .append_automation_history(vec![approval.clone()], 1)
        .unwrap();
    assert!(storage.claim_automation_fire(&key, &id).unwrap());
    assert!(storage.claim_automation_delivery(&key, &id).unwrap());
    drop(storage);
    let restored = open(&path).unwrap();
    assert!(restored.begin_automation_epoch().unwrap() > epoch);
    assert!(!restored.claim_automation_delivery(&key, &id).unwrap());
    assert_eq!(
        restored.recovered_approvals().unwrap()[&id],
        AutomationRecovery::Unconfirmed
    );
    restored
        .append_automation_history(vec![event(&key, "fired", None), approval], 1)
        .unwrap();
    restored.manage_automation_history(None, 0, true).unwrap();
    assert_eq!(
        restored.recovered_approvals().unwrap()[&id],
        AutomationRecovery::Submitted
    );
    let next = RequestId::generate();
    restored
        .append_automation_history(
            vec![
                event(&next, "updated", Some("rejected")),
                event(&key, "fired", None),
            ],
            1,
        )
        .unwrap();
    assert_eq!(
        restored.recovered_approvals().unwrap()[&id],
        AutomationRecovery::Rejected
    );
    restored.delete_automation_rule(&id).unwrap();
    assert!(restored.recovered_approvals().unwrap().is_empty());
}

#[test]
fn fire_claim_is_unique_across_writers_and_lives_with_its_rule() {
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("automation.db3");
    let storage = open(&path).unwrap();
    let peer = open(&path).unwrap();
    let id = term_contracts::ids::RequestId::generate();
    let active = rule(1000, AutomationStatus::Active);
    let other = rule(2000, AutomationStatus::Active);
    let owner = active.rule_id.clone();
    storage.insert_automation_rule(active).unwrap();
    storage.insert_automation_rule(other.clone()).unwrap();
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        let remote = scope.spawn(|| {
            barrier.wait();
            peer.claim_automation_fire(&id, &owner).unwrap()
        });
        barrier.wait();
        let local = storage.claim_automation_fire(&id, &owner).unwrap();
        assert_ne!(remote.join().unwrap(), local);
    });
    drop(storage);
    drop(peer);
    let reopened = open(&path).unwrap();
    assert!(!reopened.claim_automation_fire(&id, &owner).unwrap());
    assert!(!reopened.claim_automation_fire(&id, &other.rule_id).unwrap());
    assert!(reopened.delete_automation_rule(&owner).unwrap());
    assert!(reopened.claim_automation_fire(&id, &other.rule_id).unwrap());
}

#[test]
fn insert_list_round_trips_the_definition_and_orders_live_rules_first() {
    let dir = tempfile::TempDir::new().unwrap();
    let storage = open(&dir.path().join("automation.db3")).unwrap();
    let mut ended = rule(1_000, AutomationStatus::Ended);
    ended.ended_reason = Some("completed".into());
    let active = rule(2_000, AutomationStatus::Active);
    let paused = rule(3_000, AutomationStatus::Paused);
    storage.insert_automation_rule(ended.clone()).unwrap();
    storage.insert_automation_rule(active.clone()).unwrap();
    storage.insert_automation_rule(paused.clone()).unwrap();

    let rules = storage.list_automation_rules().unwrap();
    let ids: Vec<_> = rules.iter().map(|r| r.rule_id.clone()).collect();
    assert_eq!(
        ids,
        vec![active.rule_id.clone(), paused.rule_id, ended.rule_id]
    );
    assert_eq!(rules[0], active, "정의·상태가 그대로 돌아온다");
    assert_eq!(rules[2].ended_reason.as_deref(), Some("completed"));
    assert!(
        rules.iter().all(|r| r.targets.is_empty()),
        "진행 상황은 저장하지 않는다"
    );
}

#[test]
fn update_overwrites_and_delete_reports_presence() {
    let dir = tempfile::TempDir::new().unwrap();
    let storage = open(&dir.path().join("automation.db3")).unwrap();
    let mut r = rule(1_000, AutomationStatus::Active);
    storage.insert_automation_rule(r.clone()).unwrap();

    r.status = AutomationStatus::Paused;
    r.updated_at_ms = 5_000;
    r.spec.trigger = AutomationTrigger::Every {
        interval_ms: 60_000,
    };
    r.spec.text = "git pull".into();
    assert!(storage.update_automation_rule(r.clone()).unwrap());
    assert_eq!(storage.list_automation_rules().unwrap(), vec![r.clone()]);

    // AI가 쓰는 규칙도 그 목표째 돌아온다.
    r.spec.text = String::new();
    r.spec.writer = Some(AutomationWriter {
        suggest_commits: None,
        delegate_commits: None,
        policy: None,
        goal: "CSV 가져오기를 끝까지 만든다".into(),
        continuous: Some(true),
    });
    assert!(storage.update_automation_rule(r.clone()).unwrap());
    assert_eq!(storage.list_automation_rules().unwrap(), vec![r.clone()]);

    // 없는 규칙의 갱신·삭제는 false(에러가 아니다).
    let ghost = rule(1, AutomationStatus::Active);
    assert!(!storage.update_automation_rule(ghost.clone()).unwrap());
    assert!(!storage.delete_automation_rule(&ghost.rule_id).unwrap());

    assert!(storage.delete_automation_rule(&r.rule_id).unwrap());
    assert!(!storage.delete_automation_rule(&r.rule_id).unwrap());
    assert!(storage.list_automation_rules().unwrap().is_empty());
}

#[test]
fn prune_keeps_only_the_newest_ended_rules_and_never_live_ones() {
    let dir = tempfile::TempDir::new().unwrap();
    let storage = open(&dir.path().join("automation.db3")).unwrap();
    let live = rule(1, AutomationStatus::Active);
    storage.insert_automation_rule(live.clone()).unwrap();
    let mut ended = Vec::new();
    for i in 0..5u64 {
        let mut r = rule(10 + i, AutomationStatus::Ended);
        r.updated_at_ms = 100 + i;
        storage.insert_automation_rule(r.clone()).unwrap();
        ended.push(r);
    }
    assert_eq!(storage.prune_ended_automation_rules(2).unwrap(), 3);
    let left: Vec<_> = storage
        .list_automation_rules()
        .unwrap()
        .into_iter()
        .map(|r| r.rule_id)
        .collect();
    assert_eq!(left.len(), 3);
    assert!(left.contains(&live.rule_id));
    assert!(left.contains(&ended[4].rule_id));
    assert!(left.contains(&ended[3].rule_id));
    assert_eq!(storage.prune_ended_automation_rules(2).unwrap(), 0);
}

#[test]
fn unreadable_rows_are_skipped_not_fatal() {
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("automation.db3");
    let good = rule(1, AutomationStatus::Active);
    {
        let storage = open(&path).unwrap();
        storage.insert_automation_rule(good.clone()).unwrap();
    }
    // 미래 버전이 쓴 조건 종류: 이 데몬은 읽지 못한다.
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute(
            "INSERT INTO automation_rules (id, spec_json, status, created_at_ms, updated_at_ms)
             VALUES (?1, '{\"trigger\":{\"kind\":\"cron\"}}', 'active', 2, 2)",
            [AutomationId::generate().as_str()],
        )
        .unwrap();
    }
    let storage = open(&path).unwrap();
    let rules = storage.list_automation_rules().unwrap();
    assert_eq!(rules.len(), 1);
    assert_eq!(rules[0].rule_id, good.rule_id);
}
