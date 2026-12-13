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

mod decide;
mod draft;
mod guard;
pub(crate) mod handoff;
mod inject;
mod keys;
mod progress;
mod screen;
mod shell;
pub(crate) use screen::Stripper;
pub(crate) use writer::{mask_secrets, screen_digest};
pub(crate) mod writer;

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use term_contracts::automation::AutomationRuleSnapshot;
use term_contracts::automation::{
    clip_detail, clip_for_event, contains_ignore_ascii_case, limits, AutomationAction,
    AutomationAiConfigResult, AutomationAiSetParams, AutomationChange, AutomationChangedPayload,
    AutomationListResult, AutomationRule, AutomationSpec, AutomationStatus, AutomationTarget,
    AutomationTargetPhase, AutomationTargetState, AutomationTrigger, AutomationUpdateParams,
};
use term_contracts::automation::{AutomationFireReceipt, AutomationFireStatus};
use term_contracts::error::{ErrorCode, RpcError};
use term_contracts::ids::{AutomationId, ProcessIdentity, RequestId, SessionId, ViewId, WorkloadId};
use term_contracts::launch::LaunchMode;
use term_contracts::rpc::RpcEventKind;
use term_contracts::snapshot::AgentUsageLimits;
use term_contracts::state::WorkloadState;

use crate::scheduled_commands::{actor_for, wall_now_ms};
use crate::sessions::SessionEntry;
use crate::state::DaemonState;

use decide::{Due, GuardFacts, SessionClock, TargetClock};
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
    claim_injection_inner(state, session_id, submitted, false)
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
    watch.claim_delegated(now, submitted)?;
    Ok(now)
}

/// 출력이 아직 없어도 커널의 줄 입력 큐에 안전하게 맡길 수 있는 셸만 첫 출력 전 입력을 허용한다.
/// 셸이 앞에 있는지는 부르는 쪽이 확인하고, 미읽기 글자나 비정규 입력 모드는 허용하지 않는다.
pub fn claim_shell_injection(
    state: &DaemonState,
    actor: &term_pty::actor::SessionActorHandle,
    session_id: &SessionId,
    submitted: bool,
) -> Result<u64, &'static str> {
    claim_injection_inner(state, session_id, submitted, shell_input_can_queue(actor))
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
    if let Some(reason) = decide::guard(
        &GuardFacts {
            line_dirty: watch.line_dirty,
            // 다른 규칙·예약이 방금 쳤으면 잇달아 치지 않는다.
            last_fired: watch.last_injected_ms,
            ..prompt_guards(watch)
        },
        now,
    ) {
        return Err(reason);
    }
    watch.on_injected(now, submitted);
    Ok(now)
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

/// 차례를 잡은 뒤에도 글자와 Enter 사이에 새 물음이 뜰 수 있다. 이 시도가 만든
/// 쿨다운과 편집 중인 초안은 제외하고, PTY에 쓸 때마다 다시 살핀다.
fn block_after_claim(session_id: &SessionId, attempt_ms: u64, now: u64) -> Option<&'static str> {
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
    decide::guard(&prompt_guards(watch), now)
}

/// 대신 친 글자는 들어갔는데 Enter를 치지 못했다 — 보내지 않은 글자가 줄에 남았다.
/// 끝난 차례에 대한 답은 아니다. 다음 대신 입력은 사람이 그 줄을 보내거나 지울 때까지 기다린다.
fn note_left_unsent(session_id: &SessionId) {
    if let Some(watch) = watches().as_mut().and_then(|map| map.get_mut(session_id)) {
        watch.on_left_unsent();
    }
}

