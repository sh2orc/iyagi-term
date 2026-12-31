import type { RepositoryInspectParams } from "../../generated/RepositoryInspectParams";
import type { RepositoryInspectResult } from "../../generated/RepositoryInspectResult";
import type { DetectedShell } from "../terminal/shellProfiles";
/**
 * Typed, mockable daemon client surface (01-contracts.md §4).
 *
 * The real transport (UDS/named-pipe frames via the Tauri bridge) arrives in
 * a later ticket; every consumer depends on this interface only, so
 * `MockDaemonClient` drives the same code paths headlessly.
 */

import type { GatewayPolicy } from "../../generated/GatewayPolicy";
import type { GatewayPolicyParams } from "../../generated/GatewayPolicyParams";
import type { GatewayStatus } from "../../generated/GatewayStatus";
import type { InputSourcesResult } from "../../generated/InputSourcesResult";
import type { AgentSessionForgetParams } from "../../generated/AgentSessionForgetParams";
import type { AgentSessionForgetResult } from "../../generated/AgentSessionForgetResult";
import type { AgentSessionListParams } from "../../generated/AgentSessionListParams";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import type { ScheduleCancelParams } from "../../generated/ScheduleCancelParams";
import type { ScheduleCancelResult } from "../../generated/ScheduleCancelResult";
import type { ScheduleCreateParams } from "../../generated/ScheduleCreateParams";
import type { ScheduleCreateResult } from "../../generated/ScheduleCreateResult";
import type { ScheduleId } from "../../generated/ScheduleId";
import type { ScheduleListParams } from "../../generated/ScheduleListParams";
import type { ScheduleOutcome } from "../../generated/ScheduleOutcome";
import type { ScheduledCommand } from "../../generated/ScheduledCommand";
import type { AutoContinueState } from "../../generated/AutoContinueState";
import type { AutomationAiClearParams } from "../../generated/AutomationAiClearParams";
import type { AutomationAiConfigResult } from "../../generated/AutomationAiConfigResult";
import type { AutomationAiSetParams } from "../../generated/AutomationAiSetParams";
import type { MissionOutline, OutlineRequest } from "../missions/outline";
import type { AutomationAiTestResult } from "../../generated/AutomationAiTestResult";
import type { AutomationAiModelsParams } from "../../generated/AutomationAiModelsParams";
import type { AutomationAiModelsResult } from "../../generated/AutomationAiModelsResult";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationCreateParams } from "../../generated/AutomationCreateParams";
import type { AutomationDeleteParams } from "../../generated/AutomationDeleteParams";
import type { AutomationDeleteResult } from "../../generated/AutomationDeleteResult";
import type { AutomationHistoryQuery } from "../../generated/AutomationHistoryQuery";
import type { AutomationHistorySlice } from "../../generated/AutomationHistorySlice";
import type { AutomationContextRequest } from "../../generated/AutomationContextRequest";
import type { AutomationCommitRequest } from "../../generated/AutomationCommitRequest";
import type { AutomationCommitResult } from "../../generated/AutomationCommitResult";
import type { AutomationContextResult } from "../../generated/AutomationContextResult";
import type { AutomationProviderReport } from "../../generated/AutomationProviderReport";
import type { TerminalLinkList } from "../../generated/TerminalLinkList";
import type { TerminalLinkRequest } from "../../generated/TerminalLinkRequest";
import type { TerminalProjectRequest } from "../../generated/TerminalProjectRequest";
import type { TerminalProjectResult } from "../../generated/TerminalProjectResult";
import type { PaletteRequest } from "../../generated/PaletteRequest";
import type { PaletteResult } from "../../generated/PaletteResult";
import type { AutomationFieldRequest } from "../../generated/AutomationFieldRequest";
import type { AutomationFieldReport } from "../../generated/AutomationFieldReport";
import type { AutomationProviderRequest } from "../../generated/AutomationProviderRequest";
import type { AutomationDiagnostics } from "../../generated/AutomationDiagnostics";
import type { AutomationHealth } from "../../generated/AutomationHealth";
import type { AutomationVersions } from "../../generated/AutomationVersions";
import type { AutomationVersionRequest } from "../../generated/AutomationVersionRequest";
import type { AutomationQualityPage } from "../../generated/AutomationQualityPage";
import type { AutomationHistoryManage } from "../../generated/AutomationHistoryManage";
import type { AutomationHistoryPage } from "../../generated/AutomationHistoryPage";
import type { AutomationListResult } from "../../generated/AutomationListResult";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import type { ArtifactBeginParams } from "../../generated/ArtifactBeginParams";
import type { ArtifactBeginResult } from "../../generated/ArtifactBeginResult";
import type { ArtifactCommitParams } from "../../generated/ArtifactCommitParams";
import type { ArtifactReadParams } from "../../generated/ArtifactReadParams";
import type { ArtifactReadResult } from "../../generated/ArtifactReadResult";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { ArtifactWriteParams } from "../../generated/ArtifactWriteParams";
import type { ArtifactWriteResult } from "../../generated/ArtifactWriteResult";
import type { AttachParams } from "../../generated/AttachParams";
import type { AttachResult } from "../../generated/AttachResult";
import type { BindingListResult } from "../../generated/BindingListResult";
import type { BindingProbeParams } from "../../generated/BindingProbeParams";
import type { BindingProbeResult } from "../../generated/BindingProbeResult";
import type { BindingSaveParams } from "../../generated/BindingSaveParams";
import type { BindingSaveResult } from "../../generated/BindingSaveResult";
import type { DecisionKind } from "../../generated/DecisionKind";
import type { ErrorCode } from "../../generated/ErrorCode";
import type { InputParams } from "../../generated/InputParams";
import type { InputResult } from "../../generated/InputResult";
import type { LaunchPolicy } from "../../generated/LaunchPolicy";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { Metric } from "../../generated/Metric";
import type { MissionAcceptParams } from "../../generated/MissionAcceptParams";
import type { MissionActivityParams } from "../../generated/MissionActivityParams";
import type { MissionActivityResult } from "../../generated/MissionActivityResult";
import type { MissionControlParams } from "../../generated/MissionControlParams";
import type { MissionCreateParams } from "../../generated/MissionCreateParams";
import type { MissionDecisionAnswerParams } from "../../generated/MissionDecisionAnswerParams";
import type { MissionErrorCode } from "../../generated/MissionErrorCode";
import type { MissionEventsParams } from "../../generated/MissionEventsParams";
import type { MissionEventsResult } from "../../generated/MissionEventsResult";
import type { MissionFindingResolveParams } from "../../generated/MissionFindingResolveParams";
import type { MissionListParams } from "../../generated/MissionListParams";
import type { MissionListResult } from "../../generated/MissionListResult";
import type { MissionMessageParams } from "../../generated/MissionMessageParams";
import type { MissionPlanApplyParams } from "../../generated/MissionPlanApplyParams";
import type { MissionPolicyUpdateParams } from "../../generated/MissionPolicyUpdateParams";
import type { MissionRequestGetParams } from "../../generated/MissionRequestGetParams";
import type { MissionRequestGetResult } from "../../generated/MissionRequestGetResult";
import type { MissionRunAttestExitedParams } from "../../generated/MissionRunAttestExitedParams";
import type { MissionSnapshotParams } from "../../generated/MissionSnapshotParams";
import type { MissionTaskControlParams } from "../../generated/MissionTaskControlParams";
import type { MutationResult } from "../../generated/MutationResult";
import type { Priority } from "../../generated/Priority";
import type { ProcessIdentity } from "../../generated/ProcessIdentity";
import type { QueueEntry } from "../../generated/QueueEntry";
import type { ResourceSnapshotEvent } from "../../generated/ResourceSnapshotEvent";
import type { RequestId } from "../../generated/RequestId";
import type { RuntimeDetectResult } from "../../generated/RuntimeDetectResult";
import type { ResizeParams } from "../../generated/ResizeParams";
import type { ResizeResult } from "../../generated/ResizeResult";
import type { RpcEventKind } from "../../generated/RpcEventKind";
import type { SessionAck } from "../../generated/SessionAck";
import type { SessionExit } from "../../generated/SessionExit";
import type { InterventionNotice } from "../../generated/InterventionNotice";
import type { SessionFocusParams } from "../../generated/SessionFocusParams";
import type { SessionFocusResult } from "../../generated/SessionFocusResult";
import type { SessionReliefParams } from "../../generated/SessionReliefParams";
import type { SessionReliefResult } from "../../generated/SessionReliefResult";
import type { ReliefPolicy } from "../../generated/ReliefPolicy";
import type { ReliefPolicyParams } from "../../generated/ReliefPolicyParams";
import type { WorkloadSuspendParams } from "../../generated/WorkloadSuspendParams";
import type { WorkloadGuardResult } from "../../generated/WorkloadGuardResult";
import type { GuardPolicyParams } from "../../generated/GuardPolicyParams";
import type { GuardPolicy } from "../../generated/GuardPolicy";
import type { SessionSearchParams } from "../../generated/SessionSearchParams";
import type { SessionSearchResult } from "../../generated/SessionSearchResult";
import type { SessionId } from "../../generated/SessionId";
import type { SessionOutput } from "../../generated/SessionOutput";
import type { Snapshot } from "../../generated/Snapshot";
import type { SnapshotPage } from "../../generated/SnapshotPage";
import type { TemplateListParams } from "../../generated/TemplateListParams";
import type { TemplateListResult } from "../../generated/TemplateListResult";
import type { TemplateSaveParams } from "../../generated/TemplateSaveParams";
import type { TemplateSaveResult } from "../../generated/TemplateSaveResult";
import type { U64String } from "../../generated/U64String";
import type { VerificationListParams } from "../../generated/VerificationListParams";
import type { VerificationListResult } from "../../generated/VerificationListResult";
import type { VerificationSaveParams } from "../../generated/VerificationSaveParams";
import type { VerificationSaveResult } from "../../generated/VerificationSaveResult";
import type { ViewId } from "../../generated/ViewId";
import type { WorkloadId } from "../../generated/WorkloadId";
import type { WorkloadState } from "../../generated/WorkloadState";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import type { WorkspaceCleanupParams } from "../../generated/WorkspaceCleanupParams";
import type { WorkspaceCleanupResult } from "../../generated/WorkspaceCleanupResult";
import type { WorkspaceUsageParams } from "../../generated/WorkspaceUsageParams";
import type { WorkspaceUsageResult } from "../../generated/WorkspaceUsageResult";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import type { SummaryConfig } from "../../generated/SummaryConfig";
import type { SummaryListParams } from "../../generated/SummaryListParams";
import type { SummaryListResult } from "../../generated/SummaryListResult";
import type { SummaryDraftSendParams } from "../../generated/SummaryDraftSendParams";

