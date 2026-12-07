//! 대신 입력하기 — 자동 입력 규칙·예약 명령·자동 continue가 함께 쓰는 쓰기 경로.
//!
//! 글자와 Enter를 한 덩이로 쓰지 않는다. 붙여넣기를 알아보는 AI CLI(Claude Code·
//! Codex·Gemini …)는 한 번에 읽은 글자 뒤의 Enter를 붙여넣은 줄바꿈으로 받아
//! 제출하지 않는다 — 글자만 입력 칸에 남고, 다음 보냄은 그 아래 줄에 쌓인다. 정한
//! 틈만 두는 것으로도 모자라다: 앱이 바쁜 동안에는 두 쓰기가 PTY에 함께 쌓였다가 한
//! 번에 읽힌다. 그래서 글자를 먼저 쓰고, 앱이 그 글자를 받아 다시 그린 뒤(쓴 뒤의
//! 출력이 잠깐 잠잠해질 때, 길어도 `SUBMIT_MAX_WAIT`) Enter를 따로 쓴다. 기다리는
//! 사이 사람이 치기 시작하면 Enter를 치지 않는다 — 사람의 글자까지 제출하지 않게.
//!
//! 그래도 앱이 그리지 않고 멈춰 있으면(상한이 지나 Enter를 쳤거나, 쓴 뒤의 출력이
//! 이 글자와 무관했으면) 두 쓰기가 함께 읽힐 수 있다. Codex는 그러면 Enter를 줄바꿈으로
//! 넣으므로 Codex에는 글자를 늘 괄호 붙여넣기로 감싸 끝을 분명히 한다
//! ([`pastes_every_text`]).
//!
//! 자동 입력 규칙은 입력 줄에 치다 만 글(사람의 초안, Enter가 먹히지 않아 남은 지난
//! 보냄)이 있어도 멈추지 않는다 — [`type_into`]가 그 글을 먼저 지우고 친다.
//!
//! 부르는 쪽이 `claim_injection`으로 차례를 먼저 잡는다. 닿은 결과(`note_delivered`)와
//! 남긴 글자(`note_left_unsent`)는 여기서 적는다.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use term_contracts::ids::SessionId;
use term_pty::actor::{ActorError, SessionActorHandle};
use term_pty::input::InputQueueError;

use crate::state::DaemonState;

/// PTY 쓰기 완료 대기 — `session.input`와 같은 상한.
const WRITE_TIMEOUT: Duration = Duration::from_millis(750);
/// 글자를 쓴 뒤 Enter까지 두는 가장 짧은 틈.
const SUBMIT_MIN_GAP: Duration = Duration::from_millis(150);
/// 글자를 쓴 뒤 나온 출력이 이만큼 잠잠하면 앱이 글자를 받아 다 그린 것으로 본다 —
/// 앱이 붙여넣기로 셈하는 창(Codex는 마지막 글자 뒤 120ms)보다 길게.
const ECHO_QUIET_MS: u64 = 150;
/// 그래도 이만큼 지나면 Enter를 친다(쉬지 않고 출력하는 앱·친 글자를 그리지 않는 앱).
const SUBMIT_MAX_WAIT: Duration = Duration::from_millis(2_000);
/// 기다리는 동안 살피는 간격.
const POLL: Duration = Duration::from_millis(20);
/// 치다 만 글을 지울 때 비우는 줄 수의 상한.
const CLEAR_LINES: usize = 40;

/// 쓰기마다 새 input_id(actor의 멱등 dedup이 지난 쓰기를 재생하지 않게).
static INPUT_SEQ: AtomicU64 = AtomicU64::new(0);

