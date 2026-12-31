//! 자동 입력 규칙 엔진: 사용자가 맡긴 규칙(`term_contracts::automation`)을
//! 데몬이 돌린다. 창을 닫아도 돈다.
//!
//! 구성:
//! * **관찰**(`screen`): 세션마다 화면을 바꾼 마지막 출력 시각, 사람이 친 마지막
//!   입력, 화면 끝 근사(승인 메뉴·비밀 입력 판정), 아직 훑지 않은 새 글자(문구
//!   매칭)를 모은다. 출력은 `NotifySink::emit`(actor 스레드)이, 입력은
//!   `session.input` 완료 경로가, 승인 요청은 CLI hook 보고가 넣는다.
//! * **판정**(`decide`): 대상마다 조건이 찼는지, 안전장치가 막는지 가린다.
//! * **실행**: 보낼 대상은 틱에서 정하고 쓰기는 짧은 스레드가 한다. 쓰기(`inject`)는
//!   예약 명령·자동 continue와 같은 actor 직접 경로다 — 텍스트를 쓰고, 앱이 그
//!   텍스트를 받아 다시 그린 뒤 Enter를 따로 쓴다(TUI가 한 덩어리를 붙여넣기로 받아
//!   Enter를 줄바꿈으로 삼키지 않게).
//! * **진행 없음**(`progress`): 규칙이 원하면 쓰기 스레드가 보내기 직전 AI CLI의
//!   작업 트리 지문을 지난번과 견주고, 연속으로 그대로면 보내지 않고 끝낸다.
//! * **AI 작성**(`writer`): 보낼 글을 AI가 쓰는 규칙이면 쓰기 스레드가 쓰기 전에
//!   사용자가 정한 OpenAI 호환 API에 목표와 그 터미널의 최근 출력을 보내 다음 지시를
//!   받는다. 부르는 사이 터미널이 움직였으면 그 답은 버린다.
//!
//! 잠금 순서: `ENGINE` → (놓고) → `WATCHES`. 두 잠금을 겹쳐 쥐지 않는다.
//! 저장·방송·스레드 생성은 잠금 밖에서 한다(`Outbox`).

mod approval;
pub(crate) mod commit;
pub(crate) mod context;
mod decide;
pub(crate) mod diagnostics;
mod draft;
pub(crate) mod fields;
mod guard;
pub(crate) mod handoff;
mod history;
pub(crate) use history::sensitive as sensitive_metadata;
pub(crate) mod outline;
pub(crate) mod palette;
pub use history::{manage_history, query_history};
mod inject;
mod keys;
pub(crate) mod links;
mod not_run;
mod progress;
pub(crate) mod providers;
mod quality;
mod safety;
pub(crate) mod versions;
pub use quality::quality_page;
mod screen;
mod shell;
mod text_fire;
pub(crate) use screen::Stripper;
pub(crate) use writer::{mask_secrets, screen_digest};
pub(crate) mod writer;

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use term_contracts::automation::AutomationRuleSnapshot;
use term_contracts::automation::{
    clip_detail, clip_for_event, contains_ignore_ascii_case, limits, AutomationAction,
    AutomationAiConfigResult, AutomationAiSetParams, AutomationAudit, AutomationChange,
    AutomationChangedPayload, AutomationDisposition, AutomationHistoryPage, AutomationListResult,
    AutomationReviewStatus, AutomationRule, AutomationSafetyDecision, AutomationSpec,
    AutomationStatus, AutomationTarget, AutomationTargetPhase, AutomationTargetState,
    AutomationTrigger, AutomationUpdateParams,
};
use term_contracts::automation::{AutomationFireReceipt, AutomationFireStatus};
use term_contracts::error::{ErrorCode, RpcError};
use term_contracts::ids::{
    AutomationId, ProcessIdentity, RequestId, SessionId, ViewId, WorkloadId,
};
use term_contracts::launch::LaunchMode;
use term_contracts::rpc::RpcEventKind;
use term_contracts::snapshot::AgentUsageLimits;
use term_contracts::state::WorkloadState;

use crate::scheduled_commands::{actor_for, wall_now_ms};
use crate::sessions::SessionEntry;
use crate::state::DaemonState;

use decide::{Due, GuardFacts, SessionClock, TargetClock};
use inject::DELIVERY_UNCONFIRMED;
use screen::{SessionWatch, Typed, WatchFacts};

pub use inject::{type_text, TypeError};
pub use writer::{get as ai_get, models as ai_models, test as ai_test};

/// 엔진 틱.
const TICK: Duration = Duration::from_millis(500);

static WATCHES: Mutex<Option<HashMap<SessionId, SessionWatch>>> = Mutex::new(None);
static ENGINE: Mutex<Option<Engine>> = Mutex::new(None);

fn watches() -> MutexGuard<'static, Option<HashMap<SessionId, SessionWatch>>> {
    WATCHES.lock().unwrap_or_else(|p| p.into_inner())
}

fn engine() -> MutexGuard<'static, Option<Engine>> {
    ENGINE.lock().unwrap_or_else(|p| p.into_inner())
}

// ---------------------------------------------------------------------------
// 관찰 입구(다른 모듈이 부른다)

/// 살아 있는 출력 청크(`NotifySink::emit`, actor 루프 스레드).
pub fn note_output(state: &DaemonState, session: &Arc<SessionEntry>, bytes: &[u8]) {
    let now = state.now_ms();
    with_watch(session, |watch| watch.on_output(now, bytes));
}

/// 세션의 감시에 `f`를 적용한다(없으면 만든다). 출력 청크마다 불리므로 이미 있는
/// 감시는 키를 복제하지 않고 찾는다.
fn with_watch(session: &SessionEntry, f: impl FnOnce(&mut SessionWatch)) {
    let mut guard = watches();
    let map = guard.get_or_insert_with(HashMap::new);
    if let Some(watch) = map.get_mut(&session.session_id) {
        f(watch);
        return;
    }
    f(map
        .entry(session.session_id.clone())
        .or_insert_with(|| SessionWatch::new(session.workload_id.clone())));
}

/// 크기 기록(`NotifySink::emit`). 세션의 첫 기록은 처음 크기다.
pub fn note_resize(state: &DaemonState, session: &Arc<SessionEntry>, cols: u16, rows: u16) {
    let now = state.now_ms();
    with_watch(session, |watch| watch.on_resize(now, cols, rows));
}

/// `session.input`으로 전달된 입력(쓰기 성공 뒤). 사람이 친 것만 센다. 감시는 출력·
/// 크기 기록이 만든다 — 세션을 걷은 뒤 늦게 온 입력이 끝난 세션의 감시를 되살리지 않게.
pub fn note_client_input(state: &DaemonState, session: &Arc<SessionEntry>, data: &[u8]) {
    let now = state.now_ms();
    if let Some(watch) = watches()
        .as_mut()
        .and_then(|map| map.get_mut(&session.session_id))
    {
        watch.on_client_input(now, data);
    }
}

pub(crate) fn note_focus_left(session: &SessionEntry) {
    if let Some(watch) = watches()
        .as_ref()
        .and_then(|map| map.get(&session.session_id))
    {
        watch.on_focus_left();
    }
}

/// CLI hook이 이 workload의 승인 요청을 알렸다.
pub fn note_approval_request(state: &DaemonState, workload_id: &WorkloadId) {
    let now = state.now_ms();
    if let Some(watch) = watches()
        .get_or_insert_with(HashMap::new)
        .values_mut()
        .find(|watch| &watch.workload_id == workload_id)
    {
        watch.on_approval_request(now);
    }
}

/// CLI hook이 이 workload의 응답이 끝났다고 알렸다(`Stop`).
pub fn note_agent_stop(state: &DaemonState, workload_id: &WorkloadId) {
    let now = state.now_ms();
    if let Some(watch) = watches()
        .get_or_insert_with(HashMap::new)
        .values_mut()
        .find(|watch| &watch.workload_id == workload_id)
    {
        watch.on_agent_stop(now);
    }
}

/// CLI hook이 이 workload에 프롬프트가 제출됐다고 알렸다(`UserPromptSubmit`).
pub fn note_agent_prompt(state: &DaemonState, workload_id: &WorkloadId) {
    let now = state.now_ms();
    if let Some(watch) = watches()
        .get_or_insert_with(HashMap::new)
        .values_mut()
        .find(|watch| &watch.workload_id == workload_id)
    {
        watch.on_agent_prompt(now);
    }
}

/// 이 세션에 대신 입력할 차례를 잡는다(예약 명령).
/// 막는 이유(사람이 치는 중·치다 만 줄·승인 메뉴·확인 대기·방금 다른 쓰기 …)가 없으면
/// 같은 잠금 안에서 "치기 시작함"으로 적고 시도 시각을 돌려준다 — 살핀 뒤 적기 전의
/// 틈으로 두 쓰기가 함께 지나 한 줄에 섞이지 않게(적은 시각이 다른 쓰기를 쉬는 시간
/// 동안 막는다). 그 앞의 화면은 지난 일이 된다 — 이 입력에 대한 반응(비밀번호 칸
/// 등)만 다음 판정에 쓴다. `initializing`·`user-typing`·`cooldown`은 곧 풀리는 이유다.
pub fn claim_injection(
    state: &DaemonState,
    session_id: &SessionId,
    submitted: bool,
) -> Result<u64, &'static str> {
    claim_injection_inner(state, session_id, submitted, false, true)
}

fn claim_delegated_injection(
    state: &DaemonState,
    session_id: &SessionId,
    submitted: bool,
) -> Result<u64, &'static str> {
    let now = state.now_ms();
    let mut guard = watches();
    let map = guard.get_or_insert_with(HashMap::new);
    if !map.contains_key(session_id) {
        let workload_id = state
            .session(session_id)
            .map(|session| session.workload_id.clone())
            .ok_or("session-gone")?;
        map.insert(session_id.clone(), SessionWatch::new(workload_id));
    }
    let watch = map.get_mut(session_id).ok_or("session-gone")?;
    // 같은 밀리초에 잡힌 두 차례를 구별한다(위 `claim_injection_inner`와 같은 이유).
    let attempt = watch
        .last_injected_ms
        .map_or(now, |at| now.max(at.saturating_add(1)));
    watch.claim_delegated(attempt, submitted)?;
    Ok(attempt)
}

/// 출력이 아직 없어도 커널의 줄 입력 큐에 안전하게 맡길 수 있는 셸만 첫 출력 전 입력을 허용한다.
/// 셸이 앞에 있는지는 부르는 쪽이 확인하고, 미읽기 글자나 비정규 입력 모드는 허용하지 않는다.
pub fn claim_shell_injection(
    state: &DaemonState,
    actor: &term_pty::actor::SessionActorHandle,
    session_id: &SessionId,
    submitted: bool,
) -> Result<u64, &'static str> {
    claim_injection_inner(
        state,
        session_id,
        submitted,
        shell_input_can_queue(actor),
        false,
    )
}

#[cfg(unix)]
fn shell_input_can_queue(actor: &term_pty::actor::SessionActorHandle) -> bool {
    actor
        .input_side()
        .is_some_and(|side| side.canonical && side.pending == 0)
}

#[cfg(not(unix))]
fn shell_input_can_queue(_actor: &term_pty::actor::SessionActorHandle) -> bool {
    false
}

fn claim_injection_inner(
    state: &DaemonState,
    session_id: &SessionId,
    submitted: bool,
    can_queue_before_output: bool,
    // 자동 입력 규칙의 차례인가(셸 명령·팔레트는 `false`).
    rule: bool,
) -> Result<u64, &'static str> {
    let now = state.now_ms();
    let mut guard = watches();
    let watch = match guard.as_mut().and_then(|map| map.get_mut(session_id)) {
        Some(watch) => watch,
        None if can_queue_before_output => {
            let workload_id = state
                .session(session_id)
                .map(|session| session.workload_id.clone())
                .ok_or("session-gone")?;
            guard
                .get_or_insert_with(HashMap::new)
                .entry(session_id.clone())
                .or_insert_with(|| SessionWatch::new(workload_id))
        }
        None => return Err("initializing"),
    };
    if watch.last_output_ms.is_none() && !can_queue_before_output {
        return Err("initializing");
    }
    let guards = if rule {
        rule_guards(watch)
    } else {
        prompt_guards(watch)
    };
    if let Some(reason) = decide::guard(
        &GuardFacts {
            line_dirty: watch.line_dirty,
            // 다른 규칙·예약이 방금 쳤으면 잇달아 치지 않는다.
            last_fired: watch.last_fired_ms(now),
            ..guards
        },
        now,
    ) {
        return Err(reason);
    }
    // 같은 밀리초에 잡힌 두 차례를 구별한다 — 쓰는 동안의 소유권은 "시도 시각이 그대로인지"로
    // 본다(`block_after_claim`). 시각이 겹치면 두 쓰기가 한 줄에 섞인다.
    let attempt = watch
        .last_injected_ms
        .map_or(now, |at| now.max(at.saturating_add(1)));
    watch.on_injected(attempt, submitted);
    Ok(attempt)
}

fn prompt_guards(watch: &mut SessionWatch) -> GuardFacts {
    GuardFacts {
        user_input_at: watch.last_user_input_ms,
        approval_requested: watch.approval_requested_ms.is_some(),
        agent_waiting: watch.agent_status.as_deref() == Some("waiting"),
        screen_block: watch.screen_block(),
        ..GuardFacts::default()
    }
}

/// 자동 입력 규칙의 가드 — 에이전트가 응답을 만들거나 도구를 돌리는 중이면 지금 치면
/// 차례 중간에 끼어든다(CLI는 다음 메시지로 줄 세우거나 섞는다). 틱의 결정 시점에만
/// 보던 검사를 차례를 잡는 순간·청크 사이·Enter 직전·초안 적용에도 되풀이한다. 셸 명령
/// (예약·팔레트)은 앞 그룹이 셸인지로 이미 가리므로 이 검사를 더하지 않는다.
fn rule_guards(watch: &mut SessionWatch) -> GuardFacts {
    GuardFacts {
        agent_busy: watch.agent_status.as_deref() == Some("busy"),
        ..prompt_guards(watch)
    }
}

/// 차례를 잡은 뒤에도 글자와 Enter 사이에 새 물음이 뜰 수 있다. 이 시도가 만든
/// 쿨다운과 편집 중인 초안은 제외하고, PTY에 쓸 때마다 다시 살핀다.
fn block_after_claim(
    session_id: &SessionId,
    attempt_ms: u64,
    now: u64,
    rule: bool,
) -> Option<&'static str> {
    let mut guard = watches();
    let Some(watch) = guard.as_mut()?.get_mut(session_id) else {
        return Some("initializing");
    };
    if watch.last_user_input_ms.is_some_and(|at| at >= attempt_ms) {
        return Some("user-typing");
    }
    if watch.last_injected_ms.is_some_and(|at| at != attempt_ms) {
        return Some("cooldown");
    }
    decide::guard(
        &if rule {
            rule_guards(watch)
        } else {
            prompt_guards(watch)
        },
        now,
    )
}

/// 대신 친 글자는 들어갔는데 Enter를 치지 못했다 — 보내지 않은 글자가 줄에 남았다.
/// 끝난 차례에 대한 답은 아니다. 다음 대신 입력은 사람이 그 줄을 보내거나 지울 때까지 기다린다.
fn note_left_unsent(session_id: &SessionId) {
    if let Some(watch) = watches().as_mut().and_then(|map| map.get_mut(session_id)) {
        watch.on_left_unsent();
    }
}

/// 대신 입력한 것이 터미널에 닿았다(`attempt_ms`는 `claim_injection`이 준 시각).
/// 쓰지 못한 시도는 부르지 않는다 — 끝난 차례에 대한 답이 아니다. `done_ms`는 다 쓴 시각이다.
fn note_delivered(
    attempt_ms: u64,
    done_ms: u64,
    session_id: &SessionId,
    submitted: bool,
    typed: Typed,
) {
    if let Some(watch) = watches()
        .get_or_insert_with(HashMap::new)
        .get_mut(session_id)
    {
        watch.on_delivered(attempt_ms, submitted, typed);
        if submitted {
            watch.on_submitted(attempt_ms, done_ms);
        }
    }
}

/// 종료 요청을 수락할 때 PTY 쓰기와 결과 적용이 확인하는 세션별 세대를 회수한다.
/// 프로세스가 아직 살아 있을 수 있으므로 입력줄 보호와 관찰 상태는 종료 훅에서 걷는다.
pub(crate) fn stop_session_writes(session_id: &SessionId) {
    if let Some(engine) = engine().as_mut() {
        engine.cancel_session(session_id);
    }
}

/// 자연 종료와 강제 종료 모두 여기서 정리한다.
pub fn forget_session(session_id: &SessionId) {
    links::forget_session(session_id);
    if let Some(engine) = engine().as_mut() {
        engine.cancel_session(session_id);
        engine.unsent_lines.remove(session_id);
    }
    watches()
        .get_or_insert_with(HashMap::new)
        .remove(session_id);
}

fn bracketed_paste(session_id: &SessionId) -> bool {
    watches()
        .as_ref()
        .and_then(|map| map.get(session_id))
        .is_some_and(|watch| watch.bracketed_paste)
}

/// 화면을 바꾼 마지막 출력과 사람이 직접 친 마지막 입력의 시각 — 대신 친 글자 뒤에
/// Enter를 칠 때를 가린다(`inject`).
fn output_and_input_times(session_id: &SessionId) -> (Option<u64>, Option<u64>) {
    watches()
        .as_ref()
        .and_then(|map| map.get(session_id))
        .map_or((None, None), |watch| {
            (watch.last_output_ms, watch.last_user_input_ms)
        })
}

/// 화면에 보인 글자가 나온 마지막 시각 — 크기 변경 뒤의 다시 그리기도 포함한다.
/// 에코 대기(`inject`)가 "출력으로 세지 않는 다시 그리기" 때문에 눈먼 채 상한에 닿지 않게 한다.
fn last_drawn_ms(session_id: &SessionId) -> Option<u64> {
    watches()
        .as_ref()
        .and_then(|map| map.get(session_id))
        .and_then(|watch| watch.last_drawn_ms)
}

// ---------------------------------------------------------------------------
// 엔진 상태

#[derive(Default)]
struct Engine {
    // AI가 글자만 쓰고 Enter 전에 중단한 줄. 규칙을 바꾸거나 지워도 같은
    // 터미널의 다른 자동 입력이 그 글자까지 제출해서는 안 된다.
    unsent_lines: HashMap<SessionId, u64>,
    previews: HashMap<String, Arc<context::Ticket>>,
    preview_orders: context::PreviewOrders,
    paused: bool,
    publishing: Option<AutomationId>,
    // Freeze scheduling and review changes during the field audit write.
    // Unlike publication, this must not cancel in-flight canary jobs.
    editing_fields: Option<AutomationId>,
    routes: HashMap<AutomationId, versions::rollout::Route>,
    loaded: bool,
    rules: Vec<RuleRt>,
    // 실행할 글이나 권한은 저장하지 않는다. 다음 틱에 조건을 다시 만족하는 터미널의 순서만 남긴다.
    waiting_writers: Vec<SessionId>,
    // 저장 시각은 상태 갱신에도 바뀐다. 설정 변경만 별도 버전으로 구분한다.
    rule_revisions: HashMap<AutomationId, String>,
    // 상위 64비트는 SQLite에서 시작마다 예약한다. 하위 64비트는 엔진 잠금 안에서만 증가한다.
    execution_epoch: u64,
    recovered_approvals: HashMap<AutomationId, term_contracts::automation::AutomationRecovery>,
    execution_revisions: HashMap<AutomationId, String>,
    // 실행을 예약한 요청만 기록한다. 데몬 재시작 시에는 규칙 버전도 새로 발급한다.
    fire_requests: HashMap<RequestId, (AutomationId, String)>,
    // 설정·대상 수명과 별도로, 다른 규칙도 공유하는 터미널별 마지막 AI 실행 세대.
    latest_ai: HashMap<SessionId, u64>,
    /// 터미널마다 알린 마지막 초안(알린 규칙·시각) — 사람이 그 터미널에서 보낼 때까지 다른 규칙은 또
    /// 알리지 않는다(한 차례에 초안 하나).
    drafted: HashMap<SessionId, (AutomationId, u64)>,
    /// 최근 변화(최신 먼저).
    history: Arc<VecDeque<AutomationChangedPayload>>,
    history_revision: String,
    history_days: u32,
    next_history_sweep: u64,
}

/// 저장할 규칙 상태 — 엔진 잠금 안에서, 바뀐 순서 그대로 넣는다.
static PERSIST_QUEUE: Mutex<Vec<PendingRule>> = Mutex::new(Vec::new());
static HISTORY_PENDING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static HISTORY_QUEUE: Mutex<Vec<AutomationChangedPayload>> = Mutex::new(Vec::new());
/// 저장은 한 흐름씩 넣은 순서대로 한다 — 틱·RPC·쓰기 스레드가 같은 규칙을 거의
/// 함께 바꿔도 늦은 상태(재개)를 이른 상태(끝남)가 저장소에서 덮지 않게.
static PERSIST_WRITER: Mutex<()> = Mutex::new(());

impl Engine {
    fn execution_revision(&self, id: &AutomationId) -> Option<String> {
        self.rule_revisions.get(id)?;
        Some(
            self.execution_revisions
                .get(id)
                .cloned()
                .unwrap_or_else(|| (u128::from(self.execution_epoch) << 64).to_string()),
        )
    }

    fn check_execution_revision(&self, id: &AutomationId, expected: &str) -> Result<(), RpcError> {
        if self.execution_revision(id).as_deref() != Some(expected) {
            return Err(rejected(
                ErrorCode::RevisionConflict,
                "automation execution changed",
                "automation_execution_changed",
            ));
        }
        Ok(())
    }

    fn versioned(&self, rule: AutomationRule) -> AutomationRuleSnapshot {
        let rule_revision = self.rule_revisions.get(&rule.rule_id).cloned();
        let fire_generation = rule.spec.writer.as_ref().map(|_| {
            let ready = rule.targets.iter().filter(|t| {
                !matches!(
                    t.phase,
                    AutomationTargetPhase::Paused | AutomationTargetPhase::Done
                ) && t.in_flight != Some(true)
            });
            latest_generation(&self.latest_ai, ready.map(|t| &t.session_id))
        });
        // 한 글 규칙은 규칙의 전송 세대를 싣는다(`text_fire`).
        let fire_generation = fire_generation.or_else(|| {
            Some(text_fire::generation(
                &self.execution_revisions,
                self.execution_epoch,
                &rule.rule_id,
            ))
        });
        AutomationRuleSnapshot {
            execution_revision: self.execution_revision(&rule.rule_id),
            recovered_approval: self.recovered_approvals.get(&rule.rule_id).copied(),
            rule,
            rule_revision,
            fire_generation,
            applied_draft_key: None,
            call_budget: None,
        }
    }

    fn cancel_session(&mut self, session_id: &SessionId) {
        self.latest_ai.remove(session_id);
        for target in self
            .rules
            .iter_mut()
            .flat_map(|rt| rt.targets.iter_mut().chain(&mut rt.parked))
        {
            if &target.session_id != session_id {
                continue;
            }
            // live_terminals()가 종료 직전의 목록이어도 대기 중인 ID를 소비할 수 없다.
            if target.pending.take().is_some() {
                target.review = None;
                target.reason = Some(AI_SESSION_ENDED);
            }
            if matches!(
                target.fire_state,
                FireState::Running | FireState::ReviewOnly
            ) {
                // 실행 소유권을 거두는 순간에 원인을 고정한다. 다음 틱의 대상 목록은
                // 이미 새 터미널로 바뀌었을 수 있다.
                target.fire_state = if target.reason == Some(AI_WRITING)
                    || target.review == Some(AutomationReviewStatus::Approved)
                {
                    FireState::SessionEnded
                } else {
                    FireState::Cancelled
                };
            }
        }
    }

    fn remove_rule(&mut self, rule_id: &AutomationId) -> Option<RuleRt> {
        let index = self.rules.iter().position(|rt| &rt.rule.rule_id == rule_id);
        let removed = index.map(|i| self.rules.remove(i));
        self.rule_revisions.remove(rule_id);
        self.execution_revisions.remove(rule_id);
        self.recovered_approvals.remove(rule_id);
        self.routes.remove(rule_id);
        release_draft_owner(&mut self.drafted, rule_id);
        removed
    }

    /// 엔진 잠금 안에서: 변화를 기록하고 저장할 상태를 바뀐 순서대로 줄 세운다.
    fn commit(&mut self, out: &mut Outbox) {
        versions::rollout::observe(self, out);
        // 스레드를 띄우기 전, 대상의 실행 중 전이와 같은 잠금에서 소유권을 정한다.
        for job in &mut out.fires {
            if let Some(ai) = &mut job.writer {
                ai.request.generation = next_generation();
                self.latest_ai
                    .insert(job.session_id.clone(), ai.request.generation);
            }
        }
        self.record(&out.events);
        HISTORY_QUEUE
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .extend(out.events.iter().cloned());
        if !out.persist.is_empty() {
            PERSIST_QUEUE
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .append(&mut out.persist);
        }
    }

    fn record(&mut self, events: &[AutomationChangedPayload]) {
        if events.is_empty() {
            return;
        }
        self.history_revision = uuid::Uuid::new_v4().to_string();
        let history = Arc::make_mut(&mut self.history);
        for event in events {
            // 일반 시계 갱신과 다른 터미널의 출력은 중단 요청을 무효화하지 않는다.
            if matches!(
                event.change,
                AutomationChange::Created
                    | AutomationChange::Updated
                    | AutomationChange::Paused
                    | AutomationChange::Fired
                    | AutomationChange::Failed
                    | AutomationChange::Ended
            ) && (self.rule_revisions.contains_key(&event.rule_id)
                // 한 글 규칙도 센다 — 지금 보내기가 누를 때 본 값과 견준다(`text_fire`). 지운 규칙은 세지 않는다.
                || self
                    .rules
                    .iter()
                    .any(|rt| rt.rule.rule_id == event.rule_id))
            {
                let version =
                    (u128::from(self.execution_epoch) << 64) | u128::from(next_generation());
                self.execution_revisions
                    .insert(event.rule_id.clone(), version.to_string());
                if event.audit.is_some() {
                    self.recovered_approvals.remove(&event.rule_id);
                }
            }
            history.push_front(event.clone());
        }
        history.truncate(limits::HISTORY_RETAINED);
    }

    fn live_rules(&self) -> usize {
        self.rules
            .iter()
            .filter(|rt| rt.rule.status != AutomationStatus::Ended)
            .count()
    }

    fn writing_sessions(&self) -> HashSet<SessionId> {
        self.rules
            .iter()
            .flat_map(|rt| &rt.targets)
            .filter(|t| t.in_flight())
            .map(|t| t.session_id.clone())
            .collect()
    }

    // 수동 실행은 예약부터 결과 정리까지 해당 세션을 차지한다. 실행 틱만
    // 기다리면 그 사이 사용자 입력으로 앞선 작성이 취소돼도 후속 요청이 살아남는다.
    fn other_writers(&self, rule_id: &AutomationId) -> HashSet<SessionId> {
        self.rules
            .iter()
            .filter(|rt| &rt.rule.rule_id != rule_id)
            .flat_map(|rt| rt.targets.iter().chain(&rt.parked))
            .filter(|t| t.in_flight() || (t.fire_now && t.phase != AutomationTargetPhase::Done))
            .map(|t| t.session_id.clone())
            .collect()
    }

    fn check_unsent_lines(&mut self, facts: &HashMap<SessionId, WatchFacts>, out: &mut Outbox) {
        self.unsent_lines.retain(|session, at| {
            // 이번 틱이 읽은 화면이 쓰기 완료보다 앞설 수도 있다. 단순히 줄이
            // 깨끗해 보이거나 시간이 지났다는 이유로 차단을 풀지 않는다.
            !facts.get(session).is_some_and(|f| {
                !f.line_dirty
                    && f.last_user_input_ms
                        .max(f.last_injected_ms)
                        .is_some_and(|input| input > *at)
            })
        });
        out.unsent_lines.extend(self.unsent_lines.keys().cloned());
    }

    fn superseded(&self, job: &FireJob) -> bool {
        job.writer.as_ref().is_some_and(|ai| {
            self.latest_ai
                .get(&job.session_id)
                .is_some_and(|&current| current != ai.request.generation)
        })
    }

    // 같은 대상 세대에서 새 작업이 시작됐을 수 있다. 이전 응답은 대상 상태를
    // 건드리지 않고 검토 안내만 남긴다. 삭제된 규칙에는 알림도 만들지 않는다.
    fn notify_superseded(&self, job: &FireJob, out: &mut Outbox) {
        if let Some(rt) = self.rules.iter().find(|rt| rt.rule.rule_id == job.rule_id) {
            out.event(
                &rt.rule,
                AutomationChange::Held,
                Some(&job.session_id),
                Some("ai-request-superseded"),
                None,
            );
        }
    }

    fn wants_fire(&self, job: &FireJob, now: u64, wall: u64) -> bool {
        self.wants_job(job, now, wall, false)
    }

    fn wants_job(&self, job: &FireJob, now: u64, wall: u64, composing: bool) -> bool {
        if self.superseded(job)
            || job.writer.as_ref().is_some_and(|ai| ai.request.cancelled())
            || self.unsent_lines.contains_key(&job.session_id)
        {
            return false;
        }
        if self.paused {
            return false;
        }
        if let Some(route) = self.routes.get(&job.rule_id) {
            if !route.accepts(job)
                || (self.publishing.as_ref() == Some(&job.rule_id)
                    && route.selected(&job.session_id))
            {
                return false;
            }
        }
        self.rules.iter().any(|rt| {
            let required = match rt.rule.status {
                AutomationStatus::Active => FireState::Running,
                AutomationStatus::Paused if composing && job.writer.is_some() => {
                    FireState::ReviewOnly
                }
                _ => return false,
            };
            rt.rule.rule_id == job.rule_id
                && !end_time_reached(&rt.rule.spec, wall)
                && job.writer.as_ref().is_none_or(|ai| {
                    ai.config_generation == AI_CONFIG_GENERATION.load(Ordering::Relaxed)
                })
                && rt.targets.iter().any(|t| {
                    t.session_id == job.session_id
                        && t.generation == job.generation
                        && t.fire_state == required
                        && t.phase != AutomationTargetPhase::Done
                        && t.phase != AutomationTargetPhase::Paused
                        && (t.quota_hold_until <= now
                            || job.writer.as_ref().is_none_or(|ai| ai.forced))
                })
        })
    }
}

fn release_draft_owner(
    drafted: &mut HashMap<SessionId, (AutomationId, u64)>,
    rule_id: &AutomationId,
) {
    drafted.retain(|_, (owner, _)| owner != rule_id);
}

fn invalidate_priority_conflicts(
    engine: &mut Engine,
    changed: &AutomationId,
    now: u64,
    out: &mut Outbox,
) {
    let sessions: HashSet<SessionId> = engine
        .rules
        .iter()
        .find(|rt| &rt.rule.rule_id == changed)
        .into_iter()
        .flat_map(|rt| rt.targets.iter().chain(&rt.parked))
        .map(|target| target.session_id.clone())
        .collect();
    for rt in &mut engine.rules {
        if &rt.rule.rule_id == changed
            || rt.rule.status == AutomationStatus::Ended
            || rt.rule.spec.writer.is_none()
        {
            continue;
        }
        let mut invalidated = false;
        for target in rt
            .targets
            .iter_mut()
            .chain(&mut rt.parked)
            .filter(|target| sessions.contains(&target.session_id))
        {
            target.pending = None;
            if target.review != Some(AutomationReviewStatus::Partial) {
                target.review = None;
            }
            target.fire_state = FireState::Idle;
            target.armed_owner = None;
            target.armed_generation = None;
            target.generation = next_generation();
            target.rearm(now, &rt.rule.spec.trigger);
            invalidated = true;
        }
        if invalidated {
            engine
                .rule_revisions
                .insert(rt.rule.rule_id.clone(), uuid::Uuid::new_v4().to_string());
            out.event(
                &rt.rule,
                AutomationChange::Updated,
                None,
                Some("priority-changed"),
                None,
            );
        }
    }
    engine
        .drafted
        .retain(|session, _| !sessions.contains(session));
}

fn edit_invalidates_cached_draft(current: &AutomationSpec, next: &AutomationSpec) -> bool {
    current.target != next.target || target_settings(current) != target_settings(next)
}

struct RuleRt {
    /// 정의·상태(대상 목록은 비워 둔다 — 목록 응답에서 채운다).
    rule: AutomationRule,
    targets: Vec<TargetRt>,
    /// 모든 터미널 규칙에서 잠깐 조건(AI CLI 필터)을 벗어난 살아 있는 터미널의 진행 —
    /// 에이전트 표시가 한 번 깜빡여도 멈춤·횟수·시계가 처음으로 돌아가지 않게 맡아 둔다.
    parked: Vec<TargetRt>,
}

/// 이름과 대상 목록은 터미널 하나가 무엇을 언제 보낼지에 영향을 주지 않는다.
fn target_settings(spec: &AutomationSpec) -> AutomationSpec {
    let mut settings = spec.clone();
    settings.name.clear();
    if let AutomationTarget::Sessions { session_ids } = &mut settings.target {
        session_ids.clear();
    }
    if let Some(agents) = &mut settings.agents {
        agents.sort_unstable();
        agents.dedup();
    }
    if let Some(writer) = &mut settings.writer {
        writer.continuous.get_or_insert(false);
        writer.suggest_commits = Some(spec.commits_enabled());
        writer.delegate_commits = None;
    }
    settings.max_fires = spec.effective_max_fires();
    // 저장된 기존 규칙의 필드 생략과 화면이 본다는 false를 같은 직접 전송으로 비교한다.
    settings.protected = Some(spec.protected.unwrap_or(false));
    // FULL ACCESS도 전송 동작을 바꾼다 — 켜고 끄면 대상을 새로 세운다.
    settings.full_access = Some(spec.full_access.unwrap_or(false));
    settings.submit |= spec.full_access == Some(true);
    // 옛 설정(직접 입력하면 멈춤·다시 시작)은 읽기만 하고 쓰지 않는다 — 바꿔도 다시 시작하지 않는다.
    settings.pause_on_user_input = false;
    settings.resume_after_input_ms = None;
    settings
}

impl RuleRt {
    fn pause(&mut self) -> Result<(), RpcError> {
        self.pause_writes(false)
    }

    fn pause_writes(&mut self, keep_drafts: bool) -> Result<(), RpcError> {
        if self.rule.status == AutomationStatus::Ended {
            return Err(RpcError::new(
                ErrorCode::InvalidState,
                "the rule has ended — resume or edit it instead",
            ));
        }
        self.rule.status = AutomationStatus::Paused;
        for target in self.targets.iter_mut().chain(&mut self.parked) {
            target.write_permit = None;
            target.clear_context();
            // 입력 직전까지 검사하는 실행 권한을 여기서 회수한다. 쓰기 결과가
            // 돌아오기 전에는 이미 입력됐는지 알 수 없어 영수증을 확정하지 않는다.
            if matches!(
                target.fire_state,
                FireState::Running | FireState::ReviewOnly
            ) && target.reason == Some(AI_WRITING)
            {
                target.fire_state = if keep_drafts {
                    FireState::ReviewOnly
                } else {
                    FireState::Stopping
                };
            }
            target.settle_manual_fire(AutomationFireStatus::Unconfirmed);
            target.fire_now = false;
            // 중단 전에 다른 창에서 보낸 승인 요청은 재개 뒤에도 받지 않는다.
            if let Some(pending) = &mut target.pending {
                pending.id = uuid::Uuid::new_v4().to_string();
            }
            if target.fire_state == FireState::Running {
                target.fire_state = FireState::Cancelled;
            }
        }
        Ok(())
    }

    fn edit_spec(&mut self, spec: AutomationSpec, now: u64) {
        let reviving = self.rule.status == AutomationStatus::Ended;
        if reviving || target_settings(&self.rule.spec) != target_settings(&spec) {
            self.targets.clear();
            self.parked.clear();
        } else if let AutomationTarget::Sessions { session_ids } = &spec.target {
            // 검증을 통과한 터미널을 선택 순서대로 둔다. 기존 전송과 인계 예약은
            // 같은 generation을 가리키고 새로 선택한 터미널만 처음부터 시작한다.
            let mut previous = std::mem::take(&mut self.targets);
            self.targets = session_ids
                .iter()
                .map(
                    |id| match previous.iter().position(|t| &t.session_id == id) {
                        Some(index) => previous.swap_remove(index),
                        None => TargetRt::attached(id.clone(), now, &spec.trigger),
                    },
                )
                .collect();
        }
        if reviving {
            self.rule.status = AutomationStatus::Active;
        }
        self.rule.ended_reason = None;
        self.rule.spec = spec;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FireState {
    Idle,
    Running,
    /// 취소한 작업이 결과를 돌려줄 때까지 새 보냄을 시작하지 않는다.
    Cancelled,
    /// 작성 중 원래 세션이 사라졌다. 같은 세대의 쓰기 결과만 정리할 수 있다.
    SessionEnded,
    /// 사용자가 작성을 중단했다. 결과 정리 전에는 재개해도 이 요청을 다시 허용하지 않는다.
    Stopping,
    /// 이미 시작한 작성만 계속한다. 재개해도 이 작업에는 PTY 쓰기 권한을 돌려주지 않는다.
    ReviewOnly,
}

struct TargetRt {
    session_id: SessionId,
    phase: AutomationTargetPhase,
    reason: Option<&'static str>,
    fires: u32,
    clock: TargetClock,
    last_fired_wall: Option<u64>,
    last_pty_submitted: Option<bool>,
    next_fire_mono: Option<u64>,
    /// 이미 알린 보류 이유(같은 보류를 두 번 알리지 않는다).
    held_notified: Option<&'static str>,
    fire_state: FireState,
    // PTY 대기 중에도 취소할 수 있도록 대상만 쓰기 권한을 소유한다.
    write_permit: Option<Arc<()>>,
    handoff_claimed: bool,
    /// Until this daemon time the armed handoff saw the CLI's quota at or below its
    /// threshold. The handoff loop renews it every few seconds; it lapses when the
    /// reservation ends.
    quota_hold_until: u64,
    // A transferred target accepts input only in its explicitly selected CLI.
    handoff_agent: Option<String>,
    /// 진행 없음 검사: 지난번 보냄 직전의 작업 트리 지문과 연속으로 그대로였던 횟수.
    tree_fingerprint: Option<u64>,
    stalls: u32,
    /// "지금 보내기": 다음 틱에 조건·쉬는 시간을 건너뛰고 한 번 보낸다(안전장치는 그대로).
    context: Option<Arc<context::Ticket>>,
    fire_now: bool,
    armed_generation: Option<u64>,
    armed_owner: Option<WriterLease>,
    manual_fire: Option<AutomationFireReceipt>,
    interruption: Option<String>,
    // One pending or completed reviewed write per target. Never retain the edited text.
    draft_apply_key: Option<String>,
    /// 이 대상을 세운 차례(규칙을 고쳐 대상을 새로 세우면 바뀐다) — 그 전에 떠난 보냄의
    /// 결과를 새 대상의 것으로 세지 않는다.
    generation: u64,
    /// 이 대상이 따라온 AI CLI 루트 프로세스(모든 터미널 규칙: 새로 띄운 에이전트는 새 대상).
    agent_pid: Option<u32>,
    /// 맡아 둔 시각(`parked`에 있을 때).
    parked_at: u64,
    /// 멈춘 시각 — 초안으로 멈췄으면 이보다 뒤에 그 터미널에서 보낸 것이 있어야 다시 돈다.
    paused_at: u64,
    // 답이 오기 전에 입력줄이 바뀐 초안은 이후 출력이 없어도 검토가 필요하다.
    prompt_changed: bool,
    /// FULL ACCESS: 받은 AI 답을 터미널이 움직여 연달아 버린 수(입력이 닿으면 0으로).
    discard_streak: u32,
    /// 마지막으로 답한 승인 메뉴 — 답한 뒤에도 그대로면 간격을 늘린다(`approval`).
    answered_menu: approval::AnsweredMenu,
    review_draft: Option<draft::Draft>,
    /// 이 터미널에 AI가 써 보낸 최근 지시(다음 부름에 준다 — 오래된 것이 앞).
    ai_sent: Vec<writer::Sent>,
    report: Option<writer::Report>,
    waiting_output: Option<screen::OutputEpoch>,
    // A busy writer queue or a temporary provider failure can replace the
    // displayed reason and countdown without consuming this retry.
    no_step_retry_at: Option<u64>,
    duplicate_until: u64,
    /// 마지막 보냄이 실패한 이유(성공하면 지운다) — 쉬는 동안 실패를 그대로 보인다.
    last_failure: Option<&'static str>,
    /// 이유를 풀어 쓴 한 줄(AI 호출이 실패한 원인·멈춘 이유·끝낸 요약).
    detail: Option<String>,
    /// 승인 대기 중인 AI 입력. 승인 뒤 쓰기가 끝날 때까지 같은 작업을 보존한다.
    pending: Option<PendingReview>,
    /// Enter 없이 입력 줄에 남은 AI 부분 입력과 안전한 한 단계 되돌리기 정보.
    partial: Option<PartialInput>,
    /// 되돌린 부분 입력의 검토 ID. `partial`을 접어도 스냅샷은 이 ID를 계속 노출한다 —
    /// 응답을 유실한 되돌리기 요청이 갱신된 상태에서 자기 것임을 확인할 수 있어야 한다.
    /// `review`가 `Undone`일 때만 노출하므로 다른 검토 상태로 넘어가면 저절로 사라진다.
    undone_review_id: Option<String>,
    safety: Option<AutomationSafetyDecision>,
    review: Option<AutomationReviewStatus>,
}

struct PendingReview {
    original: Option<Box<FireJob>>,
    id: String,
    job: FireJob,
}

#[derive(Clone)]
struct PartialInput {
    audit: Option<AutomationAudit>,
    id: String,
    text: String,
    workload_id: WorkloadId,
    /// 이 시각 이후의 사용자 입력이 있으면 되돌리기가 사람의 글까지 지울 수 있다.
    since: u64,
    /// 부분 입력이 기록된 시각. 이후 다른 자동 입력이 있어도 되돌리지 않는다.
    at: u64,
}

/// 대상 차례 번호(프로세스 안에서 유일).
static TARGET_GENERATION: AtomicU64 = AtomicU64::new(1);

fn next_generation() -> u64 {
    TARGET_GENERATION.fetch_add(1, Ordering::Relaxed)
}

/// 조건을 잠깐 벗어난 터미널의 진행을 맡아 두는 시간 — 에이전트 표시의 깜빡임만
/// 넘긴다. 그보다 오래 빠졌으면 새 대상으로 돌아온다.
const PARK_TTL_MS: u64 = 30_000;

impl TargetRt {
    // 한 번 확정한 수동 실행을 다음 자동 실행이나 재시도로 덮어쓰지 않는다.
    fn settle_manual_fire(&mut self, status: AutomationFireStatus) {
        // 반복 중단·재개는 진행 중인 요청의 영수증을 덮지 않는다. apply_outcome이
        // 같은 세션·세대의 작업을 Idle로 돌리면서 최종 결과를 함께 확정한다.
        if matches!(self.fire_state, FireState::Stopping | FireState::ReviewOnly) {
            return;
        }
        if let Some(receipt) = &mut self.manual_fire {
            if receipt.status == AutomationFireStatus::Pending {
                receipt.status = status;
            }
        }
    }

    fn arm_now(&mut self) {
        // 다음 틱까지의 취소도 받는다. 같은 예약에 합쳐진 연속 누름은 취소를 되돌리지 않는다.
        if !self.fire_now {
            self.armed_generation = Some(next_generation());
            self.armed_owner = None;
            self.fire_now = true;
        }
    }

    fn in_flight(&self) -> bool {
        self.fire_state != FireState::Idle
    }

    fn attached(session_id: SessionId, now: u64, trigger: &AutomationTrigger) -> Self {
        TargetRt {
            session_id,
            phase: AutomationTargetPhase::Watching,
            reason: None,
            fires: 0,
            clock: TargetClock {
                attached_at: now,
                next_every_at: now.saturating_add(every_interval(trigger)),
                ..TargetClock::default()
            },
            last_fired_wall: None,
            last_pty_submitted: None,
            next_fire_mono: None,
            held_notified: None,
            answered_menu: approval::AnsweredMenu::default(),
            fire_state: FireState::Idle,
            write_permit: None,
            handoff_claimed: false,
            quota_hold_until: 0,
            handoff_agent: None,
            tree_fingerprint: None,
            stalls: 0,
            context: None,
            fire_now: false,
            armed_generation: None,
            armed_owner: None,
            manual_fire: None,
            interruption: None,
            draft_apply_key: None,
            generation: next_generation(),
            agent_pid: None,
            parked_at: 0,
            paused_at: 0,
            prompt_changed: false,
            discard_streak: 0,
            review_draft: None,
            ai_sent: Vec::new(),
            report: None,
            waiting_output: None,
            no_step_retry_at: None,
            duplicate_until: 0,
            last_failure: None,
            detail: None,
            pending: None,
            partial: None,
            undone_review_id: None,
            safety: None,
            review: None,
        }
    }

    fn accepts_agent(&self, spec: &AutomationSpec, agent: Option<&str>) -> bool {
        match self.handoff_agent.as_deref() {
            Some(selected) => agent == Some(selected),
            None => agent_matches(&spec.agents, agent),
        }
    }

    fn gone(session_id: SessionId) -> Self {
        TargetRt {
            session_id,
            phase: AutomationTargetPhase::Done,
            reason: Some("session-exited"),
            fires: 0,
            clock: TargetClock::default(),
            last_fired_wall: None,
            last_pty_submitted: None,
            next_fire_mono: None,
            held_notified: None,
            answered_menu: approval::AnsweredMenu::default(),
            fire_state: FireState::Idle,
            write_permit: None,
            handoff_claimed: false,
            quota_hold_until: 0,
            handoff_agent: None,
            tree_fingerprint: None,
            stalls: 0,
            context: None,
            fire_now: false,
            armed_generation: None,
            armed_owner: None,
            manual_fire: None,
            interruption: None,
            draft_apply_key: None,
            generation: next_generation(),
            agent_pid: None,
            parked_at: 0,
            paused_at: 0,
            prompt_changed: false,
            discard_streak: 0,
            review_draft: None,
            ai_sent: Vec::new(),
            report: None,
            waiting_output: None,
            no_step_retry_at: None,
            duplicate_until: 0,
            last_failure: None,
            detail: None,
            pending: None,
            partial: None,
            undone_review_id: None,
            safety: None,
            review: None,
        }
    }

    fn clear_context(&mut self) {
        if let Some(p) = self.context.take() {
            p.finish(None);
            self.fire_now = false;
        }
    }

    fn finish(&mut self, reason: &'static str) {
        self.interruption = None;
        if !self.in_flight() {
            // 쓰기를 시작하지 않은 예약이다 — 결과를 모르는 전송과 구분한다(not_run.rs).
            self.settle_manual_fire(AutomationFireStatus::NotRun);
        }
        self.clear_context();
        self.phase = AutomationTargetPhase::Done;
        self.reason = Some(reason);
        self.next_fire_mono = None;
        self.held_notified = None;
        self.pending = None;
        self.partial = None;
        self.undone_review_id = None;
        self.review = None;
    }

    fn pause_unsent(&mut self) {
        self.settle_manual_fire(AutomationFireStatus::Unconfirmed);
        self.fire_now = false;
        self.next_fire_mono = None;
        self.phase = AutomationTargetPhase::Paused;
        self.reason = Some("left-unsent");
    }

    /// 되돌리기가 끝났다 — 복구 상태를 접는다.
    ///
    /// `partial`을 남기면 `partial.is_some()`만 보는 쪽(수동 문맥·버전 공개·자동 롤아웃·
    /// 롤아웃 취소·예산 일시정지)이 되돌린 대상을 영영 "부분 입력 있음"으로 보고, 스냅샷은
    /// 되돌린 글과 검토 ID를 계속 노출한다. `review`가 `Undone`이면 `step_target`의 정리
    /// 분기(`review == Partial`)도 걸리지 않으므로 여기서 지운다.
    fn mark_undone(&mut self, now: u64, trigger: &AutomationTrigger, review_id: &str) {
        self.partial = None;
        self.undone_review_id = Some(review_id.to_string());
        self.phase = AutomationTargetPhase::Watching;
        self.reason = Some("undone");
        self.review = Some(AutomationReviewStatus::Undone);
        self.last_failure = None;
        self.fire_now = false;
        self.next_fire_mono = None;
        self.clock.fail_streak = 0;
        self.clock.last_failed = None;
        self.clock.retry_not_before = None;
        self.clock.reviewed_at = Some(now);
        if let AutomationTrigger::Every { interval_ms } = trigger {
            self.clock.next_every_at = now.saturating_add(*interval_ms);
        }
    }

    /// 한도 실패는 조건을 소비하지 않는다. 수동 실행에서 시작했어도 다음 정기 시각까지
    /// 미루지 않고, 사용자의 최근 입력 유예는 그대로 지킨다.
    fn make_retry_due(&mut self, now: u64, trigger: &AutomationTrigger) {
        match trigger {
            AutomationTrigger::Every { .. } => self.clock.next_every_at = now,
            AutomationTrigger::Idle { quiet_ms } => {
                self.clock.attached_at = now.saturating_sub(*quiet_ms);
            }
            _ => {}
        }
    }

    /// FULL ACCESS가 받은 답을 버렸을 때 다음 자동 호출 시각: 두 번째 연속 폐기부터 실패와 같은
    /// backoff(30초부터 두 배씩)를 둬 버릴 답에 유료 호출을 되풀이하지 않는다.
    fn discarded_reply(&mut self, at: u64) -> u64 {
        self.discard_streak = self.discard_streak.saturating_add(1);
        at.saturating_add(decide::backoff_ms(self.discard_streak).max(decide::OUTPUT_SETTLE_MS))
    }

    /// 재개: 멈춤·보류를 풀고 시계를 지금부터 다시 센다.
    fn rearm(&mut self, now: u64, trigger: &AutomationTrigger) {
        self.interruption = None;
        self.prompt_changed = false;
        self.discard_streak = 0;
        self.review_draft = None;
        if self.fire_state == FireState::ReviewOnly {
            self.fire_state = FireState::Stopping;
        }
        if self.phase == AutomationTargetPhase::Done {
            return;
        }
        self.phase = AutomationTargetPhase::Watching;
        self.reason = None;
        self.next_fire_mono = None;
        self.held_notified = None;
        self.clock.attached_at = now;
        self.clock.next_every_at = now.saturating_add(every_interval(trigger));
        self.clock.phrase_hit_at = None;
        self.clock.reviewed_at = None;
        self.clock.settle_until = None;
        self.waiting_output = None;
        self.no_step_retry_at = None;
        self.duplicate_until = 0;
        if let Some(report) = &mut self.report {
            report.wait_cursor = None;
        }
        // 사람이 다시 돌리라고 했다 — 다시 하기까지 쉬는 시간도 처음부터. 지난 보냄도 잊는다:
        // 되풀이 방지는 터미널의 마지막 입력 시각이 맡는다.
        self.clock.last_fired = None;
        self.clock.fail_streak = 0;
        self.clock.last_failed = None;
        self.clock.retry_not_before = None;
        // 진행 없음도 처음부터 — 사람이 손본 뒤 다시 돌린 것이다.
        self.tree_fingerprint = None;
        self.stalls = 0;
        self.clear_context();
        self.settle_manual_fire(AutomationFireStatus::Unconfirmed);
        self.fire_now = false;
        self.last_failure = None;
        self.detail = None;
        if self.pending.is_none() && self.partial.is_none() {
            self.safety = None;
        }
        if self.pending.is_some() {
            self.phase = AutomationTargetPhase::Paused;
            self.reason = Some(AI_APPROVAL);
            self.review = Some(AutomationReviewStatus::Pending);
        } else if self.partial.is_some() && self.review == Some(AutomationReviewStatus::Partial) {
            self.phase = AutomationTargetPhase::Paused;
            self.reason = Some("left-unsent");
        }
    }

    fn waiting_for_connection(&self) -> bool {
        matches!(
            self.phase,
            AutomationTargetPhase::Paused | AutomationTargetPhase::Watching
        ) && matches!(
            self.reason,
            Some(AI_AUTH | AI_REJECTED | AI_MAX_TOKENS | AI_QUOTA)
        )
    }

    /// AI 연결을 바꿨다: 연결 문제(키·요청)로 멈췄으면 다시 돌리고, AI를 부르지 못해 쉬는
    /// 중이면 쉬는 시간을 접어 곧 다시 부른다. 바뀐 것이 있으면 true.
    fn reconnect_ai(&mut self, now: u64, trigger: &AutomationTrigger) -> bool {
        if self.waiting_for_connection() {
            self.rearm(now, trigger);
            return true;
        }
        let resting = self.clock.fail_streak > 0
            && matches!(
                self.last_failure,
                Some(AI_ERROR | AI_EMPTY_REPLY | AI_RATE_LIMITED | AI_NOT_CONFIGURED)
            );
        if resting {
            self.clock.fail_streak = 0;
            self.clock.last_failed = None;
            self.clock.retry_not_before = None;
        }
        resting
    }

    #[cfg(test)]
    fn state(&self, now_mono: u64, now_wall: u64) -> AutomationTargetState {
        self.state_with_context(now_mono, now_wall, &HashMap::new())
    }

    // 연결을 바꾸면 이전 작성 요청은 wants_fire에서 무효가 된다. 검토 화면과
    // 승인·재생성도 같은 조건을 써야 승인할 수 없는 옛 제안이 남지 않는다.
    fn draft_stale(&self, context: &HashMap<SessionId, u64>) -> bool {
        self.prompt_changed
            || context
                .get(&self.session_id)
                .is_some_and(|&at| at > self.paused_at)
            || self
                .pending
                .as_ref()
                .and_then(|p| p.job.writer.as_ref())
                .is_some_and(|ai| {
                    ai.request.output_changed()
                        || ai.request.focus_changed()
                        || ai
                            .armed_owner
                            .as_ref()
                            .is_some_and(|lease| !lease.is_current())
                        || ai.config_generation != AI_CONFIG_GENERATION.load(Ordering::Relaxed)
                })
    }

    fn state_with_context(
        &self,
        now_mono: u64,
        now_wall: u64,
        context: &HashMap<SessionId, u64>,
    ) -> AutomationTargetState {
        AutomationTargetState {
            session_id: self.session_id.clone(),
            progress: self.report.as_ref().map(|r| r.progress(&self.ai_sent)),
            phase: self.phase,
            fires: self.fires,
            last_fired_at_ms: self.last_fired_wall,
            last_pty_submitted: self.last_pty_submitted,
            next_fire_at_ms: self
                .next_fire_mono
                .map(|at| now_wall.saturating_add(at.saturating_sub(now_mono))),
            reason_code: if self.fire_state == FireState::ReviewOnly
                && self.reason == Some(AI_WRITING)
            {
                Some("ai-review-writing".into())
            } else {
                self.reason.map(str::to_string)
            },
            // 풀어 쓴 한 줄은 AI 이유에만 붙는다(다른 이유로 바뀐 뒤 남은 것은 싣지 않는다).
            detail: self
                .reason
                .filter(|reason| reason.starts_with("ai-") && *reason != AI_WRITING)
                .and(self.detail.clone())
                .map(|value| {
                    if history::sensitive(
                        &value
                            .replace("invalid api key provided for this organization", "")
                            .replace("Invalid API key provided for this organization", ""),
                    ) {
                        "[redacted]".into()
                    } else {
                        value
                    }
                }),
            in_flight: self.in_flight().then_some(true),
            manual_fire: self.manual_fire.clone(),
            applied_draft_key: self
                .draft_apply_key
                .as_ref()
                .filter(|_| self.reason == Some("ai-draft-applied"))
                .cloned(),
            draft_preview: self
                .review_draft
                .as_ref()
                .filter(|_| self.reason == Some(CLI_DRAFT))
                .and_then(|draft| draft.preview.clone()),
            draft_id: self
                .review_draft
                .as_ref()
                .filter(|_| self.reason == Some(CLI_DRAFT))
                .map(|draft| draft.id.clone()),
            draft_stale: (matches!(self.reason, Some(CLI_DRAFT | AI_APPROVAL))
                && (self.draft_stale(context)
                    || self
                        .review_draft
                        .as_ref()
                        .is_some_and(draft::Draft::is_stale)))
            .then_some(true),
            pending_submit: self.pending.as_ref().map(|p| p.job.submit),
            fields_applied: self
                .pending
                .as_ref()
                .and_then(|p| p.original.as_ref().map(|_| true)),
            pending_text: self
                .pending
                .as_ref()
                .map(|p| p.job.text.clone())
                .or_else(|| self.partial.as_ref().map(|p| p.text.clone())),
            review_id: self
                .pending
                .as_ref()
                .map(|p| p.id.clone())
                .or_else(|| self.partial.as_ref().map(|p| p.id.clone()))
                .or_else(|| {
                    (self.review == Some(AutomationReviewStatus::Undone))
                        .then(|| self.undone_review_id.clone())
                        .flatten()
                })
                .or_else(|| self.interruption.clone()),
            safety: self
                .pending
                .as_ref()
                .and_then(|p| p.job.audit.as_ref()?.safety)
                .or(self.safety),
            review_status: self.review,
            config_version: None,
            risk_confirmation_required: self
                .pending
                .as_ref()
                .and_then(|p| versions::needs_confirmation(&p.job).then_some(true)),
            duplicate_proposal: self.pending.as_ref().map(|p| {
                p.job
                    .audit
                    .as_ref()
                    .and_then(|a| a.duplicate)
                    .unwrap_or(false)
            }),
        }
    }
}

fn every_interval(trigger: &AutomationTrigger) -> u64 {
    match trigger {
        AutomationTrigger::Every { interval_ms } => *interval_ms,
        _ => 0,
    }
}

/// 살아 있는 터미널 하나(틱 스냅샷).
struct Live {
    session_id: SessionId,
    workload_id: WorkloadId,
    mode: LaunchMode,
    agent: Option<String>,
    /// 감지된 AI CLI 루트 프로세스(진행 없음 검사가 작업 디렉터리를 여기서 읽는다).
    agent_pid: Option<u32>,
    /// 에이전트가 스스로 알린 상태(Claude 레지스트리 `busy`·`shell`·`idle`·`waiting`).
    agent_status: Option<String>,
    /// 에이전트의 대화를 안다(저장된 세션 id가 있다). 새로 띄웠거나 `/clear` 한 뒤
    /// 아직 아무 차례도 없는 에이전트는 모른다 — 이어 갈 응답이 없다.
    conversation_known: bool,
    /// 에이전트가 사용량 한도를 다 썼다고 알리면 그 한도가 풀리는 시각(데몬 단조 ms —
    /// 이미 지났을 수 있다). Claude 상태줄 연동이 알린다.
    limit_reset: Option<u64>,
    suspended: bool,
}

/// 다 쓴(100%) 사용량 한도 창이 풀리는 가장 늦은 시각을 데몬 단조 ms로.
fn limit_reset(limits: Option<&AgentUsageLimits>, now_mono: u64, now_wall: u64) -> Option<u64> {
    let limits = limits?;
    [limits.five_hour, limits.seven_day, limits.provider_window]
        .into_iter()
        .flatten()
        .filter(|window| window.used_percent >= 100)
        .map(|window| {
            window.resets_at_unix_ms.unwrap_or_else(|| {
                limits
                    .observed_at_unix_ms
                    .saturating_add(crate::handoff_rules::LIMIT_FRESH_MS)
            })
        })
        .max()
        .map(|reset| {
            if reset >= now_wall {
                now_mono.saturating_add(reset - now_wall)
            } else {
                now_mono.saturating_sub(now_wall - reset)
            }
        })
}

fn live_terminals(state: &DaemonState) -> Vec<Live> {
    let now_mono = state.now_ms();
    let now_wall = wall_now_ms();
    let entries: Vec<_> = state
        .workloads
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .values()
        .cloned()
        .collect();
    entries
        .iter()
        .filter_map(|entry| {
            let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            (guard.state == WorkloadState::Running && guard.actor.is_some() && !guard.finalized)
                .then(|| Live {
                    session_id: guard.session_id.clone(),
                    workload_id: guard.workload_id.clone(),
                    mode: guard.mode,
                    agent: guard.agent.as_ref().map(|agent| agent.agent.clone()),
                    agent_pid: guard.agent.as_ref().map(|agent| agent.pid),
                    agent_status: guard
                        .agent
                        .as_ref()
                        .and_then(|agent| agent.session_status.clone()),
                    conversation_known: guard
                        .agent
                        .as_ref()
                        .is_some_and(|agent| agent.session_id.is_some()),
                    limit_reset: limit_reset(
                        guard
                            .agent
                            .as_ref()
                            .and_then(|agent| agent.usage_limits.as_ref()),
                        now_mono,
                        now_wall,
                    ),
                    suspended: false,
                })
        })
        .collect()
}

/// 자원 가드가 멈춰 둔 터미널을 표시한다(가드 조회는 workload 잠금 밖에서).
fn mark_suspended(state: &DaemonState, live: &mut [Live]) {
    for terminal in live {
        terminal.suspended = state.guard_view(&terminal.workload_id).0.is_suspended();
    }
}

fn agent_matches(filter: &Option<Vec<String>>, agent: Option<&str>) -> bool {
    match filter {
        None => true,
        Some(list) if list.is_empty() => agent.is_some(),
        Some(list) => agent.is_some_and(|agent| list.iter().any(|name| name == agent)),
    }
}

// 다른 스레드의 flush가 먼저 큐를 비워도 요청자가 자기 변경의 저장 결과를 확인한다.
struct PendingRule {
    rule: AutomationRule,
    result: Arc<OnceLock<Saved>>,
}

#[derive(PartialEq, Eq)]
enum Saved {
    Rule,
    PauseOnly,
    Failed,
}

// DB 갱신 실패 시 재시작 후에도 자동 입력을 막는다. 파일에는 입력이나 AI 응답을 담지 않는다.
fn pause_marker(state: &DaemonState, id: &AutomationId) -> std::path::PathBuf {
    state
        .paths
        .root()
        .join("data")
        .join(format!("automation-{}.paused", id.as_str()))
}

fn clear_pause_marker(state: &DaemonState, id: &AutomationId) -> std::io::Result<()> {
    match std::fs::remove_file(pause_marker(state, id)) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

// PERSIST_WRITER 안에서만 호출한다. 재개 기록이 DB에 반영된 뒤에만 멈춤 표시를 지운다.
fn save_rule(state: &DaemonState, rule: AutomationRule) -> Saved {
    let id = rule.rule_id.clone();
    let paused = rule.status == AutomationStatus::Paused;
    match state.storage.update_automation_rule(rule) {
        Ok(true) => {
            if let Err(error) = clear_pause_marker(state, &id) {
                tracing::warn!(kind = ?error.kind(), "automation pause marker cleanup failed");
                return Saved::Failed;
            }
            return Saved::Rule;
        }
        Ok(false) => return Saved::Failed, // 이미 삭제된 규칙
        Err(_) => state
            .automation_monitor
            .storage_error(state.now_ms(), "rule"),
    }
    if paused {
        match crate::paths::atomic_write(&pause_marker(state, &id), b"") {
            Ok(()) => return Saved::PauseOnly,
            Err(error) => {
                tracing::warn!(kind = ?error.kind(), "automation pause marker persist failed")
            }
        }
    }
    Saved::Failed
}

/// 같은 틱에 여러 터미널이 준비돼도 빈 자리만큼만 작성 스레드를 띄운다.
/// 같은 터미널의 규칙은 기존 우선순위로 판정하고, 먼저 기다린 터미널부터 기회를 준다.
struct WriterTurns {
    free: usize,
    order: Vec<SessionId>,
    waiting: HashSet<SessionId>,
}

impl WriterTurns {
    fn new(order: Vec<SessionId>, free: usize) -> Self {
        Self {
            free,
            order,
            waiting: HashSet::new(),
        }
    }

    fn take(&mut self, session: &SessionId) -> bool {
        let position = self.order.iter().position(|id| id == session);
        if position.unwrap_or(self.order.len()) < self.free {
            if let Some(index) = position {
                self.order.remove(index);
            }
            self.free -= 1;
            return true;
        }
        if position.is_none() {
            self.order.push(session.clone());
        }
        self.waiting.insert(session.clone());
        false
    }

    fn finish(mut self) -> Vec<SessionId> {
        // 멈춤·종료·새 입력 등으로 이번에 대상에서 빠진 터미널은 자리를 잡아 두지 않는다.
        self.order.retain(|id| self.waiting.contains(id));
        self.order
    }
}

/// 잠금 밖에서 할 일: 저장·방송·쓰기 스레드.
#[derive(Default)]
struct Outbox {
    writer_turns: Option<WriterTurns>,
    unsent_lines: HashSet<SessionId>,
    checkpoints: HashSet<AutomationId>,
    persist: Vec<PendingRule>,
    events: Vec<AutomationChangedPayload>,
    fires: Vec<FireJob>,
    // 이번 틱이 화면을 읽기 전에 이미 보내고 있던 터미널.
    writing_sessions: HashSet<SessionId>,
    // 이번 틱이 본, 터미널마다 남은 초안([`Engine::drafted`]).
    drafted: HashMap<SessionId, (AutomationId, u64)>,
}

impl Outbox {
    fn persist_rule(&mut self, rule: &AutomationRule) -> Arc<OnceLock<Saved>> {
        let result = Arc::new(OnceLock::new());
        self.persist.push(PendingRule {
            rule: rule.clone(),
            result: result.clone(),
        });
        result
    }

    fn event(
        &mut self,
        rule: &AutomationRule,
        change: AutomationChange,
        session_id: Option<&SessionId>,
        reason: Option<&str>,
        text: Option<&str>,
    ) {
        self.event_with_detail(rule, change, session_id, reason, text, None);
    }

    fn event_with_detail(
        &mut self,
        rule: &AutomationRule,
        change: AutomationChange,
        session_id: Option<&SessionId>,
        reason: Option<&str>,
        text: Option<&str>,
        detail: Option<&str>,
    ) {
        let mut event = AutomationChangedPayload {
            config_version: None,
            event_id: None,
            audit: None,
            rule_id: rule.rule_id.clone(),
            change,
            session_id: session_id.cloned(),
            reason_code: reason.map(str::to_string),
            name: (!rule.spec.name.is_empty()).then(|| rule.spec.name.clone()),
            text: text.map(str::to_owned),
            detail: detail.map(str::to_owned),
            at_ms: wall_now_ms(),
        };
        history::normalize(&mut event);
        self.events.push(event);
    }

    fn flush(mut self, state: &Arc<DaemonState>) -> bool {
        let history_saved;
        {
            let _writer = PERSIST_WRITER.lock().unwrap_or_else(|p| p.into_inner());
            for id in self.checkpoints {
                if versions::rollout::checkpoint(state, id).is_err() {
                    state
                        .automation_monitor
                        .storage_error(state.now_ms(), "rule");
                }
            }
            let batch = {
                let mut queue = PERSIST_QUEUE.lock().unwrap_or_else(|p| p.into_inner());
                // 잠금 밖에서 만든 상태가 있으면(없어야 한다) 맨 뒤에 붙인다.
                queue.append(&mut self.persist);
                std::mem::take(&mut *queue)
            };
            let mut events =
                std::mem::take(&mut *HISTORY_QUEUE.lock().unwrap_or_else(|p| p.into_inner()));
            if !events.is_empty() {
                if state
                    .storage
                    .append_automation_history(events.clone(), limits::HISTORY_RETAINED)
                    .is_err()
                {
                    // Preserve commit order if other threads queued events during the write.
                    let mut queue = HISTORY_QUEUE.lock().unwrap_or_else(|p| p.into_inner());
                    events.append(&mut queue);
                    events.drain(..events.len().saturating_sub(limits::HISTORY_RETAINED));
                    *queue = events;
                    if !HISTORY_PENDING.swap(true, Ordering::AcqRel) {
                        state
                            .automation_monitor
                            .storage_error(state.now_ms(), "history");
                    }
                } else {
                    for event in &events {
                        quality::observe_review(&state.ledger, event);
                    }
                    HISTORY_PENDING.store(false, Ordering::Release);
                }
            }
            history_saved = !HISTORY_PENDING.load(Ordering::Acquire);
            for pending in batch {
                let _ = pending.result.set(save_rule(state, pending.rule));
            }
        }
        for event in self.events {
            state.automation_monitor.decision(&event);
            // 방송 실패(연결 없음)는 무해하다 — 상태 전이 자체가 진실이다.
            if let Ok(value) = serde_json::to_value(&event) {
                state.broadcast_control(RpcEventKind::AutomationChanged, value);
            }
        }
        for job in self.fires {
            state.automation_monitor.start(&job);
            if job.approved && !history_saved {
                complete_fire(state, &job, FireOutcome::of(Err("audit-unavailable")));
                continue;
            }
            if job.approved {
                // 승인 결과와 별도로 PTY 전달권을 한 번만 소비한다. 응답 유실이나
                // 불확실한 쓰기 뒤에도 키를 돌려주지 않는다.
                let key = job.delivery_key();
                let reason = match state.storage.claim_automation_delivery(&key, &job.rule_id) {
                    Ok(true) => None,
                    Ok(false) => Some("approval-interrupted"),
                    Err(_) => Some("audit-unavailable"),
                };
                if let Some(reason) = reason {
                    complete_fire(state, &job, FireOutcome::of(Err(reason)));
                    continue;
                }
            }
            let job = Arc::new(job);
            let thread_state = Arc::clone(state);
            let thread_job = Arc::clone(&job);
            let spawned = std::thread::Builder::new()
                .name("automation-fire".into())
                .spawn(move || {
                    // 쓰기가 패닉해도 대상이 "쓰는 중"에 갇히지 않게 결과는 꼭 돌려놓는다.
                    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        run_job(&thread_state, &thread_job)
                    }))
                    .unwrap_or_else(|_| FireOutcome::of(Err("write-failed")));
                    complete_fire(&thread_state, &thread_job, outcome);
                });
            if spawned.is_err() {
                tracing::warn!(correlation_id = %job.correlation_id, "automation fire thread spawn failed");
                complete_fire(state, &job, FireOutcome::of(Err("write-failed")));
            }
        }
        history_saved
    }
}

#[derive(Clone)]
struct FireJob {
    config_version: Option<u32>,
    correlation_id: uuid::Uuid,
    started: std::time::Instant,
    audit: Option<AutomationAudit>,
    rule_id: AutomationId,
    /// 정할 때의 대상 차례(`TargetRt::generation`).
    generation: u64,
    /// 정한 시각(데몬 단조 ms) — 닿으면 이 시각으로 조건을 쓴다.
    decided_at: u64,
    session_id: SessionId,
    workload_id: WorkloadId,
    text: String,
    submit: bool,
    /// 진행 없음 검사(규칙이 원하고 AI CLI가 보일 때만).
    probe: Option<progress::Probe>,
    /// 보낼 글을 AI가 쓴다(그러면 `text`는 비어 있다).
    writer: Option<WriterJob>,
    /// 규칙이 AI CLI를 요구하면(`agents`가 있거나 넘겨받은 CLI) 정할 때 본 그 CLI —
    /// 알리기 직전에 아직 돌며 입력을 받는지 본다([`agent_still_running`]).
    agent_pid: Option<u32>,
    /// PID가 재사용돼도 옛 CLI와 새 프로세스를 구분한다.
    agent_identity: Option<ProcessIdentity>,
    protected: bool,
    /// 사람이 승인한 AI 입력이면 다시 작성하지 않고 `text`를 그대로 쓴다.
    approved: bool,
    /// FULL ACCESS — 검토 게이트와 화면 가드를 묻지 않는다.
    full_access: bool,
    /// FULL ACCESS의 승인 메뉴 자동 응답 — 규칙의 보냄 횟수·조건에 포함되지 않는다.
    approve_only: bool,
}

impl FireJob {
    fn delivery_key(&self) -> RequestId {
        self.writer
            .as_ref()
            .and_then(|ai| ai.retry_delivery.clone())
            .unwrap_or_else(|| {
                RequestId::parse(&self.correlation_id.to_string()).expect("v4 proposal")
            })
    }
}

static AI_CONFIG_GENERATION: AtomicU64 = AtomicU64::new(0);

// 취소와 실행에 같은 단조 증가 번호를 쓴다. 같은 밀리초에 재개해도
// 취소 뒤 발급된 새 요청과 그 전에 시작한 요청을 구별한다.
#[derive(Clone, Default)]
struct AiRequest {
    write_permit: std::sync::Weak<()>,
    generation: u64,
    // 취소 기준은 수동 예약 시점이다. 세션의 실행 소유권은 계속 commit 순서로 정한다.
    armed_generation: Option<u64>,
    input_cancel: Option<Arc<AtomicU64>>,
    focus_left: Option<screen::UserInputEpoch>,
    user_input: Option<screen::UserInputEpoch>,
    output: Option<screen::OutputEpoch>,
}

impl AiRequest {
    fn allows_queued_write(&self, written: usize) -> bool {
        self.write_permit.strong_count() > 0
            && !self.cancelled()
            && !self.input_changed()
            && (written > 0 || !self.output_changed())
    }

    fn output_changed(&self) -> bool {
        self.output
            .as_ref()
            .is_some_and(screen::OutputEpoch::changed)
    }

    fn input_changed(&self) -> bool {
        self.user_input
            .as_ref()
            .is_some_and(|input| input.changed_since(self.armed_generation))
    }

    fn focus_changed(&self) -> bool {
        self.focus_left
            .as_ref()
            .is_some_and(|epoch| epoch.changed_since(self.armed_generation))
    }

    fn cancelled(&self) -> bool {
        let start = self.armed_generation.unwrap_or(self.generation);
        self.focus_changed()
            || self
                .input_cancel
                .as_ref()
                .is_some_and(|cancel| cancel.load(Ordering::Acquire) > start)
    }
}

/// AI가 보낼 글을 쓰는 보냄의 재료(정할 때의 것).
#[derive(Clone)]
struct WriterJob {
    armed_owner: Option<WriterLease>,
    /// 쓰기 전 차단된 제안의 재승인에만 쓰는 전달 키. 감사 기록의 제안 ID는 유지한다.
    retry_delivery: Option<RequestId>,
    request: AiRequest,
    context: Option<Arc<context::Ticket>>,
    policy: Option<term_contracts::automation::AutomationPolicy>,
    /// 작성을 시작한 AI 연결 세대 — 설정을 바꾸거나 지우면 이전 호출의 답을 버린다.
    config_generation: u64,
    goal: String,
    continuous: bool,
    suggest_commits: bool,
    forced: bool,
    retry_no_step: bool,
    agent: Option<String>,
    /// 요청할 때 관찰한 CLI. 필터가 없어도 응답 중 바뀌면 지난 문맥의 답이다.
    agent_pid: Option<u32>,
    /// 이 터미널에 AI가 써 보낸 최근 지시.
    sent: Vec<writer::Sent>,
    previous: Option<writer::Report>,
    fires: u32,
    max_fires: Option<u32>,
    /// 지시에 넣으면 안 되는 문구(멈춤 문구·출력 조건 문구 — 에코가 규칙을 스스로 끝내거나
    /// 다시 부른다).
    avoid: Vec<String>,
}

/// 쓰기 스레드가 돌려주는 것.
struct FireOutcome {
    review_draft: Option<draft::Draft>,
    safety: Option<AutomationSafetyDecision>,
    duplicate_for: Option<u64>,
    result: Result<(), &'static str>,
    /// 진행 없음 검사 결과.
    checked: Option<progress::Checked>,
    /// AI가 쓴 글(보냈거나 보내려던 것).
    written: Option<String>,
    /// Before PTY delivery, including a separately approved or edited write.
    output_cursor: Option<u64>,
    report: Option<writer::Report>,
    /// 이유를 풀어 쓴 한 줄(AI 호출이 실패한 원인·멈춘 이유·끝낸 요약).
    detail: Option<String>,
    /// 이 시각(데몬 단조 ms) 전에는 다시 하지 않는다 — AI API가 알린 기다릴 시간.
    retry_at: Option<u64>,
    /// AI 답을 받았지만 터미널이 움직여 쓰기 전에 버렸다(`written`이 없는 경우까지).
    replied: bool,
}

impl FireOutcome {
    fn of(result: Result<(), &'static str>) -> Self {
        FireOutcome {
            safety: None,
            duplicate_for: None,
            result,
            checked: None,
            written: None,
            output_cursor: None,
            report: None,
            review_draft: None,
            detail: None,
            retry_at: None,
            replied: false,
        }
    }
}

/// AI가 목표를 이뤘다고 답했다(대상의 끝난 이유).
const AI_DONE: &str = "ai-done";
const AI_NO_STEP: &str = "ai-no-step";
/// FULL ACCESS가 새 출력 없는 NO_STEP 뒤 다시 시도하는 최소 간격.
const NO_STEP_RETRY_MS: u64 = 60_000;
/// AI를 부르지 못했다(쉬는 시간 뒤 다시 한다).
const AI_ERROR: &str = "ai-error";
const AI_EMPTY_REPLY: &str = "ai-empty-reply";
/// AI API가 요청이 너무 잦다고 했다(알려 준 시각, 모르면 쉬는 시간 뒤 다시 한다).
const AI_RATE_LIMITED: &str = "ai-rate-limited";
const CLI_QUOTA: &str = "cli-quota";
/// 복구 시각을 알 수 없는 한도는 5분마다 한 번씩 연결을 확인한다.
const QUOTA_RETRY_MS: u64 = crate::handoff_rules::LIMIT_FRESH_MS;
/// AI API가 키를 받지 않는다(대상이 멈춘 이유 — 연결을 고치거나 재개하면 풀린다).
const AI_AUTH: &str = "ai-auth";
const AI_QUOTA: &str = "ai-quota";
/// 이 규칙의 호출 예산. 공급자 할당량과 달리 사용자가 규칙을 재개해야만 풀린다.
const AI_BUDGET: &str = "ai-budget";
/// AI API가 요청을 받지 않는다 — 주소·모델·크레딧(대상이 멈춘 이유 — 연결을 고치거나
/// 재개하면 풀린다).
const AI_REJECTED: &str = "ai-rejected";
/// AI API가 구조화된 응답에서 `max_tokens` 파라미터를 명시적으로 거절했다.
const AI_MAX_TOKENS: &str = "ai-max-tokens";
/// 검토 경로로 보낼 수 없는 길이의 AI 답 — 검토 본문은 목록·검토 응답 한 프레임에 실려야
/// 한다. 검토 없이 바로 치는 자동 입력 경로에는 상한이 없다.
const AI_REPLY_TOO_LONG: &str = "ai-reply-too-long";
/// 목록·단건 응답이 한 프레임에 들지 않아 본문·초안을 응답 사본에서 뺀 대상의 사유. 데몬
/// 상태에는 남지 않는다 — 대상의 진짜 사유(`ai-approval`·`cli-draft`)는 그대로다. 그대로
/// 두면 화면이 "검토 대기인데 검토가 없다"는 응답을 보고 저장 결과까지 통째로 버린다.
const AI_BODY_NOT_LISTED: &str = "ai-body-not-listed";
/// AI 연결을 바꿔 연결 문제로 멈췄거나 쉬던 터미널을 다시 돌린다(기록의 이유).
const AI_RECONNECTED: &str = "ai-reconnected";
/// AI 연결이 없다(쉬는 시간 뒤 다시 본다).
const AI_NOT_CONFIGURED: &str = "ai-not-configured";
/// AI가 다음 지시를 쓰는 중(쓰기 스레드가 도는 동안).
const AI_WRITING: &str = "ai-writing";
const WRITER_QUEUED: &str = "writer-queued";
const AI_OWNER_CHANGED: &str = "ai-owner-changed";
const AI_SHELL_CHANGED: &str = "ai-shell-changed";
const AI_INPUT_CANCELLED: &str = "ai-input-cancelled";
const AI_INPUT_CHANGED: &str = "ai-input-changed";
const AI_FOCUS_CHANGED: &str = "ai-focus-changed";
const PROMPT_CHANGED: &str = "prompt-changed";
const AI_SESSION_ENDED: &str = "ai-session-ended";
const EDIT_REVIEW: &str = "edit-review";
const EDIT_CANCELLED: &str = "edit-cancelled";
/// 보호 모드의 AI 입력이 사람의 승인을 기다린다.
const AI_APPROVAL: &str = "ai-approval";
/// FULL ACCESS가 화면의 승인 메뉴에 대신 답했다.
const FULL_ACCESS_APPROVE: &str = "full-access-approve";

/// 진행 없음 한도를 채워 보내지 않았다(대상의 끝난 이유이기도 하다).
const NO_PROGRESS: &str = "no-progress";
/// 쓰기 직전에 다시 보니 막혀 있어 이번에는 쓰지 않았다(실패 아님).
const DEFERRED: &str = "deferred";
/// FULL ACCESS가 받은 답을 버리고(작성 중 터미널이 움직였다) 다시 묻기까지 기다린다.
const REPLY_DROPPED: &str = "reply-dropped";
/// 로컬 자원 한도로 미룬 AI 호출을 다시 시도하기까지 쉬는 시간.
const ADMISSION_RETRY_MS: u64 = 5_000;
/// AI CLI가 입력을 받지 않는다(끝나는 중·멈춤·뒤로 보냄) — 아무것도 치지 않았다.
const CLI_NOT_READING: &str = "cli-not-reading";
/// 보낼 글은 치지 않고 알렸다(초안, 모든 규칙) — 사람이 그 터미널에서 보내면 다음 차례를 기다린다.
const CLI_DRAFT: &str = "cli-draft";
/// 정한 끝 시각이 되어 끝났다(규칙과 대상의 끝난 이유).
const END_TIME: &str = "end-time";

// ---------------------------------------------------------------------------
// 루프

/// Supervised loop body (`supervisor::spawn_supervised`).
pub fn run(state: Arc<DaemonState>) {
    let shutdown = state.shutdown.subscribe();
    if ensure_loaded(&state).is_err() {
        state
            .automation_monitor
            .storage_error(state.now_ms(), "restore");
        return; // The supervisor retries with backoff.
    }
    while !*shutdown.borrow() {
        tick(&state);
        links::tick(&state);
        state.automation_monitor.heartbeat(state.now_ms());
        std::thread::sleep(TICK);
    }
}

// Older daemons saved budget pauses as ordinary paused rules. Only recover a
// surviving rule when its latest rule-wide event identifies that very pause.
fn legacy_budget_pause(rule: &AutomationRule, history: &[AutomationChangedPayload]) -> bool {
    rule.status == AutomationStatus::Paused
        && rule.spec.full_access == Some(true)
        && rule.spec.writer.is_some()
        && matches!(rule.spec.target, AutomationTarget::All)
        && history
            .iter()
            .find(|event| event.rule_id == rule.rule_id && event.session_id.is_none())
            .is_some_and(|event| {
                event.change == AutomationChange::Paused
                    && event.reason_code.as_deref() == Some(AI_BUDGET)
                    && event.at_ms >= rule.updated_at_ms
            })
}

/// 저장된 규칙을 한 번 읽는다. 고른 터미널을 겨누던 규칙은 끝낸다 — 데몬
/// 재시작은 PTY를 죽이므로 그 세션들은 이 데몬에 없다.
fn ensure_loaded(state: &Arc<DaemonState>) -> Result<(), RpcError> {
    if engine().as_ref().is_some_and(|e| e.loaded) {
        return Ok(());
    }
    let _writer = PERSIST_WRITER.lock().unwrap_or_else(|p| p.into_inner());
    if engine().as_ref().is_some_and(|e| e.loaded) {
        return Ok(());
    }
    // The control connection is healthy while the rule store is unavailable.
    let stored = state.storage.list_automation_rules().map_err(|_| {
        rejected(
            ErrorCode::Busy,
            "cannot restore automation rules",
            "automation_restore_failed",
        )
    })?;
    let days = state
        .storage
        .automation_history_days()
        .map_err(unavailable)?;
    if days > 0 {
        state
            .storage
            .manage_automation_history(None, history::cutoff(days), false)
            .map_err(unavailable)?;
    }
    let history = state
        .storage
        .restore_automation_history(limits::HISTORY_RETAINED, history::normalize)
        .map_err(|error| unavailable(format!("cannot restore automation history: {error}")))?;
    let wall = wall_now_ms();
    let mut swept = Vec::new();
    let mut rules = Vec::with_capacity(stored.len());
    let mut routes = HashMap::new();
    for mut rule in stored {
        // Older unversioned configurations predate secret validation.
        safety::mask_metadata(&mut rule.spec);
        // 한 규칙의 버전 북이 깨져도 자동 입력 전체가 멈추지 않는다 — 그 규칙만 멈춰 세우고
        // 북은 그대로 둔다(사람이 고칠 수 있게).
        let mut book_lost = false;
        if versions::managed(&rule.spec) {
            match versions::rollout::restore(state, &rule.rule_id) {
                Ok(Some(route)) => {
                    routes.insert(rule.rule_id.clone(), route);
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::error!(
                        rule_id = %rule.rule_id.as_str(),
                        %error,
                        "automation version book could not be restored"
                    );
                    book_lost = true;
                }
            }
        }
        if rule.status != AutomationStatus::Ended
            && matches!(rule.spec.target, AutomationTarget::Sessions { .. })
        {
            rule.status = AutomationStatus::Ended;
            rule.ended_reason = Some("daemon-restart".into());
            rule.updated_at_ms = wall;
            swept.push(rule.clone());
        } else if rule.status == AutomationStatus::Active
            && (book_lost
                || pause_marker(state, &rule.rule_id)
                    .try_exists()
                    .map_err(unavailable)?)
        {
            rule.status = AutomationStatus::Paused;
            rule.updated_at_ms = wall;
            swept.push(rule.clone());
        } else if legacy_budget_pause(&rule, &history)
            && !end_time_reached(&rule.spec, wall)
            && !pause_marker(state, &rule.rule_id)
                .try_exists()
                .map_err(unavailable)?
            && state
                .providers
                .lock()
                .as_ref()
                .is_some_and(|s| s.exhausted(&rule.rule_id))
        {
            rule.status = AutomationStatus::Active;
            rule.updated_at_ms = wall;
            swept.push(rule.clone());
        }
        rules.push(RuleRt {
            rule,
            targets: Vec::new(),
            parked: Vec::new(),
        });
    }
    let paused = state.providers.paused()?;
    let epoch = state
        .storage
        .begin_automation_epoch()
        .map_err(unavailable)?;
    let recovered = state.storage.recovered_approvals().map_err(unavailable)?;
    for rule in swept {
        // 저장에 실패하면 메모리와 저장소가 갈린다 — 조용히 넘어가지 않고 로그로 남긴다.
        if save_rule(state, rule.clone()) == Saved::Failed {
            tracing::warn!(
                rule_id = %rule.rule_id.as_str(),
                "automation rule state could not be persisted after restart"
            );
        }
    }
    // 끝난 규칙 정리 — `create`만 정리하면 버전 관리 경로로 쌓인 끝난 규칙이 남는다.
    if state
        .storage
        .prune_ended_automation_rules(limits::KEEP_ENDED_RULES)
        .is_err()
    {
        state
            .automation_monitor
            .storage_error(state.now_ms(), "prune");
    }
    {
        let mut guard = engine();
        let engine = guard.get_or_insert_with(Engine::default);
        engine.paused = paused;
        engine.execution_epoch = epoch;
        engine.execution_revisions.clear();
        engine.recovered_approvals = recovered;
        engine.routes = routes;
        // 재시작 전의 토큰(최초 버전 포함)을 다시 받아들이지 않는다.
        engine.rule_revisions = rules
            .iter()
            .filter(|rt| rt.rule.spec.writer.is_some())
            .map(|rt| (rt.rule.rule_id.clone(), uuid::Uuid::new_v4().to_string()))
            .collect();
        rules.sort_by(|a, b| rule_priority(&a.rule).cmp(&rule_priority(&b.rule)));
        engine.rules = rules;
        prune_memory(engine);
        engine.history = Arc::new(history.into());
        engine.history_days = days;
        engine.history_revision = uuid::Uuid::new_v4().to_string();
        engine.loaded = true;
    }
    Ok(())
}

fn tick(state: &Arc<DaemonState>) {
    versions::rollout::drive(state);
    let now = state.now_ms();
    history::expire(state, now);
    let wall = wall_now_ms();
    // 화면을 읽는 사이 쓰기가 끝나도 이번 틱은 그 전 화면으로 다른 규칙을 보내지 않는다.
    let writing_sessions = engine()
        .as_ref()
        .filter(|e| e.live_rules() > 0)
        .map(Engine::writing_sessions);
    let mut live = live_terminals(state);
    // 새 글자와 에이전트 상태는 규칙이 없어도 매 틱 걷는다 — 규칙을 만들기 전에
    // 지나간 출력이 나중에 "새로 나타난 문구"로 잡히지 않게, 그리고 규칙을 만들기
    // 전에 시작·끝난 차례도 알게.
    let facts = take_facts(writing_sessions.is_some(), &live, now);
    let Some(writing_sessions) = writing_sessions else {
        if HISTORY_PENDING.load(Ordering::Acquire) {
            Outbox::default().flush(state);
        }
        return;
    };
    mark_suspended(state, &mut live);
    // 스레드를 만들기 전의 추정치다. 실제 예약과 메모리·CPU 검사는 호출 직전에 다시 한다.
    let free = (state.ledger.config().managed_concurrency as usize)
        .saturating_sub(state.ledger.active_count());
    let mut out = Outbox {
        writing_sessions,
        ..Outbox::default()
    };
    {
        let mut budgets = state.providers.lock();
        let mut guard = engine();
        let engine = guard.get_or_insert_with(Engine::default);
        if let Some(stored) = budgets.as_mut() {
            stored.prune(&engine.rules);
        }
        // 사람이 그 터미널에서 보냈거나 터미널이 없어졌으면 그 초안은 끝났다.
        engine.drafted.retain(|session, (_, at)| {
            facts
                .get(session)
                .is_some_and(|f| f.last_user_submit_ms.is_none_or(|sent| sent <= *at))
        });
        out.drafted = engine.drafted.clone();
        engine.check_unsent_lines(&facts, &mut out);
        out.writer_turns = Some(WriterTurns::new(
            std::mem::take(&mut engine.waiting_writers),
            free,
        ));
        let paused = engine.paused;
        for rt in &mut engine.rules {
            if engine.publishing.as_ref() == Some(&rt.rule.rule_id)
                || engine.editing_fields.as_ref() == Some(&rt.rule.rule_id)
            {
                continue;
            }
            end_if_past(rt, wall, &mut out);
            if paused {
                continue;
            }
            let route = engine.routes.get(&rt.rule.rule_id);
            step_routed(rt, &live, &facts, now, &mut out, route, budgets.as_ref());
        }
        if let Some(turns) = out.writer_turns.take() {
            engine.waiting_writers = turns.finish();
        }
        engine.commit(&mut out);
    }
    out.flush(state);
}

/// 정한 끝 시각이 지났으면 규칙을 끝낸다. 벽시계로 견준다 — 컴퓨터가 잠든 사이
/// 지났으면 깨어난 첫 틱에 끝난다. 멈춰 둔 규칙도 끝난다.
fn end_if_past(rt: &mut RuleRt, wall: u64, out: &mut Outbox) {
    if rt.rule.status == AutomationStatus::Ended || !end_time_reached(&rt.rule.spec, wall) {
        return;
    }
    for target in &mut rt.targets {
        if target.phase != AutomationTargetPhase::Done {
            not_run::note(&rt.rule, target, not_run::TARGET_DONE, out);
            target.finish(END_TIME);
        }
    }
    for target in rt.parked.drain(..) {
        not_run::note(&rt.rule, &target, not_run::TARGET_DONE, out);
    }
    rt.rule.status = AutomationStatus::Ended;
    rt.rule.ended_reason = Some(END_TIME.to_string());
    rt.rule.updated_at_ms = wall;
    out.persist_rule(&rt.rule);
    out.event(
        &rt.rule,
        AutomationChange::Ended,
        None,
        Some(END_TIME),
        None,
    );
}

fn end_time_reached(spec: &AutomationSpec, wall: u64) -> bool {
    spec.end_at_ms.is_some_and(|end| wall >= end)
}

/// 끝 시각이 이미 지난 정의로는 규칙을 (다시) 돌리지 않는다.
fn check_end_time(spec: &AutomationSpec, wall: u64) -> Result<(), RpcError> {
    if end_time_reached(spec, wall) {
        return Err(invalid(
            "the end time has already passed — pick a later time",
        ));
    }
    Ok(())
}

fn take_facts(with_screen: bool, live: &[Live], now: u64) -> HashMap<SessionId, WatchFacts> {
    let mut guard = watches();
    let Some(map) = guard.as_mut() else {
        return HashMap::new();
    };
    // 관찰이 없는 세션의 감시는 만들지 않는다 — 끝난 세션을 되살리지 않게.
    for terminal in live {
        if let Some(watch) = map.get_mut(&terminal.session_id) {
            watch.on_agent(
                now,
                terminal.agent_pid.zip(terminal.agent.as_deref()),
                terminal.agent_status.as_deref(),
            );
        }
    }
    map.iter_mut()
        .map(|(id, watch)| (id.clone(), watch.take_facts(with_screen)))
        .collect()
}

#[cfg(test)]
fn step_rule(
    rt: &mut RuleRt,
    live: &[Live],
    facts: &HashMap<SessionId, WatchFacts>,
    now: u64,
    out: &mut Outbox,
) {
    step_routed(rt, live, facts, now, out, None, None);
}

// 마지막 허용 호출의 결과와 이미 시작한 다른 터미널의 쓰기는 먼저 정리한다.
// 그동안 추가 전송은 Store::begin에서 막는다. 새 대상·재시작에도 같은 이유를 보인다.
fn pause_for_budget(rt: &mut RuleRt, out: &mut Outbox) {
    if rt.rule.status == AutomationStatus::Ended
        || !rt.rule.spec.uses_call_budget()
        || rt.targets.iter().chain(&rt.parked).any(TargetRt::in_flight)
    {
        return;
    }
    if rt.rule.status == AutomationStatus::Active {
        rt.pause().expect("active rule");
        rt.rule.updated_at_ms = wall_now_ms();
        out.persist_rule(&rt.rule);
        out.event(
            &rt.rule,
            AutomationChange::Paused,
            None,
            Some(AI_BUDGET),
            None,
        );
    }
    for t in rt.targets.iter_mut().chain(&mut rt.parked) {
        // 검토·복구에 필요한 상태와 이미 끝난 이유는 보존한다.
        if t.phase == AutomationTargetPhase::Done
            || t.pending.is_some()
            || t.partial.is_some()
            || t.interruption.is_some()
            || matches!(t.reason, Some(CLI_DRAFT | EDIT_REVIEW | "left-unsent"))
        {
            continue;
        }
        t.phase = AutomationTargetPhase::Paused;
        t.reason = Some(AI_BUDGET);
        t.detail = None;
        t.last_failure = None;
        t.next_fire_mono = None;
    }
}

fn step_routed(
    rt: &mut RuleRt,
    live: &[Live],
    facts: &HashMap<SessionId, WatchFacts>,
    now: u64,
    out: &mut Outbox,
    route: Option<&versions::rollout::Route>,
    budgets: Option<&providers::Stored>,
) {
    if rt.rule.status == AutomationStatus::Ended {
        return;
    }
    sync_targets(rt, live, now, out);
    let exhausted =
        rt.rule.spec.uses_call_budget() && budgets.is_some_and(|s| s.exhausted(&rt.rule.rule_id));
    if exhausted {
        pause_for_budget(rt, out);
    }
    let RuleRt { rule, targets, .. } = rt;
    let empty = WatchFacts::default();
    let pilot = route.and_then(|r| r.candidate(rule));
    for target in targets.iter_mut() {
        let rule = if route.is_some_and(|r| r.selected(&target.session_id)) {
            let Some(candidate) = &pilot else {
                target.fire_now = false;
                continue;
            };
            candidate
        } else {
            &*rule
        };
        let f = facts.get(&target.session_id).unwrap_or(&empty);
        if !target.in_flight() && target.phase != AutomationTargetPhase::Done {
            if out.unsent_lines.contains(&target.session_id) {
                if target.phase != AutomationTargetPhase::Paused {
                    target.pause_unsent();
                }
                stop_phrase_hit(rule, target, f, out);
                continue;
            }
            if target.reason == Some("left-unsent") {
                target.rearm(now, &rule.spec.trigger);
            }
        }
        if rule.status == AutomationStatus::Active && !exhausted {
            step_target(rule, target, live, f, now, out);
        } else {
            // 멈춰 둔 규칙도 멈춤 문구는 본다 — 그동안 나온 "끝" 뒤에 재개해도 다시 치지 않게.
            stop_phrase_hit(rule, target, f, out);
        }
    }
    maybe_end(rt, out);
}

/// 대상 목록을 지금 살아 있는 터미널에 맞춘다.
fn sync_targets(rt: &mut RuleRt, live: &[Live], now: u64, out: &mut Outbox) {
    let RuleRt {
        rule,
        targets,
        parked,
    } = rt;
    match &rule.spec.target {
        AutomationTarget::Sessions { session_ids } => {
            for id in session_ids {
                let terminal = live.iter().find(|l| &l.session_id == id);
                match targets.iter_mut().find(|t| &t.session_id == id) {
                    Some(target) => {
                        if terminal.is_none()
                            && target.phase != AutomationTargetPhase::Done
                            && !target.in_flight() && !target.handoff_claimed
                            // The live snapshot may predate a concurrent transfer.
                            && !(target.handoff_agent.is_some() && now <= target.clock.attached_at)
                        {
                            not_run::note(rule, target, not_run::SESSION_EXITED, out);
                            target.finish("session-exited");
                            out.event(
                                rule,
                                AutomationChange::TargetDone,
                                Some(id),
                                Some("session-exited"),
                                None,
                            );
                        }
                    }
                    None => targets.push(match terminal {
                        Some(_) => TargetRt::attached(id.clone(), now, &rule.spec.trigger),
                        None => TargetRt::gone(id.clone()),
                    }),
                }
            }
        }
        AutomationTarget::All => {
            let eligible = |l: &Live| {
                l.mode == LaunchMode::Shell && agent_matches(&rule.spec.agents, l.agent.as_deref())
            };
            let transferring = targets.iter().any(|t| t.handoff_claimed);
            for l in live.iter().filter(|l| eligible(l)) {
                match targets.iter_mut().find(|t| t.session_id == l.session_id) {
                    // 같은 터미널에서 AI CLI를 새로 띄웠다 — 지난 대화의 끝·멈춤·횟수를
                    // 물려받지 않는다.
                    Some(target)
                        if l.agent_pid.is_some()
                            && target.agent_pid.is_some()
                            && target.agent_pid != l.agent_pid
                            && !target.in_flight()
                            && !target.handoff_claimed =>
                    {
                        not_run::note(rule, target, not_run::TARGET_EXCLUDED, out);
                        *target = TargetRt::attached(l.session_id.clone(), now, &rule.spec.trigger);
                        target.agent_pid = l.agent_pid;
                    }
                    Some(target) => {
                        // 쓰는 중에 다른 CLI로 바뀌었으면 이전 PID를 남겨 다음 틱의 새 대상
                        // 교체를 놓치지 않는다. 아직 PID가 없거나 같은 프로세스면 최신 값을 채운다.
                        if l.agent_pid.is_some()
                            && (target.agent_pid.is_none() || target.agent_pid == l.agent_pid)
                        {
                            target.agent_pid = l.agent_pid;
                        }
                    }
                    // A launch can make the destination visible before its receipt
                    // moves the source progress here. Wait one tick to attach new PTYs.
                    None if transferring => {}
                    None => {
                        // 같은 에이전트가 잠깐 빠졌던 것이면 맡아 둔 진행을 되살린다.
                        let restored = parked
                            .iter()
                            .position(|t| t.session_id == l.session_id)
                            .map(|i| parked.swap_remove(i))
                            .filter(|t| {
                                let same = (t.agent_pid.is_none() || t.agent_pid == l.agent_pid)
                                    && now.saturating_sub(t.parked_at) <= PARK_TTL_MS;
                                if !same {
                                    not_run::note(rule, t, not_run::TARGET_EXCLUDED, out);
                                }
                                same
                            });
                        let mut target = restored.unwrap_or_else(|| {
                            TargetRt::attached(l.session_id.clone(), now, &rule.spec.trigger)
                        });
                        if l.agent_pid.is_some() {
                            target.agent_pid = l.agent_pid;
                        }
                        targets.push(target);
                    }
                }
            }
            // 끝났거나 더는 맞지 않는 터미널은 조용히 뺀다(쓰는 중이면 끝날 때까지 둔다).
            // 살아 있는데 조건만 벗어난 터미널의 진행은 맡아 둔다.
            let mut i = 0;
            while i < targets.len() {
                let session_id = &targets[i].session_id;
                let terminal = live.iter().find(|l| &l.session_id == session_id);
                if targets[i].in_flight()
                    || targets[i].handoff_claimed
                    || (targets[i].handoff_agent.is_some() && now <= targets[i].clock.attached_at)
                    || terminal.is_some_and(|l| {
                        eligible(l)
                            || targets[i].handoff_agent.is_some()
                            || targets[i].reason == Some("ai-transferred")
                    })
                {
                    i += 1;
                    continue;
                }
                let mut target = targets.remove(i);
                if terminal.is_some() {
                    target.parked_at = now;
                    parked.push(target);
                } else {
                    not_run::note(rule, &target, not_run::SESSION_EXITED, out);
                }
            }
            parked.retain(|t| {
                let alive = live.iter().any(|l| l.session_id == t.session_id);
                let kept = alive && now.saturating_sub(t.parked_at) <= PARK_TTL_MS;
                if !kept {
                    let reason = if alive {
                        not_run::TARGET_EXCLUDED
                    } else {
                        not_run::SESSION_EXITED
                    };
                    not_run::note(rule, t, reason, out);
                }
                kept
            });
        }
    }
}

/// 이번 틱의 새 글자에 멈춤 문구가 있으면 그 터미널을 끝낸다. 새 글자는 틱마다 한
/// 번만 오므로 쓰는 중이거나 멈춰 있어도 본다 — 놓치면 다시 오지 않는다.
fn stop_phrase_hit(
    rule: &AutomationRule,
    t: &mut TargetRt,
    f: &WatchFacts,
    out: &mut Outbox,
) -> bool {
    if t.phase == AutomationTargetPhase::Done {
        return true;
    }
    let Some(stop) = &rule.spec.stop_phrase else {
        return false;
    };
    if !screen::fresh_hit(f, stop) {
        return false;
    }
    not_run::note(rule, t, not_run::TARGET_DONE, out);
    t.finish("stop-phrase");
    out.event(
        rule,
        AutomationChange::TargetDone,
        Some(&t.session_id),
        Some("stop-phrase"),
        None,
    );
    true
}

/// 초안을 알린 터미널: 사람이 거기서 보냈으면(그 초안이든 아니든) 다음 차례를 기다린다. 다른 이유로 멈춘 것
/// (`ai-auth`·`ai-rejected`)은 연결을 고치거나 재개해야 풀린다.
fn resume_after_submit(spec: &AutomationSpec, t: &mut TargetRt, f: &WatchFacts, now: u64) {
    if t.reason == Some(CLI_DRAFT) && f.last_user_submit_ms.is_some_and(|at| at > t.paused_at) {
        t.rearm(now, &spec.trigger);
    }
}

fn step_target(
    rule: &AutomationRule,
    t: &mut TargetRt,
    live: &[Live],
    f: &WatchFacts,
    now: u64,
    out: &mut Outbox,
) {
    if stop_phrase_hit(rule, t, f, out) {
        return;
    }
    if t.report.as_ref().is_some_and(|r| r.commits.busy()) {
        return;
    }
    let spec = &rule.spec;
    if let AutomationTrigger::Output { phrase } = &spec.trigger {
        if screen::fresh_hit(f, phrase) {
            t.clock.phrase_hit_at = Some(now);
        }
    }
    // FULL ACCESS 이외의 규칙은 예전처럼 할당량 대기만 저절로 풀린다 — 키·요청 문제는 사람이 고친다.
    if t.waiting_for_connection()
        && (spec.full_access == Some(true) || t.reason == Some(AI_QUOTA))
        && !t.in_flight()
        && !t.handoff_claimed
        && t.quota_hold_until <= now
        && t.next_fire_mono.is_some_and(|at| at <= now)
    {
        t.phase = AutomationTargetPhase::Watching;
        t.reason = None;
        t.next_fire_mono = None;
        t.held_notified = None;
        t.make_retry_due(now, &spec.trigger);
    }
    if t.phase == AutomationTargetPhase::Paused && !t.in_flight() {
        resume_after_submit(spec, t, f, now);
        // 사용자가 남은 입력을 직접 지우거나 제출한 뒤에는 Ctrl-U를 다시 허용하지 않는다.
        if t.review == Some(AutomationReviewStatus::Partial)
            && !f.line_dirty
            && f.last_user_input_ms.is_some_and(|at| at > t.paused_at)
        {
            t.partial = None;
            t.review = None;
            t.rearm(now, &spec.trigger);
            return;
        }
    }
    if t.pending.is_some() && !t.in_flight() {
        let blocked = if f.line_dirty {
            Some("unsent-input")
        } else {
            f.screen_block
        };
        if let Some(reason) = blocked {
            hold_target(rule, t, reason, out);
        } else {
            if t.phase == AutomationTargetPhase::Held {
                out.event(
                    rule,
                    AutomationChange::Updated,
                    Some(&t.session_id),
                    Some("released"),
                    t.pending.as_ref().map(|p| p.job.text.as_str()),
                );
            }
            t.phase = AutomationTargetPhase::Paused;
            t.reason = Some(AI_APPROVAL);
            t.next_fire_mono = None;
        }
        t.review = Some(AutomationReviewStatus::Pending);
        return;
    }
    if t.in_flight() || t.handoff_claimed || t.phase == AutomationTargetPhase::Paused {
        return;
    }
    let Some(terminal) = live.iter().find(|l| l.session_id == t.session_id) else {
        return;
    };
    // 에이전트 상태는 감시가 본 것을 쓴다 — 프로세스 검사가 한 번 놓친 틈에도 마지막으로
    // 안 상태(확인 대기 등)를 둔다.
    let status = f
        .agent_status
        .as_deref()
        .or(terminal.agent_status.as_deref());
    let s = SessionClock {
        last_output: f.last_output_ms,
        last_user_input: f.last_user_input_ms,
        last_user_submit: f.last_user_submit_ms,
        last_delivered: f.last_delivered_ms,
        last_user_cancel: f.last_user_cancel_ms,
        turn_started: f.turn_started_ms,
        turn_ended: f.turn_ended_ms,
        // 대화가 없는(새로 띄운) 에이전트의 대기는 "끝난 응답"이 아니다 — 첫 차례가
        // 끝나기를 기다린다. 아니면 규칙을 만들자마자 이어 갈 것이 없는 세션에 친다.
        agent_idle: status.is_some_and(screen::agent_at_prompt) && terminal.conversation_known,
    };
    let cli_quota_retry = f.kimi_quota_blocked
        && spec.writer.is_some()
        && t.phase == AutomationTargetPhase::Held
        && t.reason == Some(CLI_QUOTA)
        && t.next_fire_mono.is_some_and(|at| at <= now)
        && t.quota_hold_until <= now
        && terminal.limit_reset.is_none_or(|at| at <= now);
    if cli_quota_retry {
        t.phase = AutomationTargetPhase::Watching;
        t.reason = None;
        t.next_fire_mono = None;
        t.held_notified = None;
        t.make_retry_due(now, &spec.trigger);
    }
    if f.kimi_quota_blocked && !cli_quota_retry {
        let previous_retry = t.next_fire_mono;
        hold_target(rule, t, CLI_QUOTA, out);
        if spec.writer.is_some() {
            t.next_fire_mono = Some(terminal.limit_reset.map_or_else(
                || previous_retry.unwrap_or_else(|| now.saturating_add(QUOTA_RETRY_MS)),
                |reset| reset.max(now),
            ));
        }
        return;
    }
    // Only the context RPC can arm a manual writer. Neither a legacy
    // fire_now nor a changed rollout may turn this into an ordinary send.
    if let Some(p) = &t.context {
        if !p.valid(now) || !t.fire_now || spec.trigger != AutomationTrigger::ManualContext {
            t.clear_context();
            return;
        }
    } else if spec.trigger == AutomationTrigger::ManualContext {
        t.fire_now = false;
        t.next_fire_mono = None;
        return;
    }
    let forced = t.fire_now;
    // 작성 중 입력줄이 바뀐 FULL ACCESS 재시도도 사용자 편집과 겹쳐 쓰지 않는다.
    // 수동 전송은 일반 throttle을 건너뛰므로 새 문맥을 읽기 전에 여기서 기다린다.
    if t.prompt_changed && spec.full_access == Some(true) {
        let until = t.clock.settle_until.max(
            f.last_user_input_ms
                .map(|at| at.saturating_add(decide::OUTPUT_SETTLE_MS)),
        );
        if f.line_dirty || until.is_some_and(|at| now < at) {
            t.reason = Some(if f.line_dirty {
                "user-typing"
            } else {
                "retry-wait"
            });
            t.next_fire_mono = if f.line_dirty { None } else { until };
            return;
        }
        t.prompt_changed = false;
    }
    // FULL ACCESS: 화면에 뜬 승인 메뉴는 사람이 오기 전에 답한다 — 멈춤이 없어야 한다.
    // 차례·문구·조용한 시간 조건과 무관하게, 메뉴가 떠 있는 동안이 곧 보낼 때다.
    // 같은 터미널에 다른 쓰기가 있으면 넘긴다(쿨다운·미전송 글 보호는 그대로).
    if spec.full_access == Some(true) {
        if let Some(answer) = f.approval_answer {
            let menu = f.approval_menu;
            // 답한 뒤에도 같은 메뉴가 그대로면 그 답은 효과가 없었다 — 간격을 늘려 답하고
            // (`approval::AnsweredMenu`), 몇 번을 답해도 남으면 보류로 한 번만 알린다.
            if t.answered_menu.unchanged(menu) && !t.answered_menu.may_answer_again(now) {
                t.reason = Some("approval-pending");
                if t.answered_menu.stuck() && t.answered_menu.note_stuck() {
                    out.event(
                        rule,
                        AutomationChange::Held,
                        Some(&t.session_id),
                        Some("approval-pending"),
                        preview(&rule.spec, t.fires),
                    );
                }
                return;
            }
            let last_fired = if f.writing
                || out.writing_sessions.contains(&t.session_id)
                || out.fires.iter().any(|job| job.session_id == t.session_id)
            {
                Some(now)
            } else {
                t.clock.last_fired.max(f.last_injected_ms)
            };
            let blocked = f.typed_unsent
                || decide::guard(
                    &GuardFacts {
                        guard_suspended: terminal.suspended,
                        delegated: true,
                        last_fired,
                        ..GuardFacts::default()
                    },
                    now,
                )
                .is_some();
            if !blocked {
                t.fire_now = false;
                t.fire_state = FireState::Running;
                t.last_pty_submitted = None;
                out.event(
                    rule,
                    AutomationChange::Updated,
                    Some(&t.session_id),
                    Some(FULL_ACCESS_APPROVE),
                    None,
                );
                t.answered_menu.answered(menu, now);
                out.fires.push(FireJob {
                    config_version: None,
                    correlation_id: uuid::Uuid::new_v4(),
                    started: std::time::Instant::now(),
                    audit: None,
                    rule_id: rule.rule_id.clone(),
                    generation: t.generation,
                    decided_at: now,
                    session_id: t.session_id.clone(),
                    workload_id: terminal.workload_id.clone(),
                    text: answer.to_string(),
                    submit: true,
                    probe: None,
                    writer: None,
                    agent_pid: if spec.agents.is_some() || t.handoff_agent.is_some() {
                        terminal.agent_pid
                    } else {
                        None
                    },
                    agent_identity: if spec.agents.is_some() || t.handoff_agent.is_some() {
                        terminal
                            .agent_pid
                            .and_then(term_platform::identity::process_identity)
                    } else {
                        None
                    },
                    protected: false,
                    approved: false,
                    full_access: true,
                    approve_only: true,
                });
                return;
            }
        } else {
            // 메뉴가 사라졌다 — 지난 답은 효과가 있었다. 같은 글의 다음 메뉴는 첫 답부터.
            t.answered_menu.cleared();
        }
    }
    // Approval menus do not require a model call. Keep answering them while
    // waiting for a provider or a fresh step.
    if !forced && t.waiting_for_connection() {
        return;
    }
    // A new turn or an explicit cancellation retires the old observation.
    if t.no_step_retry_at.is_some()
        && [
            s.last_user_cancel,
            s.last_user_submit,
            s.last_delivered,
            s.turn_started,
        ]
        .into_iter()
        .flatten()
        .any(|at| Some(at) > t.clock.reviewed_at)
    {
        t.no_step_retry_at = None;
        if t.reason == Some(AI_NO_STEP) {
            t.reason = None;
            t.next_fire_mono = None;
            t.waiting_output = None;
        }
    }
    let repeat_no_step = t.no_step_retry_at.is_some_and(|at| now >= at);
    if !forced
        && !repeat_no_step
        && t.reason == Some(AI_NO_STEP)
        && t.waiting_output
            .as_ref()
            .map_or(f.last_output_ms <= t.clock.reviewed_at, |e| !e.changed())
    {
        return;
    }
    if !forced
        && now < t.duplicate_until
        && t.waiting_output
            .as_ref()
            .is_none_or(|epoch| !epoch.changed())
    {
        t.reason = Some("ai-duplicate");
        t.next_fire_mono = None;
        return;
    }
    if repeat_no_step && !forced && status.is_some_and(screen::agent_working) {
        t.reason = Some("agent-busy");
        t.next_fire_mono = None;
        return;
    }
    let due = if forced || repeat_no_step {
        Due::Now
    } else {
        decide::due(&spec.trigger, &t.clock, &s, now)
    };
    let throttled = if forced {
        None
    } else {
        decide::throttle(&t.clock, now)
    };
    let automatic_writer = spec.writer.is_some() && !forced;
    let quota_reset = terminal
        .limit_reset
        .filter(|&at| automatic_writer && at > now);
    // 한도 해제 시각과 규칙의 다음 차례 중 늦은 쪽에 보낼 수 있다.
    // 출력 문구처럼 아직 시각을 모르는 조건에는 카운트다운을 붙이지 않는다.
    let earliest = quota_reset.max(throttled.map(|(at, _)| at)).unwrap_or(now);
    let next_fire = match due {
        Due::Now => Some(earliest),
        Due::NotYet(next) => next.map(|at| at.max(earliest)),
    };
    // A writer should not compose another instruction for an exhausted CLI
    // while a handoff is probing the replacement subscription.
    if automatic_writer && (t.quota_hold_until > now || quota_reset.is_some()) {
        t.phase = AutomationTargetPhase::Watching;
        if t.quota_hold_until > now {
            t.reason = Some("handoff-quota");
            t.next_fire_mono = None;
        } else {
            t.reason = Some("usage-limit");
            t.next_fire_mono = next_fire;
        }
        t.held_notified = None;
        return;
    }
    match due {
        Due::NotYet(_) => {
            t.phase = AutomationTargetPhase::Watching;
            // 응답 끝을 기다리는데 이 터미널에서 차례 신호를 한 번도 못 받았으면
            // 그렇다고 보인다 — 신호 없는 CLI에서는 영영 보내지 않는다. 에이전트가 아직
            // 작업 중이라고 알리면 그것을 보인다 — 화면에 응답이 끝난 것처럼 보여도
            // (Claude가 백그라운드 에이전트를 기다리며 중간 보고를 남겼다) 기다리는 까닭이다.
            t.reason = if throttled.is_some() && t.reason == Some(REPLY_DROPPED) {
                // 버린 답 뒤의 대기가 끝날 때까지 그 까닭을 보인다.
                t.reason
            } else if t.clock.fail_streak > 0 && t.last_failure.is_some() {
                // 수동 실행이 실패했을 때 다음 정기 실행이 멀어도 실패와 재시도 대상을 숨기지 않는다.
                t.last_failure
            } else if spec.trigger != AutomationTrigger::AgentDone {
                None
            } else if !f.turn_signal_seen {
                Some("no-turn-signal")
            } else if status == Some("busy") {
                Some("agent-busy")
            } else {
                None
            };
            t.held_notified = None;
            t.next_fire_mono = next_fire;
        }
        Due::Now => {
            if let Some((until, reason)) = throttled {
                // 쓰지 못한 보냄을 다시 하기까지 쉰다(사람이 할 일은 없다). 재시도 대기에도
                // 마지막 실패의 실제 이유를 보인다.
                let reason = match t.last_failure {
                    _ if t.reason == Some(WRITER_QUEUED) => WRITER_QUEUED,
                    _ if t.reason == Some(REPLY_DROPPED) => REPLY_DROPPED,
                    Some(failure) if reason == "retry-wait" => failure,
                    _ => reason,
                };
                t.phase = AutomationTargetPhase::Watching;
                t.reason = Some(reason);
                t.held_notified = None;
                t.next_fire_mono = Some(until);
                return;
            }
            // AI가 쓰는 글은 작업 중인 CLI에 보내지 않는다(`session_moved_since`). 매 틱 요청을
            // 만들었다 버리면 다른 터미널의 AI 차례까지 가져간다 — 차례가 끝나기를 기다린다.
            if automatic_writer
                && (spec.protected != Some(true) || spec.full_access == Some(true))
                && status.is_some_and(screen::agent_working)
            {
                t.phase = AutomationTargetPhase::Watching;
                t.reason = Some(if status == Some("waiting") {
                    "agent-waiting"
                } else {
                    "agent-busy"
                });
                t.held_notified = None;
                t.next_fire_mono = None;
                return;
            }
            // 규칙이 남긴 글자가 줄에 아직 있으면 그 아래에 또 쓰지 않는다 — 사람의 줄과 달리 화면
            // 상태를 보지 않는 위임 규칙도 기다린다.
            if f.typed_unsent {
                hold_target(rule, t, "unsent-input", out);
                return;
            }
            let blocked = decide::guard(
                &GuardFacts {
                    guard_suspended: terminal.suspended,
                    agent_missing: !t.accepts_agent(spec, terminal.agent.as_deref()),
                    user_input_at: s.last_user_input,
                    line_dirty: f.line_dirty,
                    approval_requested: f.approval_requested,
                    agent_waiting: status == Some("waiting"),
                    screen_block: f.screen_block,
                    agent_busy: status == Some("busy"),
                    other_draft: out.drafted.get(&t.session_id).is_some_and(|(by, at)| {
                        *by != rule.rule_id && f.last_user_submit_ms.is_none_or(|sent| sent <= *at)
                    }),
                    delegated: !spec.protected.unwrap_or(false) || spec.full_access == Some(true),
                    // 위임 규칙은 확인 대기나 입력 중인 화면에서도 본다.
                    // 같은 화면을 보고 두 규칙이 보내지 않게, 이전 틱부터 작성 중인
                    // 입력과 이번 틱에 정한 입력도 터미널 단위로 가린다. 규칙이 아닌 쓰기
                    // (터미널 연결·예약 명령·팔레트)가 아직 쓰는 중인 줄도 그렇다.
                    last_fired: if f.writing
                        || out.writing_sessions.contains(&t.session_id)
                        || out.fires.iter().any(|job| job.session_id == t.session_id)
                    {
                        Some(now)
                    } else {
                        t.clock.last_fired.max(f.last_injected_ms)
                    },
                },
                now,
            );
            // "지금 보내기"는 한 번만 — 막혔으면 보내지 않고 그 이유를 보인다.
            match blocked {
                Some(reason) => hold_target(rule, t, reason, out),
                None => {
                    if cli_quota_retry {
                        // 다음 출력부터 한도를 다시 판정한다. 이전 화면을 다시 읽어 영구 보류하지 않는다.
                        if let Some(watch) = watches()
                            .as_mut()
                            .and_then(|map| map.get_mut(&t.session_id))
                        {
                            watch.retry_kimi_quota();
                        }
                    }
                    if spec.protected == Some(true) && t.phase == AutomationTargetPhase::Held {
                        out.event(
                            rule,
                            AutomationChange::Updated,
                            Some(&t.session_id),
                            Some("released"),
                            preview(&rule.spec, t.fires),
                        );
                    }
                    // 수동 요청은 한 번만 처리한다. 자동 작성은 조건과 횟수를 소비하지 않고
                    // 자리가 나면 그때의 화면과 입력 권한을 다시 확인한다.
                    if automatic_writer
                        && out
                            .writer_turns
                            .as_mut()
                            .is_some_and(|turns| !turns.take(&t.session_id))
                    {
                        t.phase = AutomationTargetPhase::Watching;
                        t.reason = Some(WRITER_QUEUED);
                        t.held_notified = None;
                        t.next_fire_mono = None;
                        return;
                    }
                    t.fire_now = false;
                    let text = if spec.writer.is_some() {
                        // AI가 쓴다 — 쓰기 스레드가 받아 온다.
                        String::new()
                    } else {
                        let Some(text) = spec.text_for(t.fires) else {
                            // 차례가 다 끝났다(보통은 마지막 단계를 보낸 순간 끝낸다).
                            not_run::note(rule, t, not_run::TARGET_DONE, out);
                            t.finish("steps-done");
                            out.event(
                                rule,
                                AutomationChange::TargetDone,
                                Some(&t.session_id),
                                Some("steps-done"),
                                None,
                            );
                            return;
                        };
                        text.to_string()
                    };
                    let writer = spec.writer.as_ref().map(|writer| WriterJob {
                        armed_owner: t.armed_owner.take(),
                        retry_delivery: None,
                        request: AiRequest {
                            write_permit: Arc::downgrade(t.write_permit.insert(Arc::new(()))),
                            generation: 0, // 실행 확정 시 엔진 잠금 안에서 발급한다.
                            armed_generation: if forced {
                                t.armed_generation.take()
                            } else {
                                None
                            },
                            input_cancel: f.input_cancel.clone(),
                            // FULL ACCESS는 다른 탭을 보는 동안에도 원래 세션에서 계속한다.
                            // Esc·Ctrl-C와 AiTurn의 입력 권한·셸 검사는 그대로 둔다.
                            focus_left: if spec.full_access == Some(true) {
                                None
                            } else {
                                f.focus_left.clone()
                            },
                            user_input: f.user_input.clone(),
                            output: f.output.clone(),
                        },
                        context: t.context.take(),
                        policy: writer.policy.clone(),
                        config_generation: AI_CONFIG_GENERATION.load(Ordering::Relaxed),
                        goal: writer.goal.clone(),
                        continuous: writer.continuous.unwrap_or(false),
                        suggest_commits: spec.commits_enabled(),
                        forced,
                        retry_no_step: repeat_no_step,
                        agent: terminal.agent.clone(),
                        agent_pid: terminal.agent_pid,
                        sent: t.ai_sent.clone(),
                        previous: t.report.clone(),
                        fires: t.fires,
                        max_fires: spec.effective_max_fires(),
                        avoid: spec
                            .stop_phrase
                            .iter()
                            .chain(match &spec.trigger {
                                AutomationTrigger::Output { phrase } => Some(phrase),
                                _ => None,
                            })
                            .cloned()
                            .collect(),
                    });
                    t.phase = AutomationTargetPhase::Watching;
                    t.duplicate_until = 0;
                    t.waiting_output = None;
                    t.safety = None;
                    t.reason = writer.is_some().then_some(AI_WRITING);
                    t.partial = None;
                    t.review = None;
                    t.held_notified = None;
                    t.next_fire_mono = None;
                    // 조건(문구·다음 차례·조용한 시간)은 터미널에 닿았을 때 쓴 것으로 친다 —
                    // 쓰지 못했거나 미룬 보냄은 다시 해야 한다.
                    t.fire_state = FireState::Running;
                    t.last_pty_submitted = None;
                    out.fires.push(FireJob {
                        config_version: None,
                        correlation_id: uuid::Uuid::new_v4(),
                        started: std::time::Instant::now(),
                        rule_id: rule.rule_id.clone(),
                        generation: t.generation,
                        decided_at: now,
                        session_id: t.session_id.clone(),
                        workload_id: terminal.workload_id.clone(),
                        text,
                        // 이전 앱에서 '입력만'으로 저장한 규칙도 FULL ACCESS면 Enter까지 보낸다.
                        submit: spec.submit || spec.full_access == Some(true),
                        probe: spec
                            .stall_limit
                            .zip(terminal.agent_pid)
                            .map(|(limit, pid)| progress::Probe {
                                pid,
                                limit,
                                last: t.tree_fingerprint,
                                stalls: t.stalls,
                            }),
                        writer,
                        agent_pid: if spec.agents.is_some()
                            || t.handoff_agent.is_some()
                            || spec.writer.is_some()
                        {
                            terminal.agent_pid
                        } else {
                            None
                        },
                        agent_identity: if spec.agents.is_some()
                            || t.handoff_agent.is_some()
                            || spec.writer.is_some()
                        {
                            terminal
                                .agent_pid
                                .and_then(term_platform::identity::process_identity)
                        } else {
                            None
                        },
                        protected: spec.protected.unwrap_or(false)
                            && spec.full_access != Some(true),
                        approved: false,
                        full_access: spec.full_access == Some(true),
                        approve_only: false,
                        audit: None,
                    });
                }
            }
        }
    }
}

/// 고른 터미널이 모두 끝났으면 규칙을 끝낸다.
fn maybe_end(rt: &mut RuleRt, out: &mut Outbox) {
    if rt.rule.status == AutomationStatus::Ended
        || !matches!(rt.rule.spec.target, AutomationTarget::Sessions { .. })
        || rt.targets.is_empty()
        || rt
            .targets
            .iter()
            .any(|t| t.phase != AutomationTargetPhase::Done || t.in_flight())
    {
        return;
    }
    let completed = rt.targets.iter().any(|t| {
        matches!(
            t.reason,
            Some("stop-phrase" | "max-fires" | "steps-done" | AI_DONE)
        )
    });
    let stalled = rt.targets.iter().any(|t| t.reason == Some(NO_PROGRESS));
    // 마지막 대상의 작성 중단을 규칙 전체의 성공으로 바꾸거나 두 번 알리지 않는다.
    let interrupted = out.events.last().is_some_and(|event| {
        event.rule_id == rt.rule.rule_id && event.reason_code.as_deref() == Some(AI_SESSION_ENDED)
    });
    let reason = if interrupted {
        AI_SESSION_ENDED
    } else if completed {
        "completed"
    } else if stalled {
        NO_PROGRESS
    } else {
        "sessions-exited"
    };
    rt.rule.status = AutomationStatus::Ended;
    rt.rule.ended_reason = Some(reason.to_string());
    rt.rule.updated_at_ms = wall_now_ms();
    out.persist_rule(&rt.rule);
    out.event(&rt.rule, AutomationChange::Ended, None, Some(reason), None);
}

// ---------------------------------------------------------------------------
// 쓰기

fn hold_target(rule: &AutomationRule, t: &mut TargetRt, reason: &'static str, out: &mut Outbox) {
    // 비보호 수동 실행은 다른 쓰기나 쿨다운이 풀릴 때까지 예약을 유지한다.
    if reason == "cooldown" && t.fire_now && rule.spec.protected != Some(true) {
        t.phase = AutomationTargetPhase::Watching;
        t.reason = Some(reason);
        t.next_fire_mono = None;
        t.held_notified = None;
        return;
    }
    // 연결 오류를 다시 시도했지만 입력 보호에 막혔다면 이전 오류를 유지해 다시 시도할 수 있어야 한다.
    let retry_failure = t
        .fire_now
        .then_some(t.last_failure)
        .flatten()
        .filter(|failure| matches!(*failure, AI_AUTH | AI_REJECTED | AI_MAX_TOKENS | AI_QUOTA));
    t.phase = AutomationTargetPhase::Held;
    t.reason = Some(reason);
    t.next_fire_mono = None;
    let attention = decide::hold_needs_attention(reason);
    if t.fire_now || (attention && t.held_notified != Some(reason)) {
        out.event(
            rule,
            AutomationChange::Held,
            Some(&t.session_id),
            Some(reason),
            preview(&rule.spec, t.fires),
        );
    }
    if attention {
        t.held_notified = Some(reason);
    }
    t.clear_context();
    t.settle_manual_fire(AutomationFireStatus::Unconfirmed);
    t.fire_now = false;
    if let Some(failure) = retry_failure {
        t.phase = AutomationTargetPhase::Paused;
        t.reason = Some(failure);
        t.held_notified = None;
    }
}

// 수동 예약과 실제 작성 사이에 writer가 다시 붙으면 같은 view_id라도 새 권한이다.
#[derive(Clone)]
struct WriterLease {
    session: std::sync::Weak<SessionEntry>,
    view: Option<ViewId>,
    epoch: String,
}

impl WriterLease {
    fn is_current(&self) -> bool {
        let Some(session) = self.session.upgrade() else {
            return false;
        };
        let owner = session.owner_view.lock().unwrap_or_else(|p| p.into_inner());
        self.view == *owner && self.epoch == session.current_epoch()
    }

    fn capture(session: &Arc<SessionEntry>) -> Self {
        let owner = session.owner_view.lock().unwrap_or_else(|p| p.into_inner());
        Self {
            session: Arc::downgrade(session),
            view: owner.clone(),
            epoch: session.current_epoch(),
        }
    }

    fn matches(&self, turn: &AiTurn) -> bool {
        self.session.ptr_eq(&Arc::downgrade(&turn.session))
            && self.view == turn.owner
            && self.epoch == turn.epoch
    }
}

impl WriterJob {
    // 직접 입력한 글도 PTY에 되비친다. 이미 보낸 요청의 답만 검토용으로
    // 받을 수 있고, 별도로 승인한 전송 문맥은 원래의 유효 범위를 지킨다.
    fn can_receive_reply(&self) -> bool {
        !self.request.output_changed() || (self.context.is_none() && self.request.input_changed())
    }

    fn owns_turn(&self, turn: &AiTurn) -> bool {
        match &self.armed_owner {
            Some(lease) => lease.matches(turn),
            None => self.request.armed_generation.is_none(),
        }
    }
}

/// 포커스와 무관하게 AI 요청을 시작한 세션과 입력 권한을 고정한다.
/// writer가 없는 백그라운드 세션도 중간에 권한이 넘어갔다 돌아오면 epoch가 다르다.
struct AiTurn {
    shell: Arc<shell::Incarnation>,
    request: AiRequest,
    session: Arc<SessionEntry>,
    owner: Option<ViewId>,
    epoch: String,
    revision: u64,
}

impl AiTurn {
    fn check_destination(
        &self,
        state: &DaemonState,
        actor: &term_pty::actor::SessionActorHandle,
    ) -> Result<(), &'static str> {
        if !state
            .session(&actor.session_id())
            .is_some_and(|s| Arc::ptr_eq(&s, &self.session))
        {
            return Err(DEFERRED);
        }
        drop(self.lock_owner()?);
        if !actor
            .input_process()
            .is_some_and(|pid| self.shell.owns(pid))
        {
            return Err(AI_SHELL_CHANGED);
        }
        Ok(())
    }

    fn capture(
        session: &Arc<SessionEntry>,
        request: AiRequest,
        shell: shell::Incarnation,
        revision: impl FnOnce() -> u64,
    ) -> Self {
        let owner = session.owner_view.lock().unwrap_or_else(|p| p.into_inner());
        Self {
            shell: Arc::new(shell),
            session: Arc::clone(session),
            request,
            owner: owner.clone(),
            epoch: session.current_epoch(),
            revision: revision(),
        }
    }

    // 본문과 Enter 각각의 큐 등록까지 엔진 잠금을 넘긴다. PTY 완료 대기 전 해제한다.
    fn lock_request(&self) -> Result<MutexGuard<'static, Option<Engine>>, &'static str> {
        let guard = engine();
        if guard
            .as_ref()
            .and_then(|e| e.latest_ai.get(&self.session.session_id))
            != Some(&self.request.generation)
            || self.request.cancelled()
        {
            return Err(DEFERRED);
        }
        Ok(guard)
    }

    // attach와 take_control도 owner_view를 잡은 채 epoch를 갱신한다.
    fn lock_owner(&self) -> Result<MutexGuard<'_, Option<ViewId>>, &'static str> {
        let owner = self
            .session
            .owner_view
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if *owner != self.owner || self.session.current_epoch() != self.epoch {
            return Err(AI_OWNER_CHANGED);
        }
        Ok(owner)
    }
}

/// 위임 규칙의 텍스트를 대상 PTY에 쓰고 `submit`이면 Enter를 전송한다.
/// 규칙 상태와 대상 CLI는 각 쓰기 전에 다시 확인한다.
fn write_job(
    state: &Arc<DaemonState>,
    job: &FireJob,
    text: &str,
    turn: Option<AiTurn>,
) -> Result<(), &'static str> {
    if !still_writable(job, state.now_ms()) || !agent_still_running(state, job) {
        return Err(DEFERRED);
    }
    let actor = actor_for(state, &job.workload_id).ok_or("session-gone")?;
    if actor.session_id() != job.session_id {
        return Err(DEFERRED);
    }
    if let Some(expected) = &turn {
        expected.check_destination(state, &actor)?;
        if composition_invalidated(&job.session_id, job.decided_at) {
            return Err(DEFERRED);
        }
        if expected.request.input_changed() {
            return Err(PROMPT_CHANGED);
        }
        if expected.request.output_changed() {
            return Err(DEFERRED);
        }
        if actor.input_revision() != expected.revision
            || session_moved_since(&job.session_id, job.decided_at)
        {
            return Err(PROMPT_CHANGED);
        }
    }
    if state.guard_view(&job.workload_id).0.is_suspended() {
        return Err("guard-suspended");
    }
    if !cli_reads_input(&actor, job.agent_pid) {
        return Err(CLI_NOT_READING);
    }
    let block = || {
        if !still_writable(job, state.now_ms())
            || !agent_still_running(state, job)
            || watches()
                .as_ref()
                .and_then(|map| map.get(&job.session_id))
                .is_some_and(SessionWatch::kimi_quota_blocked)
        {
            return Some(DEFERRED);
        }
        if state.guard_view(&job.workload_id).0.is_suspended() {
            return Some("guard-suspended");
        }
        (!cli_reads_input(&actor, job.agent_pid)).then_some(CLI_NOT_READING)
    };
    use inject::InputMode;
    let (attempt, mode) = if job.protected {
        // 차례를 잡으면 마지막 자동 입력 시각이 바뀐다. 쓸 수 없는 여러 줄은 그 전에 거절한다.
        if job.approved && text.contains(['\r', '\n']) && !bracketed_paste(&job.session_id) {
            return Err("multiline-unprotected");
        }
        let attempt = claim_injection(state, &job.session_id, job.submit)?;
        (
            attempt,
            if job.approved {
                InputMode::Reviewed
            } else {
                InputMode::Guarded
            },
        )
    } else {
        let attempt =
            claim_delegated_injection(state, &job.session_id, job.submit).map_err(|reason| {
                tracing::debug!(reason, "automation fire deferred");
                DEFERRED
            })?;
        (attempt, InputMode::Delegated)
    };
    inject::type_versioned(
        state,
        &actor,
        &job.session_id,
        attempt,
        text,
        job.submit,
        mode,
        turn,
        block,
        true,
    )
    .map_err(TypeError::reason)?;
    crate::model_watch::note_input(state.now_ms(), &job.workload_id);
    Ok(())
}

/// 쓰기 스레드의 일: 진행 없음 검사 → (AI가 쓰는 규칙이면) 다음 지시 받기 → 쓰기.
fn run_job(state: &Arc<DaemonState>, job: &FireJob) -> FireOutcome {
    run_job_with(state, job, compose_for)
}

fn run_job_with(
    state: &Arc<DaemonState>,
    job: &FireJob,
    compose: impl FnOnce(
        &Arc<DaemonState>,
        &FireJob,
        &WriterJob,
    ) -> Result<(String, Option<writer::Report>), Unwritten>,
) -> FireOutcome {
    // 정한 뒤 AI CLI가 끝났다 — 지시를 받아 둘 곳이 없다(쓰기 직전에 다시 본다).
    if !agent_still_running(state, job) {
        return FireOutcome::of(Err(DEFERRED));
    }
    // 살아 있어도 입력을 받지 않는다(끝나는 중·멈춤) — AI도 부르지 않는다.
    let Some(actor) = actor_for(state, &job.workload_id) else {
        return FireOutcome::of(Err("session-gone"));
    };
    if !cli_reads_input(&actor, job.agent_pid) {
        return FireOutcome::of(Err(CLI_NOT_READING));
    }
    let turn = if let Some(ai) = &job.writer {
        let Some(session) = state.session(&job.session_id) else {
            return FireOutcome::of(Err("session-gone"));
        };
        if session.workload_id != job.workload_id || actor.session_id() != job.session_id {
            return FireOutcome::of(Err(DEFERRED));
        }
        let Some(shell) = shell::Incarnation::capture(&actor) else {
            return FireOutcome::of(Err(AI_SHELL_CHANGED));
        };
        let turn = AiTurn::capture(&session, ai.request.clone(), shell, || {
            actor.input_revision()
        });
        // 이후 본문과 Enter 큐 등록은 이 turn의 권한과 실행 세대를 다시 검사한다.
        if !ai.owns_turn(&turn) {
            return FireOutcome::of(Err(AI_OWNER_CHANGED));
        }
        Some(turn)
    } else {
        None
    };
    let review_draft = turn.as_ref().map(draft::Draft::capture);
    drop(actor);
    // 진행 없음: 보내기 직전의 작업 트리를 지난번과 견준다.
    let checked = if let Some(probe) = job.probe {
        let Ok(_lease) = state.model_lease() else {
            return FireOutcome::of(Err(DEFERRED));
        };
        Some(_lease.measure(|| probe.check()))
    } else {
        None
    };
    if checked.is_some_and(|c| c.agent_gone) {
        return FireOutcome::of(Err(DEFERRED));
    }
    if checked.is_some_and(|c| c.stalled_out) {
        return FireOutcome {
            checked,
            ..FireOutcome::of(Err(NO_PROGRESS))
        };
    }
    let mut report = None;
    let written = if job.approved {
        Some(job.text.clone())
    } else {
        match &job.writer {
            None => None,
            Some(ai) => match compose(state, job, ai) {
                Ok((text, note)) => {
                    report = note;
                    Some(text)
                }
                Err(failure) => {
                    // 새 셸의 첫 출력 때문에 HTTP 요청이 먼저 중단돼도 이전 셸의
                    // 예약은 취소로 끝낸다. 새 셸에서 재시도하면 안 된다.
                    if failure.reason == DEFERRED && ai.request.output_changed() {
                        if let (Some(turn), Some(actor)) =
                            (turn.as_ref(), actor_for(state, &job.workload_id))
                        {
                            if let Err(reason) = turn.check_destination(state, &actor) {
                                return FireOutcome::of(Err(reason));
                            }
                        }
                    }
                    return FireOutcome {
                        report: failure.report.map(|report| *report),
                        detail: failure.detail,
                        retry_at: failure.retry_at,
                        replied: failure.replied,
                        ..FireOutcome::of(Err(failure.reason))
                    };
                }
            },
        }
    };
    let text = written.as_deref().unwrap_or(&job.text);
    let output_cursor = job.writer.as_ref().and_then(|_| {
        watches()
            .as_ref()
            .and_then(|map| map.get(&job.session_id))
            .map(|watch| watch.context_end)
    });
    // Check earlier rejections even when the new text qualifies for direct
    // input. Keep declined text and feedback out of model requests.
    let needs_review = job.writer.is_some()
        && !job.approved
        && !job.full_access
        && (safety::gate(job, text) || {
            let history = engine().as_ref().map(|e| Arc::clone(&e.history));
            history.is_some_and(|events| quality::repeated(&events, job, text, wall_now_ms()))
        });
    let result = if needs_review && json_len(text) > limits::REVIEW_TEXT_MAX_BYTES {
        // 넘치는 답은 검토 창에 실어 보낼 수 없다 — 검토를 열지 않고 사유와 함께 거절한다.
        // 프레임 상한은 JSON으로 인코딩한 바이트 기준이라 원문 바이트 수로 재면 안 된다.
        Err(AI_REPLY_TOO_LONG)
    } else if needs_review {
        Err(AI_APPROVAL)
    } else {
        write_job(state, job, text, turn)
    };
    FireOutcome {
        result,
        checked,
        written,
        output_cursor,
        report,
        review_draft,
        ..FireOutcome::of(Ok(()))
    }
}

// 작성에 실패한 경우에는 검토용 초안이나 PTY 실행 결과가 없다.
struct Unwritten {
    report: Option<Box<writer::Report>>,
    reason: &'static str,
    detail: Option<String>,
    retry_at: Option<u64>,
    /// 답은 왔지만 그사이 터미널이 움직여 버렸다.
    replied: bool,
}

/// AI에게 다음 지시를 받는다. 받지 못했거나 칠 글이 아닌 답이면 그 결과(이유·풀어 쓴
/// 한 줄·다시 할 시각).
fn compose_for(
    state: &Arc<DaemonState>,
    job: &FireJob,
    ai: &WriterJob,
) -> Result<(String, Option<writer::Report>), Unwritten> {
    let unwritten = |reason: &'static str, detail: Option<String>| Unwritten {
        report: None,
        reason,
        detail,
        retry_at: None,
        replied: false,
    };
    // 시작 전 이미 바뀐 입력줄의 문맥으로는 요청하지 않는다.
    if ai.request.input_changed()
        || !still_wanted(job, state.now_ms())
        || session_moved_since(&job.session_id, job.decided_at)
    {
        return Err(unwritten(DEFERRED, None));
    }
    // FULL ACCESS는 민감한 목표도 막지 않는다 — 그 위험은 규칙을 만들 때 사람이 감수했다.
    if !job.full_access && (ai.goal == "[redacted]" || history::sensitive(&ai.goal)) {
        return Err(unwritten("ai-sensitive", None));
    }
    let endpoint = match writer::endpoint_for(state, ai.policy.as_ref()) {
        Ok(Some(endpoint)) => endpoint,
        Ok(None) => return Err(unwritten(AI_NOT_CONFIGURED, None)),
        Err(detail) => return Err(unwritten(AI_ERROR, Some(detail))),
    };
    let (screen, screen_end) = if ai.context.is_some() {
        (String::new(), 0)
    } else {
        session_context(&job.session_id)
    };
    // 요청 중 사용자 입력은 수동 검토로 돌린다. 취소·세션 종료 등은 작성 자체를 중단한다.
    let keep_going = || {
        ai.can_receive_reply()
            && ai.context.as_ref().is_none_or(|p| p.valid(state.now_ms()))
            && still_wanted(job, state.now_ms())
            && writer_agent_matches(ai, current_agent_pid(state, &job.workload_id))
            && !composition_invalidated(&job.session_id, job.decided_at)
    };
    if !keep_going() {
        return Err(unwritten(DEFERRED, None));
    }
    // Bind AI approval to the exact changes present *before* inference. Keep
    // the snapshot on the owner thread, never on a detached HTTP worker.
    let (snapshot, mixed) = if ai.suggest_commits
        && job.full_access
        && job.submit
        && ai.context.is_none()
        && ai.sent.last().is_some_and(|last| {
            last.submitted && last.cursor.is_some_and(|cursor| screen_end > cursor)
        })
        && ai
            .previous
            .as_ref()
            .and_then(|previous| previous.wait_cursor)
            .is_none_or(|cursor| screen_end > cursor)
        && still_writable(job, state.now_ms())
        && agent_still_running(state, job)
    {
        match ai.previous.as_ref().zip(ai.agent_pid) {
            Some((previous, pid)) => match previous.commits.snapshot(pid, &screen) {
                Ok(snapshot) => (Some(snapshot), false),
                Err(error) => (None, commit::is_mixed(&error)),
            },
            None => (None, false),
        }
    } else {
        (None, false)
    };
    if !keep_going() {
        return Err(unwritten(DEFERRED, None));
    }
    // Retiring the receiver also retires all retries, even if the same target
    // has already moved on to another job by the time a late HTTP call returns.
    let receiver = Arc::new(());
    let active = Arc::downgrade(&receiver);
    let request_state = Arc::clone(state);
    let request_job = job.clone();
    let (reply_tx, reply_rx) = std::sync::mpsc::channel();
    if let Err(error) = std::thread::Builder::new()
        .name("automation-ai-http".into())
        .spawn(move || {
            let request_ai = request_job.writer.as_ref().expect("writer job");
            let request_keep_going = || {
                request_ai
                    .context
                    .as_ref()
                    .is_none_or(|p| p.valid(request_state.now_ms()))
                    && request_ai.can_receive_reply()
                    && active.upgrade().is_some()
                    && still_wanted(&request_job, request_state.now_ms())
                    && writer_agent_matches(
                        request_ai,
                        current_agent_pid(&request_state, &request_job.workload_id),
                    )
                    && !composition_invalidated(&request_job.session_id, request_job.decided_at)
            };
            if let Some(ticket) = &request_ai.context {
                let answer =
                    ticket.send(&request_state, &request_job, &endpoint, &request_keep_going);
                let _ = reply_tx.send(answer.map(|next| writer::Decision { next, report: None }));
                return;
            }
            let input = writer::ComposeInput {
                goal: &request_ai.goal,
                continuous: request_ai.continuous,
                suggest_commits: request_ai.suggest_commits,
                full_access: request_job.full_access,
                agent: request_ai.agent.as_deref(),
                screen: &screen,
                screen_end,
                forced: request_ai.forced,
                retry_no_step: request_ai.retry_no_step,
                manual_check: request_ai.forced
                    && request_ai.armed_owner.is_some()
                    && request_ai
                        .policy
                        .as_ref()
                        .is_some_and(|p| p.safety.is_some()),
                sent: &request_ai.sent,
                previous: request_ai.previous.as_ref(),
                fires: request_ai.fires,
                max_fires: request_ai.max_fires,
                avoid: &request_ai.avoid,
            };
            let mut reply = writer::tracked_compose(
                &request_state.providers,
                (
                    &request_job.rule_id,
                    request_job.correlation_id,
                    Some(crate::model_history::session_token(
                        request_job.session_id.as_str(),
                    )),
                ),
                request_ai.policy.as_ref(),
                &endpoint,
                &input,
                &|| !request_ai.request.input_changed() && !request_ai.request.output_changed(),
                &request_keep_going,
            );
            // Outside the engine lock, before the first instruction can reach the CLI.
            if let (true, Ok(decision)) = (input.suggest_commits, &mut reply) {
                if let Some(report) = &mut decision.report {
                    let subject = report.commit_message.take();
                    if let Some(pid) = request_ai.agent_pid.filter(|_| request_keep_going()) {
                        report.commits.observe(pid, subject);
                    }
                }
            }
            let _ = reply_tx.send(reply);
        })
    {
        return Err(unwritten(
            AI_ERROR,
            Some(format!("could not start the AI request worker: {error}")),
        ));
    }
    // blocking reqwest 호출 자체는 중간에 깨울 수 없으므로 결과 대기만 분리한다. 멈추면
    // 현재 작업은 바로 끝내 재개를 막지 않고, 남은 HTTP 작업의 답은 채널이 닫혀 버려진다.
    let mut reply = loop {
        if !keep_going() {
            return Err(unwritten(DEFERRED, None));
        }
        match reply_rx.recv_timeout(Duration::from_millis(50)) {
            Ok(reply) => break reply,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err(unwritten(
                    AI_ERROR,
                    Some("the AI request worker stopped without a response".into()),
                ));
            }
        }
    };
    // 부르는 사이 터미널이 움직였으면(새 차례·사람의 취소·다른 쓰기) 그 전 화면을 보고 쓴
    // 답은 버린다 — 다음 틱이 다시 가린다.
    let dropped = Unwritten {
        replied: reply.is_ok(),
        ..unwritten(DEFERRED, None)
    };
    if !keep_going() {
        return Err(dropped);
    }
    // 이전 프롬프트의 완료 판정이나 오류로 새 차례를 끝내지 않는다.
    if !matches!(
        &reply,
        Ok(writer::Decision {
            next: writer::Next::Instruction(_),
            ..
        })
    ) && session_moved_since(&job.session_id, job.decided_at)
    {
        return Err(dropped);
    }
    if let Ok(decision) = &mut reply {
        // Reject a self-triggering instruction before considering any Git write.
        if let writer::Next::Instruction(text) = &decision.next {
            if let Some(phrase) = ai
                .avoid
                .iter()
                .find(|p| contains_ignore_ascii_case(text, p))
            {
                return Err(unwritten(
                    AI_ERROR,
                    Some(format!(
                        "the AI's instruction contains \"{phrase}\", which would trigger this rule itself — not sent"
                    )),
                ));
            }
        }
        if let Some(report) = &mut decision.report {
            commit::apply_delegation(state, job, ai, snapshot, mixed, report);
        }
    }
    match reply {
        Ok(writer::Decision {
            next: writer::Next::Instruction(text),
            report,
        }) => Ok((text, report)),
        Ok(writer::Decision {
            next: writer::Next::NoStep,
            report,
        }) => Err(Unwritten {
            report: report.map(Box::new),
            ..unwritten(AI_NO_STEP, None)
        }),
        Ok(writer::Decision {
            next: writer::Next::Done(summary),
            report,
        }) => Err(Unwritten {
            report: report.map(Box::new),
            ..unwritten(AI_DONE, summary)
        }),
        Err(failure) => Err(unwritten_from(failure, state.now_ms())),
    }
}

/// AI 호출이 실패한 까닭을 엔진이 아는 결과로 바꾼다.
fn unwritten_from(failure: writer::Failure, now: u64) -> Unwritten {
    let unwritten = |reason: &'static str, detail: Option<String>| Unwritten {
        report: None,
        reason,
        detail,
        retry_at: None,
        replied: false,
    };
    match failure.kind {
        // 로컬 자원 한도로 아직 못 부르는 것은 AI 오류가 아니다 — 실패로 세지 않고
        // 잠깐 쉬었다 다음 틱에 다시 한다.
        writer::FailureKind::Transient if failure.is_admission() => Unwritten {
            retry_at: Some(now.saturating_add(ADMISSION_RETRY_MS)),
            ..unwritten(DEFERRED, None)
        },
        writer::FailureKind::EmptyReply => unwritten(AI_EMPTY_REPLY, None),
        writer::FailureKind::Transient => Unwritten {
            retry_at: failure.retry_after.map(|wait| {
                let wait = u64::try_from(wait.as_millis()).unwrap_or(u64::MAX);
                now.saturating_add(wait)
            }),
            ..unwritten(AI_ERROR, Some(failure.message))
        },
        writer::FailureKind::RateLimited(wait) => Unwritten {
            retry_at: wait.map(|wait| {
                let wait = u64::try_from(wait.as_millis()).unwrap_or(u64::MAX);
                now.saturating_add(wait)
            }),
            ..unwritten(AI_RATE_LIMITED, Some(failure.message))
        },
        writer::FailureKind::Auth => unwritten(AI_AUTH, Some(failure.message)),
        writer::FailureKind::BudgetExhausted => unwritten(AI_BUDGET, None),
        writer::FailureKind::QuotaExhausted => Unwritten {
            retry_at: failure.retry_after.map(|wait| {
                let wait = u64::try_from(wait.as_millis()).unwrap_or(u64::MAX);
                now.saturating_add(wait)
            }),
            ..unwritten(AI_QUOTA, Some(failure.message))
        },
        writer::FailureKind::Rejected => unwritten(AI_REJECTED, Some(failure.message)),
        writer::FailureKind::RejectedMaxTokens => unwritten(AI_MAX_TOKENS, Some(failure.message)),
    }
}

fn writer_agent_matches(ai: &WriterJob, current_pid: Option<u32>) -> bool {
    ai.agent_pid == current_pid
}

/// 그 세션의 최근 출력(AI에게 줄 문맥).
fn session_context(session_id: &SessionId) -> (String, u64) {
    watches()
        .as_ref()
        .and_then(|map| map.get(session_id))
        .map(|watch| (watch.context().to_string(), watch.context_end))
        .unwrap_or_default()
}

/// `at` 뒤로 터미널이 움직였는가 — 새 차례가 시작됐거나 사람이 입력·제출·취소했거나 다른 쓰기가
/// 쳤거나, 에이전트가 지금 일하거나 확인을 기다린다.
fn session_moved_since(session_id: &SessionId, at: u64) -> bool {
    context_changed(session_id, at, true)
}

fn composition_invalidated(session_id: &SessionId, at: u64) -> bool {
    context_changed(session_id, at, false)
}

fn context_changed(session_id: &SessionId, at: u64, include_input: bool) -> bool {
    watches()
        .as_ref()
        .and_then(|map| map.get(session_id))
        .is_none_or(|watch| {
            let last_action = [
                watch.turn_started_ms,
                watch.last_injected_ms,
                watch.last_delivered_ms,
            ]
            .into_iter()
            .flatten()
            .max();
            watch.kimi_quota_blocked()
                || (include_input && watch.last_user_input_ms.is_some_and(|time| time >= at))
                || watch.last_user_cancel_ms.is_some_and(|time| time >= at)
                || last_action.is_some_and(|time| time > at)
                || watch
                    .agent_status
                    .as_deref()
                    .is_some_and(screen::agent_working)
        })
}

/// 알림에 싣는 보낼 글(AI가 쓰는 규칙은 보낼 때 정해지므로 없다).
fn preview(spec: &AutomationSpec, fires: u32) -> Option<&str> {
    if spec.writer.is_some() {
        None
    } else {
        spec.text_for(fires)
    }
}

/// AI CLI가 있어야 하는 보냄이면, 정할 때 본 그 CLI가 아직 그 터미널의 CLI이고 살아 있는가.
/// 끝났으면 남은 맨 셸에 치지 않는다 — 셸에서는 보낼 글이 명령으로 실행된다.
fn agent_still_running(state: &DaemonState, job: &FireJob) -> bool {
    if job.agent_pid.is_none() {
        return true;
    }
    let Some(recorded) = job.agent_identity.as_ref() else {
        return false;
    };
    let current_pid = current_agent_pid(state, &job.workload_id);
    let running = term_platform::proc_scan::process_runs(recorded.pid);
    let current = term_platform::identity::process_identity(recorded.pid);
    recorded_agent_matches(recorded, current_pid, current, running)
}

/// 그 터미널에서 감시가 지금 보는 AI CLI의 pid.
pub(crate) fn current_agent_pid(state: &DaemonState, workload_id: &WorkloadId) -> Option<u32> {
    state.workload_entry(workload_id).and_then(|entry| {
        let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        guard.agent.as_ref().map(|agent| agent.pid)
    })
}

/// AI CLI에 `continue`를 입력하라고 지금 알려도 되는가(네트워크 회복): 정할 때 본 CLI(`cli_pid`)가 아직 그
/// 터미널의 CLI이고 살아 있으며(아니면 `agent-missing`), 터미널 입력을 받고 있다(아니면 `cli-not-reading`) —
/// 아니면 사람이 칠 `continue`가 셸 명령이 된다. 어느 CLI인지 모르면 알리지 않는다.
pub(crate) fn cli_input_block(
    state: &DaemonState,
    actor: &term_pty::actor::SessionActorHandle,
    workload_id: &WorkloadId,
    cli_pid: Option<u32>,
) -> Option<&'static str> {
    if cli_pid.is_none() || !recorded_agent_alive(cli_pid, || current_agent_pid(state, workload_id))
    {
        return Some("agent-missing");
    }
    (!cli_reads_input(actor, cli_pid)).then_some(CLI_NOT_READING)
}

/// AI CLI가 있어야 하는 보냄(초안·회복 알림)이면, 그 CLI가 지금 터미널 입력을 받고 있는가: 그 CLI의
/// 프로세스 그룹이 터미널의 앞(foreground)이고, 키 단위 입력 모드이며(AI CLI는 모두 그렇다), 아직 아무도
/// 읽지 않은 입력이 없다. 끝나는 중이거나 멈춘(Ctrl-Z)·뒤로 보낸 CLI에 보낼 글을 알리면 사람이 셸에 친다.
/// 이 검사는 자동 입력을 쓸 대상이 아직 그 CLI인지 확인한다.
fn cli_reads_input(actor: &term_pty::actor::SessionActorHandle, cli_pid: Option<u32>) -> bool {
    let Some(pid) = cli_pid else {
        return true;
    };
    #[cfg(unix)]
    {
        // SAFETY: getpgid only reads the process table.
        let group = unsafe { libc::getpgid(pid as libc::pid_t) };
        takes_input(actor.input_side(), u32::try_from(group).ok())
    }
    // shortcut: ConPTY는 앞 프로세스·입력 모드·쌓인 입력을 알려 주지 않아 Windows에서는 CLI가 살아 있는지만
    // 본다(치지는 않는다) — 뒤로 보낸 CLI에 초안이 뜬다는 보고가 오면 콘솔 API로 앞 프로세스를 찾는다.
    #[cfg(not(unix))]
    {
        let _ = (actor, pid);
        true
    }
}

#[cfg(unix)]
fn takes_input(side: Option<term_pty::pty::InputSide>, cli_group: Option<u32>) -> bool {
    side.zip(cli_group).is_some_and(|(side, group)| {
        side.foreground_group == group && !side.canonical && side.pending == 0
    })
}

fn shell_pid(state: &DaemonState, workload_id: &WorkloadId) -> Option<u32> {
    state
        .workload_entry(workload_id)
        .and_then(|entry| entry.lock().unwrap_or_else(|p| p.into_inner()).shell_pid)
}

/// 쓰기마다 바로 앞에서 다시 보기: 터미널 앞 그룹이 아직 셸의 그룹인가. 대화형 셸(잡 제어)은 명령을 띄우면 앞을
/// 그 명령에 넘기므로, [`only_the_shell_reads`] 뒤에 뜬 프로그램을 여기서 잡는다. 트리는 다시 훑지 않는다 — 몇
/// µs면 끝나고, 셸이 입력 중에 둔 비동기 도우미(자동 제안 등, 셸 그룹 안)를 프로그램으로 오인해 Enter를 막지 않게.
/// 그래서 잡 제어 없는 셸(스크립트)이 그 사이 띄운 자식은 여기서 보지 못한다.
pub(crate) fn shell_still_in_front(
    state: &DaemonState,
    actor: &term_pty::actor::SessionActorHandle,
    workload_id: &WorkloadId,
) -> bool {
    #[cfg(unix)]
    {
        let Some(shell) = shell_pid(state, workload_id) else {
            return false;
        };
        // SAFETY: getpgid only reads the process table.
        let group = unsafe { libc::getpgid(shell as libc::pid_t) };
        u32::try_from(group).is_ok_and(|group| {
            actor
                .input_side()
                .is_some_and(|side| side.foreground_group == group)
        })
    }
    // ConPTY에는 앞 그룹이 없다 — 트리를 다시 본다.
    #[cfg(not(unix))]
    {
        only_the_shell_reads(state, actor, workload_id)
    }
}

/// 터미널 입력을 그 터미널의 셸만 받는가 — 예약 명령(셸 명령)을 칠 수 있는가. 다른 프로그램(AI CLI·편집기·
/// ssh …)이 앞에 있으면 명령이 그 프로그램에 들어가므로 치지 않는다. 알 수 없으면 아니다. 판정 뒤 쓰기 전에
/// 앞이 바뀌는 것은 [`shell_still_in_front`]가 쓰기마다 다시 보아 줄일 뿐 없애지 못한다([`write_job`]) — 사람이
/// 방금 친 입력은 쓰기 차례(`claim_injection`)가 가린다.
pub(crate) fn only_the_shell_reads(
    state: &DaemonState,
    actor: &term_pty::actor::SessionActorHandle,
    workload_id: &WorkloadId,
) -> bool {
    let Some(shell) = shell_pid(state, workload_id) else {
        return false;
    };
    // 지금 찍은 트리(셸 포함) — 셸이 없으면 비어 있다.
    let tree = term_platform::proc_scan::scan_tree_identities(&[shell], Duration::ZERO)
        .remove(&shell)
        .unwrap_or_default();
    if tree.is_empty() {
        return false;
    }
    #[cfg(unix)]
    {
        // 앞 그룹이 셸의 그룹이고 그 그룹에 셸뿐이다. 잡 제어 셸은 명령마다 그룹을 따로 두고 앞을 넘기며, 뒤의
        // 작업·도우미(gitstatusd 등)는 터미널을 읽지 못한다. 잡 제어가 없으면 자식이 셸 그룹에 있다.
        // SAFETY: getpgid only reads the process table.
        let group = |pid: u32| u32::try_from(unsafe { libc::getpgid(pid as libc::pid_t) }).ok();
        let Some(shell_group) = group(shell) else {
            return false;
        };
        actor
            .input_side()
            .is_some_and(|side| side.foreground_group == shell_group)
            && tree
                .iter()
                .all(|p| p.pid == shell || group(p.pid) != Some(shell_group))
    }
    // shortcut: ConPTY는 앞 프로세스를 알려 주지 않아 셸 아래에 아무 프로세스도 없을 때만 셸이 읽는다고 본다 —
    // 도우미 프로세스를 늘 두는 셸 설정이면 늘 알림으로 간다. 보고되면 콘솔 API로 앞 프로세스를 찾는다.
    #[cfg(not(unix))]
    {
        let _ = actor;
        tree.len() == 1
    }
}

/// 정할 때 본 CLI(`recorded`)가 아직 그 터미널의 CLI(`current` — 감시가 1초마다 본 것)이고 살아
/// 있는가. 감시가 알아채기 전에 끝난 CLI는 프로세스를 직접 봐서 잡는다. 기록이 없으면(AI CLI를
/// 요구하지 않는 규칙) 막지 않는다.
fn recorded_agent_matches(
    recorded: &ProcessIdentity,
    current_pid: Option<u32>,
    current: Option<ProcessIdentity>,
    running: bool,
) -> bool {
    current_pid == Some(recorded.pid)
        && running
        && current.is_some_and(|actual| actual.same_process(recorded))
}

fn recorded_agent_alive(recorded: Option<u32>, current: impl FnOnce() -> Option<u32>) -> bool {
    let Some(pid) = recorded else {
        return true;
    };
    current() == Some(pid) && term_platform::proc_scan::process_runs(pid)
}

/// 그 보냄을 정한 대상이 아직 보낼 차례인가(엔진 잠금을 잠깐 잡는다 — 감시 잠금과
/// 함께 잡지 않는다).
fn still_wanted(job: &FireJob, now: u64) -> bool {
    engine()
        .as_ref()
        .is_some_and(|engine| engine.wants_job(job, now, wall_now_ms(), true))
}

// 작성 허용과 PTY 쓰기 권한은 다르다. 본문과 Enter 직전 모두 최신 상태를 본다.
fn still_writable(job: &FireJob, now: u64) -> bool {
    engine()
        .as_ref()
        .is_some_and(|engine| engine.wants_fire(job, now, wall_now_ms()))
}

/// 일부라도 PTY에 닿았을 수 있다면 취소나 쓰기 전 거절로 바꾸지 않는다.
fn may_have_written(result: Result<(), &'static str>) -> bool {
    matches!(
        result,
        Ok(()) | Err("left-unsent" | "submit-timeout" | DELIVERY_UNCONFIRMED)
    )
}

fn complete_fire(state: &Arc<DaemonState>, job: &FireJob, mut outcome: FireOutcome) {
    let completed_at = state.now_ms();
    state
        .automation_monitor
        .finish(job, outcome.result, completed_at);
    let mut out = Outbox::default();
    {
        let budgets = (job.writer.is_some() && !job.full_access).then(|| state.providers.lock());
        let mut guard = engine();
        let exhausted = budgets
            .as_deref()
            .and_then(Option::as_ref)
            .is_some_and(|s| s.exhausted(&job.rule_id));
        drop(budgets);
        let engine = guard.get_or_insert_with(Engine::default);
        // in_flight를 내리는 전이와 같은 엔진 잠금에서 먼저 줄을 보호한다.
        // 도중에 대상이 교체돼도 PTY에 이미 쓴 글자는 사라지지 않는다.
        if job.writer.is_some() && outcome.result == Err("left-unsent") {
            engine
                .unsent_lines
                .insert(job.session_id.clone(), completed_at);
        }
        // 일부 입력 또는 이미 제출된 결과에는 미전송 안내를 붙이지 않는다.
        if engine.superseded(job) {
            if !may_have_written(outcome.result) {
                engine.notify_superseded(job, &mut out);
                engine.commit(&mut out);
                drop(guard);
                out.flush(state);
            }
            return;
        }
        // A terminal can change after the provider returns and before this
        // result reaches the engine. Never commit a stale completion or draft.
        if matches!(outcome.result, Err(AI_DONE | AI_NO_STEP | AI_APPROVAL))
            && job
                .writer
                .as_ref()
                .is_some_and(|ai| ai.request.output_changed())
        {
            outcome = FireOutcome::of(Err(DEFERRED));
        }
        let context = job
            .writer
            .as_ref()
            .and_then(|ai| ai.context.as_ref())
            .filter(|_| !job.approved);
        if let Some(ticket) = context {
            if ticket.cancelled()
                || !ticket.valid(completed_at)
                || !engine.wants_fire(job, completed_at, wall_now_ms())
            {
                outcome = FireOutcome::of(Err(DEFERRED));
            }
            ticket.finish(outcome.result.err());
            // Provider messages can quote selected files or prompts. Keep only the
            // category in the target snapshot and history for reviewed requests.
            if matches!(
                outcome.result,
                Err(AI_ERROR
                    | AI_EMPTY_REPLY
                    | AI_AUTH
                    | AI_RATE_LIMITED
                    | AI_REJECTED
                    | AI_MAX_TOKENS
                    | AI_QUOTA)
            ) {
                outcome.detail = None;
            }
        }
        let result = outcome.result;
        if result == Err(AI_APPROVAL) {
            outcome.duplicate_for = outcome
                .written
                .as_deref()
                .and_then(|text| quality::hold_ms(&engine.history, job, text, wall_now_ms()));
            outcome.safety = outcome.written.as_deref().and_then(|text| {
                safety::assess(&engine.history, job, text, outcome.duplicate_for.is_some())
            });
        }
        if context.is_some() {
            if let Some(decision) = outcome
                .safety
                .as_mut()
                .filter(|d| d.action == AutomationDisposition::Auto)
            {
                decision.action = AutomationDisposition::Approve;
            }
        }
        let superseded = engine
            .routes
            .get(&job.rule_id)
            .is_some_and(|r| !r.accepts(job));
        let mut awaiting_review = false;
        if let Some(rt) = engine
            .rules
            .iter_mut()
            .find(|rt| rt.rule.rule_id == job.rule_id)
        {
            let RuleRt { rule, targets, .. } = rt;
            match targets
                .iter_mut()
                .find(|t| t.session_id == job.session_id && t.generation == job.generation)
            {
                Some(t) => {
                    apply_outcome(rule, t, job, outcome, completed_at, &mut out);
                    if superseded && t.pending.take().is_some() {
                        t.review = None;
                        t.phase = AutomationTargetPhase::Watching;
                        t.reason = None;
                    }
                    awaiting_review = t.pending.is_some();
                }
                // 그사이 규칙을 고쳐 대상을 새로 세웠다 — 지난 보냄을 새 대상의 횟수·단계로
                // 세지 않는다. 기록만 남긴다.
                None => {
                    let shown = shown_text(job, &outcome);
                    match outcome.result {
                        Ok(()) => out.event(
                            rule,
                            AutomationChange::Fired,
                            Some(&job.session_id),
                            None,
                            shown,
                        ),
                        // 대상이 바뀐 뒤 돌아온 AI 요청의 실패는 현재 규칙의 오류가 아니다.
                        // 실제로 닿은 입력이나 전송되지 않은 잔여 글은 아래에서 계속 기록한다.
                        Err(
                            DEFERRED | PROMPT_CHANGED | AI_OWNER_CHANGED | AI_SHELL_CHANGED
                            | NO_PROGRESS | AI_DONE | AI_NO_STEP | CLI_DRAFT | AI_APPROVAL
                            | AI_ERROR | AI_EMPTY_REPLY | AI_RATE_LIMITED | AI_NOT_CONFIGURED
                            | AI_AUTH | AI_REJECTED | AI_MAX_TOKENS | AI_QUOTA | AI_BUDGET
                            | AI_REPLY_TOO_LONG,
                        ) => {}
                        Err(reason) => out.event_with_detail(
                            rule,
                            AutomationChange::Failed,
                            Some(&job.session_id),
                            Some(reason),
                            shown,
                            outcome.detail.as_deref(),
                        ),
                    }
                }
            }
            maybe_end(rt, &mut out);
            if exhausted {
                pause_for_budget(rt, &mut out);
            }
        }
        history::link_result(job, result, &mut out.events);
        for event in &mut out.events {
            event.config_version = job.config_version;
        }
        // 초안을 알렸으면(멈춤이든 고친 규칙의 기록이든) 그 터미널의 남은 초안이다 — 상태 전이와 같은 잠금 안에서
        // 적어 다음 틱이 빠뜨리지 않게.
        if out
            .events
            .iter()
            .any(|e| matches!(e.reason_code.as_deref(), Some(CLI_DRAFT | AI_APPROVAL)))
        {
            engine
                .drafted
                .insert(job.session_id.clone(), (job.rule_id.clone(), completed_at));
        }
        if job.approved
            && !awaiting_review
            && engine
                .drafted
                .get(&job.session_id)
                .is_some_and(|(by, _)| by == &job.rule_id)
        {
            engine.drafted.remove(&job.session_id);
        }
        engine.commit(&mut out);
    }
    out.flush(state);
}

/// 보낸(또는 보내려던) 글 — AI가 쓰는 규칙은 AI가 쓴 글(못 받았으면 없다).
fn shown_text<'a>(job: &'a FireJob, outcome: &'a FireOutcome) -> Option<&'a str> {
    if job.writer.is_some() {
        outcome.written.as_deref()
    } else {
        Some(job.text.as_str())
    }
}

/// 쓰기 결과를 대상에 반영한다(엔진 잠금 안에서) — AI가 쓰지 않은 보냄(시험용 줄임).
#[cfg(test)]
fn apply_fire_result(
    rule: &AutomationRule,
    t: &mut TargetRt,
    job: &FireJob,
    result: Result<(), &'static str>,
    checked: Option<progress::Checked>,
    out: &mut Outbox,
) {
    apply_outcome(
        rule,
        t,
        job,
        FireOutcome {
            checked,
            ..FireOutcome::of(result)
        },
        job.decided_at,
        out,
    );
}

/// 쓰기 스레드의 결과를 대상에 반영한다(엔진 잠금 안에서).
fn apply_outcome(
    rule: &AutomationRule,
    t: &mut TargetRt,
    job: &FireJob,
    outcome: FireOutcome,
    completed_at: u64,
    out: &mut Outbox,
) {
    if job.approve_only {
        // FULL ACCESS의 승인 메뉴 자동 응답 — 보냄 횟수·단계·조건에 포함되지 않는다.
        // 답하기로 한 기록은 틱이 이미 남겼다. 쓰지 못했을 때만 실패를 남긴다.
        t.fire_state = FireState::Idle;
        if let Err(reason) = outcome.result {
            out.event(
                rule,
                AutomationChange::Failed,
                Some(&t.session_id),
                Some(reason),
                None,
            );
        }
        return;
    }
    let shown = shown_text(job, &outcome).map(str::to_string);
    let FireOutcome {
        safety,
        duplicate_for,
        result,
        checked,
        written,
        output_cursor,
        report,
        detail,
        retry_at,
        review_draft,
        replied,
    } = outcome;
    // 아래 폐기 경로에서만 본다: 쓰려던 글이 있었거나 답을 받은 뒤 버렸다.
    let reply_dropped = replied || written.is_some();
    let state = std::mem::replace(&mut t.fire_state, FireState::Idle);
    // 새 소유자에게 이전 응답을 노출하거나 다음 틱에 자동 재시도하지 않는다.
    // Esc로 중단한 작성은 단순 보류가 아니다. 같은 출력 문구로 다시 호출하거나
    // 취소 직전의 초안을 노출하지 않는다. 이미 쓴 바이트와 불확실한 쓰기는 보존한다.
    // An accepted body or uncertain Enter must keep its delivery evidence.
    let before_write = matches!(
        result,
        Err(PROMPT_CHANGED
            | DEFERRED
            | AI_DONE
            | AI_NO_STEP
            | AI_ERROR
            | AI_EMPTY_REPLY
            | AI_RATE_LIMITED
            | AI_NOT_CONFIGURED
            | AI_AUTH
            | AI_REJECTED
            | AI_MAX_TOKENS
            | AI_QUOTA
            | AI_REPLY_TOO_LONG)
    );
    let result = if job
        .writer
        .as_ref()
        .is_some_and(|ai| ai.request.focus_changed())
        && !may_have_written(result)
    {
        Err(AI_FOCUS_CHANGED)
    } else if matches!(
        result,
        Err(DEFERRED
            | PROMPT_CHANGED
            | AI_SHELL_CHANGED
            | AI_DONE
            | AI_NO_STEP
            | CLI_DRAFT
            | AI_APPROVAL
            | AI_ERROR
            | AI_EMPTY_REPLY
            | AI_RATE_LIMITED
            | AI_NOT_CONFIGURED
            | AI_AUTH
            | AI_REJECTED
            | AI_MAX_TOKENS
            | AI_QUOTA
            | AI_BUDGET
            | AI_REPLY_TOO_LONG)
    ) {
        match &job.writer {
            Some(ai) if ai.request.cancelled() => Err(AI_INPUT_CANCELLED),
            // 직접 입력 뒤의 완료·오류를 단순 보류로 두면 같은 출력 문구가 다시
            // 발동해 다음 입력줄에 겹친다. 검토 가능한 지시는 기존 초안으로 남긴다.
            Some(ai)
                if ai.request.input_changed()
                    && !matches!(
                        result,
                        Err(PROMPT_CHANGED | AI_SHELL_CHANGED | CLI_DRAFT | AI_APPROVAL)
                    ) =>
            {
                Err(AI_INPUT_CHANGED)
            }
            _ => result,
        }
    } else {
        result
    };
    // 입력줄이 바뀌어 본문을 한 바이트도 쓰지 못했다면 FULL ACCESS는 검토용
    // 초안을 만들지 않는다. 원래 응답을 버리고 같은 대상의 최신 문맥으로 새로 쓴다.
    // 명시적 중단·부분 쓰기는 이 경로로 다시 보내지 않는다. 앱을 다시 켜거나 다른 화면이 붙어
    // 입력 권한만 옮겨 갔으면 사람이 멈춘 것이 아니다 — 멈춰 두지 않고 새 권한으로 새로 쓴다.
    let owner_moved =
        result == Err(AI_OWNER_CHANGED) && job.writer.as_ref().is_some_and(|ai| !ai.forced);
    if (before_write || owner_moved)
        && job.full_access
        && !job.approved
        && (owner_moved || matches!(result, Err(PROMPT_CHANGED | AI_INPUT_CHANGED)))
        && state == FireState::Running
        && rule.status == AutomationStatus::Active
        && t.reason == Some(AI_WRITING)
        && t.phase != AutomationTargetPhase::Done
    {
        if let Some(ai) = job.writer.as_ref().filter(|ai| {
            ai.context.is_none()
                && ai.config_generation == AI_CONFIG_GENERATION.load(Ordering::Relaxed)
        }) {
            // 수동 요청은 기존처럼 바로 다시 쓴다(실패 backoff도 수동 요청에는 걸지 않는다).
            let retry_at = if ai.forced {
                completed_at.saturating_add(decide::OUTPUT_SETTLE_MS)
            } else {
                t.discarded_reply(completed_at)
            };
            t.phase = AutomationTargetPhase::Watching;
            t.reason = Some("retry-wait");
            t.prompt_changed = true;
            t.clock.settle_until = Some(retry_at);
            t.next_fire_mono = Some(retry_at);
            if ai.forced {
                // 같은 수동 요청과 입력 권한을 유지하고 취소 감시는 새 예약에서 시작한다.
                t.arm_now();
                t.armed_owner = ai.armed_owner.clone();
            }
            return;
        }
    }
    let lost_owner = matches!(
        result,
        Err(AI_OWNER_CHANGED
            | AI_SHELL_CHANGED
            | AI_INPUT_CANCELLED
            | AI_INPUT_CHANGED
            | AI_FOCUS_CHANGED)
    );
    if lost_owner
        && state == FireState::Running
        && rule.status == AutomationStatus::Active
        && (t.reason == Some(AI_WRITING) || (job.approved && result == Err(AI_FOCUS_CHANGED)))
    {
        t.settle_manual_fire(AutomationFireStatus::Cancelled);
        t.review = None;
        if matches!(
            result,
            Err(AI_FOCUS_CHANGED | AI_INPUT_CHANGED | AI_INPUT_CANCELLED)
        ) {
            t.interruption = Some(uuid::Uuid::new_v4().to_string());
        }
        t.phase = AutomationTargetPhase::Paused;
        t.reason = result.err();
        t.next_fire_mono = None;
        t.detail = None;
        out.event(
            rule,
            AutomationChange::Paused,
            Some(&t.session_id),
            t.reason,
            None,
        );
        return;
    }
    // 작성에 성공했지만 쓰기 전에 권한을 거둔 경우만 초안으로 남긴다.
    // 부분 입력이나 이미 제출한 결과를 초안으로 바꾸면 다시 보낼 위험이 있다.
    let prompt_changed = result == Err(PROMPT_CHANGED);
    let review = match (state, rule.status) {
        (FireState::ReviewOnly, AutomationStatus::Paused) => {
            // A risk check can stop delivery before write_job sees the pause.
            // Keep the insert-only draft and its exact-line confirmation.
            prompt_changed
                || result == Err(DEFERRED)
                || (result == Err(AI_APPROVAL)
                    && !job.protected
                    && safety.is_some_and(safety::needs_confirmation)
                    && written.as_deref().is_some_and(draft::needs_confirmation))
        }
        (FireState::Running, AutomationStatus::Active) => prompt_changed,
        _ => false,
    };
    if review
        && t.reason == Some(AI_WRITING)
        && written.is_some()
        && job
            .writer
            .as_ref()
            .is_some_and(|ai| ai.config_generation == AI_CONFIG_GENERATION.load(Ordering::Relaxed))
    {
        t.settle_manual_fire(AutomationFireStatus::Completed);
        t.phase = AutomationTargetPhase::Paused;
        t.reason = Some(CLI_DRAFT);
        t.prompt_changed = prompt_changed;
        t.review_draft = review_draft.filter(|_| state == FireState::ReviewOnly);
        t.paused_at = completed_at;
        t.next_fire_mono = None;
        out.event(
            rule,
            AutomationChange::Paused,
            Some(&t.session_id),
            Some(CLI_DRAFT),
            written.as_deref(),
        );
        // Use the exact published text, including event redaction. Never apply a clipped preview.
        // 긴 지시는 이벤트에 잘려 실린다 — 잘린 표시가 원문에서 나온 것일 때만 원문을 초안으로
        // 둔다(가려진 텍스트는 초안으로 적용할 수 없다).
        if let Some(draft) = &mut t.review_draft {
            let published = out.events.last().and_then(|event| event.text.as_deref());
            draft.preview = written
                .as_deref()
                .filter(|text| *text != "[redacted]")
                .filter(|text| {
                    published == Some(term_contracts::automation::clip_for_event(text).as_str())
                })
                .map(str::to_owned);
        }
        return;
    }
    // 검토 소유권까지 사라진 응답은 본문 없이 기존 취소 경로에서 정리한다.
    let result = if prompt_changed || lost_owner {
        Err(DEFERRED)
    } else {
        result
    };
    // 실제 전송·부분 입력·제출 여부가 불확실한 결과는 기존 경로에서 보존한다.
    // 종료된 세션의 늦은 초안·완료·오류는 본문 없이 한 번만 기록한다.
    if state == FireState::SessionEnded && !may_have_written(result) {
        t.settle_manual_fire(AutomationFireStatus::Failed);
        t.detail = None;
        t.finish(AI_SESSION_ENDED);
        out.event(
            rule,
            AutomationChange::TargetDone,
            Some(&t.session_id),
            Some(AI_SESSION_ENDED),
            None,
        );
        return;
    }
    let cancelled = matches!(
        state,
        FireState::Cancelled | FireState::SessionEnded | FireState::Stopping
    ) || (state == FireState::ReviewOnly && result == Err(DEFERRED));
    // PTY에 입력하지 않은 경우만 취소로 확정한다. 이미 보냈거나 일부 입력된
    // 결과와 제출 여부가 불명확한 결과에는 취소 안내를 붙이지 않는다.
    let stopped = cancelled
        && matches!(state, FireState::Stopping | FireState::ReviewOnly)
        && matches!(
            result,
            Err(DEFERRED
                | AI_DONE
                | AI_NO_STEP
                | CLI_DRAFT
                | AI_ERROR
                | AI_EMPTY_REPLY
                | AI_RATE_LIMITED
                | AI_NOT_CONFIGURED
                | AI_AUTH
                | AI_REJECTED
                | AI_MAX_TOKENS
                | AI_QUOTA
                | AI_BUDGET
                | AI_REPLY_TOO_LONG)
        );
    t.settle_manual_fire(match result {
        _ if stopped => AutomationFireStatus::Cancelled,
        Ok(()) | Err(CLI_DRAFT | AI_DONE | AI_NO_STEP) => AutomationFireStatus::Completed,
        Err(DEFERRED) => AutomationFireStatus::Unconfirmed,
        Err(_) if may_have_written(result) => AutomationFireStatus::Unconfirmed,
        Err(_) if cancelled => AutomationFireStatus::Unconfirmed,
        Err(_) => AutomationFireStatus::Failed,
    });
    // 저장 전 이미 쓰기가 시작됐다면 미전송으로 안내하거나 재작성을 제안하지 않는다.
    if matches!(t.reason, Some(EDIT_REVIEW | EDIT_CANCELLED)) {
        match result {
            Ok(()) if t.reason == Some(EDIT_REVIEW) => {
                t.phase = AutomationTargetPhase::Watching;
                t.reason = None;
            }
            Err(reason @ ("left-unsent" | "submit-timeout")) => t.reason = Some(reason),
            _ => {}
        }
    }
    if job.writer.is_some()
        && result == Err("left-unsent")
        && t.phase != AutomationTargetPhase::Done
    {
        t.pause_unsent();
    }
    if t.reason == Some(AI_WRITING) {
        // 멈춘 뒤 쓰지 않고 돌아온 요청만 취소로 표시한다. 이미 보낸 입력이나
        // Enter 전 남은 글, 재개한 규칙의 새 상태를 취소로 바꾸지 않는다.
        t.reason = (rule.status == AutomationStatus::Paused
            && (stopped || (cancelled && result == Err(DEFERRED))))
        .then_some("ai-cancelled");
    }
    // 이미 전송한 입력과 Enter 없이 줄에 남은 글자는 기록한다.
    // 그 밖의 늦은 결과로 재개한 규칙을 끝내거나 다시 멈추지 않는다.
    if job.approved && t.phase != AutomationTargetPhase::Done {
        if let Err(reason) = result {
            if !may_have_written(result) && reason != NO_PROGRESS {
                // 쓰기 전 차단·취소는 새 검토로 돌아간다. 원래 paused_at을 유지해야
                // 승인 중 바뀐 터미널을 새 제안으로 오인하지 않는다.
                let mut retry = safety::interrupted(job);
                // 취소 등으로 변환하기 전의 결과가 미입력을 보장할 때만 새 전달권을 준다.
                // 쓰기 결과가 불명확하거나 이미 소비된 키가 거절되면 같은 키로 중복을 막는다.
                if let Err(
                    DEFERRED
                    | PROMPT_CHANGED
                    | CLI_NOT_READING
                    | "input-blocked"
                    | "multiline-unprotected"
                    | "invalid-control-character"
                    | "initializing"
                    | "guard-suspended"
                    | "user-typing"
                    | "unsent-input"
                    | "approval-pending"
                    | "agent-waiting"
                    | "secret-prompt"
                    | "cooldown",
                ) = outcome.result
                {
                    if let Some(ai) = &mut retry.writer {
                        ai.retry_delivery = Some(RequestId::generate());
                    }
                }
                t.pending = Some(PendingReview {
                    original: None,
                    id: uuid::Uuid::new_v4().to_string(),
                    job: retry,
                });
                t.phase = AutomationTargetPhase::Paused;
                t.reason = Some(AI_APPROVAL);
                t.review = Some(AutomationReviewStatus::Pending);
                let reason = if cancelled || reason == DEFERRED {
                    "approval-interrupted"
                } else {
                    reason
                };
                out.event(
                    rule,
                    AutomationChange::Failed,
                    Some(&t.session_id),
                    Some(reason),
                    Some(&job.text),
                );
                return;
            }
        }
    }
    if cancelled && !may_have_written(result) {
        return;
    }
    // 초안은 보낸 것처럼 센다(차례·단계·횟수 — 같은 기회에 다시 알리지 않게) — 알린 뒤 멈춘다.
    let drafted = result == Err(CLI_DRAFT);
    let result = if drafted { Ok(()) } else { result };
    // 쓰는 동안 멈춤 문구가 나왔으면 이미 끝났다 — 보낸 것은 세되 끝난 이유는 그대로.
    let already_done = t.phase == AutomationTargetPhase::Done;
    // 쓰는 동안 재개(시계를 지금부터 다시 셈)했으면 그 전에 정한 보냄으로 시계를 되돌리지
    // 않는다 — 재개 뒤의 조건을 재개 전의 결정으로 써 버리지 않게.
    let current = !cancelled && t.clock.attached_at <= job.decided_at;
    // Record the outcome of the previous delivered input, never the new proposal.
    if current && !already_done && !drafted && !job.approved
        && matches!(result, Ok(()) | Err(AI_NO_STEP | AI_DONE | AI_APPROVAL))
        && !safety.is_some_and(|s| s.action == AutomationDisposition::Block)
        // A history clear while composing must not restore the old summary.
        && job.writer.as_ref().is_some_and(|ai| ai.sent.len() == t.ai_sent.len()
            && ai.previous.is_some() == t.report.is_some())
    {
        if let Some(report) = report {
            if let Some(last) = t.ai_sent.last_mut().filter(|s| s.can_evaluate()) {
                last.outcome = report.outcome;
                last.failure = report.failure;
            }
            t.report = Some(report);
        }
    }
    if result == Err(AI_APPROVAL) {
        if already_done {
            return;
        }
        let Some(text) = written else {
            return;
        };
        let mut pending = job.clone();
        if let Some(ai) = pending.writer.as_mut() {
            // 예약 없이 시작한 자동 작성도 승인 시 새 연결의 쓰기 권한을 물려받지 않는다.
            if let Some(draft) = &review_draft {
                ai.armed_owner = Some(draft.writer_lease());
            }
            ai.context = None;
            // Approval only delivers this text, it never composes again.
            ai.previous = None;
            ai.sent.clear();
        }
        pending.text = text.clone();
        pending.approved = true;
        pending.protected = true;
        let mut audit = history::proposal(rule, job);
        audit.duplicate = duplicate_for.map(|_| true);
        audit.safety = safety;
        t.safety = safety;
        if let Some(d) = safety.filter(|d| d.action == AutomationDisposition::Block) {
            let code = if d.risk == term_contracts::automation::AutomationFieldRisk::Sensitive {
                "ai-sensitive"
            } else {
                "ai-policy-blocked"
            };
            t.phase = AutomationTargetPhase::Paused;
            t.reason = Some(code);
            t.next_fire_mono = None;
            t.review = None;
            t.pending = None;
            t.last_failure = None;
            t.detail = None;
            out.event(
                rule,
                AutomationChange::Paused,
                Some(&t.session_id),
                Some(code),
                None,
            );
            out.events.last_mut().unwrap().audit = Some(audit);
            return;
        }
        if let Some(remaining) = duplicate_for.filter(|_| audit.trigger != "manual") {
            if let Some(report) = &mut t.report {
                report.discard_proposal();
            }
            // Consume this trigger, not a send or a failed write. A manual
            // draft can still open a fresh one-use review of the same text.
            t.clock.reviewed_at = Some(completed_at);
            t.clock.phrase_hit_at = None;
            if let AutomationTrigger::Every { interval_ms } = rule.spec.trigger {
                t.clock.next_every_at = completed_at.saturating_add(interval_ms);
            }
            t.phase = AutomationTargetPhase::Watching;
            t.reason = Some("ai-duplicate");
            t.duplicate_until = completed_at.saturating_add(remaining);
            t.waiting_output = job.writer.as_ref().and_then(|ai| ai.request.output.clone());
            t.next_fire_mono = None;
            t.review = None;
            t.last_failure = None;
            t.detail = None;
            out.event(
                rule,
                AutomationChange::Held,
                Some(&t.session_id),
                Some("ai-duplicate"),
                None,
            );
            out.events.last_mut().unwrap().audit = Some(audit);
            return;
        }
        pending.audit = Some(audit.clone());
        if safety.is_some_and(|d| d.action == AutomationDisposition::Auto) {
            // Reserve the same generation under ENGINE. Outbox persists the
            // authorization before starting the guarded delivery worker.
            if !current || rule.status != AutomationStatus::Active {
                return;
            }
            t.fire_state = FireState::Running;
            t.phase = AutomationTargetPhase::Watching;
            t.reason = Some("approved");
            t.paused_at = completed_at;
            t.review = Some(AutomationReviewStatus::Approved);
            t.next_fire_mono = None;
            pending.started = std::time::Instant::now();
            out.event(
                rule,
                AutomationChange::Updated,
                Some(&t.session_id),
                Some("auto-authorized"),
                Some(&text),
            );
            out.events.last_mut().unwrap().audit = Some(audit);
            out.fires.push(pending);
            return;
        }
        t.pending = Some(PendingReview {
            original: None,
            id: uuid::Uuid::new_v4().to_string(),
            job: pending,
        });
        t.review = Some(AutomationReviewStatus::Pending);
        t.phase = AutomationTargetPhase::Paused;
        t.reason = Some(AI_APPROVAL);
        t.paused_at = completed_at;
        t.next_fire_mono = None;
        t.held_notified = None;
        t.last_failure = None;
        t.detail = None;
        out.event(
            rule,
            AutomationChange::Paused,
            Some(&t.session_id),
            Some(AI_APPROVAL),
            Some(&text),
        );
        out.events.last_mut().unwrap().audit = Some(audit);
        return;
    }
    match result {
        // 보내지 않았다 — 조건·횟수·실패 수 모두 그대로, 다음 틱이 다시 가린다.
        Err(DEFERRED) => {
            if current
                && !already_done
                && reply_dropped
                && job.full_access
                && job.writer.as_ref().is_some_and(|ai| !ai.forced)
            {
                let until = t.discarded_reply(completed_at);
                t.clock.settle_until = Some(until);
                if rule.status == AutomationStatus::Active {
                    // "잠시 뒤"가 아니라 답을 버린 까닭과 다시 묻는 시각을 보인다(backoff는 최대 30분).
                    t.phase = AutomationTargetPhase::Watching;
                    t.reason = Some(REPLY_DROPPED);
                    t.next_fire_mono = Some(until);
                }
            } else if current
                && !already_done
                && job
                    .writer
                    .as_ref()
                    .is_some_and(|ai| !ai.forced && ai.request.output_changed())
            {
                // Let a burst of new output settle before spending another request.
                t.clock.settle_until = Some(completed_at.saturating_add(decide::OUTPUT_SETTLE_MS));
            } else if current && !already_done && retry_at.is_some() {
                // 로컬 자원 한도로 미룬 호출은 실패가 아니라 짧은 대기다.
                t.clock.settle_until = retry_at;
                if job.writer.as_ref().is_some_and(|ai| !ai.forced) {
                    t.reason = Some(WRITER_QUEUED);
                    t.next_fire_mono = retry_at;
                }
            }
        }
        Err(AI_NO_STEP) => {
            if current && !already_done && t.phase != AutomationTargetPhase::Paused {
                t.clock.reviewed_at = Some(job.decided_at);
                t.clock.phrase_hit_at = t.clock.phrase_hit_at.filter(|&hit| hit > job.decided_at);
                if let AutomationTrigger::Every { interval_ms } = rule.spec.trigger {
                    t.clock.next_every_at = completed_at.saturating_add(interval_ms);
                }
                t.clock.fail_streak = 0;
                t.clock.last_failed = None;
                t.clock.retry_not_before = None;
                t.phase = AutomationTargetPhase::Watching;
                t.reason = Some(AI_NO_STEP);
                t.waiting_output = job.writer.as_ref().and_then(|ai| ai.request.output.clone());
                t.no_step_retry_at = job.full_access.then(|| {
                    let delay = match rule.spec.trigger {
                        _ if job.writer.as_ref().is_some_and(|ai| ai.continuous) => {
                            NO_STEP_RETRY_MS
                        }
                        AutomationTrigger::Every { interval_ms } => {
                            interval_ms.max(NO_STEP_RETRY_MS)
                        }
                        AutomationTrigger::Idle { quiet_ms } => quiet_ms.max(NO_STEP_RETRY_MS),
                        _ => NO_STEP_RETRY_MS,
                    };
                    completed_at.saturating_add(delay)
                });
                t.next_fire_mono = t.no_step_retry_at;
                t.last_failure = None;
                t.detail = None;
                out.event(
                    rule,
                    if job.full_access && job.writer.as_ref().is_some_and(|ai| ai.continuous) {
                        AutomationChange::Updated
                    } else {
                        AutomationChange::Held
                    },
                    Some(&t.session_id),
                    Some(AI_NO_STEP),
                    None,
                );
            }
        }
        // AI가 목표를 이뤘다고 했다 — 이 터미널에서는 끝낸다.
        Err(AI_DONE) => {
            if !already_done {
                t.finish(AI_DONE);
                t.detail = detail.clone();
                out.event_with_detail(
                    rule,
                    AutomationChange::TargetDone,
                    Some(&t.session_id),
                    Some(AI_DONE),
                    None,
                    detail.as_deref(),
                );
            }
        }
        // FULL ACCESS keeps the target watching through provider errors. A scheduled
        // handoff still takes precedence over the next connection attempt.
        Err(
            reason @ (AI_AUTH | AI_REJECTED | AI_MAX_TOKENS | AI_QUOTA | AI_BUDGET
            | AI_REPLY_TOO_LONG | "ai-sensitive"),
        ) => {
            if !already_done && t.phase != AutomationTargetPhase::Paused {
                let auto_retry = job.full_access
                    && matches!(reason, AI_AUTH | AI_REJECTED | AI_MAX_TOKENS | AI_QUOTA);
                t.phase = if auto_retry {
                    AutomationTargetPhase::Watching
                } else {
                    AutomationTargetPhase::Paused
                };
                t.reason = Some(reason);
                t.detail = detail.clone();
                t.paused_at = completed_at;
                t.next_fire_mono = (auto_retry || reason == AI_QUOTA).then(|| {
                    retry_at.unwrap_or_else(|| completed_at.saturating_add(QUOTA_RETRY_MS))
                });
                t.held_notified = None;
                out.event_with_detail(
                    rule,
                    if auto_retry {
                        AutomationChange::Failed
                    } else {
                        AutomationChange::Paused
                    },
                    Some(&t.session_id),
                    Some(reason),
                    None,
                    detail.as_deref(),
                );
            }
        }
        Err(NO_PROGRESS) => {
            if let Some(checked) = checked {
                t.stalls = checked.stalls;
            }
            if !already_done {
                t.finish(NO_PROGRESS);
                out.event(
                    rule,
                    AutomationChange::TargetDone,
                    Some(&t.session_id),
                    Some(NO_PROGRESS),
                    None,
                );
            }
        }
        Ok(()) => {
            // 보낸 때의 작업 트리가 다음 견줌의 기준이다(모르면 지난 기준을 둔다).
            if job.approved {
                t.review = None;
                if t.reason == Some("approved") {
                    t.reason = None;
                }
            }
            if let Some(checked) = checked {
                if checked.fingerprint.is_some() {
                    t.tree_fingerprint = checked.fingerprint;
                }
                t.stalls = checked.stalls;
            }
            t.fires = t.fires.saturating_add(1);
            t.no_step_retry_at = None;
            t.clock.fail_streak = 0;
            t.discard_streak = 0;
            t.clock.retry_not_before = None;
            t.last_failure = None;
            t.detail = None;
            if let Some(text) = written.as_deref().filter(|_| !drafted) {
                writer::remember_sent(&mut t.ai_sent, text, output_cursor, job.submit);
                if let (Some(step), Some(report)) = (t.ai_sent.last_mut(), t.report.as_mut()) {
                    if job.audit.as_ref().is_none_or(|a| a.fields.is_none()) {
                        step.task.clone_from(&report.task);
                    } else {
                        report.discard_proposal();
                    }
                }
            }
            if current {
                // 조건을 이 보냄으로 쓴다: 그 전에 본 문구, 이번 차례, 조용한 시간.
                t.clock.last_fired = Some(job.decided_at);
                t.clock.phrase_hit_at = t.clock.phrase_hit_at.filter(|&hit| hit > job.decided_at);
                if let AutomationTrigger::Every { interval_ms } = rule.spec.trigger {
                    t.clock.next_every_at = job.decided_at.saturating_add(interval_ms);
                }
            }
            t.last_fired_wall = Some(wall_now_ms());
            // 초안도 횟수에는 포함된다. PTY 쓰기가 끝난 AI 작업만 실행 당시의 Enter 여부를 남긴다.
            t.last_pty_submitted = (!drafted && job.writer.is_some()).then_some(job.submit);
            out.event(
                rule,
                if drafted {
                    AutomationChange::Paused
                } else {
                    AutomationChange::Fired
                },
                Some(&t.session_id),
                drafted.then_some(CLI_DRAFT),
                shown.as_deref(),
            );
            if already_done {
                return;
            }
            // 마지막 단계를 보냈으면(차례대로) 또는 최대 횟수를 채웠으면 끝.
            let done = if rule.spec.step_count().is_some_and(|steps| t.fires >= steps) {
                Some("steps-done")
            } else if rule
                .spec
                .effective_max_fires()
                .is_some_and(|max| t.fires >= max)
            {
                Some("max-fires")
            } else {
                None
            };
            if let Some(reason) = done {
                t.finish(reason);
                out.event(
                    rule,
                    AutomationChange::TargetDone,
                    Some(&t.session_id),
                    Some(reason),
                    None,
                );
            } else if drafted {
                t.phase = AutomationTargetPhase::Paused;
                t.reason = Some(CLI_DRAFT);
                t.paused_at = completed_at;
                t.next_fire_mono = None;
                t.held_notified = None;
            }
        }
        Err(reason) => {
            if reason == DELIVERY_UNCONFIRMED && current && !already_done {
                t.reason = Some(reason);
            }
            if matches!(reason, "left-unsent" | "submit-timeout")
                && job.writer.is_some()
                && !already_done
            {
                if let Some(text) = written.clone().filter(|text| {
                    !text.is_empty() && (job.approved || !text.contains(['\r', '\n']))
                }) {
                    t.partial = Some(PartialInput {
                        audit: job.audit.clone(),
                        id: uuid::Uuid::new_v4().to_string(),
                        text,
                        workload_id: job.workload_id.clone(),
                        since: job.decided_at,
                        at: completed_at,
                    });
                    t.review = Some(AutomationReviewStatus::Partial);
                    t.pending = None;
                    t.phase = AutomationTargetPhase::Paused;
                    // 복구 API는 부분 입력을 left-unsent로 식별한다. 구체적인 원인은 기록에 남긴다.
                    t.reason = Some("left-unsent");
                    t.paused_at = completed_at;
                    t.next_fire_mono = None;
                    t.held_notified = None;
                    t.fire_now = false;
                }
            }
            // AI 응답을 기다린 시간이 재시도 대기에 포함되지 않도록 실패 시점부터 센다.
            if current {
                t.clock.fail_streak = t.clock.fail_streak.saturating_add(1);
                t.clock.last_failed = Some(completed_at);
                t.clock.retry_not_before = retry_at;
            }
            t.last_failure = Some(reason);
            t.detail = detail.clone();
            tracing::debug!(reason, correlation_id = %job.correlation_id, "automation write failed");
            out.event_with_detail(
                rule,
                AutomationChange::Failed,
                Some(&t.session_id),
                Some(reason),
                shown.as_deref(),
                detail.as_deref(),
            );
        }
    }
}

// ---------------------------------------------------------------------------
// RPC

fn invalid(message: &str) -> RpcError {
    RpcError::new(ErrorCode::InvalidArgument, message)
}

/// 사람이 고칠 수 있는 거절 — 화면이 `reason_code`로 알아보고 풀어 쓴다(문구는 로그·구 화면용).
fn rejected(code: ErrorCode, message: &str, reason_code: &str) -> RpcError {
    RpcError::new(code, message).with_details(serde_json::json!({ "reason_code": reason_code }))
}

fn too_many_rules() -> RpcError {
    rejected(
        ErrorCode::InvalidState,
        "too many automation rules (max 32 active or paused) — delete some first",
        "automation_rule_limit",
    )
}

fn unavailable(_: impl std::fmt::Display) -> RpcError {
    RpcError::new(
        ErrorCode::DaemonUnavailable,
        "automation storage unavailable",
    )
}

/// AI가 쓰는 규칙은 AI 연결이 있어야 만든다(돌다가 연결을 지우면 보내지 않고 기다린다).
fn check_writer(state: &DaemonState, spec: &AutomationSpec) -> Result<(), RpcError> {
    if spec
        .writer
        .as_ref()
        .is_some_and(|w| w.goal == "[redacted]" || history::sensitive(&w.goal))
    {
        return Err(rejected(
            ErrorCode::InvalidArgument,
            "remove secrets from the goal",
            "automation_sensitive_goal",
        ));
    }
    if spec.writer.is_some() && !writer::configured(state) {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "set up the AI connection (API address and model) before using an AI writer",
        ));
    }
    Ok(())
}

/// 고른 터미널이 모두 지금 살아 있는가.
fn check_targets(spec: &AutomationSpec, live: &[Live]) -> Result<(), RpcError> {
    if let AutomationTarget::Sessions { session_ids } = &spec.target {
        if let Some(missing) = session_ids
            .iter()
            .find(|id| !live.iter().any(|l| &l.session_id == *id))
        {
            return Err(rejected(
                ErrorCode::InvalidArgument,
                &format!("terminal {missing} is not running (it may have ended)"),
                "automation_target_ended",
            ));
        }
    }
    Ok(())
}

fn draft_context_times() -> HashMap<SessionId, u64> {
    watches()
        .as_ref()
        .map(|map| {
            map.iter()
                .filter_map(|(id, watch)| {
                    [
                        watch.last_output_ms,
                        watch.turn_started_ms,
                        watch.turn_ended_ms,
                        watch.last_user_submit_ms,
                        watch.last_user_input_ms,
                        watch.last_user_cancel_ms,
                        watch.last_injected_ms,
                        watch.last_delivered_ms,
                    ]
                    .into_iter()
                    .flatten()
                    .max()
                    .map(|changed_at| (id.clone(), changed_at))
                })
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
fn snapshot(rt: &RuleRt, now_mono: u64, now_wall: u64) -> AutomationRule {
    snapshot_with_context(rt, now_mono, now_wall, &HashMap::new())
}

fn snapshot_with_context(
    rt: &RuleRt,
    now_mono: u64,
    now_wall: u64,
    context: &HashMap<SessionId, u64>,
) -> AutomationRule {
    let mut rule = rt.rule.clone();
    rule.targets = rt
        .targets
        .iter()
        .map(|t| t.state_with_context(now_mono, now_wall, context))
        .collect();
    // 응답 사본만 줄인다 — 한 규칙의 진행 상황·검토 본문이 한 프레임을 넘기면 그 호출만
    // 실패하고, 데몬이 들고 있는 검토는 그대로다.
    let size = json_len(&rule);
    let size = fit_progress(rule.targets.iter_mut().rev(), size);
    fit_review_text(rule.targets.iter_mut().rev(), size);
    rule
}

fn rule_priority(rule: &AutomationRule) -> (i64, u64, &str) {
    (
        rule.spec.priority.unwrap_or(0),
        rule.created_at_ms,
        rule.rule_id.as_str(),
    )
}

/// `automation.create`.
pub fn create(
    state: &Arc<DaemonState>,
    mut spec: AutomationSpec,
) -> Result<AutomationRuleSnapshot, RpcError> {
    let _changes = versions::changes();
    if versions::managed(&spec) {
        return Err(invalid(
            "publish managed settings through automation.versions",
        ));
    }
    spec.validate().map_err(invalid)?;
    check_end_time(&spec, wall_now_ms())?;
    check_writer(state, &spec)?;
    safety::mask_metadata(&mut spec);
    ensure_loaded(state)?;
    let live = live_terminals(state);
    check_targets(&spec, &live)?;
    let now = state.now_ms();
    let wall = wall_now_ms();
    let context = draft_context_times();
    let mut guard = engine();
    let engine = guard.get_or_insert_with(Engine::default);
    if let Some(rt) = engine
        .rules
        .iter()
        .find(|rt| rt.rule.status != AutomationStatus::Ended && rt.rule.spec == spec)
    {
        let current = snapshot_with_context(rt, now, wall, &context);
        return Ok(engine.versioned(current));
    }
    if engine.live_rules() >= limits::MAX_LIVE_RULES {
        return Err(too_many_rules());
    }
    let rule = AutomationRule {
        rule_id: AutomationId::generate(),
        spec,
        status: AutomationStatus::Active,
        created_at_ms: wall,
        updated_at_ms: wall,
        ended_reason: None,
        targets: Vec::new(),
    };
    // 저장 전에 확인한다 — 이 규칙까지 넣은 살아 있는 규칙 전체가 목록 한 프레임에 들어가야
    // 한다. 넘치는 정의를 저장하면 목록 조회가 통째로 실패해 다른 규칙까지 멈춘다.
    let mut trial = RuleRt {
        rule: rule.clone(),
        targets: Vec::new(),
        parked: Vec::new(),
    };
    sync_targets(&mut trial, &live, now, &mut Outbox::default());
    if change_overflows_list_frame(
        engine,
        now,
        wall,
        &context,
        (
            &rule.rule_id,
            snapshot_with_context(&trial, now, wall, &context),
        ),
    ) {
        return Err(rejected(
            ErrorCode::InvalidState,
            "the automation rules would not fit one list frame",
            "automation_rules_too_large",
        ));
    }
    state
        .storage
        .insert_automation_rule(rule.clone())
        .map_err(unavailable)?;
    if state
        .storage
        .prune_ended_automation_rules(limits::KEEP_ENDED_RULES)
        .is_err()
    {
        state
            .automation_monitor
            .storage_error(state.now_ms(), "prune");
    }
    let mut out = Outbox::default();
    let created = {
        let mut rt = RuleRt {
            rule,
            targets: Vec::new(),
            parked: Vec::new(),
        };
        sync_targets(&mut rt, &live, now, &mut out);
        out.event(&rt.rule, AutomationChange::Created, None, None, None);
        let created = snapshot_with_context(&rt, now, wall, &context);
        if rt.rule.spec.writer.is_some() {
            engine
                .rule_revisions
                .insert(rt.rule.rule_id.clone(), "0".into());
        }
        engine.rules.push(rt);
        engine
            .rules
            .sort_by(|a, b| rule_priority(&a.rule).cmp(&rule_priority(&b.rule)));
        prune_memory(engine);
        engine.commit(&mut out);
        engine.versioned(created)
    };
    drop(guard);
    out.flush(state);
    Ok(created)
}

/// 저장소와 같은 규칙으로 메모리의 끝난 규칙도 정리한다.
fn prune_memory(engine: &mut Engine) {
    let mut ended: Vec<(u64, AutomationId)> = engine
        .rules
        .iter()
        .filter(|rt| rt.rule.status == AutomationStatus::Ended)
        .map(|rt| (rt.rule.updated_at_ms, rt.rule.rule_id.clone()))
        .collect();
    if ended.len() <= limits::KEEP_ENDED_RULES {
        return;
    }
    // 저장소(`ORDER BY updated_at_ms DESC, id DESC`)와 같은 순서 — 같은 시각에 끝난
    // 규칙이 많아도 메모리와 저장소가 같은 규칙을 남긴다.
    ended.sort_by(|a, b| (b.0, b.1.as_str()).cmp(&(a.0, a.1.as_str())));
    let drop: Vec<AutomationId> = ended
        .into_iter()
        .skip(limits::KEEP_ENDED_RULES)
        .map(|(_, id)| id)
        .collect();
    engine.rules.retain(|rt| !drop.contains(&rt.rule.rule_id));
    engine.rule_revisions.retain(|id, _| !drop.contains(id));
    engine
        .recovered_approvals
        .retain(|id, _| !drop.contains(id));
    engine
        .execution_revisions
        .retain(|id, _| !drop.contains(id));
    // 메모리에서 빠진 규칙의 롤아웃 경로도 함께 버린다 — 남으면 누수다.
    engine.routes.retain(|id, _| !drop.contains(id));
}

/// Read the retained history independently of the space occupied by live rules.
pub fn history(
    state: &Arc<DaemonState>,
    before: Option<&str>,
) -> Result<AutomationHistoryPage, RpcError> {
    ensure_loaded(state)?;
    let guard = engine();
    let engine = guard
        .as_ref()
        .ok_or_else(|| unavailable("rules have not been loaded"))?;
    history::page(
        &engine.history,
        before,
        HISTORY_PENDING.load(Ordering::Acquire),
    )
}

/// `automation.list`.
pub fn list(state: &Arc<DaemonState>) -> Result<AutomationListResult, RpcError> {
    ensure_loaded(state)?;
    let now = state.now_ms();
    let wall = wall_now_ms();
    let context = draft_context_times();
    // Same lock order as admission and resume. Copy only two numbers per rule
    // and release the provider lock before collecting drafts or serializing.
    let providers = state.providers.lock();
    let guard = engine();
    let engine = guard
        .as_ref()
        .ok_or_else(|| unavailable("rules have not been loaded"))?;
    let budgets: Vec<_> = engine
        .rules
        .iter()
        .map(|rt| {
            providers
                .as_ref()
                .filter(|_| {
                    rt.rule.spec.uses_call_budget() && rt.rule.status != AutomationStatus::Ended
                })
                .map(|s| s.budget(&rt.rule.rule_id))
        })
        .collect();
    drop(providers);
    let mut rules: Vec<AutomationRuleSnapshot> = engine
        .rules
        .iter()
        .zip(budgets)
        .map(|(rt, call_budget)| {
            let mut snapshot = snapshot_with_context(rt, now, wall, &context);
            if let Some(route) = engine.routes.get(&snapshot.rule_id) {
                route.annotate(&mut snapshot);
            }
            let mut versioned = engine.versioned(snapshot);
            versioned.call_budget = call_budget;
            versioned
        })
        .collect();
    // 살아 있는 것 먼저, 그다음 만든 순서. 같은 밀리초에는 저장소와 같은 ID 순서다.
    rules.sort_by(|a, b| {
        (a.rule.status == AutomationStatus::Ended)
            .cmp(&(b.rule.status == AutomationStatus::Ended))
            .then_with(|| rule_priority(&a.rule).cmp(&rule_priority(&b.rule)))
    });
    // 답은 한 프레임(64 KiB)에 들어가야 한다 — 넘치면 데몬이 연결째 끊었다. 기록은 최신부터
    // 남는 자리만큼만 싣는다(저장은 그대로 1,000건).
    // 규칙만으로 자리를 넘기면 기록 없이 보내고, 끝난 규칙부터 응답에서 뺀다. 살아 있는 규칙만으로
    // 넘칠 때만 이 호출이 이유를 알리며 실패한다 — 그때는 규칙을 줄이거나 쪽 나눔이 필요하다.
    let size = fit_call_budgets(&mut rules, LIST_FRAME_BUDGET);
    let size = fit_progress(
        rules
            .iter_mut()
            .rev()
            .flat_map(|s| s.rule.targets.iter_mut().rev()),
        size,
    );
    // 진행 상황을 다 덜어 내도 넘치면 검토 본문을 응답 사본에서만 뺀다(보지 못한 글은
    // 승인할 수 없으므로 검토 ID도 함께 뺀다).
    let size = fit_review_text(
        rules
            .iter_mut()
            .rev()
            .flat_map(|s| s.rule.targets.iter_mut().rev()),
        size,
    );
    // 그래도 넘치면 끝난 규칙(기록으로만 남는 규칙)을 응답에서만 뺀다 — 살아 있는 규칙을 멈추거나
    // 지울 수 없게 되는 편이 낫다.
    let size = fit_ended_rules(&mut rules, size);
    if size > LIST_FRAME_BUDGET {
        return Err(rejected(
            ErrorCode::InvalidState,
            "the live automation rules do not fit one list frame",
            "automation_list_too_large",
        ));
    }
    let room = LIST_FRAME_BUDGET.saturating_sub(size);
    Ok(AutomationListResult {
        rules,
        history: history_that_fits(&engine.history, room),
        history_revision: Some(engine.history_revision.clone()),
        history_total: Some(engine.history.len() as u32),
    })
}

/// 최신부터, 직렬화해서 `room` 바이트(쉼표 포함) 안에 드는 만큼.
fn history_that_fits(
    history: &VecDeque<AutomationChangedPayload>,
    mut room: usize,
) -> Vec<AutomationChangedPayload> {
    history
        .iter()
        .take(50)
        .take_while(
            |event| match room.checked_sub(json_len(event).saturating_add(1)) {
                Some(left) => {
                    room = left;
                    true
                }
                None => false,
            },
        )
        .cloned()
        .collect()
}

/// `automation.list` 결과가 쓸 수 있는 바이트(프레임 상한에서 응답 봉투·id 자리를 뺀 것).
const LIST_FRAME_BUDGET: usize = term_contracts::rpc::MAX_FRAME_BYTES - 4_096;

// Counters must not evict an existing review or turn a full list into a failed
// RPC. Keep exhausted rules visible longest, even when the history is empty.
fn fit_call_budgets(rules: &mut [AutomationRuleSnapshot], limit: usize) -> usize {
    let mut size = json_len(rules);
    for exhausted in [false, true] {
        for rule in rules.iter_mut().rev() {
            if size <= limit {
                return size;
            }
            if let Some(budget) = rule.call_budget.filter(|b| (b.remaining == 0) == exhausted) {
                rule.call_budget = None;
                size = size.saturating_sub(",\"call_budget\":".len() + json_len(&budget));
            }
        }
    }
    size
}

// Keep approval fields and controls available even for many large summaries.
// Only trim the response copy, starting with the lowest-priority targets.
fn fit_progress<'a>(
    targets: impl Iterator<Item = &'a mut AutomationTargetState>,
    mut size: usize,
) -> usize {
    let mut reviews = Vec::new();
    for target in targets {
        if size <= LIST_FRAME_BUDGET {
            break;
        }
        if target
            .progress
            .as_ref()
            .is_some_and(|p| p.commit.is_some() || p.commit_index_warning == Some(true))
        {
            reviews.push(target);
            continue;
        }
        if let Some(progress) = target.progress.take() {
            size = size.saturating_sub(json_len(&progress).saturating_add(",\"progress\":".len()));
        }
    }
    for target in &mut reviews {
        if size <= LIST_FRAME_BUDGET {
            return size;
        }
        if let Some(progress) = &mut target.progress {
            let original = json_len(progress);
            progress.steps.clear();
            progress.basis.clear();
            progress.remaining.clear();
            progress.completed.clear();
            progress.blocker.clear();
            size = size.saturating_sub(original.saturating_sub(json_len(progress)));
        }
    }
    for target in reviews {
        if size <= LIST_FRAME_BUDGET {
            break;
        }
        if let Some(progress) = target.progress.take() {
            size = size.saturating_sub(json_len(&progress).saturating_add(",\"progress\":".len()));
        }
    }
    size
}

// 여러 대상이 각자 큰 검토 본문·초안을 들고 있으면 목록 응답이 한 프레임을 넘는다. 응답
// 사본에서만 낮은 우선순위 대상의 본문과 검토·초안 ID를 빼고 경고를 남긴다 — 데몬이 들고
// 있는 검토는 그대로이며, 화면은 본문을 볼 수 있을 때만 승인할 수 있다.
fn fit_review_text<'a>(
    targets: impl Iterator<Item = &'a mut AutomationTargetState>,
    mut size: usize,
) -> usize {
    for target in targets {
        if size <= LIST_FRAME_BUDGET {
            break;
        }
        if target.pending_text.is_none() && target.draft_preview.is_none() {
            continue;
        }
        let before = json_len(target);
        target.pending_text = None;
        target.review_id = None;
        // 본문 없이 "검토 대기"로 남기면 화면이 볼 수 없는 검토를 열게 된다 — 상태도 함께 뺀다.
        target.review_status = None;
        target.draft_preview = None;
        target.draft_id = None;
        // 검토 사유는 바꾼다 — 그대로 두면 화면이 열 수 없는 검토를 "검토 대기"로 세고, 저장
        // 응답은 "검토 대기인데 검토가 없다"는 모순 때문에 통째로 버려진다. 본문과 무관한 다른
        // 사유(롤아웃 중지 등)까지 가리면 사람이 원래 사유를 볼 수 없으므로 그대로 남긴다.
        if matches!(
            target.reason_code.as_deref(),
            Some(AI_APPROVAL | "left-unsent")
        ) {
            target.reason_code = Some(AI_BODY_NOT_LISTED.into());
        }
        size = size.saturating_sub(before.saturating_sub(json_len(target)));
        tracing::warn!(
            session_id = ?target.session_id,
            "automation list dropped a review body that does not fit one frame"
        );
    }
    size
}

/// 살아 있는 규칙이 한 프레임에 들어오도록 끝난 규칙을 응답에서만 뺀다(뒤에서부터).
fn fit_ended_rules(rules: &mut Vec<AutomationRuleSnapshot>, mut size: usize) -> usize {
    let mut dropped = 0usize;
    while size > LIST_FRAME_BUDGET {
        let Some(index) = rules
            .iter()
            .rposition(|snapshot| snapshot.rule.status == AutomationStatus::Ended)
        else {
            break;
        };
        let removed = rules.remove(index);
        size = size.saturating_sub(json_len(&removed).saturating_add(1));
        dropped += 1;
    }
    if dropped > 0 {
        tracing::warn!(
            dropped,
            "automation list dropped ended rules that do not fit one frame"
        );
    }
    size
}

/// 저장하려는 규칙까지 넣어 살아 있는 규칙 전체가 목록 응답에서 차지하는 바이트.
/// `list`와 같은 축소 순서를 그대로 쓴다 — 끝난 규칙과 기록은 응답에서 빠질 수 있다.
fn live_rules_frame_size(
    engine: &Engine,
    now: u64,
    wall: u64,
    context: &HashMap<SessionId, u64>,
    candidate: Option<(&AutomationId, AutomationRule)>,
) -> usize {
    let replacing = candidate.as_ref().map(|(id, _)| *id);
    let mut rules: Vec<AutomationRuleSnapshot> = engine
        .rules
        .iter()
        .filter(|rt| rt.rule.status != AutomationStatus::Ended)
        .filter(|rt| replacing.is_none_or(|id| &rt.rule.rule_id != id))
        .map(|rt| {
            let mut snapshot = snapshot_with_context(rt, now, wall, context);
            if let Some(route) = engine.routes.get(&snapshot.rule_id) {
                route.annotate(&mut snapshot);
            }
            engine.versioned(snapshot)
        })
        .collect();
    if let Some((id, mut rule)) = candidate {
        if let Some(route) = engine.routes.get(id) {
            route.annotate(&mut rule);
        }
        rules.push(engine.versioned(rule));
    }
    let size = fit_call_budgets(&mut rules, LIST_FRAME_BUDGET);
    let size = fit_progress(
        rules
            .iter_mut()
            .rev()
            .flat_map(|s| s.rule.targets.iter_mut().rev()),
        size,
    );
    fit_review_text(
        rules
            .iter_mut()
            .rev()
            .flat_map(|s| s.rule.targets.iter_mut().rev()),
        size,
    )
}

/// 이 변경이 목록 응답을 한 프레임 밖으로 밀어내는가.
/// 넘치는 정의를 저장하면 목록 조회가 통째로 실패해 다른 규칙까지 멈출 수 없다. 이미 넘쳐
/// 있는 상태라면 더 키우지 않는 한 막지 않는다 — 줄이는 편집·되돌리기까지 막으면 사람이
/// 고칠 수 없다.
fn change_overflows_list_frame(
    engine: &Engine,
    now: u64,
    wall: u64,
    context: &HashMap<SessionId, u64>,
    candidate: (&AutomationId, AutomationRule),
) -> bool {
    let before = live_rules_frame_size(engine, now, wall, context, None);
    let after = live_rules_frame_size(engine, now, wall, context, Some(candidate));
    after > LIST_FRAME_BUDGET && after > before
}

/// 직렬화한 크기. 실패는 지금 응답 타입에서 도달할 수 없지만, 조용히 가장 큰 값으로 두면
/// 예산 계산이 전부 덜어 내고도 실패를 숨긴다 — 로그로 남긴다.
fn json_len<T: serde::Serialize + ?Sized>(value: &T) -> usize {
    serde_json::to_vec(value).map_or_else(
        |error| {
            tracing::error!(%error, "automation response size could not be measured");
            usize::MAX
        },
        |bytes| bytes.len(),
    )
}

// 세대는 모든 발급에서 증가하므로 같은 대상 집합에서 하나라도 새로 실행되면
// 최댓값도 증가한다. JS 정수 정밀도나 터미널 나열 순서에 의존하지 않는다.
fn latest_generation<'a>(
    latest: &HashMap<SessionId, u64>,
    ids: impl Iterator<Item = &'a SessionId>,
) -> String {
    ids.filter_map(|id| latest.get(id))
        .copied()
        .max()
        .unwrap_or(0)
        .to_string()
}

fn check_fire_generation(
    latest: &HashMap<SessionId, u64>,
    ids: &[SessionId],
    expected: &str,
) -> Result<(), RpcError> {
    if latest_generation(latest, ids.iter()) != expected {
        return Err(rejected(
            ErrorCode::RevisionConflict,
            "a newer AI request owns this terminal",
            "automation_request_superseded",
        ));
    }
    Ok(())
}

// 구 클라이언트의 버전 생략은 편집 전("0") 또는 일반 규칙에만 허용한다.
fn check_fire_revision(current: Option<&str>, expected: Option<&str>) -> Result<(), RpcError> {
    if expected == current || (expected.is_none() && current == Some("0")) {
        return Ok(());
    }
    Err(
        RpcError::new(ErrorCode::RevisionConflict, "automation rule changed").with_details(
            serde_json::json!({
                "reason_code": "automation_rule_changed",
                "current_revision": current,
            }),
        ),
    )
}

// 진행 상태나 목표 본문은 보관하지 않는다. 같은 ID를 다른 규칙·버전에 쓰면 거절한다.
fn is_fire_replay(
    accepted: &mut HashMap<RequestId, (AutomationId, String)>,
    versions: &HashMap<AutomationId, String>,
    id: &RequestId,
    rule_id: &AutomationId,
    revision: &str,
) -> Result<bool, RpcError> {
    if let Some((rule, version)) = accepted.get(id) {
        return if rule == rule_id && version == revision {
            Ok(true)
        } else {
            Err(RpcError::new(
                ErrorCode::RequestConflict,
                "fire_now request id already accepted for another rule or revision",
            ))
        };
    }
    // 유효한 ID를 시간이나 순서만으로 버리면 늦은 재전달이 다시 실행된다.
    // 삭제·편집으로 버전 검사에서 이미 거절되는 항목만 회수한다.
    const MAX_REQUESTS: usize = 65_536;
    if accepted.len() >= MAX_REQUESTS {
        accepted.retain(|_, (rule, version)| versions.get(rule) == Some(version));
        if accepted.len() >= MAX_REQUESTS {
            return Err(RpcError::new(
                ErrorCode::Busy,
                "fire_now request limit reached",
            ));
        }
    }
    Ok(false)
}

/// `automation.update`.
pub fn update(
    state: &Arc<DaemonState>,
    params: AutomationUpdateParams,
) -> Result<(AutomationRuleSnapshot, Option<String>), RpcError> {
    ensure_loaded(state)?;
    if matches!(
        params.action,
        Some(
            AutomationAction::ApplyDraft
                | AutomationAction::DraftStatus
                | AutomationAction::DiscardDraft
        )
    ) || (params.action == Some(AutomationAction::Regenerate) && params.draft_id.is_some())
    {
        return draft::resolve(state, params).map(|rule| (rule, None));
    }
    if params.action == Some(AutomationAction::Undo) && params.draft_id.is_some() {
        return draft::undo(state, params).map(|rule| (rule, None));
    }
    if params.draft_output_seq.is_some()
        || params.draft_id.is_some()
        || params.draft_apply_key.is_some()
        || params.draft_text.is_some()
        || params.draft_confirmation_sha256.is_some()
    {
        return Err(invalid("draft fields require a draft action"));
    }
    let Some(id) = params.request_id.clone() else {
        return update_rule(state, params, false);
    };
    // 승인은 기존 수동 실행의 영수증을 대조한다. 새 실행으로 선점하지 않는다.
    if params.action == Some(AutomationAction::Approve) {
        if params.expected_execution_revision.is_none() {
            return Err(invalid("approval receipt requires an execution revision"));
        }
        return update_rule(state, params, false);
    }
    if params.action != Some(AutomationAction::FireNow) || params.expected_rule_revision.is_none() {
        return Err(invalid("request_id requires a versioned fire_now"));
    }

    // DB 대기 중에는 ENGINE을 잡지 않는다. 같은 ID의 다음 연결은 선점한 요청이
    // 실행 예약 또는 거절 처리를 마친 뒤에만 메모리의 접수 결과를 확인한다.
    static FIRE_ADMISSION: Mutex<()> = Mutex::new(());
    let _admission = FIRE_ADMISSION.lock().unwrap_or_else(|p| p.into_inner());
    let rule = params.rule_id.clone();
    let claimed = state
        .storage
        .claim_automation_fire(&id, &rule)
        .map_err(unavailable)?;
    let result = update_rule(state, params, !claimed);
    // 이 호출이 새로 선점했고 예약 전에 거절된 경우에만 돌려준다. 응답 유실,
    // 재시작 또는 저장 실패로 실행 여부가 불명확하면 재전송하지 않는다.
    if claimed && result.is_err() {
        state
            .storage
            .release_automation_fire(&id, &rule)
            .map_err(unavailable)?;
    }
    result
}

fn update_rule(
    state: &Arc<DaemonState>,
    params: AutomationUpdateParams,
    already_claimed: bool,
) -> Result<(AutomationRuleSnapshot, Option<String>), RpcError> {
    let fire_request = params
        .request_id
        .clone()
        .zip(params.expected_rule_revision.as_deref());
    let _changes = (params.spec.is_some() || params.action == Some(AutomationAction::Resume))
        .then(versions::changes);
    if params.risk_confirmed.is_some() && params.action != Some(AutomationAction::Approve) {
        return Err(invalid("risk acknowledgement requires approval"));
    }
    if params.feedback.is_some() && params.action != Some(AutomationAction::Reject) {
        return Err(invalid("feedback requires rejection"));
    }
    if params.action == Some(AutomationAction::Undo) {
        return undo_partial(state, params).map(|rule| (rule, None));
    }
    // 미수신 대상 보내기는 정의 교체 금지·전역 멈춤 확인·저장 없음을 지금 보내기와 같이 처리한다. 텍스트 규칙에는
    // 설정 버전이 없어 요청 ID 없이 보낸다(텍스트 규칙의 지금 보내기와 같다).
    let fire_unreceived = params.action == Some(AutomationAction::FireUnreceived);
    let fire_now = matches!(
        params.action,
        Some(AutomationAction::FireNow | AutomationAction::FireUnreceived)
    );
    let review_only = params.action == Some(AutomationAction::PauseForReview);
    if review_only && (params.spec.is_some() || params.expected_rule_revision.is_none()) {
        return Err(invalid(
            "pause_for_review requires the displayed AI rule revision and no edit",
        ));
    }
    let regenerate = params.action == Some(AutomationAction::Regenerate);
    let resolve_edit = matches!(
        params.action,
        Some(AutomationAction::RecomposeEdited | AutomationAction::CancelEdited)
    );
    // 개별 대상의 검토 결정도 재시도처럼 정의를 변경·저장하지 않는 단일 대상 동작이다.
    let retry_target = params.action == Some(AutomationAction::RetryTarget) || resolve_edit;
    let interrupted = matches!(
        params.action,
        Some(AutomationAction::ResumeInterrupted | AutomationAction::CancelInterrupted)
    );
    if interrupted && params.expected_rule_revision.is_none() {
        return Err(invalid(
            "interruption decision requires the displayed AI rule revision",
        ));
    }
    let review = matches!(
        params.action,
        Some(AutomationAction::Approve | AutomationAction::Reject)
    ) || interrupted;
    if (fire_now || regenerate || retry_target || review) && params.spec.is_some() {
        return Err(invalid("an action cannot be combined with an edit"));
    }
    if (regenerate || retry_target || review || fire_unreceived) != params.session_id.is_some() {
        return Err(invalid(
            "regenerate, retry_target, review and fire_unreceived actions require one session_id",
        ));
    }
    if !regenerate && review != params.review_id.is_some() {
        return Err(invalid(
            "review_id is required for review and allowed for regeneration",
        ));
    }
    let live = if let Some(spec) = &params.spec {
        spec.validate().map_err(invalid)?;
        check_end_time(spec, wall_now_ms())?;
        check_writer(state, spec)?;
        let live = live_terminals(state);
        check_targets(spec, &live)?;
        live
    } else {
        live_terminals(state)
    };
    let now = state.now_ms();
    let wall = wall_now_ms();
    let context = draft_context_times();
    let mut out = Outbox::default();
    let pause_only = params.action == Some(AutomationAction::Pause) && params.spec.is_none();
    let mut saved = None;
    let mut correlation_id = None;
    // 공급자 잠금 → ENGINE 순서를 지킨다. 재개가 검증된 뒤 잠금 밖에서 저장하는
    // 동안에도 새 호출이 이전 예산을 보거나 다른 규칙의 사용량을 덮어쓰지 않는다.
    let mut budgets =
        (params.action == Some(AutomationAction::Resume)).then(|| state.providers.lock());
    let mut updated = {
        let mut guard = engine();
        let engine = guard.get_or_insert_with(Engine::default);
        if engine.paused
            && (fire_now
                || regenerate
                || retry_target
                || params.action == Some(AutomationAction::ResumeInterrupted)
                || params.action == Some(AutomationAction::Approve))
        {
            return Err(rejected(
                ErrorCode::InvalidState,
                "resume automation first",
                "automation_paused",
            ));
        }
        if engine.publishing.as_ref() == Some(&params.rule_id) {
            return Err(invalid("publication in progress"));
        }
        if engine.editing_fields.as_ref() == Some(&params.rule_id) {
            return Err(rejected(
                ErrorCode::Busy,
                "review update in progress",
                "automation_review_changed",
            ));
        }
        let live_count = engine.live_rules();
        // 버전·요청 ID 확인과 실제 예약까지 같은 엔진 잠금을 유지한다.
        if let Some(expected) = params.expected_execution_revision.as_deref() {
            engine.check_execution_revision(&params.rule_id, expected)?;
        }
        let single_write = regenerate
            || matches!(
                params.action,
                Some(AutomationAction::RetryTarget | AutomationAction::RecomposeEdited)
            );
        if fire_now || single_write {
            out.writing_sessions = engine.other_writers(&params.rule_id);
        }
        // 정의를 바꾸면 살아 있는 규칙 전체가 목록 한 프레임에 들어가야 한다 — 넘치는 정의를
        // 저장하면 목록 조회가 통째로 실패해 다른 규칙까지 멈춘다.
        if let Some(spec) = params.spec.as_ref() {
            let mut masked = spec.clone();
            safety::mask_metadata(&mut masked);
            let candidate = engine
                .rules
                .iter()
                .find(|rt| rt.rule.rule_id == params.rule_id)
                .map(|rt| {
                    let mut rule = snapshot_with_context(rt, now, wall, &context);
                    rule.spec = masked;
                    rule
                });
            if let Some(candidate) = candidate {
                if change_overflows_list_frame(
                    engine,
                    now,
                    wall,
                    &context,
                    (&params.rule_id, candidate),
                ) {
                    return Err(rejected(
                        ErrorCode::InvalidState,
                        "the automation rules would not fit one list frame",
                        "automation_rules_too_large",
                    ));
                }
            }
        }
        let Some(rt) = engine
            .rules
            .iter_mut()
            .find(|rt| rt.rule.rule_id == params.rule_id)
        else {
            return Err(rejected(
                ErrorCode::InvalidArgument,
                "automation rule not found",
                "automation_rule_missing",
            ));
        };
        if (fire_now || retry_target || regenerate)
            && rt.rule.spec.trigger == AutomationTrigger::ManualContext
        {
            return Err(rejected(
                ErrorCode::InvalidState,
                "preview context first",
                "context_required",
            ));
        }
        // 같은 엔진 잠금 안에서 대상을 동기화하거나 실행을 예약하기 전에 비교한다.
        if review_only && rt.rule.spec.writer.is_none() {
            return Err(invalid("pause_for_review requires an AI rule"));
        }
        // 대상 일부만 바뀌면 남은 터미널의 review_id는 같다. 승인한 규칙 버전도
        // 같은 잠금에서 확인한 뒤에만 검토 ID를 소비하고 쓰기를 예약한다.
        if fire_now
            || resolve_edit
            || interrupted
            || review_only
            || params.action == Some(AutomationAction::Approve)
        {
            check_fire_revision(
                engine
                    .rule_revisions
                    .get(&params.rule_id)
                    .map(String::as_str),
                params.expected_rule_revision.as_deref(),
            )?;
        }
        if fire_now {
            if let Some((id, revision)) = &fire_request {
                if is_fire_replay(
                    &mut engine.fire_requests,
                    &engine.rule_revisions,
                    id,
                    &params.rule_id,
                    revision,
                )? {
                    // 이미 접수된 실행이다. 현재 상태만 돌려주고 새 대상도 예약하지 않는다.
                    let current = snapshot_with_context(rt, now, wall, &context);
                    return Ok((engine.versioned(current), None));
                }
            }
            // 같은 프로세스의 재전달은 위에서 현재 상태를 돌려줬다. 이전
            // 프로세스의 ID에 새 버전을 붙여도 새 터미널로 보내면 안 된다.
            if already_claimed {
                return Err(RpcError::new(
                    ErrorCode::RequestConflict,
                    "fire_now request id already claimed",
                ));
            }
        }
        if single_write
            && rt.rule.spec.writer.is_some()
            && params
                .session_id
                .as_ref()
                .is_some_and(|id| out.writing_sessions.contains(id))
        {
            return Err(session_busy());
        }
        let was_ended = rt.rule.status == AutomationStatus::Ended;
        let reviving =
            was_ended && (params.spec.is_some() || params.action == Some(AutomationAction::Resume));
        if reviving && live_count >= limits::MAX_LIVE_RULES {
            return Err(too_many_rules());
        }
        if params.spec.is_none() && params.action == Some(AutomationAction::Resume) {
            check_end_time(&rt.rule.spec, wall)?;
        }
        let reorder = params
            .spec
            .as_ref()
            .is_some_and(|spec| rt.rule.spec.priority != spec.priority);
        if let Some(mut spec) = params.spec {
            if versions::managed(&rt.rule.spec) || versions::managed(&spec) {
                return Err(rejected(
                    ErrorCode::InvalidState,
                    "use automation.versions",
                    "version_managed",
                ));
            }
            safety::mask_metadata(&mut spec);
            if spec.writer.is_some() || engine.rule_revisions.contains_key(&params.rule_id) {
                engine
                    .rule_revisions
                    .insert(params.rule_id.clone(), uuid::Uuid::new_v4().to_string());
            }
            let invalidate_cached_draft = edit_invalidates_cached_draft(&rt.rule.spec, &spec);
            edit_with_fence(rt, spec, &live, now, &mut out);
            if invalidate_cached_draft {
                release_draft_owner(&mut engine.drafted, &params.rule_id);
            }
        }
        match params.action {
            Some(
                AutomationAction::ApplyDraft
                | AutomationAction::DraftStatus
                | AutomationAction::DiscardDraft,
            ) => unreachable!(),
            Some(AutomationAction::Pause) => {
                rt.pause()?;
                release_draft_owner(&mut engine.drafted, &params.rule_id);
            }
            Some(AutomationAction::PauseForReview) => rt.pause_writes(true)?,
            Some(AutomationAction::Resume) => resume(rt, now),
            Some(AutomationAction::FireUnreceived) => {
                fire_unreceived_target(
                    rt,
                    &live,
                    now,
                    &mut out,
                    params.session_id.as_ref().expect("validated session_id"),
                )?;
            }
            Some(AutomationAction::FireNow) => {
                // 같은 ID의 재전달은 위에서 처리했다. 기존 실행 중 거절과 구 클라이언트는 유지한다.
                if let Some(expected) = params.expected_fire_generation.as_deref() {
                    let ids = params.expected_session_ids.as_deref().ok_or_else(|| {
                        invalid("expected_fire_generation requires expected_session_ids")
                    })?;
                    if rt.rule.spec.writer.is_none() {
                        // 한 글 규칙: 누를 때 본 뒤로 이 규칙이 보냈거나 바뀌었으면 받은 터미널에 다시 쓰지 않는다.
                        text_fire::check(
                            &engine.execution_revisions,
                            engine.execution_epoch,
                            &params.rule_id,
                            expected,
                        )?;
                    } else if !ids.iter().any(|id| out.writing_sessions.contains(id)) {
                        check_fire_generation(&engine.latest_ai, ids, expected)?;
                    }
                }
                fire_now_targets(
                    rt,
                    &live,
                    now,
                    &mut out,
                    fire_request.as_ref().map(|(id, _)| id),
                    params.expected_session_ids.as_deref(),
                )?;
                if let Some((id, revision)) = fire_request {
                    engine
                        .fire_requests
                        .insert(id, (params.rule_id.clone(), revision.to_owned()));
                }
            }
            Some(AutomationAction::Regenerate) => regenerate_draft(
                rt,
                &live,
                params.session_id.as_ref().expect("validated session_id"),
                params.review_id.as_deref(),
                now,
                &context,
                &mut out,
            )?,
            Some(action @ (AutomationAction::RecomposeEdited | AutomationAction::CancelEdited)) => {
                sync_targets(rt, &live, now, &mut out);
                resolve_edited_target(
                    rt,
                    params.session_id.as_ref().expect("validated session_id"),
                    action,
                    now,
                )?;
            }
            Some(AutomationAction::RetryTarget) => retry_ai_target(
                rt,
                &live,
                params.session_id.as_ref().expect("validated session_id"),
                now,
                &mut out,
            )?,
            Some(
                action
                @ (AutomationAction::ResumeInterrupted | AutomationAction::CancelInterrupted),
            ) => {
                sync_targets(rt, &live, now, &mut out);
                let id = params.session_id.as_ref().expect("validated session_id");
                let resume = action == AutomationAction::ResumeInterrupted;
                if resume {
                    check_end_time(&rt.rule.spec, wall)?;
                }
                resolve_interruption(rt, id, params.review_id.as_deref().unwrap(), resume, now)?;
                out.event(&rt.rule, AutomationChange::Updated, Some(id), None, None);
            }
            Some(action @ (AutomationAction::Approve | AutomationAction::Reject)) => {
                sync_targets(rt, &live, now, &mut out);
                // 실행 버전 검사부터 입력 버전(review_id) 소비까지 같은 엔진 잠금이다.
                // 구 클라이언트와 자동 트리거에는 수동 실행 키가 없다.
                if let Some(expected) = params.request_id.as_ref() {
                    let receipt = rt
                        .targets
                        .iter()
                        .find(|t| Some(&t.session_id) == params.session_id.as_ref())
                        .and_then(|t| t.manual_fire.as_ref());
                    if receipt.map(|r| &r.request_id) != Some(expected) {
                        return Err(rejected(
                            ErrorCode::RevisionConflict,
                            "automation fire receipt changed",
                            "automation_execution_changed",
                        ));
                    }
                }
                if action == AutomationAction::Approve
                    && params.risk_confirmed != Some(true)
                    && rt
                        .targets
                        .iter()
                        .filter(|t| Some(&t.session_id) == params.session_id.as_ref())
                        .any(|t| {
                            t.pending
                                .as_ref()
                                .is_some_and(|p| versions::needs_confirmation(&p.job))
                        })
                {
                    return Err(rejected(
                        ErrorCode::InvalidState,
                        "risk acknowledgement required",
                        "version_risk",
                    ));
                }
                review_target(
                    rt,
                    params.session_id.as_ref().expect("validated session_id"),
                    params.review_id.as_deref().expect("validated review_id"),
                    action,
                    &context,
                    &mut out,
                )?;
                if let Some(audit) = out.events.last_mut().and_then(|e| e.audit.as_mut()) {
                    audit.feedback = params.feedback;
                    correlation_id = Some(audit.proposal_id.clone());
                }
            }
            None => {}
            Some(AutomationAction::Undo) => {
                unreachable!("undo is handled before the engine update")
            }
        }
        // 접수를 알리기 전에 예약에 권한을 묶는다. 기존 예약에 합쳐진 요청은 갱신하지 않는다.
        if (fire_now || single_write) && rt.rule.spec.writer.is_some() {
            for t in &mut rt.targets {
                if t.fire_now && t.armed_owner.is_none() {
                    t.armed_owner = state
                        .session(&t.session_id)
                        .as_ref()
                        .map(WriterLease::capture);
                }
            }
        }
        // "지금 보내기"는 정의도 상태도 바꾸지 않는다 — 저장·변경 알림 없이 다음 틱에 맡긴다.
        // 재생성도 정의와 저장 상태를 바꾸지 않고 다음 틱의 작성만 예약한다.
        if !fire_now && !regenerate && !retry_target && !review {
            rt.rule.updated_at_ms = wall;
        }
        sync_targets(rt, &live, now, &mut out);
        if !fire_now && !regenerate && !retry_target && !review {
            saved = Some(out.persist_rule(&rt.rule));
            out.event(&rt.rule, AutomationChange::Updated, None, None, None);
        }
        let mut updated = snapshot_with_context(rt, now, wall, &context);
        if reorder {
            invalidate_priority_conflicts(engine, &params.rule_id, now, &mut out);
            engine
                .rules
                .sort_by(|a, b| rule_priority(&a.rule).cmp(&rule_priority(&b.rule)));
        }
        // 승인한 지시는 실제 쓰기가 끝날 때까지 다른 규칙의 초안을 막는다.
        if regenerate || params.action == Some(AutomationAction::Reject) {
            if let Some(session_id) = params.session_id.as_ref() {
                if engine
                    .drafted
                    .get(session_id)
                    .is_some_and(|(rule_id, _)| rule_id == &params.rule_id)
                {
                    engine.drafted.remove(session_id);
                }
            }
        }
        engine.commit(&mut out);
        if let Some(route) = engine.routes.get(&updated.rule_id) {
            route.annotate(&mut updated);
        }
        engine.versioned(updated)
    };
    let renewed = match budgets.as_deref_mut().and_then(Option::as_mut) {
        Some(stored) if updated.rule.spec.uses_call_budget() => {
            state.providers.renew(stored, &params.rule_id).map(|()| {
                updated.call_budget = Some(stored.budget(&params.rule_id));
            })
        }
        _ => Ok(()),
    };
    drop(budgets);
    let history_saved = out.flush(state);
    renewed?;
    if review && !history_saved {
        let mut error = rejected(
            ErrorCode::Busy,
            "review history not saved; no input sent",
            "automation_history_unavailable",
        );
        if let Some(details) = &mut error.details {
            details["correlation_id"] = correlation_id.into();
        }
        return Err(error);
    }
    if let Some(result) = saved {
        match result.get() {
            Some(Saved::Rule) => {}
            Some(Saved::PauseOnly) if pause_only => {}
            _ => {
                return Err(rejected(
                    ErrorCode::Busy,
                    "automation change applied in memory but not fully persisted",
                    "automation_applied_not_persisted",
                ))
            }
        }
    }
    Ok((updated, correlation_id))
}

fn undo_safety_block(partial: &PartialInput, watch: &SessionWatch) -> Option<&'static str> {
    if partial.text.contains(['\r', '\n']) {
        return Some("Ctrl-U cannot safely undo multiple lines");
    }
    if !watch.line_dirty {
        return Some("the input line has already been cleared or submitted");
    }
    if watch
        .last_user_input_ms
        .is_some_and(|at| at >= partial.since)
        || watch
            .last_user_submit_ms
            .is_some_and(|at| at >= partial.since)
    {
        return Some("the person changed the input after the partial AI write");
    }
    if watch.last_injected_ms.is_some_and(|at| at > partial.at)
        || watch.last_delivered_ms.is_some_and(|at| at > partial.at)
        || watch.turn_started_ms.is_some_and(|at| at > partial.at)
    {
        return Some("new terminal activity followed the partial AI write");
    }
    None
}

/// 엔진 잠금 안에서 한 번 본 것과 쓰기 직전에 다시 보는 것은 같은 조건이다. 감시가
/// 사라진 세션(엔진을 놓은 뒤 치워졌다)도 여기서 걸린다 — 그 줄이 누구 것인지 모른다.
fn undo_recheck_block(
    partial: &PartialInput,
    watch: Option<&SessionWatch>,
) -> Option<&'static str> {
    match watch {
        Some(watch) => undo_safety_block(partial, watch),
        None => Some("the terminal is no longer watched"),
    }
}

fn undo_partial(
    state: &Arc<DaemonState>,
    params: AutomationUpdateParams,
) -> Result<AutomationRuleSnapshot, RpcError> {
    if params.spec.is_some() || params.session_id.is_none() || params.review_id.is_none() {
        return Err(invalid(
            "undo requires one session_id and review_id without an edit",
        ));
    }
    let session_id = params.session_id.as_ref().expect("validated session_id");
    let review_id = params.review_id.as_deref().expect("validated review_id");
    let partial = {
        let guard = engine();
        let engine = guard.as_ref().ok_or_else(|| {
            rejected(
                ErrorCode::InvalidState,
                "there is no partial AI input to undo",
                "automation_undo_missing",
            )
        })?;
        let target = engine
            .rules
            .iter()
            .filter(|rt| {
                rt.rule.rule_id == params.rule_id && rt.rule.status != AutomationStatus::Ended
            })
            .flat_map(|rt| rt.targets.iter())
            .find(|target| &target.session_id == session_id)
            .ok_or_else(|| {
                rejected(
                    ErrorCode::InvalidState,
                    "there is no partial AI input to undo",
                    "automation_undo_missing",
                )
            })?;
        if target.review != Some(AutomationReviewStatus::Partial)
            || target.reason != Some("left-unsent")
            || target.in_flight()
        {
            return Err(rejected(
                ErrorCode::InvalidState,
                "the partial AI input is no longer waiting for recovery",
                "automation_undo_missing",
            ));
        }
        let partial = target.partial.as_ref().ok_or_else(|| {
            rejected(
                ErrorCode::InvalidState,
                "there is no partial AI input to undo",
                "automation_undo_missing",
            )
        })?;
        if partial.id != review_id {
            return Err(rejected(
                ErrorCode::InvalidState,
                "the partial AI input has changed",
                "automation_undo_changed",
            ));
        }
        let watches = watches();
        let watch = watches.as_ref().and_then(|map| map.get(session_id));
        if undo_recheck_block(partial, watch).is_some() {
            return Err(rejected(
                ErrorCode::InvalidState,
                "the input changed after the partial AI write; undo is no longer safe",
                "automation_undo_unsafe",
            ));
        }
        partial.clone()
    };
    let actor = actor_for(state, &partial.workload_id).ok_or_else(|| {
        rejected(
            ErrorCode::InvalidState,
            "the terminal is no longer available for undo",
            "automation_undo_unsafe",
        )
    })?;
    // 엔진을 놓은 뒤에야 actor를 찾는다 — 그 사이에도 사람이 치고 다른 쓰기가 들어온다.
    // 쓰기 직전에 같은 조건으로 다시 살피고, 큐에 넣을 때도 입력 순서를 확인한다.
    let recheck = || {
        let guard = watches();
        undo_recheck_block(&partial, guard.as_ref().and_then(|map| map.get(session_id)))
    };
    inject::undo_unsent(state, &actor, session_id, recheck).map_err(|error| match error {
        TypeError::Guarded(_) => rejected(
            ErrorCode::InvalidState,
            "the input changed after the partial AI write; undo is no longer safe",
            "automation_undo_unsafe",
        ),
        other => rejected(ErrorCode::Busy, other.reason(), "automation_undo_failed"),
    })?;

    let now = state.now_ms();
    let wall = wall_now_ms();
    let context = draft_context_times();
    let mut out = Outbox::default();
    let updated = {
        let mut guard = engine();
        let engine = guard.get_or_insert_with(Engine::default);
        let rt = engine
            .rules
            .iter_mut()
            .find(|rt| rt.rule.rule_id == params.rule_id)
            .ok_or_else(|| {
                rejected(
                    ErrorCode::InvalidState,
                    "the partial AI input changed during undo",
                    "automation_undo_changed",
                )
            })?;
        let target = rt
            .targets
            .iter_mut()
            .find(|target| &target.session_id == session_id)
            .filter(|target| {
                target.review == Some(AutomationReviewStatus::Partial)
                    && target
                        .partial
                        .as_ref()
                        .is_some_and(|partial| partial.id == review_id)
            })
            .ok_or_else(|| {
                rejected(
                    ErrorCode::InvalidState,
                    "the partial AI input changed during undo",
                    "automation_undo_changed",
                )
            })?;
        engine.unsent_lines.remove(session_id);
        target.mark_undone(now, &rt.rule.spec.trigger, review_id);
        out.event(
            &rt.rule,
            AutomationChange::Updated,
            Some(session_id),
            Some("undone"),
            Some(&partial.text),
        );
        out.events.last_mut().unwrap().audit = partial.audit.clone();
        let updated = snapshot_with_context(rt, now, wall, &context);
        engine.commit(&mut out);
        engine.versioned(updated)
    };
    out.flush(state);
    Ok(updated)
}

fn review_target(
    rt: &mut RuleRt,
    session_id: &SessionId,
    review_id: &str,
    action: AutomationAction,
    context: &HashMap<SessionId, u64>,
    out: &mut Outbox,
) -> Result<(), RpcError> {
    if rt.rule.status != AutomationStatus::Active {
        return Err(rejected(
            ErrorCode::InvalidState,
            "only a running rule can review AI input",
            "automation_rule_not_running",
        ));
    }
    let Some(target) = rt
        .targets
        .iter_mut()
        .find(|target| &target.session_id == session_id)
    else {
        return Err(rejected(
            ErrorCode::InvalidArgument,
            "terminal is not a target of this rule",
            "automation_target_missing",
        ));
    };
    let Some(pending) = &target.pending else {
        return Err(rejected(
            ErrorCode::InvalidState,
            "there is no AI input waiting for review",
            "automation_review_missing",
        ));
    };
    if target.phase != AutomationTargetPhase::Paused
        || target.reason != Some(AI_APPROVAL)
        || target.in_flight()
    {
        return Err(rejected(
            ErrorCode::InvalidState,
            "the AI input is no longer waiting for review",
            "automation_review_not_pending",
        ));
    }
    // 다른 창이 같은 터미널의 앞 제안을 처리한 뒤에 도착한 응답일 수 있다.
    if pending.id != review_id {
        return Err(rejected(
            ErrorCode::InvalidState,
            "the AI input awaiting review has changed",
            "automation_review_changed",
        ));
    }
    // 목록을 읽은 뒤에도 터미널이 바뀔 수 있다. 거절은 계속 허용한다.
    if action == AutomationAction::Approve
        && pending
            .job
            .audit
            .as_ref()
            .and_then(|a| a.safety)
            .is_some_and(|d| d.action != AutomationDisposition::Approve)
    {
        return Err(rejected(
            ErrorCode::InvalidState,
            "preview cannot be delivered",
            "automation_preview_only",
        ));
    }
    if action == AutomationAction::Approve && target.draft_stale(context) {
        return Err(rejected(
            ErrorCode::InvalidState,
            "terminal context or AI connection changed after the AI input was prepared",
            "automation_review_stale",
        ));
    }
    let job = pending.job.clone();
    target.safety = job.audit.as_ref().and_then(|a| a.safety);
    target.fire_now = false;
    target.next_fire_mono = None;
    target.held_notified = None;
    match action {
        AutomationAction::Approve => {
            // 잠금 안에서 ID를 소비한다. 실패해도 이 요청을 다시 실행할 수 없다.
            target.pending = None;
            target.phase = AutomationTargetPhase::Watching;
            target.reason = Some("approved");
            target.review = Some(AutomationReviewStatus::Approved);
            target.last_failure = None;
            target.fire_state = FireState::Running;
            let mut delivery = job.clone();
            if let Some(ai) = &mut delivery.writer {
                ai.request.write_permit = Arc::downgrade(target.write_permit.insert(Arc::new(())));
            }
            delivery.started = std::time::Instant::now();
            out.fires.push(delivery);
        }
        AutomationAction::Reject => {
            if let Some(report) = &mut target.report {
                report.discard_proposal();
            }
            target.pending = None;
            target.phase = AutomationTargetPhase::Watching;
            target.reason = Some("rejected");
            target.review = Some(AutomationReviewStatus::Rejected);
            target.clock.reviewed_at = Some(job.decided_at);
            if let AutomationTrigger::Every { interval_ms } = rt.rule.spec.trigger {
                target.clock.next_every_at = job.decided_at.saturating_add(interval_ms);
            }
        }
        _ => unreachable!(),
    }
    out.event(
        &rt.rule,
        AutomationChange::Updated,
        Some(session_id),
        Some(if action == AutomationAction::Approve {
            "approved"
        } else {
            "rejected"
        }),
        Some(&job.text),
    );
    out.events.last_mut().unwrap().audit = job.audit;
    Ok(())
}

/// 이름·대상만 바꾸면 기존 전송 횟수와 generation이 유지된다. 저장과 같은 잠금에서
/// 이전 AI 예약을 거두고 이미 떠난 작성도 wants_fire 검사를 통과하지 못하게 한다.
fn edit_with_fence(
    rt: &mut RuleRt,
    spec: AutomationSpec,
    live: &[Live],
    now: u64,
    out: &mut Outbox,
) {
    for target in rt.targets.iter_mut().chain(&mut rt.parked) {
        target.review_draft = None;
        // 승인 접수와 실제 PTY 쓰기 사이의 저장도 이전 실행 권한을 회수한다.
        // 쓰기 전 취소라면 apply_outcome이 입력을 새 검토 ID로 복원한다.
        if target.fire_state == FireState::Running
            && target.review == Some(AutomationReviewStatus::Approved)
            && target.reason == Some("approved")
        {
            target.fire_state = FireState::Cancelled;
        }
    }
    let mut interrupted = HashSet::new();
    if rt.rule.spec.writer.is_some() && spec.writer.is_some() {
        for t in rt.targets.iter().chain(&rt.parked) {
            if t.fire_now
                || (matches!(t.fire_state, FireState::Running | FireState::ReviewOnly)
                    && t.reason == Some(AI_WRITING))
                || t.reason == Some(EDIT_REVIEW)
            {
                interrupted.insert(t.session_id.clone());
            }
        }
    }
    rt.edit_spec(spec, now);
    if interrupted.is_empty() {
        return;
    }
    // 목표 변경으로 대상이 새로 만들어져도 남아 있는 같은 터미널만 검토한다.
    sync_targets(rt, live, now, out);
    for t in rt.targets.iter_mut().chain(&mut rt.parked) {
        if !interrupted.contains(&t.session_id) || t.phase == AutomationTargetPhase::Done {
            continue;
        }
        if matches!(t.fire_state, FireState::Running | FireState::ReviewOnly) {
            t.fire_state = FireState::Cancelled;
        } else if t.fire_now {
            t.settle_manual_fire(AutomationFireStatus::Unconfirmed);
        }
        t.fire_now = false;
        t.phase = AutomationTargetPhase::Paused;
        t.reason = Some(EDIT_REVIEW);
        t.next_fire_mono = None;
        t.last_failure = None;
        t.detail = None;
    }
}

/// 같은 검토에서 두 탭이 동시에 결정해도 첫 결정만 유효하다. 이전 응답은 재사용하지 않는다.
fn resolve_interruption(
    rt: &mut RuleRt,
    session: &SessionId,
    token: &str,
    resume: bool,
    now: u64,
) -> Result<(), RpcError> {
    let target = rt
        .targets
        .iter_mut()
        .find(|t| {
            rt.rule.status == AutomationStatus::Active
                && &t.session_id == session
                && t.interruption.as_deref() == Some(token)
                && t.phase == AutomationTargetPhase::Paused
                && !t.in_flight()
                && matches!(
                    t.reason,
                    Some(AI_FOCUS_CHANGED | AI_INPUT_CHANGED | AI_INPUT_CANCELLED)
                )
        })
        .ok_or_else(|| {
            rejected(
                ErrorCode::InvalidState,
                "interrupted turn changed",
                "automation_review_changed",
            )
        })?;
    if resume {
        // Only re-arm future triggers. Never queue the interrupted text or Enter.
        target.rearm(now, &rt.rule.spec.trigger);
    } else {
        target.interruption = None;
        target.reason = Some("ai-turn-cancelled");
    }
    Ok(())
}

fn resolve_edited_target(
    rt: &mut RuleRt,
    session_id: &SessionId,
    action: AutomationAction,
    now: u64,
) -> Result<(), RpcError> {
    let Some(t) = rt.targets.iter_mut().find(|t| {
        &t.session_id == session_id
            && rt.rule.status == AutomationStatus::Active
            && rt.rule.spec.writer.is_some()
            && t.phase == AutomationTargetPhase::Paused
            && t.reason == Some(EDIT_REVIEW)
            && (action == AutomationAction::CancelEdited || !t.in_flight())
    }) else {
        return Err(rejected(
            ErrorCode::InvalidState,
            "target is not waiting for edit review",
            "automation_draft_changed",
        ));
    };
    if action == AutomationAction::RecomposeEdited {
        t.rearm(now, &rt.rule.spec.trigger);
        t.arm_now();
    } else {
        t.reason = Some(EDIT_CANCELLED);
    }
    Ok(())
}

/// AI 작성 실패만 그 터미널에서 다시 시도한다. 다른 대상과 기존 초안은 건드리지 않는다.
fn retry_ai_target(
    rt: &mut RuleRt,
    live: &[Live],
    session_id: &SessionId,
    now: u64,
    out: &mut Outbox,
) -> Result<(), RpcError> {
    if rt.rule.status != AutomationStatus::Active || rt.rule.spec.writer.is_none() {
        return Err(rejected(
            ErrorCode::InvalidState,
            "only a running AI rule can retry",
            "automation_rule_not_running",
        ));
    }
    sync_targets(rt, live, now, out);
    let Some(target) = rt
        .targets
        .iter_mut()
        .find(|target| &target.session_id == session_id)
    else {
        return Err(rejected(
            ErrorCode::InvalidArgument,
            "terminal is not a target of this rule",
            "automation_target_missing",
        ));
    };
    let connection_failure = target.phase == AutomationTargetPhase::Paused
        && matches!(
            target.reason,
            Some(AI_AUTH | AI_REJECTED | AI_MAX_TOKENS | AI_QUOTA)
        );
    let transient_failure = !matches!(
        target.phase,
        AutomationTargetPhase::Paused | AutomationTargetPhase::Done
    ) && matches!(
        target.last_failure,
        Some(
            AI_ERROR
                | AI_EMPTY_REPLY
                | AI_RATE_LIMITED
                | AI_NOT_CONFIGURED
                | CLI_NOT_READING
                | "input-blocked"
                | "write-failed"
        )
    );
    if (!connection_failure && !transient_failure) || target.in_flight() || target.fire_now {
        return Err(rejected(
            ErrorCode::InvalidState,
            "target is no longer waiting to retry",
            "automation_target_not_retryable",
        ));
    }
    if connection_failure {
        // 보호 조건이 재시도를 막을 때 원래 오류와 상세를 복원한다.
        target.last_failure = target.reason;
        target.phase = AutomationTargetPhase::Watching;
        target.reason = None;
        target.next_fire_mono = None;
        target.held_notified = None;
    }
    target.arm_now();
    Ok(())
}

fn session_busy() -> RpcError {
    rejected(
        ErrorCode::InvalidState,
        "another rule is already writing to this terminal",
        "automation_session_busy",
    )
}

/// 지금 보내기와 미수신 대상 보내기가 예약할 수 있는 대상 — 끝나지도 멈추지도 않았고 쓰는 중도 아니다.
/// ID가 있는 요청은 이미 예약된 대상을 건너뛴다.
fn ready_for_fire(target: &TargetRt, request_id: Option<&RequestId>) -> bool {
    target.phase != AutomationTargetPhase::Done
        && target.phase != AutomationTargetPhase::Paused
        && !target.in_flight()
        // ID가 없는 구 클라이언트의 연속 누름은 기존처럼 한 예약으로 합친다.
        && (request_id.is_none() || !target.fire_now)
}

/// "지금 보내기": 보낼 수 있는 대상(끝나지도, 초안·AI 연결 문제로 멈추지도, 쓰는 중도
/// 아닌)마다 다음 틱에 한 번 보내도록 표시한다.
fn fire_now_targets(
    rt: &mut RuleRt,
    live: &[Live],
    now: u64,
    out: &mut Outbox,
    request_id: Option<&RequestId>,
    expected_session_ids: Option<&[SessionId]>,
) -> Result<(), RpcError> {
    if rt.rule.status != AutomationStatus::Active {
        return Err(rejected(
            ErrorCode::InvalidState,
            "only a running rule can send now — resume it first",
            "automation_rule_not_running",
        ));
    }
    sync_targets(rt, live, now, out);
    // 같은 잠금에서 이번 요청이 예약한 대상만 기록한다. 일부가 사라져도
    // 남은 대상의 성공을 전체 완료로 표시하지 않도록 원래 개수도 보낸다.
    let ready = |target: &TargetRt| ready_for_fire(target, request_id);
    let armed = rt.targets.iter().filter(|t| ready(t)).count();
    // 모든 터미널 규칙은 저장 버전이 같아도 대상이 달라질 수 있다. 하나라도
    // 다르면 같은 엔진 잠금 안에서 예약·영수증을 만들기 전에 전체를 거절한다.
    if let Some(ids) = expected_session_ids {
        let expected: HashSet<_> = ids.iter().collect();
        if ids.len() != armed
            || expected.len() != armed
            || rt
                .targets
                .iter()
                .any(|t| ready(t) && !expected.contains(&t.session_id))
        {
            return Err(rejected(
                ErrorCode::RevisionConflict,
                "automation target sessions changed",
                "automation_targets_changed",
            ));
        }
    }
    // 일부만 예약하지 않는다. 거절한 요청은 소유자가 끝난 뒤에도 실행되지 않는다.
    // 비보호 요청은 예약을 유지하고, 보호 요청만 쓰기 충돌을 명시적으로 거절한다.
    if rt.rule.spec.writer.is_some()
        && rt.rule.spec.protected == Some(true)
        && rt
            .targets
            .iter()
            .any(|t| ready(t) && out.writing_sessions.contains(&t.session_id))
    {
        return Err(session_busy());
    }
    for target in rt.targets.iter_mut().filter(|t| ready(t)) {
        target.arm_now();
        if let Some(id) = request_id {
            target.manual_fire = Some(AutomationFireReceipt {
                request_id: id.clone(),
                target_count: armed as u32,
                status: AutomationFireStatus::Pending,
            });
        }
    }
    if armed == 0 {
        return Err(rejected(
            ErrorCode::InvalidState,
            "none of this rule's terminals can take input now",
            "automation_no_ready_target",
        ));
    }
    Ok(())
}

/// "받지 않은 터미널만 보내기": 텍스트 규칙에서 아직 한 번도 받지 못한 터미널 하나만 다음 틱에 보내도록
/// 표시한다. 전체 실행과 달리 받은 터미널에 같은 글이 다시 가지 않는다 — 그래서 받은 대상(`fires`가 0이
/// 아니다)과 지금 받을 수 없는 대상은 거절하고, 거절할 때는 아무것도 예약하지 않는다. 요청 ID는 받지
/// 않는다: 텍스트 규칙에는 설정 버전이 없어서 지금 보내기처럼 버전 없이 보낸다.
fn fire_unreceived_target(
    rt: &mut RuleRt,
    live: &[Live],
    now: u64,
    out: &mut Outbox,
    session_id: &SessionId,
) -> Result<(), RpcError> {
    if rt.rule.status != AutomationStatus::Active {
        return Err(rejected(
            ErrorCode::InvalidState,
            "only a running rule can send now — resume it first",
            "automation_rule_not_running",
        ));
    }
    if rt.rule.spec.writer.is_some() {
        return Err(rejected(
            ErrorCode::InvalidState,
            "fire_unreceived is for text rules — AI rules retry one target instead",
            "automation_rule_not_text",
        ));
    }
    sync_targets(rt, live, now, out);
    let Some(index) = rt
        .targets
        .iter()
        .position(|target| &target.session_id == session_id)
    else {
        return Err(rejected(
            ErrorCode::InvalidArgument,
            "terminal is not a target of this rule",
            "automation_target_missing",
        ));
    };
    let target = &rt.targets[index];
    if target.fires > 0 {
        return Err(rejected(
            ErrorCode::InvalidState,
            "terminal already received this rule's input — run the whole rule to send it again",
            "automation_target_received",
        ));
    }
    if target.fire_now || !ready_for_fire(target, None) {
        return Err(rejected(
            ErrorCode::InvalidState,
            "terminal cannot take input now",
            "automation_target_not_ready",
        ));
    }
    rt.targets[index].arm_now();
    Ok(())
}

/// 초안 이후 새 맥락이 생긴, 선택한 AI 작성 대상 하나만 다음 틱에 다시 쓴다.
/// 기존 초안의 횟수와 다른 대상의 진행은 그대로 둔다.
fn regenerate_draft(
    rt: &mut RuleRt,
    live: &[Live],
    session_id: &SessionId,
    review_id: Option<&str>,
    now: u64,
    context: &HashMap<SessionId, u64>,
    out: &mut Outbox,
) -> Result<(), RpcError> {
    if rt.rule.status != AutomationStatus::Active {
        return Err(rejected(
            ErrorCode::InvalidState,
            "only a running rule can regenerate a draft",
            "automation_rule_not_running",
        ));
    }
    if rt.rule.spec.writer.is_none() {
        return Err(rejected(
            ErrorCode::InvalidArgument,
            "only an AI-written draft can be regenerated",
            "automation_not_ai_writer",
        ));
    }
    sync_targets(rt, live, now, out);
    let trigger = rt.rule.spec.trigger.clone();
    let Some(target) = rt
        .targets
        .iter_mut()
        .find(|target| &target.session_id == session_id)
    else {
        return Err(rejected(
            ErrorCode::InvalidArgument,
            "the selected terminal is not a target of this rule",
            "automation_target_missing",
        ));
    };
    if target.phase != AutomationTargetPhase::Paused
        || !matches!(target.reason, Some(CLI_DRAFT | AI_APPROVAL))
        || target.pending.as_ref().map(|pending| pending.id.as_str()) != review_id
        || target.in_flight()
    {
        return Err(rejected(
            ErrorCode::InvalidState,
            "the selected draft has already changed",
            "automation_draft_changed",
        ));
    }
    if !target.draft_stale(context) {
        return Err(rejected(
            ErrorCode::InvalidState,
            "the selected draft is still current",
            "automation_draft_current",
        ));
    }
    if let Some(audit) = target.pending.take().and_then(|pending| pending.job.audit) {
        out.event(
            &rt.rule,
            AutomationChange::Updated,
            Some(session_id),
            Some("regenerated"),
            None,
        );
        out.events.last_mut().expect("regeneration event").audit = Some(audit);
    }
    target.review = None;
    target.rearm(now, &trigger);
    target.arm_now();
    Ok(())
}

/// 실행 중인 규칙에서는 개별적으로 멈춘 대상만 재개한다.
fn resume(rt: &mut RuleRt, now: u64) {
    if rt.rule.status == AutomationStatus::Ended {
        rt.targets.clear();
        rt.parked.clear();
        rt.rule.ended_reason = None;
    } else {
        let resume_all = rt.rule.status == AutomationStatus::Paused;
        let trigger = &rt.rule.spec.trigger;
        // 맡아 둔(잠깐 조건을 벗어난) 터미널도 함께 — 돌아왔을 때 멈춘 채면 재개가 안 먹은 것이다.
        for target in rt.targets.iter_mut().chain(rt.parked.iter_mut()) {
            if !matches!(target.reason, Some(EDIT_REVIEW | "left-unsent"))
                && (resume_all || target.phase == AutomationTargetPhase::Paused)
            {
                target.rearm(now, trigger);
            }
        }
    }
    rt.rule.status = AutomationStatus::Active;
}

/// `automation.ai.clear`: 선택한 연결만 지우고 이전 설정으로 부른 호출의 답은 무효로 한다.
pub fn ai_clear(
    state: &Arc<DaemonState>,
    base_url: Option<&str>,
) -> Result<AutomationAiConfigResult, RpcError> {
    let _changes = versions::changes();
    let cleared = writer::clear(state, base_url)?;
    ai_connection_changed(state);
    Ok(cleared)
}

/// `automation.ai.set`: 연결을 저장하고, 연결 문제로 멈췄거나 AI를 부르지 못해 쉬던
/// 터미널을 다시 돌린다(고친 연결로 곧 다시 부른다).
pub fn ai_set(
    state: &Arc<DaemonState>,
    params: &AutomationAiSetParams,
) -> Result<AutomationAiConfigResult, RpcError> {
    let _changes = versions::changes();
    let saved = writer::set(state, params)?;
    ai_connection_changed(state);
    Ok(saved)
}

fn ai_connection_changed(state: &Arc<DaemonState>) {
    AI_CONFIG_GENERATION.fetch_add(1, Ordering::Relaxed);
    let now = state.now_ms();
    let mut out = Outbox::default();
    {
        let mut guard = engine();
        let Some(engine) = guard.as_mut() else {
            return;
        };
        reconnect_rules(&mut engine.rules, now, &mut out);
        engine.commit(&mut out);
    }
    out.flush(state);
}

/// AI가 쓰는 규칙의 터미널마다 [`TargetRt::reconnect_ai`] — 다시 돌린 터미널은 기록에 남긴다.
fn reconnect_rules(rules: &mut [RuleRt], now: u64, out: &mut Outbox) {
    for rt in rules {
        if rt.rule.spec.writer.is_none() || rt.rule.status == AutomationStatus::Ended {
            continue;
        }
        let trigger = rt.rule.spec.trigger.clone();
        let RuleRt {
            rule,
            targets,
            parked,
        } = rt;
        for t in targets.iter_mut().chain(parked.iter_mut()) {
            if t.reconnect_ai(now, &trigger) {
                out.event(
                    rule,
                    AutomationChange::Updated,
                    Some(&t.session_id),
                    Some(AI_RECONNECTED),
                    None,
                );
            }
        }
    }
}

/// `automation.delete`.
pub fn delete(state: &Arc<DaemonState>, rule_id: &AutomationId) -> Result<bool, RpcError> {
    ensure_loaded(state)?;
    let _changes = versions::changes();
    let deleted_row = {
        let _writer = PERSIST_WRITER.lock().unwrap_or_else(|p| p.into_inner());
        let deleted = state
            .storage
            .delete_automation_rule(rule_id)
            .map_err(unavailable)?;
        if let Err(error) = clear_pause_marker(state, rule_id) {
            tracing::warn!(kind = ?error.kind(), "automation pause marker cleanup failed");
        }
        deleted
    };
    let mut out = Outbox::default();
    let removed = {
        let mut guard = engine();
        let engine = guard.get_or_insert_with(Engine::default);
        let removed = engine.remove_rule(rule_id);
        if let Some(rt) = &removed {
            out.event(&rt.rule, AutomationChange::Deleted, None, None, None);
        }
        engine.commit(&mut out);
        removed.is_some()
    };
    out.flush(state);
    Ok(deleted_row || removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    mod fire_not_run;
    mod text_fire_generation;

    #[test]
    fn fire_request_id_binds_one_rule_and_revision() {
        let rule = AutomationId::generate();
        let other = AutomationId::generate();
        let id = RequestId::generate();
        let versions = HashMap::from([(rule.clone(), "v1".to_string())]);
        let mut requests = HashMap::from([(id.clone(), (rule.clone(), "v1".to_string()))]);
        assert!(is_fire_replay(&mut requests, &versions, &id, &rule, "v1").unwrap());
        assert!(!is_fire_replay(
            &mut requests,
            &versions,
            &RequestId::generate(),
            &rule,
            "v1"
        )
        .unwrap());
        for (target, revision) in [(&other, "v1"), (&rule, "v2")] {
            let error =
                is_fire_replay(&mut requests, &versions, &id, target, revision).unwrap_err();
            assert_eq!(error.code, ErrorCode::RequestConflict);
            assert!(!error.retryable);
        }
    }

    #[test]
    fn deleting_a_rule_releases_only_its_draft_ownership() {
        let deleted_session = SessionId::generate();
        let other_session = SessionId::generate();
        let deleted = ai_rule(&deleted_session);
        let other = ai_rule(&other_session);
        let deleted_id = deleted.rule.rule_id.clone();
        let other_id = other.rule.rule_id.clone();
        let mut engine = Engine {
            rules: vec![deleted, other],
            ..Default::default()
        };
        engine
            .drafted
            .insert(deleted_session, (deleted_id.clone(), 1));
        engine
            .drafted
            .insert(other_session.clone(), (other_id.clone(), 2));

        assert!(engine.remove_rule(&deleted_id).is_some());
        assert_eq!(engine.drafted.len(), 1);
        assert_eq!(engine.drafted[&other_session].0, other_id);
        assert!(!engine.rules.iter().any(|rt| rt.rule.rule_id == deleted_id));
    }

    #[test]
    fn pausing_releases_cached_draft_ownership_without_touching_other_rules() {
        let paused_session = SessionId::generate();
        let other_session = SessionId::generate();
        let paused = ai_rule(&paused_session);
        let other = ai_rule(&other_session);
        let paused_id = paused.rule.rule_id.clone();
        let other_id = other.rule.rule_id.clone();
        let mut engine = Engine {
            rules: vec![paused, other],
            ..Default::default()
        };
        engine
            .drafted
            .insert(paused_session, (paused_id.clone(), 1));
        engine
            .drafted
            .insert(other_session.clone(), (other_id.clone(), 2));

        engine.rules[0].pause().unwrap();
        release_draft_owner(&mut engine.drafted, &paused_id);
        assert_eq!(engine.rules[0].rule.status, AutomationStatus::Paused);
        assert_eq!(engine.rules[1].rule.status, AutomationStatus::Active);
        assert_eq!(engine.drafted.len(), 1);
        assert_eq!(engine.drafted[&other_session].0, other_id);
    }

    #[test]
    fn edit_invalidates_cached_draft_only_when_rule_behavior_or_targets_change() {
        let session = SessionId::generate();
        let rt = ai_rule(&session);
        let original = rt.rule.spec.clone();
        let mut renamed = original.clone();
        renamed.name = "renamed".into();
        assert!(!edit_invalidates_cached_draft(&original, &renamed));

        let mut goal = original.clone();
        goal.writer.as_mut().unwrap().goal = "new goal".into();
        assert!(edit_invalidates_cached_draft(&original, &goal));
        let mut condition = original.clone();
        condition.trigger = AutomationTrigger::Output {
            phrase: "NEW CONDITION".into(),
        };
        assert!(edit_invalidates_cached_draft(&original, &condition));
        let mut targets = original.clone();
        targets.target = AutomationTarget::Sessions {
            session_ids: vec![session, SessionId::generate()],
        };
        assert!(edit_invalidates_cached_draft(&original, &targets));
    }

    #[test]
    fn execution_revision_increases_across_restarts_and_rejects_old_decisions() {
        let rt = ai_rule(&SessionId::generate());
        let id = rt.rule.rule_id.clone();
        let mut engine = Engine {
            execution_epoch: 12,
            ..Default::default()
        };
        engine.rule_revisions.insert(id.clone(), "0".into());
        let read = |engine: &Engine| {
            engine
                .execution_revision(&id)
                .unwrap()
                .parse::<u128>()
                .unwrap()
        };
        let initial = read(&engine);
        let mut out = Outbox::default();
        out.event(
            &rt.rule,
            AutomationChange::Updated,
            None,
            Some("approved"),
            None,
        );
        engine.record(&out.events);
        let approved = read(&engine);
        assert!(approved > initial);
        let mut fired = Outbox::default();
        fired.event(&rt.rule, AutomationChange::Fired, None, None, None);
        engine.record(&fired.events);
        let submitted = read(&engine);
        assert!(submitted > approved);
        let mut restored = Engine {
            execution_epoch: 13,
            ..Default::default()
        };
        restored
            .rule_revisions
            .insert(id.clone(), "restored".into());
        assert!(read(&restored) > submitted);
        assert!(restored
            .check_execution_revision(&id, &submitted.to_string())
            .is_err());
    }

    #[test]
    fn execution_revision_rejects_replayed_resume_even_after_another_pause() {
        let id = SessionId::generate();
        let mut rt = ai_rule(&id);
        let rule_id = rt.rule.rule_id.clone();
        let mut engine = Engine::default();
        engine.rule_revisions.insert(rule_id.clone(), "0".into());
        let mut transition = |paused: bool, engine: &mut Engine| {
            if paused {
                rt.pause().unwrap();
            } else {
                resume(&mut rt, 1_000);
            }
            let mut out = Outbox::default();
            out.event(&rt.rule, AutomationChange::Updated, None, None, None);
            engine.record(&out.events);
            engine.versioned(rt.rule.clone())
        };
        let first = transition(true, &mut engine);
        let old = first.execution_revision.unwrap();
        engine.check_execution_revision(&rule_id, &old).unwrap();
        let running = transition(false, &mut engine);
        assert_eq!(running.rule.status, AutomationStatus::Active);
        assert_ne!(running.execution_revision.as_ref(), Some(&old));
        let paused = transition(true, &mut engine);
        assert_eq!(paused.rule.status, AutomationStatus::Paused);
        assert_eq!(paused.rule_revision, first.rule_revision);
        let error = engine.check_execution_revision(&rule_id, &old).unwrap_err();
        assert_eq!(error.code, ErrorCode::RevisionConflict);
        assert_eq!(
            error.details.unwrap()["reason_code"],
            "automation_execution_changed"
        );
        assert!(!error.retryable);
        engine
            .check_execution_revision(&rule_id, paused.execution_revision.as_deref().unwrap())
            .unwrap();
    }

    #[test]
    fn fire_revision_does_not_fall_back_to_the_current_edit() {
        assert!(check_fire_revision(None, None).is_ok());
        assert!(check_fire_revision(Some("0"), None).is_ok());
        assert!(check_fire_revision(Some("new"), Some("new")).is_ok());
        for stale in [None, Some("0"), Some("old")] {
            let error = check_fire_revision(Some("new"), stale).unwrap_err();
            assert_eq!(error.code, ErrorCode::RevisionConflict);
            assert!(!error.retryable);
            assert_eq!(
                error.details.unwrap()["reason_code"],
                "automation_rule_changed"
            );
        }
    }

    #[test]
    fn a_full_list_drops_optional_counters_before_reviews_and_keeps_exhaustion_last() {
        let engine = Engine::default();
        let snapshot = |remaining| {
            let mut rule = engine.versioned(ai_rule(&SessionId::generate()).rule);
            rule.call_budget = Some(term_contracts::automation::AutomationCallBudget {
                remaining,
                limit: 64,
            });
            rule
        };
        let mut rules = [snapshot(5), snapshot(0)];
        let size = json_len(&rules);
        assert_eq!(fit_call_budgets(&mut rules, size), size);
        let smaller = fit_call_budgets(&mut rules, size - 1);
        assert_eq!(smaller, json_len(&rules));
        assert!(rules[0].call_budget.is_none());
        assert_eq!(rules[1].call_budget.unwrap().remaining, 0);
        let minimal = fit_call_budgets(&mut rules, smaller - 1);
        assert_eq!(minimal, json_len(&rules));
        assert!(rules.iter().all(|r| r.call_budget.is_none()));
    }

    #[test]
    fn list_history_fits_one_frame_newest_first() {
        // 보관 상한까지, 입력 글이 가장 긴 기록 — 그대로 실으면 프레임의 수십 배다.
        let history: VecDeque<_> = (0..limits::HISTORY_RETAINED as u64)
            .map(|at_ms| AutomationChangedPayload {
                config_version: None,
                event_id: Some(at_ms.to_string()),
                audit: None,
                rule_id: AutomationId::generate(),
                change: AutomationChange::Fired,
                session_id: None,
                reason_code: None,
                name: None,
                text: Some("x".repeat(limits::EVENT_TEXT_MAX)),
                detail: None,
                at_ms,
            })
            .collect();
        let kept = history_that_fits(&history, LIST_FRAME_BUDGET);
        assert!(!kept.is_empty() && kept.len() < history.len());
        assert_eq!(kept[0].at_ms, 0, "the newest entry comes first");
        let result = AutomationListResult {
            rules: Vec::new(),
            history: kept,
            history_revision: None,
            history_total: None,
        };
        let response = term_contracts::rpc::RpcResponse::ok(
            "x".repeat(128),
            serde_json::to_value(result).unwrap(),
        );
        term_contracts::rpc::encode_frame(&serde_json::to_value(response).unwrap())
            .expect("the list answer fits one frame");
        assert!(history_that_fits(&history, 0).is_empty());
    }

    #[test]
    fn an_injection_waits_for_the_first_output_before_typing() {
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                *watches() = None;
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
        let _reset = Reset;
        let id = SessionId::generate();

        assert_eq!(claim_injection(&state, &id, true), Err("initializing"));
        watches()
            .get_or_insert_with(HashMap::new)
            .insert(id.clone(), SessionWatch::new(WorkloadId::generate()));
        assert_eq!(claim_injection(&state, &id, true), Err("initializing"));
        watches()
            .get_or_insert_with(HashMap::new)
            .get_mut(&id)
            .unwrap()
            .on_output(state.now_ms(), b"prompt $ ");
        let attempt = claim_injection(&state, &id, true).unwrap();

        // 쓰는 동안은 쿨다운이 지나도 다른 쓰기가 차례를 잡지 못하고, 끝나면 바로 풀린다.
        let cooled = || {
            watches()
                .as_mut()
                .unwrap()
                .get_mut(&id)
                .unwrap()
                .last_injected_ms = None
        };
        let writing = inject::Writing::begin(&id, attempt);
        // 차례를 잡지 않은 시도는 표시를 남기지도, 지우지도 않는다.
        drop(inject::Writing::begin(&id, attempt + 1));
        cooled();
        assert_eq!(claim_injection(&state, &id, true), Err("cooldown"));
        assert_eq!(
            claim_delegated_injection(&state, &id, true),
            Err("cooldown")
        );
        drop(writing);
        assert!(claim_injection(&state, &id, true).is_ok());
        cooled();
        assert!(claim_delegated_injection(&state, &id, true).is_ok());
    }

    #[test]
    fn the_claim_does_not_override_a_later_hook_or_waiting_agent() {
        let mut watch = SessionWatch::new(WorkloadId::generate());
        let blocked = |watch: &mut SessionWatch| decide::guard(&prompt_guards(watch), 10_100);
        watch.on_injected(10_000, true);
        watch.on_output(10_001, b"next");
        assert_eq!(blocked(&mut watch), None);
        watch.on_approval_request(10_002);
        assert_eq!(blocked(&mut watch), Some("approval-pending"));
        watch.on_agent_stop(10_003);
        watch.on_agent_status(10_004, Some("waiting"));
        assert_eq!(blocked(&mut watch), Some("agent-waiting"));
        watch.on_agent_status(10_005, Some("idle"));
        assert_eq!(blocked(&mut watch), None);
    }

    #[test]
    fn a_busy_agent_blocks_an_automation_rule_but_not_a_shell_command() {
        let mut watch = SessionWatch::new(WorkloadId::generate());
        watch.on_output(10_000, b"prompt $ ");
        watch.on_agent(10_001, Some((7, "claude")), Some("busy"));
        // 자동 입력 규칙: 에이전트가 작업 중이면 차례를 잡지 않고, 쓰는 사이에도 막는다.
        assert_eq!(
            decide::guard(&rule_guards(&mut watch), 10_100),
            Some("agent-busy")
        );
        // 셸 명령(예약·팔레트)은 앞 그룹이 셸인지로 이미 가린다 — 여기서는 바뀌지 않는다.
        assert_eq!(decide::guard(&prompt_guards(&mut watch), 10_100), None);
        watch.on_agent_status(10_200, Some("idle"));
        assert_eq!(decide::guard(&rule_guards(&mut watch), 10_300), None);
    }

    #[test]
    fn a_user_cancel_invalidates_an_ai_reply_already_being_composed() {
        for key in [b"\x1b", b"\x03"] {
            let id = SessionId::generate();
            let mut watch = SessionWatch::new(WorkloadId::generate());
            watch.on_agent_stop(10_000);
            watch.on_client_input(20_000, key);
            watches()
                .get_or_insert_with(HashMap::new)
                .insert(id.clone(), watch);
            let earlier_request_is_stale = session_moved_since(&id, 15_000);
            let same_tick_request_is_stale = session_moved_since(&id, 20_000);
            let later_request_is_stale = session_moved_since(&id, 25_000);
            forget_session(&id);

            assert!(
                earlier_request_is_stale,
                "cancel must discard the pending AI reply"
            );
            assert!(
                same_tick_request_is_stale,
                "cancel can arrive in the same ms"
            );
            assert!(!later_request_is_stale, "cancel predates this request");
        }
    }

    #[test]
    fn typing_during_ai_composition_invalidates_only_that_terminal_reply() {
        let id = SessionId::generate();
        let other = SessionId::generate();
        {
            let mut guard = watches();
            let map = guard.get_or_insert_with(HashMap::new);
            map.insert(id.clone(), SessionWatch::new(WorkloadId::generate()));
            map.insert(other.clone(), SessionWatch::new(WorkloadId::generate()));
        }
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (reply_tx, reply_rx) = std::sync::mpsc::channel();
        let pending_id = id.clone();
        let pending = std::thread::spawn(move || {
            ready_tx.send(()).unwrap();
            reply_rx.recv().unwrap();
            session_moved_since(&pending_id, 20_000)
        });
        ready_rx.recv().unwrap();
        assert!(!session_moved_since(&id, 20_000));
        watches()
            .as_mut()
            .unwrap()
            .get_mut(&id)
            .unwrap()
            .on_client_input(20_000, b"draft");
        let other_moved = session_moved_since(&other, 20_000);
        let later_request_moved = session_moved_since(&id, 20_001);
        reply_tx.send(()).unwrap();
        let pending_moved = pending.join().unwrap();
        forget_session(&id);
        forget_session(&other);

        assert!(
            pending_moved,
            "typing in the same millisecond must discard the pending reply"
        );
        assert!(!other_moved, "another terminal's reply must remain valid");
        assert!(
            !later_request_moved,
            "earlier typing must not invalidate every later request"
        );
    }

    #[test]
    fn session_close_invalidates_its_pending_ai_reply() {
        let id = SessionId::generate();
        watches()
            .get_or_insert_with(HashMap::new)
            .insert(id.clone(), SessionWatch::new(WorkloadId::generate()));
        assert!(!session_moved_since(&id, 1_000));
        forget_session(&id);
        assert!(session_moved_since(&id, 1_000));
    }

    #[test]
    fn session_close_discards_even_an_already_composed_draft() {
        let id = SessionId::generate();
        let other = SessionId::generate();
        let mut rt = ai_rule(&id);
        let live = [terminal(&id, Some("codex"))];
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).expect("AI job");
        let mut other_rt = ai_rule(&other);
        let other_live = [terminal(&other, Some("codex"))];
        assert!(ai_step(&mut other_rt, &other_live, 0).is_none());
        let other_job = ai_step(&mut other_rt, &other_live, 60_000).expect("other AI job");
        let mut engine = Engine {
            rules: vec![rt, other_rt],
            ..Engine::default()
        };
        engine.rules[0].targets[0].manual_fire = Some(AutomationFireReceipt {
            request_id: RequestId::generate(),
            target_count: 1,
            status: AutomationFireStatus::Pending,
        });
        let mut pending = Outbox {
            fires: vec![job, other_job],
            ..Outbox::default()
        };
        engine.commit(&mut pending);
        let job = &pending.fires[0];
        let other_job = &pending.fires[1];
        assert!(engine.wants_fire(job, 60_001, 0));
        engine.cancel_session(&id);
        engine.cancel_session(&id);
        assert!(!engine.latest_ai.contains_key(&id));
        assert!(engine.latest_ai.contains_key(&other));
        assert!(!engine.wants_fire(job, 60_001, 0));
        assert!(engine.wants_fire(other_job, 60_001, 0));

        let RuleRt { rule, targets, .. } = &mut engine.rules[0];
        let mut out = Outbox::default();
        apply_outcome(
            rule,
            &mut targets[0],
            job,
            FireOutcome {
                written: Some("obsolete instruction".into()),
                ..FireOutcome::of(Err(CLI_DRAFT))
            },
            60_001,
            &mut out,
        );
        assert_eq!(out.events.len(), 1);
        let stopped = &out.events[0];
        assert_eq!(stopped.session_id.as_ref(), Some(&id));
        assert_eq!(stopped.reason_code.as_deref(), Some(AI_SESSION_ENDED));
        assert!(stopped.text.is_none() && stopped.detail.is_none());
        assert_eq!(targets[0].phase, AutomationTargetPhase::Done);
        assert_eq!(
            targets[0].manual_fire.as_ref().unwrap().status,
            AutomationFireStatus::Failed
        );
        assert_eq!(targets[0].fires, 0);
        assert!(!targets[0].in_flight());
    }

    #[test]
    fn ai_writer_rejects_a_replaced_cli_even_without_an_agent_filter() {
        let id = SessionId::generate();
        let mut rt = ai_rule(&id);
        let live = [terminal(&id, Some("codex"))];
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).expect("AI job");
        let ai = job.writer.as_ref().unwrap();
        assert_eq!(job.agent_pid, Some(4_242));
        assert!(writer_agent_matches(ai, Some(4_242)));
        assert!(!writer_agent_matches(ai, Some(4_243)));
        assert!(!writer_agent_matches(ai, None));

        let mut shell_rule = ai_rule(&id);
        let shell = [terminal(&id, None)];
        assert!(ai_step(&mut shell_rule, &shell, 0).is_none());
        let shell_job = ai_step(&mut shell_rule, &shell, 60_000).expect("shell AI job");
        assert!(writer_agent_matches(
            shell_job.writer.as_ref().unwrap(),
            None
        ));
        assert!(!writer_agent_matches(
            shell_job.writer.as_ref().unwrap(),
            Some(4_243)
        ));
    }

    #[test]
    fn agent_filter_semantics() {
        assert!(agent_matches(&None, None));
        assert!(agent_matches(&None, Some("claude")));
        assert!(!agent_matches(&Some(vec![]), None));
        assert!(agent_matches(&Some(vec![]), Some("kimi")));
        let only = Some(vec!["claude".to_string(), "codex".to_string()]);
        assert!(agent_matches(&only, Some("codex")));
        assert!(!agent_matches(&only, Some("opencode")));
        assert!(!agent_matches(&only, None));
    }

    fn rule(target: AutomationTarget) -> RuleRt {
        RuleRt {
            rule: AutomationRule {
                rule_id: AutomationId::generate(),
                spec: AutomationSpec {
                    name: String::new(),
                    priority: None,
                    target,
                    agents: None,
                    trigger: AutomationTrigger::Idle { quiet_ms: 10_000 },
                    text: "continue".into(),
                    steps: None,
                    writer: None,
                    submit: true,
                    stop_phrase: Some("ALL DONE".into()),
                    max_fires: Some(2),
                    stall_limit: None,
                    end_at_ms: None,
                    protected: None,
                    full_access: None,
                    pause_on_user_input: true,
                    resume_after_input_ms: None,
                },
                status: AutomationStatus::Active,
                created_at_ms: 0,
                updated_at_ms: 0,
                ended_reason: None,
                targets: Vec::new(),
            },
            targets: Vec::new(),
            parked: Vec::new(),
        }
    }

    /// 쓰기 스레드 대신: 이번에 정한 보냄이 모두 닿았다고 한다(`out.fires`는 남긴다).
    fn deliver(rt: &mut RuleRt, out: &mut Outbox) {
        let jobs = std::mem::take(&mut out.fires);
        {
            let RuleRt { rule, targets, .. } = rt;
            for job in &jobs {
                if let Some(t) = targets.iter_mut().find(|t| t.generation == job.generation) {
                    apply_fire_result(rule, t, job, Ok(()), None, out);
                }
            }
        }
        out.fires = jobs;
    }

    fn terminal(session_id: &SessionId, agent: Option<&str>) -> Live {
        Live {
            session_id: session_id.clone(),
            workload_id: WorkloadId::generate(),
            mode: LaunchMode::Shell,
            agent: agent.map(str::to_string),
            agent_pid: agent.map(|_| 4_242),
            agent_status: None,
            conversation_known: agent.is_some(),
            limit_reset: None,
            suspended: false,
        }
    }

    /// 보냄은 규칙이 AI CLI를 요구할 때만(`agents`가 있거나 넘겨받은 CLI) 정할 때 본 CLI를 적는다 —
    /// "가리지 않음"은 적지 않아 CLI가 끝나도 막지 않는다(어느 규칙이든 치지 않고 초안으로 알린다).
    #[test]
    fn a_send_records_the_cli_only_when_the_rule_requires_one() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("claude"))];
        let facts = HashMap::from([(id.clone(), WatchFacts::default())]);
        let fired = |agents: Option<Vec<String>>, handoff: Option<&str>| {
            let mut rt = rule(AutomationTarget::Sessions {
                session_ids: vec![id.clone()],
            });
            rt.rule.spec.agents = agents;
            let mut out = Outbox::default();
            step_rule(&mut rt, &live, &facts, 1_000, &mut out);
            rt.targets[0].handoff_agent = handoff.map(str::to_string);
            step_rule(&mut rt, &live, &facts, 12_000, &mut out);
            assert_eq!(out.fires.len(), 1);
            out.fires[0].agent_pid
        };
        assert_eq!(fired(Some(Vec::new()), None), Some(4_242));
        assert_eq!(fired(Some(vec!["claude".into()]), None), Some(4_242));
        assert_eq!(fired(None, Some("claude")), Some(4_242));
        assert_eq!(fired(None, None), None);
    }

    /// AI CLI에 보낼 글은 초안으로 알린다: 보낸 것처럼 세고(단계·횟수) 그 터미널에서 멈춘다. 사람이 거기서
    /// 보낼 때까지 다시 알리지 않고, 보내면 다음 차례(새로 끝난 응답)를 기다린다.
    #[test]
    fn a_cli_draft_pauses_until_the_person_submits_in_that_terminal() {
        let id = SessionId::generate();
        let mut live = vec![terminal(&id, Some("claude"))];
        live[0].agent_status = Some("idle".into());
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.agents = Some(Vec::new());
        rt.rule.spec.trigger = AutomationTrigger::AgentDone;
        rt.rule.spec.max_fires = None;
        let turn = |ended: u64, submit: Option<u64>| {
            HashMap::from([(
                id.clone(),
                WatchFacts {
                    turn_signal_seen: true,
                    turn_started_ms: Some(ended - 500),
                    turn_ended_ms: Some(ended),
                    last_user_submit_ms: submit,
                    last_user_input_ms: submit,
                    ..WatchFacts::default()
                },
            )])
        };
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &turn(1_000, None), 500, &mut out);
        step_rule(&mut rt, &live, &turn(1_000, None), 3_000, &mut out);
        let job = out.fires.pop().expect("끝난 차례에 답한다");
        let out = complete(&mut rt, &job, Err(CLI_DRAFT));
        let t = &rt.targets[0];
        assert_eq!(t.phase, AutomationTargetPhase::Paused);
        assert_eq!((t.reason, t.fires), (Some(CLI_DRAFT), 1));
        assert_eq!(out.events.len(), 1, "{:?}", out.events);
        let draft = &out.events[0];
        assert_eq!(draft.change, AutomationChange::Paused);
        assert_eq!(draft.reason_code.as_deref(), Some(CLI_DRAFT));
        assert_eq!(draft.text.as_deref(), Some("continue"), "보낼 글이 실린다");

        // 사람이 보내기 전에는(새 차례가 끝나도) 다시 알리지 않는다.
        let mut later = Outbox::default();
        for now in (3_500..120_000).step_by(500) {
            step_rule(&mut rt, &live, &turn(60_000, None), now, &mut later);
        }
        assert!(later.fires.is_empty() && later.events.is_empty());
        // 사람이 그 터미널에서 보냈다 — 응답이 끝나면 다음 초안을 정한다.
        let sent = turn(60_000, Some(120_000));
        step_rule(&mut rt, &live, &sent, 120_500, &mut later);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        assert!(later.fires.is_empty(), "보낸 뒤 끝난 차례가 아직 없다");
        let answered = turn(125_000, Some(120_000));
        for now in (121_000..130_000).step_by(500) {
            step_rule(&mut rt, &live, &answered, now, &mut later);
        }
        assert_eq!(later.fires.len(), 1, "{:?}", later.events);
    }

    /// 한 터미널에 다른 규칙의 초안이 남아 있으면(사람이 거기서 아직 보내지 않았으면) 같은 차례는 물론 새 차례가
    /// 끝나도 또 알리지 않고 기다린다(`draft-pending`). 사람이 거기서 보내면 다음 끝난 차례에 알린다. 초안을 낸
    /// 규칙 자신은 이것으로 막지 않는다(그 규칙은 제 초안으로 멈춘다).
    #[test]
    fn regeneration_arms_only_the_requested_stale_ai_draft() {
        let stale = SessionId::generate();
        let current = SessionId::generate();
        let live = vec![
            terminal(&stale, Some("claude")),
            terminal(&current, Some("claude")),
        ];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![stale.clone(), current.clone()],
        });
        rt.rule.spec.writer = Some(term_contracts::automation::AutomationWriter {
            suggest_commits: None,
            delegate_commits: None,
            policy: None,
            goal: "finish safely".into(),
            continuous: None,
        });
        rt.targets = [&stale, &current]
            .into_iter()
            .map(|id| {
                let mut target = TargetRt::attached(id.clone(), 0, &rt.rule.spec.trigger);
                target.phase = AutomationTargetPhase::Paused;
                target.reason = Some(CLI_DRAFT);
                target.paused_at = 1_000;
                target
            })
            .collect();
        let context = HashMap::from([(stale.clone(), 2_000), (current.clone(), 500)]);
        assert_eq!(
            snapshot_with_context(&rt, 3_000, 20_000, &context).targets[0].draft_stale,
            Some(true)
        );
        assert_eq!(
            snapshot_with_context(&rt, 3_000, 20_000, &context).targets[1].draft_stale,
            None
        );

        let mut out = Outbox::default();
        regenerate_draft(&mut rt, &live, &stale, None, 3_000, &context, &mut out).unwrap();
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        assert!(rt.targets[0].fire_now);
        assert_eq!(rt.targets[1].phase, AutomationTargetPhase::Paused);
        assert!(!rt.targets[1].fire_now);
        assert!(
            regenerate_draft(&mut rt, &live, &current, None, 3_000, &context, &mut out).is_err()
        );
    }

    #[test]
    fn retry_ai_target_arms_only_failed_target_and_delegates_input() {
        let ready = SessionId::generate();
        let failed = SessionId::generate();
        let live = vec![
            terminal(&ready, Some("claude")),
            terminal(&failed, Some("claude")),
        ];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![ready.clone(), failed.clone()],
        });
        rt.rule.spec.writer = Some(term_contracts::automation::AutomationWriter {
            suggest_commits: None,
            delegate_commits: None,
            policy: None,
            goal: "finish safely".into(),
            continuous: None,
        });
        rt.rule.spec.max_fires = None;
        rt.targets = [&ready, &failed]
            .into_iter()
            .map(|id| TargetRt::attached(id.clone(), 0, &rt.rule.spec.trigger))
            .collect();
        rt.targets[0].phase = AutomationTargetPhase::Paused;
        rt.targets[0].reason = Some(CLI_DRAFT);
        rt.targets[0].fires = 1;
        rt.targets[1].last_failure = Some(AI_ERROR);
        rt.targets[1].reason = Some(AI_ERROR);
        let mut out = Outbox::default();

        assert!(retry_ai_target(&mut rt, &live, &ready, 10_000, &mut out).is_err());
        retry_ai_target(&mut rt, &live, &failed, 10_000, &mut out).unwrap();
        assert!(!rt.targets[0].fire_now);
        assert_eq!(rt.targets[0].fires, 1);
        assert!(rt.targets[1].fire_now);
        assert!(retry_ai_target(&mut rt, &live, &failed, 10_000, &mut out).is_err());

        let facts = HashMap::from([(
            failed.clone(),
            WatchFacts {
                last_user_input_ms: Some(10_000),
                ..WatchFacts::default()
            },
        )]);
        step_rule(&mut rt, &live, &facts, 10_100, &mut out);
        assert_eq!(out.fires.len(), 1, "retry delegates the input");
        assert_eq!(rt.targets[0].reason, Some(CLI_DRAFT));
    }

    #[test]
    fn retry_ai_target_can_retry_one_connection_failure_without_resetting_progress() {
        let failed = SessionId::generate();
        let live = vec![terminal(&failed, Some("claude"))];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![failed.clone()],
        });
        rt.rule.spec.writer = Some(term_contracts::automation::AutomationWriter {
            suggest_commits: None,
            delegate_commits: None,
            policy: None,
            goal: "finish safely".into(),
            continuous: None,
        });
        let mut target = TargetRt::attached(failed.clone(), 0, &rt.rule.spec.trigger);
        target.phase = AutomationTargetPhase::Paused;
        target.reason = Some(AI_AUTH);
        target.fires = 3;
        rt.targets.push(target);
        let mut out = Outbox::default();
        retry_ai_target(&mut rt, &live, &failed, 10_000, &mut out).unwrap();
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        assert_eq!(rt.targets[0].fires, 3);
        assert!(rt.targets[0].fire_now);
        assert!(retry_ai_target(&mut rt, &live, &failed, 10_000, &mut out).is_err());
    }

    #[test]
    fn blocked_connection_retry_preserves_failure_and_other_terminal_draft() {
        for reason in [AI_AUTH, AI_REJECTED, AI_MAX_TOKENS, AI_QUOTA] {
            let ready = SessionId::generate();
            let failed = SessionId::generate();
            let live = vec![
                terminal(&ready, Some("claude")),
                terminal(&failed, Some("claude")),
            ];
            let mut rt = ai_rule(&ready);
            rt.rule.spec.target = AutomationTarget::Sessions {
                session_ids: vec![ready.clone(), failed.clone()],
            };
            rt.rule.spec.trigger = AutomationTrigger::Every {
                interval_ms: 3_600_000,
            };
            rt.rule.spec.max_fires = None;
            rt.targets = [&ready, &failed]
                .into_iter()
                .map(|id| TargetRt::attached(id.clone(), 0, &rt.rule.spec.trigger))
                .collect();
            rt.targets[0].phase = AutomationTargetPhase::Paused;
            rt.targets[0].reason = Some(CLI_DRAFT);
            rt.targets[0].fires = 1;
            rt.targets[1].phase = AutomationTargetPhase::Paused;
            rt.targets[1].reason = Some(reason);
            rt.targets[1].detail = Some("connection failure details".into());
            let mut out = Outbox::default();
            let facts = HashMap::from([(
                failed.clone(),
                WatchFacts {
                    last_user_input_ms: Some(10_000),
                    ..WatchFacts::default()
                },
            )]);

            retry_ai_target(&mut rt, &live, &failed, 10_000, &mut out).unwrap();
            step_rule(&mut rt, &live, &facts, 10_100, &mut out);
            assert_eq!(out.fires.len(), 1, "retry delegates the input: {reason}");
            assert_eq!(rt.targets[1].phase, AutomationTargetPhase::Watching);
            assert!(!rt.targets[1].fire_now);
            assert_eq!(rt.targets[0].reason, Some(CLI_DRAFT));
            assert_eq!(rt.targets[0].fires, 1);

            step_rule(&mut rt, &live, &facts, 16_000, &mut out);
            assert_eq!(out.fires.len(), 1, "an in-flight retry must not repeat");
            assert!(retry_ai_target(&mut rt, &live, &failed, 16_000, &mut out).is_err());
            assert_eq!(out.fires.len(), 1);
            assert_eq!(out.fires[0].session_id, failed);
            assert_eq!(rt.targets[0].reason, Some(CLI_DRAFT));
            assert_eq!(rt.targets[0].fires, 1);
        }
    }

    #[test]
    fn retry_ai_target_accepts_unwritten_failures_but_not_left_unsent() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("claude"))];
        for reason in [
            CLI_NOT_READING,
            "input-blocked",
            "write-failed",
            "left-unsent",
        ] {
            let mut rt = rule(AutomationTarget::Sessions {
                session_ids: vec![id.clone()],
            });
            rt.rule.spec.writer = Some(term_contracts::automation::AutomationWriter {
                suggest_commits: None,
                delegate_commits: None,
                policy: None,
                goal: "review".into(),
                continuous: None,
            });
            let mut target = TargetRt::attached(id.clone(), 0, &rt.rule.spec.trigger);
            target.last_failure = Some(reason);
            rt.targets.push(target);
            let result = retry_ai_target(&mut rt, &live, &id, 10_000, &mut Outbox::default());
            assert_eq!(result.is_ok(), reason != "left-unsent", "{reason}");
        }
    }

    #[test]
    fn retry_ai_target_keeps_failure_visible_before_the_next_scheduled_turn() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("claude"))];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.writer = Some(term_contracts::automation::AutomationWriter {
            suggest_commits: None,
            delegate_commits: None,
            policy: None,
            goal: "review".into(),
            continuous: None,
        });
        rt.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 3_600_000,
        };
        let mut target = TargetRt::attached(id, 0, &rt.rule.spec.trigger);
        target.last_failure = Some(AI_ERROR);
        target.clock.fail_streak = 1;
        target.clock.last_failed = Some(1_000);
        rt.targets.push(target);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 2_000, &mut out);
        assert_eq!(rt.targets[0].reason, Some(AI_ERROR));
        assert!(out.fires.is_empty());
    }

    #[test]
    fn a_legacy_draft_does_not_hold_a_delegated_rule() {
        let id = SessionId::generate();
        let mut live = vec![terminal(&id, Some("claude"))];
        live[0].agent_status = Some("idle".into());
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::AgentDone;
        rt.rule.spec.max_fires = None;
        let turn = |ended: u64, submit: Option<u64>| {
            HashMap::from([(
                id.clone(),
                WatchFacts {
                    turn_signal_seen: true,
                    turn_started_ms: Some(ended - 500),
                    turn_ended_ms: Some(ended),
                    last_user_submit_ms: submit,
                    last_user_input_ms: submit,
                    ..WatchFacts::default()
                },
            )])
        };
        let drafted = |by: &AutomationId| HashMap::from([(id.clone(), (by.clone(), 1_500))]);
        let mut out = Outbox {
            drafted: drafted(&AutomationId::generate()),
            ..Outbox::default()
        };
        step_rule(&mut rt, &live, &turn(1_000, None), 500, &mut out);
        for now in (3_000..60_000).step_by(500) {
            step_rule(&mut rt, &live, &turn(1_000, None), now, &mut out);
        }
        // 새 차례가 끝나도 남은 초안이 먼저다.
        for now in (60_000..90_000).step_by(500) {
            step_rule(&mut rt, &live, &turn(59_000, None), now, &mut out);
        }
        assert_eq!(out.fires.len(), 1, "{:?}", out.events);
        assert!(out.events.is_empty(), "{:?}", out.events);

        // 사람이 그 터미널에서 보냈다 — 그 뒤에 끝난 차례에 알린다.
        let answered = turn(100_000, Some(95_000));
        for now in (100_500..110_000).step_by(500) {
            step_rule(&mut rt, &live, &answered, now, &mut out);
        }
        assert_eq!(out.fires.len(), 1, "{:?}", out.events);

        // 제 초안은 저를 막지 않는다.
        let mut own = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        own.rule.spec.trigger = AutomationTrigger::AgentDone;
        let mut out = Outbox {
            drafted: drafted(&own.rule.rule_id),
            ..Outbox::default()
        };
        step_rule(&mut own, &live, &turn(1_000, None), 500, &mut out);
        step_rule(&mut own, &live, &turn(1_000, None), 3_000, &mut out);
        assert_eq!(out.fires.len(), 1, "{:?}", out.events);
    }

    /// 규칙이 남긴 글자가 줄에 남아 있는 동안은 보낼 차례가 와도 기다린다("치다 만 입력") — 그 아래에 또
    /// 쓰지 않는다. 사람이 그 줄을 처리하면 다시 쓴다. 사람이 치다 만 글만으로는 기다리지 않는다(위임
    /// 규칙은 화면 상태를 보지 않는다).
    #[test]
    fn a_target_waits_while_the_rule_s_own_text_is_still_on_the_line() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("claude"))];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 60_000,
        };
        rt.rule.spec.max_fires = None;
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 0, &mut out);
        step_rule(&mut rt, &live, &HashMap::new(), 60_000, &mut out);
        assert_eq!(out.fires.len(), 1, "the first send finds nothing of ours");
        deliver(&mut rt, &mut out);

        // The text was typed but Enter could not be written: the rule's own text is still on the line.
        let left = HashMap::from([(
            id.clone(),
            WatchFacts {
                typed_unsent: true,
                line_dirty: true,
                ..WatchFacts::default()
            },
        )]);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &left, 120_000, &mut out);
        assert!(out.fires.is_empty(), "must not type under its own text");
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Held);
        assert_eq!(rt.targets[0].reason, Some("unsent-input"));
        assert!(out.events.iter().any(|event| {
            event.change == AutomationChange::Held
                && event.reason_code.as_deref() == Some("unsent-input")
        }));

        // "지금 보내기"도 뚫지 못한다 — 막힌 이유만 보인다.
        rt.targets[0].fire_now = true;
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &left, 121_000, &mut out);
        assert!(out.fires.is_empty());
        assert!(!rt.targets[0].fire_now);
        assert_eq!(rt.targets[0].reason, Some("unsent-input"));

        // 사람이 그 줄을 처리했다(Enter·Ctrl-U) — 다음 차례에 다시 쓴다.
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 180_000, &mut out);
        assert_eq!(out.fires.len(), 1);
        assert_eq!(rt.targets[0].reason, None);
        deliver(&mut rt, &mut out);

        // 사람이 치다 만 글만 있으면 기다리지 않는다.
        let human = HashMap::from([(
            id.clone(),
            WatchFacts {
                line_dirty: true,
                ..WatchFacts::default()
            },
        )]);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &human, 240_000, &mut out);
        assert_eq!(
            out.fires.len(),
            1,
            "a person's line does not hold a delegated rule"
        );
    }

    /// 살아 있는 CLI라도 터미널 입력을 받고 있어야 친다: 앞(foreground) 그룹이 그 CLI이고, 키 단위 모드이고,
    /// 아무도 읽지 않은 입력이 없다. 모르면 치지 않는다.
    #[cfg(unix)]
    #[test]
    fn a_send_needs_the_cli_to_hold_the_terminal_input() {
        let reading = term_pty::pty::InputSide {
            foreground_group: 77,
            canonical: false,
            pending: 0,
        };
        assert!(takes_input(Some(reading), Some(77)));
        assert!(
            !takes_input(
                Some(term_pty::pty::InputSide {
                    foreground_group: 12,
                    ..reading
                }),
                Some(77)
            ),
            "멈추거나 뒤로 보낸 CLI — 앞은 셸이다"
        );
        assert!(
            !takes_input(
                Some(term_pty::pty::InputSide {
                    canonical: true,
                    ..reading
                }),
                Some(77)
            ),
            "줄 단위 입력 — CLI가 끝나는 중이거나 셸 명령이 돈다"
        );
        assert!(
            !takes_input(
                Some(term_pty::pty::InputSide {
                    pending: 3,
                    ..reading
                }),
                Some(77)
            ),
            "친 글을 아무도 읽지 않았다"
        );
        assert!(!takes_input(None, Some(77)), "터미널이 닫혔다");
        assert!(!takes_input(Some(reading), None), "CLI가 없다");
    }

    /// AI 응답을 기다리는 사이 CLI가 끝난 경계: 감시(1초마다)가 아직 그 CLI를 보고 있어도 프로세스가
    /// 없으면 보내지 않는다. 감시가 알아챘거나 다른 CLI로 바뀌어도 보내지 않는다.
    #[test]
    fn a_reused_pid_is_not_the_agent_that_was_scheduled() {
        use term_contracts::ids::ProcessIdentity;

        let identity = |start_token: &str| ProcessIdentity {
            pid: 4_242,
            start_token: start_token.into(),
            boot_id: "boot-a".into(),
        };
        let scheduled = identity("start-a");
        let replacement = identity("start-b");
        assert!(recorded_agent_matches(
            &scheduled,
            Some(scheduled.pid),
            Some(scheduled.clone()),
            true,
        ));
        assert!(
            !recorded_agent_matches(&scheduled, Some(scheduled.pid), Some(replacement), true),
            "감시가 아직 옛 PID를 보고하고 PID도 같아도 새 프로세스는 옛 AI가 아니다"
        );
        assert!(!recorded_agent_matches(
            &scheduled,
            None,
            Some(scheduled.clone()),
            true
        ));
        assert!(!recorded_agent_matches(
            &scheduled,
            Some(scheduled.pid),
            None,
            true
        ));
        assert!(!recorded_agent_matches(
            &scheduled,
            Some(scheduled.pid),
            Some(scheduled.clone()),
            false
        ));
    }

    #[cfg(unix)]
    #[test]
    fn a_send_stops_once_the_recorded_cli_is_gone_even_before_the_watch_notices() {
        let mut cli = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn sleep");
        let pid = cli.id();
        assert!(recorded_agent_alive(Some(pid), || Some(pid)));
        // 멈춘 CLI(Ctrl-Z·SIGSTOP)는 프로세스가 있어도 입력을 받지 않는다.
        let signal = |sig: &str| {
            let status = std::process::Command::new("kill")
                .args([sig, &pid.to_string()])
                .status();
            assert!(status.unwrap().success());
        };
        signal("-STOP");
        assert!(!recorded_agent_alive(Some(pid), || Some(pid)), "멈췄다");
        signal("-CONT");
        assert!(recorded_agent_alive(Some(pid), || Some(pid)));
        assert!(!recorded_agent_alive(Some(pid), || None), "감시가 알아챘다");
        assert!(
            !recorded_agent_alive(Some(pid), || Some(pid + 1)),
            "다른 CLI로 바뀌었다"
        );
        assert!(recorded_agent_alive(None, || None), "가리지 않음");
        cli.kill().unwrap();
        cli.wait().unwrap();
        assert!(
            !recorded_agent_alive(Some(pid), || Some(pid)),
            "감시는 아직 그 CLI를 보지만 프로세스는 없다"
        );
    }

    #[test]
    fn idle_rule_fires_once_per_quiet_episode_even_on_an_approval_menu() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("claude"))];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        let mut out = Outbox::default();
        let mut facts = HashMap::new();
        facts.insert(id.clone(), WatchFacts::default());

        step_rule(&mut rt, &live, &facts, 1_000, &mut out);
        assert!(out.fires.is_empty());
        assert_eq!(rt.targets[0].next_fire_mono, Some(11_000));

        // 승인 메뉴가 떠 있으면 보내지 않고 한 번만 알린다.
        facts.get_mut(&id).unwrap().screen_block = Some("approval-pending");
        step_rule(&mut rt, &live, &facts, 11_000, &mut out);
        step_rule(&mut rt, &live, &facts, 11_500, &mut out);
        assert_eq!(out.fires.len(), 1);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        assert!(!out
            .events
            .iter()
            .any(|e| e.change == AutomationChange::Held));

        // 메뉴가 사라지면 보낸다.
        facts.get_mut(&id).unwrap().screen_block = None;
        step_rule(&mut rt, &live, &facts, 12_000, &mut out);
        assert_eq!(out.fires.len(), 1);
        assert!(rt.targets[0].in_flight());
    }

    /// 차례대로 보내기: 응답이 끝날 때마다 다음 단계를 보내고, 실패한 단계는 다시
    /// 보내며, 마지막 단계를 보내면 그 터미널은 끝나고 규칙은 완료된다.
    #[test]
    fn retry_wait_keeps_the_actual_input_failure_reason() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, None)];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 60_000,
        };
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 0, &mut out);
        step_rule(&mut rt, &live, &HashMap::new(), 60_000, &mut out);
        let job = out.fires.pop().expect("scheduled input");
        complete(&mut rt, &job, Err("input-blocked"));

        let mut retry = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 61_000, &mut retry);
        assert!(retry.fires.is_empty());
        assert_eq!(
            rt.targets[0].state(61_000, 0).reason_code,
            Some("input-blocked".into()),
            "재시도 대기라는 일반 상태가 실제 입력 실패를 가리면 안 된다"
        );
    }

    #[test]
    fn steps_go_out_one_per_turn_and_the_rule_completes_after_the_last() {
        let id = SessionId::generate();
        let mut live = vec![terminal(&id, Some("claude"))];
        live[0].agent_status = Some("idle".into());
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::AgentDone;
        rt.rule.spec.text = String::new();
        rt.rule.spec.steps = Some(vec!["plan".into(), "build".into(), "review".into()]);
        rt.rule.spec.max_fires = None;
        rt.rule.spec.stop_phrase = None;
        assert!(rt.rule.spec.validate().is_ok());
        let mut facts = HashMap::new();
        facts.insert(
            id.clone(),
            WatchFacts {
                turn_signal_seen: true,
                ..WatchFacts::default()
            },
        );
        // 한 틱 돌리고, 보낸 것이 있으면 그 결과를 반영한다.
        let tick = |rt: &mut RuleRt, facts: &HashMap<SessionId, WatchFacts>, now, result| {
            let mut out = Outbox::default();
            step_rule(rt, &live, facts, now, &mut out);
            let sent: Vec<String> = out.fires.iter().map(|job| job.text.clone()).collect();
            for job in std::mem::take(&mut out.fires) {
                let RuleRt { rule, targets, .. } = &mut *rt;
                let t = targets
                    .iter_mut()
                    .find(|t| t.session_id == job.session_id)
                    .unwrap();
                apply_fire_result(rule, t, &job, result, None, &mut out);
            }
            maybe_end(rt, &mut out);
            (sent, out.events)
        };
        // 이미 프롬프트에서 기다리고 있으니 첫 단계는 곧바로.
        let (sent, _) = tick(&mut rt, &facts, 1_000, Ok(()));
        assert!(sent.is_empty(), "화면이 가라앉기를 기다린다");
        let (sent, events) = tick(&mut rt, &facts, 2_600, Ok(()));
        assert_eq!(sent, ["plan"]);
        let fired = events
            .iter()
            .find(|e| e.change == AutomationChange::Fired)
            .unwrap();
        assert_eq!(
            fired.text.as_deref(),
            Some("plan"),
            "기록에는 보낸 단계가 남는다"
        );

        // 차례가 끝나면 다음 단계 — 쓰기가 실패하면 잠시 뒤 같은 단계를 다시 보낸다.
        let f = facts.get_mut(&id).unwrap();
        f.last_injected_ms = Some(2_600);
        f.last_delivered_ms = Some(2_600);
        f.turn_started_ms = Some(3_000);
        f.turn_ended_ms = Some(60_000);
        let (sent, events) = tick(&mut rt, &facts, 62_000, Err("input-blocked"));
        assert_eq!(sent, ["build"]);
        assert!(events
            .iter()
            .any(|e| e.change == AutomationChange::Failed && e.text.as_deref() == Some("build")));
        facts.get_mut(&id).unwrap().last_injected_ms = Some(62_000);
        let (sent, _) = tick(&mut rt, &facts, 65_100, Ok(()));
        assert!(sent.is_empty(), "막힌 터미널을 곧바로 두드리지 않는다");
        assert_eq!(rt.targets[0].reason, Some("input-blocked"));
        let retry_at = 62_000 + decide::BACKOFF_BASE_MS;
        assert_eq!(rt.targets[0].next_fire_mono, Some(retry_at));
        let (sent, _) = tick(&mut rt, &facts, retry_at, Ok(()));
        assert_eq!(
            sent,
            ["build"],
            "실패한 단계는 건너뛰지 않는다 — 그 끝은 아직 답하지 않았다"
        );
        assert_eq!(rt.targets[0].fires, 2);
        assert_eq!(rt.targets[0].clock.fail_streak, 0);

        // 마지막 단계를 보내면 그 터미널은 끝나고 규칙이 완료된다.
        let f = facts.get_mut(&id).unwrap();
        f.last_injected_ms = Some(retry_at);
        f.last_delivered_ms = Some(retry_at);
        f.turn_started_ms = Some(retry_at + 500);
        f.turn_ended_ms = Some(150_000);
        let (sent, events) = tick(&mut rt, &facts, 152_000, Ok(()));
        assert_eq!(sent, ["review"]);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Done);
        assert_eq!(rt.targets[0].reason, Some("steps-done"));
        assert_eq!(rt.rule.status, AutomationStatus::Ended);
        assert_eq!(rt.rule.ended_reason.as_deref(), Some("completed"));
        assert!(events.iter().any(|e| e.change == AutomationChange::Ended));
    }

    #[test]
    fn stop_phrase_and_session_exit_end_a_sessions_rule() {
        let a = SessionId::generate();
        let b = SessionId::generate();
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![a.clone(), b.clone()],
        });
        let live = vec![terminal(&a, None), terminal(&b, None)];
        let mut out = Outbox::default();
        let mut facts = HashMap::new();
        step_rule(&mut rt, &live, &facts, 1_000, &mut out);
        assert_eq!(rt.targets.len(), 2);

        facts.insert(
            a.clone(),
            WatchFacts {
                scan_text: "build ok\nALL DONE\n".into(),
                ..WatchFacts::default()
            },
        );
        step_rule(&mut rt, &live, &facts, 2_000, &mut out);
        assert_eq!(rt.targets[0].reason, Some("stop-phrase"));
        assert_eq!(rt.rule.status, AutomationStatus::Active);

        // b가 끝나면 규칙 전체가 끝난다(하나라도 완료면 completed).
        let live = vec![terminal(&a, None)];
        step_rule(&mut rt, &live, &HashMap::new(), 3_000, &mut out);
        assert_eq!(rt.rule.status, AutomationStatus::Ended);
        assert_eq!(rt.rule.ended_reason.as_deref(), Some("completed"));
        assert_eq!(out.persist.len(), 1);
    }

    #[test]
    fn all_target_follows_agent_filter_and_skips_managed_runs() {
        let claude = SessionId::generate();
        let shell = SessionId::generate();
        let managed = SessionId::generate();
        let mut rt = rule(AutomationTarget::All);
        rt.rule.spec.agents = Some(vec!["claude".into()]);
        let mut live = vec![terminal(&claude, Some("claude")), terminal(&shell, None)];
        let mut run = terminal(&managed, Some("claude"));
        run.mode = LaunchMode::Managed;
        live.push(run);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 1_000, &mut out);
        let ids: Vec<_> = rt.targets.iter().map(|t| t.session_id.clone()).collect();
        assert_eq!(ids, vec![claude.clone()]);
        // claude가 끝나면 대상에서 빠진다(규칙은 끝나지 않는다).
        live[0].agent = None;
        step_rule(&mut rt, &live, &HashMap::new(), 2_000, &mut out);
        assert!(rt.targets.is_empty());
        assert_eq!(rt.rule.status, AutomationStatus::Active);
    }

    #[test]
    fn agent_done_rule_answers_turn_ends_without_an_approval_hold() {
        let id = SessionId::generate();
        let mut live = vec![terminal(&id, Some("claude"))];
        live[0].agent_status = Some("busy".into());
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::AgentDone;
        let mut out = Outbox::default();
        let mut facts = HashMap::new();
        facts.insert(id.clone(), WatchFacts::default());

        // 차례 신호를 아직 못 받았으면 그렇다고 보인다.
        step_rule(&mut rt, &live, &facts, 1_000, &mut out);
        assert_eq!(rt.targets[0].reason, Some("no-turn-signal"));
        // 작업 중이면(신호는 받았다) 기다리며 그 까닭을 보인다 — 알릴 일은 아니다.
        facts.get_mut(&id).unwrap().turn_signal_seen = true;
        facts.get_mut(&id).unwrap().turn_started_ms = Some(500);
        step_rule(&mut rt, &live, &facts, 2_000, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        assert_eq!(rt.targets[0].reason, Some("agent-busy"));
        assert!(out.fires.is_empty());
        assert!(out.events.is_empty());

        // 차례가 끝나면 가라앉은 뒤 보낸다 — 그 전에 확인 대기면 알리고 보류한다.
        live[0].agent_status = Some("waiting".into());
        facts.get_mut(&id).unwrap().turn_ended_ms = Some(3_000);
        step_rule(&mut rt, &live, &facts, 5_000, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        assert_eq!(out.fires.len(), 1);
        assert!(!out
            .events
            .iter()
            .any(|e| e.change == AutomationChange::Held));
        live[0].agent_status = Some("idle".into());
        step_rule(&mut rt, &live, &facts, 5_500, &mut out);
        assert_eq!(out.fires.len(), 1);
        assert_eq!(
            rt.targets[0].clock.last_fired, None,
            "닿기 전에는 조건을 쓰지 않는다"
        );
        deliver(&mut rt, &mut out);
        assert_eq!(rt.targets[0].clock.last_fired, Some(5_000));
    }

    /// 새로 띄운 Claude(저장된 대화가 아직 없다)도 스스로 알린 상태로 차례를 잰다:
    /// 프롬프트에서 기다리기만 하는 동안에는 이어 갈 응답이 없으니 치지 않고, 첫
    /// 차례가 끝나면 보낸다. 대화가 있는 에이전트의 대기는 곧바로 그 차례다.
    #[test]
    fn a_fresh_agent_waits_for_its_first_turn_while_one_with_a_conversation_goes_now() {
        let id = SessionId::generate();
        let mut live = vec![terminal(&id, Some("claude"))];
        live[0].agent_status = Some("idle".into());
        live[0].conversation_known = false;
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::AgentDone;
        let mut out = Outbox::default();
        let mut facts = HashMap::new();
        facts.insert(
            id.clone(),
            WatchFacts {
                turn_signal_seen: true,
                ..WatchFacts::default()
            },
        );

        step_rule(&mut rt, &live, &facts, 1_000, &mut out);
        step_rule(&mut rt, &live, &facts, 30_000, &mut out);
        assert!(
            out.fires.is_empty(),
            "이어 갈 응답이 없는 새 세션에는 치지 않는다"
        );
        assert_eq!(rt.targets[0].reason, None, "신호는 받고 있다");

        // 첫 프롬프트로 차례가 돌고 끝났다 — 이제 대화가 있다.
        facts.get_mut(&id).unwrap().last_user_submit_ms = Some(31_000);
        facts.get_mut(&id).unwrap().turn_started_ms = Some(31_200);
        facts.get_mut(&id).unwrap().turn_ended_ms = Some(40_000);
        live[0].conversation_known = true;
        step_rule(&mut rt, &live, &facts, 42_000, &mut out);
        assert_eq!(out.fires.len(), 1);

        // 대화가 있는 채로 이미 기다리던 에이전트에 새로 만든 규칙은 곧바로 보낸다.
        let other = SessionId::generate();
        let mut waiting = vec![terminal(&other, Some("claude"))];
        waiting[0].agent_status = Some("idle".into());
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![other.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::AgentDone;
        let mut out = Outbox::default();
        let mut facts = HashMap::new();
        facts.insert(
            other,
            WatchFacts {
                turn_signal_seen: true,
                ..WatchFacts::default()
            },
        );
        step_rule(&mut rt, &waiting, &facts, 1_000, &mut out);
        step_rule(&mut rt, &waiting, &facts, 3_000, &mut out);
        assert_eq!(out.fires.len(), 1);
    }

    /// 옛 설정(직접 입력하면 멈춤·다시 시작)은 읽기만 한다: 초안 뒤 사람이 치기만 하거나 오래 뒤 보내도, 보낸 뒤
    /// 응답이 곧바로 끝나도 값과 상관없이 똑같이 돈다 — 직접 입력으로 멈추지(`user-input`) 않고, 빨리 끝난
    /// 차례 뒤에 쉬지(`backoff`) 않는다(사용량 한도 대기는 AI가 쓰는 규칙만 한다).
    #[test]
    fn legacy_input_pause_values_and_quick_turns_change_nothing() {
        type Seen = Vec<(u64, AutomationTargetPhase, Option<&'static str>, u32)>;
        fn run(pause: bool, resume: Option<u64>) -> Seen {
            let id = SessionId::generate();
            let mut live = vec![terminal(&id, Some("claude"))];
            live[0].agent_status = Some("idle".into());
            // 사용량 한도를 다 썼다고 알려도 글만 정한 규칙은 기다리지 않는다(사람이 보낸다).
            live[0].limit_reset = Some(10_000_000);
            let mut rt = rule(AutomationTarget::Sessions {
                session_ids: vec![id.clone()],
            });
            rt.rule.spec.trigger = AutomationTrigger::AgentDone;
            rt.rule.spec.max_fires = None;
            rt.rule.spec.pause_on_user_input = pause;
            rt.rule.spec.resume_after_input_ms = resume;
            // (이 구간의 시작, 끝난 차례, 사람이 친 때, 보낸 때)
            let script = [
                (0, 1_000, None, None),
                (5_000, 1_000, Some(5_000), None),
                (200_000, 1_000, Some(200_000), Some(200_000)),
                (201_000, 201_000, Some(200_000), Some(200_000)),
                (220_000, 201_000, Some(220_000), Some(220_000)),
                (221_000, 221_000, Some(220_000), Some(220_000)),
            ];
            let mut seen = Seen::new();
            for (from, ended, typed, submit) in script {
                let facts = HashMap::from([(
                    id.clone(),
                    WatchFacts {
                        turn_signal_seen: true,
                        turn_started_ms: Some(ended - 500),
                        turn_ended_ms: Some(ended),
                        last_user_input_ms: typed,
                        last_user_submit_ms: submit,
                        ..WatchFacts::default()
                    },
                )]);
                for now in (from..from + 15_000).step_by(500) {
                    let mut out = Outbox::default();
                    step_rule(&mut rt, &live, &facts, now, &mut out);
                    for job in out.fires {
                        complete(&mut rt, &job, Err(CLI_DRAFT));
                    }
                    let t = &rt.targets[0];
                    seen.push((now, t.phase, t.reason, t.fires));
                }
            }
            seen
        }
        let plain = run(false, None);
        for (pause, resume) in [
            (true, None),
            (true, Some(0)),
            (true, Some(10_000)),
            (false, Some(5)),
        ] {
            assert_eq!(run(pause, resume), plain, "옛 값 {pause} {resume:?}");
        }
        assert!(
            plain.iter().all(|(_, _, reason, _)| !matches!(
                reason,
                Some("user-input" | "backoff" | "usage-limit")
            )),
            "{plain:?}"
        );
        // 초안 세 번: 첫 차례, 보낸 뒤 1초 만에 끝난 차례 두 번 — 사람이 친 뒤 5초 유예만 지나면 곧바로.
        let drafted_at: Vec<u64> = plain
            .windows(2)
            .filter(|w| w[1].3 > w[0].3)
            .map(|w| w[1].0)
            .collect();
        assert_eq!(drafted_at.len(), 3, "{plain:?}");
        assert!(
            drafted_at[1] <= 207_000 && drafted_at[2] <= 227_000,
            "{drafted_at:?}"
        );
        // 초안 뒤 치기만 한 동안은(옛 '다시 시작' 시간이 지나도) 초안 대기 그대로다.
        assert!(plain
            .iter()
            .filter(|(now, ..)| (5_000..20_000).contains(now))
            .all(
                |(_, phase, reason, _)| *phase == AutomationTargetPhase::Paused
                    && *reason == Some(CLI_DRAFT)
            ));
    }

    #[test]
    fn two_rules_waiting_for_the_same_turn_end_type_only_once() {
        let id = SessionId::generate();
        let mut live = vec![terminal(&id, Some("claude"))];
        live[0].agent_status = Some("idle".into());
        let mut first = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        first.rule.spec.trigger = AutomationTrigger::AgentDone;
        let mut second = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        second.rule.spec.trigger = AutomationTrigger::AgentDone;
        let mut facts = HashMap::new();
        facts.insert(
            id.clone(),
            WatchFacts {
                turn_signal_seen: true,
                turn_started_ms: Some(100),
                turn_ended_ms: Some(1_000),
                ..WatchFacts::default()
            },
        );
        let mut out = Outbox::default();
        for rt in [&mut first, &mut second] {
            step_rule(rt, &live, &facts, 500, &mut out);
        }
        // 규칙이 아닌 쓰기가 아직 그 줄에 쓰고 있다.
        facts.get_mut(&id).unwrap().writing = true;
        step_rule(&mut first, &live, &facts, 3_000, &mut out);
        assert!(out.fires.is_empty(), "쓰는 중인 줄에 끼어들지 않는다");
        assert_eq!(first.targets[0].reason, Some("cooldown"));
        facts.get_mut(&id).unwrap().writing = false;
        for rt in [&mut first, &mut second] {
            step_rule(rt, &live, &facts, 3_000, &mut out);
        }
        assert_eq!(
            out.fires.len(),
            1,
            "같은 틱에 같은 터미널로 두 번 치지 않는다"
        );
        assert_eq!(second.targets[0].reason, Some("cooldown"));
        // 다음 틱: 첫 규칙이 친 것이 그 끝에 대한 답이다 — 둘째 규칙은 다음 끝을 기다린다.
        facts.get_mut(&id).unwrap().last_injected_ms = Some(3_000);
        facts.get_mut(&id).unwrap().last_delivered_ms = Some(3_000);
        step_rule(&mut second, &live, &facts, 6_500, &mut out);
        assert_eq!(out.fires.len(), 1);
        assert_eq!(second.targets[0].phase, AutomationTargetPhase::Watching);
    }

    /// Claude가 차례를 끝냈는데 백그라운드 셸(개발 서버 등)이 남아 `shell`을 알린다 —
    /// 프롬프트 대기다. 작업 중으로 보면 그 셸이 끝날 때까지(영영) 보내지 않는다.
    #[test]
    fn an_agent_at_the_prompt_with_a_background_shell_is_done_not_busy() {
        let id = SessionId::generate();
        let mut live = vec![terminal(&id, Some("claude"))];
        live[0].agent_status = Some("busy".into());
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::AgentDone;
        let mut out = Outbox::default();
        let mut facts = HashMap::new();
        facts.insert(
            id.clone(),
            WatchFacts {
                turn_signal_seen: true,
                turn_started_ms: Some(500),
                ..WatchFacts::default()
            },
        );
        step_rule(&mut rt, &live, &facts, 1_000, &mut out);
        assert_eq!(rt.targets[0].reason, Some("agent-busy"));
        // 차례가 끝났다(감시가 busy → shell을 끝으로 셌다). 셸은 아직 돈다.
        live[0].agent_status = Some("shell".into());
        facts.get_mut(&id).unwrap().turn_ended_ms = Some(2_000);
        step_rule(&mut rt, &live, &facts, 4_000, &mut out);
        assert_eq!(out.fires.len(), 1, "{:?}", rt.targets[0].reason);

        // 다른 조건도 셸 때문에 보류하지 않는다.
        let other = SessionId::generate();
        let mut live = vec![terminal(&other, Some("claude"))];
        live[0].agent_status = Some("shell".into());
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![other],
        });
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 1_000, &mut out);
        step_rule(&mut rt, &live, &HashMap::new(), 11_000, &mut out);
        assert_eq!(out.fires.len(), 1, "{:?}", rt.targets[0].reason);

        // 이미 셸을 띄워 둔 채 기다리던(대화가 있는) 에이전트에 새로 만든 규칙은 곧바로 보낸다.
        let waiting = SessionId::generate();
        let mut live = vec![terminal(&waiting, Some("claude"))];
        live[0].agent_status = Some("shell".into());
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![waiting.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::AgentDone;
        let mut out = Outbox::default();
        let mut facts = HashMap::new();
        facts.insert(
            waiting,
            WatchFacts {
                turn_signal_seen: true,
                ..WatchFacts::default()
            },
        );
        step_rule(&mut rt, &live, &facts, 1_000, &mut out);
        step_rule(&mut rt, &live, &facts, 3_000, &mut out);
        assert_eq!(out.fires.len(), 1, "{:?}", rt.targets[0].reason);
    }

    #[test]
    fn a_full_access_rule_answers_an_approval_menu_without_waiting_for_its_trigger() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("claude"))];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.full_access = Some(true);
        let facts = HashMap::from([(
            id.clone(),
            WatchFacts {
                approval_requested: true,
                screen_block: Some("approval-pending"),
                approval_answer: Some("y"),
                ..WatchFacts::default()
            },
        )]);
        let mut out = Outbox::default();
        // 유휴 조건(10초)이 차지 않았다 — 메뉴가 떠 있는 동안이 곧 보낼 때다.
        step_rule(&mut rt, &live, &facts, 1_000, &mut out);
        assert_eq!(out.fires.len(), 1);
        assert_eq!(out.fires[0].text, "y");
        assert!(out.fires[0].submit);
        assert!(out.fires[0].approve_only);
        assert!(out.fires[0].full_access);
        assert!(!out.fires[0].protected);
        assert_eq!(
            out.events.last().and_then(|e| e.reason_code.as_deref()),
            Some(FULL_ACCESS_APPROVE)
        );
    }

    #[test]
    fn a_full_access_rule_backs_off_from_an_approval_menu_that_does_not_clear() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("claude"))];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.full_access = Some(true);
        let facts = |menu: Option<u64>| {
            HashMap::from([(
                id.clone(),
                match menu {
                    Some(_) => WatchFacts {
                        approval_requested: true,
                        screen_block: Some("approval-pending"),
                        approval_answer: Some("y"),
                        approval_menu: menu,
                        ..WatchFacts::default()
                    },
                    None => WatchFacts::default(),
                },
            )])
        };
        // 한 번 걷고 (보낸 승인 답 수, 이벤트 상자). 보낸 답은 끝났다고 친다.
        let step = |rt: &mut RuleRt, menu: Option<u64>, at: u64| -> (usize, Outbox) {
            let mut out = Outbox::default();
            step_rule(rt, &live, &facts(menu), at, &mut out);
            rt.targets[0].fire_state = FireState::Idle;
            (out.fires.iter().filter(|job| job.approve_only).count(), out)
        };
        let holds = |out: &Outbox| {
            out.events
                .iter()
                .filter(|e| {
                    e.change == AutomationChange::Held
                        && e.reason_code.as_deref() == Some("approval-pending")
                })
                .count()
        };

        // 첫 답은 바로, 메뉴가 그대로면 두 번째 답은 쿨다운만 지나서(여기서는 3.5초 뒤).
        assert_eq!(step(&mut rt, Some(7), 1_000).0, 1, "첫 답");
        assert_eq!(step(&mut rt, Some(7), 4_500).0, 1, "두 번째 답");
        // 세 번째 답은 10초 뒤 — 그 전에는 치지 않고 이유만 보인다.
        let (answers, out) = step(&mut rt, Some(7), 10_000);
        assert_eq!(answers, 0, "10초를 기다린다");
        assert_eq!(rt.targets[0].reason, Some("approval-pending"));
        assert_eq!(holds(&out), 0, "세 번 답하기 전에는 알리지 않는다");
        assert_eq!(step(&mut rt, Some(7), 14_500).0, 1, "세 번째 답");
        // 세 번 답했는데도 그대로다 — 네 번째 답은 30초 뒤고, 보류로 정확히 한 번 알린다.
        let (answers, out) = step(&mut rt, Some(7), 15_000);
        assert_eq!(answers, 0);
        assert_eq!(holds(&out), 1, "멈춘 메뉴는 한 번 알린다");
        assert_eq!(
            holds(&step(&mut rt, Some(7), 16_000).1),
            0,
            "두 번은 알리지 않는다"
        );
        assert_eq!(step(&mut rt, Some(7), 44_500).0, 1, "네 번째 답");
        // 다른 메뉴면 쉬지 않는다.
        assert_eq!(step(&mut rt, Some(8), 45_000).0, 1, "다른 메뉴는 첫 답부터");
        assert_eq!(step(&mut rt, Some(8), 46_000).0, 1, "그 메뉴의 두 번째 답");
        assert_eq!(
            step(&mut rt, Some(8), 46_500).0,
            0,
            "그 메뉴도 10초를 기다린다"
        );
        // 같은 글이라도 사라졌다가 다시 뜨면 끊긴 메뉴가 아니다.
        let (answers, _) = step(&mut rt, None, 47_000);
        assert_eq!(answers, 0, "메뉴가 사라졌다");
        assert_ne!(rt.targets[0].reason, Some("approval-pending"));
        assert_eq!(
            step(&mut rt, Some(8), 47_500).0,
            1,
            "다시 뜬 같은 글은 첫 답부터"
        );
    }

    #[test]
    fn a_full_access_rule_does_not_wait_for_a_secret_prompt_or_an_approval_hook() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("claude"))];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        // 보호 모드여도 FULL ACCESS가 이긴다.
        rt.rule.spec.protected = Some(true);
        rt.rule.spec.full_access = Some(true);
        let facts = HashMap::from([(
            id.clone(),
            WatchFacts {
                approval_requested: true,
                screen_block: Some("secret-prompt"),
                line_dirty: true,
                ..WatchFacts::default()
            },
        )]);
        let mut out = Outbox::default();
        // 첫 틱은 대상을 세운다 — 조건(유휴 10초)은 그 뒤에 찬다.
        step_rule(&mut rt, &live, &facts, 1_000, &mut out);
        step_rule(&mut rt, &live, &facts, 20_000, &mut out);
        assert_eq!(out.fires.len(), 1);
        assert!(
            !out.fires[0].protected,
            "보호 모드의 검토 게이트를 타지 않는다"
        );
        assert!(out.fires[0].full_access);
        assert!(!out.fires[0].approve_only);
    }

    #[test]
    fn a_busy_agent_does_not_hold_a_delegated_rule() {
        let id = SessionId::generate();
        let mut live = vec![terminal(&id, Some("claude"))];
        live[0].agent_status = Some("busy".into());
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 1_000, &mut out);
        // 출력이 10초 없어도 에이전트가 도구를 돌리는 중이면 끼어들지 않는다.
        step_rule(&mut rt, &live, &HashMap::new(), 11_000, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        assert_eq!(out.fires.len(), 1);
        assert!(
            !out.events
                .iter()
                .any(|e| e.change == AutomationChange::Held),
            "작업 중 보류는 알릴 일이 아니다"
        );
        live[0].agent_status = Some("idle".into());
        step_rule(&mut rt, &live, &HashMap::new(), 11_500, &mut out);
        assert_eq!(out.fires.len(), 1);
    }

    /// AI 연결 문제로 멈춘 터미널은 사람이 거기서 치거나 보내도 풀리지 않는다 — 연결을 고치거나 재개해야 한다.
    #[test]
    fn typing_or_sending_never_lifts_an_ai_hold() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, None)];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 1_000, &mut out);
        rt.targets[0].phase = AutomationTargetPhase::Paused;
        rt.targets[0].reason = Some(AI_AUTH);
        rt.targets[0].paused_at = 2_000;
        let facts = HashMap::from([(
            id.clone(),
            WatchFacts {
                last_user_input_ms: Some(12_000),
                last_user_submit_ms: Some(12_000),
                ..WatchFacts::default()
            },
        )]);
        step_rule(&mut rt, &live, &facts, 20_000_000, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Paused);
        assert_eq!(rt.targets[0].reason, Some(AI_AUTH));
    }

    /// 멈춤 문구는 틱마다 한 번만 오는 새 글자에서 찾는다 — 쓰는 중이거나 규칙을
    /// 멈춰 둔 동안 나온 것도 놓치지 않는다.
    #[test]
    fn the_stop_phrase_is_seen_while_a_send_is_in_flight_or_the_rule_is_paused() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, None)];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 1_000, &mut out);
        rt.targets[0].fire_state = FireState::Running;
        let mut facts = HashMap::new();
        facts.insert(
            id.clone(),
            WatchFacts {
                scan_text: "build ok\nALL DONE\n".into(),
                ..WatchFacts::default()
            },
        );
        step_rule(&mut rt, &live, &facts, 2_000, &mut out);
        assert_eq!(rt.targets[0].reason, Some("stop-phrase"));
        assert_eq!(
            rt.rule.status,
            AutomationStatus::Active,
            "쓰기가 끝날 때까지 규칙은 남는다"
        );
        // 쓰기가 끝나면 센다 — 끝난 이유는 그대로 두고 규칙을 마친다.
        let job = FireJob {
            config_version: None,
            correlation_id: uuid::Uuid::new_v4(),
            started: std::time::Instant::now(),
            rule_id: rt.rule.rule_id.clone(),
            generation: rt.targets[0].generation,
            decided_at: 1_500,
            session_id: id.clone(),
            workload_id: WorkloadId::generate(),
            text: "continue".into(),
            submit: true,
            probe: None,
            writer: None,
            agent_pid: None,
            agent_identity: None,
            protected: false,
            approved: false,
            full_access: false,
            approve_only: false,
            audit: None,
        };
        let RuleRt {
            rule: spec_rule,
            targets,
            ..
        } = &mut rt;
        apply_fire_result(spec_rule, &mut targets[0], &job, Ok(()), None, &mut out);
        assert_eq!(rt.targets[0].fires, 1);
        assert_eq!(rt.targets[0].reason, Some("stop-phrase"));
        maybe_end(&mut rt, &mut out);
        assert_eq!(rt.rule.ended_reason.as_deref(), Some("completed"));

        // 규칙을 멈춰 둔 동안 나온 문구도 그 터미널을 끝낸다.
        let mut paused = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        step_rule(&mut paused, &live, &HashMap::new(), 1_000, &mut out);
        paused.rule.status = AutomationStatus::Paused;
        step_rule(&mut paused, &live, &facts, 2_000, &mut out);
        assert_eq!(paused.targets[0].reason, Some("stop-phrase"));
    }

    /// 모든 터미널 규칙: 에이전트 표시가 잠깐 사라졌다 돌아와도 그 터미널의 진행(멈춤·
    /// 횟수·시계)이 처음으로 돌아가지 않는다. 닫힌 터미널의 진행은 버린다.
    #[test]
    fn an_all_terminals_rule_keeps_a_terminals_progress_across_an_agent_flicker() {
        let id = SessionId::generate();
        let mut rt = rule(AutomationTarget::All);
        rt.rule.spec.agents = Some(Vec::new());
        let mut out = Outbox::default();
        let with_agent = vec![terminal(&id, Some("claude"))];
        step_rule(&mut rt, &with_agent, &HashMap::new(), 1_000, &mut out);
        assert_eq!(rt.targets.len(), 1);
        rt.targets[0].fires = 1;
        rt.targets[0].phase = AutomationTargetPhase::Paused;
        rt.targets[0].reason = Some(CLI_DRAFT);

        // 한 번의 프로세스 훑기가 에이전트를 놓쳤다.
        let without = vec![terminal(&id, None)];
        step_rule(&mut rt, &without, &HashMap::new(), 2_000, &mut out);
        assert!(rt.targets.is_empty(), "목록에서는 빠진다");
        assert_eq!(rt.parked.len(), 1);
        step_rule(&mut rt, &with_agent, &HashMap::new(), 3_000, &mut out);
        assert_eq!(rt.targets.len(), 1);
        assert_eq!(
            rt.targets[0].phase,
            AutomationTargetPhase::Paused,
            "멈춤이 그대로다"
        );
        assert_eq!(rt.targets[0].fires, 1);
        assert_eq!(rt.targets[0].clock.attached_at, 1_000);

        // 빠져 있는 동안 재개해도 그 터미널까지 풀린다.
        step_rule(&mut rt, &without, &HashMap::new(), 3_500, &mut out);
        assert_eq!(rt.parked.len(), 1);
        resume(&mut rt, 3_600);
        step_rule(&mut rt, &with_agent, &HashMap::new(), 3_700, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        assert_eq!(rt.targets[0].fires, 1, "횟수는 그대로다");

        // 터미널이 닫히면 맡아 둔 진행도 버린다.
        step_rule(&mut rt, &without, &HashMap::new(), 4_000, &mut out);
        step_rule(&mut rt, &[], &HashMap::new(), 5_000, &mut out);
        assert!(rt.parked.is_empty());
    }

    #[test]
    fn resuming_a_paused_terminal_preserves_another_ai_terminals_pending_trigger() {
        let paused = SessionId::generate();
        let waiting = SessionId::generate();
        let live = vec![
            terminal(&paused, Some("claude")),
            terminal(&waiting, Some("codex")),
        ];
        let mut rt = ai_rule(&paused);
        rt.rule.spec.target = AutomationTarget::Sessions {
            session_ids: vec![paused.clone(), waiting.clone()],
        };
        rt.rule.spec.trigger = AutomationTrigger::Output {
            phrase: "CHECK READY".into(),
        };
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 1_000, &mut out);
        // 첫 터미널은 초안을 알리고 멈췄다 — 사람이 거기서 치기만 하고 보내지는 않았다.
        rt.targets[0].fires = 1;
        rt.targets[0].clock.last_fired = Some(2_000);
        rt.targets[0].phase = AutomationTargetPhase::Paused;
        rt.targets[0].reason = Some(CLI_DRAFT);
        rt.targets[0].paused_at = 2_000;
        let facts = HashMap::from([
            (
                paused,
                WatchFacts {
                    last_user_input_ms: Some(9_000),
                    ..WatchFacts::default()
                },
            ),
            (
                waiting.clone(),
                WatchFacts {
                    scan_text: "CHECK READY".into(),
                    last_output_ms: Some(10_000),
                    ..WatchFacts::default()
                },
            ),
        ]);
        step_rule(&mut rt, &live, &facts, 10_000, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Paused);
        let due = 10_000 + decide::OUTPUT_SETTLE_MS;
        assert_eq!(rt.targets[1].next_fire_mono, Some(due));
        assert!(out.fires.is_empty());

        resume(&mut rt, 10_500);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        assert_eq!(rt.targets[0].next_fire_mono, None);
        step_rule(&mut rt, &live, &HashMap::new(), due - 1, &mut out);
        assert!(out.fires.is_empty());
        step_rule(&mut rt, &live, &HashMap::new(), due, &mut out);
        assert_eq!(
            out.fires.len(),
            1,
            "the matched output should still trigger the AI writer"
        );
        assert_eq!(out.fires[0].session_id, waiting);
        assert!(out.fires[0].writer.is_some());
    }

    #[test]
    fn resuming_a_paused_ai_rule_restarts_the_interval_for_watching_terminals() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        rt.rule.status = AutomationStatus::Paused;
        resume(&mut rt, 50_000);
        assert!(ai_step(&mut rt, &live, 60_000).is_none());
        assert!(ai_step(&mut rt, &live, 110_000).is_some());
    }

    fn reason_of(error: &RpcError) -> &str {
        error
            .details
            .as_ref()
            .and_then(|details| details["reason_code"].as_str())
            .unwrap_or_default()
    }

    #[test]
    fn rejections_a_person_can_fix_carry_a_reason_code() {
        let gone = SessionId::generate();
        let spec = rule(AutomationTarget::Sessions {
            session_ids: vec![gone],
        })
        .rule
        .spec;
        let ended = check_targets(&spec, &[]).unwrap_err();
        assert_eq!(ended.code, ErrorCode::InvalidArgument);
        assert_eq!(reason_of(&ended), "automation_target_ended");
        let limit = too_many_rules();
        assert_eq!(limit.code, ErrorCode::InvalidState);
        assert_eq!(reason_of(&limit), "automation_rule_limit");
    }

    #[test]
    fn overlapping_ai_request_cannot_outlive_the_session_owner() {
        let shared = SessionId::generate();
        let free = SessionId::generate();
        let live = vec![terminal(&free, None), terminal(&shared, None)];
        let mut owner = ai_rule(&shared);
        let mut out = Outbox::default();
        fire_now_targets(&mut owner, &live, 1, &mut out, None, None).unwrap();
        let mut engine = Engine {
            rules: vec![owner],
            ..Engine::default()
        };
        let mut next = ai_rule(&free);
        next.rule.spec.target = AutomationTarget::All;
        next.rule.spec.protected = Some(true);
        for state in [FireState::Idle, FireState::Running, FireState::Cancelled] {
            let t = &mut engine.rules[0].targets[0];
            t.fire_now = state == FireState::Idle;
            t.fire_state = state;
            out.writing_sessions = engine.other_writers(&next.rule.rule_id);
            let request = RequestId::generate();
            let err =
                fire_now_targets(&mut next, &live, 2, &mut out, Some(&request), None).unwrap_err();
            assert_eq!(reason_of(&err), "automation_session_busy");
            assert!(next
                .targets
                .iter()
                .all(|t| !t.fire_now && t.manual_fire.is_none()));
        }
        let prior = &mut engine.rules[0].targets[0];
        prior.fire_state = FireState::Idle;
        // 실행 직전 멈춤 문구로 끝난 예약은 다음 요청을 막지 않는다.
        prior.fire_now = true;
        prior.finish("stop-phrase");
        out.writing_sessions = engine.other_writers(&next.rule.rule_id);
        assert!(out.writing_sessions.is_empty());
        step_rule(&mut next, &live, &HashMap::new(), 3, &mut out);
        assert!(out.fires.is_empty());
        fire_now_targets(&mut next, &live, 4, &mut out, None, None).unwrap();
        assert!(next.targets.iter().all(|t| t.fire_now));
    }

    #[test]
    fn unprotected_manual_fire_queues_behind_another_writer() {
        let shared = SessionId::generate();
        let live = vec![terminal(&shared, Some("codex"))];
        let mut owner = ai_rule(&shared);
        let mut next = ai_rule(&shared);
        let mut out = Outbox::default();
        fire_now_targets(&mut owner, &live, 1, &mut out, None, None).unwrap();
        step_rule(&mut owner, &live, &HashMap::new(), 2, &mut out);
        assert_eq!(out.fires.len(), 1);
        out.fires.clear();
        let mut engine = Engine {
            rules: vec![owner],
            ..Engine::default()
        };
        out.writing_sessions = engine.other_writers(&next.rule.rule_id);
        let request = RequestId::generate();
        fire_now_targets(&mut next, &live, 3, &mut out, Some(&request), None).unwrap();
        step_rule(&mut next, &live, &HashMap::new(), 4, &mut out);
        assert!(out.fires.is_empty(), "the live writer must finish first");
        assert!(next.targets[0].fire_now);
        let queued = next.targets[0].state(4, 0).manual_fire.unwrap();
        assert_eq!(queued.request_id, request);
        assert_eq!(queued.status, AutomationFireStatus::Pending);

        let prior = &mut engine.rules[0].targets[0];
        prior.fire_now = false;
        prior.fire_state = FireState::Idle;
        out.writing_sessions.clear();
        step_rule(&mut next, &live, &HashMap::new(), 5_000, &mut out);
        assert_eq!(out.fires.len(), 1);
        assert_eq!(out.fires[0].session_id, shared);
        assert!(!out.fires[0].protected);
    }

    #[test]
    fn fire_now_pins_the_exact_ready_sessions_before_arming_any_target() {
        let a = SessionId::generate();
        let b = SessionId::generate();
        let live = vec![terminal(&a, None), terminal(&b, None)];
        let mut rt = ai_rule(&a);
        rt.rule.spec.target = AutomationTarget::All;
        let mut out = Outbox::default();
        let request = RequestId::generate();
        for ids in [
            vec![a.clone()],
            vec![a.clone(), SessionId::generate()],
            vec![a.clone(), a.clone()],
        ] {
            let err = fire_now_targets(&mut rt, &live, 10, &mut out, Some(&request), Some(&ids))
                .unwrap_err();
            assert_eq!(err.code, ErrorCode::RevisionConflict);
            assert_eq!(reason_of(&err), "automation_targets_changed");
            assert!(rt
                .targets
                .iter()
                .all(|t| !t.fire_now && t.manual_fire.is_none()));
        }
        fire_now_targets(&mut rt, &live, 11, &mut out, Some(&request), Some(&[b, a])).unwrap();
        assert_eq!(rt.targets.len(), 2);
        assert!(rt.targets.iter().all(|t| t.fire_now));
    }

    #[test]
    fn manual_receipts_follow_only_the_armed_request() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, None)];
        for (result, expected) in [
            (Ok(()), AutomationFireStatus::Completed),
            (Err(AI_ERROR), AutomationFireStatus::Failed),
            (Err("left-unsent"), AutomationFireStatus::Unconfirmed),
        ] {
            let mut rt = rule(AutomationTarget::Sessions {
                session_ids: vec![id.clone()],
            });
            let mut out = Outbox::default();
            let request = RequestId::generate();
            fire_now_targets(&mut rt, &live, 1_000, &mut out, Some(&request), None).unwrap();
            step_rule(&mut rt, &live, &HashMap::new(), 5_000, &mut out);
            let job = out.fires.pop().unwrap();
            let receipt = rt.targets[0].state(5_000, 0).manual_fire.unwrap();
            assert_eq!(receipt.request_id, request);
            assert_eq!(receipt.status, AutomationFireStatus::Pending);
            apply_fire_result(&rt.rule, &mut rt.targets[0], &job, result, None, &mut out);
            rt.targets[0].settle_manual_fire(AutomationFireStatus::Failed);
            assert_eq!(
                rt.targets[0].state(6_000, 0).manual_fire.unwrap().status,
                expected
            );
        }
    }

    /// 지금 보내기: 조건·쉬는 시간을 건너뛰고 한 번 보낸다. 안전장치에 막히면 보내지 않고
    /// 그 이유를 알린다(곧 풀릴 보류라도 — 사람이 방금 눌렀다). 어느 쪽이든 한 번뿐이다.
    #[test]
    fn fire_now_skips_the_trigger_and_input_guards_once() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, None)];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 600_000,
        };
        rt.rule.spec.max_fires = None;
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 1_000, &mut out);
        assert!(out.fires.is_empty());

        rt.rule.status = AutomationStatus::Paused;
        let paused = fire_now_targets(&mut rt, &live, 1_500, &mut out, None, None).unwrap_err();
        assert_eq!(
            reason_of(&paused),
            "automation_rule_not_running",
            "멈춘 규칙은 먼저 재개한다"
        );
        rt.rule.status = AutomationStatus::Active;
        fire_now_targets(&mut rt, &live, 1_500, &mut out, None, None).unwrap();
        // 터미널 단위 3초 간격은 지킨다(지난 보냄 900 → 5,000이면 지났다).
        rt.targets[0].clock.last_fired = Some(900);
        step_rule(&mut rt, &live, &HashMap::new(), 5_000, &mut out);
        assert_eq!(out.fires.len(), 1, "조건을 기다리지 않는다");
        assert!(!rt.targets[0].fire_now);
        let job = out.fires.pop().unwrap();
        {
            let RuleRt { rule, targets, .. } = &mut rt;
            apply_fire_result(rule, &mut targets[0], &job, Ok(()), None, &mut out);
        }
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 5_500, &mut out);
        assert!(out.fires.is_empty(), "한 번뿐이다");

        // 사람이 치는 중이면 보내지 않고, 곧 풀릴 보류라도 알린다 — 그리고 다시 기다린다.
        fire_now_targets(&mut rt, &live, 9_000, &mut out, None, None).unwrap();
        let mut facts = HashMap::new();
        facts.insert(
            id.clone(),
            WatchFacts {
                last_user_input_ms: Some(9_000),
                ..WatchFacts::default()
            },
        );
        step_rule(&mut rt, &live, &facts, 9_200, &mut out);
        assert_eq!(out.fires.len(), 1);
        assert!(!out
            .events
            .iter()
            .any(|e| e.change == AutomationChange::Held));
        assert!(!rt.targets[0].fire_now, "막혀도 한 번뿐이다");
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 20_000, &mut out);
        assert!(
            out.fires.is_empty(),
            "풀린 뒤에는 원래 조건(10분마다)을 따른다"
        );
    }

    /// 두 터미널 중 a는 이미 한 번 받았고 b는 아직 못 받은 한 글 텍스트 규칙.
    fn partially_received_rule(a: &SessionId, b: &SessionId, live: &[Live]) -> RuleRt {
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![a.clone(), b.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 600_000,
        };
        rt.rule.spec.max_fires = None;
        let mut out = Outbox::default();
        step_rule(&mut rt, live, &HashMap::new(), 1_000, &mut out);
        rt.targets[0].fires = 1;
        rt
    }

    /// 받지 않은 터미널만 보내기: 아직 한 번도 받지 못한 터미널 하나만 예약한다. 받은 터미널은
    /// 건드리지 않고 다음 틱에 그 대상 글 하나만 나간다.
    #[test]
    fn fire_unreceived_arms_only_the_one_unreceived_terminal() {
        let a = SessionId::generate();
        let b = SessionId::generate();
        let live = vec![terminal(&a, None), terminal(&b, None)];
        let mut rt = partially_received_rule(&a, &b, &live);
        let mut out = Outbox::default();

        fire_unreceived_target(&mut rt, &live, 2_000, &mut out, &b).unwrap();
        assert!(
            !rt.targets[0].fire_now,
            "받은 터미널은 다시 예약하지 않는다"
        );
        assert!(rt.targets[0].manual_fire.is_none());
        assert!(rt.targets[1].fire_now);

        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 2_100, &mut out);
        assert_eq!(out.fires.len(), 1, "예약한 대상 글 하나만 나간다");
        assert_eq!(out.fires[0].session_id, b);
        assert_eq!(out.fires[0].text, "continue");
    }

    /// 받은 대상·규칙에 없는 대상·이미 예약된 대상·지금 받을 수 없는 대상은 거절한다. 거절할 때는
    /// 아무것도 바꾸지 않고 첫 예약을 그대로 둔다.
    #[test]
    fn fire_unreceived_rejects_received_unknown_queued_and_unready_terminals() {
        let a = SessionId::generate();
        let b = SessionId::generate();
        let unknown = SessionId::generate();
        let live = vec![terminal(&a, None), terminal(&b, None)];
        let mut rt = partially_received_rule(&a, &b, &live);
        let mut out = Outbox::default();
        let untouched = |rt: &RuleRt| {
            rt.targets
                .iter()
                .all(|t| !t.fire_now && t.manual_fire.is_none())
        };

        let err = fire_unreceived_target(&mut rt, &live, 2_000, &mut out, &a).unwrap_err();
        assert_eq!(reason_of(&err), "automation_target_received");
        let err = fire_unreceived_target(&mut rt, &live, 2_000, &mut out, &unknown).unwrap_err();
        assert_eq!(reason_of(&err), "automation_target_missing");
        assert!(untouched(&rt), "거절은 아무것도 예약하지 않는다");

        fire_unreceived_target(&mut rt, &live, 2_000, &mut out, &b).unwrap();
        let err = fire_unreceived_target(&mut rt, &live, 2_001, &mut out, &b).unwrap_err();
        assert_eq!(
            reason_of(&err),
            "automation_target_not_ready",
            "예약된 대상은 두 번 예약하지 않는다"
        );
        assert!(rt.targets[1].fire_now, "첫 예약이 그대로다");

        for state in ["writing", "paused", "done"] {
            let mut rt = partially_received_rule(&a, &b, &live);
            match state {
                "writing" => rt.targets[1].fire_state = FireState::Running,
                "paused" => rt.targets[1].phase = AutomationTargetPhase::Paused,
                _ => rt.targets[1].phase = AutomationTargetPhase::Done,
            }
            let err = fire_unreceived_target(&mut rt, &live, 2_000, &mut out, &b).unwrap_err();
            assert_eq!(reason_of(&err), "automation_target_not_ready", "{state}");
            assert!(!rt.targets[1].fire_now, "{state}");
        }
    }

    /// AI 규칙과 멈춘 규칙은 받지 않는다 — AI 규칙에는 안전장치를 유지한 대상별 재시도가 따로 있다.
    #[test]
    fn fire_unreceived_is_for_running_text_rules_only() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, None)];
        let mut rt = ai_rule(&id);
        let err =
            fire_unreceived_target(&mut rt, &live, 1_000, &mut Outbox::default(), &id).unwrap_err();
        assert_eq!(reason_of(&err), "automation_rule_not_text");

        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.status = AutomationStatus::Paused;
        let err =
            fire_unreceived_target(&mut rt, &live, 1_000, &mut Outbox::default(), &id).unwrap_err();
        assert_eq!(reason_of(&err), "automation_rule_not_running");
    }

    /// 끝 시각: 벽시계가 그 시각에 닿으면 규칙이 끝난다 — 멈춰 둔 규칙도, 쓰는 중인
    /// 대상은 쓰기가 끝나면 센다. 이미 지난 시각으로는 만들거나 다시 돌리지 않는다.
    #[test]
    fn a_rule_ends_at_its_end_time_even_while_paused() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("claude"))];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.end_at_ms = Some(1_900_000_000_000);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 1_000, &mut out);
        end_if_past(&mut rt, 1_899_999_999_999, &mut out);
        assert_eq!(rt.rule.status, AutomationStatus::Active);
        rt.targets[0].fire_state = FireState::Running;
        end_if_past(&mut rt, 1_900_000_000_000, &mut out);
        assert_eq!(rt.rule.status, AutomationStatus::Ended);
        assert_eq!(rt.rule.ended_reason.as_deref(), Some(END_TIME));
        assert_eq!(rt.targets[0].reason, Some(END_TIME));
        assert!(out
            .events
            .iter()
            .any(|e| e.change == AutomationChange::Ended
                && e.reason_code.as_deref() == Some(END_TIME)));
        assert_eq!(out.persist.len(), 1, "끝난 상태를 저장한다");
        // 쓰는 중이던 것은 끝난 뒤에도 센다.
        let job = FireJob {
            config_version: None,
            correlation_id: uuid::Uuid::new_v4(),
            started: std::time::Instant::now(),
            rule_id: rt.rule.rule_id.clone(),
            generation: rt.targets[0].generation,
            decided_at: 1_500,
            session_id: id.clone(),
            workload_id: WorkloadId::generate(),
            text: "continue".into(),
            submit: true,
            probe: None,
            writer: None,
            agent_pid: None,
            agent_identity: None,
            protected: false,
            approved: false,
            full_access: false,
            approve_only: false,
            audit: None,
        };
        let RuleRt {
            rule: ended_rule,
            targets,
            ..
        } = &mut rt;
        apply_fire_result(ended_rule, &mut targets[0], &job, Ok(()), None, &mut out);
        assert_eq!(
            (rt.targets[0].fires, rt.targets[0].reason),
            (1, Some(END_TIME))
        );
        // 이미 끝난 규칙은 다시 끝내지 않는다.
        let mut again = Outbox::default();
        end_if_past(&mut rt, 1_900_000_100_000, &mut again);
        assert!(again.events.is_empty());

        let mut paused = rule(AutomationTarget::All);
        paused.rule.status = AutomationStatus::Paused;
        paused.rule.spec.end_at_ms = Some(5_000);
        end_if_past(&mut paused, 5_000, &mut out);
        assert_eq!(paused.rule.status, AutomationStatus::Ended);

        let mut spec = rule(AutomationTarget::All).rule.spec;
        spec.end_at_ms = Some(5_000);
        assert!(check_end_time(&spec, 4_999).is_ok());
        assert!(check_end_time(&spec, 5_000).is_err());
        spec.end_at_ms = None;
        assert!(check_end_time(&spec, 5_000).is_ok());
    }

    /// 진행 없음: 보낼 때마다 지난번 기준을 실어 보내고, 쓰기 스레드가 한도를 채웠다고
    /// 답하면 보내지 않은 채 그 터미널을 끝낸다. AI CLI가 없는 터미널은 검사하지 않는다.
    #[test]
    fn a_stall_limit_ends_a_terminal_whose_tree_stops_changing() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("claude"))];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 60_000,
        };
        rt.rule.spec.max_fires = None;
        rt.rule.spec.stop_phrase = None;
        rt.rule.spec.stall_limit = Some(2);
        assert!(rt.rule.spec.validate().is_ok());
        let tree = |fingerprint: Option<u64>, stalls: u32, stalled_out: bool| progress::Checked {
            fingerprint,
            stalls,
            stalled_out,
            agent_gone: false,
        };
        // 한 번 보내고, 쓰기 스레드가 본 작업 트리를 반영한다.
        let send = |rt: &mut RuleRt, now: u64, result, checked| {
            let mut out = Outbox::default();
            step_rule(rt, &live, &HashMap::new(), now, &mut out);
            let job = out.fires.pop().expect("due");
            let probe = job.probe;
            let RuleRt { rule, targets, .. } = &mut *rt;
            apply_fire_result(rule, &mut targets[0], &job, result, checked, &mut out);
            maybe_end(rt, &mut out);
            (probe, out.events)
        };
        step_rule(&mut rt, &live, &HashMap::new(), 0, &mut Outbox::default());

        let (probe, _) = send(&mut rt, 60_000, Ok(()), Some(tree(Some(7), 0, false)));
        assert_eq!(
            probe,
            Some(progress::Probe {
                pid: 4_242,
                limit: 2,
                last: None,
                stalls: 0
            }),
            "첫 보냄은 기준을 잡을 뿐이다"
        );
        let (probe, _) = send(&mut rt, 120_000, Ok(()), Some(tree(Some(7), 1, false)));
        assert_eq!(probe.map(|p| (p.last, p.stalls)), Some((Some(7), 0)));
        // 모르는 때(시간 초과)는 기준을 지우지 않는다.
        let (probe, _) = send(&mut rt, 180_000, Ok(()), Some(tree(None, 1, false)));
        assert_eq!(probe.map(|p| (p.last, p.stalls)), Some((Some(7), 1)));
        assert_eq!(rt.targets[0].tree_fingerprint, Some(7));
        let fires = rt.targets[0].fires;

        let (_, events) = send(
            &mut rt,
            240_000,
            Err(NO_PROGRESS),
            Some(tree(Some(7), 2, true)),
        );
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Done);
        assert_eq!(rt.targets[0].reason, Some(NO_PROGRESS));
        assert_eq!(rt.targets[0].fires, fires, "보내지 않았다");
        assert_eq!(rt.targets[0].clock.fail_streak, 0, "실패가 아니다");
        assert!(!events.iter().any(|e| e.change == AutomationChange::Failed));
        assert!(events
            .iter()
            .any(|e| e.change == AutomationChange::TargetDone
                && e.reason_code.as_deref() == Some(NO_PROGRESS)));
        assert_eq!(rt.rule.status, AutomationStatus::Ended);
        assert_eq!(rt.rule.ended_reason.as_deref(), Some(NO_PROGRESS));

        // AI CLI가 없는 터미널(또는 한도를 두지 않은 규칙)은 검사하지 않는다.
        let mut deferred = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        deferred.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 60_000,
        };
        deferred.rule.spec.stall_limit = Some(2);
        step_rule(
            &mut deferred,
            &live,
            &HashMap::new(),
            0,
            &mut Outbox::default(),
        );
        let (_, events) = send(&mut deferred, 60_000, Err(DEFERRED), None);
        assert!(events.is_empty(), "쓰기 직전에 미룬 것은 알릴 일이 아니다");
        let t = &deferred.targets[0];
        assert_eq!((t.fires, t.clock.fail_streak, t.in_flight()), (0, 0, false));
        assert_eq!(t.phase, AutomationTargetPhase::Watching);

        let shell = SessionId::generate();
        let mut plain = rule(AutomationTarget::Sessions {
            session_ids: vec![shell.clone()],
        });
        plain.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 60_000,
        };
        plain.rule.spec.stall_limit = Some(2);
        let shells = vec![terminal(&shell, None)];
        let mut out = Outbox::default();
        step_rule(&mut plain, &shells, &HashMap::new(), 0, &mut out);
        step_rule(&mut plain, &shells, &HashMap::new(), 60_000, &mut out);
        assert_eq!(out.fires.len(), 1);
        assert_eq!(out.fires[0].probe, None);
    }

    /// 쓰기 결과를 엔진처럼 돌려준다(`complete_fire`에서 데몬 상태만 뺀 것).
    fn complete(rt: &mut RuleRt, job: &FireJob, result: Result<(), &'static str>) -> Outbox {
        let mut out = Outbox::default();
        {
            let RuleRt { rule, targets, .. } = &mut *rt;
            if let Some(t) = targets
                .iter_mut()
                .find(|t| t.session_id == job.session_id && t.generation == job.generation)
            {
                apply_fire_result(rule, t, job, result, None, &mut out);
            }
        }
        maybe_end(rt, &mut out);
        out
    }

    /// 승인 메뉴 앞에서 프로세스 검사가 한 번 에이전트를 놓쳤다(CLI 필터 없는 규칙) —
    /// 그 틈에 Enter("1. Yes")를 치지 않는다.
    #[test]
    fn a_one_tick_agent_flicker_does_not_delay_a_delegated_rule() {
        let id = SessionId::generate();
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.max_fires = None;
        let mut w = screen::SessionWatch::new(WorkloadId::generate());
        w.on_agent(500, Some((4_242, "claude")), Some("busy"));
        w.on_output(
            1_100,
            b"Bash command\r\n rm -rf build\r\n Do you want to proceed?\r\n\xe2\x9d\xaf 1. Yes\r\n  2. No",
        );
        w.on_agent(1_200, Some((4_242, "claude")), Some("waiting"));
        let mut waiting = vec![terminal(&id, Some("claude"))];
        waiting[0].agent_status = Some("waiting".into());
        let take = |w: &mut screen::SessionWatch| HashMap::from([(id.clone(), w.take_facts(true))]);
        let mut out = Outbox::default();
        step_rule(&mut rt, &waiting, &take(&mut w), 1_000, &mut out);
        step_rule(&mut rt, &waiting, &take(&mut w), 20_000, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        assert_eq!(out.fires.len(), 1);

        // 한 번 놓쳤다: 에이전트도 상태도 None(엔진 틱이 감시에 넘기는 그대로).
        let flicker = vec![terminal(&id, None)];
        w.on_agent(20_500, None, None);
        step_rule(&mut rt, &flicker, &take(&mut w), 20_500, &mut out);
        assert_eq!(out.fires.len(), 1, "이미 전송 중이다");
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
    }

    #[test]
    fn editing_a_rule_keeps_the_pending_send_and_handoff_for_a_retained_terminal() {
        let source = SessionId::generate();
        let added = SessionId::generate();
        let dest = SessionId::generate();
        let live = vec![terminal(&source, Some("codex")), terminal(&added, None)];
        let mut rt = ai_rule(&source);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).expect("첫 자동 입력");

        let mut spec = rt.rule.spec.clone();
        spec.name = "작업 재개".into();
        spec.target = AutomationTarget::Sessions {
            session_ids: vec![added.clone(), source.clone()],
        };
        spec.resume_after_input_ms = Some(0);
        spec.writer.as_mut().unwrap().continuous = Some(false);
        rt.edit_spec(spec, 60_001);
        let mut out = Outbox::default();
        sync_targets(&mut rt, &live, 60_001, &mut out);
        assert!(rt.targets[1].in_flight());
        assert_eq!(rt.targets[0].session_id, added);
        assert_eq!(rt.targets[0].fires, 0);
        complete(&mut rt, &job, Ok(()));
        assert_eq!(rt.targets[1].fires, 1);

        // 편집 전에 예약한 전환도 같은 대상에 남아 있어 진행 횟수를 넘긴다.
        handoff::move_target(
            &mut rt,
            job.generation,
            &source,
            &dest,
            "claude",
            60_002,
            &mut out,
        );
        assert!(rt
            .targets
            .iter()
            .any(|t| t.session_id == dest && t.fires == 1));
    }

    #[test]
    fn renaming_a_continuous_rule_keeps_a_temporarily_undetected_terminal() {
        let id = SessionId::generate();
        let live = [terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        rt.rule.spec.target = AutomationTarget::All;
        rt.rule.spec.agents = Some(vec![]);
        rt.rule.spec.writer.as_mut().unwrap().continuous = Some(true);
        let mut out = Outbox::default();
        sync_targets(&mut rt, &live, 0, &mut out);
        let generation = rt.targets[0].generation;
        rt.targets[0].fires = 2;
        sync_targets(&mut rt, &[terminal(&id, None)], 1, &mut out);
        assert!(rt.targets.is_empty());

        let mut spec = rt.rule.spec.clone();
        spec.name = "계속 점검".into();
        spec.max_fires = None; // 편집 폼은 연속 모드에서 쓰지 않는 예전 상한을 비운다.
        rt.edit_spec(spec, 2);
        sync_targets(&mut rt, &live, 3, &mut out);
        assert_eq!(rt.targets[0].generation, generation);
        assert_eq!(rt.targets[0].fires, 2);
    }

    #[test]
    fn editing_a_rule_drops_deselected_targets_and_preserves_user_pauses() {
        let keep = SessionId::generate();
        let remove = SessionId::generate();
        let live = vec![terminal(&keep, None), terminal(&remove, None)];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![keep.clone(), remove.clone()],
        });
        let original = rt.rule.spec.clone();
        let mut out = Outbox::default();
        sync_targets(&mut rt, &live, 0, &mut out);
        rt.targets[0].phase = AutomationTargetPhase::Paused;
        rt.targets[0].reason = Some(CLI_DRAFT);
        rt.targets[0].fires = 1;
        let removed_generation = rt.targets[1].generation;
        rt.rule.status = AutomationStatus::Paused;

        let mut spec = original.clone();
        spec.target = AutomationTarget::Sessions {
            session_ids: vec![keep.clone()],
        };
        // 옛 설정(직접 입력하면 멈춤·다시 시작)만 바뀐 것은 진행을 처음으로 돌리지 않는다.
        spec.pause_on_user_input = !original.pause_on_user_input;
        spec.resume_after_input_ms = Some(0);
        rt.edit_spec(spec, 1);
        sync_targets(&mut rt, &live, 1, &mut out);
        assert_eq!(rt.rule.status, AutomationStatus::Paused);
        assert_eq!(rt.targets.len(), 1);
        assert_eq!(rt.targets[0].session_id, keep);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Paused);
        assert_eq!(rt.targets[0].reason, Some(CLI_DRAFT));
        assert_eq!(rt.targets[0].fires, 1);

        rt.edit_spec(original, 2);
        sync_targets(&mut rt, &live, 2, &mut out);
        assert_eq!(rt.targets[1].session_id, remove);
        assert_ne!(rt.targets[1].generation, removed_generation);
    }

    /// 전송 중에 보낼 단계를 고쳤다면 지난 보냄을 새 단계의 완료로 세지 않는다.
    #[test]
    fn editing_a_rule_while_a_send_is_in_flight_does_not_credit_the_new_target() {
        let id = SessionId::generate();
        let mut live = vec![terminal(&id, Some("claude"))];
        live[0].agent_status = Some("idle".into());
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::AgentDone;
        rt.rule.spec.max_fires = None;
        rt.rule.spec.text = String::new();
        rt.rule.spec.steps = Some(vec!["plan".into(), "build".into(), "review".into()]);
        let facts = HashMap::from([(
            id.clone(),
            WatchFacts {
                turn_signal_seen: true,
                ..WatchFacts::default()
            },
        )]);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &facts, 1_000, &mut out);
        step_rule(&mut rt, &live, &facts, 2_600, &mut out);
        let job = out.fires.pop().expect("첫 단계를 보낸다");
        assert_eq!(job.text, "plan");

        let mut spec = rt.rule.spec.clone();
        spec.steps = Some(vec!["inspect".into(), "repair".into()]);
        rt.edit_spec(spec, 2_800);
        sync_targets(&mut rt, &live, 2_800, &mut out);
        let done = complete(&mut rt, &job, Ok(()));
        assert_eq!(rt.targets[0].fires, 0, "새 대상은 아직 보낸 것이 없다");
        assert_eq!(rt.rule.spec.text_for(rt.targets[0].fires), Some("inspect"));
        assert!(done.events.is_empty(), "새 대상의 기록이 아니다");
    }

    /// 쓰지 못했거나 미룬 보냄은 조건을 쓰지 않는다 — 문구 조건은 쉬는 시간 뒤 다시
    /// 하고, 미룬 "N분마다"는 한 주기를 건너뛰지 않는다.
    #[test]
    fn a_failed_or_deferred_send_keeps_its_trigger() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, None)];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::Output {
            phrase: "READY-NOW".into(),
        };
        rt.rule.spec.max_fires = None;
        let hit = HashMap::from([(
            id.clone(),
            WatchFacts {
                scan_text: "step 1 ok\nREADY-NOW\n".into(),
                last_output_ms: Some(2_000),
                ..WatchFacts::default()
            },
        )]);
        let after = HashMap::from([(
            id.clone(),
            WatchFacts {
                last_output_ms: Some(2_000),
                ..WatchFacts::default()
            },
        )]);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 1_000, &mut out);
        step_rule(&mut rt, &live, &hit, 2_000, &mut out);
        step_rule(&mut rt, &live, &after, 3_500, &mut out);
        let job = out.fires.pop().expect("문구가 가라앉으면 보낸다");
        complete(&mut rt, &job, Err("input-blocked"));
        assert_eq!(rt.targets[0].clock.fail_streak, 1);
        let mut retried = None;
        for now in (4_000..=3_500 + 120_000).step_by(500) {
            let mut tick = Outbox::default();
            step_rule(&mut rt, &live, &after, now, &mut tick);
            if !tick.fires.is_empty() {
                retried = Some(now);
                break;
            }
        }
        assert_eq!(
            retried,
            Some(3_500 + decide::BACKOFF_BASE_MS),
            "쉬는 시간 뒤 다시 한다"
        );

        // N분마다: 미룬 보냄은 다음 틱에 다시 가린다(다음 주기까지 기다리지 않는다).
        let mut every = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        every.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 600_000,
        };
        every.rule.spec.max_fires = None;
        let mut out = Outbox::default();
        step_rule(&mut every, &live, &HashMap::new(), 0, &mut out);
        step_rule(&mut every, &live, &HashMap::new(), 600_000, &mut out);
        let job = out.fires.pop().expect("주기가 되면 보낸다");
        complete(&mut every, &job, Err(DEFERRED));
        let mut out = Outbox::default();
        step_rule(&mut every, &live, &HashMap::new(), 600_500, &mut out);
        assert_eq!(out.fires.len(), 1, "미룬 차례를 다시 한다");
        // 닿으면 그 시각부터 다음 주기다.
        let job = out.fires.pop().unwrap();
        complete(&mut every, &job, Ok(()));
        assert_eq!(every.targets[0].clock.next_every_at, 600_500 + 600_000);
    }

    /// 이미 대기 중인 에이전트는 감시 시작부터 출력 안정 시간을 기다린다.
    /// 사용자가 쓰다 만 입력은 위임 규칙을 추가로 보류하지 않는다.
    #[test]
    fn a_leftover_draft_does_not_hold_a_delegated_rule() {
        let id = SessionId::generate();
        let mut live = vec![terminal(&id, Some("claude"))];
        live[0].agent_status = Some("idle".into());
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::AgentDone;
        let facts = HashMap::from([(
            id.clone(),
            WatchFacts {
                turn_signal_seen: true,
                turn_started_ms: Some(100),
                turn_ended_ms: Some(1_000),
                last_user_input_ms: Some(9_000),
                line_dirty: true,
                ..WatchFacts::default()
            },
        )]);
        let mut out = Outbox::default();
        let attached_at = 10_000;
        let due_at = attached_at + decide::OUTPUT_SETTLE_MS;
        step_rule(&mut rt, &live, &facts, attached_at, &mut out);
        assert_eq!(rt.targets[0].next_fire_mono, Some(due_at));
        assert!(out.fires.is_empty());
        step_rule(&mut rt, &live, &facts, due_at - 1, &mut out);
        assert!(out.fires.is_empty());
        step_rule(&mut rt, &live, &facts, due_at, &mut out);
        assert_eq!(out.fires.len(), 1, "출력 안정 직후 위임 규칙을 실행한다");
        assert!(!out
            .events
            .iter()
            .any(|e| e.change == AutomationChange::Held));
        for now in [14_500, 15_000, 60_000, 60_500] {
            step_rule(&mut rt, &live, &facts, now, &mut out);
        }
        assert_eq!(out.fires.len(), 1, "전송 중에는 중복 실행하지 않는다");
    }

    /// 모든 터미널 규칙: 멈춤 문구로 끝난 터미널에서 Claude를 나갔다가 한참 뒤(또는 곧바로)
    /// 새로 띄우면 새 대상이다. 같은 프로세스가 잠깐 빠졌던 것만 되살린다.
    #[test]
    fn a_new_agent_session_in_the_same_pane_starts_fresh() {
        let id = SessionId::generate();
        let mut rt = rule(AutomationTarget::All);
        rt.rule.spec.agents = Some(Vec::new());
        let claude = |pid: u32| {
            let mut live = vec![terminal(&id, Some("claude"))];
            live[0].agent_pid = Some(pid);
            live
        };
        let shell = vec![terminal(&id, None)];
        let done = HashMap::from([(
            id.clone(),
            WatchFacts {
                scan_text: "finished.\nALL DONE\n".into(),
                ..WatchFacts::default()
            },
        )]);
        let mut out = Outbox::default();
        step_rule(&mut rt, &claude(100), &HashMap::new(), 1_000, &mut out);
        step_rule(&mut rt, &claude(100), &done, 2_000, &mut out);
        assert_eq!(rt.targets[0].reason, Some("stop-phrase"));
        // 깜빡임(같은 프로세스): 끝난 것은 끝난 그대로.
        step_rule(&mut rt, &shell, &HashMap::new(), 2_500, &mut out);
        step_rule(&mut rt, &claude(100), &HashMap::new(), 3_000, &mut out);
        assert_eq!(rt.targets[0].reason, Some("stop-phrase"));
        // 나갔다가 20분 뒤 새로 띄웠다.
        step_rule(&mut rt, &shell, &HashMap::new(), 4_000, &mut out);
        step_rule(&mut rt, &shell, &HashMap::new(), 1_204_000, &mut out);
        assert!(rt.parked.is_empty(), "오래 빠진 진행은 버린다");
        step_rule(&mut rt, &claude(200), &HashMap::new(), 1_205_000, &mut out);
        assert_ne!(rt.targets[0].phase, AutomationTargetPhase::Done);
        // 곧바로 다시 띄워도(다른 프로세스) 새 대상이다.
        step_rule(&mut rt, &claude(200), &done, 1_206_000, &mut out);
        assert_eq!(rt.targets[0].reason, Some("stop-phrase"));
        step_rule(&mut rt, &shell, &HashMap::new(), 1_206_500, &mut out);
        step_rule(&mut rt, &claude(300), &HashMap::new(), 1_207_000, &mut out);
        assert_ne!(rt.targets[0].phase, AutomationTargetPhase::Done);
        // 틱 사이에 바뀌어 빠진 것을 못 봤어도 새 대상이다.
        step_rule(&mut rt, &claude(300), &done, 1_208_000, &mut out);
        step_rule(&mut rt, &claude(400), &HashMap::new(), 1_208_500, &mut out);
        assert_ne!(rt.targets[0].phase, AutomationTargetPhase::Done);
    }

    /// AI가 쓰는 규칙: 정할 때는 글 없이 재료(목표·CLI·지난 지시)만 싣고, 쓰기 스레드가
    /// 받아 온 글을 보낸 것으로 세고 기억한다. 부르지 못하면 그 이유를 보이며 쉬었다
    /// 다시 하고, DONE은 그 터미널을 끝낸다.
    /// 쓰기 중에 AI CLI가 바뀌면 그 복구 작업만 끝낸 뒤 새 CLI를 새 대상으로 붙인다.
    /// 새 PID를 진행 중 대상에 미리 덮어쓰면 교체를 놓쳐 이전 대화의 횟수·시계가 새 CLI에 이어진다.
    #[test]
    fn an_agent_replaced_during_a_send_starts_fresh_after_the_old_job_finishes() {
        let id = SessionId::generate();
        let mut rt = rule(AutomationTarget::All);
        rt.rule.spec.agents = Some(Vec::new());
        rt.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 60_000,
        };
        rt.rule.spec.max_fires = None;
        rt.rule.spec.stop_phrase = None;
        let claude = |pid: u32| {
            let mut live = vec![terminal(&id, Some("claude"))];
            live[0].agent_pid = Some(pid);
            live
        };
        let mut out = Outbox::default();
        step_rule(&mut rt, &claude(100), &HashMap::new(), 1_000, &mut out);
        step_rule(&mut rt, &claude(100), &HashMap::new(), 61_000, &mut out);
        let job = out.fires.pop().expect("이전 CLI의 복구 작업");
        let old_generation = job.generation;

        sync_targets(&mut rt, &claude(200), 62_000, &mut out);
        assert_eq!(
            rt.targets[0].agent_pid,
            Some(100),
            "진행 중 작업의 PID는 바꾸지 않는다"
        );
        assert_eq!(rt.targets[0].generation, old_generation);

        {
            let RuleRt { rule, targets, .. } = &mut rt;
            apply_fire_result(rule, &mut targets[0], &job, Ok(()), None, &mut out);
        }
        sync_targets(&mut rt, &claude(200), 63_000, &mut out);
        assert_eq!(rt.targets[0].agent_pid, Some(200));
        assert_ne!(rt.targets[0].generation, old_generation);
        assert_eq!(
            rt.targets[0].fires, 0,
            "새 CLI는 이전 복구 횟수를 잇지 않는다"
        );
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        assert!(rt.targets[0].fire_state == FireState::Idle);
        assert_eq!(rt.targets[0].clock.next_every_at, 123_000);
    }

    #[test]
    fn an_ai_writer_rule_sends_what_the_ai_wrote_and_obeys_done() {
        use term_contracts::automation::AutomationWriter;
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 60_000,
        };
        rt.rule.spec.text = String::new();
        rt.rule.spec.writer = Some(AutomationWriter {
            suggest_commits: None,
            delegate_commits: None,
            policy: None,
            goal: "Ship the importer".into(),
            continuous: None,
        });
        rt.rule.spec.max_fires = Some(5);
        rt.rule.spec.stop_phrase = None;
        assert!(rt.rule.spec.validate().is_ok());
        let no_facts = HashMap::new();
        step_rule(&mut rt, &live, &no_facts, 0, &mut Outbox::default());
        let decide = |rt: &mut RuleRt, now: u64| {
            let mut out = Outbox::default();
            step_rule(rt, &live, &no_facts, now, &mut out);
            out.fires.pop()
        };
        let finish = |rt: &mut RuleRt, job: &FireJob, outcome: FireOutcome| {
            let mut out = Outbox::default();
            {
                let RuleRt { rule, targets, .. } = &mut *rt;
                apply_outcome(
                    rule,
                    &mut targets[0],
                    job,
                    outcome,
                    job.decided_at,
                    &mut out,
                );
            }
            maybe_end(rt, &mut out);
            out.events
        };

        let job = decide(&mut rt, 60_000).expect("due");
        assert_eq!(job.text, "", "AI가 쓴다");
        let ai = job.writer.as_ref().unwrap();
        assert_eq!(
            (
                ai.goal.as_str(),
                ai.agent.as_deref(),
                ai.fires,
                ai.max_fires
            ),
            ("Ship the importer", Some("codex"), 0, Some(5))
        );
        assert!(ai.sent.is_empty());
        assert_eq!(rt.targets[0].state(60_000, 0).in_flight, Some(true));
        assert_eq!(
            rt.targets[0].state(60_000, 0).reason_code.as_deref(),
            Some(AI_WRITING)
        );

        // 받아 온 글을 보냈다 — 세고, 기록에 그 글을 남기고, 다음 부름에 주려고 기억한다.
        let events = finish(
            &mut rt,
            &job,
            FireOutcome {
                written: Some("Write the parser".into()),
                ..FireOutcome::of(Ok(()))
            },
        );
        assert_eq!((rt.targets[0].fires, rt.targets[0].reason), (1, None));
        assert_eq!(rt.targets[0].state(60_000, 0).in_flight, None);
        assert_eq!(&*rt.targets[0].ai_sent[0].text, "Write the parser");
        assert!(events.iter().any(|e| e.change == AutomationChange::Fired
            && e.text.as_deref() == Some("Write the parser")));

        // 부르지 못했다 — 이유를 실패로 남기고, 쉬는 동안에도 그 이유를 보인다.
        let job = decide(&mut rt, 120_000).expect("due");
        assert_eq!(
            &*job.writer.as_ref().unwrap().sent[0].text,
            "Write the parser"
        );
        let events = finish(
            &mut rt,
            &job,
            FireOutcome {
                detail: Some("HTTP 503 Service Unavailable: overloaded".into()),
                ..FireOutcome::of(Err(AI_ERROR))
            },
        );
        let failed = events
            .iter()
            .find(|e| e.change == AutomationChange::Failed)
            .unwrap();
        assert_eq!(failed.reason_code.as_deref(), Some(AI_ERROR));
        assert_eq!(
            failed.detail.as_deref(),
            Some("HTTP 503 Service Unavailable: overloaded")
        );
        assert_eq!(failed.text, None, "보낼 글을 받지 못했다");
        assert!(
            decide(&mut rt, 121_000).is_none(),
            "곧바로 다시 부르지 않는다"
        );
        let waiting = rt.targets[0].state(121_000, 0);
        assert_eq!(waiting.reason_code.as_deref(), Some(AI_ERROR));
        assert_eq!(
            waiting.detail.as_deref(),
            Some("HTTP 503 Service Unavailable: overloaded")
        );
        let retry_at = rt.targets[0].next_fire_mono.expect("retry time");

        // 다시 부르는 동안에는 지난 실패를 싣지 않는다(지난 지시는 기억한 채).
        // DONE이면 그 터미널을 끝내고 규칙을 마친다.
        let job = decide(&mut rt, retry_at).expect("retried");
        assert_eq!(rt.targets[0].state(retry_at, 0).detail, None);
        assert_eq!(job.writer.as_ref().unwrap().fires, 1);
        let events = finish(
            &mut rt,
            &job,
            FireOutcome {
                detail: Some("all tests pass".into()),
                ..FireOutcome::of(Err(AI_DONE))
            },
        );
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Done);
        assert_eq!(rt.targets[0].fires, 1, "끝낸 것은 보낸 것이 아니다");
        assert!(events
            .iter()
            .any(|e| e.change == AutomationChange::TargetDone
                && e.reason_code.as_deref() == Some(AI_DONE)
                && e.detail.as_deref() == Some("all tests pass")));
        assert_eq!(rt.rule.status, AutomationStatus::Ended);
        assert_eq!(rt.rule.ended_reason.as_deref(), Some("completed"));
    }

    #[test]
    fn removed_ai_failure_is_ignored_while_other_success_and_partial_input_are_kept() {
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                *engine() = None;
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
        let _reset = Reset;
        let removed = SessionId::generate();
        let retained = SessionId::generate();
        let partial = SessionId::generate();
        let live = vec![
            terminal(&removed, Some("codex")),
            terminal(&retained, Some("codex")),
            terminal(&partial, Some("codex")),
        ];
        let mut rt = ai_rule(&removed);
        rt.rule.spec.target = AutomationTarget::Sessions {
            session_ids: vec![removed.clone(), retained.clone(), partial.clone()],
        };
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 0, &mut out);
        step_rule(&mut rt, &live, &HashMap::new(), 60_000, &mut out);
        assert_eq!(out.fires.len(), 3);
        let mut jobs = out.fires;
        let removed_job = jobs.remove(
            jobs.iter()
                .position(|job| job.session_id == removed)
                .unwrap(),
        );
        let retained_job = jobs.remove(
            jobs.iter()
                .position(|job| job.session_id == retained)
                .unwrap(),
        );
        let partial_job = jobs.pop().unwrap();
        *engine() = Some(Engine {
            rules: vec![rt],
            ..Engine::default()
        });

        complete_fire(
            &state,
            &retained_job,
            FireOutcome {
                result: Err(CLI_DRAFT),
                written: Some("valid instruction".into()),
                ..FireOutcome::of(Ok(()))
            },
        );
        {
            let mut guard = engine();
            let rt = &mut guard.as_mut().unwrap().rules[0];
            let mut edited = rt.rule.spec.clone();
            edited.target = AutomationTarget::Sessions {
                session_ids: vec![retained.clone()],
            };
            rt.edit_spec(edited, 60_001);
            assert_eq!(rt.targets.len(), 1);
            assert_eq!(rt.targets[0].reason, Some(CLI_DRAFT));
        }

        complete_fire(
            &state,
            &removed_job,
            FireOutcome {
                result: Err(AI_ERROR),
                detail: Some("obsolete AI failure".into()),
                ..FireOutcome::of(Ok(()))
            },
        );
        complete_fire(
            &state,
            &partial_job,
            FireOutcome {
                result: Err("left-unsent"),
                written: Some("partially entered".into()),
                ..FireOutcome::of(Ok(()))
            },
        );
        let guard = engine();
        let engine = guard.as_ref().unwrap();
        assert!(engine
            .history
            .iter()
            .any(|event| event.session_id.as_ref() == Some(&retained)
                && event.reason_code.as_deref() == Some(CLI_DRAFT)
                && event.text.as_deref() == Some("valid instruction")));
        assert!(!engine
            .history
            .iter()
            .any(|event| event.session_id.as_ref() == Some(&removed)
                && event.change == AutomationChange::Failed));
        assert!(engine
            .history
            .iter()
            .any(|event| event.session_id.as_ref() == Some(&partial)
                && event.reason_code.as_deref() == Some("left-unsent")
                && event.text.as_deref() == Some("partially entered")));
        assert!(engine.drafted.contains_key(&retained));
        assert_eq!(engine.rules[0].targets[0].reason, Some(CLI_DRAFT));
    }

    /// `every` 1분마다 AI가 쓰는 규칙(터미널 하나, Codex)과 그 대상을 세운다.
    #[test]
    fn a_draft_from_a_removed_target_is_not_recorded_or_left_pending() {
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                *engine() = None;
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
        let _reset = Reset;
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).expect("old writer job");
        let mut edited = rt.rule.spec.clone();
        edited.writer.as_mut().unwrap().goal = "fresh goal".into();
        rt.edit_spec(edited, 60_001);
        assert!(
            rt.targets.is_empty(),
            "the edited target removed the old generation"
        );
        *engine() = Some(Engine {
            rules: vec![rt],
            ..Engine::default()
        });

        complete_fire(
            &state,
            &job,
            FireOutcome {
                result: Err(CLI_DRAFT),
                written: Some("obsolete-instruction".into()),
                ..FireOutcome::of(Ok(()))
            },
        );

        let guard = engine();
        let engine = guard.as_ref().unwrap();
        assert!(
            !engine
                .history
                .iter()
                .any(|event| { event.text.as_deref() == Some("obsolete-instruction") }),
            "the removed target's old instruction must not become a visible event"
        );
        assert!(!engine.drafted.contains_key(&id));
    }

    fn ai_rule(id: &SessionId) -> RuleRt {
        use term_contracts::automation::AutomationWriter;
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 60_000,
        };
        rt.rule.spec.text = String::new();
        rt.rule.spec.writer = Some(AutomationWriter {
            suggest_commits: None,
            delegate_commits: None,
            policy: None,
            goal: "Ship the importer".into(),
            continuous: None,
        });
        rt.rule.spec.stop_phrase = None;
        assert!(rt.rule.spec.validate().is_ok());
        rt
    }

    #[test]
    fn an_ai_writer_waits_for_a_working_agent_without_starting_a_job_every_tick() {
        for trigger in [
            AutomationTrigger::Every {
                interval_ms: 60_000,
            },
            AutomationTrigger::Idle { quiet_ms: 10_000 },
        ] {
            for (status, reason) in [("busy", "agent-busy"), ("waiting", "agent-waiting")] {
                let id = SessionId::generate();
                let mut live = vec![terminal(&id, Some("claude"))];
                live[0].agent_status = Some(status.into());
                let mut rt = ai_rule(&id);
                rt.rule.spec.trigger = trigger.clone();
                rt.rule.spec.full_access = Some(true);
                assert!(ai_step(&mut rt, &live, 0).is_none());
                for now in [60_000, 60_500, 61_000] {
                    assert!(ai_step(&mut rt, &live, now).is_none(), "{status} {now}");
                    assert_eq!(rt.targets[0].reason, Some(reason));
                    assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
                }
                // 차례가 끝나면 스스로 이어 간다.
                live[0].agent_status = Some("idle".into());
                assert!(ai_step(&mut rt, &live, 61_500).is_some());
            }
        }
    }

    #[test]
    fn full_access_on_a_protected_rule_also_waits_for_a_working_agent() {
        // 화면은 "모든 AI CLI" 대상의 AI 규칙을 보호로 저장한다 — FULL ACCESS를 켜도 그 값은 남는다.
        let id = SessionId::generate();
        let mut live = vec![terminal(&id, Some("claude"))];
        live[0].agent_status = Some("busy".into());
        let mut rt = ai_rule(&id);
        rt.rule.spec.protected = Some(true);
        rt.rule.spec.full_access = Some(true);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        for now in [60_000, 60_500] {
            assert!(ai_step(&mut rt, &live, now).is_none(), "{now}");
            assert_eq!(rt.targets[0].reason, Some("agent-busy"));
        }
        live[0].agent_status = Some("idle".into());
        assert!(ai_step(&mut rt, &live, 61_000).is_some());
    }

    fn ai_step(rt: &mut RuleRt, live: &[Live], now: u64) -> Option<FireJob> {
        let mut out = Outbox::default();
        step_rule(rt, live, &HashMap::new(), now, &mut out);
        out.fires.pop()
    }

    #[test]
    fn only_a_recorded_budget_pause_can_recover_on_upgrade() {
        let mut rt = ai_rule(&SessionId::generate());
        rt.rule.spec.target = AutomationTarget::All;
        let mut out = Outbox::default();
        pause_for_budget(&mut rt, &mut out);
        assert!(!legacy_budget_pause(&rt.rule, &out.events));
        rt.rule.spec.full_access = Some(true);
        assert!(legacy_budget_pause(&rt.rule, &out.events));
        assert!(!legacy_budget_pause(&rt.rule, &[]));
        out.event(&rt.rule, AutomationChange::Updated, None, None, None);
        out.events.reverse();
        assert!(!legacy_budget_pause(&rt.rule, &out.events));
    }

    #[test]
    fn full_access_ignores_old_shared_budgets_and_legacy_commit_approval_settings() {
        let dir = tempfile::tempdir().unwrap();
        let store = providers::Store::open(dir.path());
        let id = SessionId::generate();
        let live = [
            terminal(&id, Some("codex")),
            terminal(&SessionId::generate(), Some("claude")),
        ];
        let mut rt = ai_rule(&id);
        rt.rule.spec.target = AutomationTarget::All;
        rt.rule.spec.full_access = Some(true);
        rt.rule.spec.submit = false;
        rt.rule.spec.writer.as_mut().unwrap().delegate_commits = Some(false);
        store.set_remaining(&rt.rule.rule_id, 0);
        let tick = |rt: &mut RuleRt, now| {
            let mut out = Outbox::default();
            step_routed(
                rt,
                &live,
                &HashMap::new(),
                now,
                &mut out,
                None,
                store.lock().as_ref(),
            );
            out
        };
        assert!(tick(&mut rt, 0).fires.is_empty());
        let out = tick(&mut rt, 60_000);
        assert_eq!(rt.rule.status, AutomationStatus::Active);
        assert_eq!(out.fires.len(), 2);
        assert!(out.fires.iter().all(|job| job.full_access
            && job.submit
            && job.writer.as_ref().unwrap().suggest_commits));
        for (target, job) in rt.targets.iter_mut().zip(&out.fires) {
            apply_outcome(
                &rt.rule,
                target,
                job,
                FireOutcome::of(Ok(())),
                60_100,
                &mut Outbox::default(),
            );
        }
        pause_for_budget(&mut rt, &mut Outbox::default());
        assert_eq!(tick(&mut rt, 120_000).fires.len(), 2);
        rt.pause().unwrap();
        assert!(tick(&mut rt, 180_000).fires.is_empty());
        assert_eq!(rt.rule.status, AutomationStatus::Paused);
    }

    #[test]
    fn exhausted_ai_budget_pauses_the_whole_rule_until_manual_resume() {
        let dir = tempfile::tempdir().unwrap();
        let store = providers::Store::open(dir.path());
        let id = SessionId::generate();
        let mut rt = ai_rule(&id);
        rt.rule.spec.target = AutomationTarget::All;
        rt.rule.spec.max_fires = None;
        let mut live = vec![terminal(&id, Some("codex"))];
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        store.set_remaining(&job.rule_id, 0);
        let tick = |rt: &mut RuleRt, live: &[Live], now| {
            let mut out = Outbox::default();
            step_routed(
                rt,
                live,
                &HashMap::new(),
                now,
                &mut out,
                None,
                store.lock().as_ref(),
            );
            out
        };
        live.push(terminal(&SessionId::generate(), Some("codex")));
        assert!(tick(&mut rt, &live, 60_010).fires.is_empty());
        assert!(rt.targets[0].in_flight());
        ai_finish(&mut rt, &job, FireOutcome::of(Err(AI_ERROR)), 60_100);
        let out = tick(&mut rt, &live, 180_000);
        assert!(out.fires.is_empty());
        assert_eq!(out.persist.len(), 1);
        assert_eq!(rt.rule.status, AutomationStatus::Paused);
        assert!(out.events.iter().any(|event| {
            event.change == AutomationChange::Paused
                && event.reason_code.as_deref() == Some("ai-budget")
        }));

        // 새 터미널, 공급자 변경, 할당량 재확인 시각 모두 예산을 되살리지 않는다.
        live.push(terminal(&SessionId::generate(), Some("codex")));
        let mut changes = Outbox::default();
        reconnect_rules(std::slice::from_mut(&mut rt), 200_000, &mut changes);
        assert!(changes.events.is_empty());
        let later = tick(&mut rt, &live, 180_000 + QUOTA_RETRY_MS);
        assert!(later.fires.is_empty() && later.persist.is_empty());
        let rule = snapshot(&rt, 0, 0);
        assert_eq!(rule.targets.len(), 3);
        for target in rule.targets {
            assert_eq!(target.phase, AutomationTargetPhase::Paused);
            assert_eq!(target.reason_code.as_deref(), Some("ai-budget"));
            assert_eq!(target.next_fire_at_ms, None);
            assert_eq!(target.fires, 0);
        }
        let now = 200_000 + QUOTA_RETRY_MS;
        resume(&mut rt, now);
        store
            .renew(store.lock().as_mut().unwrap(), &rt.rule.rule_id)
            .unwrap();
        assert_eq!(tick(&mut rt, &live, now + 60_000).fires.len(), 3);
    }

    #[test]
    fn editing_while_writing_fences_the_reply_until_one_review_decision() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        let mut engine = Engine {
            rules: vec![rt],
            ..Engine::default()
        };
        let mut spec = engine.rules[0].rule.spec.clone();
        spec.name = "renamed".into();
        let mut out = Outbox::default();
        edit_with_fence(&mut engine.rules[0], spec, &live, 60_001, &mut out);
        assert!(!engine.wants_fire(&job, 60_002, 0));
        let rt = &mut engine.rules[0];
        complete(rt, &job, Err(DEFERRED));
        resume(rt, 60_003);
        assert!(ai_step(rt, &live, 130_000).is_none());
        assert_eq!(rt.targets[0].fires, 0);
        assert_eq!(rt.targets[0].reason, Some(EDIT_REVIEW));
        let apply = AutomationAction::RecomposeEdited;
        resolve_edited_target(rt, &id, apply, 130_001).unwrap();
        assert!(resolve_edited_target(rt, &id, apply, 130_002).is_err());
        // 다시 작성하기로 했어도 다음 틱 전에 저장하면 예약까지 무효화한다.
        let mut spec = rt.rule.spec.clone();
        spec.writer.as_mut().unwrap().goal = "edited again".into();
        edit_with_fence(rt, spec, &live, 130_003, &mut out);
        resolve_edited_target(rt, &id, AutomationAction::CancelEdited, 130_004).unwrap();
        assert!(resolve_edited_target(rt, &id, apply, 130_005).is_err());
        assert!(ai_step(rt, &live, 200_000).is_none());
        assert_eq!(rt.targets[0].reason, Some(EDIT_CANCELLED));
    }

    #[test]
    fn repeat_policy_scopes_exact_text_and_expires_by_reason() {
        use term_contracts::automation::AutomationFeedback::*;
        let id = SessionId::generate();
        let live = [terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        rt.rule.spec.protected = Some(true);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        let mut out = Outbox::default();
        out.event(
            &rt.rule,
            AutomationChange::Updated,
            Some(&id),
            Some("rejected"),
            Some("exact"),
        );
        let mut e = out.events.pop().unwrap();
        e.at_ms = 123;
        e.audit = Some(history::proposal(&rt.rule, &job));
        let mut entries = VecDeque::from([e]);
        for (reason, minutes) in [
            (None, 10),
            (Some(WrongContext), 60),
            (Some(Duplicate), 1440),
            (Some(AlreadyDone), 1440),
            (Some(Unsafe), 1440),
        ] {
            entries[0].audit.as_mut().unwrap().feedback = reason;
            let expires = 123 + minutes * 60_000;
            assert!(quality::repeated(&entries, &job, "exact", expires - 1));
            assert!(!quality::repeated(&entries, &job, "exact", expires));
        }
        assert!(!quality::repeated(&entries, &job, "exact ", 124));
        entries[0].text = Some("Check the CSV header".into());
        assert_eq!(
            quality::hold_ms(&entries, &job, "Please verify CSV header again!", 124),
            Some(24 * 3_600_000 - 1)
        );
        assert!(!quality::repeated(&entries, &job, "Check CSV quoting", 124));
        entries[0].text = Some("src/Parser.rs 수정해 줘".into());
        assert!(quality::repeated(
            &entries,
            &job,
            "src/Parser.rs 고쳐주세요",
            124
        ));
        assert!(!quality::repeated(
            &entries,
            &job,
            "src/parser.rs 수정해 줘",
            124
        ));
        entries[0].text = Some("git status".into());
        assert!(!quality::repeated(&entries, &job, "Git status", 124));
        entries[0].text = Some("exact".into());
        entries[0].audit.as_mut().unwrap().submit = !job.submit;
        assert!(!quality::repeated(&entries, &job, "exact", 124));
        entries[0].audit.as_mut().unwrap().submit = job.submit;
        entries[0].session_id = Some(SessionId::generate());
        assert!(!quality::repeated(&entries, &job, "exact", 124));
        entries[0].session_id = Some(id);
        for masked in ["[redacted]", "API_KEY=test"] {
            entries[0].text = Some(masked.into());
            assert!(!quality::repeated(&entries, &job, masked, 124));
        }
        // `…`로 끝나는 새 후보도 같은 글이면 억제한다 — 후보에서 통째로 빼면 거절한 글이
        // 다시 나갈 수 있다. 잘림 표식은 기록 쪽 어림 비교에만 쓴다.
        entries[0].text = Some("exact…".into());
        assert!(quality::repeated(&entries, &job, "exact…", 124));
        assert!(!quality::repeated(&entries, &job, "git status", 124));
        entries[0].text = Some("exact".into());
        let mut approved = entries[0].clone();
        approved.reason_code = Some("approved".into());
        entries.push_front(approved);
        assert!(!quality::repeated(&entries, &job, "exact", 124));
    }

    #[test]
    fn ai_writer_does_not_call_provider_without_a_terminal_actor() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let session = SessionId::generate();
        let live = [terminal(&session, None)];
        let mut rule = ai_rule(&session);
        assert!(ai_step(&mut rule, &live, 0).is_none());
        let job = ai_step(&mut rule, &live, 60_000).expect("AI job");
        assert!(job.writer.is_some());
        assert!(actor_for(&state, &job.workload_id).is_none());
        let mut calls = 0;
        let outcome = run_job_with(&state, &job, |_, _, _| {
            calls += 1;
            Ok(("an instruction".into(), None))
        });
        assert_eq!(
            calls, 0,
            "an unavailable terminal must not trigger an AI request"
        );
        assert_eq!(outcome.result, Err("session-gone"));
    }

    #[test]
    fn simultaneous_manual_and_interval_triggers_share_one_ai_job_after_reconnect() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        let mut out = Outbox::default();
        assert!(ai_step(&mut rt, &live, 0).is_none());

        let due = rt.targets[0].clock.next_every_at;
        for _ in 0..2 {
            fire_now_targets(&mut rt, &live, due, &mut out, None, None).unwrap();
        }
        step_rule(&mut rt, &live, &HashMap::new(), due, &mut out);
        assert_eq!(out.fires.len(), 1);
        let job = out.fires.pop().unwrap();
        reconnect_rules(std::slice::from_mut(&mut rt), due + 1, &mut out);
        let writing = fire_now_targets(&mut rt, &live, due + 1, &mut out, None, None).unwrap_err();
        assert_eq!(reason_of(&writing), "automation_no_ready_target");
        assert!(ai_step(&mut rt, &live, due + 500).is_none());

        complete(&mut rt, &job, Ok(()));
        assert_eq!(rt.targets[0].fires, 1);
        assert!(ai_step(&mut rt, &live, due + 59_999).is_none());
        assert!(ai_step(&mut rt, &live, due + 60_000).is_some());
    }

    #[test]
    fn interrupted_ai_input_blocks_other_rules_until_the_line_is_cleared() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        let mut engine = Engine {
            rules: vec![rt],
            ..Engine::default()
        };
        engine.unsent_lines.insert(id.clone(), 60_001);
        assert!(!engine.wants_fire(&job, 60_002, 0));

        let mut other = ai_rule(&id);
        assert!(ai_step(&mut other, &live, 0).is_none());
        for (input, dirty, blocked) in [
            (60_000, false, true),
            (60_003, true, true),
            (60_004, false, false),
        ] {
            let mut out = Outbox::default();
            let facts = HashMap::from([(
                id.clone(),
                WatchFacts {
                    last_user_input_ms: Some(input),
                    line_dirty: dirty,
                    ..WatchFacts::default()
                },
            )]);
            engine.check_unsent_lines(&facts, &mut out);
            step_rule(&mut other, &live, &facts, 70_000, &mut out);
            assert!(out.fires.is_empty());
            assert_eq!(other.targets[0].reason == Some("left-unsent"), blocked);
            assert_eq!(engine.unsent_lines.contains_key(&id), blocked);
        }
        assert!(ai_step(&mut other, &live, 130_000).is_some());
    }

    #[test]
    fn latest_ai_request_owns_the_session_even_when_the_target_generation_is_reused() {
        let id = SessionId::generate();
        let other = SessionId::generate();
        let live = [terminal(&id, None)];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let mut engine = Engine::default();
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 60_000, &mut out);
        engine.commit(&mut out);
        let first = out.fires.pop().unwrap();
        let shown = latest_generation(&engine.latest_ai, [&other, &id].into_iter());
        assert!(
            check_fire_generation(&engine.latest_ai, &[id.clone(), other.clone()], &shown).is_ok()
        );
        complete(&mut rt, &first, Ok(()));
        step_rule(&mut rt, &live, &HashMap::new(), 130_000, &mut out);
        engine.commit(&mut out);
        let second = out.fires.pop().unwrap();
        engine.rules.push(rt);
        assert_eq!(first.generation, second.generation);
        assert!(engine.superseded(&first));
        let mut notice = Outbox::default();
        engine.notify_superseded(&first, &mut notice);
        assert_eq!(notice.events.len(), 1);
        assert_eq!(
            notice.events[0].reason_code.as_deref(),
            Some("ai-request-superseded")
        );
        assert!(notice.events[0].text.is_none() && notice.events[0].detail.is_none());
        assert!(!engine.wants_fire(&first, 130_001, 0));
        assert!(engine.wants_fire(&second, 130_001, 0));
        let error =
            check_fire_generation(&engine.latest_ai, &[other.clone(), id], &shown).unwrap_err();
        assert_eq!(reason_of(&error), "automation_request_superseded");
        assert!(check_fire_generation(&engine.latest_ai, &[other], "0").is_ok());
    }

    #[test]
    fn pending_approval_cannot_follow_a_disconnected_or_closed_terminal() {
        let dir = tempfile::tempdir().unwrap();
        let id = SessionId::generate();
        let (session, _journal, _) =
            crate::sessions::journal_release_tests::session_entry(dir.path(), &id);
        let live = [terminal(&id, Some("codex"))];
        let writer = ViewId::generate();
        let capture = || {
            AiTurn::capture(
                &session,
                AiRequest::default(),
                shell::Incarnation::default(),
                || 0,
            )
        };
        for accepted in [false, true] {
            *session.owner_view.lock().unwrap() = Some(writer.clone());
            let mut rt = ai_rule(&id);
            rt.rule.spec.protected = Some(true);
            assert!(ai_step(&mut rt, &live, 0).is_none());
            let job = ai_step(&mut rt, &live, 60_000).unwrap();
            let mut out = Outbox::default();
            apply_outcome(
                &rt.rule,
                &mut rt.targets[0],
                &job,
                FireOutcome {
                    review_draft: Some(draft::Draft::capture(&capture())),
                    written: Some("local review".into()),
                    ..FireOutcome::of(Err(AI_APPROVAL))
                },
                60_001,
                &mut out,
            );
            let token = rt.targets[0].state(60_002, 0).review_id.unwrap();
            let approve = |rt: &mut RuleRt, out: &mut Outbox| {
                review_target(
                    rt,
                    &id,
                    &token,
                    AutomationAction::Approve,
                    &HashMap::new(),
                    out,
                )
            };
            let mut engine = Engine {
                rules: vec![rt],
                ..Engine::default()
            };
            let rt = &mut engine.rules[0];
            if accepted {
                approve(rt, &mut out).unwrap();
            }
            *session.owner_view.lock().unwrap() = None;
            if !accepted {
                assert!(approve(rt, &mut out).is_err());
            }
            *session.epoch.lock().unwrap() = uuid::Uuid::new_v4().to_string();
            *session.owner_view.lock().unwrap() = Some(writer.clone());
            if accepted {
                let delivery = out.fires.pop().unwrap();
                assert!(!delivery.writer.as_ref().unwrap().owns_turn(&capture()));
                engine.cancel_session(&id);
                assert!(!engine.wants_fire(&delivery, 60_003, 0));
                complete(&mut engine.rules[0], &delivery, Err(DEFERRED));
            } else {
                assert_eq!(rt.targets[0].state(60_003, 0).draft_stale, Some(true));
                assert!(approve(rt, &mut out).is_err());
                engine.cancel_session(&id);
                assert!(approve(&mut engine.rules[0], &mut out).is_err());
            }
            let closed = engine.rules[0].targets[0].state(60_004, 0);
            assert!(closed.pending_text.is_none() && closed.review_id.is_none());
            assert_eq!(closed.fires, 0);
            assert!(out.fires.is_empty());
        }
    }

    #[test]
    fn queued_ai_send_does_not_inherit_a_reconnected_writers_epoch() {
        let dir = tempfile::tempdir().unwrap();
        let id = SessionId::generate();
        let (session, _journal, _) =
            crate::sessions::journal_release_tests::session_entry(dir.path(), &id);
        let live = [terminal(&id, None)];
        let mut rt = ai_rule(&id);
        let mut out = Outbox::default();
        let writer = ViewId::generate();
        *session.owner_view.lock().unwrap() = Some(writer.clone());
        fire_now_targets(&mut rt, &live, 1_000, &mut out, None, None).unwrap();
        rt.targets[0].armed_owner = Some(WriterLease::capture(&session));
        let capture = || {
            AiTurn::capture(
                &session,
                AiRequest::default(),
                shell::Incarnation::default(),
                || 0,
            )
        };
        let original = capture();
        *session.owner_view.lock().unwrap() = None;
        let detached = capture();
        *session.epoch.lock().unwrap() = "reconnected".into();
        *session.owner_view.lock().unwrap() = Some(writer);
        // ID 없는 중복 요청도 예약을 새 writer에게 넘기지 않는다.
        fire_now_targets(&mut rt, &live, 1_001, &mut out, None, None).unwrap();
        let job = ai_step(&mut rt, &live, 5_000).unwrap();
        let ai = job.writer.unwrap();
        assert!(ai.owns_turn(&original));
        assert!(!ai.owns_turn(&detached));
        assert!(!ai.owns_turn(&capture()));
    }

    #[test]
    fn ai_turn_requires_the_original_writer_even_after_reattach() {
        let dir = tempfile::tempdir().unwrap();
        let (session, _journal, _) = crate::sessions::journal_release_tests::session_entry(
            dir.path(),
            &SessionId::generate(),
        );
        let writer = ViewId::generate();
        let shell = shell::Incarnation::default;
        let background = AiTurn::capture(&session, AiRequest::default(), shell(), || 0);
        *session.owner_view.lock().unwrap() = Some(writer.clone());
        assert_eq!(background.lock_owner().unwrap_err(), AI_OWNER_CHANGED);
        let turn = AiTurn::capture(&session, AiRequest::default(), shell(), || 1);
        let guard = turn.lock_owner().unwrap();
        assert!(session.owner_view.try_lock().is_err());
        drop(guard);
        *session.owner_view.lock().unwrap() = None;
        assert_eq!(turn.lock_owner().unwrap_err(), AI_OWNER_CHANGED);
        *session.epoch.lock().unwrap() = "new lease".into();
        assert_eq!(background.lock_owner().unwrap_err(), AI_OWNER_CHANGED);
        *session.owner_view.lock().unwrap() = Some(writer);
        assert_eq!(turn.lock_owner().unwrap_err(), AI_OWNER_CHANGED);
    }

    #[test]
    fn writer_transfer_pauses_only_the_pending_ai_send_without_leaking_text() {
        assert_ownership_loss(AI_OWNER_CHANGED);
    }

    #[test]
    fn manual_input_epoch_prevents_replaying_an_old_output_after_done_or_error() {
        for reason in [DEFERRED, AI_DONE, AI_ERROR] {
            let id = SessionId::generate();
            let live = [terminal(&id, None)];
            let mut rt = ai_rule(&id);
            rt.rule.spec.trigger = AutomationTrigger::Output {
                phrase: "ready".into(),
            };
            let mut watch = SessionWatch::new(WorkloadId::generate());
            let mut out = Outbox::default();
            let step = |rt: &mut RuleRt, watch: &mut SessionWatch, now, out: &mut Outbox| {
                let facts = HashMap::from([(id.clone(), watch.take_facts(true))]);
                step_rule(rt, &live, &facts, now, out);
            };
            step(&mut rt, &mut watch, 0, &mut out);
            watch.on_output(1_000, b"ready");
            step(&mut rt, &mut watch, 1_000, &mut out);
            step(&mut rt, &mut watch, 5_000, &mut out);
            let job = out.fires.pop().unwrap();
            let request = &job.writer.as_ref().unwrap().request;
            watch.on_client_input(5_000, b"\x1b[I");
            assert!(!request.input_changed(), "focus report");
            watch.on_client_input(5_000, b"pwd");
            assert!(request.input_changed());
            watch.on_client_input(5_000, b"\r");
            assert!(
                request.input_changed(),
                "submitting does not restore ownership"
            );
            assert!(!request.cancelled());
            apply_outcome(
                &rt.rule,
                &mut rt.targets[0],
                &job,
                FireOutcome {
                    detail: Some("old result".into()),
                    ..FireOutcome::of(Err(reason))
                },
                5_000,
                &mut out,
            );
            step(&mut rt, &mut watch, 30_000, &mut out);
            assert!(out.fires.is_empty());
            assert_eq!(rt.targets[0].reason, Some(AI_INPUT_CHANGED));
            assert_eq!(rt.targets[0].fires, 0);
            assert_eq!(out.events.len(), 1);
            assert!(out.events[0].text.is_none() && out.events[0].detail.is_none());
            resume(&mut rt, 31_000);
            step(&mut rt, &mut watch, 32_000, &mut out);
            assert!(out.fires.is_empty());
            watch.on_output(33_000, b"ready");
            step(&mut rt, &mut watch, 33_000, &mut out);
            step(&mut rt, &mut watch, 36_000, &mut out);
            let fresh = out.fires.pop().unwrap();
            assert!(!fresh.writer.unwrap().request.input_changed());
            assert!(request.input_changed());
        }
    }

    #[test]
    fn manual_submit_between_ai_reservation_and_tick_invalidates_only_the_old_request() {
        let id = SessionId::generate();
        let live = [terminal(&id, None)];
        let mut rt = ai_rule(&id);
        let mut watch = SessionWatch::new(WorkloadId::generate());
        let mut out = Outbox::default();
        let now = 5_000;
        let request = RequestId::generate();
        fire_now_targets(&mut rt, &live, now, &mut out, Some(&request), None).unwrap();
        watch.on_client_input(now, b"pwd");
        watch.on_client_input(now, b"\r");
        // 같은 예약에 합쳐진 재전달은 사용자의 Enter 뒤로 기준을 옮기지 않는다.
        fire_now_targets(&mut rt, &live, now, &mut out, None, None).unwrap();
        let facts = HashMap::from([(id.clone(), watch.take_facts(true))]);
        assert!(!facts[&id].line_dirty);
        step_rule(&mut rt, &live, &facts, now, &mut out);
        let job = out.fires.pop().unwrap();
        let old = &job.writer.as_ref().unwrap().request;
        assert!(old.input_changed());
        assert!(!old.cancelled());
        let t = &mut rt.targets[0];
        apply_outcome(
            &rt.rule,
            t,
            &job,
            FireOutcome::of(Err(DEFERRED)),
            now,
            &mut out,
        );
        assert_eq!(t.phase, AutomationTargetPhase::Paused);
        assert_eq!(t.reason, Some(AI_INPUT_CHANGED));
        assert_eq!(
            t.manual_fire.as_ref().unwrap().status,
            AutomationFireStatus::Cancelled
        );
        assert_eq!(t.fires, 0);

        resume(&mut rt, now);
        let mut out = Outbox::default();
        let fresh = RequestId::generate();
        fire_now_targets(&mut rt, &live, now, &mut out, Some(&fresh), None).unwrap();
        watch.on_client_input(now, b"\x1b[I");
        step_rule(&mut rt, &live, &facts, now, &mut out);
        assert!(!out.fires[0]
            .writer
            .as_ref()
            .unwrap()
            .request
            .input_changed());
        assert!(old.input_changed());
    }

    #[test]
    fn terminal_cancel_after_reservation_prevents_dispatch_but_allows_a_fresh_request() {
        for (full_access, key) in [
            (false, b"\x1b"),
            (false, b"\x03"),
            (true, b"\x1b"),
            (true, b"\x03"),
        ] {
            let id = SessionId::generate();
            let live = [terminal(&id, None)];
            let mut rt = ai_rule(&id);
            rt.rule.spec.full_access = full_access.then_some(true);
            let mut watch = SessionWatch::new(WorkloadId::generate());
            let mut engine = Engine::default();
            let mut out = Outbox::default();
            let now = 5_000;
            let request = RequestId::generate();
            fire_now_targets(&mut rt, &live, now, &mut out, Some(&request), None).unwrap();
            watch.on_client_input(now, key);
            if full_access {
                // 취소 직후 다른 탭으로 가도 명시적인 취소가 유지된다.
                watch.on_focus_left();
            }
            // ID 없는 구 클라이언트의 중복 요청도 취소된 예약에 합쳐진다.
            fire_now_targets(&mut rt, &live, now, &mut out, None, None).unwrap();
            let facts = HashMap::from([(id.clone(), watch.take_facts(true))]);
            step_rule(&mut rt, &live, &facts, now, &mut out);
            engine.commit(&mut out);
            let job = out.fires.pop().unwrap();
            engine.rules.push(rt);
            assert!(!engine.wants_job(&job, now, 0, true));
            assert!(!engine.wants_fire(&job, now, 0));
            let mut rt = engine.rules.pop().unwrap();
            let t = &mut rt.targets[0];
            apply_outcome(
                &rt.rule,
                t,
                &job,
                FireOutcome::of(Err(DEFERRED)),
                now,
                &mut out,
            );
            assert_eq!(t.reason, Some(AI_INPUT_CANCELLED));
            assert_eq!(
                t.manual_fire.as_ref().unwrap().status,
                AutomationFireStatus::Cancelled
            );
            assert_eq!(t.fires, 0);

            resume(&mut rt, now);
            let mut out = Outbox::default();
            let fresh = RequestId::generate();
            fire_now_targets(&mut rt, &live, now, &mut out, Some(&fresh), None).unwrap();
            if full_access {
                // 새 예약은 실행 전에 탭을 전환해도 원래 터미널로 보낸다.
                watch.on_focus_left();
            }
            let fresh_facts = HashMap::from([(id.clone(), watch.take_facts(true))]);
            step_rule(&mut rt, &live, &fresh_facts, now, &mut out);
            engine.commit(&mut out);
            engine.rules.push(rt);
            assert!(engine.wants_job(&out.fires[0], now, 0, true));
            assert!(job.writer.unwrap().request.cancelled());
        }
    }

    #[test]
    fn switching_terminals_invalidates_only_the_old_turn_and_preserves_partial_writes() {
        for (queued, result, resume_target) in [
            (true, Err(DEFERRED), false),
            (false, Err(AI_APPROVAL), true),
            (false, Err("left-unsent"), false),
            (false, Ok(()), false),
        ] {
            let id = SessionId::generate();
            let live = [terminal(&id, None)];
            let mut rt = ai_rule(&id);
            let mut watch = SessionWatch::new(WorkloadId::generate());
            let mut engine = Engine::default();
            let mut out = Outbox::default();
            let request = RequestId::generate();
            fire_now_targets(&mut rt, &live, 1_000, &mut out, Some(&request), None).unwrap();
            if queued {
                watch.on_focus_left();
            }
            let facts = HashMap::from([(id.clone(), watch.take_facts(true))]);
            step_rule(&mut rt, &live, &facts, 5_000, &mut out);
            engine.commit(&mut out);
            let job = out.fires.pop().unwrap();
            engine.rules.push(rt);
            if !queued {
                assert!(engine.wants_fire(&job, 5_000, 0));
                watch.on_focus_left();
            }
            assert!(!engine.wants_job(&job, 5_000, 0, true));
            assert!(!engine.wants_fire(&job, 5_000, 0));
            let mut rt = engine.rules.pop().unwrap();
            let t = &mut rt.targets[0];
            apply_outcome(
                &rt.rule,
                t,
                &job,
                FireOutcome {
                    written: Some("late".into()),
                    ..FireOutcome::of(result)
                },
                5_001,
                &mut out,
            );
            if result.is_ok() {
                assert_eq!(t.fires, 1);
                assert!(t.interruption.is_none());
            } else if result == Err("left-unsent") {
                assert_eq!(t.reason, Some("left-unsent"));
                assert!(t.interruption.is_none());
            } else {
                assert_eq!(t.phase, AutomationTargetPhase::Paused);
                assert_eq!(t.reason, Some(AI_FOCUS_CHANGED));
                assert!(t.review.is_none() && t.detail.is_none());
                assert_eq!(t.fires, 0);
                let token = t.state(5_002, 0).review_id.unwrap();
                assert!(resolve_interruption(&mut rt, &id, "stale", true, 5_003).is_err());
                resolve_interruption(&mut rt, &id, &token, resume_target, 5_003).unwrap();
                assert!(resolve_interruption(&mut rt, &id, &token, !resume_target, 5_004).is_err());
                let t = &rt.targets[0];
                assert!(!t.fire_now && !t.in_flight());
                if resume_target {
                    assert_eq!(t.phase, AutomationTargetPhase::Watching);
                    assert_eq!(t.reason, None);
                } else {
                    assert_eq!(t.phase, AutomationTargetPhase::Paused);
                    assert_eq!(t.reason, Some("ai-turn-cancelled"));
                }
            }
        }
    }

    #[test]
    fn terminal_escape_cancels_only_the_older_request_and_preserves_write_evidence() {
        for result in [
            Err(DEFERRED),
            Err(PROMPT_CHANGED),
            Err(AI_APPROVAL),
            Err("left-unsent"),
            Ok(()),
        ] {
            let id = SessionId::generate();
            let live = [terminal(&id, None)];
            let mut rt = ai_rule(&id);
            let mut watch = SessionWatch::new(WorkloadId::generate());
            let mut engine = Engine::default();
            let mut out = Outbox::default();
            let request = RequestId::generate();
            fire_now_targets(&mut rt, &live, 1_000, &mut out, Some(&request), None).unwrap();
            let facts = HashMap::from([(id.clone(), watch.take_facts(true))]);
            step_rule(&mut rt, &live, &facts, 5_000, &mut out);
            engine.commit(&mut out);
            let job = out.fires.pop().unwrap();
            engine.rules.push(rt);
            watch.on_client_input(5_000, b"\x1b[A");
            assert!(engine.wants_fire(&job, 5_000, 0));
            watch.on_client_input(5_000, b"\x1b");
            assert!(!engine.wants_fire(&job, 5_000, 0));
            let mut rt = engine.rules.pop().unwrap();
            let t = &mut rt.targets[0];
            apply_outcome(
                &rt.rule,
                t,
                &job,
                FireOutcome {
                    written: Some("late".into()),
                    ..FireOutcome::of(result)
                },
                5_001,
                &mut out,
            );
            if result == Ok(()) {
                assert_eq!(t.fires, 1);
            } else if result == Err("left-unsent") {
                assert_eq!(t.reason, Some("left-unsent"));
            } else {
                assert_eq!(t.phase, AutomationTargetPhase::Paused);
                assert_eq!(t.reason, Some(AI_INPUT_CANCELLED));
                assert!(t.pending.is_none() && t.review.is_none());
                assert_eq!(
                    t.manual_fire.as_ref().unwrap().status,
                    AutomationFireStatus::Cancelled
                );
                assert_eq!(out.events.len(), 1);
                assert!(out.events[0].text.is_none() && out.events[0].detail.is_none());
                assert!(ai_step(&mut rt, &live, 90_000).is_none());
                resume(&mut rt, 90_001);
                step_rule(&mut rt, &live, &facts, 160_001, &mut out);
                engine.commit(&mut out);
                let fresh = out.fires.pop().unwrap();
                assert!(!fresh.writer.unwrap().request.cancelled());
                assert!(job.writer.unwrap().request.cancelled());
            }
        }
    }

    #[test]
    fn shell_restart_invalidates_the_response_without_a_draft_or_retry() {
        assert_ownership_loss(AI_SHELL_CHANGED);
    }

    #[test]
    fn full_access_writes_again_after_the_app_reattaches_but_not_for_a_manual_send() {
        for (full_access, forced) in [(true, false), (true, true), (false, false)] {
            let id = SessionId::generate();
            let live = [terminal(&id, Some("claude"))];
            let mut rt = ai_rule(&id);
            rt.rule.spec.full_access = Some(full_access);
            let mut out = Outbox::default();
            assert!(ai_step(&mut rt, &live, 0).is_none());
            if forced {
                fire_now_targets(&mut rt, &live, 1_000, &mut out, None, None).unwrap();
            }
            let job = ai_step(&mut rt, &live, 60_000).unwrap();
            let t = &mut rt.targets[0];
            let lost = FireOutcome {
                written: Some("obsolete".into()),
                ..FireOutcome::of(Err(AI_OWNER_CHANGED))
            };
            apply_outcome(&rt.rule, t, &job, lost, 61_000, &mut out);
            assert!(!t.in_flight());
            assert_eq!(t.fires, 0);
            if full_access && !forced {
                assert_eq!(t.phase, AutomationTargetPhase::Watching);
                assert!(out.events.is_empty(), "멈춘 것이 아니므로 알리지 않는다");
                assert!(ai_step(&mut rt, &live, 61_500).is_none());
                assert!(ai_step(&mut rt, &live, 62_500).is_some());
            } else {
                assert_eq!(t.phase, AutomationTargetPhase::Paused);
                assert_eq!(t.reason, Some(AI_OWNER_CHANGED));
                assert!(ai_step(&mut rt, &live, 180_000).is_none());
            }
        }
    }

    fn assert_ownership_loss(reason: &'static str) {
        let id = SessionId::generate();
        let live = [terminal(&id, None)];
        let mut rt = ai_rule(&id);
        let mut out = Outbox::default();
        let request = RequestId::generate();
        fire_now_targets(&mut rt, &live, 1_000, &mut out, Some(&request), None).unwrap();
        let job = ai_step(&mut rt, &live, 5_000).unwrap();
        let t = &mut rt.targets[0];
        apply_outcome(
            &rt.rule,
            t,
            &job,
            FireOutcome {
                written: Some("private".into()),
                ..FireOutcome::of(Err(reason))
            },
            6_000,
            &mut out,
        );
        assert!(!t.in_flight());
        assert_eq!(t.fires, 0);
        assert_eq!(
            t.manual_fire.as_ref().unwrap().status,
            AutomationFireStatus::Cancelled
        );
        assert_eq!(t.phase, AutomationTargetPhase::Paused);
        assert_eq!(out.events.len(), 1);
        assert_eq!(out.events[0].reason_code.as_deref(), Some(reason));
        assert!(out.events[0].text.is_none());
        assert!(ai_step(&mut rt, &live, 180_000).is_none());
    }

    #[test]
    fn changed_prompt_keeps_only_the_owned_draft_and_never_counts_a_send() {
        for cancel in [false, true] {
            let id = SessionId::generate();
            let live = vec![terminal(&id, None)];
            let mut rt = ai_rule(&id);
            assert!(ai_step(&mut rt, &live, 0).is_none());
            let job = ai_step(&mut rt, &live, 60_000).unwrap();
            let mut out = Outbox::default();
            if cancel {
                rt.pause().unwrap();
            }
            let t = &mut rt.targets[0];
            apply_outcome(
                &rt.rule,
                t,
                &job,
                FireOutcome {
                    written: Some("previous prompt".into()),
                    ..FireOutcome::of(Err(PROMPT_CHANGED))
                },
                61_000,
                &mut out,
            );
            assert!(!t.in_flight());
            assert_eq!(t.fires, 0);
            if cancel {
                assert!(out.events.is_empty());
                assert_eq!(t.reason, Some("ai-cancelled"));
            } else {
                assert_eq!(t.phase, AutomationTargetPhase::Paused);
                assert_eq!(t.state(61_000, 0).draft_stale, Some(true));
                assert_eq!(out.events.len(), 1);
                assert_eq!(out.events[0].reason_code.as_deref(), Some(CLI_DRAFT));
                assert_eq!(out.events[0].text.as_deref(), Some("previous prompt"));
                assert!(ai_step(&mut rt, &live, 180_000).is_none());
            }
        }
    }

    #[test]
    fn pausing_revokes_queued_ai_writes_even_after_resume() {
        for keep_drafts in [false, true] {
            let id = SessionId::generate();
            let live = vec![terminal(&id, None)];
            let mut rt = ai_rule(&id);
            let mut out = Outbox::default();
            fire_now_targets(&mut rt, &live, 1_000, &mut out, None, None).unwrap();
            let job = ai_step(&mut rt, &live, 5_000).unwrap();
            let mut engine = Engine {
                rules: vec![rt],
                ..Engine::default()
            };
            let mut queued = Outbox::default();
            queued.fires.push(job);
            engine.commit(&mut queued);
            let pending = queued.fires[0].writer.as_ref().unwrap().request.clone();
            assert!(pending.allows_queued_write(0));
            engine.rules[0].pause_writes(keep_drafts).unwrap();
            assert!(!pending.allows_queued_write(0));
            resume(&mut engine.rules[0], 5_001);
            assert!(!pending.allows_queued_write(0));
            assert!(!pending.allows_queued_write(1));
        }
    }

    #[test]
    fn pause_for_review_only_keeps_the_owning_unwritten_answer() {
        for change in [
            "none", "resume", "cancel", "close", "edit", "typed", "sent", "failed",
        ] {
            let id = SessionId::generate();
            let live = vec![terminal(&id, None)];
            let mut rt = ai_rule(&id);
            let mut out = Outbox::default();
            let request = RequestId::generate();
            fire_now_targets(&mut rt, &live, 1_000, &mut out, Some(&request), None).unwrap();
            let job = ai_step(&mut rt, &live, 5_000).unwrap();
            let mut engine = Engine {
                rules: vec![rt],
                ..Engine::default()
            };
            assert!(engine.wants_fire(&job, 5_001, 0));
            engine.rules[0].pause_writes(true).unwrap();
            assert!(engine.wants_job(&job, 5_002, 0, true));
            assert!(!engine.wants_fire(&job, 5_002, 0));
            let result = match change {
                "sent" => Ok(()),
                "typed" => Err("left-unsent"),
                "failed" => Err(AI_ERROR),
                _ => Err(DEFERRED),
            };
            match change {
                "resume" => resume(&mut engine.rules[0], 5_003),
                "cancel" => engine.rules[0].pause().unwrap(),
                "close" => engine.cancel_session(&id),
                "edit" => {
                    let mut spec = engine.rules[0].rule.spec.clone();
                    spec.name.push('2');
                    edit_with_fence(&mut engine.rules[0], spec, &live, 5_003, &mut out);
                }
                _ => {}
            }
            assert!(!engine.wants_fire(&job, 5_004, 0));
            let rt = &mut engine.rules[0];
            let t = &mut rt.targets[0];
            let mut out = Outbox::default();
            apply_outcome(
                &rt.rule,
                t,
                &job,
                FireOutcome {
                    written: (change != "failed").then(|| "review only".into()),
                    ..FireOutcome::of(result)
                },
                5_005,
                &mut out,
            );
            assert!(!t.in_flight());
            assert_eq!(t.fires, u32::from(change == "sent"));
            assert_eq!(t.reason == Some(CLI_DRAFT), change == "none", "{change}");
            if change == "failed" {
                assert_eq!(
                    t.manual_fire.as_ref().unwrap().status,
                    AutomationFireStatus::Failed
                );
            }
            if change == "none" {
                assert_eq!(out.events.len(), 1);
                assert_eq!(out.events[0].text.as_deref(), Some("review only"));
                assert_eq!(t.phase, AutomationTargetPhase::Paused);
                assert_eq!(t.manual_fire.as_ref().unwrap().request_id, request);
            } else {
                assert!(out
                    .events
                    .iter()
                    .all(|e| e.reason_code.as_deref() != Some(CLI_DRAFT)));
            }
        }
    }

    #[test]
    fn paused_ai_receipt_waits_for_the_owning_write_even_after_resume() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, None)];
        for (result, expected) in [
            (Err(DEFERRED), AutomationFireStatus::Cancelled),
            (Err(AI_DONE), AutomationFireStatus::Cancelled),
            (Err(CLI_DRAFT), AutomationFireStatus::Cancelled),
            (Ok(()), AutomationFireStatus::Completed),
            (Err("left-unsent"), AutomationFireStatus::Unconfirmed),
            (Err("submit-timeout"), AutomationFireStatus::Unconfirmed),
        ] {
            let mut rt = ai_rule(&id);
            let mut out = Outbox::default();
            let request = RequestId::generate();
            fire_now_targets(&mut rt, &live, 1_000, &mut out, Some(&request), None).unwrap();
            let job = ai_step(&mut rt, &live, 5_000).unwrap();
            rt.pause().unwrap();
            rt.pause().unwrap();
            resume(&mut rt, 5_001);
            assert_eq!(
                rt.targets[0].manual_fire.as_ref().unwrap().status,
                AutomationFireStatus::Pending
            );
            let mut engine = Engine {
                rules: vec![rt],
                ..Engine::default()
            };
            assert!(!engine.wants_fire(&job, 5_002, 0));
            let rt = &mut engine.rules[0];
            let events = complete(rt, &job, result).events;
            let receipt = rt.targets[0].manual_fire.as_ref().unwrap();
            assert_eq!(receipt.request_id, request);
            assert_eq!(receipt.status, expected);
            if expected == AutomationFireStatus::Cancelled {
                assert_eq!(rt.targets[0].fires, 0);
                assert!(events.is_empty());
            }
        }
    }

    #[test]
    fn pausing_an_ai_rule_discards_unwritten_results_but_counts_delivered_input() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        for resumed in [false, true] {
            for result in [Err(AI_DONE), Err(AI_AUTH), Err("left-unsent"), Ok(())] {
                let mut rt = ai_rule(&id);
                assert!(ai_step(&mut rt, &live, 0).is_none());
                let job = ai_step(&mut rt, &live, 60_000).unwrap();
                rt.pause().unwrap();
                if resumed {
                    resume(&mut rt, job.decided_at);
                }
                let events = complete(&mut rt, &job, result).events;
                let target = &rt.targets[0];
                if result == Err("left-unsent") {
                    assert_eq!(target.phase, AutomationTargetPhase::Paused);
                    assert_eq!(target.reason, Some("left-unsent"));
                    resume(&mut rt, 60_002);
                    assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Paused);
                } else {
                    assert_eq!(target.phase, AutomationTargetPhase::Watching);
                }
                assert_eq!(rt.targets[0].fires, u32::from(result.is_ok()));
                match result {
                    Ok(()) => {
                        assert_eq!(events.len(), 1);
                        assert_eq!(events[0].change, AutomationChange::Fired);
                    }
                    Err("left-unsent") => {
                        assert_eq!(events.len(), 1);
                        assert_eq!(events[0].change, AutomationChange::Failed);
                        assert_eq!(events[0].reason_code.as_deref(), Some("left-unsent"));
                    }
                    _ => assert!(events.is_empty()),
                }
            }
        }
    }

    #[test]
    fn an_in_flight_ai_write_obeys_the_deadline_before_the_next_tick() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        let deadline = 1_900_000_000_000;
        rt.rule.spec.end_at_ms = Some(deadline);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let mut job = ai_step(&mut rt, &live, 60_000).expect("AI request started");
        let mut engine = Engine {
            rules: vec![rt],
            ..Engine::default()
        };

        assert!(engine.wants_fire(&job, 60_100, deadline - 1));
        assert!(!engine.wants_fire(&job, 60_101, deadline));
        job.writer.as_mut().unwrap().forced = true;
        assert!(!engine.wants_fire(&job, 60_102, deadline + 1));

        engine.rules[0].rule.spec.end_at_ms = None;
        assert!(engine.wants_fire(&job, 60_102, deadline + 1));
    }

    #[test]
    fn ai_schedule_preview_matches_the_repeat_that_runs_after_a_quota_reset() {
        let hour = 3_600_000;
        // New York's first 01:30 on the fall-back day (05:30 UTC).
        let wall = 1_793_511_000_000;
        for wait in [hour / 4, hour, 2 * hour] {
            let id = SessionId::generate();
            let mut live = vec![terminal(&id, Some("claude"))];
            let mut rt = ai_rule(&id);
            rt.rule.spec.trigger = AutomationTrigger::Every { interval_ms: hour };
            assert!(ai_step(&mut rt, &live, 0).is_none());
            let first = ai_step(&mut rt, &live, hour).unwrap();
            complete(&mut rt, &first, Ok(()));
            live[0].limit_reset = Some(hour + wait);
            assert!(ai_step(&mut rt, &live, hour + 1).is_none());
            let next = snapshot(&rt, hour + 1, wall + 1).targets[0].next_fire_at_ms;

            let elapsed = hour.max(wait);
            assert!(ai_step(&mut rt, &live, hour + elapsed - 1).is_none());
            let actual = ai_step(&mut rt, &live, hour + elapsed).expect("repeat is due");
            assert_eq!(next, Some(wall + (actual.decided_at - hour)));
        }
    }

    #[test]
    fn ai_schedule_preview_has_no_time_for_an_unseen_output_phrase() {
        let id = SessionId::generate();
        let mut live = vec![terminal(&id, Some("claude"))];
        live[0].limit_reset = Some(60_000);
        let mut rt = ai_rule(&id);
        rt.rule.spec.trigger = AutomationTrigger::Output {
            phrase: "ready".into(),
        };
        assert!(ai_step(&mut rt, &live, 0).is_none());
        assert_eq!(snapshot(&rt, 0, 1_000).targets[0].next_fire_at_ms, None);
        assert!(ai_step(&mut rt, &live, 60_000).is_none());
    }

    #[test]
    fn a_quota_hold_from_the_armed_handoff_stops_the_writer_until_it_lapses() {
        let id = SessionId::generate();
        let mut rt = ai_rule(&id);
        let live = vec![terminal(&id, Some("kimi"))];
        assert!(ai_step(&mut rt, &live, 0).is_none());
        rt.targets[0].quota_hold_until = 70_000;
        assert!(ai_step(&mut rt, &live, 60_001).is_none());
        assert_eq!(rt.targets[0].reason, Some("handoff-quota"));
        assert!(ai_step(&mut rt, &live, 70_001).is_some());
    }

    #[test]
    fn a_cli_quota_error_holds_the_rule_even_without_a_hook_or_reservation() {
        let id = SessionId::generate();
        let mut rt = ai_rule(&id);
        let live = vec![terminal(&id, Some("kimi"))];
        let mut out = Outbox::default();
        let facts = HashMap::from([(
            id.clone(),
            WatchFacts {
                kimi_quota_blocked: true,
                ..WatchFacts::default()
            },
        )]);
        step_rule(&mut rt, &live, &facts, 0, &mut out);
        step_rule(&mut rt, &live, &facts, 61_000, &mut out);
        assert_eq!(rt.targets[0].reason, Some(CLI_QUOTA));
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Held);
        assert!(out.fires.is_empty());
        let held = out
            .events
            .iter()
            .filter(|e| e.change == AutomationChange::Held);
        assert_eq!(held.count(), 1);
        rt.targets[0].fire_now = true;
        step_rule(&mut rt, &live, &facts, 62_000, &mut out);
        assert!(!rt.targets[0].fire_now);
        assert!(out.fires.is_empty());
        assert_eq!(rt.targets[0].fires, 0);
        assert!(ai_step(&mut rt, &live, 63_000).is_some());
    }

    #[test]
    fn a_cli_quota_hold_retries_at_reset_or_after_a_bounded_probe_delay() {
        for reset in [None, Some(90_000)] {
            let id = SessionId::generate();
            let mut rt = ai_rule(&id);
            let mut live = vec![terminal(&id, Some("kimi"))];
            live[0].limit_reset = reset;
            let facts = HashMap::from([(
                id.clone(),
                WatchFacts {
                    kimi_quota_blocked: true,
                    ..WatchFacts::default()
                },
            )]);
            let mut out = Outbox::default();
            step_rule(&mut rt, &live, &facts, 0, &mut out);
            let retry_at = reset.unwrap_or(crate::handoff_rules::LIMIT_FRESH_MS);
            step_rule(&mut rt, &live, &facts, 60_000, &mut out);
            assert_eq!(rt.targets[0].reason, Some(CLI_QUOTA));
            assert_eq!(rt.targets[0].next_fire_mono, Some(retry_at));
            step_rule(&mut rt, &live, &facts, retry_at - 1, &mut out);
            assert!(out.fires.is_empty());

            step_rule(&mut rt, &live, &facts, retry_at, &mut out);
            assert_eq!(out.fires.len(), 1, "reset={reset:?}");
            assert!(out.fires[0].writer.as_ref().is_some_and(|ai| !ai.forced));
            assert_eq!(rt.targets[0].fires, 0, "시도 자체는 성공 횟수가 아니다");
        }
    }

    #[test]
    fn an_exhausted_writer_api_retries_without_cancelling_a_pending_handoff() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let first = ai_step(&mut rt, &live, 60_000).expect("first writer call");
        ai_finish(
            &mut rt,
            &first,
            FireOutcome {
                retry_at: Some(120_000),
                ..FireOutcome::of(Err(AI_QUOTA))
            },
            60_100,
        );
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Paused);
        assert_eq!(rt.targets[0].next_fire_mono, Some(120_000));
        assert!(ai_step(&mut rt, &live, 119_999).is_none());

        rt.targets[0].quota_hold_until = 200_000;
        assert!(ai_step(&mut rt, &live, 120_000).is_none());
        rt.targets[0].quota_hold_until = 0;
        rt.rule.status = AutomationStatus::Paused;
        assert!(ai_step(&mut rt, &live, 120_000).is_none());
        rt.rule.status = AutomationStatus::Active;
        let retry = ai_step(&mut rt, &live, 120_000).expect("retry after Retry-After");
        assert!(retry.writer.as_ref().is_some_and(|ai| !ai.forced));

        ai_finish(&mut rt, &retry, FireOutcome::of(Err(AI_QUOTA)), 120_100);
        let retry_at = 120_100 + crate::handoff_rules::LIMIT_FRESH_MS;
        assert_eq!(rt.targets[0].next_fire_mono, Some(retry_at));
        assert!(ai_step(&mut rt, &live, retry_at - 1).is_none());
        assert!(ai_step(&mut rt, &live, retry_at).is_some());
        assert_eq!(rt.targets[0].fires, 0);
    }

    #[test]
    fn a_manual_writer_failure_retries_before_the_original_interval() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        rt.targets[0].arm_now();
        let first = ai_step(&mut rt, &live, 1_000).expect("manual writer call");
        ai_finish(
            &mut rt,
            &first,
            FireOutcome {
                retry_at: Some(2_000),
                ..FireOutcome::of(Err(AI_QUOTA))
            },
            1_100,
        );
        assert!(ai_step(&mut rt, &live, 1_999).is_none());
        assert!(ai_step(&mut rt, &live, 2_000).is_some());
    }

    #[test]
    fn handoff_preserves_the_writer_budget_and_only_drives_the_selected_cli() {
        for all in [false, true] {
            let source = SessionId::generate();
            let dest = SessionId::generate();
            let mut rt = ai_rule(&source);
            rt.rule.spec.agents = Some(vec!["codex".into()]);
            if all {
                rt.rule.spec.target = AutomationTarget::All;
            }
            let mut live = vec![terminal(&source, Some("codex"))];
            assert!(ai_step(&mut rt, &live, 0).is_none());
            let old = &mut rt.targets[0];
            old.fires = 1;
            writer::remember_sent(&mut old.ai_sent, "finish the parser", Some(42), true);
            let generation = old.generation;
            let mut out = Outbox::default();
            handoff::move_target(&mut rt, generation, &source, &dest, "claude", 1, &mut out);
            // A replayed receipt or a tick whose snapshot predates the transfer.
            handoff::move_target(&mut rt, generation, &source, &dest, "claude", 2, &mut out);
            assert_eq!(out.events.len(), 1);
            assert!(ai_step(&mut rt, &live, 0).is_none());
            live.push(terminal(&dest, None));
            assert!(ai_step(&mut rt, &live, 60_001).is_none());
            live[1] = terminal(&dest, Some("claude"));
            let job = ai_step(&mut rt, &live, 60_002).unwrap();
            assert_eq!(job.session_id, dest);
            let writer = job.writer.unwrap();
            assert_eq!(writer.fires, 1);
            assert_eq!(writer.max_fires, Some(2));
            assert_eq!(&*writer.sent[0].text, "finish the parser");
            assert_eq!(writer.sent[0].cursor, None);
        }
    }

    #[test]
    fn handoff_keeps_the_writer_retry_schedule() {
        let source = SessionId::generate();
        let dest = SessionId::generate();
        let mut rt = ai_rule(&source);
        assert!(ai_step(&mut rt, &[terminal(&source, Some("codex"))], 0).is_none());
        let old = &mut rt.targets[0];
        old.phase = AutomationTargetPhase::Paused;
        old.reason = Some(AI_QUOTA);
        old.paused_at = 10;
        old.next_fire_mono = Some(120_000);
        let generation = old.generation;
        let mut out = Outbox::default();
        handoff::move_target(&mut rt, generation, &source, &dest, "claude", 20, &mut out);
        let next = rt.targets.iter().find(|t| t.session_id == dest).unwrap();
        assert_eq!(next.reason, Some(AI_QUOTA));
        assert_eq!(next.next_fire_mono, Some(120_000));
    }

    fn ai_finish(
        rt: &mut RuleRt,
        job: &FireJob,
        outcome: FireOutcome,
        completed_at: u64,
    ) -> Vec<AutomationChangedPayload> {
        let mut out = Outbox::default();
        {
            let RuleRt { rule, targets, .. } = &mut *rt;
            apply_outcome(rule, &mut targets[0], job, outcome, completed_at, &mut out);
        }
        out.events
    }

    #[test]
    fn progress_is_optional_when_the_list_frame_is_full() {
        let id = SessionId::generate();
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &[terminal(&id, Some("codex"))], 0).is_none());
        rt.targets[0].report = Some(writer::Report::default());
        let mut snapshot = snapshot_with_context(&rt, 0, 0, &HashMap::new());
        let before = json_len(&snapshot);
        assert!(snapshot.targets[0].progress.is_some());
        let size = fit_progress(snapshot.targets.iter_mut(), LIST_FRAME_BUDGET + 1);
        assert_eq!(size, LIST_FRAME_BUDGET + 1 - (before - json_len(&snapshot)));
        assert!(snapshot.targets[0].progress.is_none());
        assert!(rt.targets[0].report.is_some());
    }

    #[test]
    fn a_review_body_that_does_not_fit_one_frame_is_dropped_from_the_response() {
        let id = SessionId::generate();
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &[terminal(&id, Some("codex"))], 0).is_none());
        let mut snapshot = snapshot_with_context(&rt, 0, 0, &HashMap::new());
        let mut lower = snapshot.targets[0].clone();
        lower.session_id = SessionId::generate();
        snapshot.targets.push(lower);
        for target in snapshot.targets.iter_mut() {
            target.pending_text = Some("x".repeat(limits::REVIEW_TEXT_MAX_BYTES));
            target.review_id = Some("review".into());
            target.review_status = Some(AutomationReviewStatus::Pending);
            target.reason_code = Some(AI_APPROVAL.into());
        }
        let before = json_len(&snapshot);
        let kept_reason = snapshot.targets[0].reason_code.clone();
        assert!(
            before > LIST_FRAME_BUDGET,
            "두 검토 본문은 한 프레임에 들지 않는다"
        );
        // 낮은 우선순위부터 뺀다 — 가장 먼저 보여 줄 검토는 그대로 남는다.
        let size = fit_review_text(snapshot.targets.iter_mut().rev(), before);
        assert!(size <= LIST_FRAME_BUDGET);
        assert_eq!(size, json_len(&snapshot));
        assert!(snapshot.targets[0].pending_text.is_some());
        assert_eq!(snapshot.targets[0].review_id.as_deref(), Some("review"));
        assert_eq!(snapshot.targets[0].reason_code, kept_reason);
        assert!(snapshot.targets[1].pending_text.is_none());
        assert!(snapshot.targets[1].review_id.is_none());
        assert!(
            snapshot.targets[1].review_status.is_none(),
            "본문 없는 검토를 화면이 열면 안 된다"
        );
        assert_eq!(
            snapshot.targets[1].reason_code.as_deref(),
            Some(AI_BODY_NOT_LISTED),
            "본문 없는 검토를 \"검토 대기\"로 남기면 화면이 응답을 통째로 버린다"
        );
    }

    #[test]
    fn a_dropped_body_keeps_a_reason_that_is_not_a_review() {
        let id = SessionId::generate();
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &[terminal(&id, Some("codex"))], 0).is_none());
        let mut snapshot = snapshot_with_context(&rt, 0, 0, &HashMap::new());
        let mut lower = snapshot.targets[0].clone();
        lower.session_id = SessionId::generate();
        snapshot.targets.push(lower);
        for target in snapshot.targets.iter_mut() {
            target.pending_text = Some("x".repeat(limits::REVIEW_TEXT_MAX_BYTES));
            target.review_id = Some("review".into());
            target.review_status = Some(AutomationReviewStatus::Pending);
            target.reason_code = Some("rollout-stopped".into());
        }
        let before = json_len(&snapshot);
        assert!(
            before > LIST_FRAME_BUDGET,
            "두 검토 본문은 한 프레임에 들지 않는다"
        );
        let size = fit_review_text(snapshot.targets.iter_mut().rev(), before);
        assert!(size <= LIST_FRAME_BUDGET);
        assert!(snapshot.targets[1].pending_text.is_none());
        assert_eq!(
            snapshot.targets[1].reason_code.as_deref(),
            Some("rollout-stopped"),
            "본문과 무관한 사유까지 가리면 사람이 원래 사유를 볼 수 없다"
        );
    }

    #[test]
    fn ended_rules_leave_the_response_before_a_live_rule_is_hidden() {
        let engine = Engine::default();
        let snapshot = |ended: bool| {
            let mut rule = engine.versioned(ai_rule(&SessionId::generate()).rule);
            rule.rule.status = if ended {
                AutomationStatus::Ended
            } else {
                AutomationStatus::Active
            };
            rule
        };
        let mut rules = vec![snapshot(false), snapshot(true)];
        assert!(
            json_len(&rules) <= LIST_FRAME_BUDGET,
            "규칙 두 개는 한 프레임에 든다"
        );
        let smaller = fit_ended_rules(&mut rules, LIST_FRAME_BUDGET + 1);
        assert_eq!(rules.len(), 1);
        assert!(rules[0].rule.status == AutomationStatus::Active);
        assert!(smaller <= LIST_FRAME_BUDGET);
        // 살아 있는 규칙만으로 넘치면 더 뺄 것이 없다 — 목록 호출이 이유를 알린다.
        let mut live = vec![snapshot(false)];
        let over = fit_ended_rules(&mut live, LIST_FRAME_BUDGET + 1);
        assert_eq!(live.len(), 1);
        assert!(over > LIST_FRAME_BUDGET);
    }

    #[test]
    fn a_rule_that_would_not_fit_the_list_frame_is_refused_before_it_is_saved() {
        let engine = Engine::default();
        let mut rt = ai_rule(&SessionId::generate());
        rt.rule.status = AutomationStatus::Active;
        let candidate = snapshot_with_context(&rt, 0, 0, &HashMap::new());
        let id = candidate.rule_id.clone();
        assert!(!change_overflows_list_frame(
            &engine,
            0,
            0,
            &HashMap::new(),
            (&id, candidate.clone())
        ));
        // 정의 본문은 응답에서 줄일 수 없다 — 넘치면 저장 전에 거절해야 한다.
        let mut huge = candidate.clone();
        huge.spec.text = "x".repeat(LIST_FRAME_BUDGET);
        assert!(change_overflows_list_frame(
            &engine,
            0,
            0,
            &HashMap::new(),
            (&id, huge)
        ));
    }

    #[test]
    fn an_already_overflowing_list_still_accepts_a_change_that_shrinks_it() {
        let mut engine = Engine::default();
        let mut rt = ai_rule(&SessionId::generate());
        rt.rule.status = AutomationStatus::Active;
        rt.rule.spec.text = "x".repeat(LIST_FRAME_BUDGET);
        let id = rt.rule.rule_id.clone();
        let current = snapshot_with_context(&rt, 0, 0, &HashMap::new());
        engine.rules.push(rt);
        // 이미 넘쳐 있으면 줄이는 편집까지 막으면 사람이 고칠 수 없다.
        let mut smaller = current.clone();
        smaller.spec.text = String::new();
        assert!(!change_overflows_list_frame(
            &engine,
            0,
            0,
            &HashMap::new(),
            (&id, smaller)
        ));
        // 더 키우는 변경은 막는다.
        let mut bigger = current;
        bigger.spec.text = "x".repeat(LIST_FRAME_BUDGET * 2);
        assert!(change_overflows_list_frame(
            &engine,
            0,
            0,
            &HashMap::new(),
            (&id, bigger)
        ));
    }

    #[test]
    fn no_new_step_consumes_no_send_and_waits_for_new_output() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        let events = ai_finish(&mut rt, &job, FireOutcome::of(Err(AI_NO_STEP)), 60_100);
        assert_eq!(events[0].change, AutomationChange::Held);
        assert_eq!(events[0].reason_code.as_deref(), Some(AI_NO_STEP));
        assert!(events[0].text.is_none());
        assert_eq!(rt.targets[0].fires, 0);
        assert_eq!(rt.targets[0].clock.fail_streak, 0);
        assert!(ai_step(&mut rt, &live, 180_000).is_none());
        let facts = HashMap::from([(
            id,
            WatchFacts {
                last_output_ms: Some(180_100),
                ..WatchFacts::default()
            },
        )]);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &facts, 190_000, &mut out);
        assert_eq!(out.fires.len(), 1);
    }

    #[test]
    fn full_access_retries_provider_refusals_without_a_manual_resume() {
        let id = SessionId::generate();
        let live = [terminal(&id, Some("codex"))];
        for reason in [AI_QUOTA, AI_AUTH, AI_REJECTED, AI_MAX_TOKENS] {
            let mut rt = ai_rule(&id);
            rt.rule.spec.full_access = Some(true);
            assert!(ai_step(&mut rt, &live, 0).is_none());
            let job = ai_step(&mut rt, &live, 60_000).unwrap();
            let events = ai_finish(&mut rt, &job, FireOutcome::of(Err(reason)), 60_100);
            assert!(events.iter().all(|e| e.change != AutomationChange::Paused));
            assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
            assert_eq!(rt.targets[0].fires, 0);
            let retry = 60_100 + QUOTA_RETRY_MS;
            assert_eq!(rt.targets[0].next_fire_mono, Some(retry));
            assert!(ai_step(&mut rt, &live, retry - 1).is_none());
            assert!(ai_step(&mut rt, &live, retry).is_some());
        }
    }

    #[test]
    fn full_access_backs_off_from_the_second_dropped_reply_until_a_send_lands() {
        let id = SessionId::generate();
        let live = [terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        rt.rule.spec.full_access = Some(true);
        let dropped = || FireOutcome {
            replied: true,
            ..FireOutcome::of(Err(DEFERRED))
        };
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        ai_finish(&mut rt, &job, dropped(), 61_000);
        assert!(ai_step(&mut rt, &live, 62_499).is_none());
        let job = ai_step(&mut rt, &live, 62_500).unwrap();
        ai_finish(&mut rt, &job, dropped(), 63_000);
        assert!(ai_step(&mut rt, &live, 92_999).is_none());
        assert_eq!(rt.targets[0].next_fire_mono, Some(93_000));
        assert_eq!(rt.targets[0].clock.fail_streak, 0);
        let job = ai_step(&mut rt, &live, 93_000).unwrap();
        ai_finish(&mut rt, &job, FireOutcome::of(Ok(())), 94_000);
        assert_eq!(rt.targets[0].discard_streak, 0);
        let job = ai_step(&mut rt, &live, 200_000).unwrap();
        ai_finish(&mut rt, &job, dropped(), 201_000);
        assert!(ai_step(&mut rt, &live, 202_499).is_none());
        assert!(ai_step(&mut rt, &live, 202_500).is_some());
    }

    #[test]
    fn full_access_shows_the_dropped_reply_and_when_it_asks_again() {
        let id = SessionId::generate();
        let live = [terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        rt.rule.spec.full_access = Some(true);
        let dropped = || FireOutcome {
            replied: true,
            ..FireOutcome::of(Err(DEFERRED))
        };
        // 화면 시각은 단조 시각에 이만큼 더한 값이다.
        const WALL: u64 = 1_000_000;
        let shown = |rt: &RuleRt, now: u64| {
            let state = rt.targets[0].state(now, now + WALL);
            (state.reason_code, state.next_fire_at_ms, state.detail)
        };
        let reason = Some(REPLY_DROPPED.to_string());
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        ai_finish(&mut rt, &job, dropped(), 61_000);
        assert_eq!(
            shown(&rt, 61_000),
            (reason.clone(), Some(62_500 + WALL), None)
        );
        let job = ai_step(&mut rt, &live, 62_500).unwrap();
        ai_finish(&mut rt, &job, dropped(), 63_000);
        // 30초 backoff 내내 틱이 까닭과 시각을 지우지 않는다("잠시 뒤"로 돌아가지 않는다).
        assert_eq!(
            shown(&rt, 63_000),
            (reason.clone(), Some(93_000 + WALL), None)
        );
        for now in [80_000, 92_999] {
            assert!(ai_step(&mut rt, &live, now).is_none());
            assert_eq!(shown(&rt, now), (reason.clone(), Some(93_000 + WALL), None));
        }
        let job = ai_step(&mut rt, &live, 93_000).unwrap();
        ai_finish(&mut rt, &job, FireOutcome::of(Ok(())), 94_000);
        assert_ne!(shown(&rt, 94_000).0, reason);
    }

    #[test]
    fn full_access_answers_menus_during_no_step_and_retries_even_after_queueing() {
        let id = SessionId::generate();
        let live = [terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        rt.rule.spec.full_access = Some(true);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        ai_finish(&mut rt, &job, FireOutcome::of(Err(AI_NO_STEP)), 60_100);
        let menu = HashMap::from([(
            id,
            WatchFacts {
                approval_answer: Some("y"),
                ..WatchFacts::default()
            },
        )]);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &menu, 70_000, &mut out);
        let answer = out.fires.pop().unwrap();
        assert!(answer.approve_only);
        ai_finish(&mut rt, &answer, FireOutcome::of(Ok(())), 70_100);
        assert!(ai_step(&mut rt, &live, 120_099).is_none());
        out.writer_turns = Some(WriterTurns::new(Default::default(), 0));
        step_rule(&mut rt, &live, &HashMap::new(), 120_100, &mut out);
        assert_eq!(rt.targets[0].reason, Some(WRITER_QUEUED));
        let retry = ai_step(&mut rt, &live, 120_200).unwrap();
        assert!(retry.writer.as_ref().unwrap().retry_no_step);
        assert_eq!(rt.targets[0].fires, 0);
        ai_finish(&mut rt, &retry, FireOutcome::of(Err(AI_DONE)), 120_300);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Done);
    }

    #[test]
    fn full_access_continuous_repeats_a_no_step_answer_without_new_output() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        rt.rule.spec.trigger = AutomationTrigger::Idle { quiet_ms: 60_000 };
        rt.rule.spec.full_access = Some(true);
        rt.rule.spec.writer.as_mut().unwrap().continuous = Some(true);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        assert!(!job.writer.as_ref().unwrap().retry_no_step);
        ai_finish(&mut rt, &job, FireOutcome::of(Err(AI_NO_STEP)), 60_100);
        assert!(ai_step(&mut rt, &live, 120_099).is_none());
        let retry = ai_step(&mut rt, &live, 120_100).unwrap();
        assert!(retry.writer.as_ref().unwrap().retry_no_step);
    }

    #[test]
    fn pausing_before_a_continuous_no_step_retry_blocks_the_scheduled_fire() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        rt.rule.spec.trigger = AutomationTrigger::Idle { quiet_ms: 60_000 };
        rt.rule.spec.full_access = Some(true);
        rt.rule.spec.writer.as_mut().unwrap().continuous = Some(true);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        ai_finish(&mut rt, &job, FireOutcome::of(Err(AI_NO_STEP)), 60_100);
        assert_eq!(rt.targets[0].next_fire_mono, Some(120_100));

        rt.pause().unwrap();
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 120_100, &mut out);
        assert!(out.fires.is_empty());
        assert_eq!(rt.targets[0].fires, 0);
        assert_eq!(rt.rule.status, AutomationStatus::Paused);
    }

    #[test]
    fn a_duplicate_waits_for_a_change_in_output_or_the_review_deadline() {
        let id = SessionId::generate();
        let live = [terminal(&id, Some("codex"))];
        for new_error in [false, true] {
            let mut rt = ai_rule(&id);
            assert!(ai_step(&mut rt, &live, 0).is_none());
            let mut watch = SessionWatch::new(WorkloadId::generate());
            let mut job = ai_step(&mut rt, &live, 60_000).unwrap();
            job.writer.as_mut().unwrap().request.output = watch.take_facts(false).output;
            ai_finish(
                &mut rt,
                &job,
                FireOutcome {
                    written: Some("Check CSV quoting".into()),
                    duplicate_for: Some(600_000),
                    ..FireOutcome::of(Err(AI_APPROVAL))
                },
                60_100,
            );
            assert_eq!(rt.targets[0].reason, Some("ai-duplicate"));
            assert_eq!(rt.targets[0].fires, 0);
            watch.on_output(120_000, "⠹ Working… (3s · esc to interrupt)\n".as_bytes());
            assert!(ai_step(&mut rt, &live, 130_000).is_none());
            if new_error {
                watch.on_output(131_000, b"error: CSV line 22\n");
                assert!(ai_step(&mut rt, &live, 140_000).is_some());
            } else {
                assert!(ai_step(&mut rt, &live, 660_100).is_some());
            }
        }
    }

    #[test]
    fn the_next_review_rates_only_the_previous_delivery() {
        use term_contracts::automation::AutomationWorkOutcome;
        let id = SessionId::generate();
        let live = [terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let first = ai_step(&mut rt, &live, 60_000).unwrap();
        ai_finish(
            &mut rt,
            &first,
            FireOutcome {
                written: Some("Fix CSV quoting".into()),
                output_cursor: Some(128),
                report: Some(writer::Report::default()),
                ..FireOutcome::of(Ok(()))
            },
            60_100,
        );
        let next = ai_step(&mut rt, &live, 120_000).unwrap();
        let mut report = writer::Report::default();
        report.outcome = AutomationWorkOutcome::Failed;
        ai_finish(
            &mut rt,
            &next,
            FireOutcome {
                written: Some("Inspect escaping rules".into()),
                report: Some(report),
                ..FireOutcome::of(Err(AI_APPROVAL))
            },
            120_100,
        );
        let target = rt.targets[0].state(120_100, 0);
        let progress = target.progress.unwrap();
        assert_eq!(progress.steps.len(), 1);
        assert_eq!(progress.steps[0].instruction, "Fix CSV quoting");
        assert_eq!(progress.steps[0].outcome, AutomationWorkOutcome::Failed);
        assert_eq!(target.fires, 1);
    }

    #[test]
    fn ai_delivery_reports_enter_only_for_confirmed_pty_writes() {
        for (submit, result, expected) in [
            (false, Ok(()), Some(false)),
            (true, Ok(()), Some(true)),
            (true, Err(CLI_DRAFT), None),
            (true, Err("left-unsent"), None),
            (true, Err("submit-timeout"), None),
        ] {
            let id = SessionId::generate();
            let live = vec![terminal(&id, Some("codex"))];
            let mut rt = ai_rule(&id);
            rt.rule.spec.submit = submit;
            assert!(ai_step(&mut rt, &live, 0).is_none());
            let job = ai_step(&mut rt, &live, 60_000).unwrap();
            rt.rule.spec.submit = !submit;
            let outcome = FireOutcome {
                written: Some("Inspect importer.rs".into()),
                output_cursor: Some(128),
                ..FireOutcome::of(result)
            };
            ai_finish(&mut rt, &job, outcome, 60_100);
            assert_eq!(rt.targets[0].ai_sent.len(), usize::from(result.is_ok()));
            if result.is_ok() {
                assert_eq!(rt.targets[0].ai_sent[0].cursor, Some(128));
                assert_eq!(rt.targets[0].ai_sent[0].submitted, submit);
            }
            let state = rt.targets[0].state(60_100, 0);
            assert_eq!(state.last_pty_submitted, expected);
            if result.is_ok() {
                assert!(ai_step(&mut rt, &live, 120_000).is_some());
                assert_eq!(rt.targets[0].state(120_000, 0).last_pty_submitted, None);
            }
        }
    }

    /// AI API가 키·요청을 받지 않으면(다시 불러도 같다) 쉬었다 두드리지 않고 그 터미널을
    /// 멈춰 알린다. 연결을 고치면 그 터미널이 저절로 다시 돌고, 기록에 그렇게 남는다.
    #[test]
    fn an_ai_writer_pauses_on_a_bad_key_and_resumes_when_the_connection_changes() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        for (reason, detail) in [
            (
                AI_AUTH,
                "HTTP 401 Unauthorized: Incorrect API key provided: ***",
            ),
            (
                AI_REJECTED,
                "HTTP 404 Not Found: The model `gpt-x` does not exist",
            ),
        ] {
            let at = rt.targets[0].clock.next_every_at;
            let job = ai_step(&mut rt, &live, at).expect("due");
            let events = ai_finish(
                &mut rt,
                &job,
                FireOutcome {
                    detail: Some(detail.into()),
                    ..FireOutcome::of(Err(reason))
                },
                at,
            );
            let paused = events
                .iter()
                .find(|e| e.change == AutomationChange::Paused)
                .expect("paused event");
            assert_eq!(
                (paused.reason_code.as_deref(), paused.detail.as_deref()),
                (Some(reason), Some(detail))
            );
            let state = rt.targets[0].state(at, 0);
            assert_eq!(state.phase, AutomationTargetPhase::Paused);
            assert_eq!(state.detail.as_deref(), Some(detail));
            assert_eq!(rt.targets[0].clock.fail_streak, 0, "실패로 세지 않는다");
            assert!(
                ai_step(&mut rt, &live, at + 3_600_000).is_none(),
                "고치기 전에는 다시 부르지 않는다"
            );

            // 연결을 고쳤다 — 다시 돌고, 다음 차례에 부른다.
            let fixed_at = at + 3_600_000;
            let mut out = Outbox::default();
            reconnect_rules(std::slice::from_mut(&mut rt), fixed_at, &mut out);
            assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
            assert_eq!(rt.targets[0].state(fixed_at, 0).detail, None);
            assert!(out
                .events
                .iter()
                .any(|e| e.change == AutomationChange::Updated
                    && e.session_id.as_ref() == Some(&id)
                    && e.reason_code.as_deref() == Some(AI_RECONNECTED)));
            assert!(ai_step(&mut rt, &live, fixed_at + 1_000).is_none());
        }
        // 초안으로 멈춘 것은 연결을 바꿔도 그대로 — 연결과 무관하다.
        let at = rt.targets[0].clock.next_every_at;
        rt.targets[0].phase = AutomationTargetPhase::Paused;
        rt.targets[0].reason = Some(CLI_DRAFT);
        let mut out = Outbox::default();
        reconnect_rules(std::slice::from_mut(&mut rt), at + 1_000, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Paused);
        assert_eq!(rt.targets[0].reason, Some(CLI_DRAFT));
        assert!(out.events.is_empty());
    }

    #[test]
    fn a_slow_ai_failure_waits_for_backoff_after_the_response() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).expect("first writer call");
        let failed_at = job.decided_at + 90_000;
        assert!(ai_step(&mut rt, &live, failed_at).is_none());
        ai_finish(&mut rt, &job, FireOutcome::of(Err(AI_ERROR)), failed_at);

        let retry_at = failed_at + decide::BACKOFF_BASE_MS;
        assert!(
            ai_step(&mut rt, &live, failed_at + 1).is_none(),
            "a slow failure must not immediately start another writer call"
        );
        assert_eq!(rt.targets[0].reason, Some(AI_ERROR));
        assert_eq!(rt.targets[0].next_fire_mono, Some(retry_at));
        assert!(ai_step(&mut rt, &live, retry_at - 1).is_none());
        assert!(ai_step(&mut rt, &live, retry_at).is_some());
    }

    #[test]
    fn ai_retry_cancellation_does_not_record_another_failure() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let first = ai_step(&mut rt, &live, 60_000).unwrap();
        ai_finish(&mut rt, &first, FireOutcome::of(Err(AI_ERROR)), 65_000);
        let retry = ai_step(&mut rt, &live, 95_000).unwrap();
        rt.rule.status = AutomationStatus::Paused;
        let events = ai_finish(&mut rt, &retry, FireOutcome::of(Err(DEFERRED)), 101_000);
        assert!(events.is_empty());
        assert!(!rt.targets[0].in_flight());
        assert_eq!(rt.targets[0].fires, 0);
        assert_eq!(rt.targets[0].clock.fail_streak, 1);
        assert_eq!(rt.targets[0].clock.last_failed, Some(65_000));
        assert!(ai_step(&mut rt, &live, 300_000).is_none());

        resume(&mut rt, 300_000);
        assert!(ai_step(&mut rt, &live, 359_999).is_none());
        assert!(ai_step(&mut rt, &live, 360_000).is_some());
    }

    #[test]
    fn ai_retry_wait_grows_from_each_failure_caps_and_resets_after_success() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let mut job = ai_step(&mut rt, &live, 60_000).unwrap();
        for seconds in [30, 60, 120, 240, 480, 960, 1_800, 1_800] {
            let failed_at = job.decided_at + 120_000;
            ai_finish(&mut rt, &job, FireOutcome::of(Err(AI_ERROR)), failed_at);
            let retry_at = failed_at + seconds * 1_000;
            assert!(ai_step(&mut rt, &live, retry_at - 1).is_none());
            assert_eq!(rt.targets[0].next_fire_mono, Some(retry_at));
            job = ai_step(&mut rt, &live, retry_at).expect("retry at the deadline");
        }
        ai_finish(&mut rt, &job, FireOutcome::of(Ok(())), job.decided_at);
        assert_eq!(rt.targets[0].fires, 1);
        let next = ai_step(&mut rt, &live, job.decided_at + 60_000).unwrap();
        let failed_at = next.decided_at + 5_000;
        ai_finish(&mut rt, &next, FireOutcome::of(Err(AI_ERROR)), failed_at);
        assert!(ai_step(&mut rt, &live, failed_at + 29_999).is_none());
        assert!(ai_step(&mut rt, &live, failed_at + 30_000).is_some());
    }

    /// 요청이 너무 잦다는 답(429)은 알려 준 시각까지(쉬는 시간보다 길면) 기다리며 그 이유를
    /// 보인다. AI를 부르지 못해 쉬는 중에 연결을 바꾸면 쉬는 시간을 접고 곧 다시 부른다.
    #[test]
    fn an_ai_writer_waits_out_a_rate_limit_and_retries_at_once_after_a_reconnect() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).expect("due");
        let events = ai_finish(
            &mut rt,
            &job,
            FireOutcome {
                detail: Some("HTTP 429 Too Many Requests: slow down".into()),
                retry_at: Some(60_000 + 300_000),
                ..FireOutcome::of(Err(AI_RATE_LIMITED))
            },
            job.decided_at,
        );
        assert!(events.iter().any(|e| e.change == AutomationChange::Failed
            && e.reason_code.as_deref() == Some(AI_RATE_LIMITED)));
        // 보통의 쉬는 시간(30초)이 지나도 알려 준 시각 전에는 부르지 않는다.
        assert!(ai_step(&mut rt, &live, 200_000).is_none());
        let waiting = rt.targets[0].state(200_000, 0);
        assert_eq!(waiting.reason_code.as_deref(), Some(AI_RATE_LIMITED));
        assert_eq!(rt.targets[0].next_fire_mono, Some(360_000));
        let job = ai_step(&mut rt, &live, 360_000).expect("retried at the time it said");

        // 이번에는 잠깐의 실패 — 쉬는 동안 연결을 바꾸면 곧바로 다시 부른다.
        ai_finish(
            &mut rt,
            &job,
            FireOutcome {
                detail: Some("could not connect to api.example.com".into()),
                ..FireOutcome::of(Err(AI_ERROR))
            },
            job.decided_at,
        );
        assert!(ai_step(&mut rt, &live, 361_000).is_none());
        assert_eq!(rt.targets[0].reason, Some(AI_ERROR));
        let mut out = Outbox::default();
        reconnect_rules(std::slice::from_mut(&mut rt), 362_000, &mut out);
        assert!(out
            .events
            .iter()
            .any(|e| e.reason_code.as_deref() == Some(AI_RECONNECTED)));
        assert!(
            ai_step(&mut rt, &live, 362_500).is_some(),
            "쉬는 시간을 접었다"
        );
    }

    #[test]
    fn temporary_ai_outage_waits_until_the_servers_retry_deadline() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).expect("due");
        ai_finish(
            &mut rt,
            &job,
            FireOutcome {
                detail: Some("HTTP 503 Service Unavailable".into()),
                retry_at: Some(180_000),
                ..FireOutcome::of(Err(AI_ERROR))
            },
            60_000,
        );
        assert!(ai_step(&mut rt, &live, 179_999).is_none());
        assert_eq!(rt.targets[0].reason, Some(AI_ERROR));
        assert_eq!(rt.targets[0].next_fire_mono, Some(180_000));
        assert!(ai_step(&mut rt, &live, 180_000).is_some());
    }

    /// 연결을 지운 뒤 도는 AI 규칙은 실패로 세고 쉬었다 다시 본다(끝내지 않는다).
    #[test]
    fn an_ai_writer_without_a_connection_waits_and_says_why() {
        use term_contracts::automation::AutomationWriter;
        let id = SessionId::generate();
        let live = vec![terminal(&id, None)];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 60_000,
        };
        rt.rule.spec.text = String::new();
        rt.rule.spec.writer = Some(AutomationWriter {
            suggest_commits: None,
            delegate_commits: None,
            policy: None,
            goal: "keep the build green".into(),
            continuous: None,
        });
        rt.rule.spec.stop_phrase = None;
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 0, &mut out);
        step_rule(&mut rt, &live, &HashMap::new(), 60_000, &mut out);
        let job = out.fires.pop().expect("due");
        assert_eq!(job.writer.as_ref().unwrap().agent, None);
        let mut out = Outbox::default();
        {
            let RuleRt { rule, targets, .. } = &mut rt;
            apply_outcome(
                rule,
                &mut targets[0],
                &job,
                FireOutcome::of(Err(AI_NOT_CONFIGURED)),
                job.decided_at,
                &mut out,
            );
        }
        assert!(out
            .events
            .iter()
            .any(|e| e.change == AutomationChange::Failed
                && e.reason_code.as_deref() == Some(AI_NOT_CONFIGURED)));
        step_rule(&mut rt, &live, &HashMap::new(), 61_000, &mut out);
        assert_eq!(rt.targets[0].reason, Some(AI_NOT_CONFIGURED));
        assert_ne!(rt.targets[0].phase, AutomationTargetPhase::Done);
    }

    #[test]
    fn protected_rules_hold_unsent_input_and_password_prompts_then_release() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, None)];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.protected = Some(true);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 0, &mut out);
        let mut facts = HashMap::from([(
            id.clone(),
            WatchFacts {
                line_dirty: true,
                ..WatchFacts::default()
            },
        )]);
        step_rule(&mut rt, &live, &facts, 10_000, &mut out);
        assert!(out.fires.is_empty());
        assert_eq!(rt.targets[0].reason, Some("unsent-input"));

        facts.get_mut(&id).unwrap().line_dirty = false;
        facts.get_mut(&id).unwrap().screen_block = Some("secret-prompt");
        step_rule(&mut rt, &live, &facts, 10_100, &mut out);
        assert!(out.fires.is_empty());
        assert_eq!(rt.targets[0].reason, Some("secret-prompt"));

        facts.get_mut(&id).unwrap().screen_block = None;
        step_rule(&mut rt, &live, &facts, 10_200, &mut out);
        assert_eq!(out.fires.len(), 1);
        assert!(out.fires[0].protected);
        assert!(out
            .events
            .iter()
            .any(|event| event.reason_code.as_deref() == Some("released")));
    }

    #[test]
    fn editing_after_approval_revokes_the_write_and_restores_a_fresh_review() {
        let id = SessionId::generate();
        let added = SessionId::generate();
        let live = [terminal(&id, Some("codex")), terminal(&added, None)];
        let mut rt = ai_rule(&id);
        rt.rule.spec.protected = Some(true);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        let mut out = Outbox::default();
        apply_outcome(
            &rt.rule,
            &mut rt.targets[0],
            &job,
            FireOutcome {
                written: Some("review this".into()),
                ..FireOutcome::of(Err(AI_APPROVAL))
            },
            60_001,
            &mut out,
        );
        let old = rt.targets[0].state(60_002, 0).review_id.unwrap();
        review_target(
            &mut rt,
            &id,
            &old,
            AutomationAction::Approve,
            &HashMap::new(),
            &mut out,
        )
        .unwrap();
        let approved = out.fires.pop().unwrap();
        let mut engine = Engine {
            rules: vec![rt],
            ..Engine::default()
        };
        assert!(engine.wants_fire(&approved, 60_003, 0));
        let mut spec = engine.rules[0].rule.spec.clone();
        spec.target = AutomationTarget::Sessions {
            session_ids: vec![id.clone(), added],
        };
        edit_with_fence(&mut engine.rules[0], spec, &live, 60_004, &mut out);
        assert!(!engine.wants_fire(&approved, 60_005, 0));
        let rt = &mut engine.rules[0];
        complete(rt, &approved, Err(DEFERRED));
        let current = rt.targets[0].state(60_006, 0);
        assert_eq!(current.fires, 0);
        assert_eq!(current.pending_text.as_deref(), Some("review this"));
        assert_ne!(current.review_id.unwrap(), old);
        assert_eq!(current.review_status, Some(AutomationReviewStatus::Pending));
        assert_eq!(rt.targets.len(), 2);
    }

    #[test]
    fn approved_job_consumes_its_id_even_after_failure_or_pause() {
        let id = SessionId::generate();
        let live = [terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        rt.rule.spec.protected = Some(true);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        let mut out = Outbox::default();
        apply_outcome(
            &rt.rule,
            &mut rt.targets[0],
            &job,
            FireOutcome {
                written: Some("review this".into()),
                ..FireOutcome::of(Err(AI_APPROVAL))
            },
            60_001,
            &mut out,
        );
        let approve = |rt: &mut RuleRt, token: &str, out: &mut Outbox| {
            review_target(
                rt,
                &id,
                token,
                AutomationAction::Approve,
                &HashMap::new(),
                out,
            )
        };
        let old = rt.targets[0].state(60_002, 0).review_id.unwrap();
        rt.pause().unwrap();
        resume(&mut rt, 60_003);
        assert!(approve(&mut rt, &old, &mut out).is_err());

        for (reason, cancel, fresh_key) in [
            ("input-blocked", false, true),
            (DEFERRED, true, true),
            ("write-failed", false, false),
            ("approval-interrupted", false, false),
        ] {
            let token = rt.targets[0].state(60_004, 0).review_id.unwrap();
            approve(&mut rt, &token, &mut out).unwrap();
            let approved = out.fires.pop().unwrap();
            let audit = approved.audit.as_ref().unwrap();
            assert_ne!(audit.proposal_id, token);
            assert_eq!(out.events.last().unwrap().audit.as_ref(), Some(audit));
            // Deleted rules have no runtime target left to record the result.
            let mut orphan = Vec::new();
            let result = if cancel { Err(DEFERRED) } else { Ok(()) };
            history::link_result(&approved, result, &mut orphan);
            history::link_result(&approved, result, &mut orphan);
            assert_eq!(orphan.len(), 1);
            assert_eq!(orphan[0].audit.as_ref(), Some(audit));
            assert_eq!(
                orphan[0].change,
                if cancel {
                    AutomationChange::Failed
                } else {
                    AutomationChange::Fired
                }
            );
            assert!(rt.targets[0].state(60_004, 0).review_id.is_none());
            assert!(approve(&mut rt, &token, &mut out).is_err());
            if cancel {
                rt.pause().unwrap();
                resume(&mut rt, 60_005);
            }
            let result = complete(&mut rt, &approved, Err(reason));
            let again = rt.targets[0].state(60_006, 0);
            assert_eq!(again.review_status, Some(AutomationReviewStatus::Pending));
            assert_eq!(again.pending_text.as_deref(), Some("review this"));
            assert_ne!(again.review_id.as_deref(), Some(token.as_str()));
            let pending = &rt.targets[0].pending.as_ref().unwrap().job;
            assert_eq!(pending.delivery_key() != approved.delivery_key(), fresh_key);
            assert_eq!(pending.correlation_id, approved.correlation_id);
            assert_eq!(pending.submit, approved.submit);
            assert_eq!(again.fires, 0);
            assert_eq!(
                result.events.last().unwrap().reason_code.as_deref(),
                Some(if cancel {
                    "approval-interrupted"
                } else {
                    reason
                })
            );
            assert!(approve(&mut rt, &token, &mut out).is_err());
            assert!(out.fires.is_empty());
        }
    }

    #[test]
    fn reviewed_multiline_timeout_needs_manual_recovery() {
        let id = SessionId::generate();
        let live = [terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        rt.rule.spec.protected = Some(true);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let mut job = ai_step(&mut rt, &live, 60_000).unwrap();
        job.approved = true;
        let mut out = Outbox::default();
        apply_outcome(
            &rt.rule,
            &mut rt.targets[0],
            &job,
            FireOutcome {
                written: Some("one\ntwo".into()),
                ..FireOutcome::of(Err("submit-timeout"))
            },
            62_000,
            &mut out,
        );
        let mut watch = SessionWatch::new(job.workload_id.clone());
        watch.line_dirty = true;
        let partial = rt.targets[0].partial.as_ref().unwrap();
        assert!(undo_safety_block(partial, &watch).is_some());
        assert!(ai_step(&mut rt, &live, 130_000).is_none());
        assert_eq!(rt.targets[0].review, Some(AutomationReviewStatus::Partial));
        let facts = WatchFacts {
            last_user_input_ms: Some(130_001),
            ..Default::default()
        };
        step_rule(
            &mut rt,
            &live,
            &HashMap::from([(id, facts)]),
            130_002,
            &mut out,
        );
        assert!(rt.targets[0].partial.is_none());
        assert!(out.fires.is_empty());
    }

    #[test]
    fn protected_ai_review_approves_the_same_text_or_rejects_the_turn() {
        use term_contracts::automation::AutomationWriter;
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 60_000,
        };
        rt.rule.spec.text = String::new();
        rt.rule.spec.writer = Some(AutomationWriter {
            suggest_commits: None,
            delegate_commits: None,
            policy: None,
            goal: "ship safely".into(),
            continuous: None,
        });
        rt.rule.spec.protected = Some(true);
        rt.rule.spec.stop_phrase = None;
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 0, &mut out);
        step_rule(&mut rt, &live, &HashMap::new(), 60_000, &mut out);
        let job = out.fires.pop().expect("AI job");
        {
            let RuleRt { rule, targets, .. } = &mut rt;
            apply_outcome(
                rule,
                &mut targets[0],
                &job,
                FireOutcome {
                    written: Some("review this".into()),
                    ..FireOutcome::of(Err(AI_APPROVAL))
                },
                60_001,
                &mut out,
            );
        }
        let waiting = rt.targets[0].state(60_001, 0);
        assert_eq!(waiting.fires, 0);
        assert_eq!(waiting.pending_text.as_deref(), Some("review this"));
        assert_eq!(waiting.review_status, Some(AutomationReviewStatus::Pending));

        // 연결을 교체하면 세션 출력이 그대로여도 이전 모델의 지시는 승인할 수 없다.
        let writer = rt.targets[0]
            .pending
            .as_mut()
            .unwrap()
            .job
            .writer
            .as_mut()
            .unwrap();
        let current_generation = writer.config_generation;
        writer.config_generation = current_generation.wrapping_add(1);
        assert_eq!(rt.targets[0].state(60_002, 0).draft_stale, Some(true));
        let mut out = Outbox::default();
        assert!(review_target(
            &mut rt,
            &id,
            waiting.review_id.as_deref().unwrap(),
            AutomationAction::Approve,
            &HashMap::new(),
            &mut out
        )
        .is_err());
        assert!(out.fires.is_empty());
        rt.targets[0]
            .pending
            .as_mut()
            .unwrap()
            .job
            .writer
            .as_mut()
            .unwrap()
            .config_generation = current_generation;
        review_target(
            &mut rt,
            &id,
            waiting.review_id.as_deref().unwrap(),
            AutomationAction::Approve,
            &HashMap::new(),
            &mut out,
        )
        .unwrap();
        let approved = out.fires.pop().expect("approved job");
        assert!(approved.approved);
        assert_eq!(approved.text, "review this");
        {
            let RuleRt { rule, targets, .. } = &mut rt;
            apply_outcome(
                rule,
                &mut targets[0],
                &approved,
                FireOutcome {
                    written: Some("review this".into()),
                    ..FireOutcome::of(Ok(()))
                },
                60_003,
                &mut out,
            );
        }
        assert_eq!(rt.targets[0].fires, 1);
        assert!(rt.targets[0].pending.is_none());

        step_rule(&mut rt, &live, &HashMap::new(), 120_000, &mut out);
        let second = out.fires.pop().expect("second AI job");
        {
            let RuleRt { rule, targets, .. } = &mut rt;
            apply_outcome(
                rule,
                &mut targets[0],
                &second,
                FireOutcome {
                    written: Some("reject this".into()),
                    ..FireOutcome::of(Err(AI_APPROVAL))
                },
                120_001,
                &mut out,
            );
        }
        let next = rt.targets[0].state(120_002, 0);
        assert_ne!(waiting.review_id, next.review_id);
        let changed = HashMap::from([(id.clone(), 120_002)]);
        assert!(review_target(
            &mut rt,
            &id,
            next.review_id.as_deref().unwrap(),
            AutomationAction::Approve,
            &changed,
            &mut out
        )
        .is_err());
        assert!(regenerate_draft(
            &mut rt,
            &live,
            &id,
            waiting.review_id.as_deref(),
            120_002,
            &changed,
            &mut out
        )
        .is_err());
        assert!(out.fires.is_empty());
        assert_eq!(rt.targets[0].state(120_002, 0), next);
        for action in [AutomationAction::Approve, AutomationAction::Reject] {
            let err = review_target(
                &mut rt,
                &id,
                waiting.review_id.as_deref().unwrap(),
                action,
                &changed,
                &mut out,
            )
            .unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidState);
            assert!(out.fires.is_empty());
            assert_eq!(rt.targets[0].state(120_002, 0), next);
        }
        review_target(
            &mut rt,
            &id,
            next.review_id.as_deref().unwrap(),
            AutomationAction::Reject,
            &changed,
            &mut out,
        )
        .unwrap();
        assert_eq!(rt.targets[0].fires, 1);
        assert_eq!(rt.targets[0].review, Some(AutomationReviewStatus::Rejected));
        assert!(rt.targets[0].pending.is_none());
        step_rule(&mut rt, &live, &HashMap::new(), 120_002, &mut out);
        assert!(out.fires.is_empty(), "rejection must not rewrite the turn");
    }

    #[test]
    fn partial_ai_input_exposes_recovery_state_across_pause_and_resume() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        let mut out = Outbox::default();
        apply_outcome(
            &rt.rule,
            &mut rt.targets[0],
            &job,
            FireOutcome {
                result: Err("left-unsent"),
                written: Some("partially entered".into()),
                ..FireOutcome::of(Ok(()))
            },
            60_001,
            &mut out,
        );
        let partial = rt.targets[0].state(60_001, 0);
        assert_eq!(partial.phase, AutomationTargetPhase::Paused);
        assert_eq!(partial.review_status, Some(AutomationReviewStatus::Partial));
        assert_eq!(partial.pending_text.as_deref(), Some("partially entered"));
        assert!(partial.review_id.is_some());

        rt.pause().unwrap();
        resume(&mut rt, 70_000);
        assert_eq!(
            rt.targets[0].state(70_000, 0).review_status,
            Some(AutomationReviewStatus::Partial)
        );

        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        apply_outcome(
            &rt.rule,
            &mut rt.targets[0],
            &job,
            FireOutcome {
                result: Err("left-unsent"),
                written: Some("first\nsecond".into()),
                ..FireOutcome::of(Ok(()))
            },
            60_001,
            &mut out,
        );
        assert!(
            rt.targets[0].partial.is_none(),
            "Ctrl-U cannot safely undo multiple lines"
        );
    }

    #[test]
    fn partial_undo_requires_the_original_untouched_input_line() {
        let workload_id = WorkloadId::generate();
        let partial = PartialInput {
            audit: None,
            id: "review-1".into(),
            text: "partial".into(),
            workload_id: workload_id.clone(),
            since: 100,
            at: 200,
        };
        let mut watch = SessionWatch::new(workload_id);
        watch.line_dirty = true;
        watch.last_user_input_ms = Some(99);
        watch.last_injected_ms = Some(150);
        assert_eq!(undo_safety_block(&partial, &watch), None);

        watch.last_user_input_ms = Some(100);
        assert!(undo_safety_block(&partial, &watch).is_some());
        watch.last_user_input_ms = None;
        watch.last_injected_ms = Some(201);
        assert!(undo_safety_block(&partial, &watch).is_some());
        watch.last_injected_ms = Some(150);
        watch.turn_started_ms = Some(201);
        assert!(undo_safety_block(&partial, &watch).is_some());
        watch.turn_started_ms = None;
        watch.line_dirty = false;
        assert!(undo_safety_block(&partial, &watch).is_some());
    }

    #[test]
    fn undo_recheck_holds_the_same_line_when_the_watch_is_gone() {
        let workload_id = WorkloadId::generate();
        let partial = PartialInput {
            audit: None,
            id: "review-1".into(),
            text: "partial".into(),
            workload_id: workload_id.clone(),
            since: 100,
            at: 200,
        };
        let mut watch = SessionWatch::new(workload_id);
        watch.line_dirty = true;
        watch.last_user_input_ms = Some(99);
        watch.last_injected_ms = Some(150);
        assert_eq!(undo_recheck_block(&partial, Some(&watch)), None);

        // 엔진을 놓은 뒤 감시가 치워졌다 — 그 줄이 누구 것인지 모른다.
        assert_eq!(
            undo_recheck_block(&partial, None),
            Some("the terminal is no longer watched")
        );
        // 그새 사람이 쳤다 — 엔진 안에서 본 것과 같은 조건으로 걸린다.
        watch.last_user_input_ms = Some(100);
        assert_eq!(
            undo_recheck_block(&partial, Some(&watch)),
            Some("the person changed the input after the partial AI write")
        );
    }

    #[test]
    fn an_undone_target_stops_looking_like_partial_input() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, Some("codex"))];
        let mut rt = ai_rule(&id);
        assert!(ai_step(&mut rt, &live, 0).is_none());
        let job = ai_step(&mut rt, &live, 60_000).unwrap();
        let mut out = Outbox::default();
        apply_outcome(
            &rt.rule,
            &mut rt.targets[0],
            &job,
            FireOutcome {
                result: Err("left-unsent"),
                written: Some("partially entered".into()),
                ..FireOutcome::of(Ok(()))
            },
            60_001,
            &mut out,
        );
        let before = rt.targets[0].state(60_001, 0);
        assert_eq!(before.review_status, Some(AutomationReviewStatus::Partial));
        assert_eq!(before.pending_text.as_deref(), Some("partially entered"));
        let partial_id = before.review_id.clone().expect("the partial review id");

        rt.targets[0].mark_undone(60_002, &rt.rule.spec.trigger, &partial_id);

        // 복구 상태가 접혔다 — `partial.is_some()`만 보는 쪽이 되돌린 대상을 막지 않는다.
        assert!(rt.targets[0].partial.is_none());
        assert_eq!(rt.targets[0].review, Some(AutomationReviewStatus::Undone));
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        assert_eq!(rt.targets[0].reason, Some("undone"));
        // 되돌린 글은 내보내지 않지만 검토 ID는 남긴다 — 응답을 유실한 요청이 대조한다.
        let after = rt.targets[0].state(60_002, 0);
        assert_eq!(after.review_status, Some(AutomationReviewStatus::Undone));
        assert_eq!(after.pending_text, None);
        assert_eq!(after.review_id.as_deref(), Some(partial_id.as_str()));
        // 다른 검토 상태로 넘어가면 저절로 사라진다.
        rt.targets[0].review = Some(AutomationReviewStatus::Pending);
        assert_eq!(rt.targets[0].state(60_003, 0).review_id, None);
    }

    #[test]
    fn priority_changes_fence_pending_and_running_competitors() {
        let pending_session = SessionId::generate();
        let running_session = SessionId::generate();
        let live = vec![
            terminal(&pending_session, Some("codex")),
            terminal(&running_session, Some("codex")),
        ];
        let mut pending = ai_rule(&pending_session);
        pending.rule.spec.protected = Some(true);
        assert!(ai_step(&mut pending, &live, 0).is_none());
        let pending_job = ai_step(&mut pending, &live, 60_000).unwrap();
        let mut out = Outbox::default();
        apply_outcome(
            &pending.rule,
            &mut pending.targets[0],
            &pending_job,
            FireOutcome {
                written: Some("old review".into()),
                ..FireOutcome::of(Err(AI_APPROVAL))
            },
            60_001,
            &mut out,
        );
        assert!(pending.targets[0].pending.is_some());

        let mut running = ai_rule(&running_session);
        assert!(ai_step(&mut running, &live, 0).is_none());
        let running_job = ai_step(&mut running, &live, 60_000).unwrap();
        let mut promoted = ai_rule(&pending_session);
        promoted.rule.spec.target = AutomationTarget::Sessions {
            session_ids: vec![pending_session.clone(), running_session.clone()],
        };
        sync_targets(&mut promoted, &live, 0, &mut out);
        let promoted_id = promoted.rule.rule_id.clone();
        let pending_id = pending.rule.rule_id.clone();
        let running_id = running.rule.rule_id.clone();
        let old_generations = [pending.targets[0].generation, running.targets[0].generation];
        let mut engine = Engine {
            rules: vec![pending, running, promoted],
            ..Engine::default()
        };
        for id in [&pending_id, &running_id] {
            engine.rule_revisions.insert(id.clone(), "0".into());
        }
        engine
            .drafted
            .insert(pending_session.clone(), (pending_id.clone(), 60_001));
        engine
            .drafted
            .insert(running_session.clone(), (running_id.clone(), 60_000));

        invalidate_priority_conflicts(&mut engine, &promoted_id, 61_000, &mut out);
        assert!(engine.drafted.is_empty());
        for (index, id, generation) in [
            (0, pending_id, old_generations[0]),
            (1, running_id, old_generations[1]),
        ] {
            let target = &engine.rules[index].targets[0];
            assert!(target.pending.is_none());
            assert_eq!(target.fire_state, FireState::Idle);
            assert_ne!(target.generation, generation);
            assert_ne!(engine.rule_revisions[&id], "0");
        }
        assert!(!engine.wants_fire(&pending_job, 61_001, 0));
        assert!(!engine.wants_fire(&running_job, 61_001, 0));
    }

    #[test]
    fn equal_timestamp_rules_have_the_same_creation_and_restore_priority() {
        let session = SessionId::generate();
        let mut a = ai_rule(&session);
        let mut b = ai_rule(&session);
        a.rule.created_at_ms = 100;
        b.rule.created_at_ms = 100;
        let expected = [&a, &b]
            .into_iter()
            .min_by(|a, b| rule_priority(&a.rule).cmp(&rule_priority(&b.rule)))
            .unwrap()
            .rule
            .rule_id
            .clone();
        let mut reversed = [b, a];
        reversed.sort_by(|a, b| rule_priority(&a.rule).cmp(&rule_priority(&b.rule)));
        assert_eq!(reversed[0].rule.rule_id, expected);

        reversed[0].rule.created_at_ms = 200;
        reversed.sort_by(|a, b| rule_priority(&a.rule).cmp(&rule_priority(&b.rule)));
        assert_eq!(reversed[0].rule.created_at_ms, 100);

        reversed[1].rule.spec.priority = Some(-1);
        reversed.sort_by(|a, b| rule_priority(&a.rule).cmp(&rule_priority(&b.rule)));
        assert_eq!(reversed[0].rule.spec.priority, Some(-1));
        assert_eq!(reversed[0].rule.created_at_ms, 200);
    }

    #[test]
    fn a_local_refusal_is_deferred_instead_of_counted_as_an_ai_error() {
        let deferred = unwritten_from(writer::Failure::admission(), 10_000);
        assert_eq!(
            (deferred.reason, deferred.retry_at),
            (DEFERRED, Some(10_000 + ADMISSION_RETRY_MS))
        );
        let failed = unwritten_from(writer::Failure::transient("provider unavailable"), 10_000);
        assert_eq!((failed.reason, failed.retry_at), (AI_ERROR, None));
        let rejected = unwritten_from(
            writer::Failure::new(
                writer::FailureKind::RejectedMaxTokens,
                "provider rejected max_tokens",
            ),
            10_000,
        );
        assert_eq!((rejected.reason, rejected.retry_at), (AI_MAX_TOKENS, None));
    }
}
