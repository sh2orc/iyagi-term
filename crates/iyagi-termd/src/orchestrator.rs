//! Launch pipeline, workload lifecycle, cancel, and terminal finalization.
//!
//! The managed sequence mirrors spec `02-runner.md` §3 exactly (see the
//! numbered comments in [`start_managed_admitted`]); shell mode skips the
//! gate/group (spec: "일반 셸은 task/attempt 없이 workload와 session만 가진다").

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use term_contracts::error::ErrorCode;
use term_contracts::gate::GateTarget;
use term_contracts::ids::{SessionId, WorkloadId};
use term_contracts::launch::{
    launch_fingerprint, ClaudeProvider, Enforcement, LaunchMode, LaunchPolicy, LaunchRequest,
    LaunchValidation,
};
use term_contracts::metrics::{Metric, MetricQuality, PressureLevel, UsageCoverage};
use term_contracts::remote::ExecutorChoice;
use term_contracts::session::{ExitReason, SessionExit};
use term_contracts::snapshot::QueueReason;
use term_contracts::state::{TerminalConnection, WorkloadState};
use term_contracts::workload::{ProcessOwnership, WorkloadDescriptor};
use term_contracts::RpcError;
#[cfg(test)]
use term_contracts::{ids::RequestId, launch::Priority};
use term_core::{AdmissionRequest, CoreError};
use term_pty::actor::{SessionActorConfig, TeardownInfo};
use term_pty::gate::{GateServer, StartOutcome};
use term_storage::{AttemptId, TaskId};
use term_storage::{LaunchIntent, LaunchIntentOutcome, RequestMethod, RequestResolution};

use crate::claude_provider::ResolvedClaudeProvider;
use crate::connections::SecretRedactor;
use crate::gate_listener::GateListener;
use crate::sessions::{
    release_journal, GroupWatch, NotifySink, RedactingJournal, SessionEntry, SharedJournal,
};
use crate::state::{DaemonState, WorkloadEntry};

/// Result of an accepted launch — queued or running.
#[derive(Debug, Clone)]
pub struct LaunchOutcome {
    pub workload_id: WorkloadId,
    pub session_id: SessionId,
    pub state: WorkloadState,
    pub effective_policy: term_contracts::launch::LaunchPolicy,
    pub missing_capabilities: Vec<String>,
}

/// Effective outcome of persisting a launch intent.
#[derive(Debug, Clone)]
enum RecordOutcome {
    Created,
    /// Concurrent duplicate won the insert race.
    Existing {
        workload_id: WorkloadId,
        state: WorkloadState,
    },
}

/// `workload.launch` entry point: ordered validation (spec `01-contracts.md`
/// §2 ordering), duplicate resolution, then mode-specific admission.
pub fn launch(state: Arc<DaemonState>, request: LaunchRequest) -> Result<LaunchOutcome, RpcError> {
    launch_inner(state, request, false, false, false, None)
}

/// Opt-in shell admission. A separate RPC method makes older daemons reject
/// the request instead of silently ignoring an unknown reservation field.
pub fn launch_reserved_shell(
    state: Arc<DaemonState>,
    request: LaunchRequest,
) -> Result<LaunchOutcome, RpcError> {
    if request.mode != LaunchMode::Shell {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "reserved launch requires shell mode",
        ));
    }
    launch_inner(state, request, true, false, false, None)
}

/// The dispatcher validates the architecture before entering this path.
pub(crate) fn launch_reserved_shell_arch(
    state: Arc<DaemonState>,
    request: LaunchRequest,
) -> Result<LaunchOutcome, RpcError> {
    if request.mode != LaunchMode::Shell {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "reserved launch requires shell mode",
        ));
    }
    launch_inner(state, request, true, true, false, None)
}

pub(crate) fn launch_reserved_shell_gpu(
    state: Arc<DaemonState>,
    request: LaunchRequest,
    guarded_arch: bool,
) -> Result<LaunchOutcome, RpcError> {
    if request.mode != LaunchMode::Shell {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "reserved launch requires shell mode",
        ));
    }
    launch_inner(state, request, true, guarded_arch, true, None)
}

pub(crate) fn launch_reserved_shell_resources(
    state: Arc<DaemonState>,
    request: LaunchRequest,
    guarded_arch: bool,
    gpu: bool,
    disk_bytes: u64,
) -> Result<LaunchOutcome, RpcError> {
    if request.mode != LaunchMode::Shell || disk_bytes == 0 {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "disk reservation requires shell mode and positive bytes",
        ));
    }
    launch_inner(state, request, true, guarded_arch, gpu, Some(disk_bytes))
}

fn launch_request_fingerprint(
    request: &LaunchRequest,
    reserved_shell: bool,
    guarded_arch: bool,
    gpu: bool,
    disk_bytes: Option<u64>,
) -> String {
    let original = launch_fingerprint(request);
    if !reserved_shell {
        return original;
    }
    use sha2::{Digest, Sha256};
    let source = if let Some(bytes) = disk_bytes {
        format!(
            "reserved-shell-resources-v1:{}:{guarded_arch}:{gpu}:{bytes}:{original}",
            std::env::consts::ARCH
        )
    } else if gpu {
        format!(
            "reserved-shell-gpu-v1:{}:{guarded_arch}:{original}",
            std::env::consts::ARCH
        )
    } else if guarded_arch {
        format!(
            "reserved-shell-arch-v1:{}:{original}",
            std::env::consts::ARCH
        )
    } else {
        format!("reserved-shell-v1:{original}")
    };
    format!("{:x}", Sha256::digest(source.as_bytes()))
}

fn launch_inner(
    state: Arc<DaemonState>,
    request: LaunchRequest,
    reserved_shell: bool,
    guarded_arch: bool,
    gpu: bool,
    disk_bytes: Option<u64>,
) -> Result<LaunchOutcome, RpcError> {
    // (1) Protocol/length/shape validation (pure).
    if let LaunchValidation::Invalid(reason) = request.validate() {
        return Err(RpcError::new(ErrorCode::InvalidArgument, reason));
    }
    // R2 remote execution is not implemented. Running a remote request here
    // would execute on the local host while the RPC reports success
    // (fail-open placement) — reject before anything is recorded or spawned.
    // Clients that omit `executor` deserialize to the Local default and pass.
    if request.executor != ExecutorChoice::Local {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "remote executor is not supported; executor must be local",
        ));
    }
    let fingerprint =
        launch_request_fingerprint(&request, reserved_shell, guarded_arch, gpu, disk_bytes);

    // (2) Duplicate request check BEFORE any filesystem access (spec §2:
    // 중복 요청은 실행 파일이 이후 삭제되었어도 기존 실행 결과를 반환).
    match state
        .storage
        .resolve_request(&request.request_id, &fingerprint)
    {
        Ok(RequestResolution::Existing {
            workload_id,
            state: ws,
            ..
        }) => {
            return existing_outcome(&state, &workload_id, ws);
        }
        Ok(RequestResolution::Conflict) => {
            return Err(RpcError::new(
                ErrorCode::RequestConflict,
                "request id already recorded with a different fingerprint",
            ));
        }
        Ok(RequestResolution::New) => {}
        Err(e) => return Err(storage_error(e)),
    }

    // (3) Filesystem checks: program existence, then cwd.
    if !std::path::Path::new(&request.program).is_file() {
        return Err(RpcError::new(
            ErrorCode::ProgramNotFound,
            "program file not found",
        ));
    }
    // Windows: `.cmd/.bat/.ps1` shim은 std가 `cmd.exe /c`로 감싸 실행한다 —
    // 인수 인용이 우리 손을 떠나고(02-runner §3: shim 직접 실행·`cmd /c`
    // 연결 금지) 실패는 StartFailed{-1}로만 보인다. npm이 설치한
    // `claude.cmd`/`codex.cmd`가 정확히 이 경우다.
    if cfg!(windows) && has_shell_shim_extension(&request.program) {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "program is a .cmd/.bat/.ps1 shim — register the native executable \
             (or the interpreter plus an argv prefix) instead",
        ));
    }
    // 셸 pane은 `/usr/bin/env -u … <셸> …`로 온다(UI가 상속된 색 변수를
    // 지운다). env는 늘 있으므로 감싼 셸이 지워졌으면 PTY가 뜨자마자 127로
    // 끝난 터미널만 남는다 — 감싼 실행 파일이 절대 경로면 여기서 같은
    // PROGRAM_NOT_FOUND로 거절해 UI가 기본 셸로 바꿔 열 수 있게 한다.
    if let Some(wrapped) = env_wrapped_program(&request.program, &request.argv) {
        if !std::path::Path::new(wrapped).is_file() {
            return Err(
                RpcError::new(ErrorCode::ProgramNotFound, "program file not found").with_details(
                    serde_json::json!({
                        "reason_code": "wrapped_program_missing",
                        "program": wrapped,
                    }),
                ),
            );
        }
    }
    let canonical_cwd = usable_cwd(&request.cwd)?;

    // A recorded runtime ID does not prove that Claude saved a conversation.
    // Check again here for old workspace markers and removed transcripts,
    // before spawning a process that would immediately fail its --resume.
    if let Some(id) = crate::agent_session::claude_resume_id(&request.program, &request.argv) {
        let home = request
            .env_overrides
            .get("CLAUDE_CONFIG_DIR")
            .filter(|dir| !dir.is_empty())
            .map(|dir| canonical_cwd.join(dir))
            .or_else(crate::agent_session::claude_home);
        if home.as_ref().is_some_and(|home| {
            !crate::agent_session::claude_transcript_exists(home, id, canonical_cwd.to_str())
        }) {
            return Err(RpcError::new(
                ErrorCode::InvalidArgument,
                "Claude's saved conversation file is missing. This runtime session ID cannot be resumed.",
            ).with_details(serde_json::json!({"reason_code": "claude_transcript_missing"})));
        }
    }

    if request.mode == LaunchMode::Shell
        && request.profile_id == "iyagi-handoff-claude"
        && request.claude_provider.is_none()
    {
        crate::handoff::check_claude_login(&request, &canonical_cwd)?;
    }

    // Z.ai 라우팅 해석(`claude_provider`). 실패는 workload 행이 생기기 전에
    // reason code로 끝나고, 요청은 절대 바꾸지 않는다 — fingerprint·DB·
    // title에 토큰이 들어갈 길이 없다. 토큰은 아래 env 맵으로만 흐른다.
    let gateway_pool = state.gateway.is_routable() && state.gateway.has_pool_keys();
    let claude_provider =
        crate::claude_provider::resolve(state.paths.root(), &request, gateway_pool)?;

    match request.mode {
        LaunchMode::Shell => launch_shell(
            &state,
            &request,
            canonical_cwd,
            claude_provider,
            reserved_shell,
            guarded_arch,
            gpu,
            disk_bytes,
        ),
        LaunchMode::Managed => launch_managed(&state, &request, canonical_cwd, claude_provider),
    }
}

/// Idempotent replay answer: current state of the existing workload (spec
/// §4: launch 중복 응답은 동일 workload의 현재 상태).
pub(crate) fn existing_outcome(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    ws: WorkloadState,
) -> Result<LaunchOutcome, RpcError> {
    if let Some(entry_arc) = state.workload_entry(workload_id) {
        let entry = entry_arc.lock().unwrap_or_else(|p| p.into_inner());
        return Ok(LaunchOutcome {
            workload_id: entry.workload_id.clone(),
            session_id: entry.session_id.clone(),
            state: ws,
            effective_policy: entry.policy.clone(),
            missing_capabilities: entry.missing_capabilities.clone(),
        });
    }
    // Registry miss (daemon restarted): report from storage alone.
    let Some(record) = state
        .storage
        .workload_record(workload_id)
        .map_err(storage_error)?
        .filter(|r| r.id == *workload_id)
    else {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "workload not found",
        ));
    };
    let session_id = state
        .storage
        .sessions()
        .ok()
        .and_then(|sessions| {
            sessions
                .into_iter()
                .find(|s| s.workload_id == *workload_id)
                .map(|s| s.id)
        })
        .unwrap_or_else(SessionId::generate);
    Ok(LaunchOutcome {
        workload_id: record.id.clone(),
        session_id,
        state: ws,
        effective_policy: term_contracts::launch::LaunchPolicy {
            reservation_bytes: record.reservation_bytes.clone(),
            cpu_slots: record.cpu_slots,
            enforcement: record.enforcement,
            memory_max_bytes: record.memory_max_bytes.clone(),
            cpu_max_cores: record.cpu_max_cores,
            pids_max: record.pids_max,
        },
        missing_capabilities: Vec::new(),
    })
}

// ---------------------------------------------------------------------------
// Shell mode

#[allow(clippy::too_many_arguments)]
fn launch_shell(
    state: &Arc<DaemonState>,
    request: &LaunchRequest,
    canonical_cwd: std::path::PathBuf,
    mut claude_provider: Option<ResolvedClaudeProvider>,
    reserved_shell: bool,
    guarded_arch: bool,
    gpu: bool,
    disk_bytes: Option<u64>,
) -> Result<LaunchOutcome, RpcError> {
    // Ordinary shells use the session limit only (no queue or resource
    // group); explicitly reserved shells also use the admission ledger.
    // Host memory pressure never blocks an ordinary shell launch:
    // a shell itself costs a few MB, and a host under pressure is exactly
    // when the user needs a terminal (to find and stop the offender). What
    // pressure does govern is the managed queue (WAIT_HOST_PRESSURE) and the
    // relief/guard loops over already-running workloads.
    let Some(launch_slot) = state.reserve_launch_slot() else {
        return Err(RpcError::new(
            ErrorCode::SessionLimit,
            format!("session limit {} reached", state.config.session_limit()),
        ));
    };

    let (workload_id, session_id) = (launch_slot.workload_id.clone(), SessionId::generate());
    // A failed or duplicate launch must return its slot even before the
    // workload is registered. Once running, lifecycle teardown owns it.
    let mut rollback = ShellReservationRollback {
        state,
        workload_id: None,
    };
    let mut cuda_visible_device = None;
    if reserved_shell {
        if let Some(bytes) = disk_bytes {
            cuda_visible_device = reserve_resources_shell_placement(
                state,
                &request.policy,
                &workload_id,
                bytes,
                gpu,
            )?;
        } else if gpu {
            cuda_visible_device = Some(reserve_gpu_shell_placement(
                state,
                &request.policy,
                &workload_id,
            )?);
        } else {
            reserve_shell_placement(state, &request.policy, &workload_id)?;
        }
        rollback.workload_id = Some(workload_id.clone());
    }
    if gpu
        && !cuda_visible_device
            .as_deref()
            .is_some_and(|binding| reserved_gpu_binding_is_current(state, &workload_id, binding))
    {
        return Err(placement_error(
            ErrorCode::CapabilityUnavailable,
            "reserved GPU is unavailable or its execution binding changed",
            "PLACEMENT_GPU_INVENTORY_UNAVAILABLE",
        ));
    }
    // 관측 게이트웨이가 열려 있으면 라우팅을 감싼다 — base URL은 지금
    // 포트로, 토큰은 1회용 게이트웨이 토큰으로 바뀐다(실제 키는 자식
    // 환경에 아예 실리지 않는다). `register_workload`가 redactor를 복사해
    // 가기 전에 감싸야 엔트리의 redactor도 게이트웨이 토큰을 지운다.
    if let Some(routed) = &mut claude_provider {
        if !state.gateway.rewire(routed, &workload_id, &session_id) {
            routed.require_token()?;
        }
    }
    // 여기부터 실패하면 감싸면서 발급한 게이트웨이 세션도 거둔다(종료 훅
    // `note_workload_terminal`까지 가지 않는 경로다).
    match record_intent(
        state,
        request,
        &request.policy,
        &workload_id,
        &session_id,
        reserved_shell,
        guarded_arch,
        gpu,
        disk_bytes,
    ) {
        Ok(RecordOutcome::Created) => {}
        Ok(RecordOutcome::Existing {
            workload_id: existing,
            state: ws,
        }) => {
            state.gateway.forget_workload(&workload_id);
            return existing_outcome(state, &existing, ws);
        }
        Err(error) => {
            state.gateway.forget_workload(&workload_id);
            return Err(error);
        }
    }
    let entry = register_workload(
        state,
        request,
        request.policy.clone(),
        workload_id.clone(),
        session_id.clone(),
        None,
        claude_provider.as_ref(),
    );
    if reserved_shell {
        entry.lock().unwrap_or_else(|p| p.into_inner()).reserved = true;
    }

    // STARTING commit, then direct PTY spawn (no gate/group).
    if let Err(error) = state
        .storage
        .mark_starting(&workload_id)
        .map_err(storage_error)
    {
        // No PTY exists yet. QUEUED (and STARTING if the write outcome was
        // ambiguous) can both transition to INTERRUPTED. Only mirror the
        // terminal state after storage accepts it; otherwise leave the entry
        // conservatively queued for recovery instead of inventing a result.
        // There will be no actor that needs the provider redactor.
        entry.lock().unwrap_or_else(|p| p.into_inner()).redactor = None;
        match state.storage.mark_terminal(
            &workload_id,
            WorkloadState::Interrupted,
            None,
            Some("STARTING_WRITE_FAILED".to_string()),
        ) {
            Ok(()) => {
                {
                    let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
                    guard.state = WorkloadState::Interrupted;
                    guard.last_error_code = Some("STARTING_WRITE_FAILED".to_string());
                }
                state.workload_state_changed(&workload_id);
                state.note_workload_terminal(&workload_id);
            }
            Err(cleanup_error) => {
                tracing::warn!(workload = %workload_id, error = %cleanup_error, "could not record interrupted launch");
                state.gateway.forget_workload(&workload_id);
            }
        }
        return Err(error);
    }
    set_entry_state(state, &workload_id, WorkloadState::Starting);
    state.workload_state_changed(&workload_id);

    let argv = full_argv(&request.program, &request.argv);
    let mut env = launch_env(request, &session_id, &workload_id);
    // 라우팅된 Claude pane: provider 변수와 토큰을 얹고, 상속된 provider/auth
    // 변수는 `env_remove`로 먼저 지운다(비라우팅은 빈 목록 = 예전과 동일).
    if let Some(routed) = &claude_provider {
        routed.apply(&mut env);
    }
    crate::opencode_integration::configure(state.paths.root(), &mut env);
    if let Some(device) = cuda_visible_device {
        // Override inherited and caller-provided values with the admitted GPU.
        env.insert("CUDA_VISIBLE_DEVICES".to_string(), device);
    }
    let env_remove = claude_provider
        .as_ref()
        .map(|routed| routed.env_remove.clone())
        .unwrap_or_default();
    let spawned = term_pty::pty::PtyHandle::spawn(
        request.cols,
        request.rows,
        &request.program,
        &argv,
        &env,
        &env_remove,
        canonical_cwd.to_str(),
    );
    // 자식이 환경을 복사해 갔다(성공이든 실패든). 라우팅 토큰이 든 우리 쪽
    // 사본은 여기서 지운다 — 이 맵은 더 읽지 않는다.
    crate::claude_provider::zeroize_env(&mut env);
    let pty = Arc::new(spawned.map_err(|e| {
        fail_workload(state, &workload_id, ErrorCode::SpawnFailed, &e.to_string());
        pty_spawn_error("pty spawn failed", &e)
    })?);
    // 에이전트 감시 루프가 이 셸의 자손을 훑을 수 있게 루트 pid를 남긴다.
    {
        let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        guard.shell_pid = pty.pid();
    }
    // F1: 맨 pid만으로는 재사용을 못 걸러낸다 — 관측·완화가 이 pid를 닻으로
    // 쓸 수 있게 스폰 직후 신원(pid+start token+boot id)도 찍어 둔다. 관리
    // 실행이 게이트 악수에 쓰는 것(term_platform::identity)과 같은 규칙을
    // 셸 루트에도 적용한다. 신원을 못 읽으면(스폰 직후 이미 종료한 셸 등)
    // 기록하지 않는다: 신원 없는 pid는 절대 닻이 되지 않으며 그 셸은 관측·
    // 완화 대상에서 빠질 뿐이다. RUNNING 커밋보다 먼저 끝내야 첫 관측 틱이
    // 닻 없는 셸을 보지 않는다.
    let root_identity = pty
        .pid()
        .filter(|pid| *pid > 0)
        .and_then(term_platform::identity::process_identity);
    if reserved_shell {
        let Some(identity) = root_identity.as_ref() else {
            kill_and_reap_child(state, &workload_id, &pty);
            fail_workload(
                state,
                &workload_id,
                ErrorCode::CapabilityUnavailable,
                "reserved shell identity unavailable",
            );
            return Err(RpcError::new(
                ErrorCode::CapabilityUnavailable,
                "reserved shell identity unavailable",
            ));
        };
        #[cfg(unix)]
        if !term_platform::native_proc::supported()
            || !crate::reserved_session::is_session_leader(identity)
        {
            kill_and_reap_child(state, &workload_id, &pty);
            fail_workload(
                state,
                &workload_id,
                ErrorCode::CapabilityUnavailable,
                "reserved PTY session cannot be observed",
            );
            return Err(RpcError::new(
                ErrorCode::CapabilityUnavailable,
                "reserved PTY session cannot be observed",
            ));
        }
        let ownership = ProcessOwnership {
            workload_id: workload_id.clone(),
            identity: identity.clone(),
            group_kind: term_contracts::workload::GroupKind::ObservedTree,
            group_reference: Some(term_storage::RESERVED_SHELL_OWNERSHIP_MARKER.into()),
            coverage: UsageCoverage::Partial,
        };
        if let Err(error) = state.storage.save_group_identity(ownership) {
            kill_and_reap_child(state, &workload_id, &pty);
            // Lets fail_workload wait for the session this shell started.
            state.record_shell_identity(&workload_id, identity.clone());
            fail_workload(
                state,
                &workload_id,
                ErrorCode::DaemonUnavailable,
                "reserved shell identity persistence failed",
            );
            // fail_workload released the reservation or keeps it for the session.
            rollback.workload_id = None;
            return Err(storage_error(error));
        }
    }
    if let Some(identity) = root_identity {
        state.record_shell_identity(&workload_id, identity);
    } else {
        tracing::debug!(workload = %workload_id, "shell root identity unavailable; shell observation stays off");
    }

    // The failed journal path kills the shell before releasing its slot.
    if let Err(error) = start_session_actor(
        state,
        &workload_id,
        &session_id,
        request.cols,
        request.rows,
        Arc::clone(&pty),
        None,
        claude_provider
            .as_ref()
            .map(|routed| Arc::clone(&routed.redactor)),
    ) {
        // Its only failure already ran fail_workload, which released the
        // reservation or keeps it for the reserved shell's session.
        rollback.workload_id = None;
        return Err(error);
    }

    // STARTING -> RUNNING only once the session actor is up. RUNNING ->
    // FAILED is not a legal transition, so committing RUNNING first left a
    // launch that never got an actor stuck in RUNNING: its own failure path
    // could not record FAILED at all (2026-09-17 audit, 남은 과제 #10).
    // `commit_running` keeps the exit path's race safe — a shell that
    // finished while the actor was starting already moved the row on, and
    // whoever comes second finds it done.
    //
    // 이어 받을 대화를 적어 보낸 실행은 RUNNING이 보이기 전에 그 대화를 찍는다: RUNNING 통지와 그 뒤의
    // 스냅샷이 처음부터 싣고, 세션 액터가 이미 떠 있어 찍힌 세션에 곧바로 연결할 수 있다.
    let stamped = crate::agent_watch::stamp_shell_resume(
        state,
        &workload_id,
        &request.program,
        &request.argv,
        pty.pid().unwrap_or(0),
    );
    match commit_running(state, &workload_id) {
        Ok(true) => state.workload_state_changed(&workload_id),
        // 종료 경로가 대화 기록을 닫은 뒤에 위에서 다시 열었을 수 있다 — 한 번 더 닫는다.
        Ok(false) if stamped => close_agent_sessions(state, &workload_id),
        // The exit path already committed and is finalizing this workload.
        Ok(false) => {}
        Err(e) => {
            // The actor is already up. Retire it before failing the workload
            // so its finalizer cannot commit RUNNING behind us: `commit_running`
            // only acts on a STARTING entry, so the in-memory state goes
            // terminal first. The entry lock is dropped before `cancel()` —
            // the finalizer takes the same lock.
            let actor = state.workload_entry(&workload_id).and_then(|entry| {
                let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
                guard.state = WorkloadState::Failed;
                guard.last_error_code = Some(code_as_str(ErrorCode::DaemonUnavailable));
                guard.actor.take()
            });
            if let Some(actor) = actor {
                actor.cancel();
            }
            // Stop the child before failing the workload, which releases any
            // admission slot and forgets the recorded identity.
            kill_and_reap_child(state, &workload_id, &pty);
            fail_workload(
                state,
                &workload_id,
                ErrorCode::DaemonUnavailable,
                "running commit failed",
            );
            rollback.workload_id = None;
            return Err(storage_error(e));
        }
    }

    rollback.workload_id = None;
    state.touch_activity();

    let policy = entry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .policy
        .clone();
    Ok(LaunchOutcome {
        workload_id,
        session_id,
        state: WorkloadState::Running,
        effective_policy: policy,
        missing_capabilities: Vec::new(),
    })
}

fn reserve_shell_placement(
    state: &DaemonState,
    policy: &LaunchPolicy,
    workload_id: &WorkloadId,
) -> Result<(), RpcError> {
    reserve_shell_placement_inner(state, policy, workload_id, false).map(|_| ())
}

fn placement_error(code: ErrorCode, message: &str, reason: &str) -> RpcError {
    RpcError::new(code, message).with_details(serde_json::json!({"reason_code": reason}))
}

fn placement_admission_error(error: CoreError) -> RpcError {
    let code = error.rpc_code();
    let message = error.to_string();
    match error {
        CoreError::AdmissionDenied { reason } => RpcError::new(code, message)
            .with_details(serde_json::json!({"reason": reason, "reason_code": reason})),
        _ => RpcError::new(code, message),
    }
}

fn reserve_gpu_shell_placement(
    state: &DaemonState,
    policy: &LaunchPolicy,
    workload_id: &WorkloadId,
) -> Result<String, RpcError> {
    reserve_shell_placement_inner(state, policy, workload_id, true)?.ok_or_else(|| {
        placement_error(
            ErrorCode::CapabilityUnavailable,
            "GPU binding is unavailable",
            "PLACEMENT_GPU_INVENTORY_UNAVAILABLE",
        )
    })
}

fn reject_unschedulable_placement(
    state: &DaemonState,
    host: term_core::AdmissionHost,
    request: AdmissionRequest,
) -> Result<(), RpcError> {
    let input = host.into_input(state.ledger.active_workloads(), request);
    let reason = state.ledger.config().decide(&input);
    if reason == QueueReason::ResourceUnschedulable {
        Err(placement_admission_error(CoreError::AdmissionDenied {
            reason,
        }))
    } else {
        Ok(())
    }
}

