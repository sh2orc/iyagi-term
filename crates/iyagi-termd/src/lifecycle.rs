//! Daemon lifecycle: idle-exit watcher and crash-reconciliation assessment
//! (spec `02-runner.md` §1, `01-contracts.md` §6).

use std::sync::Arc;
use std::time::{Duration, Instant};

use term_contracts::state::WorkloadState;
use term_platform::identity;

use crate::state::DaemonState;

/// Assess the reconciliation report produced by `Storage::open`: every
/// workload left non-terminal by a previous daemon became INTERRUPTED;
/// `reconciliation_required` is set when an ownership row names a process
/// that is still verifiably alive (full identity match on pid, start_token
/// and boot_id; a bare pid is never enough, spec §1/§6). New managed
/// admission is then conservative (WAIT_TELEMETRY via the admission input).
pub fn assess_reconciliation(
    state: &Arc<DaemonState>,
    report: Vec<term_storage::ReconciledWorkload>,
) -> Result<(), term_storage::StorageError> {
    let mut reserved_roots = state.storage.interrupted_reserved_shell_identities()?;
    reserved_roots.retain(reserved_root_may_be_alive);
    let mut survivors = 0;
    let mut survivor_identities = Vec::new();
    let mut interrupted = Vec::new();
    // 스토리지가 이력의 진실 원본이다: 세션 id와 기록된 사실(mode·policy·
    // priority·exit)은 거기서 가져온다. 무작위 session_id를 만들면 스냅샷·
    // `session.search`·멱등 재전송이 같은 워크로드에 다른 id를 답한다. 정리할
    // 것이 없는 깨끗한 시작에는 이 표(지금까지의 세션 전체)를 읽지 않는다.
    let stored_sessions = if report.is_empty() {
        Vec::new()
    } else {
        state.storage.sessions().unwrap_or_default()
    };
    let mut registry = state.workloads.lock().unwrap_or_else(|p| p.into_inner());
    for reconciled in &report {
        let record = state
            .storage
            .workload_record(&reconciled.workload_id)
            .ok()
            .flatten();
        let session_id = stored_sessions
            .iter()
            .find(|s| s.workload_id == reconciled.workload_id)
            .map(|s| s.id.clone())
            .unwrap_or_else(term_contracts::ids::SessionId::generate);
        let policy = record
            .as_ref()
            .map(|r| term_contracts::launch::LaunchPolicy {
                reservation_bytes: r.reservation_bytes.clone(),
                cpu_slots: r.cpu_slots,
                enforcement: r.enforcement,
                memory_max_bytes: r.memory_max_bytes.clone(),
                cpu_max_cores: r.cpu_max_cores,
                pids_max: r.pids_max,
            })
            .unwrap_or(term_contracts::launch::LaunchPolicy {
                reservation_bytes: term_contracts::U64String::new(2 << 30).expect("fits"),
                cpu_slots: 1,
                enforcement: term_contracts::launch::Enforcement::Observe,
                memory_max_bytes: None,
                cpu_max_cores: None,
                pids_max: None,
            });
        // Register the reconciled workload so snapshots report it.
        let entry = crate::state::WorkloadEntry {
            workload_id: reconciled.workload_id.clone(),
            session_id,
            request_id: None,
            mode: record
                .as_ref()
                .map(|r| r.mode)
                .unwrap_or(term_contracts::launch::LaunchMode::Managed),
            state: term_contracts::state::WorkloadState::Interrupted,
            title: format!("{} (interrupted)", reconciled.workload_id),
            cwd: String::new(),
            program: String::new(),
            requested_policy: policy.clone(),
            policy,
            priority: record
                .as_ref()
                .map(|r| r.priority)
                .unwrap_or(term_contracts::launch::Priority(1)),
            max_duration: None,
            shell_deadline: None,
            descriptor: None,
            queue_reason: None,
            starting_recovery_at: None,
            cancel_requested: record.as_ref().is_some_and(|r| r.cancel_requested),
            root_exited: record.as_ref().is_some_and(|r| r.root_exited),
            exit_code: record.as_ref().and_then(|r| r.exit_code),
            last_error_code: Some("DAEMON_RESTART".to_string()),
            missing_capabilities: Vec::new(),
            group: None,
            actor: None,
            reservation_released: true,
            reserved: false,
            gate_exit_code: std::sync::Mutex::new(None),
            connection: term_contracts::state::TerminalConnection::Detached,
            shell_pid: None,
            kimi_handoff_effort: None,
            agent: None,
            launch_stamp: None,
            heavy_task: None,
            finalized: true,
            claude_provider: None,
            redactor: None,
        };
        registry.insert(
            reconciled.workload_id.clone(),
            Arc::new(std::sync::Mutex::new(entry)),
        );
        interrupted.push(reconciled.workload_id.clone());

        if let Some(ownership) = &reconciled.ownership {
            let alive = identity::process_identity(ownership.identity.pid)
                .is_some_and(|current| current.same_process(&ownership.identity));
            if alive {
                survivors += 1;
                survivor_identities.push(ownership.identity.clone());
                tracing::warn!(
                    workload = %reconciled.workload_id,
                    pid = ownership.identity.pid,
                    "reconciliation: owned process still alive; managed admission will be conservative"
                );
            }
        }
    }
    drop(registry);
    // 재조정된 INTERRUPTED도 종료 상태다 — 종료 워크로드 보관 링을 똑같이
    // 탄다(오래된 데이터 디렉터리를 다시 열어도 레지스트리가 유계로 남는다).
    for workload_id in &interrupted {
        state.note_workload_terminal(workload_id);
    }
    let reserved_count = reserved_roots.len();
    *state
        .reconciliation_reserved_roots
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = reserved_roots;
    if survivors > 0 {
        *state
            .reconciliation_survivors
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some((Instant::now(), survivor_identities));
    }
    if survivors > 0 || reserved_count > 0 {
        state
            .reconciliation_required
            .store(true, std::sync::atomic::Ordering::Release);
    }
    if !report.is_empty() {
        tracing::info!(
            interrupted = report.len(),
            survivors,
            "crash reconciliation applied (no auto-respawn)"
        );
    }
    Ok(())
}

