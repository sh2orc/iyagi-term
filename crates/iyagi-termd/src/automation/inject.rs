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
//! 부르는 쪽이 `claim_injection`으로 차례를 먼저 잡는다. 닿은 결과(`note_delivered`)와
//! 남긴 글자(`note_left_unsent`)는 여기서 적는다.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use term_contracts::ids::SessionId;
use term_pty::actor::{ActorError, InputReply, SessionActorHandle};
use term_pty::input::{InputOutcome, InputQueueError};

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
        state, actor, session_id, attempt_ms, text, submit, mode, None, block,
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
) -> Result<(), TypeError> {
    let agent = pane_agent(state, session_id);
    let mut write_allowed = |bytes: &[u8]| {
        if mode != InputMode::Delegated {
            if let Some(reason) = super::block_after_claim(session_id, attempt_ms, state.now_ms()) {
                return Err(TypeError::Guarded(reason));
            }
        }
        if let Some(reason) = block() {
            return Err(TypeError::Guarded(reason));
        }
        if let Err(error) = write(actor, bytes, turn.as_ref()) {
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
        write_allowed(&checked_text_bytes(text, wrap)?)?;
        if submit {
            if let Err(error) = wait_for_echo(state, session_id, typed_at, mode) {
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
    super::note_delivered(attempt_ms, session_id, submit, super::Typed::of(text));
    Ok(())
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
                WRITE_TIMEOUT,
                (owner, request),
                move |pid, written| {
                    // 첫 바이트가 들어간 뒤에는 같은 붙여넣기의 에코도 새 출력이다.
                    // 아직 한 바이트도 못 썼다면 대기 뒤에도 화면을 다시 확인한다.
                    shell.owns(pid) && pending.allows_queued_write(written)
                },
            )
        }
        None => actor.write_input_await(&input_id, data, WRITE_TIMEOUT),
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
    session_id: &SessionId,
    typed_at: u64,
    mode: InputMode,
) -> Result<(), TypeError> {
    let started = Instant::now();
    loop {
        std::thread::sleep(POLL);
        let (last_output, last_user_input) = super::output_and_input_times(session_id);
        match submit_ready(
            started.elapsed(),
            typed_at,
            state.now_ms(),
            last_output,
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
    if settled {
        Ready::Submit
    } else if waited >= SUBMIT_MAX_WAIT {
        Ready::Timeout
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
        // 상한 만료는 정상 응답과 구별한다. 검토한 AI 입력은 이때 Enter를 누르지 않는다.
        assert_eq!(
            submit_ready(SUBMIT_MAX_WAIT, typed_at, 12_000, None, None),
            Ready::Timeout
        );
        assert_eq!(
            submit_ready(SUBMIT_MAX_WAIT, typed_at, 12_000, Some(11_999), None),
            Ready::Timeout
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
}
