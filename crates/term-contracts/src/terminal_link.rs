//! 터미널 연결: 한 터미널의 차례가 끝날 때마다 그 답을 다른 터미널의 AI CLI에 입력한다.
//! 데몬 메모리에만 있다 — 데몬이 다시 뜨면 이어 줄 세션도 모두 사라진다.
//! 목록 전체가 64 KiB 제어 프레임 하나에 들어가야 하므로 개수와 글 길이에 상한을 둔다.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ids::SessionId;

pub mod limits {
    pub const LINKS_MAX: usize = 12;
    pub const NOTE_MAX_BYTES: usize = 1_200;
    pub const SENDS_MAX: u32 = 100;
    pub const PREVIEW_MAX_CHARS: usize = 240;
}

/// 무엇을 넘기는가.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum TerminalLinkMode {
    /// 마지막 답변 그대로.
    Raw,
    /// 고른 LLM이 쓴 요약.
    Summary,
    /// 요약과 받는 터미널이 다음 차례에 할 지시.
    Next,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum TerminalLinkLanguage {
    Ko,
    En,
}

/// 저장된 AI 연결의 주소와 그 연결로 부를 모델.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct TerminalLinkLlm {
    pub base_url: String,
    pub model: String,
}

/// - `note` — `raw`면 출력 앞에 함께 보내는 지시, 아니면 LLM에게 주는 목표. 비워도 된다.
/// - `llm` — `summary`·`next`에 필요하다.
/// - `max_sends` — 이만큼 보내면 끝난다. 서로 연결한 두 터미널이 끝없이 주고받지 않게 한다.
/// - `submit` — 입력한 뒤 Enter를 누른다. 끄면 입력 칸에만 넣는다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct TerminalLinkSpec {
    pub source: SessionId,
    pub target: SessionId,
    pub mode: TerminalLinkMode,
    pub note: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub llm: Option<TerminalLinkLlm>,
    pub max_sends: u32,
    pub submit: bool,
    pub language: TerminalLinkLanguage,
}

impl TerminalLinkSpec {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.source == self.target {
            return Err("a terminal cannot be linked to itself");
        }
        if self.note.len() > limits::NOTE_MAX_BYTES
            || self.note.chars().any(|c| c.is_control() && c != '\n')
        {
            return Err("the note is too long or has control characters");
        }
        if !(1..=limits::SENDS_MAX).contains(&self.max_sends) {
            return Err("the number of sends is outside its allowed range");
        }
        let named = |text: &str, max| {
            !text.trim().is_empty() && text.len() <= max && !text.chars().any(char::is_control)
        };
        match (&self.llm, self.mode) {
            (_, TerminalLinkMode::Raw) => Ok(()),
            (Some(llm), _) if named(&llm.base_url, 512) && named(&llm.model, 200) => Ok(()),
            _ => Err("choose the AI connection that writes the message"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum TerminalLinkStatus {
    /// 보내는 터미널의 차례가 끝나기를 기다린다.
    Waiting,
    /// 답을 읽거나 LLM이 쓰거나 터미널에 입력하는 중.
    Working,
    /// 넘길 글은 있는데 받는 터미널이 받을 수 없거나 LLM을 다시 부를 때를 기다린다(`reason`).
    Holding,
    /// 멈췄다(`reason`이 없으면 사용자가 멈췄다).
    Paused,
    /// 끝났다(`reason`).
    Ended,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TerminalLink {
    pub link_id: String,
    pub spec: TerminalLinkSpec,
    pub status: TerminalLinkStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detail: Option<String>,
    pub sent: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_sent_at_ms: Option<u64>,
    /// 마지막으로 보낸 글의 앞부분.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_text: Option<String>,
}

/// `terminal.link`. 어떤 동작이든 바뀐 뒤의 목록을 돌려준다.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
#[ts(export)]
pub enum TerminalLinkRequest {
    List {},
    /// `send_last`면 다음 차례를 기다리지 않고 마지막 답변부터 보낸다.
    Create {
        spec: TerminalLinkSpec,
        send_last: bool,
    },
    /// 마지막 답변을 지금 보낸다.
    Send {
        link_id: String,
    },
    Pause {
        link_id: String,
    },
    /// 멈추거나 끝난 연결을 다시 시작한다. 끝난 연결은 횟수를 0부터 센다.
    Resume {
        link_id: String,
    },
    Delete {
        link_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TerminalLinkList {
    pub links: Vec<TerminalLink>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ai_modes_need_a_connection_and_every_list_fits_one_frame() {
        let spec = TerminalLinkSpec {
            source: SessionId::generate(),
            target: SessionId::generate(),
            mode: TerminalLinkMode::Raw,
            note: String::new(),
            llm: None,
            max_sends: 1,
            submit: true,
            language: TerminalLinkLanguage::Ko,
        };
        assert!(spec.validate().is_ok());
        let with = |edit: &dyn Fn(&mut TerminalLinkSpec)| {
            let mut spec = spec.clone();
            edit(&mut spec);
            spec
        };
        assert!(with(&|s| s.mode = TerminalLinkMode::Next)
            .validate()
            .is_err());
        assert!(with(&|s| s.target = s.source.clone()).validate().is_err());
        assert!(with(&|s| s.max_sends = 0).validate().is_err());
        assert!(with(&|s| s.note = "a\u{1b}[201~b".into())
            .validate()
            .is_err());

        // 이스케이프로 두 배가 되는 글자만 채운 가장 큰 목록.
        let widest = with(&|s| {
            s.mode = TerminalLinkMode::Next;
            s.note = "\"".repeat(limits::NOTE_MAX_BYTES);
            s.llm = Some(TerminalLinkLlm {
                base_url: "u".repeat(512),
                model: "m".repeat(200),
            });
        });
        assert!(widest.validate().is_ok());
        let link = TerminalLink {
            link_id: "0".repeat(36),
            spec: widest,
            status: TerminalLinkStatus::Holding,
            reason: Some("r".repeat(40)),
            detail: Some("\"".repeat(limits::PREVIEW_MAX_CHARS)),
            sent: 100,
            last_sent_at_ms: Some(u64::from(u32::MAX) * 1_000),
            last_text: Some("🙂".repeat(limits::PREVIEW_MAX_CHARS)),
        };
        let list = TerminalLinkList {
            links: vec![link; limits::LINKS_MAX],
        };
        let bytes = serde_json::to_vec(&list).unwrap().len();
        assert!(bytes + 256 < crate::rpc::MAX_FRAME_BYTES, "{bytes}");
    }
}