fn should_idle_exit(
    remote_enabled: bool,
    clients: usize,
    active: usize,
    idle_for: Duration,
    threshold: Duration,
    handoffs_pending: bool,
) -> bool {
    !remote_enabled && clients == 0 && active == 0 && idle_for >= threshold && !handoffs_pending
}

/// Idle-exit: no clients AND no active workloads for `idle_exit` → clean
/// shutdown (spec 02-runner §1.5). Log retention alone never counts, and an
/// enabled remote listener keeps the daemon available for new clients.
/// Supervised loop body (`supervisor::spawn_supervised`).
pub fn run_idle_watcher(state: Arc<DaemonState>) {
    {
        let threshold = state.config.idle_exit();
        // 종료 신호 수신기는 루프 밖에서 한 번만 만든다.
        let shutdown = state.shutdown.subscribe();
        loop {
            if *shutdown.borrow() {
                return;
            }
            std::thread::sleep(Duration::from_secs(1).min(threshold));
            let idle_for = {
                let last = *state
                    .last_activity
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                let now_active = Instant::now();
                now_active.duration_since(last)
            };
            let clients = state
                .connections
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .len();
            let active = state.active_workload_count();
            if should_idle_exit(
                state.remote.config().enabled,
                clients,
                active,
                idle_for,
                threshold,
                state
                    .handoffs
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .has_pending(),
            ) {
                tracing::info!(
                    idle_ms = idle_for.as_millis() as u64,
                    "idle exit: no clients and no active workloads"
                );
                let _ = state.shutdown.send(true);
                return;
            }
        }
    }
}

/// Wait until every registered workload reaches a terminal state (bounded).
pub fn wait_for_terminal(state: &Arc<DaemonState>, timeout: Duration) {
    wait_while_any(state, timeout, |s| !s.is_terminal());
}

