//! 세션 시작의 예외 조건을 실제 데몬·PTY로 띄워 보는 시험(04-ui §2-4, 01 §4).
//!
//! 데몬은 열 수 없는 요청을 사유와 함께 거절해 UI가 대체 경로·대체 셸로
//! 다시 열 수 있게 하고, 공간·자원 때문에 거절하던 경우는 받아들이는 쪽으로
//! 버틴다:
//! - 쓸 수 없는 시작 경로: `reason_code`(사라짐·디렉터리 아님·권한 없음)를
//!   싣고, 그 상위 경로로는 열린다.
//! - `env`로 감싼 셸이 지워졌으면 127로 끝나는 PTY 대신 PROGRAM_NOT_FOUND.
//! - 전역 저널 예산이 찼으면 새 셸을 열기 전에 끝난 세션의 저널부터 비운다.
//! - 비울 저널이 없어도(고정된 저널이 예산을 다 쥐어도) 짧은 기록으로 연다.
//! - 호스트가 받을 수 없는 관리 실행 예약은 거절 대신 받을 수 있는 최대로 줄인다.

mod common;

use common::{launch_request, wait_workload_state, Client, DaemonProc};
use serde_json::{json, Value};
use std::path::Path;
use std::time::{Duration, Instant};

fn shell_at(cwd: &Path, program: &str, argv: &[&str]) -> Value {
    let mut request = launch_request("shell", argv, "2147483648");
    request["cwd"] = json!(cwd.to_string_lossy());
    request["program"] = json!(program);
    request
}

fn reason(err: &Value) -> &str {
    err["details"]["reason_code"].as_str().unwrap_or_default()
}

#[test]
fn unusable_cwd_is_rejected_with_a_reason_and_the_parent_still_opens() {
    let daemon = DaemonProc::spawn("launch-cwd", None);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let fixture = common::fixture_bin();
    let base = tempfile::tempdir().unwrap();
    let project = base.path().join("project");
    std::fs::create_dir(&project).unwrap();

    // 지워진 worktree: 사유 cwd_missing. UI는 상위 경로로 다시 연다.
    let gone = project.join("wt").join("feature");
    let err = control
        .request(
            "workload.launch",
            shell_at(&gone, &fixture, &["--hold-ms", "2000"]),
        )
        .expect_err("missing cwd");
    assert_eq!(err["code"], "CWD_UNAVAILABLE", "{err}");
    assert_eq!(reason(&err), "cwd_missing", "{err}");
    let opened = control
        .request(
            "workload.launch",
            shell_at(&project, &fixture, &["--hold-ms", "2000"]),
        )
        .expect("parent opens");
    assert_eq!(opened["state"], "RUNNING", "{opened}");

    // 파일을 경로로 받으면 cwd_not_directory.
    let file = project.join("notes.txt");
    std::fs::write(&file, b"x").unwrap();
    let err = control
        .request(
            "workload.launch",
            shell_at(&file, &fixture, &["--hold-ms", "10"]),
        )
        .expect_err("file cwd");
    assert_eq!(reason(&err), "cwd_not_directory", "{err}");

    // 들어갈 수 없는 디렉터리: 예전에는 경로 검사를 통과한 뒤 자식의 chdir이
    // 실패해 SPAWN_FAILED로 보였다 — 이제 경로 문제로 거절돼 대체 경로를 탄다.
    #[cfg(unix)]
    if unsafe { libc::geteuid() } != 0 {
        use std::os::unix::fs::PermissionsExt as _;
        let locked = project.join("locked");
        std::fs::create_dir(&locked).unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o600)).unwrap();
        let result = control.request(
            "workload.launch",
            shell_at(&locked, &fixture, &["--hold-ms", "10"]),
        );
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700)).unwrap();
        let err = result.expect_err("locked cwd");
        assert_eq!(err["code"], "CWD_UNAVAILABLE", "{err}");
        assert_eq!(reason(&err), "cwd_permission_denied", "{err}");
    }
}