fn reserve_resources_shell_placement(
    state: &DaemonState,
    policy: &LaunchPolicy,
    workload_id: &WorkloadId,
    disk_bytes: u64,
    gpu: bool,
) -> Result<Option<String>, RpcError> {
    use term_core::reservation::{DiskPlacementError, GpuReservationError};
    let _admission = state
        .admission_gate
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    state
        .queue
        .when_empty(|| {
            let host = placement_admission_host(state).ok_or_else(|| {
                placement_error(
                    ErrorCode::Busy,
                    "fresh host memory telemetry is required",
                    "WAIT_TELEMETRY",
                )
            })?;
            if host.reconciliation_required
                || host.total_bytes == 0
                || host.available_bytes.is_none()
                || host.sample_age_ms > state.ledger.config().telemetry_stale_ms
            {
                return Err(placement_error(
                    ErrorCode::Busy,
                    "fresh host telemetry is required",
                    "WAIT_TELEMETRY",
                ));
            }
            let admission = AdmissionRequest::from(policy);
            reject_unschedulable_placement(state, host, admission)?;
            if !placement_cpu_ready(state, policy.cpu_slots) {
                return Err(placement_error(
                    ErrorCode::Busy,
                    "current CPU headroom is required",
                    "PLACEMENT_CPU_HEADROOM",
                ));
            }
            let provider = if gpu {
                Some(
                    state
                        .gpu_inventory
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .clone()
                        .ok_or_else(|| {
                            placement_error(
                                ErrorCode::CapabilityUnavailable,
                                "GPU inventory is unavailable",
                                "PLACEMENT_GPU_INVENTORY_UNAVAILABLE",
                            )
                        })?,
                )
            } else {
                None
            };
            let mut bindings = std::collections::HashMap::new();
            let gpu_inventory = provider
                .as_ref()
                .map(|provider| || bound_gpu_inventory(provider.as_ref(), &mut bindings));
            let result = reserve_combined_from_snapshot(
                state,
                &host,
                workload_id,
                admission,
                disk_bytes,
                gpu_inventory,
                || fresh_combined_placement(state, policy.cpu_slots),
            );
            let guard = match result {
                Ok(guard) => guard,
                Err(DiskPlacementError::DiskUnavailable) => {
                    return Err(placement_error(
                        ErrorCode::Busy,
                        "fresh journal disk headroom is required",
                        "PLACEMENT_DISK_HEADROOM",
                    ))
                }
                Err(DiskPlacementError::InsufficientDisk) => {
                    return Err(placement_error(
                        ErrorCode::Busy,
                        "insufficient journal disk reservation capacity",
                        "PLACEMENT_DISK_INSUFFICIENT",
                    ))
                }
                Err(DiskPlacementError::Gpu(GpuReservationError::InventoryUnavailable)) => {
                    return Err(placement_error(
                        ErrorCode::CapabilityUnavailable,
                        "GPU inventory is unavailable",
                        "PLACEMENT_GPU_INVENTORY_UNAVAILABLE",
                    ))
                }
                Err(DiskPlacementError::Gpu(GpuReservationError::InsufficientDevices)) => {
                    return Err(placement_error(
                        ErrorCode::Busy,
                        "no GPU is available",
                        "PLACEMENT_GPU_INSUFFICIENT",
                    ))
                }
                Err(
                    DiskPlacementError::Gpu(GpuReservationError::Admission(error))
                    | DiskPlacementError::Admission(error),
                ) => return Err(placement_admission_error(error)),
            };
            if let Some(device) = guard.gpu_device.as_ref() {
                match bindings.remove(device) {
                    Some(value) => Ok(Some(value)),
                    None => {
                        state.ledger.release(workload_id);
                        Err(placement_error(
                            ErrorCode::CapabilityUnavailable,
                            "GPU binding is unavailable",
                            "PLACEMENT_GPU_INVENTORY_UNAVAILABLE",
                        ))
                    }
                }
            } else {
                Ok(None)
            }
        })
        .unwrap_or_else(|| {
            Err(placement_error(
                ErrorCode::Busy,
                "managed queue is not empty",
                "PLACEMENT_QUEUE_BUSY",
            ))
        })
}

/// Feed both final checks from the same captured host sample. The ledger
/// evaluates memory first; its later disk callback consumes the paired value.
fn reserve_combined_from_snapshot<G, H>(
    state: &DaemonState,
    host: &term_core::AdmissionHost,
    workload_id: &WorkloadId,
    admission: AdmissionRequest,
    disk_bytes: u64,
    gpu_inventory: Option<G>,
    observe: H,
) -> Result<term_core::reservation::DiskPlacementGuard, term_core::reservation::DiskPlacementError>
where
    G: FnOnce() -> Option<Vec<String>>,
    H: FnOnce() -> Option<(
        term_core::AdmissionHost,
        Option<term_core::reservation::DiskObservation>,
    )>,
{
    let paired_disk = std::cell::RefCell::new(None);
    state.ledger.try_admit_and_reserve_disk_revalidated(
        host,
        workload_id.clone(),
        admission,
        disk_bytes,
        || paired_disk.borrow_mut().take().flatten(),
        gpu_inventory,
        || {
            let (host, disk) = observe()?;
            *paired_disk.borrow_mut() = Some(disk);
            Some(host)
        },
    )
}

// Validate execution bindings while inventory is read under the ledger lock,
// before the CPU, memory, disk and GPU slot is inserted. A failing or
// panicking provider cannot strand a partially accepted launch.
pub(crate) fn bound_gpu_inventory(
    provider: &dyn crate::state::GpuInventory,
    bindings: &mut std::collections::HashMap<String, String>,
) -> Option<Vec<String>> {
    let devices = provider.devices()?;
    let mut seen_bindings = std::collections::HashSet::new();
    for device in &devices {
        let binding = provider.cuda_visible_device(device)?;
        if binding.is_empty()
            || binding == "-1"
            || binding.contains(',')
            || binding.chars().any(|c| c.is_control() || c.is_whitespace())
            || !seen_bindings.insert(binding.clone())
        {
            return None;
        }
        bindings.insert(device.clone(), binding);
    }
    Some(devices)
}

/// A reservation is cooperative; recheck the selected device and its CUDA
/// binding before publishing a launch or starting a process.
fn reserved_gpu_binding_is_current(
    state: &DaemonState,
    workload_id: &WorkloadId,
    expected: &str,
) -> bool {
    let Some(device) = state.ledger.gpu_device_for(workload_id) else {
        return false;
    };
    let Some(provider) = state
        .gpu_inventory
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
    else {
        return false;
    };
    let mut bindings = std::collections::HashMap::new();
    bound_gpu_inventory(provider.as_ref(), &mut bindings)
        .is_some_and(|devices| devices.iter().any(|candidate| candidate == &device))
        && bindings
            .get(&device)
            .is_some_and(|binding| binding == expected)
}

fn reserve_shell_placement_inner(
    state: &DaemonState,
    policy: &LaunchPolicy,
    workload_id: &WorkloadId,
    gpu: bool,
) -> Result<Option<String>, RpcError> {
    // Obtain the observations after waiting for the queue lock; otherwise a
    // sample can age out or become unavailable while admission is blocked.
    let _admission = state
        .admission_gate
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    state
        .queue
        .when_empty(|| {
            let host = placement_admission_host(state).ok_or_else(|| {
                placement_error(
                    ErrorCode::Busy,
                    "fresh host memory telemetry is required",
                    "WAIT_TELEMETRY",
                )
            })?;
            if host.reconciliation_required
                || host.total_bytes == 0
                || host.available_bytes.is_none()
                || host.sample_age_ms > state.ledger.config().telemetry_stale_ms
            {
                return Err(placement_error(
                    ErrorCode::Busy,
                    "fresh host telemetry is required",
                    "WAIT_TELEMETRY",
                ));
            }
            let admission = AdmissionRequest::from(policy);
            reject_unschedulable_placement(state, host, admission)?;
            if !placement_cpu_ready(state, policy.cpu_slots) {
                return Err(placement_error(
                    ErrorCode::Busy,
                    "current CPU headroom is required",
                    "PLACEMENT_CPU_HEADROOM",
                ));
            }
            if !crate::retention::placement_journal_disk_ready(state) {
                return Err(placement_error(
                    ErrorCode::Busy,
                    "fresh journal disk headroom is required",
                    "PLACEMENT_DISK_HEADROOM",
                ));
            }
            if gpu {
                use term_core::reservation::GpuReservationError;
                let provider = state
                    .gpu_inventory
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .clone()
                    .ok_or_else(|| {
                        placement_error(
                            ErrorCode::CapabilityUnavailable,
                            "GPU inventory is unavailable",
                            "PLACEMENT_GPU_INVENTORY_UNAVAILABLE",
                        )
                    })?;
                let mut bindings = std::collections::HashMap::new();
                return match state.ledger.try_admit_and_reserve_gpu_revalidated(
                    &host,
                    workload_id.clone(),
                    admission,
                    || bound_gpu_inventory(provider.as_ref(), &mut bindings),
                    || fresh_placement_host(state, policy.cpu_slots, true),
                ) {
                    Ok(guard) => match bindings.remove(&guard.device_id) {
                        Some(device) => Ok(Some(device)),
                        _ => {
                            state.ledger.release(workload_id);
                            Err(placement_error(
                                ErrorCode::CapabilityUnavailable,
                                "GPU binding is unavailable",
                                "PLACEMENT_GPU_INVENTORY_UNAVAILABLE",
                            ))
                        }
                    },
                    Err(GpuReservationError::InventoryUnavailable) => Err(placement_error(
                        ErrorCode::CapabilityUnavailable,
                        "GPU inventory is unavailable",
                        "PLACEMENT_GPU_INVENTORY_UNAVAILABLE",
                    )),
                    Err(GpuReservationError::InsufficientDevices) => Err(placement_error(
                        ErrorCode::Busy,
                        "no GPU is available",
                        "PLACEMENT_GPU_INSUFFICIENT",
                    )),
                    Err(GpuReservationError::Admission(error)) => {
                        Err(placement_admission_error(error))
                    }
                };
            }
            match state.ledger.try_admit_and_reserve_revalidated(
                workload_id.clone(),
                admission,
                || fresh_placement_host(state, policy.cpu_slots, true),
            ) {
                Ok(_) => Ok(None),
                Err(CoreError::AdmissionDenied {
                    reason: QueueReason::ResourceUnschedulable,
                }) => Err(placement_error(
                    ErrorCode::ResourceUnschedulable,
                    "request exceeds the managed budget or CPU slot capacity",
                    "RESOURCE_UNSCHEDULABLE",
                )),
                Err(CoreError::AdmissionDenied { reason }) => Err(RpcError::new(
                    ErrorCode::Busy,
                    "host cannot currently reserve this shell",
                )
                .with_details(serde_json::json!({"reason": reason, "reason_code": reason}))),
                Err(error) => Err(placement_admission_error(error)),
            }
        })
        .unwrap_or_else(|| {
            Err(placement_error(
                ErrorCode::Busy,
                "managed queue is not empty",
                "PLACEMENT_QUEUE_BUSY",
            ))
        })
}

/// The CPU reading is advisory and may change immediately after this check;
/// admission slots themselves are accounted for by the reservation ledger.
fn cpu_observation_eligible(
    usage: &Metric<f64>,
    logical_cpus: u32,
    pressure: PressureLevel,
    age_ms: Option<u64>,
    max_age_ms: u64,
    required_slots: u32,
) -> bool {
    if age_ms.is_none_or(|age| age > max_age_ms)
        || pressure != PressureLevel::Normal
        || logical_cpus == 0
        || required_slots == 0
        || !matches!(
            usage.quality,
            MetricQuality::Measured | MetricQuality::Estimated
        )
    {
        return false;
    }
    let Some(used) = usage.value else {
        return false;
    };
    used.is_finite()
        && used >= 0.0
        && used <= f64::from(logical_cpus)
        && f64::from(logical_cpus) - used >= f64::from(required_slots)
}

fn placement_cpu_ready(state: &DaemonState, required_slots: u32) -> bool {
    let host = state.host.lock().unwrap_or_else(|p| p.into_inner());
    let Some(sample) = host.0.as_ref() else {
        return false;
    };
    let age = state.now_ms().checked_sub(host.1);
    cpu_observation_eligible(
        &sample.cpu_cores_used,
        sample.logical_cpu_count,
        sample.cpu_pressure,
        age,
        state.ledger.config().telemetry_stale_ms,
        required_slots,
    )
}

fn placement_memory_values(
    total: &Metric<term_contracts::ids::U64String>,
    available: &Metric<term_contracts::ids::U64String>,
) -> Option<(u64, u64)> {
    if !matches!(
        total.quality,
        MetricQuality::Measured | MetricQuality::Estimated
    ) || !matches!(
        available.quality,
        MetricQuality::Measured | MetricQuality::Estimated
    ) {
        return None;
    }
    let total = total.value.as_ref()?.get();
    let available = available.value.as_ref()?.get();
    (total > 0 && available <= total).then_some((total, available))
}

fn placement_admission_host(state: &DaemonState) -> Option<term_core::AdmissionHost> {
    // Validate and consume the same sample, rather than checking one sample
    // and letting admission read a newer, possibly invalid one.
    let (sample, at) = state.host.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let sample = sample?;
    let (total_bytes, available_bytes) = placement_memory_values(
        &sample.physical_total_bytes,
        &sample.physical_available_bytes,
    )?;
    Some(term_core::AdmissionHost {
        total_bytes,
        available_bytes: Some(available_bytes),
        sample_age_ms: state.now_ms().checked_sub(at)?,
        reconciliation_required: state.reconciliation_required.load(AtomicOrdering::Acquire),
        pressure: *state
            .pressure_level
            .lock()
            .unwrap_or_else(|p| p.into_inner()),
    })
}

fn fresh_placement_host(
    state: &DaemonState,
    cpu_slots: u32,
    check_disk: bool,
) -> Option<term_core::AdmissionHost> {
    let (sample, at) = state.host.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let sample = sample?;
    let age = state.now_ms().checked_sub(at)?;
    let (total_bytes, available_bytes) = placement_memory_values(
        &sample.physical_total_bytes,
        &sample.physical_available_bytes,
    )?;
    if state.reconciliation_required.load(AtomicOrdering::Acquire)
        || !cpu_observation_eligible(
            &sample.cpu_cores_used,
            sample.logical_cpu_count,
            sample.cpu_pressure,
            Some(age),
            state.ledger.config().telemetry_stale_ms,
            cpu_slots,
        )
        || (check_disk && !crate::retention::placement_journal_disk_ready(state))
    {
        return None;
    }
    Some(term_core::AdmissionHost {
        total_bytes,
        available_bytes: Some(available_bytes),
        sample_age_ms: age,
        reconciliation_required: false,
        pressure: *state
            .pressure_level
            .lock()
            .unwrap_or_else(|p| p.into_inner()),
    })
}

fn fresh_combined_placement(
    state: &DaemonState,
    cpu_slots: u32,
) -> Option<(
    term_core::AdmissionHost,
    Option<term_core::reservation::DiskObservation>,
)> {
    fresh_combined_placement_with_clock(state, cpu_slots, || state.now_ms())
}

fn fresh_combined_placement_with_clock(
    state: &DaemonState,
    cpu_slots: u32,
    clock: impl FnOnce() -> u64,
) -> Option<(
    term_core::AdmissionHost,
    Option<term_core::reservation::DiskObservation>,
)> {
    // Use one sample for CPU, memory and disk, and measure its age after
    // waiting for both the sample and pressure locks.
    let (sample, at) = {
        let host = state.host.lock().unwrap_or_else(|p| p.into_inner());
        (host.0.clone()?, host.1)
    };
    let pressure = *state
        .pressure_level
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let now = clock();
    let age = now.checked_sub(at)?;
    let (total_bytes, available_bytes) = placement_memory_values(
        &sample.physical_total_bytes,
        &sample.physical_available_bytes,
    )?;
    if state.reconciliation_required.load(AtomicOrdering::Acquire)
        || !cpu_observation_eligible(
            &sample.cpu_cores_used,
            sample.logical_cpu_count,
            sample.cpu_pressure,
            Some(age),
            state.ledger.config().telemetry_stale_ms,
            cpu_slots,
        )
    {
        return None;
    }
    let disk = crate::retention::placement_journal_disk_from_sample(
        &sample,
        at,
        now,
        &state.paths.journals_dir(),
    );
    let host = term_core::AdmissionHost {
        total_bytes,
        available_bytes: Some(available_bytes),
        sample_age_ms: age,
        reconciliation_required: false,
        pressure,
    };
    Some((host, disk))
}

struct ShellReservationRollback<'a> {
    state: &'a Arc<DaemonState>,
    workload_id: Option<WorkloadId>,
}

impl Drop for ShellReservationRollback<'_> {
    fn drop(&mut self) {
        if let Some(workload_id) = &self.workload_id {
            release_reservation(self.state, workload_id);
        }
    }
}

/// Kill a spawned shell or launch helper whose launch failed after
/// `PtyHandle::spawn`, then reap it. The group step of `cleanup_pty`
/// is a no-op for shells. The pty kill reaps a child that dies on SIGHUP;
/// the bounded wait here covers one that needed SIGKILL, without letting a
/// stuck child block the launch reply.
///
/// Once a session actor runs, record the failure *before* calling this: the
/// actor finalizes a dead child by itself and would store its own outcome.
fn kill_and_reap_child(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    pty: &Arc<term_pty::pty::PtyHandle>,
) {
    cleanup_pty(state, workload_id, pty);
    let reap_deadline = Instant::now() + Duration::from_secs(2);
    while matches!(pty.poll_exit(), Ok(None)) && Instant::now() < reap_deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
}

// ---------------------------------------------------------------------------
// Managed mode

fn launch_managed(
    state: &Arc<DaemonState>,
    request: &LaunchRequest,
    canonical_cwd: std::path::PathBuf,
    claude_provider: Option<ResolvedClaudeProvider>,
) -> Result<LaunchOutcome, RpcError> {
    let Some(launch_slot) = state.reserve_launch_slot() else {
        return Err(RpcError::new(
            ErrorCode::SessionLimit,
            format!("session limit {} reached", state.config.session_limit()),
        ));
    };

    // 이 호스트가 절대 받을 수 없는 크기는 거절하지 않고 받을 수 있는 최대로
    // 줄여 받는다(`fit_policy_to_host`). 지문·중복 판정은 원래 요청 그대로다.
    let policy = fit_policy_to_host(state, &state.admission_host(), &request.policy);
    if policy != request.policy {
        tracing::info!(
            requested_reservation = request.policy.reservation_bytes.get(),
            reservation = policy.reservation_bytes.get(),
            requested_cpu_slots = request.policy.cpu_slots,
            cpu_slots = policy.cpu_slots,
            "managed policy fitted to this host instead of RESOURCE_UNSCHEDULABLE"
        );
    }

    // Capability gate: `require` + a platform-unsupported requested limit
    // fails before anything is created (spec §2: require는 실행 전에 실패).
    let missing = missing_capabilities(state, request);
    if !missing.is_empty() && request.policy.enforcement == Enforcement::Require {
        return Err(RpcError::new(
            ErrorCode::CapabilityUnavailable,
            "requested limits cannot be enforced on this platform",
        )
        .with_details(serde_json::json!({ "missing": missing })));
    }

    let (workload_id, session_id) = (launch_slot.workload_id.clone(), SessionId::generate());
    let mut env = launch_env(request, &session_id, &workload_id);
    // 라우팅된 Claude pane: 토큰을 **뺀** provider 변수만 얹는다. 이 descriptor
    // 는 대기열에 남을 수 있으므로(`WorkloadEntry`) 토큰은 시작 시점에
    // `start_managed_admitted`가 저장소에서 다시 읽어 gate 프레임에만 넣고,
    // `env_remove`도 그때 엔트리의 `claude_provider`에서 다시 만든다.
    if let Some(routed) = &claude_provider {
        routed.apply_selector(&mut env);
    }
    crate::opencode_integration::configure(state.paths.root(), &mut env);
    let descriptor = WorkloadDescriptor {
        workload_id: workload_id.clone(),
        session_id: session_id.clone(),
        cwd: canonical_cwd.to_string_lossy().into_owned(),
        program: request.program.clone(),
        argv: request.argv.clone(),
        env_overrides: env,
        cols: request.cols,
        rows: request.rows,
        policy: policy.clone(),
    };

    // Admission decide + reserve atomically (term-core reservation ledger).
    // 대기열에 먼저 온 요청이 있으면 직접 승인으로 새치기하지 않는다 —
    // 대기열로 보내 스케줄러의 순서(우선순위·대기 시간·추월 규칙)에 맡긴다
    // (높은 우선순위면 다음 틱에 바로 시작한다).
    // Keep a denied managed request ahead of later direct reservations until
    // its queue entry is published (or its persistence fails).
    let admission_guard = state
        .admission_gate
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    // A concurrent copy may have recorded the request while this one waited
    // for the gate. Resolve it before checking queue capacity.
    match state.storage.resolve_request(
        &request.request_id,
        &launch_request_fingerprint(request, false, false, false, None),
    ) {
        Ok(RequestResolution::Existing {
            workload_id,
            state: ws,
            ..
        }) => return existing_outcome(state, &workload_id, ws),
        Ok(RequestResolution::Conflict) => {
            return Err(RpcError::new(
                ErrorCode::RequestConflict,
                "request id already recorded with a different fingerprint",
            ))
        }
        Ok(RequestResolution::New) => {}
        Err(error) => return Err(storage_error(error)),
    }
    let admission = AdmissionRequest::from(&policy);
    let admitted = admit_direct_at_priority(state, &workload_id, admission, request.priority);
    match admitted {
        Ok(_) => {}
        Err(CoreError::AdmissionDenied {
            reason: QueueReason::ResourceUnschedulable,
        }) => {
            // Not a wait state: the request needs a policy/config change
            // (01 §7); nothing is created.
            return Err(RpcError::new(
                ErrorCode::ResourceUnschedulable,
                "request exceeds the managed budget or CPU slot capacity",
            ));
        }
        Err(CoreError::AdmissionDenied { reason: _ }) => {
            // Wait state: create the workload QUEUED + queue entry; launch
            // returns the queue result immediately (spec §4). A concurrent
            // duplicate may have recorded this request in between — resolve
            // to the existing workload instead of a phantom queue entry.
            // A held queue slot prevents a concurrent requeue from consuming
            // capacity after the intent has been persisted.
            let queue_slot = state
                .queue
                .reserve_slot(
                    workload_id.clone(),
                    request.request_id.clone(),
                    request.priority,
                )
                .map_err(core_error)?;
            match record_intent(
                state,
                request,
                &policy,
                &workload_id,
                &session_id,
                false,
                false,
                false,
                None,
            ) {
                Ok(RecordOutcome::Created) => {}
                Ok(RecordOutcome::Existing {
                    workload_id: existing,
                    state: ws,
                }) => {
                    return existing_outcome(state, &existing, ws);
                }
                Err(e) => return Err(e),
            }
            register_workload(
                state,
                request,
                policy.clone(),
                workload_id.clone(),
                session_id.clone(),
                Some(descriptor),
                claude_provider.as_ref(),
            );
            queue_slot.commit();
            state.broadcast_queue_changed();
            return Ok(LaunchOutcome {
                workload_id,
                session_id,
                state: WorkloadState::Queued,
                effective_policy: policy,
                missing_capabilities: missing,
            });
        }
        Err(e) => return Err(core_error(e)),
    }
    drop(admission_guard);

    // Admitted: persist intent FIRST (§7.1 invariant: intent commit before
    // STARTING commit before any child exists).
    match record_intent(
        state,
        request,
        &policy,
        &workload_id,
        &session_id,
        false,
        false,
        false,
        None,
    ) {
        Ok(RecordOutcome::Created) => {}
        Ok(RecordOutcome::Existing {
            workload_id: existing,
            state: ws,
        }) => {
            release_reservation(state, &workload_id);
            return existing_outcome(state, &existing, ws);
        }
        Err(e) => {
            release_reservation(state, &workload_id);
            return Err(e);
        }
    }
    let entry = register_workload(
        state,
        request,
        policy,
        workload_id.clone(),
        session_id.clone(),
        Some(descriptor),
        claude_provider.as_ref(),
    );
    {
        let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        guard.reserved = true;
        guard.missing_capabilities = missing.clone();
    }

    let outcome_state = start_managed_admitted(state, &workload_id)?;
    let policy = entry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .policy
        .clone();
    Ok(LaunchOutcome {
        workload_id,
        session_id,
        state: outcome_state,
        effective_policy: policy,
        missing_capabilities: missing,
    })
}

#[cfg(test)]
fn admit_direct_managed(
    state: &DaemonState,
    workload_id: &WorkloadId,
    admission: AdmissionRequest,
) -> Result<term_core::ReservationGuard, CoreError> {
    admit_direct_at_priority(state, workload_id, admission, Priority(1))
}

fn admit_direct_at_priority(
    state: &DaemonState,
    workload_id: &WorkloadId,
    admission: AdmissionRequest,
    priority: term_contracts::launch::Priority,
) -> Result<term_core::ReservationGuard, CoreError> {
    state
        .queue
        .when_empty(|| {
            // Re-read after both queue and ledger locks have been acquired.
            state
                .ledger
                .waiter()
                .with_options(term_core::reservation::ReservationOptions {
                    priority,
                    ..Default::default()
                })
                .acquire_terminal(workload_id.clone(), admission, || state.admission_host())
        })
        .unwrap_or_else(|| {
            let reason = state
                .queue
                .snapshot()
                .first()
                .and_then(|head| head.wait_reason)
                .filter(|reason| *reason != QueueReason::Admit)
                .unwrap_or(QueueReason::WaitConcurrency);
            Err(CoreError::AdmissionDenied { reason })
        })
}

/// The gated launch sequence (spec `02-runner.md` §3, normative order).
/// Runs on a blocking thread; every failure path cleans group + helper and
/// releases the reservation exactly once.
fn start_managed_admitted(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
) -> Result<WorkloadState, RpcError> {
    start_managed_admitted_after_starting(state, workload_id, || {})
}

fn start_managed_admitted_after_starting(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    after_starting: impl FnOnce(),
) -> Result<WorkloadState, RpcError> {
    start_managed_admitted_with_hooks(state, workload_id, || {}, after_starting)
}

