//! 자동 입력 규칙(automation rule) 계약: 사용자가 "이 터미널들에, 이런
//! 조건이 되면, 이 텍스트를 입력해 달라"고 데몬에 맡겨 두는 상시 규칙.
//!
//! 예약 명령(`schedule`)이 "정해진 시각에 한 번"이라면, 규칙은 조건이 찰
//! 때마다 되풀이된다:
//! * `every` — 일정 간격마다,
//! * `idle` — 마지막 출력(또는 입력) 뒤 정한 시간 동안 조용하면(한 번 조용할
//!   때마다 한 번 — 다시 출력이 있어야 다음 차례),
//! * `output` — 출력에 정한 문구가 보이면(출력이 가라앉은 뒤).
//!
//! 계약 원칙:
//! * 데몬이 규칙을 소유한다 — 창을 닫아도 돈다. 규칙 정의는 저장되고,
//!   대상별 진행 상황(`targets`)은 데몬 메모리에만 있다(재시작하면 비어 있다).
//! * 보호 모드(`protected`)에서는 승인·선택 메뉴(Enter가 기본 선택지를
//!   고른다)나 비밀번호 입력처럼 보이면 보내지 않고 `held`로 알린다. 사용자가
//!   방금 입력 중이었거나 입력하다 만 줄이 남아 있어도 보내지 않는다.
//! * 텍스트·문구는 사용자가 직접 입력한 값이다 — 상한을 넘으면 잘라 쓰지 않고
//!   통째로 거절한다. 보낼 글을 AI가 쓰는 규칙(`writer`)은 사용자가 맡긴 목표와
//!   터미널의 최근 출력을 사용자가 정한 AI 연결(OpenAI 호환 API)에 보내 그때그때
//!   받은 지시를 입력한다.
//! * 시각은 unix epoch ms(`u64`)로만 다닌다. 로컬 시각 해석은 UI 몫이다.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ids::{AutomationId, RequestId, SessionId};

/// 규칙이 겨누는 터미널.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AutomationTarget {
    /// 고른 터미널들(창 하나, 탭의 창들 등 UI가 고른 세션). 세션이 끝나면 그
    /// 대상만 끝나고, 모두 끝나면 규칙도 끝난다.
    Sessions { session_ids: Vec<SessionId> },
    /// 지금 열려 있고 앞으로 열릴 모든 셸 터미널(관리 실행 제외). `agents`로
    /// 좁힐 수 있다. 데몬이 재시작해도 남는다.
    All,
}

/// 언제 입력하는가.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AutomationTrigger {
    /// Only a reviewed, single-use context ticket can request a proposal.
    ManualContext,
    /// `interval_ms`마다. 첫 실행은 감시를 시작한 때 + 간격이다.
    Every { interval_ms: u64 },
    /// 화면을 바꾸는 출력과 입력이 `quiet_ms` 동안 없으면 한 번. 그 뒤로는 다시
    /// 출력·입력이 있다가 또 조용해져야(또는 보낸 뒤 다시 그만큼 조용해야) 다음
    /// 차례다.
    Idle { quiet_ms: u64 },
    /// 출력에 `phrase`가 나타나면(ASCII 대소문자 무시) 출력이 잠시 가라앉은 뒤
    /// 한 번. 보낸 뒤에 새로 나타나야 다음 차례다.
    Output { phrase: String },
    /// AI CLI가 응답을 마치면(차례가 끝나면) 화면이 잠시 가라앉은 뒤 한 번.
    /// Claude Code는 자기 세션 레지스트리의 상태(작업 중 → 프롬프트 대기)로,
    /// 그 밖의 CLI는 `Stop` hook으로 안다 — 둘 다 없는 터미널에서는 보내지
    /// 않는다. 보낸 뒤(또는 사람이 제출한 뒤)에 새로 끝난 차례가 있어야 다음
    /// 차례다. 아직 보낸 적이 없는데 에이전트가 이미 프롬프트 대기 중이면 곧
    /// 한 번 보낸다.
    AgentDone,
}

/// 보낼 글을 AI가 그때그때 쓴다: 조건이 찰 때마다 AI 연결([`AutomationAiConfig`] —
/// OpenAI 호환 chat completions API)에 목표와 그 터미널의 최근 출력을 보내 받은 다음
/// 지시를 입력한다. 기본적으로 AI가 목표 완료를 알리면 그 터미널에서 끝난다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationWriter {
    /// AI에게 맡기는 목표·지침(사용자가 쓴 글).
    pub goal: String,
    // true면 완료 판단 뒤에도 목표 범위에서 다음 지시를 보낸다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuous: Option<bool>,
    // FULL ACCESS defaults to local commits. An explicit false disables Git integration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggest_commits: Option<bool>,
    // Compatibility with older clients. FULL ACCESS always handles approval when Git is enabled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegate_commits: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<AutomationPolicy>,
}

/// 사용자가 맡기는 규칙 정의(저장되는 부분).
///
/// - `name` — 사용자가 붙인 이름. 비어 있으면 UI가 조건·텍스트로 이름을 만든다.
/// - `priority` — 같은 터미널의 규칙이 동시에 맞을 때 작은 값이 먼저다. 기본값은 0이며,
///   같은 값이면 만든 시각과 ID 순으로 정한다. 변경하면 기존 순서의 검토·응답은 폐기한다.
/// - `agents` — AI CLI 필터. 없으면 모든 터미널, 빈 목록이면 AI CLI가 감지된 터미널만,
///   목록이면 그 CLI(`claude`·`codex`·`opencode`·`kimi` …)가 돌 때만 보낸다.
/// - `text` — 입력할 텍스트. 비어 있으면 `submit`이 켜져 있어야 한다(Enter만 누르기).
///   `steps`를 쓰면 비워 둔다.
/// - `steps` — 차례대로 보낼 텍스트들. 있으면 보낼 때마다(터미널마다) 다음 것을 보내고,
///   마지막 것을 보내면 그 터미널에서는 끝난다(`steps-done`). 없으면 `text`를
///   되풀이한다.
/// - `writer` — 보낼 글을 AI가 쓴다([`AutomationWriter`]). 쓰면 `text`는 비우고 `steps`는 두지
///   않는다.
/// - `submit` — 텍스트 뒤에 Enter를 누른다.
/// - `stop_phrase` — 출력에 이 문구가 나타나면 그 터미널에서는 끝낸다(ASCII 대소문자 무시).
/// - `max_fires` — 터미널마다 최대 실행 횟수. 다 쓰면 그 터미널에서는 끝난다.
/// - `stall_limit` — 보낸 뒤 이 횟수만큼 연속으로 작업 트리가 그대로면(커밋·추적 파일·새 파일의
///   변화가 없으면) 다음 것을 보내지 않고 그 터미널에서는 끝낸다(`no-progress`).
///   AI CLI가 Git 저장소에서 돌 때만 본다 — 파일 내용은 읽지 않는다.
/// - `end_at_ms` — 이 시각(Unix ms)이 되면 규칙을 끝낸다(`end-time`) — 멈춰 둔 규칙도. 만들거나
///   고칠 때 이미 지난 시각이면 거절한다.
/// - `protected` — 보호 모드: 화면·입력 보호를 적용하고, AI가 쓴 입력은 사람이 승인하기 전까지 본다.
///   없으면 기존 규칙의 직접 전송 동작을 유지한다.
/// - `full_access` — FULL ACCESS: 승인 대기 없이 끝까지 자동 진행한다. AI가 쓴 글은 검토 없이
///   바로 전송하고, 화면에 뜬 승인 메뉴는 자동으로 답하며, 화면 가드(승인 대기·암호 입력·확인
///   대기·초안)를 묻지 않는다. 끄면 기존 동작 그대로다. `manual_context`와는 함께 쓸 수 없다.
/// - `pause_on_user_input` — 옛 설정 "직접 입력하면 멈춤". 저장된 규칙을 그대로 읽고 돌려주려고 받아 두기만 한다 — 규칙은
///   현재 위임 전송과 무관한 저장 호환 필드라 아무 효과가 없다.
/// - `resume_after_input_ms` — 옛 설정 "다시 시작까지"(ms). 위와 같다 — 어떤 값이든 받고 쓰지 않는다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationSpec {
    #[serde(default)]
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<i64>,
    pub target: AutomationTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agents: Option<Vec<String>>,
    pub trigger: AutomationTrigger,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub writer: Option<AutomationWriter>,
    pub submit: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_phrase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_fires: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stall_limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protected: Option<bool>,
    // FULL ACCESS — 사람의 승인을 기다리지 않고 끝까지 자동 진행한다. 설명은 구조체
    // 문서 주석에 있다(필드 문서 주석은 생성 TS에 줄 끝 공백을 남긴다).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full_access: Option<bool>,
    #[serde(default)]
    pub pause_on_user_input: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_after_input_ms: Option<u64>,
}

/// 규칙 상태. 저장 스키마의 CHECK 목록과 문자열이 정확히 일치해야 한다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum AutomationStatus {
    Active,
    /// 사용자가 멈춰 두었다.
    Paused,
    /// 모든 대상이 끝났다(`ended_reason`).
    Ended,
}

