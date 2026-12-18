//! 저널 검색 스캔 헬퍼(W2 `session.search`의 본체) — 시험이 직접 굴릴 수
//! 있게 dispatch에서 분리했다. 세그먼트 파일 하나를 핸들 하나로 머리부터
//! 레코드 단위로(CRC·seq 연속성 검증) 읽고, 디스크 읽기 자체를 남은 바이트
//! 예산에서 자른다(`JournalReader::stream_bounded`).
//!
//! 비교와 발췌는 저장된 바이트가 아니라 화면에 보이는 글자로 한다(`ScreenText`).
//! 일치는 여전히 출력 레코드 하나에 하나까지다 — 자동 입력·예약 명령의 통합
//! 시험이 일치 수를 "그 글이 찍힌 레코드 수"로 센다.

use std::path::Path;

use term_contracts::session::search_limits as lim;
use term_contracts::session::{SessionSearchMatch, SessionSearchParams};
use term_contracts::U64String;
use term_pty::journal::{JournalReader, JournalRecordKind};

/// 파일을 하나 열 때마다 예산에 더하는 고정 비용(한 페이지). 읽은 바이트가
/// 0인 파일(빈 파일 등)도 예산을 움직이게 해, 호출자의 전체 예산이 방문하는
/// 파일 수까지 묶게 한다.
const FILE_OPEN_COST: u64 = 4096;

pub struct ScanOutcome {
    pub matches: Vec<(u64, String)>,
    pub truncated: bool,
    /// 예산에 센 바이트: 디스크에서 실제로 읽은 바이트(헤더·버퍼 채움 포함)에
    /// 연 파일마다 `FILE_OPEN_COST`를 더한 값.
    pub scanned_bytes: u64,
}

/// 저널 하나(세그먼트 런 전체)를 순차 스캔해 일치(seq, 발췌 줄)를 모은다.
/// 바이트 예산으로 유계다. 파라미터의 query는 이미 검증·트림된 값이어야 한다.
pub fn scan_journal(path: &Path, params: &SessionSearchParams, needle: &str) -> ScanOutcome {
    // 목록을 못 읽으면 예전처럼 빈 결과다.
    match term_pty::segments::list_closed_segments(path) {
        Ok(closed) => scan_run(path, &closed, params, needle),
        Err(_) => ScanOutcome {
            matches: Vec::new(),
            truncated: false,
            scanned_bytes: 0,
        },
    }
}

/// [`scan_journal`]과 같되 닫힌 세그먼트 목록을 호출자가 준다. 여러 세션을
/// 훑는 검색이 디렉터리를 세션마다 열거하지 않고 한 번만 열거하게 한다.
pub(crate) fn scan_run(
    path: &Path,
    closed: &[(u64, std::path::PathBuf)],
    params: &SessionSearchParams,
    needle: &str,
) -> ScanOutcome {
    let mut outcome = ScanOutcome {
        matches: Vec::new(),
        truncated: false,
        scanned_bytes: 0,
    };
    // 롤링 저널: 활성 파일부터 닫힌 세그먼트를 최근 것부터 거슬러 본다. 예산(8 MiB)이
    // 세션 보존량(기본 128 MiB)보다 작아, 오래된 쪽부터 읽으면 방금 스크롤백을 벗어난
    // 출력에 닿기 전에 예산이 끝났다. 결과는 끝에서 seq 순으로 되돌린다. 잘린
    // 앞부분은 디스크에 없으므로 검색 대상도 아니다.
    //
    // 세그먼트 목록은 read_dir 열거로만 얻는다. JournalSet::open은 매칭을
    // 시작하기도 전에 보존된 모든 세그먼트(세션 상한 128 MiB까지)를 CRC까지
    // 완전 검증하는데, 그 패스는 아래 바이트 예산에 잡히지 않는 비용이라
    // 예산이 무의미해졌다. 대신 세그먼트마다 핸들 하나로 머리부터 읽으며
    // 레코드 단위로 CRC를 검증하고, 읽기 자체를 남은 예산에서 자른다.
    if scan_file(path, params, needle, &mut outcome) {
        for (_, segment) in closed.iter().rev() {
            if !scan_file(segment, params, needle, &mut outcome) {
                break;
            }
        }
    }
    outcome.matches.sort_by_key(|(seq, _)| *seq);
    outcome
}