fn start_managed_admitted_with_hooks(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    before_starting_publish: impl FnOnce(),
    after_starting: impl FnOnce(),
) -> Result<WorkloadState, RpcError> {
    // (1) Storage: STARTING commit (the intent row already exists QUEUED).
    state.storage.mark_starting(workload_id).map_err(|e| {
        interrupt_queued_after_starting_failure(state, workload_id);
        storage_error(e)
    })?;
    before_starting_publish();
    if let Some(entry) = state.workload_entry(workload_id) {
        let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        // A cancellation may publish STOPPING after the durable STARTING
        // transition but before this in-memory update.
        if guard.state == WorkloadState::Queued {
            guard.state = WorkloadState::Starting;
        }
    }
    state.workload_state_changed(workload_id);
    after_starting();

    // 라우팅 여부도 같은 잠금에서 읽는다: 대기열에서 깨어난 실행은
    // `ResolvedClaudeProvider`를 더는 갖고 있지 않고 엔트리만 남아 있다.
    let (descriptor, routed) = match state.workload_entry(workload_id) {
        Some(entry) => {
            let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            (guard.descriptor.clone(), guard.claude_provider.clone())
        }
        None => {
            fail_unstarted_managed(state, workload_id, "workload vanished");
            return Err(RpcError::new(
                ErrorCode::InvalidArgument,
                "workload vanished",
            ));
        }
    };
    let Some(descriptor) = descriptor else {
        fail_unstarted_managed(state, workload_id, "descriptor missing");
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "descriptor missing",
        ));
    };

    // 라우팅된 Claude pane: 토큰은 **지금** 읽는다. descriptor(엔트리)에는
    // 토큰이 없다 — 대기열에 있는 동안 Settings에서 키가 지워졌으면 여기서
    // `zai_key_missing`으로 실패하고, 바뀌었으면 새 키로 시작한다. redactor도
    // 이 키로 다시 만들어 엔트리에 둔다(런치 시점 것은 옛 키일 수 있다).
    // 관측 게이트웨이가 열려 있으면 실제 키 대신 1회용 게이트웨이 토큰을
    // 발급한다(실제 키는 게이트웨이가 요청 시점마다 다시 읽는다 — 키가
    // 없어도 시작은 되고 첫 요청에서 502로 드러난다). 판정은 이 한 곳에서
    // 내려 아래 프레임 env의 base URL과 어긋나지 않는다.
    let mut via_gateway = false;
    // 게이트웨이 업스트림은 Z.ai뿐이다. 다른 제공자는 descriptor의 base URL로 직접 간다.
    let zai_routed = matches!(routed, Some(ClaudeProvider::ZaiCodingPlan { .. }));
    let start_token = if let Some(provider) = &routed {
        match zai_routed
            .then(|| {
                state
                    .gateway
                    .start_route(workload_id, &descriptor.session_id)
            })
            .flatten()
        {
            Some(token) => {
                via_gateway = true;
                Some(token)
            }
            None => {
                match crate::claude_provider::StartToken::read_for(state.paths.root(), provider) {
                    Ok(token) => Some(token),
                    Err(error) => {
                        fail_workload(
                            state,
                            workload_id,
                            ErrorCode::InvalidArgument,
                            crate::claude_provider::reason_code(&error)
                                .unwrap_or("claude_provider"),
                        );
                        return Err(error);
                    }
                }
            }
        }
    } else {
        None
    };
    let redactor = start_token
        .as_ref()
        .map(|token| Arc::clone(&token.redactor));
    if let Some(redactor) = &redactor {
        if let Some(entry) = state.workload_entry(workload_id) {
            entry.lock().unwrap_or_else(|p| p.into_inner()).redactor = Some(Arc::clone(redactor));
        }
    }

    // (2) Platform: create resource group + apply policy limits.
    let group_descriptor = group_policy_descriptor(&descriptor);
    let group = state
        .platform
        .create_group(&group_descriptor)
        .map_err(|e| {
            fail_workload(
                state,
                workload_id,
                ErrorCode::GroupAttachFailed,
                &e.to_string(),
            );
            RpcError::new(
                ErrorCode::GroupAttachFailed,
                "resource group creation failed",
            )
        })?;
    {
        let entry = state.workload_entry(workload_id).expect("registered above");
        entry.lock().unwrap_or_else(|p| p.into_inner()).group = Some(group.clone());
    }

    // (3) Private gate endpoint + (4) PTY: spawn launch-helper as the first
    // child. The target is NOT created yet — the helper WAITS.
    let nonce = term_pty::gate::generate_nonce();
    let endpoint = state.paths.gate_endpoint(&nonce);
    let exe = std::env::current_exe()
        .map_err(|e| {
            fail_workload(
                state,
                workload_id,
                ErrorCode::SpawnFailed,
                &format!("own exe: {e}"),
            );
            RpcError::new(ErrorCode::SpawnFailed, "cannot resolve daemon executable")
        })?
        .to_string_lossy()
        .into_owned();
    let gate_deadline = Instant::now() + state.config.gate_timeout();
    let listener = GateListener::bind(&endpoint, state.runtime.clone()).map_err(|e| {
        fail_workload(
            state,
            workload_id,
            ErrorCode::SpawnFailed,
            &format!("gate bind: {e}"),
        );
        RpcError::new(ErrorCode::SpawnFailed, "gate endpoint bind failed")
    })?;
    let helper_argv = vec![
        exe.clone(),
        "--launch-helper".into(),
        endpoint.clone(),
        nonce.clone(),
    ];
    let pty = Arc::new(
        term_pty::pty::PtyHandle::spawn(
            descriptor.cols,
            descriptor.rows,
            &exe,
            &helper_argv,
            &BTreeMap::new(),
            &[],
            None,
        )
        .map_err(|e| {
            fail_workload(state, workload_id, ErrorCode::SpawnFailed, &e.to_string());
            pty_spawn_error("helper pty spawn failed", &e)
        })?,
    );
    let Some(child_pid) = pty.pid().filter(|p| *p > 0) else {
        fail_workload(
            state,
            workload_id,
            ErrorCode::SpawnFailed,
            "helper pid unavailable",
        );
        kill_and_reap_child(state, workload_id, &pty);
        return Err(RpcError::new(
            ErrorCode::SpawnFailed,
            "helper pid unavailable",
        ));
    };
    let Some(expected_identity) = term_platform::identity::process_identity(child_pid) else {
        fail_workload(
            state,
            workload_id,
            ErrorCode::SpawnFailed,
            "helper identity unavailable",
        );
        kill_and_reap_child(state, workload_id, &pty);
        return Err(RpcError::new(
            ErrorCode::SpawnFailed,
            "helper identity unavailable",
        ));
    };

    // (4b) Start the session machinery NOW: the actor's reader drains the
    // PTY master during the gate handshake (ConPTY children stall when the
    // master is never read) and the journal captures the session from its
    // very first bytes (spec 02-runner §5). No target exists yet; the actor
    // only reads, journals and polls the helper's liveness.
    if let Err(e) = start_session_actor(
        state,
        workload_id,
        &descriptor.session_id,
        descriptor.cols,
        descriptor.rows,
        Arc::clone(&pty),
        Some(group.clone()),
        redactor,
    ) {
        // Journal-open failure already failed the workload (group teardown +
        // reservation release) inside `start_session_actor`; kill the helper
        // PTY and surface the real error instead of waiting out the gate
        // deadline for a handshake that can no longer happen.
        kill_and_reap_child(state, workload_id, &pty);
        return Err(e);
    }

    // (5) Helper hello: verify BOTH the one-time nonce and the identity.
    let stream = match listener.accept(gate_deadline) {
        Ok(stream) => stream,
        Err(e) => {
            fail_workload(
                state,
                workload_id,
                ErrorCode::SpawnFailed,
                &format!("gate accept: {e}"),
            );
            kill_and_reap_child(state, workload_id, &pty);
            return Err(RpcError::new(
                ErrorCode::SpawnFailed,
                "helper did not connect to the gate",
            ));
        }
    };
    let mut gate = GateServer::new(stream);
    let t_accept = std::time::Instant::now();
    tracing::debug!("gate accept done; waiting for helper hello");
    let hello = match gate.wait_hello(&nonce, &expected_identity, gate_deadline) {
        Ok(hello) => hello,
        Err(e) => {
            fail_workload(
                state,
                workload_id,
                ErrorCode::SpawnFailed,
                &format!("gate hello: {e}"),
            );
            kill_and_reap_child(state, workload_id, &pty);
            return Err(RpcError::new(
                ErrorCode::SpawnFailed,
                "helper gate handshake failed",
            ));
        }
    };

    // (6) Send the target spec (helper still creates nothing).
    let mut frame_env = match &start_token {
        Some(token) => token.env_with_token(&descriptor.env_overrides),
        None => descriptor.env_overrides.clone(),
    };
    // 게이트웨이 토큰을 발급받았으면 base URL도 지금 포트로 확정한다(대기
    // 중 데몬 재시작 등으로 descriptor의 값이 옛 것일 수 있다). 발급받지
    // 않았으면 직접 경로로 되돌린다 — 토큰과 URL은 한 판정으로 묶여 있다.
    if zai_routed {
        state.gateway.frame_env(&mut frame_env, via_gateway);
    }
    let mut target = GateTarget {
        program: descriptor.program.clone(),
        argv: full_argv(&descriptor.program, &descriptor.argv),
        // 라우팅된 pane: 토큰은 이 프레임의 env에만 얹는다(엔트리의
        // descriptor에는 없다).
        env_overrides: frame_env,
        env_clear: false,
        // 라우팅된 Claude pane만 상속 provider/auth 변수를 지운다(helper가
        // env_overrides를 얹기 **전에** 적용). 비라우팅은 빈 목록.
        env_remove: if routed.is_some() {
            crate::claude_provider::routed_env_remove()
        } else {
            Vec::new()
        },
        cwd: descriptor.cwd.clone(),
    };
    // 프레임에 옮겼으니 Zeroizing 원본은 여기서 지운다(redactor는 Arc로 남는다).
    drop(start_token);
    tracing::debug!(
        elapsed_ms = t_accept.elapsed().as_millis() as u64,
        "gate hello ok"
    );
    let sent = gate.send_target(&target);
    // 프레임이 나갔다(성공이든 실패든). 토큰이 든 우리 쪽 사본은 지운다 —
    // 직렬화된 프레임 바이트와 helper 쪽 사본이 우리가 못 지우는 마지막이다.
    crate::claude_provider::zeroize_env(&mut target.env_overrides);
    sent.map_err(|e| {
        tracing::debug!(
            error = %e,
            elapsed_ms = t_accept.elapsed().as_millis() as u64,
            "gate send_target failed"
        );
        fail_workload(
            state,
            workload_id,
            ErrorCode::SpawnFailed,
            &format!("gate target: {e}"),
        );
        kill_and_reap_child(state, workload_id, &pty);
        RpcError::new(ErrorCode::SpawnFailed, "gate target send failed")
    })?;
    if workload_is_terminal(state, workload_id) {
        kill_and_reap_child(state, workload_id, &pty);
        return Err(RpcError::new(
            ErrorCode::SpawnFailed,
            "gate target send failed",
        ));
    }

    // (7) Attach the WAITING helper to the OS group BEFORE release.
    if let Err(e) = state
        .platform
        .attach_waiting_helper(&group, &hello.identity)
    {
        let _ = gate.abort();
        fail_workload(
            state,
            workload_id,
            ErrorCode::GroupAttachFailed,
            &e.to_string(),
        );
        kill_and_reap_child(state, workload_id, &pty);
        return Err(RpcError::new(
            ErrorCode::GroupAttachFailed,
            "helper group attach failed",
        ));
    }

    // (8) Persist group/process identity BEFORE release (§6 ordering).
    let ownership = ProcessOwnership {
        workload_id: workload_id.clone(),
        identity: hello.identity.clone(),
        group_kind: group.kind,
        group_reference: Some(group.reference.clone()),
        // An observed tree never claims group coverage (03 §7).
        coverage: match group.kind {
            term_contracts::workload::GroupKind::ObservedTree => UsageCoverage::ObservedTree,
            _ => UsageCoverage::Group,
        },
    };
    if let Err(e) = state.storage.save_group_identity(ownership) {
        // The helper has not been released yet. Do not start a target whose
        // ownership cannot be recovered after a daemon restart.
        let _ = gate.abort();
        fail_workload(
            state,
            workload_id,
            ErrorCode::DaemonUnavailable,
            "saving ownership row failed",
        );
        kill_and_reap_child(state, workload_id, &pty);
        return Err(storage_error(e));
    }

    // (9) Single-use RELEASE.
    gate.release(|| Ok(())).map_err(|e| {
        fail_workload(
            state,
            workload_id,
            ErrorCode::SpawnFailed,
            &format!("gate release: {e}"),
        );
        kill_and_reap_child(state, workload_id, &pty);
        RpcError::new(ErrorCode::SpawnFailed, "gate release failed")
    })?;

    // (10) Await the start report. Unix: a clean EOF right after RELEASE is
    // the exec-success signal (close-on-exec semantics).
    let started = match gate.await_started(gate_deadline) {
        Ok(StartOutcome::Started) => true,
        Ok(StartOutcome::StartFailed { code }) => {
            fail_workload(
                state,
                workload_id,
                ErrorCode::SpawnFailed,
                &format!("target failed to start (code {code})"),
            );
            kill_and_reap_child(state, workload_id, &pty);
            return Err(RpcError::new(
                ErrorCode::SpawnFailed,
                "target failed to start",
            ));
        }
        Err(term_pty::gate::GateError::Eof) if cfg!(unix) => true,
        Err(e) => {
            fail_workload(
                state,
                workload_id,
                ErrorCode::SpawnFailed,
                &format!("start report: {e}"),
            );
            kill_and_reap_child(state, workload_id, &pty);
            return Err(RpcError::new(
                ErrorCode::SpawnFailed,
                "no start report from helper",
            ));
        }
    };

    if started && cfg!(windows) {
        // Windows helpers wait for the target and report its exit through
        // the gate; watch it in the background.
        spawn_gate_exit_watcher(Arc::clone(state), workload_id.clone(), gate);
    }

    // (11) RUNNING commit + (12) session actor + telemetry.
    let cancelled_during_start = state
        .workload_entry(workload_id)
        .is_some_and(|e| e.lock().unwrap_or_else(|p| p.into_inner()).cancel_requested);
    #[cfg(debug_assertions)]
    cancel_after_check_for_test(state, workload_id);
    if !cancelled_during_start {
        let committed = commit_running(state, workload_id);
        let by_us = matches!(committed, Ok(true));
        if let Err(e) = committed {
            let cancel_raced = state.workload_entry(workload_id).is_some_and(|entry| {
                entry
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .cancel_requested
            });
            if !cancel_raced {
                fail_workload(
                    state,
                    workload_id,
                    ErrorCode::DaemonUnavailable,
                    "running commit failed",
                );
                kill_and_reap_child(state, workload_id, &pty);
                return Err(storage_error(e));
            }
        } else if by_us {
            // 관리 실행은 트리 감시 대상이 아니므로 명령 서명으로 에이전트를
            // 미리 찍는다(Running 브로드캐스트에 함께 실린다).
            #[cfg(unix)]
            let agent_pid = child_pid;
            #[cfg(windows)]
            let agent_pid = 0; // Windows 헬퍼는 목표 pid를 보고하지 않는다.
            crate::agent_watch::stamp_command_agent(
                state,
                workload_id,
                &descriptor.program,
                &descriptor.argv,
                agent_pid,
            );
            state.workload_state_changed(workload_id);
        }
    }
    let cancelled_during_start = cancelled_during_start
        || state.workload_entry(workload_id).is_some_and(|entry| {
            entry
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .cancel_requested
        });

    state.touch_activity();

    if cancelled_during_start {
        request_stop(state, workload_id);
        return Ok(WorkloadState::Stopping);
    }
    Ok(WorkloadState::Running)
}

#[cfg(debug_assertions)]
fn cancel_after_check_for_test(state: &Arc<DaemonState>, workload_id: &WorkloadId) {
    let marked = state.workload_entry(workload_id).is_some_and(|entry| {
        entry
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .descriptor
            .as_ref()
            .is_some_and(|descriptor| {
                descriptor
                    .argv
                    .iter()
                    .any(|arg| arg == "--cancel-after-check")
            })
    });
    if marked {
        let _ = cancel_workload(Arc::clone(state), workload_id);
    }
}

/// Descriptor the platform sees: `observe` enforcement never applies OS hard
/// caps (measurement only); `prefer`/`require` pass them through.
fn group_policy_descriptor(descriptor: &WorkloadDescriptor) -> WorkloadDescriptor {
    let mut d = descriptor.clone();
    if d.policy.enforcement == Enforcement::Observe {
        d.policy.memory_max_bytes = None;
        d.policy.cpu_max_cores = None;
        d.policy.pids_max = None;
    }
    d
}

/// Windows: read `Exited{code}` from the helper's gate stream.
fn spawn_gate_exit_watcher(
    state: Arc<DaemonState>,
    workload_id: WorkloadId,
    mut gate: GateServer<crate::gate_listener::GateIo>,
) {
    let _ = std::thread::Builder::new()
        .name(format!("gate-exit-{workload_id}"))
        .spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(24 * 3600);
            match gate.await_exited(deadline) {
                Ok(code) => {
                    if let Some(entry) = state.workload_entry(&workload_id) {
                        *entry
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .gate_exit_code
                            .lock()
                            .unwrap_or_else(|p| p.into_inner()) = Some(code);
                    }
                }
                Err(e) => {
                    tracing::debug!(workload = %workload_id, error = %e, "gate exit report missing");
                }
            }
        });
}

// ---------------------------------------------------------------------------
// Registry helpers

fn full_argv(program: &str, args: &[String]) -> Vec<String> {
    let mut argv = Vec::with_capacity(args.len() + 1);
    argv.push(program.to_string());
    argv.extend(args.iter().cloned());
    argv
}

/// PTY 세션/워크로드 id를 알리는 환경 변수 이름(spec `02-runner.md` §8).
/// CLI 공식 hook은 CLI의 환경을 물려받고, CLI는 PTY의 환경을 물려받으므로
/// hook 프로세스에서 이 값을 읽어 어느 pane이 보냈는지 확실히 말할 수 있다.
pub const ENV_SESSION_ID: &str = "IYAGI_SESSION_ID";
pub const ENV_WORKLOAD_ID: &str = "IYAGI_WORKLOAD_ID";

/// 요청의 env override에 우리 식별자를 얹는다. 충돌하면 **우리 값이
/// 이긴다** — 클라이언트가 흉내 낸 값으로 남의 pane에 기록이 붙으면 안
/// 된다. 실행 fingerprint는 요청에서 이미 계산됐으므로 영향을 받지 않는다.
fn with_iyagi_identity(
    env_overrides: &std::collections::BTreeMap<String, String>,
    session_id: &SessionId,
    workload_id: &WorkloadId,
) -> std::collections::BTreeMap<String, String> {
    let mut env = env_overrides.clone();
    env.insert(ENV_SESSION_ID.to_string(), session_id.as_str().to_string());
    env.insert(
        ENV_WORKLOAD_ID.to_string(),
        workload_id.as_str().to_string(),
    );
    env
}

/// 실행할 프로그램의 환경: 요청의 값, 우리 식별자, 그리고 셸을 거치지 않는 프로그램의 PATH
/// ([`term_integrations::system::path_env_for`]). 셸에는 PATH를 넣지 않는다 — 설정 파일로 직접
/// 만드는데, 미리 들어 있으면 "이미 있으면 더하지 않는" 설정(rustup·uv)이 건너뛰어 명령을 찾는
/// 순서가 달라진다.
fn launch_env(
    request: &LaunchRequest,
    session_id: &SessionId,
    workload_id: &WorkloadId,
) -> BTreeMap<String, String> {
    let mut env = with_iyagi_identity(&request.env_overrides, session_id, workload_id);
    let (program, _) = crate::agent_session::strip_env_launcher(&request.program, &request.argv);
    let program = std::path::Path::new(&program);
    let is_shell = matches!(
        program.file_name().and_then(|name| name.to_str()),
        Some("sh" | "bash" | "zsh" | "fish" | "dash" | "ksh" | "tcsh" | "csh" | "nu" | "elvish")
    );
    if !is_shell && !env.contains_key("PATH") {
        let path = term_integrations::system::path_env_for(program);
        if let Some(path) = path.and_then(|path| path.into_string().ok()) {
            env.insert("PATH".to_string(), path);
        }
    }
    env
}

fn title_of(request: &LaunchRequest) -> String {
    if request.mode == LaunchMode::Shell {
        match request.profile_id.as_str() {
            "iyagi-handoff-opencode" => return "OpenCode".into(),
            "iyagi-handoff-kimi" => return "Kimi Code".into(),
            "iyagi-handoff-codex" => return "Codex".into(),
            "iyagi-handoff-claude" => return "Claude Code".into(),
            _ => {}
        }
    }
    // The env launcher is transport plumbing, not the user's terminal name.
    let cleanup_args = [
        "-u",
        "NO_COLOR",
        "-u",
        "FORCE_COLOR",
        "-u",
        "CLICOLOR",
        "-u",
        "CLICOLOR_FORCE",
    ];
    if request.mode == LaunchMode::Shell
        && request.program == "/usr/bin/env"
        && request.argv.len() > cleanup_args.len()
        && request
            .argv
            .iter()
            .take(cleanup_args.len())
            .map(String::as_str)
            .eq(cleanup_args)
    {
        let program = &request.argv[cleanup_args.len()];
        return std::path::Path::new(program)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| program.clone());
    }
    let name = std::path::Path::new(&request.program)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| request.program.clone());
    if request.argv.is_empty() {
        name
    } else {
        format!("{name} {}", request.argv.join(" "))
    }
}

/// `policy`는 실제로 적용할 정책이다(관리 실행은 호스트에 맞춰 줄였을 수
/// 있다). 지문은 언제나 요청 원문으로 만든다 — 같은 요청의 재전송이 충돌로
/// 보이지 않게.
#[allow(clippy::too_many_arguments)]
fn record_intent(
    state: &Arc<DaemonState>,
    request: &LaunchRequest,
    policy: &LaunchPolicy,
    workload_id: &WorkloadId,
    session_id: &SessionId,
    reserved_shell: bool,
    guarded_arch: bool,
    gpu: bool,
    disk_bytes: Option<u64>,
) -> Result<RecordOutcome, RpcError> {
    let (task_id, attempt_id) = if request.mode == LaunchMode::Managed {
        (Some(TaskId::generate()), Some(AttemptId::generate()))
    } else {
        (None, None)
    };
    let intent = LaunchIntent {
        request_id: request.request_id.clone(),
        method: RequestMethod::Launch,
        fingerprint: launch_request_fingerprint(
            request,
            reserved_shell,
            guarded_arch,
            gpu,
            disk_bytes,
        ),
        title: title_of(request),
        task_id,
        attempt_id,
        attempt_ordinal: 1,
        workload_id: workload_id.clone(),
        session_id: session_id.clone(),
        mode: request.mode,
        priority: request.priority,
        policy: policy.clone(),
        journal_relative_path: format!("journals/{session_id}.mtj"),
        journal_limit_bytes: state.config.journal_session_bytes(),
        cols: request.cols,
        rows: request.rows,
    };
    match state.storage.record_launch_intent(intent) {
        Ok(LaunchIntentOutcome::Created { .. }) => Ok(RecordOutcome::Created),
        Ok(LaunchIntentOutcome::Existing {
            workload_id: existing,
            state,
            ..
        }) => Ok(RecordOutcome::Existing {
            workload_id: existing,
            state,
        }),
        Err(term_storage::StorageError::RequestConflict { .. }) => Err(RpcError::new(
            ErrorCode::RequestConflict,
            "request id already recorded with a different fingerprint",
        )),
        Err(e) => Err(storage_error(e)),
    }
}

fn register_workload(
    state: &Arc<DaemonState>,
    request: &LaunchRequest,
    policy: LaunchPolicy,
    workload_id: WorkloadId,
    session_id: SessionId,
    descriptor: Option<WorkloadDescriptor>,
    claude_provider: Option<&ResolvedClaudeProvider>,
) -> Arc<Mutex<WorkloadEntry>> {
    let entry = Arc::new(Mutex::new(WorkloadEntry {
        workload_id: workload_id.clone(),
        session_id: session_id.clone(),
        request_id: Some(request.request_id.clone()),
        mode: request.mode,
        state: WorkloadState::Queued,
        title: title_of(request),
        cwd: request.cwd.clone(),
        program: request.program.clone(),
        policy,
        requested_policy: request.policy.clone(),
        priority: request.priority,
        max_duration: request
            .max_duration_ms
            .map(|ms| std::time::Duration::from_millis(ms.into())),
        shell_deadline: None,
        descriptor,
        queue_reason: None,
        starting_recovery_at: None,
        cancel_requested: false,
        root_exited: false,
        exit_code: None,
        last_error_code: None,
        missing_capabilities: Vec::new(),
        group: None,
        actor: None,
        reservation_released: false,
        reserved: false,
        gate_exit_code: Mutex::new(None),
        connection: TerminalConnection::Detached,
        shell_pid: None,
        kimi_handoff_effort: request
            .env_overrides
            .get("KIMI_MODEL_THINKING_EFFORT")
            .filter(|value| {
                request.profile_id == "iyagi-handoff-kimi"
                    && matches!(value.as_str(), "low" | "medium" | "high" | "xhigh" | "max")
            })
            .cloned(),
        agent: None,
        launch_stamp: None,
        heavy_task: None,
        finalized: false,
        // 선택자(비밀 아님)만 남긴다. redactor는 토큰 사본을 쥐므로 곧바로
        // spawn하는 셸 모드만 여기서 넣고, 관리 모드는 대기열에 남을 수 있어
        // 시작 시점(`start_managed_admitted`)에 다시 읽은 키로 만들어 넣는다.
        claude_provider: claude_provider.map(|routed| routed.provider.clone()),
        redactor: claude_provider
            .filter(|_| request.mode == LaunchMode::Shell)
            .map(|routed| Arc::clone(&routed.redactor)),
    }));
    state
        .workloads
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(workload_id, Arc::clone(&entry));
    state.bump_revision();
    entry
}

/// SPAWN_FAILED carrying what the UI needs to decide whether another shell
/// could work: `spawn_host_exhausted` (no pty device, process slots, file
/// descriptors or memory — any program fails alike, so it must not retry with
/// fallback shells) or `spawn_program_failed` (this program could not start).
fn pty_spawn_error(message: &str, error: &term_pty::pty::PtyError) -> RpcError {
    let reason_code = if error.is_host_exhausted() {
        "spawn_host_exhausted"
    } else {
        "spawn_program_failed"
    };
    RpcError::new(ErrorCode::SpawnFailed, message)
        .with_details(serde_json::json!({ "reason_code": reason_code }))
}

