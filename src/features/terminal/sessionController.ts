/**
 * SessionController: the orchestration that React effects must NOT own
 * (04-ui.md §4, U09). Session launches, attaches, and closes are triggered
 * by user actions routed through this controller; component effects only
 * mount/unmount registry-owned DOM.
 */

import { createStore } from "zustand/vanilla";
import { usePreferences } from "../../store/preferences";
import type { TerminalProjects } from "../../store/terminalProjects";
import { safeEnvironment } from "../../store/metadata";
import { scrollToAnchor } from "./viewport";
import { getWorkspaceSaveIssue, retryWorkspaceSave } from "../../store/workspaceStorage";
import { JOURNAL_DISK_FLOOR_BYTES, SHELL_CPU_SLOTS, SHELL_RESERVATION_BYTES, placementTransportReady, validJournalMount, validPlacementCpuSlots, validPlacementMemoryBytes, type PlacementArchitecture } from "./hostPlacement";
import { RESERVED_LAUNCH_UNCERTAIN_MESSAGE, ReservedLaunchUncertainError } from "./reservedLaunchSafety";
import { rememberedWorkload, workloadHostId } from "../../store/workloadMemory";
import { isFinishedWorkload } from "../../store/workloadState";
import { isAbsolutePath } from "../profiles/validation";
import { hostErrorText, isConnectionErrorText } from "../hosts/hostErrors";
import { cleanShellCommand, terminalDisplayTitle } from "./shellEnvironment";
import { activitySessionKey, clearTerminalActivity, markTerminalActivity, recordSessionOutput } from "./activity";
import { classifyInputRejection, inputIssueOf, setInputIssue } from "./inputHealth";
import { CLAUDE_ROUTE_PROVIDERS, handoffModelArgv, handoffPrompt, kimiPromptReady, sourceStillOpen, type HandoffSource, type HandoffCandidate } from "./handoff";
import type { HandoffContext, HandoffRuleAction } from "../daemon/client";
import { agentActivityFromStatus } from "./agentNames";
import { screenSignature } from "./screenOutput";
import { screenTextBoundary } from "./screenExcerpt";
import { defaultShellArgv, hostPlatform } from "./shellProfiles";
import { useDraftStore } from "../summary/draftStore";
import { useSummaryStore } from "../summary/summaryStore";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { GatewayPolicy } from "../../generated/GatewayPolicy";
import type { GatewayPolicyParams } from "../../generated/GatewayPolicyParams";
import type { GatewayStatus } from "../../generated/GatewayStatus";
import type { GuardPolicy } from "../../generated/GuardPolicy";
import type { InterventionNotice } from "../../generated/InterventionNotice";
import type { ReliefAction } from "../../generated/ReliefAction";
import type { ReliefPolicy } from "../../generated/ReliefPolicy";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import type { WorkloadUsageBrief } from "../../generated/WorkloadUsageBrief";
import type { Snapshot } from "../../generated/Snapshot";
import type { DaemonClient, DaemonEvent } from "../daemon/client";
import { placementSnapshot, placementTransportStatus, type HostClientManager } from "../bridge/hostClients";
import { normalizeHostId, scopedSessionKey, scopedWorkloadKey } from "../bridge/hostKeys";
import { RpcClientError } from "../daemon/client";
import { resolveLanguage, t, useI18nStore } from "../../i18n";
import type { ShortcutAction, Platform } from "./shortcuts";
import { neighborPane, treePaneBoxes, type FocusDirection, type PaneBox } from "./paneFocus";
import { SessionPipeline, type PipelineSnapshot } from "./pipeline";
import { REPLAY_SNAPSHOT_MAX_CHARS, type ReplaySnapshot, type ReplaySnapshotStore } from "./replaySnapshot";
import { isHistoryRebuilder, markHistoryRebuilder } from "./zoomPreview";
import type { FitDimensions, TerminalRegistry } from "./registry";
import { registerTerminalReporting, resetSearchAddon } from "./xtermSetup";
import { bindTerminalAttention } from "./terminalAttention";
import { toggleMaximizedPane, useMaximizedPane } from "./paneMaximize";
import { refocusActiveTerminal } from "../../app/focusTerminal";
import { paneBackgroundColor } from "./paneBackground";
import { terminalTheme } from "./terminalPalette";
import { resolveTheme, systemPrefersLight } from "../../app/theme";
import {
  detectInterventionPattern,
  INTERVENTION_CONTEXT_LENGTH,
  PatternCooldown,
} from "./interventionPatterns";
import { MCODE_STATUS_TAIL, parseMcodeProgramStatus, parseMcodeStatusLine, reportsMcodeStatusProtocol, type McodeProgramStatus, type McodeStatus } from "./mcodeStatus";
import type { SessionSearchResult } from "../../generated/SessionSearchResult";
import {
  MAX_PANES_PER_TAB,
  canAddPane,
  canSplit,
  findLeaf,
  gridLayout,
  leafCount,
  listLeaves,
  makeLeaf,
  type PaneEdge,
  type SplitNode,
} from "./splitTree";
import { paneProjectKey, planRegroup, projectTitle, uniqueTitle, type RegroupPlan } from "./regroup";
import type { LayoutDropAction, LayoutPlacement } from "./layoutDrag";
import { isTerminalModeReport, isTerminalReport } from "./broadcast";
import { broadcastDropNotice, inputHeld, withholdInput } from "./broadcastDrop";
import { paneLimitText, splitNoSpaceText } from "../monitor/statusStrings";
import { inspectPaste, preparePaste, bracketedPaste, bracketedPasteEnabled, PASTE_MAX_BYTES } from "../security/paste";
import { acceptReportedCwd } from "./osc";
import { ancestorDirs, filesystemRoot } from "./cwdFallback";
import { isCleanExit, pasteTooLargeText, type PanePhase } from "../monitor/statusStrings";
import {
  PANE_RELIEF_NONE,
  paneReliefFrom,
  showOwnedToast,
  useWorkbenchStore,
  type PaneMeta,
  type TabState,
} from "../../store/workbenchStore";
import {
  interventionKindKey,
  isAwaitingAnswer,
  maybeDesktopNotify,
  oldestAwaitingSession,
  restoredUnreadReports,
  useNotificationStore,
} from "../notifications/notificationStore";
import { linkedTerminal, noticeTerminal, placedTerminal } from "../notifications/terminalNames";
import { workloadStateText } from "../monitor/statusStrings";
import { workloadListTitle } from "../workloads/workloadTitle";
import { paneAutomationSummary } from "../automation/automationSpec";
import { pauseAllActiveRules, refreshReviewIfCurrent, useAutomationStore } from "../automation/automationStore";
import { unsavedAutomationDraft } from "../automation/draftLoss";
import { resourceHistory } from "../monitor/graphRing";
import { clampFontSize, zoomFontSize, type ZoomStep } from "./zoom";
import {
  collectMemoryDiagnostics,
  formatMemoryDiagnostics,
} from "./memoryDiagnostics";
import type { QuitPort } from "../app/quit";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import type { AgentStatus } from "../../generated/AgentStatus";
import {
  decodeResumeInfo,
  panesAwaitingResume,
  resumeArgv,
  resumeInfoFrom,
  type AgentResumeInfo,
  type ResumableAgent,
} from "../agentSessions/types";
import { rememberClaudeProvider, rememberedClaudeProvider } from "../agentSessions/claudeProviderMemory";
import { isRunConversation } from "../agentSessions/runConversations";
import { autonomyArgv, autonomySetting } from "../workloads/autonomy";
import type { ClaudeProvider } from "../../generated/ClaudeProvider";
import type { CliKind } from "../profiles/types";
import {
  CLAUDE_PROVIDER_DAEMON_OUTDATED_KEY,
  claudeProviderErrorMessage,
  claudeProviderFor,
} from "../workloads/claudeProvider";
import { formatLaunchError } from "../workloads/managedRunErrors";
import { hoveredLink } from "./linkHover";
import { dropPayload, quoteDropPath } from "./dropPaste";
import { PASTE_IMAGE_MAX_BYTES, pickImageType, type PasteImageSource } from "./clipboardImage";
import { remotePasteImagePort, type PasteImagePort } from "./pasteImage";
import { clearTerminalHistory } from "./terminalClear";
import { NO_SEARCH_MATCH, type SearchFlags, type SearchOutcome } from "./terminalSearch";
import { loadClearMark, saveClearMark } from "./clearMarks";
import { maxSequence, parseSequence, type SequenceValue } from "./sequence";
import { agentDisplayName } from "./agentNames";
import { requestNewMission } from "../missions/entryPoints";
import { publishTransportStatus } from "../daemon/transportFeed";
import { AgentStartPool, type AgentStartJob } from "./agentStartPool";
import { failedItemsText, type FailedItem } from "./failedItemsText";
import { MissedNotices } from "./missedNotices";
import { holdsConversation, resumeSentBeforeReload } from "./resumeSentBeforeReload";
import { LateShells } from "./lateShells";
import { formatGiB } from "../monitor/format";
import { heavyTasks } from "../monitor/heavyTasks";
import {
  FALLBACK_GUARD_POLICY,
  GUARD_FIELDS,
  guardPolicyProblem,
  nextGuardOverrides,
  overlayGuardPolicy,
  sameGuardPolicy,
  type GuardField,
} from "../workloads/resourcePolicy";

/** Do not trust a host-supplied tag; provenance comes from the connection. */
function queueForHost(hostId: string, queue: Snapshot["queue"]): Snapshot["queue"] {
  return queue.map((entry) => ({ ...entry, hostId: normalizeHostId(hostId) }));
}

export interface ControllerConfig {
  projectRoot: string | null;
  home: string;
}

/**
 * 다음 pane이 열 셸. `agent`는 특정 CLI를 여는 셸(에이전트 재개)에만 붙는
 * 표식이다 — launchShell이 Claude 제공자 라우팅(Z.ai)을 붙일지 이걸로 정한다.
 * 일반 셸·셸 프로필에는 없고, 그때는 라우팅하지 않는다.
 */
export interface ShellSpec {
  program: string;
  argv: string[];
  label: string;
  agent?: CliKind;
}

interface PaneLaunchOptions {
  deferLaunch?: boolean;
  shell?: ShellSpec;
  hostId?: string;
  reserved?: boolean;
  architecture?: PlacementArchitecture;
  cpuSlots?: number;
  requireGpu?: boolean;
  memoryBytes?: number;
  diskBytes?: number;
  transportGeneration?: number;
}

export interface ControllerDeps {
  projects?: TerminalProjects;
  client: DaemonClient;
  hosts?: HostClientManager;
  registry: TerminalRegistry;
  platform: Platform;
  /** 새 터미널에 쓸 셸(프로필 선택 UI가 주입). 없으면 플랫폼 기본값. */
  resolveShell?: () => { program: string; argv: string[]; label: string };
  /** Runnable CLI and interpreter arguments for sessions without a reusable executable. */
  resolveAgentCommand?: (kind: ResumableAgent, savedProgram: string | null) => Promise<Pick<ShellSpec, "program" | "argv"> | null>;
  config?: Partial<ControllerConfig>;
  uuid?: () => string;
  /** scrollback 검색 위임(실제 구현은 terminalSearch — xtermSetup의 SearchAddon). */
  searchHandler?: (terminal: unknown, query: string, direction: "next" | "previous", flags?: SearchFlags) => SearchOutcome;
  /** 검색이 남긴 일치 항목 강조를 지운다(검색 대화상자를 닫거나 검색어를 바꿀 때). */
  clearSearchHighlights?: () => void;
  /** 앱 종료 포트(Tauri). 브라우저 미리보기·시험은 생략 가능. */
  quit?: QuitPort;
  /**
   * 클립보드·드롭 그림을 임시 파일로 떨구는 포트(Tauri). 없으면 그림
   * 붙여넣기는 건너뛰고 글 경로만 남는다 — 브라우저 미리보기·시험.
   */
  savePasteImage?: PasteImagePort;
  /**
   * 화면 스냅샷 저장소(IndexedDB, replaySnapshot.ts). `serializeTerminal`과 함께
   * 있어야 쓴다 — 없으면 attach는 늘 저널 전체를 재생한다.
   */
  replaySnapshots?: ReplaySnapshotStore;
  /** xterm 화면 직렬화(xtermSetup.serializeTerminalState). */
  serializeTerminal?: (terminal: unknown) => { data: string; cols: number; rows: number } | null;
}

// 한 화면을 재사용해도 호스트·세션·작업 중 하나가 바뀌면 기존 종료 요청의 대상이 아니다.
function sameCloseTarget(current: PaneMeta | undefined, target: PaneMeta): boolean {
  return current?.viewId === target.viewId && current.sessionId === target.sessionId &&
    current.workloadId === target.workloadId && normalizeHostId(current.hostId) === normalizeHostId(target.hostId);
}

const SESSIONS_LIMIT = 32; // defaults.json limits.sessions
const CLOSE_PANES_CONCURRENCY = 3;
const TRANSPORT_CHECK_MS = 2000;
const RETRY_SNAPSHOT_TIMEOUT_MS = 5_000;
const RESERVED_CANCEL_TIMEOUT_MS = 5_000;
// Remote samples arrive roughly once per second; never present old values indefinitely.
const REMOTE_SAMPLE_TTL_MS = 10_000;
/** 창이 숨은 동안의 전송 점검 간격 — 보는 사람이 없으니 2초마다 브리지를 깨우지 않는다. */
const TRANSPORT_CHECK_HIDDEN_MS = 10_000;
/**
 * 전송 복구(모든 pane 재접속)의 backoff. 복구가 잇달아 필요하면(브리지가
 * 계속 흔들리거나 데몬이 재접속마다 다시 끊으면) 간격을 2배씩 늘린다 —
 * 2초마다 모든 터미널이 reset+재생으로 깜빡이는 폭주를 막는다. 마지막
 * 복구 뒤 TRANSPORT_HEALTHY_MS 동안 조용하면 처음부터 다시 센다.
 */
const TRANSPORT_RECOVER_BACKOFF_BASE_MS = 2000;
const TRANSPORT_RECOVER_BACKOFF_MAX_MS = 60000;
const TRANSPORT_HEALTHY_MS = 30000;
/**
 * 데몬이 view를 떼고 다시 붙으라는 알림(`session.replay_required`)의 처리
 * backoff. 같은 pane에 알림이 잇달으면 한 번으로 합치고 간격을 2배씩 늘린다.
 * REATTACH_STORM_WINDOW_MS 안에 REATTACH_STORM_LIMIT를 넘기면 무한 reset+
 * 재생 대신 실패 오버레이(재시도 있음)로 끝낸다. live로 REPLAY_HEALTHY_MS를
 * 버티면 횟수를 지운다.
 */
const REATTACH_BACKOFF_BASE_MS = 1000;
const REATTACH_BACKOFF_MAX_MS = 15000;
const REATTACH_STORM_WINDOW_MS = 60000;
const REATTACH_STORM_LIMIT = 6;
const REPLAY_HEALTHY_MS = 10000;
/**
 * 일시적 연결 실패(시간 초과·연결 끊김) 뒤 pane이 스스로 다시 붙는 간격. 1·2·4…초
 * (상한 15초)로 계속 시도한다. ATTACH_RETRY_QUIET_ATTEMPTS번까지는 실패 오버레이 없이
 * "기록 재생 중…"으로 두고, 그 뒤에도 안 되면 오버레이를 보이되 시도는 멈추지 않는다.
 */
const ATTACH_RETRY_BASE_MS = 1000;
const ATTACH_RETRY_MAX_MS = 15000;
const ATTACH_RETRY_QUIET_ATTEMPTS = 8;
/** 전송 복구가 이 횟수만큼 잇달아 실패하기 전에는 pane을 실패로 바꾸지 않는다(약 1분). */
const TRANSPORT_QUIET_FAILURES = 5;
/** 주기 스냅샷 점검 간격 — 한 번에 가장 오래된 세션 하나만 뜬다(직렬화는 메인 스레드). */
const SNAPSHOT_TICK_MS = 5000;
/** 같은 세션을 주기적으로 다시 뜨는 최소 간격(출력이 계속 바뀌는 세션). */
const SNAPSHOT_MIN_INTERVAL_MS = 60000;
/** 탭을 숨긴 뒤 뜨기까지 기다리는 시간 — 탭 전환 순간에 직렬화 비용을 싣지 않는다. */
const SNAPSHOT_HIDDEN_DELAY_MS = 1000;
/** 이만큼 재생했으면 재생이 끝나자마자 스냅샷을 떠 다음 시작을 빠르게 한다. */
const SNAPSHOT_AFTER_REPLAY_BYTES = 256 * 1024;
/** 종료 직전 스냅샷 저장을 기다리는 상한. */
const SNAPSHOT_QUIT_FLUSH_MS = 1500;
/**
 * 스냅샷을 뜨지 못한 세션의 다음 시도까지 쉬는 시간. 너무 큰 화면(상한 초과·어림
 * 초과)은 곧 다시 떠도 같으니 오래, 직렬화가 던졌으면 1분, 파서가 시퀀스 한가운데라
 * 못 뜬 일시적 경우는 다음 틱 하나만 쉰다 — 기록이 없으면 같은 세션을 틱마다 다시
 * 직렬화해 버리며 다른 세션 차례를 막는다.
 */
const SNAPSHOT_OVERSIZE_BACKOFF_MS = 10 * 60_000;
const SNAPSHOT_ERROR_BACKOFF_MS = 60_000;
const SNAPSHOT_BUSY_BACKOFF_MS = 2 * SNAPSHOT_TICK_MS;
/** 닫힌 pane의 남은 스냅샷을 치우는 주기(시작 때 한 번 + 이 간격). */
const SNAPSHOT_RETAIN_SWEEP_MS = 60 * 60_000;
/**
 * 스냅샷 다시 받기 안전망: resource.snapshot의 revision이 스토어보다 앞서면(이벤트
 * 없이 바뀐 데몬 상태 — 구 데몬의 자동 양보·정지 등) systemSnapshot을 다시 받는다.
 * 최소 간격에서 시작해, 받아 봐도 바뀐 것이 없으면(revision은 포커스 보고·에이전트
 * 감지로도 오른다) 상한까지 두 배씩 늘린다. 바뀐 것을 찾으면 처음으로 돌아간다.
 */
const SNAPSHOT_REFETCH_MIN_MS = 3000;
const SNAPSHOT_REFETCH_MAX_MS = 30_000;
/** 앱 시작 때 활성 탭 재생을 먼저 끝내도록 나머지 pane 연결을 미루는 상한. */
const DEFERRED_ATTACH_MAX_WAIT_MS = 3000;
/** 전체 강제 종료와 종료 상태 확인의 대기 상한. 실패하면 앱을 유지한다. */
const QUIT_CANCEL_TIMEOUT_MS = 10000;
/** 새 pane의 PTY 크기를 재려고 mount를 기다리는 프레임 수 상한. */
const LAUNCH_MEASURE_FRAMES = 3;
/** live 출력 묶음 창(ms): 한 TUI 프레임의 조각들을 한 번의 write로 모은다(pipeline.ts). */
const LIVE_OUTPUT_COALESCE_MS = 16;
/** 스크롤 위치를 store에 쓰기까지 모으는 시간 — 한 동작(휠·드래그)에 한 번만 쓴다. */
const SCROLL_WRITE_DEBOUNCE_MS = 200;
/**
 * 재생 바이트 예산(AttachParams.max_replay_bytes). 살아 있는 세션은 뒤쪽 몇 MiB면
 * 충분하다 — 재생이 끝나면 크기를 흔들어 TUI가 화면을 다시 그린다. 끝난 세션은
 * 다시 그려 줄 프로그램이 없으니 마지막 화면을 되살리도록 더 넉넉히 잡되, 세션
 * 저널 상한(128 MiB)을 통째로 xterm에 밀어 넣지는 않는다(앱 시작의 수 초 청킹).
 */
const REPLAY_BUDGET_LIVE_BYTES = 8 * 1024 * 1024;
const REPLAY_BUDGET_FINISHED_BYTES = 32 * 1024 * 1024;

export function defaultShellProgram(platform: Platform): string {
  switch (platform) {
    case "windows":
      return "C:\\Windows\\System32\\cmd.exe";
    case "darwin":
      return "/bin/zsh";
    default:
      return "/bin/bash";
  }
}

/**
 * 감지된 에이전트를 값으로 비교한다(04-ui §5-1).
 *
 * 텔레메트리는 내용이 같아도 매 틱 새 객체를 실어 보내므로 참조로 비교하면
 * 모든 pane의 header가 초마다 다시 그려진다. 데몬 쪽 판정(agent_watch
 * `agent_status_eq`)과 같은 뜻이 되도록 키 합집합을 얕게 비교하고,
 * 없는 키·undefined·null은 같은 것으로 본다 — 계약에 선택 필드가 늘어도
 * 비교가 저절로 따라간다.
 */
/**
 * 같은 에이전트 프로세스가 스스로 알린 상태가 작업 중(busy·shell) → 프롬프트 대기(idle)로 바뀌었다 —
 * 응답이 끝났다. 출력 활동으로 추론한 상태는 쓰지 않는다(조용한 셸과 구분되지 않는다).
 */
/** 응답 종료 알림 id의 순번 — 같은 밀리초에 두 번 끝나도 알림센터가 같은 항목으로 버리지 않게. */
let responseNoticeSeq = 0;

function responseFinished(previous: AgentStatus | null, next: AgentStatus | null): next is AgentStatus {
  return (
    previous !== null && next !== null && previous.agent === next.agent && previous.pid === next.pid &&
    agentActivityFromStatus(previous.session_status) === "working" && agentActivityFromStatus(next.session_status) === "idle"
  );
}

/** 같은 에이전트 프로세스가 사람의 답(권한·질문·대화상자)을 기다리기 시작했다고 스스로 알렸다. */
function startedWaiting(previous: AgentStatus | null, next: AgentStatus | null): next is AgentStatus {
  return (
    previous !== null && next !== null && previous.agent === next.agent && previous.pid === next.pid &&
    agentActivityFromStatus(previous.session_status) !== "waiting" && agentActivityFromStatus(next.session_status) === "waiting"
  );
}

function sameAgentStatus(a: AgentStatus | null, b: AgentStatus | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = new Set<string>([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const left = (a as Record<string, unknown>)[key] ?? null;
    const right = (b as Record<string, unknown>)[key] ?? null;
    // usage_limits은 중첩 객체라 참조 비교가 매번 실패한다 — 값으로 비교
    // (데몬 agent_status_eq와 같은 뜻).
    if (key === "usage_limits") {
      if (!sameUsageLimits(left, right)) return false;
      continue;
    }
    if (left !== right) return false;
  }
  return true;
}

/** usage_limits 값 비교 — 이벤트마다 새 객체로 오므로 필드별로 본다. */
function sameUsageLimits(a: unknown, b: unknown): boolean {
  if (a == null && b == null) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  return (
    (left.observed_at_unix_ms ?? null) === (right.observed_at_unix_ms ?? null) &&
    sameUsageLimitWindow(left.five_hour, right.five_hour) &&
    sameUsageLimitWindow(left.seven_day, right.seven_day) &&
    sameUsageLimitWindow(left.provider_window, right.provider_window)
  );
}

function sameUsageLimitWindow(a: unknown, b: unknown): boolean {
  if (a == null && b == null) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  return (
    (left.used_percent ?? null) === (right.used_percent ?? null) &&
    (left.resets_at_unix_ms ?? null) === (right.resets_at_unix_ms ?? null)
  );
}

function defaultShellPolicy(): LaunchRequest["policy"] {
  return {
    reservation_bytes: String(SHELL_RESERVATION_BYTES),
    cpu_slots: SHELL_CPU_SLOTS,
    enforcement: "observe",
    memory_max_bytes: null,
    cpu_max_cores: null,
    pids_max: null,
  };
}

interface ShellLaunchTarget {
  client: DaemonClient;
  isCurrent: () => boolean;
  canReplay: () => Promise<boolean>;
  lastAttempt?: { shell: ShellSpec; request: LaunchRequest };
}

/** 받아들여진 시작 요청: 데몬 응답, 실제로 연 경로, 대체 경로로 간 첫 사유(없으면 null). */
interface LaunchAttempt {
  outcome: Awaited<ReturnType<DaemonClient["workloadLaunch"]>>;
  cwd: string;
  cwdReason: string | null;
}

/** 같은 에이전트 대화를 실행 중인 작업·pane(찾은 만큼). */
interface LiveConversation {
  workloadId: string | null;
  sessionId: string | null;
  leafId: string | null;
}

/** 끝난 작업을 되살리는 방법(최근 종료의 터미널 연결). */
type RecoveryTarget =
  | { kind: "resume"; info: AgentResumeInfo }
  /** 같은 대화가 이미 다른 작업에서 실행 중이다 — 새로 열지 않고 그리로 간다. */
  | { kind: "running"; live: LiveConversation | null }
  /** 에이전트 기록이 없는 일반 터미널 — 이전 출력 아래에서 새 셸로 잇는다. */
  | { kind: "shell" };

/** 앱 복원이 "이어서 열기" 자리로 남긴 pane — 복원 직후 한꺼번에 이어서 연다. */
interface RestoredResume {
  leafId: string;
  /** 복원이 새로 준 view — 그사이 바뀌었으면(닫기·새 셸·직접 재개) 건너뛴다. */
  viewId: string;
  resume: AgentResumeInfo;
}

/** 붙을 때 다시 적용한 자원 정책(데몬이 돌려준 값) — 복원이 스냅샷을 쓴 뒤 덧댄다. */
interface AppliedResourcePolicy {
  guard: GuardPolicy | null;
  relief: ReliefPolicy | null;
}

/** focus 보고의 비교 열쇠 — 새 제어 연결의 기본값(보는 세션 없음)과 같은 값. */
const FOCUS_NONE_KEY = "|";

/** 창(문서)이 지금 숨겨져 있는가 — 문서가 없는 환경(node 시험)은 보이는 것으로 본다. */
function documentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

/** 다음 매크로태스크까지 양보한다 — 무거운 일을 pane마다 나눠 화면이 멈추지 않게. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * 직렬화 결과 크기의 어림(버퍼 줄 수 × 열). 뜨기 전에 뻔히 상한을 넘는 화면을
 * 거른다 — 직렬화는 메인 스레드에서 버퍼 전체를 훑는다. 읽을 수 없으면 0(거르지 않음).
 */
function estimateSerializedChars(terminal: unknown): number {
  const view = terminal as {
    cols?: unknown;
    buffer?: { normal?: { length?: unknown }; active?: { length?: unknown } };
  } | null;
  const cols = typeof view?.cols === "number" && view.cols > 0 ? view.cols : 0;
  const length = view?.buffer?.normal?.length ?? view?.buffer?.active?.length;
  const lines = typeof length === "number" && length > 0 ? length : 0;
  return lines * cols;
}

/**
 * 작업 요약에서 사람이 알아야 할 상태만 뽑은 서명(안전망이 다시 받은 스냅샷이 무언가를
 * 바꿨는지 가린다). 사용량처럼 매초 바뀌는 값은 넣지 않는다.
 */
function workloadStateSignature(state: {
  workloads: readonly WorkloadSummary[];
  guardPolicy: GuardPolicy | null;
  reliefPolicy: ReliefPolicy;
  queue: readonly unknown[];
}): string {
  const parts = state.workloads.map((w) => {
    const guard = w.guard?.kind === "SUSPENDED" ? `S:${w.guard.since_ms}:${w.guard.manual}:${w.guard.reason}` : "N";
    const relief = w.relief?.kind === "YIELDED" ? `Y:${w.relief.since_ms}:${w.relief.manual}` : "N";
    return [w.workload_id, w.state, guard, relief, w.protected ? 1 : 0, w.guard_warning ?? "", w.agent?.agent ?? "", w.agent?.session_id ?? ""].join(",");
  });
  const guardPolicy = state.guardPolicy ? GUARD_FIELDS.map((field) => String(state.guardPolicy![field])).join(",") : "-";
  return `${parts.join(";")}|${guardPolicy}|${state.reliefPolicy.auto_yield}|${state.queue.length}`;
}

type KimiDelivery = "sent" | "paused" | "failed" | "unconfirmed";

interface KimiHandoffNotice {
  sessionId: string;
  workloadId: string;
  hostId: string;
  pid?: number;
  send?: () => Promise<void>;
}

/** 새 셸이 이을 끝난 작업(재생이 끝나기를 기다리는 복구). */
interface PendingShellRecovery {
  /** 재생 중인 이전 세션 — 이 세션의 재생이 끝나야 새 셸을 띄운다. */
  sessionId: string;
  fromWorkloadId: string;
  cwd: string;
}

/**
 * 복구한 새 셸을 이전 출력 아래에 이어 붙이기 전의 화면 정리와 구분선. 끝난
 * 프로그램이 켜 둔 대체 화면·마우스 보고를 끄고 DECSTR로 나머지 모드·글자 속성을
 * 되돌린다(대체 화면 해제는 커서를 옮기지 않는 47번을 쓴다). xterm에만 쓰고 PTY·
 * 저널에는 보내지 않는다.
 */
function recoverySeparator(): string {
  const reset = "\x1b[?47l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[!p";
  return `${reset}\r\n\x1b[2m── ${t("terminal.recover.separator")} ──\x1b[0m\r\n`;
}

export class SessionController {
  private readonly pipelines = new Map<string, SessionPipeline>(); // viewId → pipeline
  private readonly sessionHosts = new Map<string, string>();
  private readonly workloadHosts = new Map<string, string>();
  private readonly hostPlatforms = new Map<string, Platform>();
  private readonly viewHosts = new Map<string, string>();
  private readonly hostQueues = new Map<string, Extract<DaemonEvent, { kind: "queue.changed" }>["payload"]["queue"]>();
  private readonly hostQueueClients = new Map<string, DaemonClient>();
  private readonly hostSchedulingVersions = new Map<string, number>();
  private readonly hostQueueVersions = new Map<string, number>();
  private readonly startupWorkloadChanges = new Map<string, Map<string, WorkloadSummary>>();
  private readonly startupWorkloadClients = new Map<string, DaemonClient>();
  private readonly startupUsageSamples = new Map<string, Map<string, { brief: WorkloadUsageBrief; sampleTime: number }>>();
  private readonly startupExpiredUsage = new Set<string>();
  private startupLocalSampleReceived = false;

  private setHostQueue(hostId: string, queue: Snapshot["queue"]): void {
    this.hostQueueVersions.set(hostId, (this.hostQueueVersions.get(hostId) ?? 0) + 1);
    this.hostQueues.set(hostId, queueForHost(hostId, queue));
    try { this.hostQueueClients.set(hostId, this.clientForHost(hostId)); }
    catch { this.hostQueueClients.delete(hostId); }
  }
  private readonly retrySnapshotProbes = new WeakMap<DaemonClient, { registration: symbol | undefined; version: number; promise: Promise<Snapshot>; expired: boolean }>();
  private readonly remoteSampleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly remoteHealth = new Map<string, { registration: symbol | undefined; generation: number | null; busy: boolean; pending: boolean; attempts: number; retryAt: number }>();
  private readonly ownerEvents = new Map<string, number>();
  private readonly takingControl = new Set<string>();
  private readonly sessionIndex = new Map<string, { viewId: string; leafId: string }>();
  private readonly pendingViewDetaches = new Map<string, { viewId: string; promise: Promise<void> }>();
  private readonly workloadSession = new Map<string, string>(); // workloadId → sessionId
  private readonly paneSizes = new Map<string, { width: number; height: number }>();
  private readonly uuid: () => string;
  private readonly config: ControllerConfig;
  private restorePromise: Promise<void> | null = null;
  /**
   * start()가 보낸 게이트웨이 정책 재적용. 시작 복원은 pane을 붙이기 전에
   * 이것을 기다린다 — 복원된 Z.ai pane이 게이트웨이를 거쳐 실행되게(데몬 정책은 데몬 수명).
   */
  private gatewayPolicyReady: Promise<void> | null = null;
  private eventSub: { dispose(): void } | null = null;
  private hostEventSub: (() => void) | null = null;
  private hostListSub: (() => void) | null = null;
  /** focus 보고 구독 해제(zustand subscribe가 돌려주는 함수). */
  private focusSub: (() => void) | null = null;
  /**
   * 마지막으로 데몬에 알린 focus 보고(포커스 세션 + 보이는 세션들의 열쇠). 새 제어
   * 연결의 기본값이 "보는 세션 없음"이므로 그 값으로 시작하고, 재접속 때 되돌린다.
   */
  private reportedFocusKeys = new Map<string, string>([["local", FOCUS_NONE_KEY]]);
  /**
   * start()가 보낸 자원 정책(가드·자동 양보 사용자 변경분) 재적용. 복원은 게이트웨이
   * 정책과 같이 이것을 기다린 뒤 pane을 붙이고 재실행한다(데몬 정책은 데몬 수명).
   */
  private resourcePolicyReady: Promise<AppliedResourcePolicy | null> | null = null;
  private lastGuardEdit: Promise<GuardPolicy> | null = null;
  /** 컨트롤러가 직접 자원 설정을 쓰는 중 — 그 변화로 다시 적용하지 않는다. */
  private syncingResourcePrefs = false;
  private resourcePrefsSub: (() => void) | null = null;
  /** 마지막 전송 점검 시각 — 창이 숨은 동안 점검을 늦추는 기준. */
  private lastTransportCheckAt = 0;
  /** 스냅샷 다시 받기 안전망의 예약·진행 상태와 다음 최소 간격. */
  private snapshotRefetchTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshotRefetchInFlight = false;
  private lastSnapshotRefetchAt = 0;
  private snapshotRefetchDelay = SNAPSHOT_REFETCH_MIN_MS;
  /**
   * 작업별로 마지막에 본 가드 정지 표식(SUSPENDED의 since_ms, 정지 아니면 null).
   * 새로 자동 정지된 순간만 알리는 기준이다 — 앱 복원 때 이미 정지돼 있던 것은
   * 기준으로만 삼는다.
   */
  private readonly guardSeen = new Map<string, Map<string, string | null>>();
  /** 앱 복원이 이미 정지돼 있던 작업을 기준으로 기억했는가. */
  private guardBaselineSet = false;
  /** 에이전트 시작 줄(P2-5) — 이어서 열기를 압력·간격에 맞춰 띄운다. */
  private readonly startPool = new AgentStartPool({
    pressure: () => {
      const host = useWorkbenchStore.getState().host;
      return host ? { memory: host.pressure, cpu: host.cpu_pressure ?? "NORMAL" } : null;
    },
    onWait: (leafId, wait) => {
      if (!this.disposed) useWorkbenchStore.getState().panePendingStart(leafId, wait);
    },
  });
  private cancelToastTimer: ReturnType<typeof showOwnedToast> | null = null;
  private restoreErrorToast: ReturnType<typeof showOwnedToast> | null = null;
  private transportTimer: ReturnType<typeof setInterval> | null = null;
  private deferredDisposeTimer: ReturnType<typeof setTimeout> | null = null;
  private transportCheckInFlight: { manualRetry: boolean } | null = null;
  private journalMountRequest = 0;
  private transportGeneration: number | null = null;
  private transportRecovery: Promise<void> | null = null;
  private disposed = false;
  private liveSessions = new Set<string>();
  /** 데몬 재시작으로 끝난 세션 — 저널을 다시 재생해 종료로 돌아가도 그 사유를 남긴다. */
  private readonly daemonRestartedSessions = new Set<string>();
  private detachedPendingLaunches = new Set<string>();
  /** 시작 요청을 보내고 정리가 끝나지 않은 자리 → 호스트. 그사이 창을 닫아도 데몬에서는 자리를 쥐고 있다(hasSessionCapacity). */
  private readonly launchesInFlight = new Map<string, string>();
  // 세션 생성에 실패한 창에서만 일회성 셸 선택을 다시 사용한다.
  private readonly retryShellByView = new Map<string, { shell: ShellSpec; client: DaemonClient; request?: LaunchRequest }>();
  /** 세션별 마지막으로 저장(또는 복원)한 스냅샷 seq·시각 — 바뀐 화면만 다시 뜬다. */
  private readonly snapshotMarks = new Map<string, { seq: SequenceValue; at: number }>();
  /** 세션별 다음 스냅샷 시도 가능 시각(뜨지 못한 세션의 쉼 — SNAPSHOT_*_BACKOFF_MS). */
  private readonly snapshotBackoff = new Map<string, number>();
  /** 숨은 창의 스냅샷 뜨기(pane마다 나눠 도는 중이면 겹쳐 돌리지 않는다). */
  private hiddenSnapshotRun: Promise<void> | null = null;
  /** 닫힌 pane의 남은 스냅샷 주기 정리 타이머. */
  private snapshotRetainTimer: ReturnType<typeof setInterval> | null = null;
  /** 진행 중인 스냅샷 저장(종료 직전 기다린다). */
  private readonly snapshotSaves = new Set<Promise<void>>();
  /** 재생 막힘으로 재접속한 횟수(leaf id별) — 무한 재시도를 막는다. */
  private readonly replayStallStrikes = new Map<string, number>();
  /** 데몬 강제 재접속(`session.replay_required`)의 leaf별 backoff 상태. */
  private readonly reattachBackoff = new Map<
    string,
    { count: number; windowStart: number; timer: ReturnType<typeof setTimeout> | null; expectedEpoch?: string }
  >();
  /** live로 버틴 시간을 재는 타이머(leaf id별) — 만료되면 strikes·backoff를 지운다. */
  private readonly healthyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 마지막 전송 복구 시작 시각과 연속 횟수(backoff 계산). */
  private transportRecoverAt = 0;
  private transportRecoverStreak = 0;
  /** 복구가 끝까지 가지 못했다 — 연결이 살아 보여도 다음 점검이 다시 복구한다. */
  private transportRecoveryPending = false;
  private transportFailureStreak = 0;
  private readonly interruptedViews = new Map<string, string>();
  /** 일시적 실패 뒤 스스로 다시 붙는 pane(leafId → 시도 횟수·예약). */
  private attachRetries = new Map<string, { attempts: number; timer: ReturnType<typeof setTimeout> | null }>();
  private snapshotTimer: ReturnType<typeof setInterval> | null = null;
  private visibilitySub: (() => void) | null = null;
  /** 앱 시작 때 활성 탭 재생이 끝나기를 기다리며 미룬 pane 연결(leaf id별). */
  private readonly deferredAttaches = new Map<string, { leafId: string; sessionId: string; workloadId: string }>();
  /** 아직 재생이 끝나지 않은 활성 탭 pane(leaf id). 비면 미룬 연결을 시작한다. */
  private readonly scrollListeners = new Map<string, { dispose(): void }>();
  get projects() { return this.deps.projects; }
  private readonly foregroundReplays = new Set<string>();
  private deferredAttachTimer: ReturnType<typeof setTimeout> | null = null;
  private deferredAttachRun: Promise<void> | null = null;

  /** 종료 결정이 진행 중이면 그 약속(중복 클릭·중복 요청 합치기). */
  private quitInFlight: Promise<void> | null = null;
  /** 패턴 감지 쿨다운(W3-5): 재발화 억제. */
  private readonly patternCooldown = new PatternCooldown();
  /** 세션별 출력 꼬리(청크 경계를 가로지르는 문구 매칭용). */
  private readonly patternTails = new Map<string, string>();
  /** 세션별 mcode 상태줄 꼬리(청크 경계로 잘린 세그먼트를 이어 붙이는 용). */
  private readonly mcodeTails = new Map<string, string>();
  /** mcode가 상태 보고(OSC 7501)로 확인된 세션 — 세그먼트가 없는 상태줄도 읽는다. */
  private readonly mcodeSessions = new Set<string>();
  /**
   * 스냅샷에서 되살린 mcode 값(세션별) — mcode가 확인될 때까지 보여 주지 않고
   * 대기한다. 스냅샷이 뜬 뒤 mcode가 제목 비움 없이 강제 종료됐으면 그 값은
   * 이미 지난 것이기 때문이다.
   */
  private readonly mcodeRestored = new Map<string, McodeStatus>();
  /** 세션별 mcode의 마지막 상태 보고(OSC 7501) — 상태가 바뀔 때만 오므로 대기 알림의 전후를 가른다. */
  private readonly mcodePrograms = new Map<string, McodeProgramStatus>();
  /**
   * 아직 store에 넣지 않은 동적 제목(leafId → 마지막 제목). 에이전트는 작업 중 스피너
   * 프레임마다 제목을 바꾸고(초당 약 10번), 저널 재생은 그 수천 프레임을 한 번에
   * 다시 보낸다. 제목마다 `set()`하면 모든 탭·pane 구독자가 그만큼 깨므로, 한 번의
   * 파싱 구간(xterm은 쓰기를 작업 단위로 나눠 해석한다)에 온 제목은 마이크로태스크
   * 하나에서 마지막 것만 넣는다. 살아 있는 스피너는 프레임마다 다른 청크로 오므로
   * 애니메이션은 그대로다.
   */
  private readonly pendingTitles = new Map<string, string>();
  private titleFlushQueued = false;

  constructor(private readonly deps: ControllerDeps) {
    this.uuid = deps.uuid ?? (() => crypto.randomUUID());
    this.config = {
      projectRoot: deps.config?.projectRoot ?? null,
      home: deps.config?.home ?? (deps.platform === "windows" ? "C:\\Users" : "/home"),
    };
    // 표시/숨김 → 숨은 view의 pipeline 표시 빈도를 낮춘다(04-ui §4). registry가
    // mount/unmount에서 부른다. 아직 pipeline이 없는 view는 조용히 넘긴다.
    this.deps.registry.setVisibilityListener((viewId, visible) => {
      const pipeline = this.pipelines.get(viewId);
      pipeline?.setHidden(!visible);
      if (!visible && pipeline && this.deps.replaySnapshots && this.deps.serializeTerminal) {
        // 숨긴 탭의 화면을 저장해 둔다 — 전환 순간이 아니라 잠시 뒤에, pane마다 따로(각자의
        // 타이머 = 각자의 태스크). 탭을 오가도 같은 세션은 최소 간격(60초)에 한 번만 뜬다.
        setTimeout(() => void this.captureReplaySnapshot(viewId), SNAPSHOT_HIDDEN_DELAY_MS);
      }
      // 미뤄 둔 pane이 보이게 되면 기다리지 않고 바로 붙인다.
      if (visible && !pipeline) this.attachDeferredView(viewId);
    });
  }

  // ------------------------------------------------------------------ wiring

  /** Registry access for view components (mount/unmount only). */
  get registry(): TerminalRegistry {
    return this.deps.registry;
  }

  get hostManager(): HostClientManager | undefined {
    return this.deps.hosts;
  }

  private clientForHost(hostId: string | null | undefined): DaemonClient {
    const normalized = normalizeHostId(hostId);
    if (normalized === "local") return this.deps.client;
    if (!this.deps.hosts) throw new Error(`Remote host unavailable: ${normalized}`);
    return this.deps.hosts.get(normalized);
  }

  paletteClient(hostId?: string | null): DaemonClient | undefined {
    try { return this.clientForHost(hostId); } catch { return undefined; }
  }

  private clientForPane(leafId: string): DaemonClient {
    return this.clientForHost(useWorkbenchStore.getState().panes[leafId]?.hostId);
  }

  private clientForSession(sessionId: string): DaemonClient {
    return this.clientForHost(this.sessionHosts.get(sessionId));
  }

  private rememberObservedSessionHost(sessionId: string, hostId: string): void {
    const panes = useWorkbenchStore.getState().panes;
    const route = this.sessionIndex.get(sessionId);
    if (route) {
      const pane = panes[route.leafId];
      if (!pane || pane.viewId !== route.viewId || pane.sessionId !== sessionId || normalizeHostId(pane.hostId) !== normalizeHostId(hostId)) return;
    } else {
      const hosts = new Set(Object.values(panes).filter(pane => pane.sessionId === sessionId).map(pane => normalizeHostId(pane.hostId)));
      if (hosts.size > 1 || (hosts.size === 1 && !hosts.has(normalizeHostId(hostId)))) return;
    }
    this.sessionHosts.set(sessionId, hostId);
  }

  async takePaneControl(leafId: string): Promise<void> {
    const { panes, activeTabId } = useWorkbenchStore.getState();
    const pane = panes[leafId];
    if (!pane?.sessionId || this.takingControl.has(pane.viewId)) return;
    const trigger = globalThis.document?.activeElement;
    try {
      if (!await this.acquirePaneControl(pane)) return;
      // 권한을 기다리는 사이 다른 창이나 입력 칸으로 옮긴 초점은 유지한다.
      const state = useWorkbenchStore.getState();
      const active = globalThis.document?.activeElement;
      if (state.page !== "terminal" || state.modal || state.renamingTabId ||
          state.activeTabId !== activeTabId || state.focusedLeafId !== leafId ||
          state.panes[leafId]?.viewId !== pane.viewId ||
          (active && active !== trigger && active !== document.body)) return;
      this.focusPaneTerminal(leafId);
    } catch (error) {
      this.toast(errorMessage(error, t("terminal.session.attachFailed")));
    }
  }

  private async acquirePaneControl(pane: PaneMeta): Promise<boolean> {
    if (!pane.sessionId) throw new Error(t("terminal.session.attachFailed"));
    const pipeline = this.pipelines.get(pane.viewId);
    if (!pipeline) throw new Error(t("terminal.session.attachFailed"));
    // 종료된 세션은 기록 재생 중에도 같은 뷰와 파이프라인을 유지할 수 있다.
    const ended = (current: PaneMeta) => current.phase === "exited" || pipeline.sessionEnded;
    if (ended(pane)) return false;
    const hostId = normalizeHostId(pane.hostId);
    const health = this.remoteHealth.get(hostId);
    if (pipeline.isAttachPending || health?.pending) {
      throw new Error(t("hosts.reconnecting"));
    }
    const generation = health?.generation;
    const client = this.clientForHost(hostId);
    // 같은 호스트 ID와 클라이언트를 재사용해도 이전 등록의 권한 요청은 이어받지 않는다.
    const registration = () => hostId === "local" ? undefined : this.deps.hosts?.registrationToken?.(hostId);
    const originalRegistration = registration();
    const currentPane = () => {
      const current = useWorkbenchStore.getState().panes[pane.leafId];
      if (current?.viewId !== pane.viewId || current.sessionId !== pane.sessionId ||
          normalizeHostId(current.hostId) !== hostId || this.pipelines.get(pane.viewId) !== pipeline ||
          registration() !== originalRegistration || this.paletteClient(hostId) !== client) {
        throw new Error(t("terminal.session.attachFailed"));
      }
      // 권한 승인과 쓰기 연결 사이에 복구가 끝나도 이전 연결의 응답은 적용하지 않는다.
      const latest = this.remoteHealth.get(hostId);
      if (latest?.pending || (generation != null && latest?.generation !== generation)) {
        throw new Error(t("hosts.reconnecting"));
      }
      return current;
    };
    const ownerVersion = this.ownerEvents.get(pane.sessionId) ?? 0;
    this.takingControl.add(pane.viewId);
    try {
      // A previous take-control can succeed even if its replay attach fails.
      // In that case retry the guarded attach instead of taking control twice.
      const owner = pane.ownerViewId === pane.viewId ? pane.viewId
        : (await client.sessionTakeControl({
          session_id: pane.sessionId, view_id: pane.viewId, expected_owner: pane.ownerViewId ?? null,
        })).owner_view_id;
      if (ended(currentPane())) return false;
      const beforeAttach = this.ownerEvents.get(pane.sessionId) ?? 0;
      const attached = await pipeline.attach(true, this.currentSnapshot(pane.viewId), {
        access: "writer", requireCurrentOwner: true,
      });
      const current = currentPane();
      if (ended(current)) return false;
      const latestOwnerVersion = this.ownerEvents.get(pane.sessionId) ?? 0;
      // 연결 중 더 최근 소유권 이벤트가 없으면 응답의 소유자로 표시와 다음 expected_owner를 갱신한다.
      if (attached.owner_view_id !== pane.viewId && latestOwnerVersion === beforeAttach) {
        this.setPaneOwner(pane.leafId, pane.viewId, attached.owner_view_id ?? null, attached.owner_label ?? null, true);
      }
      if (attached.owner_view_id !== pane.viewId
        || (latestOwnerVersion !== ownerVersion
          && current.ownerViewId !== pane.viewId)) {
        throw new Error(t("terminal.session.attachFailed"));
      }
      this.setPaneOwner(pane.leafId, pane.viewId, owner, null, false);
      return true;
    } finally {
      this.takingControl.delete(pane.viewId);
    }
  }

  private hostForWorkload(workloadId: string): string {
    const state = useWorkbenchStore.getState();
    const hosts = new Set(state.workloads.filter((workload) => workload.workload_id === workloadId).map(workloadHostId));
    for (const pane of Object.values(state.panes)) if (pane.workloadId === workloadId) hosts.add(normalizeHostId(pane.hostId));
    const known = this.workloadHosts.get(workloadId);
    if (known) hosts.add(normalizeHostId(known));
    if (hosts.size > 1) throw new Error("Workload ID is present on multiple hosts");
    return hosts.values().next().value ?? "local";
  }

  private clientForWorkload(workloadId: string): DaemonClient {
    return this.clientForHost(this.hostForWorkload(workloadId));
  }

  private clientForView(viewId: string): DaemonClient {
    return this.clientForHost(this.viewHosts.get(viewId));
  }

  private paneCacheKey(leafId: string, sessionId: string): string {
    return scopedSessionKey(useWorkbenchStore.getState().panes[leafId]?.hostId, sessionId);
  }

  start(): void {
    if (this.deferredDisposeTimer) {
      clearTimeout(this.deferredDisposeTimer);
      this.deferredDisposeTimer = null;
    }
    if (this.disposed) return;
    if (this.eventSub) return;
    this.eventSub = this.deps.client.events.subscribe((event) => this.handleEventForHost(event, "local"));
    this.hostEventSub = this.deps.hosts?.subscribeEvents((event, hostId) => this.handleEventForHost(event, hostId)) ?? null;
    this.hostListSub = this.deps.hosts?.subscribe?.(() => {
      const ids = new Set(this.deps.hosts!.hostIds().filter((id) => id !== "local"));
      this.pruneRemovedHostState(ids);
    }) ?? null;
    // 보고 있는 세션을 데몬에 알린다(08-pressure-relief §1). 스토어는
    // subscribeWithSelector를 쓰지 않으므로 파생값 비교는 여기서 한다.
    this.focusSub = useWorkbenchStore.subscribe(() => this.reportFocus());
    this.reportFocus();
    if ((this.deps.client.transportStatus && this.deps.client.reconnectTransport) || this.deps.hosts) {
      // 창이 숨은 동안은 TRANSPORT_CHECK_HIDDEN_MS에 한 번만 실제로 점검한다(틱은 그대로 둔다).
      this.transportTimer = setInterval(() => {
        if (documentHidden() && Date.now() - this.lastTransportCheckAt < TRANSPORT_CHECK_HIDDEN_MS) return;
        void this.checkTransport();
        this.checkRemoteTransports();
      }, TRANSPORT_CHECK_MS);
    }
    if (this.deps.replaySnapshots && this.deps.serializeTerminal) {
      this.snapshotTimer = setInterval(() => this.snapshotTick(), SNAPSHOT_TICK_MS);
    }
    if (this.deps.replaySnapshots) {
      // 닫힌 pane의 스냅샷은 닫을 때 지우지만, 창만 닫기·비정상 종료로 남은 것은 주기적으로 치운다.
      this.snapshotRetainTimer = setInterval(() => this.pruneReplaySnapshots(), SNAPSHOT_RETAIN_SWEEP_MS);
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      const onVisibility = () => this.handleVisibilityChange();
      document.addEventListener("visibilitychange", onVisibility);
      this.visibilitySub = () => document.removeEventListener("visibilitychange", onVisibility);
    }
    // 설정 밖에서 자원 설정이 바뀌면(설정 전체 되돌리기 등) 데몬에도 맞춘다.
    this.resourcePrefsSub = usePreferences.subscribe((state, prev) => {
      if (this.syncingResourcePrefs) return;
      if (state.resourceGuardOverrides !== prev.resourceGuardOverrides) {
        const removed = GUARD_FIELDS.filter(
          (field) => prev.resourceGuardOverrides[field] !== undefined && state.resourceGuardOverrides[field] === undefined,
        );
        void this.syncGuardPolicyFromPreferences(removed);
      }
      if (state.reliefAutoYield !== prev.reliefAutoYield) void this.syncReliefFromPreferences();
    });
    // 정책 적용을 먼저 보내고 복원을 시작한다 — 복원(여기든 Workbench든 먼저
    // 부르는 쪽)은 스냅샷을 받은 뒤 pane을 다시 붙이거나 재실행하기 전에 이 적용을 기다린다.
    this.gatewayPolicyReady = this.applyGatewayPolicy();
    this.resourcePolicyReady = this.applyResourcePolicy();
    void this.restoreWorkspace();
  }

  /**
   * 창 표시가 바뀌었다(최소화·다른 앱·트레이). 숨으면 보이는 세션이 없다고 알리고
   * (자동 완화·정지 면제를 풀어 준다) 바뀐 화면을 pane마다 나눠 뜬다 — 보는 사람이
   * 없어 비용이 보이지 않는다. 돌아오면 다시 알리고 늦춰 둔 전송 점검을 곧바로 한다.
   */
  private handleVisibilityChange(): void {
    if (this.disposed) return;
    this.reportFocus();
    if (documentHidden()) {
      if (this.deps.replaySnapshots && this.deps.serializeTerminal) void this.captureHiddenWindowSnapshots();
      return;
    }
    if (this.transportTimer !== null) void this.checkTransport();
    if (this.transportTimer !== null) this.checkRemoteTransports();
  }

  /**
   * 저장된 게이트웨이 정책(관측 라우팅·킬 스위치·키 풀 전략)을 데몬에 다시
   * 적용한다. 데몬 정책은 메모리에만 있어 데몬이 재시작하면 off/off/round_robin
   * 으로 돌아가므로, 붙을 때(start)와 재접속·generation 변경 때마다 보낸다.
   * 실패는 삼킨다 — 구 데몬(gateway.* 없음)은 모르는 메서드로 거절하고,
   * 그 밖의 실패도 터미널 복원을 막을 이유가 없다(설정 카드가 불일치를 보인다).
   */
  private async applyGatewayPolicy(): Promise<void> {
    const prefs = usePreferences.getState();
    try {
      await this.deps.client.gatewaySetPolicy({
        enabled: prefs.gatewayObservability,
        blocked: prefs.gatewayBlocked,
        pool_strategy: prefs.gatewayPoolStrategy,
      });
    } catch {
      // 의도적으로 조용히 넘긴다(위 설명).
    }
  }

  /**
   * 저장된 자원 정책 변경분(가드 항목·자동 양보)을 데몬에 다시 적용한다. 데몬 정책은
   * 메모리에만 있어 재시작하면 호스트 기본값으로 돌아가므로 게이트웨이 정책처럼 붙을
   * 때(start)와 재접속·세대 변경 때마다 보낸다. 가드는 정책 전체를 받으므로 지금
   * 데몬 정책(스냅샷) 위에 변경분을 얹어 보낸다 — 이미 같으면 보내지 않는다. 자동
   * 양보는 사용자가 바꿨을 때만 보낸다. 실패는 삼킨다: 구 데몬은 모르는 메서드로
   * 거절하고, 그 밖의 실패도 터미널 복원을 막을 이유가 없다(설정 화면이 현재 값을 보인다).
   * 돌려주는 값은 데몬이 받아들인 정책이다(적용한 것이 없으면 null).
   */
  private async applyResourcePolicy(): Promise<AppliedResourcePolicy | null> {
    const prefs = usePreferences.getState();
    const overrides = prefs.resourceGuardOverrides;
    const autoYield = prefs.reliefAutoYield;
    const hasGuard = GUARD_FIELDS.some((field) => overrides[field] !== undefined);
    if (!hasGuard && autoYield === null) return null;
    const applied: AppliedResourcePolicy = { guard: null, relief: null };
    if (hasGuard) {
      try {
        const snapshot = await this.deps.client.systemSnapshot();
        const base = snapshot.guard_policy ?? snapshot.guard_policy_default ?? FALLBACK_GUARD_POLICY;
        const policy = overlayGuardPolicy(base, overrides);
        applied.guard = sameGuardPolicy(policy, base) ? base : await this.deps.client.guardSetPolicy({ policy });
      } catch {
        // 의도적으로 조용히 넘긴다(위 설명).
      }
    }
    if (autoYield !== null) {
      try {
        applied.relief = await this.deps.client.reliefSetPolicy({ auto_yield: autoYield });
      } catch {
        // 의도적으로 조용히 넘긴다(위 설명).
      }
    }
    if (this.disposed) return applied;
    if (applied.guard) useWorkbenchStore.getState().setGuardPolicy(applied.guard);
    if (applied.relief) useWorkbenchStore.getState().setReliefPolicy(applied.relief);
    return applied.guard || applied.relief ? applied : null;
  }

  /** 가드 기본 정책 — 데몬이 알린 호스트 기본값, 모르면 계약의 고정 기본값. */
  private guardDefaults(): GuardPolicy {
    return useWorkbenchStore.getState().guardPolicyDefault ?? FALLBACK_GUARD_POLICY;
  }

  /** 컨트롤러가 직접 자원 설정을 쓴다 — 그 변화로 구독이 다시 적용하지 않게 감싼다. */
  private writeResourcePrefs(write: () => void): void {
    this.syncingResourcePrefs = true;
    try {
      write();
    } finally {
      this.syncingResourcePrefs = false;
    }
  }

  /**
   * 설정(자원 관리): 가드 정책 항목을 바꾼다. 지금 데몬 정책 위에 얹은 전체 정책을
   * 같은 범위로 먼저 검사하고(`guard.set_policy`가 거절할 값은 보내지 않는다) 보낸 뒤,
   * 데몬이 받아들인 값을 스토어에, 바꾼 항목을 사용자 변경분에 남긴다(기본값과 같아진
   * 항목은 지운다). `reset`의 항목은 호스트 기본값으로 되돌린다. 실패는 그대로 던진다
   * — 설정 화면이 그 자리에 사유를 보인다.
   */
  setGuardPolicy(patch: Partial<GuardPolicy>, options: { reset?: readonly GuardField[] } = {}): Promise<GuardPolicy> {
    // 데몬은 전체 정책을 교체하므로 앞선 편집의 성공·실패가 확정된 뒤 다음 정책을 만든다.
    const apply = () => this.applyGuardEdit(patch, options.reset ?? []);
    this.lastGuardEdit = this.lastGuardEdit ? this.lastGuardEdit.then(apply, apply) : apply();
    return this.lastGuardEdit;
  }

  private async applyGuardEdit(patch: Partial<GuardPolicy>, reset: readonly GuardField[]): Promise<GuardPolicy> {
    if (this.disposed) throw new Error(t("settings.resources.unavailable"));
    const defaults = this.guardDefaults();
    const current = useWorkbenchStore.getState().guardPolicy ?? defaults;
    const resetValues: Partial<GuardPolicy> = {};
    for (const field of reset) (resetValues as Record<GuardField, unknown>)[field] = defaults[field];
    const policy = overlayGuardPolicy(current, { ...resetValues, ...patch });
    const problem = guardPolicyProblem(policy);
    if (problem) throw new Error(t(problem.key));
    const applied = await this.deps.client.guardSetPolicy({ policy });
    if (this.disposed) return applied;
    useWorkbenchStore.getState().setGuardPolicy(applied);
    const prefs = usePreferences.getState();
    this.writeResourcePrefs(() =>
      prefs.setResourceGuardOverrides(nextGuardOverrides(prefs.resourceGuardOverrides, patch, defaults, reset)),
    );
    return applied;
  }

  /** "기본값으로": 가드 항목(없으면 전부)을 호스트 기본값으로 되돌리고 변경분에서 지운다. */
  resetGuardPolicy(fields: readonly GuardField[] = GUARD_FIELDS): Promise<GuardPolicy> {
    return this.setGuardPolicy({}, { reset: fields });
  }

  /**
   * 자동 양보 정책을 바꾸고(08 §2 `relief.set_policy`) 데몬이 적용한 값을 스토어에,
   * 기본값(켬)과 다를 때만 사용자 변경분으로 남긴다. 실패는 그대로 던진다.
   */
  async setReliefAutoYield(autoYield: boolean): Promise<ReliefPolicy> {
    const policy = await this.deps.client.reliefSetPolicy({ auto_yield: autoYield });
    if (this.disposed) return policy;
    useWorkbenchStore.getState().setReliefPolicy(policy);
    this.writeResourcePrefs(() => usePreferences.getState().setReliefAutoYield(policy.auto_yield ? null : false));
    return policy;
  }

  /**
   * 설정 밖에서 가드 변경분이 바뀌었다(설정 전체 되돌리기 등): 지운 항목은 호스트
   * 기본값으로, 남은 변경분은 그대로 데몬에 맞춘다. 실패는 삼킨다(다음 접속이 다시 맞춘다).
   */
  private async syncGuardPolicyFromPreferences(removed: readonly GuardField[]): Promise<void> {
    const defaults = this.guardDefaults();
    const current = useWorkbenchStore.getState().guardPolicy ?? defaults;
    const resetValues: Partial<GuardPolicy> = {};
    for (const field of removed) (resetValues as Record<GuardField, unknown>)[field] = defaults[field];
    const policy = overlayGuardPolicy(
      overlayGuardPolicy(current, resetValues),
      usePreferences.getState().resourceGuardOverrides,
    );
    if (sameGuardPolicy(policy, current) || guardPolicyProblem(policy)) return;
    try {
      const applied = await this.deps.client.guardSetPolicy({ policy });
      if (!this.disposed) useWorkbenchStore.getState().setGuardPolicy(applied);
    } catch {
      // 다음 접속의 재적용이 맞춘다.
    }
  }

  /** 설정 밖에서 자동 양보 변경분이 바뀌었다 — 없으면 데몬 기본값(켬)으로 맞춘다. */
  private async syncReliefFromPreferences(): Promise<void> {
    const autoYield = usePreferences.getState().reliefAutoYield ?? true;
    if (useWorkbenchStore.getState().reliefPolicy.auto_yield === autoYield) return;
    try {
      const policy = await this.deps.client.reliefSetPolicy({ auto_yield: autoYield });
      if (!this.disposed) useWorkbenchStore.getState().setReliefPolicy(policy);
    } catch {
      // 다음 접속의 재적용이 맞춘다.
    }
  }

  // 정리가 예약된 동안 이전 복원이 pane을 만들면 새 Workbench가 그 세션을
  // 이미 복원한 것으로 보고 건너뛴다. StrictMode의 즉시 재시작은 start()가 예약을 취소한다.
  private get restoreCancelled(): boolean {
    return this.disposed || this.deferredDisposeTimer !== null;
  }

  /**
   * 시작 복원이 실패하면 실패를 cache에 남기지 않는다(다음 호출이 다시 시도하게)
   * — 그리고 아직 붙은 적 없는 pane("replaying"으로 시작한 것)은 실패 오버레이로
   * 바꾼다. 놔두면 어느 pipeline도 없는 pane이 "기록 재생 중…"에 영원히 남는다.
   */
  private failUnattachedReplayPanes(message: string): void {
    this.restorePromise = null;
    if (this.restoreCancelled) return;
    this.toast(message);
    this.restoreErrorToast = this.cancelToastTimer;
    const panes = useWorkbenchStore.getState().panes;
    for (const pane of Object.values(panes)) {
      if (pane.phase !== "replaying" || !pane.viewId) continue;
      if (this.pipelines.has(pane.viewId)) continue; // 이미 붙어 재생 중 — pipeline이 상태를 바꾼다
      useWorkbenchStore.getState().panePhase(pane.leafId, "failed", message);
    }
  }

  /** Startup must await discovery before deciding to create a new shell. */
  restoreWorkspace(): Promise<void> {
    if (!this.restorePromise) {
      this.restorePromise = this.restoreExistingSessions().then(() => {
        this.restoreErrorToast?.("dismiss");
        this.restoreErrorToast = null;
        if (!this.restoreCancelled) this.projects?.watch(useWorkbenchStore.getState());
      });
      // 실패한 promise를 cache에 두면 이후 호출이 영원히 같은 실패만 돌려준다 —
      // 실패를 알리고 cache를 비운다(붙지 못한 pane은 실패 오버레이로).
      this.restorePromise.catch((error) => {
        this.startupWorkloadChanges.clear();
        this.startupWorkloadClients.clear();
        this.startupUsageSamples.clear();
        this.startupExpiredUsage.clear();
        this.startupLocalSampleReceived = false;
        this.failUnattachedReplayPanes(errorMessage(error, t("terminal.session.restoreFailed")));
      });
    }
    return this.restorePromise;
  }

  private async refreshJournalMount(): Promise<void> {
    const request = ++this.journalMountRequest;
    let mount: string | null = null;
    try {
      const info = await this.deps.client.hostInfo?.();
      mount = info?.journal_disk_mount ?? null;
    } catch {
      // Older or unavailable daemons fall back to the first disk.
    }
    if (this.disposed || request !== this.journalMountRequest) return;
    const { host, journalDiskMount } = useWorkbenchStore.getState();
    if (mount === journalDiskMount) return;
    useWorkbenchStore.setState({ journalDiskMount: mount });
    if (host) resourceHistory.refreshDisk(host, mount);
  }

  private historyOwner: symbol | null = null;
  /** 연결이 끊긴 사이 통지를 놓친 개입 알림을 다시 붙은 뒤 찾는다. */
  private readonly missedNotices = new MissedNotices();
  /** 화면이 뜰 때 아직 뜨지 않았던 셸과 그 셸에 내준 "시작 중" 자리. */
  private readonly lateShells = new LateShells();

  async restoreInterventionHistory(): Promise<void> {
    const { history } = useNotificationStore.getState();
    if (this.restoreCancelled || (history?.status === "loading" && history.owner === this.historyOwner)) return;
    // 다른 컨트롤러의 조회를 거쳐 재시도해도 이전 응답과 구분한다.
    const owner = Symbol("intervention.list");
    this.historyOwner = owner;
    useNotificationStore.setState({ history: { owner, status: "loading" } });
    // 재시작 전 개입 알림 복원(W1-5): 놓친 승인 요청을 알림센터에서 다시 본다.
    try {
      const notices = await this.deps.client.interventionList();
      if (this.restoreCancelled || useNotificationStore.getState().history?.owner !== owner) return;
      const notifications = useNotificationStore.getState();
      const unread = restoredUnreadReports();
      notifications.finishHistory(owner, [...notices].reverse().map(notice => {
        const text = this.interventionText(notice);
        const sessionId = this.interventionSession(notice);
        return {
          id: notice.report_id,
          kind: "intervention",
          title: text.title,
          detail: text.detail,
          at: notice.reported_at,
          hostId: "local",
          sessionId,
          terminal: linkedTerminal("local", sessionId),
          interventionKind: notice.kind,
          notificationType: notice.notification_type ?? null,
          restored: true,
          acknowledged: !unread.has(notice.report_id),
        };
      }));
    } catch (error) {
      if (this.restoreCancelled || useNotificationStore.getState().history?.owner !== owner) return;
      // 조회를 지원하지 않는 구 데몬에는 재시도를 제안하지 않는다.
      const unsupported = error instanceof RpcClientError && String(error.code) === "METHOD_NOT_FOUND";
      useNotificationStore.setState({ history: unsupported ? null : { owner, status: "failed" } });
    }
  }

  private async restoreExistingSessions(): Promise<void> {
    void this.refreshJournalMount();
    if (this.projects) {
      const initial = useWorkbenchStore.getState();
      const recovered = await this.projects.prepare(initial);
      if (this.restoreCancelled) return;
      const current = useWorkbenchStore.getState();
      if (recovered && initial.tabs === current.tabs) {
        // 탭·분할 창 선택은 tabs 배열을 바꾸지 않는다. 복원 중 선택한 대상이 남아 있으면 유지한다.
        const moved = initial.activeTabId !== current.activeTabId || initial.focusedLeafId !== current.focusedLeafId;
        const selected = moved && recovered.tabs.find(tab => tab.id === current.activeTabId);
        if (selected) {
          const root = selected.kind === "terminal" ? selected.root : null;
          const focusedLeafId = current.focusedLeafId && findLeaf(root, current.focusedLeafId)
            ? current.focusedLeafId : listLeaves(root)[0]?.id ?? null;
          useWorkbenchStore.setState({ ...recovered, activeTabId: selected.id, focusedLeafId });
        } else {
          useWorkbenchStore.setState(recovered);
        }
      }
    }
    const savedPanes = Object.values(useWorkbenchStore.getState().panes);
    if (this.deps.hosts) await this.deps.hosts.ready;
    if (this.restoreCancelled) return;
    const hostIds = this.deps.hosts?.hostIds() ?? ["local"];
    const snapshots: Array<{ hostId: string; snapshot: Snapshot; queueVersion: number; client: DaemonClient }> = [];
    let firstError: unknown = null;
    const results: Array<{ snapshot: Snapshot; client: DaemonClient; queueVersion: number } | { error: unknown }> = [];
    let nextHost = 0;
    const readHost = async () => {
      while (nextHost < hostIds.length) {
        const index = nextHost++;
        const hostId = hostIds[index];
        try {
          const client = this.clientForHost(hostId);
          const queueVersion = this.hostQueueVersions.get(hostId) ?? 0;
          this.startupWorkloadChanges.set(hostId, new Map());
          this.startupWorkloadClients.set(hostId, client);
          this.startupUsageSamples.set(hostId, new Map());
          this.startupExpiredUsage.delete(hostId);
          if (hostId === "local") this.startupLocalSampleReceived = false;
          // The local daemon may still be starting (the bridge waits up to 10 s
          // for it), so wait for it as before; only a remote host is bounded, so
          // a hung one cannot hold up the others (it recovers on its own later).
          const snapshot = await (hostId === "local" ? client.systemSnapshot() : placementSnapshot(client));
          if (this.clientForHost(hostId) !== client) throw new Error("Host changed during startup restore");
          results[index] = { snapshot, client, queueVersion };
        } catch (error) {
          results[index] = { error };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, hostIds.length) }, readHost));
    if (this.restoreCancelled) return;
    for (let index = 0; index < hostIds.length; index += 1) {
      const hostId = hostIds[index];
      let result = results[index];
      if ("snapshot" in result) {
        try {
          if (this.clientForHost(hostId) !== result.client) throw new Error("Host changed during startup restore");
        } catch (error) {
          result = { error };
        }
      }
      if ("snapshot" in result) {
        const { snapshot } = result;
        snapshots.push({ hostId, snapshot, queueVersion: result.queueVersion, client: result.client });
      } else {
        firstError ??= result.error;
        for (const pane of savedPanes.filter((pane) => normalizeHostId(pane.hostId) === hostId)) {
          useWorkbenchStore.getState().panePhase(pane.leafId, "failed", errorMessage(result.error, t("terminal.session.restoreFailed")));
        }
      }
    }
    if (snapshots.length === 0) throw firstError ?? new Error(t("terminal.session.restoreFailed"));
    // start()가 먼저 보낸 게이트웨이·자원 정책 적용을 기다린 뒤에 복원을 이어 간다 —
    // 복원된 Z.ai pane의 재실행이 게이트웨이를 거치고, 자동 재개가 사용자의 가드
    // 정책 아래에서 뜨게(적용 실패는 이미 삼켰다). 스냅샷 조회는 정책 적용 뒤에 줄
    // 세우지 않는다: 복원 기준 시점은 그대로다.
    if (this.gatewayPolicyReady) await this.gatewayPolicyReady;
    const appliedPolicy = this.resourcePolicyReady ? await this.resourcePolicyReady : null;
    if (this.restoreCancelled) return;
    for (let index = snapshots.length - 1; index >= 0; index -= 1) {
      const entry = snapshots[index];
      let current = false;
      try { current = this.clientForHost(entry.hostId) === entry.client; } catch { /* host was removed */ }
      if (current) continue;
      snapshots.splice(index, 1);
      const queueClient = this.hostQueueClients.get(entry.hostId);
      if (!queueClient || queueClient === entry.client) {
        this.hostQueues.delete(entry.hostId);
        this.hostQueueClients.delete(entry.hostId);
      }
      for (const pane of savedPanes.filter((pane) => normalizeHostId(pane.hostId) === entry.hostId)) {
        if (useWorkbenchStore.getState().panes[pane.leafId]?.viewId === pane.viewId) {
          useWorkbenchStore.getState().panePhase(pane.leafId, "failed", t("terminal.session.restoreFailed"));
        }
      }
    }
    if (snapshots.length === 0) throw new Error("Hosts changed during startup restore");
    const localSnapshot = snapshots.find(({ hostId }) => hostId === "local")?.snapshot;
    for (const entry of snapshots) {
      try { if (this.clientForHost(entry.hostId) !== entry.client) continue; }
      catch { continue; }
      const receivedAt = useWorkbenchStore.getState().remoteHostSampleReceivedAt[entry.hostId];
      if (entry.hostId !== "local" && receivedAt !== undefined && Date.now() - receivedAt >= REMOTE_SAMPLE_TTL_MS) this.clearRemoteSample(entry.hostId);
      const remoteSample = useWorkbenchStore.getState().remoteHostSamples[entry.hostId];
      if (entry.hostId !== "local" && remoteSample && Number.isFinite(remoteSample.monotonic_ms) &&
          Number.isFinite(entry.snapshot.host.monotonic_ms) && remoteSample.monotonic_ms < entry.snapshot.host.monotonic_ms) {
        const timer = this.remoteSampleTimers.get(entry.hostId);
        if (timer !== undefined) clearTimeout(timer);
        this.remoteSampleTimers.delete(entry.hostId);
        useWorkbenchStore.getState().setRemoteHostSample(entry.hostId, null);
      }
    }
    const sampledHost = useWorkbenchStore.getState().host;
    const localSample = this.startupLocalSampleReceived && localSnapshot && sampledHost &&
      Number.isFinite(sampledHost.monotonic_ms) && Number.isFinite(localSnapshot.host.monotonic_ms) &&
      sampledHost.monotonic_ms >= localSnapshot.host.monotonic_ms
      ? { host: sampledHost, receivedAt: useWorkbenchStore.getState().localHostSampleReceivedAt }
      : null;
    for (const entry of snapshots) {
      // A queue event may arrive while another host or policy setup is pending.
      try { if (this.clientForHost(entry.hostId) !== entry.client) continue; }
      catch { continue; }
      if ((this.hostQueueVersions.get(entry.hostId) ?? 0) === entry.queueVersion) {
        this.hostQueues.set(entry.hostId, queueForHost(entry.hostId, entry.snapshot.queue));
        this.hostQueueClients.set(entry.hostId, entry.client);
      }
    }
    const snapshot: Snapshot = {
      ...snapshots[0].snapshot,
      host: localSample?.host ?? localSnapshot?.host ?? snapshots[0].snapshot.host,
      workloads: snapshots.flatMap(({ hostId, snapshot }) => {
        const current = new Map(snapshot.workloads.map((workload) => [workload.workload_id,
          { ...workload, ...(hostId === "local" ? {} : { hostId }), ...(this.startupExpiredUsage.has(hostId) ? { usage: null } : {}) }]));
        for (const [id, workload] of this.startupWorkloadChanges.get(hostId) ?? []) current.set(id, workload);
        return [...current.values()];
      }),
      queue: [...this.hostQueues.values()].flat(),
      // Revisions belong to individual daemons. Only the local daemon drives
      // the local resource-snapshot refresh guard.
      revision: localSnapshot?.revision ?? 0,
    };
    const snapshotHosts = new Set(snapshots.map((entry) => entry.hostId));
    const replacementEvents: WorkloadSummary[] = [];
    for (const [hostId, changes] of this.startupWorkloadChanges) {
      if (snapshotHosts.has(hostId)) continue;
      try {
        if (this.clientForHost(hostId) === this.startupWorkloadClients.get(hostId)) replacementEvents.push(...changes.values());
      } catch { /* host was removed */ }
    }
    for (const workload of snapshot.workloads) {
      const hostId = workloadHostId(workload);
      this.workloadHosts.set(workload.workload_id, hostId);
      if (workload.session_id) this.rememberObservedSessionHost(workload.session_id, hostId);
    }
    this.startupWorkloadChanges.clear();
    this.startupWorkloadClients.clear();
    if (localSnapshot) {
      useWorkbenchStore.getState().applySnapshot(snapshot);
    } else {
      // Remote samples cannot stand in for this computer's resource state.
      for (const workload of snapshot.workloads) useWorkbenchStore.getState().upsertWorkload(workload);
      useWorkbenchStore.getState().setQueue(snapshot.queue);
    }
    // Events from a replacement connection remain useful, but without its
    // snapshot they must not drive automatic terminal restoration.
    for (const workload of replacementEvents) useWorkbenchStore.getState().upsertWorkload(workload);
    if (localSample?.host && localSample.receivedAt !== null && useWorkbenchStore.getState().host === localSample.host) {
      useWorkbenchStore.setState({ localHostSampleReceivedAt: localSample.receivedAt });
    }
    for (const entry of snapshots) {
      try { if (this.clientForHost(entry.hostId) !== entry.client) continue; }
      catch { continue; }
      const samples = this.startupUsageSamples.get(entry.hostId);
      const snapshotTime = entry.snapshot.host.monotonic_ms;
      if (samples?.size && Number.isFinite(snapshotTime)) {
        const newer = [...samples.values()].filter((sample) => sample.sampleTime >= snapshotTime).map((sample) => sample.brief);
        if (newer.length) useWorkbenchStore.getState().applyUsage(newer, entry.hostId);
      }
    }
    this.startupUsageSamples.clear();
    this.startupExpiredUsage.clear();
    this.startupLocalSampleReceived = false;
    // 스냅샷은 정책을 다시 적용하기 전에 받았다 — 방금 적용된 값으로 덧댄다.
    if (appliedPolicy?.guard) useWorkbenchStore.getState().setGuardPolicy(appliedPolicy.guard);
    if (appliedPolicy?.relief) useWorkbenchStore.getState().setReliefPolicy(appliedPolicy.relief);
    // 이미 정지돼 있던 작업은 알림 기준으로만 삼는다(재시작마다 같은 알림을 다시 띄우지 않는다).
    this.rememberGuardStates(snapshot.workloads);
    this.refreshPaneAgents();
    if (localSnapshot) {
      const host = localSample?.host ?? localSnapshot.host;
      // 복원 중 받은 실시간 표본은 resource.snapshot 처리 때 이미 그래프에 기록했다.
      if (!localSample) resourceHistory.push(host, useWorkbenchStore.getState().journalDiskMount);
      this.deps.registry.setMemoryPressure?.(host.pressure);
    }
    // 과거 알림 조회가 지연돼도 세션 연결과 첫 화면 준비를 계속한다.
    void this.restoreInterventionHistory();
    if (this.restoreCancelled) return;
    const active = snapshot.workloads.filter(w => ["STARTING", "RUNNING", "STOPPING", "DRAINING"].includes(w.state));
    const availableHosts = new Set(snapshots.map(({ hostId }) => hostId));
    const byWorkload = new Map(active.map(w => [JSON.stringify([workloadHostId(w), w.workload_id]), w]));
    const attach: Array<{ leafId: string; sessionId: string; workloadId: string }> = [];
    const autoResume: RestoredResume[] = [];
    const priority = savedPanes.length > 32 ? this.activeTabLeafIds() : null;
    for (const pane of savedPanes) {
      if (this.restoreCancelled) return;
      if (this.pipelines.has(pane.viewId)) continue;
      // An unavailable host is not evidence that its sessions have exited.
      // Keep its saved pane available for retry when the host returns.
      if (!availableHosts.has(normalizeHostId(pane.hostId))) {
        if (useWorkbenchStore.getState().panes[pane.leafId]?.phase !== "failed") {
          useWorkbenchStore.getState().panePhase(pane.leafId, "failed", t("terminal.session.restoreFailed"));
        }
        continue;
      }
      if ((!pane.sessionId || !pane.workloadId) && !pane.resume) continue;
      // 새로고침 전에 이 자리에서 보낸 "이어서 열기"(응답 전에 저장돼 세션이 없다): 떴으면 그 실행을 이 자리에 붙이고,
      // 뜨는 중이면 같은 대화를 또 띄우지 않는다 — 버튼으로 남긴다.
      const sent = resumeSentBeforeReload(pane, useWorkbenchStore.getState());
      if (sent === "starting") continue;
      if (sent) {
        useWorkbenchStore.getState().paneSessionAssigned(pane.leafId, sent.sessionId, sent.workloadId);
        attach.push({ leafId: pane.leafId, ...sent });
        continue;
      }
      const workload = pane.workloadId ? byWorkload.get(JSON.stringify([normalizeHostId(pane.hostId), pane.workloadId])) : null;
      if (!workload || (workload.session_id && workload.session_id !== pane.sessionId)) {
        // A hidden ordinary journal can discover its resume record on exit
        // after lazy attach. Do not issue one blocking lookup per historical tab.
        if (priority && !priority.has(pane.leafId) && !pane.resume && pane.sessionId && pane.workloadId) {
          attach.push({ leafId: pane.leafId, sessionId: pane.sessionId, workloadId: pane.workloadId });
          continue;
        }
        const resume = await this.findResumableSession(pane.workloadId, pane.sessionId, pane.resume, pane.hostId);
        if (this.restoreCancelled) return;
        if (useWorkbenchStore.getState().panes[pane.leafId]?.viewId !== pane.viewId) continue;
        this.disposeView(pane.viewId);
        if (resume) {
          // 앱 복원은 대화와 자리를 보존한다. 연결·재실행할 때 같은 ID로 연다.
          const viewId = this.uuid();
          useWorkbenchStore.setState(s => {
            const current = s.panes[pane.leafId];
            if (!current) return s;
            return {
              panes: {
                ...s.panes,
                [pane.leafId]: {
                  ...current,
                  viewId,
                  phase: "exited" as PanePhase,
                  exit: null,
                  agent: null,
                  resume,
                },
              },
            };
          });
          useWorkbenchStore.getState().patchLeaf(pane.leafId, { view_id: viewId });
          autoResume.push({ leafId: pane.leafId, viewId, resume });
          continue;
        }
        // 일반 터미널도 보관된 출력 저널을 다시 붙여 읽을 수 있다.
        if (pane.sessionId && pane.workloadId) attach.push({
          leafId: pane.leafId, sessionId: pane.sessionId, workloadId: pane.workloadId,
        });
        continue;
      }
      if (pane.sessionId && pane.workloadId) {
        attach.push({ leafId: pane.leafId, sessionId: pane.sessionId, workloadId: pane.workloadId });
      }
    }
    // 이어서 열 대화는 pane마다 버튼을 누르게 하지 않고 한 번에 모두 띄운다. 기다리지
    // 않는다 — 나머지 복원(고아 탭·출력 재생)이 이 실행들 뒤에 줄 서지 않는다.
    if (autoResume.length > 0) this.resumeRestoredAgents(autoResume, true);
    const state = useWorkbenchStore.getState();
    const known = new Set(Object.values(state.panes).map(p => JSON.stringify([normalizeHostId(p.hostId), p.sessionId])));
    const sessionKey = (w: WorkloadSummary) => JSON.stringify([workloadHostId(w), w.session_id]);
    // 아직 뜨지 않은 자리 없는 셸(새로고침 직전에 보낸 새 터미널)에는 "시작 중" 자리를 먼저 준다 — 준비 전 세션은 데몬이
    // 연결을 거절하므로 떴다는 통지에 붙인다. 자리가 있어야 빈 화면으로 보고 첫 터미널을 하나 더 열지 않는다.
    for (const w of LateShells.notStarted(snapshot.workloads)) {
      if (w.session_id && known.has(sessionKey(w))) continue;
      known.add(sessionKey(w));
      this.lateShells.wait(w, () => this.openStartingTab(w));
    }
    // 복원하는 사이 이미 떴다는 통지가 왔을 수 있다.
    this.settleLateShells(useWorkbenchStore.getState().workloads);
    // 저장된 배치에 없는 살아 있는 세션(04-ui §4): 세션마다 탭 하나가 아니라
    // 작업 cwd별로 한 탭에 모은다(04-ui §2-5). 복원 시점에는 git 최상위를
    // 아직 조회하지 않았으므로 cwd가 유일한 프로젝트 근거다.
    // Only sessions a host already had in its snapshot are missing from the
    // layout. One that started during startup (a terminal opened meanwhile,
    // whose pane may not know its session yet) arrived as an event: not adopted.
    const preexisting = new Set(snapshots.flatMap(({ hostId, snapshot }) =>
      snapshot.workloads.map((w) => JSON.stringify([hostId, w.workload_id]))));
    const candidates = active.filter((w) => w.session_id && !known.has(sessionKey(w)) &&
      preexisting.has(JSON.stringify([workloadHostId(w), w.workload_id])));
    const available = this.projects && candidates.length ? await this.projects.unclaimed(candidates.map(sessionKey)) : null;
    if (this.restoreCancelled) return;
    const orphans = available ? candidates.filter(w => available.has(sessionKey(w))) : candidates;
    for (const group of groupOrphansByCwd(orphans)) {
      if (this.restoreCancelled) return;
      const leaves: SplitNode[] = [];
      const panes: Record<string, PaneMeta> = {};
      for (const workload of group.workloads) {
        const sessionId = workload.session_id!;
        const leafId = this.uuid(), viewId = this.uuid();
        const hostId = workloadHostId(workload);
        leaves.push(makeLeaf(leafId, viewId, sessionId, hostId));
        panes[leafId] = this.makePaneMeta(leafId, viewId, sessionId, workload.workload_id, workload.title, workload.cwd, hostId);
        known.add(sessionKey(workload));
        attach.push({ leafId, sessionId, workloadId: workload.workload_id });
      }
      const tabId = this.uuid();
      const root = gridLayout(leaves, () => this.uuid());
      useWorkbenchStore.setState(s => ({
        tabs: [...s.tabs, { kind: "terminal" as const, id: tabId, title: group.title, root }],
        panes: { ...s.panes, ...panes },
        // 프로젝트 조회 중 바뀐 선택을 유지한다. 빈 탭의 입력 대상은 null이어야 한다.
        activeTabId: s.activeTabId ?? tabId,
        focusedLeafId: s.activeTabId === null ? leaves[0].id : s.focusedLeafId,
      }));
    }
    // Old daemons omit session IDs. Cached references still work, but absence
    // of IDs is not evidence that there are no existing sessions.
    if ((active.some(w => !w.session_id) || orphans.length > 0 || (available && this.projects?.failed())) && Object.keys(useWorkbenchStore.getState().panes).length === 0) {
      throw new Error(t("terminal.session.restoreUnavailable"));
    }
    for (const pane of attach) {
      if (!useWorkbenchStore.getState().panes[pane.leafId]) continue;
      this.liveSessions.add(pane.sessionId);
      this.workloadSession.set(pane.workloadId, pane.sessionId);
      useWorkbenchStore.getState().panePhase(pane.leafId, "replaying");
    }
    // 보이는 탭을 먼저 붙인다: 모든 pane의 재생이 한꺼번에 메인 스레드를 나눠 쓰면
    // 지금 보는 화면이 가장 늦게 뜬다. 나머지는 그 재생이 끝나거나(상한 있음)
    // 그 pane이 보이게 될 때 붙인다.
    const visible = this.activeTabLeafIds();
    const foreground = attach.filter(pane => visible.has(pane.leafId));
    // Large projects keep hidden PTYs in the daemon. Visibility starts their
    // replay on demand, without allocating hundreds of xterm instances.
    const lazy = attach.length > 32;
    const background = foreground.length > 0 || lazy ? attach.filter(pane => !visible.has(pane.leafId)) : [];
    for (const pane of background) this.deferredAttaches.set(pane.leafId, pane);
    if (!lazy) for (const pane of foreground) this.foregroundReplays.add(pane.leafId);
    // 복원 중 새로 만든 pane(고아 탭)도 이 시점엔 존재한다 — 배경 tint를
    // 계산해 둔다(뷰는 attach 때 생기고 registry가 저장된 값을 적용한다).
    this.applyAllPaneBackgrounds();
    for (const pane of foreground.length > 0 || lazy ? foreground : attach) {
      if (this.restoreCancelled) return;
      if (!useWorkbenchStore.getState().panes[pane.leafId]) {
        this.foregroundReplayDone(pane.leafId);
        continue;
      }
      const hostId = useWorkbenchStore.getState().panes[pane.leafId]?.hostId;
      await this.attachPane(pane.leafId, pane.sessionId, pane.workloadId, normalizeHostId(hostId) !== "local");
    }
    if (this.restoreCancelled) return;
    this.pruneReplaySnapshots();
    if (lazy || this.deferredAttaches.size === 0) return;
    if (this.foregroundReplays.size === 0) {
      void this.flushDeferredAttaches();
    } else {
      this.deferredAttachTimer = setTimeout(() => void this.flushDeferredAttaches(), DEFERRED_ATTACH_MAX_WAIT_MS);
    }
  }

  /** 활성 탭(터미널 탭)의 pane leaf id들. */
  private activeTabLeafIds(): Set<string> {
    const state = useWorkbenchStore.getState();
    const tab = state.tabs.find(candidate => candidate.id === state.activeTabId);
    return new Set(tab?.kind === "terminal" ? listLeaves(tab.root).map(leaf => leaf.id) : []);
  }

  /** 활성 탭 pane 하나의 재생이 끝났다(live·exited·실패). 모두 끝나면 미룬 연결을 시작한다. */
  private foregroundReplayDone(leafId: string): void {
    if (!this.foregroundReplays.delete(leafId)) return;
    if (this.foregroundReplays.size === 0 && this.deferredAttaches.size > 0) void this.flushDeferredAttaches();
  }

  /** 미룬 pane 연결을 차례로 붙인다(중복 호출은 진행 중인 것을 기다린다). */
  private flushDeferredAttaches(): Promise<void> {
    if (this.deferredAttachTimer) clearTimeout(this.deferredAttachTimer);
    this.deferredAttachTimer = null;
    this.foregroundReplays.clear();
    if (this.deferredAttachRun) return this.deferredAttachRun;
    this.deferredAttachRun = (async () => {
      while (this.deferredAttaches.size > 0 && !this.disposed) {
        const [leafId, item] = this.deferredAttaches.entries().next().value!;
        this.deferredAttaches.delete(leafId);
        try {
          await this.attachDeferred(item);
        } catch {
          // 한 pane 실패가 나머지 미룬 pane을 붙잡지 않게 한다 — attachPane이
          // 스스로 실패를 pane에 남기므로 여기서는 삼키고 다음으로 간다.
        }
      }
    })().finally(() => {
      this.deferredAttachRun = null;
    });
    return this.deferredAttachRun;
  }

  /** 미룬 pane이 보이게 됐다 — 그 pane만 바로 붙인다. */
  private attachDeferredView(viewId: string): void {
    const panes = useWorkbenchStore.getState().panes;
    for (const [leafId, item] of this.deferredAttaches) {
      if (panes[leafId]?.viewId !== viewId) continue;
      this.deferredAttaches.delete(leafId);
      void this.attachDeferred(item);
      return;
    }
  }

  /** 기다리는 사이 닫혔거나 다른 세션으로 바뀌었거나 이미 붙은 pane은 건너뛴다. */
  private async attachDeferred(item: { leafId: string; sessionId: string; workloadId: string }): Promise<void> {
    if (this.disposed) return;
    const pane = useWorkbenchStore.getState().panes[item.leafId];
    if (!pane || pane.sessionId !== item.sessionId || this.pipelines.has(pane.viewId)) return;
    await this.attachPane(item.leafId, item.sessionId, item.workloadId, normalizeHostId(pane.hostId) !== "local");
  }

  /**
   * 재생이 막힌 pane을 다시 붙인다 — 스냅샷 없이 전체 재생으로 물러난다. 막힘의
   * 원인(저널 앞부분 잘림·전송 결함·브리지 경로 손실 어느 쪽이든)과 무관하게
   * 유일한 회복은 새 epoch으로 다시 붙는 것이다. 두 번 넘게 반복되면 그대로
   * 실패 오버레이(재시도 있음)로 끝낸다 — 무한 재접속을 돌리지 않는다.
   */
  private async recoverStalledReplay(viewId: string, leafId: string, sessionId: string): Promise<void> {
    if (this.disposed) return;
    const pipeline = this.pipelines.get(viewId);
    const entry = this.deps.registry.get(viewId);
    const ref = this.sessionIndex.get(sessionId);
    // 스토어에서 사라진 pane은 보여 줄 곳이 없다 — 조용히 넘어간다.
    if (!useWorkbenchStore.getState().panes[leafId]) return;
    if (!pipeline || !entry || !ref || ref.viewId !== viewId) {
      // pane은 살아 있는데 다시 붙을 pipeline·경로를 잃었다 — 되돌릴 수 없는
      // 막힘이므로 실패 오버레이로 끝낸다. 조용히 돌아가면 "기록 재생 중…"
      // 오버레이에 영원히 남는다.
      // 실패로 굳히지 않고 간격을 두고 새 view로 다시 붙는다(세션이 없으면 그때 실패로 끝난다).
      if (!this.scheduleAttachRetry(leafId, t("terminal.session.replayStalled"))) {
        useWorkbenchStore.getState().panePhase(leafId, "failed", t("terminal.session.replayStalled"));
      }
      this.foregroundReplayDone(leafId);
      return;
    }
    // 이미 재접속이 진행 중이다 — 같은 막힘으로 strikes를 중복으로 올리지 않는다.
    if (pipeline.isAttachPending) return;
    const strikes = (this.replayStallStrikes.get(leafId) ?? 0) + 1;
    this.replayStallStrikes.set(leafId, strikes);
    if (strikes > 2) {
      // 회복 불능으로 끝낼 때는 붙어 있는 pipeline과 데몬 쪽 view도 치운다
      // (retryPane과 같은 정리) — 남겨 두면 pipeline은 종료까지 이 세션의
      // 흐름 크레딧을 붙잡은 반쪽짜리 연결로 남는다.
      pipeline.dispose();
      this.pipelines.delete(ref.viewId);
      if (this.sessionIndex.get(sessionId) === ref) this.sessionIndex.delete(sessionId);
      this.releaseSessionRoute(sessionId, ref.viewId);
      // 나중에 수동 재시도가 깨끗한 상태에서 시작한다.
      this.replayStallStrikes.delete(leafId);
      this.clearReattachBackoff(leafId);
      // 실패로 굳히지 않고 간격을 두고 새 view로 다시 붙는다(세션이 없으면 그때 실패로 끝난다).
      if (!this.scheduleAttachRetry(leafId, t("terminal.session.replayStalled"))) {
        useWorkbenchStore.getState().panePhase(leafId, "failed", t("terminal.session.replayStalled"));
      }
      this.foregroundReplayDone(leafId);
      return;
    }
    useWorkbenchStore.getState().panePhase(leafId, "replaying");
    try {
      await pipeline.attach(true, null, {
        ...(useWorkbenchStore.getState().panes[leafId]?.readOnly ? { access: "reader" as const } : {}),
        maxReplayBytes: this.replayBudget(sessionId, useWorkbenchStore.getState().panes[leafId]?.workloadId ?? null),
      });
      if (!this.disposed) entry.refit();
    } catch (error) {
      // 다시 붙는 사이 수동 재시도가 새 view를 붙였으면 이 실패로 덮지 않는다(attachPane과 같다).
      if (!this.disposed && useWorkbenchStore.getState().panes[leafId] && this.pipelines.get(viewId) === pipeline) {
        this.paneAttachFailed(leafId, error);
        this.foregroundReplayDone(leafId);
      }
    }
  }

  /**
   * 재생 기한 초과를 실패 오버레이(재시도 있음)로 끝낸다. recoverStalledReplay의
   * 포기 경로와 같은 정리(붙어 있는 pipeline·세션 색인·출력 채널)를 하되 자동
   * 재접속은 예약하지 않는다 — 다시 붙어도 같은 재생이 되풀이되면 사람이 직접
   * 고르는 편이 낫다. 예약된 재접속·막힘 상태도 거둬 뒤늦은 재접속이 실패
   * 오버레이를 덮지 않게 한다.
   */
  private failReplayDeadline(viewId: string, leafId: string, sessionId: string): void {
    if (this.disposed) return;
    const pane = useWorkbenchStore.getState().panes[leafId];
    // 스토어에서 사라졌거나 이미 끝난 pane은 건드리지 않는다 — 수동 재시도가 붙인
    // 새 view를 옛 pipeline의 기한 알림이 실패로 덮지 않게.
    if (!pane || pane.viewId !== viewId) return;
    if (pane.phase !== "replaying" && pane.phase !== "starting") return;
    const pipeline = this.pipelines.get(viewId);
    if (pipeline) {
      pipeline.dispose();
      if (this.pipelines.get(viewId) === pipeline) this.pipelines.delete(viewId);
    }
    const ref = this.sessionIndex.get(sessionId);
    if (ref && ref.viewId === viewId && this.sessionIndex.get(sessionId) === ref) {
      this.sessionIndex.delete(sessionId);
    }
    this.releaseSessionRoute(sessionId, viewId);
    // 데몬 쪽 view도 뗀다 — 이 pane은 자동 재접속 없이 실패로 남으므로, 떼지
    // 않으면 수동 재시도 전까지 세션의 view 상한(2)을 하나 먹은 채 남는다.
    void this.detachView(sessionId, viewId);
    this.clearAttachRetry(leafId);
    this.replayStallStrikes.delete(leafId);
    this.clearReattachBackoff(leafId);
    this.cancelHealthyTimer(leafId);
    if (pane.heldInput) useWorkbenchStore.getState().paneHeldInput(leafId, false);
    useWorkbenchStore.getState().panePhase(leafId, "failed", t(pane.heldInput
      ? "terminal.session.replayDeadlineWithInput" : "terminal.session.replayDeadline"));
    this.foregroundReplayDone(leafId);
  }

  /** 복구는 최근 목록이나 cwd가 아니라 저장된 실행의 식별자로 조회한다. */
  private async findResumableSession(
    workloadId: string | null,
    sessionId: string | null,
    saved?: AgentResumeInfo | null,
    hostId?: string,
  ): Promise<AgentResumeInfo | null> {
    const sourceHost = hostId ?? (workloadId ? this.workloadHosts.get(workloadId) : undefined) ?? (sessionId ? this.sessionHosts.get(sessionId) : undefined);
    const fallback = decodeResumeInfo(saved);
    if (fallback && this.activeAgentSession(fallback, workloadId, sourceHost)) return null;
    if (!workloadId && !sessionId) return fallback;
    let records: AgentSessionRecord[];
    try {
      records = await this.clientForHost(hostId ?? (workloadId ? this.workloadHosts.get(workloadId) : undefined) ?? (sessionId ? this.sessionHosts.get(sessionId) : undefined)).agentSessionList({
        workload_id: workloadId,
        pty_session_id: sessionId,
        limit: 1,
      });
    } catch {
      return fallback; // 데몬 기록이 없어도 관찰해 저장한 정확한 ID를 사용한다.
    }
    // 구 데몬이 새 필터를 무시하더라도 다른 대화를 복구하지 않는다.
    const record = records.find(r =>
      (workloadId != null && r.workload_id === workloadId) ||
      (sessionId != null && r.pty_session_id === sessionId));
    return record ? (!record.active ? resumeInfoFrom(record) : null) : fallback;
  }

  /**
   * 끝난 작업을 어떻게 되살릴지 정한다. 이 작업·PTY의 에이전트 기록(없으면 pane에
   * 저장된 마킹)이 있으면 그 대화다: 데몬이 active로 알리거나(계약상 복구 대신 그
   * pane으로 이동) UI가 같은 대화를 실행 중인 작업을 알면 그리로 가고, 아니면 이어서
   * 연다. 기록이 없으면 일반 터미널이다.
   */
  private async findRecoveryTarget(
    workloadId: string,
    sessionId: string | null,
    saved?: AgentResumeInfo | null,
  ): Promise<RecoveryTarget> {
    let record: AgentSessionRecord | undefined;
    try {
      const records = await this.clientForWorkload(workloadId).agentSessionList({
        workload_id: workloadId,
        pty_session_id: sessionId,
        limit: 1,
      });
      // 구 데몬이 새 필터를 무시하더라도 다른 대화를 복구하지 않는다.
      record = records.find(r => r.workload_id === workloadId || (sessionId != null && r.pty_session_id === sessionId));
    } catch {
      record = undefined; // 데몬 기록이 없어도 관찰해 저장한 정확한 ID를 사용한다.
    }
    const info = record ? resumeInfoFrom(record) : decodeResumeInfo(saved);
    const sourceHost = this.workloadHosts.get(workloadId) ?? Object.values(useWorkbenchStore.getState().panes)
      .find((pane) => pane.workloadId === workloadId)?.hostId;
    const live = info ? this.activeAgentSession(info, workloadId, sourceHost) : null;
    if (live || record?.active) return { kind: "running", live };
    return info ? { kind: "resume", info } : { kind: "shell" };
  }

  /** 다른 pane/워크로드가 이미 같은 대화를 실행 중이면 중복 실행하지 않는다 — 그 실행을 돌려준다. */
  private activeAgentSession(info: AgentResumeInfo, ignoredWorkloadId: string | null = null, hostId?: string): LiveConversation | null {
    const state = useWorkbenchStore.getState();
    const host = normalizeHostId(hostId);
    const workload = state.workloads.find(w => w.workload_id !== ignoredWorkloadId && !isFinishedWorkload(w.state) &&
      normalizeHostId((w as { hostId?: string }).hostId ?? this.workloadHosts.get(w.workload_id)) === host &&
      holdsConversation(w, info.agent, info.agentSessionId));
    if (workload) return { workloadId: workload.workload_id, sessionId: workload.session_id ?? null, leafId: null };
    const pane = Object.values(state.panes).find(p => normalizeHostId(p.hostId) === host && (p.phase === "starting" ||
      (p.phase !== "exited" && p.phase !== "failed" && p.sessionId && this.liveSessions.has(p.sessionId))) &&
      p.resume?.agent === info.agent && p.resume.agentSessionId === info.agentSessionId);
    return pane ? { workloadId: pane.workloadId, sessionId: pane.sessionId, leafId: pane.leafId } : null;
  }

  /** 실행 중인 대화로 간다. 어느 창에도 붙어 있지 않으면(창만 닫기) 새 창으로 연결한다. */
  private focusLiveConversation(live: LiveConversation): void {
    const pane = Object.values(useWorkbenchStore.getState().panes).find(p =>
      (live.leafId !== null && p.leafId === live.leafId) || (live.sessionId !== null && p.sessionId === live.sessionId));
    if (pane) {
      this.focusLeaf(pane.leafId);
      return;
    }
    if (live.sessionId) this.attachSessionToNewPane(live.sessionId, live.workloadId);
  }

  /**
   * 조회 중 닫히거나 새 실행으로 바뀐 pane에는 이전 세션 정보를 쓰지 않는다.
   * `closeWhenNoResume`은 종료 시점에 한 번 정한 판단이다(04-ui §5-1) — 여기서
   * 다시 계산하지 않는다. 조회 사이에 들어온 작업 요약이 판단을 뒤집지
   * 않게 하려는 것이다.
   */
  private async updateExitedPaneResume(leafId: string, closeWhenNoResume = false): Promise<void> {
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (!pane || pane.phase !== "exited") return;
    const resume = await this.findResumableSession(pane.workloadId, pane.sessionId, pane.resume, pane.hostId);
    if (this.disposed) return;
    const current = useWorkbenchStore.getState().panes[leafId];
    if (current?.viewId !== pane.viewId || current.sessionId !== pane.sessionId ||
      current.workloadId !== pane.workloadId || current.phase !== "exited") return;
    useWorkbenchStore.getState().paneResume(leafId, resume);
    // 에이전트로 보였지만 이어서 열 기록이 없는 창(기록 없음·같은 대화가
    // 다른 창에서 실행 중)은 일반 터미널과 같이 그 자리에서 닫는다.
    if (!resume && closeWhenNoResume) void this.autoCloseExitedPane(leafId);
  }

  /** attach 응답으로만 종료를 확인한 pane에 session.exited의 필수 후처리를 보완한다. */
  private reconcileMissedExit(leafId: string, viewId: string, sessionId: string): void {
    // 이벤트가 함께 도착한 경우 session.exited가 먼저 종료 정보·재개 기록을 처리한다.
    queueMicrotask(() => {
      const pane = useWorkbenchStore.getState().panes[leafId];
      if (this.disposed || !pane || pane.viewId !== viewId || pane.sessionId !== sessionId ||
        pane.phase !== "exited" || pane.exit) return;
      clearTerminalActivity(activitySessionKey(pane.hostId, sessionId));
      useSummaryStore.getState().forget(pane.hostId, sessionId);
      setInputIssue(sessionId, null);
      this.clearAttachRetry(leafId);
      this.patternCooldown.clear(sessionId);
      this.patternTails.delete(sessionId);
      this.dropMcodeTrust(sessionId);
      useWorkbenchStore.getState().paneInterventionBadge(leafId, false);
      useWorkbenchStore.getState().paneAgent(leafId, null);
      void this.updateExitedPaneResume(leafId);
    });
  }

  /**
   * 관리 실행(AI 작업·빠른 실행처럼 한 번 돌고 끝나는 작업)의 창인가.
   * 그 창의 출력은 사용자가 보려고 실행한 결과라 정상 종료에서도
   * 자동으로 지우지 않는다 — 자동 닫기는 사용자가 직접 쓰는 셸만의 규칙이다.
   */
  private isManagedPane(pane: PaneMeta | null): boolean {
    if (!pane?.workloadId) return false;
    const workload = useWorkbenchStore.getState().workloads
      .find((candidate) => candidate.workload_id === pane.workloadId);
    return workload?.mode === "managed";
  }

  /**
   * 정상 종료로 끝난 창을 그 자리에서 지운다(04-ui §5-1). 프로세스는
   * 이미 스스로 끝났으므로 취소는 보내지 않는다(창만 닫기) — 데몬이
   * 마무리하는 중에 끼어들면 잘 끝난 작업이 최근 종료 목록에 취소로
   * 남을 수 있다. 그 탭의 마지막 창이었으면 빈 탭을 남기지 않고 탭까지
   * 닫는다(마지막 탭이면 빈 프로젝트 화면 — 새 셸을 대신 띄우지 않는다).
   */
  private autoCloseExitedPane(leafId: string): Promise<void> {
    return this.confirmClosePanes([leafId], false);
  }

  /** 이 pane이 들어 있는 터미널 탭(그룹). */
  private terminalTabOf(leafId: string): string | null {
    return useWorkbenchStore.getState().tabs
      .find((tab) => tab.kind === "terminal" && findLeaf(tab.root, leafId) !== null)?.id ?? null;
  }

  stop(): void {
    this.eventSub?.dispose();
    this.eventSub = null;
    this.hostEventSub?.();
    this.hostEventSub = null;
    this.hostListSub?.();
    this.hostListSub = null;
    this.focusSub?.();
    this.focusSub = null;
    if (this.transportTimer) clearInterval(this.transportTimer);
    this.transportTimer = null;
    this.remoteHealth.clear();
    for (const hostId of this.remoteSampleTimers.keys()) this.clearRemoteSample(hostId);
    if (this.snapshotTimer) clearInterval(this.snapshotTimer);
    this.snapshotTimer = null;
    if (this.snapshotRetainTimer) clearInterval(this.snapshotRetainTimer);
    this.snapshotRetainTimer = null;
    if (this.snapshotRefetchTimer) clearTimeout(this.snapshotRefetchTimer);
    this.snapshotRefetchTimer = null;
    this.visibilitySub?.();
    this.visibilitySub = null;
    this.resourcePrefsSub?.();
    this.resourcePrefsSub = null;
    for (const leafId of Array.from(this.healthyTimers.keys())) this.cancelHealthyTimer(leafId);
    for (const leafId of Array.from(this.reattachBackoff.keys())) this.clearReattachBackoff(leafId);
    for (const leafId of this.attachRetries.keys()) this.clearAttachRetry(leafId);
  }

  /**
   * focus 보고(08-pressure-relief §1): "지금 보고 있는 세션"과 "지금 화면에 보이는
   * 세션들"이 바뀔 때만 한 번 보낸다. 보이는 세션은 터미널 화면의 활성 탭에 든
   * 살아 있는 pane 전부(포커스 세션 포함)다 — 데몬은 이들도 포커스처럼 자동 양보·
   * 정지에서 뺀다(2×2로 지켜보는 에이전트가 포커스 하나만 남고 얼지 않게). 창이
   * 숨었거나 터미널 화면이 아니면(설정·배치 편집) 아무것도 보고 있지 않다고 알린다.
   * focus한 pane이 없거나 아직 세션이 붙지 않았으면 포커스는 null이다(스토어 구독이
   * 세션 배정·탭 전환·배치 변화를, 문서 관찰이 창 표시 변화를 잡는다).
   *
   * 방금 끝난 세션을 보고하는 경합은 정상 경로이고 데몬은 그때
   * INVALID_ARGUMENT로 거절한다 — 실패는 로그로만 남기고 UI로 올리지 않는다.
   */
  private reportFocus(): void {
    if (this.disposed) return;
    const { sessionId, visible } = this.focusReport();
    const state = useWorkbenchStore.getState();
    const focusedHost = state.focusedLeafId ? normalizeHostId(state.panes[state.focusedLeafId]?.hostId) : "local";
    const hostIds = this.deps.hosts?.hostIds() ?? ["local"];
    // 호스트 등록 전인 세션이 있을 때만 보고 한 번에 한해 창 목록을 색인한다.
    // 같은 세션 ID가 여러 호스트에 있으면 기존 find처럼 첫 창을 따른다.
    let paneHosts: Map<string, string> | undefined;
    const visibleHost = (id: string) => {
      const known = this.sessionHosts.get(id);
      if (known !== undefined) return normalizeHostId(known);
      if (!paneHosts) {
        paneHosts = new Map();
        for (const { sessionId, hostId } of Object.values(state.panes)) {
          if (sessionId && !paneHosts.has(sessionId)) paneHosts.set(sessionId, normalizeHostId(hostId));
        }
      }
      return normalizeHostId(paneHosts.get(id));
    };
    for (const hostId of hostIds) {
      const hostVisible = visible.filter(id => visibleHost(id) === hostId);
      const hostSession = focusedHost === hostId ? sessionId : null;
      const key = `${hostSession ?? ""}|${hostVisible.join(",")}`;
      if (key === this.reportedFocusKeys.get(hostId)) continue;
      this.reportedFocusKeys.set(hostId, key);
      void Promise.resolve()
        .then(() => this.clientForHost(hostId).sessionFocus({ session_id: hostSession, visible_session_ids: hostVisible }))
        .catch((error: unknown) => {
          console.debug("session.focus failed", error);
        });
    }
  }

  /** 지금 보고할 포커스 세션과 보이는 세션들(정렬 — 같은 화면이면 같은 열쇠). */
  private focusReport(): { sessionId: string | null; visible: string[] } {
    const store = useWorkbenchStore.getState();
    if (documentHidden() || store.page !== "terminal") return { sessionId: null, visible: [] };
    const focused = store.focusedLeafId ? store.panes[store.focusedLeafId] : null;
    // 종료 화면은 선택할 수 있지만 종료된 세션을 보내면 데몬이 표시 목록까지 거절한다.
    const sessionId = focused?.phase === "exited" ? null : focused?.sessionId ?? null;
    const visible = new Set<string>();
    if (sessionId) visible.add(sessionId);
    const tab = store.tabs.find((candidate) => candidate.id === store.activeTabId);
    if (tab?.kind === "terminal") {
      for (const leaf of listLeaves(tab.root)) {
        const pane = store.panes[leaf.id];
        const id = pane?.sessionId;
        if (id && pane.phase === "live") visible.add(id);
      }
    }
    return { sessionId, visible: [...visible].sort() };
  }

  /**
   * React StrictMode runs effect setup → cleanup → setup once in development.
   * Deferring full disposal by one task lets the second setup cancel it, while
   * a real HMR/unmount still releases every stale pipeline and xterm instance.
   */
  scheduleDispose(): void {
    this.stop();
    if (this.deferredDisposeTimer || this.disposed) return;
    this.deferredDisposeTimer = setTimeout(() => {
      this.deferredDisposeTimer = null;
      this.dispose();
    }, 0);
  }

  /** 동적 제목을 모아 둔다 — 같은 파싱 구간의 제목은 마지막 것 하나만 store에 넣는다. */
  private queueTerminalTitle(leafId: string, title: string): void {
    this.pendingTitles.set(leafId, title);
    if (this.titleFlushQueued) return;
    this.titleFlushQueued = true;
    queueMicrotask(() => {
      this.titleFlushQueued = false;
      if (this.disposed) {
        this.pendingTitles.clear();
        return;
      }
      const pending = [...this.pendingTitles];
      this.pendingTitles.clear();
      const store = useWorkbenchStore.getState();
      // 그 사이 닫힌 pane은 store가 무시한다(pane이 없으면 그대로).
      for (const [leaf, latest] of pending) store.paneTerminalTitle(leaf, latest);
    });
  }

  /** Frontend-only teardown; daemon workloads and PTYs intentionally survive. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (useNotificationStore.getState().history?.owner === this.historyOwner) {
      useNotificationStore.setState({ history: null });
    }
    this.projects?.dispose();
    for (const listener of this.scrollListeners.values()) listener.dispose();
    this.scrollListeners.clear();
    this.startupWorkloadChanges.clear();
    this.startupWorkloadClients.clear();
    this.startupUsageSamples.clear();
    this.startupExpiredUsage.clear();
    this.startupLocalSampleReceived = false;
    this.stop();
    // 표시 관찰자 해제: 이후 disposeAll의 unmount 통보가 폐기 중인 pipeline으로
    // 흘러들지 않게 한다(teardown에서 리스너를 비운다).
    this.deps.registry.setVisibilityListener(null);
    if (this.deferredDisposeTimer) clearTimeout(this.deferredDisposeTimer);
    this.deferredDisposeTimer = null;
    this.cancelToastTimer?.();
    this.cancelToastTimer = null;
    if (this.deferredAttachTimer) clearTimeout(this.deferredAttachTimer);
    this.deferredAttachTimer = null;
    this.deferredAttaches.clear();
    this.foregroundReplays.clear();
    this.snapshotMarks.clear();
    this.snapshotBackoff.clear();
    this.guardSeen.clear();
    this.startPool.dispose();
    this.pendingAgentResumes.clear();
    this.preparingAgentResumes.clear();
    const activitySessions = this.activitySessions();
    for (const [viewId, pipeline] of this.pipelines) {
      pipeline.dispose();
      this.releaseSessionRoute(pipeline.sessionId, viewId);
      this.deps.registry.setFitHandler(viewId, null);
    }
    this.pipelines.clear();
    this.viewHosts.clear();
    for (const [activityKey] of activitySessions) clearTerminalActivity(activityKey);
    this.sessionIndex.clear();
    this.hostPlatforms.clear();
    this.ownerEvents.clear();
    this.takingControl.clear();
    this.workloadSession.clear();
    this.paneSizes.clear();
    this.liveSessions.clear();
    this.detachedPendingLaunches.clear();
    this.launchesInFlight.clear();
    this.retryShellByView.clear();
    this.pendingShellRecoveries.clear();
    this.recoveryOrigins.clear();
    this.patternTails.clear();
    this.mcodeTails.clear();
    this.mcodeSessions.clear();
    this.mcodeRestored.clear();
    this.deps.registry.disposeAll();
  }

  private async checkTransport(manualRetry = false): Promise<void> {
    const statusFn = this.deps.client.transportStatus;
    const reconnect = this.deps.client.reconnectTransport;
    if (!statusFn || !reconnect || this.disposed) return;
    if (this.transportCheckInFlight) {
      // 상태 조회 중 누른 재시도는 진행 중인 점검에서 대기 시간을 건너뛴다.
      if (manualRetry) this.transportCheckInFlight.manualRetry = true;
      return;
    }
    const check = { manualRetry };
    this.transportCheckInFlight = check;
    this.lastTransportCheckAt = Date.now();
    try {
      const status = await statusFn.call(this.deps.client);
      if (this.disposed) return;
      // 같은 관찰을 mission 화면 등과 나눈다 — 그쪽이 따로 폴링하지 않게(transportFeed).
      const channelsReady = status.controlAlive === true && status.dataAlive === true;
      publishTransportStatus({ connected: channelsReady, generation: status.generation });
      const generationChanged =
        this.transportGeneration !== null && status.generation !== this.transportGeneration;
      // 재접속이 실제로 시작되는 pane만 replaying으로 바뀐다 — 연결 흔들림에
      // 모든 터미널이 한 번에 꺼지는 깜빡임을 없앤다. 각 pane의 단계는
      // recoverAttachedPanes의 attach가 시작될 때 그 pane의 onModeChange가 바꾼다.
      const unhealthy = !channelsReady;
      if (unhealthy || generationChanged || this.transportRecoveryPending) {
        // 연결을 다시 여는 동안에도 새 입력은 같은 세션의 다음 attach까지 보관한다.
        // 복구가 미뤄지거나 중간에 실패하면 다음 점검에서 이어간다.
        if (!this.transportRecoveryPending) {
          this.transportRecoveryPending = true;
          const panes = useWorkbenchStore.getState().panes;
          for (const { leafId, viewId } of this.sessionIndex.values()) {
            const pane = panes[leafId];
            if (pane?.viewId === viewId && normalizeHostId(pane.hostId) === "local") {
              this.pipelines.get(viewId)?.holdInputUntilAttach();
              // 조회 실패가 누적돼 실패 화면까지 뜬 창도 실제 복구가 시작되면 이전 오류를 걷는다.
              if ((pane.phase === "detached" || pane.phase === "failed") &&
                  this.interruptedViews.get(leafId) === viewId) {
                useWorkbenchStore.getState().panePhase(leafId, "replaying", null, "recoveringTransport");
              }
            }
          }
        }
        if (!this.transportRecoveryDue(check.manualRetry)) return;
        if (unhealthy) {
          await reconnect.call(this.deps.client);
          if (this.disposed) return;
          const reconnected = await statusFn.call(this.deps.client);
          if (this.disposed) return;
          this.transportGeneration = reconnected.generation;
          const connected = reconnected.controlAlive === true && reconnected.dataAlive === true;
          publishTransportStatus({ connected, generation: reconnected.generation });
          if (!connected) {
            this.markAttachedPanesFailed(new Error(t("terminal.session.attachFailed")));
            return;
          }
        } else {
          this.transportGeneration = status.generation;
        }
        // 데몬이 재시작했으면 정책이 기본값으로 돌아가 있다 — 다시 붙기 전에 적용한다.
        // 복구가 뒤이어 받는 스냅샷은 적용된 뒤의 정책을 싣는다.
        await this.applyGatewayPolicy();
        await this.applyResourcePolicy();
        if (this.disposed) return;
        void this.refreshJournalMount();
        await this.recoverAttachedPanes();
        this.transportRecoveryPending = false;
        // 끊긴 사이의 개입 알림은 통지가 다시 오지 않는다 — 목록에서 찾아 방금 온 통지처럼 알린다.
        void this.missedNotices.replay(() => this.deps.client.interventionList(),
          (notice) => this.handleEventForHost({ kind: "intervention.reported", payload: notice } as DaemonEvent, "local"));
      } else {
        this.transportGeneration = status.generation;
        // 상태 조회만 실패했다. 같은 연결의 입력 큐를 버리는 재부착 없이 표시만 복원한다.
        for (const [leafId, viewId] of this.interruptedViews) {
          const store = useWorkbenchStore.getState();
          const pane = store.panes[leafId];
          const pipeline = this.pipelines.get(viewId);
          if (pane?.viewId === viewId && (pane.phase === "detached" || pane.phase === "failed") &&
              pipeline?.currentMode === "live" && !pipeline.isAttachPending) {
            store.panePhase(leafId, "live");
          }
        }
      }
      this.interruptedViews.clear();
      this.transportFailureStreak = 0;
    } catch (error) {
      if (!this.disposed) {
        publishTransportStatus({ connected: false, generation: null });
        this.markAttachedPanesFailed(error);
      }
    } finally {
      this.transportCheckInFlight = null;
    }
  }

  private pruneRemovedHostState(hostIds: ReadonlySet<string>): void {
    for (const id of this.remoteHealth.keys()) if (!hostIds.has(id)) this.remoteHealth.delete(id);
    // A pipeline holds the removed client's connection. Keep the pane and its
    // terminal, but let recovery build a reader on the newly added client.
    for (const [viewId, pipeline] of this.pipelines) {
      const hostId = this.viewHosts.get(viewId);
      if (!hostId || hostId === "local" || hostIds.has(hostId)) continue;
      const ref = this.sessionIndex.get(pipeline.sessionId);
      if (ref?.viewId !== viewId) continue;
      const pane = useWorkbenchStore.getState().panes[ref.leafId];
      if (!pane || pane.viewId !== viewId || pane.phase === "exited") continue;
      this.clearAttachRetry(ref.leafId);
      this.clearReattachBackoff(ref.leafId);
      this.cancelHealthyTimer(ref.leafId);
      this.setPaneOwner(ref.leafId, viewId, null, null, true);
      pipeline.dispose();
      this.pipelines.delete(viewId);
      this.sessionIndex.delete(pipeline.sessionId);
      this.deps.registry.setFitHandler(viewId, null);
      this.dismissKimiHandoff(viewId);
      useWorkbenchStore.getState().panePhase(ref.leafId, "failed", t("hosts.notConnected"));
      this.foregroundReplayDone(ref.leafId);
    }
    for (const id of this.guardSeen.keys()) if (id !== "local" && !hostIds.has(id)) this.guardSeen.delete(id);
    for (const id of this.hostSchedulingVersions.keys()) if (id !== "local" && !hostIds.has(id)) this.hostSchedulingVersions.delete(id);
    for (const id of this.hostQueueVersions.keys()) if (id !== "local" && !hostIds.has(id)) this.hostQueueVersions.delete(id);
    for (const id of this.hostQueueClients.keys()) if (id !== "local" && !hostIds.has(id)) this.hostQueueClients.delete(id);
    for (const id of this.remoteSampleTimers.keys()) if (!hostIds.has(id)) this.clearRemoteSample(id);
    for (const [workloadId, hostId] of this.workloadHosts) {
      if (hostId !== "local" && !hostIds.has(hostId)) this.workloadHosts.delete(workloadId);
    }
    useWorkbenchStore.getState().retainHostWorkloads(hostIds);
    let queueChanged = false;
    for (const id of this.hostQueues.keys()) {
      if (id !== "local" && !hostIds.has(id)) queueChanged = this.hostQueues.delete(id) || queueChanged;
    }
    if (queueChanged) useWorkbenchStore.getState().setQueue([...this.hostQueues.values()].flat());
  }

  /** Each remote transport recovers independently of the local daemon. */
  private checkRemoteTransports(retryHostId?: string): void {
    const hosts = this.deps.hosts;
    if (!hosts || this.disposed) return;
    const hostIds = new Set(hosts.hostIds().filter((id) => id !== "local"));
    this.pruneRemovedHostState(hostIds);
    for (const hostId of hostIds) {
      if (retryHostId && hostId !== retryHostId) continue;
      const panes = Object.values(useWorkbenchStore.getState().panes).filter((pane) =>
        normalizeHostId(pane.hostId) === hostId && pane.sessionId && pane.phase !== "exited");
      // 창이 없어도 창만 닫아 남긴 세션이 있으면 점검한다 — 끊긴 동안 끝난 세션은 상태를 다시 읽어야 상한 집계에서 빠진다.
      if (panes.length === 0 && ![...this.liveSessions].some(id => this.sessionHosts.get(id) === hostId)) continue;
      const registration = hosts.registrationToken?.(hostId);
      let health = this.remoteHealth.get(hostId);
      if (!health || health.registration !== registration) {
        // 새 등록은 이전 조회나 재시도 대기를 물려받지 않는다. 이미 복구 중인 창은 계속 붙인다.
        health = { registration, generation: health?.generation ?? null, busy: false,
          pending: panes.some(pane => pane.reconnecting), attempts: 0, retryAt: 0 };
        this.remoteHealth.set(hostId, health);
      }
      if (health.busy || (hostId !== retryHostId && Date.now() < health.retryAt)) continue;
      const state = health;
      const isCurrent = () => !this.disposed && !!this.eventSub && this.remoteHealth.get(hostId) === state &&
        hosts.registrationToken?.(hostId) === registration;
      state.busy = true;
      void (async () => {
        try {
          if (this.restorePromise) await this.restorePromise.catch(() => undefined);
          if (!isCurrent()) return;
          const client = hosts.get(hostId);
          if (!client.transportStatus || !client.reconnectTransport) return;
          let status = await client.transportStatus();
          if (!isCurrent()) return;
          const currentPanes = Object.values(useWorkbenchStore.getState().panes).filter((pane) =>
            normalizeHostId(pane.hostId) === hostId && pane.sessionId && pane.phase !== "exited");
          const channelsReady = status?.controlAlive === true && status.dataAlive === true;
          const needsRecovery = !channelsReady || state.pending
            || (state.generation !== null && state.generation !== status.generation)
            || currentPanes.some((pane) => pane.phase === "failed" && !this.pipelines.has(pane.viewId));
          if (needsRecovery) {
            this.clearRemoteSample(hostId);
            state.pending = true;
            // A different device may have acquired control while disconnected.
            for (const pane of currentPanes) {
              if (pane.phase === "failed" && pane.reconnecting) {
                useWorkbenchStore.getState().panePhase(pane.leafId, "replaying");
              }
              this.setPaneOwner(pane.leafId, pane.viewId, pane.ownerViewId ?? null, pane.ownerLabel ?? null, true);
            }
            if (!channelsReady) {
              await client.reconnectTransport();
              if (!isCurrent()) return;
              status = await client.transportStatus();
              if (!isCurrent()) return;
              if (status?.controlAlive !== true || status.dataAlive !== true) throw new Error(t("hosts.errorUnreachable"));
            }
            await this.recoverRemoteHost(hostId, client, hostId === retryHostId);
            if (!isCurrent()) return;
            state.pending = false;
            for (const pane of Object.values(useWorkbenchStore.getState().panes)) {
              if (pane.hostId === hostId && pane.reconnecting) {
                this.setPaneOwner(pane.leafId, pane.viewId, pane.ownerViewId ?? null, pane.ownerLabel ?? null, !!pane.readOnly);
              }
            }
            state.attempts = 0;
            state.retryAt = 0;
          }
          state.generation = status.generation;
        } catch (error) {
          if (!isCurrent()) return;
          this.clearRemoteSample(hostId);
          state.pending = true;
          state.attempts += 1;
          state.retryAt = Date.now() + Math.min(TRANSPORT_RECOVER_BACKOFF_MAX_MS,
            TRANSPORT_RECOVER_BACKOFF_BASE_MS * 2 ** Math.min(state.attempts - 1, 5));
          const failed = state.attempts > TRANSPORT_QUIET_FAILURES;
          const guidance = failed ? hostErrorText(error) : null;
          const message = failed && !isConnectionErrorText(guidance)
            ? errorMessage(error, t("terminal.session.attachFailed")) : guidance;
          for (const pane of Object.values(useWorkbenchStore.getState().panes)) {
            if (normalizeHostId(pane.hostId) !== hostId || !pane.sessionId || pane.phase === "exited") continue;
            this.setPaneOwner(pane.leafId, pane.viewId, pane.ownerViewId ?? null, pane.ownerLabel ?? null, true);
            useWorkbenchStore.getState().panePhase(pane.leafId, failed ? "failed" : "replaying", message);
          }
        } finally {
          state.busy = false;
        }
      })();
    }
  }

  private async recoverRemoteHost(hostId: string, client: DaemonClient, manual: boolean): Promise<void> {
    const version = this.hostSchedulingVersions.get(hostId) ?? 0;
    const registration = this.deps.hosts?.registrationToken?.(hostId);
    const snapshot = await this.retryHostSnapshot(client, version, registration, manual);
    if (this.disposed || !this.eventSub || !this.deps.hosts?.has(hostId)) return;
    try {
      if (this.deps.hosts.get(hostId) !== client) return;
    } catch {
      return;
    }
    if (this.deps.hosts.registrationToken?.(hostId) !== registration ||
        (this.hostSchedulingVersions.get(hostId) ?? 0) !== version) throw new Error("Host state changed during recovery");
    const hosts = this.deps.hosts;
    const isCurrent = () => !this.disposed && !!this.eventSub && hosts.has(hostId) &&
      hosts.registrationToken?.(hostId) === registration && hosts.get(hostId) === client;
    this.setHostQueue(hostId, snapshot.queue);
    useWorkbenchStore.getState().setQueue([...this.hostQueues.values()].flat());
    this.dropFinishedSessions(snapshot.workloads, hostId);
    for (const workload of snapshot.workloads) {
      this.workloadHosts.set(workload.workload_id, hostId);
      if (workload.session_id) this.rememberObservedSessionHost(workload.session_id, hostId);
      const remoteWorkload = { ...workload, hostId };
      useWorkbenchStore.getState().upsertWorkload(remoteWorkload);
    }
    for (const pane of Object.values(useWorkbenchStore.getState().panes)) {
      if (!isCurrent()) return;
      if (normalizeHostId(pane.hostId) !== hostId || !pane.sessionId || pane.phase === "exited") continue;
      // 앞 창의 복구를 기다리는 동안 다음 세션이 종료되거나 교체될 수 있다.
      const stillActive = () => {
        const current = useWorkbenchStore.getState().panes[pane.leafId];
        return current?.viewId === pane.viewId && current.sessionId === pane.sessionId && current.phase !== "exited";
      };
      if (!stillActive()) continue;
      const pipeline = this.pipelines.get(pane.viewId);
      if (!pipeline) {
        await this.attachPane(pane.leafId, pane.sessionId, pane.workloadId, true);
        continue;
      }
      if (pipeline.isAttachPending) {
        await pipeline.attach().catch(() => undefined);
        if (!isCurrent()) return;
      }
      if (this.pipelines.get(pane.viewId) !== pipeline || !stillActive()) continue;
      const before = this.ownerEvents.get(pane.sessionId) ?? 0;
      // 재연결 중 닫거나 교체한 창의 응답은 같은 호스트의 나머지 창 복구를 막지 않는다.
      let result;
      try {
        result = await pipeline.attach(true, this.currentSnapshot(pane.viewId), {
          access: "reader", maxReplayBytes: this.replayBudget(pane.sessionId, pane.workloadId),
        });
      } catch (error) {
        if (!isCurrent()) return;
        if (this.pipelines.get(pane.viewId) !== pipeline || !stillActive()) continue;
        throw error;
      }
      if (!isCurrent()) return;
      if (this.pipelines.get(pane.viewId) !== pipeline || !stillActive()) continue;
      if ((this.ownerEvents.get(pane.sessionId) ?? 0) === before) {
        this.setPaneOwner(pane.leafId, pane.viewId, result.owner_view_id ?? null, result.owner_label ?? null, true);
      }
      this.deps.registry.get(pane.viewId)?.refit();
    }
    if (!isCurrent()) return;
    this.reportedFocusKeys.delete(hostId);
    this.reportFocus();
  }

  private setPaneOwner(leafId: string, viewId: string, owner: string | null, label: string | null, readOnly: boolean): void {
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (pane?.viewId !== viewId) return;
    const reconnecting = readOnly && this.remoteHealth.get(normalizeHostId(pane.hostId))?.pending === true;
    this.pipelines.get(viewId)?.setReadOnly(readOnly);
    useWorkbenchStore.setState((state) => ({ panes: { ...state.panes,
      [leafId]: { ...state.panes[leafId], ownerViewId: owner, ownerLabel: label, readOnly, reconnecting },
    } }));
  }

  /**
   * 지금 전송 복구를 시작해도 되는가. 마지막 복구 뒤 TRANSPORT_HEALTHY_MS가
   * 지났으면 연속 횟수를 0으로 되돌린다(첫 복구는 즉시). 잇단 복구는
   * 2초·4초·8초…(상한 60초) 간격을 둔다 — 복구 자체가 데몬을 다시 끊는
   * 순환에서 모든 pane이 2초마다 reset+재생으로 깜빡이지 않게.
   */
  private transportRecoveryDue(manualRetry = false): boolean {
    const now = Date.now();
    if (this.transportRecoverAt > 0 && now - this.transportRecoverAt >= TRANSPORT_HEALTHY_MS) {
      this.transportRecoverStreak = 0;
    }
    const delay = this.transportRecoverStreak === 0
      ? 0
      : Math.min(
          TRANSPORT_RECOVER_BACKOFF_MAX_MS,
          TRANSPORT_RECOVER_BACKOFF_BASE_MS * 2 ** (this.transportRecoverStreak - 1),
        );
    if (!manualRetry && now - this.transportRecoverAt < delay) return false;
    this.transportRecoverAt = now;
    this.transportRecoverStreak += 1;
    return true;
  }

  private markAttachedPanesFailed(error: unknown): void {
    const summary = t(this.transportRecoveryPending ? "terminal.session.attachFailed" : "terminal.session.statusCheckFailed");
    const detail = errorMessage(error, summary);
    const message = detail.startsWith(summary) ? detail : `${summary}: ${detail}`;
    const store = useWorkbenchStore.getState();
    // 전송 복구는 backoff로 계속 다시 시도한다 — 잠깐의 끊김으로 모든 창을 실패로 바꾸지
    // 않는다. 한동안(약 1분) 잇달아 실패한 뒤에만 사유를 보인다(복구되면 스스로 걷힌다).
    this.transportFailureStreak += 1;
    const quiet = this.transportFailureStreak <= TRANSPORT_QUIET_FAILURES;
    for (const { leafId } of this.sessionIndex.values()) {
      // 끝난 창은 저널을 다시 읽으려고 sessionIndex에 남아 있을 뿐이다 — 연결이 끊겼다고
      // 종료 오버레이("이어서 열기"·"새 세션으로 다시 시작")를 실패로 덮지 않는다.
      const pane = store.panes[leafId];
      if (!pane || pane.phase === "exited") continue;
      if (normalizeHostId(pane.hostId) !== "local") continue;
      if (!this.transportRecoveryPending && pane.phase === "live") {
        this.interruptedViews.set(leafId, pane.viewId);
        if (quiet) {
          store.panePhase(leafId, "detached", t("terminal.session.statusCheckFailed"));
          continue;
        }
      }
      // 끊긴 것은 연결이고 복구는 계속된다 — 세션이 끝난 실패와 구분되게 표시를 남긴다(탭 배지, 자동 입력 대상).
      if (!quiet) store.panePhase(leafId, "failed", message, "recoveringTransport");
      // 붙어 있던 창만 "다시 붙는 중"으로 보인다(시작 중·떼어 둔 창의 단계는 건드리지 않는다).
      else if (pane.phase === "live") store.panePhase(leafId, "replaying", null, "recoveringTransport");
    }
  }

  /**
   * attach 실패를 pane에 반영한다. 일시적 실패(시간 초과·연결 끊김)는 실패 오버레이 대신
   * "기록 재생 중…"으로 두고 스스로 다시 붙는다 — 사람이 재시도를 누를 일이 아니다.
   * 다시 붙기를 예약했으면 true.
   */
  private paneAttachFailed(leafId: string, error: unknown): boolean {
    const message = errorMessage(error, t("terminal.session.attachFailed"));
    if (isTransientAttachError(error) && this.scheduleAttachRetry(leafId, message)) return true;
    this.clearAttachRetry(leafId);
    useWorkbenchStore.getState().panePhase(leafId, "failed", message);
    return false;
  }

  /** 이 pane을 backoff 뒤 새 view로 다시 붙인다. `message`는 오래 실패할 때 보일 사유. */
  private scheduleAttachRetry(leafId: string, message: string): boolean {
    if (this.disposed) return false;
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (!pane?.sessionId) return false;
    // 다시 붙기가 거절되면 pipeline은 live로 남는다 — live로 버틴 시간 재기를 접어, 그 만료가 이 예약을 지우지 않게 한다.
    this.cancelHealthyTimer(leafId);
    let state = this.attachRetries.get(leafId);
    if (!state) {
      state = { attempts: 0, timer: null };
      this.attachRetries.set(leafId, state);
    }
    if (state.attempts < ATTACH_RETRY_QUIET_ATTEMPTS) {
      useWorkbenchStore.getState().panePhase(leafId, "replaying");
    } else {
      // 사유는 보이되 다시 붙기는 계속된다 — 세션이 끝난 실패와 구분되게 표시를 남긴다(탭 배지, 자동 입력 대상).
      useWorkbenchStore.getState().panePhase(leafId, "failed", message, "recoveringTransport");
    }
    if (state.timer !== null) return true;
    const delay = Math.min(ATTACH_RETRY_MAX_MS, ATTACH_RETRY_BASE_MS * 2 ** Math.min(state.attempts, 10));
    state.attempts += 1;
    const current = state;
    current.timer = setTimeout(() => {
      current.timer = null;
      this.runAttachRetry(leafId);
    }, delay);
    return true;
  }

  private runAttachRetry(leafId: string): void {
    if (this.disposed || !this.attachRetries.has(leafId)) return;
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (!pane?.sessionId || pane.phase === "live" || pane.phase === "exited") {
      this.clearAttachRetry(leafId);
      return;
    }
    // 다른 경로(전송 복구·수동 재시도)가 이미 붙는 중이면 그 결과가 다음을 정한다.
    const pipeline = this.pipelines.get(pane.viewId);
    if (pipeline?.isAttachPending) return;
    // pipeline이 남아 있으면 그대로 다시 붙는다 — 기다리는 동안 친 키·붙여넣기(재생 중
    // 모아 둔 입력)가 pipeline과 함께 버려지지 않는다. 치워진 뒤면 새 view로 붙는다.
    const ref = this.sessionIndex.get(pane.sessionId);
    if (pipeline && ref && ref.viewId === pane.viewId && this.deps.registry.get(pane.viewId)) {
      void this.reattachPane(ref);
      return;
    }
    this.reattachWithFreshView(pane, true);
  }

  private clearAttachRetry(leafId: string): void {
    const state = this.attachRetries.get(leafId);
    if (state?.timer) clearTimeout(state.timer);
    this.attachRetries.delete(leafId);
  }

  /**
   * 데몬 강제 재접속을 backoff로 예약한다. 같은 pane의 첫 알림은 즉시, 잇단
   * 알림은 1·2·4…초(상한 15초) 뒤에 한 번만 붙는다(사이의 알림은 합친다).
   * REATTACH_STORM_WINDOW_MS 안에 REATTACH_STORM_LIMIT를 넘기면 재생을
   * 되풀이하지 않고 실패 오버레이로 끝낸다 — 수동 재시도는 깨끗하게 시작한다.
   * live로 REPLAY_HEALTHY_MS를 버티면 횟수를 지운다(armHealthyTimer).
   */
  private scheduleReattach(ref: { viewId: string; leafId: string }, sessionId: string, expectedEpoch?: string): void {
    if (this.disposed) return;
    const now = Date.now();
    let state = this.reattachBackoff.get(ref.leafId);
    if (!state || now - state.windowStart >= REATTACH_STORM_WINDOW_MS) {
      if (state?.timer) clearTimeout(state.timer);
      state = { count: 0, windowStart: now, timer: null };
      this.reattachBackoff.set(ref.leafId, state);
    }
    // 데몬이 view를 뗐으니 pipeline이 live로 보여도 건강하지 않다 — live로
    // 버틴 시간 재기를 접어 backoff 횟수가 기다리는 사이 지워지지 않게 한다.
    this.cancelHealthyTimer(ref.leafId);
    // A pending retry for an older epoch cannot absorb a later epoch's request.
    if (state.timer !== null) {
      if (expectedEpoch === undefined || state.expectedEpoch === undefined || state.expectedEpoch === expectedEpoch) return;
      clearTimeout(state.timer);
      state.timer = null;
    }
    state.count += 1;
    if (state.count > REATTACH_STORM_LIMIT) {
      this.failLoopingPane(ref, sessionId);
      return;
    }
    // 기다리는 동안 입력이 닿지 않는 이유를 pane에 보인다.
    if (useWorkbenchStore.getState().panes[ref.leafId]) {
      useWorkbenchStore.getState().panePhase(ref.leafId, "replaying");
    }
    const delay = state.count <= 1
      ? 0
      : Math.min(REATTACH_BACKOFF_MAX_MS, REATTACH_BACKOFF_BASE_MS * 2 ** (state.count - 2));
    const run = () => {
      const current = this.reattachBackoff.get(ref.leafId);
      if (current) { current.timer = null; current.expectedEpoch = undefined; }
      if (this.disposed || this.sessionIndex.get(sessionId) !== ref ||
          (expectedEpoch !== undefined && this.pipelines.get(ref.viewId)?.currentEpoch !== expectedEpoch)) return;
      void this.reattachPane(ref);
    };
    if (delay === 0) {
      run();
      return;
    }
    state.expectedEpoch = expectedEpoch;
    state.timer = setTimeout(run, delay);
  }

  /**
   * 입력 전송이 실패했다. 데몬이 view를 이미 뗐는데 재접속 알림을 놓친 pane은
   * live로 보이면서 모든 키가 STALE_EPOCH 등으로 거절된다 — 아무도 알리지 않으면
   * 앱을 재시작할 때까지 입력이 죽는다. 그런 거절이면 그 pane을 다시 붙인다.
   */
  private recoverFromInputFailure(viewId: string, sessionId: string, error: Error): void {
    if (this.disposed) return;
    const rejection = classifyInputRejection(error);
    // 동시 입력 중 이 창만 거절됐다 — live로 남아 뒤 입력(Enter 포함)을 받지 않게 멈추고 창 이름으로 알린다.
    const dropped = rejection !== "unknown" && broadcastDropNotice(viewId, sessionId);
    if (dropped) this.toast(dropped);
    if (rejection === "unknown") {
      const route = this.sessionIndex.get(sessionId);
      if (route?.viewId !== viewId) return;
      const pane = useWorkbenchStore.getState().panes[route.leafId];
      if (pane?.sessionId !== sessionId || pane.viewId !== viewId) return;
      if (inputIssueOf(sessionId) !== "unknown") {
        setInputIssue(sessionId, "unknown");
        this.toast(t("terminal.input.unknown", { title: pane.title }));
      }
      return;
    }
    if (rejection !== "detached") {
      // 다시 붙어도 낫지 않는 거절: 버려진 입력의 원인을 pane에 보이고(멈춘
      // 프로그램·가드 일시정지) 로그에 남긴다 — 예전에는 흔적 없이 사라졌다.
      const code = (error as { code?: unknown }).code;
      if (rejection === "other") {
        console.warn("terminal input rejected", { sessionId, code, message: error.message });
      } else {
        if (inputIssueOf(sessionId) !== rejection) {
          console.warn("terminal input rejected", { sessionId, code, reason: rejection, message: error.message });
        }
        setInputIssue(sessionId, rejection);
      }
      return;
    }
    const ref = this.sessionIndex.get(sessionId);
    if (!ref || ref.viewId !== viewId) return;
    if (this.pipelines.get(viewId)?.isAttachPending) return;
    this.scheduleReattach(ref, sessionId);
  }

  /**
   * 재접속이 폭주한 pane: pipeline과 데몬 쪽 view 경로를 치우고 실패
   * 오버레이로 끝낸다(recoverStalledReplay의 포기 경로와 같은 정리).
   */
  private failLoopingPane(ref: { viewId: string; leafId: string }, sessionId: string): void {
    this.pipelines.get(ref.viewId)?.dispose();
    this.pipelines.delete(ref.viewId);
    if (this.sessionIndex.get(sessionId) === ref) this.sessionIndex.delete(sessionId);
    this.releaseSessionRoute(sessionId, ref.viewId);
    this.clearReattachBackoff(ref.leafId);
    this.cancelHealthyTimer(ref.leafId);
    this.replayStallStrikes.delete(ref.leafId);
    // 폭주는 끊되 창을 실패로 굳히지 않는다 — 간격을 두고 새 view로 다시 붙는다.
    if (!this.scheduleAttachRetry(ref.leafId, t("terminal.session.replayLooping"))
      && useWorkbenchStore.getState().panes[ref.leafId]) {
      useWorkbenchStore.getState().panePhase(ref.leafId, "failed", t("terminal.session.replayLooping"));
    }
    this.foregroundReplayDone(ref.leafId);
  }

  private clearReattachBackoff(leafId: string): void {
    const state = this.reattachBackoff.get(leafId);
    if (state?.timer) clearTimeout(state.timer);
    this.reattachBackoff.delete(leafId);
  }

  /** live로 REPLAY_HEALTHY_MS를 버티면 막힘 strikes와 재접속 backoff를 지운다. */
  private armHealthyTimer(leafId: string): void {
    this.cancelHealthyTimer(leafId);
    this.healthyTimers.set(
      leafId,
      setTimeout(() => {
        this.healthyTimers.delete(leafId);
        this.replayStallStrikes.delete(leafId);
        this.clearReattachBackoff(leafId);
        this.clearAttachRetry(leafId);
      }, REPLAY_HEALTHY_MS),
    );
  }

  private cancelHealthyTimer(leafId: string): void {
    const timer = this.healthyTimers.get(leafId);
    if (timer !== undefined) clearTimeout(timer);
    this.healthyTimers.delete(leafId);
  }

  /**
   * pane 하나를 같은 pipeline으로 다시 붙인다(데몬이 view를 떼어낸 뒤).
   * 재접속은 언제나 새 epoch의 재생이므로 화면을 먼저 비운다.
   */
  private async reattachPane(ref: { viewId: string; leafId: string }): Promise<void> {
    const pipeline = this.pipelines.get(ref.viewId);
    const entry = this.deps.registry.get(ref.viewId);
    const pane = useWorkbenchStore.getState().panes[ref.leafId];
    if (!pipeline || !entry || !pane) return;
    // 재접속 직전 화면을 떠 두면 데몬이 받아들일 때 그 뒤만 재생한다.
    const snapshot = this.currentSnapshot(ref.viewId);
    useWorkbenchStore.getState().panePhase(ref.leafId, "replaying");
    try {
      await pipeline.attach(true, snapshot, {
        ...(pane.readOnly ? { access: "reader" as const } : {}),
        maxReplayBytes: this.replayBudget(pipeline.sessionId, pane.workloadId),
      });
      if (!this.disposed) entry.refit();
    } catch (error) {
      // 다시 붙는 사이 수동 재시도가 새 view를 붙였으면 이 실패로 덮지 않는다(attachPane과 같다).
      if (!this.disposed && useWorkbenchStore.getState().panes[ref.leafId] && this.pipelines.get(ref.viewId) === pipeline) {
        this.paneAttachFailed(ref.leafId, error);
      }
    }
  }

  private recoverAttachedPanes(): Promise<void> {
    if (this.transportRecovery) return this.transportRecovery;
    this.transportRecovery = (async () => {
      // Revisions restart at 1 in a new daemon. Refresh the authoritative list.
      const snapshot = await this.deps.client.systemSnapshot();
      if (this.disposed) return;
      useWorkbenchStore.setState({ revision: 0 });
      this.applyLocalSnapshot(snapshot);
      // 시작 복원이 실패했던 창이면 여기서 정지 알림의 기준을 잡는다.
      if (!this.guardBaselineSet) this.rememberGuardStates(snapshot.workloads);
      this.afterWorkloadsChanged(snapshot.workloads);
      for (const [sessionId, ref] of Array.from(this.sessionIndex)) {
        if (this.disposed) return;
        const pane = useWorkbenchStore.getState().panes[ref.leafId];
        if (!pane || normalizeHostId(pane.hostId) !== "local") continue;
        const pipeline = this.pipelines.get(ref.viewId);
        const entry = this.deps.registry.get(ref.viewId);
        if (!pipeline || !entry) continue;
        const workload = snapshot.workloads.find(w => w.session_id === sessionId);
        if (workload?.last_error_code === "DAEMON_RESTART") {
          this.liveSessions.delete(sessionId);
          this.daemonRestartedSessions.add(sessionId);
          this.dropMcodeTrust(sessionId);
          useWorkbenchStore.getState().paneAgent(ref.leafId, null);
          useWorkbenchStore.getState().panePhase(ref.leafId, "exited", t("terminal.session.daemonRestarted"));
          await this.updateExitedPaneResume(ref.leafId);
          if (this.disposed || this.sessionIndex.get(sessionId) !== ref) continue;
          if (!useWorkbenchStore.getState().panes[ref.leafId]?.resume) {
            try {
              await pipeline.attach(true, this.currentSnapshot(ref.viewId), {
                maxReplayBytes: this.replayBudget(sessionId, workload?.workload_id ?? null),
              });
              if (!this.disposed && this.sessionIndex.get(sessionId) === ref) entry.refit();
            } catch (error) {
              // 저널을 다시 붙이는 동안 같은 자리에 새 셸이 열렸을 수 있다.
              if (!this.disposed && this.sessionIndex.get(sessionId) === ref) {
                this.paneAttachFailed(ref.leafId, error);
              }
            }
            continue;
          }
          pipeline.dispose();
          this.pipelines.delete(ref.viewId);
          this.sessionIndex.delete(sessionId);
          this.releaseSessionRoute(sessionId, ref.viewId);
          clearTerminalActivity(activitySessionKey("local", sessionId));
          useSummaryStore.getState().forget("local", sessionId);
          setInputIssue(sessionId, null);
          continue;
        }
        try {
          await pipeline.attach(true, this.currentSnapshot(ref.viewId), {
            maxReplayBytes: this.replayBudget(sessionId, workload?.workload_id ?? null),
          });
          if (!this.disposed) entry.refit();
        } catch (error) {
          if (!this.disposed && this.sessionIndex.get(sessionId) === ref) {
            this.paneAttachFailed(ref.leafId, error);
          }
        }
      }
      // 새 제어 연결은 focus를 모른다 — 기억을 비우고 현재 값을 다시 보낸다.
      this.reportedFocusKeys.set("local", FOCUS_NONE_KEY);
      this.reportFocus();
    })().finally(() => {
      this.transportRecovery = null;
    });
    return this.transportRecovery;
  }

  private handleEventForHost(event: DaemonEvent, hostId: string): void {
    if (this.disposed) return;
    if (hostId !== "local" && this.deps.hosts && typeof this.deps.hosts.has === "function" && !this.deps.hosts.has(hostId)) return;
    if (event.kind.startsWith("session.")) {
      const sessionId = (event.payload as { session_id?: unknown }).session_id;
      if (typeof sessionId === "string") {
        const route = this.sessionIndex.get(sessionId);
        const panes = useWorkbenchStore.getState().panes;
        if (route) {
          const pane = panes[route.leafId];
          if (!pane || pane.viewId !== route.viewId || pane.sessionId !== sessionId || normalizeHostId(pane.hostId) !== normalizeHostId(hostId)) return;
        } else {
          const matching = Object.values(panes).filter(pane => pane.sessionId === sessionId);
          if (matching.length > 0 && !matching.some(pane => normalizeHostId(pane.hostId) === normalizeHostId(hostId))) return;
        }
      }
    }
    if (event.kind === "queue.changed" || event.kind === "workload.changed") {
      this.hostSchedulingVersions.set(hostId, (this.hostSchedulingVersions.get(hostId) ?? 0) + 1);
    }
    const payload = event.payload as { session_id?: unknown; workload_id?: unknown };
    if (typeof payload.session_id === "string") this.rememberObservedSessionHost(payload.session_id, hostId);
    if (typeof payload.workload_id === "string") this.workloadHosts.set(payload.workload_id, hostId);
    if (event.kind === "workload.changed") {
      const changes = this.startupWorkloadChanges.get(hostId);
      if (changes) {
        try {
          const client = this.clientForHost(hostId);
          if (client !== this.startupWorkloadClients.get(hostId)) {
            for (const id of changes.keys()) if (this.workloadHosts.get(id) === hostId) this.workloadHosts.delete(id);
            changes.clear();
            if (hostId !== "local") this.clearRemoteSample(hostId);
            this.startupWorkloadClients.set(hostId, client);
          }
        } catch {
          changes.clear();
          this.startupWorkloadClients.delete(hostId);
        }
      }
      this.workloadHosts.set(event.payload.workload_id, hostId);
      const workload = { ...event.payload, hostId };
      if (this.startupWorkloadClients.has(hostId)) changes?.set(event.payload.workload_id, workload);
      this.startupUsageSamples.get(hostId)?.delete(event.payload.workload_id);
    }
    if (event.kind === "resource.snapshot") {
      const samples = this.startupUsageSamples.get(hostId);
      if (samples) {
        const sampleTime = event.payload.host.monotonic_ms;
        if (Number.isFinite(sampleTime)) {
          for (const brief of event.payload.usage ?? []) {
            if ((samples.get(brief.workload_id)?.sampleTime ?? -Infinity) <= sampleTime) samples.set(brief.workload_id, { brief, sampleTime });
          }
          if (hostId === "local") this.startupLocalSampleReceived = true;
        }
      }
    }
    if (event.kind === "queue.changed") {
      this.setHostQueue(hostId, event.payload.queue);
      useWorkbenchStore.getState().setQueue([...this.hostQueues.values()].flat());
      return;
    }
    if (hostId !== "local" && event.kind === "resource.snapshot") {
      const previous = this.remoteSampleTimers.get(hostId);
      if (previous !== undefined) clearTimeout(previous);
      useWorkbenchStore.getState().setRemoteHostSample(hostId, event.payload.host);
      const timer = setTimeout(() => {
        if (this.remoteSampleTimers.get(hostId) === timer) this.clearRemoteSample(hostId);
      }, REMOTE_SAMPLE_TTL_MS);
      this.remoteSampleTimers.set(hostId, timer);
      useWorkbenchStore.getState().applyUsage(event.payload.usage ?? [], hostId);
      return;
    }
    if (hostId !== "local" && event.kind === "workload.changed") {
      this.handleEvent({ ...event, payload: { ...event.payload, hostId } } as DaemonEvent, hostId);
      return;
    }
    this.handleEvent(event, hostId);
  }

  private clearRemoteSample(hostId: string): void {
    const timer = this.remoteSampleTimers.get(hostId);
    if (timer !== undefined) clearTimeout(timer);
    this.remoteSampleTimers.delete(hostId);
    if (this.startupUsageSamples.has(hostId)) {
      this.startupUsageSamples.get(hostId)?.clear();
      this.startupExpiredUsage.add(hostId);
      const changes = this.startupWorkloadChanges.get(hostId);
      if (changes) for (const [id, workload] of changes) changes.set(id, { ...workload, usage: null });
    }
    useWorkbenchStore.getState().setRemoteHostSample(hostId, null);
  }

  handleEvent(event: DaemonEvent, hostId = "local"): void {
    if (this.disposed) return;
    const store = useWorkbenchStore.getState();
    switch (event.kind) {
      case "session.output": {
        const ref = this.sessionIndex.get(event.payload.session_id);
        if (ref) this.pipelines.get(ref.viewId)?.handleOutput(event.payload);
        break;
      }
      case "session.resize_applied": {
        const ref = this.sessionIndex.get(event.payload.session_id);
        if (ref) this.pipelines.get(ref.viewId)?.handleResizeApplied(event.payload);
        break;
      }
      case "session.flow_blocked": {
        const ref = this.sessionIndex.get(event.payload.session_id);
        if (ref) store.paneFlowBlocked(ref.leafId, event.payload.blocked);
        break;
      }
      case "session.exited": {
        clearTerminalActivity(activitySessionKey(hostId, event.payload.session_id));
        useSummaryStore.getState().forget(hostId, event.payload.session_id);
        setInputIssue(event.payload.session_id, null);
        this.liveSessions.delete(event.payload.session_id);
        const ref = this.sessionIndex.get(event.payload.session_id);
        if (ref) {
          // 파이프라인이 exited로 넘어가면 그 자리에서 입력이 막힌다.
          this.pipelines.get(ref.viewId)?.handleExit(event.payload);
          this.patternCooldown.clear(event.payload.session_id);
          this.patternTails.delete(event.payload.session_id);
          this.dropMcodeTrust(event.payload.session_id);
          // 에이전트 마킹은 종료 처리로 지우기 전에 읽는다 — 이어서 열 대화가
          // 있을 수 있는 창인지 가르는 근거다(자동 닫기 판단).
          const before = useWorkbenchStore.getState().panes[ref.leafId];
          const mayResume = Boolean(before?.resume ?? before?.agent);
          // 종료 사유 한 줄(W1-1): 이벤트 페이로드의 reason/detail을
          // pane이 스스로 기억해 exited 오버레이가 근거를 보여 준다.
          const exit = {
            code: event.payload.exit_code,
            reason: event.payload.reason,
            detail: event.payload.detail ?? null,
          };
          // 정상 종료(04-ui §5-1): 이어서 열 대화가 없는 일반 터미널은 종료
          // 표시를 거치지 않고 바로 닫는다 — 오버레이가 한 프레임도 비치지
          // 않게. 에이전트 마킹이 있으면 기록 조회가 빈손이었을 때만 이어간다.
          const closeOnExit = isCleanExit(exit) && !this.isManagedPane(before ?? null);
          if (closeOnExit && !mayResume) {
            void this.autoCloseExitedPane(ref.leafId);
            break;
          }
          store.panePhase(ref.leafId, "exited");
          store.paneInterventionBadge(ref.leafId, false);
          // 세션이 끝났으면 감지 배지도 내린다(요약의 agent는 잔상이다).
          store.paneAgent(ref.leafId, null);
          store.paneExit(ref.leafId, exit);
          void this.updateExitedPaneResume(ref.leafId, closeOnExit);
        }
        break;
      }
      case "session.owner_changed": {
        const ref = this.sessionIndex.get(event.payload.session_id);
        if (!ref) break;
        const pane = store.panes[ref.leafId];
        if (!pane) break;
        this.ownerEvents.set(event.payload.session_id, (this.ownerEvents.get(event.payload.session_id) ?? 0) + 1);
        const ownedHere = event.payload.owner_view_id === pane.viewId;
        const readOnly = !ownedHere || pane.readOnly === true || this.takingControl.has(pane.viewId)
          || this.remoteHealth.get(normalizeHostId(pane.hostId))?.pending === true;
        this.pipelines.get(pane.viewId)?.setReadOnly(readOnly);
        useWorkbenchStore.setState((state) => ({
          panes: {
            ...state.panes,
            [ref.leafId]: {
              ...pane,
              ownerViewId: event.payload.owner_view_id,
              ownerLabel: ownedHere ? null : event.payload.new_owner_label ?? null,
              readOnly,
            },
          },
        }));
        break;
      }
      case "session.replay_required": {
        // 데몬이 이 view를 떼어냈다(보존 창보다 뒤처짐·데이터 연결 소실·원장
        // 어긋남) — 그 pane만 새 epoch로 다시 붙인다(02-runner §5). 잇단
        // 알림은 backoff로 합쳐 무한 reset+재생 폭주(깜빡임·입력 차단)를 막는다.
        const ref = this.sessionIndex.get(event.payload.session_id);
        if (ref && ref.viewId === event.payload.view_id) {
          const pipeline = this.pipelines.get(ref.viewId);
          pipeline?.whenReplayRequired(event.payload.epoch, () => {
            if (this.sessionIndex.get(event.payload.session_id) === ref && this.pipelines.get(ref.viewId) === pipeline) {
              this.scheduleReattach(ref, event.payload.session_id, event.payload.epoch);
            }
          });
        }
        break;
      }
      case "workload.changed": {
        store.upsertWorkload(event.payload);
        this.maybeNotifyFinished(event.payload);
        if (!isFinishedWorkload(event.payload.state) && (event.payload.usage?.cpu_cores.value ?? 0) >= 0.02) {
          for (const pane of Object.values(useWorkbenchStore.getState().panes)) {
            if (pane.workloadId === event.payload.workload_id && normalizeHostId(pane.hostId) === workloadHostId(event.payload) && pane.sessionId && pane.phase === "live"
              && this.pipelines.has(pane.viewId)) markTerminalActivity(activitySessionKey(pane.hostId, pane.sessionId));
          }
        }
        this.afterWorkloadsChanged([event.payload]);
        break;
      }
      case "intervention.reported": {
        // W1-5: 개입 신호 → 알림센터. 조용한 우선(§2.1): 항목은 항상,
        // 데스크톱 알림은 "창이 숨겨져 있을 때 + 승인/질문 또는 quota
        // 자동 재개 포기(stale — Enter 대기)"만.
        const notice = event.payload;
        if (hostId === "local") this.missedNotices.received(notice.report_id);
        const sessionId = this.interventionSession(notice);
        // Claude의 훅은 승인·질문 창이 뜬 지 약 6초 뒤에 온다 — 에이전트 상태로 이미 알린 기다림이면 두 번 알리지 않는다.
        if ((notice.kind === "permission" || notice.kind === "question") && isAwaitingAnswer(sessionId)) break;
        const quotaStale = notice.notification_type === "quota_auto_resume_stale";
        const text = this.interventionText(notice);
        // 터미널에 이어지지 않는 알림(디스크 부족 등)은 호스트 이름이 없으면 이 컴퓨터의 일로 읽힌다.
        const remoteHost = sessionId === null && hostId !== "local"
          ? this.deps.hosts?.hosts().find((host) => host.host_id === hostId)?.name ?? hostId.slice(0, 8)
          : null;
        const added = useNotificationStore.getState().push({
          id: notice.report_id,
          kind: "intervention",
          title: remoteHost === null ? text.title : `${remoteHost} · ${text.title}`,
          detail: text.detail,
          at: notice.reported_at,
          hostId,
          sessionId,
          // 제목은 CLI·데몬의 글이라 어느 터미널의 일인지 없다 — 알림 센터가 터미널 이름을 앞에 붙인다.
          terminal: linkedTerminal(hostId, sessionId),
          interventionKind: notice.kind,
          notificationType: notice.notification_type ?? null,
          acknowledged: false,
          awaitingVisit: sessionId !== null,
        });
        if (
          added &&
          (notice.kind === "permission" ||
            notice.kind === "question" ||
            quotaStale)
        ) {
          maybeDesktopNotify(
            t(quotaStale ? "notifications.kind.quotaStale" : interventionKindKey(notice.kind)),
            notice.title,
          );
        }
        break;
      }
      case "queue.changed":
        store.setQueue(event.payload.queue);
        break;
      case "resource.snapshot": {
        const sample = event.payload;
        store.applyResourceSample(sample);
        resourceHistory.push(sample.host, store.journalDiskMount);
        // 메모리 압력이 오르면 숨은 pane의 WebGL 렌더러부터 놓는다(같은 값이면 아무 일도 없다).
        this.deps.registry.setMemoryPressure?.(sample.host.pressure);
        // 압력이 바뀌었을 수 있다 — 기다리던 에이전트 시작을 다시 본다.
        this.startPool.pump();
        this.maybeRefetchSnapshot(sample.revision);
        break;
      }
      default:
        break;
    }
  }

  /**
   * 작업 요약이 바뀐 뒤 에이전트 표시·자동 정지 알림·시작 줄을 갱신한다.
   */
  private afterWorkloadsChanged(changed: readonly WorkloadSummary[]): void {
    this.refreshPaneAgents();
    this.noticeGuardTransitions(changed);
    this.startPool.pump();
    this.settleLateShells(changed);
  }

  /** 아직 뜨지 않은 셸의 자리: 새 탭의 "시작 중" 창. 세션은 뜬 뒤에 넣는다 — 그 전에는 붙일 수 없다. 보던 탭은 그대로 둔다. */
  private openStartingTab(workload: WorkloadSummary): string {
    const leafId = this.uuid(), viewId = this.uuid(), tabId = this.uuid();
    const hostId = workloadHostId(workload);
    const pane = { ...this.makePaneMeta(leafId, viewId, null, null, workload.title, workload.cwd, hostId), phase: "starting" as const };
    useWorkbenchStore.setState((s) => ({
      tabs: [...s.tabs, { kind: "terminal" as const, id: tabId, title: workload.title, root: makeLeaf(leafId, viewId, null, hostId) }],
      panes: { ...s.panes, [leafId]: pane },
      activeTabId: s.activeTabId ?? tabId,
      focusedLeafId: s.activeTabId === null ? leafId : s.focusedLeafId,
    }));
    return leafId;
  }

  /** 자리를 내준 셸이 떴으면 실행 응답을 받은 것처럼 붙이고, 뜨지 못하고 끝났으면 그 자리를 실패로 남긴다. */
  private settleLateShells(changed: readonly WorkloadSummary[]): void {
    for (const { workload, leafId, started } of this.lateShells.settled(changed)) {
      const store = useWorkbenchStore.getState();
      const pane = store.panes[leafId];
      const waiting = pane?.phase === "starting" && !pane.sessionId;
      if (!started) {
        this.detachedPendingLaunches.delete(leafId);
        if (waiting) store.panePhase(leafId, "failed", t("terminal.session.notCreated"));
        continue;
      }
      const sessionId = workload.session_id!;
      this.workloadSession.set(workload.workload_id, sessionId);
      this.liveSessions.add(sessionId);
      if (waiting) {
        store.paneSessionAssigned(leafId, sessionId, workload.workload_id);
        void this.attachPane(leafId, sessionId, workload.workload_id, workloadHostId(workload) !== "local");
      } else if (!this.detachedPendingLaunches.delete(leafId)) {
        // 뜨는 동안 닫은 자리: 실행 응답과 같이, 창만 닫은 게 아니면 방금 뜬 세션도 끝낸다(닫힌 터미널의 작업을 남기지 않는다).
        void this.terminateWorkload(workload.workload_id, sessionId);
      }
    }
  }

  /**
   * 스냅샷 다시 받기 안전망: 표본의 revision이 스토어가 쥔 스냅샷보다 앞서면 그사이
   * 이벤트 없이 바뀐 데몬 상태가 있을 수 있다(구 데몬의 자동 양보·정지 등). 예약은
   * 하나로 합치고, 최소 간격(바뀐 것이 없으면 늘어난다)을 지키며, 창이 숨은 동안은
   * 받지 않는다 — 돌아오면 다음 표본이 다시 판단한다. 첫 스냅샷 전(복원 중)은
   * 복원이 받는다.
   */
  private maybeRefetchSnapshot(revision: number): void {
    if (this.disposed || this.snapshotRefetchTimer !== null || this.snapshotRefetchInFlight) return;
    const known = useWorkbenchStore.getState().revision;
    if (known <= 0 || !(revision > known) || documentHidden()) return;
    const wait = Math.max(0, this.lastSnapshotRefetchAt + this.snapshotRefetchDelay - Date.now());
    this.snapshotRefetchTimer = setTimeout(() => {
      this.snapshotRefetchTimer = null;
      void this.refetchSnapshot();
    }, wait);
  }

  private async refetchSnapshot(): Promise<void> {
    if (this.disposed || this.snapshotRefetchInFlight || documentHidden()) return;
    this.snapshotRefetchInFlight = true;
    this.lastSnapshotRefetchAt = Date.now();
    try {
      const snapshot = await this.deps.client.systemSnapshot();
      if (this.disposed) return;
      const before = workloadStateSignature(useWorkbenchStore.getState());
      this.applyLocalSnapshot(snapshot);
      const after = workloadStateSignature(useWorkbenchStore.getState());
      // 받아 봐도 바뀐 것이 없으면(포커스 보고·에이전트 감지로만 오른 revision) 간격을 늘린다.
      this.snapshotRefetchDelay = before === after
        ? Math.min(SNAPSHOT_REFETCH_MAX_MS, this.snapshotRefetchDelay * 2)
        : SNAPSHOT_REFETCH_MIN_MS;
      this.afterWorkloadsChanged(snapshot.workloads);
    } catch {
      // 다음 표본이 다시 판단한다.
    } finally {
      this.snapshotRefetchInFlight = false;
    }
  }

  /** A local refresh must not discard data owned by other daemon connections. */
  /**
   * 세션은 종료 통지로 상한 집계에서 빠지는데, 연결이 끊긴 동안 끝난 창 없는 세션은 통지가 오지 않는다 — 그 호스트에서
   * 다시 읽은 상태가 끝났다고 알려 준 세션을 뺀다. 목록에 없는 세션은 그대로 둔다(방금 시작해 아직 목록에 없을 수 있다).
   */
  private dropFinishedSessions(workloads: readonly WorkloadSummary[], hostId: string): void {
    for (const workload of workloads) {
      const id = workload.session_id;
      if (id && isFinishedWorkload(workload.state) && normalizeHostId(this.sessionHosts.get(id)) === hostId) this.liveSessions.delete(id);
    }
  }

  private applyLocalSnapshot(snapshot: Snapshot): void {
    const state = useWorkbenchStore.getState();
    if (snapshot.revision < state.revision) return;
    this.dropFinishedSessions(snapshot.workloads, "local");
    const remoteWorkloads = state.workloads.filter((workload) =>
      workloadHostId(workload) !== "local");
    this.setHostQueue("local", snapshot.queue);
    state.applySnapshot({
      ...snapshot,
      workloads: [...snapshot.workloads, ...remoteWorkloads],
      queue: [...this.hostQueues.values()].flat(),
    });
  }

  /** 이미 정지돼 있던 작업은 알림 없이 기준으로만 기억한다(앱 복원). */
  private rememberGuardStates(workloads: readonly WorkloadSummary[]): void {
    for (const workload of workloads) {
      if (isFinishedWorkload(workload.state)) continue;
      const hostId = workloadHostId(workload);
      let seen = this.guardSeen.get(hostId);
      if (!seen) this.guardSeen.set(hostId, seen = new Map());
      seen.set(workload.workload_id, workload.guard?.kind === "SUSPENDED" ? workload.guard.since_ms : null);
    }
    this.guardBaselineSet = true;
  }

  /**
   * 자원 가드가 스스로(manual=false) 새로 일시정지한 작업을 알림센터에 올린다 —
   * "재개"·"보호"를 그 자리에서 고를 수 있다(NotificationBell). 같은 정지(since_ms)는
   * 한 번만 알리고, 창이 숨어 있으면 데스크톱 알림도 띄운다(maybeDesktopNotify가 가른다).
   */
  private noticeGuardTransitions(workloads: readonly WorkloadSummary[]): void {
    for (const workload of workloads) {
      const hostId = workloadHostId(workload);
      let seen = this.guardSeen.get(hostId);
      // 끝난 작업은 더 정지될 일이 없다 — 기억에서 지워 기록이 끝없이 늘지 않게 한다.
      if (isFinishedWorkload(workload.state)) {
        seen?.delete(workload.workload_id);
        if (seen?.size === 0) this.guardSeen.delete(hostId);
        continue;
      }
      if (!seen) this.guardSeen.set(hostId, seen = new Map());
      const guard = workload.guard;
      const mark = guard?.kind === "SUSPENDED" ? guard.since_ms : null;
      const known = seen.has(workload.workload_id);
      const previous = known ? seen.get(workload.workload_id) ?? null : null;
      seen.set(workload.workload_id, mark);
      // 복원이 기준을 잡기 전에 처음 본 작업은 기준으로만 삼는다(재시작마다 옛 정지를 알리지 않게).
      if (!known && !this.guardBaselineSet) continue;
      if (guard?.kind !== "SUSPENDED" || guard.manual || mark === previous) continue;
      const pane = Object.values(useWorkbenchStore.getState().panes).find((p) => p.workloadId === workload.workload_id && normalizeHostId(p.hostId) === hostId);
      const sessionId = workload.session_id ?? pane?.sessionId ?? null;
      // 창만 닫아 탭에서 빠진 터미널의 작업도 어느 터미널이었는지(빠지기 직전의 이름으로) 알린다.
      const named = pane ? this.noticeName(pane)
        : (sessionId === null ? null : noticeTerminal(hostId, sessionId)) ?? { name: terminalDisplayTitle(workload.title) };
      const title = t("notifications.resource.suspended", { title: named.name });
      const detail = t(`queue.guard.reason.${guard.reason}`);
      const added = useNotificationStore.getState().push({
        id: hostId === "local" ? `guard:${workload.workload_id}:${guard.since_ms}` : `guard:remote:${JSON.stringify([hostId, workload.workload_id, guard.since_ms])}`,
        kind: "resource",
        title,
        detail,
        at: new Date().toISOString(),
        sessionId,
        terminal: named.terminal,
        workloadId: workload.workload_id,
        hostId,
        acknowledged: false,
      });
      if (added) maybeDesktopNotify(t("notifications.kind.autoSuspended"), `${title} — ${detail}`);
    }
  }

  /**
   * 응답 종료 알림(README의 알림센터 "finished responses"): 보고 있지 않은 터미널의 에이전트가 응답을
   * 마치면 알림센터에 올리고 그 탭에 "확인 필요" 배지를 띄운다 — 창이 숨어 있으면 데스크톱 알림도.
   * 지금 보고 있는 pane(창이 보이고, 터미널 화면이고, 활성 탭)이면 프롬프트가 돌아온 것이 곧 신호라 조용하다.
   * 자동 입력이 겨누는 터미널은 응답 종료가 일상이라 알리지 않고(그쪽 알림이 따로 있다), 아직 와 보지 않은
   * 응답 종료가 있으면 더 쌓지 않는다 — 탭에 다녀오기 전까지 터미널마다 하나다.
   */
  private noticeResponseFinished(pane: PaneMeta, agent: AgentStatus): void {
    const sessionId = pane.sessionId;
    if (!sessionId) return;
    const watching =
      typeof document !== "undefined" && !document.hidden &&
      useWorkbenchStore.getState().page === "terminal" && this.activeTabLeafIds().has(pane.leafId);
    if (watching) return;
    if (paneAutomationSummary(useAutomationStore.getState().rules, sessionId).count > 0) return;
    const notifications = useNotificationStore.getState();
    if (notifications.items.some((item) => item.interventionKind === "stop" && item.sessionId === sessionId && item.awaitingVisit)) return;
    const named = this.noticeName(pane);
    const title = `${agentDisplayName(agent.agent, agent.model, agent.provider)} · ${named.name}`;
    const added = notifications.push({
      id: `stop:${sessionId}:${Date.now()}:${(responseNoticeSeq += 1)}`,
      kind: "intervention",
      interventionKind: "stop",
      title,
      detail: null,
      at: new Date().toISOString(),
      sessionId,
      terminal: named.terminal,
      acknowledged: false,
      awaitingVisit: true,
    });
    if (added) maybeDesktopNotify(t("notifications.kind.stop"), title);
  }

  /**
   * 질문·승인 대기 알림: 보고 있지 않은 터미널의 에이전트가 사람의 답을 기다리기 시작하면 알림센터에 올리고 그
   * 탭에 "확인 필요" 배지를 띄운다 — 창이 숨어 있으면 데스크톱 알림도. Claude는 IYAGI 터미널에서 벨도 알림
   * 시퀀스도 보내지 않아(2.1.346에서 확인), 훅을 등록하지 않으면 다른 탭의 질문을 알릴 길이 없었다. 자동 입력이
   * 겨누는 터미널도 알린다 — "응답이 끝나면" 규칙은 응답 도중의 질문을 보류로 알리지 않는다.
   * mcode는 상태 보고(OSC 7501)로 무엇을 기다리는지(승인·질문·인증)까지 알리므로 그 종류를 싣는다.
   */
  private noticeAgentWaiting(pane: PaneMeta, agent: Pick<AgentStatus, "agent" | "model" | "provider">, kind: "permission" | "question" | "auth" = "question"): void {
    const sessionId = pane.sessionId;
    if (!sessionId || this.lookingAt(pane.leafId)) return;
    const notifications = useNotificationStore.getState();
    // 훅이 먼저 알린 요청을 아직 와 보지 않았으면 더 쌓지 않는다. 응답 종료·벨은 다른 일이라 질문을 막지 않는다.
    if (notifications.items.some((item) => item.sessionId === sessionId && item.awaitingVisit && (item.interventionKind === "permission" || item.interventionKind === "question"))) return;
    const named = this.noticeName(pane);
    const title = `${agentDisplayName(agent.agent, agent.model, agent.provider)} · ${named.name}`;
    const added = notifications.push({
      id: `waiting:${sessionId}:${Date.now()}:${(responseNoticeSeq += 1)}`,
      kind: "intervention",
      interventionKind: kind,
      title,
      detail: null,
      at: new Date().toISOString(),
      sessionId,
      terminal: named.terminal,
      acknowledged: false,
      awaitingVisit: true,
      awaitingAnswer: true,
    });
    if (added) maybeDesktopNotify(t(interventionKindKey(kind)), title);
  }

  /**
   * 알림에 적을 이 터미널의 이름 — 자동 입력 알림과 같은 이름이다(같은 탭·같은 제목이 여럿이면 탭과 순번까지).
   * 제목만 적던 때에는 같은 제목의 두 터미널이 낸 알림이 똑같이 읽혔다. 탭에 놓이지 않은 pane은 제목으로 부른다.
   */
  private noticeName(pane: PaneMeta): NonNullable<ReturnType<typeof noticeTerminal>> {
    return (pane.sessionId == null ? null : placedTerminal(pane.hostId, pane.sessionId))
      ?? { name: terminalDisplayTitle(pane.terminalTitle ?? pane.title) };
  }

  /** 지금 보고 있는 pane인가 — 창이 앞에 있고, 터미널 화면의 활성 탭이며, 최대화한 다른 pane에 가려지지 않았다. */
  private lookingAt(leafId: string): boolean {
    const maximized = useMaximizedPane.getState().leafId;
    return (
      typeof document !== "undefined" && !document.hidden && document.hasFocus() &&
      useWorkbenchStore.getState().page === "terminal" && this.activeTabLeafIds().has(leafId) &&
      (maximized === null || maximized === leafId)
    );
  }

  /**
   * 터미널이 부른다(벨·OSC 9/777 알림 — terminalAttention.ts): 보고 있지 않은 터미널이면 알림센터에 올리고
   * 그 탭에 "확인 필요" 배지를 띄운다 — 창이 숨어 있으면 데스크톱 알림도. 보고 있는 pane(lookingAt)이면
   * 조용하다. 이미 와 보길 기다리는 알림(훅의 승인·응답 종료 포함)이 있는 터미널에는 더 쌓지 않는다 —
   * 벨을 거듭 울려도 탭에 다녀오기 전까지 하나다.
   */
  private noticeTerminalAttention(leafId: string, sessionId: string, message: string | null): void {
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (!pane || pane.sessionId !== sessionId || this.lookingAt(leafId)) return;
    const notifications = useNotificationStore.getState();
    if (notifications.items.some((item) => item.kind === "intervention" && item.sessionId === sessionId && item.awaitingVisit)) return;
    const named = this.noticeName(pane);
    const title = named.name;
    const detail = message ?? t("terminal.bell.detail");
    const added = notifications.push({
      id: `bell:${sessionId}:${Date.now()}:${(responseNoticeSeq += 1)}`,
      kind: "intervention",
      interventionKind: "notification",
      title,
      detail,
      at: new Date().toISOString(),
      sessionId,
      terminal: named.terminal,
      acknowledged: false,
      awaitingVisit: true,
    });
    if (added) maybeDesktopNotify(title, detail);
  }

  /**
   * 개입 신호의 화면 문구. 데몬이 올리는 저장 실패(터미널 기록 `journal_flush_failed`,
   * 감사 원장 `ledger_write_failed`)와 그 예고(`disk_low`, 사유 자리에 남은 크기)만 여기서
   * 언어별로 다시 쓴다 — 데몬은 영어 제목과 사유 원문만 보낸다. 설명은 사유에 붙인다.
   */
  private interventionText(notice: InterventionNotice): { title: string; detail: string | null } {
    const reason = notice.detail ?? "";
    switch (notice.notification_type) {
      case "journal_flush_failed":
        return {
          title: t("notifications.journalFlushFailed.title"),
          detail: t("notifications.journalFlushFailed.detail", { reason }),
        };
      case "ledger_write_failed":
        return {
          title: t("notifications.ledgerWriteFailed.title"),
          detail: t("notifications.ledgerWriteFailed.detail", { reason }),
        };
      case "disk_low":
        return {
          title: t("notifications.diskLow.title"),
          detail: t("monitor.strip.diskLowDetail", { floor: formatGiB(JOURNAL_DISK_FLOOR_BYTES), free: reason }),
        };
      // 스웜 알림의 사유는 "보낸 터미널\n내용" 두 줄이다(데몬 `swarm.rs`의 `notify`).
      case "swarm_edit_busy": {
        const [agent = "", path = ""] = reason.split("\n", 2);
        return {
          title: t("notifications.swarmEditBusy.title"),
          detail: t("notifications.swarmEditBusy.detail", { agent, path }),
        };
      }
      case "swarm_file_edited": {
        const [agent = "", path = ""] = reason.split("\n", 2);
        return {
          title: t("notifications.swarmFileEdited.title"),
          detail: t("notifications.swarmFileEdited.detail", { agent, path }),
        };
      }
      case "swarm_message": {
        const [agent = "", text = ""] = reason.split("\n", 2);
        return {
          title: t("notifications.swarmMessage.title"),
          detail: t("notifications.swarmMessage.detail", { agent, text }),
        };
      }
      default:
        return { title: notice.title, detail: notice.detail ?? null };
    }
  }

  /** 출처 ID가 있는 알림은 그 터미널에만 연결한다. 복원 중에는 pane보다 스냅샷이 먼저 온다. */
  private interventionSession(notice: InterventionNotice): string | null {
    const store = useWorkbenchStore.getState();
    const panes = Object.values(store.panes);
    const pty = notice.pty_session_id;
    if (pty) {
      return store.workloadBySession.has(pty) || panes.some((pane) => pane.sessionId === pty) ? pty : null;
    }
    if (notice.workload_id) {
      return store.workloadById.get(notice.workload_id)?.session_id
        ?? panes.find((pane) => pane.workloadId === notice.workload_id)?.sessionId ?? null;
    }
    const hint = notice.session_hint;
    if (!hint) return null;
    const exact = panes.find((pane) => pane.sessionId === hint);
    if (exact) return exact.sessionId;
    const byAgent = panes.filter((pane) => pane.agent?.session_id === hint);
    const matches = byAgent.length ? byAgent : panes.filter((pane) => pane.cwd === hint);
    return matches.length === 1 ? matches[0].sessionId : null;
  }

  /**
   * 종료 알림(W1-3 조용한 신호의 확장): 관리 작업이 끝났는데 그 pane이
   * 활성 탭에 없으면 알림센터에 한 줄 남긴다. 활성 탭이면 사용자가 보고
   * 있으니 침묵한다.
   */
  private maybeNotifyFinished(workload: {
    workload_id: string;
    state: string;
    title: string;
    mode?: string;
  }): void {
    // 셸(mode="shell") 종료는 일상 동작이다(exit 입력) — 알림센터를 채우지
    // 않는다. 관리 작업(에이전트)의 종료만 알린다(§2.1 조용한 우선).
    if (workload.mode === "shell") return;
    if (!isFinishedWorkload(workload.state as never)) return;
    const state = useWorkbenchStore.getState();
    const hostId = workloadHostId(workload);
    const pane = Object.values(state.panes).find((p) => p.workloadId === workload.workload_id && normalizeHostId(p.hostId) === hostId);
    if (!pane) return; // 화면에 없는 작업은 대기열 drawer의 영역이다
    const tab = state.tabs.find((t) => t.id === state.activeTabId);
    const inActiveTab =
      tab?.kind === "terminal" && tab.root ? listLeaves(tab.root).some((leaf) => leaf.id === pane.leafId) : false;
    if (inActiveTab) return;
    // 작업을 실행할 때의 제목만 적으면 같은 제목의 두 터미널이 똑같이 읽히고, 닫은 뒤에는 어느 것이었는지 남지 않는다.
    const named = this.noticeName(pane);
    useNotificationStore.getState().push({
      id: hostId === "local" ? `finished:${workload.workload_id}:${workload.state}` : `finished:remote:${JSON.stringify([hostId, workload.workload_id, workload.state])}`,
      kind: "workload-finished",
      title: `${named.name} — ${workloadStateText(workload.state as never)}`,
      detail: pane.exit ? null : null,
      at: new Date().toISOString(),
      sessionId: pane.sessionId,
      terminal: named.terminal,
      hostId,
      acknowledged: false,
    });
  }

  /**
   * 저신뢰 패턴 감지(W3-5): opt-in 배지 전용. live 출력만 오고(재생
   * 제외), 쿨다운으로 재발화를 막는다. 데스크톱 알림과 결합하지 않는다.
   */
  private handleOutputText(leafId: string, sessionId: string, text: string): void {
    this.trackMcodeStatus(leafId, sessionId, text);
    if (!usePreferences.getState().interventionTextBadge) return;
    // 문구가 출력 청크 경계를 가로지를 수 있어 직전 꼬리와 이어서 본다.
    const tail = this.patternTails.get(sessionId) ?? "";
    const combined = tail + text;
    this.patternTails.set(
      sessionId,
      combined.length > INTERVENTION_CONTEXT_LENGTH ? combined.slice(-INTERVENTION_CONTEXT_LENGTH) : combined,
    );
    const pattern = detectInterventionPattern(combined);
    if (!pattern) return;
    if (!this.patternCooldown.shouldReport(sessionId, pattern, Date.now())) return;
    useWorkbenchStore.getState().paneInterventionBadge(leafId, true);
  }

  /**
   * mcode 상태줄에서 모델·effort를 읽어 pane에 싣는다(타이틀 표시용).
   *
   * 데몬이 mcode의 모델을 알려 주지 않으므로 화면에 그려진 값을 쓴다 —
   * 개입 배지와 달리 설정과 무관하게 항상 본다. TUI가 프레임마다 다시
   * 그리는 값이라 store는 값이 같으면 구독자를 깨우지 않는다.
   */
  private trackMcodeStatus(leafId: string, sessionId: string, text: string, live = true): void {
    const tail = this.mcodeTails.get(sessionId) ?? "";
    const combined = tail + text;
    this.mcodeTails.set(
      sessionId,
      combined.length > MCODE_STATUS_TAIL ? combined.slice(-MCODE_STATUS_TAIL) : combined,
    );
    // mcode는 상태가 바뀔 때마다 상태 보고(OSC 7501)를 보내고 시작 직후에도
    // 한 번 온다 — 이 세션이 mcode라는 확인 신호로 쓴다(화면을 떠날 때까지 유지).
    if (!this.mcodeSessions.has(sessionId) && reportsMcodeStatusProtocol(combined)) {
      this.mcodeSessions.add(sessionId);
    }
    const store = useWorkbenchStore.getState();
    const pane = store.panes[leafId];
    // 끝난 pane에는 싣지 않는다 — 재생이 끝난 세션의 마지막 프레임이 값을 되살리지 않게.
    if (!pane || pane.phase === "exited") return;
    // 다른 에이전트가 감지된 pane은 그 에이전트의 기록이 정본이다.
    if (pane.agent && pane.agent.agent !== "mcode") return;
    const trusted = this.mcodeSessions.has(sessionId) || pane.agent?.agent === "mcode";
    // 확인 신호가 있으면 대기 중인 스냅샷 값을 싣는다(화면에서 읽은 값이 있으면 그게 이긴다).
    if (trusted) this.applyRestoredMcodeStatus(leafId, sessionId);
    const report = parseMcodeProgramStatus(combined);
    if (report) this.applyMcodeProgramStatus(pane, report, live);
    const status = parseMcodeStatusLine(combined, { trusted });
    if (!status) return;
    store.paneMcodeStatus(leafId, status);
  }

  /**
   * mcode의 상태 보고(OSC 7501)를 마커와 대기 알림에 싣는다. 데몬이 mcode의 상태를
   * 모르기 때문에(레지스트리에 session_status가 없다) 이 자체 보고가 유일한 신호다.
   * 재생(live=false)에서는 마커만 맞춘다 — 지난 기록을 재생할 때마다 알림이 쌓이지 않게.
   */
  private applyMcodeProgramStatus(pane: PaneMeta, report: McodeProgramStatus, live: boolean): void {
    const sessionId = pane.sessionId;
    if (!sessionId) return;
    const previous = this.mcodePrograms.get(sessionId);
    if (previous?.state === report.state && previous.kind === report.kind) return;
    this.mcodePrograms.set(sessionId, report);
    useWorkbenchStore.getState().paneMcodeActivity(
      pane.leafId,
      report.state === "blocked" ? "waiting" : report.state === "working" ? "working" : "idle",
    );
    if (!live) return;
    if (report.state === "blocked") {
      if (previous?.state !== "blocked") this.noticeAgentWaiting(pane, pane.agent ?? { agent: "mcode" }, report.kind ?? "question");
    } else if (previous?.state === "blocked") {
      useNotificationStore.getState().answered(sessionId);
    }
  }

  /**
   * 동적 제목이 비워졌다 — mcode가 화면을 떠났다(종료·일시 중단). 상태줄에서
   * 읽은 값과 mcode 확인을 내린다: 그 뒤에 다른 프로그램이 그린 `✦`를 mcode
   * 것으로 읽지 않게.
   */
  private clearMcodeStatus(leafId: string, sessionId: string | null): void {
    // 꼬리에 남은 이전 상태 보고(OSC 7501)가 신뢰를 되살리지 않게 같이 버린다.
    this.dropMcodeTrust(sessionId);
    useWorkbenchStore.getState().paneMcodeStatus(leafId, null);
    useWorkbenchStore.getState().paneMcodeActivity(leafId, null);
  }

  /** mcode 확인(상태 보고·에이전트 감지)·꼬리·대기 값을 버린다. pane의 값은 건드리지 않는다. */
  private dropMcodeTrust(sessionId: string | null): void {
    if (!sessionId) return;
    this.mcodeSessions.delete(sessionId);
    this.mcodeTails.delete(sessionId);
    this.mcodeRestored.delete(sessionId);
    this.mcodePrograms.delete(sessionId);
  }

  /**
   * 대기 중인 스냅샷 값을 pane에 싣는다 — 이 세션이 mcode로 확인된 경우에만.
   * 확인 전이면 그대로 두고, 다른 에이전트가 잡혔거나 끝난 세션이면 버린다.
   */
  private applyRestoredMcodeStatus(leafId: string, sessionId: string | null): void {
    if (!sessionId) return;
    const restored = this.mcodeRestored.get(sessionId);
    if (!restored) return;
    const pane = useWorkbenchStore.getState().panes[leafId];
    const gone = !pane
      || pane.sessionId !== sessionId
      || pane.phase === "exited"
      || (pane.agent != null && pane.agent.agent !== "mcode");
    if (gone) {
      this.mcodeRestored.delete(sessionId);
      return;
    }
    if (!this.mcodeSessions.has(sessionId) && pane.agent?.agent !== "mcode") return;
    this.mcodeRestored.delete(sessionId);
    useWorkbenchStore.getState().paneMcodeStatus(leafId, restored);
  }

  /** 사용자가 pane을 보면 배지를 끈다(조용한 신호의 확인 동작). */
  clearInterventionBadge(leafId: string): void {
    useWorkbenchStore.getState().paneInterventionBadge(leafId, false);
  }

  /**
   * 자동 감지된 에이전트(에이전트 감시 루프 → WorkloadSummary.agent)를
   * pane으로 내린다. 종료한 세션은 요약이 잔상을 남겨도 배지를 유지하지
   * 않는다(session.exited에서 이미 지웠다).
   */
  private refreshPaneAgents(): void {
    const store = useWorkbenchStore.getState();
    const byHost = new Map<string, Map<string, WorkloadSummary | null>>();
    for (const workload of store.workloads) {
      const hostId = workloadHostId(workload);
      let workloads = byHost.get(hostId);
      if (!workloads) byHost.set(hostId, workloads = new Map());
      workloads.set(workload.workload_id, workloads.has(workload.workload_id) ? null : workload);
    }
    for (const pane of Object.values(store.panes)) {
      if (!pane.workloadId) continue;
      if (pane.phase === "exited" || pane.phase === "failed") continue;
      const next = byHost.get(normalizeHostId(pane.hostId))?.get(pane.workloadId)?.agent ?? null;
      // 값이 같으면 건드리지 않는다 — 참조 비교였을 때는 workload.changed가
      // 올 때마다 모든 pane을 갈아 끼워 header 전부가 다시 그려졌다.
      if (!sameAgentStatus(pane.agent ?? null, next)) {
        if (responseFinished(pane.agent ?? null, next)) this.noticeResponseFinished(pane, next);
        if (startedWaiting(pane.agent ?? null, next)) this.noticeAgentWaiting(pane, next);
        // 감지가 한 틱 빈 것(null)은 답이 아니다 — 다른 상태를 알릴 때만 기다림을 끝낸다.
        if (next && pane.sessionId && agentActivityFromStatus(next.session_status) !== "waiting") {
          useNotificationStore.getState().answered(pane.sessionId);
        }
        store.paneAgent(pane.leafId, next);
        if (next) rememberClaudeProvider(next);
        // mcode가 확인되면 대기 중인 스냅샷 값을 싣고, 감지에서 사라졌으면(제목 비움 없는
        // 강제 종료 포함) 값·신뢰·꼬리를 함께 내린다. 다른 에이전트가 잡히면 mcode 확인만 버린다.
        if (next?.agent === "mcode") {
          this.applyRestoredMcodeStatus(pane.leafId, pane.sessionId);
        } else if (pane.agent?.agent === "mcode") {
          this.clearMcodeStatus(pane.leafId, pane.sessionId);
        } else if (next) {
          this.dropMcodeTrust(pane.sessionId);
        }
      }
      // 배경 tint는 변화 여부와 무관하게 항상 최신으로 맞춘다 — 뷰가 이후에
      // 만들어지는 경우(앱 복원·미뤄진 attach) registry가 저장된 값을 적용한다.
      this.applyPaneBackground(pane.leafId);
    }
  }

  // ------------------------------------------------------------ pane 배경색

  /** tint 혼합의 베이스가 될 현재 테마 배경(전역 적용 전이면 설정에서 계산). */
  private terminalBackgroundBase(): string {
    const applied = this.registry.themeBackground();
    if (applied) return applied;
    return terminalTheme(resolveTheme(usePreferences.getState().theme, systemPrefersLight()))
      .background;
  }

  /**
   * 이 pane의 배경색(사용자 지정 > 에이전트 tint > 테마 기본)을 실제
   * 터미널에 적용한다. pane이 없으면 아무것도 하지 않는다.
   */
  applyPaneBackground(leafId: string): void {
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (!pane) return;
    const color = paneBackgroundColor(
      usePreferences.getState(),
      { custom: pane.backgroundColor ?? null, agent: pane.agent ?? null },
      this.terminalBackgroundBase(),
    );
    this.registry.setBackgroundOverride(pane.viewId, color);
  }

  /** 모든 pane의 배경색을 다시 계산해 적용한다(테마·설정 변경 때). */
  applyAllPaneBackgrounds(): void {
    for (const leafId of Object.keys(useWorkbenchStore.getState().panes)) {
      this.applyPaneBackground(leafId);
    }
  }

  /** 사용자가 pane 배경색을 직접 고른다(null이면 지정 해제 — tint/테마로). */
  setPaneBackgroundColor(leafId: string, color: string | null): void {
    useWorkbenchStore.getState().paneBackgroundColor(leafId, color);
    this.applyPaneBackground(leafId);
  }

  // ------------------------------------------------------------ pane create

  /**
   * 새 터미널 버튼: 빈 탭이면 첫 pane, 아니면 focused pane을 좌우 분할.
   *
   * 반환값은 "pane을 만들었는가"다 — pane/세션 한도·공간 부족으로 거절되면
   * false이고, 그 사유는 splitFocused가 이미 문구로 알린다.
   */
  newTerminal(shell?: ShellSpec, hostId?: string, reserved = false, architecture?: PlacementArchitecture, cpuSlots?: number, requireGpu = false, memoryBytes?: number, diskBytes?: number, transportGeneration?: number): boolean {
    if (architecture && !reserved) return false;
    if (cpuSlots !== undefined && (!reserved || !validPlacementCpuSlots(cpuSlots))) return false;
    if (requireGpu && !reserved) return false;
    if (memoryBytes !== undefined && (!reserved || !validPlacementMemoryBytes(memoryBytes))) return false;
    if (diskBytes !== undefined && (!reserved || !validPlacementMemoryBytes(diskBytes))) return false;
    if (transportGeneration !== undefined && (!reserved || !Number.isSafeInteger(transportGeneration) || transportGeneration < 0)) return false;
    return this.splitFocused(this.newTerminalAxis(), undefined, { shell, hostId, reserved, architecture, cpuSlots, requireGpu, memoryBytes, diskBytes, transportGeneration });
  }

  /**
   * 새 터미널은 좌우로 나누되, 좁아서 좌우로는 안 되고 위아래로는 되면 위아래로 나눈다 —
   * 예전에는 "분할할 공간이 부족합니다"만 알리고 아무것도 열지 않았다. 명시적 분할(⌘D·⇧⌘D)은 그대로다.
   */
  private newTerminalAxis(): "row" | "column" {
    const store = useWorkbenchStore.getState();
    const pane = store.focusedLeafId ? store.panes[store.focusedLeafId] : undefined;
    const size = pane ? this.paneSizes.get(pane.viewId) : undefined;
    return size && !canSplit(size, "row").ok && canSplit(size, "column").ok ? "column" : "row";
  }

  /** 새 탭(팔레트/tab bar +). */
  newTab(): string {
    return this.createTab();
  }

  /**
   * 배치 편집의 "+ 새 그룹": 빈 terminal 탭을 맨 끝에 만들되 보고 있는 탭은 바꾸지 않는다 —
   * 정리하는 중에 돌아갈 자리가 빈 탭으로 바뀌면 안 된다(탭이 하나도 없을 때만 그 탭이 활성).
   */
  newGroup(): string {
    const tabId = this.uuid();
    const store = useWorkbenchStore.getState();
    store.addTab(tabId, t("app.tabTitle", { index: store.tabs.length + 1 }));
    return tabId;
  }

  // ------------------------------------------------- 재배치(04-ui §2-5)
  // 아래 넷은 트리만 옮긴다: 세션·PTY·xterm·pane 메타는 그대로이고, 화면은
  // 탭 전환과 같은 unmount → mount → refit 경로를 탄다. 데몬 호출은 없다.

  /** pane을 다른 탭으로(대상 탭의 초점 pane 옆에 좌우 분할). 상한(10)은 분할과 같은 문구로 거절. */
  movePaneToTab(leafId: string, targetTabId: string): boolean {
    const store = useWorkbenchStore.getState();
    const target = store.tabs.find((tab) => tab.id === targetTabId);
    // mission/agent-view 탭은 pane을 받지 않는다(05 §2) — 대상 목록에도 없다.
    if (!target || target.kind !== "terminal" || !store.panes[leafId]) return false;
    if (!canAddPane(target.root)) {
      this.toast(paneLimitText(MAX_PANES_PER_TAB));
      return false;
    }
    const ok = store.movePaneToTab(leafId, targetTabId, this.uuid());
    if (!ok) this.toast(t("terminal.move.failed"));
    return ok;
  }

  /**
   * pane을 새 탭으로 떼어 낸다. 새 탭 이름은 그 pane의 프로젝트 키(cwd —
   * pwd)의 마지막 조각(겹치면 `-2`, `-3`…) — 재그룹핑이 짓는 이름과 같은 규칙이다. 혼자 있는
   * pane은 이미 탭이므로 문구만 띄운다. atIndex를 주면(끌어 놓기) 그 틈에 새 탭을 둔다.
   */
  detachPaneToNewTab(leafId: string, atIndex?: number): boolean {
    const store = useWorkbenchStore.getState();
    const pane = store.panes[leafId];
    if (!pane) return false;
    const tab = store.tabs.find((candidate) => candidate.kind === "terminal" && findLeaf(candidate.root, leafId) !== null);
    if (!tab || tab.kind !== "terminal" || leafCount(tab.root) <= 1) {
      this.toast(t("terminal.move.alone"));
      return false;
    }
    const key = paneProjectKey(pane);
    const title = key
      ? uniqueTitle(projectTitle(key), store.tabs.map((candidate) => candidate.title))
      : t("app.tabTitle", { index: store.tabs.length + 1 });
    const ok = store.detachPaneToNewTab(leafId, this.uuid(), title, atIndex);
    if (!ok) this.toast(t("terminal.move.failed"));
    return ok;
  }

  /** source 탭의 pane 전부를 target 탭에 합친다(두 트리를 좌우 split 하나로 잇는다). */
  mergeTabs(sourceTabId: string, targetTabId: string): boolean {
    const store = useWorkbenchStore.getState();
    const source = store.tabs.find((tab) => tab.id === sourceTabId);
    const target = store.tabs.find((tab) => tab.id === targetTabId);
    if (!source || !target || source.id === target.id) return false;
    // 합치기는 terminal 탭끼리만 — mission/agent-view 탭에는 합칠 트리가 없다(05 §2).
    if (source.kind !== "terminal" || target.kind !== "terminal") return false;
    if (leafCount(source.root) + leafCount(target.root) > MAX_PANES_PER_TAB) {
      this.toast(paneLimitText(MAX_PANES_PER_TAB));
      return false;
    }
    const ok = store.mergeTabs(sourceTabId, targetTabId, this.uuid());
    if (!ok) this.toast(t("terminal.move.failed"));
    return ok;
  }

  /** 탭을 한 칸 옮긴다(delta ±1). 끝에서는 아무 일도 없다. */
  moveTab(tabId: string, delta: number): void {
    const store = useWorkbenchStore.getState();
    const index = store.tabs.findIndex((tab) => tab.id === tabId);
    if (index < 0) return;
    store.moveTab(tabId, index + delta);
  }

  /** 탭을 지정한 자리로 옮긴다(끌어 놓기 — 인덱스는 store가 범위로 자른다). */
  placeTab(tabId: string, toIndex: number): void {
    useWorkbenchStore.getState().moveTab(tabId, toIndex);
  }

  /**
   * pane을 다른 pane의 가장자리 옆에 놓는다(끌어 놓기). 다른 탭으로 옮길 때만 상한(10)을
   * 분할과 같은 문구로 거절한다 — 같은 탭 안의 재배치는 창 수가 그대로다.
   */
  dockPane(leafId: string, targetLeafId: string, edge: PaneEdge): boolean {
    const store = useWorkbenchStore.getState();
    const holding = (id: string) =>
      store.tabs.find((tab) => tab.kind === "terminal" && findLeaf(tab.root, id) !== null) ?? null;
    const source = holding(leafId);
    const target = holding(targetLeafId);
    if (!source || !target || target.kind !== "terminal" || !store.panes[leafId]) return false;
    if (source.id !== target.id && !canAddPane(target.root)) {
      this.toast(paneLimitText(MAX_PANES_PER_TAB));
      return false;
    }
    const ok = store.dockPane(leafId, targetLeafId, edge, this.uuid());
    if (!ok) this.toast(t("terminal.move.failed"));
    return ok;
  }

  /** 두 pane의 자리를 맞바꾼다(끌어 놓기 — 같은 탭·다른 탭). 창 수가 그대로라 상한과 무관하다. */
  swapPanes(leafId: string, targetLeafId: string): boolean {
    const ok = useWorkbenchStore.getState().swapPanes(leafId, targetLeafId);
    if (!ok) this.toast(t("terminal.move.failed"));
    return ok;
  }

  /**
   * 끌어 놓기로 고른 동작(layoutDrag.resolveLayoutDrop)을 재배치 경로로 보낸다. 메뉴·
   * 팔레트와 같은 메서드를 거치므로 상한·실패 문구도 같다.
   */
  applyLayoutDrop(action: LayoutDropAction): boolean {
    // 지우는 중인 그룹(detach 왕복 대기)에는 넣지도 빼지도 않는다 — 곧 사라질 탭이다.
    if (this.touchesUngroupingTab(action)) {
      this.toast(t("terminal.move.failed"));
      return false;
    }
    switch (action.kind) {
      case "reorder-tab": {
        this.placeTab(action.tabId, action.toIndex);
        // 혼자인 창의 헤더로 끈 경우는 다른 창 동작처럼 그 창을 따라간다 — 끌며 머물러 다른 탭을
        // 열어 두었어도 옮긴 탭이 보이고, 입력이 엉뚱한 셸로 가지 않는다.
        if (action.focusLeafId) {
          const store = useWorkbenchStore.getState();
          store.setActiveTab(action.tabId);
          store.focusPane(action.focusLeafId);
        }
        return true;
      }
      case "merge-tab":
        return this.mergeTabs(action.sourceTabId, action.targetTabId);
      case "move-pane-to-tab":
        return this.movePaneToTab(action.leafId, action.targetTabId);
      case "detach-pane":
        return this.detachPaneToNewTab(action.leafId, action.atIndex ?? undefined);
      case "dock-pane":
        return this.dockPane(action.leafId, action.targetLeafId, action.edge);
      case "swap-panes":
        return this.swapPanes(action.leafId, action.targetLeafId);
      case "attach-session":
        return this.attachSessionAt(action.sessionId, action.workloadId, action.placement);
    }
  }

  /** 레이아웃 드래그 프리뷰(임계값 통과 알림) — LayoutDragLayer가 그린다. */
  layoutDragPreview(_target: { kind: "tab" | "pane"; tabId?: string; leafId?: string }): void {
    void _target;
  }

  /** 레이아웃 드래그 종료 — 실제 재배치는 applyLayoutDrop 경로로 커밋된다. */
  layoutDragEnd(_target: { kind: "tab" | "pane"; tabId?: string; leafId?: string }): void {
    void _target;
  }

  /** 그 끌어 놓기가 지우는 중인 그룹(탭)에서 창을 빼거나 그 그룹에 넣는가. */
  private touchesUngroupingTab(action: LayoutDropAction): boolean {
    if (this.ungroupingTabs.size === 0) return false;
    const tabs = useWorkbenchStore.getState().tabs;
    const holding = (leafId: string) =>
      tabs.find((tab) => tab.kind === "terminal" && findLeaf(tab.root, leafId) !== null)?.id ?? null;
    const involved: Array<string | null> = [];
    switch (action.kind) {
      case "reorder-tab":
        involved.push(action.tabId);
        break;
      case "merge-tab":
        involved.push(action.sourceTabId, action.targetTabId);
        break;
      case "move-pane-to-tab":
        involved.push(holding(action.leafId), action.targetTabId);
        break;
      case "detach-pane":
        involved.push(holding(action.leafId));
        break;
      case "dock-pane":
      case "swap-panes":
        involved.push(holding(action.leafId), holding(action.targetLeafId));
        break;
      case "attach-session":
        if (action.placement.kind === "tab") involved.push(action.placement.tabId);
        else if (action.placement.kind === "beside") involved.push(holding(action.placement.leafId));
        break;
    }
    return involved.some((tabId) => tabId !== null && this.ungroupingTabs.has(tabId));
  }

  /**
   * 배치 편집: 어느 pane에도 붙어 있지 않은 실행 중 세션(창만 닫기·그룹 삭제로 떨어져 나간
   * 터미널)을 지정한 자리에 새 pane으로 붙인다. 세션당 화면은 하나라 이미 붙어 있으면 거절한다
   * (그런 터미널은 목록에서 pane으로 끌려 옮겨진다). 창이 하나 늘어나므로 상한(10)을 본다.
   */
  attachSessionAt(sessionId: string, workloadId: string | null, placement: LayoutPlacement): boolean {
    // 세션당 화면은 하나다: pane 메타뿐 아니라 살아 있는 view 경로(sessionIndex)도 본다. 가리키는 pane이
    // 이미 스토어에 없는 경로는 낡은 것이라 먼저 치운다 — 남겨 두면 그 세션을 영영 다시 붙일 수 없다.
    this.dropStaleSessionRoute(sessionId);
    const store = useWorkbenchStore.getState();
    if (this.sessionIndex.has(sessionId) || Object.values(store.panes).some((pane) => pane.sessionId === sessionId)) {
      this.toast(t("terminal.move.failed"));
      return false;
    }
    if (placement.kind !== "new-tab") {
      const target =
        placement.kind === "tab"
          ? store.tabs.find((tab) => tab.id === placement.tabId)
          : store.tabs.find((tab) => tab.kind === "terminal" && findLeaf(tab.root, placement.leafId) !== null);
      if (target?.kind === "terminal" && !canAddPane(target.root)) {
        this.toast(paneLimitText(MAX_PANES_PER_TAB));
        return false;
      }
    }
    const workload =
      store.workloads.find((candidate) => candidate.session_id === sessionId) ??
      (workloadId ? store.workloads.find((candidate) => candidate.workload_id === workloadId) : undefined);
    const resolvedWorkloadId = workload?.workload_id ?? workloadId;
    const hostId = this.sessionHosts.get(sessionId)
      ?? (resolvedWorkloadId ? this.workloadHosts.get(resolvedWorkloadId) : undefined)
      ?? "local";
    const cwd = workload?.cwd ?? null;
    const leafId = this.uuid();
    const placedTab = store.placeNewPane(
      placement,
      {
        leafId,
        viewId: this.uuid(),
        hostId,
        sessionId,
        workloadId: resolvedWorkloadId,
        title: workload?.title ?? t("terminal.reattach"),
        cwd,
        phase: "replaying",
      },
      {
        splitId: this.uuid(),
        tabId: this.uuid(),
        // 새 그룹 이름은 새 탭으로 분리와 같은 규칙: 그 터미널 경로의 마지막 조각(겹치면 -2, -3…).
        tabTitle: cwd
          ? uniqueTitle(projectTitle(cwd), store.tabs.map((candidate) => candidate.title))
          : t("app.tabTitle", { index: store.tabs.length + 1 }),
      },
    );
    if (!placedTab) {
      this.toast(t("terminal.move.failed"));
      return false;
    }
    void this.attachPane(leafId, sessionId, resolvedWorkloadId);
    return true;
  }

  /**
   * 배치 편집의 그룹 삭제: 탭을 닫되 터미널은 끄지 않는다(창만 닫기) — 세션은 계속 실행되고 배치
   * 안 됨 목록으로 옮겨 가 다시 끌어 넣을 수 있다. mission 계열 탭은 대상이 아니다.
   */
  async ungroupTab(tabId: string): Promise<void> {
    const initial = useWorkbenchStore.getState().tabs.find((candidate) => candidate.id === tabId);
    // 같은 그룹을 두 번 지우지 않는다(detach 왕복을 기다리는 사이 ×를 또 눌러도).
    if (!initial || initial.kind !== "terminal" || this.ungroupingTabs.has(tabId)) return;
    if (listLeaves(initial.root).some((leaf) => this.pendingReservedLaunch(useWorkbenchStore.getState().panes[leaf.id]))) {
      this.toast(t("layoutEditor.groupDeletePending"));
      return;
    }
    this.ungroupingTabs.add(tabId);
    let keptRunning = 0;
    try {
      // detach를 기다리는 사이 이 그룹에 창이 들어올 수 있다(메뉴 경로 등) — 빌 때까지 지금 들어 있는
      // 창을 다시 읽어 창만 닫기로 뗀다. 탭 닫기가 떼지 않은 창을 스토어에서만 지우면 그 view·pipeline이
      // 고아로 남는다. 마지막 확인과 탭 닫기 사이에는 await가 없어 끼어들 틈이 없다.
      const attempted = new Set<string>();
      for (;;) {
        const tab = useWorkbenchStore.getState().tabs.find((candidate) => candidate.id === tabId);
        const pending = tab?.kind === "terminal" ? listLeaves(tab.root).map((leaf) => leaf.id).filter((id) => !attempted.has(id)) : [];
        if (pending.length === 0) break;
        for (const leafId of pending) {
          attempted.add(leafId);
          const now = useWorkbenchStore.getState();
          const current = now.tabs.find((candidate) => candidate.id === tabId);
          // 기다리는 사이 다른 그룹으로 옮겨진 창은 더 이상 이 그룹의 것이 아니다.
          if (current?.kind !== "terminal" || !findLeaf(current.root, leafId)) continue;
          const pane = now.panes[leafId];
          if (pane && this.keepsRunningAfterDetach(pane)) keptRunning += 1;
          await this.closePane(leafId, false);
          const after = useWorkbenchStore.getState();
          const target = after.tabs.find((candidate) => candidate.id === tabId);
          if (pane && after.panes[leafId]?.viewId === pane.viewId && target?.kind === "terminal" && findLeaf(target.root, leafId)) return;
        }
      }
      useWorkbenchStore.getState().closeTab(tabId);
    } finally {
      this.ungroupingTabs.delete(tabId);
    }
    if (keptRunning > 0) this.toast(t("layoutEditor.groupDeleted", { n: keptRunning }));
  }

  /** 그룹 삭제 취소. 이미 폐기한 view 대신 새 view로 같은 세션에 붙인다. */
  restoreLayoutGroup({ tab, index, panes, active, focus }: {
    tab: Extract<TabState, { kind: "terminal" }>; index: number; panes: PaneMeta[];
    active: boolean; focus: string | null;
  }): boolean {
    const state = useWorkbenchStore.getState();
    if (this.disposed || state.tabs.some(t => t.id === tab.id)) return false;
    const placed = new Set(Object.values(state.panes).map(p => p.sessionId));
    if (panes.some(p => !p || state.panes[p.leafId] ||
        (p.sessionId && (placed.has(p.sessionId) || this.sessionIndex.has(p.sessionId))))) {
      this.toast(t("terminal.move.failed"));
      return false;
    }
    const restored = { ...state.panes };
    const rebuild = (node: SplitNode): SplitNode => {
      if (node.kind === "split") return { ...node, first: rebuild(node.first), second: rebuild(node.second) };
      const pane = panes.find(p => p.leafId === node.id)!;
      const viewId = this.uuid();
      const reconnect = pane.sessionId && pane.phase !== "exited";
      restored[node.id] = {
        ...pane, viewId, checkingSession: false, flowBlocked: false,
        ...(reconnect ? { phase: "replaying", error: null } :
          pane.phase === "starting" ? { phase: "failed", error: t("terminal.session.restoreFailed") } : {}),
      };
      return makeLeaf(node.id, viewId, pane.sessionId, pane.hostId);
    };
    const tabs = [...state.tabs];
    tabs.splice(index, 0, { ...tab, root: tab.root && rebuild(tab.root) });
    useWorkbenchStore.setState({
      tabs, panes: restored,
      ...(active || !state.activeTabId ? {
        activeTabId: tab.id,
        focusedLeafId: panes.find(p => p.leafId === focus)?.leafId ?? panes[0]?.leafId ?? null,
      } : {}),
    });
    for (const pane of panes) {
      if (pane.sessionId && pane.phase !== "exited") void this.attachPane(pane.leafId, pane.sessionId, pane.workloadId);
    }
    return true;
  }

  /** 지우는 중인 그룹(탭) — 그 사이 끌어 놓기로 넣거나 빼지 않는다. */
  private readonly ungroupingTabs = new Set<string>();

  /**
   * 창만 닫기로 떼어도 계속 도는 터미널인가: 살아 있는 세션이거나, 아직 세션 없이 시작 중인 실행
   * (시작이 끝나면 떨어져 나간 채 배치 안 됨에 나타난다).
   */
  private keepsRunningAfterDetach(pane: PaneMeta): boolean {
    if (pane.sessionId) return pane.phase !== "exited" && pane.phase !== "failed";
    return pane.phase === "starting";
  }

  /**
   * 스토어에서 이미 사라진 pane을 가리키는 세션 경로를 치운다(작업 공간을 컨트롤러 밖에서 갈아 끼운
   * 경우 등). 그 view의 pipeline·출력 채널·xterm을 버리고 데몬에서도 떼어, 새로 붙는 화면과 한 세션을
   * 두고 다투지 않게 한다.
   */
  private dropStaleSessionRoute(sessionId: string): void {
    const route = this.sessionIndex.get(sessionId);
    if (!route || useWorkbenchStore.getState().panes[route.leafId]) return;
    this.sessionIndex.delete(sessionId);
    this.pipelines.get(route.viewId)?.dispose();
    this.pipelines.delete(route.viewId);
    this.clearUnobservedActivity(sessionId, this.sessionHosts.get(sessionId));
    this.releaseSessionRoute(sessionId, route.viewId);
    void this.detachView(sessionId, route.viewId);
    this.disposeView(route.viewId);
  }

  /**
   * 프로젝트별로 다시 묶기: 계획을 세워 미리보기 대화상자를 연다. 바뀔 것이
   * 없으면(이미 프로젝트별) 문구만 띄운다. 적용은 사용자가 확인한 뒤
   * `applyRegroup`에서 한다.
   */
  regroupByProject(): void {
    const store = useWorkbenchStore.getState();
    const plan = planRegroup(
      { tabs: store.tabs, panes: store.panes, activeTabId: store.activeTabId, focusedLeafId: store.focusedLeafId },
      { noProjectTitle: t("regroup.noProject") },
    );
    if (!plan.changed) {
      this.toast(t("regroup.noChange"));
      return;
    }
    store.openModal({ kind: "regroup", plan });
  }

  /** 미리보기에서 확인한 계획을 적용한다. 그사이 배치가 바뀌었으면 아무것도 바꾸지 않는다. */
  applyRegroup(plan: RegroupPlan): boolean {
    const ok = useWorkbenchStore.getState().applyRegroup(plan, () => this.uuid());
    this.toast(ok ? t("regroup.applied", { n: useWorkbenchStore.getState().tabs.length }) : t("regroup.failed"));
    return ok;
  }

  private createTab(): string {
    const tabId = this.uuid();
    const store = useWorkbenchStore.getState();
    // 가운데 탭을 닫아도 남은 탭의 번호는 바뀌지 않는다.
    const titles = new Set(store.tabs.map(tab => tab.title));
    let index = store.tabs.length + 1;
    let title = t("app.tabTitle", { index });
    while (titles.has(title)) title = t("app.tabTitle", { index: ++index });
    store.addTab(tabId, title);
    store.setActiveTab(tabId);
    return tabId;
  }

  /**
   * Use the same observed-session limit for first panes and splits. Each host's daemon has its own limit,
   * so only the sessions of the host the new terminal starts on count.
   */
  private hasSessionCapacity(hostId: string | undefined): boolean {
    const host = normalizeHostId(hostId);
    let live = 0;
    for (const id of this.liveSessions) if (normalizeHostId(this.sessionHosts.get(id)) === host) live += 1;
    // 아직 시작 중인 자리도 센다(데몬도 그렇게 센다) — 세지 않으면 잇달아 연 터미널이 모두 통과해 초과분을 데몬이 거절한다.
    const panes = useWorkbenchStore.getState().panes;
    for (const pane of Object.values(panes)) {
      if (pane.phase === "starting" && !pane.sessionId && normalizeHostId(pane.hostId) === host) live += 1;
    }
    // 시작 중에 닫은 창의 요청은 취소되지 않는다 — 응답이 와서 세션을 끝내거나 남길 때까지 그 호스트의 자리다.
    for (const [leafId, launchHost] of this.launchesInFlight) if (launchHost === host && !panes[leafId]) live += 1;
    if (live < SESSIONS_LIMIT) return true;
    const text = t("terminal.session.limit", { count: SESSIONS_LIMIT });
    // 상한은 호스트마다 센다 — 다른 호스트의 상한이면 그 이름을 붙인다(이름이 없으면 이 컴퓨터의 일로 읽힌다).
    const name = host === "local" ? null : this.deps.hosts?.hosts().find((item) => item.host_id === host)?.name ?? host.slice(0, 8);
    this.toast(name === null ? text : `${name} · ${text}`);
    return false;
  }

  /**
   * cwd를 주면 그 경로에서 시작한다(에이전트 세션 재개 — 04-ui §5).
   * 첫 pane도 분할과 같은 세션 한도를 따른다. `deferLaunch`면 자리만 만든다(시작 줄이 띄운다).
   */
  createFirstPane(tabId: string, cwd?: string, options: PaneLaunchOptions = {}): boolean {
    if (options.requireGpu && !options.reserved) return false;
    if (options.architecture && !options.reserved) return false;
    if (options.cpuSlots !== undefined && (!options.reserved || !validPlacementCpuSlots(options.cpuSlots))) return false;
    if (options.memoryBytes !== undefined && (!options.reserved || !validPlacementMemoryBytes(options.memoryBytes))) return false;
    if (options.diskBytes !== undefined && (!options.reserved || !validPlacementMemoryBytes(options.diskBytes))) return false;
    const focusedHost = useWorkbenchStore.getState().focusedLeafId;
    const hostId = options.hostId ?? useWorkbenchStore.getState().panes[focusedHost ?? ""]?.hostId ?? "local";
    if (!this.hasSessionCapacity(hostId)) return false;
    const leafId = this.uuid();
    const viewId = this.uuid();
    const root = makeLeaf(leafId, viewId, null, hostId);
    useWorkbenchStore.setState((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId && t.kind === "terminal" ? { ...t, root } : t)),
      panes: {
        ...s.panes,
        [leafId]: {
          leafId,
          viewId,
          hostId,
          ...(options.reserved ? { reservedPlacement: true } : {}),
          ...(options.architecture ? { reservedArchitecture: options.architecture } : {}),
          ...(options.cpuSlots !== undefined ? { reservedCpuSlots: options.cpuSlots } : {}),
          ...(options.requireGpu ? { reservedGpu: true } : {}),
          ...(options.memoryBytes !== undefined ? { reservedMemoryBytes: options.memoryBytes } : {}),
          ...(options.diskBytes !== undefined ? { reservedDiskBytes: options.diskBytes } : {}),
          sessionId: null,
          workloadId: null,
          title: options.shell?.label || t("terminal.newTerminal"),
          cwd: cwd ?? null,
          phase: "starting",
          error: null,
          usage: null,
          flowBlocked: false,
          relief: PANE_RELIEF_NONE,
          protected: false,
        },
      },
      focusedLeafId: leafId,
    }));
    if (!options.deferLaunch) void this.launchShell(leafId, cwd ?? (hostId === "local" ? this.pickCwd(null) : ""), { shell: options.shell, transportGeneration: options.transportGeneration });
    return true;
  }

  /** 시작 cwd: 신뢰 cwd → 프로젝트 root → 사용자 home (04-ui §2-4). */
  private pickCwd(trustedCwd: string | null): string {
    // 저장된 레이아웃의 옛 값·WSL의 POSIX 경로 등 이 플랫폼에서 못 쓰는
    // cwd는 버리고 다음 후보로 간다(데몬이 거절해 pane이 실패하는 대신).
    const usable = trustedCwd ? acceptReportedCwd(trustedCwd, this.deps.platform) : null;
    return usable ?? this.config.projectRoot ?? this.config.home;
  }

  /**
   * 시작 cwd 후보를 앞선 순서대로(중복 없이): 이 플랫폼에서 쓸 수 있는 선호 경로마다
   * 그 경로 → 가까운 상위 경로들, 그다음 프로젝트 root(→ 상위) → 사용자 home →
   * 파일시스템 뿌리. 첫 값은 `pickCwd(preferred[0])`와 같다 — 나머지는 그 경로를
   * 쓸 수 없을 때(CWD_UNAVAILABLE) 이어서 시도한다. 뿌리는 늘 있으므로 마지막 자리다.
   */
  private cwdCandidates(...preferred: Array<string | null | undefined>): string[] {
    const platform = this.deps.platform;
    const candidates: string[] = [];
    const add = (cwd: string | null | undefined): void => {
      if (cwd && !candidates.includes(cwd)) candidates.push(cwd);
    };
    const accepted = preferred.map(cwd => (cwd ? acceptReportedCwd(cwd, platform) : null));
    for (const cwd of [...accepted, this.config.projectRoot]) {
      if (!cwd) continue;
      add(cwd);
      ancestorDirs(cwd, platform).forEach(add);
    }
    add(this.config.home);
    add(filesystemRoot(this.config.home, platform));
    return candidates;
  }

  /** 이 view xterm의 지금 격자(데몬 허용 범위일 때만). */
  /**
   * 새 pane의 첫 PTY 크기: 터미널이 mount되어 host를 잴 수 있으면 그 격자
   * (registry가 붙기 전 fit에서 xterm에도 곧바로 맞춘다), 아니면 프레임을
   * 몇 번 기다린 뒤 다시 본다. rAF가 없는 환경(node 시험)이나 끝내 재지
   * 못하면 터미널의 현재 격자(없으면 null → 80×24, 붙은 뒤 fit이 맞춘다).
   */
  private async measuredGrid(viewId: string): Promise<{ cols: number; rows: number } | null> {
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : null;
    for (let frame = 0; ; frame += 1) {
      const entry = this.deps.registry.get(viewId);
      const measured = typeof entry?.measure === "function" ? entry.measure() : null;
      if (measured) return measured;
      if (!raf || frame >= LAUNCH_MEASURE_FRAMES || this.disposed) return this.terminalGrid(viewId);
      await new Promise<void>((resolve) => raf(() => resolve()));
    }
  }

  private terminalGrid(viewId: string): { cols: number; rows: number } | null {
    const terminal = this.deps.registry.get(viewId)?.terminal as { cols?: number; rows?: number } | undefined;
    const fits = (n: number | undefined): n is number => Number.isInteger(n) && n! >= 2 && n! <= 1000;
    return terminal && fits(terminal.cols) && fits(terminal.rows) ? { cols: terminal.cols, rows: terminal.rows } : null;
  }

  /** 새 작업의 기본 cwd(퀵스타트 카드 등 UI가 묻는 용도). */
  defaultCwd(): string {
    return this.pickCwd(null);
  }

  /**
   * cwd를 주면 새 pane은 그 경로에서 시작한다(에이전트 세션 재개).
   * 반환값은 "pane을 만들었는가" — 거절 사유는 한도·공간 문구로 알린다.
   * `deferLaunch`면 자리만 만든다(시작 줄이 띄운다).
   */
  splitFocused(axis: "row" | "column", cwdOverride?: string, options: PaneLaunchOptions = {}): boolean {
    if (options.requireGpu && !options.reserved) return false;
    if (options.architecture && !options.reserved) return false;
    if (options.cpuSlots !== undefined && (!options.reserved || !validPlacementCpuSlots(options.cpuSlots))) return false;
    if (options.memoryBytes !== undefined && (!options.reserved || !validPlacementMemoryBytes(options.memoryBytes))) return false;
    if (options.diskBytes !== undefined && (!options.reserved || !validPlacementMemoryBytes(options.diskBytes))) return false;
    const store = useWorkbenchStore.getState();
    const tab = store.tabs.find((t) => t.id === store.activeTabId);
    // mission 탭 활성 중 분할은 새 terminal 탭의 첫 pane이 된다(05 §2).
    if (!tab || tab.kind !== "terminal" || !tab.root) {
      // Check before creating a new tab so a rejected launch leaves no orphan tab.
      if (!this.hasSessionCapacity(options.hostId ?? store.panes[store.focusedLeafId ?? ""]?.hostId)) return false;
      return this.createFirstPane(tab?.kind === "terminal" ? tab.id : this.createTab(), cwdOverride, options);
    }
    const focusedLeafId = store.focusedLeafId && store.panes[store.focusedLeafId] ? store.focusedLeafId : null;
    if (!focusedLeafId) return false;
    if (!canAddPane(tab.root)) {
      this.toast(paneLimitText(MAX_PANES_PER_TAB));
      return false;
    }
    if (!this.hasSessionCapacity(options.hostId ?? store.panes[focusedLeafId].hostId)) return false;
    const size = this.paneSizes.get(store.panes[focusedLeafId].viewId) ?? { width: 1e6, height: 1e6 };
    const check = canSplit(size, axis);
    if (!check.ok) {
      this.toast(splitNoSpaceText());
      return false;
    }
    const leafId = this.uuid();
    const viewId = this.uuid();
    const source = store.panes[focusedLeafId];
    const hostId = options.hostId ?? source.hostId ?? "local";
    const inheritedCwd = hostId === normalizeHostId(source.hostId) ? source.cwd : null;
    const cwd = cwdOverride ?? (hostId === "local" ? this.pickCwd(inheritedCwd) : "");
    const ok = useWorkbenchStore.getState().applySplit(
      tab.id,
      focusedLeafId,
      { leafId, viewId, hostId, sessionId: null, title: t("terminal.newTerminal"), cwd },
      this.uuid(),
      axis,
    );
    if (!ok) return false;
    if (options.reserved) useWorkbenchStore.setState((s) => ({
      panes: { ...s.panes, [leafId]: { ...s.panes[leafId], reservedPlacement: true, ...(options.architecture ? { reservedArchitecture: options.architecture } : {}), ...(options.cpuSlots !== undefined ? { reservedCpuSlots: options.cpuSlots } : {}), ...(options.requireGpu ? { reservedGpu: true } : {}), ...(options.memoryBytes !== undefined ? { reservedMemoryBytes: options.memoryBytes } : {}), ...(options.diskBytes !== undefined ? { reservedDiskBytes: options.diskBytes } : {}) } },
    }));
    if (!options.deferLaunch) void this.launchShell(leafId, cwd, {
      shell: options.shell,
      transportGeneration: options.transportGeneration,
      remoteSplitCwd: !options.reserved && cwdOverride === undefined ? inheritedCwd : null,
    });
    return true;
  }

  // ------------------------------------------------------------- launching

  /**
   * 일반 셸·셸 프로필은 열리는 쪽으로 버틴다(04-ui §2-4):
   *  - 시작 경로를 쓸 수 없으면(CWD_UNAVAILABLE — 지운 디렉터리, 빠진 디스크, 권한 없음)
   *    가까운 상위 경로 → 프로젝트 root → home → 뿌리 순으로 연다. `fallbackCwds`를
   *    주면 그 목록을 쓴다(끝난 창을 이을 때 처음 실행한 경로를 끼워 넣는다).
   *  - 셸 실행 파일이 없거나(PROGRAM_NOT_FOUND) PTY를 띄우지 못하면(SPAWN_FAILED)
   *    플랫폼 기본 셸 → /bin/sh로 바꿔 연다.
   * 바꿔 열었으면 무엇을 바꿨는지 알린다. 에이전트 대화 재개(`agent`가 붙은 셸)는 대화가
   * 그 경로·그 CLI에 묶여 있어 바꿔 열지 않고, 사유를 남겨 "새 셸"로 잇게 한다.
   * `grid`: 이미 그려진 화면에서 잇는 PTY의 첫 크기(없으면 80×24 뒤 fit이 맞춘다).
   * `shell`: 이 창을 열 때 고른 셸 또는 재개할 에이전트의 실행 명세.
   */
  private async launchShell(
    leafId: string,
    cwd: string,
    options: {
      fallbackCwds?: readonly string[];
      /** 원격 작업 경로는 대상 호스트의 OS를 확인한 뒤 판정한다. */
      remoteSplitCwd?: string | null;
      retryRequest?: LaunchRequest;
      grid?: { cols: number; rows: number } | null;
      shell?: ShellSpec;
      transportGeneration?: number;
      /** 대화가 돌던 제공자로 열 수 없어 설정의 라우팅으로 다시 시도한다. */
      followClaudeSetting?: boolean;
    } = {},
  ): Promise<void> {
    const store = useWorkbenchStore.getState();
    const pane = store.panes[leafId];
    if (!pane) return;
    const reserved = pane.reservedPlacement === true;
    const gpu = pane.reservedGpu === true;
    if (gpu && !reserved) {
      useWorkbenchStore.getState().panePhase(leafId, "failed", "Invalid GPU reservation");
      return;
    }
    if (pane.reservedMemoryBytes !== undefined && (!reserved || !validPlacementMemoryBytes(pane.reservedMemoryBytes))) {
      useWorkbenchStore.getState().panePhase(leafId, "failed", "Invalid reserved memory");
      return;
    }
    if (pane.reservedDiskBytes !== undefined && (!reserved || !validPlacementMemoryBytes(pane.reservedDiskBytes))) {
      useWorkbenchStore.getState().panePhase(leafId, "failed", "Invalid reserved journal disk space");
      return;
    }
    const architecture = pane.reservedArchitecture;
    if (pane.reservedCpuSlots !== undefined && (!reserved || !validPlacementCpuSlots(pane.reservedCpuSlots))) {
      useWorkbenchStore.getState().panePhase(leafId, "failed", "Invalid reserved CPU slots");
      return;
    }
    const remote = normalizeHostId(pane.hostId) !== "local";
    let launchClient: DaemonClient | undefined;
    if (reserved || remote) {
      try {
        launchClient = this.clientForHost(pane.hostId);
      } catch (error) {
        useWorkbenchStore.getState().panePhase(leafId, "failed", errorMessage(error, t("terminal.session.launchFailed")));
        return;
      }
    }
    // 같은 JS 클라이언트가 재등록된 호스트로 요청을 전달할 수 있다.
    const registration = () => remote ? this.deps.hosts?.registrationToken?.(normalizeHostId(pane.hostId)) : undefined;
    const originalRegistration = registration();
    const launchClientCurrent = () => {
      try { return !launchClient || (registration() === originalRegistration && this.clientForHost(pane.hostId) === launchClient); }
      catch { return false; }
    };
    const canReplayReservedLaunch = async () => {
      if (this.disposed || useWorkbenchStore.getState().panes[leafId]?.viewId !== pane.viewId || !launchClientCurrent()) return false;
      // A remote client object can outlive its connection. Without the
      // selected generation, the request may reach a different daemon's
      // idempotency ledger after the original reply was lost.
      if (options.transportGeneration === undefined) return !remote;
      try {
        const status = await placementTransportStatus(launchClient!);
        return !this.disposed && useWorkbenchStore.getState().panes[leafId]?.viewId === pane.viewId &&
          launchClientCurrent() && status.generation === options.transportGeneration && placementTransportReady(status);
      } catch { return false; }
    };
    let platform = this.deps.platform;
    let remoteHome: string | null = null;
    const shellClient = launchClient ?? this.deps.client;
    if (remote) {
      try {
        const info = await shellClient.hostInfo?.();
        if (!launchClientCurrent()) throw new Error("Host changed before shell launch");
        if (!info) throw new Error("host.info unavailable");
        platform = hostPlatform(info.os);
        this.hostPlatforms.set(normalizeHostId(pane.hostId), platform);
        remoteHome = info.home_dir;
        if (!cwd && options.remoteSplitCwd) cwd = acceptReportedCwd(options.remoteSplitCwd, platform) ?? "";
        if (!cwd) {
          if (!info.home_dir) throw new Error("Host home directory unavailable");
          cwd = info.home_dir;
        }
        useWorkbenchStore.setState((state) => ({
          panes: state.panes[leafId]?.viewId === pane.viewId
            ? { ...state.panes, [leafId]: { ...state.panes[leafId], homeDir: info.home_dir } }
            : state.panes,
        }));
        if (useWorkbenchStore.getState().panes[leafId]?.viewId !== pane.viewId) return;
      } catch (error) {
        useWorkbenchStore.getState().panePhase(leafId, "failed", errorMessage(error, t("terminal.session.launchFailed")));
        return;
      }
    }
    if (!launchClientCurrent()) {
      useWorkbenchStore.getState().panePhase(leafId, "failed", "Host changed before shell launch");
      return;
    }
    const shell: ShellSpec = options.shell ?? (remote ? undefined : this.deps.resolveShell?.()) ?? {
      program: defaultShellProgram(platform),
      argv: defaultShellArgv(platform),
      label: t("terminal.fallbackShell"),
    };
    const resuming = shell.agent !== undefined;
    const fallbackCwds = resuming ? [] : options.fallbackCwds ?? (remote
      ? [...new Set([...ancestorDirs(cwd, platform), remoteHome, filesystemRoot(cwd, platform)])].filter((c): c is string => c !== null && c !== cwd)
      : this.cwdCandidates(cwd).filter(c => c !== cwd));
    const shells = resuming ? [shell] : this.shellCandidates(shell, platform);
    // 새 pane의 PTY는 처음부터 창 크기로 연다: pane이 mount되어 격자를 재기까지
    // 한두 프레임 기다린다 — 80×24로 열렸다가 붙은 뒤 fit으로 펴지는 왕복을 없앤다.
    const grid = options.grid ?? (await this.measuredGrid(pane.viewId));
    if (options.transportGeneration !== undefined) {
      try {
        if (!launchClient) throw new Error("Reserved host is unavailable");
        const status = await placementTransportStatus(launchClient);
        if (this.disposed || useWorkbenchStore.getState().panes[leafId]?.viewId !== pane.viewId) return;
        if (!launchClientCurrent() || status.generation !== options.transportGeneration || !placementTransportReady(status)) {
          throw new RpcClientError("INVALID_STATE", "Host transport changed before reserved shell launch", false, { reason_code: "connection_changed" });
        }
      } catch (error) {
        if (!this.disposed && useWorkbenchStore.getState().panes[leafId]?.viewId === pane.viewId) useWorkbenchStore.getState().panePhase(leafId, "failed", reservedPlacementFailureMessage(error) || errorMessage(error, t("terminal.session.launchFailed")));
        return;
      }
    }
    const request: LaunchRequest = options.retryRequest ?? {
      request_id: this.uuid(),
      profile_id: "shell",
      cwd,
      ...cleanShellCommand(platform, shell),
      env_overrides: shell?.agent ? {} : safeEnvironment(pane.environment),
      mode: "shell",
      executor: { kind: "local" },
      cols: grid?.cols ?? 80,
      rows: grid?.rows ?? 24,
      priority: 1,
      policy: { ...defaultShellPolicy(), cpu_slots: reserved ? pane.reservedCpuSlots ?? SHELL_CPU_SLOTS : SHELL_CPU_SLOTS, reservation_bytes: String(reserved ? pane.reservedMemoryBytes ?? SHELL_RESERVATION_BYTES : SHELL_RESERVATION_BYTES) },
    };
    // Claude 재개만 제공자 라우팅 대상이다(일반 셸·셸 프로필은 아니다). 선택자만
    // 실린다 — 키는 데몬이 실행 시점에 넣으므로 요청·지문·제목에 남지 않는다.
    // 대화가 돌던 제공자를 알면 설정보다 앞선다(claudeProviderMemory).
    const ownProvider = shell.agent === "claude" && pane.resume && !options.followClaudeSetting
      ? rememberedClaudeProvider(pane.resume.agentSessionId)
      : null;
    if (shell.agent === "claude") {
      const prefs = usePreferences.getState();
      const routing = claudeProviderFor(
        "claude",
        ownProvider ? { ...prefs, claudeProvider: ownProvider } : prefs,
        useWorkbenchStore.getState().claudeProviderRouting,
        useWorkbenchStore.getState().claudeMinimaxRouting,
      );
      if (!routing.ok) {
        if (ownProvider) return this.launchShell(leafId, cwd, { ...options, followClaudeSetting: true });
        // 구 데몬은 claude_provider를 모른다 — Anthropic으로 조용히 떨어지지
        // 않고 거절한다(사용자는 GLM으로 도는 줄 알고 Anthropic 사용량을 쓴다).
        this.detachedPendingLaunches.delete(leafId);
        const message = t(CLAUDE_PROVIDER_DAEMON_OUTDATED_KEY);
        useWorkbenchStore.getState().panePhase(leafId, "failed", message);
        this.toast(message);
        return;
      }
      if (routing.provider) request.claude_provider = routing.provider;
    }
    if (reserved) {
      const current = useWorkbenchStore.getState().panes[leafId];
      if (!current || current.viewId !== pane.viewId) return;
      useWorkbenchStore.setState((state) => ({
        panes: { ...state.panes, [leafId]: { ...state.panes[leafId], reservedLaunchUncertain: true } },
      }));
      // Persist before the side effect so a lost reply cannot be retried
      // after an app restart. A failed save means we must not start it.
      retryWorkspaceSave(useWorkbenchStore.getState());
      if (getWorkspaceSaveIssue() !== null) {
        useWorkbenchStore.setState((state) => {
          const current = state.panes[leafId];
          return current?.viewId === pane.viewId
            ? { panes: { ...state.panes, [leafId]: { ...current, reservedLaunchUncertain: false } } }
            : state;
        });
        useWorkbenchStore.getState().panePhase(leafId, "failed", "Cannot safely start a reserved shell: workspace storage is unavailable");
        return;
      }
    }
    const target: ShellLaunchTarget = { client: shellClient, isCurrent: launchClientCurrent, canReplay: canReplayReservedLaunch };
    this.launchesInFlight.set(leafId, normalizeHostId(pane.hostId));
    try {
      const launched = await this.launchWithFallbacks(request, shells, fallbackCwds, pane.hostId, platform, reserved, architecture, gpu, pane.reservedDiskBytes, target, options.transportGeneration).catch(async (error) => {
        // A Windows installer can move a previously recorded native executable during an upgrade.
        const resume = pane.resume;
        if (remote || platform !== "windows" || !resuming || !resume || resume.program !== shell.program ||
          !(error instanceof RpcClientError && error.code === "PROGRAM_NOT_FOUND")) throw error;
        const replacement = await this.agentResumeShell({ ...resume, program: null });
        if (!replacement || replacement.program === shell.program || this.disposed ||
          useWorkbenchStore.getState().panes[leafId]?.viewId !== pane.viewId) throw error;
        return this.launchWithFallbacks({
          ...request, request_id: this.uuid(), ...cleanShellCommand(platform, replacement),
        }, [replacement], [], pane.hostId, platform, reserved, architecture, gpu, pane.reservedDiskBytes, target, options.transportGeneration);
      });
      const { outcome } = launched;
      if (!launchClientCurrent()) {
        if (reserved) throw new ReservedLaunchUncertainError("Host changed while the reserved shell was starting; launch outcome is unknown");
        throw new Error("Host changed while the shell was starting; launch outcome is unknown");
      }
      if (reserved && (!outcome || typeof outcome.workload_id !== "string" || !outcome.workload_id)) {
        throw new ReservedLaunchUncertainError();
      }
      // A duplicate request can observe its original launch before it finishes.
      // Do not cancel a valid in-flight workload merely because it is not ready.
      if (reserved && (outcome.state === "QUEUED" || outcome.state === "STARTING")) {
        throw new ReservedLaunchUncertainError();
      }
      if (reserved && (outcome.state !== "RUNNING" || typeof outcome.session_id !== "string" || !outcome.session_id ||
          outcome.effective_policy?.reservation_bytes !== request.policy.reservation_bytes ||
          outcome.effective_policy?.cpu_slots !== request.policy.cpu_slots ||
          (pane.reservedDiskBytes !== undefined && (outcome.disk_reservation?.bytes !== String(pane.reservedDiskBytes) ||
            !validJournalMount(outcome.disk_reservation?.mount))) ||
          (gpu && (typeof outcome.gpu_device_id !== "string" || !outcome.gpu_device_id.trim() ||
            outcome.gpu_device_id.includes("\0"))))) {
        let cancelTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            launchClient!.workloadCancel({ request_id: this.uuid(), workload_id: outcome.workload_id }),
            new Promise<never>((_, reject) => {
              cancelTimer = setTimeout(() => reject(new Error("Reservation cancellation timed out")), RESERVED_CANCEL_TIMEOUT_MS);
            }),
          ]);
        } catch {
          throw new ReservedLaunchUncertainError("Reserved shell response did not match the requested resources; cancellation outcome is unknown");
        } finally {
          if (cancelTimer !== undefined) clearTimeout(cancelTimer);
        }
        throw new ReservedLaunchUncertainError("Reserved shell response did not match the requested resources; cancellation was requested but the outcome is unknown");
      }
      if (!outcome.session_id) throw new Error(t("terminal.session.notCreated"));
      this.workloadHosts.set(outcome.workload_id, normalizeHostId(pane.hostId));
      this.sessionHosts.set(outcome.session_id, normalizeHostId(pane.hostId));
      if (!useWorkbenchStore.getState().panes[leafId]) {
        if (this.detachedPendingLaunches.delete(leafId)) {
          this.workloadSession.set(outcome.workload_id, outcome.session_id);
          this.liveSessions.add(outcome.session_id);
          this.launchesInFlight.delete(leafId);
          return;
        }
        // 시작하는 동안 pane이 닫혔다 — 방금 생긴 session도 같이 끝낸다
        // (닫힌 터미널의 작업을 daemon에 남기지 않는다).
        // 다른 호스트에 같은 작업 ID가 있어도 방금 실행한 클라이언트는 확인돼 있다.
        // 끝내는 동안에도 세션은 데몬에 있다 — 창만 닫은 것처럼 먼저 적어 둔다. 받아들여진 종료 요청과 종료 통지(session.exited)가
        // 지우고, 요청이 실패해 세션이 남으면 그 호스트의 자리로 계속 세며 다시 붙이거나 끝낼 수 있다. 실패한 뒤에 적으면
        // 통지가 실패 응답보다 먼저 온 세션이 뒤늦게 적혀 자리가 돌아오지 않는다.
        this.workloadSession.set(outcome.workload_id, outcome.session_id);
        this.liveSessions.add(outcome.session_id);
        this.launchesInFlight.delete(leafId);
        const ended = await this.terminateWorkload(outcome.workload_id, outcome.session_id, false, shellClient);
        // 통지 없이 끝난 것으로만 알려진 작업도 자리를 쥐지 않는다.
        if (!ended && useWorkbenchStore.getState().workloads.some(w => w.workload_id === outcome.workload_id && isFinishedWorkload(w.state))) {
          this.workloadSession.delete(outcome.workload_id);
          this.liveSessions.delete(outcome.session_id);
        }
        return;
      }
      useWorkbenchStore.getState().paneSessionAssigned(leafId, outcome.session_id, outcome.workload_id);
      // Record the renderer defaults set by term-pty plus explicit, safe
      // overrides. Never inspect the daemon process environment or shell output.
      if (reserved || this.projects) useWorkbenchStore.setState((state) => {
        const current = state.panes[leafId];
        return current?.viewId === pane.viewId
          ? { panes: { ...state.panes, [leafId]: { ...current,
            ...(reserved ? { reservedLaunchUncertain: false } : {}),
            ...(this.projects && !resuming ? { environment: {
              TERM: "xterm-256color", COLORTERM: "truecolor", ...safeEnvironment(request.env_overrides),
            } } : {}),
          } } }
          : state;
      });
      // 끝난 작업을 되살리는 실행이면 이 새 작업이 그 작업을 이어받는다(최근 종료에서 빠진다).
      const recoveredFrom = this.recoveryOrigins.get(leafId);
      if (recoveredFrom !== undefined) {
        this.recoveryOrigins.delete(leafId);
        useWorkbenchStore.getState().markWorkloadRecovered(recoveredFrom, outcome.workload_id, pane.hostId);
      }
      useWorkbenchStore.getState().paneTitle(leafId, launched.shell.label, launched.cwd);
      // 대체 경로·셸로 열었으면 알린다 — 헤더만 바뀌면 왜 다른 곳·다른 셸로 열렸는지 모른다.
      const notices: string[] = [];
      if (launched.cwd !== cwd) {
        const key = launched.cwdReason === "cwd_permission_denied"
          ? "terminal.session.cwdFallbackDenied"
          : "terminal.session.cwdFallback";
        notices.push(t(key, { from: cwd, cwd: launched.cwd }));
      }
      if (launched.shell !== shell) {
        // 이름이 같으면("zsh" → "zsh": Homebrew zsh가 사라져 /bin/zsh로) 경로로 보여 준다 —
        // 같은 이름 두 개로는 무엇이 바뀌었는지 알 수 없다.
        const sameLabel = launched.shell.label === shell.label;
        notices.push(t("terminal.session.shellFallback", {
          shell: sameLabel ? shell.program : shell.label,
          fallback: sameLabel ? launched.shell.program : launched.shell.label,
        }));
      }
      if (notices.length > 0) this.toast(notices.join(" · "));
      this.workloadSession.set(outcome.workload_id, outcome.session_id);
      this.liveSessions.add(outcome.session_id);
      this.launchesInFlight.delete(leafId);
      await this.attachPane(leafId, outcome.session_id);
    } catch (error) {
      this.detachedPendingLaunches.delete(leafId);
      this.launchesInFlight.delete(leafId);
      // 로컬 셸의 응답만 유실됐을 수 있다. 대체 셸·경로까지 실제 전송한 요청 그대로 재시도해야
      // 데몬이 같은 request_id로 이미 생성한 세션을 돌려준다.
      const retry = !remote && error instanceof RpcClientError &&
        (error.code === "DAEMON_UNAVAILABLE" || (error.code === "BUSY" && error.details?.reason_code === "rpc_deadline"))
        ? target.lastAttempt : undefined;
      if ((options.shell || retry) && !resuming && !reserved && !this.disposed && launchClientCurrent()) {
        const current = useWorkbenchStore.getState().panes[leafId];
        if (current?.viewId === pane.viewId && !current.sessionId) {
          this.retryShellByView.set(pane.viewId, { shell: retry?.shell ?? shell, client: shellClient, request: retry?.request });
        }
      }
      // 앱에 키가 없는 등으로 그 제공자로 라우팅할 수 없으면 설정을 따른다 — 사용자가 자기
      // 환경 변수로 붙인 GLM 대화는 앱 키 없이 돌고 있었으므로 라우팅 없이 열어야 한다.
      if (ownProvider && launchClientCurrent() && claudeProviderErrorMessage(error) !== null) {
        return this.launchShell(leafId, cwd, { ...options, followClaudeSetting: true });
      }
      if (reserved) {
        useWorkbenchStore.setState((state) => {
          const current = state.panes[leafId];
          return current?.viewId === pane.viewId
            ? { panes: { ...state.panes, [leafId]: { ...current, reservedLaunchUncertain: error instanceof ReservedLaunchUncertainError } } }
            : state;
        });
      }
      useWorkbenchStore
        .getState()
        .panePhase(leafId, "failed", (reserved && reservedPlacementFailureMessage(error)) || launchFailureMessage(error, { cwd, program: shell.program, resuming }));
    }
  }

  /**
   * 일반 셸의 후보: 고른 셸 → 플랫폼 기본 셸 → (POSIX) /bin/sh. 같은 실행 파일은 한 번만.
   * 대체 셸의 이름은 실행 파일 이름이다("zsh"·"sh") — 무엇으로 열렸는지 그대로 보인다.
   */
  private shellCandidates(shell: ShellSpec, platform = this.deps.platform): ShellSpec[] {
    const candidates: ShellSpec[] = [shell];
    const add = (program: string, argv: string[]): void => {
      if (candidates.some(c => c.program === program)) return;
      candidates.push({ program, argv, label: program.slice(program.search(/[^\\/]*$/)) });
    };
    add(defaultShellProgram(platform), defaultShellArgv(platform));
    if (platform !== "windows") add("/bin/sh", []);
    return candidates;
  }

  /**
   * 셸 후보마다 경로 후보를 차례로 시도한다. 셸을 바꾸는 것은 그 셸이 없거나 뜨지
   * 못했을 때(PROGRAM_NOT_FOUND·SPAWN_FAILED)뿐이고, 다른 실패와 마지막 후보의
   * 실패는 그대로 던진다. 호스트 자원이 바닥난 SPAWN_FAILED(`spawn_host_exhausted` —
   * PTY·프로세스·파일 한도)는 어느 셸이든 같으므로 바꿔 보지 않는다: 시도마다 실패한
   * 작업만 쌓인다. 다시 보내는 요청은 새 request_id를 쓴다(내용이 다르다).
   */
  private async launchWithFallbacks(
    request: LaunchRequest,
    shells: readonly ShellSpec[],
    fallbackCwds: readonly string[],
    hostId = "local",
    platform = this.deps.platform,
    reserved = false,
    architecture?: PlacementArchitecture,
    gpu = false,
    diskBytes?: number,
    target?: ShellLaunchTarget,
    placementGeneration?: number,
  ): Promise<LaunchAttempt & { shell: ShellSpec }> {
    for (let index = 0; ; index += 1) {
      const shell = shells[index];
      const attempt = index === 0
        ? request
        : { ...request, request_id: this.uuid(), ...cleanShellCommand(platform, shell) };
      if (target) target.lastAttempt = { shell, request: attempt };
      try {
        return { ...(await this.launchInAvailableCwd(attempt, fallbackCwds, hostId, reserved, architecture, gpu, diskBytes, target, placementGeneration)), shell };
      } catch (error) {
        const shellFailed = error instanceof RpcClientError &&
          (error.code === "PROGRAM_NOT_FOUND" ||
            (error.code === "SPAWN_FAILED" && error.details?.reason_code !== "spawn_host_exhausted"));
        if (!shellFailed || index + 1 >= shells.length) throw error;
      }
    }
  }

  /**
   * 시작 경로를 쓸 수 없으면(CWD_UNAVAILABLE) 다음 후보 경로로 다시 시작한다(04-ui §2-4).
   * 첫 거절의 사유(reason_code — 사라짐·권한 없음)를 함께 돌려 알림 문구를 고르게 한다.
   * 다른 실패와 마지막 후보의 실패는 그대로 던진다.
   */
  private async launchInAvailableCwd(
    request: LaunchRequest,
    fallbackCwds: readonly string[],
    hostId = "local",
    reserved = false,
    architecture?: PlacementArchitecture,
    gpu = false,
    diskBytes?: number,
    target?: ShellLaunchTarget,
    placementGeneration?: number,
  ): Promise<LaunchAttempt> {
    const client = target?.client ?? this.clientForHost(hostId);
    // An automatic placement passes the transport generation it was decided on;
    // the client then binds the launch to that connection for the daemon to check.
    const launch = diskBytes !== undefined
      ? client.workloadLaunchReservedShellResources && ((attempt: LaunchRequest) => client.workloadLaunchReservedShellResources!(attempt, diskBytes, gpu, architecture, placementGeneration))
      : gpu
      ? client.workloadLaunchReservedShellGpu && ((attempt: LaunchRequest) => client.workloadLaunchReservedShellGpu!(attempt, architecture, placementGeneration))
      : architecture
      ? client.workloadLaunchReservedShellArch && ((attempt: LaunchRequest) => client.workloadLaunchReservedShellArch!(attempt, architecture, placementGeneration))
      : reserved ? client.workloadLaunchReservedShell && ((attempt: LaunchRequest) => client.workloadLaunchReservedShell!(attempt, placementGeneration)) : client.workloadLaunch.bind(client);
    if (!launch) throw new Error("Atomic shell reservation is unavailable on this host");
    const send = async (attempt: LaunchRequest): Promise<LaunchAttempt["outcome"]> => {
      if (target && !target.isCurrent()) throw new Error("Host changed before shell launch");
      if (target?.lastAttempt) target.lastAttempt.request = attempt;
      try {
        return await launch(attempt);
      } catch (error) {
        // The resources RPC records request_id and its full resource fingerprint
        // transactionally. Replay only an ambiguous transport failure, with the
        // identical request and client; any replay failure stays uncertain.
        if (reserved && diskBytes !== undefined && error instanceof RpcClientError && error.code === "DAEMON_UNAVAILABLE") {
          if (!target || !await target.canReplay() || !target.isCurrent()) throw new ReservedLaunchUncertainError();
          try { return await launch(attempt); }
          catch { throw new ReservedLaunchUncertainError(); }
        }
        if (reserved && (!(error instanceof RpcClientError) ||
          error.code === "DAEMON_UNAVAILABLE" || error.code === "PROTOCOL_MISMATCH" ||
          // Journal setup can fail after spawn; cleanup may not have completed.
          error.code === "JOURNAL_LIMIT" ||
          (error.code === "SPAWN_FAILED" && error.details?.reason_code !== "spawn_host_exhausted"))) {
          throw new ReservedLaunchUncertainError();
        }
        throw error;
      }
    };
    let attempt = request;
    let cwdReason: string | null = null;
    for (const next of fallbackCwds) {
      try {
        return { outcome: await send(attempt), cwd: attempt.cwd, cwdReason };
      } catch (error) {
        if (!(error instanceof RpcClientError) || error.code !== "CWD_UNAVAILABLE") throw error;
        cwdReason ??= error.details?.reason_code ?? "cwd_missing";
      }
      attempt = { ...attempt, request_id: this.uuid(), cwd: next };
    }
    return { outcome: await send(attempt), cwd: attempt.cwd, cwdReason };
  }

  private readonly pendingWorkloadConnections = new Set<string>();
  private readonly recoveredWorkloadPanes = new Map<string, string>();

  /** 사용자가 연결을 누르면 살아 있는 PTY는 attach, 종료된 에이전트는 재개한다. */
  async attachWorkloadTerminal(
    workloadId: string,
    options?: { agentOnly?: boolean; expectedHostId?: string },
  ): Promise<boolean> {
    if (this.disposed) return false;
    let hostId: string;
    try {
      hostId = options?.expectedHostId === undefined ? this.hostForWorkload(workloadId) : normalizeHostId(options.expectedHostId);
    } catch {
      this.toast(t("terminal.resume.launchFailed"));
      return false;
    }
    const pendingKey = scopedWorkloadKey(hostId, workloadId);
    // 이미 연결을 시도 중인 항목을 다시 시작하지는 않는다 — 진행 중인 작업도 누락이 아니다.
    if (this.pendingWorkloadConnections.has(pendingKey)) return true;
    this.pendingWorkloadConnections.add(pendingKey);
    try {
      const store = useWorkbenchStore.getState();
      const recoveredLeaf = this.recoveredWorkloadPanes.get(workloadId);
      const recovered = recoveredLeaf ? store.panes[recoveredLeaf] : null;
      // 재생이 막 끝나 새 셸을 띄우기 직전인 창은 잠깐 exited로 보인다 — 대기 중인 복구도 진행 중으로 본다.
      if (recovered && normalizeHostId(recovered.hostId) === hostId &&
        (this.pendingShellRecoveries.has(recovered.leafId) || (recovered.phase !== "exited" && recovered.phase !== "failed"))) {
        this.focusLeaf(recovered.leafId);
        return true;
      }
      const workload = store.workloads.find(w => w.workload_id === workloadId
        && (options?.expectedHostId === undefined || workloadHostId(w) === hostId));
      if (options?.expectedHostId !== undefined && !workload) {
        this.toast(t("terminal.resume.launchFailed"));
        return false;
      }
      const sessionId = workload?.session_id ?? (options?.expectedHostId === undefined ? this.workloadSession.get(workloadId) ?? null : null);
      if (workload && isFinishedWorkload(workload.state)) {
        // 끝난 작업은 되살린다: 대화 기록이 있으면 그 대화로(이미 실행 중이면 그 창으로),
        // 없으면 이전 출력을 재생한 창에서 새 셸로 잇는다. 새 작업은 관리 작업에 들어간다.
        const saved = Object.values(store.panes).find(p => p.workloadId === workloadId)?.resume;
        const target = await this.findRecoveryTarget(workloadId, sessionId, saved);
        if (this.disposed) return false;
        if (this.hostForWorkload(workloadId) !== hostId) throw new Error("Workload host changed");
        if (target.kind === "running") {
          if (!target.live) {
            this.refuseResume(t("terminal.resume.alreadyRunning"));
            return false;
          }
          this.focusLiveConversation(target.live);
          if (target.live.workloadId) {
            useWorkbenchStore.getState().markWorkloadRecovered(workloadId, target.live.workloadId, this.workloadHosts.get(workloadId) ?? "local");
          }
          return true;
        }
        if (target.kind === "resume") {
          const panes = useWorkbenchStore.getState().panes;
          // 앞선 재개가 시작에 실패해 남은 창은 작업 연결이 지워져 작업 id로는 찾지 못한다 — 그 대화를 쥔 채 실패로 남아
          // 있으면 새 창을 더 열지 않고 그 자리에서 다시 시도한다.
          const failed = recoveredLeaf ? panes[recoveredLeaf] : undefined;
          const existing = Object.values(panes).find(p => p.workloadId === workloadId) ??
            (failed?.phase === "failed" && normalizeHostId(failed.hostId) === hostId && failed.resume?.agent === target.info.agent &&
              failed.resume.agentSessionId === target.info.agentSessionId ? failed : undefined);
          // 새 창은 이 작업의 호스트에 연다 — 정하지 않으면 초점 터미널의 호스트를 따라가 다른 컴퓨터에서 시작한다.
          await this.resumeAgentSession(target.info, existing ? { leafId: existing.leafId } : { newPane: true, hostId });
          const state = useWorkbenchStore.getState();
          const leafId = existing?.leafId ?? Object.keys(state.panes).find(id => !panes[id]);
          if (leafId) {
            this.recoveredWorkloadPanes.set(workloadId, leafId);
            this.linkRecovery(leafId, workloadId);
            const pane = state.panes[leafId];
            if (pane?.sessionId) this.focusSessionPane(pane.sessionId);
          }
          return this.agentWorkloadRevived(workloadId);
        }
        // 일괄 재개는 대화 기록이 있는 작업만 되살린다 — 기록이 사라진
        // 터미널까지 새 셸로 잇지 않는다(개별 연결은 그대로 잇는다).
        if (options?.agentOnly) return false;
        return this.recoverShell(workload, sessionId);
      }
      // 일괄 재개 확인 중 종료 목록에서 빠진 작업은 일반 세션 연결로 전환하지 않는다.
      if (options?.agentOnly) return false;
      if (!sessionId) {
        this.toast(t("terminal.session.noSessionToAttach"));
        return false;
      }
      this.attachSessionToNewPane(sessionId, workloadId, hostId);
      return Object.values(useWorkbenchStore.getState().panes).some(
        (pane) => pane.sessionId === sessionId && normalizeHostId(pane.hostId) === hostId && pane.phase !== "exited" && pane.phase !== "failed",
      );
    } catch {
      this.toast(t("terminal.resume.launchFailed"));
      return false;
    } finally {
      this.pendingWorkloadConnections.delete(pendingKey);
    }
  }

  /**
   * 이어서 열기를 거절하며 띄운 안내. 일괄 재개의 요약이 그 터미널 이름 옆에 사유로 적는다(요약이 이 안내를 덮는다).
   * shortcut: 값 하나다(일괄 재개 도중 다른 이어서 열기가 거절되면 그 사유가 섞인다), 사유를 반환값으로 넘기게 되면 없앤다.
   */
  private resumeRefusal: string | null = null;

  private refuseResume(message: string): void {
    this.resumeRefusal = message;
    this.toast(message);
  }

  /** 일괄 재개가 도는 중인가 — 버튼 연타로 같은 대화를 두 번 띄우지 않는다. */
  private resumingAgents = false;

  /**
   * 끝난 에이전트 대화 여러 개를 차례로 되살린다(대기열의 "모두 재개").
   * 항목마다 개별 연결과 같은 경로를 쓰되 기록이 없는 작업은 건너뛴다
   * (agentOnly) — 일반 셸까지 새로 띄우지 않는다. 이미 실행 중인 대화는
   * 그 창으로 이동한다. 한 번에 프로세스를 여러 개 띄우므로 호출자가
   * 먼저 사용자 확인을 받는다(ModalState "resume-agents").
   */
  async resumeAgentWorkloads(workloadIds: string[]): Promise<void> {
    if (this.disposed || workloadIds.length === 0) return;
    if (this.resumingAgents) {
      this.toast(t("queue.resumeAll.busy"));
      return;
    }
    this.resumingAgents = true;
    let resumed = 0;
    const failedItems: FailedItem[] = [];
    try {
      for (const workloadId of workloadIds) {
        if (this.disposed) return;
        this.resumeRefusal = null;
        await this.attachWorkloadTerminal(workloadId, { agentOnly: true });
        if (this.disposed) return;
        if (this.agentWorkloadRevived(workloadId)) {
          resumed += 1;
        } else {
          const state = useWorkbenchStore.getState();
          const workload = state.workloads.find((candidate) => candidate.workload_id === workloadId);
          // 사유: 이 항목을 거절하며 띄운 안내, 없으면 시작에 실패한 그 창에 남은 오류.
          const leafId = this.recoveredWorkloadPanes.get(workloadId);
          const pane = leafId ? state.panes[leafId] : undefined;
          failedItems.push({
            title: workload ? workloadListTitle(workload, state.panes, state.workloadMemory) : workloadId,
            reason: this.resumeRefusal ?? (pane?.phase === "failed" ? pane.error : null),
          });
        }
      }
    } finally {
      this.resumingAgents = false;
    }
    // 개별 실패 문구는 한 자리(toast)를 공유하므로 마지막에 대상 이름·사유와 함께 요약한다.
    const failed = failedItems.length;
    const names = failedItemsText(failedItems, (count) => t("queue.resumeAll.more", { count }));
    this.toast(
      failed > 0
        ? t("queue.resumeAll.partialWithNames", { n: resumed, failed, names, extra: "" })
        : t("queue.resumeAll.done", { n: resumed }),
    );
  }

  /**
   * 앱 복원이 "이어서 열기" 자리로 남긴 에이전트 대화를 시작 줄(P2-5)에 세운다 —
   * 활성 탭의 pane부터. 줄이 압력·간격·동시 시작 수를 지키며 띄우고, 기다리는
   * pane은 "차례를 기다리는 중…"(메모리 부족이면 "메모리 여유를 기다리는 중…")과
   * "지금 시작"을 보인다. 그사이 그 pane을 닫았거나 '새 셸'·'이어서 열기'를 직접
   * 눌렀으면 건너뛴다. 같은 대화를 가리키는 pane이 여럿이면 첫 pane만 열고 나머지는
   * 버튼으로 남긴다 — 같은 대화를 두 번 띄우지 않는다. `automatic`은 사용자가 누르지 않은
   * 시작(앱 복원)이다 — 같은 호스트에서 빌드·시험이 도는 동안 늦춘다.
   */
  private resumeRestoredAgents(targets: readonly RestoredResume[], automatic = false): void {
    const seen = new Set<string>();
    const order = this.leafOrder();
    const queue = targets
      .map((target, index) => ({ target, rank: order.get(target.leafId) ?? Number.MAX_SAFE_INTEGER, index }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((entry) => entry.target)
      .filter((target) => {
        const key = agentResumeKey(target.resume, useWorkbenchStore.getState().panes[target.leafId]?.hostId);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    for (const target of queue) {
      if (this.disposed) return;
      const key = agentResumeKey(target.resume, useWorkbenchStore.getState().panes[target.leafId]?.hostId);
      if (this.pendingAgentResumes.has(key)) continue;
      this.pendingAgentResumes.set(key, target.leafId);
      let startedViewId: string | null = null;
      const job: AgentStartJob = {
        id: target.leafId,
        cancelled: () => !this.restoredResumeStillWanted(target),
        start: async () => {
          try {
            startedViewId = await this.resumeRestoredAgent(target);
          } finally {
            this.releaseAgentResumeKey(key, target.leafId);
          }
        },
        settled: () => this.agentStartSettled(target.leafId, startedViewId),
        ...(automatic
          ? {
              heldByHeavyTask: () => {
                const state = useWorkbenchStore.getState();
                return heavyTasks(state.workloads, normalizeHostId(state.panes[target.leafId]?.hostId)).length > 0;
              },
            }
          : {}),
        dropped: () => this.releaseAgentResumeKey(key, target.leafId),
      };
      try {
        void this.startPool.enqueue(job)?.catch(() => undefined);
      } catch {
        // 줄에 세우다 깨져도 열쇠를 남기지 않는다 — 남으면 '이어서 열기'가 영영 무음이 된다.
        this.releaseAgentResumeKey(key, target.leafId);
        if (!automatic) this.toast(t("terminal.resume.launchFailed"));
      }
    }
  }

  /** 탭 순서 → 그 안의 leaf 순서. 활성 탭이 맨 앞이다(복원 시작 순서). */
  private leafOrder(): Map<string, number> {
    const state = useWorkbenchStore.getState();
    const tabs = [...state.tabs].sort((a, b) =>
      a.id === state.activeTabId ? -1 : b.id === state.activeTabId ? 1 : 0,
    );
    const order = new Map<string, number>();
    for (const tab of tabs) {
      if (tab.kind !== "terminal") continue;
      for (const leaf of listLeaves(tab.root)) order.set(leaf.id, order.size);
    }
    return order;
  }

  /**
   * "이어서 열기"를 기다리는 끝난 에이전트 pane을 모두 시작 줄에 세운다(종료 오버레이의 "모두 이어서 열기") —
   * 앱 복원과 같은 줄이라 동시 시작 수·간격·메모리 압력을 지킨다. 데몬이 다시 시작되면 대화가 한꺼번에
   * 끝나는데, 자동으로 띄우지는 않으므로(사용자가 고른다) pane마다 누르던 것을 한 번에 한다.
   */
  resumeAllAwaitingAgents(): void {
    const order = this.leafOrder();
    const panes = panesAwaitingResume(Object.values(useWorkbenchStore.getState().panes).sort((a, b) =>
      (order.get(a.leafId) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.leafId) ?? Number.MAX_SAFE_INTEGER),
    ));
    this.resumeRestoredAgents(panes.map(({ leafId, viewId, resume }) => ({ leafId, viewId, resume })));
  }

  /** 복원 자리가 아직 그대로인가(같은 view·종료 상태·같은 대화). */
  private restoredResumeStillWanted({ leafId, viewId, resume }: RestoredResume): boolean {
    if (this.disposed) return false;
    const pane = useWorkbenchStore.getState().panes[leafId];
    return Boolean(
      pane &&
        pane.viewId === viewId &&
        pane.phase === "exited" &&
        pane.resume?.agent === resume.agent &&
        pane.resume.agentSessionId === resume.agentSessionId,
    );
  }

  /**
   * 줄 차례가 온 복원 자리를 이어서 연다. 실행 파일을 찾는 사이(await) 자리가
   * 바뀌었으면 손대지 않는다. 시작했으면 새 view id를, 아니면 null을 돌려준다.
   */
  private async resumeRestoredAgent(target: RestoredResume): Promise<string | null> {
    if (!this.restoredResumeStillWanted(target)) return null;
    const { leafId, resume } = target;
    const pane = useWorkbenchStore.getState().panes[leafId];
    // 복원 사이 다른 곳에서 같은 대화가 떴으면 그 자리로 포커스를 옮기지 않고 버튼으로 남긴다.
    if (!pane || this.activeAgentSession(resume, pane.workloadId, pane.hostId)) return null;
    const shell = await this.agentResumeShell(resume, pane.hostId);
    if (!shell || !this.restoredResumeStillWanted(target)) return null;
    const current = useWorkbenchStore.getState().panes[leafId];
    if (!current || this.activeAgentSession(resume, current.workloadId, current.hostId)) return null;
    // 끝난 원래 작업과 잇는다(개별 '연결'과 같다): 최근 종료의 연결은 새 대화를 또 띄우지 않고
    // 이 pane으로 오며, 새 작업이 뜨면 원래 작업은 최근 종료에서 빠진다.
    if (current.workloadId) {
      this.recoveredWorkloadPanes.set(current.workloadId, leafId);
      this.linkRecovery(leafId, current.workloadId);
    }
    return this.launchAgentInPane(leafId, current.viewId, resume, shell, { fresh: false });
  }

  /** 이 끝난 작업이 되살아났는가 — 새 창이 살아 있거나 실행 중 대화로 옮겨 갔다. */
  private agentWorkloadRevived(workloadId: string): boolean {
    const state = useWorkbenchStore.getState();
    // 실행 중이던 대화로 이동한 경우 그 연결이 기록된다(markWorkloadRecovered).
    if (rememberedWorkload(state.workloadMemory, workloadId, this.workloadHosts.get(workloadId))?.recoveredBy) return true;
    const leafId = this.recoveredWorkloadPanes.get(workloadId);
    const pane = leafId ? state.panes[leafId] : null;
    // 시작 줄에서 차례를 기다리는 자리도 되살린 것으로 센다(곧 뜬다).
    if (pane && this.startPool.isQueued(pane.leafId)) return true;
    return Boolean(pane && pane.phase !== "exited" && pane.phase !== "failed");
  }

  /** pane(leaf id)별로 재생이 끝나면 새 셸로 이어 갈 복구. */
  private readonly pendingShellRecoveries = new Map<string, PendingShellRecovery>();
  /** pane(leaf id)별로 다음에 붙을 새 작업이 이어받을 끝난 작업. */
  private readonly recoveryOrigins = new Map<string, string>();

  /**
   * 에이전트 기록이 없는 끝난 터미널을 되살린다: 같은 창에 이전 출력을 재생한 뒤 원래
   * 경로에서 새 셸을 이어 띄운다. 그 창이 아직 열려 있으면 그 자리에서, 출력 저널이
   * 없으면(PTY를 잃은 중단) 새 창에 새 셸만 연다.
   */
  private recoverShell(workload: WorkloadSummary, sessionId: string | null): boolean {
    const workloadId = workload.workload_id;
    const hostId = workloadHostId(workload);
    const cwd = hostId === "local" ? this.pickCwd(workload.cwd || null) : workload.cwd || "";
    const panes = useWorkbenchStore.getState().panes;
    const existing = Object.values(panes).find(p => p.workloadId === workloadId && normalizeHostId(p.hostId) === hostId);
    if (existing) {
      // 복구 중에 다시 눌러도 같은 창으로 간다(맨 위 recoveredWorkloadPanes 확인).
      this.recoveredWorkloadPanes.set(workloadId, existing.leafId);
      this.focusLeaf(existing.leafId);
      // 이전 출력을 아직 재생하는 중(연결 응답·복원 차례 대기 포함)이면 재생이 끝난 뒤 잇는다.
      // 끝난 작업이니 그 재생은 exited로 끝나야 한다 — 끝남을 모르는 pipeline에도 알린다.
      const pipeline = this.pipelines.get(existing.viewId);
      const replaying = existing.phase === "replaying" &&
        (!pipeline || pipeline.currentMode === "detached" || pipeline.currentMode === "replay");
      if (existing.sessionId && replaying) {
        pipeline?.markExited();
        this.pendingShellRecoveries.set(existing.leafId, { sessionId: existing.sessionId, fromWorkloadId: workloadId, cwd });
        return true;
      }
      // 끝난 창·연결 실패, 그리고 끝남을 듣지 못해 살아 보이는 창은 기다릴 재생이 없다 —
      // 바로 새 셸로 잇는다(기다리면 오지 않을 끝남을 기다리며 죽은 창으로 남는다).
      void this.continueInFreshShell(existing.leafId, workloadId, cwd);
      return true;
    }
    if (!sessionId) {
      if (!this.newTerminalAt(cwd, { hostId })) return false;
      const leafId = Object.keys(useWorkbenchStore.getState().panes).find(id => !panes[id]);
      if (leafId) {
        this.recoveredWorkloadPanes.set(workloadId, leafId);
        this.linkRecovery(leafId, workloadId);
      }
      return Boolean(leafId);
    }
    this.attachSessionToNewPane(sessionId, workloadId, hostId);
    const pane = Object.values(useWorkbenchStore.getState().panes).find(p => !panes[p.leafId] && p.sessionId === sessionId && normalizeHostId(p.hostId) === hostId);
    if (!pane) return false;
    this.recoveredWorkloadPanes.set(workloadId, pane.leafId);
    this.pendingShellRecoveries.set(pane.leafId, { sessionId, fromWorkloadId: workloadId, cwd });
    return true;
  }

  /** 복구를 기다리는 pane의 재생이 끝났거나 저널을 열지 못했으면 새 셸로 잇는다. */
  private resumePendingShellRecovery(leafId: string, sessionId: string): void {
    const pending = this.pendingShellRecoveries.get(leafId);
    if (!pending || pending.sessionId !== sessionId) return;
    // 재생 pipeline의 콜백 안에서 불린다 — 그 pipeline을 버리는 일은 콜백이 끝난 뒤에 한다.
    // 대기 표시는 새 셸이 창을 잡을 때까지 남긴다: 그 사이의 연결 클릭이 같은 작업을 두 번 되살리지 않게.
    queueMicrotask(() => {
      if (this.pendingShellRecoveries.get(leafId) !== pending) return; // 그 사이 창을 닫았거나 이미 이었다.
      this.pendingShellRecoveries.delete(leafId);
      void this.continueInFreshShell(leafId, pending.fromWorkloadId, pending.cwd);
    });
  }

  /**
   * 끝난 세션을 보여 주던 창의 화면을 그대로 두고 새 셸로 잇는다. `launchCwd`는 그 작업을
   * 처음 실행한 경로다 — 셸이 마지막으로 알린 경로(재생한 OSC 7이 갱신한 pane cwd)가
   * 먼저이고, 그 경로가 사라졌으면 처음 경로 → 프로젝트 root → home 순으로 연다.
   */
  private async continueInFreshShell(leafId: string, fromWorkloadId: string, launchCwd: string): Promise<void> {
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (!pane || this.disposed || this.pendingPaneRestarts.has(leafId)) return;
    this.pendingPaneRestarts.add(leafId);
    try {
      const remote = normalizeHostId(pane.hostId) !== "local";
      const cwds = remote ? [pane.cwd || launchCwd || ""] : this.cwdCandidates(pane.cwd, launchCwd);
      // 보존한 화면이 새 PTY의 첫 크기(80×24)로 접혔다 다시 펴지지 않게 지금 격자로 시작한다.
      const grid = this.terminalGrid(pane.viewId);
      this.resetPaneForFreshPty(leafId, pane, { keepView: true });
      this.deps.registry.get(pane.viewId)?.terminal.write(recoverySeparator());
      this.linkRecovery(leafId, fromWorkloadId);
      await this.launchShell(leafId, cwds[0], { ...(remote ? {} : { fallbackCwds: cwds.slice(1) }), grid });
    } finally {
      this.pendingPaneRestarts.delete(leafId);
    }
  }

  /**
   * 이 창에서 시작하는(또는 이미 시작한) 새 작업이 끝난 작업을 이어받는다고 기록한다.
   * 새 작업이 붙는 순간 끝난 작업은 최근 종료에서 빠진다.
   */
  private linkRecovery(leafId: string, fromWorkloadId: string): void {
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (pane?.workloadId && pane.workloadId !== fromWorkloadId) {
      useWorkbenchStore.getState().markWorkloadRecovered(fromWorkloadId, pane.workloadId, pane.hostId);
      return;
    }
    this.recoveryOrigins.set(leafId, fromWorkloadId);
  }

  /** 기존 session을 새 pane으로 연결(재생 attach — QueueDrawer의 터미널 연결). */
  registerWorkloadHost(workloadId: string, sessionId: string | null, hostId: string): boolean {
    const host = normalizeHostId(hostId);
    const knownWorkload = this.workloadHosts.get(workloadId);
    const knownSession = sessionId ? this.sessionHosts.get(sessionId) : undefined;
    if ((knownWorkload && knownWorkload !== host) || (knownSession && knownSession !== host)) return false;
    this.workloadHosts.set(workloadId, host);
    if (sessionId) this.sessionHosts.set(sessionId, host);
    return true;
  }

  attachSessionToNewPane(sessionId: string, workloadId: string | null, explicitHostId?: string, title = t("terminal.reattach")): void {
    const store = useWorkbenchStore.getState();
    const hostId = normalizeHostId(explicitHostId ?? this.sessionHosts.get(sessionId)
      ?? (workloadId ? this.workloadHosts.get(workloadId) : undefined)
      ?? "local");
    if (Object.values(store.panes).some((pane) => pane.sessionId === sessionId && normalizeHostId(pane.hostId) !== hostId)) {
      this.toast(t("terminal.session.attachFailed"));
      return;
    }
    if (explicitHostId && workloadId && !this.registerWorkloadHost(workloadId, sessionId, hostId)) return;
    // 세션당 view는 하나뿐이다(sessionIndex): 이미 pane이 붙어 있으면 두 번째
    // attach가 첫 pane의 출력 경로를 빼앗아 얼려 버리므로 그 pane으로 이동한다.
    if (Object.values(store.panes).some((p) => p.sessionId === sessionId)) {
      this.focusSessionPane(sessionId);
      const pane = Object.values(store.panes).find(p => p.sessionId === sessionId)!;
      if (!this.pipelines.has(pane.viewId)) void this.attachPane(pane.leafId, sessionId, workloadId);
      return;
    }
    const tab = store.tabs.find((t) => t.id === store.activeTabId);
    if (!tab || tab.kind !== "terminal") {
      // 새 터미널 탭을 열고 그리로 간다. addTab은 활성 탭이 없을 때만 활성으로 삼으므로
      // mission·agent-view 탭을 보던 중이면 직접 옮겨야 한다 — 안 그러면 다시 불린
      // 이 함수가 또 탭을 만들며 끝없이 되풀이한다.
      const tabId = this.uuid();
      store.addTab(tabId, title);
      store.setActiveTab(tabId);
      if (useWorkbenchStore.getState().activeTabId !== tabId) return;
      this.attachSessionToNewPane(sessionId, workloadId, hostId, title);
      return;
    }
    const cwdSource = store.workloads.find(w => w.workload_id === workloadId)?.cwd ?? null;
    const leafId = this.uuid();
    const viewId = this.uuid();
    const cwd = hostId === "local" ? this.pickCwd(cwdSource) : cwdSource;
    if (!tab.root) {
      // 빈 탭: 첫 leaf로 붙인다.
      const root = makeLeaf(leafId, viewId, sessionId, hostId);
      useWorkbenchStore.setState((s) => ({
        tabs: s.tabs.map((t) => (t.id === tab.id && t.kind === "terminal" ? { ...t, root } : t)),
        panes: {
          ...s.panes,
          [leafId]: this.makePaneMeta(leafId, viewId, sessionId, workloadId, title, cwd, hostId),
        },
        focusedLeafId: leafId,
      }));
      void this.attachPane(leafId, sessionId, workloadId);
      return;
    }
    if (!canAddPane(tab.root)) {
      this.toast(paneLimitText(MAX_PANES_PER_TAB));
      return;
    }
    const focusedLeafId = store.focusedLeafId ?? null;
    if (!focusedLeafId) return;
    const size = this.paneSizes.get(store.panes[focusedLeafId].viewId) ?? { width: 1e6, height: 1e6 };
    if (!canSplit(size, "row").ok) {
      this.toast(splitNoSpaceText());
      return;
    }
    const ok = useWorkbenchStore.getState().applySplit(
      tab.id,
      focusedLeafId,
      { leafId, viewId, hostId, sessionId, title, cwd },
      this.uuid(),
      "row",
    );
    if (!ok) return;
    useWorkbenchStore.getState().panePhase(leafId, "replaying");
    void this.attachPane(leafId, sessionId, workloadId);
  }

  private makePaneMeta(
    leafId: string,
    viewId: string,
    sessionId: string | null,
    workloadId: string | null,
    title: string,
    cwd: string | null,
    hostId = "local",
  ) {
    return {
      leafId,
      viewId,
      hostId,
      sessionId,
      workloadId,
      title,
      cwd,
      phase: "replaying" as PanePhase,
      error: null as string | null,
      usage: null,
      flowBlocked: false,
      agent: null,
      relief: PANE_RELIEF_NONE,
      protected: false,
    };
  }

  /**
   * store가 아는 이 세션의 작업이 이미 끝났는가. 작업이 세션 id를 알리면 그것으로만
   * 맞추고, 세션 id를 주지 않는 데몬의 작업만 작업 id로 맞춘다.
   */
  private sessionKnownFinished(sessionId: string, workloadId: string | null): boolean {
    return useWorkbenchStore.getState().workloads.some(w => isFinishedWorkload(w.state) &&
      (w.session_id ? w.session_id === sessionId : workloadId !== null && w.workload_id === workloadId));
  }

  /** attach의 재생 바이트 예산 — 살아 있는 세션은 작게, 끝난 세션은 넉넉히. */
  private replayBudget(sessionId: string, workloadId: string | null): number {
    return this.sessionKnownFinished(sessionId, workloadId)
      ? REPLAY_BUDGET_FINISHED_BYTES
      : REPLAY_BUDGET_LIVE_BYTES;
  }

  private async attachPane(leafId: string, sessionId: string, workloadId: string | null = null, observe = false): Promise<void> {
    if (this.disposed) return;
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (!pane) return;
    const hostId = normalizeHostId(pane.hostId);
    const registration = hostId === "local" ? undefined : this.deps.hosts?.registrationToken?.(hostId);
    const sameRegistration = () => hostId === "local" || this.deps.hosts?.registrationToken?.(hostId) === registration;
    try {
      const pending = this.deps.registry.prepareTerminal?.();
      if (pending) await pending;
    } catch (error) {
      if (!this.disposed && sameRegistration() && useWorkbenchStore.getState().panes[leafId]?.viewId === pane.viewId) {
        this.paneAttachFailed(leafId, error);
      }
      return;
    }
    if (this.disposed || !sameRegistration() || useWorkbenchStore.getState().panes[leafId]?.viewId !== pane.viewId) return;
    if (hostId !== "local" && (!this.hostPlatforms.has(hostId) || pane.homeDir === undefined)) {
      void this.clientForPane(leafId).hostInfo?.().then((info) => {
        if (this.disposed || !sameRegistration()) return;
        this.hostPlatforms.set(hostId, hostPlatform(info.os));
        useWorkbenchStore.setState((state) => ({
          panes: state.panes[leafId]?.viewId === pane.viewId
            ? { ...state.panes, [leafId]: { ...state.panes[leafId], homeDir: info.home_dir } }
            : state.panes,
        }));
      }).catch(() => undefined);
    }
    this.sessionHosts.set(sessionId, hostId);
    this.viewHosts.set(pane.viewId, hostId);
    if (workloadId) {
      this.workloadHosts.set(workloadId, hostId);
      useWorkbenchStore.getState().paneSessionAssigned(leafId, sessionId, workloadId);
    }
    const entry = this.deps.registry.acquire(pane.viewId);
    const terminal = entry.terminal;
    this.scrollListeners.get(pane.viewId)?.dispose();
    let restoring = true;
    // xterm은 휠 한 번에도 scroll을 수십 번 보낸다. 이벤트마다 store를 쓰면 pane
    // 구독자(머리글·메뉴)가 그만큼 다시 그려지는데, 값은 결국 마지막 위치만 남는다 —
    // 한 동작이 끝난 뒤(마지막 이벤트 200 ms) 한 번만 쓴다.
    let pendingScroll: number | null = null;
    let scrollTimer: ReturnType<typeof setTimeout> | null = null;
    const flushScroll = () => {
      if (scrollTimer !== null) { clearTimeout(scrollTimer); scrollTimer = null; }
      const offset = pendingScroll;
      pendingScroll = null;
      if (offset === null) return;
      // 미뤄 둔 사이 pane이 닫히거나 세션이 바뀌었을 수 있다 — 쓰기 직전 상태로 다시 본다.
      const current = useWorkbenchStore.getState().panes[leafId];
      if (current?.viewId !== pane.viewId || current.sessionId !== sessionId ||
          (current.phase !== "live" && current.phase !== "exited") || (current.scrollOffset ?? 0) === offset) return;
      useWorkbenchStore.setState(s => ({ panes: { ...s.panes, [leafId]: { ...current, scrollOffset: offset } } }));
    };
    const listener = terminal.onScroll?.(() => {
      const buffer = terminal.buffer?.active;
      if (restoring || buffer?.type !== "normal") return;
      const offset = Math.max(0, buffer.baseY - buffer.viewportY);
      const current = useWorkbenchStore.getState().panes[leafId];
      if (current?.viewId !== pane.viewId || current.sessionId !== sessionId ||
          (current.phase !== "live" && current.phase !== "exited")) return;
      if ((current.scrollOffset ?? 0) === offset) {
        pendingScroll = null;
        if (scrollTimer !== null) { clearTimeout(scrollTimer); scrollTimer = null; }
        return;
      }
      if (pendingScroll === offset) return;
      pendingScroll = offset;
      if (scrollTimer !== null) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(flushScroll, SCROLL_WRITE_DEBOUNCE_MS);
    });
    // 구독을 놓을 때(재연결·창 닫기·controller dispose) 남은 위치를 흘려보낸다 —
    // 마지막 스크롤 위치가 저장·복원에 남아야 한다.
    if (listener) this.scrollListeners.set(pane.viewId, { dispose: () => { flushScroll(); listener.dispose(); } });
    useWorkbenchStore.getState().paneReplayTrimmed(leafId, null);
    // 앞선 pipeline이 모아 두다 버린 입력의 표시는 새 pipeline에 물려주지 않는다.
    useWorkbenchStore.getState().paneHeldInput(leafId, false);
    // 이미 끝난 세션은 재생으로 화면만 되살린다 — 살아 있지 않으므로 상태줄 값은 싣지 않는다.
    const finished = this.sessionKnownFinished(sessionId, workloadId ?? pane.workloadId);
    const activityKey = activitySessionKey(pane.hostId, sessionId);
    const pipeline = new SessionPipeline(
      {
        client: this.clientForPane(leafId),
        sessionId,
        viewId: pane.viewId,
        terminal: entry.terminal,
        uuid: this.uuid,
        // live 출력을 한 프레임(16 ms)만큼 모아 한 번에 쓴다. Ink 계열 TUI(Claude
        // Code 등)는 프레임을 `ESC[H`로 커서를 올린 뒤 줄마다 지우고 다시 쓰는데,
        // PTY 읽기(1 KiB)·저널 flush·브리지 전달이 그 프레임을 여러 레코드로 쪼갠다.
        // 조각마다 xterm에 쓰면 사이사이 반쯤 지운 프레임이 그려져 새 출력마다
        // 화면이 위아래로 떨린다. 16 ms는 키 입력 에코에서 느껴지지 않는다.
        outputCoalesceMs: this.deps.platform === "windows" ? 32 : LIVE_OUTPUT_COALESCE_MS,
        // 화면 지우기: 스크롤백까지 지우고, 기억해 둔 지점이 있으면 재생 때 같은 자리에서 다시 지운다.
        clearTerminal: () => {
          clearTerminalHistory(entry.terminal);
          resetSearchAddon(entry.terminal);
        },
        clearAfterSeq: loadClearMark(this.paneCacheKey(leafId, sessionId)),
        // 마지막 출력 배지는 화면 글자가 바뀐 출력만 센다(screenOutput.ts).
        screenSignature: () => screenSignature(entry.terminal),
        // 잘린 재생 뒤 에이전트 CLI는 자기 영역만 다시 그린다 — 화면을 지우고 폭을 흔든다.
        repaintTrimmedReplay: () => Boolean(useWorkbenchStore.getState().panes[leafId]?.agent),
      },
      {
        // live 출력마다 활동 점(3초 창)을 켠다. 재생 레코드는 세지 않는다.
        onLiveOutput: () => markTerminalActivity(activityKey),
        // 마지막 출력 시각(경과 배지): 화면 글자를 바꾼 live 출력만 — 마우스 모드
        // 재설정·크기 변경 뒤 다시 그리기 같은 이벤트성 바이트로 0초가 되지 않게.
        onScreenOutput: () => recordSessionOutput(sessionId, pane.hostId),
        onCleared: (afterSeq) => {
          saveClearMark(this.paneCacheKey(leafId, sessionId), afterSeq);
          void this.clientForSession(sessionId).handoffRules({ action: "clear", source_id: sessionId, after_seq: String(afterSeq) })
            .catch(() => {});
          // 화면이 레코드 없이 바뀌었다 — 같은 seq라도 스냅샷을 다시 뜨게 한다.
          this.snapshotMarks.delete(sessionId);
        },
        // 잘린 헤드부터의 재생: pane 헤더에 "앞부분 N MiB 지워짐"을 남긴다.
        onReplayTrimmed: (droppedBytes) => useWorkbenchStore.getState().paneReplayTrimmed(leafId, droppedBytes),
        onModeChange: (mode, previous) => {
          if (this.disposed) return;
          if (mode === "live" || mode === "exited") {
            const buffer = terminal.buffer?.active;
            const current = useWorkbenchStore.getState().panes[leafId];
            if (restoring && current?.viewId === pane.viewId && current.scrollOffset && buffer?.type === "normal") {
              scrollToAnchor(terminal, Math.max(0, buffer.baseY - current.scrollOffset));
            }
            restoring = false;
          }
          if (mode === "replay") {
            restoring = true;
            useWorkbenchStore.getState().panePhase(leafId, "replaying");
            // 다시 재생으로 들어갔다 — live로 버틴 시간 재기를 접는다.
            this.cancelHealthyTimer(leafId);
          }
          if (mode === "live") {
            useWorkbenchStore.getState().panePhase(leafId, "live");
            // strikes·재접속 backoff는 live를 잠시 버틴 뒤에만 지운다 — 곧바로
            // 다시 끊기는 재생이 상한을 피해 영원히 되풀이되지 않게.
            this.armHealthyTimer(leafId);
          }
          if (mode === "exited") {
            this.dismissKimiHandoff(pane.viewId);
            // 재생은 replaying을 거치며 사유를 지운다 — 데몬 재시작으로 끝난 세션이면 다시 적는다.
            const reason = this.daemonRestartedSessions.has(sessionId) ? t("terminal.session.daemonRestarted") : null;
            useWorkbenchStore.getState().panePhase(leafId, "exited", reason);
            this.liveSessions.delete(sessionId);
            this.resumePendingShellRecovery(leafId, sessionId);
            this.cancelHealthyTimer(leafId);
            this.replayStallStrikes.delete(leafId);
            this.clearReattachBackoff(leafId);
            this.reconcileMissedExit(leafId, pane.viewId, sessionId);
          }
          if (previous === "replay" && mode !== "replay") {
            this.foregroundReplayDone(leafId);
            // 길게 재생했으면 곧바로 떠 둔다 — 다음 시작(또는 곧 닥칠 비정상 종료)이 같은 재생을 반복하지 않게.
            if (pipeline.replayedBytes >= SNAPSHOT_AFTER_REPLAY_BYTES) {
              setTimeout(() => void this.captureReplaySnapshot(pane.viewId, { ignoreInterval: true }), 0);
            }
          }
        },
        onReplayStalled: () => {
          // 재생이 끊겼다(레코드가 오지 않는다). 연결이 살아 있어도 아무도 이
          // pipeline을 살리지 못하므로 여기서 다시 붙는다.
          void this.recoverStalledReplay(pane.viewId, leafId, sessionId);
        },
        onReplayDeadlineExceeded: () => {
          // 진전이 있어도 기한 안에 재생이 끝나지 않았다 — 다시 붙어도 같은
          // 재생이 되풀이될 수 있으므로 재접속을 돌리지 않고 실패 오버레이
          // (재시도 있음)로 끝낸다.
          this.failReplayDeadline(pane.viewId, leafId, sessionId);
        },
        onInputError: (error) => this.recoverFromInputFailure(pane.viewId, sessionId, error),
        onInputDelivered: () => setInputIssue(sessionId, null),
        // 재생 중 모아 둘 입력이 꽉 차 버린 키·붙여넣기 — 조용히 사라지지 않게 알린다.
        onInputDropped: () => this.toast(t("terminal.input.replayHoldFull")),
        onInputOwnershipLost: () => this.toast(t("terminal.input.ownershipLost")),
        onPendingInputDiscarded: (reason) => this.toast(t(reason === "exited"
          ? "terminal.input.discardedOnExit" : "terminal.input.discardedOnReconnect")),
        // 친 입력이 화면에 보이지 않고 모여 있다 — 재생 배지가 알린다.
        onInputHeld: (held) => useWorkbenchStore.getState().paneHeldInput(leafId, held),
        onExit: () => {
          useWorkbenchStore.getState().panePhase(leafId, "exited");
        },
        captureLocalInput: (data) => this.captureBroadcastToSiblings(leafId, data),
        withholdInput: (data) => withholdInput(pane.viewId, sessionId, (message) => this.toast(message), data),
        onOutputText: (text) => this.handleOutputText(leafId, sessionId, text),
        // 재생에서도 상태줄은 읽는다 — 앱을 다시 켠 뒤 idle인 mcode pane의 타이틀이
        // 다음 프레임까지 비어 있지 않게(스냅샷에 실린 값은 그 뒤 레코드가 갱신한다).
        onReplayText: finished ? undefined : (text) => this.trackMcodeStatus(leafId, sessionId, text, false),
      },
    );
    this.pipelines.set(pane.viewId, pipeline);
    const readOnly = observe || (pane.sessionId === sessionId && pane.readOnly === true);
    pipeline.setReadOnly(readOnly);
    if (readOnly) this.setPaneOwner(leafId, pane.viewId, pane.ownerViewId ?? null, pane.ownerLabel ?? null, true);
    this.sessionIndex.set(sessionId, { viewId: pane.viewId, leafId });
    // 작업이 이미 끝난 세션은 재생 뒤 live가 아니라 exited로 끝낸다. attach 응답에
    // `exited`가 없는 데몬(그 필드 이전 빌드)에서도 끝난 PTY가 입력을 받는 살아 있는
    // 창처럼 남지 않고, 이 재생을 기다리는 복구(새 셸로 잇기)도 이어진다.
    if (finished) pipeline.markExited();
    // OSC 0/2(동적 제목)·OSC 7(cwd) 보고(W1-3/4). 재생 중에 같은
    // 시퀀스가 다시 와도 값 설정이라 멱등이다 — 재접속 후 제목·cwd가
    // 저널 그대로 복원된다. 같은 view로 다시 붙는 자리이므로 보고 대상만
    // 최신 것으로 바뀐다(파서 처리기는 늘지 않는다).
    registerTerminalReporting(entry.terminal, {
      onTitle: (title) => this.queueTerminalTitle(leafId, title),
      onTitleCleared: () => this.clearMcodeStatus(leafId, sessionId),
      onCwd: (cwd) => {
        // OSC 7은 셸이 주는 대로 믿지 않는다 — 이 플랫폼의 절대 경로만
        // 다음 pane의 시작 cwd 후보로 기록한다(WSL의 /home/u는 버림).
        const platform = hostId === "local" ? this.deps.platform : this.hostPlatforms.get(hostId);
        const accepted = platform ? acceptReportedCwd(cwd, platform) : null;
        if (accepted) useWorkbenchStore.getState().paneCwd(leafId, accepted);
      },
    });
    // 벨·OSC 9/777 알림은 live 출력에서만 — 재접속 재생이 지난 벨을 다시 울리지 않는다.
    bindTerminalAttention(entry.terminal, {
      isLive: () => pipeline.parsingLiveOutput,
      onAttention: (message) => this.noticeTerminalAttention(leafId, sessionId, message),
    });
    this.deps.registry.setFitHandler(pane.viewId, (dims: FitDimensions) => {
      this.paneSizes.set(pane.viewId, { width: dims.width, height: dims.height });
      pipeline.requestResize(dims.cols, dims.rows);
    });
    try {
      // 붙기 전에 한 번 재 둔다: 최신 fit이 attach 응답과 함께 곧바로 데몬에
      // 가도록(크기 기록이 저널 꼬리에 실려 재생이 끝나는 자리에서 바로 펴진다).
      entry.refit();
      const snapshot = await this.loadReplaySnapshot(leafId, sessionId, entry.terminal, finished);
      // 같은 PTY의 이전 view가 writer 자리를 반환한 뒤 새 view를 붙인다.
      const detach = this.pendingViewDetaches.get(sessionId);
      if (detach) await detach.promise;
      if (this.disposed || this.pipelines.get(pane.viewId) !== pipeline || !sameRegistration()) return;
      const ownerEvents = this.ownerEvents.get(sessionId) ?? 0;
      const result = await pipeline.attach(false, snapshot, {
        ...(readOnly ? { access: "reader" as const } : {}),
        maxReplayBytes: this.replayBudget(sessionId, workloadId ?? pane.workloadId),
      });
      if (this.disposed || this.pipelines.get(pane.viewId) !== pipeline) return;
      if (readOnly && sameRegistration() && (this.ownerEvents.get(sessionId) ?? 0) === ownerEvents) {
        this.setPaneOwner(leafId, pane.viewId, result.owner_view_id ?? null, result.owner_label ?? null, true);
      }
      if (snapshot && parseSequence(result.replay_from_seq) === (parseSequence(snapshot.seq) ?? -1n) + 1n) {
        this.snapshotMarks.set(sessionId, { seq: snapshot.seq, at: Date.now() });
      }
      // Mount/ResizeObserver may finish before launch installs the fit handler,
      // or its resize request may expire while attach has no epoch yet.
      // Refit once the session can accept it, through the ordered resize path.
      entry.refit();
    } catch (error) {
      if (this.disposed) return;
      // 그 사이 이 pane이 새 view로 다시 붙었거나(재생 중 수동 재시도) 닫혔으면 지난 시도의
      // 실패다 — 늦게 온 거절(attach 시간 초과 등)이 지금 붙어 있는 view를 실패로 덮지 않게 한다.
      if (this.pipelines.get(pane.viewId) !== pipeline || !sameRegistration()) return;
      // 연결을 기다리던 중 session.exited가 도착했다면 종료 표시를 유지하고 재시도하지 않는다.
      const retrying = useWorkbenchStore.getState().panes[leafId]?.phase !== "exited"
        && this.paneAttachFailed(leafId, error);
      this.foregroundReplayDone(leafId);
      // 이전 출력을 못 열었어도 복구는 새 셸로 잇는다(다시 붙는 중이면 그 결과를 기다린다).
      if (!retrying) this.resumePendingShellRecovery(leafId, sessionId);
    }
  }

  // ------------------------------------------------------- replay snapshots

  /**
   * 이 세션의 저장된 화면 스냅샷. 찾으면 직렬화에 담기지 않는 상태(OSC 제목, mcode
   * 상태줄 값, CLI의 다시 그리기 방식)를 먼저 되살린다 — 스냅샷이 쓰이지 않고 전체
   * 재생으로 가더라도 같은 세션이 보고했던 값이다. 이미 끝난 세션은 살아 있지 않으므로
   * 상태줄 값은 되살리지 않는다.
   */
  private async loadReplaySnapshot(
    leafId: string,
    sessionId: string,
    terminal: unknown,
    finished = false,
  ): Promise<ReplaySnapshot | null> {
    const store = this.deps.replaySnapshots;
    if (!store || !this.deps.serializeTerminal) return null;
    let snapshot: ReplaySnapshot | null;
    try {
      snapshot = await store.load(this.paneCacheKey(leafId, sessionId));
    } catch {
      return null;
    }
    if (!snapshot || this.disposed) return null;
    if (snapshot.terminalTitle && useWorkbenchStore.getState().panes[leafId]?.sessionId === sessionId) {
      useWorkbenchStore.getState().paneTerminalTitle(leafId, snapshot.terminalTitle);
    }
    // 스냅샷에 실린 mcode 상태줄 값 — 바로 보여 주지 않고, 이 세션에서 mcode가 확인될
    // 때(에이전트 감지·상태 보고)까지 대기한다. 스냅샷이 뜬 뒤 mcode가 제목 비움 없이
    // 강제 종료됐다면 그 값은 이미 지난 것이기 때문이다. 그 뒤 레코드는 재생 추적이 갱신한다.
    if (!finished && snapshot.mcodeStatus && useWorkbenchStore.getState().panes[leafId]?.sessionId === sessionId) {
      this.mcodeRestored.set(sessionId, snapshot.mcodeStatus);
      this.applyRestoredMcodeStatus(leafId, sessionId);
    }
    if (snapshot.historyRebuilder && terminal && typeof terminal === "object") markHistoryRebuilder(terminal);
    return snapshot;
  }

  /**
   * 지금 화면을 스냅샷으로 뜬다(저장하지 않음). 레코드 경계가 아니거나 뜰 수 없으면
   * null. 뜨지 못한 이유는 세션별로 기록해 그동안 다시 직렬화하지 않는다: 너무 큰
   * 화면(뜨기 전 어림 — 버퍼 줄 수 × 열 — 이나 결과가 상한을 넘음)은 10분, 직렬화가
   * 던졌으면 1분, 파서가 시퀀스 한가운데라 못 뜬 일시적 경우는 다음 틱 하나를 쉰다.
   */
  private currentSnapshot(viewId: string): (PipelineSnapshot & { historyRebuilder: boolean }) | null {
    const serialize = this.deps.serializeTerminal;
    const pipeline = this.pipelines.get(viewId);
    const entry = this.deps.registry.get(viewId);
    if (!serialize || !pipeline || !entry || this.disposed) return null;
    const seq = pipeline.snapshotSeq;
    if (seq === null) return null;
    const sessionId = pipeline.sessionId;
    const now = Date.now();
    if (this.snapshotBlocked(sessionId, now)) return null;
    if (estimateSerializedChars(entry.terminal) > REPLAY_SNAPSHOT_MAX_CHARS) {
      this.snapshotBackoff.set(sessionId, now + SNAPSHOT_OVERSIZE_BACKOFF_MS);
      return null;
    }
    let state: { data: string; cols: number; rows: number } | null;
    try {
      // 직렬화는 동기다 — 그 사이에 레코드가 적용되어 seq와 어긋날 수 없다.
      state = serialize(entry.terminal);
    } catch {
      this.snapshotBackoff.set(sessionId, now + SNAPSHOT_ERROR_BACKOFF_MS);
      return null;
    }
    if (!state) {
      this.snapshotBackoff.set(sessionId, now + SNAPSHOT_BUSY_BACKOFF_MS);
      return null;
    }
    if (state.data.length > REPLAY_SNAPSHOT_MAX_CHARS) {
      this.snapshotBackoff.set(sessionId, now + SNAPSHOT_OVERSIZE_BACKOFF_MS);
      return null;
    }
    this.snapshotBackoff.delete(sessionId);
    return { seq, ...state, clearMark: pipeline.clearMark, historyRebuilder: isHistoryRebuilder(entry.terminal) };
  }

  /** 이 세션의 스냅샷 시도가 쉬는 중인가(지난 실패의 쉼이 끝나지 않았다). */
  private snapshotBlocked(sessionId: string, now: number): boolean {
    const retryAt = this.snapshotBackoff.get(sessionId);
    return retryAt !== undefined && now < retryAt;
  }

  /**
   * 이 view의 화면을 스냅샷으로 저장한다. 마지막 저장 뒤로 바뀐 레코드가 없거나 지금이
   * 레코드 경계가 아니면 아무것도 하지 않는다(다음 기회에 뜬다). 같은 세션은 최소
   * 간격(SNAPSHOT_MIN_INTERVAL_MS)에 한 번만 뜬다 — 종료 직전·긴 재생 직후처럼
   * 마지막 기회인 경로만 `ignoreInterval`로 넘는다.
   */
  private captureReplaySnapshot(viewId: string, options: { ignoreInterval?: boolean } = {}): Promise<void> | null {
    const store = this.deps.replaySnapshots;
    const pipeline = this.pipelines.get(viewId);
    if (!store || !pipeline) return null;
    const sessionId = pipeline.sessionId;
    const ref = this.sessionIndex.get(sessionId);
    if (ref?.viewId !== viewId) return null;
    const seq = pipeline.snapshotSeq;
    const mark = this.snapshotMarks.get(sessionId);
    if (seq === null || (mark && BigInt(mark.seq) >= BigInt(seq))) return null;
    if (!options.ignoreInterval && mark && Date.now() - mark.at < SNAPSHOT_MIN_INTERVAL_MS) return null;
    const snapshot = this.currentSnapshot(viewId);
    if (!snapshot) return null;
    const now = Date.now();
    this.snapshotMarks.set(sessionId, { seq: snapshot.seq, at: now });
    const pane = useWorkbenchStore.getState().panes[ref.leafId];
    const saving = store.save({
      sessionId: this.paneCacheKey(ref.leafId, sessionId),
      seq: snapshot.seq,
      cols: snapshot.cols,
      rows: snapshot.rows,
      data: snapshot.data,
      clearMark: snapshot.clearMark ?? 0,
      terminalTitle: pane?.terminalTitle ?? null,
      mcodeStatus: pane?.mcodeStatus ?? null,
      historyRebuilder: snapshot.historyRebuilder,
      savedAt: now,
    }).catch(() => undefined);
    this.snapshotSaves.add(saving);
    void saving.finally(() => this.snapshotSaves.delete(saving));
    return saving;
  }

  /**
   * 주기 점검: 바뀐 세션 중 가장 오래전에 뜬 하나만 뜬다. 직렬화는 메인 스레드에서
   * 돌므로 한 번에 여러 pane을 뜨지 않고, 계속 바뀌는 세션도 최소 간격을 둔다. 뜨지
   * 못해 쉬는 세션은 건너뛴다 — 안 그러면 늘 "가장 오래된" 그 세션이 다른 세션의
   * 차례를 막는다. 창이 숨은 동안은 돌지 않는다(숨는 순간 이미 모두 떴다).
   */
  private snapshotTick(): void {
    if (this.disposed || documentHidden()) return;
    const now = Date.now();
    let stalest: { viewId: string; at: number } | null = null;
    for (const [viewId, pipeline] of this.pipelines) {
      const seq = pipeline.snapshotSeq;
      if (seq === null) continue;
      if (this.snapshotBlocked(pipeline.sessionId, now)) continue;
      const mark = this.snapshotMarks.get(pipeline.sessionId);
      if (mark && (BigInt(mark.seq) >= BigInt(seq) || now - mark.at < SNAPSHOT_MIN_INTERVAL_MS)) continue;
      const at = mark?.at ?? 0;
      if (!stalest || at < stalest.at) stalest = { viewId, at };
    }
    if (stalest) void this.captureReplaySnapshot(stalest.viewId);
  }

  /**
   * 창이 숨겨졌다(최소화·다른 앱): 바뀐 화면을 pane마다 따로 뜬다 — 한 태스크에
   * 몰아 직렬화하면 숨기 직전 마지막 프레임까지 멈춘다. 최소 간격은 지킨다(탭·창을
   * 오갈 때마다 같은 세션을 다시 뜨지 않게). 겹쳐 돌리지 않는다.
   */
  private captureHiddenWindowSnapshots(): Promise<void> {
    if (this.hiddenSnapshotRun) return this.hiddenSnapshotRun;
    this.hiddenSnapshotRun = (async () => {
      for (const viewId of Array.from(this.pipelines.keys())) {
        await yieldToEventLoop();
        if (this.disposed) return;
        void this.captureReplaySnapshot(viewId);
      }
    })().finally(() => {
      this.hiddenSnapshotRun = null;
    });
    return this.hiddenSnapshotRun;
  }

  /**
   * 바뀐 화면을 모두 뜨고 저장이 끝나기를(상한까지) 기다린다 — 종료 직전. 마지막
   * 기회라 최소 간격을 넘고 한 번에 뜬다(크기 초과로 쉬는 세션은 그대로 건너뛴다).
   */
  private async flushReplaySnapshots(timeoutMs = SNAPSHOT_QUIT_FLUSH_MS): Promise<void> {
    if (!this.deps.replaySnapshots || !this.deps.serializeTerminal) return;
    for (const viewId of Array.from(this.pipelines.keys())) void this.captureReplaySnapshot(viewId, { ignoreInterval: true });
    const pending = [...this.snapshotSaves];
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      Promise.all(pending),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    if (timer !== null) clearTimeout(timer);
  }

  /** 닫은 pane의 화면 스냅샷은 다시 쓸 일이 없다 — 저장소와 표식에서 지운다. */
  private forgetReplaySnapshot(sessionId: string): void {
    this.snapshotMarks.delete(sessionId);
    this.snapshotBackoff.delete(sessionId);
    const store = this.deps.replaySnapshots;
    if (!store) return;
    try {
      void Promise.resolve(store.delete(scopedSessionKey(this.sessionHosts.get(sessionId), sessionId))).catch(() => undefined);
    } catch {
      // 지우지 못한 것은 주기 정리(retain)가 치운다.
    }
  }

  /** 지금 열린 pane의 세션만 남기고 스냅샷을 정리한다(앱 시작 복원 뒤 + 한 시간마다). */
  private pruneReplaySnapshots(): void {
    const store = this.deps.replaySnapshots;
    if (!store) return;
    const keep = new Set<string>();
    for (const pane of Object.values(useWorkbenchStore.getState().panes)) {
      if (pane.sessionId) keep.add(scopedSessionKey(pane.hostId, pane.sessionId));
    }
    void store.retain(keep).catch(() => undefined);
  }

  private readonly pendingPaneRestarts = new Set<string>();

  retryPane(leafId: string, options: { newShell?: boolean } = {}): void {
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (!pane || this.disposed || this.pendingPaneRestarts.has(leafId)) return;
    if (pane.reservedLaunchUncertain) {
      this.toast(RESERVED_LAUNCH_UNCERTAIN_MESSAGE);
      return;
    }
    // 사용자가 직접 재시도하는 것은 막힌 재생을 푸는 탈출구다 — 재생 중이라도 허용한다.
    if (pane.phase === "starting") return;
    if (pane.phase === "failed" && pane.sessionId) {
      // 수동 복구가 실패해도 이전 자동 재시도가 새 오류를 덮지 않게 한다.
      this.clearAttachRetry(leafId);
      // 끊긴 연결에서는 스냅샷도 읽을 수 없다. 이 호스트만 대기 시간을 건너뛰고 복구한다.
      const hostId = normalizeHostId(pane.hostId);
      const pipeline = this.pipelines.get(pane.viewId);
      if (!options.newShell && hostId === "local" && pipeline &&
          this.sessionIndex.get(pane.sessionId)?.viewId === pane.viewId) {
        // 상태 조회만 실패한 창은 살아 있는 입력 큐를 유지한 채 자동 점검과 같은 경로로 복구한다.
        const statusOnly = this.interruptedViews.get(leafId) === pane.viewId &&
          pipeline.currentMode === "live" && !pipeline.isAttachPending;
        if (this.transportRecoveryPending || statusOnly) {
          if (this.transportRecoveryPending) {
            useWorkbenchStore.getState().panePhase(leafId, "replaying", null, "recoveringTransport");
          }
          void this.checkTransport(true);
          return;
        }
      }
      if (!options.newShell && this.remoteHealth.get(hostId)?.pending) {
        // 재시도 중에는 이전 오류를 걷고, 같은 오류로 다시 실패해도 새로 알린다.
        useWorkbenchStore.getState().panePhase(leafId, "replaying");
        this.checkRemoteTransports(hostId);
        return;
      }
      // 연결 실패(데몬 재시작·타임아웃) 뒤의 재시도: 스토어의 작업 상태가 낡았을 수
      // 있으니 최신 스냅샷으로 먼저 판단한다 — 끝난 에이전트 대화면 곧바로 이어서
      // 연다(다시 붙었다가 종료 오버레이의 "이어서 열기"를 또 누르게 하지 않는다).
      this.pendingPaneRestarts.add(leafId);
      void this.retryFailedPane(pane, options.newShell ?? false)
        .finally(() => this.pendingPaneRestarts.delete(leafId));
      return;
    }
    const workload = useWorkbenchStore.getState().workloads.find(w =>
      w.workload_id === pane.workloadId && workloadHostId(w) === normalizeHostId(pane.hostId));
    if (pane.sessionId && pane.phase !== "exited" && !(workload && isFinishedWorkload(workload.state))) {
      this.reattachWithFreshView(pane);
      return;
    }
    this.pendingPaneRestarts.add(leafId);
    void this.restartExitedPane(pane, options.newShell ?? false).finally(() => this.pendingPaneRestarts.delete(leafId));
  }

  /** 같은 세션에 새 view로 다시 붙는다(수동 재시도·연결 실패 뒤 살아 있는 세션). */
  private reattachWithFreshView(pane: PaneMeta, automatic = false): void {
    if (!pane.sessionId) return;
    // 수동 재시도는 자동 재시도의 횟수·예약도 새로 시작한다.
    if (!automatic) this.clearAttachRetry(pane.leafId);
    const leafId = pane.leafId;
    this.pipelines.get(pane.viewId)?.dispose();
    this.pipelines.delete(pane.viewId);
    this.releaseSessionRoute(pane.sessionId, pane.viewId);
    // 버리는 view는 데몬에서도 뗀다. 컨트롤 연결이 살아 있는 동안 데몬은 view를
    // 스스로 치우지 않으므로, 떼지 않으면 재시도마다 세션의 view 상한(2)을 하나씩
    // 먹어 세 번째부터 "session already has the maximum number of views"로 영영
    // 붙지 못한다. 같은 연결의 RPC는 순서대로 처리되므로 기다리지 않아도 아래
    // attach보다 먼저 빠진다.
    void this.detachView(pane.sessionId, pane.viewId);
    this.disposeView(pane.viewId);
    // 수동 재시도는 깨끗한 상태에서 시작한다(막힘 strikes·재접속 backoff).
    this.replayStallStrikes.delete(leafId);
    this.clearReattachBackoff(leafId);
    this.cancelHealthyTimer(leafId);
    const viewId = this.uuid();
    useWorkbenchStore.setState(s => ({ panes: { ...s.panes, [leafId]: { ...pane, viewId, phase: "replaying", error: null, checkingSession: false } } }));
    useWorkbenchStore.getState().patchLeaf(leafId, { view_id: viewId });
    void this.attachPane(leafId, pane.sessionId, pane.workloadId);
  }

  /**
   * 연결 실패("세션에 연결하지 못했습니다") 뒤의 재시도. 실패 시점의 스토어는 데몬이
   * 재시작됐는지 모른다(복구가 스냅샷을 받기 전에 실패했다) — 먼저 최신 스냅샷을
   * 받아 작업이 끝났는지 본다.
   *  - 끝났고 이어서 열 수 있는 에이전트 대화(claude·codex·opencode)면 곧바로
   *    이어서 연다 — 클릭 한 번.
   *  - 끝났고 "새 셸"을 눌렀으면 새 PTY를 연다.
   *  - 그 밖(아직 살아 있거나 일반 셸)은 새 view로 다시 붙는다(기록 재생).
   * 데몬이 아직 안 올라왔으면 실패 오버레이를 유지한다(다시 재시도할 수 있게).
   */
  private retryHostSnapshot(client: DaemonClient, version: number, registration: symbol | undefined, manual: boolean): Promise<Snapshot> {
    const existing = this.retrySnapshotProbes.get(client);
    // 같은 클라이언트로 호스트를 다시 등록하면 이전 조회를 기다리거나 재사용하지 않는다.
    // 자동 복구는 미응답 조회를 중복하지 않는다. 직접 재시도할 때만 기한이 지난 조회를 교체한다.
    if (existing && existing.registration === registration && !(manual && existing.expired)) {
      return existing.version === version ? existing.promise : Promise.reject(new Error("Host state changed during terminal retry"));
    }
    const raw = Promise.resolve().then(() => client.systemSnapshot());
    let timer: ReturnType<typeof setTimeout>;
    const promise = new Promise<Snapshot>((resolve, reject) => {
      const timeout = () => {
        probe.expired = true;
        reject(new Error(t("terminal.session.checkTimeout")));
      };
      timer = setTimeout(timeout, RETRY_SNAPSHOT_TIMEOUT_MS);
      void raw.then(
        (snapshot) => { clearTimeout(timer); resolve(snapshot); },
        (error) => {
          clearTimeout(timer);
          if (error instanceof RpcClientError && error.code === "BUSY" && error.details?.reason_code === "rpc_deadline") timeout();
          else reject(error);
        },
      );
    });
    const probe = { registration, version, promise, expired: false };
    this.retrySnapshotProbes.set(client, probe);
    const clear = () => { if (this.retrySnapshotProbes.get(client) === probe) this.retrySnapshotProbes.delete(client); };
    void raw.then(clear, clear);
    return promise;
  }

  private async retryFailedPane(pane: PaneMeta, newShell: boolean): Promise<void> {
    const leafId = pane.leafId;
    const hostId = normalizeHostId(pane.hostId);
    const samePane = (): PaneMeta | null => {
      const current = useWorkbenchStore.getState().panes[leafId];
      // 조회 중 session.exited가 도착하면 같은 뷰라도 재연결 결과로 종료 화면을 덮지 않는다.
      return current && current.phase !== "exited" && current.viewId === pane.viewId && current.sessionId === pane.sessionId ? current : null;
    };
    useWorkbenchStore.getState().panePhase(leafId, "replaying", null, "checkingSession");
    let snapshot: Snapshot;
    const registration = () => hostId === "local" ? undefined : this.deps.hosts?.registrationToken?.(hostId);
    const initialRegistration = registration();
    try {
      const client = this.clientForHost(hostId);
      const version = this.hostSchedulingVersions.get(hostId) ?? 0;
      snapshot = await this.retryHostSnapshot(client, version, initialRegistration, true);
      if (this.disposed || !samePane()) return;
      if (registration() !== initialRegistration || this.clientForHost(hostId) !== client) throw new Error("Host changed during terminal retry");
      if ((this.hostSchedulingVersions.get(hostId) ?? 0) !== version) throw new Error("Host state changed during terminal retry; please retry");
      if (hostId === "local") {
        this.applyLocalSnapshot(snapshot);
      } else {
        this.setHostQueue(hostId, snapshot.queue);
        useWorkbenchStore.getState().setQueue([...this.hostQueues.values()].flat());
        this.dropFinishedSessions(snapshot.workloads, hostId);
        for (const workload of snapshot.workloads) {
          this.registerWorkloadHost(workload.workload_id, workload.session_id ?? null, hostId);
          const remoteWorkload = { ...workload, hostId };
          useWorkbenchStore.getState().upsertWorkload(remoteWorkload);
        }
      }
      this.refreshPaneAgents();
    } catch (error) {
      if (this.disposed || !samePane()) return;
      if (registration() !== initialRegistration && samePane()?.phase !== "replaying") return;
      useWorkbenchStore
        .getState()
        .panePhase(leafId, "failed", errorMessage(error, t("terminal.session.attachFailed")));
      return;
    }
    const current = samePane();
    if (!current) return;
    const workload = hostId === "local"
      ? useWorkbenchStore.getState().workloads.find(w => w.workload_id === current.workloadId && workloadHostId(w) === hostId)
      : snapshot.workloads.find(w => w.workload_id === current.workloadId);
    // 데몬이 모르는 작업(재시작으로 사라짐)도 끝난 것으로 본다.
    const finished = workload ? isFinishedWorkload(workload.state) : current.workloadId !== null;
    if (finished) {
      // 끝난 작업의 PTY는 더 이상 살아 있지 않다. 연결 실패(markAttachedPanesFailed)는
      // liveSessions를 비우지 않으므로 여기서 지운다 — 남겨 두면 "재생 중"으로 바꾼 이 창이
      // 자기 대화를 "다른 곳에서 실행 중"으로 잡아 이어서 열지 못한다.
      if (current.sessionId) this.liveSessions.delete(current.sessionId);
      const found = newShell
        ? null
        : await this.findResumableSession(current.workloadId, current.sessionId, current.resume, current.hostId);
      if (this.disposed || !samePane()) return;
      // 같은 대화가 다른 창에서 실행 중이면 그 창으로 옮겨 가지 않는다(restartExitedPane과
      // 같다) — 아래에서 이 창의 기록을 다시 붙여 종료 오버레이로 끝낸다.
      const resume = found && !this.activeAgentSession(found, current.workloadId, current.hostId) ? found : null;
      if (resume) {
        if (current.workloadId) this.linkRecovery(leafId, current.workloadId);
        await this.resumeAgentSession(resume, { leafId });
        if (!this.disposed && samePane()?.phase === "replaying") {
          if (this.startPool.isQueued(leafId)) {
            // 시작 줄에서 차례를 기다린다 — 끝난 작업의 자리로 두고 대기 표시를 보인다.
            useWorkbenchStore.getState().panePhase(leafId, "exited");
          } else {
            // 재개가 이 창을 잡지 못했으면(실행 파일 없음·쓸 수 없는 세션 id — 사유는 알림으로
            // 떴다) "재생 중"에 두지 않고 실패 오버레이로 돌려 다시 시도할 수 있게 한다.
            useWorkbenchStore
              .getState()
              .panePhase(leafId, "failed", pane.error ?? t("terminal.session.attachFailed"));
          }
        }
        return;
      }
      if (newShell) {
        await this.restartExitedPane(current, true);
        return;
      }
    }
    // 살아 있는 세션(일시적 실패)이거나 이어서 열 대화가 없는 셸: 기록을 다시 붙인다.
    this.reattachWithFreshView(current);
  }

  private async restartExitedPane(pane: PaneMeta, newShell: boolean): Promise<void> {
    const found = newShell ? null : await this.findResumableSession(pane.workloadId, pane.sessionId, pane.resume, pane.hostId);
    const current = useWorkbenchStore.getState().panes[pane.leafId];
    if (this.disposed || current?.viewId !== pane.viewId || current.sessionId !== pane.sessionId) return;
    // 같은 대화가 다른 창에서 이미 실행 중이면(재개 기록이 있는 창이라도) 이 창은 일반
    // 터미널과 같다 — 그 창으로 옮겨 가지도, 아무 일 없이 끝나지도 않고 이 자리에서 새 셸을 연다.
    const resume = found && !this.activeAgentSession(found, pane.workloadId, pane.hostId) ? found : null;
    // 이 자리에서 새로 시작하는 실행이 끝난 작업을 이어받는다(최근 종료에서 뺀다).
    if (pane.workloadId) this.linkRecovery(pane.leafId, pane.workloadId);
    if (resume) {
      await this.resumeAgentSession(resume, { leafId: pane.leafId });
      return;
    }
    // 일반 셸 또는 명시적인 새 셸은 새 PTY를 사용한다. 마지막 경로가 사라졌으면 대체 경로로 연다.
    // 재개에 실패한 창은 아직 경로가 없을 수 있다 — 그 대화의 경로(→ 상위)를 잇는다.
    const remote = normalizeHostId(current.hostId) !== "local";
    const cwds = remote ? [current.cwd || current.resume?.cwd || ""] : this.cwdCandidates(current.cwd, current.resume?.cwd);
    // 같은 ID로 다시 등록한 호스트에는 이전 셸 경로와 인자를 넘기지 않는다.
    const retry = newShell ? undefined : this.retryShellByView.get(current.viewId);
    const shell = retry && retry.client === this.clientForHost(current.hostId) ? retry.shell : undefined;
    // 최근 종료에서 새 셸 시작만 실패했다면 이미 재생한 출력과 구분선을 그대로 잇는다.
    const keepView = !newShell && current.phase === "failed" && !current.sessionId &&
      !current.resume && this.recoveryOrigins.has(current.leafId);
    const grid = keepView ? this.terminalGrid(current.viewId) : undefined;
    this.resetPaneForFreshPty(pane.leafId, current, { keepView });
    await this.launchShell(pane.leafId, cwds[0], remote ? { shell, grid } : {
      shell, grid, fallbackCwds: cwds.slice(1), retryRequest: shell ? retry?.request : undefined,
    });
  }

  /**
   * 끝난 세션 자리를 새 PTY로 갈아 끼울 준비: 파이프라인·출력 경로·뷰를
   * 버리고 pane을 빈 상태(새 viewId, session/workload 없음, starting)로
   * 되돌린다. 이 시점이 사용자가 새 실행을 시작한 순간이므로 "이어서 열
   * 수 있음" 기록도 함께 지운다 — 재개 오버레이가 남아 있지 않게.
   */
  private resetPaneForFreshPty(leafId: string, pane: PaneMeta, options: { keepView?: boolean } = {}): void {
    // 이 자리에서 차례를 기다리던 이어서 열기는 무효다(사용자가 다른 실행을 골랐다).
    this.startPool.cancel(leafId);
    this.pipelines.get(pane.viewId)?.dispose();
    this.pipelines.delete(pane.viewId);
    this.releaseSessionRoute(pane.sessionId, pane.viewId);
    this.forgetSessionText(pane.sessionId, pane.hostId);
    // 끝난 세션의 화면 스냅샷은 새 PTY에 쓸 수 없다.
    if (pane.sessionId) this.forgetReplaySnapshot(pane.sessionId);
    if (pane.workloadId) this.workloadSession.delete(pane.workloadId);
    if (pane.sessionId) this.liveSessions.delete(pane.sessionId);
    if (pane.sessionId) {
      const ref = this.sessionIndex.get(pane.sessionId);
      if (ref && ref.leafId === leafId) this.sessionIndex.delete(pane.sessionId);
      // 데몬에서도 이 view를 뗀다. 브리지 채널만 놓으면 데몬은 끝난 세션을 여전히 "보는 중"으로
      // 여겨 출력 펌프를 20ms마다 돌리고, 저널 보존 정리에서도 빼 연결이 끊길 때까지 붙들어 둔다.
      void this.detachView(pane.sessionId, pane.viewId);
    }
    // keepView: 화면(xterm)과 그 안의 출력은 두고 세션만 비운다 — 최근 종료 복구가
    // 재생한 출력 아래에서 새 셸을 잇는다. 이전 pipeline에 묶인 fit handler만 푼다.
    let newViewId = pane.viewId;
    if (options.keepView) {
      this.deps.registry.setFitHandler(pane.viewId, null);
    } else {
      this.disposeView(pane.viewId);
      newViewId = this.uuid();
    }
    useWorkbenchStore.setState((s) => ({
      panes: {
        ...s.panes,
        [leafId]: {
          ...pane,
          viewId: newViewId,
          scrollOffset: 0,
          sessionId: null,
          workloadId: null,
          phase: "starting",
          error: null,
          agent: null,
          pendingStart: null,
          flowBlocked: false,
        },
      },
    }));
    // 위 setState는 불러온 쪽이 들고 있던 pane을 펼치므로 resume이 그대로
    // 남는다 — 지우는 것은 그 뒤에 store 동작으로 한다(한 곳에서만 지운다).
    useWorkbenchStore.getState().paneResume(leafId, null);
    useWorkbenchStore.getState().patchLeaf(leafId, { view_id: newViewId, session_id: null });
  }

  /**
   * 이어서 열 대화별로 지금 시작 줄에 있거나 시작 중인 자리(대화 열쇠 → leaf id, 자리를
   * 만들기 전이면 빈 문자열). 같은 대화를 두 번 띄우지 않고 그 자리로 보낸다.
   */
  private readonly pendingAgentResumes = new Map<string, string>();

  /**
   * 기록된 에이전트 세션을 사용자가 연결·재실행할 때 이어서 연다(계속 버튼·세션 목록·
   * 모두 재개·연결 실패 재시도).
   *
   * - program: 기록된 절대 경로 → 없으면 시스템 probe. 둘 다 없으면 토스트.
   * - argv: `claude --resume <id>` / `opencode --session <id>` / `codex resume <id>`(codex는 하위 명령이
   *   먼저), 자율 실행 설정이 켜져 있으면 그 플래그가 붙는다.
   * - cwd: 반드시 기록된 cwd. 포커스된 pane의 cwd를 쓰지 않는다.
   * 실행은 기존 셸 경로(launchShell → mode "shell")를 그대로 타되, 시작 줄(P2-5)을
   * 거친다: 지금 띄울 수 있으면 곧바로 띄우고 실행이 끝날 때까지 기다린다. 줄에서
   * 기다리게 되면 자리만 잡고(새 pane은 "시작 중"으로 만들고 기존 pane은 그대로 둔다)
   * 곧바로 돌아온다 — 세션 목록 대화상자가 메모리 여유를 30초씩 기다리지 않는다.
   * 기다리는 pane은 이유와 "지금 시작"을 보인다.
   */
  async resumeAgentSession(
    info: AgentResumeInfo,
    target: { leafId: string } | { newPane: true; hostId?: string },
  ): Promise<void> {
    if (this.disposed) return;
    const state = useWorkbenchStore.getState();
    const pane = "leafId" in target ? state.panes[target.leafId] ?? null : null;
    if ("leafId" in target && !pane) return;
    const hostId = normalizeHostId("newPane" in target
      ? target.hostId ?? (state.focusedLeafId ? state.panes[state.focusedLeafId]?.hostId : undefined)
      : pane?.hostId);
    const key = agentResumeKey(info, hostId);
    // 지금 막 실행 파일을 찾는 중이면(곧 줄에 선다) 그 요청이 자리를 잡을 때까지 기다린다.
    if (this.preparingAgentResumes.has(key)) return;
    const pending = this.pendingAgentResumes.get(key);
    if (pending !== undefined) {
      if (this.pendingResumeIsLive(pending)) {
        // 같은 대화가 이미 줄에 있거나 시작 중이다 — 그 자리로 간다.
        if (pending) this.focusLeaf(pending);
        return;
      }
      // 줄에도 없고 시작 중도 아닌 낡은 열쇠 — 남겨 두면 이 대화는 앱을 다시 열 때까지
      // 영영 열리지 않으므로 여기서 치우고 그대로 진행한다.
      this.pendingAgentResumes.delete(key);
    }
    // 끝났거나 연결에 실패한 pane 자신의 작업은 "실행 중인 대화"로 세지 않는다 —
    // 낡은 스토어가 그 작업을 아직 RUNNING으로 알아도 같은 자리에 이어서 연다.
    const active = this.activeAgentSession(
      info,
      pane?.phase === "exited" || pane?.phase === "failed" ? pane.workloadId : null,
      hostId,
    );
    if (active) {
      this.focusLiveConversation(active);
      // 옮겨 간 것만으로는 '이어서 열기'가 눌린 줄 모른다 — 조용히 끝나지 않게 알린다.
      this.refuseResume(t("terminal.resume.alreadyRunning"));
      return;
    }
    this.preparingAgentResumes.add(key);
    this.pendingAgentResumes.set(key, pane?.leafId ?? "");
    let owner = pane?.leafId ?? "";
    let accepted = false;
    try {
      const shell = await this.agentResumeShell(info, hostId);
      if (!shell || this.disposed) return;
      let slot: { leafId: string; viewId: string; sessionId: string | null; fresh: boolean };
      if (pane) {
        const current = useWorkbenchStore.getState().panes[pane.leafId];
        if (!current || current.viewId !== pane.viewId) {
          // 실행 파일을 찾는 사이 자리가 바뀌었다 — 버튼이 남아 있으면 다시 누르라고 알린다.
          if (current) this.notifyResumeSlotChanged(pane.leafId, info);
          return;
        }
        slot = { leafId: current.leafId, viewId: current.viewId, sessionId: current.sessionId, fresh: false };
      } else {
        const created = this.createAgentPane(info, hostId);
        if (!created) return;
        slot = { ...created, sessionId: null, fresh: true };
      }
      this.pendingAgentResumes.set(key, slot.leafId);
      owner = slot.leafId;
      let startedViewId: string | null = null;
      const job: AgentStartJob = {
        id: slot.leafId,
        cancelled: () => this.agentSlotTaken(slot),
        start: async () => {
          try {
            startedViewId = await this.launchAgentInPane(slot.leafId, slot.viewId, info, shell, { fresh: slot.fresh });
          } finally {
            this.releaseAgentResumeKey(key, slot.leafId);
          }
        },
        settled: () => this.agentStartSettled(slot.leafId, startedViewId),
        dropped: (reason) => {
          this.releaseAgentResumeKey(key, slot.leafId);
          // 기다리는 사이 자리가 바뀌어 버려졌다 — 버튼이 남아 있으면 다시 누르라고 알린다.
          // 사용자가 직접 다른 일을 골라 뺀 것(새 셸·닫기)에는 알리지 않는다.
          if (reason === "invalid") this.notifyResumeSlotChanged(slot.leafId, info);
        },
      };
      let started: Promise<void> | null;
      try {
        started = this.startPool.enqueue(job);
      } catch {
        // 줄에 세우다 깨지면 열쇠가 남아 다음 클릭이 영영 무음이 된다 — 풀고 알린다.
        this.releaseAgentResumeKey(key, slot.leafId);
        this.toast(t("terminal.resume.launchFailed"));
        return;
      }
      // 줄에 남았거나 시작 슬롯을 쥐고 있으면 열쇠는 그 작업이 풀 때까지 둔다.
      accepted = this.startPool.holds(slot.leafId);
      if (started) await started;
    } finally {
      this.preparingAgentResumes.delete(key);
      if (!accepted && this.pendingAgentResumes.get(key) === owner) this.pendingAgentResumes.delete(key);
    }
  }

  /** 시작 줄에서 기다리는 pane을 지금 띄운다("지금 시작" — 압력·간격·동시 시작 수를 건너뛴다). */
  startPendingNow(leafId: string): void {
    this.startPool.startNow(leafId);
  }

  /** 이 pane이 시작 줄에서 차례를 기다리는 중인가. */
  isStartPending(leafId: string): boolean {
    return this.startPool.isQueued(leafId);
  }

  /** 대화 열쇠가 아직 그 자리의 것이면 놓는다(다른 자리가 이어받았으면 그대로 둔다). */
  private releaseAgentResumeKey(key: string, leafId: string): void {
    if (this.pendingAgentResumes.get(key) === leafId) this.pendingAgentResumes.delete(key);
  }

  /** 지금 막 실행 파일을 찾고 있는 대화(줄에 세우기 전) — 같은 대화를 겹쳐 준비하지 않는다. */
  private readonly preparingAgentResumes = new Set<string>();

  /** 열쇠가 가리키는 자리가 실제로 줄에 있거나 시작 중인가. */
  private pendingResumeIsLive(leafId: string): boolean {
    if (!leafId) return false;
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (!pane) return false;
    return this.startPool.holds(leafId) || pane.phase === "starting" || pane.phase === "live";
  }

  /** 그 pane이 아직 같은 대화를 이어서 열기를 기다리는가(버려진 뒤에도 버튼이 남아 있는가). */
  private resumeStillWanted(leafId: string, info: AgentResumeInfo): boolean {
    const pane = useWorkbenchStore.getState().panes[leafId];
    return Boolean(pane && pane.resume?.agent === info.agent && pane.resume.agentSessionId === info.agentSessionId);
  }

  /** 자리가 바뀌어 이어서 열지 못했음을 알린다 — 버튼이 남아 있을 때만(닫았거나 새 셸을 고른 뒤에는 조용히). */
  private notifyResumeSlotChanged(leafId: string, info: AgentResumeInfo): void {
    if (this.disposed || !this.resumeStillWanted(leafId, info)) return;
    this.toast(t("terminal.resume.slotChanged"));
  }

  /**
   * 줄에서 기다리는 사이 그 자리를 다른 일이 가져갔는가(닫기·새 view·새 실행). 새로 만든
   * pane은 시작 중인 빈 자리로 남아 있어야 하고, 기존 pane은 같은 view·세션이어야 한다.
   */
  private agentSlotTaken(slot: { leafId: string; viewId: string; sessionId: string | null; fresh: boolean }): boolean {
    if (this.disposed) return true;
    const pane = useWorkbenchStore.getState().panes[slot.leafId];
    if (!pane || pane.viewId !== slot.viewId || pane.sessionId !== slot.sessionId) return true;
    return slot.fresh ? pane.phase !== "starting" : pane.phase === "starting" || pane.phase === "live";
  }

  /**
   * 시작 줄 슬롯을 놓아도 되는가 — 새 pane의 작업이 에이전트를 보고했거나(기동 비용의
   * 큰 부분이 지났다), 시작이 실패·종료로 끝났거나, 자리가 사라졌다.
   */
  private agentStartSettled(leafId: string, viewId: string | null): boolean {
    if (this.disposed || viewId === null) return true;
    const state = useWorkbenchStore.getState();
    const pane = state.panes[leafId];
    if (!pane || pane.viewId !== viewId) return true;
    if (pane.phase === "failed" || pane.phase === "exited") return true;
    if (!pane.workloadId) return false;
    return Boolean(state.workloadById.get(pane.workloadId)?.agent);
  }

  /**
   * 이어서 열 셸(실행 파일·인자). 인자를 먼저 만든다: 플래그로 해석될 세션 id("-…")나
   * 경로처럼 보이는 값은 여기서 멈춘다 — 기록이 오염됐을 때의 방어선(isSafeSessionId).
   * 쓸 수 없으면 사유를 알리고 null.
   */
  private async agentResumeShell(info: AgentResumeInfo, hostId?: string): Promise<ShellSpec | null> {
    const argv = resumeArgv(
      info.agent,
      info.agentSessionId,
      autonomySetting(info.agent, usePreferences.getState()),
      isRunConversation(info.agentSessionId) ? info.cwd : undefined,
    );
    if (!argv) {
      this.toast(t("terminal.resume.launchFailed"));
      return null;
    }
    const saved = info.program;
    const remote = normalizeHostId(hostId) !== "local";
    let platform = this.deps.platform;
    if (remote) {
      try {
        const host = this.clientForHost(hostId);
        const known = this.hostPlatforms.get(normalizeHostId(hostId));
        if (known) platform = known;
        else {
          const details = await host.hostInfo?.();
          if (!details) throw new Error("host.info unavailable");
          platform = hostPlatform(details.os);
          this.hostPlatforms.set(normalizeHostId(hostId), platform);
        }
      } catch {
        this.refuseResume(t("terminal.resume.noProgram", { name: agentDisplayName(info.agent) }));
        return null;
      }
    }
    const reusable = saved && (platform !== "windows" ||
      (isAbsolutePath(saved, "windows") && /\.exe$/i.test(saved) && !/[\\/]node\.exe$/i.test(saved)));
    const located = remote && !reusable
      ? await this.clientForHost(hostId).hostLocateProgram?.(info.agent).catch(() => null)
      : null;
    const command = reusable ? { program: saved, argv: [] } : remote
      ? located ? { program: located, argv: [] } : null
      : await this.deps.resolveAgentCommand?.(info.agent, saved).catch(() => null);
    if (this.disposed) return null;
    if (!command) {
      this.refuseResume(t("terminal.resume.noProgram", { name: agentDisplayName(info.agent) }));
      return null;
    }
    return { program: command.program, argv: [...command.argv, ...argv], label: agentDisplayName(info.agent), agent: info.agent };
  }

  /**
   * 이어서 열 대화의 새 pane(기록된 cwd)을 만든다 — 실행은 시작 줄이 한다. 자리를 못
   * 만들었는데 아무 문구도 없으면(포커스된 pane 없음 등) 사용자에게는 아무 일도 안
   * 일어난 것처럼 보이므로 그때만 알린다. 한도·공간 부족은 splitFocused가 더
   * 구체적으로 말했으니 덮지 않는다.
   */
  private createAgentPane(info: AgentResumeInfo, hostId: string): { leafId: string; viewId: string } | null {
    const before = useWorkbenchStore.getState().panes;
    const { toast: toastBefore, toastCount: countBefore } = useWorkbenchStore.getState();
    const created = this.newTerminalAt(info.cwd, { deferLaunch: true, hostId });
    const pane = created
      ? Object.values(useWorkbenchStore.getState().panes).find((candidate) => !before[candidate.leafId])
      : undefined;
    if (!pane) {
      // 같은 안내가 거듭 뜨면 글은 그대로고 횟수만 는다 — 그것도 새로 뜬 안내다(구체적인 사유를 일반 문구로 덮지 않는다).
      const said = useWorkbenchStore.getState();
      if (said.toast === toastBefore && said.toastCount === countBefore) this.toast(t("terminal.resume.launchFailed"));
      else this.resumeRefusal = said.toast;
      return null;
    }
    useWorkbenchStore.getState().paneResume(pane.leafId, info);
    return { leafId: pane.leafId, viewId: pane.viewId };
  }

  /**
   * 시작 줄 차례가 온 이어서 열기를 실제로 띄운다. 기존 자리면 새 PTY 자리로 갈아
   * 끼우고(재개 정보는 남긴다), 새로 만든 자리면 그대로 실행한다. 시작했으면 실행한
   * view id를, 그사이 자리가 바뀌었으면 null을 돌려준다.
   */
  private async launchAgentInPane(
    leafId: string,
    viewId: string,
    info: AgentResumeInfo,
    shell: ShellSpec,
    options: { fresh: boolean },
  ): Promise<string | null> {
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (this.disposed || !pane || pane.viewId !== viewId) return null;
    try {
      if (!options.fresh) {
        this.resetPaneForFreshPty(leafId, pane);
        useWorkbenchStore.getState().paneResume(leafId, info);
      }
      const launchedViewId = useWorkbenchStore.getState().panes[leafId]?.viewId ?? null;
      await this.launchShell(leafId, info.cwd, { shell });
      return launchedViewId;
    } catch {
      // launchShell은 스스로 pane에 실패를 남기지만, 그 바깥이 깨지면 아무
      // 표시도 남지 않는다 — 재개가 실패했다는 것만이라도 알린다.
      this.toast(t("terminal.resume.launchFailed"));
      return null;
    }
  }

  /**
   * newTerminal과 같되 cwd를 강제한다(기록된 경로에서 재개).
   * 반환값은 "pane을 만들었는가" — 호출자가 조용한 실패를 알릴 수 있게.
   * `deferLaunch`면 자리만 만들고 실행은 호출자가 한다(시작 줄).
   */
  private newTerminalAt(cwd: string, options: { deferLaunch?: boolean; hostId?: string } = {}): boolean {
    return this.splitFocused(this.newTerminalAxis(), cwd, options);
  }

  // -------------------------------------------------------------- pane close

  /** User-facing close requests honor the saved preference or ask once per group. */
  requestClosePanes(leafIds: string[], tabId?: string): void {
    const panes = leafIds.map(id => useWorkbenchStore.getState().panes[id]).filter(Boolean);
    if (!panes.length || panes.every(p => p.phase === "exited") || usePreferences.getState().terminateOnClose) {
      void this.confirmClosePanes(leafIds, true, tabId);
      return;
    }
    useWorkbenchStore.getState().openModal({ kind: "close-panes", leafIds, tabId });
  }

  /** Closing the entire workspace is destructive enough to always require an explicit choice. */
  requestCloseAllTabs(): void {
    const state = useWorkbenchStore.getState();
    if (!state.tabs.length) return;
    // mission 탭은 닫기 확인에 들어가지 않는다(05 §10: close all은 mission을
    // 숨긴다) — 확인 대상은 일반 terminal pane뿐이다.
    const leafIds = state.tabs.flatMap((tab) =>
      tab.kind === "terminal" && tab.root ? listLeaves(tab.root).map((leaf) => leaf.id) : [],
    );
    if (leafIds.length === 0) {
      // 종료 확인이 필요한 일반 terminal이 없다: mission 숨김만 남는다 → 바로 실행.
      for (const tab of Array.from(useWorkbenchStore.getState().tabs)) {
        useWorkbenchStore.getState().closeTab(tab.id);
      }
      return;
    }
    state.openModal({ kind: "close-panes", leafIds, closeAllTabs: true });
  }

  async confirmClosePanes(
    leafIds: string[],
    terminate: boolean,
    tabId?: string,
    closeAllTabs = false,
  ): Promise<void> {
    const tabIds = closeAllTabs
      ? useWorkbenchStore.getState().tabs.map((tab) => tab.id)
      : tabId ? [tabId] : leafIds.map((leafId) => this.terminalTabOf(leafId));
    const detaches: Promise<void>[] = [];
    if (terminate) {
      // Capture every target before waiting: a queued leaf can be reattached
      // with a different view while another host is still responding.
      const panes = useWorkbenchStore.getState().panes;
      const targets = [...new Set(leafIds)].flatMap((leafId) => panes[leafId] ? [panes[leafId]] : []);
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < targets.length) {
          const target = targets[next++];
          if (!sameCloseTarget(useWorkbenchStore.getState().panes[target.leafId], target)) continue;
          await this.closePane(target.leafId, true);
        }
      };
      await Promise.all(Array.from({ length: Math.min(CLOSE_PANES_CONCURRENCY, targets.length) }, worker));
    } else {
      for (const leafId of leafIds) detaches.push(this.closePane(leafId, false));
    }
    if (!this.disposed) {
      // 종료 응답을 기다리는 사이 같은 탭에 새 창이 들어올 수 있다.
      for (const id of new Set(tabIds)) {
        const state = useWorkbenchStore.getState();
        const tab = state.tabs.find((candidate) => candidate.id === id);
        if (tab && (tab.kind === "terminal" ? !tab.root : closeAllTabs)) state.closeTab(tab.id);
      }
    }
    await Promise.all(detaches);
  }

  private pendingReservedLaunch(pane: PaneMeta | undefined): boolean {
    return pane?.reservedPlacement === true && pane.reservedLaunchUncertain === true && pane.phase === "starting" && !pane.sessionId;
  }

  private readonly pendingPaneCloses = new Map<string, Promise<void>>();

  async closePane(leafId: string, terminate = true): Promise<void> {
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (!pane) return;
    const existing = this.pendingPaneCloses.get(pane.viewId);
    if (existing) return existing;
    if (terminate && pane.workloadId) {
      // Share the entire close, including detach, so repeated requests cannot
      // send a second cancel or remove the recovery pane while it is pending.
      const pending = Promise.resolve().then(() => this.closePaneOnce(leafId, terminate, pane));
      this.pendingPaneCloses.set(pane.viewId, pending);
      try {
        await pending;
      } finally {
        if (this.pendingPaneCloses.get(pane.viewId) === pending) this.pendingPaneCloses.delete(pane.viewId);
      }
      return;
    }
    return this.closePaneOnce(leafId, terminate, pane);
  }

  private async closePaneOnce(leafId: string, terminate: boolean, pane: PaneMeta): Promise<void> {
    const initial = useWorkbenchStore.getState().panes[leafId];
    if (!sameCloseTarget(initial, pane)) return;
    if (this.pendingReservedLaunch(pane)) {
      this.toast("Reserved shell is still starting. Wait for its result before closing this pane.");
      return;
    }
    if (terminate && pane.workloadId) {
      // Keep the live view attached until the daemon accepts termination.
      // An already exited ordinary shell can still be closed after its workload expires.
      const requireAcknowledgement = pane.phase !== "exited" || pane.reservedPlacement === true;
      const accepted = await this.terminateWorkload(pane.workloadId, pane.sessionId, requireAcknowledgement);
      if (!accepted && requireAcknowledgement) return;
      const current = useWorkbenchStore.getState().panes[leafId];
      if (!sameCloseTarget(current, pane)) return;
    }
    // 종료가 거절되면 복구를 유지한다. 닫기가 확정되면 detach 대기 중 새 view가 생기지 않게 한다.
    this.clearAttachRetry(leafId);
    this.clearReattachBackoff(leafId);
    this.cancelHealthyTimer(leafId);
    this.replayStallStrikes.delete(leafId);
    this.deferredAttaches.delete(leafId);
    this.pendingShellRecoveries.delete(leafId);
    this.recoveryOrigins.delete(leafId);
    // 닫는 자리에서 차례를 기다리던 이어서 열기는 띄우지 않는다.
    this.startPool.cancel(leafId);
    if (!terminate && pane.phase === "starting" && !pane.sessionId) this.detachedPendingLaunches.add(leafId);
    const pipeline = this.pipelines.get(pane.viewId);
    pipeline?.dispose();
    this.pipelines.delete(pane.viewId);
    this.releaseSessionRoute(pane.sessionId, pane.viewId);
    this.forgetSessionText(pane.sessionId, pane.hostId);
    let detach: Promise<void> | undefined;
    if (pane.sessionId) {
      const ref = this.sessionIndex.get(pane.sessionId);
      if (ref && ref.leafId === leafId) this.sessionIndex.delete(pane.sessionId);
      // 닫은 pane의 화면 스냅샷은 다시 쓸 일이 없다(다시 붙이면 저널을 재생한다).
      this.forgetReplaySnapshot(pane.sessionId);
      detach = this.detachView(pane.sessionId, pane.viewId);
    }
    if (terminate && detach) await detach;
    // 종료·detach를 기다리는 동안 같은 자리에 다시 연결한 pane은 새 작업이다.
    // 이전 요청이 뒤늦게 끝나도 그 view와 화면 상태를 닫지 않는다.
    const current = useWorkbenchStore.getState().panes[leafId];
    if (sameCloseTarget(current, pane)) {
      // 창만 닫으면 응답을 기다리는 동안에도 최근 세션에서 이미 닫은 창을 고르지 않게 한다.
      this.disposeView(pane.viewId);
      // 종료 응답을 기다리는 동안 새 탭으로 옮긴 창도 마지막 창이면 그 탭과 함께 닫는다.
      const store = useWorkbenchStore.getState();
      const lastPaneTab = terminate && store.tabs.find(tab =>
        tab.kind === "terminal" && tab.root?.kind === "leaf" && tab.root.id === leafId);
      if (lastPaneTab) store.closeTab(lastPaneTab.id);
      else store.applyClose(leafId);
    }
    return detach;
  }

  /**
   * 브리지의 view별 출력 채널을 놓아준다 — pipeline을 버릴 때마다(닫기·
   * 재시도·컨트롤러 폐기). 안 그러면 Rust 채널과 웹뷰 콜백이 pane 수명을
   * 넘어 영구히 남는다(장기 실행 누수의 프론트 쪽 절반).
   */
  private releaseSessionRoute(sessionId: string | null, viewId: string): void {
    this.dismissKimiHandoff(viewId);
    if (!sessionId || this.pendingViewDetaches.get(sessionId)?.viewId === viewId) return;
    try {
      this.clientForView(viewId).sessionUnsubscribe?.({ session_id: sessionId, view_id: viewId });
    } catch {
      // 전송 실패는 무시한다 — 재접속이 표를 통째로 비운다.
    }
  }

  /** 같은 세션에서 연속으로 창을 바꾸면 마지막 detach까지 기다릴 수 있게 한다. */
  private async detachView(sessionId: string, viewId: string): Promise<void> {
    const previous = this.pendingViewDetaches.get(sessionId);
    // 종료 응답을 기다리는 동안 같은 창에서 새 셸을 열면 이전 view의 해제를 공유한다.
    if (previous?.viewId === viewId) return previous.promise;
    // 앞선 해제를 기다리는 사이 disposeView가 호스트 정보를 지울 수 있다.
    const hostId = this.viewHosts.get(viewId);
    const detach = async () => {
      try {
        await this.clientForHost(hostId).sessionDetach({ session_id: sessionId, view_id: viewId });
      } catch {
        // 연결이 끊겼으면 데몬이 view를 치운다. 화면 닫기와 다음 연결은 계속한다.
      }
    };
    const pending = { viewId, promise: previous ? previous.promise.then(detach) : detach() };
    this.pendingViewDetaches.set(sessionId, pending);
    await pending.promise;
    if (this.pendingViewDetaches.get(sessionId) === pending) this.pendingViewDetaches.delete(sessionId);
  }

  /** 세션에 묶인 기록(패턴 감지용 꼬리·쿨다운, 데몬 재시작 표시)을 세션과 함께 버린다. */
  private forgetSessionText(sessionId: string | null, hostId?: string | null): void {
    if (!sessionId) return;
    this.clearUnobservedActivity(sessionId, hostId);
    this.patternCooldown.clear(sessionId);
    this.patternTails.delete(sessionId);
    this.dropMcodeTrust(sessionId);
    this.daemonRestartedSessions.delete(sessionId);
  }

  /** 다른 view가 계속 관찰하는 세션의 활동은 유지한다. */
  private clearUnobservedActivity(sessionId: string, hostId?: string | null): void {
    for (const [viewId, pipeline] of this.pipelines) {
      const pane = Object.values(useWorkbenchStore.getState().panes).find(candidate => candidate.viewId === viewId);
      if (pipeline.sessionId === sessionId && normalizeHostId(pane?.hostId) === normalizeHostId(hostId)) return;
    }
    clearTerminalActivity(activitySessionKey(hostId, sessionId));
    useSummaryStore.getState().forget(hostId, sessionId);
  }

  /** 재시도 대기 중이라 pipeline이 없는 pane도 컨트롤러와 함께 정리한다. */
  private activitySessions(): Map<string, string> {
    const sessions = new Map<string, string>();
    const paneViews = new Set<string>();
    for (const pane of Object.values(useWorkbenchStore.getState().panes)) {
      paneViews.add(pane.viewId);
      if (pane.sessionId && (this.pipelines.has(pane.viewId) || this.deps.registry.get(pane.viewId))) sessions.set(activitySessionKey(pane.hostId, pane.sessionId), pane.sessionId);
    }
    for (const [viewId, pipeline] of this.pipelines) {
      if (!paneViews.has(viewId)) sessions.set(activitySessionKey(this.sessionHosts.get(pipeline.sessionId), pipeline.sessionId), pipeline.sessionId);
    }
    return sessions;
  }

  // ------------------------------------------------------------------ quit

  /** 종료 확인용 작업 ID. 같은 호스트의 목록과 창에 중복된 작업만 한 번 센다. */
  activeWorkloadIds(): string[] {
    const state = useWorkbenchStore.getState();
    const ids = new Map<string, string>();
    for (const workload of state.workloads) {
      if (!isFinishedWorkload(workload.state)) {
        ids.set(scopedWorkloadKey(workloadHostId(workload), workload.workload_id), workload.workload_id);
      }
    }
    for (const pane of Object.values(state.panes)) {
      if (pane.workloadId && pane.phase !== "exited" && pane.phase !== "failed") {
        ids.set(scopedWorkloadKey(pane.hostId, pane.workloadId), pane.workloadId);
      }
    }
    return [...ids.values()];
  }

  /**
   * 앱 종료 요청(트레이 종료·앱 메뉴 Quit·팔레트). Rust 워치독을 먼저 풀고,
   * 살아 있는 터미널이 없거나 설정(quitBehavior)이 정해져 있으면 바로
   * 결정하며, 그 밖에는 묻는다. 대화상자가 이미 떠 있으면 그대로 둔다.
   */
  requestQuit(): void {
    if (this.disposed) return;
    void this.deps.quit?.ack();
    if (this.quitInFlight) return;
    if (useWorkbenchStore.getState().modal?.kind === "quit") {
      // 확인 중 창을 숨긴 뒤 다시 종료를 요청하면 기존 선택을 유지한 채 창만 앞으로 가져온다.
      void this.deps.quit?.reveal();
      return;
    }
    // 저장하지 않은 자동 입력 초안은 앱을 끝내면 사라진다. 터미널이 없거나 종료 방식을 기억해 둔 경우에도 먼저 알린다.
    if (unsavedAutomationDraft()) {
      useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 0, draftLoss: true });
      void this.deps.quit?.reveal();
      return;
    }
    void this.decideQuit();
  }

  /**
   * 초안 손실 경고에서 종료를 골랐다. 터미널은 경고가 없을 때와 똑같이 정한다: 바로 끝내면 그 진행을 돌려주고,
   * 터미널을 어떻게 할지 물어야 하면 그 대화상자로 바꾸고 null을 돌려준다.
   */
  continueQuit(): Promise<void> | null {
    if (this.disposed) return null;
    return this.quitInFlight ?? this.decideQuit();
  }

  private decideQuit(): Promise<void> | null {
    const active = this.activeWorkloadIds();
    const behavior = usePreferences.getState().quitBehavior;
    if (active.length === 0 || behavior === "keep") {
      return this.confirmQuit(false);
    }
    if (behavior === "terminate") {
      return this.confirmQuit(true);
    }
    this.showQuitDialog(active.length);
    return null;
  }

  private showQuitDialog(sessions: number): void {
    useWorkbenchStore.getState().openModal({ kind: "quit", sessions });
    // 트레이에 숨어 있던 창이면 대화상자가 보이도록 앞으로 가져온다.
    void this.deps.quit?.reveal();
  }

  /**
   * 종료 결정. `terminate`면 살아 있는 작업을 모두 강제 종료하고 완료를 확인한 뒤
   * 저장 배치를 비우고 종료한다 — 다음 실행이 죽은 세션을 복원하려 들지
   * 않게. 유지면 배치는 그대로 두어 다음 실행이 다시 연결한다.
   */
  confirmQuit(terminate: boolean, { remember = false }: { remember?: boolean } = {}): Promise<void> {
    if (this.quitInFlight) return this.quitInFlight;
    this.quitInFlight = (async () => {
      if (terminate) await this.terminateAllForQuit();
      // 터미널을 남겨 두고 끝낼 때만: 다음 시작이 저널 전체를 다시 재생하지 않도록 화면을 저장한다.
      else await this.flushReplaySnapshots();
      // 네이티브 종료가 성공하면 웹뷰도 닫힌다. 준비를 마친 뒤 종료 요청 직전에 선택을 저장한다.
      const preferences = usePreferences.getState();
      const choice = terminate ? "terminate" : "keep";
      if (remember) preferences.setQuitBehavior(choice);
      // 보내지 않은 초안은 비동기로 저장된다: 남은 저장을 최대 1초 기다린다.
      await useDraftStore.flush(1_000);
      try {
        await this.deps.quit?.exit();
      } catch {
        if (remember && usePreferences.getState().quitBehavior === choice) {
          preferences.setQuitBehavior(preferences.quitBehavior);
        }
        this.toast(t("quit.exitFailed"));
        return;
      }
      const store = useWorkbenchStore.getState();
      if (store.modal?.kind === "quit") store.closeModal();
    })().catch((error) => {
      // 자동 종료가 실패하면 저장한 선택을 바꾸지 않고 이번만 앱을 닫을 수 있게 한다.
      // 초안 손실 경고에서 바로 끝내려다 실패했을 때도 터미널 선택 창으로 바꾼다.
      const modal = useWorkbenchStore.getState().modal;
      if (terminate && !this.disposed && (modal?.kind !== "quit" || modal.draftLoss)) {
        this.showQuitDialog(this.activeWorkloadIds().length);
      }
      this.toast(errorMessage(error, t("quit.failed")));
    }).finally(() => {
      this.quitInFlight = null;
    });
    return this.quitInFlight;
  }

  /** 종료 결정이 진행 중인가 — 진행 중엔 바깥 클릭으로 취소하지 않는다. */
  get quitPending(): boolean {
    return this.quitInFlight !== null;
  }

  /** 대화상자 취소 — Rust 쪽 대기 상태도 함께 푼다. */
  cancelQuit(): void {
    const store = useWorkbenchStore.getState();
    if (store.modal?.kind === "quit") store.closeModal();
    void this.deps.quit?.cancel();
  }

  private readonly pendingQuitCancellations = new WeakMap<DaemonClient, Map<string, Promise<void>>>();

  private async terminateAllForQuit(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(t("quit.failed"))), QUIT_CANCEL_TIMEOUT_MS);
    });
    let expired = false;
    const requested = new Set<string>();
    const terminate = async () => {
      const manager = this.deps.hosts;
      const clients = new Map<string, DaemonClient>([["local", this.deps.client]]);
      for (const hostId of manager?.hostIds() ?? []) {
        if (hostId !== "local") clients.set(hostId, manager!.get(hostId));
      }
      const checkHosts = () => {
        if (manager) {
          const current = manager.hostIds();
          if (current.length !== clients.size || current.some((id) => !clients.has(id))) throw new Error("Host list changed during termination");
          for (const [id, client] of clients) {
            if (id !== "local" && manager.get(id) !== client) throw new Error("Host connection changed during termination");
          }
        }
        const state = useWorkbenchStore.getState();
        for (const pane of Object.values(state.panes)) {
          if (!clients.has(normalizeHostId(pane.hostId))) throw new Error("A terminal host is unavailable");
        }
        for (const workload of state.workloads) {
          if (!isFinishedWorkload(workload.state) && !clients.has(workloadHostId(workload))) throw new Error("A workload host is unavailable");
        }
      };
      // Query each host before cancelling; an unreachable host is not empty.
      while (!expired) {
        checkHosts();
        const snapshots = await Promise.all([...clients].map(async ([hostId, client]) => {
          const snapshot = await client.systemSnapshot();
          if (!snapshot || !Array.isArray(snapshot.workloads)) throw new Error("Invalid host workload snapshot");
          return { hostId, client, workloads: snapshot.workloads };
        }));
        if (expired) return;
        checkHosts();
        const seen = new Set<string>();
        const active = snapshots.flatMap(({ hostId, client, workloads }) => workloads.flatMap((workload) => {
          if (!workload || typeof workload.workload_id !== "string" || !workload.workload_id ||
              !["QUEUED", "STARTING", "RUNNING", "STOPPING", "DRAINING", "SUCCEEDED", "FAILED", "CANCELLED", "INTERRUPTED"].includes(workload.state)) throw new Error("Invalid host workload");
          const key = JSON.stringify([hostId, workload.workload_id]);
          if (seen.has(key)) throw new Error("Duplicate host workload");
          seen.add(key);
          return isFinishedWorkload(workload.state) ? [] : [{ hostId, client, workload }];
        }));
        if (active.length === 0) return;
        await Promise.all(active.filter(({ hostId, workload }) => !requested.has(JSON.stringify([hostId, workload.workload_id]))).map(async ({ hostId, client, workload }) => {
          if (expired) return;
          checkHosts();
          const key = JSON.stringify([hostId, workload.workload_id]);
          let inFlight = this.pendingQuitCancellations.get(client);
          if (!inFlight) {
            inFlight = new Map();
            this.pendingQuitCancellations.set(client, inFlight);
          }
          let cancellation = inFlight.get(key);
          if (!cancellation) {
            cancellation = Promise.resolve().then(async () => {
              if (expired) throw new Error("Shutdown cancellation expired");
              checkHosts();
              await client.workloadCancel({ request_id: this.uuid(), workload_id: workload.workload_id, force: true });
            });
            inFlight.set(key, cancellation);
            const tracked = cancellation;
            const clear = () => { if (inFlight!.get(key) === tracked) inFlight!.delete(key); };
            void tracked.then(clear, clear);
          }
          await cancellation;
          if (expired) return;
          checkHosts();
          requested.add(key);
        }));
        if (!expired) await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    try {
      await Promise.race([terminate(), deadline]);
    } finally {
      expired = true;
      if (timer !== null) clearTimeout(timer);
    }
    const activitySessions = this.activitySessions();
    for (const [viewId, pipeline] of this.pipelines) {
      pipeline.dispose();
      this.releaseSessionRoute(pipeline.sessionId, viewId);
      this.deps.registry.setFitHandler(viewId, null);
    }
    this.pipelines.clear();
    this.viewHosts.clear();
    for (const [activityKey] of activitySessions) clearTerminalActivity(activityKey);
    this.sessionIndex.clear();
    this.workloadSession.clear();
    this.liveSessions.clear();
    this.patternTails.clear();
    this.mcodeTails.clear();
    this.mcodeSessions.clear();
    this.mcodeRestored.clear();
    useWorkbenchStore.setState({ tabs: [], panes: {}, activeTabId: null, focusedLeafId: null, modal: null });
  }

  /** Returns whether cancellation was accepted and reports any failure. */
  private async terminateWorkload(workloadId: string, sessionId: string | null, requireAcknowledgement = false, launchClient?: DaemonClient): Promise<boolean> {
    try {
      const client = launchClient ?? this.clientForWorkload(workloadId);
      const result = await client.workloadCancel({ request_id: this.uuid(), workload_id: workloadId });
      if (requireAcknowledgement && (!result || (result.state !== "STOPPING" && result.state !== "DRAINING" && !isFinishedWorkload(result.state)))) {
        this.toast(t("terminal.close.unconfirmed"));
        return false;
      }
      if (sessionId) this.liveSessions.delete(sessionId);
      this.workloadSession.delete(workloadId);
      return true;
    } catch (error) {
      const detail = errorMessage(error, t("terminal.workload.cancelFailed"));
      this.toast(requireAcknowledgement ? `${t("terminal.close.unconfirmed")} (${detail})` : detail);
      return false;
    }
  }

  private disposeView(viewId: string): void {
    this.viewHosts.delete(viewId);
    this.retryShellByView.delete(viewId);
    this.scrollListeners.get(viewId)?.dispose();
    this.scrollListeners.delete(viewId);
    this.deps.registry.setFitHandler(viewId, null);
    this.deps.registry.get(viewId)?.dispose();
    this.paneSizes.delete(viewId);
  }

  // ----------------------------------------------------------- workloads UI

  /**
   * pane 메뉴의 수동 완화(08-pressure-relief §2). 그 pane의 세션 id를 찾아
   * `session.relief`를 부르고, 응답을 곧바로 pane에 반영한다 — 다음 snapshot을
   * 기다리지 않아 사용자가 고른 즉시 배지가 바뀐다. 세션이 없는 pane(시작 전·
   * 종료됨)은 데몬에 물어볼 대상이 없어 조용히 넘긴다. 실패는 다른 작업 동작과
   * 같은 자리(toast)로 알린다.
   */
  async paneRelief(leafId: string, action: ReliefAction): Promise<void> {
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (!pane?.sessionId) return;
    try {
      await this.applySessionRelief(pane.sessionId, action, normalizeHostId(pane.hostId));
    } catch (error) {
      this.toast(errorMessage(error, t("terminal.relief.failed")));
    }
  }

  private async applySessionRelief(sessionId: string, action: ReliefAction, hostId?: string): Promise<void> {
    const client = hostId === undefined ? this.clientForSession(sessionId) : this.clientForHost(hostId);
    const eventHost = hostId ?? this.sessionHosts.get(sessionId) ?? "local";
    const version = this.hostSchedulingVersions.get(eventHost) ?? 0;
    const result = await client.sessionRelief({ session_id: sessionId, action });
    if (this.disposed) return;
    if ((hostId === undefined ? this.clientForSession(sessionId) : this.clientForHost(hostId)) !== client) throw new Error("Host connection changed during relief request");
    if ((this.hostSchedulingVersions.get(eventHost) ?? 0) !== version) return;
    const state = useWorkbenchStore.getState();
    const pane = Object.values(state.panes).find((candidate) => candidate.sessionId === sessionId && (hostId === undefined || normalizeHostId(candidate.hostId) === hostId));
    if (pane) state.paneRelief(pane.leafId, paneReliefFrom(result.relief), result.protected);
  }

  /**
   * 자동 양보 정책 토글(08 §2 `relief.set_policy`, 대기열 서랍). 데몬이 적용한 값을
   * 그대로 스토어에 반영하고(요청값이 아니라 응답값이 정본이다) 사용자 변경분으로
   * 저장한다 — 데몬 정책은 데몬 수명이라 다음 접속에서 다시 적용한다.
   */
  async setAutoYield(autoYield: boolean): Promise<void> {
    try {
      await this.setReliefAutoYield(autoYield);
    } catch (error) {
      this.toast(errorMessage(error, t("terminal.relief.policyFailed")));
    }
  }

  /**
   * 자동 정지 알림의 "보호": 이 세션을 자동 완화·정지에서 빼고(`session.relief`
   * protect) 정지돼 있으면 재개한다 — 보호만 하고 얼어 있는 채로 두면 사용자가
   * 바란 "계속 돌게"가 되지 않는다. 결과는 곧바로 pane에 반영하고, 실패는 같은
   * 자리(toast)로 알린다.
   */
  async protectWorkload(workloadId: string): Promise<void> {
    try {
      const hostId = this.hostForWorkload(workloadId);
      const state = useWorkbenchStore.getState();
      const workload = state.workloads.find((item) => item.workload_id === workloadId && workloadHostId(item) === hostId);
      const sessionId = workload?.session_id
        ?? Object.values(state.panes).find((pane) => pane.workloadId === workloadId && normalizeHostId(pane.hostId) === hostId)?.sessionId;
      if (sessionId) await this.applySessionRelief(sessionId, "protect", hostId);
      if (this.hostForWorkload(workloadId) !== hostId) throw new Error("Workload host changed");
      if (useWorkbenchStore.getState().workloads.find((item) => item.workload_id === workloadId && workloadHostId(item) === hostId)?.guard?.kind === "SUSPENDED") {
        await this.clientForWorkload(workloadId).workloadResume({ request_id: this.uuid(), workload_id: workloadId });
      }
    } catch (error) {
      this.toast(errorMessage(error, t("terminal.relief.failed")));
    }
  }

  /** 관측 게이트웨이 상태(설정 패널). 구 데몬이면 예외가 그대로 올라온다 —
   * 호출부(설정 패널)가 "지원 안 함" 안내로 흡수한다. */
  async gatewayStatus(): Promise<GatewayStatus> {
    return this.deps.client.gatewayStatus();
  }

  /** 관측 라우팅 on/off와 킬 스위치(`gateway.set_policy`). 지정한 것만 바뀐다. */
  async gatewaySetPolicy(params: GatewayPolicyParams): Promise<GatewayPolicy> {
    return this.deps.client.gatewaySetPolicy(params);
  }

  async cancelWorkload(workloadId: string, expectedHostId?: string, expectedState: WorkloadSummary["state"] = "QUEUED"): Promise<void> {
    try {
      let hostId: string;
      if (expectedHostId === undefined) {
        hostId = this.hostForWorkload(workloadId);
      } else {
        hostId = normalizeHostId(expectedHostId);
        const matches = useWorkbenchStore.getState().workloads.filter((workload) => workload.workload_id === workloadId && workloadHostId(workload) === hostId);
        if (matches.length !== 1 || !["QUEUED", "STARTING", "RUNNING"].includes(expectedState) || matches[0].state !== expectedState) {
          throw new Error("Workload changed before cancellation");
        }
      }
      const client = this.clientForHost(hostId);
      const params = { request_id: this.uuid(), workload_id: workloadId };
      if (expectedHostId !== undefined && expectedState === "QUEUED") {
        // Older daemons must fail closed: their ordinary cancel can stop a
        // workload that started after the queue was rendered.
        if (!client.workloadCancelQueued) throw new Error("Queued cancellation is not supported by this host");
        await client.workloadCancelQueued(params);
      } else {
        await client.workloadCancel(params);
      }
    } catch (error) {
      this.toast(errorMessage(error, t("terminal.workload.cancelFailed")));
    }
  }

  private workloadTransitions = new Map<string, {
    action: "suspend" | "resume";
    client: DaemonClient;
    registration: symbol | undefined;
    promise: Promise<unknown>;
  }>();

  /** 같은 등록의 작업에 한해 중복 전이는 한 번만 보내고 반대 전이는 누른 순서대로 실행한다. */
  private queueWorkloadTransition(
    workloadId: string,
    action: "suspend" | "resume",
    expectedHostId?: string,
  ): Promise<unknown> {
    const resolveHost = () => {
      if (expectedHostId === undefined) return this.hostForWorkload(workloadId);
      const host = normalizeHostId(expectedHostId);
      const matches = useWorkbenchStore.getState().workloads.filter((workload) =>
        workload.workload_id === workloadId && workloadHostId(workload) === host);
      if (matches.length !== 1 || isFinishedWorkload(matches[0].state)) throw new Error("Workload changed before transition");
      return host;
    };
    const hostId = resolveHost();
    const client = this.clientForHost(hostId);
    const registrationForHost = () => hostId === "local" ? undefined : this.deps.hosts?.registrationToken?.(hostId);
    const registration = registrationForHost();
    const key = JSON.stringify([hostId, workloadId]);
    const current = this.workloadTransitions.get(key);
    const pending = current?.client === client && current.registration === registration ? current : undefined;
    if (pending?.action === action) return pending.promise;
    const previous = pending?.promise ?? Promise.resolve();
    const task = () => {
      if (resolveHost() !== hostId || this.clientForHost(hostId) !== client || registrationForHost() !== registration) {
        throw new Error("Workload host changed before transition");
      }
      const request = { request_id: this.uuid(), workload_id: workloadId };
      return action === "suspend" ? client.workloadSuspend(request) : client.workloadResume(request);
    };
    const run = previous.then(task, task);
    this.workloadTransitions.set(key, { action, client, registration, promise: run });
    void run.finally(() => {
      if (this.workloadTransitions.get(key)?.promise === run) this.workloadTransitions.delete(key);
    }).catch(() => undefined);
    return run;
  }

  /** 자원 가드 수동 일시정지(08 §5) — 수동 정지는 자동 재개 대상이 아니다. */
  async suspendWorkload(workloadId: string, expectedHostId?: string): Promise<void> {
    try {
      await this.queueWorkloadTransition(workloadId, "suspend", expectedHostId);
    } catch (error) {
      this.toast(errorMessage(error, t("terminal.workload.suspendFailed")));
    }
  }

  /** 자원 가드 일시정지 해제(08 §5). */
  async resumeWorkload(workloadId: string, expectedHostId?: string): Promise<void> {
    try {
      await this.queueWorkloadTransition(workloadId, "resume", expectedHostId);
    } catch (error) {
      this.toast(errorMessage(error, t("terminal.workload.resumeFailed")));
    }
  }

  /**
   * 일시정지 작업 전체 재개(08 §5) — 단축키(Cmd/Ctrl+Shift+R)·메뉴·팔레트가 부른다.
   * 가드가 SUSPENDED로 표시한 작업을 병렬로 `workload.resume`에 보내고, 결과는
   * 건별 toast 대신 한 번에 알린다(패널이 닫혀 있어도 눌렀는지 알 수 있게). 가드
   * 상태의 화면 반영은 데몬의 workload.changed 이벤트가 곧바로 올린다. 일시정지
   * 중인 작업이 없으면 조용히 지나간다.
   */
  private resumingSuspended = false;

  async resumeAllSuspended(): Promise<void> {
    // 느린 재개 도중 다시 누륵 같은 workload에 중복 RPC를 볼 수 없게 한다.
    if (this.resumingSuspended) return;
    this.resumingSuspended = true;
    try {
      const suspended = useWorkbenchStore
      .getState()
      .workloads.filter((workload) => !isFinishedWorkload(workload.state) && workload.guard?.kind === "SUSPENDED");
    if (suspended.length === 0) return;
    // 건별 catch는 두지 않는다 — allSettled가 모으면 아래에서 한 번에 알린다.
    const results = await Promise.allSettled(
      suspended.map(async (workload) => this.queueWorkloadTransition(workload.workload_id, "resume", workloadHostId(workload))),
    );
    // 실패한 터미널의 이름과 사유도 적는다 — 개수만으로는 어느 줄을 왜 다시 눌러야 하는지 알 수 없다.
    const state = useWorkbenchStore.getState();
    const failedItems = results.flatMap((result, index): FailedItem[] => result.status === "rejected" ? [{
      title: workloadListTitle(suspended[index], state.panes, state.workloadMemory),
      reason: errorMessage(result.reason, t("terminal.workload.resumeFailed")),
    }] : []);
    const failed = failedItems.length;
    const resumed = suspended.length - failed;
    this.toast(
      failed > 0
        // shortcut: 쌍점으로 잇는다(두 언어 모두 같은 부호를 쓴다), 다른 부호를 쓰는 언어를 더하면 사전의 문구로 옮긴다.
        ? `${t("terminal.workload.resumeAllPartial", { n: resumed, failed })}: ${failedItemsText(failedItems, (count) => t("queue.resumeAll.more", { count }))}`
        : t("terminal.workload.resumeAllDone", { n: resumed }),
      );
    } finally {
      this.resumingSuspended = false;
    }
  }

  async reprioritize(workloadId: string, priority: number): Promise<void> {
    try {
      const hostId = this.hostForWorkload(workloadId);
      const client = this.clientForHost(hostId);
      const version = this.hostSchedulingVersions.get(hostId) ?? 0;
      const result = await client.workloadReprioritize({ workload_id: workloadId, priority });
      if (this.hostForWorkload(workloadId) !== hostId || this.clientForHost(hostId) !== client) return;
      if ((this.hostSchedulingVersions.get(hostId) ?? 0) !== version) return;
      this.setHostQueue(hostId, result.queue);
      useWorkbenchStore.getState().setQueue([...this.hostQueues.values()].flat());
    } catch (error) {
      this.toast(errorMessage(error, t("terminal.workload.reprioritizeFailed")));
    }
  }

  /**
   * 대기 중 작업의 자원 정책 변경(`workload.update_policy` — 데몬은 QUEUED에서만 받는다).
   * 돌려주는 값은 호스트에 맞춰 적용된 정책이고, 화면 반영은 데몬의 workload.changed 이벤트가 올린다.
   */
  async updateQueuedPolicy(workloadId: string, policy: LaunchRequest["policy"], expectedHostId?: string): Promise<LaunchRequest["policy"] | null> {
    try {
      const hostId = expectedHostId === undefined ? this.hostForWorkload(workloadId) : normalizeHostId(expectedHostId);
      return (await this.clientForHost(hostId).workloadUpdatePolicy({ workload_id: workloadId, policy })).policy;
    } catch (error) {
      this.toast(errorMessage(error, t("app.resources.changeFailed")));
      return null;
    }
  }

  async runManaged(input: {
    program: string;
    argv: string[];
    cwd: string;
    priority: number;
    reservationBytes: string;
    title?: string;
    /** Claude 제공자 선택자(claudeProviderFor 결과). 없거나 null이면 라우팅하지 않는다. */
    claudeProvider?: ClaudeProvider | null;
    hostId?: string;
    /** 시작하면 곧바로 터미널 창으로 연다. 자리를 기다리거나 열 수 없으면 대기열에서 보여 준다. */
    attach?: boolean;
  }): Promise<boolean> {
    const { focusedLeafId: focused, activeTabId: origin } = useWorkbenchStore.getState();
    const hostId = input.hostId ?? (focused ? useWorkbenchStore.getState().panes[focused]?.hostId : undefined) ?? "local";
    const request: LaunchRequest = {
      request_id: this.uuid(),
      profile_id: input.title ?? "managed",
      cwd: input.cwd,
      program: input.program,
      argv: input.argv,
      env_overrides: {},
      mode: "managed",
      executor: { kind: "local" },
      cols: 80,
      rows: 24,
      priority: input.priority,
      policy: { ...defaultShellPolicy(), reservation_bytes: input.reservationBytes },
    };
    if (input.claudeProvider) request.claude_provider = input.claudeProvider;
    try {
      const outcome = await this.clientForHost(hostId).workloadLaunch(request);
      this.workloadHosts.set(outcome.workload_id, hostId);
      if (outcome.session_id) this.sessionHosts.set(outcome.session_id, hostId);
      // 데몬은 대기열에 넣은 실행에도 session_id를 준다. 응답을 기다리는 사이 다른 탭으로 갔으면 그 탭의 화면을 나누지 않는다.
      if (input.attach && outcome.session_id && outcome.state !== "QUEUED" && useWorkbenchStore.getState().activeTabId === origin) {
        this.attachSessionToNewPane(outcome.session_id, outcome.workload_id, hostId, input.title);
        if (Object.values(useWorkbenchStore.getState().panes).some(pane => pane.sessionId === outcome.session_id)) return true;
      }
      useWorkbenchStore.getState().toggleQueueDrawer(true);
      return true;
    } catch (error) {
      const fallback = t("terminal.workload.managedFailed");
      // 직접 적은 폴더가 틀렸을 때는 데몬의 영어 원문 대신 무엇을 고칠지 알린다.
      const message = error instanceof RpcClientError && error.code === "CWD_UNAVAILABLE"
        ? formatLaunchError(error) : errorMessage(error, fallback);
      this.toast(message.trim() ? message : fallback);
      return false;
    }
  }

  // -------------------------------------------------------- shortcuts/clipboard

  dispatchShortcut(action: ShortcutAction): void {
    switch (action) {
      case "split-row":
        this.splitFocused("row");
        break;
      case "split-column":
        this.splitFocused("column");
        break;
      case "close-pane": {
        const focused = useWorkbenchStore.getState().focusedLeafId;
        if (focused) this.requestClosePanes([focused]);
        break;
      }
      case "palette":
        useWorkbenchStore.getState().openModal({ kind: "palette" });
        break;
      case "queue-toggle":
        useWorkbenchStore.getState().toggleQueueDrawer();
        break;
      case "layout-editor": {
        // 배치 편집 화면 열기/닫기(04-ui §2-6) — 같은 조합으로 돌아온다.
        const store = useWorkbenchStore.getState();
        store.setPage(store.page === "layout" ? "terminal" : "layout");
        break;
      }
      case "broadcast-toggle":
        this.toggleBroadcast();
        break;
      case "search":
        useWorkbenchStore.getState().openModal({ kind: "search" });
        break;
      case "copy":
        void this.copySelection();
        break;
      case "paste":
        void this.pasteFromClipboard();
        break;
      case "zoom-in":
        this.zoomFocused(1);
        break;
      case "zoom-out":
        this.zoomFocused(-1);
        break;
      case "zoom-reset":
        this.zoomFocused(0);
        break;
      case "next-tab":
      case "prev-tab":
        // 트랙패드 가로 스와이프와 같은 경로·같은 설정(끝에서 순환할지).
        useWorkbenchStore
          .getState()
          .cycleTab(action === "next-tab" ? 1 : -1, usePreferences.getState().tabSwipe.wrap);
        break;
      case "new-tab":
        this.newTab();
        break;
      case "maximize-pane":
        toggleMaximizedPane(useWorkbenchStore.getState().focusedLeafId);
        refocusActiveTerminal(this);
        break;
      case "clear-terminal": {
        // 메뉴의 "화면 지우기"와 같은 조건: 시작·재생 중에 지우면 곧바로 재생 출력이 다시 채운다.
        const store = useWorkbenchStore.getState();
        const pane = store.focusedLeafId ? store.panes[store.focusedLeafId] : undefined;
        if (pane && pane.phase !== "starting" && pane.phase !== "replaying") this.clearPaneScrollback(pane.leafId);
        break;
      }
      case "new-mission":
        // 보고 있는 터미널의 저장소로 새 AI 작업 대화상자(쓸 수 없으면 사유 안내, 숨김 빌드면 무시).
        requestNewMission();
        break;
      case "resume-all":
        void this.resumeAllSuspended();
        break;
      case "next-awaiting":
        this.focusNextAwaiting();
        break;
      case "focus-pane-left":
      case "focus-pane-right":
      case "focus-pane-up":
      case "focus-pane-down":
        this.focusPaneInDirection(action.slice("focus-pane-".length) as FocusDirection);
        break;
      default:
        break;
    }
  }

  /**
   * 포커스된 pane의 글꼴 크기 조정(Ctrl/Cmd+= · - · 0). pane 단위로
   * 적용되고, 크기 변화는 setFontSize → refit → session.resize 경로를
   * 타고 PTY cols/rows까지 재협상된다. 상·하한에서는 no-op.
   */
  zoomFocused(step: ZoomStep): void {
    const store = useWorkbenchStore.getState();
    const pane = store.focusedLeafId ? store.panes[store.focusedLeafId] : undefined;
    if (!pane) return;
    const entry = this.deps.registry.get(pane.viewId);
    if (!entry) return;
    const current = entry.terminal.options?.fontSize ?? usePreferences.getState().baseFontSize;
    // 리셋(0)은 사용자가 저장한 기본 글자 크기로 돌아간다(W1-6).
    const target =
      step === 0 ? usePreferences.getState().baseFontSize : zoomFontSize(current, step);
    entry.setFontSize(clampFontSize(target));
  }

  private focusedTerminal() {
    const focused = useWorkbenchStore.getState().focusedLeafId;
    if (!focused) return null;
    const pane = useWorkbenchStore.getState().panes[focused];
    if (!pane) return null;
    return this.deps.registry.get(pane.viewId)?.terminal ?? null;
  }

  focusedSelectionText(): string {
    const term = this.focusedTerminal();
    return term?.hasSelection() ? term.getSelection() : "";
  }

  async copySelection(): Promise<boolean> {
    const selection = this.focusedSelectionText();
    if (!selection) return false;
    return this.copyText(selection);
  }

  /**
   * 클립보드를 직접 읽어 붙여넣는다 — 오른쪽 클릭 메뉴·팔레트·재정의한 단축키용.
   * WebKit(macOS)은 다른 앱이 복사한 내용을 이렇게 읽을 때마다 "붙여넣기" 확인
   * 말풍선을 띄우므로, 기본 단축키(Cmd+V 등)는 이 경로를 타지 않고 웹뷰의
   * 네이티브 paste 이벤트로 받는다(nativePaste.ts → pasteText).
   */
  async pasteFromClipboard(): Promise<void> {
    const initial = useWorkbenchStore.getState();
    if (initial.modal) return;
    const leafId = initial.focusedLeafId;
    const pane = leafId ? initial.panes[leafId] : undefined;
    if (!leafId || !pane) return;
    const stillTarget = this.capturePasteTarget(leafId, { cancelOnInput: true });
    if (!stillTarget()) return;
    let text: string;
    try {
      const clipboard = navigator.clipboard;
      // 그림도 지원하면 한 번 읽은 항목에서 글 또는 그림을 가져온다.
      if (await this.pasteClipboardItem(clipboard, leafId, stillTarget)) return;
      text = await clipboard.readText();
    } catch {
      this.toast(t("terminal.clipboard.readFailed"));
      return;
    }
    if (!text) return;
    if (stillTarget()) this.pasteText(text, leafId);
  }

  /**
   * 클립보드 읽기·그림 저장을 기다리는 중 수신자가 바뀌면 새 터미널에 넘기지 않는다.
   *
   * `cancelOnInput`: 읽는 동안 새 입력이 들어오면 뒤늦게 끼워 넣지 않는다. 큐에 밀린 붙여넣기를
   * 형제 pane에 배분할 때는 끈다 — 그 뒤에 친 글은 같은 줄에 이어질 차례인데 배분을 취소하면
   * 원본 pane과 형제 pane의 입력이 어긋난다.
   */
  private capturePasteTarget(leafId: string, { cancelOnInput = false }: { cancelOnInput?: boolean } = {}): () => boolean {
    const { activeTabId, focusedLeafId, page, broadcastInput } = useWorkbenchStore.getState();
    const generation = this.broadcastGeneration;
    const recipientIds = () => broadcastInput
      ? [leafId, ...this.siblingViews(leafId).map(view => view.leafId)]
      : [leafId];
    const { panes } = useWorkbenchStore.getState();
    const revisions = new Map<SessionPipeline, number>();
    const original = new Map(recipientIds().map(id => {
      const pane = panes[id];
      const pipeline = pane && this.pipelines.get(pane.viewId);
      if (pipeline) revisions.set(pipeline, pipeline.userInputRevision);
      return [id, (next: PaneMeta | undefined) => !!pane && !!next &&
        next.viewId === pane.viewId && next.sessionId === pane.sessionId &&
        next.workloadId === pane.workloadId && next.hostId === pane.hostId &&
        !!next.readOnly === !!pane.readOnly && this.pipelines.get(next.viewId) === pipeline] as const;
    }));
    return () => {
      if (this.disposed) return false;
      const current = useWorkbenchStore.getState();
      const pane = current.panes[leafId];
      const ids = recipientIds();
      if (!pane || current.modal || current.activeTabId !== activeTabId || current.page !== page ||
          current.focusedLeafId !== focusedLeafId || current.broadcastInput !== broadcastInput ||
          this.broadcastGeneration !== generation || ids.length !== original.size ||
          ids.some(id => !original.get(id)?.(current.panes[id]))) {
        this.toast(t("terminal.clipboard.targetChanged"));
        return false;
      }
      for (const [pipeline, revision] of cancelOnInput ? revisions : []) {
        if (pipeline.userInputRevision !== revision) {
          this.toast(t("terminal.clipboard.inputChanged"));
          return false;
        }
      }
      if (pane.readOnly) {
        this.toast(t("terminal.paste.readOnly"));
        return false;
      }
      return true;
    };
  }

  /**
   * 이미 받은 클립보드 텍스트를 붙여넣는다(leafId가 없으면 초점 pane). 어느
   * 입구로 들어와도 1 MiB 한도·정화·bracketed paste·동시 입력 규칙은 같다.
   */
  async insertDraft(leafId: string, text: string, origin?: { sourceSeq: string; updatedAtMs: number }): Promise<boolean> {
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (!pane?.sessionId || text.length === 0) return false;
    return useDraftStore.getState().stage(pane.hostId, pane.sessionId, text, origin);
  }

  /** Last rendered PTY record for a live view. */
  draftOutputSeq(viewId: string): SequenceValue | null {
    const pipeline = this.pipelines.get(viewId);
    return pipeline?.currentMode === "live" && !pipeline.sessionEnded ? pipeline.snapshotSeq : null;
  }

  agentScreenUpdating(viewId: string): boolean {
    return this.pipelines.get(viewId)?.liveScreenUpdating ?? false;
  }

  /** Local display only. Read a bounded tail of the active screen, never the scrollback. */
  agentScreen(viewId: string) {
    const seq = this.draftOutputSeq(viewId);
    if (seq == null) return null;
    const terminal = this.deps.registry.get(viewId)?.terminal;
    const screen = terminal?.buffer?.active;
    if (!terminal?.rows || !screen) return null;
    const lines: string[] = [];
    for (let y = screen.baseY + terminal.rows - 1; y >= screen.baseY && lines.length < 6; y--) {
      const line = screen.getLine(y)?.translateToString?.(true).trim();
      if (line) lines.unshift(line.slice(0, screenTextBoundary(line, 480)));
    }
    return { seq, text: lines.join("\n") };
  }

  /** A keystroke or paste need not produce output. A confirmed reviewed write advances the revision once. */
  draftInputGuard(viewId: string, expectedWrites: 0 | 1 = 0): () => boolean {
    const pipeline = this.pipelines.get(viewId);
    if (!pipeline) return () => false;
    const revision = pipeline.userInputRevision + expectedWrites;
    return () => this.pipelines.get(viewId) === pipeline && pipeline.userInputRevision === revision;
  }

  /**
   * Called only after a person submits the draft editor: the reviewed text goes
   * through `summary.draft_send` alone, written only while the terminal shows
   * nothing newer than `reviewedSeq`. Throws a person-facing Error otherwise.
   */
  async sendDraft(leafId: string, text: string, beforeSend: () => boolean, reviewedSeq: SequenceValue): Promise<void> {
    const pane = useWorkbenchStore.getState().panes[leafId];
    const pipeline = pane?.sessionId ? this.pipelines.get(pane.viewId) : undefined;
    if (!pane?.sessionId || !pipeline) throw new Error(t("summary.noPane"));
    // Another device owns input: refuse here instead of taking control.
    if (pane.readOnly || (pane.ownerViewId != null && pane.ownerViewId !== pane.viewId)) throw new Error(t("summary.sendNotOwner"));
    const { submitReviewedDraft } = await import("../summary/draftSubmission");
    return submitReviewedDraft(pipeline, text, reviewedSeq, beforeSend, scopedSessionKey(pane.hostId, pane.sessionId));
  }

  private notifyPasteTooLarge(): void {
    useWorkbenchStore.getState().openModal({ kind: "notice", message: pasteTooLargeText(PASTE_MAX_BYTES) });
  }

  pasteText(text: string | DataTransferItem, leafId?: string, scope: "all" | "sameHost" = "all"): void {
    const store = useWorkbenchStore.getState();
    if (store.modal || !text) return;
    if (typeof text !== "string") {
      const target = leafId ?? store.focusedLeafId;
      if (!target) return;
      const stillTarget = this.capturePasteTarget(target, { cancelOnInput: true });
      text.getAsString(value => {
        if (value && stillTarget()) this.pasteText(value, target, scope);
      });
      return;
    }
    const decision = inspectPaste(text);
    if (decision.kind === "reject") {
      this.notifyPasteTooLarge();
      return;
    }
    this.sendPaste(text, leafId ?? store.focusedLeafId, scope);
  }

  /**
   * 창에 떨어뜨린 파일 경로를 그 자리 pane에 붙여넣는다. 터미널의 오랜
   * 관례이고, 여기서는 그림·로그를 에이전트에게 건네는 가장 빠른 길이다.
   * 붙여넣은 pane으로 초점을 옮긴다 — 방금 넣은 곳에 이어서 치게.
   */
  pasteDroppedPaths(paths: readonly string[], leafId: string): void {
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (pane && normalizeHostId(pane.hostId) !== "local") {
      this.toast(t("hosts.dropUnsupported"));
      return;
    }
    // 일반 붙여넣기는 개행을 Enter로 바꾸고 일부 제어 문자를 지운다.
    // 경로가 달라지거나 일부 파일만 전달되지 않도록 초점을 옮기기 전에 모두 확인한다.
    if (paths.some(path => /\p{Cc}/u.test(path))) {
      this.toast(t("terminal.paste.dropControlCharacter"));
      return;
    }
    const payload = dropPayload(paths, this.deps.platform);
    if (!payload) return;
    if (pane?.readOnly) {
      this.toast(t("terminal.paste.readOnly"));
      return;
    }
    useWorkbenchStore.getState().focusPane(leafId);
    this.pasteText(payload, leafId, "sameHost");
  }

  /**
   * 그림 하나를 임시 파일로 떨구고 그 경로를 붙여넣는다(clipboardImage.ts).
   *
   * `true`는 "그림으로 처리했다"는 뜻이다 — 붙여넣었거나, 실패를 이미
   * 알렸거나. `false`면 이 앱이 그림을 다룰 수 없다는 뜻이라 호출자는 글
   * 경로로 되돌아간다.
   */
  async pasteImage(image: PasteImageSource, leafId?: string): Promise<boolean> {
    const target = leafId ?? useWorkbenchStore.getState().focusedLeafId;
    if (!target) return false;
    const stillTarget = this.capturePasteTarget(target, { cancelOnInput: true });
    if (!stillTarget()) return true;
    const pane = useWorkbenchStore.getState().panes[target];
    let port = this.deps.savePasteImage;
    if (normalizeHostId(pane.hostId) !== "local") {
      try {
        port = remotePasteImagePort(this.clientForPane(pane.leafId), stillTarget);
      } catch {
        this.toast(t("terminal.paste.imageFailed"));
        return true;
      }
    }
    if (!port) return false;
    const reportTooLarge = () => {
      this.toast(t("terminal.paste.imageTooLarge", { max: PASTE_IMAGE_MAX_BYTES / (1024 * 1024) }));
      return true;
    };
    if (image.size !== undefined && image.size > PASTE_IMAGE_MAX_BYTES) return reportTooLarge();
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await image.arrayBuffer());
    } catch {
      return false;
    }
    if (bytes.byteLength === 0) return false;
    if (bytes.byteLength > PASTE_IMAGE_MAX_BYTES) return reportTooLarge();
    try {
      if (!stillTarget()) return true;
      const path = await port.save(bytes, image.type);
      if (path !== null && stillTarget()) this.pasteText(quoteDropPath(path, this.deps.platform), target, "sameHost");
      return true;
    } catch {
      if (stillTarget()) this.toast(t("terminal.paste.imageFailed"));
      return true;
    }
  }

  /**
   * 클립보드가 그림만 들고 있으면 그림으로 처리한다. 글이 함께 있으면
   * (브라우저에서 복사할 때 흔하다) 글이 이긴다 — 터미널 붙여넣기는 원래
   * 글을 넣는 동작이고, 그림은 글이 없을 때의 대안이어야 놀랍지 않다.
   *
   * `navigator.clipboard.read`는 엔진·권한에 따라 없거나 거절될 수 있다.
   * 그때는 false로 돌아가 기존 `readText` 경로를 그대로 탄다. 조회에 성공한
   * 뒤에는 항목이 비었거나 읽을 수 없어도 다시 읽지 않는다. 그 사이 복사한
   * 다른 명령이 터미널로 전달될 수 있다.
   */
  private async pasteClipboardItem(clipboard: Clipboard, leafId: string, stillTarget: () => boolean): Promise<boolean> {
    if (!this.deps.savePasteImage || typeof clipboard.read !== "function") return false;
    let items: ClipboardItems;
    try {
      items = await clipboard.read();
    } catch {
      // 권한 응답을 기다리는 사이 취소된 요청은 readText로 다시 권한을 묻지 않는다.
      if (!stillTarget()) return true;
      return false;
    }
    for (const item of items) {
      const plainType = item.types.find(type => type.split(";", 1)[0]?.trim().toLowerCase() === "text/plain");
      if (!plainType) continue;
      let text: string;
      try {
        const blob = await item.getType(plainType);
        if (blob.size > PASTE_MAX_BYTES) {
          if (stillTarget()) this.notifyPasteTooLarge();
          return true;
        }
        text = await blob.text();
      } catch {
        this.toast(t("terminal.clipboard.readFailed"));
        return true;
      }
      if (text) {
        if (stillTarget()) this.pasteText(text, leafId);
        return true;
      }
    }
    try {
      for (const item of items) {
        const type = pickImageType(item.types);
        if (type === null) continue;
        const image = await item.getType(type);
        if (!stillTarget()) return true;
        if (!await this.pasteImage(image, leafId)) this.toast(t("terminal.clipboard.readFailed"));
        return true;
      }
    } catch {
      this.toast(t("terminal.clipboard.readFailed"));
    }
    return true;
  }

  private sendPaste(text: string, leafId: string | null, scope: "all" | "sameHost"): void {
    const pane = leafId ? useWorkbenchStore.getState().panes[leafId] : undefined;
    const pipeline = pane ? this.pipelines.get(pane.viewId) : undefined;
    if (!leafId || !pipeline) return;
    if (pane?.readOnly) {
      this.toast(t("terminal.paste.readOnly"));
      return;
    }
    if (pane && withholdInput(pane.viewId, pane.sessionId, (message) => this.toast(message))) return;
    // xterm의 paste()와 같은 규칙: 개행은 CR로, 괄호는 이 pane의 셸이 DECSET 2004를
    // 켰을 때만(cmd·PowerShell 5는 마커를 문자 그대로 받는다).
    const body = preparePaste(text, false);
    if (!body) return;
    // 괄호 여부는 보내는 순간의 셸 모드로 정한다. 재생 중 모아 둔 붙여넣기는 live가 된 뒤에
    // 가는데, 재생 중의 터미널 모드는 아직 못 미친 기록(프롬프트가 돌아오며 켜는 ?2004h) 앞에서
    // 멈춰 있어 실제 셸과 다르다 — 꺼져 있다고 감싸지 않고 보내면 셸이 여러 줄을 바로 실행한다.
    // 붙여넣기는 1 MiB까지 허용되므로 큐 여유를 기다리는 대용량 경로로 보낸다(W1-8: 64 KiB
    // 큐 상한과의 정합성).
    // 원본이 읽기 전용이거나 입력을 보관할 수 없으면 다른 pane에도 보내지 않는다.
    // 앞선 키가 큐 용량을 기다리는 중이면 붙여넣기도 같은 순서로 배분한다.
    const broadcast = useWorkbenchStore.getState().broadcastInput && pipeline.canAcceptLargeInput(body);
    const delayedTarget = broadcast && pipeline.inputEnqueuePending ? this.capturePasteTarget(leafId) : null;
    const multiline = body.includes("\r");
    void pipeline
      .sendLargeInput(body, {
        bracketed: () => bracketedPasteEnabled(this.paneTerminal(leafId)),
        onQueued: delayedTarget || multiline ? () => {
          if (multiline) this.toast(t("terminal.paste.multiline"));
          if (delayedTarget?.()) this.broadcastPaste(leafId, body, scope);
        } : undefined,
      })
      .then((ok) => {
        // 끝난 세션에는 갈 곳이 없다 — 메뉴는 재생 중에도 눌리므로 조용히 사라지지 않게 말한다.
        if (!ok && pipeline.sessionEnded) this.toast(t("terminal.paste.ended"));
      });
    if (broadcast && !delayedTarget) this.broadcastPaste(leafId, body, scope);
  }

  /**
   * 동기 입력 토글(단축키·상단 바 버튼·팔레트·띠의 끄기 버튼 공용 진입점).
   * 켜진 상태는 상단 띠와 pane 테두리가 상시로 알리므로 toast는 띄우지
   * 않는다 — 같은 말을 두 번 하지 않는다.
   */
  private broadcastUnavailableViews = new Set<string>();
  private broadcastRejectedViews = new Map<string, SessionPipeline>();
  private broadcastGeneration = 0;

  toggleBroadcast(on?: boolean): void {
    const previous = useWorkbenchStore.getState().broadcastInput;
    useWorkbenchStore.getState().toggleBroadcastInput(on);
    if (useWorkbenchStore.getState().broadcastInput !== previous) this.broadcastGeneration++;
    this.broadcastUnavailableViews.clear();
    this.broadcastRejectedViews.clear();
  }

  /**
   * 동기 입력(04 §1): 켜져 있으면 같은 탭의 다른 pane에도 같은 입력을 보낸다.
   * 원본 pane은 이미 자기 입력을 보냈으므로 건너뛴다. 보이지 않는 탭에는
   * 절대 보내지 않는다 — 화면에 없는 셸에 명령이 들어가면 안 된다.
   * live가 아닌 pane은 pipeline이 스스로 막는다(replay 중 입력 금지, 02 §5-2).
   */
  /** 같은 탭의 다른 pane — 동시 입력·붙여넣기 배분의 대상. 다른 탭의 창은 여기 없다. */
  private siblingViews(originLeafId: string): Array<{ leafId: string; viewId: string; terminal: unknown }> {
    const store = useWorkbenchStore.getState();
    const tab = store.tabs.find((t) => (t.kind === "terminal" ? findLeaf(t.root, originLeafId) !== null : false));
    if (!tab || tab.kind !== "terminal" || !tab.root || tab.id !== store.activeTabId) return [];
    const views: Array<{ leafId: string; viewId: string; terminal: unknown }> = [];
    for (const leaf of listLeaves(tab.root)) {
      if (leaf.id === originLeafId) continue;
      const pane = store.panes[leaf.id];
      // 입력이 거절돼 멈춘 창은 사람이 확인할 때까지 배분에서 뺀다(broadcastDrop.ts).
      if (!pane || inputHeld(pane.viewId, pane.sessionId)) continue;
      views.push({ leafId: leaf.id, viewId: pane.viewId, terminal: this.deps.registry.get(pane.viewId)?.terminal });
    }
    return views;
  }

  private captureBroadcastToSiblings(originLeafId: string, data: string): () => void {
    const store = useWorkbenchStore.getState();
    const origin = store.panes[originLeafId];
    if (!store.broadcastInput || !origin || isTerminalReport(data) || isTerminalModeReport(data)) return () => {};
    const generation = this.broadcastGeneration;
    const originPipeline = this.pipelines.get(origin.viewId);
    const recipients = new Map(this.siblingViews(originLeafId).map(({ leafId, viewId }) => {
      const pane = store.panes[leafId];
      return [leafId, { viewId, sessionId: pane?.sessionId, workloadId: pane?.workloadId,
        hostId: pane?.hostId, pipeline: this.pipelines.get(viewId) }] as const;
    }));
    const originIdentity = { viewId: origin.viewId, sessionId: origin.sessionId, workloadId: origin.workloadId, hostId: origin.hostId };
    return () => {
      const current = useWorkbenchStore.getState().panes[originLeafId];
      if (generation !== this.broadcastGeneration || !current || this.pipelines.get(current.viewId) !== originPipeline ||
          current.viewId !== originIdentity.viewId || current.sessionId !== originIdentity.sessionId ||
          current.workloadId !== originIdentity.workloadId || current.hostId !== originIdentity.hostId) return;
      this.broadcastToSiblings(originLeafId, data, recipients);
    };
  }

  private broadcastToSiblings(originLeafId: string, data: string, recipients?: Map<string, {
    viewId: string; sessionId: string | null | undefined; workloadId: string | null | undefined;
    hostId: string | undefined; pipeline: SessionPipeline | undefined;
  }>): void {
    const store = useWorkbenchStore.getState();
    if (!store.broadcastInput) {
      this.broadcastUnavailableViews.clear();
      this.broadcastRejectedViews.clear();
      return;
    }
    if (isTerminalReport(data) || isTerminalModeReport(data)) return;
    const generation = this.broadcastGeneration;
    const unavailable = new Set<string>();
    for (const { leafId, viewId } of this.siblingViews(originLeafId)) {
      const pane = store.panes[leafId];
      const pipeline = this.pipelines.get(viewId);
      if (recipients) {
        const original = recipients.get(leafId);
        if (!original) continue;
        if (original.viewId !== viewId || original.sessionId !== pane?.sessionId ||
            original.workloadId !== pane?.workloadId || original.hostId !== pane?.hostId || original.pipeline !== pipeline) {
          unavailable.add(viewId);
          continue;
        }
      }
      if (!pipeline || pane?.readOnly || pane?.phase === "exited" || pane?.phase === "failed") {
        unavailable.add(viewId);
        continue;
      }
      void pipeline.sendLargeInput(data).then(ok => {
        if (generation !== this.broadcastGeneration) return;
        if (this.pipelines.get(viewId) !== pipeline || !useWorkbenchStore.getState().broadcastInput) return;
        if (ok) {
          this.broadcastRejectedViews.delete(viewId);
          return;
        }
        if (this.broadcastRejectedViews.get(viewId) === pipeline) return;
        this.broadcastRejectedViews.set(viewId, pipeline);
        this.toast(t("terminal.input.broadcastUnavailable", { n: 1 }));
      });
    }
    if ([...unavailable].some((viewId) => !this.broadcastUnavailableViews.has(viewId))) {
      this.toast(t("terminal.input.broadcastUnavailable", { n: unavailable.size }));
    }
    this.broadcastUnavailableViews = unavailable;
  }

  /**
   * 붙여넣기의 동시 입력: 같은 탭의 다른 pane에 같은 글을 보낸다. 괄호는 받는 pane의 셸이
   * 그 모드를 켰을 때만 — 원본 pane의 모드가 형제에게도 맞으리란 보장이 없다. 괄호 여부는
   * 보내는 순간(재생 중이면 live 뒤)의 각 셸 모드로 정한다.
   */
  private broadcastPaste(originLeafId: string, body: string, scope: "all" | "sameHost"): void {
    const store = useWorkbenchStore.getState();
    if (!store.broadcastInput) {
      this.broadcastUnavailableViews.clear();
      this.broadcastRejectedViews.clear();
      return;
    }
    if (isTerminalReport(body)) return;
    const originHost = normalizeHostId(store.panes[originLeafId]?.hostId);
    let skippedPath = false;
    const unavailable = new Set<string>();
    for (const { leafId, viewId, terminal } of this.siblingViews(originLeafId)) {
      const pane = store.panes[leafId];
      // 떨어뜨린 파일과 저장한 그림의 경로는 해당 호스트에서만 유효하다.
      if (scope === "sameHost" && normalizeHostId(pane?.hostId) !== originHost) {
        skippedPath = true;
        continue;
      }
      const pipeline = this.pipelines.get(viewId);
      if (!pipeline || pane?.readOnly || pane?.phase === "exited" || pane?.phase === "failed") {
        unavailable.add(viewId);
        continue;
      }
      // 형제 전달도 대용량 경로로: 붙여넣기 배분이 큐 상한에 걸리지
      // 않게 한다(실패 시 pipeline이 onInputError로 알린다).
      void pipeline.sendLargeInput(body, { bracketed: () => bracketedPasteEnabled(terminal) });
    }
    if (skippedPath) this.toast(t("terminal.input.broadcastPathSkipped"));
    if ([...unavailable].some((viewId) => !this.broadcastUnavailableViews.has(viewId))) {
      this.toast(t("terminal.input.broadcastUnavailable", { n: unavailable.size }));
    }
    this.broadcastUnavailableViews = unavailable;
  }

  hasSelectionInFocusedPane(): boolean {
    return this.focusedTerminal()?.hasSelection() ?? false;
  }

  // ------------------------------------------------------ pane context menu
  // 메뉴는 초점 pane이 아니라 오른쪽 클릭한 pane을 가리킨다 — leafId로 받는다.

  private paneTerminal(leafId: string) {
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (!pane) return null;
    return this.deps.registry.get(pane.viewId)?.terminal ?? null;
  }

  paneHasSelection(leafId: string): boolean {
    return this.paneTerminal(leafId)?.hasSelection() ?? false;
  }

  /**
   * 앱(TUI)이 마우스 보고를 켰는가. 켜져 있으면 xterm이 마우스 누름을 앱으로
   * 보내므로, 오른쪽 클릭의 주인을 정할 때 쓴다(paneContextMenu.rightClickRouting).
   */
  paneMouseTrackingActive(leafId: string): boolean {
    const mode = this.paneTerminal(leafId)?.modes?.mouseTrackingMode;
    return mode !== undefined && mode !== "none";
  }

  /** 마우스 아래 링크(http/https) — 링크 위에서 연 메뉴만 링크 항목을 보인다. */
  paneHoveredLink(leafId: string): string | null {
    const term = this.paneTerminal(leafId);
    return term ? hoveredLink(term) : null;
  }

  paneFontSize(leafId: string): number {
    return this.paneTerminal(leafId)?.options?.fontSize ?? usePreferences.getState().baseFontSize;
  }

  selectAllInPane(leafId: string): void {
    this.paneTerminal(leafId)?.selectAll?.();
  }

  /**
   * 이 창의 화면·scrollback을 스크롤로 돌아갈 수 없게 지운다. 셸에는 아무것도
   * 보내지 않아 실행 중인 프로그램은 영향이 없다. 붙어 있는 pipeline이 지운
   * 지점을 기억해, 재접속·재시작 뒤의 저널 재생도 같은 자리에서 다시 지운다.
   */
  clearPaneScrollback(leafId: string): void {
    const pane = useWorkbenchStore.getState().panes[leafId];
    const pipeline = pane ? this.pipelines.get(pane.viewId) : undefined;
    if (pipeline) {
      pipeline.clearScreen();
      return;
    }
    clearTerminalHistory(this.paneTerminal(leafId));
    resetSearchAddon(this.paneTerminal(leafId));
  }

  /** 입력 초점을 그 pane의 터미널로 돌려준다(메뉴를 닫은 뒤). */
  focusPaneTerminal(leafId: string): void {
    const term = this.paneTerminal(leafId);
    if (!term) return;
    if (term.focus) {
      term.focus();
      return;
    }
    (term.element as HTMLElement | null)?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
  }

  /**
   * 초점 pane을 그 방향의 이웃 창으로 옮긴다(분할 창 사이 이동 단축키·메뉴). 보고 있는 탭
   * 안에서만 움직이고, 그 방향에 창이 없으면 그대로다.
   */
  focusPaneInDirection(direction: FocusDirection): void {
    const state = useWorkbenchStore.getState();
    const tab = state.tabs.find((candidate) => candidate.id === state.activeTabId);
    const from = state.focusedLeafId;
    if (!from || tab?.kind !== "terminal" || !tab.root) return;
    const frame = useMaximizedPane.getState().leafId === from
      ? document.querySelector(`.terminal-pane[data-leaf-id="${from}"]`)?.getBoundingClientRect()
      : undefined;
    if (frame && frame.width > 0 && frame.height > 0) {
      // 최대화한 창이 탭을 채우고 나머지는 화면에서 빠져 있다 — 예전에는 이 단축키가 아무 일도 하지 않았다. 분할
      // 트리의 원래 배치로 이웃을 찾고, 옮기면 최대화를 푼다(초점이 다른 창으로 가면 풀리는 것과 같다).
      // DOMRect의 좌표는 prototype getter라 펼치면 사라진다 — 값으로 옮겨 넘긴다.
      const { left, top, width, height } = frame;
      const target = neighborPane(treePaneBoxes(tab.root, { left, top, width, height }), from, direction);
      if (target === null) return;
      useMaximizedPane.setState({ leafId: null });
      state.focusPane(target);
      // 그 창은 다시 그려진 뒤에야 보인다 — 그때 터미널에 키보드 초점을 준다.
      refocusActiveTerminal(this);
      return;
    }
    const boxes: PaneBox[] = [];
    for (const leaf of listLeaves(tab.root)) {
      const rect = document.querySelector(`.terminal-pane[data-leaf-id="${leaf.id}"]`)?.getBoundingClientRect();
      // 크기가 0인 창은 화면이 가려져 있는 것이다(다른 화면에서 막 돌아온 직후) — 후보가 아니다.
      if (rect && rect.width > 0 && rect.height > 0) {
        boxes.push({ leafId: leaf.id, left: rect.left, top: rect.top, width: rect.width, height: rect.height });
      }
    }
    const target = neighborPane(boxes, from, direction);
    if (target === null) return;
    state.focusPane(target);
    this.focusPaneTerminal(target);
  }

  /** 메뉴의 "…복사" 항목 공용 — 성공·실패를 toast로 알린다. */
  async copyText(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      this.toast(t("terminal.contextMenu.copied"));
      return true;
    } catch {
      this.toast(t("terminal.contextMenu.copyFailed"));
      return false;
    }
  }

  // 권한 응답이 뒤늦게 도착해도 마지막 복사 요청만 결과를 안내한다.
  private diagnosticsCopyAttempt = 0;

  /**
   * 메모리 진단(W1-11): 살아 있는 터미널·scrollback 설정·JS 힙을 모아
   * 클립보드로 복사한다. 사용자가 매트릭스 실측 근거로 이슈에 붙인다.
   */
  async copyMemoryDiagnostics(): Promise<boolean> {
    const attempt = ++this.diagnosticsCopyAttempt;
    const state = useWorkbenchStore.getState();
    const prefs = usePreferences.getState();
    const diagnostics = collectMemoryDiagnostics(state, prefs);
    const text = formatMemoryDiagnostics(diagnostics);
    try {
      await navigator.clipboard.writeText(text);
      if (!this.disposed && attempt === this.diagnosticsCopyAttempt) {
        this.toast(t("diagnostics.memory.copied", { count: diagnostics.liveTerminals }));
      }
      return true;
    } catch {
      if (this.disposed || attempt !== this.diagnosticsCopyAttempt) return false;
      const store = useWorkbenchStore.getState();
      if (store.modal === null) store.openModal({ kind: "memory-diagnostics", report: text });
      else this.toast(t("terminal.contextMenu.copyFailed"));
      return false;
    }
  }

  private clearSelectedMatch?: () => void;

  /** 현재 scrollback 검색(다음/이전 결과 이동 — 04 §6 R1). */
  searchFocused(query: string, direction: "next" | "previous", flags?: SearchFlags): SearchOutcome {
    const term = this.focusedTerminal();
    if (!term || !this.deps.searchHandler || !query) return NO_SEARCH_MATCH;
    const result = this.deps.searchHandler(term, query, direction, flags);
    const match = result.found && term.getSelectionPosition?.();
    // 검색어를 비울 때만 검색이 만든 선택을 걷는다. 이후 사용자가 선택한 다른 범위는 보존한다.
    this.clearSelectedMatch = match ? () => {
      if (this.focusedTerminal() !== term) return;
      const current = term.getSelectionPosition?.();
      if (current && current.start.x === match.start.x && current.start.y === match.start.y &&
          current.end.x === match.end.x && current.end.y === match.end.y) term.clearSelection?.();
    } : undefined;
    return result;
  }

  /**
   * 지금 고른 검색 일치(addon이 선택해 둔 칸)가 화면 어디에 있는가 — 검색 대화상자가 그 위를 덮는지 본다.
   * 보이는 화면 밖이거나 모르면 null.
   */
  searchMatchRect(): { left: number; top: number; right: number; bottom: number } | null {
    const term = this.focusedTerminal();
    const range = term?.getSelectionPosition?.();
    const screen = (term?.element as HTMLElement | null | undefined)?.querySelector?.(".xterm-screen");
    const viewportY = term?.buffer?.active.viewportY;
    if (!term || !range || !screen || !term.cols || !term.rows || viewportY === undefined) return null;
    const row = range.start.y - viewportY;
    if (row < 0 || row >= term.rows) return null;
    const box = screen.getBoundingClientRect();
    const cell = { width: box.width / term.cols, height: box.height / term.rows };
    const top = box.top + row * cell.height;
    return {
      left: box.left + range.start.x * cell.width,
      top,
      // 여러 줄에 걸친 일치(정규식)는 첫 줄 끝까지로 본다.
      right: range.end.y === range.start.y ? box.left + range.end.x * cell.width : box.right,
      bottom: top + cell.height,
    };
  }

  clearSearchHighlights(clearMatch = false): void {
    if (clearMatch) this.clearSelectedMatch?.();
    this.clearSelectedMatch = undefined;
    this.deps.clearSearchHighlights?.();
  }

  async pauseAllAutomation(): Promise<void> {
    const client = this.deps.client;
    const { ids, failed } = await pauseAllActiveRules(client);
    if (failed.length > 0) {
      const reason = failed[0].reason instanceof Error ? failed[0].reason.message : String(failed[0].reason);
      this.toast(t("automation.list.pauseAllFailed", {
        n: failed.length,
        reason: t("automation.error.request", { message: reason }),
      }));
    } else {
      this.toast(t("automation.list.pausedAll", { n: ids.length }));
    }
    await useAutomationStore.getState().refresh(client);
    refocusActiveTerminal(this);
  }

  async regenerateAutomationDraft(ruleId: string, sessionId: string): Promise<void> {
    const client = this.clientForSession(sessionId);
    await client.automationUpdate({ rule_id: ruleId, action: "regenerate", session_id: sessionId });
    await refreshReviewIfCurrent(client);
  }

  async gitBranchForPane(leafId: string, cwd: string): Promise<{ name: string; detached: boolean; top_level?: string | null } | null> {
    const client = this.clientForPane(leafId);
    // BranchWatch가 조회 실패를 저장소 밖(null)과 구분해 실패는 캐시하지 않는다.
    return client.hostGitBranch ? client.hostGitBranch(cwd) : null;
  }

  async readHandoff(source: HandoffSource, preview?: HandoffContext): Promise<HandoffContext> {
    const pane = useWorkbenchStore.getState().panes[source.leafId];
    if (!sourceStillOpen(source)) throw new Error(t("handoff.changed"));
    const after = maxSequence(this.pipelines.get(pane.viewId)?.clearMark ?? 0, loadClearMark(this.paneCacheKey(source.leafId, source.sessionId)) ?? 0);
    const summaryFor = preview?.summary_available && preview.recent.trim() ? {
      first_seq: preview.first_seq, last_seq: preview.last_seq, source_pid: preview.source_pid, cwd: preview.cwd,
      language: resolveLanguage(useI18nStore.getState().language),
    } : undefined;
    const context = await this.clientForPane(source.leafId).sessionHandoff(source.sessionId, String(after), summaryFor);
    if (context.source_pid !== source.pid || !sourceStillOpen(source)) throw new Error(t("handoff.changed"));
    const clear = maxSequence(this.pipelines.get(pane.viewId)?.clearMark ?? 0, loadClearMark(this.paneCacheKey(source.leafId, source.sessionId)) ?? 0);
    if (BigInt(clear) >= BigInt(context.first_seq)) throw new RpcClientError("INVALID_STATE", t("handoff.previewChanged"));
    return context;
  }

  private readonly handoffsInFlight = new Set<string>();

  // Unconfirmed writes retain only the destination, never the prompt or a resend callback.
  readonly kimiHandoffRetries = createStore<ReadonlyMap<string, KimiHandoffNotice>>(() => new Map());

  dismissKimiHandoff(viewId: string): void {
    const current = this.kimiHandoffRetries.getState();
    if (!current.has(viewId)) return;
    const next = new Map(current);
    next.delete(viewId);
    this.kimiHandoffRetries.setState(next, true);
  }

  handoffRules(action: HandoffRuleAction) {
    const sourceId = "source_id" in action ? action.source_id : null;
    return sourceId ? this.clientForSession(sourceId).handoffRules(action) : this.deps.client.handoffRules(action);
  }

  async reserveHandoff(source: HandoffSource, target: HandoffCandidate, requestId: string, resumeOnExit = false, automationRuleId?: string) {
    const context = await this.readHandoff(source);
    if (!source.pid || source.agent === target.kind) throw new Error(t("handoff.changed"));
    const request = this.handoffRequest(target, context.cwd ?? source.cwd, requestId);
    // An offline reservation has no attached terminal. The daemon appends the task to argv.
    if (target.kind === "kimi") request.argv.push("--prompt");
    const prompt_header = handoffPrompt({ ...context, children: [], recent: "", brief: null, first_seq: "{first_seq}", last_seq: "{last_seq}" }, "{reader_argv}");
    const action = automationRuleId ? { action: "arm_automation", rule_id: automationRuleId } as const : { action: "arm" } as const;
    return this.handoffRules({ ...action, source_id: source.sessionId, agent: source.agent, pid: source.pid,
      conversation: source.conversation, resume_on_exit: resumeOnExit, switch_at_percent: usePreferences.getState().handoffSwitchPercent,
      after_seq: String(BigInt(context.first_seq) - 1n), provider: target.provider,
      summary_language: context.summary_available ? resolveLanguage(useI18nStore.getState().language) : undefined,
      model: target.selection.model, request, prompt_header });
  }

  private handoffRequest(target: HandoffCandidate, cwd: string, requestId: string): LaunchRequest {
    const prefs = usePreferences.getState();
    const model = target.selection.model;
    const providerPrefs = { ...prefs, ...(model && target.provider === "zai" ? { zaiMainModel: model } : {}),
      ...(model && target.provider === "minimax" ? { minimaxMainModel: model } : {}) };
    const { claudeProviderRouting, claudeMinimaxRouting } = useWorkbenchStore.getState();
    const routing = claudeProviderFor(target.kind, providerPrefs, claudeProviderRouting, claudeMinimaxRouting);
    if (!routing.ok) throw new Error(t(CLAUDE_PROVIDER_DAEMON_OUTDATED_KEY));
    // 후보를 고른 뒤 라우팅 설정이 바뀌면 한도를 확인하지 않은 계정으로 열리므로 멈춘다.
    if (target.kind === "claude" && CLAUDE_ROUTE_PROVIDERS[prefs.claudeProvider] !== target.provider) throw new Error(t("handoff.changed"));
    const args = target.kind === "codex" ? ["-c", 'forced_login_method="chatgpt"', "-c", 'model_provider="openai"'] : [];
    args.push(...handoffModelArgv(target.provider, target.selection));
    const argv = [...(target.interpreter?.scriptArgvPrefix ?? []),
      ...autonomyArgv(target.kind, args, autonomySetting(target.kind, prefs))];
    const env: Record<string, string> = {};
    if (target.provider === "kimi" && target.selection.effort) env.KIMI_MODEL_THINKING_EFFORT = target.selection.effort;
    return {
      request_id: requestId, profile_id: `iyagi-handoff-${target.kind}`, mode: "shell",
      program: target.interpreter?.executable ?? target.program, argv, cwd,
      env_overrides: env, executor: { kind: "local" }, priority: 1,
      policy: defaultShellPolicy(), cols: 80, rows: 24,
      ...(routing.provider ? { claude_provider: routing.provider } : {}),
    };
  }

  async launchHandoff(source: HandoffSource, target: HandoffCandidate, context: HandoffContext, requestId: string): Promise<void> {
    const state = useWorkbenchStore.getState();
    const pane = state.panes[source.leafId];
    if (this.disposed || !sourceStillOpen(source) || context.source_pid !== source.pid
      || target.kind === source.agent) throw new Error(t("handoff.changed"));
    const clearMark = maxSequence(this.pipelines.get(pane.viewId)?.clearMark ?? 0, loadClearMark(this.paneCacheKey(source.leafId, source.sessionId)) ?? 0);
    if (BigInt(clearMark) >= BigInt(context.first_seq)) throw new RpcClientError("INVALID_STATE", t("handoff.previewChanged"));
    if (agentActivityFromStatus(pane.agent?.session_status) === "working") throw new Error(t("handoff.busy"));
    if (target.quota === "blocked" || target.quota === "login") throw new Error(t("handoff.unavailable"));
    if (this.handoffsInFlight.has(source.sessionId)) throw new Error(t("handoff.inFlight"));
    const request = this.handoffRequest(target, context.cwd ?? source.cwd, requestId);
    const prompt = handoffPrompt(context);
    if (target.kind !== "kimi") request.argv.push(prompt);
    const hostId = normalizeHostId(pane.hostId);
    let delivery: Promise<KimiDelivery> | undefined;
    this.handoffsInFlight.add(source.sessionId);
    try {
      const outcome = await this.clientForHost(hostId).workloadLaunch(request);
      if (!outcome.session_id) throw new Error(t("terminal.session.notCreated"));
      // Register immediately: the host's workload event may arrive after this reply.
      if (!this.registerWorkloadHost(outcome.workload_id, outcome.session_id, hostId)) throw new Error(t("handoff.changed"));
      const attached = this.focusSessionPane(outcome.session_id) || this.attachSessionAt(outcome.session_id, outcome.workload_id,
        { kind: "beside", leafId: source.leafId, edge: "right" });
      if (!attached) useWorkbenchStore.getState().toggleQueueDrawer(true);
      // 원본 창은 즉시 사라진다. 별도 세션인 새 AI의 입력과 Kimi 전달을 원본 연결 해제 응답까지 막지 않는다.
      else void this.closePane(source.leafId, false);
      if (target.kind === "kimi") {
        delivery = this.sendKimiHandoff(outcome.session_id, outcome.workload_id, hostId, prompt);
      }
    } finally {
      // Let the chooser close, but keep a second click from starting another
      // Kimi session while the first editor is still starting up.
      if (!delivery) this.handoffsInFlight.delete(source.sessionId);
      else void delivery.catch(() => "failed").then(result => {
        this.handoffsInFlight.delete(source.sessionId);
        if (result === "failed" && !this.disposed) this.toast(t("handoff.kimiNotSent"));
      });
    }
  }

  private async sendKimiHandoff(sessionId: string, workloadId: string, hostId: string, prompt: string): Promise<KimiDelivery> {
    const route = this.sessionIndex.get(sessionId);
    const pipeline = route && this.pipelines.get(route.viewId);
    if (!route || !pipeline) return "failed";
    const { viewId } = route;
    let sending = false;
    const retry: KimiHandoffNotice = {
      sessionId, workloadId, hostId,
      send: async () => {
        if (sending || this.kimiHandoffRetries.getState().get(viewId) !== retry) return;
        sending = true;
        const result = await this.tryKimiHandoff(route, pipeline, retry, prompt, true).catch(() => "failed");
        sending = false;
        if (this.disposed || this.kimiHandoffRetries.getState().get(viewId) !== retry) return;
        if (result === "paused" || result === "unconfirmed") return;
        this.dismissKimiHandoff(viewId);
        if (result === "failed") this.toast(t("handoff.kimiNotSent"));
      },
    };
    const result = await this.tryKimiHandoff(route, pipeline, retry, prompt, false);
    // Only a pause before the first write is safe to retry. A lost reply can mean Kimi received the task.
    if (result === "paused" && !this.disposed && this.pipelines.get(viewId) === pipeline && !pipeline.sessionEnded) {
      this.kimiHandoffRetries.setState(new Map(this.kimiHandoffRetries.getState()).set(viewId, retry), true);
    }
    return result;
  }

  private async tryKimiHandoff(
    { leafId, viewId }: { leafId: string; viewId: string }, pipeline: SessionPipeline,
    retry: KimiHandoffNotice, prompt: string, manual: boolean,
  ): Promise<KimiDelivery> {
    const { sessionId, workloadId, hostId } = retry;
    const inputRevision = manual ? pipeline.userInputRevision : 0;
    const deadline = Date.now() + 30_000;
    let readyEpoch: string | null = null;
    while (!this.disposed && Date.now() < deadline) {
      const state = useWorkbenchStore.getState();
      const pane = state.panes[leafId];
      if (pane?.viewId !== viewId || pane.sessionId !== sessionId || pane.workloadId !== workloadId ||
        normalizeHostId(pane.hostId) !== hostId || this.pipelines.get(viewId) !== pipeline || pane.readOnly || pipeline.sessionEnded ||
        pane.phase === "failed" || pane.phase === "exited" || pane.phase === "detached") return "failed";
      if (manual && this.kimiHandoffRetries.getState().get(viewId) !== retry) return "failed";
      if (manual && (state.focusedLeafId !== leafId || state.page !== "terminal" || state.modal ||
        (readyEpoch && readyEpoch !== pipeline.currentEpoch))) return "paused";
      // A workload event can precede the launch reply, when no pane existed to receive its agent.
      const work = state.workloadBySession.get(sessionId);
      if (work && (work.workload_id !== workloadId || workloadHostId(work) !== hostId
        || work.root_exited || isFinishedWorkload(work.state))) return "failed";
      const agent = pane.agent ?? work?.agent;
      if (agent) {
        retry.pid ??= agent.pid;
        if (agent.agent !== "kimi" || agent.pid !== retry.pid) return "failed";
      }
      const activity = agentActivityFromStatus(agent?.session_status);
      if (pipeline.userInputRevision !== inputRevision || activity === "working" || activity === "waiting") return "paused";
      const terminal = this.paneTerminal(leafId);
      if (pane.phase === "live" && agent && pipeline.currentMode === "live" && pipeline.currentEpoch &&
          !pipeline.isAttachPending && bracketedPasteEnabled(terminal) &&
          kimiPromptReady(screenSignature(terminal), terminal?.buffer?.active.cursorY)) {
        // Require the editor to survive the startup redraw. Kimi parses Enter after the paste end marker.
        if (readyEpoch === pipeline.currentEpoch) {
          const sent = await pipeline.sendLargeInput(bracketedPaste(prompt) + "\r", { waitForAcceptance: true }).catch(() => false);
          if (sent) return "sent";
          if (this.disposed || this.pipelines.get(viewId) !== pipeline || pipeline.sessionEnded) return "failed";
          const notice = { sessionId, workloadId, hostId, pid: retry.pid };
          this.kimiHandoffRetries.setState(new Map(this.kimiHandoffRetries.getState()).set(viewId, notice), true);
          return "unconfirmed";
        }
        readyEpoch = pipeline.currentEpoch;
      } else {
        // A button press applies to the current editor. Never wait and submit into a later screen.
        if (manual) return "paused";
        readyEpoch = null;
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return this.disposed ? "failed" : "paused";
  }

  /** 저널 전체 검색(W2): 스크롤백 밖 과거 출력까지 찾는다. */
  async searchJournals(query: string): Promise<SessionSearchResult> {
    return this.deps.client.sessionSearch({ query, case_sensitive: false });
  }

  /**
   * 확인이 필요한 다음 터미널로 간다 — 아직 와 보지 않은 확인 요청 가운데 가장 오래 기다린 터미널(탭의
   * "확인 필요" 배지와 같은 기준). 그 요청은 읽음으로 한다. 없으면 안내만 한다.
   */
  focusNextAwaiting(): boolean {
    const store = useWorkbenchStore.getState();
    const notifications = useNotificationStore.getState();
    const panes = Object.values(store.panes);
    const sessionId = oldestAwaitingSession(notifications.items, (id) => panes.some((pane) => pane.sessionId === id));
    if (sessionId === null) {
      this.toast(t("notifications.noneAwaiting"));
      return false;
    }
    for (const item of notifications.items) {
      if (item.awaitingVisit && item.sessionId === sessionId) notifications.acknowledge(item.id);
    }
    notifications.visitSessions([sessionId]);
    if (store.page !== "terminal") store.setPage("terminal");
    return this.focusSessionPane(sessionId);
  }

  /** 저널 검색 결과 클릭 → 해당 세션의 pane으로 이동(살아 있을 때만). */
  focusSessionPane(sessionId: string, hostId?: string): boolean {
    const pane = Object.values(useWorkbenchStore.getState().panes).find((p) =>
      p.sessionId === sessionId && (hostId === undefined || normalizeHostId(p.hostId) === hostId));
    if (!pane) return false;
    this.focusLeaf(pane.leafId);
    return true;
  }

  /**
   * quota 자동 재개 포기(stale) 알림의 "터미널로 이동" — 그 pane으로 이동해 Enter를 눌러 재개하라고 알린다.
   * Enter는 치지 않는다: 그새 AI CLI가 끝났으면 셸이 받아 입력 줄의 글을 실행하고, 앱은 누가 읽을지 모른다.
   */
  focusAgentToResume(sessionId: string): boolean {
    const pane = Object.values(useWorkbenchStore.getState().panes).find(
      (p) => p.sessionId === sessionId && p.phase !== "exited" && p.phase !== "failed",
    );
    if (!pane) return false;
    this.focusLeaf(pane.leafId);
    this.toast(t("notifications.quotaStale.pressEnter"));
    return true;
  }

  /** 그 pane이 든 탭을 열고 초점을 준다(떠 있는 대화상자는 닫는다). */
  private focusLeaf(leafId: string): void {
    const state = useWorkbenchStore.getState();
    const tab = state.tabs.find((t) => t.kind === "terminal" && t.root && listLeaves(t.root).some((leaf) => leaf.id === leafId));
    if (tab) state.setActiveTab(tab.id);
    state.focusPane(leafId);
    useWorkbenchStore.getState().closeModal();
  }

  // ------------------------------------------------------------------ toast

  toast(message: string): void {
    this.cancelToastTimer = showOwnedToast(message);
  }
}

/**
 * 복원 시 고아 세션(저장된 배치에 없는 살아 있는 작업)을 cwd별로 묶는다
 * (04-ui §2-5). 같은 cwd는 한 탭 — 이름은 경로의 마지막 조각. 혼자인 작업은
 * 예전처럼 작업 제목을 그대로 쓴다. 탭당 상한을 넘으면 번호를 붙여 나눈다.
 */
export function groupOrphansByCwd(
  workloads: WorkloadSummary[],
  maxPerTab = MAX_PANES_PER_TAB,
): Array<{ title: string; workloads: WorkloadSummary[] }> {
  const buckets = new Map<string, WorkloadSummary[]>();
  for (const workload of workloads) {
    const key = workload.cwd ? `cwd:${workload.cwd}` : `one:${workload.workload_id}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(workload);
    else buckets.set(key, [workload]);
  }
  const groups: Array<{ title: string; workloads: WorkloadSummary[] }> = [];
  for (const list of buckets.values()) {
    if (list.length === 1) {
      groups.push({ title: list[0].title, workloads: list });
      continue;
    }
    const base = projectTitle(list[0].cwd);
    const chunks = Math.ceil(list.length / maxPerTab);
    for (let i = 0; i < chunks; i += 1) {
      groups.push({
        title: chunks === 1 ? base : `${base} ${i + 1}`,
        workloads: list.slice(i * maxPerTab, (i + 1) * maxPerTab),
      });
    }
  }
  return groups;
}

/** 같은 호스트의 대화를 가리키는 열쇠(호스트 + 에이전트 + 대화 id). */
function agentResumeKey(info: Pick<AgentResumeInfo, "agent" | "agentSessionId">, hostId?: string): string {
  return JSON.stringify([normalizeHostId(hostId), info.agent, info.agentSessionId]);
}

/**
 * 다시 붙으면 풀리는 실패인가. 시간 초과(BUSY)·연결 끊김(DAEMON_UNAVAILABLE)·재접속
 * 사이의 상태 어긋남(INVALID_STATE: 데이터 연결 준비 전, 이전 view 정리 전)과 RPC가
 * 아닌 전송 오류. 세션이 없다는 답(INVALID_ARGUMENT) 같은 것은 다시 해도 같다.
 */
function isTransientAttachError(error: unknown): boolean {
  if (!(error instanceof RpcClientError)) return true;
  if (error.details?.reason_code === "claude_transcript_missing") return false;
  return error.code === "BUSY" || error.code === "DAEMON_UNAVAILABLE" || error.code === "INVALID_STATE";
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof RpcClientError && error.details?.reason_code === "claude_transcript_missing") {
    return t("terminal.resume.claudeTranscriptMissing");
  }
  // 제공자 라우팅 거절(zai_key_missing 등)은 reason_code만으로 문구를 만든다 —
  // 데몬 message를 그대로 보이지 않는다.
  const routed = claudeProviderErrorMessage(error);
  if (routed) return routed;
  if (error instanceof RpcClientError) return `${fallback} (${error.code}): ${error.message}`;
  if (error instanceof Error && error.message?.trim()) return error.message;
  return fallback;
}

/**
 * 세션 시작 실패 문구. 대체 경로·셸까지 다 써도 실패했을 때만 여기에 온다 — 흔한
 * 사유는 무엇을 하면 되는지까지 말하고, 진단용 코드는 끝에 남긴다. 나머지는
 * `errorMessage`의 형식 그대로다.
 */
function reservedPlacementFailureMessage(error: unknown): string | null {
  if (!(error instanceof RpcClientError)) return null;
  let key: string;
  switch (error.details?.reason_code) {
    case "WAIT_TELEMETRY": key = "hosts.reasonUnavailable"; break;
    case "WAIT_HOST_PRESSURE": key = "hosts.reservationPressure"; break;
    case "WAIT_CONCURRENCY": key = "hosts.reservationConcurrency"; break;
    case "WAIT_CPU_SLOTS": key = "hosts.reasonCpuFull"; break;
    case "WAIT_RESERVATION_BUDGET": key = "hosts.reservationBudget"; break;
    case "WAIT_MEMORY_HEADROOM": key = "hosts.reasonMemoryFull"; break;
    case "RESOURCE_UNSCHEDULABLE": key = "hosts.reservationUnschedulable"; break;
    case "PLACEMENT_CPU_HEADROOM": key = "hosts.reservationCpuHeadroom"; break;
    case "PLACEMENT_DISK_HEADROOM": key = "hosts.reservationDiskHeadroom"; break;
    case "PLACEMENT_DISK_INSUFFICIENT": key = "hosts.reasonDiskFull"; break;
    case "PLACEMENT_GPU_INVENTORY_UNAVAILABLE": key = "hosts.reasonGpuUnknown"; break;
    case "PLACEMENT_GPU_INSUFFICIENT": key = "hosts.reasonGpuFull"; break;
    case "PLACEMENT_QUEUE_BUSY": key = "hosts.reasonBusy"; break;
    case "connection_changed": key = "hosts.reservationConnectionChanged"; break;
    default: return null;
  }
  return `${t("terminal.session.launchFailed")} — ${t(key)} (${error.code})`;
}

function launchFailureMessage(
  error: unknown,
  context: { cwd: string; program: string; resuming: boolean },
): string {
  const failed = t("terminal.session.launchFailed");
  if (!(error instanceof RpcClientError)) return errorMessage(error, failed);
  let hint: string | null = null;
  switch (error.code) {
    case "DAEMON_UNAVAILABLE":
      // 시작 요청이 처리된 뒤 응답만 유실됐을 수 있다.
      return errorMessage(error, t("terminal.overlay.launchUncertain"));
    case "CWD_UNAVAILABLE":
      hint = context.resuming
        ? t("terminal.resume.cwdUnavailable", { cwd: context.cwd })
        : t("terminal.session.cwdUnavailable", { cwd: context.cwd });
      break;
    case "PROGRAM_NOT_FOUND":
      hint = t("terminal.session.programMissing", { program: context.program });
      break;
    case "SPAWN_FAILED":
      hint = error.details?.reason_code === "spawn_host_exhausted"
        ? t("terminal.session.spawnResourceHint")
        : t("terminal.session.spawnFailedHint", { program: context.program });
      break;
    case "SESSION_LIMIT":
      hint = t("terminal.session.limitHint", { count: SESSIONS_LIMIT });
      break;
    case "JOURNAL_LIMIT":
    case "DISK_FULL":
      hint = t("terminal.session.storageFull");
      break;
    case "BUSY":
      if (error.details?.reason_code === "rpc_deadline") {
        return errorMessage(error, t("terminal.overlay.launchUncertain"));
      }
      break;
  }
  return hint ? `${failed} — ${hint} (${error.code})` : errorMessage(error, failed);
}
