use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ids::{SessionId, U64String};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum SummaryStatus {
    Working,
    WaitingInput,
    Done,
    Error,
    Idle,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SummaryConfig {
    pub enabled: bool,
    pub interval_min: u32,
    pub max_calls_per_hour: u32,
}

impl Default for SummaryConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            interval_min: 10,
            max_calls_per_hour: 12,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SummaryRecord {
    pub session_id: SessionId,
    pub enabled: bool,
    pub status: SummaryStatus,
    pub summary: String,
    pub needs_attention: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested_input: Option<String>,
    /// Journal seq whose output produced this summary/draft.
    pub source_seq: U64String,
    pub updated_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// True when the session has output newer than source_seq.
    pub stale: bool,
}

impl SummaryRecord {
    pub fn empty(session_id: SessionId) -> Self {
        Self {
            session_id,
            enabled: false,
            status: SummaryStatus::Idle,
            summary: String::new(),
            needs_attention: false,
            suggested_input: None,
            source_seq: U64String::new(0).expect("zero"),
            updated_at_ms: 0,
            error: None,
            stale: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SummarySetParams {
    pub session_id: SessionId,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, Default)]
#[ts(export)]
pub struct SummaryListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_ids: Option<Vec<SessionId>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SummaryListResult {
    pub items: Vec<SummaryRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SummaryRunNowParams {
    pub session_id: SessionId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SummaryUpdatedPayload {
    pub record: SummaryRecord,
}