/// 대상 터미널 하나의 진행 단계(데몬 메모리).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum AutomationTargetPhase {
    /// 조건을 기다리는 중.
    Watching,
    /// 조건은 찼지만 안전장치가 막았다(`reason_code`).
    Held,
    /// 멈췄다(`reason_code`): 초안을 알리고 사람이 그 터미널에서 보내기를 기다리거나(`cli-draft`),
    /// AI 연결 문제로 멈췄다(연결을 고치거나 규칙을 재개하면 풀린다).
    Paused,
    /// 이 터미널에서는 끝났다(`reason_code`).
    Done,
}

/// 보호 모드의 AI 입력 검토 상태.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum AutomationReviewStatus {
    Pending,
    Approved,
    Rejected,
    /// AI 입력이 글자까지만 적용되고 Enter는 적용되지 않았다.
    Partial,
    /// 부분 입력을 한 단계 되돌려 입력 줄에서 지웠다.
    Undone,
}

/// 마지막 수동 실행의 대상별 결과. 규칙의 누적 횟수와 구분한다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationFireReceipt {
    pub request_id: RequestId,
    pub target_count: u32,
    pub status: AutomationFireStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum AutomationFireStatus {
    Pending,
    Cancelled,
    Completed,
    Failed,
    /// 쓰기를 시작했지만 터미널에 닿았는지 모른다.
    Unconfirmed,
    /// 접수했지만 쓰기를 시작하기 전에 대상이 끝났다 — 터미널에 닿은 것이 없다.
    NotRun,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationWorkOutcome {
    #[default]
    Unknown,
    Success,
    Partial,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationWorkStep {
    pub instruction: String,
    #[serde(default)]
    pub submitted: bool,
    pub outcome: AutomationWorkOutcome,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationWorkProgress {
    pub completed: String,
    pub remaining: String,
    pub blocker: String,
    pub basis: String,
    pub strategy_change: bool,
    pub steps: Vec<AutomationWorkStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub commit: Option<AutomationCommitProposal>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_commit_by_ai: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub commit_index_warning: Option<bool>,
    // ts-rs 12 puts whitespace before a field doc, so the meaning lives in the UI string.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub commit_mixed_blocked: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub commit_skipped: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationCommitProposal {
    pub id: String,
    pub message: String,
    pub count: u32,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(deny_unknown_fields)]
pub struct AutomationCommitRequest {
    pub rule_id: AutomationId,
    pub session_id: SessionId,
    pub proposal_id: String,
    pub action: AutomationCommitAction,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum AutomationCommitAction {
    Files {
        offset: u32,
    },
    Preview {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        paths: Option<Vec<String>>,
    },
    Dismiss,
    Approve {
        ticket: String,
        paths: Vec<String>,
        message: String,
    },
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AutomationCommitResult {
    Files {
        repo: String,
        branch: String,
        head: String,
        offset: u32,
        total: u32,
        max_files: u32,
        paths: Vec<String>,
    },
    Preview {
        ticket: String,
        repo: String,
        branch: String,
        head: String,
        files: Vec<(String, String)>,
        excluded: u32,
    },
    Dismissed,
    Committed {
        oid: String,
    },
}

/// 대상 터미널 하나의 진행 상황.
///
/// - `fires` — 이 터미널에 보낸 횟수.
/// - `next_fire_at_ms` — 지금 상태대로라면 다음에 보낼 시각(예상 — 출력이 오면 미뤄진다).
/// - `reason_code` — held·paused·done의 이유(`approval-pending`·`secret-prompt`·
///   `unsent-input`·`user-typing`·`agent-missing`·`guard-suspended`·
///   `cli-draft`·`stop-phrase`·`max-fires`·`session-exited`·`ai-done`·`ai-hold`·
///   `ai-error`·`ai-rate-limited`·`ai-auth`·`ai-rejected` …).
///   `ai-body-not-listed`만은 예외로, 응답이 한 프레임에 들지 않아 본문·초안을 응답 사본에서
///   뺀 대상에 실리는 표시 전용 값이다 — 데몬이 들고 있는 대상의 사유는 바뀌지 않는다.
/// - `detail` — 이유를 풀어 쓴 한 줄(AI 호출이 실패한 원인 등 — 상한 [`limits::DETAIL_MAX`]).
/// - `draft_stale` — 초안을 만든 뒤 같은 터미널에 새 출력이나 대화 변화가 있었다. 이전 데몬·초안이 아닌 대상은 생략한다.
/// - `pending_text` — 승인을 기다리는 AI 입력. 기록이 밀려나도 목록에서 그대로 검토할 수 있다.
/// - `review_id` — 검토·복구 차례 식별자. 승인·거절·되돌리기 또는 승인 대기 중인 입력을 재생성할 때 목록에서 본 값을 보낸다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationTargetState {
    pub session_id: SessionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub progress: Option<AutomationWorkProgress>,
    pub phase: AutomationTargetPhase,
    pub fires: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_fired_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_fire_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    // AI 작성이나 터미널 쓰기가 진행 중이면 true. 이전 데몬과 유휴 대상은 생략한다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_flight: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_stale: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub manual_fire: Option<AutomationFireReceipt>,
    // 마지막 AI 쓰기에서 PTY에 Enter까지 전달했는지. 초안·진행 중·미확인은 생략한다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_pty_submitted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draft_preview: Option<String>,
    // Successful reviewed insert only. SHA-256("apply_draft" + NUL + draft_id + NUL + UTF-8 text).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub applied_draft_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draft_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_submit: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fields_applied: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_status: Option<AutomationReviewStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duplicate_proposal: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub risk_confirmation_required: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety: Option<AutomationSafetyDecision>,
}

/// 규칙 한 건(정의 + 상태 + 대상별 진행 상황).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationRule {
    pub rule_id: AutomationId,
    pub spec: AutomationSpec,
    pub status: AutomationStatus,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
    /// ended의 이유(`completed`·`sessions-exited`·`daemon-restart`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_reason: Option<String>,
    /// 대상별 진행 상황. 저장하지 않는다(데몬 메모리).
    #[serde(default)]
    pub targets: Vec<AutomationTargetState>,
}

/// `automation.changed` 이벤트의 변화 종류.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum AutomationChange {
    Created,
    Updated,
    Deleted,
    /// 한 터미널에 입력했다.
    Fired,
    /// 조건이 찼지만 안전장치가 막았다(사람이 볼 일이 있는 이유만 흐른다).
    Held,
    /// 한 터미널에서 멈췄다 — 초안을 알렸거나(`cli-draft`, 사람이 거기서 보내면 이어 간다) AI 연결이
    /// 키·요청을 받지 않는다(연결을 고치거나 재개하면 풀린다).
    Paused,
    /// 한 터미널에서 끝났다.
    TargetDone,
    /// 규칙 전체가 끝났다.
    Ended,
    /// 입력하지 못했다(`reason_code`).
    Failed,
}

/// Explicit false-positive feedback. Never an arbitrary terminal excerpt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationFeedback {
    WrongContext,
    AlreadyDone,
    Duplicate,
    Unsafe,
}

/// Counts are derived from retained linked proposals. Rates are percentages.
#[derive(Debug, Clone, Default, Serialize, TS)]
#[ts(export)]
pub struct AutomationQuality {
    pub rule_id: String,
    pub name: Option<String>,
    pub proposed: u32,
    pub approved: u32,
    pub rejected: u32,
    pub sent: u32,
    pub failed: u32,
    pub delivered: u32,
    pub unresolved: u32,
    pub duplicates: u32,
    pub suppressed: u32,
    pub false_positives: u32,
    pub wrong_context: u32,
    pub already_done: u32,
    pub duplicate_reports: u32,
    pub unsafe_reports: u32,
    pub approval_rate: Option<u32>,
    pub rejection_rate: Option<u32>,
    pub failure_rate: Option<u32>,
    pub false_positive_rate: Option<u32>,
    pub score: Option<u32>,
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct AutomationQualityPage {
    pub rows: Vec<AutomationQuality>,
    pub total: u32,
    pub revision: String,
    pub pending_save: bool,
}

/// 승인 권한을 부여하는 review_id와 별개인 감사용 식별자와 제안 당시의 전송 조건.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationAudit {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fields: Option<Vec<AutomationFieldDecision>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety: Option<AutomationSafetyDecision>,
    pub proposal_id: String,
    pub submit: bool,
    // manual, every, idle, output, agent_done. 출력 조건의 원문은 기록하지 않는다.
    pub trigger: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feedback: Option<AutomationFeedback>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duplicate: Option<bool>,
}

/// `automation.changed` 페이로드. UI는 목록을 다시 읽고, 사람이 볼 일이 있는
/// 변화(held·paused·ended·failed)는 토스트·알림 센터로 흘린다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationChangedPayload {
    pub rule_id: AutomationId,
    pub change: AutomationChange,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<SessionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<String>,
    /// 규칙 이름(비어 있으면 생략) — 알림 표시용.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// 보낸(또는 보내려던) 텍스트 — 알림 표시용(상한 [`limits::EVENT_TEXT_MAX`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// 이유를 풀어 쓴 한 줄(AI 호출이 실패한 원인 등 — 상한 [`limits::DETAIL_MAX`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audit: Option<AutomationAudit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_version: Option<u32>,
}

/// `automation.history` returns one bounded page in reverse commit order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationHistoryPage {
    pub history: Vec<AutomationChangedPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_before: Option<String>,
    pub pending_save: bool,
}

