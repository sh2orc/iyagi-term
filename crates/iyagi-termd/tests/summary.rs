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
        max_duration_ms: None,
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
            model: "openai/o3-mini".into(),
            api_key: None,
            label: None,
            mode: None,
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
    let body: serde_json::Value =
        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(body["max_completion_tokens"], 4096);
    assert!(body.get("max_tokens").is_none());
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

/// Overlapping probes need a CPU slot each; a 3-core CI runner has only one.
fn start_with_slots(dir: &std::path::Path, runtime: &tokio::runtime::Runtime) -> Daemon {
    Daemon::start_with_setup(dir.to_path_buf(), runtime.handle().clone(), |state| {
        let mut config = *state.ledger.config();
        config.logical_cpus = config.logical_cpus.max(12);
        state.ledger.set_config(config);
    })
    .unwrap()
}

fn configure_probe(
    state: &Arc<iyagi_termd_lib::state::DaemonState>,
    listener: &std::net::TcpListener,
    model: &str,
) {
    use term_contracts::metrics::{Metric, PressureLevel};
    let mut sample = state.host.lock().unwrap().0.clone().unwrap();
    sample.physical_total_bytes = Metric::measured("test", U64String::new(16 << 30).unwrap());
    sample.physical_available_bytes = Metric::measured("test", U64String::new(12 << 30).unwrap());
    *state.host.lock().unwrap() = (Some(sample), state.now_ms());
    *state.pressure_level.lock().unwrap() = PressureLevel::Normal;
    automation::ai_set(
        state,
        &AutomationAiSetParams {
            base_url: format!("http://{}/v1", listener.local_addr().unwrap()),
            model: model.into(),
            api_key: None,
            label: None,
            mode: None,
        },
    )
    .unwrap();
}

type Probe = (
    std::thread::JoinHandle<term_contracts::automation::AutomationAiTestResult>,
    std::net::TcpStream,
);