#[cfg(unix)]
#[test]
fn shell_name_with_consecutive_dots_launches() {
    let daemon = DaemonProc::spawn("launch-dotted-shell", None);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let dir = tempfile::tempdir().unwrap();
    let shell = dir.path().join("shell..local");
    std::os::unix::fs::symlink("/bin/sh", &shell).unwrap();
    let launched = control
        .request(
            "workload.launch",
            shell_at(dir.path(), shell.to_str().unwrap(), &["-c", "exit 0"]),
        )
        .expect("dots inside a file name are not a parent directory");
    assert!(launched["session_id"].is_string());
    wait_workload_state(
        &mut control,
        &launched["workload_id"],
        &["SUCCEEDED"],
        Duration::from_secs(10),
    );
}

#[cfg(unix)]
#[test]
fn env_wrapped_missing_shell_is_program_not_found_instead_of_a_dead_pane() {
    let daemon = DaemonProc::spawn("launch-env-shell", None);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let cwd = std::env::temp_dir();

    // UI가 보내는 모양 그대로: env -u … <셸> -l. 셸이 지워졌다.
    let err = control
        .request(
            "workload.launch",
            shell_at(
                &cwd,
                "/usr/bin/env",
                &["-u", "NO_COLOR", "/opt/gone/bin/fish", "-l"],
            ),
        )
        .expect_err("missing wrapped shell");
    assert_eq!(err["code"], "PROGRAM_NOT_FOUND", "{err}");
    assert_eq!(reason(&err), "wrapped_program_missing", "{err}");
    assert_eq!(err["details"]["program"], "/opt/gone/bin/fish", "{err}");

    // 대체 셸(UI의 다음 후보)은 그대로 열린다.
    let fixture = common::fixture_bin();
    let opened = control
        .request(
            "workload.launch",
            shell_at(
                &cwd,
                "/usr/bin/env",
                &["-u", "NO_COLOR", &fixture, "--hold-ms", "2000"],
            ),
        )
        .expect("wrapped existing program opens");
    assert_eq!(opened["state"], "RUNNING", "{opened}");
}

/// 저널 디렉터리에서 한 세션의 런(활성 파일 + 닫힌 세그먼트) 바이트 합.
fn journal_run_bytes(journals: &Path, session: &str) -> u64 {
    std::fs::read_dir(journals)
        .map(|entries| {
            entries
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(session))
                .filter_map(|e| e.metadata().ok())
                .map(|m| m.len())
                .sum()
        })
        .unwrap_or(0)
}

