//! Local IPC wire format: length-prefixed JSON frames and the RPC envelope
//! (spec `01-contracts.md` §3–4).

use std::io::Read;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::error::RpcError;
use crate::ids::ConnectionId;

pub const PROTOCOL_VERSION: u32 = 1;
pub const IROH_ALPN: &[u8] = b"iyagi/terminal/1";
/// `u32 LE length + UTF-8 JSON`, hard maximum 65,536 bytes including prefix.
pub const MAX_FRAME_BYTES: usize = 65_536;
/// Nesting depth cap for decoded JSON.
pub const MAX_JSON_DEPTH: usize = 32;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum FrameError {
    #[error("frame length {0} exceeds {1}")]
    TooLarge(u32, u32),
    #[error("frame is not valid UTF-8")]
    NotUtf8,
    #[error("invalid JSON: {0}")]
    InvalidJson(String),
    #[error("JSON nesting deeper than {0}")]
    TooDeep(usize),
    #[error("unexpected end of stream while reading header/body")]
    Truncated,
    #[error("I/O error: {0}")]
    Io(String),
}

impl From<std::io::Error> for FrameError {
    fn from(value: std::io::Error) -> Self {
        FrameError::Io(value.to_string())
    }
}

/// Encode a value as one wire frame. Whole-frame budget (including JSON
/// escaping and metadata) is applied first: an envelope whose encoded frame
/// would exceed the cap is rejected before it is ever sent.
pub fn encode_frame<T: Serialize>(value: &T) -> Result<Vec<u8>, FrameError> {
    // Serialize in place behind the length prefix instead of copying a finished body.
    let mut out = vec![0u8; 4];
    let mut serializer = serde_json::Serializer::new(&mut out);
    value
        .serialize(&mut serializer)
        .map_err(|e| FrameError::InvalidJson(e.to_string()))?;
    let total = out.len();
    if total > MAX_FRAME_BYTES {
        return Err(FrameError::TooLarge(total as u32, MAX_FRAME_BYTES as u32));
    }
    out[..4].copy_from_slice(&((total - 4) as u32).to_le_bytes());
    Ok(out)
}

/// Read exactly one frame from `stream`.
pub fn decode_frame(stream: &mut impl Read) -> Result<serde_json::Value, FrameError> {
    let mut header = [0u8; 4];
    stream
        .read_exact(&mut header)
        .map_err(|_| FrameError::Truncated)?;
    let len = u32::from_le_bytes(header);
    if len as usize + 4 > MAX_FRAME_BYTES {
        return Err(FrameError::TooLarge(len, MAX_FRAME_BYTES as u32));
    }
    let mut body = vec![0u8; len as usize];
    stream
        .read_exact(&mut body)
        .map_err(|_| FrameError::Truncated)?;
    let text = std::str::from_utf8(&body).map_err(|_| FrameError::NotUtf8)?;
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|e| FrameError::InvalidJson(e.to_string()))?;
    check_depth(&value, 0).map_err(FrameError::TooDeep)?;
    Ok(value)
}