/// 이 호스트가 절대 받을 수 없는 관리 실행 요청(예약 > 관리 예산 B,
/// cpu_slots > 슬롯 수 C)을 받을 수 있는 최대로 줄인 정책. 예약은 승인
/// 회계일 뿐 강제 상한(`memory_max_bytes`)이 아니어서 줄여도 실행 자체는
/// 같다 — 설정을 고치라고 거절(RESOURCE_UNSCHEDULABLE)하는 대신 받아들이고,
/// 줄인 값은 `effective_policy`로 돌려준다.
///
/// 예약은 B가 아니라 지금의 여유(A - S - P, 승인 검사 (8)과 같은 셈)까지
/// 줄인다: B로 맞추면 (8)이 A ≥ S + B(기본값으로 메모리의 65%)를 요구해
/// 보통의 호스트에서는 대기열에서 영영 나오지 못한다. 지금 여유가 없거나 모르면
/// B로 두고 기다린다 — 스케줄러가 매번 원래 요청에서 다시 맞추므로 여유가
/// 생기는 대로 그만큼으로 시작한다(`WorkloadEntry::requested_policy`). 호스트
/// 전체 크기를 아직 모르면 예산도 모르므로 바이트는 그대로 둔다.
pub(crate) fn fit_policy_to_host(
    state: &DaemonState,
    host: &term_core::AdmissionHost,
    policy: &LaunchPolicy,
) -> LaunchPolicy {
    let admission = state.config.admission_config(state.logical_cpus);
    let mut fitted = policy.clone();
    if host.total_bytes > 0 {
        let budget = admission.managed_budget_bytes(host.total_bytes);
        if policy.reservation_bytes.get() > budget {
            let headroom = host.available_bytes.map(|available| {
                available
                    .saturating_sub(admission.host_reserve_bytes(host.total_bytes))
                    .saturating_sub(term_core::pending_reservation(
                        &state.ledger.active_workloads(),
                    ))
            });
            // 지금의 여유로 줄이되 예산의 절반 아래로는 줄이지 않는다 — 여유가
            // 50 MiB뿐일 때 12 GiB 요청을 50 MiB 예약으로 들이면 예약의 뜻이
            // 사라진다. 그만큼 여유가 생길 때까지는 대기열에서 기다린다.
            let bytes = headroom
                .filter(|headroom| *headroom > 0)
                .map_or(budget, |headroom| headroom.clamp(budget / 2, budget));
            if let Ok(bytes) = term_contracts::U64String::new(bytes) {
                fitted.reservation_bytes = bytes;
            }
        }
    }
    fitted.cpu_slots = policy.cpu_slots.min(admission.cpu_slot_capacity());
    fitted
}

/// Names of requested hard limits the platform cannot enforce *right now* —
/// unsupported by the OS or permission-gated (Linux without a delegated
/// cgroup subtree). `require` fails preflight on any of them; observe/prefer
/// launch anyway and carry the list in the outcome (03 §5).
pub fn missing_capabilities(state: &Arc<DaemonState>, request: &LaunchRequest) -> Vec<String> {
    let caps = state.caps.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let unsupported = |c: &term_contracts::snapshot::LimitCapability| {
        c.support != term_contracts::snapshot::LimitSupport::Supported
    };
    let mut missing = Vec::new();
    if request.policy.memory_max_bytes.is_some() && unsupported(&caps.memory_limit_kind) {
        missing.push("memory_max_bytes".to_string());
    }
    if request.policy.cpu_max_cores.is_some() && unsupported(&caps.cpu_quota) {
        missing.push("cpu_max_cores".to_string());
    }
    if request.policy.pids_max.is_some() && unsupported(&caps.process_count_limit) {
        missing.push("pids_max".to_string());
    }
    missing
}

/// STARTING -> RUNNING, stored and then published as one step under the entry
/// lock. Both the launch pipeline and the exit path call it, because a managed
/// process can finish before the pipeline gets here; whoever comes second
/// finds it done. `Ok(false)` means the workload had already left STARTING.
fn commit_running(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
) -> Result<bool, term_storage::StorageError> {
    let Some(entry) = state.workload_entry(workload_id) else {
        return Ok(false);
    };
    let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
    if guard.state != WorkloadState::Starting {
        return Ok(false);
    }
    state.storage.mark_running(workload_id)?;
    publish_running(state, workload_id, guard);
    Ok(true)
}

/// Enter RUNNING in memory and start the clocks that count from it.
fn publish_running(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    mut guard: std::sync::MutexGuard<'_, WorkloadEntry>,
) {
    let max_duration = guard.max_duration;
    let priority = guard.priority;
    guard.state = WorkloadState::Running;
    // Ordinary shells deliberately have no admission slot.
    if guard.mode == LaunchMode::Shell && !guard.reserved {
        guard.shell_deadline = max_duration.map(|d| std::time::Instant::now() + d);
    }
    drop(guard);
    state
        .ledger
        .start_terminal(workload_id, priority, max_duration);
}

fn set_entry_state(state: &Arc<DaemonState>, workload_id: &WorkloadId, to: WorkloadState) {
    if let Some(entry) = state.workload_entry(workload_id) {
        let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        // Never overwrite a terminal state from a stale path.
        if guard.state.is_terminal() && !to.is_terminal() {
            return;
        }
        if to == WorkloadState::Running && guard.state != to {
            publish_running(state, workload_id, guard);
            return;
        }
        guard.state = to;
    }
}

/// Terminal FAILED transition for launch-time failures (STARTING -> FAILED):
/// group cleanup, reservation release, single terminal write.
fn fail_workload(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    code: ErrorCode,
    message: &str,
) {
    cleanup_group(state, workload_id);
    release_failed_launch(state, workload_id);
    let recorded = state.storage.mark_terminal(
        workload_id,
        WorkloadState::Failed,
        None,
        Some(code_as_str(code)),
    );
    if let Some(entry) = state.workload_entry(workload_id) {
        let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        if recorded.is_ok() && !guard.state.is_terminal() {
            guard.state = WorkloadState::Failed;
            guard.last_error_code = Some(code_as_str(code));
        }
        // 실패한 런치는 argv/env 원문을 더 붙들 이유가 없다. redactor(토큰
        // 사본)도 같이 놓는다 — 액터가 자기 Arc를 따로 쥐고 있다.
        guard.descriptor = None;
        guard.redactor = None;
    }
    close_agent_sessions(state, workload_id);
    tracing::warn!(workload = %workload_id, code = code_as_str(code), message, "launch failed");
    state.workload_state_changed(workload_id);
    match recorded {
        Ok(()) => state.note_workload_terminal(workload_id),
        Err(error) => {
            state.gateway.forget_workload(workload_id);
            tracing::warn!(workload = %workload_id, %error, "could not record launch failure");
        }
    }
}

/// No group or child exists yet, so return the reservation even if the
/// durable failure transition cannot be written. Only mirror a committed
/// terminal state; an existing terminal result must never be overwritten.
fn fail_unstarted_managed(state: &Arc<DaemonState>, workload_id: &WorkloadId, reason: &str) {
    release_reservation(state, workload_id);
    let failure = state.storage.mark_terminal(
        workload_id,
        WorkloadState::Failed,
        None,
        Some(code_as_str(ErrorCode::InvalidArgument)),
    );
    let terminal = match failure {
        Ok(()) => Ok(WorkloadState::Failed),
        Err(term_storage::StorageError::InvalidState {
            from: WorkloadState::Stopping,
            ..
        }) => state
            .storage
            .interrupt_unstarted_stopping(workload_id, code_as_str(ErrorCode::InvalidArgument))
            .map(|()| WorkloadState::Interrupted),
        Err(error) => Err(error),
    };
    match terminal {
        Ok(terminal) => {
            if let Some(entry) = state.workload_entry(workload_id) {
                let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
                if !guard.state.is_terminal() {
                    guard.state = terminal;
                    guard.last_error_code = Some(code_as_str(ErrorCode::InvalidArgument));
                    guard.descriptor = None;
                    guard.redactor = None;
                }
            }
            close_agent_sessions(state, workload_id);
            state.workload_state_changed(workload_id);
            state.note_workload_terminal(workload_id);
        }
        Err(error) => {
            tracing::warn!(workload = %workload_id, %error, reason, "could not record unstarted managed failure")
        }
    }
}

/// If STARTING cannot be recorded after admission, the queue entry has
/// already been picked. Interrupt only a still-queued durable intent; a
/// failed or ambiguous recovery write must not invent a terminal result.
fn interrupt_queued_after_starting_failure(state: &Arc<DaemonState>, workload_id: &WorkloadId) {
    let _gate = state
        .admission_gate
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    release_reservation(state, workload_id);
    attempt_queued_starting_interruption(state, workload_id, Instant::now());
}

/// Called by the scheduler only for marked jobs; never re-launches them.
pub(crate) fn retry_queued_starting_failure(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    now: Instant,
) {
    let _gate = state
        .admission_gate
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let Some(entry) = state.workload_entry(workload_id) else {
        return;
    };
    {
        let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        if guard.state != WorkloadState::Queued || guard.cancel_requested {
            guard.starting_recovery_at = None;
            return;
        }
        if guard.starting_recovery_at.is_none_or(|at| at > now) {
            return;
        }
    }
    attempt_queued_starting_interruption(state, workload_id, now);
}

fn attempt_queued_starting_interruption(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    now: Instant,
) {
    match state
        .storage
        .interrupt_unstarted_queued(workload_id, "STARTING_WRITE_FAILED".into())
    {
        Ok(()) => {
            if let Some(entry) = state.workload_entry(workload_id) {
                let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
                guard.starting_recovery_at = None;
                if !guard.state.is_terminal() {
                    guard.state = WorkloadState::Interrupted;
                    guard.last_error_code = Some("STARTING_WRITE_FAILED".into());
                    guard.descriptor = None;
                    guard.redactor = None;
                }
            }
            close_agent_sessions(state, workload_id);
            state.workload_state_changed(workload_id);
            state.note_workload_terminal(workload_id);
        }
        Err(error) => {
            if let Some(entry) = state.workload_entry(workload_id) {
                let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
                let was_pending = guard.starting_recovery_at.is_some();
                guard.starting_recovery_at =
                    if !matches!(error, term_storage::StorageError::InvalidState { .. })
                        && guard.state == WorkloadState::Queued
                        && !guard.cancel_requested
                    {
                        Some(now + Duration::from_secs(5))
                    } else {
                        None
                    };
                let changed = was_pending != guard.starting_recovery_at.is_some();
                drop(guard);
                // Publish the transition, not every retry of the same storage write.
                if changed {
                    state.workload_state_changed(workload_id);
                }
            }
            tracing::warn!(workload = %workload_id, %error, "could not interrupt queued workload after starting write failure");
        }
    }
}

/// 이 pane에서 아직 열려 있는 에이전트 세션 행을 모두 닫는다(spec §8의
/// `workload_exited`). **종료 상태를 확정하는 모든 지점**에서 부른다:
/// 감시 루프는 자기가 저장한 행만 닫으므로, hook 보고로 생긴 행이나 관리
/// 실행의 `launch` 선지정 행(관리 실행은 트리 감시 집합에 없다)은 여기서만
/// 마감된다. 열린 행만 갱신하므로 여러 번 불려도 멱등이다.
fn close_agent_sessions(state: &Arc<DaemonState>, workload_id: &WorkloadId) {
    if let Err(error) = state
        .storage
        .end_agent_sessions_for_workload(workload_id, crate::agent_watch::END_WORKLOAD_EXITED)
    {
        tracing::warn!(workload = %workload_id, %error, "agent session close failed");
    }
}

fn cleanup_group(state: &Arc<DaemonState>, workload_id: &WorkloadId) {
    if let Some(entry) = state.workload_entry(workload_id) {
        let group = entry.lock().unwrap_or_else(|p| p.into_inner()).group.take();
        if let Some(group) = group {
            let _ = state
                .platform
                .terminate_owned(&group, term_platform::StopPhase::Force);
            drop(group);
        }
    }
}

fn cleanup_pty(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    pty: &Arc<term_pty::pty::PtyHandle>,
) {
    let _ = pty.kill();
    pty.close();
    cleanup_group(state, workload_id);
}

/// Release the managed reservation. `ReservationLedger::release` is exactly
/// once by itself (a second release is a no-op), so racing paths (cancel of
/// a QUEUED entry vs. the scheduler's admit) cannot double- or under-release.
pub fn release_reservation(state: &Arc<DaemonState>, workload_id: &WorkloadId) {
    if state.ledger.release(workload_id) {
        if let Some(entry) = state.workload_entry(workload_id) {
            entry
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .reservation_released = true;
        }
        tracing::debug!(workload = %workload_id, "reservation released");
    }
}

/// Ends the reservation of a launch that failed. A reserved shell that
/// already spawned keeps it until the PTY session it started is empty:
/// only the root is killed, and its children can ignore the hang-up.
#[cfg(unix)]
fn release_failed_launch(state: &Arc<DaemonState>, workload_id: &WorkloadId) {
    let reserved = state
        .workload_entry(workload_id)
        .is_some_and(|entry| entry.lock().unwrap_or_else(|p| p.into_inner()).reserved);
    let Some(root) = state.shell_identity(workload_id).filter(|_| reserved) else {
        release_reservation(state, workload_id);
        return;
    };
    if crate::reserved_session::live_session_members(&root) == Some(0) {
        release_reservation(state, workload_id);
        return;
    }
    tracing::warn!(workload = %workload_id, pid = root.pid, "reserved shell failed after its spawn; keeping its reservation until its session is empty");
    let state = Arc::clone(state);
    let watched = workload_id.clone();
    // Like the session watcher, a wait that cannot start leaves the
    // reservation held: it is never released under a live process.
    let _ = std::thread::Builder::new()
        .name(format!("reserved-failure-{watched}"))
        .spawn(move || {
            let shutdown = state.shutdown.subscribe();
            while crate::reserved_session::live_session_members(&root) != Some(0) {
                if *shutdown.borrow() {
                    return;
                }
                std::thread::sleep(Duration::from_secs(1));
            }
            release_reservation(&state, &watched);
        });
}

#[cfg(not(unix))]
fn release_failed_launch(state: &Arc<DaemonState>, workload_id: &WorkloadId) {
    release_reservation(state, workload_id);
}

fn code_as_str(code: ErrorCode) -> String {
    serde_json::to_value(code)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| format!("{code:?}"))
}

/// Map the actor's journal-stop reason onto the spec surface codes
/// (02-runner §5: 공간 부족 시 해당 세션 read를 중지하고 JOURNAL_LIMIT/DISK_FULL을
/// 표시). Unknown reasons surface nothing rather than a wrong code.
pub fn journal_error_code(error: &str) -> Option<&'static str> {
    if error.contains("cap reached") || error.contains("budget exhausted") {
        Some("JOURNAL_LIMIT")
    } else if error.contains("disk full") {
        Some("DISK_FULL")
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Session actor wiring

/// Build the registry `SessionEntry`, then start the actor with daemon-side
/// adapters (the delivery pump starts with the first attach). A journal-open
/// failure kills an unsupervised shell before failing the workload. Managed
/// groups follow their existing group teardown and helper cleanup path.
#[allow(clippy::too_many_arguments)]
fn start_session_actor(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    session_id: &SessionId,
    cols: u16,
    rows: u16,
    pty: Arc<term_pty::pty::PtyHandle>,
    group: Option<term_platform::GroupHandle>,
    redactor: Option<Arc<SecretRedactor>>,
) -> Result<(), RpcError> {
    let open_journal = || {
        SharedJournal::open(
            state,
            session_id,
            Arc::clone(&state.journal_budget),
            state.config.journal_session_bytes(),
            state.config.journal_segment_bytes(),
        )
    };
    // 전역 저널 예산이 높은 수위를 넘었으면 새 저널을 열기 전에 끝난 세션의
    // 저널부터 비운다. retention 루프는 1분마다라, 그 사이에 열린 새 세션은
    // 헤더조차 못 쓰거나(JOURNAL_LIMIT) 첫 출력에서 예산에 막혀 멈춘다.
    // 수위 아래면 잠금 한 번으로 끝난다.
    crate::retention::relieve_space_pressure(state);
    let opened = open_journal().or_else(|first| {
        // 디스크가 찼거나 그사이 예산이 다시 찼다: 한 번 더 정리하고 다시 연다.
        tracing::warn!(session = %session_id, error = %first, "journal open failed; relieving space and retrying once");
        crate::retention::relieve_disk_headroom(state);
        crate::retention::relieve_space_pressure(state);
        open_journal()
    });
    let (journal, journal_inner, journal_segments) = match opened {
        Ok(pair) => pair,
        Err(e) => {
            tracing::error!(session = %session_id, error = %e, "journal open failed; session cannot start");
            if group.is_none() {
                kill_and_reap_child(state, workload_id, &pty);
            }
            fail_workload(
                state,
                workload_id,
                ErrorCode::JournalLimit,
                "journal open failed",
            );
            return Err(RpcError::new(
                ErrorCode::JournalLimit,
                "journal open failed",
            ));
        }
    };

    let session = Arc::new(SessionEntry {
        session_id: session_id.clone(),
        workload_id: workload_id.clone(),
        journal_path: state.paths.journal(session_id.as_str()),
        journal_limit: AtomicU64::new(state.config.journal_session_bytes()),
        epoch: Mutex::new(uuid::Uuid::new_v4().to_string()),
        owner_view: Mutex::new(None),
        views: Mutex::new(std::collections::HashMap::new()),
        last_seq: std::sync::atomic::AtomicU64::new(0),
        journal_inner: Mutex::new(Some(Arc::clone(&journal_inner))),
        journal_offsets: Mutex::new(std::collections::BTreeMap::new()),
        journal_segments,
        journal_read_failing_since: Mutex::new(None),
        recent_resizes: Mutex::new(Vec::new()),
        resize_notify: tokio::sync::Notify::new(),
        resize_in_flight: AtomicBool::new(false),
        flow: Mutex::new(term_pty::flow::FlowController::with_budget(Arc::clone(
            &state.flow_budget,
        ))),
        wake_tx: Mutex::new(()),
        wake_cv: std::sync::Condvar::new(),
        wake_pending: std::sync::atomic::AtomicBool::new(false),
        pump_stop: std::sync::atomic::AtomicBool::new(false),
        pump_alive: std::sync::atomic::AtomicBool::new(false),
        pump_ctl: std::sync::Mutex::new(()),
        size: Mutex::new((cols, rows)),
        actor_finalized: std::sync::atomic::AtomicBool::new(false),
    });
    state
        .sessions
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(session_id.clone(), Arc::clone(&session));
    // 세션 보조 스레드는 여기서 띄우지 않는다. 저널 flush 캐이던스는 actor
    // 루프가 `JournalSink::tick`으로 굴리고(세션마다 100 ms로 깨던 flusher
    // 스레드가 없다), 배달 펌프는 첫 attach가 `ensure_pump`로 띄운다 — 뷰가
    // 없는 세션에는 펌프 스레드도 없다.

    #[cfg(unix)]
    let reserved_direct_shell = state.workload_entry(workload_id).is_some_and(|entry| {
        let entry = entry.lock().unwrap_or_else(|p| p.into_inner());
        entry.reserved && entry.mode == LaunchMode::Shell
    });
    #[cfg(unix)]
    let reserved_watch = if reserved_direct_shell && group.is_none() {
        state.shell_identity(workload_id).map(|root| {
            crate::reserved_session::ReservedSessionWatch::new(
                root,
                workload_id.clone(),
                Arc::clone(&state.storage),
            )
        })
    } else {
        None
    };
    let cleanup = Arc::new(SessionFinalizer {
        state: Arc::clone(state),
        workload_id: workload_id.clone(),
        #[cfg(unix)]
        reserved_watch: reserved_watch.clone(),
    });
    let descendants: Arc<dyn term_pty::actor::DescendantWatch> = match group {
        Some(group) => Arc::new(GroupWatch::new(Arc::clone(&state.platform), group)),
        #[cfg(unix)]
        None if reserved_direct_shell => match reserved_watch {
            Some(watcher) => watcher,
            None => Arc::new(crate::reserved_session::UnknownReservedSession),
        },
        None => Arc::new(term_pty::actor::NoDescendants),
    };

    let mut config = SessionActorConfig::new(session_id.clone(), cols, rows, pty);
    // 저널은 라이브 뷰·재생의 유일한 원천이므로(02-runner §4–5) 그 앞단
    // 한 곳에서 지우면 어디에도 토큰이 남지 않는다. 비라우팅 세션은 래퍼
    // 없이 예전 경로 그대로다(비용 0).
    let journal: Box<dyn term_pty::actor::JournalSink> = match redactor {
        Some(redactor) => Box::new(RedactingJournal::new(journal, redactor)),
        None => Box::new(journal),
    };
    config.journal = journal;
    config.sink = Box::new(NotifySink::new(Arc::clone(state), &session));
    config.cleanup = cleanup;
    config.descendants = descendants;
    let (handle, join) = term_pty::actor::start(config);
    let handle = Arc::new(handle);
    if let Some(entry) = state.workload_entry(workload_id) {
        entry.lock().unwrap_or_else(|p| p.into_inner()).actor = Some(Arc::clone(&handle));
    }
    // Cancel already requested while STARTING: stop immediately.
    let cancel_flagged = state
        .workload_entry(workload_id)
        .is_some_and(|e| e.lock().unwrap_or_else(|p| p.into_inner()).cancel_requested);
    if cancel_flagged {
        handle.cancel();
    }
    // actor 스레드는 떼어 둔다(detach). 세션마다 join만 기다리며 수명 내내
    // 붙어 있던 reap 스레드는 아무것도 거두지 않았다: 자식 프로세스는
    // actor가 exit poll(`try_wait`)과 finalize의 HUP→KILL 단계적 종료로
    // 직접 회수하고, reader·writer 스레드도 actor가 끝나기 전에 join한다.
    // 종료 기록은 actor의 "session actor finalized" 로그가 남긴다.
    drop(join);
    Ok(())
}

/// Actor teardown hook: final storage transitions + events (exactly once).
struct SessionFinalizer {
    state: Arc<DaemonState>,
    workload_id: WorkloadId,
    #[cfg(unix)]
    reserved_watch: Option<Arc<crate::reserved_session::ReservedSessionWatch>>,
}

impl term_pty::actor::SessionCleanup for SessionFinalizer {
    fn teardown(&self, info: &TeardownInfo) {
        finalize_session_inner(
            Arc::clone(&self.state),
            self.workload_id.clone(),
            info.clone(),
            #[cfg(unix)]
            self.reserved_watch.clone(),
        );
    }
}

/// Terminal finalization: root-exit bookkeeping, DRAINING → terminal,
/// reservation release, sampler untrack, group teardown, events.
pub fn finalize_session(state: Arc<DaemonState>, workload_id: WorkloadId, info: TeardownInfo) {
    finalize_session_inner(
        state,
        workload_id,
        info,
        #[cfg(unix)]
        None,
    );
}

fn finalize_session_inner(
    state: Arc<DaemonState>,
    workload_id: WorkloadId,
    info: TeardownInfo,
    #[cfg(unix)] reserved_watch: Option<Arc<crate::reserved_session::ReservedSessionWatch>>,
) {
    // 세션이 끝났다: 이 세션을 향한 pending 예약은 이제 발사할 수 없다.
    // 지금 건너뛰지 않으면 다음 만료 시각까지 목록에 pending으로 남는다.
    // 클레임 중(`firing`)인 행은 건드리지 않는다 — 그 시도는 죽는 PTY에
    // 쓰다가 스스로 종착한다.
    crate::scheduled_commands::skip_pending_for_session(&state, &info.session_id);
    // 자동 continue 감시도 같이 걷는다 — 세션이 없으면 무장의 의미가 없다.
    crate::auto_continue::forget_session(&info.session_id);
    crate::automation::forget_session(&info.session_id);
    let Some(entry_arc) = state.workload_entry(&workload_id) else {
        // 워크로드가 이미 보관 링에서 밀려났어도(런치 실패 뒤 다른 64개가
        // 먼저 종료한 경우) 세션 쪽 마무리는 해야 한다 — 그러지 않으면
        // 펌프·flusher와 저널 핸들이 영영 남고 retention도 영원히 건너뛴다.
        if let Some(session) = state.session(&info.session_id) {
            session.actor_finalized.store(true, AtomicOrdering::Release);
            release_journal(&session);
            session.wake();
            state.note_session_finalized(&info.session_id);
        }
        return;
    };
    let (session_id, mode, reserved, already_terminal, journal_error) = {
        let mut guard = entry_arc.lock().unwrap_or_else(|p| p.into_inner());
        if guard.finalized {
            return;
        }
        guard.finalized = true;
        let already_terminal = guard.state.is_terminal();
        if info.exit_code.is_some() {
            guard.root_exited = true;
            let _ = state.storage.set_root_exited(&workload_id, true);
        }
        // B18: the actor's journal stop reason (session cap / global budget /
        // disk full) rides along so the terminal record can show it
        // (02-runner §5: JOURNAL_LIMIT/DISK_FULL 표시).
        let journal_error = guard
            .actor
            .as_ref()
            .and_then(|actor| actor.status().journal_error);
        (
            guard.session_id.clone(),
            guard.mode,
            guard.reserved,
            already_terminal,
            journal_error,
        )
    };
    if let Some(session) = state.session(&session_id) {
        session.actor_finalized.store(true, AtomicOrdering::Release);
        // 02-runner §7 teardown 순서: 예약 → writer → master → group handle.
        // 저널 쓰기 핸들을 여기서 놓아야 `JournalInner`의 Drop이 돌아
        // 버퍼가 flush되고 파일 서술자가 닫힌다. 재생은 파일을 직접 읽으므로
        // (`read_journal_range`) 이후 attach도 그대로 동작한다.
        release_journal(&session);
        // 펌프는 여기서 세우지 않는다: 아직 붙어 있는 뷰에 마지막 레코드를
        // 배달해야 하고, 종료 세션 재attach 재생(02-runner §5)도 살아 있어야
        // 한다. 뷰가 0이 되는 순간 펌프는 스스로 빠져나가고, 보관 링에서
        // 밀려나면 `retire_session_if_cold`가 정지 신호를 세운다.
        // 보관 링 등록은 워크로드가 종료 상태에 닿는 곳(finish_workload /
        // 아래 already_terminal 분기)에서 한다 — 루트만 나가고 소유 자손이
        // 살아 RUNNING인 세션이 링에서 밀려나 회수되면 안 된다.
        session.wake();
    }
    // 셸·관리 워크로드 모두 여기서 계량 등록이 풀린다(셸은 PTY 루트 트리를
    // 훑던 공급자, 관리 워크로드는 그룹 멤버 공급자).
    state
        .telemetry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .untrack_workload(&workload_id);
    state
        .usage_cache
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(&workload_id);
    // 끝난 세션은 더 이상 아무 창의 포커스가 아니다(08 §1).
    state.clear_focus_for_session(&session_id);
    if already_terminal {
        // A launch-failure path already recorded the external terminal
        // state (spec 01 §7: initial-failure cleanup passes through internal
        // steps but records the external terminal state exactly once).
        cleanup_group(&state, &workload_id);
        // The launch-failure path owns the reservation: it released it, or
        // keeps it while the reserved shell's session is still alive.
        state.note_session_finalized(&session_id);
        // Launch-failure path already recorded the external terminal state;
        // the exit cause lives in last_error_code, not in a process exit.
        let launch_error = state.workload_entry(&workload_id).and_then(|e| {
            e.lock()
                .unwrap_or_else(|p| p.into_inner())
                .last_error_code
                .clone()
        });
        state.broadcast_control(
            term_contracts::rpc::RpcEventKind::SessionExited,
            serde_json::to_value(&SessionExit {
                session_id: session_id.clone(),
                exit_code: None,
                descendants_remaining: false,
                reason: ExitReason::Unknown,
                detail: launch_error,
            })
            .unwrap_or(serde_json::Value::Null),
        );
        return;
    }

    // Preferred exit code: gate report (Windows managed) > pty poll.
    let exit_code = preferred_exit_code(&state, &workload_id, &info, mode);
    let journal_stop_code = journal_error.as_deref().and_then(journal_error_code);
    // OOM 증거는 그룹이 사라지기 전에 읽는다 — finish_workload가 그룹을
    // 정리하면 cgroup 파일도 함께 사라진다.
    let oom_kill_count = state
        .workload_entry(&workload_id)
        .and_then(|e| e.lock().unwrap_or_else(|p| p.into_inner()).group.clone())
        .and_then(|group| state.platform.oom_kill_count(&group));

    #[cfg(unix)]
    if mode == LaunchMode::Shell && reserved && info.descendants_remaining {
        // Cancellation can close the actor while descendants still exist.
        // Keep the reservation until the PTY session is observed empty.
        spawn_reserved_session_watcher(
            Arc::clone(&state),
            workload_id,
            session_id,
            info.cancelled,
            exit_code,
            journal_stop_code.map(str::to_string),
            oom_kill_count,
            reserved_watch,
        );
        return;
    }

    if info.descendants_remaining && !info.cancelled {
        // Root gone, owned descendants alive: keep RUNNING, flag
        // root_exited, watch the group until it empties (spec §5).
        {
            let mut guard = entry_arc.lock().unwrap_or_else(|p| p.into_inner());
            guard.exit_code = exit_code;
        }
        state.workload_state_changed(&workload_id);
        spawn_descendant_watcher(
            Arc::clone(&state),
            workload_id,
            exit_code,
            journal_stop_code,
            oom_kill_count,
        );
        return;
    }

    finish_workload(
        &state,
        &workload_id,
        &session_id,
        info.cancelled,
        exit_code,
        info.descendants_remaining,
        reserved,
        journal_stop_code.map(str::to_string),
        oom_kill_count,
    );
}

#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
fn spawn_reserved_session_watcher(
    state: Arc<DaemonState>,
    workload_id: WorkloadId,
    session_id: SessionId,
    cancelled: bool,
    exit_code: Option<i32>,
    journal_stop_code: Option<String>,
    oom_kill_count: Option<u64>,
    reserved_watch: Option<Arc<crate::reserved_session::ReservedSessionWatch>>,
) {
    let Some(root) = state.shell_identity(&workload_id) else {
        tracing::warn!(workload = %workload_id, "reserved session identity unavailable; keeping reservation");
        return;
    };
    let spawned = std::thread::Builder::new()
        .name(format!("reserved-session-{workload_id}"))
        .spawn(move || {
            let shutdown = state.shutdown.subscribe();
            loop {
                // Keep the storage row non-terminal for crash reconciliation.
                if *shutdown.borrow() {
                    return;
                }
                let empty = reserved_watch.as_ref().map_or_else(
                    || crate::reserved_session::live_session_members(&root) == Some(0),
                    |watch| watch.is_empty(),
                );
                if empty {
                    finish_workload(
                        &state,
                        &workload_id,
                        &session_id,
                        cancelled,
                        exit_code,
                        false,
                        true,
                        journal_stop_code,
                        oom_kill_count,
                    );
                    return;
                }
                std::thread::sleep(Duration::from_secs(1));
            }
        });
    if let Err(error) = spawned {
        tracing::warn!(%error, "could not start reserved session watcher; keeping reservation");
    }
}

fn preferred_exit_code(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    info: &TeardownInfo,
    mode: LaunchMode,
) -> Option<i32> {
    let read_gate_code = || {
        state.workload_entry(workload_id).and_then(|entry| {
            *entry
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .gate_exit_code
                .lock()
                .unwrap_or_else(|p| p.into_inner())
        })
    };
    if mode == LaunchMode::Managed && cfg!(windows) {
        // Give the gate exit report a moment to land.
        for _ in 0..20 {
            if let Some(code) = read_gate_code() {
                return Some(code);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    read_gate_code().or(info.exit_code)
}

/// 관측 오류(그룹 멤버를 읽을 수 없음)가 이만큼 계속되면(300ms 틱 × 100 =
/// 30초) 살아 있을지 모르는 멤버를 기록하고 워크로드를 마감한다. 오류를
/// "비었음"으로 치부하면 멤버가 살아 있는 채로 마감하고, 무한 재시기는
/// 종료 상태를 영원히 붙잡는다 — 둘 다 아니어야 한다.
const WATCHER_OBSERVATION_ERROR_LIMIT: u32 = 100;

/// 한 관측 오류 후에도 워크로드를 마감해도 되는가. 첫 오류에서 마감하는
/// 것(구현의 이전 버전)은 살아 있는 멤버를 두고 워크로드를 끝내는 버그다:
/// 오류는 재시도하고, 한계에 이른 streak만 마감한다.
fn observation_error_finalizes(error_streak: u32) -> bool {
    error_streak >= WATCHER_OBSERVATION_ERROR_LIMIT
}

fn spawn_descendant_watcher(
    state: Arc<DaemonState>,
    workload_id: WorkloadId,
    exit_code: Option<i32>,
    journal_stop_code: Option<&'static str>,
    oom_kill_count: Option<u64>,
) {
    std::thread::Builder::new()
        .name(format!("desc-watch-{workload_id}"))
        .spawn(move || {
            let journal_stop_code = journal_stop_code.map(str::to_string);
            let mut observation_errors: u32 = 0;
            // 종료 신호 수신기는 루프 밖에서 한 번만 만든다(틱마다
            // `watch::Receiver`를 새로 할당하던 낭비를 없앤다).
            let shutdown = state.shutdown.subscribe();
            loop {
                if *shutdown.borrow() {
                    if let Some(group) = state
                        .workload_entry(&workload_id)
                        .and_then(|e| e.lock().unwrap_or_else(|p| p.into_inner()).group.clone())
                    {
                        let _ = state
                            .platform
                            .terminate_owned(&group, term_platform::StopPhase::Force);
                    }
                    break;
                }
                let empty = state
                    .workload_entry(&workload_id)
                    .and_then(|e| e.lock().unwrap_or_else(|p| p.into_inner()).group.clone())
                    .map(|group| match state.platform.is_empty(&group) {
                        Ok(empty) => {
                            observation_errors = 0;
                            empty
                        }
                        Err(error) => {
                            observation_errors += 1;
                            let finalize = observation_error_finalizes(observation_errors);
                            if finalize {
                                tracing::warn!(
                                    workload = %workload_id,
                                    error_streak = observation_errors,
                                    %error,
                                    "descendant watcher cannot observe the workload group; finalizing"
                                );
                            }
                            finalize
                        }
                    })
                    .unwrap_or(true);
                if empty {
                    break;
                }
                std::thread::sleep(Duration::from_millis(300));
            }
            if let Some(entry) = state.workload_entry(&workload_id) {
                let (session_id, reserved) = {
                    let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
                    (guard.session_id.clone(), guard.reserved)
                };
                finish_workload(
                    &state,
                    &workload_id,
                    &session_id,
                    false,
                    exit_code,
                    false,
                    reserved,
                    journal_stop_code,
                    oom_kill_count,
                );
            }
        })
        .expect("spawn descendant watcher");
}

/// Windows NTSTATUS for "allocation failed because the commit limit (job
/// memory cap) was reached" — job-object workloads die with this code.
const STATUS_COMMITMENT_LIMIT: u32 = 0xC000012D;

/// NTSTATUS 종료 코드는 최상위 비트가 서 있어 `i32`로는 음수다 —
/// `u32::try_from`은 그래서 언제나 실패했고 커밋 한도 kill이 OOM으로
/// 분류되지 않았다. 비트 패턴으로 비교한다.
#[cfg_attr(not(windows), allow(dead_code))]
fn is_commitment_limit_exit(code: i32) -> bool {
    code as u32 == STATUS_COMMITMENT_LIMIT
}

/// 시작 경로 검사(01 §4 CWD_UNAVAILABLE). 실패에는 `reason_code`
/// (`cwd_missing`·`cwd_permission_denied`·`cwd_not_directory`·
/// `cwd_unavailable`)를 실어 UI가 사유를 알리며 가까운 상위 경로로 다시
/// 시도하게 한다(04-ui §2-4). 검색 권한(x)까지 여기서 본다 — 없으면 자식의
/// chdir이 SPAWN_FAILED로 끝나 경로 문제인 줄 모르고, 대체 경로도 못 탄다.
fn usable_cwd(cwd: &str) -> Result<std::path::PathBuf, RpcError> {
    let unavailable = |reason: &str, message: &'static str| {
        RpcError::new(ErrorCode::CwdUnavailable, message)
            .with_details(serde_json::json!({ "reason_code": reason }))
    };
    let canonical =
        std::fs::canonicalize(std::path::Path::new(cwd)).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => {
                unavailable("cwd_missing", "cwd cannot be canonicalized")
            }
            // macOS 개인정보 보호 폴더(TCC)의 EPERM도 여기로 온다.
            std::io::ErrorKind::PermissionDenied => {
                unavailable("cwd_permission_denied", "cwd is not accessible")
            }
            _ => unavailable("cwd_unavailable", "cwd cannot be canonicalized"),
        })?;
    if !canonical.is_dir() {
        return Err(unavailable("cwd_not_directory", "cwd is not a directory"));
    }
    if !directory_searchable(&canonical) {
        return Err(unavailable(
            "cwd_permission_denied",
            "cwd is not accessible",
        ));
    }
    Ok(canonical)
}

/// 이 프로세스가 디렉터리로 chdir할 수 있는가(검색 권한).
#[cfg(unix)]
fn directory_searchable(dir: &std::path::Path) -> bool {
    use std::os::unix::ffi::OsStrExt as _;
    let Ok(path) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: NUL로 끝나는 유효한 경로 문자열을 넘기고, 포인터는 호출 동안 산다.
    unsafe { libc::access(path.as_ptr(), libc::X_OK) == 0 }
}

#[cfg(not(unix))]
fn directory_searchable(_dir: &std::path::Path) -> bool {
    true
}

/// `program`이 `env`일 때 env가 실행할 실행 파일(argv에서 옵션·`NAME=값`
/// 다음의 첫 낱말). 판단할 수 없는 옵션을 만나거나 PATH 검색(상대 이름)이면
/// None — 그때는 아무것도 거절하지 않는다.
fn env_wrapped_program<'a>(program: &str, argv: &'a [String]) -> Option<&'a str> {
    if !cfg!(unix) || std::path::Path::new(program).file_name()? != "env" {
        return None;
    }
    let mut args = argv.iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "-u" | "--unset" => {
                args.next()?;
            }
            "-i" | "--ignore-environment" | "-" => {}
            "--" => {
                return args
                    .next()
                    .map(String::as_str)
                    .filter(|p| p.starts_with('/'))
            }
            a if a.starts_with("--unset=") => {}
            a if a.starts_with('-') => return None,
            a if a.contains('=') => {}
            a => return Some(a).filter(|p| p.starts_with('/')),
        }
    }
    None
}

