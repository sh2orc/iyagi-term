//! 예약 명령 루프: 사용자가 맡겨 둔 one-shot PTY 입력을 만료 시각에
//! 세션에 쓴다. 데몬이 예약표를 소유하므로 창을 닫아도 살아 있고,
//! `session.input`의 view/epoch 검증과 무관하게 actor에 직접 쓴다
//! (dispatch `session_input_finish`가 actor를 찾는 같은 경로 —
//! 스케줄러는 데몬 수준 행위자다).
//!
//! 상태 전이는 스토리지가 원자적으로 지킨다(클레임 `pending→firing`,
//! 취소는 pending만). 이 루프는 클레임한 행을 반드시 종착점이나 재시도로
//! 마무리하고 다음 틱을 돈다.

use std::sync::Arc;
use std::time::Duration;

use term_contracts::ids::{SessionId, WorkloadId};
use term_contracts::rpc::RpcEventKind;
use term_contracts::schedule::limits;
use term_contracts::schedule::{ScheduleOutcome, ScheduledCommand, ScheduledCommandStatus};
use term_pty::actor::SessionActorHandle;

use crate::automation::TypeError;
use crate::state::DaemonState;

/// 만료 확인 주기. 자동 제출은 텍스트 기록 뒤 별도의 대기를 더하며,
/// 여러 예약이 동시에 만료되거나 PTY가 막히면 더 늦어질 수 있다.
const TICK: Duration = Duration::from_millis(500);
/// 사람이 입력 중일 때 미루는 간격.
const TYPING_DEFER_MS: u64 = 2_000;

/// 벽시계 unix epoch ms. 예약 시각은 사용자가 고른 "몇 시" 그 자체라
/// 단조 시계(`DaemonState::now_ms`, 기동 후 경과)가 아니라 벽시계로 다룬다
/// (03-resources §2의 "샘플·순서는 단조" 원칙은 어기지 않는다 — 여기는
/// 순서가 아니라 달력이다). 시스템 시각이 바뀌면 만료 판정도 함께 움직인다.
pub(crate) fn wall_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("wall clock after unix epoch")
        .as_millis() as u64
}

/// Supervised loop body (`supervisor::spawn_supervised`).
pub fn run(state: Arc<DaemonState>) {
    // 종료 신호 수신기는 루프 밖에서 한 번만 만든다(재시작마다 새로 만든다).
    let shutdown = state.shutdown.subscribe();
    // 부팅 스윕: 데몬이 시작되기 전에 만들어진 pending/firing은 세션과
    // 함께 죽었다(재시작은 PTY를 죽인다). 결과 불명인 자동 재실행 대신
    // 정직하게 skip 처리한다.
    let boot_ms = wall_now_ms();
    if let Err(error) = state
        .storage
        .skip_stale_scheduled_commands(boot_ms, wall_now_ms())
    {
        tracing::warn!(%error, "scheduled-command boot sweep failed");
    }
    while !*shutdown.borrow() {
        if !dispatch_next(&state) {
            std::thread::sleep(TICK);
        }
    }
}

/// 처리할 예약이 더 있으면 폴링 간격을 기다리지 않고 다음 한 건을 확인한다.
fn dispatch_next(state: &Arc<DaemonState>) -> bool {
    let now = wall_now_ms();
    if now < state.storage.scheduled_due_ms() {
        return false;
    }
    match state.storage.claim_next_due_scheduled_command(now) {
        Ok(Some(record)) => {
            fire_one(Arc::clone(state), record);
            true
        }
        Ok(None) => false,
        Err(error) => {
            tracing::warn!(%error, "scheduled-command claim failed");
            false
        }
    }
}

