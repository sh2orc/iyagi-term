#![cfg(unix)]

use std::io::{Read, Write};
use std::sync::Arc;
use std::time::{Duration, Instant};

use iyagi_termd_lib::{automation, orchestrator, Daemon};
use serde_json::json;
use term_contracts::agent_session::AgentSessionSource;
use term_contracts::automation::AutomationAiSetParams;
use term_contracts::ids::{RequestId, U64String};
use term_contracts::launch::{Enforcement, LaunchMode, LaunchPolicy, LaunchRequest, Priority};
use term_contracts::remote::ExecutorChoice;
use term_storage::AgentSessionUpsert;

fn launch(
    state: &Arc<iyagi_termd_lib::state::DaemonState>,
    cwd: &std::path::Path,
    script: &str,
) -> term_contracts::ids::SessionId {
    let request = LaunchRequest {
        request_id: RequestId::generate(),
        profile_id: "summary-integration".into(),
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
        claude_provider: None,
    };
    orchestrator::launch(Arc::clone(state), request)
        .unwrap()
        .session_id
}

#[test]
fn fake_openai_summary_round_trip_never_writes_the_draft() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let forbidden_name = format!("draft-must-not-run-{}", std::process::id());
    let forbidden = std::env::temp_dir().join(&forbidden_name);
    let _ = std::fs::remove_file(&forbidden);
    let forbidden_text = forbidden.to_string_lossy().into_owned();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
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
        let answer = serde_json::to_string(&json!({
            "status": "working", "summary": "ready shell", "needs_attention": false,
            "suggested_input": format!("touch {forbidden_text}")
        }))
        .unwrap();
        let body =
            serde_json::to_vec(&json!({"choices": [{"message": {"content": answer}}]})).unwrap();
        write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).unwrap();
        stream.write_all(&body).unwrap();
        request
    });

    let runtime = tokio::runtime::Runtime::new().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let daemon = Daemon::start(dir.path().to_path_buf(), runtime.handle().clone()).unwrap();
    automation::ai_set(
        &daemon.state,
        &AutomationAiSetParams {
            base_url: format!("http://{address}/v1"),
            model: "summary-test".into(),
            api_key: None,
        },
    )
    .unwrap();
    let session_id = launch(&daemon.state, dir.path(), "printf 'ready\\n'; cat");
    let session = daemon.state.session(&session_id).unwrap();
    let secret = "sk-12345678901234567890";
    daemon
        .state
        .storage
        .upsert_agent_session(AgentSessionUpsert {
            workload_id: session.workload_id.clone(),
            pty_session_id: Some(session_id.clone()),
            agent: "claude".into(),
            agent_session_id: "summary-test-session".into(),
            cwd: format!("/work/{secret}"),
            title: Some(format!("token={secret}")),
            program: None,
            source: AgentSessionSource::Hook,
        })
        .unwrap();
    daemon
        .state
        .summary
        .set_enabled(&daemon.state, session_id.clone(), true)
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    let record = loop {
        let record = daemon
            .state
            .summary
            .run_now(&daemon.state, session_id.clone())
            .unwrap();
        if record.updated_at_ms > 0 {
            break record;
        }
        assert!(Instant::now() < deadline, "initial PTY output must arrive");
        std::thread::sleep(Duration::from_millis(10));
    };
    assert_eq!(record.summary, "ready shell");
    assert!(record.suggested_input.is_some());
    let request = server.join().unwrap();
    let request = String::from_utf8_lossy(&request);
    assert!(request.contains("ready"));
    assert!(
        !request.contains(secret),
        "metadata secrets must not reach the provider"
    );
    assert!(request.contains("[redacted]"));
    assert!(!forbidden.exists(), "summary draft must not reach the PTY");
    let cached = daemon
        .state
        .summary
        .run_now(&daemon.state, session_id.clone())
        .unwrap();
    assert_eq!(cached.source_seq, record.source_seq);

    let workload = daemon.state.workload_entry(&session.workload_id).unwrap();
    let actor = workload.lock().unwrap().actor.clone().unwrap();
    actor.resize(100, 30).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while session.last_seq.load(std::sync::atomic::Ordering::Acquire) <= record.source_seq.get()
        && Instant::now() < deadline
    {
        std::thread::sleep(Duration::from_millis(10));
    }
    let resized_seq = session.last_seq.load(std::sync::atomic::Ordering::Acquire);
    assert!(
        resized_seq > record.source_seq.get(),
        "resize must be recorded"
    );
    assert!(
        !daemon
            .state
            .summary
            .list(&daemon.state, Some(vec![session_id.clone()]))[0]
            .stale,
        "a resize alone must not stale the suggestion"
    );
    actor
        .write_input("summary-stale-test", b"new output\n")
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while session.last_seq.load(std::sync::atomic::Ordering::Acquire) <= resized_seq
        && Instant::now() < deadline
    {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        session.last_seq.load(std::sync::atomic::Ordering::Acquire) > resized_seq,
        "new output must be recorded"
    );
    assert!(
        daemon
            .state
            .summary
            .list(&daemon.state, Some(vec![session_id]))[0]
            .stale,
        "new output must stale the suggestion"
    );

    let quiet_id = launch(&daemon.state, dir.path(), "cat");
    daemon
        .state
        .summary
        .set_enabled(&daemon.state, quiet_id.clone(), true)
        .unwrap();
    let quiet = daemon
        .state
        .summary
        .run_now(&daemon.state, quiet_id)
        .unwrap();
    assert_eq!(quiet.updated_at_ms, 0, "no textual output means no AI call");
    orchestrator::stop_all_workloads(&daemon.state);
    let _ = daemon.state.shutdown.send(true);
    drop(daemon);
    drop(runtime);
    let _ = std::fs::remove_file(forbidden);
}