export type { AutomationRuleSnapshot, AutomationListResult as AutomationRuleList, AutomationUpdateParams as AutomationRuleUpdate };

/**
 * Structured error details (01-contracts §7). Every field is optional:
 * absent means genuinely unknown, never zero. Wire `null`s normalize to
 * missing fields.
 */
export interface RpcErrorDetails {
  /** Required limits rejected before managed workload admission. */
  missing?: ("memory_max_bytes" | "cpu_max_cores" | "pids_max")[];
  /** The remote host is temporarily refusing this device's hello. */
  temporarily_blocked?: boolean;
  /** Present on REVISION_CONFLICT: the current revision. */
  current_revision?: string;
  /** Machine-readable reason slug (e.g. unsupported capability reason). */
  reason_code?: string;
  /** Present on PROVIDER_RATE_LIMITED when the reset window is known. */
  retry_after_ms?: number;
  /** Present on STALE_DECISION: the decision currently awaiting an answer. */
  decision_id?: string;
  /** Present on `credential_*` reasons: the OS status code the credential store returned. */
  os_status?: number;
}

/** Only for errors returned by automation.ai.outline. */
export function isOutlineUnsupportedError(error: { code: string; message: string }): boolean {
  return error.code === "METHOD_NOT_FOUND" || (error.code === "INVALID_ARGUMENT" &&
    (error.message === 'unknown method "automation.ai.outline"' || error.message === "unknown method automation.ai.outline"));
}