/// A cursor is scoped to the selected filters and sort direction.
#[derive(Debug, Default, Clone, Serialize, Deserialize, TS)]
#[serde(default, deny_unknown_fields)]
#[ts(export)]
pub struct AutomationHistoryQuery {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oldest_first: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proposal_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub catalog_offset: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationHistorySlice {
    pub history: Vec<AutomationChangedPayload>,
    pub next_before: Option<String>,
    pub pending_save: bool,
    pub total: u32,
    pub matched: u32,
    pub retention_days: u32,
    pub revision: String,
    // Unique rule IDs, masked names and session IDs independent of the filters.
    pub catalog: Vec<(String, String, String)>,
    pub catalog_next: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct AutomationHistoryManage {
    pub confirm: bool,
    pub revision: String,
    pub action: String,
    pub days: Option<u32>,
}

/// `automation.create` params.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationCreateParams {
    pub spec: AutomationSpec,
}

/// 이전 데몬의 마지막 검토 결과. 재전송 권한이나 원문을 포함하지 않는다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationRecovery {
    Expired,
    Rejected,
    Unconfirmed,
    Submitted,
    Inserted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationCallBudget {
    pub remaining: u32,
    pub limit: u32,
}

/// 규칙과 같은 잠금에서 읽은 버전. execution_revision은 재시작 후에도 증가하는 십진 문자열이다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationRuleSnapshot {
    #[serde(flatten)]
    pub rule: AutomationRule,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rule_revision: Option<String>,
    // 같은 잠금에서 확정한 실행 상태의 버전. 중단·재개 시 화면에서 본 값을 돌려준다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub execution_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub recovered_approval: Option<AutomationRecovery>,
    // 수동 실행 대상들의 최신 AI 요청 세대. 설정 버전과 별도로 비교한다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub fire_generation: Option<String>,
    // Receipt for this RPC only. The current targets may belong to a new daemon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub applied_draft_key: Option<String>,
    // Rule-wide reservations, including in-flight attempts. Omitted for FULL ACCESS.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub call_budget: Option<AutomationCallBudget>,
}

/// `automation.create`·`automation.update` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationRuleResult {
    pub rule: AutomationRuleSnapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
}

/// `automation.list` result: 규칙 전부(살아 있는 것 먼저) + 최근 변화 기록.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationListResult {
    pub rules: Vec<AutomationRuleSnapshot>,
    /// 최근 변화(최신 먼저, 상한 [`limits::HISTORY_RETAINED`]). 로컬 저장소에 보관한다.
    pub history: Vec<AutomationChangedPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_total: Option<u32>,
}

/// `automation.update`의 상태 동작.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum AutomationAction {
    /// 규칙 전체를 멈춘다.
    Pause,
    /// 규칙을 멈추되 이미 작성 중인 AI 지시는 수동 검토용 초안으로만 받는다.
    PauseForReview,
    /// 다시 돌린다. 사용자 입력으로 멈춘 터미널도 풀린다.
    Resume,
    /// 조건을 기다리지 않고 다음 틱에 한 번 보낸다(쉬는 시간도 건너뛴다). 안전장치는
    /// 그대로라 막히면 보내지 않고 그 이유를 보인다. 실행 중인 규칙만, 정의 교체와 함께
    /// 쓸 수 없다.
    FireNow,
    /// 아직 한 번도 받지 못한 터미널 하나만 다음 틱에 한 번 보낸다 — 받은 터미널에는 다시 보내지
    /// 않는다. 텍스트 규칙(AI가 쓰지 않는 규칙)만, 실행 중인 규칙만 쓸 수 있고 `session_id`가 필요하다.
    /// 이미 받았거나 지금 받을 수 없는(입력 중·예약됨·멈춤·끝) 대상은 거절한다.
    FireUnreceived,
    /// 선택한 터미널의 오래된 AI 초안을 최신 맥락으로 다시 작성한다. `session_id`가 필요하다.
    Regenerate,
    /// AI 작성이 실패한 터미널 하나만 다시 시도한다(안전장치는 유지).
    RetryTarget,
    /// 저장 중 중단한 터미널 하나를 검토한 버전으로 다시 작성한다. session_id와 expected_rule_revision이 필요하다.
    RecomposeEdited,
    /// 같은 버전의 검토를 취소하고 해당 터미널은 멈춰 둔다.
    CancelEdited,
    /// 중단된 대상 하나의 조건 감시만 재개한다. 이전 응답을 전송하지 않는다.
    ResumeInterrupted,
    /// 중단된 차례를 폐기하고 해당 대상은 멈춰 둔다.
    CancelInterrupted,
    /// 멈춘 규칙의 검토용 초안을 한 줄만 입력한다. Enter는 보내지 않는다.
    ApplyDraft,
    /// 이전 적용 기록만 조회한다. 초안 원문이나 PTY 쓰기 권한은 받지 않는다.
    DraftStatus,
    /// 해당 초안만 버린다. 규칙은 계속 멈춰 둔다.
    DiscardDraft,
    /// 선택한 터미널에서 승인 대기 중인 AI 입력을 그대로 본다. `session_id`가 필요하다.
    Approve,
    /// 선택한 터미널의 승인 대기 입력을 버리고 그 차례를 마무리한다. `session_id`가 필요하다.
    Reject,
    /// Enter 없이 남은 AI 부분 입력 한 단계를 입력 줄에서 지운다. `session_id`와 `review_id`가 필요하다.
    Undo,
}

/// `automation.update` params: 상태 동작 또는 정의 교체(둘 다 주면 정의를
/// 바꾼 뒤 동작을 적용한다). 정의를 바꾸면 대상별 진행 상황은 새로 시작한다 —
/// 멈춘 규칙은 멈춘 채로 남고, 끝난 규칙은 다시 돈다.
///
/// - `session_id` — `regenerate`·`retry_target`·`approve`·`reject`·`undo`의 대상 터미널.
/// - `review_id` — 검토·복구 차례 식별자. 승인·거절·되돌리기 또는 승인 대기 중인 입력을 재생성할 때 목록에서 본 값을 보낸다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationUpdateParams {
    pub rule_id: AutomationId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expected_rule_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expected_execution_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<AutomationAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spec: Option<AutomationSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<SessionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feedback: Option<AutomationFeedback>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub risk_confirmed: Option<bool>,
    // 버전이 있는 fire_now 한 번의 UUID. 재전달할 때도, 그 결과를 승인할 때도
    // 같은 키를 보낸다. approve에서는 대상의 기존 영수증과 대조만 한다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub request_id: Option<RequestId>,
    // fire_now를 누를 때 확인한 전송 가능 세션. 생략한 구 클라이언트는 기존 동작을 유지한다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expected_session_ids: Option<Vec<SessionId>>,
    // 수동 실행 대상들의 최신 AI 요청 세대. 설정 버전과 별도로 비교한다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expected_fire_generation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draft_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draft_text: Option<String>,
    // Explicit approval of SHA-256(draft_id + NUL + exact UTF-8 draft_text).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draft_confirmation_sha256: Option<String>,
    // Digest of the exact reviewed edit for draft_status and undo.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draft_apply_key: Option<String>,
    // Last PTY output rendered when the user verified the inserted draft.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draft_output_seq: Option<String>,
}

/// `automation.delete` params.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationDeleteParams {
    pub rule_id: AutomationId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationDeleteResult {
    /// 이미 없던 규칙이면 false(에러가 아니다).
    pub deleted: bool,
}

/// 자동 입력에 저장한 OpenAI 호환 API 연결. 키 값은 데몬에서 내보내지 않는다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationAiConfig {
    /// API 기본 주소(예: `https://api.openai.com/v1`) — 여기에 `/chat/completions`를
    /// 붙여 부른다.
    pub base_url: String,
    /// 모델 id(예: `gpt-4o-mini`).
    pub model: String,
    /// 키가 저장되어 있다(키 없이 부르는 로컬 서버면 false).
    pub has_key: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// `config`는 현재 사용 중인 연결이다. 여러 연결을 지원하는 데몬은 `endpoints`도 보낸다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationAiConfigResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<AutomationAiConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_continuous: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoints: Option<Vec<AutomationAiConfig>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationAiSetMode {
    Create,
    Update,
    Select,
}

/// `automation.ai.set`은 저장한 연결을 활성화한다. 키 생략 시 같은 API 주소의 키만 유지한다.
/// 빈 문자열은 키 삭제를 뜻한다. 구 클라이언트는 mode를 생략해 주소별로 추가·수정한다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationAiSetParams {
    pub base_url: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<AutomationAiSetMode>,
}

/// `automation.ai.clear`에서 주소를 생략하면 현재 사용 중인 연결을 지운다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct AutomationAiClearParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
}

/// `automation.ai.test` result: 저장된 설정으로 짧게 불러 본 결과.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationAiTestResult {
    pub ok: bool,
    /// 실패한 원인, 또는 성공했을 때 AI가 돌려준 짧은 답(사람이 읽는 한 줄).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// 걸린 시간(ms).
    pub elapsed_ms: u64,
}

/// `automation.ai.models` params: 이 주소의 OpenAI 호환 `/models`에서 고를 수 있는 모델을
/// 불러온다(저장하지 않는다). 키를 생략하면 경로까지 같은 API 주소의 키만 쓴다.
/// 빈 문자열이면 키 없이 부른다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationAiModelsParams {
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
}

