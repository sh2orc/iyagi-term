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
mod guard;
pub(crate) mod handoff;
mod inject;
mod keys;
mod progress;
mod screen;
pub(crate) use screen::Stripper;
pub(crate) use writer::{mask_secrets, screen_digest};
mod writer;

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use term_contracts::automation::{
    clip_detail, clip_for_event, contains_ignore_ascii_case, limits, AutomationAction,
    AutomationAiConfigResult, AutomationAiSetParams, AutomationChange, AutomationChangedPayload,
    AutomationListResult, AutomationRule, AutomationSpec, AutomationStatus, AutomationTarget,
    AutomationTargetPhase, AutomationTargetState, AutomationTrigger, AutomationUpdateParams,
};
use term_contracts::error::{ErrorCode, RpcError};
use term_contracts::ids::{AutomationId, SessionId, WorkloadId};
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
pub use writer::{clear as ai_clear, get as ai_get, models as ai_models, test as ai_test};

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

/// 이 세션에 대신 입력할 차례를 잡는다(자동 입력 규칙·예약 명령·자동 continue 공용).
/// 막는 이유(사람이 치는 중·치다 만 줄·승인 메뉴·확인 대기·방금 다른 쓰기 …)가 없으면
/// 같은 잠금 안에서 "치기 시작함"으로 적고 시도 시각을 돌려준다 — 살핀 뒤 적기 전의
/// 틈으로 두 쓰기가 함께 지나 한 줄에 섞이지 않게(적은 시각이 다른 쓰기를 쉬는 시간
/// 동안 막는다). 그 앞의 화면은 지난 일이 된다 — 이 입력에 대한 반응(비밀번호 칸
/// 등)만 다음 판정에 쓴다. `user-typing`·`cooldown`은 곧 풀리는 이유다.
pub fn claim_injection(
    state: &DaemonState,
    session_id: &SessionId,
    submitted: bool,
) -> Result<u64, &'static str> {
    claim(state, session_id, submitted, false).map(|(at, _)| at)
}

/// 자동 입력 규칙의 차례 잡기: 입력 줄에 치다 만 글이 있어도 막지 않고, 있었는가를
/// 함께 돌려준다(쓰는 쪽이 먼저 지운다 — [`inject::type_into`]).
fn claim_over_draft(
    state: &DaemonState,
    session_id: &SessionId,
    submitted: bool,
) -> Result<(u64, bool), &'static str> {
    claim(state, session_id, submitted, true)
}

fn claim(
    state: &DaemonState,
    session_id: &SessionId,
    submitted: bool,
    over_draft: bool,
) -> Result<(u64, bool), &'static str> {
    let now = state.now_ms();
    let mut guard = watches();
    let Some(watch) = guard.as_mut().and_then(|map| map.get_mut(session_id)) else {
        return Ok((now, false));
    };
    if over_draft && watch.kimi_quota_blocked() {
        return Err(CLI_QUOTA);
    }
    let draft = watch.line_dirty;
    if let Some(reason) = decide::guard(
        &GuardFacts {
            user_input_at: watch.last_user_input_ms,
            line_dirty: draft && !over_draft,
            approval_requested: watch.approval_requested_ms.is_some(),
            agent_waiting: watch.agent_status.as_deref() == Some("waiting"),
            screen_block: watch.screen_block(),
            // 다른 규칙·예약이 방금 쳤으면 잇달아 치지 않는다.
            last_fired: watch.last_injected_ms,
            ..GuardFacts::default()
        },
        now,
    ) {
        return Err(reason);
    }
    watch.on_injected(now, submitted);
    Ok((now, draft))
}