fn check_depth(value: &serde_json::Value, depth: usize) -> Result<(), usize> {
    if depth > MAX_JSON_DEPTH {
        return Err(depth);
    }
    match value {
        serde_json::Value::Array(items) => {
            for item in items {
                check_depth(item, depth + 1)?;
            }
            Ok(())
        }
        serde_json::Value::Object(map) => {
            for item in map.values() {
                check_depth(item, depth + 1)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// One decoded frame, envelope-level.
#[derive(Debug, Clone, PartialEq)]
pub enum Frame {
    Request(RpcRequest),
    Response(RpcResponse),
    Event(RpcEvent),
}

impl Frame {
    pub fn from_json(value: serde_json::Value) -> Result<Self, FrameError> {
        if value.get("method").is_some() {
            Ok(Frame::Request(
                serde_json::from_value(value)
                    .map_err(|e| FrameError::InvalidJson(e.to_string()))?,
            ))
        } else if value.get("event").is_some() {
            Ok(Frame::Event(
                serde_json::from_value(value)
                    .map_err(|e| FrameError::InvalidJson(e.to_string()))?,
            ))
        } else {
            Ok(Frame::Response(
                serde_json::from_value(value)
                    .map_err(|e| FrameError::InvalidJson(e.to_string()))?,
            ))
        }
    }

    pub fn to_json(&self) -> serde_json::Value {
        match self {
            Frame::Request(r) => serde_json::to_value(r).expect("request envelope serializes"),
            Frame::Response(r) => serde_json::to_value(r).expect("response envelope serializes"),
            Frame::Event(e) => serde_json::to_value(e).expect("event envelope serializes"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcRequest {
    pub v: u32,
    pub id: String,
    pub method: String,
    pub params: serde_json::Value,
}

impl RpcRequest {
    pub fn new(id: impl Into<String>, method: &str, params: serde_json::Value) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id: id.into(),
            method: method.into(),
            params,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcResponse {
    pub v: u32,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl RpcResponse {
    pub fn ok(id: impl Into<String>, result: serde_json::Value) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id: id.into(),
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: impl Into<String>, error: RpcError) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id: id.into(),
            result: None,
            error: Some(error),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcEvent {
    pub v: u32,
    pub event: RpcEventKind,
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub enum RpcEventKind {
    #[serde(rename = "workload.changed")]
    WorkloadChanged,
    #[serde(rename = "queue.changed")]
    QueueChanged,
    #[serde(rename = "resource.snapshot")]
    ResourceSnapshot,
    #[serde(rename = "session.output")]
    SessionOutput,
    #[serde(rename = "session.resize_applied")]
    SessionResizeApplied,
    #[serde(rename = "session.flow_blocked")]
    SessionFlowBlocked,
    #[serde(rename = "session.exited")]
    SessionExited,
    #[serde(rename = "session.owner_changed")]
    SessionOwnerChanged,
    /// A view fell behind a rolling journal's retained head: the daemon
    /// detached it and the client must attach again (replay restarts at
    /// `first_seq`). Payload: `{session_id, view_id, epoch, first_seq}`.
    #[serde(rename = "session.replay_required")]
    SessionReplayRequired,
    #[serde(rename = "remote.state_changed")]
    RemoteStateChanged,
    #[serde(rename = "intervention.reported")]
    InterventionReported,
    /// O1 mission projection moved (hint only, never proof — clients refetch
    /// a snapshot or the event tail). Payload: `{mission_id, latest_seq}`.
    #[serde(rename = "mission.changed")]
    MissionChanged,
    /// A scheduled command reached its terminal state. Payload:
    /// [`crate::schedule::ScheduleFiredPayload`].
    #[serde(rename = "schedule.fired")]
    ScheduleFired,
    /// Auto-continue state moved: an API-error phrase was detected in a
    /// session's output (`armed`), the daemon sent `continue` after the
    /// network recovered (`fired`), or the watch was dropped (`disarmed`).
    /// Payload: [`crate::auto_continue::AutoContinuePayload`].
    #[serde(rename = "auto_continue.changed")]
    AutoContinueChanged,
    /// An automation rule changed: created/updated/deleted, or one of its
    /// terminals was typed into (`fired`), held back by a safety check
    /// (`held`), paused by direct user input, or finished. Payload:
    /// [`crate::automation::AutomationChangedPayload`].
    #[serde(rename = "automation.changed")]
    AutomationChanged,
    /// A terminal summary changed. Payload: [`crate::summary::SummaryUpdatedPayload`].
    #[serde(rename = "summary.updated")]
    SummaryUpdated,
}

/// First connection message (must arrive within 2s).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HelloParams {
    #[serde(default)]
    pub client_id: String,
    /// Local runtime token, or empty for a remotely paired control/pair hello.
    #[serde(default)]
    pub token: String,
    pub role: HelloRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "lowercase")]
pub enum HelloRole {
    Control,
    Data,
    Pair,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PairHelloResult {
    pub device_id: String,
    pub host_id: String,
    pub host_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HelloResult {
    pub daemon_id: String,
    pub protocol: u32,
    pub connection_id: ConnectionId,
    /// 1-use token bound to the control connection, TTL 5s.
    pub data_token: String,
    pub capabilities: crate::snapshot::Capabilities,
    /// app+daemon build id for the outdated-daemon check
    /// (`format!("{CARGO_PKG_VERSION} ({IYAGI_GIT_SHA})")`). `serde(default)`
    /// keeps backward compat: an OLD daemon predates this field, so it
    /// deserializes to `""` here — which never matches the app's build id and
    /// is therefore correctly read as "outdated".
    #[serde(default)]
    pub daemon_version: String,
}

/// Well-known method names.
pub mod methods {
    pub const HELLO: &str = "hello";
    pub const SYSTEM_SNAPSHOT: &str = "system.snapshot";
    pub const WORKLOAD_LAUNCH: &str = "workload.launch";
    pub const WORKLOAD_LAUNCH_RESERVED_SHELL: &str = "workload.launch_reserved_shell";
    pub const WORKLOAD_LAUNCH_RESERVED_SHELL_ARCH: &str = "workload.launch_reserved_shell_arch";
    pub const WORKLOAD_LAUNCH_RESERVED_SHELL_GPU: &str = "workload.launch_reserved_shell_gpu_v1";
    pub const WORKLOAD_LAUNCH_RESERVED_SHELL_RESOURCES: &str =
        "workload.launch_reserved_shell_resources_v1";
    pub const WORKLOAD_CANCEL: &str = "workload.cancel";
    pub const WORKLOAD_CANCEL_QUEUED: &str = "workload.cancel_queued_v1";
    pub const WORKLOAD_REPRIORITIZE: &str = "workload.reprioritize";
    pub const WORKLOAD_UPDATE_POLICY: &str = "workload.update_policy";
    pub const WORKLOAD_PROCESSES: &str = "workload.processes";
    pub const SESSION_ATTACH: &str = "session.attach";
    pub const SESSION_DETACH: &str = "session.detach";
    pub const SESSION_INPUT: &str = "session.input";
    pub const SESSION_RESIZE: &str = "session.resize";
    pub const SESSION_ACK: &str = "session.ack";
    pub const SESSION_TAKE_CONTROL: &str = "session.take_control";
    /// 창이 지금 보고 있는 세션 보고(압력 완화 §1).
    pub const SESSION_FOCUS: &str = "session.focus";
    /// 세션 단위 완화 수동 조작(양보/복원/보호, 압력 완화 §2).
    pub const SESSION_RELIEF: &str = "session.relief";
    /// 데몬 전체 완화 정책 변경(압력 완화 §2 `relief.auto_yield`).
    pub const RELIEF_SET_POLICY: &str = "relief.set_policy";
    pub const WORKLOAD_SUSPEND: &str = "workload.suspend";
    pub const WORKLOAD_RESUME: &str = "workload.resume";
    pub const GUARD_SET_POLICY: &str = "guard.set_policy";
    pub const RETENTION_SET_LIMIT: &str = "retention.set_limit";
    pub const REMOTE_STATUS: &str = "remote.status";
    pub const REMOTE_ENABLE: &str = "remote.enable";
    pub const REMOTE_DISABLE: &str = "remote.disable";
    pub const REMOTE_PAIR_BEGIN: &str = "remote.pair_begin";
    pub const REMOTE_PAIR_CANCEL: &str = "remote.pair_cancel";
    pub const REMOTE_DEVICES: &str = "remote.devices";
    pub const REMOTE_REVOKE: &str = "remote.revoke";
    /// Input per source since a moment (local connections and paired devices): counts only.
    pub const REMOTE_INPUT_SOURCES: &str = "remote.input_sources";
    pub const HOST_INFO: &str = "host.info";
    pub const HOST_LIST_CLIS: &str = "host.list_clis";
    pub const HOST_LOCATE_PROGRAM: &str = "host.locate_program";
    pub const HOST_LIST_SHELLS: &str = "host.list_shells";
    pub const HOST_QUERY_VERSION: &str = "host.query_version";
    pub const HOST_GIT_BRANCH: &str = "host.git_branch";
    pub const HOST_UPLOAD_BEGIN: &str = "host.upload_begin";
    pub const HOST_UPLOAD_CHUNK: &str = "host.upload_chunk";
    pub const HOST_UPLOAD_END: &str = "host.upload_end";
    pub const REMOTE_LIST_HOSTS: &str = "remote.list_hosts";
    pub const REMOTE_UPSERT_HOST: &str = "remote.upsert_host";
    pub const REMOTE_REMOVE_HOST: &str = "remote.remove_host";
    pub const REMOTE_TEST_CONNECTION: &str = "remote.test_connection";
    pub const INTERVENTION_REPORT: &str = "intervention.report";
    pub const INTERVENTION_LIST: &str = "intervention.list";
    pub const AGENT_SESSION_REPORT: &str = "agent_session.report";
    pub const AGENT_SESSION_LIST: &str = "agent_session.list";
    pub const AGENT_SESSION_FORGET: &str = "agent_session.forget";
    pub const SESSION_HANDOFF_RULES: &str = "session.handoff_rules";
    pub const SESSION_HANDOFF: &str = "session.handoff";
    pub const SESSION_SEARCH: &str = "session.search";
    pub const SCHEDULE_CREATE: &str = "schedule.create";
    pub const SCHEDULE_LIST: &str = "schedule.list";
    pub const SCHEDULE_CANCEL: &str = "schedule.cancel";
    pub const AUTOMATION_CREATE: &str = "automation.create";
    // 구 데몬은 모르는 spec 필드를 무시한다. 보호 모드 저장은 구 데몬이 거절할 이름으로 보낸다.
    pub const AUTOMATION_CREATE_PROTECTED: &str = "automation.create_protected";
    pub const AUTOMATION_UPDATE_PROTECTED: &str = "automation.update_protected";
    pub const AUTOMATION_VERSIONS: &str = "automation.versions";
    pub const AUTOMATION_HEALTH: &str = "automation.health";
    pub const TERMINAL_PROJECT: &str = "terminal.project";
    pub const TERMINAL_PALETTE: &str = "terminal.palette";
    pub const TERMINAL_LINK: &str = "terminal.link";
    pub const AUTOMATION_FIELDS: &str = "automation.fields";
    pub const AUTOMATION_CONTEXT: &str = "automation.context";
    pub const AUTOMATION_COMMIT: &str = "automation.commit";
    pub const AUTOMATION_PROVIDERS: &str = "automation.providers";
    pub const AUTOMATION_DIAGNOSTICS: &str = "automation.diagnostics";
    pub const AUTOMATION_QUALITY: &str = "automation.quality";
    pub const AUTOMATION_HISTORY_QUERY: &str = "automation.history_query";
    pub const AUTOMATION_HISTORY_MANAGE: &str = "automation.history_manage";
    pub const AUTOMATION_HISTORY: &str = "automation.history";
    pub const AUTOMATION_LIST: &str = "automation.list";
    pub const AUTOMATION_UPDATE: &str = "automation.update";
    pub const AUTOMATION_DELETE: &str = "automation.delete";
    pub const AUTOMATION_AI_GET: &str = "automation.ai.get";
    pub const AUTOMATION_AI_SET: &str = "automation.ai.set";
    pub const AUTOMATION_AI_CLEAR: &str = "automation.ai.clear";
    pub const AUTOMATION_AI_OUTLINE: &str = "automation.ai.outline";
    pub const AUTOMATION_AI_OUTLINE_CANCEL: &str = "automation.ai.outline_cancel";
    pub const AUTOMATION_AI_TEST: &str = "automation.ai.test";
    pub const AUTOMATION_AI_MODELS: &str = "automation.ai.models";
    pub const SUMMARY_LIST: &str = "summary.list";
    pub const SUMMARY_SET: &str = "summary.set";
    pub const SUMMARY_RUN_NOW: &str = "summary.run_now";
    pub const SUMMARY_CANCEL: &str = "summary.cancel";
    /// Guarded draft submission: written only if no output came after the review.
    pub const SUMMARY_DRAFT_SEND: &str = "summary.draft_send";
    pub const SUMMARY_CONFIG_GET: &str = "summary.config_get";
    pub const SUMMARY_CONFIG_SET: &str = "summary.config_set";
    pub const GATEWAY_STATUS: &str = "gateway.status";
    pub const GATEWAY_SET_POLICY: &str = "gateway.set_policy";
    pub const DAEMON_SHUTDOWN: &str = "daemon.shutdown";
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roundtrip(value: serde_json::Value) -> Frame {
        let bytes = encode_frame(&value).unwrap();
        let mut cursor = std::io::Cursor::new(bytes);
        let decoded = decode_frame(&mut cursor).unwrap();
        Frame::from_json(decoded).unwrap()
    }

    #[test]
    fn frame_roundtrip_preserves_envelope() {
        let req = RpcRequest::new("req-1", methods::SYSTEM_SNAPSHOT, serde_json::json!({}));
        let frame = roundtrip(serde_json::to_value(&req).unwrap());
        assert_eq!(frame, Frame::Request(req));

        let ev = RpcEvent {
            v: 1,
            event: RpcEventKind::QueueChanged,
            payload: serde_json::json!({"revision": 7}),
        };
        let frame = roundtrip(serde_json::to_value(&ev).unwrap());
        assert_eq!(frame, Frame::Event(ev));
    }

    #[test]
    fn frame_encoding_serializes_structs_without_an_intermediate_value() {
        let ev = RpcEvent {
            v: 1,
            event: RpcEventKind::QueueChanged,
            payload: serde_json::json!({"revision": 7}),
        };
        let bytes = encode_frame(&ev).unwrap();
        let len = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
        assert_eq!(len + 4, bytes.len());
        let mut cursor = std::io::Cursor::new(bytes);
        assert_eq!(
            decode_frame(&mut cursor).unwrap(),
            serde_json::to_value(&ev).unwrap()
        );
        assert!(matches!(
            encode_frame(&"x".repeat(70_000)),
            Err(FrameError::TooLarge(_, _))
        ));
    }

    #[test]
    fn oversized_frame_rejected_on_encode_and_decode() {
        let big = serde_json::json!({"data": "x".repeat(70_000)});
        assert!(matches!(
            encode_frame(&big),
            Err(FrameError::TooLarge(_, _))
        ));

        let mut poison = 70_000u32.to_le_bytes().to_vec();
        poison.extend_from_slice(&[0u8; 64]);
        let mut cursor = std::io::Cursor::new(poison);
        assert!(decode_frame(&mut cursor).is_err());
    }

    #[test]
    fn depth_limit_rejects_deep_nesting() {
        let mut value = serde_json::json!(1);
        for _ in 0..40 {
            value = serde_json::json!({ "a": value });
        }
        // encode is fine (size is small); decode must reject the depth.
        let bytes = encode_frame(&value).unwrap();
        let mut cursor = std::io::Cursor::new(bytes);
        assert!(matches!(
            decode_frame(&mut cursor),
            Err(FrameError::TooDeep(_))
        ));
    }

    #[test]
    fn truncated_stream_is_an_error() {
        let value = serde_json::json!({"ok": true});
        let mut bytes = encode_frame(&value).unwrap();
        bytes.truncate(6);
        let mut cursor = std::io::Cursor::new(bytes);
        assert!(matches!(
            decode_frame(&mut cursor),
            Err(FrameError::Truncated)
        ));
    }

    #[test]
    fn remote_hello_fields_are_optional_for_existing_clients() {
        let legacy = serde_json::json!({
            "client_id": "old-client",
            "token": "runtime-token",
            "role": "control"
        });
        let hello: HelloParams = serde_json::from_value(legacy).expect("legacy hello");
        assert_eq!(hello.role, HelloRole::Control);
        let encoded = serde_json::to_value(hello).expect("serialize");
        assert!(encoded.get("pairing_code").is_none());

        let pair: HelloParams = serde_json::from_value(serde_json::json!({
            "role": "pair",
            "pairing_code": "ABCDEFGH",
            "device_name": "phone"
        }))
        .expect("pair hello without local credentials");
        assert_eq!(pair.role, HelloRole::Pair);
        assert_eq!(pair.pairing_code.as_deref(), Some("ABCDEFGH"));
    }

    #[test]
    fn pair_hello_result_round_trips() {
        let result = PairHelloResult {
            device_id: "device-1".into(),
            host_id: "host-1".into(),
            host_name: "mac-mini".into(),
        };
        let encoded = serde_json::to_value(&result).expect("serialize");
        assert_eq!(
            serde_json::from_value::<PairHelloResult>(encoded).expect("deserialize"),
            result
        );
    }

    #[test]
    fn hello_result_round_trips_with_daemon_version() {
        let hello = HelloResult {
            daemon_id: "daemon-1".into(),
            protocol: PROTOCOL_VERSION,
            connection_id: ConnectionId::generate(),
            data_token: "tok".into(),
            capabilities: crate::snapshot::Capabilities::observe_only("test"),
            daemon_version: "0.1.0 (abc1234)".into(),
        };
        let json = serde_json::to_string(&hello).unwrap();
        let back: HelloResult = serde_json::from_str(&json).unwrap();
        assert_eq!(back, hello);
        assert_eq!(back.daemon_version, "0.1.0 (abc1234)");
    }

    #[test]
    fn hello_result_from_old_daemon_defaults_daemon_version_to_empty() {
        // An OLD daemon predates `daemon_version` and never sends it. It must
        // still deserialize (serde default) so the app connects and reads the
        // empty build id as "outdated" instead of failing the handshake.
        let legacy = serde_json::json!({
            "daemon_id": "old-daemon",
            "protocol": PROTOCOL_VERSION,
            "connection_id": ConnectionId::generate(),
            "data_token": "tok",
            "capabilities": serde_json::to_value(
                crate::snapshot::Capabilities::observe_only("test")
            ).unwrap(),
        });
        let hello: HelloResult = serde_json::from_value(legacy).unwrap();
        assert_eq!(hello.daemon_version, "");
    }
}

/// Random-input checks for the frame codec: no dependency, no nightly tooling.
#[cfg(test)]
mod property_tests {
    use super::*;

    /// xorshift64* with a fixed seed, so a failure replays.
    struct XorShift64(u64);

    impl XorShift64 {
        fn next(&mut self) -> u64 {
            let mut x = self.0;
            x ^= x >> 12;
            x ^= x << 25;
            x ^= x >> 27;
            self.0 = x;
            x.wrapping_mul(0x2545_F491_4F6C_DD1D)
        }

        fn below(&mut self, bound: usize) -> usize {
            (self.next() % bound as u64) as usize
        }

        fn bytes(&mut self, len: usize) -> Vec<u8> {
            (0..len).map(|_| (self.next() & 0xff) as u8).collect()
        }
    }

    /// A small random JSON value at most `depth` levels deep, so one frame holds it.
    fn random_json(rng: &mut XorShift64, depth: usize) -> serde_json::Value {
        const WORDS: [&str; 7] = ["", "a", "키", "\n\t", "back\\slash", "\"quoted\"", "://u@h"];
        match rng.below(if depth == 0 { 4 } else { 6 }) {
            0 => serde_json::Value::Null,
            1 => serde_json::Value::Bool(rng.next() & 1 == 0),
            2 => serde_json::Value::from(rng.next()),
            3 => serde_json::Value::from((rng.next() as i64) / 2),
            4 => serde_json::Value::Array(
                (0..rng.below(3))
                    .map(|_| random_json(rng, depth - 1))
                    .collect(),
            ),
            _ => {
                let mut text = String::new();
                for _ in 0..rng.below(3) {
                    text.push_str(WORDS[rng.below(WORDS.len())]);
                }
                serde_json::Value::String(text)
            }
        }
    }

    /// `depth` nested one-child arrays and objects around one scalar.
    fn deep_json(rng: &mut XorShift64, depth: usize) -> serde_json::Value {
        let mut value = random_json(rng, 0);
        for _ in 0..depth {
            value = if rng.next() & 1 == 0 {
                serde_json::Value::Array(vec![value])
            } else {
                serde_json::Value::Object([("k".to_string(), value)].into_iter().collect())
            };
        }
        value
    }

    #[test]
    fn random_values_survive_one_frame() {
        let mut rng = XorShift64(0x9E37_79B9_7F4A_7C15);
        for _ in 0..4_000 {
            let value = random_json(&mut rng, 5);
            let bytes = encode_frame(&value).expect("small value fits one frame");
            let mut cursor = std::io::Cursor::new(bytes);
            assert_eq!(decode_frame(&mut cursor).unwrap(), value);
        }
    }

    #[test]
    fn nesting_is_read_to_the_cap_and_refused_beyond_it() {
        let mut rng = XorShift64(0x94D0_49BB_1331_11EB);
        for depth in 0..48usize {
            let bytes = encode_frame(&deep_json(&mut rng, depth)).unwrap();
            let decoded = decode_frame(&mut std::io::Cursor::new(bytes));
            if depth <= MAX_JSON_DEPTH {
                assert!(decoded.is_ok(), "depth {depth}");
            } else {
                assert!(
                    matches!(decoded, Err(FrameError::TooDeep(_))),
                    "depth {depth}"
                );
            }
        }
    }

    /// Cut, bit-flipped, extended and re-addressed frames are either refused or
    /// read whole; a frame is never accepted with fewer bytes than it announces.
    #[test]
    fn damaged_frames_are_refused_or_read_whole() {
        let mut rng = XorShift64(0xD1B5_4A32_D192_ED03);
        let mut accepted = 0;
        for step in 0..8_000 {
            let bytes = if step & 1 == 0 {
                let len = rng.below(300);
                rng.bytes(len)
            } else {
                let depth = if rng.below(7) == 0 { rng.below(45) } else { 4 };
                let frame = encode_frame(&random_json(&mut rng, depth)).unwrap();
                let mut cut = frame[..rng.below(frame.len() + 1)].to_vec();
                match rng.below(4) {
                    1 if !cut.is_empty() => {
                        let at = rng.below(cut.len());
                        cut[at] ^= 1 << rng.below(8);
                    }
                    2 => {
                        let extra = rng.below(9);
                        cut.extend_from_slice(&rng.bytes(extra));
                    }
                    3 if cut.len() >= 4 => {
                        cut[..4].copy_from_slice(&(rng.next() as u32).to_le_bytes())
                    }
                    _ => {}
                }
                cut
            };
            let mut cursor = std::io::Cursor::new(&bytes);
            if decode_frame(&mut cursor).is_ok() {
                let announced = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as u64 + 4;
                assert_eq!(cursor.position(), announced);
                assert!(announced <= bytes.len() as u64);
                accepted += 1;
            }
        }
        assert!(accepted > 0, "some cut frames are still whole");
    }
}
