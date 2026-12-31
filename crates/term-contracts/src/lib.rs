//! # term-contracts
//!
//! Single source of truth for every value that crosses a process boundary in
//! iyagi: the local IPC wire (control + data), the launch gate between
//! daemon and helper, persistence-visible enums, and the TS bindings the
//! frontend consumes.
//!
//! Invariants enforced here (spec `01-contracts.md`):
//! * persistent IDs are UUID v4 strings;
//! * byte counts and monotonic sequences travel as decimal `U64String`;
//! * persisted integers fit SQLite signed INTEGER (`0..2^63-1`);
//! * unknown measurements are `null` + reason, never zero;
//! * no Tauri/React/OS dependency — pure data and validation only.
//!
//! The crate deliberately contains no I/O runtime: frame encode/decode works
//! over `std::io` traits so both the tokio daemon and synchronous tests can
//! use it.

pub mod agent_session;
pub mod auto_continue;
pub mod automation;
pub mod automation_context;
pub mod defaults;
pub mod error;
pub mod gate;
pub mod gateway;
pub mod ids;
pub mod intervention;
pub mod launch;
pub mod metrics;
pub mod mission;
pub mod palette;
pub mod remote;
pub mod rpc;
pub mod schedule;
pub mod session;
pub mod snapshot;
pub mod state;
pub mod summary;
pub mod terminal_link;
pub mod terminal_project;
pub mod workload;

pub use agent_session::{
    AgentSessionEvent, AgentSessionForgetParams, AgentSessionForgetResult, AgentSessionListParams,
    AgentSessionRecord, AgentSessionReport, AgentSessionReportResult, AgentSessionSource,
};
pub use auto_continue::{AutoContinuePayload, AutoContinueState};
pub use automation::{
    AutomationAction, AutomationAiConfig, AutomationAiConfigResult, AutomationAiModelsParams,
    AutomationAiModelsResult, AutomationAiSetParams, AutomationAiTestResult, AutomationChange,
    AutomationChangedPayload, AutomationCreateParams, AutomationDeleteParams,
    AutomationDeleteResult, AutomationListResult, AutomationRule, AutomationRuleResult,
    AutomationSpec, AutomationStatus, AutomationTarget, AutomationTargetPhase,
    AutomationTargetState, AutomationTrigger, AutomationUpdateParams, AutomationWorkOutcome,
    AutomationWorkProgress, AutomationWorkStep, AutomationWriter,
};
pub use error::{ErrorCode, RpcError};
pub use ids::{
    AutomationId, BootId, ConnectionId, ProcessIdentity, RequestId, ScheduleId, SessionId,
    U64String, ViewId, WorkloadId,
};
pub use intervention::{InterventionKind, InterventionNotice, InterventionReport};
pub use launch::{
    ClaudeProvider, Enforcement, LaunchMode, LaunchPolicy, LaunchRequest, LaunchValidation,
};
pub use metrics::{HostSample, Metric, MetricQuality, PressureLevel, WorkloadUsage};
pub use remote::{
    ExecutorChoice, GatewayEnvelope, RemoteConnectionState, RemoteError, RemoteErrorKind,
    RemoteHostConfig, RemoteHostStatus, RemoteResultManifest, SnapshotFile, SourceSnapshotRequest,
};
pub use rpc::{
    Frame, FrameError, HelloParams, HelloResult, RpcEvent, RpcEventKind, RpcRequest, RpcResponse,
    MAX_FRAME_BYTES,
};
pub use schedule::{
    ScheduleCancelParams, ScheduleCancelResult, ScheduleCreateParams, ScheduleCreateResult,
    ScheduleFiredPayload, ScheduleListParams, ScheduleListResult, ScheduleOutcome,
    ScheduledCommand, ScheduledCommandStatus,
};
pub use session::{
    AttachAccess, AttachParams, AttachResult, ExitReason, InputParams, ResizeParams, SessionAck,
    SessionExit, SessionOutput, SessionSearchMatch, SessionSearchParams, SessionSearchResult,
    TerminalFrameKind,
};
pub use snapshot::{
    AgentStatus, AgentUsageLimitWindow, AgentUsageLimits, Capabilities, QueueEntry, QueueReason,
    Snapshot, WorkloadSummary,
};
pub use state::{TerminalConnection, WorkloadState};
pub use workload::{WorkloadDescriptor, WorkloadRecord};