#[test]
fn a_full_journal_budget_is_relieved_before_a_new_shell_opens() {
    const BUDGET: u64 = 64 * 1024;
    let daemon = DaemonProc::spawn(
        "launch-journal-full",
        Some(json!({"limits": {
            "journal_global_bytes": BUDGET,
            "journal_session_bytes": BUDGET,
            "journal_segment_bytes": 4096,
        }})),
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let journals = daemon.data_dir.join("data/journals");

    // A: 전역 예산을 거의 다 채우고 끝난다(롤링이 자기 세그먼트만 지운다).
    let first = control
        .request(
            "workload.launch",
            launch_request(
                "shell",
                &[
                    "flood", "--bytes", "1048576", "--chunk", "1024", "--seed", "3",
                ],
                "1048576",
            ),
        )
        .expect("launch A");
    let first_session = first["session_id"].as_str().unwrap().to_string();
    wait_workload_state(
        &mut control,
        &first["workload_id"],
        &["SUCCEEDED", "FAILED"],
        Duration::from_secs(30),
    );
    // 정리는 예산의 9할을 넘어야 시작한다. A가 그 아래에서 끝난 실행은 모자란 만큼 다른 끝난 셸로 채운다.
    let used = journal_run_bytes(&journals, &first_session);
    if used * 10 <= BUDGET * 9 {
        let bytes = (BUDGET * 95 / 100 - used).to_string();
        let filler = control
            .request(
                "workload.launch",
                launch_request(
                    "shell",
                    &["flood", "--bytes", &bytes, "--chunk", "1024", "--seed", "5"],
                    "1048576",
                ),
            )
            .expect("launch the filler");
        wait_workload_state(
            &mut control,
            &filler["workload_id"],
            &["SUCCEEDED", "FAILED"],
            Duration::from_secs(30),
        );
        let used = used + journal_run_bytes(&journals, filler["session_id"].as_str().unwrap());
        assert!(used * 10 > BUDGET * 9, "the finished shells hold {used}");
    }
    // 조각 크기가 실행마다 달라 채운 비율은 정할 수 없다. B의 24 KiB가 들어갈 자리만 없으면 된다.
    let held = journal_run_bytes(&journals, &first_session);
    assert!(
        held + 24 * 1024 > BUDGET,
        "A should leave no room for B, held {held}"
    );

    // B: 열기 전에 끝난 A의 저널이 비워져 B의 출력이 온전히 기록된다. 예전에는
    // 남은 틈(< 한 세그먼트)만 쓸 수 있어 B의 기록이 몇 KiB에서 멈췄다.
    let second = control
        .request(
            "workload.launch",
            launch_request(
                "shell",
                &[
                    "flood",
                    "--bytes",
                    "24576",
                    "--chunk",
                    "1024",
                    "--seed",
                    "4",
                    "--hold-ms",
                    "3000",
                ],
                "1048576",
            ),
        )
        .expect("launch B with a full journal budget");
    assert_eq!(second["state"], "RUNNING", "{second}");
    let second_session = second["session_id"].as_str().unwrap().to_string();
    assert_eq!(
        journal_run_bytes(&journals, &first_session),
        0,
        "A's finished journal was evicted"
    );

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let recorded = journal_run_bytes(&journals, &second_session);
        if recorded >= 24 * 1024 {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "B's output stalled at {recorded} bytes"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    let summary = common::snapshot_workload(&mut control, &second["workload_id"]).expect("B");
    assert_ne!(summary["last_error_code"], "JOURNAL_LIMIT", "{summary}");
}

#[test]
fn a_journal_budget_held_by_pinned_sessions_still_opens_a_shell() {
    const BUDGET: u64 = 32 * 1024 * 1024; // 초과 허용분은 32 KiB
    let daemon = DaemonProc::spawn(
        "launch-journal-pinned",
        Some(json!({"limits": {
            "journal_global_bytes": BUDGET,
            "journal_session_bytes": BUDGET,
            "journal_segment_bytes": 1024 * 1024,
        }})),
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let journals = daemon.data_dir.join("data/journals");
    let mut flood = |bytes: &str, seed: &str| {
        let argv = [
            "flood", "--bytes", bytes, "--chunk", "16384", "--seed", seed,
        ];
        let launched = control
            .request("workload.launch", launch_request("shell", &argv, "1048576"))
            .expect("launch");
        wait_workload_state(
            &mut control,
            &launched["workload_id"],
            &["SUCCEEDED", "FAILED"],
            Duration::from_secs(60),
        );
        let summary = common::snapshot_workload(&mut control, &launched["workload_id"]).unwrap();
        (
            launched["session_id"].as_str().unwrap().to_string(),
            summary,
        )
    };

    let db = rusqlite::Connection::open(daemon.data_dir.join("data/iyagi.db")).unwrap();
    // 남은 틈(< 한 세그먼트)도 다른 고정 저널의 몫으로 채운다. 기록 조각마다 붙는 크기가 실행마다
    // 달라 한 번에 맞출 수 없으므로, 틈의 9할씩 채워 좁힌다.
    let mut held = 0;
    let mut pinned = Vec::new();
    while held + 64 * 1024 <= BUDGET {
        assert!(pinned.len() < 6, "the pinned runs hold {held}");
        let bytes = if pinned.is_empty() {
            40_000_000
        } else {
            (BUDGET - held) * 9 / 10
        };
        let (id, _) = flood(&bytes.to_string(), "3");
        db.execute("UPDATE sessions SET pinned = 1 WHERE id = ?1", [&id])
            .unwrap();
        held += journal_run_bytes(&journals, &id);
        pinned.push(id);
    }

    // 예전에는 헤더부터 거절되거나 첫 출력에서 터미널이 멈췄다.
    let (third, summary) = flood("2000000", "5");
    assert_eq!(summary["state"], "SUCCEEDED", "{summary}");
    assert_ne!(summary["last_error_code"], "JOURNAL_LIMIT", "{summary}");
    assert!(journal_run_bytes(&journals, &third) > 0);
    pinned.push(third);
    let total: u64 = pinned
        .iter()
        .map(|id| journal_run_bytes(&journals, id))
        .sum();
    assert!(total <= BUDGET + 2 * 32 * 1024, "{total}");
}

#[test]
fn oversized_managed_request_is_fitted_to_the_host_not_refused() {
    let daemon = DaemonProc::spawn("launch-managed-fit", None);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);

    // 1 PiB 예약·1024 CPU 슬롯: 어떤 호스트도 받을 수 없는 크기다.
    let mut request = launch_request("managed", &["--hold-ms", "500"], "1125899906842624");
    request["policy"]["cpu_slots"] = json!(1024);
    let outcome = control
        .request("workload.launch", request)
        .expect("fitted instead of RESOURCE_UNSCHEDULABLE");
    let state = outcome["state"].as_str().unwrap_or_default();
    assert!(
        ["QUEUED", "STARTING", "RUNNING"].contains(&state),
        "{outcome}"
    );
    let policy = &outcome["effective_policy"];
    let reserved: u64 = policy["reservation_bytes"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!(reserved > 0 && reserved < 1125899906842624, "{policy}");
    let slots = policy["cpu_slots"].as_u64().unwrap();
    assert!((1..1024).contains(&slots), "{policy}");

    // 대기열에 남았어도 그 사유는 "받을 수 없음"이 아니다.
    if let Some(summary) = common::snapshot_workload(&mut control, &outcome["workload_id"]) {
        assert_ne!(
            summary["queue_reason"], "RESOURCE_UNSCHEDULABLE",
            "{summary}"
        );
    }
    let _ = control.request(
        "workload.cancel",
        json!({"request_id": common::uuid_v4(), "workload_id": outcome["workload_id"], "force": true}),
    );
}

#[test]
fn oversized_managed_request_starts_with_the_headroom_the_host_has() {
    // 1 PiB 요청: 예산 전체로 맞추면 여유 검사가 "가용 ≥ 예산"을 요구해 대기열에서
    // 영영 나오지 못한다. 지금의 여유(A - S - P)만큼으로 맞춰 곧바로 시작해야 한다.
    // 다만 맞춤에는 "예산의 절반 아래로는 줄이지 않고 그만큼 여유가 생길 때까지
    // 기다린다"는 바닥이 있어, 예산을 메모리 전체(100%)로 두면 여유가 절반 미만인
    // 호스트에서는 바닥이 여유보다 커져 이 시험 자체가 호스트 가용 상태에 좌우된다.
    // 예산을 "측정한 여유의 바로 위"(여유 < 예산, 예산/2 ≈ 여유의 절반)로 잡으면
    // 바닥이 여유 아래로 내려오므로 "지금의 여유로 맞춰 시작한다"를 결정적으로
    // 검증한다. 예산/2 ≈ 여유/2이므로 시험이 데몬을 띄우는 사이 가용이 절반으로
    // 내려앉아도 견딘다(1.5배 예산이던 초안은 25% 하락까지만 견뎠다).
    let mut sampler = term_platform::telemetry::TelemetrySampler::new(std::sync::Arc::new(
        term_platform::telemetry::SystemClock::new(),
    ));
    let host = sampler.poll_host_now();
    let total = host.total_bytes().expect("host total");
    let available = host.available_bytes().expect("host available");
    // 예산 최소 단위가 1%라 가용이 전체의 2% 이하로 내려가면 바닥(예산/2)과
    // 여유 사이 마진이 희박해진다 — 그만큼 다급한 호스트는 이 시험의 전제 밖이다.
    assert!(
        available > total / 50,
        "host too exhausted for this spec: {total} {available}"
    );
    let percent = (available * 100 / total + 1).clamp(1, 100);
    let mut config = common::relaxed_admission(json!({}));
    config["admission"]["managed_budget_percent"] = json!(percent);
    let daemon = DaemonProc::spawn("launch-managed-fit-headroom", Some(config));
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let outcome = control
        .request(
            "workload.launch",
            launch_request("managed", &["echo"], "1125899906842624"),
        )
        .expect("fitted instead of RESOURCE_UNSCHEDULABLE");
    common::ensure_running(&mut control, &outcome, Duration::from_secs(15));
    let summary =
        common::snapshot_workload(&mut control, &outcome["workload_id"]).expect("summary");
    let reserved: u64 = summary["reservation_bytes"]
        .as_str()
        .expect("reservation_bytes")
        .parse()
        .unwrap();
    assert!(reserved < 1125899906842624, "{summary}");
    let _ = control.request(
        "workload.cancel",
        json!({"request_id": common::uuid_v4(), "workload_id": outcome["workload_id"], "force": true}),
    );
}

#[test]
fn managed_launch_right_after_startup_waits_for_telemetry_instead_of_refusing() {
    let daemon = DaemonProc::spawn(
        "launch-managed-early",
        Some(common::relaxed_admission(json!({}))),
    );
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    // 기동 직후의 관리 실행은 받아들여져 곧 시작한다. 첫 호스트 표본 전이면
    // WAIT_TELEMETRY로 잠깐 기다린다 — 표본이 없는 호스트를 "0 바이트"로 보고
    // RESOURCE_UNSCHEDULABLE로 거절하지 않는다는 판정 자체는 term-core의
    // `unknown_host_total_is_not_a_zero_budget`가 고정한다(여기서는 표본이
    // 이미 와 있을 수 있어 그 창을 결정적으로 만들 수 없다).
    let outcome = control
        .request(
            "workload.launch",
            launch_request("managed", &["--hold-ms", "500"], "268435456"),
        )
        .expect("early managed launch is accepted");
    common::ensure_running(&mut control, &outcome, Duration::from_secs(15));
}

/// 순서 검증(01 §2): 모양 검사 → 실행 위치 → 중복 → 파일 시스템. 원격 실행은
/// 아무것도 기록하지 않고 거절한다.
#[test]
fn a_remote_executor_is_refused_in_order_and_leaves_no_record() {
    let daemon = DaemonProc::spawn("launch-remote-executor", None);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut request = launch_request("shell", &["--hold-ms", "500"], "1048576");
    request["executor"] = json!({"kind": "remote", "host_id": "gpu-host"});

    // 모양이 틀렸으면 그 이유가 먼저다.
    let mut misshapen = request.clone();
    misshapen["cols"] = json!(0);
    let shape = control
        .request("workload.launch", misshapen)
        .expect_err("cols 0");
    assert!(
        !shape["message"]
            .as_str()
            .unwrap()
            .contains("remote executor"),
        "{shape}"
    );

    // 프로그램이 없어도 실행 위치 거절이 먼저다.
    request["program"] = json!("/definitely/not/here");
    let refused = control
        .request("workload.launch", request.clone())
        .expect_err("remote executor");
    assert_eq!(refused["code"], "INVALID_ARGUMENT", "{refused}");
    assert!(
        refused["message"]
            .as_str()
            .unwrap()
            .contains("remote executor"),
        "{refused}"
    );
    let snapshot = control
        .request("system.snapshot", json!({}))
        .expect("snapshot");
    assert_eq!(snapshot["workloads"], json!([]), "{snapshot}");
}
