//! `mission.progress` names the request behind a waiting card, so a client that
//! has not read the mission yet can still say what to answer. It also counts the
//! tasks that only wait for their turn.

use serde_json::{json, Value};
use term_contracts::mission::types::{Entity, Id, MissionEventType};
use term_storage::mission::types::{ApplyMissionTransition, ApplyMode};
use term_storage::Storage;

const WAITING: &str = "00000012-0000-4000-8000-000000000012";
const CANCELLED: &str = "00000013-0000-4000-8000-000000000013";

fn decision(kind: &str, tasks: &[&str], minute: u8, change: Value) -> Value {
    let mut value = json!({
        "id": Id::generate(), "requesting_run_id": "00000022-0000-4000-8000-000000000022",
        "kind": kind, "state": "open", "options": [], "affected_task_ids": tasks, "blocking": true,
        "plan_revision": 1, "candidate_id": null, "answer_ref": null, "selected_option_id": null,
        "answer_message_id": null, "answered_at": null,
        "created_at": format!("2026-09-13T00:{minute:02}:00.000Z"),
    });
    for (key, item) in change.as_object().unwrap() {
        value[key] = item.clone();
    }
    value
}

/// The running mission shared with the UI wire test.
fn live_entities() -> Vec<Value> {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../tests/fixtures/mission-fleet.json")).unwrap();
    fixture["live"]["snapshot"]["entities"]
        .as_array()
        .unwrap()
        .clone()
}

fn row(decisions: Vec<Value>) -> Value {
    let mut entities = live_entities();
    let mission = &mut entities[0]["value"];
    mission["open_decision_count"] = json!(decisions.len());
    let (id, question) = (mission["id"].clone(), mission["goal_ref"].clone());
    entities.extend(decisions.into_iter().map(|mut value| {
        value["mission_id"] = id.clone();
        value["question_ref"] = question.clone();
        json!({"kind": "decision", "value": value})
    }));
    progress(entities)
}

/// Store the entities, mission first, and read the card's row back.
fn progress(entities: Vec<Value>) -> Value {
    let id: Id = serde_json::from_value(entities[0]["value"]["id"].clone()).unwrap();
    let upserts: Vec<Entity> = serde_json::from_value(json!(entities)).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::open(dir.path().join("m.db")).unwrap();
    storage
        .apply_mission_transition(ApplyMissionTransition {
            request_id: Id::generate(),
            method: "mission.create".into(),
            fingerprint: "0a".repeat(32),
            mission_id: id.clone(),
            mode: ApplyMode::Create,
            transaction_id: Id::generate(),
            event_type: MissionEventType::Created,
            upserts,
            deletes: Vec::new(),
            changes_ref: None,
            outbox: Vec::new(),
            created_at: "2026-09-13T00:00:00Z".into(),
            outbox_updates: Vec::new(),
            adopt_staged_artifacts: Vec::new(),
        })
        .unwrap();
    let rows = storage
        .read_mission(|conn| term_storage::mission::queries::mission_progress(conn, &[id]))
        .unwrap();
    serde_json::to_value(rows).unwrap()[0].clone()
}

#[test]
fn a_waiting_card_names_the_first_request_and_its_task() {
    let later = decision("product", &[WAITING], 2, json!({}));
    let first = decision("approval", &[WAITING], 1, json!({}));
    let optional = decision("budget", &[], 0, json!({"blocking": false}));
    let named = row(vec![later, optional.clone(), first]);
    assert_eq!(
        named["awaiting_request"],
        json!({"kind": "approval", "task": "waiting"})
    );
    // The counts of the card stay as they were.
    assert_eq!(named["awaiting_input"], 1);

    // A request about the whole mission or several tasks names no single task.
    let whole = row(vec![optional]);
    assert_eq!(
        whole["awaiting_request"],
        json!({"kind": "budget", "task": null})
    );
    let several = row(vec![decision("plan", &[WAITING, CANCELLED], 1, json!({}))]);
    assert_eq!(
        several["awaiting_request"],
        json!({"kind": "plan", "task": null})
    );
}

#[test]
fn a_card_without_a_request_to_answer_sends_none() {
    // Absent, not null: older clients and recorded replies see the same row as before.
    assert!(row(vec![]).get("awaiting_request").is_none());
    let answered = decision("product", &[WAITING], 1, json!({"state": "answered"}));
    let obsolete = decision("approval", &[WAITING], 1, json!({"state": "obsolete"}));
    // The task was cancelled while its run waited for this answer.
    let orphaned = decision("product", &[CANCELLED], 1, json!({}));
    let settled = vec![answered, obsolete, orphaned];
    assert!(row(settled.clone()).get("awaiting_request").is_none());

    let live = decision("recovery", &[CANCELLED], 9, json!({}));
    let named = row(settled.into_iter().chain([live]).collect());
    assert_eq!(
        named["awaiting_request"],
        json!({"kind": "recovery", "task": "cancelled"})
    );
}

#[test]
fn a_card_counts_only_the_tasks_that_wait_for_their_turn() {
    // One task per state a card must tell apart, beside the live runs of the fixture.
    let mut entities = live_entities();
    let task = entities
        .iter()
        .find(|entity| entity["value"]["id"] == WAITING)
        .unwrap()
        .clone();
    for (ordinal, (state, blocked_code)) in [
        ("planned", None),
        ("ready", None),
        ("blocked", Some("awaiting_dependency")),
        ("blocked", Some("dependency_failed")),
        ("blocked", Some("binding_missing")),
        ("blocked", Some("provider_rate_limited")),
        ("awaiting_review", None),
        ("failed", None),
        ("succeeded", None),
        ("cancelled", None),
        ("superseded", None),
    ]
    .into_iter()
    .enumerate()
    {
        let mut task = task.clone();
        let value = &mut task["value"];
        value["id"] = json!(Id::generate());
        value["state"] = json!(state);
        value["blocked_code"] = json!(blocked_code);
        value["active_run_id"] = Value::Null;
        value["ordinal"] = json!(10 + ordinal);
        entities.push(task);
    }
    let row = progress(entities);
    assert_eq!(row["waiting"], 3);
    // The rest is neither done nor waiting for its turn, so total - done says 11.
    assert_eq!(row["total"], 12);
    assert_eq!(row["done"], 1);
    assert_eq!(row["automatic_wait"], 1);
    assert_eq!(row["awaiting_input"], 1);
    assert_eq!(row["starting"], 2);
}
