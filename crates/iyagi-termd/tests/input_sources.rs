//! `remote.input_sources` — who sent terminal input to this daemon: counted per source,
//! never the text.

mod common;

use serde_json::{json, Value};

use common::{b64, launch_request, relaxed_admission, uuid_v4, Client, DaemonProc};

/// A live echo shell with a writer view attached: `(session, view, epoch)`.
fn attached_shell(control: &mut Client) -> (String, String, String) {
    let launch = control
        .request(
            "workload.launch",
            launch_request("shell", &["echo"], "1048576"),
        )
        .expect("shell launch");
    assert_eq!(launch["state"], "RUNNING", "shell launches never queue");
    let session = launch["session_id"]
        .as_str()
        .expect("session id")
        .to_string();
    let view = uuid_v4();
    let attach = control
        .request(
            "session.attach",
            json!({ "session_id": session, "view_id": view, "access": "writer" }),
        )
        .expect("attach");
    let epoch = attach["epoch"].as_str().expect("epoch").to_string();
    (session, view, epoch)
}

fn send(control: &mut Client, shell: &(String, String, String), text: &str) {
    let (session, view, epoch) = shell;
    control
        .request(
            "session.input",
            json!({
                "session_id": session,
                "epoch": epoch,
                "view_id": view,
                "input_id": uuid_v4(),
                "data_b64": b64(text.as_bytes()),
            }),
        )
        .expect("session.input");
}

fn report(control: &mut Client) -> Value {
    control
        .request("remote.input_sources", json!({}))
        .expect("remote.input_sources")
}

fn local_row(report: &Value) -> &Value {
    report["sources"]
        .as_array()
        .expect("sources")
        .iter()
        .find(|source| source["origin"] == "local")
        .expect("this computer's input is counted")
}

#[test]
fn input_over_the_ipc_is_counted_per_source_and_reported_without_its_text() {
    let daemon = DaemonProc::spawn("input-sources", Some(relaxed_admission(json!({}))));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let shell = attached_shell(&mut control);
    assert!(report(&mut control)["sources"]
        .as_array()
        .expect("sources")
        .is_empty());

    const TYPED: &str = "secret-word\r";
    for _ in 0..3 {
        send(&mut control, &shell, TYPED);
    }
    let first = report(&mut control);
    let row = local_row(&first);
    assert_eq!(row["inputs"], 3);
    assert_eq!(row["bytes"], 3 * TYPED.len() as u64);
    assert!(row["device_id"].is_null(), "a person here has no device");
    assert!(row["last_minute_ms"].as_u64().is_some_and(|ms| ms > 0));
    // The report holds counts: the typed text is nowhere in it.
    assert!(!first.to_string().contains("secret-word"));
    // Only this computer's connection sent input.
    assert_eq!(first["sources"].as_array().expect("sources").len(), 1);

    // A later report keeps counting, across a minute boundary too.
    send(&mut control, &shell, "again\r");
    assert_eq!(local_row(&report(&mut control))["inputs"], 4);

    // A lower bound far in the future hides everything.
    let future = control
        .request(
            "remote.input_sources",
            json!({ "since_ms": i64::MAX as u64 }),
        )
        .expect("report");
    assert!(future["sources"].as_array().expect("sources").is_empty());

    // A bound the ledger cannot hold, or one that is not a number, is refused.
    for params in [
        json!({ "since_ms": u64::MAX }),
        json!({ "since_ms": -1 }),
        json!({ "since_ms": "1" }),
    ] {
        let error = control
            .request("remote.input_sources", params)
            .expect_err("refused");
        assert_eq!(error["code"], "INVALID_ARGUMENT", "got {error}");
    }
}