/// Shutdown that keeps workloads (restart, OS signal): only workloads already
/// on their way out (STOPPING/DRAINING) get a moment to finish. A running
/// shell never ends by itself here, so waiting for it would just hold the
/// singleton lock for the whole timeout whenever a terminal is open — and the
/// app's restart, waiting for that lock, would be late by as much.
pub fn wait_for_winding_down(state: &Arc<DaemonState>, timeout: Duration) {
    wait_while_any(state, timeout, |s| {
        matches!(s, WorkloadState::Stopping | WorkloadState::Draining)
    });
}

fn wait_while_any(
    state: &Arc<DaemonState>,
    timeout: Duration,
    pending: impl Fn(WorkloadState) -> bool,
) {
    // A contended lock means the workload may still be pending. Retry within
    // the shutdown budget instead of blocking the deadline check.
    fn try_guard<T>(lock: &std::sync::Mutex<T>) -> Option<std::sync::MutexGuard<'_, T>> {
        match lock.try_lock() {
            Ok(guard) => Some(guard),
            Err(std::sync::TryLockError::Poisoned(err)) => Some(err.into_inner()),
            Err(std::sync::TryLockError::WouldBlock) => None,
        }
    }

    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        let waiting = try_guard(&state.workloads).is_none_or(|workloads| {
            workloads
                .values()
                .any(|entry| try_guard(entry).is_none_or(|guard| pending(guard.state)))
        });
        if !waiting {
            return;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(Duration::from_millis(50).min(remaining));
    }
}

/// 아직 같은 프로세스인 생존자만 남기고, 재조정을 끝낼지 판정한다(모두
/// 사라졌거나 유예가 지났다).
fn prune_survivors(
    survivors: &mut Vec<term_contracts::ids::ProcessIdentity>,
    grace_expired: bool,
) -> bool {
    survivors.retain(|recorded| {
        identity::process_identity(recorded.pid).is_some_and(|live| live.same_process(recorded))
    });
    survivors.is_empty() || grace_expired
}

/// An unreadable but still existing PID remains uncertain. Never signal it;
/// keep admission blocked until identity or process absence is established.
fn reserved_root_may_be_alive(recorded: &term_contracts::ids::ProcessIdentity) -> bool {
    if let Some(current) = identity::process_identity(recorded.pid) {
        return current.same_process(recorded);
    }
    #[cfg(unix)]
    {
        if identity::boot_id() != recorded.boot_id {
            return false;
        }
        if !identity::boot_id_reliable() {
            return true;
        }
        // A PTY session can outlive its leader. Unknown inventory keeps the
        // reconciliation gate closed rather than releasing on root exit.
        crate::reserved_session::live_session_members(recorded) != Some(0)
    }
    #[cfg(not(unix))]
    true
}

/// 생존자가 남아 있어도 이만큼 지나면 재조정을 끝낸다. 그 프로세스들의
/// 메모리는 이미 호스트 가용량에 반영돼 있다 — 관리 예약 장부에만 없을
/// 뿐이라, 영원히 막을 이유는 없다(유예는 사용자가 정리할 시간).
pub const RECONCILIATION_GRACE: Duration = Duration::from_secs(120);