/// 대신 입력한 것이 터미널에 닿았다(`attempt_ms`는 `claim_injection`이 준 시각).
/// 쓰지 못한 시도는 부르지 않는다 — 끝난 차례에 대한 답이 아니다.
fn note_delivered(attempt_ms: u64, session_id: &SessionId, submitted: bool, typed: Typed) {
    if let Some(watch) = watches()
        .get_or_insert_with(HashMap::new)
        .get_mut(session_id)
    {
        watch.on_delivered(attempt_ms, submitted, typed);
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

// ---------------------------------------------------------------------------
// 엔진 상태

#[derive(Default)]
struct Engine {
    // AI가 글자만 쓰고 Enter 전에 중단한 줄. 규칙을 바꾸거나 지워도 같은
    // 터미널의 다른 자동 입력이 그 글자까지 제출해서는 안 된다.
    unsent_lines: HashMap<SessionId, u64>,
    loaded: bool,
    rules: Vec<RuleRt>,
    // 저장 시각은 상태 갱신에도 바뀐다. 설정 변경만 별도 버전으로 구분한다.
    rule_revisions: HashMap<AutomationId, String>,
    // 실행을 예약한 요청만 기록한다. 데몬 재시작 시에는 규칙 버전도 새로 발급한다.
    fire_requests: HashMap<RequestId, (AutomationId, String)>,
    // 설정·대상 수명과 별도로, 다른 규칙도 공유하는 터미널별 마지막 AI 실행 세대.
    latest_ai: HashMap<SessionId, u64>,
    /// 터미널마다 알린 마지막 초안(알린 규칙·시각) — 사람이 그 터미널에서 보낼 때까지 다른 규칙은 또
    /// 알리지 않는다(한 차례에 초안 하나).
    drafted: HashMap<SessionId, (AutomationId, u64)>,
    /// 최근 변화(최신 먼저).
    history: VecDeque<AutomationChangedPayload>,
}

/// 저장할 규칙 상태 — 엔진 잠금 안에서, 바뀐 순서 그대로 넣는다.
static PERSIST_QUEUE: Mutex<Vec<AutomationRule>> = Mutex::new(Vec::new());
static HISTORY_QUEUE: Mutex<Vec<AutomationChangedPayload>> = Mutex::new(Vec::new());
/// 저장은 한 흐름씩 넣은 순서대로 한다 — 틱·RPC·쓰기 스레드가 같은 규칙을 거의
/// 함께 바꿔도 늦은 상태(재개)를 이른 상태(끝남)가 저장소에서 덮지 않게.
static PERSIST_WRITER: Mutex<()> = Mutex::new(());

impl Engine {
    fn versioned(&self, rule: AutomationRule) -> AutomationRuleSnapshot {
        let rule_revision = self.rule_revisions.get(&rule.rule_id).cloned();
        let fire_generation = rule.spec.writer.as_ref().map(|_| {
            let ready = rule.targets.iter().filter(|t| {
                !matches!(t.phase, AutomationTargetPhase::Paused | AutomationTargetPhase::Done)
                    && t.in_flight != Some(true)
            });
            latest_generation(&self.latest_ai, ready.map(|t| &t.session_id))
        });
        AutomationRuleSnapshot {
            rule,
            rule_revision,
            fire_generation,
            applied_draft_key: None,
        }
    }

    fn cancel_session(&mut self, session_id: &SessionId) {
        self.latest_ai.remove(session_id);
        for target in self
            .rules
            .iter_mut()
            .flat_map(|rt| rt.targets.iter_mut().chain(&mut rt.parked))
        {
            if &target.session_id == session_id
                && matches!(
                    target.fire_state,
                    FireState::Running | FireState::ReviewOnly
                )
            {
                // 실행 소유권을 거두는 순간에 원인을 고정한다. 다음 틱의 대상 목록은
                // 이미 새 터미널로 바뀌었을 수 있다.
                target.fire_state = if target.reason == Some(AI_WRITING) {
                    FireState::SessionEnded
                } else {
                    FireState::Cancelled
                };
            }
        }
    }

    /// 엔진 잠금 안에서: 변화를 기록하고 저장할 상태를 바뀐 순서대로 줄 세운다.
    fn commit(&mut self, out: &mut Outbox) {
        // 스레드를 띄우기 전, 대상의 실행 중 전이와 같은 잠금에서 소유권을 정한다.
        for job in &mut out.fires {
            if let Some(ai) = &mut job.writer {
                ai.request.generation = next_generation();
                self.latest_ai.insert(job.session_id.clone(), ai.request.generation);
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
        for event in events {
            self.history.push_front(event.clone());
        }
        self.history.truncate(limits::HISTORY_RETAINED);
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
            self.latest_ai.get(&job.session_id).is_some_and(|&current| current != ai.request.generation)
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
    }
    settings.max_fires = spec.effective_max_fires();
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

#[derive(Clone, Copy, PartialEq, Eq)]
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
    fire_now: bool,
    armed_generation: Option<u64>,
    armed_owner: Option<WriterLease>,
    manual_fire: Option<AutomationFireReceipt>,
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
    review_draft: Option<draft::Draft>,
    /// 이 터미널에 AI가 써 보낸 최근 지시(다음 부름에 준다 — 오래된 것이 앞).
    ai_sent: Vec<String>,
    /// 마지막 보냄이 실패한 이유(성공하면 지운다) — 쉬는 동안 실패를 그대로 보인다.
    last_failure: Option<&'static str>,
    /// 이유를 풀어 쓴 한 줄(AI 호출이 실패한 원인·멈춘 이유·끝낸 요약).
    detail: Option<String>,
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
            fire_state: FireState::Idle,
            handoff_claimed: false,
            quota_hold_until: 0,
            handoff_agent: None,
            tree_fingerprint: None,
            stalls: 0,
            fire_now: false,
            armed_generation: None,
            armed_owner: None,
            manual_fire: None,
            draft_apply_key: None,
            generation: next_generation(),
            agent_pid: None,
            parked_at: 0,
            paused_at: 0,
            prompt_changed: false,
            review_draft: None,
            ai_sent: Vec::new(),
            last_failure: None,
            detail: None,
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
            fire_state: FireState::Idle,
            handoff_claimed: false,
            quota_hold_until: 0,
            handoff_agent: None,
            tree_fingerprint: None,
            stalls: 0,
            fire_now: false,
            armed_generation: None,
            armed_owner: None,
            manual_fire: None,
            draft_apply_key: None,
            generation: next_generation(),
            agent_pid: None,
            parked_at: 0,
            paused_at: 0,
            prompt_changed: false,
            review_draft: None,
            ai_sent: Vec::new(),
            last_failure: None,
            detail: None,
        }
    }

    fn finish(&mut self, reason: &'static str) {
        if !self.in_flight() {
            self.settle_manual_fire(AutomationFireStatus::Unconfirmed);
        }
        self.phase = AutomationTargetPhase::Done;
        self.reason = Some(reason);
        self.next_fire_mono = None;
        self.held_notified = None;
    }

    fn pause_unsent(&mut self) {
        self.settle_manual_fire(AutomationFireStatus::Unconfirmed);
        self.fire_now = false;
        self.next_fire_mono = None;
        self.phase = AutomationTargetPhase::Paused;
        self.reason = Some("left-unsent");
    }

    /// 재개: 멈춤·보류를 풀고 시계를 지금부터 다시 센다.
    fn rearm(&mut self, now: u64, trigger: &AutomationTrigger) {
        self.prompt_changed = false;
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
        // 사람이 다시 돌리라고 했다 — 다시 하기까지 쉬는 시간도 처음부터. 지난 보냄도 잊는다:
        // 되풀이 방지는 터미널의 마지막 입력 시각이 맡는다.
        self.clock.last_fired = None;
        self.clock.fail_streak = 0;
        self.clock.last_failed = None;
        self.clock.retry_not_before = None;
        // 진행 없음도 처음부터 — 사람이 손본 뒤 다시 돌린 것이다.
        self.tree_fingerprint = None;
        self.stalls = 0;
        self.settle_manual_fire(AutomationFireStatus::Unconfirmed);
        self.fire_now = false;
        self.last_failure = None;
        self.detail = None;
    }

    /// AI 연결을 바꿨다: 연결 문제(키·요청)로 멈췄으면 다시 돌리고, AI를 부르지 못해 쉬는
    /// 중이면 쉬는 시간을 접어 곧 다시 부른다. 바뀐 것이 있으면 true.
    fn reconnect_ai(&mut self, now: u64, trigger: &AutomationTrigger) -> bool {
        if self.phase == AutomationTargetPhase::Paused
            && matches!(self.reason, Some(AI_AUTH | AI_REJECTED | AI_QUOTA))
        {
            self.rearm(now, trigger);
            return true;
        }
        let resting = self.clock.fail_streak > 0
            && matches!(
                self.last_failure,
                Some(AI_ERROR | AI_RATE_LIMITED | AI_NOT_CONFIGURED)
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

    fn state_with_context(
        &self,
        now_mono: u64,
        now_wall: u64,
        context: &HashMap<SessionId, u64>,
    ) -> AutomationTargetState {
        AutomationTargetState {
            session_id: self.session_id.clone(),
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
                .and(self.detail.clone()),
            in_flight: self.in_flight().then_some(true),
            manual_fire: self.manual_fire.clone(),
            applied_draft_key: self.draft_apply_key.as_ref()
                .filter(|_| self.reason == Some("ai-draft-applied"))
                .cloned(),
            draft_preview: self.review_draft.as_ref()
                .filter(|_| self.reason == Some(CLI_DRAFT))
                .and_then(|draft| draft.preview.clone()),
            draft_id: self.review_draft.as_ref()
                .filter(|_| self.reason == Some(CLI_DRAFT))
                .map(|draft| draft.id.clone()),
            draft_stale: (self.reason == Some(CLI_DRAFT)
                && (self.prompt_changed
                    || self.review_draft.as_ref().is_some_and(draft::Draft::is_stale)
                    || context
                        .get(&self.session_id)
                        .is_some_and(|&changed_at| changed_at > self.paused_at)))
            .then_some(true),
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

/// 잠금 밖에서 할 일: 저장·방송·쓰기 스레드.
#[derive(Default)]
struct Outbox {
    unsent_lines: HashSet<SessionId>,
    persist: Vec<AutomationRule>,
    events: Vec<AutomationChangedPayload>,
    fires: Vec<FireJob>,
    // 이번 틱이 화면을 읽기 전에 이미 보내고 있던 터미널.
    writing_sessions: HashSet<SessionId>,
    // 이번 틱이 본, 터미널마다 남은 초안([`Engine::drafted`]).
    drafted: HashMap<SessionId, (AutomationId, u64)>,
}

impl Outbox {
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
        self.events.push(AutomationChangedPayload {
            rule_id: rule.rule_id.clone(),
            change,
            session_id: session_id.cloned(),
            reason_code: reason.map(str::to_string),
            name: (!rule.spec.name.is_empty()).then(|| rule.spec.name.clone()),
            text: text.map(clip_for_event),
            detail: detail.map(clip_detail),
            at_ms: wall_now_ms(),
        });
    }

    fn flush(mut self, state: &Arc<DaemonState>) {
        {
            let _writer = PERSIST_WRITER.lock().unwrap_or_else(|p| p.into_inner());
            let batch = {
                let mut queue = PERSIST_QUEUE.lock().unwrap_or_else(|p| p.into_inner());
                // 잠금 밖에서 만든 상태가 있으면(없어야 한다) 맨 뒤에 붙인다.
                queue.append(&mut self.persist);
                std::mem::take(&mut *queue)
            };
            let events =
                std::mem::take(&mut *HISTORY_QUEUE.lock().unwrap_or_else(|p| p.into_inner()));
            if !events.is_empty() {
                if let Err(error) = state
                    .storage
                    .append_automation_history(events, limits::HISTORY_RETAINED)
                {
                    tracing::warn!(%error, "automation history persist failed");
                }
            }
            for rule in batch {
                if let Err(error) = state.storage.update_automation_rule(rule) {
                    tracing::warn!(%error, "automation rule persist failed");
                }
            }
        }
        for event in self.events {
            // 방송 실패(연결 없음)는 무해하다 — 상태 전이 자체가 진실이다.
            if let Ok(value) = serde_json::to_value(&event) {
                state.broadcast_control(RpcEventKind::AutomationChanged, value);
            }
        }
        for job in self.fires {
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
            if let Err(error) = spawned {
                tracing::warn!(%error, "automation fire thread spawn failed");
                complete_fire(state, &job, FireOutcome::of(Err("write-failed")));
            }
        }
    }
}

struct FireJob {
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
}

/// AI가 보낼 글을 쓰는 보냄의 재료(정할 때의 것).
static AI_CONFIG_GENERATION: AtomicU64 = AtomicU64::new(0);

// 취소와 실행에 같은 단조 증가 번호를 쓴다. 같은 밀리초에 재개해도
// 취소 뒤 발급된 새 요청과 그 전에 시작한 요청을 구별한다.
#[derive(Clone, Default)]
struct AiRequest {
    generation: u64,
    // 취소 기준은 수동 예약 시점이다. 세션의 실행 소유권은 계속 commit 순서로 정한다.
    armed_generation: Option<u64>,
    input_cancel: Option<Arc<AtomicU64>>,
    user_input: Option<screen::UserInputEpoch>,
}

impl AiRequest {
    fn input_changed(&self) -> bool {
        self.user_input
            .as_ref()
            .is_some_and(|input| input.changed_since(self.armed_generation))
    }

    fn cancelled(&self) -> bool {
        let start = self.armed_generation.unwrap_or(self.generation);
        self.input_cancel
            .as_ref()
            .is_some_and(|cancel| cancel.load(Ordering::Acquire) > start)
    }
}

struct WriterJob {
    armed_owner: Option<WriterLease>,
    request: AiRequest,
    /// 작성을 시작한 AI 연결 세대 — 설정을 바꾸거나 지우면 이전 호출의 답을 버린다.
    config_generation: u64,
    goal: String,
    continuous: bool,
    forced: bool,
    agent: Option<String>,
    /// 요청할 때 관찰한 CLI. 필터가 없어도 응답 중 바뀌면 지난 문맥의 답이다.
    agent_pid: Option<u32>,
    /// 이 터미널에 AI가 써 보낸 최근 지시.
    sent: Vec<String>,
    fires: u32,
    max_fires: Option<u32>,
    /// 지시에 넣으면 안 되는 문구(멈춤 문구·출력 조건 문구 — 에코가 규칙을 스스로 끝내거나
    /// 다시 부른다).
    avoid: Vec<String>,
}

/// 쓰기 스레드가 돌려주는 것.
struct FireOutcome {
    review_draft: Option<draft::Draft>,
    result: Result<(), &'static str>,
    /// 진행 없음 검사 결과.
    checked: Option<progress::Checked>,
    /// AI가 쓴 글(보냈거나 보내려던 것).
    written: Option<String>,
    /// 이유를 풀어 쓴 한 줄(AI 호출이 실패한 원인·멈춘 이유·끝낸 요약).
    detail: Option<String>,
    /// 이 시각(데몬 단조 ms) 전에는 다시 하지 않는다 — AI API가 알린 기다릴 시간.
    retry_at: Option<u64>,
}

impl FireOutcome {
    fn of(result: Result<(), &'static str>) -> Self {
        FireOutcome {
            result,
            checked: None,
            written: None,
            review_draft: None,
            detail: None,
            retry_at: None,
        }
    }
}

/// AI가 목표를 이뤘다고 답했다(대상의 끝난 이유).
const AI_DONE: &str = "ai-done";
/// AI를 부르지 못했다(쉬는 시간 뒤 다시 한다).
const AI_ERROR: &str = "ai-error";
/// AI API가 요청이 너무 잦다고 했다(알려 준 시각, 모르면 쉬는 시간 뒤 다시 한다).
const AI_RATE_LIMITED: &str = "ai-rate-limited";
const CLI_QUOTA: &str = "cli-quota";
/// AI API가 키를 받지 않는다(대상이 멈춘 이유 — 연결을 고치거나 재개하면 풀린다).
const AI_AUTH: &str = "ai-auth";
const AI_QUOTA: &str = "ai-quota";
/// AI API가 요청을 받지 않는다 — 주소·모델·크레딧(대상이 멈춘 이유 — 연결을 고치거나
/// 재개하면 풀린다).
const AI_REJECTED: &str = "ai-rejected";
/// AI 연결을 바꿔 연결 문제로 멈췄거나 쉬던 터미널을 다시 돌린다(기록의 이유).
const AI_RECONNECTED: &str = "ai-reconnected";
/// AI 연결이 없다(쉬는 시간 뒤 다시 본다).
const AI_NOT_CONFIGURED: &str = "ai-not-configured";
/// AI가 다음 지시를 쓰는 중(쓰기 스레드가 도는 동안).
const AI_WRITING: &str = "ai-writing";
const AI_OWNER_CHANGED: &str = "ai-owner-changed";
const AI_SHELL_CHANGED: &str = "ai-shell-changed";
const AI_INPUT_CANCELLED: &str = "ai-input-cancelled";
const AI_INPUT_CHANGED: &str = "ai-input-changed";
const PROMPT_CHANGED: &str = "prompt-changed";
const AI_SESSION_ENDED: &str = "ai-session-ended";
const EDIT_REVIEW: &str = "edit-review";
const EDIT_CANCELLED: &str = "edit-cancelled";

/// 진행 없음 한도를 채워 보내지 않았다(대상의 끝난 이유이기도 하다).
const NO_PROGRESS: &str = "no-progress";
/// 쓰기 직전에 다시 보니 막혀 있어 이번에는 쓰지 않았다(실패 아님).
const DEFERRED: &str = "deferred";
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
    if let Err(error) = ensure_loaded(&state) {
        tracing::warn!(%error, "automation rules load failed");
        return; // The supervisor retries with backoff.
    }
    while !*shutdown.borrow() {
        tick(&state);
        std::thread::sleep(TICK);
    }
}

/// 저장된 규칙을 한 번 읽는다. 고른 터미널을 겨누던 규칙은 끝낸다 — 데몬
/// 재시작은 PTY를 죽이므로 그 세션들은 이 데몬에 없다.
fn ensure_loaded(state: &Arc<DaemonState>) -> Result<(), RpcError> {
    if engine().as_ref().is_some_and(|e| e.loaded) {
        return Ok(());
    }
    // The control connection is healthy while the rule store is unavailable.
    let stored = state.storage.list_automation_rules().map_err(|error| {
        RpcError::new(
            ErrorCode::Busy,
            format!("cannot restore automation rules: {error}"),
        )
    })?;
    let history = state
        .storage
        .list_automation_history(limits::HISTORY_RETAINED)
        .unwrap_or_else(|error| {
            tracing::warn!(%error, "automation history load failed");
            Vec::new()
        });
    let wall = wall_now_ms();
    let mut swept = Vec::new();
    let rules: Vec<RuleRt> = stored
        .into_iter()
        .map(|mut rule| {
            if rule.status != AutomationStatus::Ended
                && matches!(rule.spec.target, AutomationTarget::Sessions { .. })
            {
                rule.status = AutomationStatus::Ended;
                rule.ended_reason = Some("daemon-restart".into());
                rule.updated_at_ms = wall;
                swept.push(rule.clone());
            }
            RuleRt {
                rule,
                targets: Vec::new(),
                parked: Vec::new(),
            }
        })
        .collect();
    {
        let mut guard = engine();
        let engine = guard.get_or_insert_with(Engine::default);
        if engine.loaded {
            return Ok(());
        }
        // 재시작 전의 토큰(최초 버전 포함)을 다시 받아들이지 않는다.
        engine.rule_revisions = rules
            .iter()
            .filter(|rt| rt.rule.spec.writer.is_some())
            .map(|rt| (rt.rule.rule_id.clone(), uuid::Uuid::new_v4().to_string()))
            .collect();
        engine.rules = rules;
        engine.history = history.into();
        engine.loaded = true;
    }
    for rule in swept {
        if let Err(error) = state.storage.update_automation_rule(rule) {
            tracing::warn!(%error, "automation boot sweep failed");
        }
    }
    Ok(())
}

fn tick(state: &Arc<DaemonState>) {
    let now = state.now_ms();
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
        return;
    };
    mark_suspended(state, &mut live);
    let mut out = Outbox {
        writing_sessions,
        ..Outbox::default()
    };
    {
        let mut guard = engine();
        let engine = guard.get_or_insert_with(Engine::default);
        // 사람이 그 터미널에서 보냈거나 터미널이 없어졌으면 그 초안은 끝났다.
        engine.drafted.retain(|session, (_, at)| {
            facts
                .get(session)
                .is_some_and(|f| f.last_user_submit_ms.is_none_or(|sent| sent <= *at))
        });
        out.drafted = engine.drafted.clone();
        engine.check_unsent_lines(&facts, &mut out);
        for rt in &mut engine.rules {
            end_if_past(rt, wall, &mut out);
            step_rule(rt, &live, &facts, now, &mut out);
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
            target.finish(END_TIME);
        }
    }
    rt.parked.clear();
    rt.rule.status = AutomationStatus::Ended;
    rt.rule.ended_reason = Some(END_TIME.to_string());
    rt.rule.updated_at_ms = wall;
    out.persist.push(rt.rule.clone());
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

fn step_rule(
    rt: &mut RuleRt,
    live: &[Live],
    facts: &HashMap<SessionId, WatchFacts>,
    now: u64,
    out: &mut Outbox,
) {
    if rt.rule.status == AutomationStatus::Ended {
        return;
    }
    sync_targets(rt, live, now, out);
    let RuleRt { rule, targets, .. } = rt;
    let empty = WatchFacts::default();
    for target in targets.iter_mut() {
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
        if rule.status == AutomationStatus::Active {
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
                                (t.agent_pid.is_none() || t.agent_pid == l.agent_pid)
                                    && now.saturating_sub(t.parked_at) <= PARK_TTL_MS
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
                }
            }
            parked.retain(|t| {
                now.saturating_sub(t.parked_at) <= PARK_TTL_MS
                    && live.iter().any(|l| l.session_id == t.session_id)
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
    let spec = &rule.spec;
    if let AutomationTrigger::Output { phrase } = &spec.trigger {
        if screen::fresh_hit(f, phrase) {
            t.clock.phrase_hit_at = Some(now);
        }
    }
    if t.phase == AutomationTargetPhase::Paused && !t.in_flight() {
        resume_after_submit(spec, t, f, now);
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
    if f.kimi_quota_blocked {
        hold_target(rule, t, CLI_QUOTA, out);
        return;
    }
    let forced = t.fire_now;
    let due = if forced {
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
            t.reason = if t.clock.fail_streak > 0 && t.last_failure.is_some() {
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
                    Some(failure) if reason == "retry-wait" => failure,
                    _ => reason,
                };
                t.phase = AutomationTargetPhase::Watching;
                t.reason = Some(reason);
                t.held_notified = None;
                t.next_fire_mono = Some(until);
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
                    delegated: true,
                    // 위임 규칙은 확인 대기나 입력 중인 화면에서도 본다.
                    // 같은 화면을 보고 두 규칙이 보내지 않게, 이전 틱부터 작성 중인
                    // 입력과 이번 틱에 정한 입력도 터미널 단위로 가린다.
                    last_fired: if out.writing_sessions.contains(&t.session_id)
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
                    t.fire_now = false;
                    let text = if spec.writer.is_some() {
                        // AI가 쓴다 — 쓰기 스레드가 받아 온다.
                        String::new()
                    } else {
                        let Some(text) = spec.text_for(t.fires) else {
                            // 차례가 다 끝났다(보통은 마지막 단계를 보낸 순간 끝낸다).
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
                        request: AiRequest {
                            generation: 0, // 실행 확정 시 엔진 잠금 안에서 발급한다.
                            armed_generation: if forced { t.armed_generation.take() } else { None },
                            input_cancel: f.input_cancel.clone(),
                            user_input: f.user_input.clone(),
                        },
                        config_generation: AI_CONFIG_GENERATION.load(Ordering::Relaxed),
                        goal: writer.goal.clone(),
                        continuous: writer.continuous.unwrap_or(false),
                        forced,
                        agent: terminal.agent.clone(),
                        agent_pid: terminal.agent_pid,
                        sent: t.ai_sent.clone(),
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
                    t.reason = writer.is_some().then_some(AI_WRITING);
                    t.held_notified = None;
                    t.next_fire_mono = None;
                    // 조건(문구·다음 차례·조용한 시간)은 터미널에 닿았을 때 쓴 것으로 친다 —
                    // 쓰지 못했거나 미룬 보냄은 다시 해야 한다.
                    t.fire_state = FireState::Running;
                    t.last_pty_submitted = None;
                    out.fires.push(FireJob {
                        rule_id: rule.rule_id.clone(),
                        generation: t.generation,
                        decided_at: now,
                        session_id: t.session_id.clone(),
                        workload_id: terminal.workload_id.clone(),
                        text,
                        submit: rule.spec.submit,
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
    out.persist.push(rt.rule.clone());
    out.event(&rt.rule, AutomationChange::Ended, None, Some(reason), None);
}

// ---------------------------------------------------------------------------
// 쓰기

fn hold_target(rule: &AutomationRule, t: &mut TargetRt, reason: &'static str, out: &mut Outbox) {
    // 연결 오류를 다시 시도했지만 입력 보호에 막혔다면 이전 오류를 유지해 다시 시도할 수 있어야 한다.
    let retry_failure = t
        .fire_now
        .then_some(t.last_failure)
        .flatten()
        .filter(|failure| matches!(*failure, AI_AUTH | AI_REJECTED | AI_QUOTA));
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
    fn owns_turn(&self, turn: &AiTurn) -> bool {
        self.request.armed_generation.is_none()
            || self.armed_owner.as_ref().is_some_and(|lease| lease.matches(turn))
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
        if guard.as_ref().and_then(|e| e.latest_ai.get(&self.session.session_id))
            != Some(&self.request.generation)
            || self.request.cancelled()
        {
            return Err(DEFERRED);
        }
        Ok(guard)
    }

    // attach와 take_control도 owner_view를 잡은 채 epoch를 갱신한다.
    fn lock_owner(&self) -> Result<MutexGuard<'_, Option<ViewId>>, &'static str> {
        let owner = self.session.owner_view.lock().unwrap_or_else(|p| p.into_inner());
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
        if !state.session(&job.session_id).is_some_and(|s| Arc::ptr_eq(&s, &expected.session)) {
            return Err(DEFERRED);
        }
        drop(expected.lock_owner()?);
        if !actor.input_process().is_some_and(|pid| expected.shell.owns(pid)) {
            return Err(AI_SHELL_CHANGED);
        }
        if composition_invalidated(&job.session_id, job.decided_at) {
            return Err(DEFERRED);
        }
        if expected.request.input_changed()
            || actor.input_revision() != expected.revision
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
    let attempt =
        claim_delegated_injection(state, &job.session_id, job.submit).map_err(|reason| {
            tracing::debug!(reason, "automation fire deferred");
            DEFERRED
        })?;
    inject::type_delegated(
        state,
        &actor,
        &job.session_id,
        attempt,
        text,
        job.submit,
        turn,
        || {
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
        },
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
    compose: impl FnOnce(&Arc<DaemonState>, &FireJob, &WriterJob) -> Result<String, FireOutcome>,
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
        let turn = AiTurn::capture(&session, ai.request.clone(), shell, || actor.input_revision());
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
    let checked = job.probe.map(progress::Probe::check);
    if checked.is_some_and(|c| c.agent_gone) {
        return FireOutcome::of(Err(DEFERRED));
    }
    if checked.is_some_and(|c| c.stalled_out) {
        return FireOutcome {
            checked,
            ..FireOutcome::of(Err(NO_PROGRESS))
        };
    }
    let written = match &job.writer {
        None => None,
        Some(ai) => match compose(state, job, ai) {
            Ok(text) => Some(text),
            Err(unwritten) => return unwritten,
        },
    };
    let text = written.as_deref().unwrap_or(&job.text);
    FireOutcome {
        result: write_job(state, job, text, turn),
        checked,
        written,
        review_draft,
        ..FireOutcome::of(Ok(()))
    }
}

/// AI에게 다음 지시를 받는다. 받지 못했거나 칠 글이 아닌 답이면 그 결과(이유·풀어 쓴
/// 한 줄·다시 할 시각).
fn compose_for(
    state: &Arc<DaemonState>,
    job: &FireJob,
    ai: &WriterJob,
) -> Result<String, FireOutcome> {
    let unwritten = |reason: &'static str, detail: Option<String>| FireOutcome {
        detail,
        ..FireOutcome::of(Err(reason))
    };
    // 시작 전 이미 바뀐 입력줄의 문맥으로는 요청하지 않는다.
    if ai.request.input_changed()
        || !still_wanted(job, state.now_ms())
        || session_moved_since(&job.session_id, job.decided_at)
    {
        return Err(unwritten(DEFERRED, None));
    }
    let endpoint = match writer::endpoint(state) {
        Ok(Some(endpoint)) => endpoint,
        Ok(None) => return Err(unwritten(AI_NOT_CONFIGURED, None)),
        Err(detail) => return Err(unwritten(AI_ERROR, Some(detail))),
    };
    let screen = session_context(&job.session_id);
    // 요청 중 사용자 입력은 수동 검토로 돌린다. 취소·세션 종료 등은 작성 자체를 중단한다.
    let keep_going = || {
        still_wanted(job, state.now_ms())
            && writer_agent_matches(ai, current_agent_pid(state, &job.workload_id))
            && !composition_invalidated(&job.session_id, job.decided_at)
    };
    if !keep_going() {
        return Err(unwritten(DEFERRED, None));
    }
    let reply = writer::compose(
        &endpoint,
        &writer::ComposeInput {
            goal: &ai.goal,
            continuous: ai.continuous,
            agent: ai.agent.as_deref(),
            screen: &screen,
            sent: &ai.sent,
            fires: ai.fires,
            max_fires: ai.max_fires,
            avoid: &ai.avoid,
        },
        &keep_going,
    );
    // 부르는 사이 터미널이 움직였으면(새 차례·사람의 취소·다른 쓰기) 그 전 화면을 보고 쓴
    // 답은 버린다 — 다음 틱이 다시 가린다.
    if !keep_going() {
        return Err(unwritten(DEFERRED, None));
    }
    // 이전 프롬프트의 완료 판정이나 오류로 새 차례를 끝내지 않는다.
    if !matches!(reply, Ok(writer::Next::Instruction(_)))
        && session_moved_since(&job.session_id, job.decided_at)
    {
        return Err(unwritten(DEFERRED, None));
    }
    match reply {
        // 터미널은 친 글을 되돌려 보인다 — 그 안의 멈춤·조건 문구가 규칙을 스스로 끝내거나
        // 다시 부르지 않게 보내지 않는다(실패로 세고 쉬었다 다시 묻는다).
        Ok(writer::Next::Instruction(text)) => match ai
            .avoid
            .iter()
            .find(|phrase| contains_ignore_ascii_case(&text, phrase))
        {
            Some(phrase) => Err(unwritten(
                AI_ERROR,
                Some(format!(
                    "the AI's instruction contains \"{phrase}\", which would trigger this rule itself — not sent"
                )),
            )),
            None => Ok(text),
        },
        Ok(writer::Next::Done(summary)) => Err(unwritten(AI_DONE, summary)),
        Err(failure) => Err(match failure.kind {
            writer::FailureKind::Transient => FireOutcome {
                retry_at: failure.retry_after.map(|wait| {
                    let wait = u64::try_from(wait.as_millis()).unwrap_or(u64::MAX);
                    state.now_ms().saturating_add(wait)
                }),
                ..unwritten(AI_ERROR, Some(failure.message))
            },
            writer::FailureKind::RateLimited(wait) => FireOutcome {
                retry_at: wait.map(|wait| {
                    let wait = u64::try_from(wait.as_millis()).unwrap_or(u64::MAX);
                    state.now_ms().saturating_add(wait)
                }),
                ..unwritten(AI_RATE_LIMITED, Some(failure.message))
            },
            writer::FailureKind::Auth => unwritten(AI_AUTH, Some(failure.message)),
            writer::FailureKind::QuotaExhausted => unwritten(AI_QUOTA, Some(failure.message)),
            writer::FailureKind::Rejected => unwritten(AI_REJECTED, Some(failure.message)),
        }),
    }
}

fn writer_agent_matches(ai: &WriterJob, current_pid: Option<u32>) -> bool {
    ai.agent_pid == current_pid
}

/// 그 세션의 최근 출력(AI에게 줄 문맥).
fn session_context(session_id: &SessionId) -> String {
    watches()
        .as_ref()
        .and_then(|map| map.get(session_id))
        .map(|watch| watch.context().to_string())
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

fn complete_fire(state: &Arc<DaemonState>, job: &FireJob, outcome: FireOutcome) {
    let completed_at = state.now_ms();
    let mut out = Outbox::default();
    {
        let mut guard = engine();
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
            if !matches!(outcome.result, Ok(()) | Err("left-unsent" | "submit-timeout")) {
                engine.notify_superseded(job, &mut out);
                engine.commit(&mut out);
                drop(guard);
                out.flush(state);
            }
            return;
        }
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
                Some(t) => apply_outcome(rule, t, job, outcome, completed_at, &mut out),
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
                            DEFERRED | PROMPT_CHANGED | AI_OWNER_CHANGED | AI_SHELL_CHANGED | NO_PROGRESS | AI_DONE | CLI_DRAFT
                            | AI_ERROR | AI_RATE_LIMITED | AI_NOT_CONFIGURED | AI_AUTH
                            | AI_REJECTED | AI_QUOTA,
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
        }
        // 초안을 알렸으면(멈춤이든 고친 규칙의 기록이든) 그 터미널의 남은 초안이다 — 상태 전이와 같은 잠금 안에서
        // 적어 다음 틱이 빠뜨리지 않게.
        if out
            .events
            .iter()
            .any(|e| e.reason_code.as_deref() == Some(CLI_DRAFT))
        {
            engine
                .drafted
                .insert(job.session_id.clone(), (job.rule_id.clone(), completed_at));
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
    let shown = shown_text(job, &outcome).map(str::to_string);
    let FireOutcome {
        result,
        checked,
        written,
        detail,
        retry_at,
        review_draft,
    } = outcome;
    let state = std::mem::replace(&mut t.fire_state, FireState::Idle);
    // 새 소유자에게 이전 응답을 노출하거나 다음 틱에 자동 재시도하지 않는다.
    // Esc로 중단한 작성은 단순 보류가 아니다. 같은 출력 문구로 다시 호출하거나
    // 취소 직전의 초안을 노출하지 않는다. 이미 쓴 바이트와 불확실한 쓰기는 보존한다.
    let result = if matches!(
        result,
        Err(DEFERRED | PROMPT_CHANGED | AI_SHELL_CHANGED | AI_DONE | CLI_DRAFT
            | AI_ERROR | AI_RATE_LIMITED | AI_NOT_CONFIGURED | AI_AUTH | AI_REJECTED | AI_QUOTA)
    ) {
        match &job.writer {
            Some(ai) if ai.request.cancelled() => Err(AI_INPUT_CANCELLED),
            // 직접 입력 뒤의 완료·오류를 단순 보류로 두면 같은 출력 문구가 다시
            // 발동해 다음 입력줄에 겹친다. 검토 가능한 지시는 기존 초안으로 남긴다.
            Some(ai) if ai.request.input_changed()
                && !matches!(result, Err(PROMPT_CHANGED | AI_SHELL_CHANGED | CLI_DRAFT)) =>
            {
                Err(AI_INPUT_CHANGED)
            }
            _ => result,
        }
    } else {
        result
    };
    let lost_owner = matches!(
        result,
        Err(AI_OWNER_CHANGED | AI_SHELL_CHANGED | AI_INPUT_CANCELLED | AI_INPUT_CHANGED)
    );
    if lost_owner
        && state == FireState::Running
        && rule.status == AutomationStatus::Active
        && t.reason == Some(AI_WRITING)
    {
        t.settle_manual_fire(AutomationFireStatus::Cancelled);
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
        (FireState::ReviewOnly, AutomationStatus::Paused) => prompt_changed || result == Err(DEFERRED),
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
        if let Some(draft) = &mut t.review_draft {
            draft.preview = out.events.last().and_then(|event| event.text.clone())
                .filter(|text| Some(text) == written.as_ref() && text != "[redacted]");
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
    if state == FireState::SessionEnded
        && !matches!(result, Ok(()) | Err("left-unsent" | "submit-timeout"))
    {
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
                | CLI_DRAFT
                | AI_ERROR
                | AI_RATE_LIMITED
                | AI_NOT_CONFIGURED
                | AI_AUTH
                | AI_REJECTED
                | AI_QUOTA)
        );
    t.settle_manual_fire(match result {
        _ if stopped => AutomationFireStatus::Cancelled,
        Ok(()) | Err(CLI_DRAFT | AI_DONE) => AutomationFireStatus::Completed,
        Err(DEFERRED | "left-unsent" | "submit-timeout") => AutomationFireStatus::Unconfirmed,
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
    if cancelled && !matches!(result, Ok(()) | Err("left-unsent")) {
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
    match result {
        // 보내지 않았다 — 조건·횟수·실패 수 모두 그대로, 다음 틱이 다시 가린다.
        Err(DEFERRED) => {}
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
        // AI API가 키·요청을 받지 않는다(다시 불러도 같다) — 이 터미널에서 멈추고 알린다.
        // 재개하거나 연결을 고치면 풀린다. AI가 사람을 기다리자고 해서 멈추는 일은 없다
        // (`writer::compose`가 다시 묻고, 그래도 그러면 쉬었다 다시 묻는다).
        Err(reason @ (AI_AUTH | AI_REJECTED | AI_QUOTA)) => {
            if !already_done && t.phase != AutomationTargetPhase::Paused {
                t.phase = AutomationTargetPhase::Paused;
                t.reason = Some(reason);
                t.detail = detail.clone();
                t.next_fire_mono = None;
                t.held_notified = None;
                out.event_with_detail(
                    rule,
                    AutomationChange::Paused,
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
            if let Some(checked) = checked {
                if checked.fingerprint.is_some() {
                    t.tree_fingerprint = checked.fingerprint;
                }
                t.stalls = checked.stalls;
            }
            t.fires = t.fires.saturating_add(1);
            t.clock.fail_streak = 0;
            t.clock.retry_not_before = None;
            t.last_failure = None;
            t.detail = None;
            if let Some(text) = &written {
                writer::remember_sent(&mut t.ai_sent, text);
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
            // AI 응답을 기다린 시간이 재시도 대기에 포함되지 않도록 실패 시점부터 센다.
            if current {
                t.clock.fail_streak = t.clock.fail_streak.saturating_add(1);
                t.clock.last_failed = Some(completed_at);
                t.clock.retry_not_before = retry_at;
            }
            t.last_failure = Some(reason);
            t.detail = detail.clone();
            tracing::debug!(reason, session = %job.session_id, "automation write failed");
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

fn unavailable(error: impl std::fmt::Display) -> RpcError {
    RpcError::new(
        ErrorCode::DaemonUnavailable,
        format!("automation storage: {error}"),
    )
}

/// AI가 쓰는 규칙은 AI 연결이 있어야 만든다(돌다가 연결을 지우면 보내지 않고 기다린다).
fn check_writer(state: &DaemonState, spec: &AutomationSpec) -> Result<(), RpcError> {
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
                        watch.last_user_cancel_ms,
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
    rule
}

/// `automation.create`.
pub fn create(
    state: &Arc<DaemonState>,
    spec: AutomationSpec,
) -> Result<AutomationRuleSnapshot, RpcError> {
    spec.validate().map_err(invalid)?;
    check_end_time(&spec, wall_now_ms())?;
    check_writer(state, &spec)?;
    ensure_loaded(state)?;
    let live = live_terminals(state);
    check_targets(&spec, &live)?;
    if engine()
        .as_ref()
        .is_some_and(|e| e.live_rules() >= limits::MAX_LIVE_RULES)
    {
        return Err(too_many_rules());
    }
    let wall = wall_now_ms();
    let rule = AutomationRule {
        rule_id: AutomationId::generate(),
        spec,
        status: AutomationStatus::Active,
        created_at_ms: wall,
        updated_at_ms: wall,
        ended_reason: None,
        targets: Vec::new(),
    };
    state
        .storage
        .insert_automation_rule(rule.clone())
        .map_err(unavailable)?;
    if let Err(error) = state
        .storage
        .prune_ended_automation_rules(limits::KEEP_ENDED_RULES)
    {
        tracing::warn!(%error, "automation prune failed");
    }
    let now = state.now_ms();
    let mut out = Outbox::default();
    let context = draft_context_times();
    let created = {
        let mut guard = engine();
        let engine = guard.get_or_insert_with(Engine::default);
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
        prune_memory(engine);
        engine.commit(&mut out);
        engine.versioned(created)
    };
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
}

/// `automation.list`.
pub fn list(state: &Arc<DaemonState>) -> Result<AutomationListResult, RpcError> {
    ensure_loaded(state)?;
    let now = state.now_ms();
    let wall = wall_now_ms();
    let context = draft_context_times();
    let guard = engine();
    let engine = guard
        .as_ref()
        .ok_or_else(|| unavailable("rules have not been loaded"))?;
    let mut rules: Vec<AutomationRuleSnapshot> = engine
        .rules
        .iter()
        .map(|rt| engine.versioned(snapshot_with_context(rt, now, wall, &context)))
        .collect();
    // 살아 있는 것 먼저, 그다음 만든 순서.
    rules.sort_by_key(|s| {
        (
            s.rule.status == AutomationStatus::Ended,
            s.rule.created_at_ms,
        )
    });
    // 답은 한 프레임(64 KiB)에 들어가야 한다 — 넘치면 데몬이 연결째 끊었다. 기록은 최신부터
    // 남는 자리만큼만 싣는다(저장은 그대로 1,000건).
    // shortcut: 규칙만으로 자리를 넘기면 기록 없이 보내고 ipc가 이 호출만 실패시킨다 — 규칙이 커지면 쪽 나눔으로.
    let room = LIST_FRAME_BUDGET.saturating_sub(json_len(&rules));
    Ok(AutomationListResult {
        rules,
        history: history_that_fits(&engine.history, room),
    })
}

/// 최신부터, 직렬화해서 `room` 바이트(쉼표 포함) 안에 드는 만큼.
fn history_that_fits(
    history: &VecDeque<AutomationChangedPayload>,
    mut room: usize,
) -> Vec<AutomationChangedPayload> {
    history
        .iter()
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

fn json_len<T: serde::Serialize + ?Sized>(value: &T) -> usize {
    serde_json::to_vec(value).map_or(usize::MAX, |bytes| bytes.len())
}

// 세대는 모든 발급에서 증가하므로 같은 대상 집합에서 하나라도 새로 실행되면
// 최댓값도 증가한다. JS 정수 정밀도나 터미널 나열 순서에 의존하지 않는다.
fn latest_generation<'a>(
    latest: &HashMap<SessionId, u64>,
    ids: impl Iterator<Item = &'a SessionId>,
) -> String {
    ids.filter_map(|id| latest.get(id)).copied().max().unwrap_or(0).to_string()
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
) -> Result<AutomationRuleSnapshot, RpcError> {
    ensure_loaded(state)?;
    if matches!(params.action, Some(AutomationAction::ApplyDraft | AutomationAction::DraftStatus | AutomationAction::DiscardDraft))
        || (params.action == Some(AutomationAction::Regenerate) && params.draft_id.is_some())
    {
        return draft::resolve(state, params);
    }
    if params.draft_id.is_some() || params.draft_apply_key.is_some() || params.draft_text.is_some() || params.draft_confirmation_sha256.is_some() {
        return Err(invalid("draft fields require a draft action"));
    }
    let Some(id) = params.request_id.clone() else {
        return update_rule(state, params, false);
    };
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
) -> Result<AutomationRuleSnapshot, RpcError> {
    let fire_request = params
        .request_id
        .clone()
        .zip(params.expected_rule_revision.as_deref());
    let fire_now = params.action == Some(AutomationAction::FireNow);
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
    if (fire_now || regenerate || retry_target) && params.spec.is_some() {
        return Err(invalid(
            "fire_now, regenerate or retry_target cannot be combined with an edit",
        ));
    }
    if (regenerate || retry_target) != params.session_id.is_some() {
        return Err(invalid(
            "regenerate or retry_target requires one session_id",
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
    let updated = {
        let mut guard = engine();
        let engine = guard.get_or_insert_with(Engine::default);
        let live_count = engine.live_rules();
        // 버전·요청 ID 확인과 실제 예약까지 같은 엔진 잠금을 유지한다.
        let single_write = regenerate
            || matches!(
                params.action,
                Some(AutomationAction::RetryTarget | AutomationAction::RecomposeEdited)
            );
        if fire_now || single_write {
            out.writing_sessions = engine.other_writers(&params.rule_id);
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
        // 같은 엔진 잠금 안에서 대상을 동기화하거나 실행을 예약하기 전에 비교한다.
        if review_only && rt.rule.spec.writer.is_none() {
            return Err(invalid("pause_for_review requires an AI rule"));
        }
        if fire_now || resolve_edit || review_only {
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
                    return Ok(engine.versioned(current));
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
        if let Some(spec) = params.spec {
            if spec.writer.is_some() || engine.rule_revisions.contains_key(&params.rule_id) {
                engine
                    .rule_revisions
                    .insert(params.rule_id.clone(), uuid::Uuid::new_v4().to_string());
            }
            edit_with_fence(rt, spec, &live, now, &mut out);
        }
        match params.action {
            Some(AutomationAction::ApplyDraft | AutomationAction::DraftStatus | AutomationAction::DiscardDraft) => unreachable!(),
            Some(AutomationAction::Pause) => rt.pause()?,
            Some(AutomationAction::PauseForReview) => rt.pause_writes(true)?,
            Some(AutomationAction::Resume) => resume(rt, now),
            Some(AutomationAction::FireNow) => {
                // 같은 ID의 재전달은 위에서 처리했다. 기존 실행 중 거절과 구 클라이언트는 유지한다.
                if let Some(expected) = params.expected_fire_generation.as_deref() {
                    let ids = params.expected_session_ids.as_deref()
                        .ok_or_else(|| invalid("expected_fire_generation requires expected_session_ids"))?;
                    if !ids.iter().any(|id| out.writing_sessions.contains(id)) {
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
            None => {}
        }
        // 접수를 알리기 전에 예약에 권한을 묶는다. 기존 예약에 합쳐진 요청은 갱신하지 않는다.
        if (fire_now || single_write) && rt.rule.spec.writer.is_some() {
            for t in &mut rt.targets {
                if t.fire_now && t.armed_owner.is_none() {
                    t.armed_owner = state.session(&t.session_id).as_ref().map(WriterLease::capture);
                }
            }
        }
        // "지금 보내기"는 정의도 상태도 바꾸지 않는다 — 저장·변경 알림 없이 다음 틱에 맡긴다.
        // 재생성도 정의와 저장 상태를 바꾸지 않고 다음 틱의 작성만 예약한다.
        if !fire_now && !regenerate && !retry_target {
            rt.rule.updated_at_ms = wall;
        }
        sync_targets(rt, &live, now, &mut out);
        if !fire_now && !regenerate && !retry_target {
            out.persist.push(rt.rule.clone());
            out.event(&rt.rule, AutomationChange::Updated, None, None, None);
        }
        let updated = snapshot_with_context(rt, now, wall, &context);
        engine.commit(&mut out);
        engine.versioned(updated)
    };
    out.flush(state);
    Ok(updated)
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
        && matches!(target.reason, Some(AI_AUTH | AI_REJECTED | AI_QUOTA));
    let transient_failure = !matches!(
        target.phase,
        AutomationTargetPhase::Paused | AutomationTargetPhase::Done
    ) && matches!(
        target.last_failure,
        Some(
            AI_ERROR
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
    let ready = |target: &TargetRt| {
        target.phase != AutomationTargetPhase::Done
            && target.phase != AutomationTargetPhase::Paused
            && !target.in_flight()
            // ID가 없는 구 클라이언트의 연속 누름은 기존처럼 한 예약으로 합친다.
            && (request_id.is_none() || !target.fire_now)
    };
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
    if rt.rule.spec.writer.is_some()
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

/// 초안 이후 새 맥락이 생긴, 선택한 AI 작성 대상 하나만 다음 틱에 다시 쓴다.
/// 기존 초안의 횟수와 다른 대상의 진행은 그대로 둔다.
fn regenerate_draft(
    rt: &mut RuleRt,
    live: &[Live],
    session_id: &SessionId,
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
        || target.reason != Some(CLI_DRAFT)
        || target.in_flight()
    {
        return Err(rejected(
            ErrorCode::InvalidState,
            "the selected draft has already changed",
            "automation_draft_changed",
        ));
    }
    if !target.prompt_changed
        && context
            .get(session_id)
            .is_none_or(|&changed_at| changed_at <= target.paused_at)
    {
        return Err(rejected(
            ErrorCode::InvalidState,
            "the selected draft is still current",
            "automation_draft_current",
        ));
    }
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

/// `automation.ai.clear`: 현재 설정을 지우고 이미 부른 이전 호출의 답은 무효로 한다.
pub fn ai_clear(state: &Arc<DaemonState>) -> Result<AutomationAiConfigResult, RpcError> {
    let cleared = writer::clear(state)?;
    ai_connection_changed(state);
    Ok(cleared)
}

/// `automation.ai.set`: 연결을 저장하고, 연결 문제로 멈췄거나 AI를 부르지 못해 쉬던
/// 터미널을 다시 돌린다(고친 연결로 곧 다시 부른다).
pub fn ai_set(
    state: &Arc<DaemonState>,
    params: &AutomationAiSetParams,
) -> Result<AutomationAiConfigResult, RpcError> {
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
    let deleted_row = state
        .storage
        .delete_automation_rule(rule_id)
        .map_err(unavailable)?;
    let mut out = Outbox::default();
    let removed = {
        let mut guard = engine();
        let engine = guard.get_or_insert_with(Engine::default);
        let index = engine
            .rules
            .iter()
            .position(|rt| &rt.rule.rule_id == rule_id);
        let removed = index.map(|i| engine.rules.remove(i));
        engine.rule_revisions.remove(rule_id);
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
    fn list_history_fits_one_frame_newest_first() {
        // 보관 상한까지, 입력 글이 가장 긴 기록 — 그대로 실으면 프레임의 수십 배다.
        let history: VecDeque<_> = (0..limits::HISTORY_RETAINED as u64)
            .map(|at_ms| AutomationChangedPayload {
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
        assert!(claim_injection(&state, &id, true).is_ok());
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
        regenerate_draft(&mut rt, &live, &stale, 3_000, &context, &mut out).unwrap();
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        assert!(rt.targets[0].fire_now);
        assert_eq!(rt.targets[1].phase, AutomationTargetPhase::Paused);
        assert!(!rt.targets[1].fire_now);
        assert!(regenerate_draft(&mut rt, &live, &current, 3_000, &context, &mut out).is_err());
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
        for reason in [AI_AUTH, AI_REJECTED, AI_QUOTA] {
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
        for state in [FireState::Idle, FireState::Running, FireState::Cancelled] {
            let t = &mut engine.rules[0].targets[0];
            t.fire_now = state == FireState::Idle;
            t.fire_state = state;
            out.writing_sessions = engine.other_writers(&next.rule.rule_id);
            let request = RequestId::generate();
            let err = fire_now_targets(&mut next, &live, 2, &mut out, Some(&request), None)
                .unwrap_err();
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

    /// 치다 만 글이 남아 있으면 규칙은 지우지 않고 기다린다("보내지 않은 입력", 한 번만 알린다) —
    /// 지우는 키는 AI CLI가 끝나는 틈에 셸에 닿아 사람의 줄을 지운다. 사람이 보내거나 지우면 보낸다.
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
        step_rule(&mut rt, &live, &facts, 10_000, &mut out);
        assert_eq!(out.fires.len(), 1, "위임한 입력은 바로 본다");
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
        assert_eq!(rt.targets[0].ai_sent, ["Write the parser"]);
        assert!(events.iter().any(|e| e.change == AutomationChange::Fired
            && e.text.as_deref() == Some("Write the parser")));

        // 부르지 못했다 — 이유를 실패로 남기고, 쉬는 동안에도 그 이유를 보인다.
        let job = decide(&mut rt, 120_000).expect("due");
        assert_eq!(job.writer.as_ref().unwrap().sent, ["Write the parser"]);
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
            goal: "Ship the importer".into(),
            continuous: None,
        });
        rt.rule.spec.stop_phrase = None;
        assert!(rt.rule.spec.validate().is_ok());
        rt
    }

    fn ai_step(rt: &mut RuleRt, live: &[Live], now: u64) -> Option<FireJob> {
        let mut out = Outbox::default();
        step_rule(rt, live, &HashMap::new(), now, &mut out);
        out.fires.pop()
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
            Ok("an instruction".into())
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
        assert!(check_fire_generation(&engine.latest_ai, &[id.clone(), other.clone()], &shown).is_ok());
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
        assert_eq!(notice.events[0].reason_code.as_deref(), Some("ai-request-superseded"));
        assert!(notice.events[0].text.is_none() && notice.events[0].detail.is_none());
        assert!(!engine.wants_fire(&first, 130_001, 0));
        assert!(engine.wants_fire(&second, 130_001, 0));
        let error = check_fire_generation(&engine.latest_ai, &[other.clone(), id], &shown).unwrap_err();
        assert_eq!(reason_of(&error), "automation_request_superseded");
        assert!(check_fire_generation(&engine.latest_ai, &[other], "0").is_ok());
    }

    #[test]
    fn queued_ai_send_does_not_inherit_a_reconnected_writers_epoch() {
        let dir = tempfile::tempdir().unwrap();
        let id = SessionId::generate();
        let (session, _journal, _) = crate::sessions::journal_release_tests::session_entry(
            dir.path(), &id,
        );
        let live = [terminal(&id, None)];
        let mut rt = ai_rule(&id);
        let mut out = Outbox::default();
        let writer = ViewId::generate();
        *session.owner_view.lock().unwrap() = Some(writer.clone());
        fire_now_targets(&mut rt, &live, 1_000, &mut out, None, None).unwrap();
        rt.targets[0].armed_owner = Some(WriterLease::capture(&session));
        let capture = || AiTurn::capture(
            &session, AiRequest::default(), shell::Incarnation::default(), || 0,
        );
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
            rt.rule.spec.trigger = AutomationTrigger::Output { phrase: "ready".into() };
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
            assert!(request.input_changed(), "submitting does not restore ownership");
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
        apply_outcome(&rt.rule, t, &job, FireOutcome::of(Err(DEFERRED)), now, &mut out);
        assert_eq!(t.phase, AutomationTargetPhase::Paused);
        assert_eq!(t.reason, Some(AI_INPUT_CHANGED));
        assert_eq!(t.manual_fire.as_ref().unwrap().status, AutomationFireStatus::Cancelled);
        assert_eq!(t.fires, 0);

        resume(&mut rt, now);
        let mut out = Outbox::default();
        let fresh = RequestId::generate();
        fire_now_targets(&mut rt, &live, now, &mut out, Some(&fresh), None).unwrap();
        watch.on_client_input(now, b"\x1b[I");
        step_rule(&mut rt, &live, &facts, now, &mut out);
        assert!(!out.fires[0].writer.as_ref().unwrap().request.input_changed());
        assert!(old.input_changed());
    }

    #[test]
    fn terminal_cancel_after_reservation_prevents_dispatch_but_allows_a_fresh_request() {
        for key in [b"\x1b", b"\x03"] {
            let id = SessionId::generate();
            let live = [terminal(&id, None)];
            let mut rt = ai_rule(&id);
            let mut watch = SessionWatch::new(WorkloadId::generate());
            let mut engine = Engine::default();
            let mut out = Outbox::default();
            let now = 5_000;
            let request = RequestId::generate();
            fire_now_targets(&mut rt, &live, now, &mut out, Some(&request), None).unwrap();
            watch.on_client_input(now, key);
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
            apply_outcome(&rt.rule, t, &job, FireOutcome::of(Err(DEFERRED)), now, &mut out);
            assert_eq!(t.reason, Some(AI_INPUT_CANCELLED));
            assert_eq!(t.manual_fire.as_ref().unwrap().status, AutomationFireStatus::Cancelled);
            assert_eq!(t.fires, 0);

            resume(&mut rt, now);
            let mut out = Outbox::default();
            let fresh = RequestId::generate();
            fire_now_targets(&mut rt, &live, now, &mut out, Some(&fresh), None).unwrap();
            step_rule(&mut rt, &live, &facts, now, &mut out);
            engine.commit(&mut out);
            engine.rules.push(rt);
            assert!(engine.wants_job(&out.fires[0], now, 0, true));
            assert!(job.writer.unwrap().request.cancelled());
        }
    }

    #[test]
    fn terminal_escape_cancels_only_the_older_request_and_preserves_write_evidence() {
        for result in [Err(DEFERRED), Err(PROMPT_CHANGED), Err("left-unsent"), Ok(())] {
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
                &rt.rule, t, &job,
                FireOutcome { written: Some("late".into()), ..FireOutcome::of(result) },
                5_001, &mut out,
            );
            if result == Ok(()) {
                assert_eq!(t.fires, 1);
            } else if result == Err("left-unsent") {
                assert_eq!(t.reason, Some("left-unsent"));
            } else {
                assert_eq!(t.phase, AutomationTargetPhase::Paused);
                assert_eq!(t.reason, Some(AI_INPUT_CANCELLED));
                assert_eq!(t.manual_fire.as_ref().unwrap().status, AutomationFireStatus::Cancelled);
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
        assert_eq!(t.manual_fire.as_ref().unwrap().status, AutomationFireStatus::Cancelled);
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
            old.ai_sent.push("finish the parser".into());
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
            assert_eq!(writer.sent, vec!["finish the parser".to_owned()]);
        }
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
            ai_finish(&mut rt, &job, FireOutcome::of(result), 60_100);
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
            (AI_QUOTA, "HTTP 429: insufficient_quota"),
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
}
