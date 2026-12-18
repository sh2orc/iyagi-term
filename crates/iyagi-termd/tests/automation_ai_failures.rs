//! Exercise the real writer with an isolated daemon and a loopback provider.
mod common;

use common::{Client, DaemonProc};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::TcpListener;
use std::time::{Duration, Instant};

enum Response {
    Empty,
    Silent,
}

fn check_failure(response: Response) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let daemon = DaemonProc::spawn("ai-failures", Some(common::relaxed_admission(json!({}))));
    let (mut client, _hello) = Client::control(&daemon.endpoint, &daemon.token);
    let shell = client
        .request(
            "workload.launch",
            common::launch_request("shell", &["echo", "--raw"], "1048576"),
        )
        .unwrap();
    assert_eq!(shell["state"], "RUNNING");
    client
        .request("automation.ai.set", json!({"base_url":url,"model":"local"}))
        .unwrap();

    // A custom provider deadline requires a published rule.
    let spec = json!({
        "target": {"kind":"all"}, "trigger":{"kind":"every","interval_ms":3600000},
        "text":"", "submit":true, "protected":true,
        "writer":{"goal":"Check the build","policy":{
            "base_url":url,"model":"local","threshold":"always","timeout_secs":1
        }}
    });
    let mut book = client
        .request("automation.versions", json!({"action":"read"}))
        .unwrap();
    for action in ["save", "validate", "compare", "approve", "publish"] {
        let mut params =
            json!({"action":action,"rule_id":book["rule_id"],"revision":book["revision"]});
        if action == "save" {
            params["spec"] = spec.clone();
        }
        book = client.request("automation.versions", params).unwrap();
    }
    for action in ["resume", "fire_now"] {
        client
            .request(
                "automation.update",
                json!({"rule_id":book["rule_id"],"action":action}),
            )
            .unwrap();
    }

    let deadline = Instant::now() + Duration::from_secs(10);
    let stream = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(e) if e.kind() == ErrorKind::WouldBlock && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(e) => panic!("no provider request: {e}"),
        }
    };
    stream.set_nonblocking(false).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut reader = BufReader::new(stream);
    let mut length = None;
    let mut request_id = None;
    for line in reader.by_ref().lines() {
        let line = line.unwrap();
        if line.is_empty() {
            break;
        }
        if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            length = Some(n.trim().parse::<usize>().unwrap());
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("x-request-id") {
                request_id = Some(value.trim().to_owned());
            }
        }
    }
    let mut body = vec![0; length.expect("provider request length")];
    reader.read_exact(&mut body).unwrap();
    let request: Value = serde_json::from_slice(&body).unwrap();
    assert!(request["messages"][1]["content"]
        .as_str()
        .unwrap()
        .contains("Check the build"));

    // Keep the socket open in the silent case so the writer hits its own deadline.
    let reason = match response {
        Response::Empty => {
            let body =
                json!({"choices":[{"message":{"role":"assistant","content":""}}]}).to_string();
            write!(reader.get_mut(), "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            "ai-empty-reply"
        }
        Response::Silent => "ai-error",
    };
    let failed = loop {
        let event = client
            .wait_event(
                "automation.changed",
                deadline.saturating_duration_since(Instant::now()),
            )
            .expect("missing failure notification");
        match event["change"].as_str() {
            Some("failed") => break event,
            Some("fired" | "held" | "paused") => panic!("unexpected action: {event}"),
            _ => {}
        }
    };
    assert_eq!(failed["rule_id"], book["rule_id"]);
    assert_eq!(failed["session_id"], shell["session_id"]);
    assert_eq!(failed["reason_code"], reason, "{failed}");
    assert!(failed["text"].is_null());
    let status = client
        .request("automation.providers", json!({"action":"read"}))
        .unwrap();
    let calls = status["recent"].as_array().unwrap();
    assert_eq!(calls.len(), 1, "{status}");
    let call = &calls[0];
    assert_eq!(call["request_id"], request_id.expect("X-Request-ID"));
    assert_eq!(call["attempt"], 1);
    match response {
        Response::Empty => {
            assert!(failed["detail"].is_null());
            assert_eq!(call["outcome"], "invalid_response");
        }
        Response::Silent => {
            assert_eq!(failed["detail"], "AI request timed out");
            assert_eq!(call["outcome"], "timeout");
            // Allow for the admission budget and timer granularity.
            let elapsed = call["elapsed_ms"].as_u64().unwrap();
            assert!((900..2000).contains(&elapsed), "{call}");
        }
    }
    let list = client.request("automation.list", json!({})).unwrap();
    let target = &list["rules"][0]["targets"][0];
    assert_eq!(target["session_id"], shell["session_id"]);
    assert_eq!(target["fires"], 0);
    assert!(target["pending_text"].is_null());
    assert_eq!(listener.accept().unwrap_err().kind(), ErrorKind::WouldBlock);

    // The Unix raw echo fixture returns even a lone Enter. Replay and then
    // send a marker: any prior input would precede it or share its frame.
    #[cfg(unix)]
    {
        let mut data = Client::data(&daemon.endpoint, _hello["data_token"].as_str().unwrap());
        let view = common::uuid_v4();
        let session = &shell["session_id"];
        let attach = client
            .request(
                "session.attach",
                json!({
                    "session_id":session, "view_id":view, "access":"writer"
                }),
            )
            .unwrap();
        client
            .request(
                "session.input",
                json!({
                    "session_id":session, "view_id":view, "epoch":attach["epoch"],
                    "input_id":common::uuid_v4(), "data_b64":common::b64(b"!")
                }),
            )
            .unwrap();
        loop {
            let frame = data
                .wait_event("session.output", Duration::from_secs(3))
                .expect("echo");
            if frame["kind"] == "output" {
                assert_eq!(frame["data_b64"], common::b64(b"!"));
                break;
            }
        }
    }
}

#[test]
fn empty_completion_reports_no_input() {
    check_failure(Response::Empty);
}

#[test]
fn silent_provider_times_out_without_an_inline_retry() {
    check_failure(Response::Silent);
}
