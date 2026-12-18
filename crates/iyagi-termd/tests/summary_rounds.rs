#![cfg(unix)]
//! Scheduled summary rounds against a provider that counts its calls. A file of
//! its own: the daemon keeps one AI connection per process, so a second
//! in-process daemon in `summary.rs` would replace this test's provider.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use iyagi_termd_lib::state::DaemonState;
use iyagi_termd_lib::{automation, handoff, orchestrator, Daemon};
use serde_json::json;
use term_contracts::automation::AutomationAiSetParams;
use term_contracts::ids::{RequestId, SessionId, U64String};
use term_contracts::launch::{Enforcement, LaunchMode, LaunchPolicy, LaunchRequest, Priority};
use term_contracts::remote::ExecutorChoice;
use term_contracts::summary::SummaryConfig;

fn launch(state: &Arc<DaemonState>, cwd: &std::path::Path, script: &str) -> SessionId {
    let request = LaunchRequest {
        request_id: RequestId::generate(),
        profile_id: "summary-rounds".into(),
        cwd: cwd.to_string_lossy().into_owned(),
        program: "/bin/sh".into(),
        argv: vec!["-c".into(), script.into()],
        env_overrides: Default::default(),
        mode: LaunchMode::Shell,
        executor: ExecutorChoice::Local,
        cols: 80,
        rows: 24,
        priority: Priority(1),
        policy: LaunchPolicy {
            reservation_bytes: U64String::new(1).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        },
        max_duration_ms: None,
        claude_provider: None,
    };
    orchestrator::launch(Arc::clone(state), request)
        .unwrap()
        .session_id
}

/// One HTTP request, headers and body, from a client that sends Content-Length.
fn read_request(stream: &mut TcpStream) -> String {
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut request = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        let count = stream.read(&mut buffer).unwrap();
        if count == 0 {
            break;
        }
        request.extend_from_slice(&buffer[..count]);
        let Some(header_end) = request.windows(4).position(|part| part == b"\r\n\r\n") else {
            continue;
        };
        let headers = String::from_utf8_lossy(&request[..header_end]);
        let length = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        if request.len() >= header_end + 4 + length {
            break;
        }
    }
    String::from_utf8_lossy(&request).into_owned()
}

/// A provider that answers every request and keeps each one, so the test counts calls.
fn counting_provider() -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    let requests = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&requests);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let request = read_request(&mut stream);
            let round = {
                let mut seen = seen.lock().unwrap();
                seen.push(request);
                seen.len()
            };
            let answer = json!({"status": "working", "summary": format!("round {round}"), "needs_attention": false});
            let body = serde_json::to_vec(
                &json!({"choices": [{"message": {"content": answer.to_string()}}]}),
            )
            .unwrap();
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).unwrap();
            stream.write_all(&body).unwrap();
        }
    });
    (base_url, requests)
}

/// The terminal's output so far, read from its journal like a summary does.
fn printed(state: &DaemonState, id: &SessionId) -> String {
    let session = state.session(id).unwrap();
    if let Some(writer) = session.journal_inner.lock().unwrap().clone() {
        writer.lock().unwrap().flush_now();
    }
    let through = session.last_seq.load(Ordering::Acquire).max(1);
    handoff::read_page(&session.journal_path, 1, through).unwrap_or_default()
}

fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn scheduled_rounds_call_only_for_terminals_turned_on_with_new_output_within_the_cap() {
    let (base_url, requests) = counting_provider();
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let daemon = Daemon::start(dir.path().to_path_buf(), runtime.handle().clone()).unwrap();
    let state = &daemon.state;
    let ai = AutomationAiSetParams {
        base_url,
        model: "summary-test".into(),
        api_key: None,
        label: None,
        mode: None,
    };
    automation::ai_set(state, &ai).unwrap();
    // A day-long interval keeps the daemon's own loop out; the test runs each round.
    let on = SummaryConfig {
        enabled: true,
        interval_min: 1440,
        max_calls_per_hour: 2,
    };
    state.summary.set_config(on.clone()).unwrap();
    let chosen = launch(state, dir.path(), "printf 'alpha\\n'; cat");
    let left_off = launch(state, dir.path(), "printf 'bravo\\n'; cat");
    let quiet = launch(state, dir.path(), "cat");
    for id in [&chosen, &quiet] {
        state.summary.set_enabled(state, id.clone(), true).unwrap();
    }
    wait_until("the first output of both terminals", || {
        printed(state, &chosen).contains("alpha") && printed(state, &left_off).contains("bravo")
    });
    let calls = || requests.lock().unwrap().len();
    let record = |id: &SessionId| state.summary.list(state, Some(vec![id.clone()])).remove(0);
    let round = || state.summary.run_round(state, || false);

    // A failed opt-in must not expose this terminal to later scheduled rounds.
    let blocked = dir
        .path()
        .join("summaries")
        .join(format!("{left_off}.json"));
    std::fs::create_dir(&blocked).unwrap();
    assert!(state
        .summary
        .set_enabled(state, left_off.clone(), true)
        .is_err());
    std::fs::remove_dir(&blocked).unwrap();
    round();
    assert!(!requests
        .lock()
        .unwrap()
        .iter()
        .any(|body| body.contains("bravo")));
    assert!(!record(&left_off).enabled);
    assert_eq!(
        calls(),
        1,
        "only the terminal turned on, and with output, is summarized"
    );
    assert!(requests.lock().unwrap()[0].contains("alpha"));
    assert!(!requests.lock().unwrap()[0].contains("bravo"));
    assert_eq!(record(&chosen).summary, "round 1");
    for id in [&left_off, &quiet] {
        let untouched = record(id);
        assert_eq!((untouched.updated_at_ms, untouched.error), (0, None));
    }

    round();
    assert_eq!(calls(), 1, "no new output, no call");
    assert_eq!(record(&chosen).error, None);

    let session = state.session(&chosen).unwrap();
    let workload = state.workload_entry(&session.workload_id).unwrap();
    let actor = workload.lock().unwrap().actor.clone().unwrap();
    let before = session.last_seq.load(Ordering::Acquire);
    actor.resize(100, 30).unwrap();
    wait_until("the resize record", || {
        session.last_seq.load(Ordering::Acquire) > before
    });
    round();
    assert_eq!(calls(), 1, "a resize is not new output");
    assert_eq!(record(&chosen).error, None);

    state
        .summary
        .set_config(SummaryConfig {
            enabled: false,
            ..on.clone()
        })
        .unwrap();
    actor
        .write_input("summary-round-charlie", b"charlie\n")
        .unwrap();
    wait_until("charlie", || record(&chosen).stale);
    round();
    assert_eq!(calls(), 1, "nothing is called while summaries are off");

    state.summary.set_config(on.clone()).unwrap();
    round();
    assert_eq!(calls(), 2);
    assert!(requests.lock().unwrap()[1].contains("charlie"));
    for request in requests.lock().unwrap().iter() {
        let body: serde_json::Value =
            serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body["max_tokens"], 4096);
        assert!(body.get("max_completion_tokens").is_none());
    }
    assert_eq!(record(&chosen).summary, "round 2");

    actor
        .write_input("summary-round-delta", b"delta\n")
        .unwrap();
    wait_until("delta", || record(&chosen).stale);
    round();
    assert_eq!(calls(), 2, "the hourly cap is checked before any request");
    assert_eq!(
        record(&chosen).error.as_deref(),
        Some("hourly summary call limit reached")
    );

    // With room under the cap, a reservation that cannot be saved still stops the call.
    state
        .summary
        .set_config(SummaryConfig {
            max_calls_per_hour: 3,
            ..on
        })
        .unwrap();
    let budget = dir.path().join("summary-budget.json");
    std::fs::remove_file(&budget).unwrap();
    std::fs::create_dir(&budget).unwrap();
    round();
    assert_eq!(calls(), 2, "an unsaved reservation means no call");
    assert!(record(&chosen)
        .error
        .unwrap()
        .starts_with("summary storage failed"));

    assert!(
        state.summary.run_now(state, left_off.clone()).is_err(),
        "a terminal left off is never summarized"
    );
    assert_eq!(calls(), 2);

    // The failed reservation sent nothing. Recovery should leave one call, not zero or three.
    std::fs::remove_dir(&budget).unwrap();
    round();
    assert_eq!(
        calls(),
        3,
        "the final slot is available after storage recovers"
    );
    assert!(requests.lock().unwrap()[2].contains("delta"));
    assert_eq!(record(&chosen).error, None);
    actor.write_input("summary-round-echo", b"echo\n").unwrap();
    wait_until("echo", || record(&chosen).stale);
    round();
    assert_eq!(calls(), 3);
    assert_eq!(
        record(&chosen).error.as_deref(),
        Some("hourly summary call limit reached")
    );

    state
        .summary
        .set_enabled(state, left_off.clone(), true)
        .unwrap();
    assert!(record(&left_off).enabled);

    orchestrator::stop_all_workloads(state);
    let _ = daemon.state.shutdown.send(true);
    drop(daemon);
    drop(runtime);
}