/// `automation.ai.models` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationAiModelsResult {
    pub ok: bool,
    /// 모델 id(가나다순, 겹친 것 없이). 실패하면 비어 있다.
    #[serde(default)]
    pub models: Vec<String>,
    /// 실패한 원인(사람이 읽는 한 줄).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl AutomationAiModelsParams {
    /// 검증: 주소·키는 `automation.ai.set`과 같은 규칙.
    pub fn validate(&self) -> Result<(), SpecError> {
        validate_ai_url(&self.base_url)?;
        validate_ai_key(self.api_key.as_deref())
    }
}

fn validate_ai_url(url: &str) -> Result<(), SpecError> {
    use limits::*;
    let url = url.trim();
    if url.len() > AI_URL_MAX_BYTES {
        return Err("the API address exceeds 512 bytes");
    }
    let lower = url.to_ascii_lowercase();
    let secure = lower.strip_prefix("https://");
    let plain = lower.strip_prefix("http://");
    if secure.or(plain).is_none_or(str::is_empty) {
        return Err("the API address must start with http:// or https://");
    }
    // 평문 http는 API 키와 터미널 화면 내용을 그대로 보낸다 — 이 머신의
    // 서버(Ollama·LM Studio)로만 허용한다.
    if plain.is_some_and(|rest| !is_loopback_host(rest)) {
        return Err("a plain http:// API address is allowed on this machine only; use https://");
    }
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("the API address must not contain spaces or control characters");
    }
    Ok(())
}

/// 평문 `http://` 주소(`http://` 뒤)의 호스트가 이 머신인가: `localhost`,
/// `127.x.x.x`, `[::1]`.
fn is_loopback_host(rest: &str) -> bool {
    // userinfo가 있으면 마지막 `@` 뒤가 호스트다(`127.0.0.1:x@evil.example`).
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host_port = authority.rsplit('@').next().unwrap_or_default();
    let host = match host_port.strip_prefix('[') {
        Some(bracketed) => bracketed.split_once(']').map_or("", |(host, _)| host),
        None => host_port
            .rsplit_once(':')
            .map_or(host_port, |(host, _)| host),
    };
    if host == "localhost" || host == "::1" {
        return true;
    }
    let octets: Vec<&str> = host.split('.').collect();
    octets.len() == 4
        && octets[0] == "127"
        && octets[1..].iter().all(|part| part.parse::<u8>().is_ok())
}

fn validate_ai_key(key: Option<&str>) -> Result<(), SpecError> {
    if let Some(key) = key {
        if key.len() > limits::AI_KEY_MAX_BYTES {
            return Err("the API key exceeds 4096 bytes");
        }
        if key.chars().any(char::is_control) {
            return Err("the API key must not contain control characters");
        }
    }
    Ok(())
}

impl AutomationAiSetParams {
    /// 검증: 주소는 http(s)로 시작하고 공백·제어 문자가 없다. 모델은 비어 있지 않다.
    pub fn validate(&self) -> Result<(), SpecError> {
        use limits::*;
        validate_ai_url(&self.base_url)?;
        let model = self.model.trim();
        if model.is_empty() {
            return Err("the model is empty");
        }
        if model.len() > AI_MODEL_MAX_BYTES {
            return Err("the model exceeds 200 bytes");
        }
        if model.chars().any(char::is_control) {
            return Err("the model must not contain control characters");
        }
        if self.label.as_deref().is_some_and(|label| {
            label.trim().len() > AI_LABEL_MAX_BYTES || label.chars().any(char::is_control)
        }) {
            return Err("the connection label exceeds 120 bytes or contains control characters");
        }
        if self.mode == Some(AutomationAiSetMode::Select)
            && (self.api_key.is_some() || self.label.is_some())
        {
            return Err("selecting a saved connection cannot change its key or label");
        }
        validate_ai_key(self.api_key.as_deref())
    }
}

/// 필드 상한·정책. 데몬과 UI가 같은 값을 쓴다.
pub mod limits {
    /// 보낼 텍스트 상한(PTY 입력 청크 4 KiB에서 붙여넣기 괄호·변환 여유를 뺐다).
    pub const TEXT_MAX_BYTES: usize = 4_000;
    /// 차례대로 보낼 텍스트 수·합계 상한(저장 JSON 64 KiB 안에 넉넉히 든다).
    pub const MAX_STEPS: usize = 50;
    pub const STEPS_TOTAL_MAX_BYTES: usize = 24_000;
    /// 이름 상한.
    pub const NAME_MAX_BYTES: usize = 80;
    /// 문구(조건·종료) 최소 글자 수 — 한두 글자는 거의 모든 출력에 걸린다.
    pub const PHRASE_MIN_CHARS: usize = 3;
    /// 문구 상한.
    pub const PHRASE_MAX_BYTES: usize = 200;
    /// 반복 간격 하한·상한.
    pub const MIN_INTERVAL_MS: u64 = 10_000;
    pub const MAX_INTERVAL_MS: u64 = 7 * 24 * 60 * 60 * 1_000;
    /// 무출력 시간 하한·상한.
    pub const MIN_QUIET_MS: u64 = 10_000;
    pub const MAX_QUIET_MS: u64 = 24 * 60 * 60 * 1_000;
    /// 터미널당 최대 실행 횟수 상한.
    pub const MAX_FIRES: u32 = 10_000;
    /// 진행 없음 한도(연속 횟수) 상한.
    pub const MAX_STALL_LIMIT: u32 = 20;
    /// 옛 설정 "다시 시작까지"의 기본값 — 앱이 새 규칙에 그대로 적는다(데몬은 쓰지 않는다).
    pub const DEFAULT_RESUME_AFTER_INPUT_MS: u64 = 2 * 60 * 1_000;
    /// 고른 터미널 수 상한.
    pub const MAX_TARGETS: usize = 64;
    /// AI CLI 필터 항목 수·이름 길이 상한.
    pub const MAX_AGENTS: usize = 8;
    pub const AGENT_NAME_MAX: usize = 32;
    /// 동시에 살아 있는(active·paused) 규칙 수 상한.
    pub const MAX_LIVE_RULES: usize = 32;
    /// 끝난 규칙을 남겨 두는 수(넘으면 오래된 것부터 지운다).
    pub const KEEP_ENDED_RULES: usize = 30;
    /// 최근 변화 기록 수.
    pub const HISTORY_RETAINED: usize = 1_000;
    /// 이벤트·기록에 싣는 텍스트 상한(바이트, 문자 경계에서 자른다).
    pub const EVENT_TEXT_MAX: usize = TEXT_MAX_BYTES;
    /// 이유를 풀어 쓴 한 줄의 상한(바이트, 문자 경계에서 자른다).
    pub const DETAIL_MAX: usize = 300;
    /// 사람이 검토하는 본문(검토 대기 제안·줄별 편집)의 전송 상한. 자동 입력 경로에는
    /// 상한이 없지만, 검토 본문은 목록·검토 요청·응답 한 프레임(64 KiB)에 실려야 한다.
    /// 단위는 **JSON으로 인코딩한 바이트**다 — 프레임 상한이 인코딩된 크기 기준이라 `"`·
    /// `\`·`\n`은 2바이트가 되고, 원문 바이트 수로만 재면 32KiB짜리 글도 한 프레임을 넘는다.
    pub const REVIEW_TEXT_MAX_BYTES: usize = 32 * 1024;
    /// AI에게 맡기는 목표 상한.
    pub const GOAL_MAX_BYTES: usize = 4_000;
    /// AI 연결의 주소·모델·키 상한.
    pub const AI_URL_MAX_BYTES: usize = 512;
    pub const AI_LABEL_MAX_BYTES: usize = 120;
    pub const AI_MODEL_MAX_BYTES: usize = 200;
    pub const AI_KEY_MAX_BYTES: usize = 4_096;
}

/// 계약 검증 실패(사람이 읽는 영어 한 줄 — RPC 오류 메시지로 간다).
pub type SpecError = &'static str;

impl AutomationSpec {
    /// FULL ACCESS also submits rules saved as insert-only by earlier clients.
    pub fn commits_enabled(&self) -> bool {
        let full = self.full_access == Some(true);
        (self.submit || full)
            && self.trigger != AutomationTrigger::ManualContext
            && self
                .writer
                .as_ref()
                .is_some_and(|w| w.suggest_commits.unwrap_or(full))
    }

    pub fn uses_call_budget(&self) -> bool {
        self.writer.is_some() && self.full_access != Some(true)
    }

    /// 무제한 AI 규칙은 저장된 정의에 예전 횟수 상한이 남아 있어도 계속 실행한다.
    pub fn effective_max_fires(&self) -> Option<u32> {
        if self
            .writer
            .as_ref()
            .is_some_and(|writer| writer.continuous == Some(true))
        {
            None
        } else {
            self.max_fires
        }
    }

