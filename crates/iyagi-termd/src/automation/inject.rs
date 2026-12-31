//! 대신 입력하기 — 예약 명령과 위임된 자동 입력 규칙의 공용 쓰기 경로.
//!
//! 글자와 Enter를 한 덩이로 쓰지 않는다. 붙여넣기를 알아보는 AI CLI(Claude Code·
//! Codex·Gemini …)는 한 번에 읽은 글자 뒤의 Enter를 붙여넣은 줄바꿈으로 받아
//! 제출하지 않는다 — 글자만 입력 칸에 남고, 다음 보냄은 그 아래 줄에 쌓인다. 정한
//! 틈만 두는 것으로도 모자라다: 앱이 바쁜 동안에는 두 쓰기가 PTY에 함께 쌓였다가 한
//! 번에 읽힌다. 그래서 글자를 먼저 쓰고, 앱이 그 글자를 받아 다시 그린 뒤(쓴 뒤의
//! 출력이 잠깐 잠잠해질 때, 길어도 `SUBMIT_MAX_WAIT`) Enter를 따로 쓴다. 기다리는
//! 사이 사람이 치기 시작하면 예약 명령은 Enter를 치지 않는다. 위임 규칙은 멈추지 않는다.
//! 사람이 검토한 AI 입력은 상한까지 화면 반응을 확인하지 못해도 Enter를 보내지 않는다.
//!
//! 그래도 앱이 그리지 않고 멈춰 있으면(상한이 지나 Enter를 쳤거나, 쓴 뒤의 출력이
//! 이 글자와 무관했으면) 두 쓰기가 함께 읽힐 수 있다. Codex·Kimi는 그러면 Enter를
//! 줄바꿈으로 넣으므로 둘에는 글자를 늘 괄호 붙여넣기로 감싸 끝을 분명히 한다
//! ([`pastes_every_text`]).
//!
//! 입력 줄을 지우는 키(Ctrl-U 등)는 치지 않는다. 치다 만 글(사람의 초안, Enter가 먹히지
//! 않아 남은 지난 보냄)이 있으면 차례를 잡지 못하고(`unsent-input`) 사람이 보내거나 지울
//! 때까지 기다린다 — AI CLI가 끝나는 틈에 지우는 키가 셸에 닿으면 사람의 줄을 지운다.
//!
//! 괄호 붙여넣기로 감싼 본문을 나눠 쓰다가 중간에 실패하면, 우리가 연 붙여넣기를 닫는다 —
//! 종료 표식이 없으면 앱이 붙여넣기 모드에 갇혀 사람의 다음 입력까지 삼킨다. 다만 쓰는 동안
//! 소유권이 바뀐 화면(다른 쓰기자의 줄)이나 다른 세션에는 닫지 않는다 — 다른 입력을 건드린다.
//!
//! 부르는 쪽이 `claim_injection`으로 차례를 먼저 잡는다. 닿은 결과(`note_delivered`)와
//! 남긴 글자(`note_left_unsent`)는 여기서 적는다.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use term_contracts::ids::SessionId;
use term_contracts::session::limits::INPUT_CHUNK_BYTES;
use term_pty::actor::{ActorError, InputReply, SessionActorHandle};
use term_pty::input::{InputOutcome, InputQueueError};

use crate::state::DaemonState;

/// PTY 쓰기 완료 대기 — `session.input`와 같은 상한. 본문 예산이 남았으면 그만큼 더 기다린다.
const WRITE_TIMEOUT: Duration = Duration::from_millis(750);
/// 글자를 쓴 뒤 Enter까지 두는 가장 짧은 틈.
const SUBMIT_MIN_GAP: Duration = Duration::from_millis(150);
/// 글자를 쓴 뒤 나온 출력이 이만큼 잠잠하면 앱이 글자를 받아 다 그린 것으로 본다 —
/// 앱이 붙여넣기로 셈하는 창(Codex는 마지막 글자 뒤 120ms)보다 길게.
const ECHO_QUIET_MS: u64 = 150;
/// 그래도 이만큼 지나면 Enter를 친다(쉬지 않고 출력하는 앱·친 글자를 그리지 않는 앱).
const SUBMIT_MAX_WAIT: Duration = Duration::from_millis(2_000);
/// 앱이 멈춰 쓴 글자를 아직 읽지 않았으면 Enter 판단을 이만큼까지 미룬다 — Enter 앞 검사는 읽지
/// 않은 입력이 있으면 막으므로, 바로 판단하면 글자만 입력 칸에 남는다. mcode(0.8.9)는 실행 중
/// 이벤트 루프가 20초쯤 멈췄다(2026-12-21 저널: `Running 8min22s` 다음 프레임이 `8min42s`) — 규칙은
/// 10초 잠잠한 뒤에 치므로 남은 멈춤은 10초쯤이다. 끝내 읽지 않는 앱은 이만큼 늦게 실패한다.
const UNREAD_MAX_WAIT: Duration = Duration::from_secs(15);
/// 기다리는 동안 살피는 간격.
const POLL: Duration = Duration::from_millis(20);
/// 괄호 붙여넣기 시작·종료 표식. 앱이 이 모드를 켰을 때만 쓴다.
const PASTE_START: &[u8] = b"\x1b[200~";
const PASTE_END: &[u8] = b"\x1b[201~";
/// 붙여넣기를 닫으려 다시 시도하는 횟수와 간격 — 입력이 멈춰 있을 때만 기다린다.
const CLOSE_PASTE_ATTEMPTS: usize = 25;
const CLOSE_PASTE_RETRY: Duration = Duration::from_millis(200);
/// 큐가 막혀 아무것도 닿지 않은 청크를 다시 시도하는 간격과 본문 전체 예산(최대 5초) —
/// 길이 상한이 없는 긴 지시문은 청크가 많아 앱이 바쁜 동안 큐가 차기 쉽다. 예산은 청크마다
/// 새로 주지 않는다: 본문이 길수록 기다림이 청크 수에 비례해 늘어나면 안 된다.
const CHUNK_RETRY: Duration = Duration::from_millis(200);
const CHUNK_RETRY_BUDGET: Duration = Duration::from_millis(5_000);

/// 쓰기마다 새 input_id(actor의 멱등 dedup이 지난 쓰기를 재생하지 않게).
static INPUT_SEQ: AtomicU64 = AtomicU64::new(0);

pub(super) const DELIVERY_UNCONFIRMED: &str = "delivery-unconfirmed";