/// 파일(세그먼트) 하나를 남은 세션 예산 안에서 스캔한다. 다음 파일로 계속
/// 가도 되면 true, 상한(일치 수·바이트 예산)에 닿아 멈춰야 하면 false.
///
/// 예산은 파싱한 레코드 크기가 아니라 디스크에서 실제로 읽은 바이트로 센다.
/// 256레코드 배치마다 파일을 다시 열고 64 KiB 버퍼를 채우던 예전 방식은
/// 작은 레코드 저널에서 센 값의 약 10배를 실제로 읽었다. 이제 읽기(버퍼
/// 채움 포함)가 남은 예산에서 잘리므로 세션 상한을 넘겨 읽지 않는다.
fn scan_file(
    path: &Path,
    params: &SessionSearchParams,
    needle: &str,
    outcome: &mut ScanOutcome,
) -> bool {
    if outcome.scanned_bytes >= lim::PER_SESSION_SCAN_BYTES {
        outcome.truncated = true;
        return false;
    }
    let read_cap = lim::PER_SESSION_SCAN_BYTES - outcome.scanned_bytes;
    let Ok(mut stream) = JournalReader::stream_bounded(path, read_cap) else {
        return true; // 열 수 없는 파일(회전 중 잠깐 없음 등) — 넘어간다
    };
    let mut match_cap_hit = false;
    let mut screen = ScreenText::default();
    let mut tail = String::new();
    // 대소문자 변환 전에는 한 글자가 최대 4바이트다. 발췌에 필요한 문맥도 남긴다.
    let tail_limit = lim::LINE_CONTEXT.max(needle.chars().count() * 4);
    // 손상(헤더·CRC·seq 틈)을 만나면 이 파일은 거기까지 — 다음 세그먼트는 본다.
    for record in stream.by_ref().map_while(Result::ok) {
        if record.kind != JournalRecordKind::Output {
            continue;
        }
        let (text, original_boundary) = screen.record(&record.payload, &tail);
        let folded;
        let (haystack, boundary) = if params.case_sensitive {
            (text.as_str(), original_boundary)
        } else {
            folded = text.to_lowercase();
            let prefix = &text[..original_boundary];
            let offset = if prefix.is_ascii() {
                original_boundary
            } else {
                prefix.to_lowercase().len()
            };
            (folded.as_str(), offset)
        };
        // 이전 레코드 안에서 끝난 일치는 제외하고, 완성된 레코드에 한 번만 센다.
        let start =
            haystack.ceil_char_boundary(boundary.saturating_sub(needle.len().saturating_sub(1)));
        if let Some(offset) = haystack[start..].find(needle) {
            let at = start + offset;
            if outcome.matches.len() >= lim::MAX_MATCHES {
                match_cap_hit = true;
                break;
            }
            // 현재 레코드 안의 일치는 기존처럼 해당 레코드만 발췌한다.
            let (display, offset) = if at >= boundary {
                (&text[original_boundary..], at - boundary)
            } else {
                (text.as_str(), at)
            };
            let (start, len) = if params.case_sensitive || display.is_ascii() {
                (offset, needle.len())
            } else {
                original_span(display, offset, needle.len())
            };
            outcome
                .matches
                .push((record.seq, context_line(display, start, len)));
        }
        let suffix = &text[text.ceil_char_boundary(text.len().saturating_sub(tail_limit))..];
        tail.clear();
        tail.push_str(suffix.rsplit('\n').next().unwrap_or_default());
    }
    outcome.scanned_bytes += stream.bytes_read() + FILE_OPEN_COST;
    if match_cap_hit || stream.cap_reached() {
        outcome.truncated = true;
        return false;
    }
    true
}

/// 소문자로 펼쳐진 글자의 일부만 일치해도 발췌는 원문 글자 전체를 포함한다.
fn original_span(text: &str, at: usize, len: usize) -> (usize, usize) {
    let mut folded = 0;
    let mut start = 0;
    for (index, ch) in text.char_indices() {
        if folded <= at {
            start = index;
        }
        folded += ch.to_lowercase().map(char::len_utf8).sum::<usize>();
        if folded >= at + len {
            return (start, index + ch.len_utf8() - start);
        }
    }
    (start, text.len() - start)
}

