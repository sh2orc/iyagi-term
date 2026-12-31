import type { RepositoryInspectParams } from "../../generated/RepositoryInspectParams";
import type { RepositoryInspectResult } from "../../generated/RepositoryInspectResult";
import type { DetectedShell } from "../terminal/shellProfiles";
/**
 * Real `DaemonClient` over the Tauri bridge (ticket I04).
 *
 * Transport only — ordering, replay gating and write-callback ACKs live in
 * `features/terminal/pipeline.ts` (02-runner §4); channel delivery is NOT
 * an ACK. Mapping:
 * - RPCs          → invoke('bridge_rpc') — id-matched Rust-side, 5s timeout
 * - lifecycle     → invoke('bridge_connect') + invoke('bridge_open_data')
 *                   (data_token TTL 5s → the client opens data immediately)
 * - control events→ invoke('bridge_subscribe_events') + Channel
 * - session output→ invoke('bridge_subscribe_session') + per-VIEW Channel
 *                   (registered BEFORE attach so eager replay records are
 *                   never dropped bridge-side; the pipeline buffers them).
 *                   The bridge keys channels by view: a re-attach replaces
 *                   the previous channel and `bridge_unsubscribe_session`
 *                   drops it, so long uptimes never accumulate channels.
 * - ACKs          → invoke('bridge_ack') on the data connection
 *
 * Retryable errors normally trigger one retry; DAEMON_UNAVAILABLE reconnects
 * first. Schedule mutations and automation requests that can start work are
 * sent once because they have no durable idempotency key.
 */

import type { ErrorCode } from "../../generated/ErrorCode";
import type { HostSample } from "../../generated/HostSample";
import type { ResourceSnapshotEvent } from "../../generated/ResourceSnapshotEvent";
import type { SessionOutput } from "../../generated/SessionOutput";
import type { Snapshot } from "../../generated/Snapshot";
import type { SnapshotPage } from "../../generated/SnapshotPage";
import type { InterventionNotice } from "../../generated/InterventionNotice";
import type { AgentSessionForgetParams } from "../../generated/AgentSessionForgetParams";
import type { AgentSessionForgetResult } from "../../generated/AgentSessionForgetResult";
import type { AgentSessionListParams } from "../../generated/AgentSessionListParams";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import type { ScheduleCancelParams } from "../../generated/ScheduleCancelParams";
import type { ScheduleCancelResult } from "../../generated/ScheduleCancelResult";
import type { ScheduleCreateParams } from "../../generated/ScheduleCreateParams";
import type { ScheduleCreateResult } from "../../generated/ScheduleCreateResult";
import type { ScheduleListParams } from "../../generated/ScheduleListParams";
import type { ScheduleListResult } from "../../generated/ScheduleListResult";
import type { ScheduledCommand } from "../../generated/ScheduledCommand";
import type { InputSourcesResult } from "../../generated/InputSourcesResult";
import type { HandoffContext, HandoffPreview, HandoffRule, HandoffRuleAction, HandoffRoutes, LoginAgentStatus, ScheduleListPage, RemoteAccessStatus, RemoteDevice, PairingOffer, HostInfo } from "../daemon/client";
import type { AutomationAiClearParams } from "../../generated/AutomationAiClearParams";
import type { AutomationAiConfigResult } from "../../generated/AutomationAiConfigResult";
import type { AutomationAiSetParams } from "../../generated/AutomationAiSetParams";
import type { MissionOutline, OutlineRequest } from "../missions/outline";
import type { AutomationAiTestResult } from "../../generated/AutomationAiTestResult";
import type { AutomationAiModelsParams } from "../../generated/AutomationAiModelsParams";
import type { AutomationAiModelsResult } from "../../generated/AutomationAiModelsResult";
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
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationRuleResult } from "../../generated/AutomationRuleResult";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import type { SessionFocusParams } from "../../generated/SessionFocusParams";
import type { SessionFocusResult } from "../../generated/SessionFocusResult";
import type { SessionReliefParams } from "../../generated/SessionReliefParams";
import type { SessionReliefResult } from "../../generated/SessionReliefResult";
import type { GatewayPolicy } from "../../generated/GatewayPolicy";
import type { GatewayPolicyParams } from "../../generated/GatewayPolicyParams";
import type { GatewayStatus } from "../../generated/GatewayStatus";
import type { ReliefPolicy } from "../../generated/ReliefPolicy";
import type { ReliefPolicyParams } from "../../generated/ReliefPolicyParams";
import type { WorkloadSuspendParams } from "../../generated/WorkloadSuspendParams";
import type { WorkloadGuardResult } from "../../generated/WorkloadGuardResult";
import type { GuardPolicyParams } from "../../generated/GuardPolicyParams";
import type { GuardPolicy } from "../../generated/GuardPolicy";
import type { SessionSearchParams } from "../../generated/SessionSearchParams";
import type { SessionSearchResult } from "../../generated/SessionSearchResult";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import type { SummaryConfig } from "../../generated/SummaryConfig";
import type { SummaryListParams } from "../../generated/SummaryListParams";
import type { SummaryListResult } from "../../generated/SummaryListResult";
import type { SummaryDraftSendParams } from "../../generated/SummaryDraftSendParams";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import type { ArtifactBeginParams } from "../../generated/ArtifactBeginParams";
import type { ArtifactBeginResult } from "../../generated/ArtifactBeginResult";
import type { ArtifactCommitParams } from "../../generated/ArtifactCommitParams";
import type { ArtifactReadParams } from "../../generated/ArtifactReadParams";
import type { ArtifactReadResult } from "../../generated/ArtifactReadResult";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { ArtifactWriteParams } from "../../generated/ArtifactWriteParams";
import type { ArtifactWriteResult } from "../../generated/ArtifactWriteResult";
import type { BindingListResult } from "../../generated/BindingListResult";
import type { BindingProbeParams } from "../../generated/BindingProbeParams";
import type { BindingProbeResult } from "../../generated/BindingProbeResult";
import type { BindingSaveParams } from "../../generated/BindingSaveParams";
import type { BindingSaveResult } from "../../generated/BindingSaveResult";
import type { MissionErrorCode } from "../../generated/MissionErrorCode";
import type { MissionAcceptParams } from "../../generated/MissionAcceptParams";
import type { MissionActivityParams } from "../../generated/MissionActivityParams";
import type { MissionActivityResult } from "../../generated/MissionActivityResult";
import type { MissionControlParams } from "../../generated/MissionControlParams";
import type { MissionCreateParams } from "../../generated/MissionCreateParams";
import type { MissionDecisionAnswerParams } from "../../generated/MissionDecisionAnswerParams";
import type { MissionEventsParams } from "../../generated/MissionEventsParams";
import type { MissionEventsResult } from "../../generated/MissionEventsResult";
import type { MissionFindingResolveParams } from "../../generated/MissionFindingResolveParams";
import type { MissionListParams } from "../../generated/MissionListParams";
import type { MissionListResult } from "../../generated/MissionListResult";
import type { MissionProgress, RunSaveStatus } from "../daemon/client";
import type { MissionMessageParams } from "../../generated/MissionMessageParams";
import type { MissionPlanApplyParams } from "../../generated/MissionPlanApplyParams";
import type { MissionPolicyUpdateParams } from "../../generated/MissionPolicyUpdateParams";
import type { MissionRequestGetParams } from "../../generated/MissionRequestGetParams";
import type { MissionRequestGetResult } from "../../generated/MissionRequestGetResult";
import type { MissionRunAttestExitedParams } from "../../generated/MissionRunAttestExitedParams";
import type { MissionSnapshotParams } from "../../generated/MissionSnapshotParams";
import type { MissionTaskControlParams } from "../../generated/MissionTaskControlParams";
import type { MutationResult } from "../../generated/MutationResult";
import type { RuntimeDetectResult } from "../../generated/RuntimeDetectResult";
import type { TemplateListParams } from "../../generated/TemplateListParams";
import type { TemplateListResult } from "../../generated/TemplateListResult";
import type { TemplateSaveParams } from "../../generated/TemplateSaveParams";
import type { TemplateSaveResult } from "../../generated/TemplateSaveResult";
import type { VerificationListParams } from "../../generated/VerificationListParams";
import type { VerificationListResult } from "../../generated/VerificationListResult";
import type { VerificationSaveParams } from "../../generated/VerificationSaveParams";
import type { VerificationSaveResult } from "../../generated/VerificationSaveResult";
import type { WorkspaceCleanupParams } from "../../generated/WorkspaceCleanupParams";
import type { WorkspaceCleanupResult } from "../../generated/WorkspaceCleanupResult";
import type { WorkspaceUsageParams } from "../../generated/WorkspaceUsageParams";
import type { WorkspaceUsageResult } from "../../generated/WorkspaceUsageResult";
import type {
  CancelParams,
  CancelResult,
  DaemonClient,
  DaemonEvent,
  DaemonEventListener,
  EventSubscription,
  LaunchOutcome,
  ProcessesParams,
  ProcessesResult,
  ReprioritizeParams,
  ReprioritizeResult,
  RetentionSetLimitParams,
  RetentionSetLimitResult,
  RpcErrorDetails,
  TakeControlParams,
  TakeControlResult,
  UpdatePolicyParams,
  UpdatePolicyResult,
} from "../daemon/client";
import { isOutlineUnsupportedError, RpcClientError } from "../daemon/client";
import type { AttachParams } from "../../generated/AttachParams";
import type { AttachResult } from "../../generated/AttachResult";
import type { InputParams } from "../../generated/InputParams";
import type { InputResult } from "../../generated/InputResult";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { ResizeParams } from "../../generated/ResizeParams";
import type { ResizeResult } from "../../generated/ResizeResult";
import type { SessionAck } from "../../generated/SessionAck";
import { MockDaemonClient } from "../daemon/mockClient";
import { t } from "../../i18n";
import type { IpcAdapter } from "./ipc";
import { isTauri, tauriIpcAdapter } from "./ipc";