/// 클레임한 한 건을 종착시킨다. 세션 해석 → 가드 확인 → actor 경로 쓰기.
fn fire_one(state: Arc<DaemonState>, record: ScheduledCommand) {
    let Some(session) = state.session(&record.session_id) else {
        return finish(
            &state,
            &record,
            ScheduledCommandStatus::Skipped,
            Some("session-gone"),
        );
    };
    // 08 §5: 가드로 정지 중인 세션에는 쓰지 않는다. 정지된 자식은 PTY
    // 슬레이브를 읽지 않아 tty 큐가 차면 writer가 막히므로, dispatch의
    // session.input 거부와 같은 근거로 건너뛴다.
    if state.guard_view(&session.workload_id).0.is_suspended() {
        return finish(
            &state,
            &record,
            ScheduledCommandStatus::Skipped,
            Some("guard-suspended"),
        );
    }
    let Some(actor) = actor_for(&state, &session.workload_id) else {
        return finish(
            &state,
            &record,
            ScheduledCommandStatus::Skipped,
            Some("session-gone"),
        );
    };
    // 예약 명령은 셸 명령이다: 셸만 입력을 받을 때만 친다. 다른 프로그램(AI CLI·편집기·ssh …)이 앞이면 치지
    // 않고 건너뛰어 알린다(알림에 명령이 실린다) — 그 프로그램이 읽기 전에 끝나면 셸이 실행하고, 그 프로그램이
    // 받아도 셸 명령으로 쓴 글이 아니다.
    //
    // 한계: 이 판정과 PTY 쓰기를 한 번에 묶을 방법은 없다(automation::write_job). 글자와 Enter를 쓰기 바로 앞에서
    // 앞 그룹을 다시 보아(`shell_still_in_front`), 대화형 셸이 그새 앞을 넘긴 프로그램이면 글자를 치지 않거나
    // (`program-running`) Enter를 치지 않는다(글자는 그 프로그램 입력 칸에 남을 수 있어 `left-unsent`로 알린다).
    // 마지막 확인과 쓰기 사이 몇 ms 안에 앞이 바뀌거나, 잡 제어 없는 셸(스크립트)이 그 사이 띄운 자식이 읽으면
    // 막지 못한다. 사람이 방금 친 입력은 차례(`claim_injection`)가 가린다.
    if !crate::automation::only_the_shell_reads(&state, &actor, &session.workload_id) {
        return finish(
            &state,
            &record,
            ScheduledCommandStatus::Skipped,
            Some("program-running"),
        );
    }
    // 자동 입력 안전장치(automation): 화면이 승인 메뉴·비밀 입력 칸이거나, AI
    // CLI가 사람의 확인을 기다린다고 알리거나, 사람이 치다 만 줄이 있으면 보내지
    // 않는다(Enter가 기본 선택지를 고르거나 명령이 비밀번호로 제출된다). 사람이
    // 막 치는 중이거나 다른 쓰기가 방금 쳤으면 잠깐 미룬다. 살핌과 "치기 시작함"
    // 표시는 한 번에 한다 — 다른 쓰기와 한 줄에 섞이지 않게.
    let attempt =
        match crate::automation::claim_shell_injection(&state, &actor, &record.session_id, true) {
            Ok(attempt) => attempt,
            Err("initializing" | "user-typing" | "cooldown") => return defer(&state, &record),
            Err(reason) => {
                return finish(
                    &state,
                    &record,
                    ScheduledCommandStatus::Skipped,
                    Some(reason),
                );
            }
        };
    // 자동 입력 규칙과 같은 쓰기다: 명령을 먼저 쓰고, 앱이 받아 다시 그린 뒤 Enter를
    // 따로 친다. 한 덩이로 쓰면 AI CLI(Claude Code·Codex …)가 붙여넣기로 받아 Enter를
    // 줄바꿈으로 삼키고 명령은 입력 칸에 남는다. 명령 끝의 줄바꿈은 그 Enter다.
    let command = record.command.trim_end_matches(['\r', '\n']);
    let shell_in_front = || {
        (!crate::automation::shell_still_in_front(&state, &actor, &session.workload_id))
            .then_some("program-running")
    };
    match crate::automation::type_text(
        &state,
        &actor,
        &record.session_id,
        attempt,
        command,
        true,
        shell_in_front,
    ) {
        Ok(()) => {
            crate::model_watch::note_input(state.now_ms(), &session.workload_id);
            finish(&state, &record, ScheduledCommandStatus::Fired, None);
        }
        // 아무것도 닿지 않았다 — 잠시 뒤 다시 한다.
        Err(TypeError::Blocked) => retry_or_fail(&state, &record),
        Err(TypeError::Guarded("initializing" | "user-typing" | "cooldown")) => {
            defer(&state, &record)
        }
        Err(TypeError::Guarded(reason)) => finish(
            &state,
            &record,
            ScheduledCommandStatus::Skipped,
            Some(reason),
        ),
        // 쓰지 못했거나 명령만 입력 줄에 남겼다. 다시 치면 그 아래에 쌓이므로 다시
        // 하지 않는다.
        Err(error) => finish(
            &state,
            &record,
            ScheduledCommandStatus::Failed,
            Some(error.reason()),
        ),
    }
}

/// 터미널이 초기화 중이거나 사람이 막 입력하는 중이라 잠깐 미룬다(시도 횟수
/// 상한과 무관하게 — 쓰기를 시도한 것이 아니다). 미루는 동안에도 pending이라 취소할 수 있다.
fn defer(state: &DaemonState, record: &ScheduledCommand) {
    let next = wall_now_ms() + TYPING_DEFER_MS;
    if let Err(error) = state
        .storage
        .reschedule_scheduled_attempt(&record.schedule_id, next)
    {
        tracing::warn!(%error, "scheduled-command defer failed");
    }
}

/// 세션의 actor 핸들 — `WorkloadEntry.actor`에서 가져온다(dispatch의
/// session.input와 같은 경로). 세션이 살아 있어도 actor가 이미 정리됐으면
/// 없는 것과 같다. auto_continue 모듈도 같은 경로를 쓴다.
pub(crate) fn actor_for(
    state: &DaemonState,
    workload_id: &WorkloadId,
) -> Option<Arc<SessionActorHandle>> {
    state.workload_entry(workload_id).and_then(|entry| {
        entry
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .actor
            .clone()
    })
}