/// 대신 입력하지 못한 까닭.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TypeError {
    /// 아무것도 닿지 않았다 — 입력 큐가 꽉 찼거나 PTY가 오래 멈춰 있다. 곧 다시 할 수 있다.
    Blocked,
    /// 아무것도 닿지 않았다 — 쓰기가 실패했다(세션이 닫히는 중 등).
    Failed,
    /// 쓰기가 대기 중이거나 일부만 닿았을 수 있다. 다시 보내거나 Enter를 덧붙이지 않는다.
    Unconfirmed,
    /// 글자는 들어갔는데 Enter를 치지 않았다(그새 사람이 치기 시작했거나 Enter를 쓰지
    /// 못했다) — 보내지 않은 글자가 입력 줄에 남았다. 다시 치면 그 아래에 쌓이므로
    /// 다시 하지 않는다.
    LeftUnsent,
    /// 승인한 글자는 썼지만 화면 응답을 확인하지 못해 Enter는 보내지 않았다.
    SubmitTimeout,
    /// 차례를 잡은 뒤 화면·입력 상태가 바뀌어 보낼 글을 쓰기 전에 막혔다.
    Guarded(&'static str),
}

impl TypeError {
    /// 기록·방송에 쓰는 이유 코드.
    pub fn reason(self) -> &'static str {
        match self {
            TypeError::Blocked => "input-blocked",
            TypeError::Failed => "write-failed",
            TypeError::Unconfirmed => DELIVERY_UNCONFIRMED,
            TypeError::LeftUnsent => "left-unsent",
            TypeError::SubmitTimeout => "submit-timeout",
            TypeError::Guarded(reason) => reason,
        }
    }
}

