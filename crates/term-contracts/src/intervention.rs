//! Intervention channel (SOTA_GAP_REVIEW W1-5): structured "사람의 개입이
//! 필요하다" 신호를 CLI 공식 hooks에서 받아 UI로 흘린다.
//!
//! 계약 원칙:
//! * 페이로드는 **신뢰할 수 없는 외부 입력**이다 — 길이 상한으로 잘라 쓰지
//!   않고 그냥 거절한다(값을 지어내지 않는다).
//! * 이 채널은 알림 전용이다. 실행·권한 승인·입력 주입 기능이 없다
//!   (§2.1: 알림 텍스트를 읽고 PTY에 yes를 넣지 않는다).
//! * `report_id`로 멱등 중복을 건너뛴다(hook 재시도·에이전트 재실행).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// 개입 종류. 의미는 스키마로 동결한다(추가는 허용, 재정의는 금지).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum InterventionKind {
    /// 도구 실행·파일 쓰기 등의 승인 요청.
    Permission,
    /// 에이전트가 사용자 답변을 기다리는 질문.
    Question,
    /// 정보 알림(에이전트 대기·완료 안내 등).
    Notification,
    /// 에이전트 응답 종료(공식 Stop hook).
    Stop,
}

/// `intervention.report` params.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct InterventionReport {
    /// 멱등 키(hook이 생성한 UUID 등). 빈 값은 거절.
    pub report_id: String,
    pub kind: InterventionKind,
    /// 한 줄 제목(UTF-8 기준 최대 200바이트).
    pub title: String,
    /// 근거·맥락(UTF-8 기준 최대 2,000바이트, 없어도 된다).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// 알림이 속한 세션 단서(cwd·세션 id 후보). UI가 pane 연결에만 쓴다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_hint: Option<String>,
    /// CLI가 분류한 알림 종류 원문(예: Claude의
    /// `quota_auto_resume_stale`). 우리 어휘가 아니라 그쪽 어휘라 열거형으로
    /// 동결하지 않고 검증만 거친 문자열로 통과시킨다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notification_type: Option<String>,
    /// 신호 출처(예: "claude-code-hook"). 상한 64자.
    pub source: String,
    /// hook 프로세스가 PTY 환경에서 읽은 세션 id(`IYAGI_SESSION_ID`). 어느
    /// 터미널의 신호인지 데몬이 가리는 근거다(자동 입력이 승인 대기 중인
    /// 터미널에 보내지 않게). 형식이 어긋나면 hook이 싣지 않는다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pty_session_id: Option<String>,
    /// hook 프로세스가 PTY 환경에서 읽은 workload id(`IYAGI_WORKLOAD_ID`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workload_id: Option<String>,
    /// hook 프로세스의 조상 pid 사슬(가까운 것부터) — 환경 변수가 없을 때의
    /// 귀속 근거.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ancestor_pids: Vec<u32>,
}

/// `intervention.list` 결과 항목 — 보고 시각(ISO-8601 UTC)이 붙은 사본.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct InterventionNotice {
    #[serde(flatten)]
    pub report: InterventionReport,
    pub reported_at: String,
}

/// 필드별 길이 상한.
pub mod limits {
    pub const REPORT_ID_MAX: usize = 128;
    pub const TITLE_MAX: usize = 200;
    pub const DETAIL_MAX: usize = 2_000;
    pub const SESSION_HINT_MAX: usize = 4_096;
    pub const SOURCE_MAX: usize = 64;
    pub const NOTIFICATION_TYPE_MAX: usize = 64;
    /// 출처 id(세션·workload) 길이 상한 — UUID는 36자다.
    pub const ORIGIN_ID_MAX: usize = 64;
    /// 조상 pid 사슬 상한.
    pub const ANCESTOR_PIDS_MAX: usize = 64;
    /// 데몬이 메모리에 유지하는 최근 개입 수(링).
    pub const RETAINED: usize = 100;
    /// 멱등 중복 판정에 쓰는 report_id 수.
    pub const DEDUP_ENTRIES: usize = 128;
}

const TITLE_UNSAFE: &str = "title must not contain control or bidirectional characters";
const DETAIL_UNSAFE: &str = "detail must not contain control or bidirectional characters";
const HINT_UNSAFE: &str = "session_hint must be one line without control characters";