/**
 * RpcError shape from 01 §4 (`{code,message,retryable,details}`). Mission
 * RPCs reject with the O1 `MissionErrorCode` vocabulary, so `code` carries
 * either set (same JSON envelope, 01-contracts O1 §7).
 */
export class RpcClientError extends Error {
  readonly code: ErrorCode | MissionErrorCode;
  readonly retryable: boolean;
  readonly details?: RpcErrorDetails;

  constructor(
    code: ErrorCode | MissionErrorCode,
    message: string,
    retryable = false,
    details?: RpcErrorDetails,
  ) {
    super(message);
    this.name = "RpcClientError";
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

export interface QueueChangedPayload {
  queue: QueueEntry[];
  revision: number;
}

export interface ResizeAppliedPayload {
  session_id: SessionId;
  epoch: string;
  seq: U64String;
  cols: number;
  rows: number;
}

export interface FlowBlockedPayload {
  session_id: SessionId;
  blocked: boolean;
  /** Writer view the daemon paused/resumed, when known. */
  view_id?: ViewId | null;
  unacked_bytes?: U64String | null;
}

export interface OwnerChangedPayload {
  session_id: SessionId;
  epoch: string;
  owner_view_id: ViewId | null;
  new_owner_label?: string | null;
}

export interface MissionChangedPayload {
  mission_id: string;
  /** Latest committed event seq (wire string — U64 never travels as JSON number). */
  latest_seq: U64String;
}

/**
 * `schedule.fired` 페이로드: 예약 한 건이 종착점에 다달았다. UI는 토스트·
 * 알림 센터를 채우고 목록을 다시 가져온다.
 */
export interface ScheduleFiredPayload {
  schedule_id: ScheduleId;
  session_id: SessionId;
  outcome: ScheduleOutcome;
  reason_code?: string | null;
  command: string;
  fired_at_ms: number;
}

/** One bounded schedule page; old daemons return their legacy single list. */
export interface ScheduleListPage {
  items: ScheduledCommand[];
  nextCursor: string | null;
  paginationSupported: boolean;
}

/**
 * `auto_continue.changed` 페이로드: 네트워크 끊김 자동 continue의 무장
 * 상태가 움직였다. armed는 감지, fired는 `continue` 전송, disarmed는
 * 감시 해제(사유는 reason).
 */
export interface AutoContinueEventPayload {
  session_id: SessionId;
  workload_id: WorkloadId;
  state: AutoContinueState;
  reason?: string | null;
  at_ms: number;
}

/**
 * 롤링 저널의 보존 창보다 뒤처진 view를 데몬이 떼어냈다(02-runner §5).
 * 그 view는 새 epoch로 다시 붙어야 하고, 재생은 `first_seq`부터다.
 */
export interface ReplayRequiredPayload {
  session_id: SessionId;
  view_id: ViewId;
  epoch: string;
  first_seq: U64String;
}

export type DaemonEvent = {
  // `mission.changed` is an O1 notification, not a member of the R1
  // RpcEventKind enum — the daemon emits it alongside the R1 event stream.
  readonly kind: RpcEventKind | "mission.changed";
} & (
  | { kind: "workload.changed"; payload: WorkloadSummary }
  | { kind: "queue.changed"; payload: QueueChangedPayload }
  /**
   * 텔레메트리 틱(1초)마다 오는 호스트 표본 + 데몬 revision + 워크로드별 최신
   * 사용량(구 데몬은 usage를 빼고 보낸다 — 전송층이 빈 배열로 채운다).
   * `host.pressure`·`host.cpu_pressure`는 히스테리시스를 거친 값으로 맞춰 온다.
   */
  | { kind: "resource.snapshot"; payload: ResourceSnapshotEvent }
  | { kind: "session.output"; payload: SessionOutput }
  | { kind: "session.resize_applied"; payload: ResizeAppliedPayload }
  | { kind: "session.flow_blocked"; payload: FlowBlockedPayload }
  | { kind: "session.exited"; payload: SessionExit }
  | { kind: "session.owner_changed"; payload: OwnerChangedPayload }
  | { kind: "session.replay_required"; payload: ReplayRequiredPayload }
  | { kind: "intervention.reported"; payload: InterventionNotice }
  | { kind: "mission.changed"; payload: MissionChangedPayload }
  | { kind: "schedule.fired"; payload: ScheduleFiredPayload }
  | { kind: "auto_continue.changed"; payload: AutoContinueEventPayload }
  /** 자동 입력 규칙의 변화(만들기·실행·보류·멈춤·끝). 목록은 다시 읽는다. */
  | { kind: "automation.changed"; payload: AutomationChangedPayload }
  | { kind: "summary.updated"; payload: { record: SummaryRecord } }
  | { kind: "remote.state_changed"; payload: unknown }
);

export type DaemonEventListener = (event: DaemonEvent) => void;

export interface EventSubscription {
  dispose(): void;
}

export interface DaemonEventStream {
  subscribe(listener: DaemonEventListener): EventSubscription;
}

export interface LaunchOutcome {
  workload_id: WorkloadId;
  /** null while a managed launch sits in the queue (no PTY yet — U14). */
  session_id: SessionId | null;
  state: WorkloadState;
  effective_policy: LaunchPolicy;
  missing_capabilities: string[];
  gpu_device_id?: string | null;
  disk_reservation?: { mount: string; bytes: string } | null;
}

export interface CancelParams {
  /** Immediately kill the owned process group instead of waiting for graceful exit. */
  force?: boolean;
  request_id: RequestId;
  workload_id: WorkloadId;
}

export interface CancelResult {
  state: WorkloadState;
}

export interface ReprioritizeParams {
  workload_id: WorkloadId;
  priority: Priority;
}

export interface ReprioritizeResult {
  queue: QueueEntry[];
}

export interface UpdatePolicyParams {
  workload_id: WorkloadId;
  policy: LaunchPolicy;
}

export interface UpdatePolicyResult {
  workload_id: WorkloadId;
  policy: LaunchPolicy;
}

export interface ProcessSummary {
  identity: ProcessIdentity;
  name: string;
  cpu_cores: Metric<number>;
  resident_bytes: Metric<U64String>;
}

export interface ProcessesParams {
  workload_id: WorkloadId;
  cursor: string | null;
  limit: number;
}

export interface ProcessesResult {
  processes: ProcessSummary[];
  next_cursor: string | null;
}

export interface HandoffRoutes {
  opencode_openai: boolean;
  kimi_models: string[];
  kimi_catalog: string[];
}
export interface HandoffRule {
  automation_rule_id?: string;
  source_id: string;
  request_id: string;
  provider: string;
  cwd?: string;
  status: "armed" | "review" | "interrupted" | "launching" | "completed" | "failed";
  session_id?: string;
  workload_id?: string;
  error?: string;
}
export type HandoffRuleAction =
  | { action: "list" }
  | { action: "cancel" | "ack" | "resume"; source_id: string; request_id: string }
  | { action: "clear"; source_id: string; after_seq: string }
  | (({ action: "arm" } | { action: "arm_automation"; rule_id: string }) & {
      source_id: string; pid: number; agent: string; conversation: string | null; after_seq: string;
      resume_on_exit?: boolean; switch_at_percent?: number; provider: string; model: string; request: LaunchRequest; prompt_header: string;
      summary_language?: "ko" | "en";
    });

export interface HandoffContext {
  recent: string;
  summary_available?: boolean;
  brief?: string | null;
  first_seq: string;
  last_seq: string;
  reader_argv: string[];
  source_pid: number | null;
  cwd: string | null;
  children: string[] | null;
}

export type HandoffPreview = Pick<HandoffContext, "first_seq" | "last_seq" | "source_pid" | "cwd"> & {
  language: "ko" | "en";
};

export interface DetachParams {
  session_id: SessionId;
  view_id: ViewId;
}

export interface DetachResult {
  detached: true;
}

export interface TakeControlParams {
  session_id: SessionId;
  view_id: ViewId;
  expected_owner: ViewId | null;
}

export interface TakeControlResult {
  epoch: string;
  owner_view_id: ViewId;
}

export interface RetentionSetLimitParams {
  session_id: SessionId;
  max_bytes: U64String;
}

export interface RetentionSetLimitResult {
  max_bytes: U64String;
}

/**
 * RPC methods from 01-contracts §4. `sessionAck` is fire-and-forget on the
 * data connection (정상 처리 시 별도 응답 없음).
 */
export type LoginAgentStatus = "disabled" | "registered" | "needs_repair" | "needs_approval";

export interface RemoteAccessStatus {
  enabled: boolean;
  listen: string;
  host_id: string;
  host_name: string;
  listener: { state: string; address?: string; reason?: string };
  listen_candidates?: string[];
  interface_scan_ok?: boolean;
  daemon_build?: string;
  pairing_expires_at_ms?: number | null;
  connected_devices: string[];
}

export interface RemoteDevice {
  device_id: string;
  name: string;
  paired_at_ms: number;
  last_seen_ms: number;
}

export interface PairingOffer {
  invite?: string;
  code: string;
  expires_at_ms: number;
  listen: string;
  host_id: string;
  host_name: string;
}

export interface MissionQueueTarget {
  mission_id: string;
  task_id: string;
}

export interface HostInfo {
  /** Last dispatch pass, one-based among queued mission tasks. Absent without a ticket. */
  mission_queue_v1?: { position: number; total: number };
  host_name: string;
  os: string;
  arch: string;
  home_dir: string | null;
  daemon_build: string;
  /** Mount containing daemon journals; absent on older daemons, null when unknown. */
  journal_disk_mount?: string | null;
  gpu_placement_v1?: { total: number; available: number };
  journal_disk_placement_v1?: { mount: string; available_bytes: string };
  /** Ledger commitments, including reservations held by surviving descendants. */
  /** `active`/`concurrency`: the daemon's managed_concurrency check (newer daemons). */
  /** `cpu_slot_capacity`: its CPU slot limit, from the CPUs it may use (newer daemons). */
  reservation_placement_v1?: {
    reservation_bytes: string;
    cpu_slots: number;
    active?: number;
    concurrency?: number;
    cpu_slot_capacity?: number;
    /** Reported together when host.info has a total memory sample. */
    host_reserve_bytes?: string;
    managed_budget_bytes?: string;
  };
}

/** Compact projection for mission.progress. Counts exclude cancelled and superseded tasks. */
export interface MissionProgress {
  mission_id: string;
  revision: string;
  total: number;
  done: number;
  running: number;
  /** Older daemons include live approval waits in running. */
  awaiting_input?: number;
  /** A confirmed CLI exit can precede validation and Git capture. */
  finalizing?: number;
  finalizing_since?: string | null;
  /** Live runs without output yet. A prepared run counts as starting. Absent from older daemons. */
  starting?: number;
  stopping?: number;
  /** Tasks that only wait for their turn, without automatic retries. Absent from older daemons. */
  waiting?: number;
  current_task: string | null;
  automatic_wait: number;
  running_binding_ids: string[];
  repair_cycle?: number | null;
  repair_pending?: boolean;
  /** The request to answer first. `task` is null unless it concerns exactly one. Absent from older daemons. */
  awaiting_request?: { kind: DecisionKind; task: string | null };
}

export interface RunSaveStatus {
  pending: {
    ticket: string;
    failures: number;
    reason: "revision_conflict" | "storage_unavailable";
    journaled: boolean;
    stage?: "pending" | "local_upload" | "receipt" | "database_receipt" | "file_receipt";
    reserved_retry?: boolean;
    requested: boolean;
    retry_after_ms: number;
  } | null;
}

export interface DaemonClient {
  /** The native macOS login registration. Omit enabled to inspect it. */
  loginAgent?(enabled?: boolean): Promise<LoginAgentStatus>;
  readonly events: DaemonEventStream;

  /**
   * Optional native-transport health seam. Browser mocks omit it; the Tauri
   * client exposes it so the session controller can recover a dead data pipe
   * even when the control RPC connection is still healthy.
   *
   * `daemonOutdated` is the build/version handshake result: the connected
   * daemon was built from a different source than this app (or is an OLD
   * daemon that predates the check). It never blocks the connection — it drives
   * the status line of the Settings → General daemon restart row.
   */
  transportStatus?(): Promise<{
    controlAlive: boolean;
    dataAlive: boolean;
    generation: number;
    daemonOutdated: boolean;
  }>;
  reconnectTransport?(): Promise<void>;
  remoteStatus?(): Promise<RemoteAccessStatus>;
  remoteEnable?(listen?: string): Promise<RemoteAccessStatus>;
  remoteDisable?(): Promise<RemoteAccessStatus>;
  remotePairBegin?(deviceName?: string): Promise<PairingOffer>;
  remotePairCancel?(expiresAtMs: number): Promise<void>;
  remoteDevices?(): Promise<RemoteDevice[]>;
  remoteRevoke?(deviceId: string): Promise<boolean>;
  /** Input per source since `sinceMs` (this computer and paired devices): counts only. Older daemons lack it. */
  remoteInputSources?(sinceMs?: number): Promise<InputSourcesResult>;
  hostInfo?(target?: MissionQueueTarget): Promise<HostInfo>;
  hostListShells?(): Promise<DetectedShell[]>;
  hostLocateProgram?(name: string): Promise<string | null>;
  hostGitBranch?(cwd: string): Promise<{ name: string; detached: boolean; top_level?: string | null } | null>;
  hostUploadBegin?(name: string, size: number): Promise<string>;
  hostUploadChunk?(uploadId: string, seq: number, dataB64: string): Promise<void>;
  hostUploadEnd?(uploadId: string): Promise<string>;
  /**
   * Retire the current (outdated) daemon without killing workloads
   * (`daemon.shutdown { stop_workloads: false }`), then reconnect so a fresh
   * daemon is spawned. A daemon that is already current is left alone unless
   * `force` is set (the explicit, confirmed restart in Settings). Its PTYs
   * still end with it: panes come back as "backend restarted". Optional:
   * browser mocks omit it.
   */
  restartDaemon?(options?: { force?: boolean }): Promise<void>;
  /** Release frontend-only resources. Never terminates daemon workloads. */
  dispose?(): void;

  systemSnapshot(): Promise<Snapshot>;
  workloadLaunch(request: LaunchRequest): Promise<LaunchOutcome>;
  /** `placementGeneration`: the `transportStatus().generation` an automatic
   * placement was decided on; the launch then runs only on that connection. */
  workloadLaunchReservedShell?(request: LaunchRequest, placementGeneration?: number): Promise<LaunchOutcome>;
  workloadLaunchReservedShellArch?(request: LaunchRequest, architecture: "aarch64" | "x86_64", placementGeneration?: number): Promise<LaunchOutcome>;
  workloadLaunchReservedShellGpu?(request: LaunchRequest, architecture?: "aarch64" | "x86_64", placementGeneration?: number): Promise<LaunchOutcome>;
  workloadLaunchReservedShellResources?(request: LaunchRequest, diskBytes: number, gpu: boolean, architecture?: "aarch64" | "x86_64", placementGeneration?: number): Promise<LaunchOutcome>;
  workloadCancel(params: CancelParams): Promise<CancelResult>;
  workloadCancelQueued?(params: CancelParams): Promise<CancelResult>;
  workloadReprioritize(params: ReprioritizeParams): Promise<ReprioritizeResult>;
  workloadUpdatePolicy(params: UpdatePolicyParams): Promise<UpdatePolicyResult>;
  workloadProcesses(params: ProcessesParams): Promise<ProcessesResult>;
  sessionAttach(params: AttachParams): Promise<AttachResult>;
  sessionDetach(params: DetachParams): Promise<DetachResult>;
  /**
   * Release the transport-side output route of one view (Tauri bridge:
   * drops the per-view channel so neither heap keeps it). Fire-and-forget;
   * mocks omit it. Called whenever a pipeline is thrown away — close,
   * retry, controller dispose — not on detach alone, since a detached view
   * may still be re-attached through the same pipeline.
   */
  sessionUnsubscribe?(params: DetachParams): void;
  sessionInput(params: InputParams): Promise<InputResult>;
  sessionResize(params: ResizeParams): Promise<ResizeResult>;
  sessionAck(ack: SessionAck): void;
  sessionTakeControl(params: TakeControlParams): Promise<TakeControlResult>;
  /**
   * 이 창이 지금 보고 있는 세션을 데몬에 알린다(08-pressure-relief §1).
   * `session_id: null`은 "이 창은 아무 세션도 보고 있지 않다"는 뜻이다.
   * 압력 완화 판단에만 쓰이므로 실패는 호출부가 조용히 흡수한다.
   */
  sessionFocus(params: SessionFocusParams): Promise<SessionFocusResult>;
  /**
   * 한 세션의 압력 완화를 사람이 직접 바꾼다(08-pressure-relief §2).
   * `yield`는 수동 양보(자동 복원 없음), `restore`는 즉시 복원(압력이 남아
   * 있으면 이번 에피소드 동안 보호), `protect`/`unprotect`는 고정 보호
   * 표시다(`protect`는 양보 중인 세션을 함께 복원한다). 데몬은 모르는·끝난
   * 세션을 INVALID_ARGUMENT로 거절한다.
   */
  sessionRelief(params: SessionReliefParams): Promise<SessionReliefResult>;
  /**
   * 자동 양보 정책 토글(08 §2 `relief.set_policy`). 끄면 새 양보만 멈추고,
   * 이미 양보된 세션은 회복 경로나 수동 복원으로 돌아온다.
   */
  reliefSetPolicy(params: ReliefPolicyParams): Promise<ReliefPolicy>;
  /**
   * 자원 가드 수동 일시정지(08 §5). 수동 정지는 자동 재개 대상이 아니다.
   */
  workloadSuspend(params: WorkloadSuspendParams): Promise<WorkloadGuardResult>;
  /** 자원 가드 일시정지 해제(08 §5). */
  workloadResume(params: WorkloadSuspendParams): Promise<WorkloadGuardResult>;
  /** 자원 가드 정책 변경(08 §5 `guard.set_policy`). */
  guardSetPolicy(params: GuardPolicyParams): Promise<GuardPolicy>;
  retentionSetLimit(params: RetentionSetLimitParams): Promise<RetentionSetLimitResult>;
  /** 최근 개입 알림(재시작 후 알림센터 복원용 — W1-5). */
  interventionList(): Promise<InterventionNotice[]>;
  /**
   * 기록된 AI 에이전트 세션 목록(01 §6 `agent_session.list`). 데몬이 이미
   * (agent, agent_session_id)로 중복을 제거해 돌려주고, `active`는 지금
   * 살아 있는 워크로드가 그 세션을 돌리고 있다는 뜻이다. 구 데몬에는
   * 메서드가 없으므로 호출부는 실패를 빈 목록으로 흡수한다.
   */
  agentSessionList(params?: AgentSessionListParams): Promise<AgentSessionRecord[]>;
  /** 목록에서 한 건 제거(`agent_session.forget`) — 기록만 지우고 실행은 건드리지 않는다. */
  agentSessionForget(params: AgentSessionForgetParams): Promise<AgentSessionForgetResult>;
  /**
   * 예약 명령 만들기(`schedule.create`). 지정 시각에 데몬이 그 세션의
   * PTY에 명령을 타이핑한다(창을 닫아도 살아 있다). 구 데몬에는 메서드가
   * 없으므로 호출부는 실패를 흡수한다.
   */
  scheduleCreate(params: ScheduleCreateParams): Promise<ScheduleCreateResult>;
  /** 최근 예약 목록(`schedule.list`) — pending·종착 상태 포함. */
  scheduleList(params?: ScheduleListParams): Promise<ScheduledCommand[]>;
  /** Optional for older client implementations; an empty cursor starts at the first page. */
  scheduleListPage?(params?: ScheduleListParams): Promise<ScheduleListPage>;
  /** pending 예약 취소(`schedule.cancel`). 이미 발사했으면 cancelled: false. */
  scheduleCancel(params: ScheduleCancelParams): Promise<ScheduleCancelResult>;
  /**
   * 자동 입력 규칙 만들기(`automation.create`). 조건(반복·무출력·출력 문구)이
   * 차면 데몬이 대상 터미널에 텍스트를 입력한다 — 창을 닫아도 돈다. 구 데몬에는
   * 메서드가 없으므로 호출부가 실패를 안내한다.
   */
  automationCreate(params: AutomationCreateParams): Promise<AutomationRuleSnapshot>;
  /** 규칙 전부(대상별 진행 상황 포함) + 최근 변화(`automation.list`). */
  automationList(): Promise<AutomationListResult>;
  /** 이전 기록은 마지막 event_id 앞부터 조회한다. */
  automationHealth?(): Promise<AutomationHealth>;
  terminalProject?(request: TerminalProjectRequest): Promise<TerminalProjectResult>;
  terminalPalette?(request: PaletteRequest): Promise<PaletteResult>;
  terminalLink?(request: TerminalLinkRequest): Promise<TerminalLinkList>;
  automationFields?(request: AutomationFieldRequest): Promise<AutomationFieldReport>;
  automationContext?(request: AutomationContextRequest): Promise<AutomationContextResult>;
  automationCommit?(request: AutomationCommitRequest): Promise<AutomationCommitResult>;
  automationProviders?(request: AutomationProviderRequest): Promise<AutomationProviderReport>;
  automationDiagnostics?(): Promise<AutomationDiagnostics>;
  automationVersions?(request: AutomationVersionRequest): Promise<AutomationVersions>;
  automationQuality?(offset?: number, revision?: string): Promise<AutomationQualityPage>;
  automationHistoryQuery?(query: Partial<AutomationHistoryQuery>): Promise<AutomationHistorySlice>;
  automationHistoryManage?(params: AutomationHistoryManage): Promise<number>;
  automationHistoryPage?(before?: string): Promise<AutomationHistoryPage>;
  /** 멈춤·재개 또는 정의 교체(`automation.update`). */
  automationUpdate(params: AutomationUpdateParams): Promise<AutomationRuleSnapshot>;
  /** Only an in-process executor can prove that a rejected call never reached dispatch.
   * A missing receipt over RPC is always inconclusive. */
  automationFireAccepted?(ruleId: string, requestId: string): boolean | undefined;
  /** 규칙 삭제(`automation.delete`). 없던 규칙이면 deleted: false. */
  automationDelete(params: AutomationDeleteParams): Promise<AutomationDeleteResult>;
  /**
   * AI 작성기 연결(`automation.ai.get`) — OpenAI 호환 API 주소·모델·키 저장 여부. 키 값은
   * 돌려주지 않는다. 구 데몬에는 메서드가 없다.
   */
  automationAiGet(): Promise<AutomationAiConfigResult>;
  /** 연결 저장(`automation.ai.set`). `api_key`가 없으면 저장된 키를 두고, ""면 지운다. */
  automationAiSet(params: AutomationAiSetParams): Promise<AutomationAiConfigResult>;
  /** 지정한 주소의 연결과 키를 지운다. 주소를 생략하면 현재 연결을 지운다. */
  automationAiClear(params?: AutomationAiClearParams): Promise<AutomationAiConfigResult>;
  /** 저장된 연결로 짧게 불러 본다(`automation.ai.test` — 최대 30초쯤 걸린다). */
  automationAiTest(): Promise<AutomationAiTestResult>;
  /** 현재 데몬이 개요 RPC를 명시적으로 거부했을 때만 참이다. */
  readonly outlineUnsupported?: boolean;
  missionOutline?(params: OutlineRequest, signal?: AbortSignal): Promise<MissionOutline>;
  /**
   * 이 주소에서 고를 수 있는 모델(`automation.ai.models` — OpenAI 호환 `/models`). 저장하지
   * 않는다. `api_key`가 없으면 같은 API 주소의 키를 쓰고, ""면 키 없이 부른다.
   */
  automationAiModels(params: AutomationAiModelsParams): Promise<AutomationAiModelsResult>;
  /** 저널 전체 substring 검색(W2 — 스크롤백 밖 과거 출력). */
  handoffRoutes(): Promise<HandoffRoutes>;
  handoffRules(action: HandoffRuleAction): Promise<HandoffRule[]>;
  sessionHandoff(sessionId: string, afterSeq: string, summaryFor?: HandoffPreview): Promise<HandoffContext>;
  sessionSearch(params: SessionSearchParams): Promise<SessionSearchResult>;
  /**
   * 관측 게이트웨이 상태(정책·수신 포트·토큰 장부). Z.ai 라우팅 Claude pane의
   * 업스트림 트래픽이 데몬을 거쳐 갈 때 세션별 사용량을 싣는다. 구 데몬에는
   * 메서드가 없으므로 호출부는 실패를 조용히 흡수한다.
   */
  gatewayStatus(): Promise<GatewayStatus>;
  /** 관측 라우팅 on/off(`enabled`)와 킬 스위치(`blocked`). 지정한 것만 바뀐다. */
  gatewaySetPolicy(params: GatewayPolicyParams): Promise<GatewayPolicy>;
  summaryList?(params?: SummaryListParams): Promise<SummaryListResult>;
  summarySet?(sessionId: string, enabled: boolean): Promise<SummaryRecord>;
  summaryRunNow?(sessionId: string, signal?: AbortSignal): Promise<SummaryRecord>;
  /**
   * A person's reviewed draft, written only while the terminal shows nothing
   * newer than `expected_output_seq`. Every error except INPUT_OUTCOME_UNKNOWN
   * (or a lost connection) means nothing was written; never retry it blindly.
   */
  summaryDraftSend?(params: SummaryDraftSendParams): Promise<InputResult>;
  summaryConfigGet?(): Promise<SummaryConfig>;
  summaryConfigSet?(config: SummaryConfig): Promise<SummaryConfig>;

  // ------------------------------------------------------------ O1 mission RPCs
  //
  // O1 orchestration surface (ticket O04, contracts.ts `Rpc`). Mutations are
  // CAS-guarded (`expected_revision`) and idempotent per `request_id`; reads
  // synchronize through immutable snapshots plus the `mission.events` tail.
  // Seq/revision values are decimal wire strings (U64String), never numbers.

  /** Create a draft mission from a staged goal artifact; emits `mission.changed`. */
  repositoryInspect(params: RepositoryInspectParams): Promise<RepositoryInspectResult>;
  missionCreate(params: MissionCreateParams): Promise<MutationResult>;
  missionList(params: MissionListParams): Promise<MissionListResult>;
  missionProgress?(params: { mission_ids: string[] }): Promise<{ items: MissionProgress[] }>;
  /** Materialize (or page through) an immutable entity snapshot, 50 entities per page. */
  missionSnapshot(params: MissionSnapshotParams): Promise<SnapshotPage>;
  /** Committed events strictly after `after_seq`, with the current high watermark. */
  missionEvents(params: MissionEventsParams): Promise<MissionEventsResult>;
  missionControl(params: MissionControlParams): Promise<MutationResult>;
  missionAccept(params: MissionAcceptParams): Promise<MutationResult>;
  missionMessage(params: MissionMessageParams): Promise<MutationResult>;
  missionPlanApply(params: MissionPlanApplyParams): Promise<MutationResult>;
  missionTaskControl(params: MissionTaskControlParams): Promise<MutationResult>;
  missionPolicyUpdate(params: MissionPolicyUpdateParams): Promise<MutationResult>;
  missionFindingResolve(params: MissionFindingResolveParams): Promise<MutationResult>;
  missionDecisionAnswer(params: MissionDecisionAnswerParams): Promise<MutationResult>;
  /** Timeout recovery: replay the stored first response of a mutation (01 §2). */
  missionRequestGet(params: MissionRequestGetParams): Promise<MissionRequestGetResult>;
  /** Tail one run's bounded activity spool (immutable chunk refs, 01 §4). */
  missionActivity(params: MissionActivityParams): Promise<MissionActivityResult>;
  missionRunSaveStatus?(params: { mission_id: string; run_id: string }): Promise<RunSaveStatus>;
  missionRunRetrySave?(params: { mission_id: string; run_id: string; ticket: string }): Promise<RunSaveStatus>;
  /**
   * The user confirms an unknown/interrupted run's process is gone although the
   * daemon has no termination evidence (`mission.run.attest_exited`). Releases
   * the run's slot/lease/reservation as `user_attested`; the provider outcome
   * and external effects stay unknown. INVALID_STATE +
   * `attestation_not_applicable` when the run is not such a candidate.
   */
  missionRunAttestExited(params: MissionRunAttestExitedParams): Promise<MutationResult>;
  /** Bounded size estimate of daemon-owned mission worktrees still on disk. */
  workspaceUsage(params: WorkspaceUsageParams): Promise<WorkspaceUsageResult>;
  /**
   * User-requested removal of a terminal mission's daemon-owned worktrees.
   * Dirty/unowned/active ones are kept with a reason; accepted result commits
   * stay fetchable. Never touches the user's checkout.
   */
  workspaceCleanup(params: WorkspaceCleanupParams): Promise<WorkspaceCleanupResult>;
  bindingList(): Promise<BindingListResult>;
  /** Create with `expected_revision` "0"; otherwise CAS against the stored revision. */
  bindingSave(params: BindingSaveParams): Promise<BindingSaveResult>;
  /** Cheap probe: install metadata/auth only, never a paid inference call. */
  bindingProbe(params: BindingProbeParams): Promise<BindingProbeResult>;
  /**
   * Read-only discovery of installed codex/claude/opencode CLIs (always in that
   * order): absolute path, local `--version`, login-marker presence, configured
   * default model, and roles an unsaved subscription binding would pass the
   * start gate for. Stores nothing and never returns credential contents.
   */
  runtimeDetect(): Promise<RuntimeDetectResult>;
  templateList(params: TemplateListParams): Promise<TemplateListResult>;
  templateSave(params: TemplateSaveParams): Promise<TemplateSaveResult>;
  verificationList(params: VerificationListParams): Promise<VerificationListResult>;
  verificationSave(params: VerificationSaveParams): Promise<VerificationSaveResult>;
  /** Open a chunked upload; `chunk_bytes`-sized base64 writes follow. */
  artifactBegin(params: ArtifactBeginParams): Promise<ArtifactBeginResult>;
  /** Append at the expected offset only; re-sent identical bytes are idempotent. */
  artifactWrite(params: ArtifactWriteParams): Promise<ArtifactWriteResult>;
  /** Verify length + SHA-256, then seal the upload into an immutable artifact. */
  artifactCommit(params: ArtifactCommitParams): Promise<ArtifactRef>;
  artifactRead(params: ArtifactReadParams): Promise<ArtifactReadResult>;
}

/** Narrow client surface the session pipeline depends on (test seam). */
export interface PipelineClient {
  /** Pin the reviewed connection while a draft waits for earlier terminal input. */
  draftConnectionGuard?(): () => boolean;
  sessionAttach(params: AttachParams): Promise<AttachResult>;
  sessionInput(params: InputParams): Promise<InputResult>;
  summaryDraftSend?(params: SummaryDraftSendParams): Promise<InputResult>;
  sessionResize(params: ResizeParams): Promise<ResizeResult>;
  sessionAck(ack: SessionAck): void;
}
