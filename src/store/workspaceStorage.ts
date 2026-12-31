/**
 * Workspace persistence v3 (05-ui §2, remote multi-host §5).
 *
 * Terminal tabs keep their split tree and each leaf may carry a remote host_id;
 * absent host_id means local. Mission and agent-view tabs persist only identity
 * references — execution state and conversation bodies never enter storage.
 * Reading tries v3, v2, then valid v1; writes never delete older keys. A malformed
 * tab entry quarantines only that tab; the others still restore.
 */

import { t } from "../i18n";
import { metadataText, safeEnvironment, safePath, scrollOffset } from "./metadata";
import type { PaneMeta, TabState } from "./workbenchStore";
import { RESERVED_LAUNCH_UNCERTAIN_MESSAGE } from "../features/terminal/reservedLaunchSafety";
import { validPlacementCpuSlots, validPlacementMemoryBytes } from "../features/terminal/hostPlacement";
import { isSpinnerFrame, persistedTitle } from "../features/terminal/osc";
import { MAX_PANES_PER_TAB, type SplitNode } from "../features/terminal/splitTree";
import { decodeResumeInfo } from "../features/agentSessions/types";

export const WORKSPACE_STORAGE_KEY = "iyagi.workspace.v1";
export const WORKSPACE_STORAGE_KEY_V2 = "iyagi.workspace.v2";
export const WORKSPACE_STORAGE_KEY_V3 = "iyagi.workspace.v3";
/** 저장과 복원에 같은 한도를 써서 읽을 수 없는 데이터로 이전 저장을 덮지 않는다. */
export const MAX_WORKSPACE_LENGTH = 512_000;
// Older readers reject non-boolean placement modes instead of silently
// restoring a CPU-constrained pane with the default reservation.
const CPU_SLOTS_PLACEMENT = "cpu-slots-v1";
const GPU_PLACEMENT = "gpu-v1";
const MEMORY_PLACEMENT = "memory-bytes-v1";
const DISK_PLACEMENT = "journal-disk-bytes-v1";
// Encode GPU in combined modes so a missing flag cannot silently drop it.
const GPU_MEMORY_PLACEMENT = "gpu-memory-bytes-v1";
const GPU_DISK_PLACEMENT = "gpu-journal-disk-bytes-v1";
export interface SavedWorkspace {
  tabs: TabState[];
  panes: Record<string, PaneMeta>;
  activeTabId: string | null;
  focusedLeafId: string | null;
}
// User-entered titles are bounded by the workspace size when saved and read.
const nonEmptyText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const validId = (value: unknown): value is string => nonEmptyText(value) && value.length <= 4096 && metadataText(value) === value;

/**
 * 저장되는 탭 표현(05 §2): terminal은 id/title/root(직접 바꾼 이름이면
 * titleEdited: true), mission은 id/missionId,
 * agent-view는 id/missionId/taskId만 남긴다. 실행 상태·대화 원문은 저장하지
 * 않는다 — kind는 항상 쓴다.
 */
export type PersistedTab =
  | { kind: "fleet" | "ai-office"; id: string }
  | { kind: "terminal"; id: string; title: string; root: SplitNode | null; titleEdited?: true }
  | { kind: "mission"; id: string; missionId: string }
  | { kind: "agent-view"; id: string; missionId: string; taskId: string };

function safeResume(value: unknown) {
  const info = decodeResumeInfo(value);
  if (!info || !safePath(info.cwd) || !safePath(info.agentSessionId)) return null;
  // A checkpoint is data, never authority to execute a saved binary.
  // Resolve the CLI again from daemon records or trusted discovery.
  return { ...info, title: info.title && metadataText(info.title), program: null, recordId: safePath(info.recordId) };
}

// 빈 제목은 세션 식별에 영향을 주지 않는다. 이전 저장본도 같은 기본 제목으로 읽는다.
function paneTitle(title: string): string {
  return metadataText(title) || t("terminal.fallbackShell");
}