/// 출력 바이트를 화면에 보이는 글자로 바꾼다(검색·발췌용). 이스케이프 시퀀스(색·모드·
/// 제목·링크 주소·그림 데이터)와 제어 문자는 버린다. 줄바꿈·CR·세로 이동은 줄을, 가로 이동은
/// 칸을 띄우고, 뒤로 가기(BS·CUB)는 남겨 둔 줄의 글자를 지운다 — 줄 편집기가 다시 쓴 줄과
/// 진행 표시가 화면처럼 남는다. 레코드 경계에서 잘린 시퀀스와 UTF-8 글자는 다음 레코드로 잇는다.
#[derive(Default)]
struct ScreenText {
    state: Escape,
    /// CSI 첫 매개변수(CUB 칸 수), 둘째 매개변수부터는 세지 않는다.
    count: u16,
    counted: bool,
    /// `?`·`>` 같은 사설 표지나 중간 바이트가 붙은 CSI — 커서 이동이 아니다.
    private: bool,
    /// 레코드 끝에서 잘린 UTF-8 글자의 앞 바이트.
    pending: Vec<u8>,
}

#[derive(Default, Clone, Copy)]
enum Escape {
    #[default]
    Ground,
    Esc,
    Intermediate,
    Csi,
    /// OSC·DCS·SOS·PM·APC 본문 — BEL이나 ST(ESC \\)까지 버린다.
    Text,
    TextEsc,
}

impl ScreenText {
    fn record(&mut self, payload: &[u8], tail: &str) -> (String, usize) {
        let mut out = Vec::with_capacity(tail.len() + self.pending.len() + payload.len());
        out.extend_from_slice(tail.as_bytes());
        out.append(&mut self.pending);
        let mut boundary = tail.len();
        for &byte in payload {
            self.byte(byte, &mut out);
            // BS·CUB가 이전 레코드의 글자를 지웠으면 새 글자의 시작점도 당긴다.
            boundary = boundary.min(out.len());
        }
        let complete = out.len() - incomplete_tail(&out);
        self.pending = out.split_off(complete);
        (String::from_utf8_lossy(&out).into_owned(), boundary)
    }

    fn byte(&mut self, byte: u8, out: &mut Vec<u8>) {
        // 시퀀스를 끊은 바이트는 바탕 상태에서 다시 읽는다(xterm처럼 ESC가 문자열을 끝낸다).
        loop {
            match (self.state, byte) {
                (Escape::Ground, 0x1b) => self.state = Escape::Esc,
                (Escape::Ground, b'\n' | b'\r' | 0x0b | 0x0c) => out.push(b'\n'),
                (Escape::Ground, b'\t') => out.push(b'\t'),
                (Escape::Ground, 0x08) => erase(out, 1),
                (Escape::Ground, 0x00..=0x1f | 0x7f) => {}
                (Escape::Ground, _) => out.push(byte),
                (Escape::Esc, b'[') => {
                    (self.count, self.counted, self.private) = (0, false, false);
                    self.state = Escape::Csi;
                }
                (Escape::Esc, b']' | b'P' | b'X' | b'^' | b'_') => self.state = Escape::Text,
                (Escape::Esc, 0x20..=0x2f) => self.state = Escape::Intermediate,
                (Escape::Esc, 0x30..=0x7e) => {
                    self.state = Escape::Ground;
                    if matches!(byte, b'D' | b'E' | b'M') {
                        out.push(b'\n'); // IND·NEL·RI
                    }
                }
                (Escape::Intermediate, 0x20..=0x2f) => {}
                (Escape::Intermediate, 0x30..=0x7e) => self.state = Escape::Ground,
                (Escape::Csi, b'0'..=b'9') => {
                    if !self.counted {
                        self.count = self
                            .count
                            .saturating_mul(10)
                            .saturating_add(u16::from(byte - b'0'));
                    }
                }
                (Escape::Csi, b';' | b':') => self.counted = true,
                (Escape::Csi, 0x3c..=0x3f | 0x20..=0x2f) => self.private = true,
                (Escape::Csi, 0x40..=0x7e) => {
                    self.state = Escape::Ground;
                    match byte {
                        b'A' | b'B' | b'E' | b'F' | b'H' | b'f' | b'd' | b'e' => out.push(b'\n'),
                        b'C' | b'G' | b'`' | b'a' | b'I' => out.push(b' '),
                        b'D' if !self.private => erase(out, usize::from(self.count.max(1))),
                        _ => {}
                    }
                }
                (Escape::Csi, 0x1b) => self.state = Escape::Esc,
                (Escape::Text, 0x07) => self.state = Escape::Ground,
                (Escape::Text, 0x1b) => self.state = Escape::TextEsc,
                (Escape::Text, _) => {}
                (Escape::TextEsc, b'\\') => self.state = Escape::Ground,
                (Escape::TextEsc, _) => {
                    self.state = Escape::Esc;
                    continue;
                }
                (Escape::Esc | Escape::Intermediate | Escape::Csi, _) => {
                    self.state = Escape::Ground;
                    continue;
                }
            }
            return;
        }
    }
}