/** Wire envelope of both bridge channel kinds: `{event, payload}`. */
interface BridgeEventEnvelope {
  event: string;
  payload: unknown;
  host_id?: string;
}

/** Serialized `term_contracts::error::RpcError` rejected by invoke. */
interface RpcErrorShape {
  code: string;
  message: string;
  retryable: boolean;
  details?: unknown;
}

type EventPayload<K extends DaemonEvent["kind"]> = Extract<DaemonEvent, { kind: K }>["payload"];

/** Per-call transport hooks. */
interface RpcHooks {
  /** A reviewed input must not wait for or cross a reconnect. */
  requiredGeneration?: number;
  cancellation?: { signal: AbortSignal; method: string; generation?: string };
  /** Runs after a DAEMON_UNAVAILABLE reconnect, before the retried call. */
  afterReconnect?: () => Promise<void>;
}

type TransportStatus = Awaited<ReturnType<NonNullable<DaemonClient["transportStatus"]>>>;

export class RealDaemonClient implements DaemonClient {
  readonly events = {
    subscribe: (listener: DaemonEventListener): EventSubscription => {
      this.listeners.add(listener);
      void this.ensureConnected().catch(() => undefined);
      return {
        dispose: () => {
          this.listeners.delete(listener);
        },
      };
    },
  };

  private readonly listeners = new Set<DaemonEventListener>();
  private readonly ipc: IpcAdapter;
  private readonly sessionChannelIds = new Map<string, number>();
  private connectPromise: Promise<void> | null = null;
  private reconnectPromise: Promise<void> | null = null;
  // Invalidate pending IPC responses as soon as a reconnect starts, before the next hello.
  private connectionAttempt = 0;
  private statusRequest = 0;
  private lastStatus: { request: number; attempt: number; value: TransportStatus } | null = null;
  private remoteUpdateRequired = false;
  private eventChannel: unknown = null;
  private transportGeneration = 0;
  private outlineGenerationSupportedOn?: number;
  private daemonId?: string;
  private outlineUnavailable?: { daemon: string | number; error: RpcClientError };
  /** Control connection behind `transportGeneration` (daemon hello id). */
  private transportConnectionId: string | null = null;
  private disposed = false;
  private readonly uuid: () => string;

  constructor(
    ipc: IpcAdapter = tauriIpcAdapter,
    uuid: () => string = () => crypto.randomUUID(),
    readonly hostId = "local",
    private readonly clientLabel?: string,
  ) {
    this.uuid = uuid;
    this.ipc = hostId === "local" ? ipc : {
      invoke: (command, args) => ipc.invoke(command,
        command.startsWith("bridge_") ? { ...args, hostId } : args),
      channel: (onMessage) => ipc.channel(onMessage),
    };
  }

  // ---------------------------------------------------------------- lifecycle

  private ensureConnected(): Promise<void> {
    return this.reconnectPromise ?? this.connect();
  }

  private async connect(): Promise<void> {
    if (this.disposed) throw new Error("daemon client disposed");
    if (!this.connectPromise) {
      const attempt = ++this.connectionAttempt;
      const checkCurrent = () => {
        if (this.disposed) throw new Error("daemon client disposed");
        if (attempt !== this.connectionAttempt) throw new Error("daemon connection superseded");
      };
      this.connectPromise = (async () => {
        // bridge_connect returns HelloResult; the data_token TTL is 5s, so
        // the data connection opens immediately after it (01 §3).
        const hello = await this.ipc.invoke<{ connection_id?: unknown; daemon_id?: string } | undefined>("bridge_connect");
        checkCurrent();
        this.noteTransportConnection(hello?.connection_id);
        this.daemonId = hello?.daemon_id || undefined;
        await this.ipc.invoke("bridge_open_data");
        checkCurrent();
        if (this.eventChannel === null) {
          const channel = this.ipc.channel<BridgeEventEnvelope>((message) => {
            if (!this.disposed && attempt === this.connectionAttempt) this.dispatchEnvelope(message);
          });
          await this.ipc.invoke("bridge_subscribe_events", { onEvent: channel });
          checkCurrent();
          this.eventChannel = channel;
        }
        this.remoteUpdateRequired = false;
      })().catch(async (error: unknown) => {
        checkCurrent();
        if (this.hostId !== "local" && asRpcError(error)?.code === "PROTOCOL_MISMATCH") {
          this.remoteUpdateRequired = true;
        }
        this.eventChannel = null;
        // A half-open bridge (control up, data token already minted/burned)
        // would make every later bridge_open_data fail with INVALID_STATE;
        // tear it down so the next attempt re-hellos with a fresh token.
        // A replacement client may already be using this shared host bridge.
        // Disposing this client must not disconnect that newer connection.
        await this.ipc.invoke("bridge_disconnect").catch(() => undefined);
        checkCurrent();
        this.connectPromise = null;
        throw toClientError(error);
      });
    }
    return this.connectPromise;
  }