    /// 검증: 길이·범위·문자 집합. 잘라내지 않고 통째로 거절한다.
    pub fn validate(&self) -> Result<(), SpecError> {
        use limits::*;
        if self.name.len() > NAME_MAX_BYTES {
            return Err("name exceeds 80 bytes");
        }
        if self.name.chars().any(char::is_control) {
            return Err("name must not contain control characters");
        }
        match &self.target {
            AutomationTarget::Sessions { session_ids } => {
                if session_ids.is_empty() {
                    return Err("pick at least one terminal");
                }
                if session_ids.len() > MAX_TARGETS {
                    return Err("too many terminals (max 64)");
                }
                for (i, id) in session_ids.iter().enumerate() {
                    if session_ids[..i].contains(id) {
                        return Err("duplicate terminal in the target list");
                    }
                }
            }
            AutomationTarget::All => {}
        }
        if let Some(agents) = &self.agents {
            if agents.len() > MAX_AGENTS {
                return Err("too many AI CLI names (max 8)");
            }
            for agent in agents {
                if agent.is_empty()
                    || agent.len() > AGENT_NAME_MAX
                    || !agent.bytes().all(|b| {
                        b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_'
                    })
                {
                    return Err("AI CLI names must be 1..=32 [a-z0-9_-] chars");
                }
            }
        }
        if let Some(steps) = &self.steps {
            if steps.is_empty() || steps.len() > MAX_STEPS {
                return Err("steps must have 1..=50 entries");
            }
            if !self.text.is_empty() {
                return Err("use either text or steps, not both");
            }
            let mut total = 0usize;
            for step in steps {
                if step.trim().is_empty() {
                    return Err("a step is empty");
                }
                if step.len() > TEXT_MAX_BYTES {
                    return Err("a step exceeds 4000 bytes");
                }
                if step.contains('\0') {
                    return Err("steps must not contain NUL");
                }
                total += step.len();
            }
            if total > STEPS_TOTAL_MAX_BYTES {
                return Err("steps exceed 24000 bytes in total");
            }
        }
        if let Some(writer) = &self.writer {
            if writer.delegate_commits == Some(true)
                && (self.full_access != Some(true) || !self.commits_enabled())
            {
                return Err(
                    "AI commit approval requires full access, commit suggestions and submission",
                );
            }
            if !self.text.is_empty() || self.steps.is_some() {
                return Err("use either a text, steps or an AI writer");
            }
            if writer.goal.trim().is_empty() {
                return Err("the AI goal is empty");
            }
            if writer.goal.len() > GOAL_MAX_BYTES {
                return Err("the AI goal exceeds 4000 bytes");
            }
            if writer.goal.contains('\0') {
                return Err("the AI goal must not contain NUL");
            }
        }
        match &self.trigger {
            AutomationTrigger::Every { interval_ms } => {
                if !(MIN_INTERVAL_MS..=MAX_INTERVAL_MS).contains(interval_ms) {
                    return Err("interval must be between 10 seconds and 7 days");
                }
            }
            AutomationTrigger::Idle { quiet_ms } => {
                if !(MIN_QUIET_MS..=MAX_QUIET_MS).contains(quiet_ms) {
                    return Err("quiet time must be between 10 seconds and 24 hours");
                }
            }
            AutomationTrigger::Output { phrase } => {
                validate_phrase(phrase)?;
                if self
                    .outgoing()
                    .any(|text| contains_ignore_ascii_case(text, phrase))
                {
                    return Err(
                        "the trigger phrase appears in the text itself (it would trigger itself)",
                    );
                }
            }
            AutomationTrigger::ManualContext => {
                if self.writer.is_none() || self.protected != Some(true) {
                    return Err("manual context requires a protected AI writer");
                }
                // 수동 컨텍스트는 사람이 티켓을 고르고 armed하는 흐름이다 — 거기에는
                // "승인 없음"이 들어갈 자리가 없다.
                if self.full_access == Some(true) {
                    return Err("full access cannot be combined with manual context");
                }
            }
            AutomationTrigger::AgentDone => {}
        }
        if self.text.len() > TEXT_MAX_BYTES {
            return Err("text exceeds 4000 bytes");
        }
        if self.text.contains('\0') {
            return Err("text must not contain NUL");
        }
        if self.text.is_empty() && self.steps.is_none() && self.writer.is_none() && !self.submit {
            return Err("text is empty and Enter is off — nothing to send");
        }
        if let Some(stop) = &self.stop_phrase {
            validate_phrase(stop)?;
            if self
                .outgoing()
                .any(|text| contains_ignore_ascii_case(text, stop))
            {
                return Err(
                    "the stop phrase appears in the text itself (the echo would stop the rule)",
                );
            }
        }
        if let Some(max) = self.max_fires {
            if max == 0 || max > MAX_FIRES {
                return Err("max runs must be 1..=10000");
            }
        }
        if let Some(limit) = self.stall_limit {
            if limit == 0 || limit > MAX_STALL_LIMIT {
                return Err("the no-progress limit must be 1..=20");
            }
        }
        if self.end_at_ms == Some(0) {
            return Err("the end time is invalid");
        }
        Ok(())
    }

    /// 보낼 수 있는 텍스트 전부(`steps`가 있으면 그것들, 없으면 `text`).
    pub fn outgoing(&self) -> impl Iterator<Item = &str> {
        let steps = self.steps.as_deref().unwrap_or_default();
        let single = self.steps.is_none().then_some(self.text.as_str());
        steps.iter().map(String::as_str).chain(single)
    }

    /// 한 터미널에 `fires`번 보낸 뒤 다음에 보낼 텍스트. 차례가 다 끝났으면 없음.
    pub fn text_for(&self, fires: u32) -> Option<&str> {
        match &self.steps {
            Some(steps) => steps.get(fires as usize).map(String::as_str),
            None => Some(&self.text),
        }
    }

    /// 차례대로 보내는 규칙이면 그 단계 수.
    pub fn step_count(&self) -> Option<u32> {
        self.steps.as_ref().map(|steps| steps.len() as u32)
    }
}

fn validate_phrase(phrase: &str) -> Result<(), SpecError> {
    use limits::*;
    if phrase.trim().chars().count() < PHRASE_MIN_CHARS {
        return Err("phrases need at least 3 visible characters");
    }
    if phrase.len() > PHRASE_MAX_BYTES {
        return Err("phrase exceeds 200 bytes");
    }
    if phrase.chars().any(char::is_control) {
        return Err("phrase must not contain control characters");
    }
    Ok(())
}

/// ASCII 대소문자를 무시한 부분 문자열 검사(데몬의 출력 매칭과 같은 규칙).
pub fn contains_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    find_ignore_ascii_case(haystack.as_bytes(), needle.as_bytes(), 0).is_some()
}

/// `haystack[from..]`에서 `needle`이 처음 끝나는 바이트 위치(배타). ASCII
/// 대소문자만 접는다 — 한글 등은 그대로 비교한다. 빈 needle은 찾지 않는다.
pub fn find_ignore_ascii_case(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() || from > haystack.len() - needle.len() {
        return None;
    }
    (from..=haystack.len() - needle.len())
        .find(|&start| haystack[start..start + needle.len()].eq_ignore_ascii_case(needle))
        .map(|start| start + needle.len())
}

/// 이벤트·기록용으로 텍스트를 문자 경계에서 자른다(상한 바이트, 자르면 "…").
pub fn clip_for_event(text: &str) -> String {
    clip_to(text, limits::EVENT_TEXT_MAX)
}

/// 이유를 풀어 쓴 한 줄을 문자 경계에서 자른다(상한 [`limits::DETAIL_MAX`], 자르면 "…").
pub fn clip_detail(text: &str) -> String {
    clip_to(text, limits::DETAIL_MAX)
}

