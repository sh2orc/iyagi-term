//! `session.input`으로 들어온 바이트가 사람이 친 것인가, 그리고 입력 줄에
//! 무엇을 남겼는가.
//!
//! 같은 경로로 터미널(xterm.js)이 스스로 보내는 응답도 들어온다: 포커스 보고
//! (`ESC[I`/`ESC[O`), 커서 위치·장치 속성·모드 응답, OSC·DCS 응답, 마우스
//! 보고. 이것들은 "사용자가 입력했다"가 아니다 — 세면 포커스를 옮길 때마다
//! 자동 입력이 멈추거나 무출력 시계가 다시 돈다.

/// 입력 줄에 남긴 효과(마지막 효과가 이긴다).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum LineEffect {
    #[default]
    Unchanged,
    /// 글자를 쳤다(아직 제출 전일 수 있다).
    Dirty,
    /// Enter·Ctrl-C·Ctrl-U — 줄이 비었거나 제출됐다.
    Clean,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct KeyScan {
    /// 사람이 친 바이트가 하나라도 있다.
    pub genuine: bool,
    pub line: LineEffect,
    /// Enter를 눌렀다(제출). 괄호 붙여넣기 안의 줄바꿈은 제출이 아니다.
    pub submitted: bool,
    /// 글자를 쳤다(붙여넣기 포함) — 메뉴 앞이면 단축키 답(`y`·`1`)이다.
    pub typed: bool,
    /// Esc·Ctrl-C — 멈추라는 뜻이다(답도 제출도 아니다).
    pub cancel: bool,
}

/// 괄호 붙여넣기의 시작·끝 표지.
const PASTE_START: &[u8] = b"\x1b[200~";
const PASTE_END: &[u8] = b"\x1b[201~";

/// 붙여넣기 조각은 잇달아 온다 — 이만큼 아무 입력도 없었으면 끝 표지를 잃은 것으로
/// 보고 붙여넣기에서 나온다(끝 조각이 오류로 버려져도 영영 갇히지 않게).
const PASTE_STALE_MS: u64 = 30_000;

/// 입력과 입력 사이에 이어지는 해석 상태(세션마다 하나).
#[derive(Debug, Clone, Default)]
pub(crate) struct KeyState {
    /// 괄호 붙여넣기 안에 있다 — 4 KiB를 넘는 붙여넣기는 여러 번의 `session.input`으로
    /// 나뉘어 온다.
    pub pasting: bool,
    /// 지난 입력 끝에서 잘린 붙여넣기 표지의 앞부분(조각은 4 KiB 경계에서 나뉘므로
    /// 표지가 두 입력에 걸칠 수 있다) — 다음 입력과 이어 본다.
    carry: Vec<u8>,
    last_at: Option<u64>,
}

impl KeyState {
    /// `data`를 훑는다. `lf_submits`: Ctrl-J·Shift+Enter(LF)가 제출인가 — 셸에서는
    /// Enter와 같지만 AI CLI에서는 초안에 줄을 더한다.
    pub(crate) fn scan(&mut self, now_ms: u64, data: &[u8], lf_submits: bool) -> KeyScan {
        if self
            .last_at
            .is_some_and(|at| now_ms.saturating_sub(at) >= PASTE_STALE_MS)
        {
            self.pasting = false;
            self.carry.clear();
        }
        self.last_at = Some(now_ms);
        let joined;
        let data = if self.carry.is_empty() {
            data
        } else {
            let mut buf = std::mem::take(&mut self.carry);
            buf.extend_from_slice(data);
            joined = buf;
            &joined[..]
        };
        scan(data, &mut self.pasting, &mut self.carry, lf_submits)
    }
}

/// 이번 입력 끝의 `rest`가 잘린 붙여넣기 표지인가. 붙여넣기 밖의 짧은 것(홀로 누른
/// Esc·Alt+[)은 사람이 누른 키다 — 미루지 않는다.
fn split_marker(rest: &[u8], pasting: bool) -> bool {
    let marker = if pasting { PASTE_END } else { PASTE_START };
    rest.len() < marker.len() && marker.starts_with(rest) && (pasting || rest.len() >= 3)
}