  /** Single-flight reconnect: full disconnect → fresh connect/resubscribe. */
  private reconnect(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("daemon client disposed"));
    if (!this.reconnectPromise) {
      this.reconnectPromise = (async () => {
        this.connectionAttempt += 1;
        this.connectPromise = null;
        this.eventChannel = null;
        await this.ipc.invoke("bridge_disconnect").catch(() => undefined);
        const before = this.transportGeneration;
        await this.connect();
        if (this.transportGeneration === before) this.transportGeneration += 1;
      })().finally(() => {
        this.reconnectPromise = null;
      });
    }
    return this.reconnectPromise;
  }

  loginAgent(enabled?: boolean): Promise<LoginAgentStatus> {
    return this.ipc.invoke("macos_login_agent", { enabled: enabled ?? null });
  }

  async transportStatus(): Promise<TransportStatus> {
    const request = ++this.statusRequest;
    const attempt = this.connectionAttempt;
    const generation = this.transportGeneration;
    const status = await this.ipc.invoke<{
      control_alive: boolean;
      data_alive: boolean;
      daemon_outdated?: boolean;
      connection_id?: string | null;
    }>("bridge_connection_status");
    if (this.disposed) throw new Error("daemon client disposed");
    // A poll can outlive a disconnect or be overtaken by another status check.
    const latest = this.lastStatus;
    if (latest && latest.request > request && latest.attempt === this.connectionAttempt &&
        latest.value.generation === this.transportGeneration) return { ...latest.value };
    if (attempt !== this.connectionAttempt || generation !== this.transportGeneration) {
      return this.transportStatus();
    }
    if (status.control_alive) this.noteTransportConnection(status.connection_id);
    const value = {
      controlAlive: status.control_alive,
      dataAlive: status.data_alive,
      generation: this.transportGeneration,
      daemonOutdated: status.daemon_outdated === true || this.remoteUpdateRequired,
    };
    this.lastStatus = { request, attempt, value };
    return { ...value };
  }

  async reconnectTransport(): Promise<void> {
    await this.reconnect();
  }

  remoteStatus(): Promise<RemoteAccessStatus> {
    return this.rpc("remote.status", {});
  }

  remoteEnable(listen?: string): Promise<RemoteAccessStatus> {
    return this.rpc("remote.enable", listen === undefined ? {} : { listen });
  }

  remoteDisable(): Promise<RemoteAccessStatus> {
    return this.rpc("remote.disable", {});
  }

  remotePairBegin(deviceName?: string): Promise<PairingOffer> {
    return this.rpc("remote.pair_begin", deviceName ? { device_name: deviceName } : {});
  }

  async remotePairCancel(expiresAtMs: number): Promise<void> {
    await this.rpc("remote.pair_cancel", { expires_at_ms: expiresAtMs });
  }

  async remoteDevices(): Promise<RemoteDevice[]> {
    const result = await this.rpc<{ devices: RemoteDevice[] }>("remote.devices", {});
    return result.devices;
  }

  async remoteRevoke(deviceId: string): Promise<boolean> {
    const result = await this.rpc<{ revoked: boolean }>("remote.revoke", { device_id: deviceId });
    return result.revoked;
  }

  async remoteInputSources(sinceMs?: number): Promise<InputSourcesResult> {
    return this.rpc("remote.input_sources", sinceMs === undefined ? {} : { since_ms: sinceMs });
  }

  hostInfo(target?: import("../daemon/client").MissionQueueTarget): Promise<HostInfo> {
    return this.rpc("host.info", target ? { mission_queue_v1: target } : {});
  }

  hostListShells(): Promise<DetectedShell[]> {
    return this.rpc("host.list_shells", {});
  }

  hostLocateProgram(name: string): Promise<string | null> {
    return this.rpc("host.locate_program", { name });
  }

  hostGitBranch(cwd: string): Promise<{ name: string; detached: boolean; top_level?: string | null } | null> {
    return this.rpc("host.git_branch", { cwd });
  }

  async hostUploadBegin(name: string, size: number): Promise<string> {
    const result = await this.rpc<{ upload_id: string }>("host.upload_begin", { name, size });
    return result.upload_id;
  }

  async hostUploadChunk(uploadId: string, seq: number, dataB64: string): Promise<void> {
    await this.rpc("host.upload_chunk", { upload_id: uploadId, seq, data_b64: dataB64 });
  }

  hostUploadEnd(uploadId: string): Promise<string> {
    return this.rpc<{ path: string }>("host.upload_end", { upload_id: uploadId }).then((result) => result.path);
  }

  /**
   * Retire the current (outdated) daemon without killing its workloads, then
   * reconnect so `bridge_connect` spawns a fresh daemon once the old one is
   * gone (02-runner §1: a redundant instance exits via the singleton lock).
   *
   * The shutdown request goes out through `invoke` directly, NOT the retrying
   * `rpc()` helper: the daemon may drop the control connection as it retires,
   * and a DAEMON_UNAVAILABLE retry there would reconnect and re-send shutdown
   * to the freshly spawned daemon. A dropped request is fine — reconnect
   * brings the new daemon up either way.
   *
   * A daemon that is already current is left alone: when an earlier restart
   * timed out but the fresh daemon came up afterwards, a second click would
   * otherwise retire that fresh daemon and every terminal with it. An unknown
   * status keeps the explicit request. `force` skips that check: the Settings
   * restart is confirmed by the user and also serves a current but stuck daemon.
   */
  async restartDaemon(options: { force?: boolean } = {}): Promise<void> {
    await this.ensureConnected();
    if (!options.force) {
      const outdated = await this.transportStatus().then((status) => status.daemonOutdated, () => true);
      if (!outdated) return;
    }
    try {
      await this.ipc.invoke("bridge_rpc", {
        id: this.uuid(),
        method: "daemon.shutdown",
        params: { stop_workloads: false },
      });
    } catch {
      // Expected when the daemon retires mid-request; reconnect regardless.
    }
    await this.reconnect();
  }

  /** HMR/controller replacement cleanup. The detached daemon keeps PTYs alive. */
  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.connectPromise = null;
    this.eventChannel = null;
  }

  // ------------------------------------------------------------------- events

  private dispatchEnvelope(message: BridgeEventEnvelope): void {
    if (message.host_id !== this.hostId && (this.hostId !== "local" || message.host_id !== undefined)) return;
    // The native bridge groups queued records into one WebView delivery.
    // Keep each journal record intact: the pipeline still owns resize order
    // and acknowledges bytes only after xterm has consumed them.
    if (message.event === "session.output.batch" && Array.isArray(message.payload)) {
      for (const payload of message.payload) {
        // 한 레코드가 dispatch를 깨뜨려도(잘못된 base64 등) 묶음의 나머지까지
        // 버리지 않는다 — 저널 순서에 구멍이 나면 재생이 영영 끝나지 않는다.
        try {
          this.dispatchEnvelope({ event: "session.output", payload, host_id: message.host_id });
        } catch (error) {
          console.error("session.output dispatch failed", error);
        }
      }
      return;
    }
    const event = toDaemonEvent(message);
    if (!event) return;
    for (const listener of this.listeners) {
      // 리스너 하나의 예외가 여기서 새면 Tauri Channel은 다음 메시지 번호로
      // 넘어가지 않는다(onmessage가 정상 반환한 뒤에만 증가) — 그 뒤의 모든
      // 이벤트가 pendingMessages에 영영 쌓여 session.exited·출력·스냅샷이 앱
      // 전체에서 끊긴다. 한 리스너의 실패는 그 이벤트 하나로 끝낸다.
      try {
        listener(event);
      } catch (error) {
        console.error("daemon event listener failed", { event: message.event, error });
      }
    }
  }

  // --------------------------------------------------------------------- rpc

  private async rpc<T>(
    method: string,
    params: unknown,
    hooks: RpcHooks = {},
    retryAllowed = true,
  ): Promise<T> {
    const checkConnection = (dispatched = false) => {
      if (hooks.requiredGeneration !== undefined &&
          (this.disposed || this.reconnectPromise || hooks.requiredGeneration !== this.transportGeneration)) {
        if (dispatched) {
          // The old daemon may already have written the input. Keep the draft for review.
          throw new RpcClientError("INPUT_OUTCOME_UNKNOWN", "Connection changed during draft dispatch", false);
        }
        throw new RpcClientError("INVALID_STATE", "Connection changed before dispatch", false, { reason_code: "connection_changed" });
      }
    };
    checkConnection();
    await this.ensureConnected();
    if (this.disposed) throw new Error("daemon client disposed");
    checkConnection();
    const cancel = hooks.cancellation;
    cancel?.signal.throwIfAborted();
    // Reconnecting to the same process cannot add an RPC. Older hellos without
    // a daemon id can only be identified for the current transport generation.
    const daemon = this.daemonId ?? this.transportGeneration;
    if (method === "automation.ai.outline" && this.outlineUnavailable?.daemon === daemon) {
      throw this.outlineUnavailable.error;
    }
    const id = this.uuid();
    let unsubscribe: (() => void) | undefined;
    try {
      const request = this.ipc.invoke<T>("bridge_rpc", { id, method, params });
      const response = hooks.requiredGeneration === undefined ? request : request.finally(() => checkConnection(true));
      if (!cancel) return await response;
      const aborted = new Promise<never>((_, reject) => {
        const abort = () => {
          reject(cancel.signal.reason);
          // Target the original RPC on this host without retrying or reconnecting.
          void this.ipc.invoke("bridge_rpc", {
            id: this.uuid(), method: cancel.method,
            params: { request_id: id, ...(cancel.generation && { generation: cancel.generation }) },
          }).catch(() => undefined);
        };
        if (cancel.signal.aborted) return abort();
        cancel.signal.addEventListener("abort", abort, { once: true });
        unsubscribe = () => cancel.signal.removeEventListener("abort", abort);
      });
      return await Promise.race([response, aborted]);
    } catch (error) {
      cancel?.signal.throwIfAborted();
      const rpcError = asRpcError(error);
      if (this.hostId !== "local" && rpcError && (
        rpcError.code === "PROTOCOL_MISMATCH" || rpcError.code === "METHOD_NOT_FOUND"
        || (rpcError.code === "INVALID_ARGUMENT" && rpcError.message.startsWith("unknown method "))
      )) this.remoteUpdateRequired = true;
      if (method === "automation.ai.outline" && rpcError && isOutlineUnsupportedError(rpcError)) {
        const unavailable = new RpcClientError("INVALID_ARGUMENT", 'unknown method "automation.ai.outline"');
        if (daemon === (this.daemonId ?? this.transportGeneration)) {
          this.outlineUnavailable = { daemon, error: unavailable };
        }
        throw unavailable;
      }
      if (rpcError && retryAllowed && rpcError.retryable) {
        if (rpcError.code === "DAEMON_UNAVAILABLE") {
          await this.reconnect().catch(() => undefined);
          if (this.disposed) throw new Error("daemon client disposed");
          // Input may already have reached the PTY. Replaying the old epoch
          // after reconnect can mask a lost reply with STALE_EPOCH.
          if (method === "session.input") throw toClientError(error);
          // A reconnect clears the bridge's session-channel table; calls
          // that depend on a channel re-register it before retrying, or
          // the retried attach would succeed daemon-side with no route for
          // its output (a silently black terminal).
          // Let the controller retry the whole attach if the data channel is not ready.
          await hooks.afterReconnect?.();
        }
        // The retried call reuses its own fresh id; params carry the real
        // idempotency keys (request_id / input_id), 01 §7.
        return this.rpc<T>(method, params, hooks, false);
      }
      throw toClientError(error);
    } finally {
      unsubscribe?.();
    }
  }

  // --------------------------------------------------------- DaemonClient API

  async systemSnapshot(): Promise<Snapshot> {
    return this.rpc<Snapshot>("system.snapshot", {});
  }

  async workloadLaunch(request: LaunchRequest): Promise<LaunchOutcome> {
    // The dialog must see an ambiguous managed launch rather than a later
    // retry error that could conceal an already accepted request.
    return this.rpc<LaunchOutcome>("workload.launch", request, {}, request.mode !== "managed");
  }

  async workloadLaunchReservedShell(request: LaunchRequest, placementGeneration?: number): Promise<LaunchOutcome> {
    return this.rpc<LaunchOutcome>("workload.launch_reserved_shell", this.boundToPlacement(request, placementGeneration), {}, false);
  }

  async workloadLaunchReservedShellArch(request: LaunchRequest, architecture: "aarch64" | "x86_64", placementGeneration?: number): Promise<LaunchOutcome> {
    return this.rpc<LaunchOutcome>("workload.launch_reserved_shell_arch", this.boundToPlacement({ ...request, required_architecture: architecture }, placementGeneration), {}, false);
  }

  async workloadLaunchReservedShellGpu(request: LaunchRequest, architecture?: "aarch64" | "x86_64", placementGeneration?: number): Promise<LaunchOutcome> {
    return this.rpc<LaunchOutcome>("workload.launch_reserved_shell_gpu_v1", this.boundToPlacement(architecture ? { ...request, required_architecture: architecture } : request, placementGeneration), {}, false);
  }

  async workloadLaunchReservedShellResources(request: LaunchRequest, diskBytes: number, gpu: boolean, architecture?: "aarch64" | "x86_64", placementGeneration?: number): Promise<LaunchOutcome> {
    return this.rpc<LaunchOutcome>("workload.launch_reserved_shell_resources_v1", this.boundToPlacement({ ...request, required_disk_bytes: String(diskBytes), require_gpu: gpu, ...(architecture ? { required_architecture: architecture } : {}) }, placementGeneration), {}, false);
  }

  /** Another client of the shared host bridge can replace its connection
   * without this object's reconnect; count that as a new generation too. */
  private noteTransportConnection(id: unknown): void {
    if (typeof id !== "string" || !id || id === this.transportConnectionId) return;
    if (this.transportConnectionId !== null) this.transportGeneration += 1;
    this.daemonId = undefined;
    this.transportConnectionId = id;
  }

  /** An automatic placement runs only on the connection it was decided on:
   * the daemon refuses the launch on any other (`expected_connection_id`). */
  private boundToPlacement<T extends object>(params: T, placementGeneration: number | undefined): T {
    if (placementGeneration === undefined) return params;
    if (placementGeneration !== this.transportGeneration || this.transportConnectionId === null) {
      throw new RpcClientError("INVALID_STATE", "Host transport changed before reserved shell launch", false, { reason_code: "connection_changed" });
    }
    return { ...params, expected_connection_id: this.transportConnectionId };
  }

  async workloadCancel(params: CancelParams): Promise<CancelResult> {
    return this.rpc<CancelResult>("workload.cancel", params);
  }

  async workloadCancelQueued(params: CancelParams): Promise<CancelResult> {
    return this.rpc<CancelResult>("workload.cancel_queued_v1", params, {}, false);
  }

  async workloadReprioritize(params: ReprioritizeParams): Promise<ReprioritizeResult> {
    return this.rpc<ReprioritizeResult>("workload.reprioritize", params);
  }

  async workloadUpdatePolicy(params: UpdatePolicyParams): Promise<UpdatePolicyResult> {
    return this.rpc<UpdatePolicyResult>("workload.update_policy", params);
  }

  async workloadProcesses(params: ProcessesParams): Promise<ProcessesResult> {
    return this.rpc<ProcessesResult>("workload.processes", params);
  }

  async sessionAttach(params: AttachParams): Promise<AttachResult> {
    await this.ensureConnected();
    if (this.disposed) throw new Error("daemon client disposed");
    // Register the per-view output channel BEFORE attach: the daemon
    // starts pushing replay records the moment attach lands (01 §3), and the
    // pipeline explicitly buffers records that arrive before the reply.
    await this.subscribeSession(params.session_id, params.view_id);
    const attachParams = this.clientLabel ? { ...params, client_label: this.clientLabel } : params;
    return this.rpc<AttachResult>("session.attach", attachParams, {
      afterReconnect: () => this.subscribeSession(params.session_id, params.view_id),
    });
  }

  private async subscribeSession(sessionId: string, viewId: string): Promise<void> {
    const channel = this.ipc.channel<BridgeEventEnvelope>((message) =>
      this.dispatchEnvelope(message),
    );
    const key = JSON.stringify([sessionId, viewId]);
    const channelId = (channel as { id?: unknown } | null)?.id;
    if (typeof channelId !== "number" || !Number.isInteger(channelId) || channelId < 0 || channelId > 0xffff_ffff) {
      throw new Error("session output channel has no valid ID");
    }
    const previousChannelId = this.sessionChannelIds.get(key);
    this.sessionChannelIds.set(key, channelId);
    try {
      await this.ipc.invoke("bridge_subscribe_session", {
        sessionId,
        viewId,
        onOutput: channel,
        guarded: true,
      });
    } catch (error) {
      if (this.sessionChannelIds.get(key) === channelId) {
        if (previousChannelId === undefined) this.sessionChannelIds.delete(key);
        else this.sessionChannelIds.set(key, previousChannelId);
      }
      throw error;
    }
  }

  async sessionDetach(params: { session_id: string; view_id: string }): Promise<{ detached: true }> {
    return this.rpc<{ detached: true }>("session.detach", params);
  }

  /** Drop this view's bridge channel (fire-and-forget; unknown ids are no-ops). */
  sessionUnsubscribe(params: { session_id: string; view_id: string }): void {
    const key = JSON.stringify([params.session_id, params.view_id]);
    const channelId = this.sessionChannelIds.get(key);
    if (channelId === undefined) return;
    this.sessionChannelIds.delete(key);
    void this.ipc
      .invoke("bridge_unsubscribe_session", {
        sessionId: params.session_id,
        viewId: params.view_id,
        channelId,
      })
      .catch(() => undefined);
  }

  async sessionInput(params: InputParams): Promise<InputResult> {
    return this.rpc<InputResult>("session.input", params);
  }

  async sessionResize(params: ResizeParams): Promise<ResizeResult> {
    return this.rpc<ResizeResult>("session.resize", params);
  }

  /** Fire-and-forget on the data connection (정상 처리 시 별도 응답 없음). */
  sessionAck(ack: SessionAck): void {
    void this.ipc
      .invoke("bridge_ack", {
        sessionId: ack.session_id,
        epoch: ack.epoch,
        throughSeq: ack.through_seq,
      })
      .catch(() => undefined);
  }

  async sessionTakeControl(params: TakeControlParams): Promise<TakeControlResult> {
    const result = await this.rpc<TakeControlResult & { owner?: string }>("session.take_control", params);
    return { ...result, owner_view_id: result.owner_view_id ?? result.owner ?? params.view_id };
  }

  async sessionFocus(params: SessionFocusParams): Promise<SessionFocusResult> {
    return this.rpc<SessionFocusResult>("session.focus", params);
  }

  /** 수동 완화(08 §2) — 수동이 자동보다 우선한다는 의미는 데몬이 지킨다. */
  async sessionRelief(params: SessionReliefParams): Promise<SessionReliefResult> {
    return this.rpc<SessionReliefResult>("session.relief", params);
  }

  /** 자동 양보 정책 토글(08 §2). 결과가 데몬이 적용한 값이다. */
  async reliefSetPolicy(params: ReliefPolicyParams): Promise<ReliefPolicy> {
    return this.rpc<ReliefPolicy>("relief.set_policy", params);
  }

  /** 자원 가드 수동 일시정지/해제(08 §5) — 수동 정지는 자동 재개 대상이 아니다. */
  async workloadSuspend(params: WorkloadSuspendParams): Promise<WorkloadGuardResult> {
    return this.rpc<WorkloadGuardResult>("workload.suspend", params);
  }

  async workloadResume(params: WorkloadSuspendParams): Promise<WorkloadGuardResult> {
    return this.rpc<WorkloadGuardResult>("workload.resume", params);
  }

  /** 자원 가드 정책 변경(08 §5). */
  async guardSetPolicy(params: GuardPolicyParams): Promise<GuardPolicy> {
    return this.rpc<GuardPolicy>("guard.set_policy", params);
  }

  /** 관측 게이트웨이 상태(정책·포트·토큰 장부). */
  async gatewayStatus(): Promise<GatewayStatus> {
    return this.rpc<GatewayStatus>("gateway.status", {});
  }

  /** 관측 라우팅 on/off와 킬 스위치. 지정한 것만 바뀐다. */
  async gatewaySetPolicy(params: GatewayPolicyParams): Promise<GatewayPolicy> {
    return this.rpc<GatewayPolicy>("gateway.set_policy", params);
  }

  async retentionSetLimit(params: RetentionSetLimitParams): Promise<RetentionSetLimitResult> {
    return this.rpc<RetentionSetLimitResult>("retention.set_limit", params);
  }

  async interventionList(): Promise<InterventionNotice[]> {
    return this.rpc<InterventionNotice[]>("intervention.list", {});
  }

  handoffRoutes(): Promise<HandoffRoutes> {
    return this.rpc("session.handoff_rules", { action: "routes" });
  }
  handoffRules(action: HandoffRuleAction): Promise<HandoffRule[]> {
    return this.rpc("session.handoff_rules", action);
  }
  async sessionHandoff(sessionId: string, afterSeq: string, summaryFor?: HandoffPreview): Promise<HandoffContext> {
    const params = { session_id: sessionId, after_seq: afterSeq };
    if (summaryFor) {
      try {
        return await this.rpc<HandoffContext>("session.handoff", { ...params, summary_for: summaryFor }, {}, false);
      } catch (error) {
        // A lost response may have consumed a model call. Retry only the journal read.
        if (!(error instanceof RpcClientError && error.retryable)) throw error;
      }
    }
    return this.rpc<HandoffContext>("session.handoff", params);
  }

  async sessionSearch(params: SessionSearchParams): Promise<SessionSearchResult> {
    return this.rpc<SessionSearchResult>("session.search", params as unknown as Record<string, unknown>);
  }

  /** 기록된 에이전트 세션 목록(01 §6). 구 데몬은 METHOD_NOT_FOUND로 거절한다. */
  async agentSessionList(params: AgentSessionListParams = {}): Promise<AgentSessionRecord[]> {
    return this.rpc<AgentSessionRecord[]>("agent_session.list", params);
  }

  async agentSessionForget(params: AgentSessionForgetParams): Promise<AgentSessionForgetResult> {
    return this.rpc<AgentSessionForgetResult>("agent_session.forget", params);
  }

  async scheduleCreate(params: ScheduleCreateParams): Promise<ScheduleCreateResult> {
    // 이 API에는 request_id가 없다. 응답만 끊겼을 때 재전송하면 같은 명령이
    // 두 번 예약된다 — 불명확한 결과를 UI에 돌려주고 사용자가 목록을 확인한다.
    return this.rpc<ScheduleCreateResult>("schedule.create", params, {}, false);
  }

  async scheduleList(params: ScheduleListParams = {}): Promise<ScheduledCommand[]> {
    // 데몬은 ScheduleListResult로 싸서 돌려주지만, 호출부가 배열을
    // 다루는 게 계약(예: agentSessionList)과 일관된다.
    const result = await this.rpc<ScheduleListResult>("schedule.list", params);
    return result.items;
  }

  async scheduleListPage(params: ScheduleListParams = {}): Promise<ScheduleListPage> {
    const result = await this.rpc<ScheduleListResult>("schedule.list", { ...params, cursor: params.cursor ?? "" });
    const supported = result.pagination_supported === true;
    if (!supported && params.cursor) throw new Error("Schedule pagination is unavailable");
    const next = result.next_cursor;
    if (supported && next !== null && (typeof next !== "string" || next.length === 0 || next.length > 128 || next === params.cursor)) {
      throw new Error("Invalid schedule pagination cursor");
    }
    return { items: result.items, nextCursor: supported ? next : null, paginationSupported: supported };
  }

  async scheduleCancel(params: ScheduleCancelParams): Promise<ScheduleCancelResult> {
    // 첫 취소가 성공해도 재시도 결과는 false다. 원래 결과를 알 수 없으므로
    // 자동으로 다시 보내지 않고 목록을 다시 읽어 사용자에게 알린다.
    return this.rpc<ScheduleCancelResult>("schedule.cancel", params, {}, false);
  }

  async automationCreate(params: AutomationCreateParams): Promise<AutomationRule> {
    // 구 데몬이 protected 필드를 무시하고 바로 입력하지 못하게 한다. 구 메서드로 재시도하지 않는다.
    const method = params.spec.protected ? "automation.create_protected" : "automation.create";
    const result = await this.rpc<AutomationRuleResult>(method, params, {}, false);
    if (params.spec.writer) {
      // 잘못된 중첩 응답을 저장 성공으로 전달하면 작성 중인 초안이 지워진다.
      const policy = result?.rule?.spec?.writer?.policy;
      const targets = result?.rule?.targets;
      if (policy != null && (typeof policy.base_url !== "string" || typeof policy.model !== "string"
        || !["risky", "submit", "always"].includes(policy.threshold))) {
        throw new Error(t("automation.provider.invalid_response"));
      }
      if (!Array.isArray(targets) || targets.some(target => {
        if (!target || (target.risk_confirmation_required != null && typeof target.risk_confirmation_required !== "boolean")) return true;
        const progress = target.progress;
        if (progress == null) return false;
        return typeof progress.completed !== "string" || typeof progress.remaining !== "string"
          || typeof progress.blocker !== "string" || typeof progress.basis !== "string"
          || typeof progress.strategy_change !== "boolean" || !Array.isArray(progress.steps)
          || progress.steps.some(step => typeof step?.instruction !== "string" || typeof step.submitted !== "boolean"
            || !["unknown", "success", "partial", "failed"].includes(step.outcome));
      })) throw new Error(t("automation.provider.invalid_response"));
    }
    return result.rule;
  }

  async automationList(): Promise<AutomationListResult> {
    const result = await this.rpc<AutomationListResult>("automation.list", {});
    return { ...result, rules: result.rules ?? [], history: result.history ?? [] };
  }

  async automationHealth(): Promise<AutomationHealth> {
    return this.rpc("automation.health", {});
  }

  async terminalProject(request: TerminalProjectRequest): Promise<TerminalProjectResult> {
    return this.rpc("terminal.project", request, {}, ["list", "read", "claimed"].includes(request.action));
  }

  async terminalPalette(request: PaletteRequest): Promise<PaletteResult> {
    return this.rpc("terminal.palette", request, {}, request.action === "search");
  }

  async terminalLink(request: TerminalLinkRequest): Promise<TerminalLinkList> {
    return this.rpc("terminal.link", request, {}, request.action === "list");
  }

  async automationFields(request: AutomationFieldRequest): Promise<AutomationFieldReport> {
    return this.rpc("automation.fields", request, {}, request.action === "preview");
  }

  async automationContext(request: AutomationContextRequest): Promise<AutomationContextResult> {
    return this.rpc("automation.context", request, {}, request.action === "status");
  }

  async automationCommit(request: AutomationCommitRequest): Promise<AutomationCommitResult> {
    return this.rpc("automation.commit", request, {}, false);
  }

  async automationProviders(request: AutomationProviderRequest): Promise<AutomationProviderReport> {
    return this.rpc("automation.providers", request, {}, request.action === "read");
  }

  async automationDiagnostics(): Promise<AutomationDiagnostics> {
    return this.rpc("automation.diagnostics", {});
  }

  async automationVersions(request: AutomationVersionRequest): Promise<AutomationVersions> {
    return this.rpc("automation.versions", request, {}, request.action === "read");
  }

  async automationQuality(offset = 0, revision?: string): Promise<AutomationQualityPage> {
    return this.rpc("automation.quality", { offset, revision });
  }

  async automationHistoryQuery(query: Partial<AutomationHistoryQuery>): Promise<AutomationHistorySlice> {
    return this.rpc("automation.history_query", query);
  }

  async automationHistoryManage(params: AutomationHistoryManage): Promise<number> {
    // Do not replay destructive actions after a lost reply.
    return this.rpc("automation.history_manage", params, {}, false);
  }

  async automationHistoryPage(before?: string): Promise<AutomationHistoryPage> {
    return this.rpc<AutomationHistoryPage>("automation.history", before ? { before } : {});
  }

  async automationUpdate(params: AutomationUpdateParams): Promise<AutomationRule> {
    // 승인·거절·재작성은 응답을 잃어도 같은 결정을 다시 보내지 않는다.
    const method = params.spec?.protected ? "automation.update_protected" : "automation.update";
    const retryAllowed = params.spec == null && params.action === "pause";
    const result = await this.rpc<AutomationRuleResult>(method, params, {}, retryAllowed);
    if (params.spec?.writer && !result?.rule) throw new Error(t("automation.provider.invalid_response"));
    return result.rule;
  }

  async automationDelete(params: AutomationDeleteParams): Promise<AutomationDeleteResult> {
    return this.rpc<AutomationDeleteResult>("automation.delete", params);
  }

  async automationAiGet(): Promise<AutomationAiConfigResult> {
    let generation = this.transportGeneration;
    const config = await this.rpc<AutomationAiConfigResult & { supports_outline_generation?: boolean }>("automation.ai.get", {}, {
      afterReconnect: async () => { generation = this.transportGeneration; },
    });
    // A late reply from the previous daemon must not change the new daemon's outline payload.
    if (generation === this.transportGeneration) {
      this.outlineGenerationSupportedOn = config.supports_outline_generation === true ? generation : undefined;
    }
    return config;
  }

  async automationAiSet(params: AutomationAiSetParams): Promise<AutomationAiConfigResult> {
    return this.rpc<AutomationAiConfigResult>("automation.ai.set", params);
  }

  async automationAiClear(params: AutomationAiClearParams = {}): Promise<AutomationAiConfigResult> {
    return this.rpc<AutomationAiConfigResult>("automation.ai.clear", params);
  }

  get outlineUnsupported(): boolean {
    return this.outlineUnavailable?.daemon === (this.daemonId ?? this.transportGeneration);
  }

  missionOutline(params: OutlineRequest, signal?: AbortSignal): Promise<MissionOutline> {
    // Older daemons reject unknown outline fields. Negotiate in the existing config lookup.
    const generation = this.outlineGenerationSupportedOn === this.transportGeneration ? crypto.randomUUID() : undefined;
    return this.rpc<MissionOutline>("automation.ai.outline", generation ? { ...params, generation } : params, {
      cancellation: signal && { signal, method: "automation.ai.outline_cancel", generation },
    }, false);
  }

  async automationAiTest(): Promise<AutomationAiTestResult> {
    // 외부 API를 부른다 — 다시 시도하면 같은 호출을 한 번 더 하는 것이다.
    return this.rpc<AutomationAiTestResult>("automation.ai.test", {}, {}, false);
  }

  async automationAiModels(params: AutomationAiModelsParams): Promise<AutomationAiModelsResult> {
    return this.rpc<AutomationAiModelsResult>("automation.ai.models", params, {}, false);
  }

  summaryList(params: SummaryListParams = {}): Promise<SummaryListResult> {
    return this.rpc("summary.list", params);
  }

  summarySet(sessionId: string, enabled: boolean): Promise<SummaryRecord> {
    return this.rpc("summary.set", { session_id: sessionId, enabled });
  }

  summaryRunNow(sessionId: string, signal?: AbortSignal): Promise<SummaryRecord> {
    return this.rpc("summary.run_now", { session_id: sessionId }, {
      cancellation: signal && { signal, method: "summary.cancel" },
    }, false);
  }

  draftConnectionGuard(): () => boolean {
    if (this.disposed || this.reconnectPromise) return () => false;
    const generation = this.transportGeneration;
    const attempt = this.connectionAttempt;
    return () => !this.disposed && !this.reconnectPromise &&
      generation === this.transportGeneration && attempt === this.connectionAttempt;
  }

  /** Never retried here: a reconnect changes the epoch and the caller reports the outcome. */
  summaryDraftSend(params: SummaryDraftSendParams): Promise<InputResult> {
    return this.rpc<InputResult>("summary.draft_send", params, { requiredGeneration: this.transportGeneration }, false);
  }

  summaryConfigGet(): Promise<SummaryConfig> {
    return this.rpc("summary.config_get", {});
  }

  summaryConfigSet(config: SummaryConfig): Promise<SummaryConfig> {
    return this.rpc("summary.config_set", config);
  }

  // ------------------------------------------------- O1 mission RPCs (O04)
  //
  // Transport only: CAS retries, snapshot paging policy and the
  // mission.events tail live in the mission store. U64 wire values travel
  // as decimal strings end to end — no Number coercion here.

  async repositoryInspect(params: RepositoryInspectParams): Promise<RepositoryInspectResult> {
    return this.rpc<RepositoryInspectResult>("repository.inspect", params);
  }

  async missionCreate(params: MissionCreateParams): Promise<MutationResult> {
    return this.rpc<MutationResult>("mission.create", params);
  }

  async missionList(params: MissionListParams): Promise<MissionListResult> {
    return this.missionPage<MissionListResult>("mission.list", params, "items");
  }

  /**
   * 한 프레임보다 큰 기록은 데몬이 JSON 글을 조각(`part`)으로 나눠 보낸다. 모두 이어 그 기록 하나가 든 보통 쪽으로 돌려준다.
   * 읽는 동안 기록이 바뀌면 데몬이 처음(`offset` 0)부터 다시 보낸다.
   */
  private async missionPage<T>(
    method: string, params: MissionListParams | MissionSnapshotParams, records: "items" | "entities",
  ): Promise<T> {
    type Part = { part?: string; offset?: number; part_cursor?: string; snapshot_id?: string };
    let page = await this.rpc<T & Part>(method, params);
    if (page.part === undefined) return page;
    let text = page.part;
    while (page.part_cursor) {
      page = await this.rpc<T & Part>(method, {
        ...params, cursor: page.part_cursor, ...(page.snapshot_id && { snapshot_id: page.snapshot_id }),
      });
      text = page.offset ? text + page.part : page.part!;
    }
    return { ...page, [records]: [JSON.parse(text)] };
  }

  async missionProgress(params: { mission_ids: string[] }): Promise<{ items: MissionProgress[] }> {
    return this.rpc<{ items: MissionProgress[] }>("mission.progress", params);
  }

  async missionSnapshot(params: MissionSnapshotParams): Promise<SnapshotPage> {
    return this.missionPage<SnapshotPage>("mission.snapshot", params, "entities");
  }

  async missionEvents(params: MissionEventsParams): Promise<MissionEventsResult> {
    return this.rpc<MissionEventsResult>("mission.events", params);
  }

  async missionControl(params: MissionControlParams): Promise<MutationResult> {
    return this.rpc<MutationResult>("mission.control", params);
  }

  async missionAccept(params: MissionAcceptParams): Promise<MutationResult> {
    return this.rpc<MutationResult>("mission.accept", params);
  }

  async missionMessage(params: MissionMessageParams): Promise<MutationResult> {
    return this.rpc<MutationResult>("mission.message", params);
  }

  async missionPlanApply(params: MissionPlanApplyParams): Promise<MutationResult> {
    return this.rpc<MutationResult>("mission.plan.apply", params);
  }

  async missionTaskControl(params: MissionTaskControlParams): Promise<MutationResult> {
    return this.rpc<MutationResult>("mission.task.control", params);
  }

  async missionPolicyUpdate(params: MissionPolicyUpdateParams): Promise<MutationResult> {
    return this.rpc<MutationResult>("mission.policy.update", params);
  }

  async missionFindingResolve(params: MissionFindingResolveParams): Promise<MutationResult> {
    return this.rpc<MutationResult>("mission.finding.resolve", params);
  }

  async missionDecisionAnswer(params: MissionDecisionAnswerParams): Promise<MutationResult> {
    return this.rpc<MutationResult>("mission.decision.answer", params);
  }

  async missionRequestGet(params: MissionRequestGetParams): Promise<MissionRequestGetResult> {
    return this.rpc<MissionRequestGetResult>("mission.request.get", params);
  }

  async missionActivity(params: MissionActivityParams): Promise<MissionActivityResult> {
    return this.rpc<MissionActivityResult>("mission.activity", params);
  }

  async missionRunSaveStatus(params: { mission_id: string; run_id: string }): Promise<RunSaveStatus> {
    return this.rpc<RunSaveStatus>("mission.run.save_status", params);
  }

  async missionRunRetrySave(params: { mission_id: string; run_id: string; ticket: string }): Promise<RunSaveStatus> {
    return this.rpc<RunSaveStatus>("mission.run.retry_save", params);
  }

  async missionRunAttestExited(params: MissionRunAttestExitedParams): Promise<MutationResult> {
    return this.rpc<MutationResult>("mission.run.attest_exited", params);
  }

  async workspaceUsage(params: WorkspaceUsageParams): Promise<WorkspaceUsageResult> {
    return this.rpc<WorkspaceUsageResult>("workspace.usage", params);
  }

  async workspaceCleanup(params: WorkspaceCleanupParams): Promise<WorkspaceCleanupResult> {
    return this.rpc<WorkspaceCleanupResult>("workspace.cleanup", params);
  }

  async bindingList(): Promise<BindingListResult> {
    return this.rpc<BindingListResult>("binding.list", {});
  }

  async bindingSave(params: BindingSaveParams): Promise<BindingSaveResult> {
    return this.rpc<BindingSaveResult>("binding.save", params);
  }

  async bindingProbe(params: BindingProbeParams): Promise<BindingProbeResult> {
    return this.rpc<BindingProbeResult>("binding.probe", params);
  }

  async runtimeDetect(): Promise<RuntimeDetectResult> {
    return this.rpc<RuntimeDetectResult>("runtime.detect", {});
  }

  async templateList(params: TemplateListParams): Promise<TemplateListResult> {
    return this.rpc<TemplateListResult>("template.list", params);
  }

  async templateSave(params: TemplateSaveParams): Promise<TemplateSaveResult> {
    return this.rpc<TemplateSaveResult>("template.save", params);
  }

  async verificationList(params: VerificationListParams): Promise<VerificationListResult> {
    return this.rpc<VerificationListResult>("verification.list", params);
  }

  async verificationSave(params: VerificationSaveParams): Promise<VerificationSaveResult> {
    return this.rpc<VerificationSaveResult>("verification.save", params);
  }

  async artifactBegin(params: ArtifactBeginParams): Promise<ArtifactBeginResult> {
    return this.rpc<ArtifactBeginResult>("artifact.begin", params);
  }

  async artifactWrite(params: ArtifactWriteParams): Promise<ArtifactWriteResult> {
    return this.rpc<ArtifactWriteResult>("artifact.write", params);
  }

  async artifactCommit(params: ArtifactCommitParams): Promise<ArtifactRef> {
    return this.rpc<ArtifactRef>("artifact.commit", params);
  }

  async artifactRead(params: ArtifactReadParams): Promise<ArtifactReadResult> {
    return this.rpc<ArtifactReadResult>("artifact.read", params);
  }
}