fn clip_to(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut end = max.saturating_sub(3);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn field_choices_are_explicit_and_do_not_accept_client_verdicts() {
        use serde_json::{from_value, json};
        let mut req = json!({
            "rule_id": AutomationId::generate(), "session_id": SessionId::generate(), "review_id":"one",
            "action":"apply", "submit":false, "choices":[{"kind":"accept"},{"kind":"edit","text":"ok"},{"kind":"reject"}]
        });
        assert!(from_value::<AutomationFieldRequest>(req.clone()).is_ok());
        req["choices"][2]["text"] = json!("extra");
        assert!(from_value::<AutomationFieldRequest>(req.clone()).is_err());
        req["choices"] = json!([]);
        req["approved"] = json!(true);
        assert!(from_value::<AutomationFieldRequest>(req).is_err());
    }

    #[test]
    fn provider_controls_require_a_revision_and_reject_credential_fields() {
        use serde_json::{from_value, json};
        for action in ["pause", "resume"] {
            assert!(from_value::<AutomationProviderRequest>(json!({"action":action})).is_err());
            assert!(
                from_value::<AutomationProviderRequest>(json!({"action":action,"revision":0}))
                    .is_ok()
            );
        }
        assert!(from_value::<AutomationFallback>(
            json!({"model":"local","base_url":"http://localhost","api_key":"ignored"})
        )
        .is_err());
        let original = json!({"model":"local","base_url":"http://localhost","threshold":"risky"});
        let legacy: AutomationPolicy = from_value(original.clone()).unwrap();
        assert_eq!(serde_json::to_value(legacy).unwrap(), original);
    }

    #[test]
    fn generated_automation_types_have_no_trailing_whitespace() {
        // ts-rs 12는 필드 문서 앞의 줄바꿈에 공백을 붙인다. 필드 설명은 타입 문서에 둔다.
        let cfg = ts_rs::Config::from_env();
        for source in [
            AutomationSpec::export_to_string(&cfg),
            AutomationTargetState::export_to_string(&cfg),
            AutomationWorkProgress::export_to_string(&cfg),
            AutomationWorkStep::export_to_string(&cfg),
            AutomationWorkOutcome::export_to_string(&cfg),
            AutomationUpdateParams::export_to_string(&cfg),
        ] {
            for line in source.unwrap().lines() {
                assert_eq!(line, line.trim_end(), "trailing whitespace in {line:?}");
            }
        }
    }

    fn spec(trigger: AutomationTrigger, text: &str) -> AutomationSpec {
        AutomationSpec {
            name: String::new(),
            priority: None,
            target: AutomationTarget::Sessions {
                session_ids: vec![SessionId::generate()],
            },
            agents: None,
            trigger,
            text: text.into(),
            steps: None,
            writer: None,
            submit: true,
            stop_phrase: None,
            max_fires: None,
            stall_limit: None,
            end_at_ms: None,
            protected: None,
            full_access: None,
            pause_on_user_input: true,
            resume_after_input_ms: None,
        }
    }

    #[test]
    fn steps_are_sent_in_order_and_checked_like_the_text() {
        let mut s = spec(AutomationTrigger::AgentDone, "");
        s.steps = Some(vec![
            "Implement the parser".into(),
            "Write tests\nfor it".into(),
        ]);
        assert!(s.validate().is_ok());
        assert_eq!(s.text_for(0), Some("Implement the parser"));
        assert_eq!(s.text_for(1), Some("Write tests\nfor it"));
        assert_eq!(s.text_for(2), None, "다 보냈다");
        assert_eq!(s.step_count(), Some(2));
        let json = serde_json::to_string(&s).unwrap();
        assert!(
            json.contains("\"steps\":[\"Implement the parser\""),
            "{json}"
        );
        assert_eq!(serde_json::from_str::<AutomationSpec>(&json).unwrap(), s);

        // 텍스트 하나는 되풀이한다(단계 없음은 필드도 없다).
        let single = spec(AutomationTrigger::AgentDone, "continue");
        assert_eq!(single.text_for(500), Some("continue"));
        assert_eq!(single.step_count(), None);
        assert!(!serde_json::to_string(&single).unwrap().contains("steps"));

        let invalid = |steps: Vec<String>, text: &str| {
            let mut s = spec(AutomationTrigger::AgentDone, text);
            s.steps = Some(steps);
            s.validate().unwrap_err()
        };
        assert_eq!(invalid(vec![], ""), "steps must have 1..=50 entries");
        assert_eq!(
            invalid(vec!["x".into(); 51], ""),
            "steps must have 1..=50 entries"
        );
        assert_eq!(
            invalid(vec!["a".into()], "continue"),
            "use either text or steps, not both"
        );
        assert_eq!(
            invalid(vec!["a".into(), "  \n".into()], ""),
            "a step is empty"
        );
        assert_eq!(
            invalid(vec!["a".repeat(4_001)], ""),
            "a step exceeds 4000 bytes"
        );
        assert_eq!(
            invalid(vec!["a\0b".into()], ""),
            "steps must not contain NUL"
        );
        assert_eq!(
            invalid(vec!["a".repeat(4_000); 7], ""),
            "steps exceed 24000 bytes in total"
        );
        // Enter를 끄고도 단계마다 보낼 글자가 있다.
        let mut typed = spec(AutomationTrigger::AgentDone, "");
        typed.steps = Some(vec!["draft".into()]);
        typed.submit = false;
        assert!(typed.validate().is_ok());

        // 조건 문구·멈춤 문구가 어느 단계에 들어 있어도 자기를 부른다.
        let mut echo = spec(
            AutomationTrigger::Output {
                phrase: "Tests passed".into(),
            },
            "",
        );
        echo.steps = Some(vec!["next".into(), "say tests passed".into()]);
        assert!(echo.validate().unwrap_err().contains("trigger phrase"));
        let mut stop = spec(AutomationTrigger::AgentDone, "");
        stop.steps = Some(vec!["print ALL DONE".into()]);
        stop.stop_phrase = Some("all done".into());
        assert!(stop.validate().unwrap_err().contains("stop phrase"));
    }

    #[test]
    fn full_access_delegates_local_commits_even_for_legacy_rules() {
        let mut rule = spec(AutomationTrigger::AgentDone, "");
        rule.writer = Some(serde_json::from_str(r#"{"goal":"parser"}"#).unwrap());
        assert!(!rule.commits_enabled());
        assert!(rule.uses_call_budget());
        rule.full_access = Some(true);
        rule.submit = false;
        assert!(rule.validate().is_ok());
        assert!(rule.commits_enabled());
        assert!(!rule.uses_call_budget());
        rule.writer.as_mut().unwrap().delegate_commits = Some(false);
        assert!(rule.commits_enabled());
        rule.writer.as_mut().unwrap().delegate_commits = Some(true);
        assert!(rule.validate().is_ok());
        rule.submit = true;
        rule.writer.as_mut().unwrap().suggest_commits = Some(true);
        rule.full_access = None;
        assert!(rule.validate().is_err());
        rule.full_access = Some(true);
        rule.writer.as_mut().unwrap().suggest_commits = Some(false);
        assert!(!rule.commits_enabled());
        assert!(rule.validate().is_err());
    }

    #[test]
    fn an_ai_writer_replaces_the_text_and_needs_a_goal() {
        let mut s = spec(AutomationTrigger::AgentDone, "");
        s.writer = Some(AutomationWriter {
            suggest_commits: None,
            delegate_commits: None,
            policy: None,
            goal: "Finish the parser and make the tests pass".into(),
            continuous: None,
        });
        assert!(s.validate().is_ok());
        let json = serde_json::to_string(&s).unwrap();
        assert!(
            json.contains(r#""writer":{"goal":"Finish the parser"#),
            "{json}"
        );
        assert_eq!(serde_json::from_str::<AutomationSpec>(&json).unwrap(), s);
        // 보낼 글이 없어도(AI가 쓴다) Enter를 끈 규칙이 된다.
        s.submit = false;
        assert!(s.validate().is_ok());

        let invalid = |edit: &dyn Fn(&mut AutomationSpec)| {
            let mut s = spec(AutomationTrigger::AgentDone, "");
            s.writer = Some(AutomationWriter {
                suggest_commits: None,
                delegate_commits: None,
                policy: None,
                goal: "Keep going".into(),
                continuous: None,
            });
            edit(&mut s);
            s.validate().unwrap_err()
        };
        assert_eq!(
            invalid(&|s| s.text = "continue".into()),
            "use either a text, steps or an AI writer"
        );
        assert_eq!(
            invalid(&|s| s.steps = Some(vec!["one".into()])),
            "use either a text, steps or an AI writer"
        );
        assert_eq!(
            invalid(&|s| s.writer.as_mut().unwrap().goal = "  \n ".into()),
            "the AI goal is empty"
        );
        assert_eq!(
            invalid(&|s| s.writer.as_mut().unwrap().goal = "x".repeat(4_001)),
            "the AI goal exceeds 4000 bytes"
        );
        assert_eq!(
            invalid(&|s| s.writer.as_mut().unwrap().goal = "a\0b".into()),
            "the AI goal must not contain NUL"
        );
    }

    #[test]
    fn ai_connection_settings_are_checked_before_they_are_saved() {
        let params = |base_url: &str, model: &str, api_key: Option<&str>| AutomationAiSetParams {
            base_url: base_url.into(),
            model: model.into(),
            api_key: api_key.map(str::to_string),
            label: None,
            mode: None,
        };
        assert!(
            params("https://api.openai.com/v1", "gpt-4o-mini", Some("sk-x"))
                .validate()
                .is_ok()
        );
        assert!(params("http://127.0.0.1:11434/v1", "llama3", None)
            .validate()
            .is_ok());
        assert!(params(" HTTPS://example.com/v1 ", " m ", Some(""))
            .validate()
            .is_ok());
        let error = |p: AutomationAiSetParams| p.validate().unwrap_err();
        assert_eq!(
            error(params("ftp://example.com", "m", None)),
            "the API address must start with http:// or https://"
        );
        assert_eq!(
            error(params("https://", "m", None)),
            "the API address must start with http:// or https://"
        );
        assert_eq!(
            error(params("https://exa mple.com", "m", None)),
            "the API address must not contain spaces or control characters"
        );
        assert_eq!(
            error(params(&format!("https://{}", "a".repeat(512)), "m", None)),
            "the API address exceeds 512 bytes"
        );
        assert_eq!(
            error(params("https://example.com", "  ", None)),
            "the model is empty"
        );
        assert_eq!(
            error(params("https://example.com", "m\nx", None)),
            "the model must not contain control characters"
        );
        assert_eq!(
            error(params("https://example.com", "m", Some("sk-\n"))),
            "the API key must not contain control characters"
        );
        assert_eq!(
            error(params("https://example.com", "m", Some(&"k".repeat(4_097)))),
            "the API key exceeds 4096 bytes"
        );
        // 평문 http는 이 머신의 서버로만 — 다른 곳이면 키와 화면 내용이 그대로 간다.
        for local in [
            "http://localhost:1234/v1",
            "HTTP://LOCALHOST/v1",
            "http://127.0.0.1:11434/v1",
            "http://127.1.2.3",
            "http://[::1]:8080/v1",
        ] {
            assert!(params(local, "m", None).validate().is_ok(), "{local}");
        }
        for remote in [
            "http://example.com/v1",
            "http://api.openai.com/v1",
            "http://127.0.0.1.evil.example/v1",
            "http://127.0.0.1:9@evil.example/v1",
            "http://evil.example@127.0.0.1:9@evil.example",
            "http://[::1.evil.example]/v1",
            "http://[::]/v1",
            "http://192.168.0.2:11434/v1",
            "http://0.0.0.0:11434/v1",
        ] {
            assert_eq!(
                error(params(remote, "m", None)),
                "a plain http:// API address is allowed on this machine only; use https://",
                "{remote}"
            );
        }
        // 키는 응답에 실리지 않는다 — 결과 타입에는 키 필드가 없다.
        let result = AutomationAiConfigResult {
            supports_continuous: Some(true),
            endpoints: Some(vec![]),
            config: Some(AutomationAiConfig {
                base_url: "https://api.openai.com/v1".into(),
                model: "gpt-4o-mini".into(),
                has_key: true,
                label: None,
            }),
        };
        let json = serde_json::to_string(&result).unwrap();
        assert!(!json.contains("api_key"), "{json}");
        let legacy: AutomationAiConfigResult = serde_json::from_str("{}").unwrap();
        assert_eq!(legacy.supports_continuous, None);
        assert_eq!(serde_json::to_string(&legacy).unwrap(), "{}");
    }

    #[test]
    fn spec_round_trips_with_tagged_target_and_trigger() {
        let mut s = spec(AutomationTrigger::Idle { quiet_ms: 600_000 }, "continue");
        s.target = AutomationTarget::All;
        s.agents = Some(vec!["claude".into()]);
        s.stop_phrase = Some("ALL DONE".into());
        s.max_fires = Some(20);
        let json = serde_json::to_string(&s).unwrap();
        assert!(json.contains("\"target\":{\"kind\":\"all\"}"), "{json}");
        assert!(
            json.contains("\"trigger\":{\"kind\":\"idle\",\"quiet_ms\":600000}"),
            "{json}"
        );
        let back: AutomationSpec = serde_json::from_str(&json).unwrap();
        assert_eq!(back, s);
        assert!(back.validate().is_ok());
    }

    #[test]
    fn agent_done_trigger_is_a_bare_kind_on_the_wire() {
        let s = spec(AutomationTrigger::AgentDone, "continue");
        let json = serde_json::to_string(&s).unwrap();
        assert!(
            json.contains("\"trigger\":{\"kind\":\"agent_done\"}"),
            "{json}"
        );
        let back: AutomationSpec = serde_json::from_str(&json).unwrap();
        assert_eq!(back.trigger, AutomationTrigger::AgentDone);
        assert!(back.validate().is_ok());
        // 텍스트가 무엇이든(조건 문구가 없으니) 자기 발동은 없다.
        assert!(spec(AutomationTrigger::AgentDone, "").validate().is_ok());
    }

    #[test]
    fn optional_fields_may_be_missing_on_the_wire() {
        let id = SessionId::generate();
        let json = format!(
            r#"{{"target":{{"kind":"sessions","session_ids":["{id}"]}},"trigger":{{"kind":"every","interval_ms":60000}},"text":"git pull","submit":true}}"#
        );
        let s: AutomationSpec = serde_json::from_str(&json).unwrap();
        assert_eq!(s.name, "");
        assert_eq!(s.agents, None);
        assert_eq!(s.protected, None, "기존 규칙은 직접 전송을 유지한다");
        assert!(!s.pause_on_user_input);
        assert!(s.validate().is_ok());
    }

    /// 옛 설정(직접 입력하면 멈춤·다시 시작)이 든 저장본은 예전 범위 밖의 값이어도 읽히고, 다시 쓸 때 그대로
    /// 남는다(이전 버전이 읽어도 같다).
    #[test]
    fn legacy_input_pause_fields_are_read_and_kept() {
        let id = SessionId::generate();
        let json = format!(
            r#"{{"target":{{"kind":"sessions","session_ids":["{id}"]}},"trigger":{{"kind":"agent_done"}},"text":"continue","submit":true,"pause_on_user_input":true,"resume_after_input_ms":5}}"#
        );
        let s: AutomationSpec = serde_json::from_str(&json).unwrap();
        assert!(s.validate().is_ok());
        let back = serde_json::to_value(&s).unwrap();
        assert_eq!(back["pause_on_user_input"], true);
        assert_eq!(back["resume_after_input_ms"], 5);
    }

    #[test]
    fn validate_rejects_out_of_range_triggers() {
        let too_fast = spec(AutomationTrigger::Every { interval_ms: 9_999 }, "ls");
        assert!(too_fast.validate().is_err());
        let too_slow = spec(
            AutomationTrigger::Every {
                interval_ms: limits::MAX_INTERVAL_MS + 1,
            },
            "ls",
        );
        assert!(too_slow.validate().is_err());
        assert!(spec(AutomationTrigger::Idle { quiet_ms: 5_000 }, "ls")
            .validate()
            .is_err());
        assert!(spec(AutomationTrigger::Idle { quiet_ms: 10_000 }, "ls")
            .validate()
            .is_ok());
        assert!(spec(
            AutomationTrigger::Output {
                phrase: "ok".into()
            },
            "ls"
        )
        .validate()
        .is_err());
        assert!(spec(
            AutomationTrigger::Output {
                phrase: "Tests passed".into()
            },
            "git push"
        )
        .validate()
        .is_ok());
    }

    #[test]
    fn validate_rejects_self_triggering_and_self_stopping_text() {
        let looping = spec(
            AutomationTrigger::Output {
                phrase: "continue".into(),
            },
            "please CONTINUE",
        );
        assert!(looping.validate().is_err());
        let mut stopping = spec(
            AutomationTrigger::Idle { quiet_ms: 60_000 },
            "work until ALL DONE",
        );
        stopping.stop_phrase = Some("all done".into());
        assert!(stopping.validate().is_err());
        stopping.stop_phrase = Some("FINISHED-OK".into());
        assert!(stopping.validate().is_ok());
    }

    #[test]
    fn validate_rejects_empty_text_without_enter_and_bad_limits() {
        let mut s = spec(AutomationTrigger::Idle { quiet_ms: 60_000 }, "");
        assert!(s.validate().is_ok(), "Enter only is allowed");
        s.submit = false;
        assert!(s.validate().is_err());
        let mut s = spec(AutomationTrigger::Idle { quiet_ms: 60_000 }, "x");
        s.max_fires = Some(0);
        assert!(s.validate().is_err());
        s.max_fires = Some(limits::MAX_FIRES + 1);
        assert!(s.validate().is_err());
        s.max_fires = Some(3);
        assert!(s.validate().is_ok());
        // 옛 설정 "다시 시작까지"는 어떤 값이든 받는다 — 쓰지 않으니 막을 까닭이 없다.
        for legacy in [Some(0), Some(5), Some(u64::MAX), None] {
            s.resume_after_input_ms = legacy;
            assert!(s.validate().is_ok(), "{legacy:?}");
        }
        s.stall_limit = Some(0);
        assert_eq!(
            s.validate().unwrap_err(),
            "the no-progress limit must be 1..=20"
        );
        s.stall_limit = Some(limits::MAX_STALL_LIMIT + 1);
        assert!(s.validate().is_err());
        s.stall_limit = Some(3);
        assert!(s.validate().is_ok());
        s.end_at_ms = Some(0);
        assert_eq!(s.validate().unwrap_err(), "the end time is invalid");
        s.end_at_ms = Some(1_900_000_000_000);
        assert!(s.validate().is_ok());
        s.text = "x".repeat(limits::TEXT_MAX_BYTES + 1);
        assert!(s.validate().is_err());
        s.text = "a\0b".into();
        assert!(s.validate().is_err());
    }

    #[test]
    fn validate_rejects_bad_targets_and_agent_names() {
        let id = SessionId::generate();
        let mut s = spec(AutomationTrigger::Idle { quiet_ms: 60_000 }, "x");
        s.target = AutomationTarget::Sessions {
            session_ids: vec![],
        };
        assert!(s.validate().is_err());
        s.target = AutomationTarget::Sessions {
            session_ids: vec![id.clone(), id],
        };
        assert!(s.validate().is_err());
        s.target = AutomationTarget::All;
        s.agents = Some(vec!["Claude".into()]);
        assert!(s.validate().is_err());
        s.agents = Some(vec![]);
        assert!(s.validate().is_ok(), "empty list = any AI CLI");
        s.agents = Some(vec!["claude".into(), "codex".into(), "kimi-code".into()]);
        assert!(s.validate().is_ok());
    }

    #[test]
    fn find_ignore_ascii_case_returns_the_match_end() {
        assert_eq!(
            find_ignore_ascii_case(b"xx ALL done yy", b"all DONE", 0),
            Some(11)
        );
        assert_eq!(
            find_ignore_ascii_case(b"xx ALL done yy", b"all DONE", 4),
            None
        );
        assert_eq!(find_ignore_ascii_case(b"ab", b"abc", 0), None);
        assert_eq!(find_ignore_ascii_case(b"abc", b"", 0), None);
        assert!(contains_ignore_ascii_case("완료: ALL DONE", "all done"));
        assert!(!contains_ignore_ascii_case("완료", "ALL DONE"));
    }

    #[test]
    fn clip_for_event_respects_char_boundaries() {
        let long = "가".repeat(2_000);
        let clipped = clip_for_event(&long);
        assert!(clipped.len() <= limits::EVENT_TEXT_MAX);
        assert!(clipped.ends_with('…'));
        assert_eq!(clip_for_event("short"), "short");
    }

    #[test]
    fn safety_policy_does_not_accept_untrusted_scores_or_unsafe_auto() {
        let old =
            serde_json::json!({"base_url":"http://localhost","model":"local","threshold":"risky"});
        let policy: AutomationPolicy = serde_json::from_value(old.clone()).unwrap();
        assert_eq!(serde_json::to_value(policy).unwrap(), old);
        let mut raw = serde_json::json!({"low":"auto","medium":"preview","high":"approve","min_confidence":80});
        let read = |p| serde_json::from_value::<AutomationSafetyPolicy>(p);
        assert!(read(raw.clone()).unwrap().valid());
        raw["high"] = "auto".into();
        assert!(!read(raw.clone()).unwrap().valid());
        raw["high"] = "block".into();
        raw["min_confidence"] = 69.into();
        assert!(!read(raw.clone()).unwrap().valid());
        raw["confidence"] = 100.into();
        assert!(read(raw).is_err());
    }

    #[test]
    fn enums_serialize_snake_case() {
        assert_eq!(
            serde_json::to_string(&AutomationAction::ResumeInterrupted).unwrap(),
            "\"resume_interrupted\""
        );
        assert_eq!(
            serde_json::to_string(&AutomationAction::CancelInterrupted).unwrap(),
            "\"cancel_interrupted\""
        );
        assert_eq!(
            serde_json::to_string(&AutomationChange::TargetDone).unwrap(),
            "\"target_done\""
        );
        assert_eq!(
            serde_json::to_string(&AutomationTargetPhase::Held).unwrap(),
            "\"held\""
        );
        assert_eq!(
            serde_json::to_string(&AutomationStatus::Ended).unwrap(),
            "\"ended\""
        );
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationCondition {
    Starting,
    Ready,
    RestoreFailed,
    Stalled,
    AuditBlocked,
    Stopping,
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct AutomationHealth {
    pub live: bool,
    pub ready: bool,
    pub condition: AutomationCondition,
    pub last_tick_age_ms: Option<u64>,
    pub history_pending: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationFault {
    Request,
    Conflict,
    Storage,
    Authentication,
    Provider,
    RateLimit,
    Timeout,
    Partial,
    Terminal,
    Internal,
}

#[derive(Debug, Clone, Serialize, TS)]
#[ts(export)]
pub struct AutomationIncident {
    pub at_ms: u64,
    pub correlation_id: String,
    pub operation: String,
    pub fault: AutomationFault,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, TS)]
#[ts(export)]
pub struct AutomationMetrics {
    pub attempts: u64,
    pub sent: u64,
    pub rejected: u64,
    pub failed: u64,
    pub held: u64,
    pub in_flight: u32,
    pub job_p95_ms: Option<u64>,
    pub rpc_calls: u64,
    pub rpc_rejected: u64,
    pub rpc_failed: u64,
    pub rpc_p95_ms: Option<u64>,
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct AutomationDiagnostics {
    pub health: AutomationHealth,
    pub metrics: AutomationMetrics,
    pub recent: Vec<AutomationIncident>,
    pub uptime_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationThreshold {
    Risky,
    Submit,
    Always,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct AutomationPolicy {
    pub base_url: String,
    pub model: String,
    pub threshold: AutomationThreshold,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety: Option<AutomationSafetyPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback: Option<AutomationFallback>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_secs: Option<u16>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct AutomationFallback {
    pub base_url: String,
    pub model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
#[ts(export)]
pub enum AutomationProviderRequest {
    Read {},
    Pause { revision: u32 },
    Resume { revision: u32 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationProviderOutcome {
    Started,
    Success,
    Timeout,
    Unavailable,
    RateLimit,
    Authentication,
    Rejected,
    InvalidResponse,
    CircuitOpen,
    Cancelled,
    Paused,
    Resumed,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationProviderEvent {
    pub at_ms: u64,
    pub correlation_id: String,
    pub request_id: String,
    pub provider_id: Option<String>,
    pub fallback: bool,
    pub attempt: u8,
    pub elapsed_ms: u64,
    pub outcome: AutomationProviderOutcome,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationProviderMetrics {
    pub provider_id: String,
    pub label: String,
    pub requests: u64,
    pub errors: u64,
    pub elapsed_ms: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub token_samples: u64,
    pub cost_microusd: u64,
    pub cost_samples: u64,
    pub consecutive_failures: u32,
    pub open_until_ms: Option<u64>,
    pub last_outcome: Option<AutomationProviderOutcome>,
    pub in_flight: u32,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationProviderReport {
    pub revision: u32,
    pub paused: bool,
    pub providers: Vec<AutomationProviderMetrics>,
    pub recent: Vec<AutomationProviderEvent>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct AutomationSafetyPolicy {
    pub min_confidence: u8,
    pub low: AutomationDisposition,
    pub medium: AutomationDisposition,
    pub high: AutomationDisposition,
}

impl AutomationSafetyPolicy {
    pub fn valid(self) -> bool {
        (70..=95).contains(&self.min_confidence)
            && self.medium != AutomationDisposition::Auto
            && self.high != AutomationDisposition::Auto
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationDisposition {
    Auto,
    Preview,
    Approve,
    Block,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationFieldRisk {
    Low,
    Medium,
    High,
    Sensitive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationSafetyReason {
    Policy,
    Sensitive,
    HighRisk,
    LowConfidence,
    Threshold,
    Duplicate,
    Interrupted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationSafetyDecision {
    pub risk: AutomationFieldRisk,
    pub action: AutomationDisposition,
    pub reason: AutomationSafetyReason,
    pub confidence: u8,
    pub min_confidence: u8,
    pub successes: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationVersionStage {
    Draft,
    Validated,
    Compared,
    Approved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationVersionAction {
    Read,
    Save,
    Validate,
    Compare,
    Approve,
    Publish,
    Rollback,
    Discard,
    Canary,
    Stop,
    Promote,
    Revert,
}

#[derive(Debug, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct AutomationVersionRequest {
    pub action: AutomationVersionAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule_id: Option<AutomationId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spec: Option<AutomationSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<AutomationRolloutPlan>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationPublication {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<AutomationRolloutDecision>,
    pub version: u32,
    pub published_at_ms: u64,
    pub approved_at_ms: Option<u64>,
    pub rollback_from: Option<u32>,
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct AutomationVersions {
    pub rule_id: Option<AutomationId>,
    pub revision: String,
    pub current: Option<AutomationSpec>,
    pub draft: Option<AutomationSpec>,
    pub stage: Option<AutomationVersionStage>,
    pub rollback_from: Option<u32>,
    pub stale: bool,
    pub history: Vec<AutomationPublication>,
    pub active_version: Option<u32>,
    pub rollout: Option<AutomationRollout>,
    pub candidate_policy: Option<AutomationPolicy>,
    pub metrics: Vec<AutomationVersionMetrics>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct AutomationRolloutPlan {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto: Option<AutomationRolloutPolicy>,
    pub sessions: Vec<SessionId>,
    pub observe_seconds: u32,
    pub max_errors: u32,
    pub max_rejections: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationRolloutPhase {
    Observing,
    Stopped,
    Promoted,
    RolledBack,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationRollout {
    pub plan: AutomationRolloutPlan,
    pub stable: u32,
    pub candidate: u32,
    pub phase: AutomationRolloutPhase,
    pub started_at_ms: u64,
    pub changed_at_ms: u64,
    pub stop_reason: Option<String>,
    pub ready: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationVersionMetrics {
    pub version: u32,
    pub executed: u32,
    pub errors: u32,
    pub approved: u32,
    pub rejected: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct AutomationRolloutPolicy {
    pub min_samples: u32,
    pub min_approval_pct: u32,
    pub max_error_pct: u32,
    pub max_rejection_pct: u32,
    pub max_approval_drop_pp: u32,
    pub max_error_increase_pp: u32,
    pub max_rejection_increase_pp: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationRolloutReason {
    Observing,
    Samples,
    Outcomes,
    Pending,
    Paused,
    Retry,
    Passed,
    Approval,
    Error,
    Rejection,
    ControlApproval,
    ControlError,
    ControlRejection,
    Errors,
    Rejections,
    Manual,
    Restart,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AutomationRolloutDecision {
    pub policy: AutomationRolloutPolicy,
    pub observe_seconds: u32,
    pub elapsed_seconds: u32,
    pub max_errors: u32,
    pub max_rejections: u32,
    pub candidate: AutomationVersionMetrics,
    pub control: AutomationVersionMetrics,
    pub reason: AutomationRolloutReason,
    pub phase: AutomationRolloutPhase,
    pub at_ms: u64,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationFieldAction {
    Preview,
    Apply,
    Undo,
}

#[derive(Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
#[ts(export)]
pub enum AutomationFieldChoice {
    Accept {},
    Edit { text: String },
    Reject {},
}

#[derive(Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct AutomationFieldRequest {
    pub rule_id: AutomationId,
    pub session_id: SessionId,
    pub review_id: String,
    pub action: AutomationFieldAction,
    pub choices: Vec<AutomationFieldChoice>,
    pub submit: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationFieldDecision {
    Accepted,
    Edited,
    Rejected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AutomationFieldIssue {
    Empty,
    Format,
    Length,
    Sensitive,
    Trigger,
    Submit,
    Policy,
}

#[derive(Serialize, TS)]
#[ts(export)]
pub struct AutomationFieldResult {
    pub bytes: u32,
    pub issue: Option<AutomationFieldIssue>,
    pub confidence: u8,
    pub accepted: u32,
    pub misses: u32,
}

#[derive(Serialize, TS)]
#[ts(export)]
pub struct AutomationFieldReport {
    pub rows: Vec<AutomationFieldResult>,
    pub text: Option<String>,
    pub bytes: u32,
    pub limit: u32,
    pub submit: bool,
    pub issue: Option<AutomationFieldIssue>,
    pub confirmation: bool,
}