/// 남겨 둔 글자를 뒤에서부터 지운다(줄 머리에서 멈춘다).
fn erase(out: &mut Vec<u8>, chars: usize) {
    for _ in 0..chars {
        if matches!(out.last(), None | Some(b'\n')) {
            return;
        }
        // UTF-8 이어지는 바이트를 걷어 내고 첫 바이트까지 지운다.
        while out.pop().is_some_and(|byte| byte & 0xc0 == 0x80) {}
    }
}

/// 끝에 걸린 미완성 UTF-8 글자의 바이트 수(없으면 0).
fn incomplete_tail(bytes: &[u8]) -> usize {
    for back in 1..=bytes.len().min(3) {
        let byte = bytes[bytes.len() - back];
        if byte & 0xc0 == 0x80 {
            continue;
        }
        let width = match byte {
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf7 => 4,
            _ => 1,
        };
        return if width > back { back } else { 0 };
    }
    0
}

/// 일치 위치를 포함하는 줄 발췌(상한 240자, char 경계 방어 포함).
pub(crate) fn context_line(text: &str, at: usize, needle_len: usize) -> String {
    let at = {
        let mut i = at.min(text.len());
        while i > 0 && !text.is_char_boundary(i) {
            i -= 1;
        }
        i
    };
    let needle_len = needle_len.min(text.len() - at);
    let start = text[..at].rfind('\n').map(|i| i + 1).unwrap_or(0);
    let end = {
        let stop = (at + needle_len).min(text.len());
        text[stop..]
            .find('\n')
            .map(|i| stop + i)
            .unwrap_or(text.len())
    };
    let line = &text[start..end];
    if line.len() <= lim::LINE_CONTEXT {
        line.to_string()
    } else {
        let center = at.saturating_sub(start);
        let from = center.saturating_sub(120);
        let mut end2 = (from + lim::LINE_CONTEXT).min(line.len());
        while !line.is_char_boundary(end2) {
            end2 -= 1;
        }
        let mut from2 = from;
        while !line.is_char_boundary(from2) {
            from2 += 1;
        }
        format!("…{}", &line[from2..end2])
    }
}