/** Map a bridge channel envelope to the typed event union; null if unknown. */
function toDaemonEvent(envelope: BridgeEventEnvelope): DaemonEvent | null {
  if (!envelope || typeof envelope.event !== "string") return null;
  const payload = envelope.payload;
  switch (envelope.event) {
    case "workload.changed":
      return { kind: "workload.changed", payload: payload as WorkloadSummary };
    case "queue.changed":
      return { kind: "queue.changed", payload: payload as EventPayload<"queue.changed"> };
    case "resource.snapshot": {
      const snapshot = toResourceSnapshot(payload);
      return snapshot ? { kind: "resource.snapshot", payload: snapshot } : null;
    }
    case "session.output":
      return { kind: "session.output", payload: payload as SessionOutput };
    case "session.resize_applied":
      return { kind: "session.resize_applied", payload: payload as EventPayload<"session.resize_applied"> };
    case "session.flow_blocked":
      return { kind: "session.flow_blocked", payload: payload as EventPayload<"session.flow_blocked"> };
    case "session.exited":
      return { kind: "session.exited", payload: payload as EventPayload<"session.exited"> };
    case "session.owner_changed": {
      const change = payload as EventPayload<"session.owner_changed"> & { new_owner?: string | null };
      return { kind: "session.owner_changed", payload: {
        ...change,
        owner_view_id: change.owner_view_id ?? change.new_owner ?? null,
      } };
    }
    case "session.replay_required":
      return { kind: "session.replay_required", payload: payload as EventPayload<"session.replay_required"> };
    case "intervention.reported":
      return { kind: "intervention.reported", payload: payload as InterventionNotice };
    case "mission.changed":
      return {
        kind: "mission.changed",
        payload: payload as EventPayload<"mission.changed">,
      };
    case "schedule.fired":
      return {
        kind: "schedule.fired",
        payload: payload as EventPayload<"schedule.fired">,
      };
    case "auto_continue.changed":
      return {
        kind: "auto_continue.changed",
        payload: payload as EventPayload<"auto_continue.changed">,
      };
    case "automation.changed":
      return {
        kind: "automation.changed",
        payload: payload as EventPayload<"automation.changed">,
      };
    case "summary.updated":
      return { kind: "summary.updated", payload: payload as EventPayload<"summary.updated"> };
    case "remote.state_changed":
      return { kind: "remote.state_changed", payload };
    default:
      return null;
  }
}