/// 알림 문구는 에이전트가 좌우할 수 있다: ESC·CR 등의 제어 문자와 양방향
/// 제어 문자는 로그 줄을 위조하거나 알림을 위장할 수 있어 거절한다.
/// `multiline`면 줄바꿈과 탭은 둔다 — CLI 알림 문구는 여러 줄일 수 있다.
fn has_control_or_bidi(text: &str, multiline: bool) -> bool {
    text.chars().any(|c| {
        matches!(
            c,
            '\u{007f}'..='\u{009f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
        ) || (c.is_control() && (!multiline || !matches!(c, '\n' | '\t')))
    })
}

impl InterventionReport {
    /// 신뢰할 수 없는 입력 검증. 잘라내지 않고 통째로 거절한다.
    pub fn validate(&self) -> Result<(), &'static str> {
        use limits::*;
        if self.report_id.trim().is_empty() || self.report_id.len() > REPORT_ID_MAX {
            return Err("report_id must be 1..=128 non-space chars");
        }
        if self.title.trim().is_empty() {
            return Err("title must not be blank");
        }
        if self.title.len() > TITLE_MAX {
            return Err("title exceeds 200 UTF-8 bytes");
        }
        if has_control_or_bidi(&self.title, true) {
            return Err(TITLE_UNSAFE);
        }
        if let Some(detail) = &self.detail {
            if detail.len() > DETAIL_MAX {
                return Err("detail exceeds 2000 UTF-8 bytes");
            }
            if has_control_or_bidi(detail, true) {
                return Err(DETAIL_UNSAFE);
            }
        }
        if let Some(hint) = &self.session_hint {
            if hint.len() > SESSION_HINT_MAX {
                return Err("session_hint exceeds 4096 chars");
            }
            if has_control_or_bidi(hint, false) {
                return Err(HINT_UNSAFE);
            }
        }
        if let Some(kind) = &self.notification_type {
            if kind.is_empty()
                || kind.len() > NOTIFICATION_TYPE_MAX
                || !kind
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            {
                return Err("notification_type must be 1..=64 [a-z0-9_] chars");
            }
        }
        if self.source.trim().is_empty() || self.source.len() > SOURCE_MAX {
            return Err("source must be 1..=64 non-space chars");
        }
        for id in [&self.pty_session_id, &self.workload_id]
            .into_iter()
            .flatten()
        {
            if id.is_empty() || id.len() > ORIGIN_ID_MAX {
                return Err("origin ids must be 1..=64 chars");
            }
        }
        if self.ancestor_pids.len() > ANCESTOR_PIDS_MAX {
            return Err("ancestor_pids exceeds 64 entries");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report() -> InterventionReport {
        InterventionReport {
            report_id: "r-1".into(),
            kind: InterventionKind::Permission,
            title: "파일 쓰기 승인 요청".into(),
            detail: Some("edit: src/a.ts".into()),
            session_hint: Some("/repo".into()),
            notification_type: None,
            source: "claude-code-hook".into(),
            pty_session_id: None,
            workload_id: None,
            ancestor_pids: Vec::new(),
        }
    }

    #[test]
    fn origin_fields_are_optional_on_the_wire_and_bounded() {
        // 구 hook(출처 필드 없음)의 페이로드도 그대로 읽힌다.
        let json = r#"{"report_id":"r","kind":"permission","title":"t","source":"s"}"#;
        let old: InterventionReport = serde_json::from_str(json).unwrap();
        assert!(old.pty_session_id.is_none() && old.ancestor_pids.is_empty());
        assert!(old.validate().is_ok());
        let mut r = report();
        r.pty_session_id = Some("x".repeat(65));
        assert!(r.validate().is_err());
        r.pty_session_id = Some("a3f1".into());
        r.ancestor_pids = vec![1; 65];
        assert!(r.validate().is_err());
        r.ancestor_pids = vec![42, 1];
        assert!(r.validate().is_ok());
        let json = serde_json::to_string(&r).unwrap();
        assert!(json.contains("\"ancestor_pids\":[42,1]"), "{json}");
        assert!(!json.contains("workload_id"), "{json}");
    }

    #[test]
    fn valid_report_round_trips_and_omits_optional_fields() {
        let r = report();
        let json = serde_json::to_string(&r).unwrap();
        assert!(!json.contains("notification_type"));
        let back: InterventionReport = serde_json::from_str(&json).unwrap();
        assert_eq!(back, r);
        assert_eq!(back.kind, InterventionKind::Permission);
    }

    #[test]
    fn notification_type_round_trips_when_present() {
        let mut r = report();
        r.notification_type = Some("quota_auto_resume_stale".into());
        let json = serde_json::to_string(&r).unwrap();
        assert!(json.contains("quota_auto_resume_stale"));
        let back: InterventionReport = serde_json::from_str(&json).unwrap();
        assert_eq!(
            back.notification_type.as_deref(),
            Some("quota_auto_resume_stale")
        );
        assert!(back.validate().is_ok());
    }

    #[test]
    fn notification_type_rejects_oversize_and_non_lowercase() {
        let mut r = report();
        r.notification_type = Some("x".repeat(65));
        assert!(r.validate().is_err());
        r.notification_type = Some("Quota Auto".into());
        assert!(r.validate().is_err());
        r.notification_type = Some(String::new());
        assert!(r.validate().is_err());
        r.notification_type = Some("quota_auto_resume_fired".into());
        assert!(r.validate().is_ok());
    }

    #[test]
    fn notification_text_errors_describe_utf8_byte_limits() {
        let mut r = report();
        r.kind = InterventionKind::Notification;
        r.title = "한".repeat(66) + "ab";
        r.detail = Some("글".repeat(666) + "ab");
        assert_eq!(r.validate(), Ok(()));

        r.title = "한".repeat(67);
        assert_eq!(r.validate(), Err("title exceeds 200 UTF-8 bytes"));
        r.title = "알림".into();
        r.detail = Some("글".repeat(667));
        assert_eq!(r.validate(), Err("detail exceeds 2000 UTF-8 bytes"));
        r.detail = None;
        r.title = "  ".into();
        assert_eq!(r.validate(), Err("title must not be blank"));
    }

    #[test]
    fn oversize_and_empty_fields_are_rejected_not_clamped() {
        let mut r = report();
        r.title = "x".repeat(201);
        assert!(r.validate().is_err());
        r.title = "  ".into();
        assert!(r.validate().is_err());
        r = report();
        r.detail = Some("d".repeat(2_001));
        assert!(r.validate().is_err());
        r = report();
        assert!(r.validate().is_ok());
    }

    #[test]
    fn control_and_bidi_characters_are_refused_in_notice_text() {
        for bad in [
            "a\u{1b}[31mb",
            "a\u{0d}b",
            "a\u{0}b",
            "a\u{7f}b",
            "a\u{85}b",
            "a\u{202e}b",
            "a\u{2066}b",
        ] {
            let mut r = report();
            r.title = bad.into();
            assert_eq!(r.validate(), Err(TITLE_UNSAFE), "title {bad:?}");
            let mut r = report();
            r.detail = Some(bad.into());
            assert_eq!(r.validate(), Err(DETAIL_UNSAFE), "detail {bad:?}");
            let mut r = report();
            r.session_hint = Some(bad.into());
            assert_eq!(r.validate(), Err(HINT_UNSAFE), "hint {bad:?}");
        }
        // 세션 단서는 한 줄이다.
        for breakable in ["a\nb", "a\tb"] {
            let mut r = report();
            r.session_hint = Some(breakable.into());
            assert_eq!(r.validate(), Err(HINT_UNSAFE), "hint {breakable:?}");
        }
    }

    #[test]
    fn line_breaks_stay_allowed_in_title_and_detail() {
        // CLI 알림 문구는 여러 줄일 수 있다 — 거절하면 승인 알림이 사라진다.
        let mut r = report();
        r.title = "Claude needs your permission\nto use Bash".into();
        r.detail = Some("cmd:\tls\nsecond line".into());
        assert_eq!(r.validate(), Ok(()));
    }

    #[test]
    fn kind_serializes_snake_case() {
        assert_eq!(
            serde_json::to_string(&InterventionKind::Question).unwrap(),
            "\"question\""
        );
    }
}