/// 검색 결과 조립(세션 id 부착 + 정렬). 시험/호출 양쪽에서 쓴다.
pub(crate) fn matches_for_session(
    session_id: &term_contracts::ids::SessionId,
    raw: Vec<(u64, String)>,
) -> Vec<SessionSearchMatch> {
    raw.into_iter()
        .map(|(seq, line)| SessionSearchMatch {
            session_id: session_id.clone(),
            seq: U64String::new(seq).unwrap_or_else(|_| U64String::new(0).expect("0 fits")),
            line,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use term_pty::journal::{GlobalJournalBudget, JournalOptions, JournalWriter};

    fn params() -> SessionSearchParams {
        SessionSearchParams {
            query: "needle".into(),
            case_sensitive: false,
            session_id: None,
        }
    }

    /// 회전 런(닫힌 세그먼트 + 활성 파일)을 만든다. 세그먼트 목표 4 KiB에
    /// 120바이트 출력 200건이면 여러 번 회전한다(세션 상한 64 KiB 아래라
    /// 머리 정리는 일어나지 않는다).
    fn rolling_run(base: &Path) {
        let mut writer = JournalWriter::open_with(
            base,
            uuid::Uuid::new_v4(),
            JournalOptions {
                session_limit: 64 * 1024,
                segment_cap: Some(256),
            },
            GlobalJournalBudget::shared_default(),
        )
        .unwrap();
        writer.append_resize(80, 24).unwrap(); // 필수 첫 크기 레코드
        writer
            .append_output(b"an old needle sits in the first segment")
            .unwrap();
        for _ in 0..200 {
            writer.append_output(&[b'f'; 120][..]).unwrap();
        }
        writer
            .append_output(b"the needle hides in the active segment")
            .unwrap();
        drop(writer); // Drop이 BufWriter를 flush한다
    }

    /// 닫힌 세그먼트와 활성 파일 모두에서 일치를 찾는다 — 세그먼트 열거가
    /// JournalSet::open의 전체 검증 패스 없이도 런 전체를 커버한다.
    #[test]
    fn scan_journal_walks_every_segment_of_the_run() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("s.mtj");
        rolling_run(&base);
        let closed = term_pty::segments::list_closed_segments(&base).unwrap();
        assert!(!closed.is_empty(), "fixture must produce closed segments");

        let outcome = scan_journal(&base, &params(), "needle");
        assert!(!outcome.truncated);
        assert_eq!(outcome.matches.len(), 2, "{:?}", outcome.matches);
        assert!(outcome.matches[0].0 < outcome.matches[1].0);
        // 예산은 디스크에서 실제로 읽은 바이트다: 파일마다 헤더까지 전부와
        // 열기 비용. 파싱한 레코드 크기만 세던 예전 값은 이보다 작았다.
        let files = term_pty::segments::journal_files(&base);
        let on_disk = term_pty::segments::journal_files_bytes(&base);
        assert_eq!(
            outcome.scanned_bytes,
            on_disk + FILE_OPEN_COST * files.len() as u64
        );
    }

    /// 세션 상한(8 MiB)을 넘는 저널은 상한에서 읽기를 멈추고 truncated를
    /// 알린다. 상한 너머의 일치는 읽지 않으며, 센 바이트는 상한과 열기 비용
    /// 한 번을 넘지 않는다 — 버퍼 채움까지 예산 안이다.
    #[test]
    fn scan_journal_stops_reading_at_the_per_session_budget() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("big.mtj");
        let mut writer = JournalWriter::open(&base, uuid::Uuid::new_v4()).unwrap();
        writer.append_resize(80, 24).unwrap();
        let filler = [b'f'; 16 * 1024];
        let records = lim::PER_SESSION_SCAN_BYTES / filler.len() as u64 + 8;
        for _ in 0..records {
            writer.append_output(&filler).unwrap();
        }
        writer.append_output(b"late needle").unwrap();
        drop(writer);

        let outcome = scan_journal(&base, &params(), "needle");
        assert!(outcome.truncated);
        assert!(outcome.matches.is_empty(), "{:?}", outcome.matches);
        let ceiling = lim::PER_SESSION_SCAN_BYTES + FILE_OPEN_COST;
        assert!(outcome.scanned_bytes <= ceiling);
    }

    /// 보존된 출력이 예산(8 MiB)보다 많으면 최근 출력부터 찾는다 — 스크롤백을 막
    /// 벗어난 출력이 이 검색의 쓰임새다. 결과는 여전히 seq 순이다.
    #[test]
    fn scan_journal_spends_the_budget_on_the_newest_output() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("long.mtj");
        let mut writer = JournalWriter::open_with(
            &base,
            uuid::Uuid::new_v4(),
            JournalOptions {
                session_limit: 64 * 1024 * 1024,
                segment_cap: Some(1024 * 1024),
            },
            GlobalJournalBudget::shared_default(),
        )
        .unwrap();
        writer.append_resize(80, 24).unwrap();
        writer
            .append_output(b"an old needle from the start")
            .unwrap();
        let filler = [b'f'; 16 * 1024];
        for _ in 0..(lim::PER_SESSION_SCAN_BYTES / filler.len() as u64 + 64) {
            writer.append_output(&filler).unwrap();
        }
        writer.append_output(b"a recent needle").unwrap();
        writer.append_output(b"the latest needle").unwrap();
        drop(writer);

        let outcome = scan_journal(&base, &params(), "needle");
        assert!(outcome.truncated);
        let lines: Vec<&str> = outcome
            .matches
            .iter()
            .map(|(_, line)| line.as_str())
            .collect();
        assert_eq!(lines, ["a recent needle", "the latest needle"]);
        assert!(outcome.matches[0].0 < outcome.matches[1].0);
        assert!(outcome.scanned_bytes <= lim::PER_SESSION_SCAN_BYTES + FILE_OPEN_COST);
    }

    /// 머리가 잘린(레코드 영역이 빈) 세그먼트는 건너뛰고 나머지 런은 계속
    /// 본다 — JournalSet::usable이 손상 머리를 제외하던 것과 같은 결과다.
    #[test]
    fn scan_journal_skips_an_empty_head_segment_and_continues() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("s.mtj");
        rolling_run(&base);
        let mut closed = term_pty::segments::list_closed_segments(&base).unwrap();
        let first = closed.remove(0).1;
        let file = std::fs::OpenOptions::new()
            .write(true)
            .open(&first)
            .unwrap();
        file.set_len(term_pty::journal::HEADER_LEN as u64).unwrap();
        drop(file);

        let outcome = scan_journal(&base, &params(), "needle");
        assert!(!outcome.truncated);
        // 첫 세그먼트의 일치는 사라지고 활성 파일의 일치만 남는다.
        assert_eq!(outcome.matches.len(), 1, "{:?}", outcome.matches);
        assert!(outcome.matches[0].1.contains("active segment"));
    }

    /// 저널이 아예 없어도 조용히 빈 결과다(패닉도 truncated도 아니다).
    #[test]
    fn scan_journal_tolerates_a_missing_run() {
        let dir = tempfile::tempdir().unwrap();
        let outcome = scan_journal(&dir.path().join("none.mtj"), &params(), "needle");
        assert!(outcome.matches.is_empty());
        assert!(!outcome.truncated);
        assert_eq!(outcome.scanned_bytes, 0);
    }

    /// 출력 레코드들로 저널 하나를 만들어 찾는다(대소문자 무시 — 앱이 보내는 값).
    fn search_outputs(outputs: &[&[u8]], query: &str) -> Vec<String> {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("screen.mtj");
        let mut writer = JournalWriter::open(&base, uuid::Uuid::new_v4()).unwrap();
        writer.append_resize(80, 24).unwrap();
        for output in outputs {
            writer.append_output(output).unwrap();
        }
        drop(writer);
        let outcome = scan_journal(&base, &params(), &query.to_lowercase());
        outcome.matches.into_iter().map(|(_, line)| line).collect()
    }

    #[test]
    fn case_insensitive_excerpt_preserves_original_unicode_offsets() {
        // İ 두 개가 각각 한 바이트 늘고 K가 두 바이트 줄어 전체 길이는 같다.
        let line = "İİA한K";
        assert_eq!(search_outputs(&[line.as_bytes()], "a"), [line]);
        assert_eq!(search_outputs(&["İ한".as_bytes()], "i"), ["İ한"]);
        assert_eq!(
            search_outputs(&["İA".as_bytes(), "한K".as_bytes()], "a한"),
            ["İA한K"]
        );
    }

    /// 색·굵기 코드 사이의 글도 화면에 보이는 그대로 찾고, 발췌에 이스케이프가 남지 않는다.
    /// 예전에는 저장된 바이트를 그대로 비교해 색이 바뀌는 곳에 걸친 문구를 못 찾았고,
    /// 찾더라도 발췌의 절반가량이 `[1m` 같은 찌꺼기였다.
    #[test]
    fn styled_output_is_searched_and_quoted_as_it_looks() {
        let rustc = b"\x1b[0m\x1b[1m\x1b[38;5;9merror[E0308]\x1b[0m\x1b[0m\x1b[1m: mismatched types\x1b[0m\r\n";
        assert_eq!(
            search_outputs(&[rustc], "error[E0308]: mismatched"),
            ["error[E0308]: mismatched types"]
        );
        let highlighted = b"$ \x1b[32mcargo\x1b[39m \x1b[4mtest\x1b[24m --all\r\n";
        assert_eq!(
            search_outputs(&[highlighted], "cargo test"),
            ["$ cargo test --all"]
        );
    }

    /// 제목·링크 주소처럼 화면에 그려지지 않는 시퀀스 안의 글은 일치가 아니다.
    #[test]
    fn text_inside_invisible_sequences_is_not_a_match() {
        let title = b"\x1b]0;needle in the title\x07plain output\r\n";
        let link = b"see \x1b]8;;https://example.com/needle\x1b\\the docs\x1b]8;;\x1b\\ here\r\n";
        let image = b"\x1b_Gf=100;bmVlZGxl-needle\x1b\\done\r\n";
        assert!(search_outputs(&[title, link, image], "needle").is_empty());
        assert_eq!(search_outputs(&[link], "the docs"), ["see the docs here"]);
    }

    /// 레코드 경계에서 잘린 이스케이프 시퀀스와 한글 글자도 이어서 읽는다 — 다음 레코드의
    /// 발췌가 `1m`이나 `\u{FFFD}`로 시작하지 않는다.
    #[test]
    fn sequences_and_characters_split_across_records_are_joined() {
        let korean = "검색어 needle".as_bytes();
        let split = 2; // "검"의 세 바이트 가운데 두 바이트만 앞 레코드에 있다.
        let lines = search_outputs(
            &[b"prompt\r\n", b"plain \x1b[3", b"1mneedle\x1b[0m\r\n"],
            "needle",
        );
        assert_eq!(lines, ["needle"]);
        let lines = search_outputs(&[&korean[..split], &korean[split..]], "needle");
        assert_eq!(lines, ["검색어 needle"]);
    }

    #[test]
    fn search_terms_span_output_records_on_the_same_line() {
        assert_eq!(
            search_outputs(&[b"Build FA", b"ILED today\r\n"], "failed"),
            ["Build FAILED today"]
        );
        assert_eq!(
            search_outputs(&["작업이 완".as_bytes(), "료되었습니다".as_bytes()], "완료"),
            ["작업이 완료되었습니다"]
        );
        assert_eq!(
            search_outputs(&[b"mis\x1b[3", b"1m", b"match", b"\x1b[0med"], "mismatched"),
            ["mismatched"]
        );
        assert_eq!(
            search_outputs(&[b"ne", b"ed", b"le", b"!"], "needle"),
            ["needle"]
        );
        assert_eq!(search_outputs(&[b"neex", b"\x08dle"], "needle"), ["needle"]);
        assert!(search_outputs(&[b"nee", b"\x08dle"], "needle").is_empty());
        assert_eq!(
            search_outputs(&[b"nee", b"dle", b"needle"], "needle"),
            ["needle", "needle"]
        );
    }

    #[test]
    fn search_terms_stop_at_line_breaks_and_cursor_moves() {
        for separator in [b"\n".as_slice(), b"\r", b"\r\n", b"\x1b[2;1H"] {
            assert!(search_outputs(&[b"nee", separator, b"dle"], "needle").is_empty());
        }
        assert!(search_outputs(&[b"nee", b"\ndle"], "needle").is_empty());
        assert!(search_outputs(&[b"nee\n", b"dle"], "needle").is_empty());
    }

    /// 줄 편집기와 진행 표시는 커서를 뒤로 옮겨 다시 쓴다 — 발췌는 다시 쓴 뒤의 화면이고,
    /// 커서를 옮긴 자리는 글을 붙이지 않고 띄운다.
    #[test]
    fn cursor_moves_leave_the_redrawn_screen_text() {
        // zsh 구문 강조: 친 글자를 지우고(BS) 색을 바꿔 다시 쓴다.
        let redraw = b"$ carg\x08\x08\x08\x08\x1b[32mcargo\x1b[39m test\r\n";
        assert_eq!(search_outputs(&[redraw], "cargo test"), ["$ cargo test"]);
        // 진행 표시: 세 칸 뒤로(CUB) 가서 숫자만 바꾼다.
        let progress = b"Downloading 50%\x1b[3D100%\r\n";
        assert_eq!(
            search_outputs(&[progress], "downloading"),
            ["Downloading 100%"]
        );
        // 전체 화면 프로그램: 자리 이동(CUP)은 줄을, 앞으로 건너뛰기(CUF)는 칸을 띄운다.
        let tui = b"\x1b[2;1Hleft pane\x1b[2;40Hright\x1b[5Cpane";
        assert!(search_outputs(&[tui], "paneright").is_empty());
        assert_eq!(search_outputs(&[tui], "right pane"), ["right pane"]);
        assert_eq!(search_outputs(&[tui], "left"), ["left pane"]);
    }
}
