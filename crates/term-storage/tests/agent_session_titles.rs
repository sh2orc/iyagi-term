mod common;

use term_contracts::agent_session::AgentSessionSource;
use term_storage::AgentSessionUpsert;

#[test]
fn resumed_session_remains_searchable_by_title_across_folder_filter_changes() {
    let dir = tempfile::tempdir().unwrap();
    let storage = common::open(&dir.path().join("sessions.db3")).unwrap();
    let observe = |tag: &str, cwd: &str, title: Option<&str>| {
        let intent = common::shell_intent(tag);
        let workload_id = intent.workload_id.clone();
        storage.record_launch_intent(intent).unwrap();
        storage
            .upsert_agent_session(AgentSessionUpsert {
                workload_id,
                pty_session_id: None,
                agent: "claude".into(),
                agent_session_id: "session-a".into(),
                cwd: cwd.into(),
                title: title.map(str::to_owned),
                program: None,
                source: AgentSessionSource::Launch,
            })
            .unwrap()
    };
    observe("original", "/repo", Some("Release checklist"));
    observe("other", "/other", Some("Other title"));
    // last_seen_at has millisecond resolution.
    std::thread::sleep(std::time::Duration::from_millis(5));
    let resumed = observe("resumed", "/repo", None);
    assert!(storage
        .list_agent_sessions(100, Some("/empty"))
        .unwrap()
        .is_empty());
    for folder in [Some("/repo"), None] {
        let rows = storage.list_agent_sessions(100, folder).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, resumed.id);
        assert_eq!(rows[0].title.as_deref(), Some("Release checklist"));
    }
}
