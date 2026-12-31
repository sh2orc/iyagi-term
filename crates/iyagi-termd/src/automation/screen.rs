//! 세션 출력 → "보이는 글자" 근사와 세션별 관찰 상태.
//!
//! 데몬에는 터미널 에뮬레이터가 없다. 그래서 출력 바이트에서 제어 시퀀스를
//! 걷어 낸 글자를 화면의 근사로 쓴다:
//! * 화면을 바꾸지 않는 바이트(색·커서 모드·마우스 추적 재설정, OSC 제목 등)는
//!   "출력"으로 세지 않는다 — Claude Code는 마우스 추적을 다시 켜는 제어
//!   시퀀스를 되풀이해 보낸다(프론트 `screenOutput.ts`가 본 실제 저널).
//! * 커서를 다른 줄로 옮기는 시퀀스는 줄바꿈으로, 칸 건너뛰기는 공백으로
//!   바꾼다 — 차분 렌더링 TUI(ratatui)가 그린 글자도 단어·줄이 갈린다.
//! * 크기 변경 직후의 다시 그리기는 출력으로 세지 않는다(문구 매칭에도 넣지
//!   않는다). 화면 끝 근사에는 넣는다 — 지금 화면이 무엇인지가 그 정보다.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use term_contracts::ids::WorkloadId;

use super::guard;
use super::keys::{KeyState, LineEffect};

/// 승인·비밀번호 판정에 쓰는 화면 끝 근사의 상한(바이트).
pub(crate) const SCREEN_TAIL_MAX: usize = 4 * 1024;
/// 엔진이 아직 훑지 않은 새 글자의 상한 — 넘치면 오래된 쪽을 버린다.
pub(crate) const FRESH_MAX: usize = 64 * 1024;
/// AI가 다음 지시를 쓸 때 주는 최근 출력의 상한(입력해도 비우지 않는다) — 넘치면
/// 오래된 쪽을 버린다.
pub(crate) const CONTEXT_MAX: usize = 48 * 1024;
/// 경계에 걸친 문구를 잡기 위해 지난 훑기에서 남겨 두는 끝부분.
pub(crate) const CARRY_MAX: usize = 256;
/// 한 청크에서 해석하는 최대 바이트(뒤쪽만) — 대량 출력에서도 비용이 유계다.
const CHUNK_SCAN_MAX: usize = 16 * 1024;
/// 크기 변경 뒤 앱의 다시 그리기가 가라앉기를 기다리는 시간(프론트 SETTLE_MS).
pub(crate) const RESIZE_SETTLE: Duration = Duration::from_millis(1_500);
/// 프롬프트 대기 중인 에이전트에 대신 제출한 뒤 이만큼 지나도록 차례가 열리는 것을
/// 못 보면 그 차례는 곧바로 끝난 것으로 본다(상태 폴링은 1초 간격이다).
pub(crate) const MISSED_TURN_MS: u64 = 4_000;
/// 에이전트(프로세스·상태)를 잠깐 못 본 틈 — 이보다 짧으면 바뀐 것이 아니다. 프로세스
/// 검사가 한 번 놓치거나 레지스트리를 다시 쓰는 사이에 "확인 대기에서 벗어남"·"차례
/// 끝 놓침"으로 읽으면 승인 메뉴에 Enter를 칠 수 있다.
pub(crate) const STATUS_GAP_MS: u64 = 3_000;
/// 상태를 알리는 에이전트(Claude)가 승인 요청 뒤 이만큼 지나도록 확인 대기가 아니면 그
/// 요청은 이미 답한 뒤에 늦게 온 것이다(hook 지연·안쪽 프로세스의 요청).
pub(crate) const APPROVAL_STALE_MS: u64 = 5_000;

/// Kimi can report a hard limit only in its TUI when its hooks are absent.
/// Keep the error across footer redraws until a manual or scheduled retry.
#[derive(Debug, Clone, Default)]
struct KimiQuota {
    tail: String,
    blocked: bool,
}

impl KimiQuota {
    fn observe(&mut self, text: &str) {
        if self.blocked {
            return;
        }
        self.tail.push_str(text);
        self.blocked = self
            .tail
            .match_indices("[provider.api_error]")
            .any(|(at, tag)| {
                if self.tail[..at]
                    .trim_end()
                    .lines()
                    .next_back()
                    .map(str::trim)
                    != Some("Error:")
                {
                    return false;
                }
                // A redraw can wrap the message or split it between PTY chunks.
                let mut words = self.tail[at + tag.len()..].split_whitespace();
                matches!(words.next(), Some("You've" | "You’ve"))
                    && words.by_ref().take(2).eq(["reached", "your"])
                    && matches!(
                        words.next(),
                        Some("monthly" | "weekly" | "5-hour" | "7-day")
                    )
                    && words.next() == Some("usage")
                    && words
                        .next()
                        .is_some_and(|word| word.trim_end_matches('.') == "limit")
            });
        trim_front(&mut self.tail, CARRY_MAX);
    }
}

/// 제어 시퀀스 해석 상태(청크 경계를 넘어 이어진다).
#[derive(Debug, Clone, Default)]
pub(crate) struct Stripper {
    state: State,
    /// CSI 파라미터·중간 바이트(상한 64).
    params: Vec<u8>,
    /// 덜 끝난 UTF-8 글자.
    utf8: Vec<u8>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum State {
    #[default]
    Ground,
    Escape,
    /// ESC + 중간 바이트(0x20–0x2F) — 문자 집합 지정 등. 끝 바이트 하나를 먹는다.
    EscapeIntermediate,
    Csi,
    /// OSC·DCS·SOS·PM·APC 문자열 — BEL 또는 ST(ESC \)까지 버린다.
    Str,
    /// 문자열 안에서 ESC를 봤다(ST의 첫 바이트일 수 있다).
    StrEscape,
}

/// 한 청크를 해석한 결과.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Feed {
    /// 공백이 아닌 글자가 하나라도 나왔다(화면을 바꾼 출력).
    pub visible: bool,
    /// 앱이 괄호 붙여넣기 모드를 켰다/껐다(마지막 값).
    pub bracketed_paste: Option<bool>,
    /// 앱이 대체 화면(전체 화면 앱: less·vim·htop …)에 들어갔다/나왔다(마지막 값).
    pub alt_screen: Option<bool>,
}

impl Stripper {
    /// `bytes`를 해석해 보이는 글자를 `out`에 덧붙인다.
    pub(crate) fn feed(&mut self, bytes: &[u8], out: &mut String) -> Feed {
        let mut feed = Feed::default();
        let mut at = 0;
        while at < bytes.len() {
            if self.state == State::Ground && self.utf8.is_empty() {
                // 평범한 ASCII 글자(공백 포함) 구간은 한 번에 붙인다 — 글자마다 상태를
                // 따지고 한 글자씩 넣던 비용이 사라진다. 결과는 글자마다 넣을 때와 같다
                // (공백은 화면을 바꾼 것이 아니다).
                let start = at;
                while at < bytes.len() && (0x20..=0x7e).contains(&bytes[at]) {
                    at += 1;
                }
                if at > start {
                    let run = &bytes[start..at];
                    // ASCII만 있으므로 항상 유효한 UTF-8이다.
                    if let Ok(text) = std::str::from_utf8(run) {
                        out.push_str(text);
                    }
                    if run.iter().any(|&b| b != b' ') {
                        feed.visible = true;
                    }
                    continue;
                }
            }
            let b = bytes[at];
            at += 1;
            match self.state {
                State::Ground => self.ground(b, out, &mut feed),
                State::Escape => self.escape(b, out),
                State::EscapeIntermediate => {
                    if !(0x20..=0x2f).contains(&b) {
                        self.state = State::Ground;
                    }
                }
                State::Csi => self.csi(b, out, &mut feed),
                State::Str => match b {
                    0x07 => self.state = State::Ground,
                    0x1b => self.state = State::StrEscape,
                    _ => {}
                },
                State::StrEscape => {
                    self.state = if b == b'\\' {
                        State::Ground
                    } else {
                        State::Str
                    };
                }
            }
        }
        feed
    }

    fn ground(&mut self, b: u8, out: &mut String, feed: &mut Feed) {
        if !self.utf8.is_empty() || b >= 0x80 {
            self.utf8_byte(b, out, feed);
            return;
        }
        match b {
            0x1b => self.state = State::Escape,
            b'\n' | b'\r' => push_break(out),
            b'\t' => push_space(out),
            0x20 => out.push(' '),
            0x21..=0x7e => {
                out.push(b as char);
                feed.visible = true;
            }
            // 그 밖의 C0(BEL·BS·SI·SO …)와 DEL은 화면 글자가 아니다.
            _ => {}
        }
    }

    fn utf8_byte(&mut self, b: u8, out: &mut String, feed: &mut Feed) {
        // 새 글자의 시작인데 덜 끝난 글자가 있으면 그것은 버린다.
        if b & 0xc0 != 0x80 && !self.utf8.is_empty() {
            self.utf8.clear();
        }
        if b < 0x80 {
            self.ground(b, out, feed);
            return;
        }
        self.utf8.push(b);
        let need = match self.utf8[0] {
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf7 => 4,
            // 홀로 온 이어짐 바이트·잘못된 선두 바이트.
            _ => {
                self.utf8.clear();
                return;
            }
        };
        if self.utf8.len() < need {
            return;
        }
        if let Ok(text) = std::str::from_utf8(&self.utf8) {
            for c in text.chars() {
                if c.is_control() {
                    continue; // C1 제어
                }
                if c.is_whitespace() {
                    push_space(out);
                } else {
                    out.push(c);
                    feed.visible = true;
                }
            }
        }
        self.utf8.clear();
    }

    fn escape(&mut self, b: u8, out: &mut String) {
        self.state = match b {
            b'[' => {
                self.params.clear();
                State::Csi
            }
            b']' | b'P' | b'X' | b'^' | b'_' => State::Str,
            0x20..=0x2f => State::EscapeIntermediate,
            // ESC E(다음 줄)·ESC D(인덱스)·ESC M(역인덱스)은 줄을 옮긴다.
            b'E' | b'D' | b'M' => {
                push_break(out);
                State::Ground
            }
            0x1b => State::Escape,
            _ => State::Ground,
        };
    }

    fn csi(&mut self, b: u8, out: &mut String, feed: &mut Feed) {
        match b {
            0x40..=0x7e => {
                self.csi_final(b, out, feed);
                self.state = State::Ground;
            }
            0x20..=0x3f => {
                if self.params.len() < 64 {
                    self.params.push(b);
                }
            }
            // CSI 안의 ESC는 시퀀스를 끊고 새 이스케이프를 연다.
            0x1b => self.state = State::Escape,
            _ => {}
        }
    }