/// `data`를 훑는다. `pasting`은 괄호 붙여넣기 안에 있는가(호출을 넘어 이어진다).
/// 끝에서 잘린 붙여넣기 표지는 훑지 않고 `carry`에 남긴다.
fn scan(data: &[u8], pasting: &mut bool, carry: &mut Vec<u8>, lf_submits: bool) -> KeyScan {
    let mut out = KeyScan::default();
    let mut i = 0;
    while i < data.len() {
        let b = data[i];
        if b == 0x1b {
            let rest = &data[i..];
            if split_marker(rest, *pasting) {
                out.genuine = true;
                *carry = rest.to_vec();
                break;
            }
            if rest.starts_with(PASTE_START) {
                *pasting = true;
            } else if rest.starts_with(PASTE_END) {
                *pasting = false;
            }
            let (len, kind) = escape(rest);
            i += len.max(1);
            match kind {
                Esc::Response => {}
                Esc::Key => {
                    out.genuine = true;
                    // 홀로 누른 Esc(뒤에 시퀀스가 붙지 않은 것). 붙여 넣은 글 안의 ESC는
                    // 글이다 — 멈추라는 뜻이 아니다.
                    if len == 1 && !*pasting {
                        out.cancel = true;
                    }
                }
            }
            continue;
        }
        out.genuine = true;
        i += 1;
        if *pasting {
            // 붙여 넣은 것은 무엇이든 글자다 — 줄바꿈도 제출이 아니다.
            out.typed = true;
            out.line = LineEffect::Dirty;
            continue;
        }
        out.line = match b {
            b'\r' => {
                out.submitted = true;
                LineEffect::Clean
            }
            b'\n' if lf_submits => {
                out.submitted = true;
                LineEffect::Clean
            }
            // AI CLI의 Shift+Enter·Ctrl-J: 초안에 줄을 더했다 — 아무것도 보내지 않았다.
            b'\n' => LineEffect::Dirty,
            0x03 => {
                out.cancel = true;
                LineEffect::Clean
            }
            0x15 => LineEffect::Clean,
            // Tab(완성)·Ctrl-Y(되살리기)는 줄에 글자를 넣는다.
            0x09 | 0x19 => LineEffect::Dirty,
            // 그 밖의 제어 키(Backspace·DEL·Ctrl-D·Ctrl-L·Ctrl-O·Ctrl-R·Ctrl-W …)는
            // 글자를 넣지 않는다 — 몇 글자 남았는지 모르니 그대로 둔다.
            0x00..=0x1f | 0x7f => out.line,
            _ => {
                out.typed = true;
                LineEffect::Dirty
            }
        };
    }
    out
}

enum Esc {
    /// 터미널이 스스로 보낸 응답·보고.
    Response,
    /// 사람이 누른 키(화살표·기능 키·Alt 조합·Esc·붙여넣기 괄호).
    Key,
}

/// `data[0] == ESC`인 시퀀스 하나의 길이와 종류.
fn escape(data: &[u8]) -> (usize, Esc) {
    match data.get(1) {
        // 홀로 누른 Esc(또는 Esc Esc).
        None | Some(0x1b) => (1, Esc::Key),
        Some(b'[') => csi(data),
        // OSC·DCS 응답은 사람이 칠 수 없다: BEL 또는 ST까지.
        Some(b']') | Some(b'P') | Some(b'_') | Some(b'^') => {
            // 두 바이트만 있으면 Alt+]·Alt+Shift+P 같은 키와 구분할 수 없다.
            // 사용자 조작을 놓치지 않도록 이 모호한 입력은 키로 취급한다.
            if data.len() == 2 {
                return (2, Esc::Key);
            }
            let mut j = 2;
            while j < data.len() {
                if data[j] == 0x07 {
                    return (j + 1, Esc::Response);
                }
                if data[j] == 0x1b && data.get(j + 1) == Some(&b'\\') {
                    return (j + 2, Esc::Response);
                }
                j += 1;
            }
            (data.len(), Esc::Response)
        }
        // SS3: 응용 모드 화살표·F1–F4.
        Some(b'O') => (data.len().min(3), Esc::Key),
        // Alt+키.
        Some(_) => (2, Esc::Key),
    }
}