/// 대신 친 글자는 들어갔는데 Enter를 치지 못했다 — 보내지 않은 글자가 줄에 남았다.
/// 끝난 차례에 대한 답은 아니다(자동 입력 규칙의 다음 보냄은 그 글을 지우고 다시 친다).
fn note_left_unsent(session_id: &SessionId) {
    if let Some(watch) = watches().as_mut().and_then(|map| map.get_mut(session_id)) {
        watch.line_dirty = true;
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

/// 세션 종료 훅: 관찰 상태를 걷는다. 규칙 쪽은 다음 틱이 정리한다.
pub fn forget_session(session_id: &SessionId) {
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
    loaded: bool,
    rules: Vec<RuleRt>,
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
    /// 엔진 잠금 안에서: 변화를 기록하고 저장할 상태를 바뀐 순서대로 줄 세운다.
    fn commit(&mut self, out: &mut Outbox) {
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
    settings
        .resume_after_input_ms
        .get_or_insert(limits::DEFAULT_RESUME_AFTER_INPUT_MS);
    settings
}

impl RuleRt {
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

struct TargetRt {
    session_id: SessionId,
    phase: AutomationTargetPhase,
    reason: Option<&'static str>,
    fires: u32,
    clock: TargetClock,
    last_fired_wall: Option<u64>,
    next_fire_mono: Option<u64>,
    /// 이미 알린 보류 이유(같은 보류를 두 번 알리지 않는다).
    held_notified: Option<&'static str>,
    /// 쓰기 스레드가 도는 중.
    in_flight: bool,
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
    /// 이 대상을 세운 차례(규칙을 고쳐 대상을 새로 세우면 바뀐다) — 그 전에 떠난 보냄의
    /// 결과를 새 대상의 것으로 세지 않는다.
    generation: u64,
    /// 이 대상이 따라온 AI CLI 루트 프로세스(모든 터미널 규칙: 새로 띄운 에이전트는 새 대상).
    agent_pid: Option<u32>,
    /// 맡아 둔 시각(`parked`에 있을 때).
    parked_at: u64,
    /// 직접 입력으로 멈춘 시각(그 뒤 입력이 한동안 없으면 다시 돈다).
    paused_at: u64,
    /// 이 터미널에 AI가 써 보낸 최근 지시(다음 부름에 준다 — 오래된 것이 앞).
    ai_sent: Vec<String>,
    /// 마지막 보냄이 실패한 이유(성공하면 지운다) — 쉬는 동안 AI 실패를 그대로 보인다.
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
            next_fire_mono: None,
            held_notified: None,
            in_flight: false,
            handoff_claimed: false,
            quota_hold_until: 0,
            handoff_agent: None,
            tree_fingerprint: None,
            stalls: 0,
            fire_now: false,
            generation: next_generation(),
            agent_pid: None,
            parked_at: 0,
            paused_at: 0,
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
            next_fire_mono: None,
            held_notified: None,
            in_flight: false,
            handoff_claimed: false,
            quota_hold_until: 0,
            handoff_agent: None,
            tree_fingerprint: None,
            stalls: 0,
            fire_now: false,
            generation: next_generation(),
            agent_pid: None,
            parked_at: 0,
            paused_at: 0,
            ai_sent: Vec::new(),
            last_failure: None,
            detail: None,
        }
    }

    fn finish(&mut self, reason: &'static str) {
        self.phase = AutomationTargetPhase::Done;
        self.reason = Some(reason);
        self.next_fire_mono = None;
        self.held_notified = None;
    }

    /// 재개: 멈춤·보류를 풀고 시계를 지금부터 다시 센다.
    fn rearm(&mut self, now: u64, trigger: &AutomationTrigger) {
        if self.phase == AutomationTargetPhase::Done {
            return;
        }
        self.phase = AutomationTargetPhase::Watching;
        self.reason = None;
        self.held_notified = None;
        self.clock.attached_at = now;
        self.clock.next_every_at = now.saturating_add(every_interval(trigger));
        self.clock.phrase_hit_at = None;
        // 사람이 다시 돌리라고 했다 — 쉬는 시간도 처음부터. 지난 보냄도 잊는다: 그 뒤의
        // 직접 입력으로 멈췄던 것이 재개하자마자 다시 멈추지 않게(다음 보냄 뒤의 입력만
        // 다시 멈춘다). 쉬는 시간·되풀이 방지는 터미널의 마지막 입력 시각이 맡는다.
        self.clock.last_fired = None;
        self.clock.quick_streak = 0;
        self.clock.measured_fire = None;
        self.clock.fail_streak = 0;
        self.clock.last_failed = None;
        self.clock.retry_not_before = None;
        // 사람이 누른 재개는 다음 보냄 뒤의 입력만 다시 멈춘다(저절로 재개한 경우는
        // `resume_after_quiet_input`이 다시 적는다).
        self.clock.resumed_at = None;
        // 진행 없음도 처음부터 — 사람이 손본 뒤 다시 돌린 것이다.
        self.tree_fingerprint = None;
        self.stalls = 0;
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

    fn state(&self, now_mono: u64, now_wall: u64) -> AutomationTargetState {
        AutomationTargetState {
            session_id: self.session_id.clone(),
            phase: self.phase,
            fires: self.fires,
            last_fired_at_ms: self.last_fired_wall,
            next_fire_at_ms: self
                .next_fire_mono
                .map(|at| now_wall.saturating_add(at.saturating_sub(now_mono))),
            reason_code: self.reason.map(str::to_string),
            // 풀어 쓴 한 줄은 AI 이유에만 붙는다(다른 이유로 바뀐 뒤 남은 것은 싣지 않는다).
            detail: self
                .reason
                .filter(|reason| reason.starts_with("ai-") && *reason != AI_WRITING)
                .and(self.detail.clone()),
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
    persist: Vec<AutomationRule>,
    events: Vec<AutomationChangedPayload>,
    fires: Vec<FireJob>,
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
}

/// AI가 보낼 글을 쓰는 보냄의 재료(정할 때의 것).
struct WriterJob {
    goal: String,
    continuous: bool,
    forced: bool,
    agent: Option<String>,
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

/// 진행 없음 한도를 채워 보내지 않았다(대상의 끝난 이유이기도 하다).
const NO_PROGRESS: &str = "no-progress";
/// 쓰기 직전에 다시 보니 막혀 있어 이번에는 쓰지 않았다(실패 아님).
const DEFERRED: &str = "deferred";
/// 정한 끝 시각이 되어 끝났다(규칙과 대상의 끝난 이유).
const END_TIME: &str = "end-time";

// ---------------------------------------------------------------------------
// 루프

/// Supervised loop body (`supervisor::spawn_supervised`).
pub fn run(state: Arc<DaemonState>) {
    let shutdown = state.shutdown.subscribe();
    ensure_loaded(&state);
    while !*shutdown.borrow() {
        tick(&state);
        std::thread::sleep(TICK);
    }
}

/// 저장된 규칙을 한 번 읽는다. 고른 터미널을 겨누던 규칙은 끝낸다 — 데몬
/// 재시작은 PTY를 죽이므로 그 세션들은 이 데몬에 없다.
fn ensure_loaded(state: &Arc<DaemonState>) {
    if engine().as_ref().is_some_and(|e| e.loaded) {
        return;
    }
    let stored = state
        .storage
        .list_automation_rules()
        .unwrap_or_else(|error| {
            tracing::warn!(%error, "automation rules load failed");
            Vec::new()
        });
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
            return;
        }
        engine.rules = rules;
        engine.history = history.into();
        engine.loaded = true;
    }
    for rule in swept {
        if let Err(error) = state.storage.update_automation_rule(rule) {
            tracing::warn!(%error, "automation boot sweep failed");
        }
    }
}

fn tick(state: &Arc<DaemonState>) {
    let now = state.now_ms();
    let wall = wall_now_ms();
    let has_rules = engine().as_ref().is_some_and(|e| e.live_rules() > 0);
    let mut live = live_terminals(state);
    // 새 글자와 에이전트 상태는 규칙이 없어도 매 틱 걷는다 — 규칙을 만들기 전에
    // 지나간 출력이 나중에 "새로 나타난 문구"로 잡히지 않게, 그리고 규칙을 만들기
    // 전에 시작·끝난 차례도 알게.
    let facts = take_facts(has_rules, &live, now);
    if !has_rules {
        return;
    }
    mark_suspended(state, &mut live);
    let mut out = Outbox::default();
    {
        let mut guard = engine();
        let engine = guard.get_or_insert_with(Engine::default);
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
    if rt.rule.status == AutomationStatus::Ended {
        return;
    }
    if rt.rule.spec.end_at_ms.is_none_or(|end| wall < end) {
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

/// 끝 시각이 이미 지난 정의로는 규칙을 (다시) 돌리지 않는다.
fn check_end_time(spec: &AutomationSpec, wall: u64) -> Result<(), RpcError> {
    if spec.end_at_ms.is_some_and(|end| end <= wall) {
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
                            && !target.in_flight && !target.handoff_claimed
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
                            && !target.in_flight
                            && !target.handoff_claimed =>
                    {
                        *target = TargetRt::attached(l.session_id.clone(), now, &rule.spec.trigger);
                        target.agent_pid = l.agent_pid;
                    }
                    Some(target) => {
                        if l.agent_pid.is_some() {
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
                if targets[i].in_flight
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

/// 직접 입력으로 멈춘 터미널: 멈춘 뒤(또는 마지막 직접 입력 뒤) 정한 시간 동안 직접
/// 입력이 없으면 다시 돌린다. 사람이 아직 손대는 중이면 그만큼 미룬다. AI 연결 문제로
/// 멈춘 것(`ai-auth`·`ai-rejected`)은 연결을 고치거나 재개해야 풀린다.
fn resume_after_quiet_input(spec: &AutomationSpec, t: &mut TargetRt, f: &WatchFacts, now: u64) {
    if t.reason != Some("user-input") {
        return;
    }
    let Some(wait) = spec.resume_after_input() else {
        return;
    };
    let quiet_since = t.paused_at.max(f.last_user_input_ms.unwrap_or(0));
    let resume_at = quiet_since.saturating_add(wait);
    if now < resume_at {
        t.next_fire_mono = Some(resume_at);
        return;
    }
    t.rearm(now, &spec.trigger);
    // 사람이 재개를 누른 것이 아니다 — 돌아와 다시 치면 다음 보냄을 기다리지 않고 다시
    // 멈춘다(멈추게 한 지난 입력은 이 시각보다 앞이라 세지 않는다).
    t.clock.resumed_at = Some(now);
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
    if t.phase == AutomationTargetPhase::Paused && !t.in_flight {
        resume_after_quiet_input(spec, t, f, now);
    }
    if t.in_flight || t.handoff_claimed || t.phase == AutomationTargetPhase::Paused {
        return;
    }
    let Some(terminal) = live.iter().find(|l| l.session_id == t.session_id) else {
        return;
    };
    decide::note_turn(&mut t.clock, f.turn_ended_ms);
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
        last_takeover_input: f.last_takeover_input_ms,
        last_delivered: f.last_delivered_ms,
        last_user_cancel: f.last_user_cancel_ms,
        turn_started: f.turn_started_ms,
        turn_ended: f.turn_ended_ms,
        // 대화가 없는(새로 띄운) 에이전트의 대기는 "끝난 응답"이 아니다 — 첫 차례가
        // 끝나기를 기다린다. 아니면 규칙을 만들자마자 이어 갈 것이 없는 세션에 친다.
        agent_idle: status.is_some_and(screen::agent_at_prompt) && terminal.conversation_known,
    };
    if decide::user_took_over(spec.pause_on_user_input, t.fires, &t.clock, &s) {
        t.phase = AutomationTargetPhase::Paused;
        t.reason = Some("user-input");
        t.paused_at = now;
        // 입력이 한동안 없으면 다시 돈다 — 그때를 "다음"으로 보인다.
        t.next_fire_mono = spec
            .resume_after_input()
            .map(|wait| now.max(s.last_user_input.unwrap_or(0)).saturating_add(wait));
        t.held_notified = None;
        out.event(
            rule,
            AutomationChange::Paused,
            Some(&t.session_id),
            Some("user-input"),
            None,
        );
        return;
    }
    if f.kimi_quota_blocked {
        hold_target(rule, t, CLI_QUOTA, out);
        return;
    }
    // A writer should not compose another instruction for an exhausted CLI
    // while a handoff is probing the replacement subscription.
    if spec.writer.is_some()
        && !t.fire_now
        && (t.quota_hold_until > now || terminal.limit_reset.is_some_and(|reset| reset > now))
    {
        t.phase = AutomationTargetPhase::Watching;
        if t.quota_hold_until > now {
            t.reason = Some("handoff-quota");
            t.next_fire_mono = None;
        } else {
            t.reason = Some("usage-limit");
            t.next_fire_mono = terminal.limit_reset;
        }
        t.held_notified = None;
        return;
    }
    let forced = t.fire_now;
    let due = if forced {
        Due::Now
    } else {
        decide::due(&spec.trigger, &t.clock, &s, now)
    };
    match due {
        Due::NotYet(next) => {
            t.phase = AutomationTargetPhase::Watching;
            // 응답 끝을 기다리는데 이 터미널에서 차례 신호를 한 번도 못 받았으면
            // 그렇다고 보인다 — 신호 없는 CLI에서는 영영 보내지 않는다. 에이전트가 아직
            // 작업 중이라고 알리면 그것을 보인다 — 화면에 응답이 끝난 것처럼 보여도
            // (Claude가 백그라운드 에이전트를 기다리며 중간 보고를 남겼다) 기다리는 까닭이다.
            t.reason = if spec.trigger != AutomationTrigger::AgentDone {
                None
            } else if !f.turn_signal_seen {
                Some("no-turn-signal")
            } else if status == Some("busy") {
                Some("agent-busy")
            } else {
                None
            };
            t.held_notified = None;
            t.next_fire_mono = next;
        }
        Due::Now => {
            let throttled = if forced {
                None
            } else {
                decide::throttle(&t.clock, terminal.limit_reset, now)
            };
            if let Some((until, reason)) = throttled {
                // 보낸 뒤의 차례가 빨리 끝났다 — 한도가 풀리거나 쉬는 시간이 지날 때까지
                // 기다린다(사람이 할 일은 없다). AI를 부르지 못해 쉬는 중이면 그 이유를 둔다.
                let reason = match t.last_failure {
                    Some(failure) if reason == "retry-wait" && failure.starts_with("ai-") => {
                        failure
                    }
                    _ => reason,
                };
                t.phase = AutomationTargetPhase::Watching;
                t.reason = Some(reason);
                t.held_notified = None;
                t.next_fire_mono = Some(until);
                return;
            }
            let blocked = decide::guard(
                &GuardFacts {
                    guard_suspended: terminal.suspended,
                    agent_missing: !t.accepts_agent(spec, terminal.agent.as_deref()),
                    user_input_at: s.last_user_input,
                    // 치다 만 글이 남아 있어도 보낸다 — 쓰는 쪽이 먼저 지운다
                    // (규칙을 정했으면 남은 글 때문에 멈추지 않는다, `claim_over_draft`).
                    line_dirty: false,
                    approval_requested: f.approval_requested,
                    agent_waiting: status == Some("waiting"),
                    screen_block: f.screen_block,
                    agent_busy: status == Some("busy"),
                    // 쉬는 시간은 터미널 단위다 — 다른 규칙·예약이 방금 쳤거나 이번
                    // 틱에 칠 터미널이면 잇달아 치지 않는다(같은 응답 끝을 기다리던
                    // 규칙 둘이 한꺼번에 치지 않게).
                    last_fired: if out.fires.iter().any(|job| job.session_id == t.session_id) {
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
                        goal: writer.goal.clone(),
                        continuous: writer.continuous.unwrap_or(false),
                        forced,
                        agent: terminal.agent.clone(),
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
                    t.in_flight = true;
                    out.fires.push(FireJob {
                        rule_id: rule.rule_id.clone(),
                        generation: t.generation,
                        decided_at: now,
                        session_id: t.session_id.clone(),
                        workload_id: terminal.workload_id.clone(),
                        text,
                        submit: spec.submit,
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
            .any(|t| t.phase != AutomationTargetPhase::Done || t.in_flight)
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
    let reason = if completed {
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
    t.fire_now = false;
}

fn write_job(state: &Arc<DaemonState>, job: &FireJob, text: &str) -> Result<(), &'static str> {
    // 정한 뒤 멈추거나 지웠거나 멈춤 문구가 나왔으면(또는 규칙을 고쳐 대상이 새로 섰으면)
    // 쓰지 않는다.
    if !still_wanted(job, state.now_ms()) {
        return Err(DEFERRED);
    }
    let actor = actor_for(state, &job.workload_id).ok_or("session-gone")?;
    if state.guard_view(&job.workload_id).0.is_suspended() {
        return Err("guard-suspended");
    }
    // 정한 뒤 쓰기 전까지(작업 트리 검사 동안) 사람이 치기 시작했거나 화면이 물음으로
    // 바뀌었거나 다른 쓰기가 먼저 쳤으면 이번에는 쓰지 않는다 — 다음 틱이 다시 가린다.
    // 실패가 아니다. 입력 줄에 치다 만 글이 있으면 지우고 친다.
    let (attempt, draft) =
        claim_over_draft(state, &job.session_id, job.submit).map_err(|reason| {
            tracing::debug!(reason, "automation fire deferred");
            DEFERRED
        })?;
    inject::type_into(
        state,
        &actor,
        inject::Input {
            session_id: &job.session_id,
            attempt_ms: attempt,
            text,
            submit: job.submit,
            clear_draft: draft,
        },
        || {
            still_wanted(job, state.now_ms())
                && !watches()
                    .as_ref()
                    .and_then(|w| w.get(&job.session_id))
                    .is_some_and(SessionWatch::kimi_quota_blocked)
        },
    )
    .map_err(|error| match error {
        // 지우는 사이 사람이 치기 시작했다 — 보낼 글은 치지 않았다.
        TypeError::Interrupted => DEFERRED,
        error => error.reason(),
    })?;
    crate::model_watch::note_input(state.now_ms(), &job.workload_id);
    Ok(())
}

/// 쓰기 스레드의 일: 진행 없음 검사 → (AI가 쓰는 규칙이면) 다음 지시 받기 → 쓰기.
fn run_job(state: &Arc<DaemonState>, job: &FireJob) -> FireOutcome {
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
        Some(ai) => match compose_for(state, job, ai) {
            Ok(text) => Some(text),
            Err(unwritten) => return unwritten,
        },
    };
    let text = written.as_deref().unwrap_or(&job.text);
    FireOutcome {
        result: write_job(state, job, text),
        checked,
        written,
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
    // 정한 뒤 멈추거나 지웠으면 부르지 않는다.
    if !still_wanted(job, state.now_ms()) {
        return Err(unwritten(DEFERRED, None));
    }
    let endpoint = match writer::endpoint(state) {
        Ok(Some(endpoint)) => endpoint,
        Ok(None) => return Err(unwritten(AI_NOT_CONFIGURED, None)),
        Err(detail) => return Err(unwritten(AI_ERROR, Some(detail))),
    };
    let screen = session_context(&job.session_id);
    // 잠깐의 실패를 다시 해 보기 전에 본다 — 그사이 멈췄거나 터미널이 움직였으면 그만둔다.
    let keep_going = || {
        still_wanted(job, state.now_ms()) && !session_moved_since(&job.session_id, job.decided_at)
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
    // 부르는 사이 터미널이 움직였으면(새 차례·사람의 제출·다른 쓰기) 그 전 화면을 보고 쓴
    // 답은 버린다 — 다음 틱이 다시 가린다.
    if !keep_going() {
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
            writer::FailureKind::Transient => unwritten(AI_ERROR, Some(failure.message)),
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

/// 그 세션의 최근 출력(AI에게 줄 문맥).
fn session_context(session_id: &SessionId) -> String {
    watches()
        .as_ref()
        .and_then(|map| map.get(session_id))
        .map(|watch| watch.context().to_string())
        .unwrap_or_default()
}

/// `at` 뒤로 터미널이 움직였는가 — 새 차례가 시작됐거나 사람이 제출했거나 다른 쓰기가
/// 쳤거나, 에이전트가 지금 일하거나 확인을 기다린다.
fn session_moved_since(session_id: &SessionId, at: u64) -> bool {
    watches()
        .as_ref()
        .and_then(|map| map.get(session_id))
        .is_some_and(|watch| {
            let last_action = [
                watch.turn_started_ms,
                watch.last_user_submit_ms,
                watch.last_injected_ms,
                watch.last_delivered_ms,
            ]
            .into_iter()
            .flatten()
            .max();
            watch.kimi_quota_blocked()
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

/// 그 보냄을 정한 대상이 아직 보낼 차례인가(엔진 잠금을 잠깐 잡는다 — 감시 잠금과
/// 함께 잡지 않는다).
fn still_wanted(job: &FireJob, now: u64) -> bool {
    engine().as_ref().is_some_and(|engine| {
        engine.rules.iter().any(|rt| {
            rt.rule.rule_id == job.rule_id
                && rt.rule.status == AutomationStatus::Active
                && rt.targets.iter().any(|t| {
                    t.generation == job.generation
                        && t.phase != AutomationTargetPhase::Done
                        && t.phase != AutomationTargetPhase::Paused
                        && (t.quota_hold_until <= now
                            || job.writer.as_ref().is_none_or(|ai| ai.forced))
                })
        })
    })
}

fn complete_fire(state: &Arc<DaemonState>, job: &FireJob, outcome: FireOutcome) {
    let mut out = Outbox::default();
    {
        let mut guard = engine();
        let engine = guard.get_or_insert_with(Engine::default);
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
                Some(t) => apply_outcome(rule, t, job, outcome, &mut out),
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
                        Err(DEFERRED | NO_PROGRESS | AI_DONE) => {}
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
        out,
    );
}

/// 쓰기 스레드의 결과를 대상에 반영한다(엔진 잠금 안에서).
fn apply_outcome(
    rule: &AutomationRule,
    t: &mut TargetRt,
    job: &FireJob,
    outcome: FireOutcome,
    out: &mut Outbox,
) {
    let shown = shown_text(job, &outcome).map(str::to_string);
    let FireOutcome {
        result,
        checked,
        written,
        detail,
        retry_at,
    } = outcome;
    t.in_flight = false;
    if t.reason == Some(AI_WRITING) {
        t.reason = None;
    }
    // 쓰는 동안 멈춤 문구가 나왔으면 이미 끝났다 — 보낸 것은 세되 끝난 이유는 그대로.
    let already_done = t.phase == AutomationTargetPhase::Done;
    // 쓰는 동안 재개(시계를 지금부터 다시 셈)했으면 그 전에 정한 보냄으로 시계를 되돌리지
    // 않는다 — 재개 앞의 직접 입력으로 곧바로 다시 멈추지 않게.
    let current = t.clock.attached_at <= job.decided_at;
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
            out.event(
                rule,
                AutomationChange::Fired,
                Some(&t.session_id),
                None,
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
            }
        }
        Err(reason) => {
            // 조건은 그대로 둔다 — 쉬는 시간(30초, 1분 …) 뒤 다시 한다.
            if current {
                t.clock.fail_streak = t.clock.fail_streak.saturating_add(1);
                t.clock.last_failed = Some(job.decided_at);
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
            return Err(invalid(&format!(
                "terminal {missing} is not running (it may have ended)"
            )));
        }
    }
    Ok(())
}

fn snapshot(rt: &RuleRt, now_mono: u64, now_wall: u64) -> AutomationRule {
    let mut rule = rt.rule.clone();
    rule.targets = rt
        .targets
        .iter()
        .map(|t| t.state(now_mono, now_wall))
        .collect();
    rule
}

/// `automation.create`.
pub fn create(state: &Arc<DaemonState>, spec: AutomationSpec) -> Result<AutomationRule, RpcError> {
    spec.validate().map_err(invalid)?;
    check_end_time(&spec, wall_now_ms())?;
    check_writer(state, &spec)?;
    ensure_loaded(state);
    let live = live_terminals(state);
    check_targets(&spec, &live)?;
    if engine()
        .as_ref()
        .is_some_and(|e| e.live_rules() >= limits::MAX_LIVE_RULES)
    {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "too many automation rules (max 32 active or paused) — delete some first",
        ));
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
        let created = snapshot(&rt, now, wall);
        engine.rules.push(rt);
        prune_memory(engine);
        engine.commit(&mut out);
        created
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
}

/// `automation.list`.
pub fn list(state: &Arc<DaemonState>) -> AutomationListResult {
    ensure_loaded(state);
    let now = state.now_ms();
    let wall = wall_now_ms();
    let guard = engine();
    let Some(engine) = guard.as_ref() else {
        return AutomationListResult {
            rules: Vec::new(),
            history: Vec::new(),
        };
    };
    let mut rules: Vec<AutomationRule> = engine
        .rules
        .iter()
        .map(|rt| snapshot(rt, now, wall))
        .collect();
    // 살아 있는 것 먼저, 그다음 만든 순서.
    rules.sort_by_key(|rule| (rule.status == AutomationStatus::Ended, rule.created_at_ms));
    // 답은 한 프레임(64 KiB)에 들어가야 한다 — 넘치면 데몬이 연결째 끊었다. 기록은 최신부터
    // 남는 자리만큼만 싣는다(저장은 그대로 1,000건).
    // shortcut: 규칙만으로 자리를 넘기면 기록 없이 보내고 ipc가 이 호출만 실패시킨다 — 규칙이 커지면 쪽 나눔으로.
    let room = LIST_FRAME_BUDGET.saturating_sub(json_len(&rules));
    AutomationListResult {
        rules,
        history: history_that_fits(&engine.history, room),
    }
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

/// `automation.update`.
pub fn update(
    state: &Arc<DaemonState>,
    params: AutomationUpdateParams,
) -> Result<AutomationRule, RpcError> {
    ensure_loaded(state);
    let fire_now = params.action == Some(AutomationAction::FireNow);
    if fire_now && params.spec.is_some() {
        return Err(invalid("fire_now cannot be combined with an edit"));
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
    let mut out = Outbox::default();
    let updated = {
        let mut guard = engine();
        let engine = guard.get_or_insert_with(Engine::default);
        let live_count = engine.live_rules();
        let Some(rt) = engine
            .rules
            .iter_mut()
            .find(|rt| rt.rule.rule_id == params.rule_id)
        else {
            return Err(invalid("automation rule not found"));
        };
        let was_ended = rt.rule.status == AutomationStatus::Ended;
        let reviving =
            was_ended && (params.spec.is_some() || params.action == Some(AutomationAction::Resume));
        if reviving && live_count >= limits::MAX_LIVE_RULES {
            return Err(RpcError::new(
                ErrorCode::InvalidState,
                "too many automation rules (max 32 active or paused) — delete some first",
            ));
        }
        if params.spec.is_none() && params.action == Some(AutomationAction::Resume) {
            check_end_time(&rt.rule.spec, wall)?;
        }
        if let Some(spec) = params.spec {
            rt.edit_spec(spec, now);
        }
        match params.action {
            Some(AutomationAction::Pause) => {
                if rt.rule.status == AutomationStatus::Ended {
                    return Err(RpcError::new(
                        ErrorCode::InvalidState,
                        "the rule has ended — resume or edit it instead",
                    ));
                }
                rt.rule.status = AutomationStatus::Paused;
            }
            Some(AutomationAction::Resume) => resume(rt, now),
            Some(AutomationAction::FireNow) => fire_now_targets(rt, &live, now, &mut out)?,
            None => {}
        }
        // "지금 보내기"는 정의도 상태도 바꾸지 않는다 — 저장·변경 알림 없이 다음 틱에 맡긴다.
        if !fire_now {
            rt.rule.updated_at_ms = wall;
        }
        sync_targets(rt, &live, now, &mut out);
        if !fire_now {
            out.persist.push(rt.rule.clone());
            out.event(&rt.rule, AutomationChange::Updated, None, None, None);
        }
        let updated = snapshot(rt, now, wall);
        engine.commit(&mut out);
        updated
    };
    out.flush(state);
    Ok(updated)
}

/// "지금 보내기": 보낼 수 있는 대상(끝나지도, 사람이 넘겨받아 멈추지도, 쓰는 중도
/// 아닌)마다 다음 틱에 한 번 보내도록 표시한다.
fn fire_now_targets(
    rt: &mut RuleRt,
    live: &[Live],
    now: u64,
    out: &mut Outbox,
) -> Result<(), RpcError> {
    if rt.rule.status != AutomationStatus::Active {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "only a running rule can send now — resume it first",
        ));
    }
    sync_targets(rt, live, now, out);
    let mut armed = 0;
    for target in &mut rt.targets {
        if target.phase != AutomationTargetPhase::Done
            && target.phase != AutomationTargetPhase::Paused
            && !target.in_flight
        {
            target.fire_now = true;
            armed += 1;
        }
    }
    if armed == 0 {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "none of this rule's terminals can take input now",
        ));
    }
    Ok(())
}

/// 재개: 끝난 규칙은 처음부터, 아니면 대상마다 지금부터 다시 센다.
fn resume(rt: &mut RuleRt, now: u64) {
    if rt.rule.status == AutomationStatus::Ended {
        rt.targets.clear();
        rt.parked.clear();
        rt.rule.ended_reason = None;
    } else {
        let trigger = rt.rule.spec.trigger.clone();
        // 맡아 둔(잠깐 조건을 벗어난) 터미널도 함께 — 돌아왔을 때 멈춘 채면 재개가 안 먹은 것이다.
        for target in rt.targets.iter_mut().chain(rt.parked.iter_mut()) {
            target.rearm(now, &trigger);
        }
    }
    rt.rule.status = AutomationStatus::Active;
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
    ensure_loaded(state);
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

    #[test]
    fn idle_rule_fires_once_per_quiet_episode_and_holds_on_an_approval_menu() {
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
        assert!(out.fires.is_empty());
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Held);
        let held = out
            .events
            .iter()
            .filter(|e| e.change == AutomationChange::Held)
            .count();
        assert_eq!(held, 1, "같은 보류는 한 번만 알린다");

        // 메뉴가 사라지면 보낸다.
        facts.get_mut(&id).unwrap().screen_block = None;
        step_rule(&mut rt, &live, &facts, 12_000, &mut out);
        assert_eq!(out.fires.len(), 1);
        assert!(rt.targets[0].in_flight);
    }

    /// 차례대로 보내기: 응답이 끝날 때마다 다음 단계를 보내고, 실패한 단계는 다시
    /// 보내며, 마지막 단계를 보내면 그 터미널은 끝나고 규칙은 완료된다.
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
        assert_eq!(rt.targets[0].reason, Some("retry-wait"));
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
    fn agent_done_rule_answers_turn_ends_and_respects_the_agents_own_status() {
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
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Held);
        assert_eq!(rt.targets[0].reason, Some("agent-waiting"));
        // 사람이 풀어야 하는 보류만 알린다(Held 변화).
        assert!(out.events.iter().any(|e| e.change == AutomationChange::Held
            && e.reason_code.as_deref() == Some("agent-waiting")));
        live[0].agent_status = Some("idle".into());
        step_rule(&mut rt, &live, &facts, 5_500, &mut out);
        assert_eq!(out.fires.len(), 1);
        assert_eq!(
            rt.targets[0].clock.last_fired, None,
            "닿기 전에는 조건을 쓰지 않는다"
        );
        deliver(&mut rt, &mut out);
        assert_eq!(rt.targets[0].clock.last_fired, Some(5_500));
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

    /// 사용량 한도에 걸린 Claude: 보낸 "continue"가 곧바로 끝나면 몇 초마다 다시
    /// 치지 않고 리셋 뒤에 보낸다. 신호 없는 빠른 실패는 점점 길게 쉰다.
    #[test]
    fn a_turn_that_fails_right_away_waits_for_the_limit_reset_then_backs_off() {
        let id = SessionId::generate();
        let mut live = vec![terminal(&id, Some("claude"))];
        live[0].agent_status = Some("idle".into());
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::AgentDone;
        rt.rule.spec.max_fires = None;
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
        // 틱마다 새 Outbox — 엔진의 틱과 같다. 보낸 것은 곧바로 끝난 것으로 친다.
        let step = |rt: &mut RuleRt, live: &[Live], facts: &HashMap<SessionId, WatchFacts>, now| {
            let mut out = Outbox::default();
            step_rule(rt, live, facts, now, &mut out);
            deliver(rt, &mut out);
            out
        };
        step(&mut rt, &live, &facts, 500);
        assert_eq!(step(&mut rt, &live, &facts, 3_000).fires.len(), 1);

        // 보낸 차례가 1초 만에 끝났고, Claude는 5시간 한도를 다 썼다고 알린다.
        let reset = 2 * 3_600_000;
        live[0].limit_reset = Some(reset);
        let f = facts.get_mut(&id).unwrap();
        f.last_injected_ms = Some(3_000);
        f.turn_started_ms = Some(3_200);
        f.turn_ended_ms = Some(4_000);
        let out = step(&mut rt, &live, &facts, 6_000);
        assert!(
            out.fires.is_empty(),
            "한도가 풀리기 전에는 다시 치지 않는다"
        );
        assert!(
            !out.events
                .iter()
                .any(|e| e.change == AutomationChange::Held),
            "사람을 부르지 않는다 — 기다리면 풀린다"
        );
        let target = &rt.targets[0];
        assert_eq!(target.phase, AutomationTargetPhase::Watching);
        assert_eq!(target.reason, Some("usage-limit"));
        let until = reset + decide::LIMIT_RESET_MARGIN_MS;
        assert_eq!(target.next_fire_mono, Some(until));
        assert!(step(&mut rt, &live, &facts, until - 1).fires.is_empty());
        assert_eq!(
            step(&mut rt, &live, &facts, until).fires.len(),
            1,
            "리셋 뒤 여유가 지나면 보낸다"
        );

        // 한도 정보가 없는 빠른 실패가 또 이어지면 30초를 쉰다.
        live[0].limit_reset = None;
        let f = facts.get_mut(&id).unwrap();
        f.last_injected_ms = Some(until);
        f.turn_started_ms = Some(until + 200);
        f.turn_ended_ms = Some(until + 1_000);
        assert!(step(&mut rt, &live, &facts, until + 3_000).fires.is_empty());
        assert_eq!(rt.targets[0].reason, Some("backoff"));
        let resume_at = until + decide::BACKOFF_BASE_MS;
        assert_eq!(rt.targets[0].next_fire_mono, Some(resume_at));
        assert_eq!(step(&mut rt, &live, &facts, resume_at).fires.len(), 1);

        // 재개하면 쉬는 시간도 처음부터다.
        rt.targets[0].rearm(resume_at + 10_000, &AutomationTrigger::AgentDone);
        assert_eq!(rt.targets[0].clock.quick_streak, 0);
        assert_eq!(rt.targets[0].clock.measured_fire, None);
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
    fn a_busy_agent_holds_other_triggers_without_calling_for_attention() {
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
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Held);
        assert_eq!(rt.targets[0].reason, Some("agent-busy"));
        assert!(out.fires.is_empty());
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

    #[test]
    fn direct_input_after_a_fire_pauses_that_terminal() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, None)];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 1_000, &mut out);
        // 한 번 보냈다고 치고(쓰기 완료).
        rt.targets[0].fires = 1;
        rt.targets[0].clock.last_fired = Some(11_000);
        let mut facts = HashMap::new();
        // 에이전트의 물음에 답한 키는 넘겨받은 것이 아니다.
        facts.insert(
            id.clone(),
            WatchFacts {
                last_user_input_ms: Some(11_500),
                ..WatchFacts::default()
            },
        );
        step_rule(&mut rt, &live, &facts, 12_000, &mut out);
        assert_ne!(rt.targets[0].phase, AutomationTargetPhase::Paused);
        facts.insert(
            id.clone(),
            WatchFacts {
                last_user_input_ms: Some(12_000),
                last_takeover_input_ms: Some(12_000),
                ..WatchFacts::default()
            },
        );
        step_rule(&mut rt, &live, &facts, 12_500, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Paused);
        assert!(out
            .events
            .iter()
            .any(|e| e.change == AutomationChange::Paused));
        // 재개하면 지금부터 다시 센다 — 멈추게 한 그 입력으로 곧바로 다시 멈추지 않는다.
        rt.targets[0].rearm(13_000, &rt.rule.spec.trigger);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &facts, 13_500, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Watching);
        assert!(!out
            .events
            .iter()
            .any(|e| e.change == AutomationChange::Paused));
        // 재개 뒤에 다시 보낸 다음의 직접 입력은 다시 멈춘다.
        rt.targets[0].clock.last_fired = Some(30_000);
        facts.insert(
            id.clone(),
            WatchFacts {
                last_user_input_ms: Some(31_000),
                last_takeover_input_ms: Some(31_000),
                ..WatchFacts::default()
            },
        );
        step_rule(&mut rt, &live, &facts, 31_500, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Paused);
    }

    #[test]
    fn a_terminal_paused_by_direct_input_resumes_after_input_stays_quiet() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, None)];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.resume_after_input_ms = Some(60_000);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 1_000, &mut out);
        rt.targets[0].fires = 1;
        rt.targets[0].clock.last_fired = Some(11_000);
        let typed = |at: u64| WatchFacts {
            last_user_input_ms: Some(at),
            last_takeover_input_ms: Some(at),
            ..WatchFacts::default()
        };
        let mut facts = HashMap::new();
        facts.insert(id.clone(), typed(12_000));
        step_rule(&mut rt, &live, &facts, 12_500, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Paused);
        assert_eq!(rt.targets[0].next_fire_mono, Some(72_500));
        // 사람이 계속 치는 동안은 마지막 입력부터 다시 센다.
        facts.insert(id.clone(), typed(50_000));
        step_rule(&mut rt, &live, &facts, 72_600, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Paused);
        assert_eq!(rt.targets[0].next_fire_mono, Some(110_000));
        // 입력이 1분 없으면 다시 돈다 — 멈추게 한 입력으로 곧바로 다시 멈추지 않는다.
        step_rule(&mut rt, &live, &facts, 110_000, &mut out);
        assert_ne!(rt.targets[0].phase, AutomationTargetPhase::Paused);
        assert_eq!(rt.targets[0].reason.filter(|r| *r == "user-input"), None);
        step_rule(&mut rt, &live, &facts, 110_500, &mut out);
        assert_ne!(rt.targets[0].phase, AutomationTargetPhase::Paused);
        // 저절로 재개한 뒤 사람이 돌아와 다시 치면, 규칙이 아직 다시 보내지 않았어도 멈춘다.
        let mut out = Outbox::default();
        facts.insert(id.clone(), typed(120_000));
        step_rule(&mut rt, &live, &facts, 120_500, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Paused);
        assert_eq!(rt.targets[0].reason, Some("user-input"));
        assert!(out
            .events
            .iter()
            .any(|e| e.change == AutomationChange::Paused));
        // 사람이 누른 재개는 예전처럼 다음 보냄 뒤의 입력만 다시 멈춘다.
        rt.targets[0].rearm(130_000, &rt.rule.spec.trigger);
        facts.insert(id.clone(), typed(131_000));
        step_rule(&mut rt, &live, &facts, 131_500, &mut out);
        assert_ne!(rt.targets[0].phase, AutomationTargetPhase::Paused);
    }

    #[test]
    fn auto_resume_can_be_turned_off_and_never_lifts_an_ai_hold() {
        let id = SessionId::generate();
        let live = vec![terminal(&id, None)];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.resume_after_input_ms = Some(0);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &HashMap::new(), 1_000, &mut out);
        rt.targets[0].fires = 1;
        rt.targets[0].clock.last_fired = Some(11_000);
        let mut facts = HashMap::new();
        facts.insert(
            id.clone(),
            WatchFacts {
                last_user_input_ms: Some(12_000),
                last_takeover_input_ms: Some(12_000),
                ..WatchFacts::default()
            },
        );
        step_rule(&mut rt, &live, &facts, 12_500, &mut out);
        assert_eq!(rt.targets[0].next_fire_mono, None);
        step_rule(&mut rt, &live, &facts, 10_000_000, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Paused);

        rt.rule.spec.resume_after_input_ms = None;
        rt.targets[0].reason = Some(AI_AUTH);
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
        rt.targets[0].in_flight = true;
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
        rt.targets[0].reason = Some("user-input");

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

    /// 지금 보내기: 조건·쉬는 시간을 건너뛰고 한 번 보낸다. 안전장치에 막히면 보내지 않고
    /// 그 이유를 알린다(곧 풀릴 보류라도 — 사람이 방금 눌렀다). 어느 쪽이든 한 번뿐이다.
    #[test]
    fn fire_now_skips_the_trigger_once_but_not_the_guards() {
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
        assert!(
            fire_now_targets(&mut rt, &live, 1_500, &mut out).is_err(),
            "멈춘 규칙은 먼저 재개한다"
        );
        rt.rule.status = AutomationStatus::Active;
        fire_now_targets(&mut rt, &live, 1_500, &mut out).unwrap();
        // 빠르게 끝난 차례 뒤의 쉬는 시간도 건너뛴다(터미널 단위 3초 간격은 지킨다).
        rt.targets[0].clock.quick_streak = 3;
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
        fire_now_targets(&mut rt, &live, 9_000, &mut out).unwrap();
        let mut facts = HashMap::new();
        facts.insert(
            id.clone(),
            WatchFacts {
                last_user_input_ms: Some(9_000),
                ..WatchFacts::default()
            },
        );
        step_rule(&mut rt, &live, &facts, 9_200, &mut out);
        assert!(out.fires.is_empty());
        assert_eq!(rt.targets[0].reason, Some("user-typing"));
        assert!(out.events.iter().any(|e| e.change == AutomationChange::Held
            && e.reason_code.as_deref() == Some("user-typing")));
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
        rt.targets[0].in_flight = true;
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
        assert_eq!((t.fires, t.clock.fail_streak, t.in_flight), (0, 0, false));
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
    fn a_one_tick_agent_flicker_does_not_release_a_hold_on_a_permission_menu() {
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
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Held);
        assert!(out.fires.is_empty());

        // 한 번 놓쳤다: 에이전트도 상태도 None(엔진 틱이 감시에 넘기는 그대로).
        let flicker = vec![terminal(&id, None)];
        w.on_agent(20_500, None, None);
        step_rule(&mut rt, &flicker, &take(&mut w), 20_500, &mut out);
        assert!(out.fires.is_empty(), "승인 메뉴에 쳤다");
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Held);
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
        spec.resume_after_input_ms = Some(limits::DEFAULT_RESUME_AFTER_INPUT_MS);
        spec.writer.as_mut().unwrap().continuous = Some(false);
        rt.edit_spec(spec, 60_001);
        let mut out = Outbox::default();
        sync_targets(&mut rt, &live, 60_001, &mut out);
        assert!(rt.targets[1].in_flight);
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
        rt.targets[0].reason = Some("user-input");
        rt.targets[0].fires = 1;
        let removed_generation = rt.targets[1].generation;
        rt.rule.status = AutomationStatus::Paused;

        let mut spec = original.clone();
        spec.target = AutomationTarget::Sessions {
            session_ids: vec![keep.clone()],
        };
        rt.edit_spec(spec, 1);
        sync_targets(&mut rt, &live, 1, &mut out);
        assert_eq!(rt.rule.status, AutomationStatus::Paused);
        assert_eq!(rt.targets.len(), 1);
        assert_eq!(rt.targets[0].session_id, keep);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Paused);
        assert_eq!(rt.targets[0].reason, Some("user-input"));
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

    /// 응답 끝에 답하려는데 사람이 답을 쓰다 멈추기를 되풀이한다 — "보내지 않은 입력"은
    /// 한 번만 알린다.
    /// 치다 만 글이 남아 있어도 규칙은 멈추지 않는다 — 사람이 치는 동안만 기다렸다가
    /// 보낸다(쓰는 쪽이 그 글을 먼저 지운다). "보내지 않은 입력"으로 보류하지 않는다.
    #[test]
    fn a_leftover_draft_does_not_hold_the_rule() {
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
                last_takeover_input_ms: Some(9_000),
                ..WatchFacts::default()
            },
        )]);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &facts, 10_000, &mut out);
        assert_eq!(rt.targets[0].reason, Some("user-typing"));
        assert!(out.fires.is_empty(), "치는 중에는 보내지 않는다");
        step_rule(&mut rt, &live, &facts, 14_500, &mut out);
        assert_eq!(out.fires.len(), 1, "치기를 멈추면 남은 글 위에 보낸다");
        assert!(!out
            .events
            .iter()
            .any(|e| e.reason_code.as_deref() == Some("unsent-input")));
    }

    /// 글자는 들어갔는데 Enter를 치지 못했다 — 응답 끝 규칙은 멈추지 않고, 남은 글을
    /// 지우고 다시 보낸다.
    #[test]
    fn text_in_but_enter_failed_is_sent_again_over_the_leftover() {
        let id = SessionId::generate();
        let mut live = vec![terminal(&id, Some("claude"))];
        live[0].agent_status = Some("idle".into());
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        rt.rule.spec.trigger = AutomationTrigger::AgentDone;
        let mut w = screen::SessionWatch::new(WorkloadId::generate());
        w.on_agent(100, Some((4_242, "claude")), Some("busy"));
        w.on_agent(1_000, Some((4_242, "claude")), Some("idle"));
        let take = |w: &mut screen::SessionWatch| HashMap::from([(id.clone(), w.take_facts(true))]);
        let mut out = Outbox::default();
        step_rule(&mut rt, &live, &take(&mut w), 500, &mut out);
        step_rule(&mut rt, &live, &take(&mut w), 3_000, &mut out);
        let job = out.fires.pop().expect("끝난 차례에 답한다");
        // write_job: 차례를 잡고 글자를 썼는데 Enter가 막혔다(note_left_unsent).
        w.on_injected(3_000, true);
        w.line_dirty = true;
        complete(&mut rt, &job, Err(TypeError::LeftUnsent.reason()));
        let mut resent = false;
        for now in (3_500..600_000).step_by(500) {
            let mut tick = Outbox::default();
            step_rule(&mut rt, &live, &take(&mut w), now, &mut tick);
            assert_ne!(rt.targets[0].reason, Some("unsent-input"));
            if !tick.fires.is_empty() {
                resent = true;
                break;
            }
        }
        assert!(resent, "남은 글 때문에 멈추지 않고 다시 보낸다");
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
                apply_outcome(rule, &mut targets[0], job, outcome, &mut out);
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

    /// `every` 1분마다 AI가 쓰는 규칙(터미널 하나, Codex)과 그 대상을 세운다.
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
    ) -> Vec<AutomationChangedPayload> {
        let mut out = Outbox::default();
        {
            let RuleRt { rule, targets, .. } = &mut *rt;
            apply_outcome(rule, &mut targets[0], job, outcome, &mut out);
        }
        out.events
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
        // 직접 입력으로 멈춘 것은 연결을 바꿔도 그대로 — 연결과 무관하다.
        let at = rt.targets[0].clock.next_every_at;
        rt.targets[0].phase = AutomationTargetPhase::Paused;
        rt.targets[0].reason = Some("user-input");
        let mut out = Outbox::default();
        reconnect_rules(std::slice::from_mut(&mut rt), at + 1_000, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Paused);
        assert_eq!(rt.targets[0].reason, Some("user-input"));
        assert!(out.events.is_empty());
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