    fn csi_final(&mut self, b: u8, out: &mut String, feed: &mut Feed) {
        match b {
            // 커서를 다른 줄로: CUP·HVP·VPA·CUU·CUD·CNL·CPL.
            b'H' | b'f' | b'd' | b'A' | b'B' | b'E' | b'F' => push_break(out),
            // 같은 줄에서 칸 건너뛰기: CHA·CUF.
            b'G' | b'C' => push_space(out),
            b'h' | b'l' if self.params.first() == Some(&b'?') => {
                let on = b == b'h';
                for param in self.params[1..].split(|&c| c == b';') {
                    match param {
                        b"2004" => feed.bracketed_paste = Some(on),
                        b"1049" | b"1047" | b"47" => feed.alt_screen = Some(on),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
}

/// 줄바꿈 하나(연속은 하나로).
fn push_break(out: &mut String) {
    if !out.ends_with('\n') {
        out.push('\n');
    }
}

/// 공백 하나(연속·줄 첫머리는 하나로).
fn push_space(out: &mut String) {
    if !(out.ends_with(' ') || out.ends_with('\n')) {
        out.push(' ');
    }
}

/// `text`의 앞쪽을 잘라 `max` 바이트 이하로 만든다(문자 경계에서).
pub(crate) fn trim_front(text: &mut String, max: usize) {
    if text.len() <= max {
        return;
    }
    let mut cut = text.len() - max;
    while !text.is_char_boundary(cut) {
        cut += 1;
    }
    text.drain(..cut);
}

/// 뒤에서 `max` 바이트만 남기는 문자열. 앞에서 잘라 내는 대신 시작 위치만 옮기고,
/// 버린 앞부분이 남은 부분만큼 쌓였을 때만 실제로 당긴다 — 출력 청크마다 `max`
/// 바이트를 옮기던 비용이 사라진다. 남은 글자와 길이는 `trim_front`와 같다.
#[derive(Debug, Clone, Default)]
struct Tail {
    buf: String,
    head: usize,
}

impl Tail {
    /// 남은 글자.
    fn as_str(&self) -> &str {
        &self.buf[self.head..]
    }

    fn push_str(&mut self, text: &str) {
        self.buf.push_str(text);
    }

    fn trim_front(&mut self, max: usize) {
        if self.buf.len() - self.head <= max {
            return;
        }
        let mut cut = self.buf.len() - max;
        while !self.buf.is_char_boundary(cut) {
            cut += 1;
        }
        self.head = cut;
        // 당김은 버린 앞부분이 남은 부분만큼 쌓였을 때만 — 글자당 한 번 옮긴다.
        if self.head >= self.buf.len() - self.head {
            self.buf.drain(..self.head);
            self.head = 0;
        }
    }

    fn clear(&mut self) {
        self.buf.clear();
        self.head = 0;
    }
}

/// 대신 입력해 터미널에 닿은 것(`SessionWatch::on_delivered`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Typed {
    /// 글자 없이 Enter만 쳤다.
    Nothing,
    /// 글자를 쳤다(프롬프트·셸 명령).
    Text,
    /// AI CLI 명령(`/clear`·`/compact` …)을 쳤다 — 제출돼도 차례를 열지 않을 수 있다.
    Command,
}

impl Typed {
    pub(crate) fn of(text: &str) -> Typed {
        if text.is_empty() {
            Typed::Nothing
        } else if text.trim_start().starts_with('/') {
            Typed::Command
        } else {
            Typed::Text
        }
    }
}

/// 세션 하나의 관찰 상태. 시각은 모두 데몬 단조 ms다.
#[derive(Debug, Clone)]
pub(crate) struct SessionWatch {
    pub workload_id: WorkloadId,
    stripper: Stripper,
    /// 마지막 사용자 입력·자동 입력 뒤에 보인 글자(화면 끝 근사).
    screen: String,
    /// 엔진이 아직 훑지 않은 새 글자.
    fresh: Tail,
    /// 최근에 보인 글자(AI가 다음 지시를 쓸 때의 문맥 — 입력해도 비우지 않는다).
    context: Tail,
    /// Only the masked, condensed manual preview for this exact visible output.
    pub(super) preview: Option<Arc<super::context::OutputCache>>,
    /// Absolute byte position in the visible stream, independent of ring trimming.
    pub(super) context_end: u64,
    evidence: Arc<AtomicU64>,
    /// 다음 글자 앞에 붙일 공백·줄바꿈. 커서 이동만으로 AI 문맥을 밀어내지 않는다.
    pending_layout: String,
    /// 지난 훑기의 끝부분.
    carry: String,
    /// 화면을 바꾼 마지막 출력.
    pub last_output_ms: Option<u64>,
    /// 화면에 보인 글자가 나온 마지막 시각 — 크기 변경 뒤의 다시 그리기도 포함한다.
    /// `last_output_ms`는 가라앉기 중의 다시 그리기를 출력으로 세지 않으므로, 대신 입력한
    /// 글자의 에코를 기다리는 쪽(`inject`)이 그 때문에 눈먼 채 상한에 닿지 않게 따로 둔다.
    pub last_drawn_ms: Option<u64>,
    /// 지금 크기(세션의 첫 기록이 처음 크기다).
    size: Option<(u16, u16)>,
    /// 크기가 실제로 바뀐 마지막 시각.
    pub last_resize_ms: Option<u64>,
    /// 사람이 직접 친 마지막 입력(터미널 응답·포커스·마우스 보고 제외).
    pub last_user_input_ms: Option<u64>,
    /// 사람이 Enter로 제출한 마지막 시각.
    pub last_user_submit_ms: Option<u64>,
    /// 데몬이 대신 입력하기 시작한 마지막 시각(자동 입력 규칙·예약 명령·자동
    /// continue 공용) — 다른 규칙과 예약이 같은 터미널에 잇달아 치지 않게 한다.
    /// Enter까지 닿으면 그 시각으로 옮긴다(`on_submitted`).
    pub last_injected_ms: Option<u64>,
    /// 지금 그 줄에 쓰고 있는 시도(`inject::Writing`) — 글과 Enter가 늦게 닿아 쿨다운보다 오래 걸려도
    /// 끝날 때까지 다른 쓰기에 차례를 내주지 않는다.
    pub(super) writing: Option<u64>,
    /// 대신 입력한 것이 실제로 터미널에 닿은 마지막 시도의 시각 — 끝난 차례에
    /// 답했는가는 이것으로 본다(쓰지 못한 시도는 답이 아니다).
    pub last_delivered_ms: Option<u64>,
    /// 사람이 Esc·Ctrl-C로 멈추라고 한 마지막 시각.
    pub last_user_cancel_ms: Option<u64>,
    // 감시 잠금을 잡지 않는 쓰기 스레드도 같은 취소 경계를 본다.
    input_cancel: Arc<AtomicU64>,
    focus_left: Arc<AtomicU64>,
    user_input: Arc<AtomicU64>,
    /// 에이전트가 스스로 알린 활동 상태(Claude 레지스트리 `status`) — 엔진 틱이 채운다.
    pub agent_status: Option<String>,
    /// 에이전트 차례가 시작된 마지막 시각(작업 중으로 바뀜·`UserPromptSubmit` hook).
    pub turn_started_ms: Option<u64>,
    /// 에이전트 차례가 끝난 마지막 시각(작업 중 → 프롬프트 대기·`Stop` hook).
    pub turn_ended_ms: Option<u64>,
    /// 차례 신호(상태 보고나 hook)를 한 번이라도 받았다.
    pub turn_signal_seen: bool,
    /// 데몬이 대신 제출한(Enter까지 친) 마지막 시각과, 그때 에이전트가 프롬프트
    /// 대기(`idle`) 중이었는가 — 놓친 차례를 짐작하는 데 쓴다.
    injected_submit_ms: Option<u64>,
    injected_into_idle_agent: bool,
    /// 그 제출이 제출되면 차례가 열리는 글자다(Enter만·CLI 명령이 아니다).
    injected_submit_opens_turn: bool,
    /// 쓰기 시작할 때 에이전트가 프롬프트 대기였는가(닿았을 때 위로 옮긴다).
    submit_into_idle_pending: bool,
    /// 사람의 입력 해석 상태(괄호 붙여넣기 등 — 여러 번에 나뉘어 온다).
    keys: KeyState,
    /// 사람이 치다 만 줄이 남아 있을 수 있다(Enter·Ctrl-C·Ctrl-U 전).
    pub line_dirty: bool,
    /// 대신 입력한 글자가 Enter 없이 입력 줄에 남아 있다 — 쓴 뒤 Enter를 보내지 못했거나 보내지 않기로
    /// 했다. 규칙은 그 아래에 또 쓰지 않는다(사람의 줄과 달리 화면을 보지 않는 위임 규칙도 기다린다).
    pub typed_unsent: bool,
    /// CLI hook이 승인 요청을 알린 시각(사용자가 입력하면 지운다).
    pub approval_requested_ms: Option<u64>,
    /// 앱이 괄호 붙여넣기 모드를 켜 두었다.
    pub bracketed_paste: bool,
    /// 전체 화면 앱이 대체 화면을 쓰고 있다.
    alt_screen: bool,
    /// 대체 화면에 들어가기 전 셸 입력 줄의 상태(나오면 되돌린다).
    line_before_alt: Option<bool>,
    /// 이 터미널에서 AI CLI가 돈다(엔진 틱이 채운다 — 잠깐 못 본 틈에도 있는 것으로).
    agent_present: bool,
    /// 마지막으로 본 AI CLI 루트 프로세스와 그 시각.
    agent_pid: Option<u32>,
    kimi_quota: Option<KimiQuota>,
    agent_seen_ms: Option<u64>,
    /// 상태를 못 읽기 시작한 시각(틈이 `STATUS_GAP_MS`를 넘으면 사라진 것으로 본다).
    status_gap_since: Option<u64>,
    /// 화면 끝 판정 캐시 — 화면이 바뀐 뒤 처음 물을 때만 다시 계산한다.
    block_cache: Option<Option<&'static str>>,
}

/// 조건을 읽은 시점의 입력 세대. 같은 밀리초의 입력과 제출도 구별하고
/// 화면이 다시 같은 프롬프트로 돌아와도 이전 세대는 유효해지지 않는다.
#[derive(Debug, Clone)]
pub(super) struct UserInputEpoch {
    current: Arc<AtomicU64>,
    observed: u64,
}

impl UserInputEpoch {
    pub(super) fn changed_since(&self, armed_generation: Option<u64>) -> bool {
        // 수동 실행은 예약부터, 자동 실행은 조건을 읽은 시점부터 입력을 보호한다.
        self.current.load(Ordering::Acquire) > armed_generation.unwrap_or(self.observed)
    }
}

#[derive(Debug, Clone)]
pub(super) struct OutputEpoch {
    current: Arc<AtomicU64>,
    observed: u64,
}

impl OutputEpoch {
    pub(super) fn changed(&self) -> bool {
        self.current.load(Ordering::Acquire) != self.observed
    }
}

// Only ignore recognizable UI refreshes. Digits in errors, paths and
// answers are significant. Keep the real output clock for PTY guards.
pub(super) fn status_line(line: &str) -> bool {
    let line = line.trim();
    if line.is_empty()
        || line.chars().all(|c| {
            c.is_whitespace() || matches!(c, '\u{2800}'..='\u{28ff}' | '◐' | '◓' | '◑' | '◒' | '…')
        })
    {
        return true;
    }
    let body = line.trim_start_matches(|c: char| !c.is_alphanumeric());
    (body.starts_with("Thinking") || body.starts_with("Working") || body.starts_with("Generating"))
        && (body.ends_with("esc to interrupt)")
            || body.ends_with("esc to interrupt")
            || body.ends_with('…') && !body.contains(' '))
        || matches!(line, "? for shortcuts" | "esc to interrupt")
}

/// 엔진이 한 틱에 읽어 가는 세션 사실.
#[derive(Debug, Clone, Default)]
pub(crate) struct WatchFacts {
    pub last_output_ms: Option<u64>,
    pub last_user_input_ms: Option<u64>,
    pub last_user_submit_ms: Option<u64>,
    pub last_injected_ms: Option<u64>,
    /// 누군가 지금 그 줄에 쓰고 있다.
    pub writing: bool,
    pub last_delivered_ms: Option<u64>,
    pub last_user_cancel_ms: Option<u64>,
    pub input_cancel: Option<Arc<AtomicU64>>,
    pub(super) focus_left: Option<UserInputEpoch>,
    pub(super) user_input: Option<UserInputEpoch>,
    pub(super) output: Option<OutputEpoch>,
    pub turn_started_ms: Option<u64>,
    pub turn_ended_ms: Option<u64>,
    pub turn_signal_seen: bool,
    pub approval_requested: bool,
    /// 에이전트가 스스로 알린 상태 — 잠깐 못 읽은 틈에는 마지막으로 안 상태다.
    pub agent_status: Option<String>,
    /// 화면 끝이 승인 메뉴·비밀 입력처럼 보이면 그 이유.
    pub screen_block: Option<&'static str>,
    /// FULL ACCESS가 지금 화면의 승인 메뉴에 보낼 답(빈 문자열이면 Enter만).
    pub approval_answer: Option<&'static str>,
    /// 그 메뉴의 지문 — 답한 뒤에도 같으면 그 답은 효과가 없었다(`approval::AnsweredMenu`).
    pub approval_menu: Option<u64>,
    pub kimi_quota_blocked: bool,
    /// 입력 줄에 치다 만 글이 남아 있다(사람의 초안·Enter가 먹히지 않은 지난 보냄).
    pub line_dirty: bool,
    /// 그 가운데 대신 입력한 글자다 — 규칙의 다음 보냄은 이것 때문에 기다린다.
    pub typed_unsent: bool,
    /// 지난 틱 뒤에 보인 새 글자(앞에 `carry_len` 바이트의 지난 끝부분이 붙어 있다).
    pub scan_text: String,
    pub carry_len: usize,
}

impl SessionWatch {
    pub(crate) fn new(workload_id: WorkloadId) -> Self {
        SessionWatch {
            workload_id,
            stripper: Stripper::default(),
            screen: String::new(),
            fresh: Tail::default(),
            context: Tail::default(),
            preview: None,
            context_end: 0,
            evidence: Arc::new(AtomicU64::new(0)),
            pending_layout: String::new(),
            carry: String::new(),
            last_output_ms: None,
            last_drawn_ms: None,
            size: None,
            last_resize_ms: None,
            last_user_input_ms: None,
            last_user_submit_ms: None,
            last_injected_ms: None,
            writing: None,
            last_delivered_ms: None,
            last_user_cancel_ms: None,
            input_cancel: Arc::default(),
            focus_left: Arc::default(),
            user_input: Arc::default(),
            agent_status: None,
            turn_started_ms: None,
            turn_ended_ms: None,
            turn_signal_seen: false,
            injected_submit_ms: None,
            injected_into_idle_agent: false,
            injected_submit_opens_turn: false,
            submit_into_idle_pending: false,
            keys: KeyState::default(),
            line_dirty: false,
            typed_unsent: false,
            approval_requested_ms: None,
            bracketed_paste: false,
            alt_screen: false,
            line_before_alt: None,
            agent_present: false,
            agent_pid: None,
            kimi_quota: None,
            agent_seen_ms: None,
            status_gap_since: None,
            block_cache: None,
        }
    }

    pub(super) fn on_focus_left(&self) {
        self.focus_left
            .store(super::next_generation(), Ordering::Release);
    }

    /// 살아 있는 출력 청크.
    pub(crate) fn on_output(&mut self, now_ms: u64, bytes: &[u8]) {
        let bytes = if bytes.len() > CHUNK_SCAN_MAX {
            // 앞부분은 어차피 상한 밖으로 밀려난다. 중간에서 시작하므로
            // 해석 상태도 새로 연다(잘린 시퀀스 몇 글자는 감수한다).
            self.stripper = Stripper::default();
            &bytes[bytes.len() - CHUNK_SCAN_MAX..]
        } else {
            bytes
        };
        let previous_len = self.screen.len();
        let feed = self.stripper.feed(bytes, &mut self.screen);
        if let Some(on) = feed.bracketed_paste {
            self.bracketed_paste = on;
        }
        if let Some(on) = feed.alt_screen.filter(|&on| on != self.alt_screen) {
            // 전체 화면 앱(less·vim·tmux·대체 화면을 쓰는 AI CLI)에 들어간다: 셸 입력 줄의
            // 상태는 맡아 두고 앱 안의 키는 앱의 입력 칸으로 센다(tmux 안의 셸도 줄이다).
            // 나오면 들어가기 전의 줄 그대로다.
            if on {
                self.line_before_alt = Some(self.line_dirty);
                self.line_dirty = false;
            } else if let Some(saved) = self.line_before_alt.take() {
                // 대신 입력한 글자가 아직 남아 있으면(읽히지 않은 채 터미널 버퍼에 있을 수 있다) 같이 둔다.
                self.line_dirty = saved || self.typed_unsent;
            }
            self.alt_screen = on;
        }
        let text = &self.screen[previous_len..];
        if text.is_empty() {
            return;
        }
        if let Some(quota) = &mut self.kimi_quota {
            quota.observe(text);
        }
        self.block_cache = None;
        if feed.visible {
            // 크기 변경 뒤의 다시 그리기도 "앱이 화면에 뭔가 그렸다"는 사실이다. 문구 매칭과
            // idle 판정은 아래에서 그대로 출력으로 세지 않지만, 에코 대기는 이것을 본다.
            self.last_drawn_ms = Some(now_ms);
        }
        let settling = self
            .last_resize_ms
            .is_some_and(|at| now_ms.saturating_sub(at) < RESIZE_SETTLE.as_millis() as u64);
        if !settling {
            self.fresh.push_str(text);
            self.fresh.trim_front(FRESH_MAX);
            if feed.visible {
                self.last_output_ms = Some(now_ms);
                if text.lines().any(|line| !status_line(line)) {
                    self.evidence.fetch_add(1, Ordering::Release);
                }
                self.context_end = self
                    .context_end
                    .saturating_add((self.pending_layout.len() + text.len()) as u64);
                self.preview = None;
                self.context.push_str(&self.pending_layout);
                self.pending_layout.clear();
                self.context.push_str(text);
                self.context.trim_front(CONTEXT_MAX);
            } else {
                self.pending_layout.push_str(text);
                trim_front(&mut self.pending_layout, CARRY_MAX);
            }
        }
        trim_front(&mut self.screen, SCREEN_TAIL_MAX);
    }

    /// 최근에 보인 글자(제어 시퀀스를 걷어 낸 근사 — 오래된 것이 앞).
    pub(crate) fn context(&self) -> &str {
        self.context.as_str()
    }

    /// 크기 기록. 세션의 첫 기록(처음 크기)과 같은 크기로의 기록은 앱의
    /// 다시 그리기를 부르지 않는다 — 실제로 바뀐 때만 가라앉기를 기다린다.
    pub(crate) fn on_resize(&mut self, now_ms: u64, cols: u16, rows: u16) {
        let previous = self.size.replace((cols, rows));
        if previous.is_some_and(|size| size != (cols, rows)) {
            self.last_resize_ms = Some(now_ms);
        }
    }

    /// `session.input`로 들어온 입력. 사람이 친 것만 센다.
    pub(crate) fn on_client_input(&mut self, now_ms: u64, data: &[u8]) {
        let scan = self.keys.scan(now_ms, data, !self.agent_present);
        if !scan.genuine {
            return;
        }
        // 에이전트가 사람의 답을 기다리던 중이면(확인 대기·승인 요청·승인 메뉴) 이 키는 그
        // 물음에 대한 답이다 — 입력 줄에 글자를 남긴 것이 아니다. Esc·Ctrl-C는 답이 아니라
        // 멈추라는 뜻이다.
        let answering = !scan.cancel
            && (self.agent_status.as_deref() == Some("waiting")
                || self.approval_requested_ms.is_some()
                || self.screen_block() == Some("approval-pending"));
        self.last_user_input_ms = Some(now_ms);
        if !answering {
            match scan.line {
                LineEffect::Dirty => self.line_dirty = true,
                // Enter·Ctrl-C·Ctrl-U: 사람이 그 줄을 보냈거나 지웠다 — 대신 입력한 글자도 그 줄에 있었다.
                LineEffect::Clean => {
                    self.line_dirty = false;
                    self.typed_unsent = false;
                }
                LineEffect::Unchanged => {}
            }
        }
        if scan.submitted {
            self.last_user_submit_ms = Some(now_ms);
        }
        if scan.cancel {
            self.input_cancel
                .store(super::next_generation(), Ordering::Release);
            self.last_user_cancel_ms = Some(now_ms);
        } else {
            // 예약과 같은 번호 체계로 기록한다. Enter로 줄이 비어도 앞선 예약은 무효다.
            self.user_input
                .store(super::next_generation(), Ordering::Release);
        }
        if scan.submitted || scan.cancel {
            if let Some(quota) = &mut self.kimi_quota {
                *quota = KimiQuota::default();
            }
        }
        // 제출·멈춤·메뉴의 단축키 답은 화면의 물음을 지난 일로 만든다. 고치기·움직이기
        // 키(Backspace·Ctrl-U·화살표 …)와 비밀번호 칸에 치는 글자는 물음을 닫지 않는다 —
        // 지우면 몇 초 뒤 자동 입력이 그 칸에 들어간다.
        if scan.submitted || scan.cancel || (answering && scan.typed) {
            self.screen.clear();
            self.block_cache = None;
            self.approval_requested_ms = None;
        }
    }

    /// 대신 입력하기 시작한다(예약 명령·자동 입력 규칙·자동 continue 공용): 그 앞의
    /// 화면은 지난 일이다 — 이 입력에 대한 반응만 다음 판정에 쓴다.
    pub(crate) fn on_injected(&mut self, now_ms: u64, submitted: bool) {
        self.last_injected_ms = Some(now_ms);
        self.screen.clear();
        self.block_cache = None;
        if submitted {
            self.submit_into_idle_pending =
                self.agent_status.as_deref().is_some_and(agent_at_prompt);
        }
    }

    /// 쿨다운을 세기 시작하는 시각 — 아직 쓰는 중이면 지금이다.
    pub(super) fn last_fired_ms(&self, now_ms: u64) -> Option<u64> {
        self.writing.map(|_| now_ms).or(self.last_injected_ms)
    }

    /// 위임 규칙(화면 상태를 보지 않는 규칙)의 차례를 잡는다. 규칙이 남긴 글자가 줄에 아직 있으면
    /// 잡지 않는다 — 그 아래에 또 쓰지 않게, 틱이 "치다 만 입력"으로 보류한다.
    pub(crate) fn claim_delegated(
        &mut self,
        now_ms: u64,
        submitted: bool,
    ) -> Result<(), &'static str> {
        if self.typed_unsent {
            return Err("unsent-input");
        }
        if self.writing.is_some() {
            return Err("cooldown");
        }
        self.on_injected(now_ms, submitted);
        Ok(())
    }

    /// 대신 입력한 것이 터미널에 닿았다(`attempt_ms`는 그 시도를 시작한 시각).
    /// Enter 없이 글자만 남겼으면 입력 줄에 보내지 않은 글자가 있다.
    pub(crate) fn on_delivered(&mut self, attempt_ms: u64, submitted: bool, typed: Typed) {
        self.last_delivered_ms = Some(
            self.last_delivered_ms
                .map_or(attempt_ms, |at| at.max(attempt_ms)),
        );
        if submitted {
            self.line_dirty = false;
            self.typed_unsent = false;
            self.injected_submit_ms = Some(attempt_ms);
            self.injected_into_idle_agent = self.submit_into_idle_pending;
            self.injected_submit_opens_turn = typed == Typed::Text;
        } else if typed != Typed::Nothing {
            self.line_dirty = true;
            // Enter 없이 글자만 남겼다(규칙이 "입력 후 Enter 누르기"를 끈 경우) — 다음 보냄은 사람이
            // 그 줄을 처리할 때까지 기다린다.
            self.typed_unsent = true;
        }
    }

    /// `attempt_ms`에 시작한 입력을 `done_ms`에 Enter까지 다 썼다. 글은 몇 초 늦게 닿을 수 있어, 다음
    /// 대신 입력까지의 쿨다운과 차례가 열리기를 기다리는 시간은 시도가 아니라 여기서부터 센다.
    pub(crate) fn on_submitted(&mut self, attempt_ms: u64, done_ms: u64) {
        self.injected_submit_ms = Some(done_ms);
        // 그새 다른 쓰기가 차례를 잡았으면 그 표시를 지우지 않는다.
        if self.last_injected_ms == Some(attempt_ms) {
            self.last_injected_ms = Some(done_ms);
        }
    }

    /// 대신 친 글자는 들어갔는데 Enter를 치지 못했다 — 보내지 않은 글자가 입력 줄에 남았다.
    pub(crate) fn on_left_unsent(&mut self) {
        self.line_dirty = true;
        self.typed_unsent = true;
    }

    pub(crate) fn on_unsent_undone(&mut self, now_ms: u64) {
        self.line_dirty = false;
        self.typed_unsent = false;
        self.last_injected_ms = Some(now_ms);
    }

    pub(crate) fn on_approval_request(&mut self, now_ms: u64) {
        self.approval_requested_ms = Some(now_ms);
    }

    /// 엔진 틱이 본 AI CLI(루트 프로세스와 스스로 알린 상태).
    pub(crate) fn on_agent(
        &mut self,
        now_ms: u64,
        agent: Option<(u32, &str)>,
        status: Option<&str>,
    ) {
        let pid = agent.map(|(pid, _)| pid);
        if let Some((pid, name)) = agent {
            if name != "kimi" {
                self.kimi_quota = None;
            } else if self.agent_pid != Some(pid) || self.kimi_quota.is_none() {
                let mut quota = KimiQuota::default();
                if self.agent_pid.is_none() {
                    // The first process poll can arrive after the CLI printed the error.
                    quota.observe(&self.screen);
                }
                self.kimi_quota = Some(quota);
            }
        }
        if let (Some(new), Some(old)) = (pid, self.agent_pid) {
            if new != old {
                // 다른 프로세스다(나갔다가 새로 띄웠다) — 지난 프로세스의 상태·물음은 지난 일이다.
                self.status_gap_since = None;
                self.apply_agent_status(now_ms, None);
            }
        }
        if pid.is_some() {
            self.agent_pid = pid;
            self.agent_seen_ms = Some(now_ms);
        }
        self.agent_present = self
            .agent_seen_ms
            .is_some_and(|at| now_ms.saturating_sub(at) < STATUS_GAP_MS);
        if !self.agent_present {
            self.kimi_quota = None;
        }
        self.on_agent_status(now_ms, status);
    }

    /// 엔진 틱이 본 에이전트 상태. 잠깐 못 읽은 틈(`STATUS_GAP_MS` 미만)은 바뀐 것이
    /// 아니다 — 마지막으로 안 상태를 둔다.
    pub(crate) fn on_agent_status(&mut self, now_ms: u64, status: Option<&str>) {
        if status.is_none() && self.agent_status.is_some() {
            let since = *self.status_gap_since.get_or_insert(now_ms);
            if now_ms.saturating_sub(since) < STATUS_GAP_MS {
                return;
            }
        }
        self.status_gap_since = None;
        // 늦게 온 승인 요청이 영영 보류시키지 않게(Claude는 Stop hook을 쓰지 않는다). 상태를
        // 알리지 않는 CLI는 짐작하지 않는다 — 입력·차례 끝 hook이 지운다.
        if let (Some(at), Some(known)) = (self.approval_requested_ms, status) {
            if known != "waiting" && now_ms.saturating_sub(at) >= APPROVAL_STALE_MS {
                self.approval_requested_ms = None;
            }
        }
        self.apply_agent_status(now_ms, status);
    }

    /// 상태 바뀜을 반영한다. 작업 중(`busy`·`waiting`)이던 에이전트가 프롬프트
    /// 대기(`idle`·`shell`)로 돌아오면 차례가 끝난 것이다.
    fn apply_agent_status(&mut self, now_ms: u64, status: Option<&str>) {
        let working = status.is_some_and(agent_working);
        let was_working = self.agent_status.as_deref().is_some_and(agent_working);
        let at_prompt = status.is_some_and(agent_at_prompt);
        if working && !was_working {
            self.turn_started_ms = Some(now_ms);
        }
        if was_working && at_prompt {
            self.turn_ended_ms = Some(now_ms);
            // 차례가 끝났으면 그 안의 승인 요청은 지난 일이다.
            self.approval_requested_ms = None;
        }
        if status.is_some() {
            self.turn_signal_seen = true;
        }
        // 프롬프트 대기 중인 에이전트에 대신 제출했는데 차례가 열리는 것을 못 본 채
        // 대기에 머물면 그 차례는 곧바로 끝난 것이다 — 1초 폴링이 놓친 아주 짧은
        // 차례(사용량 한도·인증 오류 같은 즉시 실패)이거나 차례를 열지 않는 입력
        // (`/clear` 같은 명령)이다. 그대로 두면 "응답이 끝나면" 규칙이 오지 않을 차례
        // 끝을 영영 기다린다. 사람이 직접 제출한 것은 짐작하지 않는다(사람이 다루는 중이다).
        if at_prompt && self.injected_into_idle_agent {
            if let Some(submit) = self.injected_submit_ms {
                let seen = [
                    self.turn_started_ms,
                    self.turn_ended_ms,
                    self.last_user_submit_ms,
                ]
                .into_iter()
                .flatten()
                .any(|at| at >= submit);
                if !seen && now_ms.saturating_sub(submit) >= MISSED_TURN_MS {
                    self.turn_ended_ms = Some(now_ms);
                    // 프롬프트는 제출되면 차례를 연다 — 그것을 못 봤으니 제출되지 않았을
                    // 수 있다(앱이 Enter를 붙여넣은 줄바꿈으로 삼켜 대신 친 글자가 아직
                    // 입력 칸에 남았다). 그 아래에 또 쌓지 않게, 사람이 그 줄을 다룰
                    // 때까지(Enter·Ctrl-C·Ctrl-U …) 대신 입력하지 않는다("치다 만 입력").
                    // `/clear` 같은 CLI 명령은 차례를 열지 않으니 짐작하지 않는다.
                    if self.injected_submit_opens_turn {
                        self.line_dirty = true;
                    }
                }
            }
        }
        // 확인 대기에서 벗어났으면 그 물음(승인 메뉴·hook 승인 요청)은 답을 받았다 —
        // 단축키로 답해 메뉴 글자가 화면 끝에 남아 있어도 지난 일이다.
        if self.agent_status.as_deref() == Some("waiting") && status != Some("waiting") {
            self.screen.clear();
            self.block_cache = None;
            self.approval_requested_ms = None;
        }
        if self.agent_status.as_deref() != status {
            self.agent_status = status.map(str::to_string);
        }
    }

    /// CLI hook이 응답이 끝났다고 알렸다(`Stop`).
    pub(crate) fn on_agent_stop(&mut self, now_ms: u64) {
        self.turn_ended_ms = Some(now_ms);
        self.turn_signal_seen = true;
        // 차례가 끝났으면 그 안의 승인 요청은 지난 일이다.
        self.approval_requested_ms = None;
    }

    /// CLI hook이 프롬프트가 제출됐다고 알렸다(`UserPromptSubmit`).
    pub(crate) fn on_agent_prompt(&mut self, now_ms: u64) {
        self.turn_started_ms = Some(now_ms);
        self.turn_signal_seen = true;
    }

    /// 지금 화면 끝이 보내면 안 되는 상태인가.
    pub(crate) fn screen_block(&mut self) -> Option<&'static str> {
        if let Some(cached) = self.block_cache {
            return cached;
        }
        let block = guard::screen_block(&self.screen);
        self.block_cache = Some(block);
        block
    }

    pub(super) fn kimi_quota_blocked(&self) -> bool {
        self.kimi_quota.as_ref().is_some_and(|quota| quota.blocked)
    }

    /// 복구 확인 차례에는 지난 오류를 지우고, 그 뒤의 새 출력으로 한도를 다시 판정한다.
    pub(super) fn retry_kimi_quota(&mut self) {
        if self.kimi_quota.is_some() {
            self.kimi_quota = Some(KimiQuota::default());
        }
    }

    /// 엔진 틱: 사실을 읽고 새 글자를 넘긴다(넘긴 글자는 다시 주지 않는다).
    /// 화면 끝 판정은 규칙이 있을 때만 한다(`with_screen`).
    pub(crate) fn take_facts(&mut self, with_screen: bool) -> WatchFacts {
        let mut scan_text = std::mem::take(&mut self.carry);
        let carry_len = scan_text.len();
        scan_text.push_str(self.fresh.as_str());
        self.fresh.clear();
        // 다음 틱을 위한 끝부분.
        let mut carry = scan_text.clone();
        trim_front(&mut carry, CARRY_MAX);
        self.carry = carry;
        self.facts(with_screen, scan_text, carry_len)
    }

    // A one-off review must not consume fresh output intended for the next engine tick.
    pub(super) fn review_facts(&mut self) -> WatchFacts {
        self.facts(true, String::new(), 0)
    }

    fn facts(&mut self, with_screen: bool, scan_text: String, carry_len: usize) -> WatchFacts {
        WatchFacts {
            output: Some(OutputEpoch {
                current: Arc::clone(&self.evidence),
                observed: self.evidence.load(Ordering::Acquire),
            }),
            last_output_ms: self.last_output_ms,
            last_user_input_ms: self.last_user_input_ms,
            last_user_submit_ms: self.last_user_submit_ms,
            last_injected_ms: self.last_injected_ms,
            writing: self.writing.is_some(),
            last_delivered_ms: self.last_delivered_ms,
            last_user_cancel_ms: self.last_user_cancel_ms,
            input_cancel: Some(Arc::clone(&self.input_cancel)),
            focus_left: Some(UserInputEpoch {
                current: Arc::clone(&self.focus_left),
                observed: self.focus_left.load(Ordering::Acquire),
            }),
            user_input: Some(UserInputEpoch {
                current: Arc::clone(&self.user_input),
                observed: self.user_input.load(Ordering::Acquire),
            }),
            turn_started_ms: self.turn_started_ms,
            turn_ended_ms: self.turn_ended_ms,
            turn_signal_seen: self.turn_signal_seen,
            approval_requested: self.approval_requested_ms.is_some(),
            kimi_quota_blocked: self.kimi_quota_blocked(),
            line_dirty: self.line_dirty,
            typed_unsent: self.typed_unsent,
            agent_status: self.agent_status.clone(),
            screen_block: if with_screen {
                self.screen_block()
            } else {
                None
            },
            approval_answer: if with_screen {
                guard::approval_answer(&self.screen).or_else(|| {
                    (self.approval_requested_ms.is_some() && self.screen_block().is_none())
                        .then_some("")
                })
            } else {
                None
            },
            approval_menu: if with_screen {
                guard::approval_menu(&self.screen)
            } else {
                None
            },
            scan_text,
            carry_len,
        }
    }
}

/// 에이전트가 스스로 알린 상태 가운데 "차례가 도는 중"인 것(응답 생성·도구 실행·
/// 백그라운드 에이전트 대기·사용자 확인 대기).
pub(crate) fn agent_working(status: &str) -> bool {
    matches!(status, "busy" | "waiting")
}

/// 프롬프트 대기 — 차례가 끝나 다음 입력을 받는다. Claude Code는 차례를 끝냈어도
/// 백그라운드 셸(`run_in_background`로 띄운 개발 서버·감시 같은)이 돌고 있으면
/// `idle` 대신 `shell`을 알린다(2.1.337 바이너리: `status==="idle"&&셸 작업?"shell"`).
/// 그 셸은 끝나지 않을 수 있다 — 작업 중으로 보면 "응답이 끝나면"이 영영 오지 않는다.
pub(crate) fn agent_at_prompt(status: &str) -> bool {
    matches!(status, "idle" | "shell")
}

/// `facts.scan_text`에서 `phrase`가 새로(지난 끝부분 뒤에서 끝나게) 나타났는가.
pub(crate) fn fresh_hit(facts: &WatchFacts, phrase: &str) -> bool {
    let hay = facts.scan_text.as_bytes();
    let needle = phrase.as_bytes();
    let mut from = 0;
    while let Some(end) = term_contracts::automation::find_ignore_ascii_case(hay, needle, from) {
        if end > facts.carry_len {
            return true;
        }
        from = end + 1 - needle.len();
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strip(bytes: &[u8]) -> (String, Feed) {
        let mut out = String::new();
        let feed = Stripper::default().feed(bytes, &mut out);
        (out, feed)
    }

    fn watch() -> SessionWatch {
        SessionWatch::new(WorkloadId::generate())
    }

    #[test]
    fn output_epoch_ignores_spinners_but_sees_same_millisecond_errors() {
        let mut w = watch();
        w.on_output(1_000, b"ready\n");
        let epoch = w.take_facts(false).output.unwrap();
        w.on_output(1_000, "⠙ Working… (2s · esc to interrupt)\n".as_bytes());
        assert!(!epoch.changed());
        w.on_output(1_000, b"error: parser failed\n");
        assert!(epoch.changed());
        assert!(!w.take_facts(false).output.unwrap().changed());
    }

    #[test]
    fn agent_turns_end_on_busy_to_idle_and_on_stop_hooks() {
        let mut w = watch();
        // 처음 본 상태가 idle이면 끝난 차례가 아니다(언제 끝났는지 모른다).
        w.on_agent_status(1_000, Some("idle"));
        assert_eq!((w.turn_started_ms, w.turn_ended_ms), (None, None));
        assert!(w.turn_signal_seen);
        w.on_agent_status(2_000, Some("busy"));
        assert_eq!(w.turn_started_ms, Some(2_000));
        // 확인 대기도 차례 안이다 — 사람이 답하면 이어서 돈다.
        w.on_agent_status(3_000, Some("waiting"));
        w.on_agent_status(4_000, Some("busy"));
        assert_eq!(w.turn_started_ms, Some(2_000), "차례는 한 번 시작했다");
        assert_eq!(w.turn_ended_ms, None);
        w.on_agent_status(5_000, Some("idle"));
        assert_eq!(w.turn_ended_ms, Some(5_000));
        // 에이전트가 끝나 상태가 사라져도 끝난 차례로 세지 않는다.
        w.on_agent_status(6_000, Some("busy"));
        w.on_agent_status(7_000, None);
        assert_eq!(w.turn_ended_ms, Some(5_000));

        let mut hooked = watch();
        assert!(!hooked.turn_signal_seen);
        hooked.on_agent_prompt(10_000);
        hooked.on_agent_stop(12_000);
        assert_eq!(hooked.turn_started_ms, Some(10_000));
        assert_eq!(hooked.turn_ended_ms, Some(12_000));
        let facts = hooked.take_facts(false);
        assert!(facts.turn_signal_seen);
        assert_eq!(facts.turn_ended_ms, Some(12_000));
    }

    /// Claude가 차례를 끝냈는데 백그라운드 셸(개발 서버 등)이 남아 있으면 `idle` 대신
    /// `shell`을 알린다 — 그것도 프롬프트 대기다(셸은 끝나지 않을 수 있다).
    #[test]
    fn a_turn_ends_at_the_prompt_even_with_a_background_shell() {
        let mut w = watch();
        w.on_agent_status(1_000, Some("busy"));
        assert_eq!(w.turn_started_ms, Some(1_000));
        w.on_agent_status(2_000, Some("shell"));
        assert_eq!(w.turn_ended_ms, Some(2_000));
        // 셸이 끝나 idle로 바뀌는 것은 새 차례도, 또 끝난 차례도 아니다.
        w.on_agent_status(3_000, Some("idle"));
        assert_eq!(
            (w.turn_started_ms, w.turn_ended_ms),
            (Some(1_000), Some(2_000))
        );
        // 셸이 도는 채로 다음 차례가 열리고 끝난다.
        w.on_agent_status(4_000, Some("shell"));
        w.on_agent_status(5_000, Some("busy"));
        assert_eq!(w.turn_started_ms, Some(5_000));
        w.on_agent_status(6_000, Some("shell"));
        assert_eq!(w.turn_ended_ms, Some(6_000));
    }

    /// 대기 중인 에이전트에 대신 제출했는데 차례가 열리는 것을 못 봤다 — Enter가
    /// 줄바꿈으로 삼켜져 글자가 입력 칸에 남았을 수 있으니 그 아래에 또 치지 않는다.
    #[test]
    fn an_unconfirmed_injected_submit_holds_further_typing() {
        let unconfirmed = |typed: Typed| {
            let mut w = watch();
            w.on_agent_status(1_000, Some("idle"));
            w.on_injected(2_000, true);
            w.on_delivered(2_000, true, typed);
            assert!(!w.line_dirty);
            w.on_agent_status(2_000 + MISSED_TURN_MS - 1, Some("idle"));
            assert!(!w.line_dirty, "폴링이 볼 시간은 준다");
            w.on_agent_status(2_000 + MISSED_TURN_MS, Some("idle"));
            w
        };
        let mut w = unconfirmed(Typed::of("continue"));
        assert!(
            w.line_dirty,
            "제출을 확인하지 못한 글자 아래에 또 치지 않는다"
        );
        // 사람이 그 줄을 다루면(Enter) 풀린다.
        w.on_client_input(9_000, b"\r");
        assert!(!w.line_dirty);
        // Enter만 대신 쳤으면 남았을 글자가 없다.
        assert!(!unconfirmed(Typed::of("")).line_dirty);
        // `/clear` 같은 CLI 명령은 차례를 열지 않아도 제출된 것이다 — 다음 예약(새 프롬프트)을
        // 막지 않는다.
        assert!(!unconfirmed(Typed::of("/clear")).line_dirty);

        // 차례가 열리는 것을 봤으면 제출된 것이다.
        let mut seen = watch();
        seen.on_agent_status(1_000, Some("idle"));
        seen.on_injected(2_000, true);
        seen.on_delivered(2_000, true, Typed::Text);
        seen.on_agent_status(3_000, Some("busy"));
        seen.on_agent_status(9_000, Some("idle"));
        assert!(!seen.line_dirty);
    }

    #[test]
    fn a_successful_partial_undo_releases_only_the_completed_input_line() {
        let mut w = watch();
        w.on_left_unsent();
        assert_eq!(w.claim_delegated(2_000, true), Err("unsent-input"));
        w.on_unsent_undone(3_000);
        assert!(!w.line_dirty);
        assert!(!w.typed_unsent);
        assert_eq!(w.last_injected_ms, Some(3_000));
        assert_eq!(w.claim_delegated(4_000, true), Ok(()));
    }

    /// 글이 늦게 닿으면 시도와 Enter 사이가 몇 초씩 벌어진다.
    #[test]
    fn a_slow_delivery_counts_its_waits_from_the_enter() {
        let mut w = watch();
        w.on_agent_status(500, Some("idle"));
        w.on_injected(1_000, true);
        w.on_delivered(1_000, true, Typed::Text);
        w.on_submitted(1_000, 9_000);
        assert_eq!(w.last_injected_ms, Some(9_000), "쿨다운");
        w.on_agent_status(9_000 + MISSED_TURN_MS - 1, Some("idle"));
        assert!(!w.line_dirty && w.turn_ended_ms.is_none(), "놓친 차례");
        // 그새 다른 쓰기가 잡은 차례는 그대로 둔다.
        w.on_injected(20_000, true);
        w.on_submitted(9_000, 21_000);
        assert_eq!(w.last_injected_ms, Some(20_000));
    }

    #[test]
    fn an_injected_submit_whose_turn_was_never_seen_ends_right_away() {
        let mut w = watch();
        w.on_agent_status(1_000, Some("idle"));
        // 대기 중인 에이전트에 대신 제출했는데 폴링이 차례를 못 봤다(즉시 실패).
        w.on_injected(2_000, true);
        w.on_delivered(2_000, true, Typed::Text);
        w.on_agent_status(2_500, Some("idle"));
        w.on_agent_status(2_000 + MISSED_TURN_MS - 1, Some("idle"));
        assert_eq!(w.turn_ended_ms, None, "폴링이 볼 시간은 준다");
        w.on_agent_status(2_000 + MISSED_TURN_MS, Some("idle"));
        assert_eq!(w.turn_ended_ms, Some(2_000 + MISSED_TURN_MS));
        // 한 제출에 한 번만.
        w.on_agent_status(9_000, Some("idle"));
        assert_eq!(w.turn_ended_ms, Some(2_000 + MISSED_TURN_MS));

        // 차례가 열리는 것을 봤으면 짐작하지 않는다 — 끝도 상태가 알린다.
        w.on_injected(10_000, true);
        w.on_delivered(10_000, true, Typed::Text);
        w.on_agent_status(10_500, Some("busy"));
        w.on_agent_status(20_000, Some("idle"));
        assert_eq!(w.turn_ended_ms, Some(20_000));

        // 작업 중에 넣은 제출(줄 세운 메시지)은 지금 차례가 끝날 때 함께 끝난다.
        let mut busy = watch();
        busy.on_agent_status(1_000, Some("busy"));
        busy.on_injected(2_000, true);
        busy.on_delivered(2_000, true, Typed::Text);
        busy.on_agent_status(30_000, Some("busy"));
        assert_eq!(busy.turn_ended_ms, None);

        // 제출하지 않은 입력·사람이 이어서 제출한 것·상태를 모르는 CLI는 짐작하지 않는다.
        let mut typed = watch();
        typed.on_agent_status(1_000, Some("idle"));
        typed.on_injected(2_000, false);
        typed.on_delivered(2_000, false, Typed::Text);
        typed.on_agent_status(10_000, Some("idle"));
        assert_eq!(typed.turn_ended_ms, None);
        assert!(typed.line_dirty, "Enter 없이 친 글자는 줄에 남아 있다");
        // 쓰지 못한 제출은 차례를 열 수 없었다 — 짐작하지 않는다.
        let mut failed = watch();
        failed.on_agent_status(1_000, Some("idle"));
        failed.on_injected(2_000, true);
        failed.on_agent_status(10_000, Some("idle"));
        assert_eq!(failed.turn_ended_ms, None);
        assert_eq!(failed.last_delivered_ms, None);
        let mut human = watch();
        human.on_agent_status(1_000, Some("idle"));
        human.on_injected(2_000, true);
        human.on_delivered(2_000, true, Typed::Text);
        human.on_client_input(3_000, b"/cost\r");
        human.on_agent_status(10_000, Some("idle"));
        assert_eq!(human.turn_ended_ms, None);
        let mut unknown = watch();
        unknown.on_injected(2_000, true);
        unknown.on_delivered(2_000, true, Typed::Text);
        unknown.on_agent_status(10_000, None);
        assert_eq!(unknown.turn_ended_ms, None);
    }

    #[test]
    fn answering_the_agents_question_leaves_the_input_line_alone() {
        let mut w = watch();
        w.on_agent_status(1_000, Some("waiting"));
        w.on_client_input(2_000, b"y");
        assert_eq!(w.last_user_input_ms, Some(2_000), "유예는 그대로 준다");
        assert!(!w.line_dirty, "물음에 답한 키는 입력 줄에 남지 않는다");
        // hook 승인 요청에 답한 것도 마찬가지다.
        w.on_agent_status(3_000, Some("busy"));
        w.on_approval_request(3_500);
        w.on_client_input(4_000, b"1");
        assert!(!w.line_dirty);
        // 물음이 없을 때 친 것은 입력 줄에 남는다.
        w.on_agent_status(4_800, Some("idle"));
        w.on_client_input(5_000, b"go on");
        assert!(w.line_dirty);
    }

    #[test]
    fn only_a_typed_enter_counts_as_a_submit() {
        let mut w = watch();
        w.on_client_input(1_000, b"continue");
        assert_eq!(w.last_user_submit_ms, None);
        w.on_client_input(2_000, b"\x15");
        assert_eq!(w.last_user_submit_ms, None, "Ctrl-U는 제출이 아니다");
        w.on_client_input(3_000, b"go\r");
        assert_eq!(w.last_user_submit_ms, Some(3_000));
        // 터미널 응답(포커스 보고)은 입력도 제출도 아니다.
        w.on_client_input(4_000, b"\x1b[I");
        assert_eq!(w.last_user_input_ms, Some(3_000));
    }

    #[test]
    fn control_only_chunks_are_not_visible_output() {
        // Claude Code가 되풀이해 보내는 마우스 추적 재설정(36바이트) 모양.
        let (text, feed) = strip(b"\x1b(B\x0f\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h");
        assert!(!feed.visible, "{text:?}");
        assert!(text.trim().is_empty());
        let (_, feed) = strip(b"\x1b]0;\xe2\x9c\xb3 Claude\x07\x1b[?25l\x1b[?25h");
        assert!(!feed.visible, "OSC 제목·커서 표시는 출력이 아니다");
    }

    #[test]
    fn text_survives_sgr_and_cursor_moves_become_breaks() {
        let (text, feed) =
            strip(b"\x1b[1;32mDo you\x1b[0m want\x1b[5;1H\xe2\x9d\xaf 1. Yes\x1b[6;3H2. No");
        assert!(feed.visible);
        assert_eq!(text, "Do you want\n❯ 1. Yes\n2. No");
    }

    #[test]
    fn sequences_split_across_chunks_still_parse() {
        let mut stripper = Stripper::default();
        let mut out = String::new();
        stripper.feed(b"ab\x1b[3", &mut out);
        stripper.feed(b"1mcd\xea\xb0", &mut out);
        let feed = stripper.feed(b"\x80e", &mut out);
        assert_eq!(out, "abcd가e");
        assert!(feed.visible);
    }

    #[test]
    fn bracketed_paste_mode_is_tracked() {
        let (_, feed) = strip(b"\x1b[?1;2004h");
        assert_eq!(feed.bracketed_paste, Some(true));
        let (_, feed) = strip(b"\x1b[?2004l");
        assert_eq!(feed.bracketed_paste, Some(false));
        let (_, feed) = strip(b"\x1b[?20041h");
        assert_eq!(feed.bracketed_paste, None);
    }

    #[test]
    fn resize_redraw_does_not_count_as_output_or_fresh_text() {
        let wid = WorkloadId::generate();
        let mut watch = SessionWatch::new(wid);
        // 세션의 첫 기록은 처음 크기다 — 바로 뒤의 출력(프롬프트)은 출력이다.
        watch.on_resize(900, 80, 24);
        watch.on_output(1_000, b"hello");
        assert_eq!(watch.last_output_ms, Some(1_000));
        // 같은 크기로의 기록도 다시 그리기를 부르지 않는다.
        watch.on_resize(2_000, 80, 24);
        assert_eq!(watch.last_resize_ms, None);
        watch.on_resize(5_000, 120, 40);
        watch.on_output(5_200, b"\x1b[2J\x1b[Hhello again");
        assert_eq!(
            watch.last_output_ms,
            Some(1_000),
            "다시 그리기는 출력이 아니다"
        );
        assert_eq!(
            watch.last_drawn_ms,
            Some(5_200),
            "그래도 화면에 그린 것은 아니다 — 에코 대기는 이것을 본다"
        );
        let facts = watch.take_facts(true);
        assert!(facts.scan_text.contains("hello"));
        assert!(!facts.scan_text.contains("again"));
        // 화면 끝 근사에는 다시 그린 화면이 들어 있다.
        assert!(watch.screen.contains("again"));
        watch.on_output(7_000, b"later");
        assert_eq!(watch.last_output_ms, Some(7_000));
        assert_eq!(watch.last_drawn_ms, Some(7_000));
    }

    #[test]
    fn private_cursor_report_preserves_ai_input_epoch_but_editing_invalidates_it() {
        let mut watch = SessionWatch::new(WorkloadId::generate());
        let input = watch.take_facts(false).user_input.unwrap();
        watch.on_client_input(10, b"\x1b[?24;80R");
        assert!(!input.changed_since(None));
        assert_eq!(watch.last_user_input_ms, None);

        watch.on_client_input(20, b"\x1b[?1;2Rdraft");
        assert!(input.changed_since(None));
        assert_eq!(watch.last_user_input_ms, Some(20));
        assert!(watch.line_dirty);
    }

    #[test]
    fn ambiguous_alt_keys_count_as_user_input_but_terminal_reports_do_not() {
        let mut watch = SessionWatch::new(WorkloadId::generate());
        watch.on_client_input(10, b"\x1b]11;rgb:aaaa/bbbb/cccc\x07");
        watch.on_client_input(11, b"\x1bP>|xterm\x1b\\");
        assert_eq!(watch.last_user_input_ms, None);

        for (index, key) in b"]P_^".iter().enumerate() {
            let at = 20 + index as u64;
            watch.on_client_input(at, &[0x1b, *key]);
            assert_eq!(watch.last_user_input_ms, Some(at));
            assert_eq!(watch.last_user_cancel_ms, None);
            assert!(!watch.line_dirty);
        }
    }

    #[test]
    fn user_input_clears_the_screen_and_tracks_line_state() {
        let mut watch = SessionWatch::new(WorkloadId::generate());
        watch.on_output(
            1,
            b"Do you want to proceed?\r\n\xe2\x9d\xaf 1. Yes\r\n  2. No",
        );
        assert_eq!(watch.screen_block(), Some("approval-pending"));
        // 포커스 보고·커서 위치 응답은 사람의 입력이 아니다.
        watch.on_client_input(2, b"\x1b[I\x1b[12;40R");
        assert_eq!(watch.last_user_input_ms, None);
        assert_eq!(watch.screen_block(), Some("approval-pending"));
        watch.on_client_input(3, b"1");
        assert_eq!(watch.last_user_input_ms, Some(3));
        assert_eq!(watch.screen_block(), None, "사람이 답한 뒤의 화면만 본다");
        // 메뉴의 단축키 답은 입력 줄에 글자를 남기지 않는다(남기면 영영 "치다 만 입력").
        assert!(!watch.line_dirty);
        watch.on_client_input(4, b"ls");
        assert!(watch.line_dirty);
        watch.on_client_input(5, b"\r");
        assert!(!watch.line_dirty);
    }

    #[test]
    fn editing_keys_do_not_close_a_password_prompt_or_a_question() {
        // 비밀번호를 다시 치려고 Ctrl-U를 눌러도 비밀번호 칸은 그대로다.
        let mut sudo = SessionWatch::new(WorkloadId::generate());
        sudo.on_output(1, b"[sudo] password for me: ");
        assert_eq!(sudo.screen_block(), Some("secret-prompt"));
        sudo.on_client_input(2, b"hunter");
        sudo.on_client_input(3, b"\x15");
        assert!(!sudo.line_dirty);
        assert_eq!(
            sudo.screen_block(),
            Some("secret-prompt"),
            "지우기는 물음을 닫지 않는다"
        );
        sudo.on_client_input(4, b"hunter2\r");
        assert_eq!(sudo.screen_block(), None, "제출하면 지난 일이다");

        // y/n 물음에서 화살표·Backspace를 눌러도 물음은 열려 있다.
        let mut ask = SessionWatch::new(WorkloadId::generate());
        ask.on_output(1, b"Overwrite config? [y/N] ");
        assert_eq!(ask.screen_block(), Some("approval-pending"));
        ask.on_client_input(2, b"\x1b[A");
        ask.on_client_input(3, b"\x7f");
        assert_eq!(ask.screen_block(), Some("approval-pending"));
        // Esc·Ctrl-C는 멈추라는 뜻이다 — 물음도 닫힌 것으로 본다.
        ask.on_client_input(4, b"\x03");
        assert_eq!(ask.screen_block(), None);
        assert_eq!(ask.last_user_cancel_ms, Some(4));
    }

    #[test]
    fn keys_inside_a_full_screen_app_count_there_and_leave_the_shell_line_alone() {
        let mut w = SessionWatch::new(WorkloadId::generate());
        w.on_client_input(1_000, b"git log\r");
        assert!(!w.line_dirty);
        // less가 대체 화면에 들어갔다 — 안에서 친 키는 그 앱의 입력이다(치는 중이면 보류).
        w.on_output(1_100, b"\x1b[?1049h\x1b[Hcommit 1234");
        w.on_client_input(2_000, b"/fix");
        assert!(w.line_dirty);
        w.on_client_input(2_500, b"q");
        w.on_output(2_600, b"\x1b[?1049l");
        assert!(!w.line_dirty, "나오면 들어가기 전의 줄 그대로다");
        assert_eq!(w.last_user_input_ms, Some(2_500), "사람이 다룬 것이다");
        // 치다 만 줄이 있었으면 나와서도 그대로다.
        w.on_client_input(3_000, b"rm -rf bui");
        w.on_output(3_100, b"\x1b[?1049h");
        w.on_client_input(3_500, b"q");
        w.on_output(3_600, b"\x1b[?1049l");
        assert!(w.line_dirty);

        // tmux·screen은 대체 화면에 계속 머문다 — 그 안의 셸 줄도 줄이다.
        let mut tmux = SessionWatch::new(WorkloadId::generate());
        tmux.on_output(1_000, b"\x1b[?1049h\x1b[H~/proj $ ");
        tmux.on_client_input(2_000, b"rm -rf buil");
        assert!(tmux.line_dirty, "tmux 안의 치다 만 명령");
        tmux.on_client_input(2_500, b"d\r");
        assert!(!tmux.line_dirty);
    }

    #[test]
    fn shift_enter_in_an_ai_cli_keeps_the_draft_unsent() {
        // 이 앱은 Shift+Enter를 LF로 보낸다 — AI CLI는 초안에 줄을 더할 뿐이다.
        let mut w = watch();
        w.on_agent(1_000, Some((7, "claude")), Some("idle"));
        w.on_client_input(2_000, b"first paragraph");
        w.on_client_input(2_500, b"\n");
        assert!(w.line_dirty, "아무것도 보내지 않았다");
        assert_eq!(w.last_user_submit_ms, None);
        w.on_client_input(3_000, b"\r");
        assert!(!w.line_dirty);
        assert_eq!(w.last_user_submit_ms, Some(3_000));
        // 셸의 Ctrl-J는 Enter다.
        let mut shell = watch();
        shell.on_client_input(1_000, b"ls\n");
        assert!(!shell.line_dirty);
        assert_eq!(shell.last_user_submit_ms, Some(1_000));
    }

    #[test]
    fn a_hooked_approval_has_a_full_access_answer_when_screen_parsing_misses_it() {
        let mut w = watch();
        w.on_output(1_000, b"A provider-specific approval dialog");
        w.on_approval_request(2_000);
        let facts = w.take_facts(true);
        assert!(facts.approval_requested);
        assert_eq!(facts.screen_block, None);
        assert_eq!(facts.approval_answer, Some(""));
        assert_eq!(w.take_facts(false).approval_answer, None);
    }

    #[test]
    fn a_late_approval_request_does_not_hold_forever() {
        // 사람이 이미 답한 뒤에 hook이 늦게 알린 승인 요청.
        let mut w = watch();
        w.on_agent(1_000, Some((7, "claude")), Some("busy"));
        w.on_approval_request(2_000);
        w.on_agent(3_000, Some((7, "claude")), Some("busy"));
        assert!(
            w.approval_requested_ms.is_some(),
            "곧바로 버리지는 않는다(상태 폴링이 늦을 수 있다)"
        );
        w.on_agent(2_000 + APPROVAL_STALE_MS, Some((7, "claude")), Some("busy"));
        assert_eq!(w.approval_requested_ms, None);
        // 차례가 끝나면 그 안의 요청도 지난 일이다.
        w.on_approval_request(10_000);
        w.on_agent(11_000, Some((7, "claude")), Some("idle"));
        assert_eq!(w.approval_requested_ms, None);
        // 확인 대기 중이면 그대로 둔다.
        let mut ask = watch();
        ask.on_agent(1_000, Some((7, "claude")), Some("busy"));
        ask.on_approval_request(2_000);
        ask.on_agent(2_500, Some((7, "claude")), Some("waiting"));
        ask.on_agent(60_000, Some((7, "claude")), Some("waiting"));
        assert!(ask.approval_requested_ms.is_some());
        // 상태를 알리지 않는 CLI는 짐작하지 않는다.
        let mut quiet = watch();
        quiet.on_approval_request(2_000);
        quiet.on_agent(60_000, Some((9, "claude")), None);
        assert!(quiet.approval_requested_ms.is_some());
    }

    #[test]
    fn a_short_gap_in_the_agent_status_is_not_a_change() {
        // 승인 메뉴 앞에서 프로세스 검사가 한 번 놓쳤다 — 물음은 그대로다.
        let mut w = watch();
        w.on_agent(1_000, Some((7, "claude")), Some("busy"));
        w.on_output(
            1_100,
            b"Do you want to proceed?\r\n\xe2\x9d\xaf 1. Yes\r\n  2. No",
        );
        w.on_approval_request(1_200);
        w.on_agent(1_500, Some((7, "claude")), Some("waiting"));
        w.on_agent(2_000, None, None);
        let facts = w.take_facts(true);
        assert_eq!(facts.screen_block, Some("approval-pending"));
        assert!(facts.approval_requested);
        assert_eq!(facts.agent_status.as_deref(), Some("waiting"));
        assert!(w.agent_present, "잠깐 못 본 것이다");
        w.on_agent(2_500, Some((7, "claude")), Some("waiting"));
        // 틈이 길면 정말 사라진 것이다 — 물음도 지난 일이다.
        w.on_agent(3_000, None, None);
        w.on_agent(3_000 + STATUS_GAP_MS, None, None);
        let facts = w.take_facts(true);
        assert_eq!(facts.agent_status, None);
        assert_eq!(facts.screen_block, None);
        assert!(!facts.approval_requested);
        assert!(!w.agent_present);

        // 차례 끝에 걸친 틈: busy → (틈) → idle도 차례 끝이다.
        let mut turn = watch();
        turn.on_agent(1_000, Some((7, "claude")), Some("idle"));
        turn.on_agent(2_000, Some((7, "claude")), Some("busy"));
        turn.on_agent(30_000, Some((7, "claude")), None);
        turn.on_agent(30_500, Some((7, "claude")), Some("idle"));
        assert_eq!(turn.turn_ended_ms, Some(30_500));

        // 다른 프로세스로 바뀌었으면 지난 물음·차례는 이어지지 않는다.
        let mut restart = watch();
        restart.on_agent(1_000, Some((7, "claude")), Some("busy"));
        restart.on_output(
            1_100,
            b"Do you want to proceed?\r\n\xe2\x9d\xaf 1. Yes\r\n  2. No",
        );
        restart.on_agent(1_500, Some((7, "claude")), Some("waiting"));
        restart.on_agent(2_000, Some((8, "claude")), Some("idle"));
        assert_eq!(
            restart.turn_ended_ms, None,
            "새 프로세스의 대기는 지난 차례의 끝이 아니다"
        );
        assert_eq!(restart.screen_block(), None);
    }

    #[test]
    fn kimi_limit_without_hooks_survives_redraws_but_not_a_manual_retry_or_process_change() {
        let mut w = SessionWatch::new(WorkloadId::generate());
        w.on_agent(100, Some((7, "kimi")), None);
        w.on_output(
            110,
            b"Error: [provider.api_error] 429 Too many requests\r\n",
        );
        assert!(!w.kimi_quota_blocked());
        w.on_output(120, b"Error: [provider.api_");
        w.on_output(130, b"error] You've reached your\r\n monthly usage li");
        w.on_output(140, b"mit for this billing cycle.\r\n");
        w.on_output(150, &vec![b'x'; SCREEN_TAIL_MAX + 1]);
        w.on_agent(160, None, None);
        assert!(w.take_facts(true).kimi_quota_blocked);
        w.on_client_input(170, b"r");
        assert!(w.kimi_quota_blocked());
        w.on_client_input(180, b"\r");
        assert!(!w.kimi_quota_blocked());

        let error = b"\r\nError: [provider.api_error] You've reached your monthly usage limit.";
        w.on_output(190, error);
        assert!(w.kimi_quota_blocked());
        w.on_agent(200, Some((8, "kimi")), None);
        assert!(!w.kimi_quota_blocked());
        w.on_agent(210, Some((9, "codex")), None);
        w.on_output(220, error); // Handoff history echoed by a different CLI.
        assert!(!w.kimi_quota_blocked());
    }

    #[test]
    fn a_scheduled_kimi_quota_retry_ignores_the_old_error_but_watches_new_output() {
        let mut w = SessionWatch::new(WorkloadId::generate());
        w.on_agent(100, Some((7, "kimi")), None);
        let error = b"Error:\r\n[provider.api_error] You've reached your monthly usage limit.\r\n";
        w.on_output(110, error);
        assert!(w.kimi_quota_blocked());
        w.retry_kimi_quota();
        assert!(!w.kimi_quota_blocked());
        w.on_agent(120, Some((7, "kimi")), None);
        w.on_output(130, b"footer redraw\r\n");
        assert!(!w.kimi_quota_blocked());
        w.on_output(140, error);
        assert!(w.kimi_quota_blocked());
    }

    #[test]
    fn leaving_the_waiting_state_closes_the_question_on_screen() {
        let mut w = SessionWatch::new(WorkloadId::generate());
        w.on_agent_status(1_000, Some("busy"));
        w.on_output(
            1_100,
            b"Do you want to proceed?\r\n\xe2\x9d\xaf 1. Yes\r\n  2. No",
        );
        w.on_approval_request(1_200);
        w.on_agent_status(1_500, Some("waiting"));
        assert_eq!(w.screen_block(), Some("approval-pending"));
        // 사람이 다른 창에서 답했든 단축키로 답했든, 에이전트가 다시 일하면 물음은 끝났다.
        w.on_agent_status(3_000, Some("busy"));
        assert_eq!(w.screen_block(), None);
        assert_eq!(w.approval_requested_ms, None);
        // hook으로 차례 끝을 받아도 남은 승인 요청은 지난 일이다.
        w.on_approval_request(4_000);
        w.on_agent_stop(5_000);
        assert_eq!(w.approval_requested_ms, None);
    }

    #[test]
    fn take_facts_hands_out_new_text_once_with_a_carry_for_boundaries() {
        let mut watch = SessionWatch::new(WorkloadId::generate());
        watch.on_output(1, b"... ALL DO");
        let first = watch.take_facts(true);
        assert!(!fresh_hit(&first, "all done"));
        watch.on_output(2, b"NE ...");
        let second = watch.take_facts(true);
        assert!(fresh_hit(&second, "all done"), "경계에 걸친 문구도 찾는다");
        watch.on_output(3, b"x");
        let third = watch.take_facts(true);
        assert!(
            !fresh_hit(&third, "all done"),
            "이미 넘긴 문구는 다시 세지 않는다"
        );
    }

    #[test]
    fn separate_output_chunks_preserve_spaces_in_rule_phrases() {
        let mut w = watch();
        w.on_output(10, b"BUILD");
        w.take_facts(true);
        w.on_output(11, b"  ");
        let gap = w.take_facts(true);
        assert_eq!(gap.last_output_ms, Some(10));
        assert!(fresh_hit(&gap, "build  "));
        w.on_output(12, b"READY");
        let facts = w.take_facts(true);
        assert!(fresh_hit(&facts, "build  ready"));
        assert!(!fresh_hit(&facts, "buildready"));
        assert!(!fresh_hit(&w.take_facts(true), "build  ready"));
    }

    #[test]
    fn separate_output_chunks_preserve_lines_in_the_ai_context() {
        let mut w = watch();
        w.on_output(10, b"tests failed");
        w.on_output(11, b"\r");
        w.on_output(12, b"\n");
        w.on_output(13, b"retry scheduled");
        assert_eq!(w.context(), "tests failed\nretry scheduled");
        assert_eq!(w.context_end, w.context().len() as u64);
        assert!(!fresh_hit(&w.take_facts(true), "failedretry"));
    }

    #[test]
    fn whitespace_alone_does_not_displace_the_last_ai_context() {
        let mut w = watch();
        w.on_output(1, b"build failed");
        let padding = vec![b' '; CHUNK_SCAN_MAX];
        for _ in 0..=CONTEXT_MAX / CHUNK_SCAN_MAX {
            w.on_output(2, &padding);
        }
        assert_eq!(w.context(), "build failed");
        assert_eq!(w.context_end, "build failed".len() as u64);
        assert_eq!(w.last_output_ms, Some(1));
        w.on_output(3, b"retry scheduled");
        assert_eq!(
            w.context().split_whitespace().collect::<Vec<_>>(),
            ["build", "failed", "retry", "scheduled"]
        );
    }

    #[test]
    fn trim_front_keeps_char_boundaries() {
        let mut text = "가나다라".to_string(); // 12 bytes
        trim_front(&mut text, 7);
        assert_eq!(text, "다라");
    }

    /// 대신 입력한 글자가 Enter 없이 줄에 남으면 다음 대신 입력이 기다린다 — 사람이 그 줄을 보내거나
    /// 지울 때까지. 사람이 치다 만 글과는 구분된다(화면을 보지 않는 위임 규칙은 사람의 글 아래에 쓴다).
    #[test]
    fn text_left_by_an_injected_write_waits_until_the_person_handles_the_line() {
        let mut w = watch();
        assert!(!w.take_facts(false).typed_unsent);
        // 사람이 치다 만 글은 규칙이 남긴 것이 아니다.
        w.on_client_input(1_000, b"draf");
        assert!(w.line_dirty);
        assert!(!w.take_facts(false).typed_unsent);

        w.on_left_unsent();
        assert!(w.line_dirty && w.typed_unsent);
        assert!(w.take_facts(false).typed_unsent);
        // 사람이 글을 더 쳐도(아직 보내기 전) 남아 있고, 지우지 않는 키로는 풀리지 않는다.
        w.on_client_input(2_000, b"t");
        w.on_client_input(3_000, b"\x7f");
        w.on_client_input(4_000, b"\x1b[A");
        w.on_client_input(5_000, b"\x1b");
        assert!(w.typed_unsent);
        // Enter로 보내거나 Ctrl-U·Ctrl-C로 지우면 풀린다.
        w.on_client_input(6_000, b"\r");
        assert!(!w.typed_unsent && !w.line_dirty);
        w.on_left_unsent();
        w.on_client_input(7_000, b"\x15");
        assert!(!w.typed_unsent);
        w.on_left_unsent();
        w.on_client_input(8_000, b"\x03");
        assert!(!w.typed_unsent);
        // 대신 입력한 것이 Enter까지 닿으면 풀린다.
        w.on_left_unsent();
        w.on_delivered(9_000, true, Typed::Text);
        assert!(!w.typed_unsent && !w.line_dirty);
        // 위임 규칙은 그 동안 차례를 잡지 않고, 풀린 뒤에 잡는다.
        w.on_left_unsent();
        assert_eq!(w.claim_delegated(10_000, true), Err("unsent-input"));
        assert_eq!(
            w.last_injected_ms, None,
            "막힌 차례는 시작한 것으로 세지 않는다"
        );
        w.on_client_input(10_500, b"\r");
        assert_eq!(w.claim_delegated(11_000, true), Ok(()));
        assert_eq!(w.last_injected_ms, Some(11_000));
    }

    /// "입력 후 Enter 누르기"를 끈 규칙이 글자만 남겼다 — 사람이 그 줄을 처리하기 전에는 또 쓰지 않는다.
    #[test]
    fn text_typed_without_enter_is_the_rule_s_own_unsent_text() {
        let mut w = watch();
        w.on_injected(1_000, false);
        w.on_delivered(1_000, false, Typed::Text);
        assert!(w.typed_unsent);
        assert!(w.take_facts(false).typed_unsent);
        w.on_client_input(2_000, b"\r");
        assert!(!w.typed_unsent);
        // Enter만 대신 쳤으면 남는 글자가 없다.
        w.on_injected(3_000, true);
        w.on_delivered(3_000, true, Typed::Nothing);
        assert!(!w.typed_unsent);
    }

    /// 전체 화면 앱이 끝나도 규칙이 남긴 글자는 처리된 것이 아니다(읽히지 않은 채 버퍼에 있을 수 있다).
    #[test]
    fn leaving_the_alt_screen_keeps_the_text_the_rule_left_unsent() {
        let mut w = watch();
        w.on_left_unsent();
        w.on_output(1_000, b"\x1b[?1049h");
        w.on_output(2_000, b"\x1b[?1049l");
        assert!(w.typed_unsent && w.line_dirty);
        w.on_client_input(3_000, b"\x15");
        assert!(!w.typed_unsent && !w.line_dirty);
    }

    /// 글자마다 상태를 따지는 기준 구현 — 평문 구간을 한 번에 붙이는 `Stripper::feed`가
    /// 이것과 같은 글자·같은 `Feed`·같은 다음 상태를 남겨야 한다.
    fn feed_per_byte(stripper: &mut Stripper, bytes: &[u8], out: &mut String) -> Feed {
        let mut feed = Feed::default();
        for &b in bytes {
            match stripper.state {
                State::Ground => stripper.ground(b, out, &mut feed),
                State::Escape => stripper.escape(b, out),
                State::EscapeIntermediate => {
                    if !(0x20..=0x2f).contains(&b) {
                        stripper.state = State::Ground;
                    }
                }
                State::Csi => stripper.csi(b, out, &mut feed),
                State::Str => match b {
                    0x07 => stripper.state = State::Ground,
                    0x1b => stripper.state = State::StrEscape,
                    _ => {}
                },
                State::StrEscape => {
                    stripper.state = if b == b'\\' {
                        State::Ground
                    } else {
                        State::Str
                    };
                }
            }
        }
        feed
    }

    /// xorshift64 — 시험용 결정적 난수.
    fn rng(seed: u64) -> impl FnMut() -> u64 {
        let mut state = seed;
        move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        }
    }

    /// 평문 구간 일괄 처리가 글자마다 처리하던 때와 같은 결과를 내는지 — 보이는 글자,
    /// `Feed`, 그리고 청크 경계를 넘어 이어지는 해석 상태까지.
    #[test]
    fn bulk_plain_runs_match_the_per_byte_parser() {
        const ALPHABET: &[u8] =
            b"abcXYZ019 \n\r\t\x1b[];?hlGCH\x07\x7f\x00\x80\xc3\xa9\xe2\x9d\xaf\xf0\x9f\x98\x80";
        let mut next = rng(0x2545_f491_4f6c_dd1d);
        let mut bulk = Stripper::default();
        let mut per_byte = Stripper::default();
        let mut bulk_out = String::new();
        let mut per_byte_out = String::new();
        for round in 0..500 {
            let len = (next() % 96 + 1) as usize;
            let bytes: Vec<u8> = (0..len)
                .map(|_| ALPHABET[(next() % ALPHABET.len() as u64) as usize])
                .collect();
            let mut at = 0;
            while at < bytes.len() {
                let end = (at + (next() % 8 + 1) as usize).min(bytes.len());
                let chunk = &bytes[at..end];
                let bulk_feed = bulk.feed(chunk, &mut bulk_out);
                let per_byte_feed = feed_per_byte(&mut per_byte, chunk, &mut per_byte_out);
                assert_eq!(bulk_feed, per_byte_feed, "round {round} {at}..{end}");
                assert_eq!(bulk_out, per_byte_out, "round {round} {at}..{end}");
                assert_eq!(bulk.state, per_byte.state, "round {round} {at}..{end}");
                assert_eq!(bulk.params, per_byte.params, "round {round} {at}..{end}");
                assert_eq!(bulk.utf8, per_byte.utf8, "round {round} {at}..{end}");
                at = end;
            }
        }
    }

    #[test]
    fn a_plain_run_counts_as_visible_only_with_a_non_space() {
        let (out, feed) = strip(b"   ");
        assert_eq!(out, "   ");
        assert!(!feed.visible, "공백만으로는 화면이 바뀌지 않는다");
        let (out, feed) = strip(b"  x  ");
        assert_eq!(out, "  x  ");
        assert!(feed.visible);
    }

    /// `Tail`은 매번 `trim_front`를 하는 문자열과 같은 글자를 남기되, 버퍼는 상한의 두 배를
    /// 넘지 않는다(버린 앞부분이 남은 글자만큼 쌓였을 때만 당기므로).
    #[test]
    fn tail_keeps_the_same_text_as_trim_front() {
        const PIECES: [&str; 6] = ["가", "a", " ", "나", "b", "다"];
        let mut next = rng(0x9e37_79b9_7f4a_7c15);
        let mut tail = Tail::default();
        let mut plain = String::new();
        let mut widest = 0;
        for _ in 0..3_000 {
            let len = (next() % 40 + 1) as usize;
            let text: String = (0..len)
                .map(|_| PIECES[(next() % PIECES.len() as u64) as usize])
                .collect();
            tail.push_str(&text);
            plain.push_str(&text);
            tail.trim_front(64);
            trim_front(&mut plain, 64);
            assert_eq!(tail.as_str(), plain);
            assert!(
                tail.buf.len() <= 2 * 64,
                "버퍼가 상한의 두 배를 넘었다: {}",
                tail.buf.len()
            );
            widest = widest.max(tail.buf.len());
        }
        assert!(widest > 64, "지연 절단이 실제로 버퍼를 상한 위로 늘린다");
    }
}