/// 대신 입력하지 못한 까닭.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TypeError {
    /// 아무것도 닿지 않았다 — 입력 큐가 꽉 찼거나 PTY가 오래 멈춰 있다. 곧 다시 할 수 있다.
    Blocked,
    /// 아무것도 닿지 않았다 — 쓰기가 실패했다(세션이 닫히는 중 등).
    Failed,
    /// 글자는 들어갔는데 Enter를 치지 않았다(그새 사람이 치기 시작했거나 Enter를 쓰지
    /// 못했다) — 보내지 않은 글자가 입력 줄에 남았다. 다시 치면 그 아래에 쌓이므로
    /// 다시 하지 않는다.
    LeftUnsent,
    /// 사람이 치기 시작했거나 규칙의 보낼 조건이 사라졌다. 보낼 글은 아직 치지 않았다.
    Interrupted,
}

impl TypeError {
    /// 기록·방송에 쓰는 이유 코드.
    pub fn reason(self) -> &'static str {
        match self {
            TypeError::Blocked => "input-blocked",
            TypeError::Failed => "write-failed",
            TypeError::LeftUnsent => "left-unsent",
            TypeError::Interrupted => "user-typing",
        }
    }
}

/// `text`를 치고, `submit`이면 Enter를 따로 친다. `attempt_ms`는 `claim_injection`이
/// 준 시각이다.
pub fn type_text(
    state: &DaemonState,
    actor: &SessionActorHandle,
    session_id: &SessionId,
    attempt_ms: u64,
    text: &str,
    submit: bool,
) -> Result<(), TypeError> {
    type_into(
        state,
        actor,
        Input {
            session_id,
            attempt_ms,
            text,
            submit,
            clear_draft: false,
        },
        || true,
    )
}

pub(super) struct Input<'a> {
    pub session_id: &'a SessionId,
    pub attempt_ms: u64,
    pub text: &'a str,
    pub submit: bool,
    /// 규칙에서만 사용한다. 입력 줄에 남은 초안이 있으면 먼저 지운다.
    pub clear_draft: bool,
}

pub(super) fn type_into(
    state: &DaemonState,
    actor: &SessionActorHandle,
    input: Input<'_>,
    still_allowed: impl Fn() -> bool,
) -> Result<(), TypeError> {
    let Input {
        session_id,
        attempt_ms,
        text,
        submit,
        clear_draft,
    } = input;
    let agent = pane_agent(state, session_id);
    if clear_draft {
        if !still_allowed() {
            return Err(TypeError::Interrupted);
        }
        let cleared_at = state.now_ms();
        write(actor, &clear_bytes(agent.is_some()))?;
        if !wait_for_echo(state, session_id, cleared_at) {
            return Err(TypeError::Interrupted);
        }
    }
    let typed = !text.is_empty();
    if typed {
        let typed_at = state.now_ms();
        let wrap = super::bracketed_paste(session_id)
            && (has_line_break(text) || pastes_every_text(agent.as_deref()));
        if !still_allowed() {
            return Err(TypeError::Interrupted);
        }
        write(actor, &text_bytes(text, wrap))?;
        if submit && !wait_for_echo(state, session_id, typed_at) {
            super::note_left_unsent(session_id);
            return Err(TypeError::LeftUnsent);
        }
    }
    if submit {
        let enter = if still_allowed() {
            write(actor, b"\r")
        } else {
            Err(TypeError::Interrupted)
        };
        if let Err(error) = enter {
            if typed {
                super::note_left_unsent(session_id);
                return Err(TypeError::LeftUnsent);
            }
            return Err(error);
        }
    }
    super::note_delivered(attempt_ms, session_id, submit, super::Typed::of(text));
    Ok(())
}

/// 텍스트 바이트: 줄바꿈은 CR로(터미널의 Enter). `wrap`이면 괄호 붙여넣기로
/// 감싼다 — 앱이 괄호 붙여넣기를 켜 두었고, 여러 줄이거나(줄마다 제출되지 않게)
/// 늘 감싸야 하는 앱일 때다.
fn text_bytes(text: &str, wrap: bool) -> Vec<u8> {
    let body = text.replace("\r\n", "\r").replace('\n', "\r");
    if wrap {
        let mut data = b"\x1b[200~".to_vec();
        data.extend_from_slice(body.as_bytes());
        data.extend_from_slice(b"\x1b[201~");
        data
    } else {
        body.into_bytes()
    }
}