/// `text`를 치고, `submit`이면 Enter를 따로 친다. `attempt_ms`는 `claim_injection`이
/// 준 시각이다. `block`은 쓰기마다 바로 앞에서 다시 묻는 부르는 쪽의 막는 이유다.
pub fn type_text(
    state: &DaemonState,
    actor: &SessionActorHandle,
    session_id: &SessionId,
    attempt_ms: u64,
    text: &str,
    submit: bool,
    block: impl Fn() -> Option<&'static str>,
) -> Result<(), TypeError> {
    type_text_inner(
        state,
        actor,
        session_id,
        attempt_ms,
        text,
        submit,
        InputMode::Guarded,
        block,
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum InputMode {
    Guarded,
    Reviewed,
    Delegated,
}

#[allow(clippy::too_many_arguments)]
pub(super) fn type_text_inner(
    state: &DaemonState,
    actor: &SessionActorHandle,
    session_id: &SessionId,
    attempt_ms: u64,
    text: &str,
    submit: bool,
    mode: InputMode,
    block: impl Fn() -> Option<&'static str>,
) -> Result<(), TypeError> {
    type_versioned(
        state, actor, session_id, attempt_ms, text, submit, mode, None, block, false,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn type_versioned(
    state: &DaemonState,
    actor: &SessionActorHandle,
    session_id: &SessionId,
    attempt_ms: u64,
    text: &str,
    submit: bool,
    mode: InputMode,
    mut turn: Option<super::AiTurn>,
    block: impl Fn() -> Option<&'static str>,
    // 자동 입력 규칙의 쓰기인가 — 에이전트가 작업 중이면 쓰기마다 다시 막는다.
    rule: bool,
) -> Result<(), TypeError> {
    let _writing = Writing::begin(session_id, attempt_ms);
    let agent = pane_agent(state, session_id);
    let patient_until = Instant::now() + CHUNK_RETRY_BUDGET;
    let mut write_allowed = |bytes: &[u8]| {
        if mode != InputMode::Delegated {
            if let Some(reason) =
                super::block_after_claim(session_id, attempt_ms, state.now_ms(), rule)
            {
                return Err(TypeError::Guarded(reason));
            }
        }
        if let Some(reason) = block() {
            return Err(TypeError::Guarded(reason));
        }
        // macOS의 PTY는 읽지 않은 입력을 1 KiB쯤만 받아, 앱이 잠깐 바쁘면 긴 글의 쓰기가 도중에
        // 막힌다. 이미 큐에 넣은 쓰기의 결과를 본문 예산까지 기다린다 — 다시 보내지 않는다.
        let window = WRITE_TIMEOUT.max(patient_until.saturating_duration_since(Instant::now()));
        if let Err(error) = write(actor, bytes, turn.as_ref(), window) {
            if error == TypeError::Unconfirmed {
                // 대기 중인 쓰기가 뒤늦게 도착해도 다음 자동 입력과 섞이지 않게 한다.
                super::note_left_unsent(session_id);
            }
            return Err(error);
        }
        // 방금 넣은 본문 한 건만 건너뛴다. 현재 값을 다시 읽으면 그새
        // 사용자가 바꾼 줄을 우리 줄로 잘못 인정하게 된다.
        if let Some(turn) = &mut turn {
            turn.revision = turn.revision.wrapping_add(1);
            // The next write is Enter. The body itself will already have echoed.
            turn.request.output = None;
        }
        Ok(())
    };
    let typed = !text.is_empty();
    if typed {
        let typed_at = state.now_ms();
        let wrap = super::bracketed_paste(session_id)
            && (has_line_break(text) || pastes_every_text(agent.as_deref()));
        // 줄바꿈을 CR로 보내면 '입력만 승인'도 명령을 실행할 수 있다.
        if mode == InputMode::Reviewed && has_line_break(text) && !wrap {
            return Err(TypeError::Guarded("multiline-unprotected"));
        }
        let body = checked_text_bytes(text, wrap)?;
        // 시작 표식은 첫 청크에 있다 — 닿았거나, 대기 중이라 뒤늦게 닿을 수 있으면
        // 실패 경로에서 반드시 닫는다.
        let mut paste_open = false;
        // 이 본문을 쓰는 동안 소유권이 바뀐 적이 있는가 — 붙여넣기를 닫기 전에 다시 본다.
        let mut lost_owner = false;
        // 재시도 예산은 본문 전체에 한 번뿐이다 — 청크마다 새로 주지 않는다.
        let mut retry_budget = CHUNK_RETRY_BUDGET;
        let mut begun = false;
        // 마지막 청크를 쓰기 직전의 시각 — Enter 대기 판정은 이 뒤의 출력만 인정한다.
        let mut last_write_at = typed_at;
        let mut now = || state.now_ms();
        let stopped = write_chunks(&body, |chunk| {
            let result = loop {
                let result = write_when_not_blocked(
                    chunk,
                    &mut write_allowed,
                    &mut retry_budget,
                    &mut now,
                    &mut last_write_at,
                );
                // 앞 청크를 CLI가 읽는 사이에도 쓰기 앞 검사가 막는다. 아무것도 쓰지 않은 거절이므로
                // 같은 예산 안에서 검사부터 다시 한다 — 바로 멈추면 글이 반쯤 남는다.
                let unread = result == Err(TypeError::Guarded(super::CLI_NOT_READING));
                if !(begun && unread && retry_budget >= POLL) {
                    break result;
                }
                std::thread::sleep(POLL);
                retry_budget = retry_budget.saturating_sub(POLL);
            };
            begun = true;
            paste_open |= matches!(result, Ok(()) | Err(TypeError::Unconfirmed));
            lost_owner |= matches!(result, Err(TypeError::Guarded(super::AI_OWNER_CHANGED)));
            result
        })
        .err();
        if let Some(stop) = stopped {
            let error = match stop {
                ChunkStop::Nothing(error) => error,
                ChunkStop::Reached(cause) => {
                    // 앞 청크는 이미 터미널에 닿았다 — 남은 글자를 줄에 두고 다시 보내지 않는다.
                    tracing::warn!(
                        cause = cause.reason(),
                        "automation input left unsent after a partial write"
                    );
                    super::note_left_unsent(session_id);
                    TypeError::LeftUnsent
                }
            };
            // 우리가 연 붙여넣기만 닫는다 — 소유권이 바뀐 화면(다른 쓰기자의 줄)이나 다른
            // 세션에 종료 표식을 쓰면 다른 입력을 건드린다. 큐가 막혔거나 쓰기 경로가 실패한
            // 것은 "우리가 연 붙여넣기가 사라졌다"는 뜻이 아니므로 그대로 닫는다.
            if wrap && paste_open && !lost_owner && actor.session_id() == *session_id {
                close_paste(actor);
            }
            return Err(error);
        }
        // Enter를 기다리는 시간은 마지막 청크를 다 쓴 뒤부터 센다(`wait_for_echo`의
        // `started`) — 앞 청크의 에코만 보고 제출하면 마지막 글자가 그려지기 전에
        // Enter가 나갈 수 있다.
        if submit {
            if let Err(error) =
                wait_for_echo(state, actor, session_id, typed_at, last_write_at, mode)
            {
                super::note_left_unsent(session_id);
                return Err(error);
            }
        }
    }
    if submit {
        if let Err(error) = write_allowed(b"\r") {
            if typed && error != TypeError::Unconfirmed {
                super::note_left_unsent(session_id);
                return Err(TypeError::LeftUnsent);
            }
            return Err(error);
        }
    }
    let typed = super::Typed::of(text);
    super::note_delivered(attempt_ms, state.now_ms(), session_id, submit, typed);
    Ok(())
}

/// 쓰는 동안 그 줄을 차지한다 — 어디서 멈춰도 놓으면 풀린다.
pub(super) struct Writing<'a>(&'a SessionId, u64);

impl<'a> Writing<'a> {
    pub(super) fn begin(session_id: &'a SessionId, attempt_ms: u64) -> Self {
        if let Some(watch) = super::watches()
            .as_mut()
            .and_then(|map| map.get_mut(session_id))
        {
            // 그새 다른 쓰기가 차례를 잡았으면 그 표시를 건드리지 않는다.
            if watch.last_injected_ms == Some(attempt_ms) {
                watch.writing = Some(attempt_ms);
            }
        }
        Writing(session_id, attempt_ms)
    }
}

impl Drop for Writing<'_> {
    fn drop(&mut self) {
        if let Some(watch) = super::watches()
            .as_mut()
            .and_then(|map| map.get_mut(self.0))
        {
            if watch.writing == Some(self.1) {
                watch.writing = None;
            }
        }
    }
}

/// 제어 문자는 셸의 편집 키나 괄호 붙여넣기 종료로 해석될 수 있다.
/// 원문을 조용히 바꾸지 말고, 한 바이트도 쓰기 전에 전체 입력을 거절한다.
fn checked_text_bytes(text: &str, wrap: bool) -> Result<Vec<u8>, TypeError> {
    if text
        .bytes()
        .any(|byte| (byte < 0x20 && byte != b'\r' && byte != b'\n') || byte == 0x7f)
    {
        return Err(TypeError::Guarded("invalid-control-character"));
    }
    Ok(text_bytes(text, wrap))
}

/// 나눠 쓰다가 멈춘 자리.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChunkStop {
    /// 아무것도 닿지 않았다 — 원인을 그대로 알린다(곧 다시 할 수 있다).
    Nothing(TypeError),
    /// 앞 청크는 이미 터미널에 닿았다 — 남은 글자를 줄에 두고 다시 보내지 않는다
    /// (다시 치면 그 아래에 쌓인다). 원인은 기록에 남긴다.
    Reached(TypeError),
}

/// 본문을 입력 큐가 받는 크기로 나눠 쓴다(큐는 한 번에 4 KiB만 받는다).
fn write_chunks(
    body: &[u8],
    mut write: impl FnMut(&[u8]) -> Result<(), TypeError>,
) -> Result<(), ChunkStop> {
    let mut chunks = body.chunks(INPUT_CHUNK_BYTES);
    let Some(first) = chunks.next() else {
        return Ok(());
    };
    write(first).map_err(ChunkStop::Nothing)?;
    for chunk in chunks {
        write(chunk).map_err(ChunkStop::Reached)?;
    }
    Ok(())
}

/// 큐가 꽉 찼거나 터미널이 멈춰 **아무것도 닿지 않은** 청크만 다시 시도한다. 긴 지시문은
/// 청크가 많아 앱이 바쁜 동안 큐가 차기 쉽고, 그때 곧바로 포기하면 글자 일부만 입력 줄에
/// 남는다. 결과가 불확실한 실패와 가드 거절은 다시 보내지 않는다 — 같은 청크를 두 번 쓰면
/// 글이 겹친다. 재시도 예산(`budget`)은 본문 전체에 한 번만 쓴다.
///
/// `written_at`은 **매 시도 직전**에 다시 찍는다. 청크를 쓰기 전에 한 번만 찍으면 큐가 막혀
/// 기다린 동안의 출력이 "마지막 청크를 쓴 뒤의 에코"로 세져, 마지막 글자가 그려지기 전에
/// Enter가 나갈 수 있다.
fn write_when_not_blocked(
    chunk: &[u8],
    write: &mut impl FnMut(&[u8]) -> Result<(), TypeError>,
    budget: &mut Duration,
    now_ms: &mut impl FnMut() -> u64,
    written_at: &mut u64,
) -> Result<(), TypeError> {
    loop {
        *written_at = now_ms();
        match write(chunk) {
            Err(TypeError::Blocked) if *budget >= CHUNK_RETRY => {
                std::thread::sleep(CHUNK_RETRY);
                *budget = budget.saturating_sub(CHUNK_RETRY);
            }
            other => return other,
        }
    }
}

/// 우리가 연 괄호 붙여넣기를 닫는다. 종료 표식이 없으면 앱이 붙여넣기 모드에 갇혀
/// 사람의 다음 입력까지 삼키고, Ctrl-U로도 지워지지 않는다. 앞선 쓰기가 아직 대기
/// 중이어도 큐 순서상 그 뒤에 놓이므로 붙여넣기는 닫힌다.
///
/// 입력이 멈춰 있으면(앱이 읽지 않아 터미널 큐가 막혔으면) 큐가 표식을 받지 않는다 —
/// 멈춘 쓰기가 풀릴 때까지 몇 번 더 시도한다. 큐에 아무것도 들어가지 않은 실패만 다시
/// 시도하고, 결과가 불확실한 실패는 다시 보내지 않는다.
fn close_paste(actor: &SessionActorHandle) {
    for attempt in 1..=CLOSE_PASTE_ATTEMPTS {
        let input_id = format!(
            "inject-{}-{}",
            std::process::id(),
            INPUT_SEQ.fetch_add(1, Ordering::Relaxed)
        );
        match actor.write_input_await(&input_id, PASTE_END, WRITE_TIMEOUT) {
            // 큐에 들어갔다 — 대기 중이어도 순서상 앞 쓰기 뒤에 닿는다.
            Ok(_) => return,
            Err(ActorError::InputStalled { .. })
            | Err(ActorError::Input(InputQueueError::QueueFull { .. }))
                if attempt < CLOSE_PASTE_ATTEMPTS =>
            {
                std::thread::sleep(CLOSE_PASTE_RETRY);
            }
            Err(error) => {
                tracing::warn!(?error, attempt, "could not close an open bracketed paste");
                return;
            }
        }
    }
}

/// 텍스트 바이트: 줄바꿈은 CR로(터미널의 Enter). `wrap`이면 괄호 붙여넣기로
/// 감싼다 — 앱이 괄호 붙여넣기를 켜 두었고, 여러 줄이거나(줄마다 제출되지 않게)
/// 늘 감싸야 하는 앱일 때다.
fn text_bytes(text: &str, wrap: bool) -> Vec<u8> {
    let body = text.replace("\r\n", "\r").replace('\n', "\r");
    if wrap {
        let mut data = PASTE_START.to_vec();
        data.extend_from_slice(body.as_bytes());
        data.extend_from_slice(PASTE_END);
        data
    } else {
        body.into_bytes()
    }
}

fn has_line_break(text: &str) -> bool {
    text.contains(['\r', '\n'])
}

/// 한 줄 글도 괄호 붙여넣기로 감싸야 하는 AI CLI인가.
///
/// Codex(0.149에서 확인)는 글자와 그 뒤의 Enter를 한 번에 읽으면 — 앱이 잠깐 멈춘
/// 사이 두 쓰기가 PTY에 함께 쌓이면 — 빠르게 들어온 글자 뒤의 Enter를 붙여넣은
/// 줄바꿈으로 넣는다. 글은 입력 칸에 남고 제출되지 않는다. 감싸면 글의 끝이 분명해
/// 뒤의 Enter가 제출이다(한 번에 써도, 앱을 멈춘 채 둘 다 써도 제출된다). Codex는 긴
/// 붙여넣기도 그대로 모델에 넘긴다.
///
/// Kimi Code(2.10.0에서 확인)도 같은 문제가 있다: 한 줄과 Enter를 한 번에 쓰면 글이
/// 입력 칸에 남고, 괄호 붙여넣기로 감싸면 Enter가 제출한다.
///
/// Claude Code(2.1.337에서 확인)는 감싸지 않는다: 한 번에 읽어도 제출하고, 800자쯤·
/// 5줄쯤을 넘는 붙여넣기는 `<pasted_content>`로 감싸 모델에 넘긴다 — 사람이 쓴
/// 지시가 아니라 붙여넣은 자료로 읽힌다. 다른 앱은 확인하지 않았으므로 그대로 둔다.
fn pastes_every_text(agent: Option<&str>) -> bool {
    matches!(agent, Some("codex" | "kimi"))
}

/// 이 터미널에서 지금 보이는 AI CLI(에이전트 감시가 채운다).
fn pane_agent(state: &DaemonState, session_id: &SessionId) -> Option<String> {
    let entries: Vec<_> = state
        .workloads
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .values()
        .cloned()
        .collect();
    entries.iter().find_map(|entry| {
        let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        (&guard.session_id == session_id)
            .then(|| guard.agent.as_ref().map(|agent| agent.agent.clone()))
            .flatten()
    })
}

/// Enter 없이 남은 한 줄 AI 입력을 Ctrl-U 한 번으로 지운다. 안전 검사와 검토 ID 확인은
/// 호출자가 엔진 잠금 안에서 마친 뒤에만 부른다.
///
/// 그 검사는 엔진을 놓은 뒤에야 actor를 찾는다 — 그 사이에도 사람이 치고 다른 쓰기가
/// 들어온다. 그래서 순서를 한 번 더 지킨다: 입력 순서(revision)를 먼저 잡고, 쓰기 직전에
/// `block`으로 다시 살피고, 큐에 넣을 때는 그 revision이 그대로일 때만 넣는다. 둘 중
/// 하나라도 어긋나면 Ctrl-U는 닿지 않는다.
pub fn undo_unsent(
    state: &DaemonState,
    actor: &SessionActorHandle,
    session_id: &SessionId,
    block: impl Fn() -> Option<&'static str>,
) -> Result<(), TypeError> {
    let now = state.now_ms();
    let revision = actor.input_revision();
    if let Some(reason) = block() {
        return Err(TypeError::Guarded(reason));
    }
    write_at_revision(actor, b"\x15", revision)?;
    if let Some(watch) = super::watches()
        .as_mut()
        .and_then(|map| map.get_mut(session_id))
    {
        watch.on_unsent_undone(now);
    }
    Ok(())
}

fn write(
    actor: &SessionActorHandle,
    data: &[u8],
    turn: Option<&super::AiTurn>,
    window: Duration,
) -> Result<(), TypeError> {
    let input_id = format!(
        "inject-{}-{}",
        std::process::id(),
        INPUT_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    let reply = match turn {
        Some(turn) => {
            let request = turn.lock_request().map_err(TypeError::Guarded)?;
            let owner = turn.lock_owner().map_err(TypeError::Guarded)?;
            let shell = turn.shell.clone();
            let pending = turn.request.clone();
            actor.write_process_input_with_progress(
                &input_id,
                data,
                turn.revision,
                window,
                (owner, request),
                move |pid, written| {
                    // 첫 바이트가 들어간 뒤에는 같은 붙여넣기의 에코도 새 출력이다.
                    // 아직 한 바이트도 못 썼다면 대기 뒤에도 화면을 다시 확인한다.
                    shell.owns(pid) && pending.allows_queued_write(written)
                },
            )
        }
        None => actor.write_input_await(&input_id, data, window),
    }
    .map_err(|error| match error {
        ActorError::Refused(term_pty::input::GuardRefusal::NotAllowed)
            if turn.is_some_and(|turn| {
                turn.request.input_changed() || turn.request.output_changed()
            }) =>
        {
            TypeError::Guarded(super::DEFERRED)
        }
        _ => classify(&error),
    })?;
    confirm(reply, data.len())
}

/// 큐에 넣은 것이 PTY에 전부 기록됐는가. Queued의 bytes는 요청 크기라 확인이 아니다.
fn confirm(reply: InputReply, len: usize) -> Result<(), TypeError> {
    match reply {
        InputReply::Written { bytes }
        | InputReply::Replayed {
            outcome: InputOutcome::Accepted(bytes),
        } if bytes as usize == len => Ok(()),
        InputReply::Replayed {
            outcome: InputOutcome::Refused(reason),
        } => Err(classify(&ActorError::Refused(reason))),
        _ => Err(TypeError::Unconfirmed),
    }
}

/// 입력 순서가 `revision`일 때만 큐에 넣는다. 큐의 비교와 등록은 한 잠금 안이라, 그새
/// 입력이 하나라도 들어왔으면 아무것도 닿지 않는다(`classify`가 가드로 돌려준다).
fn write_at_revision(
    actor: &SessionActorHandle,
    data: &[u8],
    revision: u64,
) -> Result<(), TypeError> {
    let input_id = format!(
        "inject-{}-{}",
        std::process::id(),
        INPUT_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    let reply = actor
        .write_input_at_revision_await(&input_id, data, revision, WRITE_TIMEOUT)
        .map_err(|error| classify(&error))?;
    confirm(reply, data.len())
}

/// 쓰기 오류의 갈래. 다시 해 볼 수 있는 것은 "아무것도 writer에 닿지 않은" 실패뿐이다 —
/// 큐가 꽉 찼거나(try_enqueue 거부) PTY가 너무 오래 멈춰 있어 새 입력을 거부당했다.
fn classify(error: &ActorError) -> TypeError {
    match error {
        ActorError::InputOutcomeUnknown => TypeError::Unconfirmed,
        ActorError::Refused(term_pty::input::GuardRefusal::NotAllowed) => {
            TypeError::Guarded(super::AI_SHELL_CHANGED)
        }
        ActorError::Input(InputQueueError::InputChanged) => {
            TypeError::Guarded(super::PROMPT_CHANGED)
        }
        ActorError::Input(InputQueueError::QueueFull { .. }) | ActorError::InputStalled { .. } => {
            TypeError::Blocked
        }
        _ => TypeError::Failed,
    }
}

/// 글자를 쓴 뒤 Enter를 칠 때까지 기다린다. 그새 사람이 치기 시작했으면 `false`.
fn wait_for_echo(
    state: &DaemonState,
    actor: &SessionActorHandle,
    session_id: &SessionId,
    typed_at: u64,
    mut written_at: u64,
    mode: InputMode,
) -> Result<(), TypeError> {
    let mut started = Instant::now();
    let unread_until = started + UNREAD_MAX_WAIT;
    loop {
        std::thread::sleep(POLL);
        // 앱이 아직 글자를 읽지 않았다 — 에코는 읽은 뒤에야 나오므로 두 시계를 읽을 때까지 미룬다.
        if Instant::now() < unread_until && unread_input(actor) {
            started = Instant::now();
            written_at = state.now_ms();
        }
        let (last_output, last_user_input) = super::output_and_input_times(session_id);
        // 크기 변경 뒤의 다시 그리기는 출력으로 세지 않는다 — 에코 대기가 그 때문에 눈멀 수
        // 없게 따로 둔 시계.
        let drawn_at = super::last_drawn_ms(session_id);
        match submit_ready(
            started.elapsed(),
            typed_at,
            written_at,
            state.now_ms(),
            last_output,
            drawn_at,
            if mode == InputMode::Delegated {
                None
            } else {
                last_user_input
            },
        ) {
            Ready::Wait => {}
            Ready::Timeout if mode == InputMode::Reviewed => return Err(TypeError::SubmitTimeout),
            Ready::Submit | Ready::Timeout => return Ok(()),
            Ready::Interrupted => return Err(TypeError::LeftUnsent),
        }
    }
}

/// 쓴 입력이 아직 터미널 큐에 남아 있나 — 앞 프로그램이 읽지 않았다.
#[cfg(unix)]
fn unread_input(actor: &SessionActorHandle) -> bool {
    actor.input_side().is_some_and(|side| side.pending > 0)
}

// shortcut: ConPTY는 쌓인 입력을 알려 주지 않아 Windows에서는 기다리지 않는다 — 멈춘 앱에 글자만 남는다는 보고가 오면 콘솔 API로 본다.
#[cfg(not(unix))]
fn unread_input(_actor: &SessionActorHandle) -> bool {
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ready {
    /// 아직 기다린다.
    Wait,
    /// Enter를 친다.
    Submit,
    Timeout,
    /// 그새 사람이 치기 시작했다 — Enter를 치지 않는다.
    Interrupted,
}

/// 글자를 쓴 뒤 Enter를 칠 때인가. `waited`는 글자를 다 쓴 뒤 지난 시간이고 나머지는
/// 데몬 단조 ms다(`typed_at`은 글자를 쓰기 직전, `written_at`은 마지막 청크를 쓰기 직전,
/// `now`는 지금). `drawn_at`은 크기 변경 뒤의 다시 그리기도 포함한 "화면에 보인 글자"의
/// 마지막 시각이다 — `last_output`이 가라앉기 때문에 눈먼 동안에도 앱이 그렸는지 알 수 있다.
fn submit_ready(
    waited: Duration,
    typed_at: u64,
    written_at: u64,
    now: u64,
    last_output: Option<u64>,
    drawn_at: Option<u64>,
    last_user_input: Option<u64>,
) -> Ready {
    if last_user_input.is_some_and(|at| at >= typed_at) {
        return Ready::Interrupted;
    }
    if waited < SUBMIT_MIN_GAP {
        return Ready::Wait;
    }
    // 마지막 청크를 쓴 뒤에 화면이 바뀌었고(앱이 글자를 받아 그렸다) 잠깐 잠잠하다. 앞
    // 청크의 에코만으로 제출하면 마지막 글자가 그려지기 전에 Enter가 나갈 수 있다.
    let settled =
        last_output.is_some_and(|at| at >= written_at && now.saturating_sub(at) >= ECHO_QUIET_MS);
    if settled {
        return Ready::Submit;
    }
    if waited < SUBMIT_MAX_WAIT {
        return Ready::Wait;
    }
    // 크기 변경 뒤의 다시 그리기는 출력으로 세지 않는다(`screen`). 그 사이에 앱이 화면에
    // 뭔가 그렸다면, 에코를 못 본 것은 가라앉기 때문이지 앱이 글자를 받지 않은 것이 아니다.
    // 잠잠해졌으면 Enter를 보낸다(검토한 입력도 그대로). 상한 직전에 그린 것이 아직 잠잠해지지
    // 않았으면 잠깐 더 기다리고(최대 ECHO_QUIET_MS), 그래도 계속 그리면 보류한다.
    let drawn = drawn_at.filter(|&at| at >= written_at);
    if drawn.is_some_and(|at| now.saturating_sub(at) >= ECHO_QUIET_MS) {
        return Ready::Submit;
    }
    if drawn.is_some() && waited < SUBMIT_MAX_WAIT + Duration::from_millis(ECHO_QUIET_MS) {
        return Ready::Wait;
    }
    Ready::Timeout
}

#[cfg(test)]
mod tests {
    use super::*;
    use term_contracts::session::limits::INPUT_CHUNK_BYTES;

    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }

    #[test]
    fn enter_waits_for_the_app_to_draw_the_text_and_go_quiet() {
        let typed_at = 10_000;
        // 가장 짧은 틈 안에서는 그려졌어도 기다린다.
        assert_eq!(
            submit_ready(
                ms(100),
                typed_at,
                typed_at,
                10_400,
                Some(10_050),
                None,
                None
            ),
            Ready::Wait
        );
        // 쓴 뒤로 화면이 바뀌지 않았다 — 앱이 아직 글자를 읽지 않았을 수 있다.
        assert_eq!(
            submit_ready(ms(400), typed_at, typed_at, 10_400, None, None, None),
            Ready::Wait
        );
        assert_eq!(
            submit_ready(ms(400), typed_at, typed_at, 10_400, Some(9_990), None, None),
            Ready::Wait,
            "쓰기 전의 출력은 그린 것이 아니다"
        );
        // 그렸지만 아직 그리는 중이다.
        assert_eq!(
            submit_ready(
                ms(400),
                typed_at,
                typed_at,
                10_400,
                Some(10_300),
                None,
                None
            ),
            Ready::Wait
        );
        // 그렸고 잠잠하다.
        assert_eq!(
            submit_ready(
                ms(400),
                typed_at,
                typed_at,
                10_400,
                Some(10_250),
                None,
                None
            ),
            Ready::Submit
        );
        // 상한 만료는 정상 응답과 구별한다. 검토한 AI 입력은 이때 Enter를 누르지 않는다.
        assert_eq!(
            submit_ready(
                SUBMIT_MAX_WAIT,
                typed_at,
                typed_at,
                12_000,
                None,
                None,
                None
            ),
            Ready::Timeout
        );
        assert_eq!(
            submit_ready(
                SUBMIT_MAX_WAIT,
                typed_at,
                typed_at,
                12_000,
                Some(11_999),
                None,
                None
            ),
            Ready::Timeout
        );
    }

    #[test]
    fn a_person_typing_meanwhile_withholds_the_enter() {
        let typed_at = 10_000;
        assert_eq!(
            submit_ready(
                ms(400),
                typed_at,
                typed_at,
                10_400,
                Some(10_100),
                None,
                Some(10_200)
            ),
            Ready::Interrupted
        );
        assert_eq!(
            submit_ready(
                SUBMIT_MAX_WAIT,
                typed_at,
                typed_at,
                12_000,
                None,
                None,
                Some(10_000)
            ),
            Ready::Interrupted,
            "상한이 지나도 사람의 글자까지 제출하지 않는다"
        );
        // 쓰기 전에 친 것은 끼어든 것이 아니다(차례를 잡을 때 이미 가렸다).
        assert_eq!(
            submit_ready(
                ms(400),
                typed_at,
                typed_at,
                10_400,
                Some(10_100),
                None,
                Some(9_999)
            ),
            Ready::Submit
        );
    }

    #[test]
    fn rejects_terminal_control_characters_before_typing_automated_text() {
        for wrap in [false, true] {
            for text in [
                "echo safe\x1b[201~\recho unsafe",
                "abc\x03",
                "abc\t",
                "abc\x7f",
            ] {
                assert_eq!(
                    checked_text_bytes(text, wrap),
                    Err(TypeError::Guarded("invalid-control-character"))
                );
            }
            assert_eq!(
                checked_text_bytes("한글\r\nnext", wrap),
                Ok(text_bytes("한글\r\nnext", wrap))
            );
        }
    }

    #[test]
    fn text_bytes_wraps_only_when_asked() {
        assert_eq!(text_bytes("continue", false), b"continue".to_vec());
        assert_eq!(
            text_bytes("continue", true),
            b"\x1b[200~continue\x1b[201~".to_vec()
        );
        assert_eq!(text_bytes("a\nb", false), b"a\rb".to_vec());
        assert_eq!(
            text_bytes("a\r\nb", true),
            b"\x1b[200~a\rb\x1b[201~".to_vec()
        );
        assert!(has_line_break("a\nb") && has_line_break("a\rb") && !has_line_break("ab"));
        // 상한 텍스트도 PTY 입력 청크(4 KiB) 안에 들어간다 — 자동 입력 규칙과 예약 명령 모두.
        let longest = "x".repeat(term_contracts::automation::limits::TEXT_MAX_BYTES);
        assert!(text_bytes(&longest, true).len() <= INPUT_CHUNK_BYTES);
        let longest = "x\n".repeat(term_contracts::schedule::limits::COMMAND_MAX_BYTES / 2);
        assert!(text_bytes(&longest, true).len() <= INPUT_CHUNK_BYTES);
    }

    #[test]
    fn a_body_longer_than_one_input_chunk_is_written_in_pieces() {
        // 입력 큐는 한 번에 4 KiB만 받는다 — 긴 본문은 나눠 써야 전부 닿는다.
        let body = vec![b'x'; INPUT_CHUNK_BYTES * 2 + 7];
        let mut sizes = Vec::new();
        let mut seen = Vec::new();
        write_chunks(&body, |chunk| {
            sizes.push(chunk.len());
            seen.extend_from_slice(chunk);
            Ok(())
        })
        .unwrap();
        assert_eq!(sizes, [INPUT_CHUNK_BYTES, INPUT_CHUNK_BYTES, 7]);
        assert_eq!(seen, body, "바이트 순서는 그대로다");
    }

    #[test]
    fn a_short_body_is_still_a_single_write() {
        let mut sizes = Vec::new();
        write_chunks(b"continue", |chunk| {
            sizes.push(chunk.len());
            Ok(())
        })
        .unwrap();
        assert_eq!(sizes, [8]);
    }

    #[test]
    fn a_failure_after_the_first_chunk_is_never_retried_as_if_nothing_reached() {
        let body = vec![b'x'; INPUT_CHUNK_BYTES + 1];
        let mut calls = 0;
        let error = write_chunks(&body, |_| {
            calls += 1;
            if calls == 1 {
                Ok(())
            } else {
                Err(TypeError::Blocked)
            }
        })
        .unwrap_err();
        assert_eq!(
            error,
            ChunkStop::Reached(TypeError::Blocked),
            "앞 청크가 이미 닿았다 — 다시 보내지 않는다"
        );
        assert_eq!(calls, 2);

        // 아무것도 닿지 않은 실패는 원인을 그대로 둔다(곧 다시 할 수 있다).
        let mut calls = 0;
        let error = write_chunks(&body, |_| {
            calls += 1;
            Err(TypeError::Blocked)
        })
        .unwrap_err();
        assert_eq!(error, ChunkStop::Nothing(TypeError::Blocked));
        assert_eq!(calls, 1);
    }

    #[test]
    fn a_chunk_boundary_inside_a_utf8_character_keeps_the_byte_order() {
        // 큐는 바이트 단위로 나눠 받는다 — 한 글자가 청크 경계에 걸려도 순서만 지키면
        // 터미널이 이어 붙인다(3바이트 글자 4096개는 경계가 글자 한가운데에 온다).
        let text = "가".repeat(INPUT_CHUNK_BYTES);
        let body = text_bytes(&text, false);
        let mut seen = Vec::new();
        let mut pieces = 0;
        write_chunks(&body, |chunk| {
            seen.extend_from_slice(chunk);
            pieces += 1;
            Ok(())
        })
        .unwrap();
        assert_eq!(pieces, 3);
        assert_eq!(seen, body);
        assert_eq!(String::from_utf8(seen).unwrap(), text);
    }

    #[test]
    fn only_writes_that_reached_nothing_are_retried() {
        assert_eq!(
            classify(&ActorError::Input(InputQueueError::QueueFull {
                used: 1,
                max: 2
            })),
            TypeError::Blocked
        );
        assert_eq!(
            classify(&ActorError::InputStalled { blocked_ms: 1 }),
            TypeError::Blocked
        );
        // 종료 중인 큐 등 다른 입력 오류는 다시 하지 않는다.
        assert_eq!(
            classify(&ActorError::Input(InputQueueError::ShuttingDown)),
            TypeError::Failed
        );
        assert_eq!(TypeError::Blocked.reason(), "input-blocked");
        assert_eq!(TypeError::Failed.reason(), "write-failed");
        assert_eq!(TypeError::LeftUnsent.reason(), "left-unsent");
    }

    #[test]
    fn codex_and_kimi_get_every_text_as_a_paste() {
        for agent in ["codex", "kimi"] {
            assert!(pastes_every_text(Some(agent)));
            assert_eq!(
                text_bytes("continue", pastes_every_text(Some(agent))),
                b"\x1b[200~continue\x1b[201~".to_vec()
            );
        }
        // Claude Code는 긴 붙여넣기를 `<pasted_content>`로 넘긴다 — 한 줄 글은 그대로 친다.
        assert!(!pastes_every_text(Some("claude")));
        assert!(!pastes_every_text(None));
    }

    /// 시도마다 100ms씩 흐르는 시계 — 성공한 쓰기 직전의 시각만 남는지 확인한다.
    fn ticking() -> impl FnMut() -> u64 {
        let mut at = 0;
        move || {
            at += 100;
            at
        }
    }

    #[test]
    fn a_chunk_the_queue_refused_is_retried_but_an_uncertain_one_is_not() {
        let mut calls = 0;
        let mut refused = |_: &[u8]| {
            calls += 1;
            if calls < 3 {
                Err(TypeError::Blocked)
            } else {
                Ok(())
            }
        };
        let mut budget = CHUNK_RETRY_BUDGET;
        let mut written_at = 0;
        assert_eq!(
            write_when_not_blocked(
                b"x",
                &mut refused,
                &mut budget,
                &mut ticking(),
                &mut written_at
            ),
            Ok(())
        );
        assert_eq!(
            calls, 3,
            "큐가 막혀 아무것도 닿지 않은 청크는 다시 시도한다"
        );
        assert_eq!(written_at, 300, "성공한 쓰기 직전의 시각만 남는다");

        let mut calls = 0;
        let mut uncertain = |_: &[u8]| {
            calls += 1;
            Err(TypeError::Unconfirmed)
        };
        assert_eq!(
            write_when_not_blocked(
                b"x",
                &mut uncertain,
                &mut budget,
                &mut ticking(),
                &mut written_at
            ),
            Err(TypeError::Unconfirmed)
        );
        assert_eq!(calls, 1, "결과가 불확실한 실패는 다시 보내지 않는다");
    }

    #[test]
    fn the_retry_budget_is_spent_once_for_the_whole_body() {
        // 예산은 본문 전체에 한 번뿐이다 — 청크마다 새로 주지 않는다.
        let mut first_calls = 0;
        let mut refused = |_: &[u8]| {
            first_calls += 1;
            Err(TypeError::Blocked)
        };
        let mut budget = CHUNK_RETRY;
        let mut written_at = 0;
        assert_eq!(
            write_when_not_blocked(
                b"x",
                &mut refused,
                &mut budget,
                &mut ticking(),
                &mut written_at
            ),
            Err(TypeError::Blocked)
        );
        assert_eq!(first_calls, 2, "예산 한 번이면 한 번만 다시 시도한다");
        assert_eq!(budget, Duration::ZERO);
        // 다 쓴 예산은 다음 청크에 다시 주지 않는다.
        let mut next_calls = 0;
        let mut refused = |_: &[u8]| {
            next_calls += 1;
            Err(TypeError::Blocked)
        };
        assert_eq!(
            write_when_not_blocked(
                b"x",
                &mut refused,
                &mut budget,
                &mut ticking(),
                &mut written_at
            ),
            Err(TypeError::Blocked)
        );
        assert_eq!(next_calls, 1);
    }

    #[test]
    fn output_during_a_retry_wait_is_not_the_echo_of_the_chunk_that_succeeded() {
        // 큐가 막혀 기다린 동안의 출력은 마지막 청크의 에코가 아니다. 청크를 쓰기 전에 한 번만
        // 시각을 찍으면 그 출력이 "쓴 뒤의 에코"로 세져, 마지막 글자가 그려지기 전에 Enter가
        // 나갈 수 있다 — 그래서 성공한 시도 직전의 시각만 남긴다.
        let mut calls = 0;
        let mut refused = |_: &[u8]| {
            calls += 1;
            if calls < 3 {
                Err(TypeError::Blocked)
            } else {
                Ok(())
            }
        };
        let mut budget = CHUNK_RETRY_BUDGET;
        let mut written_at = 0;
        assert_eq!(
            write_when_not_blocked(
                b"x",
                &mut refused,
                &mut budget,
                &mut ticking(),
                &mut written_at
            ),
            Ok(())
        );
        assert_eq!(written_at, 300);
        // 재시도 대기 중(200)에 난 출력은 그 글자의 에코로 세지 않는다.
        assert_eq!(
            submit_ready(ms(400), 0, written_at, 700, Some(200), None, None),
            Ready::Wait
        );
        // 성공한 쓰기 뒤(400)의 출력은 에코로 센다.
        assert_eq!(
            submit_ready(ms(400), 0, written_at, 700, Some(400), None, None),
            Ready::Submit
        );
    }

    #[test]
    fn an_echo_of_an_earlier_chunk_does_not_allow_the_enter() {
        let typed_at = 10_000;
        let written_at = 10_600; // 마지막 청크를 쓰기 직전
                                 // 앞 청크의 에코만 있고 마지막 청크 뒤로는 조용하다 — 아직 Enter를 치지 않는다.
        assert_eq!(
            submit_ready(
                ms(400),
                typed_at,
                written_at,
                11_000,
                Some(10_300),
                None,
                None
            ),
            Ready::Wait,
            "마지막 청크를 쓰기 전의 출력은 마지막 글자를 그린 것이 아니다"
        );
        // 마지막 청크를 쓴 뒤의 출력이 잠잠하면 제출한다.
        assert_eq!(
            submit_ready(
                ms(400),
                typed_at,
                written_at,
                11_000,
                Some(10_800),
                None,
                None
            ),
            Ready::Submit
        );
        // 그사이에 사람이 치면 그대로 중단한다.
        assert_eq!(
            submit_ready(
                ms(400),
                typed_at,
                written_at,
                11_000,
                Some(10_800),
                None,
                Some(10_500)
            ),
            Ready::Interrupted
        );
    }

    #[test]
    fn a_resize_redraw_counts_as_drawn_when_the_echo_wait_times_out() {
        let typed_at = 10_000;
        // 크기 변경 뒤의 다시 그리기는 출력으로 세지 않는다 — last_output은 쓴 뒤로 없다.
        // 그래도 그 사이에 앱이 화면에 뭔가 그리고 잠잠해졌다면 Enter를 보류하지 않는다.
        assert_eq!(
            submit_ready(
                SUBMIT_MAX_WAIT,
                typed_at,
                typed_at,
                12_000,
                Some(9_000),
                Some(11_000),
                None
            ),
            Ready::Submit,
            "가라앉기 중에 그린 것이 확인되면 보류하지 않는다"
        );
        // 상한 직전에 그린 것이 아직 잠잠해지지 않았으면 잠깐 더 기다린다.
        assert_eq!(
            submit_ready(
                SUBMIT_MAX_WAIT,
                typed_at,
                typed_at,
                12_000,
                Some(9_000),
                Some(11_950),
                None
            ),
            Ready::Wait
        );
        // 유예 안에 잠잠해지면 보낸다.
        assert_eq!(
            submit_ready(
                SUBMIT_MAX_WAIT + Duration::from_millis(ECHO_QUIET_MS),
                typed_at,
                typed_at,
                12_150,
                Some(9_000),
                Some(11_950),
                None
            ),
            Ready::Submit
        );
        // 유예가 지나도록 계속 그리면 그대로 보류한다.
        assert_eq!(
            submit_ready(
                SUBMIT_MAX_WAIT + Duration::from_millis(ECHO_QUIET_MS),
                typed_at,
                typed_at,
                12_150,
                Some(9_000),
                Some(12_100),
                None
            ),
            Ready::Timeout
        );
        // 쓰기 전에 그린 것은 에코가 아니다.
        assert_eq!(
            submit_ready(
                SUBMIT_MAX_WAIT,
                typed_at,
                typed_at,
                12_000,
                Some(9_000),
                Some(9_999),
                None
            ),
            Ready::Timeout
        );
        // 상한 전에는 다시 그리기가 있어도 빨리 치지 않는다.
        assert_eq!(
            submit_ready(
                ms(400),
                typed_at,
                typed_at,
                10_400,
                Some(9_000),
                Some(10_250),
                None
            ),
            Ready::Wait
        );
        // 사람이 치기 시작했으면 그대로 중단한다.
        assert_eq!(
            submit_ready(
                SUBMIT_MAX_WAIT,
                typed_at,
                typed_at,
                12_000,
                Some(9_000),
                Some(11_000),
                Some(10_500)
            ),
            Ready::Interrupted
        );
    }
}