/** Only explicit metadata. No terminal contents, arbitrary env or command arguments. */
export function encodeWorkspace(state: SavedWorkspace): string {
  const requireId = (id: string) => {
    if (metadataText(id) !== id) throw Error("Unsafe workspace reference");
  };
  const panes: Record<string, Omit<PaneMeta, "reservedPlacement"> & { reservedPlacement?: boolean | typeof CPU_SLOTS_PLACEMENT | typeof GPU_PLACEMENT | typeof MEMORY_PLACEMENT | typeof DISK_PLACEMENT | typeof GPU_MEMORY_PLACEMENT | typeof GPU_DISK_PLACEMENT }> = Object.create(null);
  const prune = (node: SplitNode): SplitNode | null => {
    requireId(node.id);
    if (node.kind === "leaf") {
      const pane = state.panes[node.id];
      if (!pane) return null;
      const resume = safeResume(pane.resume);
      const hasSession = Boolean(pane.sessionId && pane.workloadId);
      const uncertain = pane.reservedPlacement === true && pane.reservedLaunchUncertain === true;
      if (!hasSession && !resume && !uncertain) return null;
      requireId(pane.viewId);
      if (pane.hostId) requireId(pane.hostId);
      if (hasSession) { requireId(pane.sessionId!); requireId(pane.workloadId!); }
      panes[node.id] = {
        leafId: node.id, viewId: pane.viewId, ...(pane.hostId && pane.hostId !== "local" ? { hostId: pane.hostId } : {}),
        sessionId: hasSession ? pane.sessionId : null,
        workloadId: hasSession ? pane.workloadId : null,
        title: paneTitle(persistedTitle(pane.title)), cwd: safePath(pane.cwd), resume,
        ...(pane.environment ? { environment: safeEnvironment(pane.environment) } : {}),
        ...(scrollOffset(pane.scrollOffset) ? { scrollOffset: pane.scrollOffset } : {}),
        ...(pane.reservedPlacement ? { reservedPlacement: pane.reservedDiskBytes !== undefined ? (pane.reservedGpu ? GPU_DISK_PLACEMENT : DISK_PLACEMENT) : pane.reservedMemoryBytes !== undefined ? (pane.reservedGpu ? GPU_MEMORY_PLACEMENT : MEMORY_PLACEMENT) : pane.reservedGpu ? GPU_PLACEMENT : pane.reservedCpuSlots !== undefined ? CPU_SLOTS_PLACEMENT : true } : {}),
        ...(pane.reservedArchitecture ? { reservedArchitecture: pane.reservedArchitecture } : {}),
        ...(pane.reservedCpuSlots !== undefined ? { reservedCpuSlots: pane.reservedCpuSlots } : {}),
        ...(pane.reservedGpu ? { reservedGpu: true } : {}),
        ...(pane.reservedMemoryBytes !== undefined ? { reservedMemoryBytes: pane.reservedMemoryBytes } : {}),
        ...(pane.reservedDiskBytes !== undefined ? { reservedDiskBytes: pane.reservedDiskBytes } : {}),
        ...(uncertain ? { reservedLaunchUncertain: true } : {}),
        // 사용자가 고른 창별 배경색은 leafId와 함께 보존한다(paneBackground).
        backgroundColor: pane.backgroundColor ?? null,
        usage: null, error: uncertain ? RESERVED_LAUNCH_UNCERTAIN_MESSAGE : null, flowBlocked: false, phase: uncertain ? "failed" : hasSession ? "replaying" : "exited",
      };
      return { kind: "leaf", id: node.id, view_id: pane.viewId, session_id: hasSession ? pane.sessionId : null, ...(pane.hostId && pane.hostId !== "local" ? { host_id: pane.hostId } : {}) };
    }
    const first = prune(node.first), second = prune(node.second);
    return first && second ? { kind: "split", id: node.id, axis: node.axis, ratio: node.ratio, first, second } : first ?? second;
  };
  const tabs = state.tabs.flatMap((tab): PersistedTab[] => {
    requireId(tab.id);
    if (tab.kind === "fleet" || tab.kind === "ai-office") return [{ kind: tab.kind, id: tab.id }];
    if (tab.kind !== "terminal") requireId(tab.missionId);
    if (tab.kind === "agent-view") requireId(tab.taskId);
    if (tab.kind === "mission") return [{ kind: "mission", id: tab.id, missionId: tab.missionId }];
    if (tab.kind === "agent-view") return [{ kind: "agent-view", id: tab.id, missionId: tab.missionId, taskId: tab.taskId }];
    const root = tab.root ? prune(tab.root) : null;
    // A group made empty on purpose ("+ 새 그룹") has no tree and is kept; a tree with nothing left to restore is not.
    if (tab.root && !root) return [];
    return [{ kind: "terminal", id: tab.id, title: metadataText(tab.title), root, ...(tab.titleEdited ? { titleEdited: true as const } : {}) }];
  });
  let activeTab = tabs.find(tab => tab.id === state.activeTabId);
  if (!activeTab) {
    // 활성 탭이 빠지면 closeTab처럼 오른쪽에 남은 첫 탭, 없으면 왼쪽 마지막 탭을 고른다.
    const index = state.tabs.findIndex(tab => tab.id === state.activeTabId);
    const right = new Set(state.tabs.slice(index + 1).map(tab => tab.id));
    activeTab = tabs.find(tab => right.has(tab.id)) ?? tabs.at(-1);
  }
  const focusedLeafId = activeTab?.kind === "terminal" && activeTab.root && state.focusedLeafId && leaves(activeTab.root).includes(state.focusedLeafId) ? state.focusedLeafId : null;
  return JSON.stringify({ version: 3, tabs, panes, activeTabId: activeTab?.id ?? null, focusedLeafId });
}