/// 실행 파일 확장자가 셸 shim(`.cmd/.bat/.ps1`)인지 — 대소문자 무시.
fn has_shell_shim_extension(program: &str) -> bool {
    std::path::Path::new(program)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| {
            e.eq_ignore_ascii_case("cmd")
                || e.eq_ignore_ascii_case("bat")
                || e.eq_ignore_ascii_case("ps1")
        })
        .unwrap_or(false)
}

/// 종료 사유 한 줄 분류(SOTA_GAP_REVIEW W1-1). 우선순위: 사용자 취소 >
/// 저널 상한(기록 손실) > OOM kill > 정상 프로세스 종료 > 관측 불가.
/// `detail`은 현지화하지 않는 기술 근거다 — 문구는 UI가 reason enum에서
/// 만든다. 이 enum 값의 의미는 스키마로 동결한다.
fn classify_exit(
    cancelled: bool,
    exit_code: Option<i32>,
    journal_stop_code: Option<&str>,
    oom_kill_count: Option<u64>,
) -> (ExitReason, Option<String>) {
    if cancelled {
        return (ExitReason::Cancelled, None);
    }
    if let Some(code) = journal_stop_code {
        return (ExitReason::JournalLimit, Some(code.to_string()));
    }
    if let Some(count) = oom_kill_count {
        if count > 0 {
            return (
                ExitReason::OomKill,
                Some(format!("memory.events oom_kill={count}")),
            );
        }
    }
    if let Some(code) = exit_code {
        #[cfg(windows)]
        {
            if is_commitment_limit_exit(code) {
                return (
                    ExitReason::OomKill,
                    Some("exit 0xC000012D STATUS_COMMITMENT_LIMIT".to_string()),
                );
            }
        }
        #[cfg(not(windows))]
        let _code = code;
        return (ExitReason::ProcessExit, None);
    }
    (ExitReason::Unknown, None)
}

/// The storage reason code that rides with the terminal transition
/// (`lifecycle_events.reason_code` — 이미 쓰던 코드 체계를 잇는다).
fn storage_reason_code(reason: ExitReason, journal_stop_code: Option<&str>) -> Option<String> {
    match reason {
        ExitReason::Cancelled => Some("CANCELLED".to_string()),
        // 저널 상한은 기존 JOURNAL_LIMIT/DISK_FULL 코드를 보존한다.
        ExitReason::JournalLimit => journal_stop_code.map(str::to_string),
        ExitReason::OomKill => Some("OOM_KILL".to_string()),
        ExitReason::ProcessExit | ExitReason::Unknown => None,
    }
}

/// DRAINING → terminal transition + cleanup + events (runs once).
#[allow(clippy::too_many_arguments)]
fn finish_workload(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    session_id: &SessionId,
    cancelled: bool,
    exit_code: Option<i32>,
    descendants_remaining: bool,
    reserved: bool,
    journal_stop_code: Option<String>,
    oom_kill_count: Option<u64>,
) {
    // A cancel that raced the natural teardown (cancel arriving while owned
    // descendants were still being watched, or after the actor finalized on
    // a journal stop) must still land on CANCELLED, never SUCCEEDED/FAILED
    // (spec 01 §5; B08/B18 acceptance).
    let cancel_requested = state
        .workload_entry(workload_id)
        .is_some_and(|e| e.lock().unwrap_or_else(|p| p.into_inner()).cancel_requested);

    // 종료 사유는 "실효 취소" 여부로 분류한다(W1-1).
    let (exit_reason, exit_detail) = classify_exit(
        cancelled || cancel_requested,
        exit_code,
        journal_stop_code.as_deref(),
        oom_kill_count,
    );
    let storage_reason = storage_reason_code(exit_reason, journal_stop_code.as_deref());

    // A short process can exit before the launch pipeline stored RUNNING, and
    // the store refuses STARTING -> terminal. An error here is a racing
    // cancel, which stored STOPPING; that drains below.
    let _ = commit_running(state, workload_id);
    // DRAINING first (legal from RUNNING/STOPPING); tolerate states that
    // cannot drain (e.g. a FAILED during STARTING).
    let current = state
        .workload_entry(workload_id)
        .map(|e| e.lock().unwrap_or_else(|p| p.into_inner()).state);
    if matches!(
        current,
        Some(WorkloadState::Starting | WorkloadState::Running | WorkloadState::Stopping)
    ) {
        let _ = state
            .storage
            .transition_to(workload_id, WorkloadState::Draining);
        set_entry_state(state, workload_id, WorkloadState::Draining);
        state.workload_state_changed(workload_id);
    }

    let terminal = if cancelled || cancel_requested {
        WorkloadState::Cancelled
    } else if exit_code == Some(0) && !descendants_remaining {
        WorkloadState::Succeeded
    } else {
        WorkloadState::Failed
    };

    if let Err(e) = state
        .storage
        .mark_terminal(workload_id, terminal, exit_code, storage_reason)
    {
        tracing::warn!(workload = %workload_id, error = %e, "terminal transition rejected");
    }
    if let Some(entry) = state.workload_entry(workload_id) {
        let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        guard.state = terminal;
        guard.exit_code = exit_code;
        guard.actor = None;
        // 종료 후에는 아무도 descriptor를 읽지 않는다(런치 파이프라인이
        // 시작 시점에 복사해 간다). 전체 argv + env_overrides를 데몬 수명
        // 내내 붙들고 있을 이유가 없다 — spec §6의 "원문은 메모리에만"은
        // 실행 중에만 유효한 얘기다. 종료된 엔트리는 한동안 레지스트리에
        // 남으므로(FINISHED_WORKLOADS_RETAINED) 토큰 사본을 쥔 redactor도
        // 여기서 놓는다(저널 래퍼는 자기 Arc를 따로 쥐고 있다).
        guard.descriptor = None;
        guard.redactor = None;
        if journal_stop_code.is_some() {
            guard.last_error_code = journal_stop_code;
        }
    }

    // Group teardown AFTER terminal (spec §7: drain → reservation, writer,
    // master, group handle order).
    cleanup_group(state, workload_id);

    // Reservation release exactly once.
    if reserved {
        release_reservation(state, workload_id);
    }

    // pane이 끝났으니 이 워크로드의 에이전트 세션 행을 닫는다(§8).
    close_agent_sessions(state, workload_id);

    state.workload_state_changed(workload_id);
    state.broadcast_control(
        term_contracts::rpc::RpcEventKind::SessionExited,
        serde_json::to_value(&SessionExit {
            session_id: session_id.clone(),
            exit_code,
            descendants_remaining,
            reason: exit_reason,
            detail: exit_detail,
        })
        .unwrap_or(serde_json::Value::Null),
    );
    // 종료 워크로드 보관 링(스토리지가 이력의 진실 원본이다). 세션은
    // 워크로드가 종료 상태에 닿은 지금 보관 링에 든다.
    state.note_workload_terminal(workload_id);
    state.note_session_finalized(session_id);
    state.touch_activity();
}

// ---------------------------------------------------------------------------
// Cancel / stop

/// `workload.cancel` (idempotent): QUEUED → CANCELLED immediately; active →
/// STOPPING + Grace → grace window → Force.
pub fn cancel_workload(
    state: Arc<DaemonState>,
    workload_id: &WorkloadId,
) -> Result<WorkloadState, RpcError> {
    cancel_workload_with_force(state, workload_id, false)
}

/// Cancel only a workload whose durable state is still QUEUED. A scheduler
/// that committed STARTING first wins; this path must never stop that process.
pub fn cancel_queued_workload(
    state: Arc<DaemonState>,
    workload_id: &WorkloadId,
) -> Result<WorkloadState, RpcError> {
    let _gate = state
        .admission_gate
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let entry = state
        .workload_entry(workload_id)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "workload not found"))?;
    let current = entry.lock().unwrap_or_else(|p| p.into_inner()).state;
    if current == WorkloadState::Cancelled {
        return Ok(current);
    }
    if current != WorkloadState::Queued {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "workload is no longer queued",
        ));
    }
    // The storage writer serializes this compare-and-transition with STARTING.
    // Do not remove the queue entry or release resources when it fails.
    state
        .storage
        .cancel_queued(workload_id)
        .map_err(storage_error)?;
    {
        let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        guard.state = WorkloadState::Cancelled;
        guard.cancel_requested = true;
        guard.descriptor = None;
        guard.redactor = None;
    }
    state.queue.cancel(workload_id);
    let _ = state.storage.set_cancel_requested(workload_id, true);
    release_reservation(&state, workload_id);
    close_agent_sessions(&state, workload_id);
    state.broadcast_queue_changed();
    state.workload_state_changed(workload_id);
    state.note_workload_terminal(workload_id);
    Ok(WorkloadState::Cancelled)
}

/// Force cancellation skips the grace period and signals the entire owned group.
pub fn cancel_workload_with_force(
    state: Arc<DaemonState>,
    workload_id: &WorkloadId,
    force: bool,
) -> Result<WorkloadState, RpcError> {
    let Some(entry_arc) = state.workload_entry(workload_id) else {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "workload not found",
        ));
    };
    let state_now = entry_arc.lock().unwrap_or_else(|p| p.into_inner()).state;

    if state_now.is_terminal() {
        return Ok(state_now);
    }
    let mut state_now = state_now;
    // Publication holds the same gate until the persisted queued workload is
    // in the queue. Do not cancel the registry entry halfway through it.
    let queued_gate = if state_now == WorkloadState::Queued {
        Some(
            state
                .admission_gate
                .lock()
                .unwrap_or_else(|p| p.into_inner()),
        )
    } else {
        None
    };
    if queued_gate.is_some() {
        state_now = entry_arc.lock().unwrap_or_else(|p| p.into_inner()).state;
        if state_now.is_terminal() {
            return Ok(state_now);
        }
    }
    if state_now == WorkloadState::Queued {
        // 스토리지의 종료 기록이 먼저다. 스케줄러가 방금 STARTING으로
        // 올렸으면(INVALID_STATE) 이 취소는 활성 경로로 넘어간다 — 예전엔
        // 레지스트리만 CANCELLED가 되고 진행 중인 런치의 예약을 풀어
        // 스토리지 행이 STARTING에 남았다.
        match state
            .storage
            .mark_terminal(workload_id, WorkloadState::Cancelled, None, None)
        {
            Ok(()) => {
                state.queue.cancel(workload_id);
                let _ = state.storage.set_cancel_requested(workload_id, true);
                {
                    let mut guard = entry_arc.lock().unwrap_or_else(|p| p.into_inner());
                    guard.state = WorkloadState::Cancelled;
                    guard.cancel_requested = true;
                    guard.descriptor = None;
                    guard.redactor = None;
                }
                release_reservation(&state, workload_id);
                close_agent_sessions(&state, workload_id);
                state.broadcast_queue_changed();
                state.workload_state_changed(workload_id);
                state.note_workload_terminal(workload_id);
                return Ok(WorkloadState::Cancelled);
            }
            Err(term_storage::StorageError::InvalidState { .. }) => {
                state.queue.cancel(workload_id);
                tracing::debug!(
                    workload = %workload_id,
                    "cancel raced the scheduler admit; stopping the starting workload"
                );
                // 레지스트리가 아직 QUEUED를 보여도 스토리지는 STARTING 이상이다.
                let current = entry_arc.lock().unwrap_or_else(|p| p.into_inner()).state;
                if current.is_terminal() {
                    return Ok(current);
                }
                state_now = if current == WorkloadState::Queued {
                    WorkloadState::Starting
                } else {
                    current
                };
            }
            Err(e) => return Err(storage_error(e)),
        }
    }
    drop(queued_gate);

    // Active (STARTING/RUNNING/STOPPING/DRAINING).
    let _ = state.storage.set_cancel_requested(workload_id, true);
    let session_id = {
        let mut guard = entry_arc.lock().unwrap_or_else(|p| p.into_inner());
        guard.cancel_requested = true;
        guard.session_id.clone()
    };
    // STOPPING을 알리기 전에 실행 권한을 거둔다. 엔진 잠금과 워크로드 잠금은 겹치지 않는다.
    crate::automation::stop_session_writes(&session_id);
    if matches!(state_now, WorkloadState::Starting | WorkloadState::Running) {
        let _ = state
            .storage
            .transition_to(workload_id, WorkloadState::Stopping);
        set_entry_state(&state, workload_id, WorkloadState::Stopping);
        state.workload_state_changed(workload_id);
    }
    if force {
        let group = entry_arc
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .group
            .clone();
        if let Some(group) = group {
            state
                .platform
                .terminate_owned(&group, term_platform::StopPhase::Force)
                .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))?;
        }
    }
    request_stop(&state, workload_id);
    Ok(WorkloadState::Stopping)
}

/// Fire the stop sequence: graceful signal, actor cancel, grace window,
/// then force.
///
/// Force is not one-shot: a tree can sit in uninterruptible sleep for a while
/// (a wedged exit, a full disk blocking teardown I/O), surviving SIGKILL
/// until the kernel call returns. The ladder re-forces on a backoff and only
/// then lands the workload in a terminal state — a workload parked in
/// STOPPING forever keeps holding admission and UI slots.
const STOP_FORCE_RETRY_ATTEMPTS: u32 = 3;
const STOP_FORCE_RETRY_INTERVAL: Duration = Duration::from_secs(10);

/// 가드가 정지시킨 워크로드를 재개한다(정지 중이 아니면 아무것도 하지 않는다).
/// 블로킹: 정지 사다리의 스레드에서 부른다.
fn resume_if_guard_suspended(state: &Arc<DaemonState>, workload_id: &WorkloadId) {
    let ops = {
        let mut guard = state.guard.lock().unwrap_or_else(|p| p.into_inner());
        if guard.view(workload_id).0.is_suspended() {
            guard.manual(workload_id, false)
        } else {
            Vec::new()
        }
    };
    if ops.is_empty() {
        return;
    }
    for op in ops {
        let outcome = crate::guard::apply(state, &op);
        let mut guard = state.guard.lock().unwrap_or_else(|p| p.into_inner());
        guard.record(&op, &outcome, state.now_ms());
    }
    state.workload_state_changed(workload_id);
}