/// 재시도: 시도 상한 안이면 2초 뒤에 다시 만료시키고, 못 하면 실패 확정.
/// 재시도 중에도 행은 pending이므로 사용자가 취소할 수 있다.
fn retry_or_fail(state: &DaemonState, record: &ScheduledCommand) {
    if record.attempts < limits::MAX_ATTEMPTS {
        let next = wall_now_ms() + limits::RETRY_DELAY_MS;
        if let Err(error) = state
            .storage
            .reschedule_scheduled_attempt(&record.schedule_id, next)
        {
            tracing::warn!(%error, "scheduled-command reschedule failed");
        }
        return;
    }
    finish(
        state,
        record,
        ScheduledCommandStatus::Failed,
        Some("write-failed"),
    );
}

/// 행을 종착시키고 `schedule.fired` 이벤트를 흘린다. 종착 기록이 동시에
/// 건너뛰어진 행(세션 종료 훅과의 극히 좁은 경합)을 만나면 조용히 끝난다 —
/// 그 세션은 이미 없고 이벤트는 참고용이다.
fn finish(
    state: &DaemonState,
    record: &ScheduledCommand,
    status: ScheduledCommandStatus,
    reason_code: Option<&str>,
) {
    let now = wall_now_ms();
    if let Err(error) =
        state
            .storage
            .finish_scheduled_command(&record.schedule_id, status, now, reason_code)
    {
        tracing::warn!(%error, "scheduled-command finish failed");
    }
    broadcast_fired(state, record, status, reason_code, now);
}

/// 종착 결과를 `schedule.fired`로 방송한다(종착 기록은 이미 돼 있다).
fn broadcast_fired(
    state: &DaemonState,
    record: &ScheduledCommand,
    status: ScheduledCommandStatus,
    reason_code: Option<&str>,
    at_ms: u64,
) {
    let outcome = match status {
        ScheduledCommandStatus::Fired => ScheduleOutcome::Fired,
        ScheduledCommandStatus::Failed => ScheduleOutcome::Failed,
        ScheduledCommandStatus::Skipped => ScheduleOutcome::Skipped,
        _ => return,
    };
    state.broadcast_control(
        RpcEventKind::ScheduleFired,
        serde_json::json!({
            "schedule_id": record.schedule_id,
            "session_id": record.session_id,
            "outcome": outcome,
            "reason_code": reason_code,
            "command": record.command,
            "fired_at_ms": at_ms,
        }),
    );
}

/// 세션 종료 훅(orchestrator::finalize_session): 그 세션의 pending을
/// 건너뛰고 각 행을 `schedule.fired`로 방송한다. 방송 없이 조용히 두면
/// 목록이 다음 만료 시각까지 pending인 채로 남는다.
pub fn skip_pending_for_session(state: &DaemonState, session_id: &SessionId) {
    let now = wall_now_ms();
    let skipped =
        match state
            .storage
            .skip_pending_schedules_for_session(session_id, now, "session-exited")
        {
            Ok(skipped) => skipped,
            Err(error) => {
                tracing::warn!(%error, "schedule skip on session exit failed");
                return;
            }
        };
    for record in skipped {
        broadcast_fired(
            state,
            &record,
            ScheduledCommandStatus::Skipped,
            Some("session-exited"),
            now,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use term_contracts::ids::ScheduleId;

    #[test]
    fn due_commands_waiting_for_the_worker_can_still_be_cancelled() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let schedule = |fire_at_ms| {
            let id = ScheduleId::generate();
            state
                .storage
                .insert_scheduled_command(ScheduledCommand {
                    schedule_id: id.clone(),
                    session_id: SessionId::generate(),
                    command: "echo scheduled".into(),
                    fire_at_ms,
                    status: ScheduledCommandStatus::Pending,
                    attempts: 0,
                    created_at_ms: 1,
                    fired_at_ms: None,
                    reason_code: None,
                })
                .unwrap();
            id
        };
        let first = schedule(2);
        let next = schedule(3);

        // Both are due. A missing target lets the first dispatch finish without a PTY or timer.
        assert!(dispatch_next(&state));
        assert!(
            state
                .storage
                .cancel_scheduled_command(&next, wall_now_ms())
                .unwrap(),
            "the next command must remain cancellable until its own dispatch"
        );
        assert!(!dispatch_next(&state));

        let rows = state.storage.list_scheduled_commands(None, 2).unwrap();
        let first = rows.iter().find(|row| row.schedule_id == first).unwrap();
        assert_eq!(first.reason_code.as_deref(), Some("session-gone"));
        assert_eq!(first.attempts, 1);
        let next = rows.iter().find(|row| row.schedule_id == next).unwrap();
        assert_eq!(next.status, ScheduledCommandStatus::Cancelled);
        assert_eq!(next.attempts, 0);
    }
}