fn csi(data: &[u8]) -> (usize, Esc) {
    let mut j = 2;
    while j < data.len() && !(0x40..=0x7e).contains(&data[j]) {
        j += 1;
    }
    if j >= data.len() {
        // 잘린 시퀀스 — 사람이 친 것으로 본다(안전한 쪽: 자동 입력을 미룬다).
        return (data.len(), Esc::Key);
    }
    let body = &data[2..j];
    let final_byte = data[j];
    let private = body.first().copied();
    let response = match final_byte {
        // 포커스 보고(파라미터 없음).
        b'I' | b'O' => body.is_empty(),
        // xterm의 DEC 커서 위치 응답(CSI ? row;col R)은 생성 중 사용자 편집이 아니다.
        b'R' if private == Some(b'?') => {
            let mut coords = body[1..].split(|&b| b == b';');
            let number = |s: &[u8]| !s.is_empty() && s.iter().all(u8::is_ascii_digit);
            coords.next().is_some_and(number)
                && coords.next().is_some_and(number)
                && coords.next().is_none()
        }
        // 커서 위치 보고 `CSI row;col R`. (Shift+F3 `CSI 1;2R`과 겹치지만 드물다.)
        b'R' => !body.is_empty() && body.iter().all(|c| c.is_ascii_digit() || *c == b';'),
        // 장치 속성 응답 `CSI ? … c`·`CSI > … c`, 상태 보고 `CSI … n`.
        b'c' => matches!(private, Some(b'?') | Some(b'>') | Some(b'=')),
        b'n' => true,
        // 모드 보고 `CSI ? … $ y`.
        b'y' => body.ends_with(b"$"),
        // 창 크기·위치 보고 `CSI … t`.
        b't' => true,
        // kitty 키보드 플래그 응답 `CSI ? … u`.
        b'u' => private == Some(b'?'),
        // SGR 마우스 보고 `CSI < … M|m` — 사람의 동작이지만 입력 줄과 무관하다.
        b'M' | b'm' => private == Some(b'<'),
        _ => false,
    };
    (j + 1, if response { Esc::Response } else { Esc::Key })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scan(data: &[u8]) -> KeyScan {
        super::scan(data, &mut false, &mut Vec::new(), true)
    }

    #[test]
    fn terminal_responses_are_not_user_input() {
        for data in [
            &b"\x1b[I"[..],
            b"\x1b[O",
            b"\x1b[24;80R",
            b"\x1b[?62;22c",
            b"\x1b[>0;276;0c",
            b"\x1b[0n",
            b"\x1b[?2004;1$y",
            b"\x1b[8;40;120t",
            b"\x1b]11;rgb:1e1e/1e1e/1e1e\x07",
            b"\x1b]10;rgb:ffff/ffff/ffff\x1b\\",
            b"\x1bP>|xterm.js(6.0.0)\x1b\\",
            b"\x1b[<0;10;5M\x1b[<0;10;5m",
            b"\x1b[?1u",
        ] {
            let scan = scan(data);
            assert!(!scan.genuine, "{data:?}");
            assert_eq!(scan.line, LineEffect::Unchanged);
        }
    }

    #[test]
    fn only_complete_private_cursor_reports_are_ignored() {
        assert!(!scan(b"\x1b[?24;80R").genuine);
        for data in [
            b"\x1b[?;80R".as_slice(),
            b"\x1b[?24;R",
            b"\x1b[?1;2;3R",
            b"\x1b[?24;80",
        ] {
            assert!(scan(data).genuine, "{data:?}");
        }
    }

    #[test]
    fn keys_and_text_are_user_input_with_line_effects() {
        assert_eq!(
            scan(b"ls"),
            KeyScan {
                genuine: true,
                line: LineEffect::Dirty,
                typed: true,
                ..KeyScan::default()
            }
        );
        assert_eq!(scan(b"ls -la\r").line, LineEffect::Clean);
        assert!(scan(b"ls -la\r").submitted);
        // Ctrl-C·Ctrl-U는 줄을 비우지만 제출이 아니다.
        assert!(!scan(b"\x03").submitted);
        assert!(!scan(b"\x15").submitted);
        assert_eq!(scan(b"\x03").line, LineEffect::Clean);
        assert_eq!(scan(b"\x15").line, LineEffect::Clean);
        assert_eq!(scan(b"\x7f").line, LineEffect::Unchanged);
        let arrow = scan(b"\x1b[A");
        assert!(arrow.genuine);
        assert_eq!(arrow.line, LineEffect::Unchanged);
        assert!(scan(b"\x1bOP").genuine, "F1");
        assert!(scan(b"\x1b").genuine, "Esc");
        assert!(scan(b"\x1bb").genuine, "Alt+b");
        // 붙여넣기 뒤 Enter 없음 → 줄이 남는다.
        assert_eq!(scan(b"\x1b[200~echo hi\x1b[201~").line, LineEffect::Dirty);
        // 붙여 넣은 여러 줄은 제출이 아니고, 그 뒤의 Enter는 제출이다.
        let pasted = scan(b"\x1b[200~one\rtwo\n\x1b[201~");
        assert!(!pasted.submitted);
        assert_eq!(pasted.line, LineEffect::Dirty);
        let then_enter = scan(b"\x1b[200~one\rtwo\x1b[201~\r");
        assert!(then_enter.submitted);
        assert_eq!(then_enter.line, LineEffect::Clean);
        // 응답과 키가 섞이면 사람의 입력이다.
        let mixed = scan(b"\x1b[I\x1b[12;1Rq");
        assert!(mixed.genuine);
        assert_eq!(mixed.line, LineEffect::Dirty);
    }

    #[test]
    fn control_keys_that_type_nothing_leave_the_line_alone() {
        // Ctrl-L(화면 지우기)·Ctrl-O(Claude 기록 보기)·Ctrl-R·Ctrl-W·Ctrl-D·DEL.
        for key in [0x0c_u8, 0x0f, 0x12, 0x17, 0x04, 0x7f] {
            let scan = scan(&[key]);
            assert!(scan.genuine);
            assert_eq!(scan.line, LineEffect::Unchanged, "{key:#x}");
            assert!(!scan.typed);
        }
        assert_eq!(
            scan(b"\t").line,
            LineEffect::Dirty,
            "Tab 완성은 글자를 넣는다"
        );
        // Esc·Ctrl-C는 멈추라는 뜻이다. Alt 조합·화살표는 아니다.
        assert!(scan(b"\x1b").cancel);
        assert!(scan(b"\x1b\x1b").cancel);
        assert!(scan(b"\x03").cancel);
        assert!(!scan(b"\x1bb").cancel);
        assert!(!scan(b"\x1b[A").cancel);
        assert!(!scan(b"y").cancel);
        assert!(scan(b"y").typed);
    }

    #[test]
    fn a_paste_split_across_inputs_stays_a_paste() {
        // 4 KiB를 넘는 붙여넣기는 여러 번에 나뉘어 온다 — 가운데 조각의 줄바꿈도 글자다.
        let mut keys = KeyState::default();
        let first = keys.scan(0, b"\x1b[200~line one\r", true);
        assert!(keys.pasting);
        assert!(!first.submitted);
        let middle = keys.scan(1, b"line two\rline three\n\x1b", true);
        assert!(
            !middle.submitted,
            "붙여넣기 가운데의 줄바꿈은 제출이 아니다"
        );
        assert!(!middle.cancel, "붙여 넣은 글 안의 ESC는 멈춤이 아니다");
        assert_eq!(middle.line, LineEffect::Dirty);
        let last = keys.scan(2, b"[201~", true);
        assert!(!keys.pasting, "두 입력에 걸친 끝 표지도 붙여넣기를 끝낸다");
        assert!(!last.submitted);
        assert!(
            keys.scan(3, b"\r", true).submitted,
            "붙여넣기 뒤 Enter는 제출이다"
        );

        // 끝 표지가 6바이트 가운데서 잘려도 같다.
        keys.scan(10, b"\x1b[200~pasted text\x1b[20", true);
        assert!(keys.pasting);
        keys.scan(11, b"1~", true);
        assert!(!keys.pasting);
        assert!(keys.scan(12, b"\r", true).submitted);

        // 끝 조각을 잃었으면 한동안 입력이 없을 때 붙여넣기에서 나온다.
        keys.scan(20, b"\x1b[200~half a paste", true);
        assert!(keys.pasting);
        assert!(keys.scan(20 + PASTE_STALE_MS, b"\r", true).submitted);
        assert!(!keys.pasting);

        // 붙여넣기 밖에서 홀로 누른 Esc는 미루지 않는다.
        assert!(keys.scan(100_000, b"\x1b", true).cancel);
    }

    #[test]
    fn line_feed_submits_in_a_shell_but_adds_a_line_in_an_ai_cli() {
        // 이 앱은 Shift+Enter를 LF로 보낸다 — Claude Code·Codex는 초안에 줄을 더한다.
        let mut keys = KeyState::default();
        let cli = keys.scan(0, b"\n", false);
        assert!(!cli.submitted);
        assert_eq!(cli.line, LineEffect::Dirty);
        let shell = keys.scan(1, b"\n", true);
        assert!(shell.submitted, "셸의 Ctrl-J는 Enter다");
        assert_eq!(shell.line, LineEffect::Clean);
        assert!(
            keys.scan(2, b"\r", false).submitted,
            "Enter는 어디서나 제출이다"
        );
    }
}