/**
 * Shared leaf/split walker for both versions: fills `panes` from the stored
 * pane map, enforces id/session/view uniqueness, and depth/width limits. The raw
 * payload size bounds the total work; live and resumable panes can together
 * exceed the daemon's concurrent-session limit.
 */
function makeDecoder(value: {
  panes: Record<string, { sessionId: unknown; workloadId: unknown; viewId: unknown; hostId?: unknown; title: unknown; cwd: unknown; environment?: unknown; scrollOffset?: unknown; resume?: unknown; backgroundColor?: unknown; reservedPlacement?: unknown; reservedArchitecture?: unknown; reservedCpuSlots?: unknown; reservedGpu?: unknown; reservedMemoryBytes?: unknown; reservedDiskBytes?: unknown; reservedLaunchUncertain?: unknown }>;
}) {
  const panes: Record<string, PaneMeta> = Object.create(null);
  const ids = new Set<string>(), sessions = new Set<string>(), views = new Set<string>();
  const nodeIds: string[] = [], sessionIds: string[] = [], viewIds: string[] = [], paneIds: string[] = [];
  const checkpoint = () => ({ nodes: nodeIds.length, sessions: sessionIds.length, views: viewIds.length, panes: paneIds.length });
  const rollback = (mark: ReturnType<typeof checkpoint>) => {
    while (nodeIds.length > mark.nodes) ids.delete(nodeIds.pop()!);
    while (sessionIds.length > mark.sessions) sessions.delete(sessionIds.pop()!);
    while (viewIds.length > mark.views) views.delete(viewIds.pop()!);
    while (paneIds.length > mark.panes) delete panes[paneIds.pop()!];
  };
  const node = (root: unknown): SplitNode => {
    let leafCount = 0;
    const visit = (n: any, depth: number): SplitNode => {
      if (!n || depth > 16 || !validId(n.id) || ids.has(n.id)) throw new Error("invalid layout");
      ids.add(n.id);
      nodeIds.push(n.id);
      if (n.kind === "leaf") {
        if (++leafCount > MAX_PANES_PER_TAB) throw new Error("too many panes");
        const p = Object.prototype.hasOwnProperty.call(value.panes, n.id) ? value.panes[n.id] : undefined;
        const resume = safeResume(p?.resume);
        if (p?.hostId != null && !validId(p.hostId)) throw new Error("invalid host");
        const memoryPlacement = p?.reservedPlacement === MEMORY_PLACEMENT || p?.reservedPlacement === GPU_MEMORY_PLACEMENT;
        const diskPlacement = p?.reservedPlacement === DISK_PLACEMENT || p?.reservedPlacement === GPU_DISK_PLACEMENT;
        const reservedPlacement = p?.reservedPlacement === true || p?.reservedPlacement === CPU_SLOTS_PLACEMENT || p?.reservedPlacement === GPU_PLACEMENT || memoryPlacement || diskPlacement;
        if (p?.reservedPlacement != null && typeof p.reservedPlacement !== "boolean" && !reservedPlacement) throw new Error("invalid placement mode");
        const gpuRequired = p?.reservedPlacement === GPU_PLACEMENT || p?.reservedPlacement === GPU_MEMORY_PLACEMENT || p?.reservedPlacement === GPU_DISK_PLACEMENT;
        if ((gpuRequired && p?.reservedGpu !== true) || (p?.reservedGpu === true && !gpuRequired && !memoryPlacement && !diskPlacement) || (p?.reservedGpu != null && p.reservedGpu !== true)) throw new Error("invalid GPU placement");
        if ((memoryPlacement && !validPlacementMemoryBytes(p?.reservedMemoryBytes)) || (p?.reservedMemoryBytes !== undefined && (!validPlacementMemoryBytes(p.reservedMemoryBytes) || (!memoryPlacement && !diskPlacement)))) throw new Error("invalid memory placement");
        if (diskPlacement !== validPlacementMemoryBytes(p?.reservedDiskBytes) || (p?.reservedDiskBytes !== undefined && !diskPlacement)) throw new Error("invalid disk placement");
        if (p?.reservedArchitecture != null && (!reservedPlacement || (p.reservedArchitecture !== "aarch64" && p.reservedArchitecture !== "x86_64"))) throw new Error("invalid placement architecture");
        if ((p?.reservedCpuSlots !== undefined && (!reservedPlacement || !validPlacementCpuSlots(p.reservedCpuSlots))) || (p?.reservedPlacement === CPU_SLOTS_PLACEMENT && !validPlacementCpuSlots(p.reservedCpuSlots))) throw new Error("invalid placement CPU slots");
        if (p?.reservedLaunchUncertain != null && typeof p.reservedLaunchUncertain !== "boolean") throw new Error("invalid launch state");
        if (p?.reservedLaunchUncertain === true && !reservedPlacement) throw new Error("invalid uncertain launch");
        const hostId = validId(p?.hostId) ? p.hostId : "local";
        const hasSession = p && validId(p.sessionId) && validId(p.workloadId);
        const scopedSession = hasSession ? `${hostId}:${p.sessionId as string}` : null;
        if (!p || (!hasSession && !(p.sessionId == null && p.workloadId == null && (resume || p.reservedLaunchUncertain === true))) ||
          !validId(p.viewId) || views.has(p.viewId) || typeof p.title !== "string" || (scopedSession !== null && sessions.has(scopedSession))) throw new Error("invalid pane");
        views.add(p.viewId);
        viewIds.push(p.viewId);
        const sessionId = hasSession ? p.sessionId as string : null;
        const workloadId = hasSession ? p.workloadId as string : null;
        if (sessionId && scopedSession) {
          sessions.add(scopedSession);
          sessionIds.push(scopedSession);
        }
        // 완화 상태(08 §2)는 저장하지 않는다 — 데몬 상태라 첫 snapshot이 정한다.
        panes[n.id] = { leafId: n.id, viewId: p.viewId, ...(p.hostId != null ? { hostId } : {}), ...(reservedPlacement ? { reservedPlacement: true } : {}), ...(p.reservedArchitecture === "aarch64" || p.reservedArchitecture === "x86_64" ? { reservedArchitecture: p.reservedArchitecture } : {}), ...(validPlacementCpuSlots(p.reservedCpuSlots) ? { reservedCpuSlots: p.reservedCpuSlots } : {}), ...(p.reservedGpu === true ? { reservedGpu: true } : {}), ...(validPlacementMemoryBytes(p.reservedMemoryBytes) ? { reservedMemoryBytes: p.reservedMemoryBytes } : {}), ...(validPlacementMemoryBytes(p.reservedDiskBytes) ? { reservedDiskBytes: p.reservedDiskBytes } : {}), ...(p.reservedLaunchUncertain === true ? { reservedLaunchUncertain: true } : {}), sessionId, workloadId, title: paneTitle(p.title), cwd: safePath(p.cwd), resume,
          ...(p.environment ? { environment: safeEnvironment(p.environment) } : {}),
          ...(scrollOffset(p.scrollOffset) ? { scrollOffset: scrollOffset(p.scrollOffset) } : {}), phase: p.reservedLaunchUncertain === true ? "failed" : sessionId ? "replaying" : "exited", error: p.reservedLaunchUncertain === true ? RESERVED_LAUNCH_UNCERTAIN_MESSAGE : null, usage: null, flowBlocked: false, relief: { kind: "NONE" }, protected: false, backgroundColor: /^#[0-9a-fA-F]{6}$/.test(String(p.backgroundColor)) ? String(p.backgroundColor).toLowerCase() : null };
        paneIds.push(n.id);
        return { kind: "leaf", id: n.id, view_id: p.viewId, session_id: sessionId, ...(p.hostId != null ? { host_id: hostId } : {}) };
      }
      if (n.kind !== "split" || !["row", "column"].includes(n.axis) || !Number.isFinite(n.ratio) || n.ratio <= 0 || n.ratio >= 1) throw new Error("invalid split");
      return { kind: "split", id: n.id, axis: n.axis, ratio: n.ratio, first: visit(n.first, depth + 1), second: visit(n.second, depth + 1) };
    };
    return visit(root, 0);
  };
  return { panes, node, checkpoint, rollback };
}

const leaves = (root: SplitNode): string[] => root.kind === "leaf" ? [root.id] : [...leaves(root.first), ...leaves(root.second)];

/** Decode the v1 payload (kind absent) — every tab migrates to terminal (U01). */
export function decodeWorkspaceV1(raw: string | null): SavedWorkspace | null {
  if (!raw || raw.length > MAX_WORKSPACE_LENGTH) return null;
  try {
    const value = JSON.parse(raw);
    if (value?.version !== 1 || !Array.isArray(value.tabs) || !value.panes || typeof value.panes !== "object") return null;
    const { panes, node } = makeDecoder(value);
    const tabIds = new Set<string>();
    const tabs = value.tabs.map((tab: any): TabState => {
      if (!validId(tab.id) || tabIds.has(tab.id) || !nonEmptyText(tab.title)) throw new Error("invalid tab");
      tabIds.add(tab.id);
      const root = tab.root === null ? null : node(tab.root);
      // v1에는 kind가 없다 — 전부 terminal로 migration한다(id/title/root/pane 보존).
      return { kind: "terminal", id: tab.id, title: metadataText(tab.title), root };
    });
    const activeTab = tabs.find((tab: TabState) => tab.id === value.activeTabId) ?? tabs[0];
    const root = activeTab?.kind === "terminal" ? activeTab.root : null;
    const visible = root ? leaves(root) : [];
    return { tabs, panes, activeTabId: activeTab?.id ?? null, focusedLeafId: visible.includes(value.focusedLeafId) ? value.focusedLeafId : visible[0] ?? null };
  } catch { return null; }
}

/**
 * Decode the v2/v3 payload. Tab entries are validated per-tab: a malformed entry
 * quarantines only itself and the remaining tabs (and their panes) restore.
 */
export function decodeWorkspace(raw: string | null): SavedWorkspace | null {
  if (!raw || raw.length > MAX_WORKSPACE_LENGTH) return null;
  try {
    const value = JSON.parse(raw);
    if (![2, 3].includes(value?.version) || !Array.isArray(value.tabs) || !value.panes || typeof value.panes !== "object") return null;
    const { panes, node, checkpoint, rollback } = makeDecoder(value);
    const tabIds = new Set<string>(), missionIds = new Set<string>(), taskIds = new Set<string>();
    const tabs: TabState[] = [];
    let fallbackIndex = 0;
    for (const entry of value.tabs) {
      // 탭별 checkpoint: 이 탭이 실패하면 여기까지의 부분 부작용(pane·id·session)을
      // 되돌린다 — 격리된 탭의 orphan pane이 살아남아 attach를 시도하지 않게.
      const mark = checkpoint();
      try {
        if (entry?.kind === "fleet" || entry?.kind === "ai-office") {
          if (!validId(entry.id) || tabIds.has(entry.id) || tabs.some(tab => tab.kind === entry.kind)) throw new Error("invalid monitor tab");
          tabIds.add(entry.id);
          const title = t(entry.kind === "fleet" ? "missions.fleet.title" : "missions.office.title");
          tabs.push({ kind: entry.kind, id: entry.id, title, visit: 0 });
          continue;
        }
        if (entry?.kind === "mission") {
          if (!validId(entry.id) || tabIds.has(entry.id) || !validId(entry.missionId) || missionIds.has(entry.missionId)) throw new Error("invalid mission tab");
          tabIds.add(entry.id);
          missionIds.add(entry.missionId);
          tabs.push({ kind: "mission", id: entry.id, title: "", missionId: entry.missionId });
          continue;
        }
        if (entry?.kind === "agent-view") {
          if (!validId(entry.id) || tabIds.has(entry.id) || !validId(entry.missionId) || !validId(entry.taskId) || taskIds.has(entry.taskId)) throw new Error("invalid agent-view tab");
          tabIds.add(entry.id);
          taskIds.add(entry.taskId);
          tabs.push({ kind: "agent-view", id: entry.id, title: "", missionId: entry.missionId, taskId: entry.taskId });
          continue;
        }
        if (entry?.kind !== "terminal" || !validId(entry.id) || tabIds.has(entry.id) || !nonEmptyText(entry.title)) throw new Error("invalid tab");
        const root = entry.root === null ? null : node(entry.root);
        tabIds.add(entry.id);
        tabs.push({ kind: "terminal", id: entry.id, title: metadataText(entry.title), root, ...(entry.titleEdited === true ? { titleEdited: true } : {}) });
      } catch {
        // 격리(05 §2): 잘못된 탭 하나만 버리고 나머지는 복원한다.
        rollback(mark);
        // 활성 탭이 빠진 자리에 다음 정상 탭이 들어온다. 오른쪽에 없으면 바로 왼쪽 탭을 고른다.
        if (entry?.id === value.activeTabId && validId(entry?.id)) fallbackIndex = tabs.length;
      }
    }
    const activeTab = tabs.find((tab) => tab.id === value.activeTabId) ?? tabs[fallbackIndex] ?? tabs.at(-1);
    const root = activeTab?.kind === "terminal" ? activeTab.root : null;
    const visible = root ? leaves(root) : [];
    return { tabs, panes, activeTabId: activeTab?.id ?? null, focusedLeafId: visible.includes(value.focusedLeafId) ? value.focusedLeafId : visible[0] ?? null };
  } catch { return null; }
}

export const PROJECT_POINTER = "iyagi.project.active";
// 삭제 전에는 선택 기록이 없는 경우와 읽지 못한 경우를 구분해야 한다.
export function readProjectPointer(): { id: string; revision: string | null; fingerprint?: string } {
  const raw = localStorage.getItem(PROJECT_POINTER);
  if (raw === null) return { id: "default", revision: null };
  const pointer = JSON.parse(raw);
  if (pointer && (pointer.id === "default" || (typeof pointer.id === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(pointer.id))) &&
    typeof pointer.revision === "string") return pointer;
  throw Error("invalid project pointer");
}

export function currentProject() {
  try { return readProjectPointer(); }
  catch { return { id: "default", revision: null }; }
}

export const projectKey = (id: string) => id === "default" ? WORKSPACE_STORAGE_KEY_V3 : WORKSPACE_STORAGE_KEY_V3 + "." + id;
let activeId = "default";

/** 다른 창이 선택한 프로젝트와 무관하게 이 창에서 읽고 저장하는 작업공간의 ID. */
export function loadedProjectId(): string {
  return activeId;
}

/** Read order for the default project: v3 → v2 → valid v1 → empty. */
export function readWorkspace(): SavedWorkspace | null {
  try {
    activeId = currentProject().id;
    if (activeId !== "default") return decodeWorkspace(localStorage.getItem(projectKey(activeId)));
    return decodeWorkspace(localStorage.getItem(WORKSPACE_STORAGE_KEY_V3))
      ?? decodeWorkspace(localStorage.getItem(WORKSPACE_STORAGE_KEY_V2))
      ?? decodeWorkspaceV1(localStorage.getItem(WORKSPACE_STORAGE_KEY));
  } catch { return null; }
}

export type WorkspaceSaveIssue = "too-large" | "unavailable";

let lastSaved: string | null = null;
let lastSavedInputs: SavedWorkspace | null = null;
let saveIssue: WorkspaceSaveIssue | null = null;
const saveIssueListeners = new Set<() => void>();

export function getWorkspaceSaveIssue(): WorkspaceSaveIssue | null {
  return saveIssue;
}

export function subscribeWorkspaceSaveIssue(listener: () => void): () => void {
  saveIssueListeners.add(listener);
  return () => { saveIssueListeners.delete(listener); };
}

function reportSaveIssue(issue: WorkspaceSaveIssue | null): void {
  if (issue === saveIssue) return;
  saveIssue = issue;
  for (const listener of saveIssueListeners) {
    // 표시 실패가 저장 자체의 성공 여부를 바꾸지 않게 한다.
    try { listener(); } catch { /* Other subscribers should still be notified. */ }
  }
}

let switching = false;
const listeners = new Set<(raw: string) => void>();
export function onWorkspaceSaved(listener: (raw: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// The old page may still receive PTY events while the browser navigates.
export function switchWorkspace(raw: string, id: string, revision: string, fingerprint?: string): void {
  const key = projectKey(id);
  const previous = localStorage.getItem(key);
  localStorage.setItem(key, raw);
  try {
    localStorage.setItem(PROJECT_POINTER, JSON.stringify({ id, revision, fingerprint }));
  } catch (error) {
    // 선택 기록에 실패하면 다른 창이 갱신하지 않은 배치만 되돌린다.
    if (localStorage.getItem(key) === raw) {
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
    throw error;
  }
  switching = true;
}

export function saveWorkspace(state: SavedWorkspace): void {
  try {
    if (switching) return;
    if (state.tabs.length > 1024 || Object.keys(state.panes).length > 1024 || Object.values(state.panes).some(p => (p.cwd?.length ?? 0) > 4096)) {
      reportSaveIssue("too-large");
      return;
    }
    const encoded = encodeWorkspace(state);
    // 지나치게 큰 현재 상태를 쓰면 다음 실행 때 복원기가 통째로 거절한다.
    // 마지막으로 복원 가능한 저장본을 보존한다(저장소 용량 오류와 같은 처리).
    if (encoded.length > MAX_WORKSPACE_LENGTH || (encoded.length > MAX_WORKSPACE_LENGTH / 3 && new TextEncoder().encode(encoded).length > MAX_WORKSPACE_LENGTH)) {
      reportSaveIssue("too-large");
      return;
    }
    // 실패 후에는 같은 상태라도 실제로 다시 써 저장소 복구를 확인한다.
    if (encoded !== lastSaved || saveIssue !== null) {
      localStorage.setItem(projectKey(activeId), encoded);
      lastSaved = encoded;
      for (const notify of listeners) notify(encoded);
    }
    const { tabs, panes, activeTabId, focusedLeafId } = state;
    lastSavedInputs = { tabs, panes, activeTabId, focusedLeafId };
    reportSaveIssue(null);
  } catch {
    // Storage may be disabled or full; live terminals stay usable.
    reportSaveIssue("unavailable");
  }
}

/** 워크스페이스 저장 최소 간격. 같은 키를 초당 여러 번 덮어쓰면 WebKit LocalStorage WAL이 GB 단위로 불어난다. */
export const WORKSPACE_SAVE_INTERVAL_MS = 1000;

let pendingWorkspace: SavedWorkspace | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
// 시스템 시각이 바뀌어도 저장 간격은 경과 시간으로 잰다. 첫 변경은 즉시 쓴다.
let lastWriteAt = Number.NEGATIVE_INFINITY;

// encodeWorkspace가 pane에서 읽는 원본 필드. 자원 표본은 이 값들을 바꾸지 않는다.
const savedPaneFields = [
  "leafId", "viewId", "hostId", "sessionId", "workloadId", "title", "cwd", "resume", "environment", "scrollOffset", "backgroundColor", "reservedPlacement", "reservedArchitecture", "reservedCpuSlots", "reservedGpu", "reservedMemoryBytes", "reservedDiskBytes", "reservedLaunchUncertain",
] as const satisfies readonly (keyof PaneMeta)[];

/**
 * 저장할 가치가 있는 변화인가. 제목이 스피너 프레임(맨 앞 글리프만 다른 제목)으로만 바뀌었으면
 * 같은 상태다 — 에이전트가 작업하는 동안 초당 한 번 오는 프레임마다 두 키를 다시 쓰면
 * WebKit LocalStorage WAL이 시간당 100 MiB 넘게 자란다(2026-12-07 실측). 그 제목은 다음 실제
 * 저장에 함께 담긴다.
 */
function sameWorkspaceInputs(a: SavedWorkspace, b: SavedWorkspace): boolean {
  if (a.tabs !== b.tabs || a.activeTabId !== b.activeTabId || a.focusedLeafId !== b.focusedLeafId) return false;
  if (a.panes === b.panes) return true;
  const ids = Object.keys(a.panes);
  if (ids.length !== Object.keys(b.panes).length) return false;
  return ids.every((id) => {
    const before = a.panes[id];
    const after = b.panes[id];
    return before === after || (!!after && savedPaneFields.every((key) =>
      key === "title" ? before.title === after.title || isSpinnerFrame(before.title, after.title) : before[key] === after[key]));
  });
}

/**
 * store 구독용 저장. 한동안 쓰지 않았으면 곧바로 쓰고, 간격 안의 변경은 마지막 것
 * 하나만 간격이 끝날 때 쓴다. 터미널 제목·cwd처럼 자주 바뀌는 값이 매번 LocalStorage
 * 쓰기가 되지 않게 한다(인코딩도 실제로 쓸 때 한 번만 한다).
 */
export function scheduleWorkspaceSave(state: SavedWorkspace): void {
  if (state === pendingWorkspace) return;
  pendingWorkspace = state;
  if (saveTimer !== null) return;
  const wait = lastWriteAt + WORKSPACE_SAVE_INTERVAL_MS - performance.now();
  if (wait <= 0) {
    flushWorkspaceSave();
    return;
  }
  saveTimer = setTimeout(flushWorkspaceSave, wait);
}

/** 모아 둔 변경을 지금 쓴다(페이지를 떠날 때도 부른다). */
export function flushWorkspaceSave(): void {
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = null;
  const state = pendingWorkspace;
  pendingWorkspace = null;
  if (state === null) return;
  lastWriteAt = performance.now();
  if (saveIssue === null && lastSavedInputs && sameWorkspaceInputs(lastSavedInputs, state)) return;
  saveWorkspace(state);
  // 일시적인 실패는 다음 pagehide에서 재시도하되, 그 사이 들어온 새 배치를 우선한다.
  if (saveIssue === "unavailable") pendingWorkspace ??= state;
}

/** 사용자 재시도는 대기 중인 이전 상태 대신 현재 상태를 즉시 저장한다. */
export function retryWorkspaceSave(state: SavedWorkspace): void {
  pendingWorkspace = state;
  flushWorkspaceSave();
}