fn start_probe(
    state: &Arc<iyagi_termd_lib::state::DaemonState>,
    listener: &std::net::TcpListener,
) -> Probe {
    let state = state.clone();
    let worker = std::thread::spawn(move || automation::ai_test(&state));
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok((mut stream, _)) = listener.accept() {
            // Darwin may propagate the listener's nonblocking mode to the
            // accepted socket. Honor the bounded read timeout on this stream.
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut buf = [0; 4096];
            assert!(stream.read(&mut buf).unwrap() > 0);
            return (worker, stream);
        }
        assert!(
            !worker.is_finished() && Instant::now() < deadline,
            "probe did not reach fixture"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn reply_to_probe(mut surviving: std::net::TcpStream) -> usize {
    let body = r#"{"choices":[{"message":{"content":"OK"}}]}"#;
    write!(
        surviving,
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .unwrap();
    body.len()
}

#[test]
fn overlapping_ai_probes_release_separate_slots_on_disconnect_and_success() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let daemon = start_with_slots(dir.path(), &runtime);
    let state = daemon.state.clone();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    configure_probe(&state, &listener, "probe-fixture");
    let (first, connection) = start_probe(&state, &listener);
    let (second, surviving) = start_probe(&state, &listener);
    assert_eq!(state.ledger.active_count(), 2);
    drop(connection);
    assert!(!first.join().unwrap().ok);
    assert_eq!(state.ledger.active_count(), 1);
    let class = term_core::reservation::ResourceClass::Probe;
    assert_eq!(state.ledger.prediction_stats(class).samples, 0);
    let body_len = reply_to_probe(surviving);
    assert!(second.join().unwrap().ok);
    assert_eq!(state.ledger.active_count(), 0);
    let report = state.ledger.routing_report();
    assert_eq!(report.providers.len(), 1);
    let stats = report.providers[0].stats;
    assert_eq!(
        (
            stats.reservations,
            stats.completed,
            stats.failures,
            stats.valid
        ),
        (2, 2, 1, 1)
    );
    assert_eq!(stats.failure_bps, Some(5000));
    assert!(stats.latency_p95_ms.is_some());
    let heap = state.ledger.last_usage(class).unwrap().heap.unwrap();
    if term_platform::native_proc::supported() {
        assert!(heap.peak_bytes.unwrap() >= heap.current_bytes.unwrap());
        assert!(heap.peak_bytes.unwrap() > body_len as u64);
        assert!(heap.peak_process_rss_bytes.unwrap() >= heap.process_rss_bytes.unwrap());
        assert_eq!(
            heap.resident_credit, None,
            "overlapping calls cannot claim process RSS"
        );
        assert_eq!(state.ledger.prediction_stats(class).samples, 1);
    } else {
        assert!(heap.fallback);
        assert_eq!(state.ledger.prediction_stats(class).samples, 0);
    }
}

#[test]
fn profile_history_survives_restart_and_partial_save_without_cross_model_learning() {
    use term_core::reservation::{ResourceClass, COLD_CALL_BYTES};
    if !term_platform::native_proc::supported() {
        return;
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let launch = || Daemon::start(dir.path().to_path_buf(), runtime.handle().clone()).unwrap();
    let stop = |daemon: Daemon| {
        let lock = daemon.state.paths.lock_file();
        drop(daemon);
        // Both simulated daemon processes have this test's PID.
        std::fs::remove_file(lock).unwrap();
    };
    let call = |daemon: &Daemon, model: &str| {
        let state = &daemon.state;
        configure_probe(state, &listener, model);
        let (worker, stream) = start_probe(state, &listener);
        reply_to_probe(stream);
        assert!(worker.join().unwrap().ok);
        assert_eq!(state.ledger.active_count(), 0);
        state
            .ledger
            .prediction_stats(ResourceClass::Probe)
            .last_reserved_bytes
    };
    let daemon = launch();
    for expected in [COLD_CALL_BYTES, 16 << 20, 8 << 20] {
        assert_eq!(call(&daemon, "probe-A"), expected);
    }
    stop(daemon);
    let daemon = launch();
    assert_eq!(daemon.state.ledger.model_history().generation(), 3);
    assert!(call(&daemon, "probe-A") < COLD_CALL_BYTES);
    assert_eq!(call(&daemon, "probe-B"), COLD_CALL_BYTES);
    stop(daemon);
    let mut slots = ["model-history-v2.0.json", "model-history-v2.1.json"].map(|file| {
        let path = dir.path().join(file);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("probe-A") && !text.contains("Connection test"));
        let json: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(json["version"], 2);
        (json["history"]["generation"].as_u64().unwrap(), path)
    });
    slots.sort_by_key(|(generation, _)| *generation);
    let [(previous, _), (latest, path)] = slots;
    assert_eq!(latest, 5);
    std::fs::write(path, br#"{"version":2,"history":"#).unwrap();
    let daemon = launch();
    assert_eq!(daemon.state.ledger.model_history().generation(), previous);
    assert!(call(&daemon, "probe-A") < COLD_CALL_BYTES);
    assert_eq!(call(&daemon, "probe-B"), COLD_CALL_BYTES);
}

/// Point IYAGI_MODEL_REPLAY_DIR at a captured v2 directory for read-only
/// evaluation. Without it, exercise the real HTTP and persistence paths.
#[test]
fn profile_history_replay_captured_calls() {
    use term_core::reservation::{ResourceClass, COLD_CALL_BYTES};
    let replay = |root: &std::path::Path| {
        let budget = term_core::AdmissionRequest {
            reservation_bytes: COLD_CALL_BYTES,
            cpu_slots: 2,
        };
        let report = iyagi_termd_lib::replay_model_history(root, budget, 2).unwrap();
        let source = if std::env::var_os("IYAGI_MODEL_REPLAY_DIR").is_some() {
            "unclassified_journal"
        } else {
            "synthetic"
        };
        println!("MODEL_REPLAY {}", json!({"source":source,"replay":report}));
        report
    };
    if let Some(path) = std::env::var_os("IYAGI_MODEL_REPLAY_DIR") {
        replay(std::path::Path::new(&path));
        return;
    }
    if !term_platform::native_proc::supported() {
        return;
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let daemon = start_with_slots(dir.path(), &runtime);
    let state = &daemon.state;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    configure_probe(state, &listener, "stable-alias");
    let start = || start_probe(state, &listener);
    let finish = |(worker, mut stream): Probe, provider: u8, model: u8| {
        let body = json!({"model":"stable-alias", "system_fingerprint":format!("build-{model}"),
            "choices":[{"message":{"content":"OK"}}]})
        .to_string();
        write!(stream, "HTTP/1.1 200 OK\r\nX-Provider-Revision: vendor-{provider}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        assert!(worker.join().unwrap().ok);
        state
            .ledger
            .prediction_stats(ResourceClass::Probe)
            .last_reserved_bytes
    };

    let a = start();
    let b = start();
    finish(b, 1, 1);
    finish(a, 1, 1);
    assert_eq!(finish(start(), 1, 1), 8 << 20);
    assert!(finish(start(), 1, 1) < COLD_CALL_BYTES);

    let old = start();
    finish(start(), 2, 1);
    finish(old, 1, 1);
    // All six reservations were observed, but the late old revision
    // cannot train the memory predictor.
    assert_eq!(state.ledger.model_history().generation(), 6);
    assert_eq!(finish(start(), 2, 1), 16 << 20);
    finish(start(), 2, 1);
    assert!(finish(start(), 2, 1) < COLD_CALL_BYTES);
    finish(start(), 2, 2);
    assert_eq!(finish(start(), 2, 2), 16 << 20);
    assert_eq!(state.ledger.active_count(), 0);
    drop(daemon);
    let report = replay(dir.path());
    let stats = report.routing.providers[0].stats;
    assert_eq!(
        (stats.reservations, stats.completed, stats.valid),
        (11, 11, 11)
    );
    assert_eq!(stats.quality_bps, Some(10_000));
    assert!(
        report.calibrated_v3.mean_absolute_error_bytes
            < report.revision_aware_v2.mean_absolute_error_bytes
    );
    assert_eq!(report.calibrated_v3.underestimated, 0);
    assert!(report.calibrated_v3.wait_p95_ms <= report.revision_aware_v2.wait_p95_ms);
    assert!(report.calibrated_v3.calls_per_second >= report.revision_aware_v2.calls_per_second);
    for metrics in [
        report.exact_bucket_v1,
        report.revision_aware_v2,
        report.calibrated_v3,
    ] {
        assert_eq!((metrics.admitted, metrics.rejected), (10, 0));
        assert!(metrics.calls_per_second > 0.0);
        assert!(metrics.mean_absolute_error_bytes > 0);
    }
}

#[test]
fn profile_history_synthetic_capture_import_replay_is_private_and_read_only() {
    use iyagi_termd_lib::{export_capture, import_capture, CaptureSource};
    use term_contracts::metrics::PressureLevel;
    use term_core::reservation::{
        CallOutcome, ModelKey, ModelRevision, OutcomeLabels, ReservationOptions, ResourceClass,
        UsageSample,
    };
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let config = root.join("config");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::write(
        config.join("dispatch-slo.json"),
        r#"{"http":{"prefer":"balanced"}}"#,
    )
    .unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let daemon = Daemon::start(root.to_owned(), runtime.handle().clone()).unwrap();
    let ledger = &daemon.state.ledger;
    let keys = [91, 92].map(|id| ModelKey::route([id; 16], [id; 32], false, 100));
    let host = || term_core::AdmissionHost {
        total_bytes: 16 << 30,
        available_bytes: Some(12 << 30),
        sample_age_ms: 0,
        reconciliation_required: false,
        pressure: PressureLevel::Normal,
    };
    let waiter = || {
        ledger.waiter().with_options(ReservationOptions {
            class: ResourceClass::Writer,
            ..Default::default()
        })
    };
    let record = |key, id| {
        let lease = waiter().acquire_model(key, true, host).unwrap();
        lease.bind_proposal([id; 16]);
        lease.call_outcome(CallOutcome::Valid);
        lease.model_response(
            ModelRevision {
                provider: Some([81; 16]),
                model: Some([82; 16]),
            },
            false,
        );
        lease.record(Some(UsageSample {
            cpu_ms: 1,
            resident_bytes: 4 << 20,
        }));
    };
    for id in 0..8 {
        record(keys[id as usize % 2], id + 60);
    }
    let barrier = std::sync::Barrier::new(3);
    std::thread::scope(|scope| {
        for field in 0..3 {
            let barrier = &barrier;
            scope.spawn(move || {
                barrier.wait();
                for id in 0..8 {
                    let good = id % 2 == 1;
                    let labels = OutcomeLabels {
                        adopted: (field == 0).then_some(good),
                        reworked: (field == 1).then_some(!good),
                        verified: (field == 2).then_some(good),
                    };
                    assert!(ledger.label_proposal([id + 60; 16], labels));
                    assert!(!ledger.label_proposal([id + 60; 16], labels));
                }
            });
        }
    });
    let (call, index) = waiter()
        .acquire_ranked(keys.map(|k| (k, true)), true, host)
        .unwrap();
    assert_eq!(index, 1);
    call.call_outcome(CallOutcome::Cancelled);
    drop(call);
    assert_eq!(ledger.active_count(), 0);
    let original = ledger.model_history();
    let generation = original.generation();
    assert_eq!(generation, 33);
    let lock = daemon.state.paths.lock_file();
    drop(daemon);
    // Both in-process fixture daemons share a PID.
    std::fs::remove_file(lock).unwrap();

    let path = root.join("anonymous.json");
    let cmd = || std::process::Command::new(env!("CARGO_BIN_EXE_iyagi-termd"));
    let output = cmd()
        .arg("--data-dir")
        .arg(root)
        .args(["capture-export", "--source", "synthetic", "--output"])
        .arg(&path)
        .output()
        .unwrap();
    assert!(output.status.success(), "{:?}", output.stderr);
    assert!(export_capture(root, &path, CaptureSource::Synthetic).is_err());
    let bytes = std::fs::read(&path).unwrap();
    let fixture: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(fixture["payload"]["version"], 5);
    assert_eq!(fixture["payload"]["source"], "synthetic");
    let history = &fixture["payload"]["history"];
    assert_eq!(history["rows"][0]["arrival_ms"], 0);
    assert_eq!(history["attempts"].as_array().unwrap().len(), 9);
    assert!(!history.to_string().contains("proposal"));
    for id in [60, 81, 82, 91, 92] {
        assert!(!history
            .to_string()
            .contains(&serde_json::to_string(&[id; 16]).unwrap()));
        assert!(!history
            .to_string()
            .contains(&serde_json::to_string(&[id; 32]).unwrap()));
    }
    let budget = term_core::AdmissionRequest {
        reservation_bytes: 32 << 20,
        cpu_slots: 2,
    };
    let capture = import_capture(&path).unwrap();
    let report = capture.replay(budget, 2).unwrap();
    assert_eq!(report.source, CaptureSource::Synthetic);
    assert!(report.provenance.synthetic && report.provenance.offline_only);
    assert_eq!(report.provenance.domain, "http");
    assert_eq!(report.provenance.analysis_version, 4);
    assert_eq!(report.provenance.recorded_analysis_version, Some(4));
    assert_eq!(
        report.provenance.quality_policy,
        "snipw10_session_bootstrap95_v3"
    );
    let itt = report
        .replay
        .analysis
        .itt
        .iter()
        .find(|s| s.assigned == 1)
        .unwrap();
    assert_eq!((itt.missing, itt.cancelled_or_unsent), (1, 1));
    assert_eq!((itt.worst_bps, itt.best_bps), (Some(0), Some(10000)));
    assert_eq!(itt.evidence.ipw, None);
    assert_eq!(report.replay.analysis.cohorts.len(), 3);
    // The last call was cancelled before any revision was observed.
    let unknown = report
        .replay
        .analysis
        .cohorts
        .iter()
        .find(|c| c.key.revision == ModelRevision::default())
        .unwrap();
    assert_eq!(unknown.observed.stats.cancelled, 1);
    assert_eq!(unknown.observed.stats.completed, 0);
    assert_eq!(unknown.observed.raw_quality_bps, None);
    assert_eq!(report.replay.analysis.observed.stats.quality.samples, 8);
    assert!(report.replay.analysis.cohorts.iter().all(|c| !c.fitted));
    assert_eq!(report.replay.analysis.paired_decisions, 1);
    assert_eq!(report.replay.analysis.both_eligible, 1);
    assert_eq!(
        serde_json::to_vec(&report).unwrap(),
        serde_json::to_vec(&capture.replay(budget, 2).unwrap()).unwrap()
    );
    let ranking = &report.replay.routing.rankings[0];
    assert_eq!(ranking.order, [1, 0]);
    assert_eq!(ranking.selected, 1);
    assert!(!ranking.fallback_allowed);
    assert_eq!(ranking.prior_stats[1].quality.verification_bps, Some(10000));
    assert_eq!(ranking.prior_stats[0].quality.score_bps, Some(2000));
    assert_eq!(report.replay.calibrated_v3.admitted, 8);
    for option in ["--cpu-slots", "--concurrency"] {
        let failed = cmd()
            .args(["capture-replay", "--input"])
            .arg(&path)
            .args([option, "0"])
            .output()
            .unwrap();
        assert!(!failed.status.success());
        let error = String::from_utf8_lossy(&failed.stderr);
        assert!(error.contains(option), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }
    let cli = cmd()
        .args(["capture-replay", "--input"])
        .arg(&path)
        .output()
        .unwrap();
    assert!(cli.status.success(), "{:?}", cli.stderr);
    assert_eq!(cli.stdout, serde_json::to_vec(&report).unwrap());
    let bad = root.join("bad.json");
    std::fs::write(&bad, &bytes[..bytes.len() / 2]).unwrap();
    assert!(import_capture(&bad).is_err());
    for (key, value) in [
        ("source", json!("operational")),
        ("version", json!(6)),
        ("prompt", json!("private")),
    ] {
        let mut altered = fixture.clone();
        altered["payload"][key] = value;
        std::fs::write(&bad, altered.to_string()).unwrap();
        assert!(import_capture(&bad).is_err());
    }
    // Recomputing the checksum cannot turn a raw local journal into
    // a valid anonymous exchange file.
    #[derive(serde::Serialize)]
    struct Raw<'a> {
        version: u32,
        source: CaptureSource,
        history: &'a term_core::reservation::ModelHistory,
    }
    use sha2::Digest;
    let payload = Raw {
        version: 1,
        source: CaptureSource::Synthetic,
        history: &original,
    };
    let sha256: [u8; 32] = sha2::Sha256::digest(serde_json::to_vec(&payload).unwrap()).into();
    std::fs::write(&bad, json!({"payload":payload,"sha256":sha256}).to_string()).unwrap();
    assert!(import_capture(&bad).is_err());
    #[derive(serde::Serialize)]
    struct Timed {
        version: u32,
        source: CaptureSource,
        history: term_core::reservation::ModelHistory,
        analysis_version: u32,
    }
    let timed = |version, h| {
        let payload = Timed {
            version,
            source: CaptureSource::Synthetic,
            history: serde_json::from_value(h).unwrap(),
            analysis_version: version - 1,
        };
        let sha256: [u8; 32] = sha2::Sha256::digest(serde_json::to_vec(&payload).unwrap()).into();
        std::fs::write(&bad, json!({"payload":payload,"sha256":sha256}).to_string()).unwrap();
        import_capture(&bad)
    };
    assert!(timed(2, history.clone()).is_err());
    let mut corrupt = history.clone();
    let route = &mut corrupt["attempts"][8]["decision"]["candidates"][0];
    route["propensity"]["exposed"] = json!(65);
    assert!(timed(5, corrupt).is_err());
    let mut older = history.clone();
    for c in older["attempts"][8]["decision"]["candidates"]
        .as_array_mut()
        .unwrap()
    {
        c.as_object_mut().unwrap().remove("propensity");
        c["stats"].as_object_mut().unwrap().remove("evidence");
    }
    let v2 = timed(2, older).unwrap().replay(budget, 2).unwrap();
    assert!(v2.provenance.synthetic && v2.provenance.offline_only);
    assert_eq!(v2.provenance.recorded_analysis_version, Some(1));
    assert!(v2.replay.analysis.itt.is_empty());
    // A v1 file lacks label chronology. Its aggregate observations remain
    // readable but must not generate a fitted policy.
    let mut legacy = history.clone();
    legacy["generation"] = json!(9);
    for attempt in legacy["attempts"].as_array_mut().unwrap() {
        attempt["profile"]
            .as_object_mut()
            .unwrap()
            .remove("sequence");
        if let Some(candidates) = attempt
            .pointer_mut("/decision/candidates")
            .and_then(serde_json::Value::as_array_mut)
        {
            for candidate in candidates {
                candidate.as_object_mut().unwrap().remove("known_revision");
                candidate.as_object_mut().unwrap().remove("propensity");
                candidate["stats"]
                    .as_object_mut()
                    .unwrap()
                    .remove("evidence");
            }
        }
    }
    let legacy = serde_json::from_value(legacy).unwrap();
    let payload = Raw {
        version: 1,
        source: CaptureSource::Synthetic,
        history: &legacy,
    };
    let sha256: [u8; 32] = sha2::Sha256::digest(serde_json::to_vec(&payload).unwrap()).into();
    std::fs::write(&bad, json!({"payload":payload,"sha256":sha256}).to_string()).unwrap();
    let v1 = import_capture(&bad).unwrap().replay(budget, 2).unwrap();
    assert!(v1.provenance.synthetic);
    assert_eq!(v1.replay.analysis.legacy_attempts, 9);
    assert!(v1.replay.analysis.cohorts.is_empty());
    assert!(v1.replay.analysis.shadow.is_empty());
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    let daemon = Daemon::start(root.to_owned(), runtime.handle().clone()).unwrap();
    assert_eq!(daemon.state.ledger.model_history().generation(), generation);
    let stats = daemon
        .state
        .ledger
        .model_offer(ResourceClass::Writer, keys[1])
        .stats;
    assert_eq!((stats.quality.samples, stats.quality.passed), (4, 4));
    daemon.state.ledger.clear_proposal_labels();
    assert_eq!(
        daemon
            .state
            .ledger
            .model_offer(ResourceClass::Writer, keys[1])
            .stats
            .quality
            .samples,
        0
    );
}

#[path = "support/collector.rs"]
mod collector;

#[test]
fn profile_history_signed_synthetic_studies_require_disjoint_sufficient_samples() {
    use iyagi_termd_lib::{export_capture, sign_capture, validate_study, CaptureSource};
    use term_core::reservation::{
        CallOutcome, ModelKey, ModelRevision, OutcomeLabels, ReservationOptions, ResourceClass,
    };
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let seed = root.join("seed");
    let public = root.join("public");
    let secret = iroh::SecretKey::generate();
    std::fs::write(&seed, secret.to_bytes()).unwrap();
    std::fs::write(&public, secret.public().as_bytes()).unwrap();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let capture = |name: &str, n: u8, cost: u64| {
        let path = root.join(name);
        std::fs::create_dir(&path).unwrap();
        std::fs::create_dir(path.join("config")).unwrap();
        std::fs::write(
            path.join("config/capture-source.json"),
            json!({"source":"synthetic","collector_id":vec![24u8;16]}).to_string(),
        )
        .unwrap();
        let daemon = Daemon::start(path.clone(), rt.handle().clone()).unwrap();
        let l = &daemon.state.ledger;
        let keys = [
            collector::route(),
            ModelKey::route([62; 16], [62; 32], false, 200),
        ];
        let host = || term_core::AdmissionHost {
            total_bytes: 16 << 30,
            available_bytes: Some(12 << 30),
            sample_age_ms: 0,
            pressure: term_contracts::metrics::PressureLevel::Normal,
            reconciliation_required: false,
        };
        let mut tokens = vec![];
        for i in 0..n {
            let mut waiter = l.waiter().with_options(ReservationOptions {
                class: ResourceClass::Writer,
                ..Default::default()
            });
            let j = if name == "batch-biased" && i >= 2 {
                usize::from(i % 5 == 0)
            } else {
                usize::from(i % 2)
            };
            let lease = if i < 2 {
                waiter.acquire_model(keys[j], true, host).unwrap()
            } else {
                let (lease, index) = waiter
                    .acquire_ranked([(keys[j], true), (keys[1 - j], true)], true, host)
                    .unwrap();
                assert_eq!(index, 0);
                lease
            };
            lease.call_outcome(CallOutcome::Valid);
            lease.model_response(
                ModelRevision {
                    provider: Some([80; 16]),
                    model: Some([81; 16]),
                },
                false,
            );
            lease.model_cost(cost);
            lease.bind_proposal([i; 16]);
            // Repeat one session every ten calls in both cohorts.
            let session = if i >= 10 && i % 10 == 0 { i - 2 } else { i };
            let mut id = [session + 1; 16];
            id[15] = cost as u8;
            lease.bind_session(id);
            tokens.push(i);
        }
        std::thread::scope(|s| {
            for chunk in tokens.chunks(7) {
                s.spawn(move || {
                    for &i in chunk {
                        assert!(l.label_proposal(
                            [i; 16],
                            OutcomeLabels {
                                verified: Some(i % 6 != 0),
                                ..Default::default()
                            }
                        ));
                    }
                });
            }
        });
        assert_eq!(l.active_count(), 0);
        drop(daemon);
        let out = path.join("synthetic.json");
        export_capture(&path, &out, CaptureSource::Synthetic).unwrap();
        out
    };
    let window_start = collector::now() - 1000;
    let reference = capture("reference", 30, 10);
    let holdout = capture("holdout", 30, 11);
    let sparse = capture("sparse", 8, 12);
    let sign =
        |input: &std::path::Path, name: &str, role: &str, start: u64, offset: u8| {
            let fixture: serde_json::Value =
                serde_json::from_slice(&std::fs::read(input).unwrap()).unwrap();
            assert_eq!(fixture["payload"]["source"], "synthetic");
            let size = fixture["payload"]["history"]["attempts"]
                .as_array()
                .unwrap()
                .len();
            let units: Vec<_> = (0..size).map(|j| [offset + j as u8; 16]).collect();
            let manifest = root.join(format!("{name}.manifest"));
            std::fs::write(&manifest,json!({
            "payload_sha256":fixture["sha256"],"study":[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16],
            "role":role,"start_ms":start,"end_ms":start+100000,"target":2,"units":units
        }).to_string()).unwrap();
            let out = root.join(format!("{name}.signed"));
            sign_capture(input, &manifest, &seed, &out).unwrap();
            assert!(sign_capture(input, &manifest, &seed, &out).is_err());
            let raw = std::fs::read_to_string(&out).unwrap();
            assert!(!raw.contains(&serde_json::to_string(&units[0]).unwrap()));
            assert!(!raw.contains(&serde_json::to_string(&[61u8; 32]).unwrap()));
            out
        };
    let a = sign(&reference, "train", "reference", 1, 101);
    let b = sign(&holdout, "test", "holdout", 100001, 150);
    let check = |path: &std::path::Path| validate_study(&a, path, &public);
    let report = check(&b).unwrap();
    assert!(report.signatures_verified && report.deidentified && report.disjoint);
    assert!(report.synthetic && report.reference.sufficient && report.holdout.sufficient);
    assert_eq!(report.policy_cap_bps, None);
    assert_eq!(report.holdout.assigned, 14);
    assert_eq!(report.holdout.evidence.paired, 12);
    assert!(report.holdout.evidence.ipw.unwrap().bootstrap.is_some());
    let cli = std::process::Command::new(env!("CARGO_BIN_EXE_iyagi-termd"))
        .args(["capture-validate", "--reference"])
        .arg(&a)
        .arg("--holdout")
        .arg(&b)
        .arg("--public-key")
        .arg(&public)
        .output()
        .unwrap();
    assert!(cli.status.success(), "{:?}", cli.stderr);
    assert_eq!(cli.stdout, serde_json::to_vec(&report).unwrap());
    let small = sign(&sparse, "small", "holdout", 100001, 150);
    assert!(!check(&small).unwrap().holdout.sufficient);
    for bad in [
        sign(&holdout, "same-unit", "holdout", 100001, 130),
        sign(&holdout, "intersection", "holdout", 99999, 150),
        sign(&reference, "duplicate", "holdout", 100001, 150),
        sign(&holdout, "role", "reference", 100001, 150),
    ] {
        assert!(check(&bad).is_err());
    }
    let forged = root.join("forged");
    let raw = std::fs::read_to_string(&b).unwrap();
    for tampered in [
        raw.replace("\"start_ms\":100001", "\"start_ms\":100002"),
        raw.replace("\"synthetic\"", "\"operational\""),
        raw.replacen('{', "{\"prompt\":\"sensitive\",", 1),
    ] {
        std::fs::write(&forged, tampered).unwrap();
        assert!(check(&forged).is_err());
    }
    // A synthetic study crosses a key rotation. A collector keeps stable
    // random session IDs even when the signing secret changes.
    use sha2::{Digest, Sha256};
    let rotated = iroh::SecretKey::generate();
    let new_seed = root.join("next-seed");
    std::fs::write(&new_seed, rotated.to_bytes()).unwrap();
    let kid = |sk: &iroh::SecretKey| <[u8; 32]>::from(Sha256::digest(sk.public().as_bytes()));
    let collector = [24u8; 16];
    let study = [35u8; 16];
    let registry = root.join("trust.json");
    let trust = json!({"version":1,"generation":2,"collector_id":collector,"study":study,"source":"synthetic",
    "keys":[
      {"key_id":kid(&secret),"public_key":secret.public().as_bytes(),"valid_from_ms":1,"valid_until_ms":100002},
      {"key_id":kid(&rotated),"public_key":rotated.public().as_bytes(),"valid_from_ms":100002,"valid_until_ms":300000}
    ]});
    std::fs::write(&registry, trust.to_string()).unwrap();
    let tagged = |input: &std::path::Path,
                  name: &str,
                  reference: bool,
                  session_offset: u8,
                  split: bool| {
        let capsule: serde_json::Value =
            serde_json::from_slice(&std::fs::read(input).unwrap()).unwrap();
        let n = capsule["payload"]["history"]["attempts"]
            .as_array()
            .unwrap()
            .len();
        let (role, first, sk, path, offset) = if reference {
            ("reference", 1, &secret, &seed, 1u8)
        } else {
            ("holdout", 100002, &rotated, &new_seed, 101u8)
        };
        let units: Vec<_> = (0..n as u8).map(|i| [i + offset; 16]).collect();
        let sessions: Vec<_> = (0..n as u8)
            .map(|i| {
                let k = if !split && i >= 10 && i % 10 == 0 {
                    i - 2
                } else {
                    i
                };
                [session_offset + k; 16]
            })
            .collect();
        let manifest = root.join(format!("{name}.manifest"));
        let out = root.join(format!("{name}.signed"));
        let meta = json!({"payload_sha256":capsule["sha256"],"study":study,"role":role,
            "start_ms":first,"end_ms":first+100000,"target":2,"units":units,
            "origin":{"collector_id":collector,"key_id":kid(sk),"signed_at_ms":first+100000,"sessions":sessions}});
        std::fs::write(&manifest, meta.to_string()).unwrap();
        sign_capture(input, &manifest, path, &out).map(|_| out)
    };
    let ca = capture("cluster-train", 70, 19);
    collector::collect(root, window_start, true);
    let split = collector::now() + 1;
    std::thread::sleep(Duration::from_millis(4));
    let cb = capture("cluster-eval", 70, 20);
    collector::collect(root, split, false);
    for (label, cost, n) in [
        ("reference", 21, 70),
        ("holdout", 22, 70),
        ("biased", 23, 70),
        ("small", 24, 8),
        ("later-reference", 25, 70),
        ("later-holdout", 26, 70),
        ("last-reference", 27, 70),
        ("last-holdout", 28, 70),
    ] {
        let start = collector::now();
        std::thread::sleep(Duration::from_millis(4));
        let name = format!("batch-{label}");
        let role = if label.ends_with("reference") {
            "reference"
        } else {
            "holdout"
        };
        capture(&name, n, cost);
        let spec = root.join(format!("{name}.spec"));
        std::fs::write(&spec,json!({"version":1,"study":vec![35u8;16],"collector_id":vec![24u8;16],
            "source":"synthetic","role":role,"class":"Writer","start_ms":start,"end_ms":collector::now(),"target":2}).to_string()).unwrap();
        iyagi_termd_lib::collect_capture(
            &root.join(&name),
            &spec,
            &root.join("next-seed"),
            &root.join("source.seed"),
            &root.join(format!("{name}.collected")),
        )
        .unwrap();
    }
    let first = tagged(&ca, "cert-a", true, 1, false).unwrap();
    let second = tagged(&cb, "cert-b", false, 120, false).unwrap();
    let check_pair = |right: &std::path::Path| validate_study(&first, right, &registry);
    assert!(tagged(&cb, "split", false, 120, true).is_err());
    let shared = tagged(&cb, "shared", false, 65, false).unwrap();
    assert!(check_pair(&shared).is_err());
    let thin = tagged(&sparse, "thin", false, 120, false).unwrap();
    let thin_report = check_pair(&thin).unwrap();
    assert!(!thin_report.independent_sessions);
    assert_eq!(
        serde_json::to_value(&thin_report.assessment).unwrap()["verdict"],
        "sparse"
    );
    assert!(thin_report.policy_cap_bps.is_none());
    assert_eq!(thin_report.coverage.unwrap().coverage_bps, None);
    let report = check_pair(&second).unwrap();
    assert!(report.rotated && report.synthetic && report.independent_sessions);
    assert_eq!(
        report.reference.origin.as_ref().unwrap().key_id,
        kid(&secret)
    );
    assert_eq!(report.holdout.origin.as_ref().unwrap().epoch, 1);
    assert_eq!(report.holdout.distinct_sessions, Some(64));
    assert_eq!(report.holdout.cohort.class, ResourceClass::Writer);
    assert!(report.holdout.cohort.revision.provider.is_some());
    assert_ne!(report.holdout.cohort.model, [61; 32]);
    let cluster = report.holdout.evidence.cluster.unwrap();
    assert_eq!(
        (cluster.tagged, cluster.sessions, cluster.supported),
        (34, 28, 26)
    );
    assert_eq!(cluster.interval.unwrap().bootstrap.unwrap().replicates, 400);
    let coverage = report.coverage.as_ref().unwrap();
    assert_eq!(
        (coverage.trials, coverage.hits, coverage.coverage_bps),
        (3, 3, Some(10000))
    );
    assert!(coverage.passes);
    assert_eq!(report.policy_cap_bps, None);
    assert_eq!(
        serde_json::to_vec(&report).unwrap(),
        serde_json::to_vec(&check_pair(&second).unwrap()).unwrap()
    );
    let cli = std::process::Command::new(env!("CARGO_BIN_EXE_iyagi-termd"))
        .args(["capture-validate", "--reference"])
        .arg(&first)
        .arg("--holdout")
        .arg(&second)
        .arg("--keyring")
        .arg(&registry)
        .output()
        .unwrap();
    assert!(cli.status.success(), "{:?}", cli.stderr);
    assert_eq!(cli.stdout, serde_json::to_vec(&report).unwrap());
    assert!(validate_study(&first, &second, &public).is_err());
    for (pointer, value) in [
        ("/collector_id", json!(vec![9u8; 16])),
        ("/keys/0/valid_until_ms", json!(100001)),
        ("/keys/1/valid_from_ms", json!(100000)),
        ("/keys/1/key_id", json!(kid(&secret))),
        ("/source", json!("operational")),
    ] {
        let mut bad = trust.clone();
        *bad.pointer_mut(pointer).unwrap() = value;
        std::fs::write(&registry, bad.to_string()).unwrap();
        assert!(check_pair(&second).is_err(), "{pointer}");
    }
    for i in 0..2 {
        let mut revoked = trust.clone();
        revoked["keys"][i]["revoked_at_ms"] = json!(250000);
        std::fs::write(&registry, revoked.to_string()).unwrap();
        assert!(check_pair(&second).is_err());
    }
    std::fs::write(&registry, trust.to_string()).unwrap();
    let bytes = std::fs::read_to_string(&second).unwrap();
    assert!(!bytes.contains(&serde_json::to_string(&[120u8; 16]).unwrap()));
    let mut forged = bytes.into_bytes();
    let mark = b"\"signature\":[";
    let start = forged.windows(mark.len()).position(|s| s == mark).unwrap() + mark.len();
    let end = start + forged[start..].iter().position(|c| *c == b',').unwrap();
    let digit = &mut forged[end - 1];
    *digit = if *digit == b'1' { b'2' } else { b'1' };
    let altered = root.join("forged-signature");
    std::fs::write(&altered, forged).unwrap();
    assert!(check_pair(&altered).is_err());
    collector::exercise(root, &rt, trust, window_start, split);
    std::fs::write(&public, iroh::SecretKey::generate().public().as_bytes()).unwrap();
    assert!(check(&b).is_err());
}