/// 입력 줄을 비우는 키. 줄 끝으로 가서(Ctrl-E) 그 줄을 지우고(Ctrl-U) 앞 줄과
/// 잇기(Backspace)를 되풀이한다 — 여러 줄 초안(Enter가 줄바꿈으로 들어가 남은 지난
/// 보냄 포함)도 비운다. 빈 줄에서는 아무 일도 하지 않는다(Claude Code 2.1.337·Codex
/// 0.149에서 한 줄·끝 줄바꿈·세 줄·빈 줄 모두 확인). Ctrl-C·Esc는 쓰지 않는다 — 빈
/// 입력에서는 나가기·되감기 메뉴를 부른다. AI CLI가 없는 터미널(셸)은 한 줄이다:
/// Ctrl-E Ctrl-U면 줄이 빈다(빈 줄의 Backspace는 벨을 울린다).
fn clear_bytes(agent: bool) -> Vec<u8> {
    let mut keys = b"\x05\x15".to_vec();
    if agent {
        for _ in 1..CLEAR_LINES {
            keys.extend_from_slice(b"\x7f\x15");
        }
        keys.push(0x7f);
    }
    keys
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
/// Claude Code(2.1.337에서 확인)는 감싸지 않는다: 한 번에 읽어도 제출하고, 800자쯤·
/// 5줄쯤을 넘는 붙여넣기는 `<pasted_content>`로 감싸 모델에 넘긴다 — 사람이 쓴
/// 지시가 아니라 붙여넣은 자료로 읽힌다. 다른 앱은 확인하지 않았으므로 그대로 둔다.
fn pastes_every_text(agent: Option<&str>) -> bool {
    agent == Some("codex")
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

fn write(actor: &SessionActorHandle, data: &[u8]) -> Result<(), TypeError> {
    let input_id = format!(
        "inject-{}-{}",
        std::process::id(),
        INPUT_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    // Written·Queued·Replayed 모두 "입력이 받아들여졌다"다. Queued는 상한 안에 쓰기가
    // 끝나지 않은 것(나중에 완료됨)이지 실패가 아니다(`session.input`와 같은 계약).
    actor
        .write_input_await(&input_id, data, WRITE_TIMEOUT)
        .map(|_| ())
        .map_err(|error| classify(&error))
}

/// 쓰기 오류의 갈래. 다시 해 볼 수 있는 것은 "아무것도 writer에 닿지 않은" 실패뿐이다 —
/// 큐가 꽉 찼거나(try_enqueue 거부) PTY가 너무 오래 멈춰 있어 새 입력을 거부당했다.
fn classify(error: &ActorError) -> TypeError {
    match error {
        ActorError::Input(InputQueueError::QueueFull { .. }) | ActorError::InputStalled { .. } => {
            TypeError::Blocked
        }
        _ => TypeError::Failed,
    }
}

/// 글자를 쓴 뒤 Enter를 칠 때까지 기다린다. 그새 사람이 치기 시작했으면 `false`.
fn wait_for_echo(state: &DaemonState, session_id: &SessionId, typed_at: u64) -> bool {
    let started = Instant::now();
    loop {
        std::thread::sleep(POLL);
        let (last_output, last_user_input) = super::output_and_input_times(session_id);
        match submit_ready(
            started.elapsed(),
            typed_at,
            state.now_ms(),
            last_output,
            last_user_input,
        ) {
            Ready::Wait => {}
            Ready::Submit => return true,
            Ready::Interrupted => return false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ready {
    /// 아직 기다린다.
    Wait,
    /// Enter를 친다.
    Submit,
    /// 그새 사람이 치기 시작했다 — Enter를 치지 않는다.
    Interrupted,
}

/// 글자를 쓴 뒤 Enter를 칠 때인가. `waited`는 글자를 다 쓴 뒤 지난 시간이고 나머지는
/// 데몬 단조 ms다(`typed_at`은 글자를 쓰기 직전, `now`는 지금).
fn submit_ready(
    waited: Duration,
    typed_at: u64,
    now: u64,
    last_output: Option<u64>,
    last_user_input: Option<u64>,
) -> Ready {
    if last_user_input.is_some_and(|at| at >= typed_at) {
        return Ready::Interrupted;
    }
    if waited < SUBMIT_MIN_GAP {
        return Ready::Wait;
    }
    // 쓴 뒤에 화면이 바뀌었고(앱이 글자를 받아 그렸다) 잠깐 잠잠하다.
    let settled =
        last_output.is_some_and(|at| at >= typed_at && now.saturating_sub(at) >= ECHO_QUIET_MS);
    if settled || waited >= SUBMIT_MAX_WAIT {
        Ready::Submit
    } else {
        Ready::Wait
    }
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
            submit_ready(ms(100), typed_at, 10_400, Some(10_050), None),
            Ready::Wait
        );
        // 쓴 뒤로 화면이 바뀌지 않았다 — 앱이 아직 글자를 읽지 않았을 수 있다.
        assert_eq!(
            submit_ready(ms(400), typed_at, 10_400, None, None),
            Ready::Wait
        );
        assert_eq!(
            submit_ready(ms(400), typed_at, 10_400, Some(9_990), None),
            Ready::Wait,
            "쓰기 전의 출력은 그린 것이 아니다"
        );
        // 그렸지만 아직 그리는 중이다.
        assert_eq!(
            submit_ready(ms(400), typed_at, 10_400, Some(10_300), None),
            Ready::Wait
        );
        // 그렸고 잠잠하다.
        assert_eq!(
            submit_ready(ms(400), typed_at, 10_400, Some(10_250), None),
            Ready::Submit
        );
        // 끝내 그리지 않거나 쉬지 않고 출력해도 상한에서는 친다.
        assert_eq!(
            submit_ready(SUBMIT_MAX_WAIT, typed_at, 12_000, None, None),
            Ready::Submit
        );
        assert_eq!(
            submit_ready(SUBMIT_MAX_WAIT, typed_at, 12_000, Some(11_999), None),
            Ready::Submit
        );
    }

    #[test]
    fn a_person_typing_meanwhile_withholds_the_enter() {
        let typed_at = 10_000;
        assert_eq!(
            submit_ready(ms(400), typed_at, 10_400, Some(10_100), Some(10_200)),
            Ready::Interrupted
        );
        assert_eq!(
            submit_ready(SUBMIT_MAX_WAIT, typed_at, 12_000, None, Some(10_000)),
            Ready::Interrupted,
            "상한이 지나도 사람의 글자까지 제출하지 않는다"
        );
        // 쓰기 전에 친 것은 끼어든 것이 아니다(차례를 잡을 때 이미 가렸다).
        assert_eq!(
            submit_ready(ms(400), typed_at, 10_400, Some(10_100), Some(9_999)),
            Ready::Submit
        );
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
        assert_eq!(TypeError::Interrupted.reason(), "user-typing");
    }

    /// 줄 끝으로 가서 40줄까지 지운다. 셸에는 Backspace를 치지 않는다.
    #[test]
    fn clearing_a_draft_goes_to_the_end_and_erases_line_by_line() {
        let mut agent = b"\x05".to_vec();
        agent.extend(b"\x15\x7f".repeat(CLEAR_LINES));
        assert_eq!(clear_bytes(true), agent);
        assert_eq!(clear_bytes(false), b"\x05\x15".to_vec());
    }

    #[test]
    fn only_codex_gets_every_text_as_a_paste() {
        assert!(pastes_every_text(Some("codex")));
        // Claude Code는 긴 붙여넣기를 `<pasted_content>`로 넘긴다 — 한 줄 글은 그대로 친다.
        assert!(!pastes_every_text(Some("claude")));
        assert!(!pastes_every_text(None));
    }
}
