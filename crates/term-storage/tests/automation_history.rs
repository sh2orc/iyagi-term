mod common;

use common::open;
use term_contracts::automation::{AutomationChange, AutomationChangedPayload};
use term_contracts::ids::AutomationId;

#[test]
fn history_survives_reopening_and_keeps_the_newest_full_entries() {
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("history.db3");
    let rule_id = AutomationId::generate();
    let event = |at_ms, text: String| AutomationChangedPayload {
        config_version: None,
        event_id: None,
        audit: None,
        rule_id: rule_id.clone(),
        change: AutomationChange::Fired,
        session_id: None,
        reason_code: None,
        name: Some("rule".into()),
        text: Some(text),
        detail: None,
        at_ms,
    };
    let first = event(1, "old".into());
    let second = event(2, "long input ".repeat(100));
    let third = event(3, "new".into());
    {
        let storage = open(&path).unwrap();
        storage
            .append_automation_history(vec![first, second.clone(), third.clone()], 2)
            .unwrap();
    }
    let storage = open(&path).unwrap();
    assert_eq!(
        storage.list_automation_history(10).unwrap(),
        vec![third, second]
    );
}