pub fn request_stop(state: &Arc<DaemonState>, workload_id: &WorkloadId) {
    let state = Arc::clone(state);
    let workload_id = workload_id.clone();
    std::thread::Builder::new()
        .name(format!("stop-{workload_id}"))
        .spawn(move || {
            let (group, actor) = match state.workload_entry(&workload_id) {
                Some(entry) => {
                    let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
                    (guard.group.clone(), guard.actor.clone())
                }
                None => return,
            };
            // 가드가 얼린(SIGSTOP) 워크로드는 SIGTERM을 처리하지 못한다 —
            // 유예 단계 전에 먼저 깨워서 상태를 저장하고 끝날 기회를 준다.
            resume_if_guard_suspended(&state, &workload_id);
            if let Some(group) = &group {
                // Windows R1: Grace is a documented no-op (02-runner §7).
                let _ = state
                    .platform
                    .terminate_owned(group, term_platform::StopPhase::Grace);
            }
            if let Some(actor) = &actor {
                actor.cancel();
            }
            let deadline = Instant::now() + state.config.stop_grace();
            while Instant::now() < deadline {
                if workload_is_terminal(&state, &workload_id) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            if let Some(group) = &group {
                let _ = state
                    .platform
                    .terminate_owned(group, term_platform::StopPhase::Force);
            }
            if let Some(actor) = &actor {
                actor.cancel();
            }
            // Final wait: the actor drain is bounded (2 s timeout).
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                if workload_is_terminal(&state, &workload_id) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            for attempt in 1..=STOP_FORCE_RETRY_ATTEMPTS {
                std::thread::sleep(STOP_FORCE_RETRY_INTERVAL);
                if workload_is_terminal(&state, &workload_id) {
                    return;
                }
                if let Some(group) = &group {
                    let _ = state
                        .platform
                        .terminate_owned(group, term_platform::StopPhase::Force);
                }
                tracing::warn!(
                    workload = %workload_id,
                    attempt,
                    "workload still not terminal after force stop"
                );
            }
            if workload_is_terminal(&state, &workload_id) {
                return;
            }
            // Bounded give-up: finalize as CANCELLED with stranded members.
            // Surviving processes are orphaned to the OS — nothing running as
            // this daemon can kill them — but the workload itself stops
            // occupying a stop/admission slot forever.
            let (session_id, reserved, mode) = match state.workload_entry(&workload_id) {
                Some(entry) => {
                    let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
                    (guard.session_id.clone(), guard.reserved, guard.mode)
                }
                None => return,
            };
            if mode == LaunchMode::Shell && reserved {
                // The reserved-session watcher owns release. A timeout is
                // not evidence that its observed descendants have exited.
                tracing::warn!(workload = %workload_id, "reserved shell still has unconfirmed descendants; retaining reservation");
                return;
            }
            tracing::warn!(
                workload = %workload_id,
                "workload did not reach terminal after force stop; finalizing with stranded members"
            );
            finish_workload(
                &state,
                &workload_id,
                &session_id,
                true,
                None,
                true,
                reserved,
                None,
                None,
            );
        })
        .expect("spawn stop task");
}

fn workload_is_terminal(state: &Arc<DaemonState>, workload_id: &WorkloadId) -> bool {
    state.workload_entry(workload_id).is_some_and(|e| {
        e.lock()
            .unwrap_or_else(|p| p.into_inner())
            .state
            .is_terminal()
    })
}

/// Stop every active workload (daemon shutdown with stop_workloads).
pub fn stop_all_workloads(state: &Arc<DaemonState>) {
    let ids: Vec<WorkloadId> = state
        .workloads
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .values()
        .filter_map(|e| {
            let guard = e.lock().unwrap_or_else(|p| p.into_inner());
            (!guard.state.is_terminal()).then_some(guard.workload_id.clone())
        })
        .collect();
    for id in ids {
        let _ = cancel_workload(Arc::clone(state), &id);
    }
    // Bound the wait so shutdown never hangs on a stubborn group.
    let deadline = Instant::now() + state.config.stop_grace() + Duration::from_secs(2);
    while Instant::now() < deadline {
        let active = state
            .workloads
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .any(|e| {
                !e.lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .state
                    .is_terminal()
            });
        if !active {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

// ---------------------------------------------------------------------------
// Scheduler entry point

/// Start one QUEUED workload the scheduler admitted (the reservation is
/// already held by the ledger). Runs the post-admission pipeline on the
/// caller's blocking thread.
pub fn start_admitted(state: Arc<DaemonState>, workload_id: WorkloadId) {
    {
        let Some(entry) = state.workload_entry(&workload_id) else {
            release_reservation(&state, &workload_id);
            return;
        };
        let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        if guard.state != WorkloadState::Queued || guard.descriptor.is_none() {
            drop(guard);
            release_reservation(&state, &workload_id);
            return;
        }
        guard.reserved = true;
    }
    state.queue.cancel(&workload_id);
    state.broadcast_queue_changed();
    match start_managed_admitted(&state, &workload_id) {
        Ok(new_state) => {
            tracing::info!(workload = %workload_id, ?new_state, "queued workload started")
        }
        Err(e) => {
            tracing::warn!(workload = %workload_id, error = %e, "queued workload failed to start")
        }
    }
}

// ---------------------------------------------------------------------------
// Error mapping

pub fn storage_error(e: term_storage::StorageError) -> RpcError {
    use term_storage::StorageError as S;
    match e {
        S::RequestConflict { .. } => RpcError::new(ErrorCode::RequestConflict, e.to_string()),
        S::InvalidState { .. } => RpcError::new(ErrorCode::InvalidState, e.to_string()),
        S::InvalidArgument(_) => RpcError::new(ErrorCode::InvalidArgument, e.to_string()),
        S::WorkloadNotFound { .. } | S::SessionNotFound { .. } => {
            RpcError::new(ErrorCode::InvalidArgument, e.to_string())
        }
        other => RpcError::new(ErrorCode::DaemonUnavailable, other.to_string()),
    }
}

pub fn core_error(e: CoreError) -> RpcError {
    RpcError::new(e.rpc_code(), e.to_string())
}

#[cfg(test)]
mod placement_cpu_tests {
    use super::*;
    use term_contracts::metrics::{Metric, PressureLevel};

    /// A launch holds one seat from the limit check until it ends, also while
    /// it is already registered and its terminal is still starting.
    #[test]
    fn a_starting_launch_holds_exactly_one_seat() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let request: LaunchRequest = serde_json::from_value(serde_json::json!({
            "request_id": RequestId::generate(), "profile_id": "test", "cwd": "/tmp", "program": "/bin/sh",
            "argv": [], "env_overrides": {}, "mode": "shell", "executor": {"kind":"local"},
            "cols": 80, "rows": 24, "priority": 1, "policy": {
                "reservation_bytes": "1048576", "cpu_slots": 1, "enforcement": "observe",
                "memory_max_bytes": null, "cpu_max_cores": null, "pids_max": null,
            },
        })).unwrap();

        let mut starting = Vec::new();
        for seat in 1..=state.config.session_limit() {
            let slot = state
                .reserve_launch_slot()
                .unwrap_or_else(|| panic!("seat {seat} is free"));
            let entry = register_workload(
                &state,
                &request,
                request.policy.clone(),
                slot.workload_id.clone(),
                SessionId::generate(),
                None,
                None,
            );
            starting.push((slot, entry));
        }
        assert!(state.reserve_launch_slot().is_none(), "every seat is taken");

        starting[0].1.lock().unwrap().state = WorkloadState::Failed;
        let unregistered = state
            .reserve_launch_slot()
            .expect("a launch that ended leaves its seat");
        assert!(
            state.reserve_launch_slot().is_none(),
            "a launch that is not registered yet holds its seat too"
        );
        drop(unregistered);
        assert!(
            state.reserve_launch_slot().is_some(),
            "a launch that failed before it was registered returns its seat"
        );
    }

    #[test]
    fn launch_failure_storage_outage_does_not_invent_terminal_state() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let policy = LaunchPolicy {
            reservation_bytes: term_contracts::ids::U64String::new(1 << 20).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        };
        let request: LaunchRequest = serde_json::from_value(serde_json::json!({
            "request_id": RequestId::generate(), "profile_id": "test", "cwd": "/tmp", "program": "/bin/sh",
            "argv": [], "env_overrides": {}, "mode": "managed", "executor": {"kind":"local"},
            "cols": 80, "rows": 24, "priority": 1, "policy": policy,
        })).unwrap();
        let id = WorkloadId::generate();
        let session = SessionId::generate();
        record_intent(
            &state, &request, &policy, &id, &session, false, false, false, None,
        )
        .unwrap();
        let entry = register_workload(&state, &request, policy, id.clone(), session, None, None);
        state.storage.mark_starting(&id).unwrap();
        entry.lock().unwrap().state = WorkloadState::Starting;
        state.ledger.reserve(id.clone(), 1024, 1).unwrap();
        let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
        db.execute_batch("CREATE TRIGGER reject_launch_failure BEFORE UPDATE OF state ON workloads WHEN NEW.state = 'FAILED' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;").unwrap();

        fail_workload(
            &state,
            &id,
            ErrorCode::SpawnFailed,
            "injected launch failure",
        );
        assert!(!state.ledger.is_active(&id));
        assert_eq!(
            state.storage.workload_record(&id).unwrap().unwrap().state,
            WorkloadState::Starting
        );
        assert_eq!(entry.lock().unwrap().state, WorkloadState::Starting);
        assert!(!state.finished_workloads.lock().unwrap().contains(&id));
        db.execute_batch("DROP TRIGGER reject_launch_failure;")
            .unwrap();
        fail_workload(
            &state,
            &id,
            ErrorCode::SpawnFailed,
            "retry after storage recovery",
        );
        assert_eq!(
            state.storage.workload_record(&id).unwrap().unwrap().state,
            WorkloadState::Failed
        );
        assert_eq!(entry.lock().unwrap().state, WorkloadState::Failed);
        assert!(state.finished_workloads.lock().unwrap().contains(&id));
    }

    #[test]
    fn admitted_queued_workload_starting_write_failure_is_not_stranded() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let policy = LaunchPolicy {
            reservation_bytes: term_contracts::ids::U64String::new(1 << 20).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        };
        let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
        for (reject_recovery, cancel_before_retry) in [(false, false), (true, false), (true, true)]
        {
            let request: LaunchRequest = serde_json::from_value(serde_json::json!({
                "request_id": RequestId::generate(), "profile_id": "test", "cwd": "/tmp", "program": "/bin/sh",
                "argv": [], "env_overrides": {}, "mode": "managed", "executor": {"kind":"local"},
                "cols": 80, "rows": 24, "priority": 1, "policy": policy,
            })).unwrap();
            let id = WorkloadId::generate();
            let session = SessionId::generate();
            record_intent(
                &state, &request, &policy, &id, &session, false, false, false, None,
            )
            .unwrap();
            let descriptor = WorkloadDescriptor {
                workload_id: id.clone(),
                session_id: session.clone(),
                cwd: request.cwd.clone(),
                program: request.program.clone(),
                argv: vec![],
                env_overrides: BTreeMap::new(),
                cols: 80,
                rows: 24,
                policy: policy.clone(),
            };
            let entry = register_workload(
                &state,
                &request,
                policy.clone(),
                id.clone(),
                session,
                Some(descriptor),
                None,
            );
            state
                .queue
                .enqueue(id.clone(), request.request_id.clone(), Priority(1))
                .unwrap();
            state.ledger.reserve(id.clone(), 1024, 1).unwrap();
            assert_eq!(
                state
                    .queue
                    .pick_next(|_| QueueReason::Admit)
                    .picked
                    .unwrap()
                    .workload_id,
                id
            );
            let sql = if reject_recovery {
                "CREATE TRIGGER reject_starting_test BEFORE UPDATE OF state ON workloads WHEN NEW.state IN ('STARTING', 'INTERRUPTED') BEGIN SELECT RAISE(ABORT, 'injected state failure'); END;"
            } else {
                "CREATE TRIGGER reject_starting_test BEFORE UPDATE OF state ON workloads WHEN NEW.state = 'STARTING' BEGIN SELECT RAISE(ABORT, 'injected starting failure'); END;"
            };
            db.execute_batch(sql).unwrap();
            start_admitted(Arc::clone(&state), id.clone());
            let expected = if reject_recovery {
                WorkloadState::Queued
            } else {
                WorkloadState::Interrupted
            };
            assert_eq!(
                state.storage.workload_record(&id).unwrap().unwrap().state,
                expected
            );
            assert_eq!(entry.lock().unwrap().state, expected);
            assert!(!state.ledger.is_active(&id));
            assert!(!state
                .queue
                .snapshot()
                .iter()
                .any(|item| item.workload_id == id));
            if !reject_recovery {
                assert!(entry.lock().unwrap().descriptor.is_none());
            }
            if reject_recovery {
                {
                    let mut guard = entry.lock().unwrap();
                    assert!(guard.starting_recovery_at.is_some());
                    guard.starting_recovery_at = Some(Instant::now());
                }
                crate::scheduler::tick(&state);
                assert_eq!(
                    state.storage.workload_record(&id).unwrap().unwrap().state,
                    WorkloadState::Queued
                );
                assert!(!state.ledger.is_active(&id));
            }
            db.execute_batch("DROP TRIGGER reject_starting_test;")
                .unwrap();
            if reject_recovery {
                if cancel_before_retry {
                    assert_eq!(
                        cancel_queued_workload(Arc::clone(&state), &id).unwrap(),
                        WorkloadState::Cancelled
                    );
                }
                {
                    let mut guard = entry.lock().unwrap();
                    assert!(guard.starting_recovery_at.is_some());
                    guard.starting_recovery_at = Some(Instant::now());
                }
                crate::scheduler::tick(&state);
                let recovered = if cancel_before_retry {
                    WorkloadState::Cancelled
                } else {
                    WorkloadState::Interrupted
                };
                assert_eq!(
                    state.storage.workload_record(&id).unwrap().unwrap().state,
                    recovered
                );
                assert_eq!(entry.lock().unwrap().state, recovered);
                assert!(!state.ledger.is_active(&id));
                assert!(!state
                    .queue
                    .snapshot()
                    .iter()
                    .any(|item| item.workload_id == id));
            }
        }
    }

    #[test]
    fn cancelled_before_starting_publish_keeps_stopping_when_recovery_write_fails() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let policy = LaunchPolicy {
            reservation_bytes: term_contracts::ids::U64String::new(1 << 20).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        };
        let request: LaunchRequest = serde_json::from_value(serde_json::json!({
            "request_id": RequestId::generate(), "profile_id": "test", "cwd": "/tmp", "program": "/bin/sh",
            "argv": [], "env_overrides": {}, "mode": "managed", "executor": {"kind":"local"},
            "cols": 80, "rows": 24, "priority": 1, "policy": policy,
        })).unwrap();
        let id = WorkloadId::generate();
        let session = SessionId::generate();
        record_intent(
            &state, &request, &policy, &id, &session, false, false, false, None,
        )
        .unwrap();
        let entry = register_workload(&state, &request, policy, id.clone(), session, None, None);
        state.ledger.reserve(id.clone(), 1024, 1).unwrap();
        let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
        db.execute_batch("CREATE TRIGGER reject_cancel_recovery BEFORE UPDATE OF state ON workloads WHEN NEW.state = 'INTERRUPTED' BEGIN SELECT RAISE(ABORT, 'injected recovery failure'); END;").unwrap();
        let error = start_managed_admitted_with_hooks(
            &state,
            &id,
            || {
                assert_eq!(
                    state.storage.workload_record(&id).unwrap().unwrap().state,
                    WorkloadState::Starting
                );
                assert_eq!(entry.lock().unwrap().state, WorkloadState::Queued);
                assert_eq!(
                    cancel_workload(Arc::clone(&state), &id).unwrap(),
                    WorkloadState::Stopping
                );
                assert_eq!(entry.lock().unwrap().state, WorkloadState::Stopping);
            },
            || {},
        )
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidArgument);
        let stored = state.storage.workload_record(&id).unwrap().unwrap();
        assert_eq!(stored.state, WorkloadState::Stopping);
        assert!(stored.cancel_requested);
        assert_eq!(entry.lock().unwrap().state, WorkloadState::Stopping);
        assert!(!state.ledger.is_active(&id));
        db.execute_batch("DROP TRIGGER reject_cancel_recovery;")
            .unwrap();
        fail_unstarted_managed(&state, &id, "retry after storage recovery");
        assert_eq!(
            state.storage.workload_record(&id).unwrap().unwrap().state,
            WorkloadState::Interrupted
        );
        assert_eq!(entry.lock().unwrap().state, WorkloadState::Interrupted);
    }

    #[test]
    fn missing_descriptor_cancelled_after_starting_recovers_without_reservation() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let policy = LaunchPolicy {
            reservation_bytes: term_contracts::ids::U64String::new(1 << 20).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        };
        let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
        for fail_interrupted_write in [false, true] {
            let request: LaunchRequest = serde_json::from_value(serde_json::json!({
                "request_id": RequestId::generate(), "profile_id": "test", "cwd": "/tmp", "program": "/bin/sh",
                "argv": [], "env_overrides": {}, "mode": "managed", "executor": {"kind":"local"},
                "cols": 80, "rows": 24, "priority": 1, "policy": policy,
            })).unwrap();
            let id = WorkloadId::generate();
            let session = SessionId::generate();
            record_intent(
                &state, &request, &policy, &id, &session, false, false, false, None,
            )
            .unwrap();
            let entry = register_workload(
                &state,
                &request,
                policy.clone(),
                id.clone(),
                session,
                None,
                None,
            );
            state.ledger.reserve(id.clone(), 1024, 1).unwrap();
            if fail_interrupted_write {
                db.execute_batch("CREATE TRIGGER reject_unstarted_interrupted BEFORE UPDATE OF state ON workloads WHEN NEW.state = 'INTERRUPTED' BEGIN SELECT RAISE(ABORT, 'injected interruption failure'); END;").unwrap();
            }
            let error = start_managed_admitted_after_starting(&state, &id, || {
                assert_eq!(
                    state.storage.workload_record(&id).unwrap().unwrap().state,
                    WorkloadState::Starting
                );
                assert_eq!(
                    cancel_workload(Arc::clone(&state), &id).unwrap(),
                    WorkloadState::Stopping
                );
                assert_eq!(
                    state.storage.workload_record(&id).unwrap().unwrap().state,
                    WorkloadState::Stopping
                );
            })
            .unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidArgument);
            let expected = if fail_interrupted_write {
                WorkloadState::Stopping
            } else {
                WorkloadState::Interrupted
            };
            let stored = state.storage.workload_record(&id).unwrap().unwrap();
            assert_eq!(stored.state, expected);
            assert!(stored.cancel_requested);
            assert_eq!(entry.lock().unwrap().state, expected);
            assert!(!state.ledger.is_active(&id));
            if fail_interrupted_write {
                db.execute_batch("DROP TRIGGER reject_unstarted_interrupted;")
                    .unwrap();
                fail_unstarted_managed(&state, &id, "retry after storage recovery");
                assert_eq!(
                    state.storage.workload_record(&id).unwrap().unwrap().state,
                    WorkloadState::Interrupted
                );
                assert_eq!(entry.lock().unwrap().state, WorkloadState::Interrupted);
            }
            fail_unstarted_managed(&state, &id, "duplicate cleanup");
            assert_eq!(
                state.storage.workload_record(&id).unwrap().unwrap().state,
                WorkloadState::Interrupted
            );
            assert_eq!(entry.lock().unwrap().state, WorkloadState::Interrupted);
        }
    }

    #[test]
    fn managed_start_missing_entry_or_descriptor_releases_reservation_and_records_failure() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let policy = LaunchPolicy {
            reservation_bytes: term_contracts::ids::U64String::new(1 << 20).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        };
        let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
        for (missing_entry, fail_terminal_write) in
            [(true, false), (false, false), (true, true), (false, true)]
        {
            let request: LaunchRequest = serde_json::from_value(serde_json::json!({
                "request_id": RequestId::generate(), "profile_id": "test", "cwd": "/tmp", "program": "/bin/sh",
                "argv": [], "env_overrides": {}, "mode": "managed", "executor": {"kind":"local"},
                "cols": 80, "rows": 24, "priority": 1, "policy": policy,
            })).unwrap();
            let id = WorkloadId::generate();
            let session = SessionId::generate();
            record_intent(
                &state, &request, &policy, &id, &session, false, false, false, None,
            )
            .unwrap();
            let entry = if missing_entry {
                None
            } else {
                Some(register_workload(
                    &state,
                    &request,
                    policy.clone(),
                    id.clone(),
                    session,
                    None,
                    None,
                ))
            };
            state.ledger.reserve(id.clone(), 1024, 1).unwrap();
            if fail_terminal_write {
                db.execute_batch("CREATE TRIGGER reject_missing_descriptor_failure BEFORE UPDATE OF state ON workloads WHEN NEW.state = 'FAILED' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;").unwrap();
            }
            assert_eq!(
                start_managed_admitted(&state, &id).unwrap_err().code,
                ErrorCode::InvalidArgument
            );
            assert!(
                !state.ledger.is_active(&id),
                "missing_entry={missing_entry}, failed_write={fail_terminal_write}"
            );
            let expected = if fail_terminal_write {
                WorkloadState::Starting
            } else {
                WorkloadState::Failed
            };
            let stored = state.storage.workload_record(&id).unwrap().unwrap();
            assert_eq!(stored.state, expected);
            if let Some(entry) = entry {
                assert_eq!(entry.lock().unwrap().state, expected);
            }
            if fail_terminal_write {
                db.execute_batch("DROP TRIGGER reject_missing_descriptor_failure;")
                    .unwrap();
            }
        }
    }

    #[test]
    fn combined_reservation_rechecks_sample_age_after_pressure_lock_wait() {
        use std::sync::{atomic::AtomicU64, mpsc};
        use term_contracts::metrics::DiskSample;
        use term_contracts::U64String;

        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let mut sample = state.host.lock().unwrap().0.clone().unwrap();
        sample.physical_total_bytes = Metric::measured("test", U64String::new(16 << 30).unwrap());
        sample.physical_available_bytes =
            Metric::measured("test", U64String::new(12 << 30).unwrap());
        sample.cpu_cores_used = Metric::measured("test", 0.0);
        sample.logical_cpu_count = 8;
        sample.cpu_pressure = PressureLevel::Normal;
        sample.disk_sample_age_ms = Some(0);
        sample.disks = vec![DiskSample {
            mount: "/".into(),
            capacity_bytes: Metric::measured("test", U64String::new(20 << 30).unwrap()),
            free_bytes: Metric::measured("test", U64String::new(10 << 30).unwrap()),
        }];
        let at = state.now_ms();
        *state.host.lock().unwrap() = (Some(sample), at);
        let initial = term_core::AdmissionHost {
            total_bytes: 16 << 30,
            available_bytes: Some(12 << 30),
            sample_age_ms: 0,
            reconciliation_required: false,
            pressure: PressureLevel::Normal,
        };
        let request = AdmissionRequest {
            reservation_bytes: 1 << 20,
            cpu_slots: 1,
        };
        let id = WorkloadId::generate();
        let pressure = state.pressure_level.lock().unwrap();
        let now = Arc::new(AtomicU64::new(at));
        let worker_now = Arc::clone(&now);
        let worker_state = Arc::clone(&state);
        let worker_id = id.clone();
        let (started_tx, started_rx) = mpsc::channel();
        let (clock_tx, clock_rx) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            reserve_combined_from_snapshot(
                &worker_state,
                &initial,
                &worker_id,
                request,
                1 << 30,
                Some(|| Some(vec!["mock-gpu".to_string()])),
                || {
                    fresh_combined_placement_with_clock(&worker_state, 1, || {
                        clock_tx.send(()).unwrap();
                        worker_now.load(AtomicOrdering::SeqCst)
                    })
                },
            )
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let called_while_blocked = clock_rx.recv_timeout(Duration::from_millis(100)).is_ok();
        now.store(
            at + state.ledger.config().telemetry_stale_ms + 1,
            AtomicOrdering::SeqCst,
        );
        drop(pressure);
        let result = worker.join().unwrap();
        assert!(
            !called_while_blocked,
            "sample age must be measured after waiting for pressure"
        );
        assert!(matches!(
            result,
            Err(term_core::reservation::DiskPlacementError::Admission(
                CoreError::AdmissionDenied {
                    reason: QueueReason::WaitTelemetry
                }
            ))
        ));
        assert!(!state.ledger.is_active(&id));
        assert_eq!(state.ledger.active_count(), 0);
    }

    #[test]
    fn combined_reservation_never_mixes_memory_and_disk_from_different_samples() {
        use term_contracts::metrics::DiskSample;
        use term_contracts::U64String;
        use term_core::reservation::DiskPlacementError;

        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let mut healthy = state.host.lock().unwrap().0.clone().unwrap();
        healthy.physical_total_bytes = Metric::measured("test", U64String::new(16 << 30).unwrap());
        healthy.physical_available_bytes =
            Metric::measured("test", U64String::new(12 << 30).unwrap());
        healthy.cpu_cores_used = Metric::measured("test", 0.0);
        healthy.logical_cpu_count = 8;
        healthy.cpu_pressure = PressureLevel::Normal;
        healthy.disk_sample_age_ms = Some(0);
        healthy.disks = vec![DiskSample {
            mount: "/".into(),
            capacity_bytes: Metric::measured("test", U64String::new(20 << 30).unwrap()),
            free_bytes: Metric::measured("test", U64String::new(10 << 30).unwrap()),
        }];
        *state.pressure_level.lock().unwrap() = PressureLevel::Normal;
        let initial = term_core::AdmissionHost {
            total_bytes: 16 << 30,
            available_bytes: Some(12 << 30),
            sample_age_ms: 0,
            reconciliation_required: false,
            pressure: PressureLevel::Normal,
        };
        let request = AdmissionRequest {
            reservation_bytes: 1 << 20,
            cpu_slots: 1,
        };
        let id = WorkloadId::generate();
        let gpu = || Some(vec!["mock-gpu".to_string()]);
        let mut disk_bad = healthy.clone();
        disk_bad.disks[0].free_bytes = Metric::measured("test", U64String::new(1 << 30).unwrap());
        let mut memory_bad = healthy.clone();
        memory_bad.physical_available_bytes = Metric::unavailable("test", "lost");
        for (first, second, expected) in [
            (
                disk_bad.clone(),
                memory_bad.clone(),
                DiskPlacementError::DiskUnavailable,
            ),
            (
                memory_bad.clone(),
                disk_bad.clone(),
                DiskPlacementError::Admission(CoreError::AdmissionDenied {
                    reason: QueueReason::WaitTelemetry,
                }),
            ),
        ] {
            *state.host.lock().unwrap() = (Some(first), state.now_ms());
            let result = reserve_combined_from_snapshot(
                &state,
                &initial,
                &id,
                request,
                1 << 30,
                Some(gpu),
                || {
                    let observed = fresh_combined_placement(&state, 1);
                    // Replace the source after capture, before the ledger consumes
                    // its disk callback: each individual sample is unsuitable.
                    *state.host.lock().unwrap() = (Some(second), state.now_ms());
                    observed
                },
            );
            assert_eq!(result, Err(expected));
            assert!(!state.ledger.is_active(&id));
            assert_eq!(state.ledger.gpu_availability(gpu).unwrap().available, 1);
        }
        *state.host.lock().unwrap() = (Some(healthy), state.now_ms());
        let accepted = reserve_combined_from_snapshot(
            &state,
            &initial,
            &id,
            request,
            1 << 30,
            Some(gpu),
            || fresh_combined_placement(&state, 1),
        )
        .unwrap();
        assert_eq!(accepted.gpu_device.as_deref(), Some("mock-gpu"));
        assert_eq!(accepted.disk.bytes, 1 << 30);
        assert!(state.ledger.release(&id));
    }

    #[cfg(unix)]
    #[test]
    fn gpu_change_after_reservation_stops_before_pty_and_releases_all_resources() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use term_contracts::metrics::DiskSample;
        use term_contracts::U64String;

        struct ChangingGpu {
            calls: AtomicUsize,
            change_binding: bool,
        }
        impl crate::state::GpuInventory for ChangingGpu {
            fn devices(&self) -> Option<Vec<String>> {
                let count = self.calls.fetch_add(1, Ordering::SeqCst);
                if count > 0 && !self.change_binding {
                    None
                } else {
                    Some(vec!["mock-gpu".into()])
                }
            }
            fn cuda_visible_device(&self, _: &str) -> Option<String> {
                Some(
                    if self.change_binding && self.calls.load(Ordering::SeqCst) > 1 {
                        "1"
                    } else {
                        "0"
                    }
                    .into(),
                )
            }
        }
        struct StableGpu;
        impl crate::state::GpuInventory for StableGpu {
            fn devices(&self) -> Option<Vec<String>> {
                Some(vec!["mock-gpu".into()])
            }
            fn cuda_visible_device(&self, _: &str) -> Option<String> {
                Some("0".into())
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let mut sample = state.host.lock().unwrap().0.clone().unwrap();
        sample.physical_total_bytes = Metric::measured("test", U64String::new(16 << 30).unwrap());
        sample.physical_available_bytes =
            Metric::measured("test", U64String::new(12 << 30).unwrap());
        sample.cpu_cores_used = Metric::measured("test", 0.0);
        sample.logical_cpu_count = 8;
        sample.cpu_pressure = PressureLevel::Normal;
        sample.disk_sample_age_ms = Some(0);
        sample.disks = vec![DiskSample {
            mount: "/".into(),
            capacity_bytes: Metric::measured("test", U64String::new(20 << 30).unwrap()),
            free_bytes: Metric::measured("test", U64String::new(10 << 30).unwrap()),
        }];
        *state.host.lock().unwrap() = (Some(sample), state.now_ms());
        *state.pressure_level.lock().unwrap() = PressureLevel::Normal;
        for disk in [None, Some(1 << 30)] {
            for change_binding in [false, true] {
                let provider = Arc::new(ChangingGpu {
                    calls: AtomicUsize::new(0),
                    change_binding,
                });
                *state.gpu_inventory.lock().unwrap() = Some(provider.clone());
                let existing_sessions = state.storage.sessions().unwrap().len();
                let request: LaunchRequest = serde_json::from_value(serde_json::json!({
                    "request_id": RequestId::generate(), "profile_id": "test", "cwd": "/tmp", "program": "/no-such-shell-for-gpu-test",
                    "argv": [], "env_overrides": {}, "mode": "shell", "executor": {"kind":"local"},
                    "cols": 80, "rows": 24, "priority": 1, "policy": { "reservation_bytes": "1048576", "cpu_slots": 1,
                        "enforcement": "observe", "memory_max_bytes": null, "cpu_max_cores": null, "pids_max": null },
                })).unwrap();
                let error = launch_shell(
                    &state,
                    &request,
                    std::path::PathBuf::from("/tmp"),
                    None,
                    true,
                    false,
                    true,
                    disk,
                )
                .unwrap_err();
                assert_eq!(
                    error.code,
                    ErrorCode::CapabilityUnavailable,
                    "disk={disk:?}, binding={change_binding}"
                );
                assert_eq!(
                    error.details.unwrap()["reason_code"],
                    "PLACEMENT_GPU_INVENTORY_UNAVAILABLE"
                );
                assert_eq!(provider.calls.load(Ordering::SeqCst), 2);
                assert_eq!(state.ledger.active_count(), 0);
                assert_eq!(state.storage.sessions().unwrap().len(), existing_sessions);
            }
            *state.gpu_inventory.lock().unwrap() = Some(Arc::new(StableGpu));
            let request: LaunchRequest = serde_json::from_value(serde_json::json!({
                "request_id": RequestId::generate(), "profile_id": "test", "cwd": "/tmp", "program": "/no-such-shell-for-gpu-test",
                "argv": [], "env_overrides": {}, "mode": "shell", "executor": {"kind":"local"},
                "cols": 80, "rows": 24, "priority": 1, "policy": { "reservation_bytes": "1048576", "cpu_slots": 1,
                    "enforcement": "observe", "memory_max_bytes": null, "cpu_max_cores": null, "pids_max": null },
            })).unwrap();
            // A stable inventory is allowed past validation and reaches the
            // deliberately missing executable without keeping the reservation.
            let error = launch_shell(
                &state,
                &request,
                std::path::PathBuf::from("/tmp"),
                None,
                true,
                false,
                true,
                disk,
            )
            .unwrap_err();
            assert_eq!(error.code, ErrorCode::SpawnFailed);
            assert_eq!(state.ledger.active_count(), 0);
        }
    }

    #[test]
    fn direct_managed_admission_waits_for_trustworthy_total_memory() {
        use term_contracts::metrics::MetricQuality;
        use term_contracts::U64String;
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let mut sample = state.host.lock().unwrap().0.clone().unwrap();
        sample.physical_total_bytes = Metric::measured("test", U64String::new(16 << 30).unwrap());
        sample.physical_total_bytes.quality = MetricQuality::Unavailable;
        sample.physical_available_bytes =
            Metric::measured("test", U64String::new(12 << 30).unwrap());
        *state.host.lock().unwrap() = (Some(sample), state.now_ms());
        *state.pressure_level.lock().unwrap() = PressureLevel::Normal;
        let id = WorkloadId::generate();
        let request = AdmissionRequest {
            reservation_bytes: 1 << 20,
            cpu_slots: 1,
        };
        assert!(matches!(
            admit_direct_managed(&state, &id, request),
            Err(CoreError::AdmissionDenied {
                reason: QueueReason::WaitTelemetry
            })
        ));
        assert!(!state.ledger.is_active(&id));
        state
            .host
            .lock()
            .unwrap()
            .0
            .as_mut()
            .unwrap()
            .physical_total_bytes
            .quality = MetricQuality::Estimated;
        assert!(admit_direct_managed(&state, &id, request).is_ok());
        assert!(state.ledger.release(&id));
    }

    #[test]
    fn direct_managed_admission_rechecks_telemetry_after_ledger_wait() {
        use std::sync::mpsc;
        use term_contracts::U64String;

        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let mut sample = state.host.lock().unwrap().0.clone().unwrap();
        sample.physical_total_bytes = Metric::measured("test", U64String::new(16 << 30).unwrap());
        sample.physical_available_bytes =
            Metric::measured("test", U64String::new(12 << 30).unwrap());
        *state.host.lock().unwrap() = (Some(sample), state.now_ms());
        *state.pressure_level.lock().unwrap() = PressureLevel::Normal;
        let admission = AdmissionRequest {
            reservation_bytes: 1 << 20,
            cpu_slots: 1,
        };
        let (locked_tx, locked_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let blocker_state = Arc::clone(&state);
        let blocker = std::thread::spawn(move || {
            blocker_state.ledger.try_admit_and_reserve_revalidated(
                WorkloadId::generate(),
                AdmissionRequest {
                    reservation_bytes: 0,
                    cpu_slots: 0,
                },
                || {
                    locked_tx.send(()).unwrap();
                    release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                    None
                },
            )
        });
        locked_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let id = WorkloadId::generate();
        let worker_id = id.clone();
        let worker_state = Arc::clone(&state);
        let worker =
            std::thread::spawn(move || admit_direct_managed(&worker_state, &worker_id, admission));
        *state.pressure_level.lock().unwrap() = PressureLevel::Critical;
        release_tx.send(()).unwrap();
        blocker.join().unwrap().unwrap_err();
        assert!(matches!(
            worker.join().unwrap(),
            Err(CoreError::AdmissionDenied {
                reason: QueueReason::WaitHostPressure
            })
        ));
        assert!(!state.ledger.is_active(&id));

        let request: LaunchRequest = serde_json::from_value(serde_json::json!({
            "request_id": RequestId::generate(), "profile_id": "test", "cwd": "/tmp", "program": "/bin/sh",
            "argv": [], "env_overrides": {}, "mode": "managed", "executor": {"kind":"local"},
            "cols": 80, "rows": 24, "priority": 1, "policy": { "reservation_bytes": "1048576", "cpu_slots": 1,
                "enforcement": "observe", "memory_max_bytes": null, "cpu_max_cores": null, "pids_max": null },
        })).unwrap();
        let queued =
            launch_managed(&state, &request, std::path::PathBuf::from("/tmp"), None).unwrap();
        assert_eq!(queued.state, WorkloadState::Queued);
        assert!(state
            .queue
            .snapshot()
            .iter()
            .any(|entry| entry.workload_id == queued.workload_id));
        assert!(!state.ledger.is_active(&queued.workload_id));
        assert!(matches!(
            admit_direct_managed(&state, &id, admission),
            Err(CoreError::AdmissionDenied {
                reason: QueueReason::WaitConcurrency
            })
        ));
        assert!(!state.ledger.is_active(&id));
        cancel_queued_workload(Arc::clone(&state), &queued.workload_id).unwrap();
        *state.pressure_level.lock().unwrap() = PressureLevel::Normal;
        {
            let mut host = state.host.lock().unwrap();
            host.0.as_mut().unwrap().physical_available_bytes =
                Metric::measured("test", U64String::new(1 << 30).unwrap());
            host.1 = state.now_ms();
        }
        assert!(matches!(
            admit_direct_managed(&state, &id, admission),
            Err(CoreError::AdmissionDenied {
                reason: QueueReason::WaitMemoryHeadroom
            })
        ));
        assert!(!state.ledger.is_active(&id));
        {
            let mut host = state.host.lock().unwrap();
            host.0.as_mut().unwrap().physical_available_bytes =
                Metric::measured("test", U64String::new(12 << 30).unwrap());
            host.1 = state.now_ms();
        }
        state
            .reconciliation_required
            .store(true, std::sync::atomic::Ordering::Release);
        assert!(matches!(
            admit_direct_managed(&state, &id, admission),
            Err(CoreError::AdmissionDenied {
                reason: QueueReason::WaitTelemetry
            })
        ));
        assert!(!state.ledger.is_active(&id));
        state
            .reconciliation_required
            .store(false, std::sync::atomic::Ordering::Release);
        assert!(admit_direct_managed(&state, &id, admission).is_ok());
        assert!(state.ledger.release(&id));
    }

    #[test]
    fn queued_cancel_storage_failure_preserves_queue_and_reservation_for_retry() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let policy = LaunchPolicy {
            reservation_bytes: term_contracts::ids::U64String::new(1 << 20).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        };
        let request: LaunchRequest = serde_json::from_value(serde_json::json!({
            "request_id": RequestId::generate(), "profile_id": "test", "cwd": "/tmp", "program": "/bin/sh",
            "argv": [], "env_overrides": {}, "mode": "managed", "executor": {"kind":"local"},
            "cols": 80, "rows": 24, "priority": 1, "policy": policy,
        })).unwrap();
        let id = WorkloadId::generate();
        let session = SessionId::generate();
        record_intent(
            &state, &request, &policy, &id, &session, false, false, false, None,
        )
        .unwrap();
        let entry = register_workload(&state, &request, policy, id.clone(), session, None, None);
        state
            .queue
            .enqueue(id.clone(), request.request_id.clone(), Priority(1))
            .unwrap();
        state.ledger.reserve(id.clone(), 1024, 1).unwrap();
        let db = rusqlite::Connection::open(dir.path().join("data/iyagi.db")).unwrap();
        db.execute_batch("CREATE TRIGGER reject_cancel BEFORE UPDATE OF state ON workloads WHEN NEW.state = 'CANCELLED' BEGIN SELECT RAISE(ABORT, 'injected cancel failure'); END;").unwrap();

        assert!(cancel_workload(Arc::clone(&state), &id).is_err());
        let stored = state.storage.workload_record(&id).unwrap().unwrap();
        assert_eq!(stored.state, WorkloadState::Queued);
        assert!(!stored.cancel_requested);
        assert_eq!(entry.lock().unwrap().state, WorkloadState::Queued);
        assert!(!entry.lock().unwrap().cancel_requested);
        assert!(state
            .queue
            .snapshot()
            .iter()
            .any(|item| item.workload_id == id));
        assert!(state.ledger.is_active(&id));

        db.execute_batch("DROP TRIGGER reject_cancel;").unwrap();
        assert_eq!(
            cancel_workload(Arc::clone(&state), &id).unwrap(),
            WorkloadState::Cancelled
        );
        assert_eq!(
            state.storage.workload_record(&id).unwrap().unwrap().state,
            WorkloadState::Cancelled
        );
        assert!(!state
            .queue
            .snapshot()
            .iter()
            .any(|item| item.workload_id == id));
        assert!(!state.ledger.is_active(&id));
    }

    /// A managed process can exit before the launch pipeline records RUNNING.
    /// The exit must still be stored; it used to be refused as STARTING ->
    /// SUCCEEDED and the late RUNNING then stayed in the history for good.
    #[test]
    fn an_exit_that_beats_the_running_commit_is_still_recorded() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let policy = LaunchPolicy {
            reservation_bytes: term_contracts::ids::U64String::new(1 << 20).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        };
        for cancelled in [false, true] {
            let request: LaunchRequest = serde_json::from_value(serde_json::json!({
                "request_id": RequestId::generate(), "profile_id": "test", "cwd": "/tmp", "program": "/bin/sh",
                "argv": [], "env_overrides": {}, "mode": "managed", "executor": {"kind":"local"},
                "cols": 80, "rows": 24, "priority": 1, "policy": policy,
            })).unwrap();
            let id = WorkloadId::generate();
            let session = SessionId::generate();
            record_intent(
                &state, &request, &policy, &id, &session, false, false, false, None,
            )
            .unwrap();
            let entry = register_workload(
                &state,
                &request,
                policy.clone(),
                id.clone(),
                session.clone(),
                None,
                None,
            );
            state.ledger.reserve(id.clone(), 1024, 1).unwrap();
            state.storage.mark_starting(&id).unwrap();
            entry.lock().unwrap().state = WorkloadState::Starting;
            if cancelled {
                // A cancel stored STOPPING but has not published it yet.
                entry.lock().unwrap().cancel_requested = true;
                state
                    .storage
                    .transition_to(&id, WorkloadState::Stopping)
                    .unwrap();
            }

            finish_workload(
                &state,
                &id,
                &session,
                cancelled,
                Some(0),
                false,
                true,
                None,
                None,
            );
            let expected = if cancelled {
                WorkloadState::Cancelled
            } else {
                WorkloadState::Succeeded
            };
            let stored = || state.storage.workload_record(&id).unwrap().unwrap();
            assert_eq!(stored().state, expected);
            assert_eq!(stored().exit_code, Some(0));

            // The pipeline arrives second: no error, nothing overwritten.
            assert!(!commit_running(&state, &id).unwrap());
            assert_eq!(stored().state, expected);
            assert_eq!(entry.lock().unwrap().state, expected);
            assert!(!state.ledger.is_active(&id));
        }
    }

    #[test]
    fn queued_cancel_is_atomic_against_start_and_preserves_reservations_on_failure() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let policy = LaunchPolicy {
            reservation_bytes: term_contracts::ids::U64String::new(1 << 20).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        };
        for durable in [
            WorkloadState::Queued,
            WorkloadState::Starting,
            WorkloadState::Draining,
        ] {
            let request: LaunchRequest = serde_json::from_value(serde_json::json!({
                "request_id": RequestId::generate(), "profile_id": "test", "cwd": "/tmp", "program": "/bin/sh",
                "argv": [], "env_overrides": {}, "mode": "managed", "executor": {"kind":"local"},
                "cols": 80, "rows": 24, "priority": 1, "policy": policy,
            })).unwrap();
            let id = WorkloadId::generate();
            let session = SessionId::generate();
            record_intent(
                &state, &request, &policy, &id, &session, false, false, false, None,
            )
            .unwrap();
            let entry = register_workload(
                &state,
                &request,
                policy.clone(),
                id.clone(),
                session,
                None,
                None,
            );
            state
                .queue
                .enqueue(id.clone(), request.request_id.clone(), Priority(1))
                .unwrap();
            state.ledger.reserve(id.clone(), 1024, 1).unwrap();
            // Simulate the window after the writer advanced but before the
            // scheduler published the new state to the in-memory registry.
            if durable != WorkloadState::Queued {
                state.storage.mark_starting(&id).unwrap();
            }
            if durable == WorkloadState::Draining {
                state.storage.mark_running(&id).unwrap();
                state
                    .storage
                    .transition_to(&id, WorkloadState::Draining)
                    .unwrap();
            }
            let request = term_contracts::rpc::RpcRequest::new(
                "cancel",
                term_contracts::rpc::methods::WORKLOAD_CANCEL_QUEUED,
                serde_json::json!({ "workload_id": id }),
            );
            let response = runtime.block_on(crate::dispatch::route(
                Arc::clone(&state),
                &term_contracts::ids::ConnectionId::generate(),
                crate::state::ConnRole::Control,
                None,
                &request,
                &mut 0,
            ));
            let crate::dispatch::Outcome::Reply(response) = response else {
                panic!("expected cancellation response")
            };
            if durable == WorkloadState::Queued {
                assert_eq!(response["result"]["state"], "CANCELLED");
                assert_eq!(
                    state.storage.workload_record(&id).unwrap().unwrap().state,
                    WorkloadState::Cancelled
                );
                assert!(!state.ledger.is_active(&id));
                assert!(!state
                    .queue
                    .snapshot()
                    .iter()
                    .any(|item| item.workload_id == id));
                assert_eq!(
                    cancel_queued_workload(Arc::clone(&state), &id).unwrap(),
                    WorkloadState::Cancelled
                );
            } else {
                assert_eq!(response["error"]["code"], "INVALID_STATE");
                assert_eq!(
                    state.storage.workload_record(&id).unwrap().unwrap().state,
                    durable
                );
                assert!(state.ledger.is_active(&id));
                assert!(state
                    .queue
                    .snapshot()
                    .iter()
                    .any(|item| item.workload_id == id));
                assert!(!entry.lock().unwrap().cancel_requested);
                state.queue.cancel(&id);
                state.ledger.release(&id);
            }
        }
    }

    #[test]
    fn placement_admission_errors_preserve_scheduler_reasons() {
        for (reason, expected, code) in [
            (QueueReason::WaitCpuSlots, "WAIT_CPU_SLOTS", ErrorCode::Busy),
            (
                QueueReason::WaitMemoryHeadroom,
                "WAIT_MEMORY_HEADROOM",
                ErrorCode::Busy,
            ),
            (
                QueueReason::ResourceUnschedulable,
                "RESOURCE_UNSCHEDULABLE",
                ErrorCode::ResourceUnschedulable,
            ),
        ] {
            let error = placement_admission_error(CoreError::AdmissionDenied { reason });
            assert_eq!(error.code, code);
            let details = error.details.expect("scheduler reason");
            assert_eq!(details["reason"], expected);
            assert_eq!(details["reason_code"], expected);
        }
    }

    #[test]
    fn gpu_inventory_delay_cannot_commit_with_changed_cpu_or_memory() {
        use term_contracts::ids::U64String;
        use term_contracts::metrics::DiskSample;

        struct ChangingGpu {
            state: std::sync::Weak<DaemonState>,
            resource: &'static str,
        }
        impl crate::state::GpuInventory for ChangingGpu {
            fn devices(&self) -> Option<Vec<String>> {
                let state = self.state.upgrade().unwrap();
                let mut host = state.host.lock().unwrap();
                let sample = host.0.as_mut().unwrap();
                match self.resource {
                    "cpu" => sample.cpu_cores_used = Metric::unavailable("test", "lost"),
                    "cpu_full" => sample.cpu_cores_used = Metric::measured("test", 8.0),
                    "memory" => {
                        sample.physical_available_bytes = Metric::unavailable("test", "lost")
                    }
                    "memory_full" => {
                        sample.physical_available_bytes =
                            Metric::measured("test", U64String::new(1 << 20).unwrap())
                    }
                    "disk" => sample.disks[0].free_bytes = Metric::unavailable("test", "lost"),
                    "age" => host.1 = state.now_ms().saturating_add(1_000),
                    _ => unreachable!(),
                }
                Some(vec!["mock-gpu".into()])
            }
            fn cuda_visible_device(&self, id: &str) -> Option<String> {
                Some(id.into())
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let mut healthy = state.host.lock().unwrap().0.clone().unwrap();
        healthy.physical_total_bytes = Metric::measured("test", U64String::new(16 << 30).unwrap());
        healthy.physical_available_bytes =
            Metric::measured("test", U64String::new(12 << 30).unwrap());
        healthy.cpu_cores_used = Metric::measured("test", 0.0);
        healthy.logical_cpu_count = 8;
        healthy.cpu_pressure = PressureLevel::Normal;
        healthy.disk_sample_age_ms = Some(0);
        healthy.disks = vec![DiskSample {
            mount: "/".into(),
            capacity_bytes: Metric::measured("test", U64String::new(20 << 30).unwrap()),
            free_bytes: Metric::measured("test", U64String::new(10 << 30).unwrap()),
        }];
        *state.pressure_level.lock().unwrap() = PressureLevel::Normal;
        let policy = LaunchPolicy {
            reservation_bytes: U64String::new(1 << 20).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        };
        for resource in ["cpu", "cpu_full", "memory", "memory_full", "disk", "age"] {
            for disk in [false, true] {
                *state.host.lock().unwrap() = (Some(healthy.clone()), state.now_ms());
                *state.gpu_inventory.lock().unwrap() = Some(Arc::new(ChangingGpu {
                    state: Arc::downgrade(&state),
                    resource,
                }));
                let id = WorkloadId::generate();
                let result = if disk {
                    reserve_resources_shell_placement(&state, &policy, &id, 1 << 30, true)
                        .map(|_| ())
                } else {
                    reserve_gpu_shell_placement(&state, &policy, &id).map(|_| ())
                };
                let active = state.ledger.is_active(&id);
                state.ledger.release(&id);
                assert_eq!(
                    result.unwrap_err().code,
                    ErrorCode::Busy,
                    "{resource}, disk={disk}"
                );
                assert!(!active, "{resource}, disk={disk}: no partial reservation");
            }
        }
        struct StableGpu;
        impl crate::state::GpuInventory for StableGpu {
            fn devices(&self) -> Option<Vec<String>> {
                Some(vec!["mock-gpu".into()])
            }
            fn cuda_visible_device(&self, id: &str) -> Option<String> {
                Some(id.into())
            }
        }
        for disk in [false, true] {
            *state.host.lock().unwrap() = (Some(healthy.clone()), state.now_ms());
            *state.gpu_inventory.lock().unwrap() = Some(Arc::new(StableGpu));
            let id = WorkloadId::generate();
            let device = if disk {
                reserve_resources_shell_placement(&state, &policy, &id, 1 << 30, true)
                    .unwrap()
                    .unwrap()
            } else {
                reserve_gpu_shell_placement(&state, &policy, &id).unwrap()
            };
            assert_eq!(device, "mock-gpu");
            assert!(state.ledger.release(&id));
        }
    }

    #[test]
    fn queued_policy_update_cannot_race_scheduler_reservation() {
        use std::sync::mpsc;
        use term_contracts::ids::U64String;
        use term_core::admission::AdmissionHost;

        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let old = LaunchPolicy {
            reservation_bytes: U64String::new(1 << 30).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        };
        let mut changed = old.clone();
        changed.reservation_bytes = U64String::new(3 << 30).unwrap();
        let request: LaunchRequest = serde_json::from_value(serde_json::json!({
            "request_id": RequestId::generate(), "profile_id": "test", "cwd": "/tmp", "program": "/bin/sh",
            "argv": [], "env_overrides": {}, "mode": "managed", "executor": {"kind":"local"},
            "cols": 80, "rows": 24, "priority": 1, "policy": old,
        })).unwrap();
        let id = WorkloadId::generate();
        let session_id = SessionId::generate();
        let descriptor = WorkloadDescriptor {
            workload_id: id.clone(),
            session_id: session_id.clone(),
            cwd: request.cwd.clone(),
            program: request.program.clone(),
            argv: vec![],
            env_overrides: BTreeMap::new(),
            cols: 80,
            rows: 24,
            policy: old.clone(),
        };
        let entry = register_workload(
            &state,
            &request,
            old.clone(),
            id.clone(),
            session_id,
            Some(descriptor),
            None,
        );
        state
            .queue
            .enqueue(id.clone(), request.request_id.clone(), Priority(1))
            .unwrap();
        crate::dispatch::apply_queued_policy(&state, &id, &entry, changed.clone(), changed.clone())
            .unwrap();
        assert_eq!(
            entry.lock().unwrap().descriptor.as_ref().unwrap().policy,
            changed
        );
        crate::dispatch::apply_queued_policy(&state, &id, &entry, old.clone(), old.clone())
            .unwrap();

        let (reserved_tx, reserved_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let scheduler_state = Arc::clone(&state);
        let scheduler_entry = Arc::clone(&entry);
        let scheduler = std::thread::spawn(move || {
            scheduler_state.queue.pick_next(|candidate| {
                let policy = scheduler_entry.lock().unwrap().requested_policy.clone();
                scheduler_state
                    .ledger
                    .try_admit_and_reserve(
                        &AdmissionHost {
                            total_bytes: 16 << 30,
                            available_bytes: Some(12 << 30),
                            sample_age_ms: 0,
                            reconciliation_required: false,
                            pressure: PressureLevel::Normal,
                        },
                        candidate.workload_id.clone(),
                        AdmissionRequest {
                            reservation_bytes: policy.reservation_bytes.get(),
                            cpu_slots: policy.cpu_slots,
                        },
                    )
                    .unwrap();
                reserved_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                QueueReason::Admit
            })
        });
        reserved_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let (started_tx, started_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let update_state = Arc::clone(&state);
        let update_entry = Arc::clone(&entry);
        let update_id = id.clone();
        let updater = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            let result = crate::dispatch::apply_queued_policy(
                &update_state,
                &update_id,
                &update_entry,
                changed.clone(),
                changed,
            );
            done_tx.send(result.is_ok()).unwrap();
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let early = done_rx.recv_timeout(Duration::from_millis(150));
        release_tx.send(()).unwrap();
        assert_eq!(scheduler.join().unwrap().picked.unwrap().workload_id, id);
        let accepted = match early {
            Ok(value) => value,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                done_rx.recv_timeout(Duration::from_secs(5)).unwrap()
            }
            Err(error) => panic!("update failed: {error}"),
        };
        updater.join().unwrap();
        assert!(
            !accepted,
            "a selected workload must reject a late queued-only policy update"
        );
        let guard = entry.lock().unwrap();
        assert_eq!(guard.policy, old);
        assert_eq!(guard.descriptor.as_ref().unwrap().policy, old);
        let reservations = state.ledger.reservations();
        let (_, reserved) = reservations
            .iter()
            .find(|(workload, _)| workload == &id)
            .unwrap();
        assert_eq!(
            reserved.reservation_bytes,
            guard
                .descriptor
                .as_ref()
                .unwrap()
                .policy
                .reservation_bytes
                .get()
        );
        assert_eq!(
            reserved.cpu_slots,
            guard.descriptor.as_ref().unwrap().policy.cpu_slots
        );
        drop(guard);
        state.ledger.release(&id);
    }

    #[test]
    fn combined_reservation_cannot_bypass_a_pending_queue_publication() {
        use std::sync::mpsc;
        use term_contracts::ids::U64String;
        use term_contracts::metrics::DiskSample;

        struct MockGpu;
        impl crate::state::GpuInventory for MockGpu {
            fn devices(&self) -> Option<Vec<String>> {
                Some(vec!["mock-gpu".into()])
            }
            fn cuda_visible_device(&self, id: &str) -> Option<String> {
                Some(id.into())
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let mut host = state.host.lock().unwrap().0.clone().unwrap();
        host.physical_total_bytes = Metric::measured("test", U64String::new(16 << 30).unwrap());
        host.physical_available_bytes = Metric::measured("test", U64String::new(12 << 30).unwrap());
        host.cpu_cores_used = Metric::measured("test", 0.0);
        host.logical_cpu_count = 8;
        host.cpu_pressure = PressureLevel::Normal;
        host.disk_sample_age_ms = Some(0);
        host.disks = vec![DiskSample {
            mount: "/".into(),
            capacity_bytes: Metric::measured("test", U64String::new(20 << 30).unwrap()),
            free_bytes: Metric::measured("test", U64String::new(10 << 30).unwrap()),
        }];
        *state.host.lock().unwrap() = (Some(host), state.now_ms());
        *state.pressure_level.lock().unwrap() = PressureLevel::Normal;
        *state.gpu_inventory.lock().unwrap() = Some(Arc::new(MockGpu));
        let policy = LaunchPolicy {
            reservation_bytes: U64String::new(1 << 20).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        };

        // Model the managed request after denial but before its queue entry is published.
        let pending = state.admission_gate.lock().unwrap();
        let (started_tx, started_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let worker_state = Arc::clone(&state);
        let id = WorkloadId::generate();
        let worker_id = id.clone();
        let retry_policy = policy.clone();
        let worker = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            done_tx
                .send(reserve_resources_shell_placement(
                    &worker_state,
                    &policy,
                    &worker_id,
                    1 << 30,
                    true,
                ))
                .unwrap();
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let early = done_rx.recv_timeout(Duration::from_millis(150));
        let queued = WorkloadId::generate();
        state
            .queue
            .enqueue(queued.clone(), RequestId::generate(), Priority(1))
            .unwrap();
        drop(pending);
        let result = match early {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                done_rx.recv_timeout(Duration::from_secs(5)).unwrap()
            }
            Err(error) => panic!("reservation worker failed: {error}"),
        };
        worker.join().unwrap();
        state.ledger.release(&id);
        assert_eq!(
            result.unwrap_err().code,
            ErrorCode::Busy,
            "queued work must precede a new combined reservation"
        );
        assert_eq!(state.queue.snapshot()[0].workload_id, queued);
        assert!(state.queue.cancel(&queued));
        assert_eq!(
            reserve_resources_shell_placement(&state, &retry_policy, &id, 1 << 30, true)
                .unwrap()
                .as_deref(),
            Some("mock-gpu")
        );
        assert!(state.ledger.release(&id));
    }

    #[test]
    fn combined_reservation_does_not_leak_when_gpu_binding_panics() {
        use term_contracts::ids::U64String;
        use term_contracts::metrics::DiskSample;

        struct PanickingBinding;
        impl crate::state::GpuInventory for PanickingBinding {
            fn devices(&self) -> Option<Vec<String>> {
                Some(vec!["mock-gpu".into()])
            }
            fn cuda_visible_device(&self, _: &str) -> Option<String> {
                panic!("mock binding failure")
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let mut host = state.host.lock().unwrap().0.clone().unwrap();
        host.physical_total_bytes = Metric::measured("test", U64String::new(16 << 30).unwrap());
        host.physical_available_bytes = Metric::measured("test", U64String::new(12 << 30).unwrap());
        host.cpu_cores_used = Metric::measured("test", 0.0);
        host.logical_cpu_count = 8;
        host.cpu_pressure = PressureLevel::Normal;
        host.disk_sample_age_ms = Some(0);
        host.disks = vec![DiskSample {
            mount: "/".into(),
            capacity_bytes: Metric::measured("test", U64String::new(20 << 30).unwrap()),
            free_bytes: Metric::measured("test", U64String::new(10 << 30).unwrap()),
        }];
        *state.host.lock().unwrap() = (Some(host), state.now_ms());
        *state.pressure_level.lock().unwrap() = PressureLevel::Normal;
        *state.gpu_inventory.lock().unwrap() = Some(Arc::new(PanickingBinding));
        let policy = LaunchPolicy {
            reservation_bytes: U64String::new(1 << 20).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        };
        let id = WorkloadId::generate();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            reserve_resources_shell_placement(&state, &policy, &id, 1 << 30, true)
        }));
        assert!(result.is_err());
        assert!(
            !state.ledger.is_active(&id),
            "a failed binding must leave no reservation"
        );
        assert_eq!(state.ledger.active_count(), 0);
        struct ValidBinding;
        impl crate::state::GpuInventory for ValidBinding {
            fn devices(&self) -> Option<Vec<String>> {
                Some(vec!["mock-gpu".into()])
            }
            fn cuda_visible_device(&self, id: &str) -> Option<String> {
                Some(id.into())
            }
        }
        *state.gpu_inventory.lock().unwrap() = Some(Arc::new(ValidBinding));
        assert_eq!(
            reserve_resources_shell_placement(&state, &policy, &id, 1 << 30, true)
                .unwrap()
                .as_deref(),
            Some("mock-gpu")
        );
        assert_eq!(state.ledger.disk_for(&id).unwrap().bytes, 1 << 30);
        assert!(state.ledger.release(&id));
    }

    #[cfg(unix)]
    #[test]
    fn reserved_shell_rechecks_resources_after_waiting_for_queue_lock() {
        use std::sync::mpsc;
        use term_contracts::ids::U64String;
        use term_contracts::metrics::DiskSample;

        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let mut healthy = state.host.lock().unwrap().0.clone().unwrap();
        healthy.physical_total_bytes = Metric::measured("test", U64String::new(16 << 30).unwrap());
        healthy.physical_available_bytes =
            Metric::measured("test", U64String::new(12 << 30).unwrap());
        healthy.cpu_cores_used = Metric::measured("test", 0.0);
        healthy.logical_cpu_count = 8;
        healthy.cpu_pressure = PressureLevel::Normal;
        healthy.disk_sample_age_ms = Some(0);
        healthy.disks = vec![DiskSample {
            mount: "/".into(),
            capacity_bytes: Metric::measured("test", U64String::new(20 << 30).unwrap()),
            free_bytes: Metric::measured("test", U64String::new(10 << 30).unwrap()),
        }];
        *state.pressure_level.lock().unwrap() = PressureLevel::Normal;
        let policy = LaunchPolicy {
            reservation_bytes: U64String::new(1 << 20).unwrap(),
            cpu_slots: 1,
            enforcement: Enforcement::Observe,
            memory_max_bytes: None,
            cpu_max_cores: None,
            pids_max: None,
        };
        for resource in ["memory", "cpu", "disk"] {
            *state.host.lock().unwrap() = (Some(healthy.clone()), state.now_ms());
            let (held_tx, held_rx) = mpsc::channel();
            let (release_tx, release_rx) = mpsc::channel();
            let holder = Arc::clone(&state);
            let lock = std::thread::spawn(move || {
                holder.queue.when_empty(|| {
                    held_tx.send(()).unwrap();
                    release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                })
            });
            held_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            let id = WorkloadId::generate();
            let worker_id = id.clone();
            let worker_state = Arc::clone(&state);
            let worker_policy = policy.clone();
            let (started_tx, started_rx) = mpsc::channel();
            let worker = std::thread::spawn(move || {
                started_tx.send(()).unwrap();
                reserve_shell_placement(&worker_state, &worker_policy, &worker_id)
            });
            started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            {
                let mut host = state.host.lock().unwrap();
                let sample = host.0.as_mut().unwrap();
                match resource {
                    "memory" => {
                        sample.physical_available_bytes = Metric::unavailable("test", "lost")
                    }
                    "cpu" => sample.cpu_cores_used = Metric::unavailable("test", "lost"),
                    _ => sample.disk_sample_age_ms = None,
                }
            }
            release_tx.send(()).unwrap();
            lock.join().unwrap();
            assert_eq!(
                worker.join().unwrap().unwrap_err().code,
                ErrorCode::Busy,
                "{resource}"
            );
            assert!(!state.ledger.is_active(&id));
        }
        *state.host.lock().unwrap() = (Some(healthy), state.now_ms());
        let id = WorkloadId::generate();
        reserve_shell_placement(&state, &policy, &id).unwrap();
        assert!(state.ledger.release(&id));

        struct MissingBinding;
        impl crate::state::GpuInventory for MissingBinding {
            fn devices(&self) -> Option<Vec<String>> {
                Some(vec!["mock-gpu".into()])
            }
        }
        *state.gpu_inventory.lock().unwrap() = Some(Arc::new(MissingBinding));
        let id = WorkloadId::generate();
        assert_eq!(
            reserve_gpu_shell_placement(&state, &policy, &id)
                .unwrap_err()
                .code,
            ErrorCode::CapabilityUnavailable
        );
        assert!(!state.ledger.is_active(&id));
    }

    #[test]
    fn placement_memory_rejects_unknown_or_inconsistent_metrics() {
        use term_contracts::ids::U64String;
        let measured = |value| Metric::measured("test", U64String::new(value).unwrap());
        let total = measured(16);
        let available = measured(8);
        assert_eq!(placement_memory_values(&total, &available), Some((16, 8)));
        let mut estimated = total.clone();
        estimated.quality = MetricQuality::Estimated;
        assert_eq!(
            placement_memory_values(&estimated, &available),
            Some((16, 8))
        );
        let mut unknown_total = total.clone();
        unknown_total.quality = MetricQuality::Unavailable;
        assert_eq!(placement_memory_values(&unknown_total, &available), None);
        let mut unknown_available = available.clone();
        unknown_available.quality = MetricQuality::Unavailable;
        assert_eq!(placement_memory_values(&total, &unknown_available), None);
        assert_eq!(placement_memory_values(&total, &measured(17)), None);
        assert_eq!(placement_memory_values(&measured(0), &measured(0)), None);
        assert_eq!(
            placement_memory_values(&total, &Metric::unavailable("test", "missing")),
            None
        );
    }

    #[test]
    fn cpu_observation_fails_closed_without_current_headroom() {
        let measured = |used| Metric::measured("test", used);
        let eligible = |metric: &Metric<f64>, cores, pressure, age, slots| {
            cpu_observation_eligible(metric, cores, pressure, age, 3_000, slots)
        };
        assert!(eligible(
            &measured(7.0),
            8,
            PressureLevel::Normal,
            Some(2_999),
            1
        ));
        assert!(eligible(
            &Metric::estimated("test", 1.0),
            8,
            PressureLevel::Normal,
            Some(3_000),
            1
        ));
        assert!(!eligible(
            &measured(7.01),
            8,
            PressureLevel::Normal,
            Some(0),
            1
        ));
        assert!(!eligible(
            &measured(1.0),
            8,
            PressureLevel::Warning,
            Some(0),
            1
        ));
        assert!(!eligible(
            &measured(1.0),
            8,
            PressureLevel::Critical,
            Some(0),
            1
        ));
        assert!(!eligible(&measured(1.0), 8, PressureLevel::Normal, None, 1));
        assert!(!eligible(
            &measured(1.0),
            8,
            PressureLevel::Normal,
            Some(3_001),
            1
        ));
        assert!(!eligible(
            &Metric::unavailable("test", "unknown"),
            8,
            PressureLevel::Normal,
            Some(0),
            1
        ));
        let mut invalid_quality = measured(1.0);
        invalid_quality.quality = term_contracts::metrics::MetricQuality::Unavailable;
        assert!(!eligible(
            &invalid_quality,
            8,
            PressureLevel::Normal,
            Some(0),
            1
        ));
        for value in [f64::NAN, f64::INFINITY, -1.0, 9.0] {
            assert!(!eligible(
                &measured(value),
                8,
                PressureLevel::Normal,
                Some(0),
                1
            ));
        }
        assert!(!eligible(
            &measured(0.0),
            0,
            PressureLevel::Normal,
            Some(0),
            1
        ));
        assert!(!eligible(
            &measured(6.5),
            8,
            PressureLevel::Normal,
            Some(0),
            2
        ));
    }
}

#[cfg(test)]
mod env_identity_tests {
    use super::*;

    #[test]
    fn identity_vars_are_added_and_always_win_over_the_request() {
        let session_id = SessionId::generate();
        let workload_id = WorkloadId::generate();
        let mut requested = std::collections::BTreeMap::new();
        requested.insert("EDITOR".to_string(), "vim".to_string());
        // 클라이언트가 흉내 낸 값은 덮어쓴다.
        requested.insert(ENV_SESSION_ID.to_string(), "spoofed".to_string());

        let env = with_iyagi_identity(&requested, &session_id, &workload_id);

        assert_eq!(env.get("EDITOR").map(String::as_str), Some("vim"));
        assert_eq!(
            env.get(ENV_SESSION_ID).map(String::as_str),
            Some(session_id.as_str())
        );
        assert_eq!(
            env.get(ENV_WORKLOAD_ID).map(String::as_str),
            Some(workload_id.as_str())
        );
        assert_eq!(env.len(), 3, "요청의 다른 키는 그대로 남는다");
        // 원본은 건드리지 않는다(fingerprint는 요청에서 계산된다).
        assert_eq!(
            requested.get(ENV_SESSION_ID).map(String::as_str),
            Some("spoofed")
        );
    }

    #[test]
    fn empty_overrides_still_get_both_identity_vars() {
        let env = with_iyagi_identity(
            &std::collections::BTreeMap::new(),
            &SessionId::generate(),
            &WorkloadId::generate(),
        );
        assert_eq!(env.len(), 2);
        assert!(env.contains_key(ENV_SESSION_ID) && env.contains_key(ENV_WORKLOAD_ID));
    }
}

#[cfg(test)]
mod launch_check_tests {
    use super::*;

    #[cfg_attr(not(unix), allow(dead_code))]
    fn argv(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    /// UI가 보내는 셸 래퍼(`env -u … <셸> -l -i`)에서 셸 자리를 찾는다.
    #[cfg(unix)]
    #[test]
    fn env_wrapped_program_finds_the_shell_after_env_options() {
        let ui = argv(&[
            "-u",
            "NO_COLOR",
            "-u",
            "FORCE_COLOR",
            "/opt/homebrew/bin/fish",
            "-l",
        ]);
        assert_eq!(
            env_wrapped_program("/usr/bin/env", &ui),
            Some("/opt/homebrew/bin/fish")
        );
        let assigned = argv(&["-i", "LANG=C", "--unset=X", "--", "/bin/zsh"]);
        assert_eq!(
            env_wrapped_program("/usr/bin/env", &assigned),
            Some("/bin/zsh")
        );
        // PATH 검색·모르는 옵션·env가 아닌 실행 파일은 판단하지 않는다.
        assert_eq!(env_wrapped_program("/usr/bin/env", &argv(&["zsh"])), None);
        assert_eq!(
            env_wrapped_program("/usr/bin/env", &argv(&["-S", "zsh -l"])),
            None
        );
        assert_eq!(env_wrapped_program("/bin/zsh", &argv(&["/bin/sh"])), None);
        assert_eq!(env_wrapped_program("/usr/bin/env", &argv(&["-u"])), None);
    }

    fn reason(err: &RpcError) -> &str {
        err.details
            .as_ref()
            .and_then(|d| d["reason_code"].as_str())
            .unwrap_or_default()
    }

    /// 쓸 수 없는 시작 경로는 사유와 함께 CWD_UNAVAILABLE이다 — UI가 그
    /// 사유로 알리며 상위 경로로 다시 시도한다.
    #[test]
    fn usable_cwd_reports_why_a_directory_cannot_be_used() {
        let dir = tempfile::tempdir().unwrap();
        assert!(usable_cwd(dir.path().to_str().unwrap()).is_ok());

        let gone = dir.path().join("gone");
        let err = usable_cwd(gone.to_str().unwrap()).unwrap_err();
        assert_eq!(err.code, ErrorCode::CwdUnavailable);
        assert_eq!(reason(&err), "cwd_missing");

        let file = dir.path().join("file.txt");
        std::fs::write(&file, b"x").unwrap();
        let err = usable_cwd(file.to_str().unwrap()).unwrap_err();
        assert_eq!(reason(&err), "cwd_not_directory");
    }

    #[cfg(unix)]
    #[test]
    fn usable_cwd_rejects_a_directory_the_daemon_cannot_enter() {
        use std::os::unix::fs::PermissionsExt as _;
        // root는 권한 비트를 무시한다 — 그 환경에서는 볼 것이 없다.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let locked = dir.path().join("locked");
        std::fs::create_dir(&locked).unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o600)).unwrap();
        let err = usable_cwd(locked.to_str().unwrap()).unwrap_err();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(err.code, ErrorCode::CwdUnavailable);
        assert_eq!(reason(&err), "cwd_permission_denied");
    }
}

#[cfg(test)]
mod exit_reason_tests {
    use super::*;

    /// 우선순위 계약(W1-1): 취소 > 저널 상한 > OOM > 정상 종료 > 관측 불가.
    /// 이 순서와 enum 의미는 스키마로 동결한다 — 변경 시 계약 업데이트 필요.
    #[test]
    fn classify_exit_priority_cancel_over_journal_over_oom() {
        // 취소가 무엇보다 앞선다(사용자 행동이 사유다).
        assert_eq!(
            classify_exit(true, Some(137), Some("JOURNAL_LIMIT"), Some(1)),
            (ExitReason::Cancelled, None)
        );
        // 저널 상한은 기록 손실 사실을 detail에 보존한다.
        assert_eq!(
            classify_exit(false, Some(0), Some("DISK_FULL"), Some(1)),
            (ExitReason::JournalLimit, Some("DISK_FULL".to_string()))
        );
        // OOM 카운터가 0이면 OOM이 아니다(None과 구분된다).
        assert_eq!(
            classify_exit(false, Some(1), None, Some(0)),
            (ExitReason::ProcessExit, None)
        );
        assert_eq!(
            classify_exit(false, Some(137), None, Some(2)),
            (
                ExitReason::OomKill,
                Some("memory.events oom_kill=2".to_string())
            )
        );
        // 코드 없이 관측 수단도 없으면 Unknown.
        assert_eq!(
            classify_exit(false, None, None, None),
            (ExitReason::Unknown, None)
        );
    }

    /// STATUS_COMMITMENT_LIMIT(0xC000012D)은 i32로 음수 — 비트 비교여야 잡힌다.
    #[test]
    fn commitment_limit_exit_code_is_recognized_as_negative_i32() {
        assert!(is_commitment_limit_exit(0xC000_012Du32 as i32));
        assert!(is_commitment_limit_exit(-1_073_741_523));
        assert!(!is_commitment_limit_exit(1));
        assert!(!is_commitment_limit_exit(-1));
        assert!(!is_commitment_limit_exit(0));
    }

    #[cfg(windows)]
    #[test]
    fn classify_exit_maps_commitment_limit_to_oom_kill() {
        assert_eq!(
            classify_exit(false, Some(0xC000_012Du32 as i32), None, None),
            (
                ExitReason::OomKill,
                Some("exit 0xC000012D STATUS_COMMITMENT_LIMIT".to_string())
            )
        );
    }

    #[test]
    fn shell_shim_extensions_are_detected_case_insensitively() {
        assert!(has_shell_shim_extension(
            r"C:\Users\me\AppData\Roaming\npm\claude.cmd"
        ));
        assert!(has_shell_shim_extension(r"D:\tools\run.BAT"));
        assert!(has_shell_shim_extension("script.Ps1"));
        assert!(!has_shell_shim_extension(
            r"C:\Program Files\nodejs\node.exe"
        ));
        assert!(!has_shell_shim_extension("/usr/local/bin/claude"));
        assert!(!has_shell_shim_extension("claude.cmd.exe"));
    }

    #[test]
    fn storage_reason_code_preserves_journal_codes() {
        assert_eq!(
            storage_reason_code(ExitReason::Cancelled, None),
            Some("CANCELLED".to_string())
        );
        assert_eq!(
            storage_reason_code(ExitReason::JournalLimit, Some("DISK_FULL")),
            Some("DISK_FULL".to_string())
        );
        assert_eq!(
            storage_reason_code(ExitReason::OomKill, None),
            Some("OOM_KILL".to_string())
        );
        assert_eq!(storage_reason_code(ExitReason::ProcessExit, None), None);
        assert_eq!(storage_reason_code(ExitReason::Unknown, None), None);
    }
}

/// 정지 정책(B1/B2): 강제 종료 사다리의 상한과 관측 오류 처리 계약.
// 이 모듈의 단언은 상수 그 자체를 고정하는 계약 테스트다.
#[cfg(test)]
#[allow(clippy::assertions_on_constants)]
mod stop_policy_tests {
    use super::*;

    /// 관측 오류 하나로 워크로드를 마감하면 안 된다 — 그룹 멤버가 살아
    /// 있는데 마감하는 버그였다. 오류 streak이 한계에 이르러야 마감한다.
    #[test]
    fn an_observation_error_never_finalizes_before_the_streak_limit() {
        assert!(
            !observation_error_finalizes(1),
            "the first observation error must keep the watcher waiting"
        );
        assert!(!observation_error_finalizes(
            WATCHER_OBSERVATION_ERROR_LIMIT - 1
        ));
        assert!(observation_error_finalizes(WATCHER_OBSERVATION_ERROR_LIMIT));
        assert!(observation_error_finalizes(
            WATCHER_OBSERVATION_ERROR_LIMIT + 1
        ));
    }

    /// 관측 오류 한계는 300ms 틱 기준 30초 안팎에 머문다: 마감이 너무
    /// 늦으면 워크로드가 STOPPING에 오래 머물고, 너무 빠르면 일시 오류에
    /// 마감해 버린다.
    #[test]
    fn the_observation_error_limit_stays_near_thirty_seconds() {
        assert!(
            WATCHER_OBSERVATION_ERROR_LIMIT >= 50,
            "too eager to finalize"
        );
        assert!(
            WATCHER_OBSERVATION_ERROR_LIMIT <= 200,
            "holds STOPPING too long"
        );
    }

    /// 강제 종료 재시도 예산은 유한하고 문서화된 상한(60초) 안에 머문다 —
    /// 사다리가 다시 무한 루프로 회귀하지 않는지 이 계약이 지킨다.
    #[test]
    fn the_force_stop_retry_budget_stays_bounded() {
        assert!(
            STOP_FORCE_RETRY_ATTEMPTS >= 1,
            "force must be retried at least once"
        );
        let worst_case = STOP_FORCE_RETRY_ATTEMPTS as u64 * STOP_FORCE_RETRY_INTERVAL.as_secs();
        assert!(
            worst_case <= 60,
            "force-stop retries must not hold the stop thread longer than a minute"
        );
    }
}

/// The RUNNING commit must come after the session actor starts. RUNNING ->
/// FAILED is not a legal transition (`WorkloadState::can_transition`), so a
/// launch that committed RUNNING first could never be recorded as failed when
/// the actor never started: the row and the broadcast stayed RUNNING for a
/// workload with no session (2026-09-17 audit, 남은 과제 #10).
// Both tests need a Unix file that blocks a directory path; on Windows the
// imports were the only content and failed clippy's `-D warnings`.
#[cfg(all(test, unix))]
mod running_commit_order_tests {
    use super::*;
    use crate::Daemon;
    use term_contracts::launch::LaunchRequest;

    #[cfg(unix)]
    #[test]
    fn a_launch_whose_session_actor_never_starts_never_reaches_running() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("runtime");
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().canonicalize().expect("canonical data dir");
        let daemon =
            Daemon::start(data_dir.clone(), runtime.handle().clone()).expect("daemon start");
        let state = &daemon.state;

        // A file at the journal directory path blocks creation even as root.
        let journals = state.paths.journals_dir();
        let saved_journals = journals.with_extension("saved");
        std::fs::rename(&journals, &saved_journals).expect("move journals directory");
        std::fs::File::create(&journals).expect("block journals directory");

        let request: LaunchRequest = serde_json::from_value(serde_json::json!({
            "request_id": RequestId::generate(), "profile_id": "iyagi-running-commit-order",
            "program": "/bin/sh", "argv": ["-c", "read line"], "cwd": data_dir,
            "mode": "shell", "env_overrides": {},
            "cols": 80, "rows": 24, "priority": 1,
            "policy": {"reservation_bytes": "1048576", "cpu_slots": 1, "enforcement": "observe"}
        }))
        .expect("launch request");

        let error = launch(Arc::clone(state), request).expect_err("the actor cannot start");
        std::fs::remove_file(&journals).expect("remove journal blocker");
        std::fs::rename(&saved_journals, &journals).expect("restore journals directory");
        assert_eq!(error.code, ErrorCode::JournalLimit, "{error:?}");

        let workloads: Vec<(WorkloadId, WorkloadState)> = state
            .workloads
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .map(|(id, entry)| {
                (
                    id.clone(),
                    entry.lock().unwrap_or_else(|p| p.into_inner()).state,
                )
            })
            .collect();
        assert_eq!(workloads.len(), 1, "exactly one workload was registered");
        let (workload_id, in_memory) = workloads.into_iter().next().expect("workload");
        assert_eq!(in_memory, WorkloadState::Failed, "in-memory entry");
        let stored = state
            .storage
            .workload_record(&workload_id)
            .expect("record")
            .expect("row");
        assert_eq!(stored.state, WorkloadState::Failed, "durable row");
        assert!(
            state
                .sessions
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .is_empty(),
            "no session may be registered for a workload that never ran"
        );
    }

    /// 커밋은 액터가 뜬 뒤에도 실패할 수 있다. 그때는 런치를 되돌려야 한다:
    /// 액터를 내리고, 셸을 죽여 reap하고, 워크로드를 FAILED로 남긴다.
    /// RUNNING으로 남기면 안 된다.
    #[cfg(unix)]
    #[test]
    fn a_running_commit_failure_after_the_actor_starts_undoes_the_launch() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("runtime");
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().canonicalize().expect("canonical data dir");
        let daemon =
            Daemon::start(data_dir.clone(), runtime.handle().clone()).expect("daemon start");
        let state = &daemon.state;

        // RUNNING 쓰기만 막는다 — 액터는 뜨고 커밋만 실패하는 상황.
        let db = rusqlite::Connection::open(state.paths.db()).expect("open db");
        db.busy_timeout(Duration::from_secs(10))
            .expect("busy timeout");
        db.execute_batch(
            "CREATE TRIGGER reject_running_commit BEFORE UPDATE OF state ON workloads
             WHEN NEW.state = 'RUNNING'
             BEGIN SELECT RAISE(ABORT, 'injected running commit failure'); END;",
        )
        .expect("trigger");

        let request: LaunchRequest = serde_json::from_value(serde_json::json!({
            "request_id": RequestId::generate(), "profile_id": "iyagi-running-commit-failure",
            "program": "/bin/sh", "argv": ["-c", "read line"], "cwd": data_dir,
            "mode": "shell", "env_overrides": {},
            "cols": 80, "rows": 24, "priority": 1,
            "policy": {"reservation_bytes": "1048576", "cpu_slots": 1, "enforcement": "observe"}
        }))
        .expect("launch request");

        let error = launch(Arc::clone(state), request).expect_err("the running commit fails");
        assert_eq!(error.code, ErrorCode::DaemonUnavailable, "{error:?}");

        let workloads: Vec<(WorkloadId, WorkloadState)> = state
            .workloads
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .map(|(id, entry)| {
                (
                    id.clone(),
                    entry.lock().unwrap_or_else(|p| p.into_inner()).state,
                )
            })
            .collect();
        assert_eq!(workloads.len(), 1, "exactly one workload was registered");
        let (workload_id, in_memory) = workloads.into_iter().next().expect("workload");
        assert_eq!(in_memory, WorkloadState::Failed, "in-memory entry");
        let stored = state
            .storage
            .workload_record(&workload_id)
            .expect("record")
            .expect("row");
        assert_eq!(stored.state, WorkloadState::Failed, "durable row");

        // 액터는 내려져 있어야 한다 — 커밋이 실패한 런치가 세션을 계속 살릴 수 없다.
        let entry = state.workload_entry(&workload_id).expect("entry");
        assert!(
            entry
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .actor
                .is_none(),
            "the session actor must be retired"
        );

        // 셸이 남아 있지 않아야 한다.
        if let Some(identity) = state.shell_identity(&workload_id) {
            assert!(
                term_platform::identity::process_identity(identity.pid)
                    .is_none_or(|live| !live.same_process(&identity)),
                "the spawned shell must not survive a failed running commit"
            );
        }
    }
}
