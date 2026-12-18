//! One-shot approvals. The client can select sources but never supply messages or an endpoint.
use crate::ids::{AutomationId, SessionId};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Explicitly selected local editor snapshot, never a path to open on disk.
#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(deny_unknown_fields)]
pub struct ContextEditorFile {
    pub name: String,
    pub text: String,
}

#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum AutomationContextRequest {
    Preview {
        rule_id: AutomationId,
        revision: String,
        session_id: SessionId,
        // Ephemeral window ID and monotonic preview sequence. Older clients omit both.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        request_order: Option<(uuid::Uuid, u32)>,
        output: bool,
        documents: Vec<String>,
        files: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        editor: Option<ContextEditorFile>,
        input_rate: f64,
        output_rate: f64,
    },
    Approve {
        ticket: String,
    },
    Cancel {
        ticket: String,
    },
    Status {
        ticket: String,
    },
}

#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ContextSource {
    pub label: String,
    pub bytes: u32,
    pub truncated: bool,
    pub masked: bool,
}

#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum ContextStatus {
    Ready,
    Queued,
    Sending,
    Completed,
    Cancelled,
    Failed,
    Expired,
}

#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AutomationContextResult {
    Preview {
        ticket: String,
        provider: String,
        model: String,
        sources: Vec<ContextSource>,
        system: String,
        user: String,
        input_tokens: u32,
        output_tokens: u32,
        cost_usd: f64,
        expires_in_seconds: u32,
    },
    Status {
        status: ContextStatus,
        // Safe failure category for this ticket. Never includes a provider response.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        reason_code: Option<String>,
    },
}

#[test]
fn manual_trigger_requires_a_protected_writer() {
    use crate::automation::AutomationSpec;
    let mut value = serde_json::json!({
        "target":{"kind":"all"},"trigger":{"kind":"manual_context"},
        "text":"","submit":true,"protected":true,"writer":{"goal":"Review"}
    });
    let check = |v: &serde_json::Value| {
        serde_json::from_value::<AutomationSpec>(v.clone())
            .unwrap()
            .validate()
            .is_ok()
    };
    assert!(check(&value));
    value["protected"] = false.into();
    assert!(!check(&value));
    value["protected"] = true.into();
    value["writer"] = serde_json::Value::Null;
    assert!(!check(&value));
}

#[test]
fn preview_order_is_optional_and_cannot_be_used_as_approval() {
    let mut preview = serde_json::json!({
        "action":"preview", "rule_id":AutomationId::generate(), "session_id":SessionId::generate(),
        "revision":"1", "output":false, "documents":[], "files":[], "input_rate":1.0, "output_rate":4.0
    });
    let parse = |value: &serde_json::Value| {
        serde_json::from_value::<AutomationContextRequest>(value.clone())
    };
    assert!(parse(&preview).is_ok());
    let order = serde_json::json!([uuid::Uuid::new_v4(), 2]);
    preview["request_order"] = order.clone();
    assert_eq!(
        serde_json::to_value(parse(&preview).unwrap()).unwrap(),
        preview
    );
    preview["request_order"] = serde_json::json!(["invalid", -1]);
    assert!(parse(&preview).is_err());
    assert!(parse(&serde_json::json!({
        "action":"approve", "ticket":"one", "request_order":order
    }))
    .is_err());
}

#[test]
fn approval_cannot_substitute_sources_messages_or_provider() {
    for raw in [
        r#"{"action":"approve","ticket":"one","output":true}"#,
        r#"{"action":"approve","ticket":"one","messages":[]}"#,
        r#"{"action":"approve","ticket":"one","editor":{"name":"a.txt","text":"new"}}"#,
        r#"{"action":"approve","ticket":"one","base_url":"https://example.org"}"#,
        r#"{"action":"approve"}"#,
        r#"{"action":"preview","session_id":"unknown"}"#,
    ] {
        assert!(serde_json::from_str::<AutomationContextRequest>(raw).is_err());
    }
    let req = AutomationContextRequest::Approve {
        ticket: "one".into(),
    };
    assert_eq!(
        serde_json::to_value(req).unwrap(),
        serde_json::json!({"action":"approve","ticket":"one"})
    );
}