/**
 * 데몬의 주기 표본(`{revision, host, pressure, cpu_pressure, usage}`)을 계약
 * 모양으로 맞춘다. 압력은 히스테리시스를 거친 바깥 값이 정본이라 host 안에도
 * 덮어쓴다 — host만 읽는 소비자(상태 스트립·그래프)가 같은 판정을 본다. 구
 * 데몬이 빼먹는 cpu_pressure·usage는 NORMAL·빈 배열로, revision은 0으로 채운다
 * (0은 스냅샷 다시 받기 판정에 걸리지 않는다). host가 없으면 버린다.
 */
function toResourceSnapshot(payload: unknown): ResourceSnapshotEvent | null {
  if (typeof payload !== "object" || payload === null) return null;
  const raw = payload as Partial<Omit<ResourceSnapshotEvent, "host">> & { host?: HostSample | null };
  if (typeof raw.host !== "object" || raw.host === null) return null;
  const pressure = raw.pressure ?? raw.host.pressure;
  const cpuPressure = raw.cpu_pressure ?? raw.host.cpu_pressure ?? "NORMAL";
  return {
    revision: typeof raw.revision === "number" && Number.isFinite(raw.revision) ? raw.revision : 0,
    host: { ...raw.host, pressure, cpu_pressure: cpuPressure },
    pressure,
    cpu_pressure: cpuPressure,
    usage: Array.isArray(raw.usage) ? raw.usage : [],
  };
}