/// 재조정 생존자를 다시 확인한다(텔레메트리 틱마다, 싸다 — 생존자 몇 개의
/// 신원 조회). 모두 사라졌거나 유예가 지났으면 `reconciliation_required`를
/// 끄고 revision을 올린다(대기열이 다음 판정에서 다시 승인한다).
pub fn recheck_reconciliation(state: &DaemonState) {
    if !state
        .reconciliation_required
        .load(std::sync::atomic::Ordering::Acquire)
    {
        return;
    }
    let mut survivors = state
        .reconciliation_survivors
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let (cleared, remaining, expired) = match survivors.as_mut() {
        Some((since, identities)) => {
            let expired = since.elapsed() >= RECONCILIATION_GRACE;
            (
                prune_survivors(identities, expired),
                identities.len(),
                expired,
            )
        }
        // 생존자 목록 없이 켜진 플래그(예전 경로) — 더 기다릴 근거가 없다.
        None => (true, 0, false),
    };
    if cleared {
        *survivors = None;
    }
    drop(survivors);
    let mut reserved = state
        .reconciliation_reserved_roots
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    reserved.retain(reserved_root_may_be_alive);
    if !cleared || !reserved.is_empty() {
        return;
    }
    drop(reserved);
    state
        .reconciliation_required
        .store(false, std::sync::atomic::Ordering::Release);
    state.bump_revision();
    tracing::info!(
        remaining,
        expired,
        "reconciliation cleared; surviving processes count as host usage"
    );
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn shutdown_wait_respects_deadline_while_workloads_are_locked() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        std::thread::scope(|scope| {
            let guard = state.workloads.lock().unwrap();
            let (tx, rx) = std::sync::mpsc::channel();
            let worker = Arc::clone(&state);
            scope.spawn(move || {
                let started = Instant::now();
                wait_for_winding_down(&worker, Duration::from_millis(50));
                tx.send(started.elapsed()).unwrap();
            });
            let result = rx.recv_timeout(Duration::from_millis(500));
            drop(guard);
            let elapsed =
                result.expect("shutdown must not wait indefinitely for the workload lock");
            assert!(elapsed >= Duration::from_millis(50));
        });
    }

    #[test]
    fn remote_enabled_blocks_idle_exit_without_changing_other_guards() {
        let threshold = Duration::from_secs(300);
        assert!(should_idle_exit(false, 0, 0, threshold, threshold, false));
        assert!(!should_idle_exit(true, 0, 0, threshold, threshold, false));
        assert!(!should_idle_exit(false, 1, 0, threshold, threshold, false));
        assert!(!should_idle_exit(false, 0, 1, threshold, threshold, false));
        assert!(!should_idle_exit(false, 0, 0, threshold, threshold, true));
        assert!(!should_idle_exit(
            false,
            0,
            0,
            threshold - Duration::from_secs(1),
            threshold,
            false
        ));
    }

    /// 살아 있는 생존자는 유예 안에서 재조정을 붙잡고, 사라지면(또는 유예가
    /// 지나면) 놓는다. 이미 없는 신원은 바로 빠진다.
    #[cfg(unix)]
    #[test]
    fn survivors_hold_reconciliation_only_while_alive_or_within_grace() {
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn sleep");
        let alive = identity::process_identity(child.id()).expect("identity");
        let gone = term_contracts::ids::ProcessIdentity {
            pid: u32::MAX - 3,
            start_token: "gone".to_string(),
            boot_id: alive.boot_id.clone(),
        };
        let mut survivors = vec![alive.clone(), gone];
        assert!(
            !prune_survivors(&mut survivors, false),
            "살아 있으면 붙잡는다"
        );
        assert_eq!(survivors, vec![alive.clone()], "없는 신원은 빠진다");
        assert!(
            prune_survivors(&mut survivors.clone(), true),
            "유예가 지나면 놓는다"
        );
        let _ = child.kill();
        let _ = child.wait();
        assert!(
            prune_survivors(&mut survivors, false),
            "모두 사라지면 놓는다"
        );
        assert!(survivors.is_empty());
    }

    #[test]
    fn reserved_shell_root_remains_blocked_after_grace_until_it_exits() {
        struct ChildGuard(std::process::Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let mut child = ChildGuard(
            std::process::Command::new("sleep")
                .arg("30")
                .spawn()
                .unwrap(),
        );
        let identity = identity::process_identity(child.0.id()).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        *state.reconciliation_survivors.lock().unwrap() = Some((
            Instant::now() - RECONCILIATION_GRACE - Duration::from_secs(1),
            vec![identity.clone()],
        ));
        *state.reconciliation_reserved_roots.lock().unwrap() = vec![identity];
        state
            .reconciliation_required
            .store(true, std::sync::atomic::Ordering::Release);
        recheck_reconciliation(&state);
        assert!(state
            .reconciliation_required
            .load(std::sync::atomic::Ordering::Acquire));
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        recheck_reconciliation(&state);
        assert!(!state
            .reconciliation_required
            .load(std::sync::atomic::Ordering::Acquire));
    }

    #[test]
    fn reused_pid_does_not_keep_a_reserved_shell_blocked() {
        let mut stale = identity::process_identity(std::process::id()).unwrap();
        stale.start_token.push_str("-stale");
        assert!(!reserved_root_may_be_alive(&stale));
    }
}
