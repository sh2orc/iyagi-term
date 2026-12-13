//! Real daemon, control frames, PTY and persistent project database.
mod common;

use common::{b64, unb64, uuid_v4, Client, DaemonProc};
use serde_json::{json, Value};

const METHOD: &str = "terminal.project";
fn upload(c: &mut Client, id: &str, revision: &Value, bytes: &[u8]) -> Result<Value, Value> {
    let upload = uuid_v4();
    let mut result = Value::Null;
    for (i, part) in bytes.chunks(36000).enumerate() {
        let offset = i * 36000;
        result=c.request(METHOD,json!({"action":"write","id":id,"name":"개발","revision":revision,
           "upload":upload,"offset":offset,"data_b64":b64(part),"complete":offset+part.len()==bytes.len()}))?;
        if offset + part.len() != bytes.len() {
            assert_eq!(result["kind"], "pending");
        }
    }
    Ok(result)
}

fn layout(launch: &Value, view: &str) -> Value {
    let mut tabs = vec![
        json!({"id":"t","kind":"terminal","title":"프로젝트","root":{
        "kind":"leaf","id":"a","session_id":launch["session_id"],"view_id":view}}),
    ];
    // Cross multiple frame boundaries, including non-ASCII metadata.
    for i in 0..600 {
        tabs.push(json!({"id":format!("group-{i}"),"kind":"terminal","title":"탭".repeat(30),"root":null}));
    }
    json!({"version":3,"tabs":tabs,"panes":{"a":{
        "leafId":"a","viewId":view,"workloadId":launch["workload_id"],"sessionId":launch["session_id"],
        "title":"zsh","cwd":"/project","environment":{"LANG":"ko_KR.UTF-8"},"scrollOffset":73,
        "phase":"replaying","flowBlocked":false}},"activeTabId":"t","focusedLeafId":"a"})
}

#[test]
fn reconnect_restart_and_atomic_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let mut daemon = DaemonProc::spawn_on(dir.path().into(), "project", None);
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let launch = c
        .request(
            "workload.launch",
            common::launch_request("shell", &["echo"], "1048576"),
        )
        .unwrap();
    let view = uuid_v4();
    let attach = json!({"session_id":launch["session_id"],"view_id":view,"access":"writer"});
    assert_eq!(
        c.request("session.attach", attach.clone()).unwrap()["exited"],
        false
    );
    let id = uuid_v4();
    let mut state = layout(&launch, &view);
    let raw = serde_json::to_vec(&state).unwrap();
    let revision = upload(&mut c, &id, &Value::Null, &raw).unwrap()["revision"].clone();
    assert!(revision.is_string());
    assert!(upload(&mut c, &id, &Value::Null, &raw).is_err());
    state["panes"]["a"]["environment"]["API_KEY"] = json!("sensitive-fixture");
    assert!(upload(&mut c, &id, &revision, &serde_json::to_vec(&state).unwrap()).is_err());
    let key = json!(["local", launch["session_id"]]).to_string();
    let claimed = c
        .request(
            METHOD,
            json!({"action":"claimed","except":"default","keys":[key,"unregistered"]}),
        )
        .unwrap();
    assert_eq!(claimed["keys"], json!([key]));
    let pending = json!({"action":"write","id":id,"name":"개발","revision":revision,"upload":uuid_v4(),"offset":0,"complete":false,"data_b64":b64(&raw[..36000])});
    assert_eq!(
        c.request(METHOD, pending.clone()).unwrap()["kind"],
        "pending"
    );
    assert!(c.request(METHOD, pending).is_err());
    drop(c);
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    assert_eq!(
        c.request("session.attach", attach.clone()).unwrap()["exited"],
        false
    );
    assert_eq!(
        common::snapshot_workload(&mut c, &launch["workload_id"]).unwrap()["session_id"],
        launch["session_id"]
    );
    drop(c);
    daemon.kill();
    let daemon = DaemonProc::spawn_on(dir.path().into(), "project-restart", None);
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let projects = c.request(METHOD, json!({"action":"list"})).unwrap();
    assert_eq!(projects["projects"][0]["tabs"], 601);
    assert_eq!(projects["projects"][0]["revision"], revision);
    let mut restored = Vec::new();
    for offset in (0..raw.len()).step_by(36000) {
        let response = c
            .request(
                METHOD,
                json!({"action":"read","id":id,"revision":revision,"offset":offset}),
            )
            .unwrap();
        restored.extend(unb64(response["data_b64"].as_str().unwrap()));
    }
    assert_eq!(restored, raw);
    assert_eq!(c.request("session.attach", attach).unwrap()["exited"], true);
    assert_eq!(
        common::snapshot_workload(&mut c, &launch["workload_id"]).unwrap()["state"],
        "INTERRUPTED"
    );
    let file = dir.path().join("data/terminal-projects.db");
    assert!(!String::from_utf8_lossy(&std::fs::read(&file).unwrap()).contains("sensitive-fixture"));
    let db = rusqlite::Connection::open(file).unwrap();
    db.execute("UPDATE projects SET layout = x'7b'", [])
        .unwrap();
    assert!(c
        .request(
            METHOD,
            json!({"action":"read","id":id,"revision":revision,"offset":0})
        )
        .is_err());
    assert!(c
        .request(
            METHOD,
            json!({"action":"delete","id":id,"revision":uuid_v4()})
        )
        .is_err());
    assert_eq!(
        c.request(
            METHOD,
            json!({"action":"delete","id":id,"revision":revision})
        )
        .unwrap()["kind"],
        "deleted"
    );
    assert_eq!(
        c.request(
            METHOD,
            json!({"action":"claimed","except":"default","keys":[key]})
        )
        .unwrap()["keys"],
        json!([])
    );
}

#[test]
fn capacity_never_evicts_projects_or_terminates_a_running_shell() {
    let daemon = DaemonProc::spawn("project-limit", None);
    let (mut c, _) = Client::control(&daemon.endpoint, &daemon.token);
    let launch = c
        .request(
            "workload.launch",
            common::launch_request("shell", &["echo"], "1048576"),
        )
        .unwrap();
    let empty = br#"{"version":3,"tabs":[],"panes":{}}"#;
    for _ in 0..15 {
        upload(&mut c, &uuid_v4(), &Value::Null, empty).unwrap();
    }
    let id = uuid_v4();
    let saved = upload(
        &mut c,
        &id,
        &Value::Null,
        &serde_json::to_vec(&layout(&launch, &uuid_v4())).unwrap(),
    )
    .unwrap();
    assert!(upload(&mut c, &uuid_v4(), &Value::Null, empty).is_err());
    assert_eq!(
        c.request(METHOD, json!({"action":"list"})).unwrap()["projects"]
            .as_array()
            .unwrap()
            .len(),
        16
    );
    c.request(
        METHOD,
        json!({"action":"delete","id":id,"revision":saved["revision"]}),
    )
    .unwrap();
    assert_eq!(
        common::snapshot_workload(&mut c, &launch["workload_id"]).unwrap()["state"],
        "RUNNING"
    );
}