function asRpcError(value: unknown): RpcErrorShape | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.code === "string" &&
    typeof candidate.message === "string" &&
    typeof candidate.retryable === "boolean"
  ) {
    return candidate as unknown as RpcErrorShape;
  }
  return null;
}

function toClientError(error: unknown): Error {
  const rpcError = asRpcError(error);
  if (rpcError) {
    return new RpcClientError(
      rpcError.code as ErrorCode | MissionErrorCode,
      rpcError.message,
      rpcError.retryable,
      toErrorDetails(rpcError.details),
    );
  }
  if (error instanceof Error) return error;
  return new Error(String(error));
}

/**
 * Normalize the wire `details` object (01-contracts O1 §7): keep only the
 * known typed fields, drop `null`s (absent means unknown, never zero), and
 * never let odd shapes through.
 */
function toErrorDetails(value: unknown): RpcErrorDetails | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const details: RpcErrorDetails = {};
  let known = false;
  if (Array.isArray(raw.missing) && raw.missing.length > 0 &&
      raw.missing.every(limit => limit === "memory_max_bytes" || limit === "cpu_max_cores" || limit === "pids_max")) {
    details.missing = raw.missing;
    known = true;
  }
  if (typeof raw.temporarily_blocked === "boolean") {
    details.temporarily_blocked = raw.temporarily_blocked;
    known = true;
  }
  if (typeof raw.current_revision === "string") {
    details.current_revision = raw.current_revision;
    known = true;
  }
  if (typeof raw.reason_code === "string") {
    details.reason_code = raw.reason_code;
    known = true;
  }
  if (typeof raw.retry_after_ms === "number") {
    details.retry_after_ms = raw.retry_after_ms;
    known = true;
  }
  if (typeof raw.decision_id === "string") {
    details.decision_id = raw.decision_id;
    known = true;
  }
  if (typeof raw.os_status === "number" && Number.isInteger(raw.os_status)) {
    details.os_status = raw.os_status;
    known = true;
  }
  return known ? details : undefined;
}

/**
 * Development previews outside Tauri use the mock. Production builds only
 * ship the real transport and run inside the Tauri webview.
 */
export function createDaemonClient(
  adapter: IpcAdapter = tauriIpcAdapter,
  detect: () => boolean = isTauri,
  hostId = "local",
  clientLabel?: string,
): DaemonClient {
  if (import.meta.env.DEV && !detect()) return new MockDaemonClient();
  return new RealDaemonClient(adapter, () => crypto.randomUUID(), hostId, clientLabel);
}
