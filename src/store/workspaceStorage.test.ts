import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WORKSPACE_STORAGE_KEY,
  WORKSPACE_STORAGE_KEY_V2,
  WORKSPACE_STORAGE_KEY_V3,
  decodeWorkspace,
  decodeWorkspaceV1,
  encodeWorkspace,
  readWorkspace,
  saveWorkspace,
  type SavedWorkspace,
} from "./workspaceStorage";
import type { SplitNode } from "../features/terminal/splitTree";
import type { PaneMeta } from "./workbenchStore";

function workspace(): SavedWorkspace {
  const pane = (id: string) => ({ leafId: id, viewId: `view-${id}`, sessionId: `session-${id}`, workloadId: `workload-${id}`, title: "zsh", cwd: "/project", phase: "live" as const, error: null, usage: {cpuCores: 1, residentBytes: 100}, flowBlocked: false });
  return { tabs: [{kind: "terminal", id: "tab", title: "My project", root: {kind: "split", id: "split", axis: "column", ratio: .37, first: {kind: "leaf", id: "a", view_id: "view-a", session_id: "session-a"}, second: {kind: "leaf", id: "b", view_id: "view-b", session_id: "session-b"}}}], panes: {a: pane("a"), b: pane("b")}, activeTabId: "tab", focusedLeafId: "b" };
}

function manyPaneWorkspace(count: number): SavedWorkspace {
  const panes: SavedWorkspace["panes"] = {};
  let root: SplitNode | null = null;
  for (let i = 0; i < count; i += 1) {
    const id = `pane-${i}`;
    const leaf: SplitNode = { kind: "leaf", id, view_id: `view-${i}`, session_id: `session-${i}` };
    panes[id] = { leafId: id, viewId: `view-${i}`, sessionId: `session-${i}`, workloadId: `workload-${i}`, title: "zsh", cwd: "/project", phase: "live", error: null, usage: null, flowBlocked: false };
    root = root ? { kind: "split", id: `split-${i}`, axis: "row", ratio: 0.5, first: root, second: leaf } : leaf;
  }
  return { tabs: [{ kind: "terminal", id: "many", title: "Many panes", root }], panes, activeTabId: "many", focusedLeafId: `pane-${count - 1}` };
}

/** v1 저장 형식(kind 없음)을 손으로 만든다 — 마이그레이션 입력용. */
function v1JsonFor(state: SavedWorkspace): string {
  const tabs = state.tabs.map(tab =>
    tab.kind === "terminal" ? { id: tab.id, title: tab.title, root: tab.root } : null,
  ).filter(Boolean);
  return JSON.stringify({ version: 1, tabs, panes: state.panes, activeTabId: state.activeTabId, focusedLeafId: state.focusedLeafId });
}

/** 창 a의 제목만 바꾼 같은 작업 공간. */
const withTitle = (base: SavedWorkspace, title: string): SavedWorkspace =>
  ({ ...base, panes: { ...base.panes, a: { ...base.panes.a, title } } });

/** readWorkspace/saveWorkspace가 보는 localStorage를 메모리로 갈아끼운다. */
function stubLocalStorage(initial: Record<string, string> = {}): Map<string, string> {
  const storage = new Map<string, string>(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
  return storage;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("saved workspace", () => {
  it("제목이 빈 창 하나 때문에 분할 탭과 선택한 세션이 사라지지 않는다", () => {
    const before = withTitle(workspace(), "");
    const encoded = encodeWorkspace(before);
    const restored = decodeWorkspace(encoded)!;
    expect(restored.tabs).toEqual(before.tabs);
    expect(restored.focusedLeafId).toBe("b");
    expect(restored.panes.a.sessionId).toBe("session-a");
    expect(restored.panes.b.sessionId).toBe("session-b");
    expect(JSON.parse(encoded).panes.a.title).not.toBe("");
  });

  it("기존 저장본의 빈 창 제목은 대체하고 잘못된 자료형은 계속 격리한다", () => {
    const saved = JSON.parse(encodeWorkspace(workspace()));
    saved.panes.a.title = "";
    const restored = decodeWorkspace(JSON.stringify(saved))!;
    expect(restored.panes.a?.title).toBeTruthy();
    expect(restored.panes.b?.title).toBe("zsh");
    saved.panes.a.title = null;
    expect(decodeWorkspace(JSON.stringify(saved))?.tabs).toEqual([]);
  });

  it.each([undefined, "x86_64"] as const)("retains an unresolved reserved launch without a session across restart (architecture: %s)", (architecture) => {
    const before = workspace();
    before.panes.a = { ...before.panes.a, sessionId: null, workloadId: null, reservedPlacement: true, ...(architecture ? { reservedArchitecture: architecture } : {}), reservedLaunchUncertain: true, phase: "failed" };
    const restored = decodeWorkspace(encodeWorkspace(before))!;
    expect(restored.panes.a.reservedLaunchUncertain).toBe(true);
    expect(restored.panes.a.reservedArchitecture).toBe(architecture);
    expect(restored.panes.a.phase).toBe("failed");
    expect(restored.panes.a.error).toMatch(/outcome.*unknown/i);
  });
  it("preserves the reserved placement requirement across workspace restoration", () => {
    const before = workspace();
    before.panes.a.reservedPlacement = true;
    before.panes.a.reservedArchitecture = "aarch64";
    const encoded = encodeWorkspace(before);
    const restored = decodeWorkspace(encoded)!;
    expect(restored.panes.a.reservedPlacement).toBe(true);
    expect(restored.panes.a.reservedArchitecture).toBe("aarch64");
    expect(restored.panes.b.reservedPlacement).toBeUndefined();
    const malformed = JSON.parse(encoded);
    malformed.panes.a.reservedPlacement = "true";
    expect(decodeWorkspace(JSON.stringify(malformed))?.panes.a).toBeUndefined();
    const invalidArch = JSON.parse(encoded);
    invalidArch.panes.a.reservedArchitecture = "unknown";
    expect(decodeWorkspace(JSON.stringify(invalidArch))?.panes.a).toBeUndefined();
  });
  it("preserves and validates the reserved CPU slots across workspace restoration", () => {
    const before = workspace();
    before.panes.a = { ...before.panes.a, reservedPlacement: true, reservedCpuSlots: 2 };
    const encoded = encodeWorkspace(before);
    expect(decodeWorkspace(encoded)!.panes.a.reservedCpuSlots).toBe(2);
    const persisted = JSON.parse(encoded);
    expect(persisted.panes.a.reservedPlacement).toBe("cpu-slots-v1");
    // Older readers require a boolean and therefore quarantine this pane.
    expect(typeof persisted.panes.a.reservedPlacement).not.toBe("boolean");
    const missingSlots = JSON.parse(encoded);
    delete missingSlots.panes.a.reservedCpuSlots;
    expect(decodeWorkspace(JSON.stringify(missingSlots))?.panes.a).toBeUndefined();
    for (const slots of [0, 1.5, 1025, null, "2"]) {
      const invalid = JSON.parse(encoded);
      invalid.panes.a.reservedCpuSlots = slots;
      expect(decodeWorkspace(JSON.stringify(invalid))?.panes.a).toBeUndefined();
    }
    const unreserved = JSON.parse(encoded);
    unreserved.panes.a.reservedPlacement = false;
    expect(decodeWorkspace(JSON.stringify(unreserved))?.panes.a).toBeUndefined();
    before.panes.a = { ...before.panes.a, sessionId: null, workloadId: null, reservedLaunchUncertain: true };
    const uncertain = decodeWorkspace(encodeWorkspace(before))!.panes.a;
    expect(uncertain.reservedCpuSlots).toBe(2);
    expect(uncertain.reservedLaunchUncertain).toBe(true);
  });
  it("preserves a GPU reservation without allowing an older reader to drop it", () => {
    const before = workspace();
    before.panes.a = { ...before.panes.a, reservedPlacement: true, reservedGpu: true, reservedCpuSlots: 2 };
    const encoded = encodeWorkspace(before);
    const saved = JSON.parse(encoded);
    expect(saved.panes.a.reservedPlacement).toBe("gpu-v1");
    expect(decodeWorkspace(encoded)!.panes.a.reservedGpu).toBe(true);
    delete saved.panes.a.reservedGpu;
    expect(decodeWorkspace(JSON.stringify(saved))?.panes.a).toBeUndefined();
  });
  it.each([
    ["memory", { reservedMemoryBytes: 4 * 1024 ** 3 }, "gpu-memory-bytes-v1"],
    ["disk only", { reservedDiskBytes: 1024 ** 3 }, "gpu-journal-disk-bytes-v1"],
    ["disk", { reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 }, "gpu-journal-disk-bytes-v1"],
  ] as const)("rejects a missing GPU requirement in a saved GPU and %s combination", (_name, resources, marker) => {
    const before = workspace();
    before.panes.a = { ...before.panes.a, reservedPlacement: true, reservedGpu: true, ...resources };
    const encoded = encodeWorkspace(before);
    const saved = JSON.parse(encoded);
    expect(saved.panes.a.reservedPlacement).toBe(marker);
    expect(decodeWorkspace(encoded)!.panes.a).toMatchObject({ reservedGpu: true, ...resources });
    delete saved.panes.a.reservedGpu;
    expect(decodeWorkspace(JSON.stringify(saved))?.panes.a).toBeUndefined();
  });

  it("continues reading legacy combined GPU markers and disk-only markers", () => {
    const before = workspace();
    before.panes.a = { ...before.panes.a, reservedPlacement: true, reservedGpu: true, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 };
    const saved = JSON.parse(encodeWorkspace(before));
    saved.panes.a.reservedPlacement = "journal-disk-bytes-v1";
    expect(decodeWorkspace(JSON.stringify(saved))!.panes.a).toMatchObject({ reservedGpu: true, reservedDiskBytes: 1024 ** 3 });
    delete saved.panes.a.reservedDiskBytes;
    saved.panes.a.reservedPlacement = "memory-bytes-v1";
    expect(decodeWorkspace(JSON.stringify(saved))!.panes.a).toMatchObject({ reservedGpu: true, reservedMemoryBytes: 4 * 1024 ** 3 });
    delete saved.panes.a.reservedGpu;
    saved.panes.a.reservedPlacement = "journal-disk-bytes-v1";
    saved.panes.a.reservedDiskBytes = 1024 ** 3;
    expect(decodeWorkspace(JSON.stringify(saved))!.panes.a).toMatchObject({ reservedDiskBytes: 1024 ** 3 });
  });

  it("preserves memory and combined GPU requirements using a new placement marker", () => {
    const before = workspace();
    before.panes.a = { ...before.panes.a, reservedPlacement: true, reservedGpu: true, reservedCpuSlots: 2, reservedMemoryBytes: 4 * 1024 ** 3 };
    const encoded = encodeWorkspace(before);
    const saved = JSON.parse(encoded);
    expect(saved.panes.a.reservedPlacement).toBe("gpu-memory-bytes-v1");
    expect(decodeWorkspace(encoded)!.panes.a).toMatchObject({ reservedGpu: true, reservedCpuSlots: 2, reservedMemoryBytes: 4 * 1024 ** 3 });
    for (const memory of [undefined, 0, -1, 1.5, "4294967296", Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = JSON.parse(encoded);
      invalid.panes.a.reservedMemoryBytes = memory;
      expect(decodeWorkspace(JSON.stringify(invalid))?.panes.a).toBeUndefined();
    }
  });

  it("preserves disk, memory, CPU and GPU requirements together", () => {
    const before = workspace();
    before.panes.a = { ...before.panes.a, reservedPlacement: true, reservedGpu: true, reservedCpuSlots: 2, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 };
    const encoded = encodeWorkspace(before);
    const saved = JSON.parse(encoded);
    expect(saved.panes.a.reservedPlacement).toBe("gpu-journal-disk-bytes-v1");
    expect(decodeWorkspace(encoded)!.panes.a).toMatchObject({ reservedGpu: true, reservedCpuSlots: 2, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 });
    for (const disk of [undefined, 0, -1, 1.5, "1073741824", Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = JSON.parse(encoded);
      invalid.panes.a.reservedDiskBytes = disk;
      expect(decodeWorkspace(JSON.stringify(invalid))?.panes.a).toBeUndefined();
    }
  });
  it.each([9, 10])("restores a tab with %i panes in both workspace formats", (count) => {
    const before = manyPaneWorkspace(count);
    for (const restored of [decodeWorkspace(encodeWorkspace(before)), decodeWorkspaceV1(v1JsonFor(before))]) {
      expect(restored?.tabs).toEqual(before.tabs);
      expect(Object.keys(restored!.panes)).toHaveLength(count);
      expect(restored?.focusedLeafId).toBe(`pane-${count - 1}`);
    }
  });

  it("restores 32 live terminals together with resumable panes and mission tabs", () => {
    const state: SavedWorkspace = { tabs: [], panes: {}, activeTabId: "mission-15", focusedLeafId: null };
    for (let i = 0; i < 40; i += 1) {
      const single = manyPaneWorkspace(1);
      const id = `pane-${i}`;
      const pane = single.panes["pane-0"];
      state.panes[id] = {
        ...pane, leafId: id, viewId: `view-${i}`,
        sessionId: i < 32 ? `session-${i}` : null,
        workloadId: i < 32 ? `workload-${i}` : null,
        resume: i < 32 ? null : { recordId: null, agent: "codex", agentSessionId: `thread-${i}`, cwd: "/project", program: null, title: null },
      };
      state.tabs.push({ kind: "terminal", id: `tab-${i}`, title: "Terminal", root: { kind: "leaf", id, view_id: `view-${i}`, session_id: state.panes[id].sessionId } });
    }
    for (let i = 0; i < 16; i += 1) {
      state.tabs.push({ kind: "mission", id: `mission-${i}`, title: "", missionId: `m-${i}` });
    }
    const restored = decodeWorkspace(encodeWorkspace(state))!;
    expect(restored.tabs).toHaveLength(56);
    expect(Object.keys(restored.panes)).toHaveLength(40);
    expect(restored.panes["pane-39"].resume?.agentSessionId).toBe("thread-39");
    expect(restored.activeTabId).toBe("mission-15");
  });

  it("quarantines a tab over the pane limit and rolls back its IDs for later tabs", () => {
    const invalid = manyPaneWorkspace(11);
    invalid.tabs.push({ kind: "terminal", id: "good", title: "Good", root: { kind: "leaf", id: "pane-0", view_id: "view-0", session_id: "session-0" } });
    const restored = decodeWorkspace(encodeWorkspace(invalid))!;
    expect(restored.tabs.map(tab => tab.id)).toEqual(["good"]);
    expect(Object.keys(restored.panes)).toEqual(["pane-0"]);
    expect(decodeWorkspaceV1(v1JsonFor(invalid))).toBeNull();
  });

  it("preserves a marked conversation even before its replacement PTY exists", () => {
    const before = workspace();
    before.panes.a = { ...before.panes.a, sessionId: null, workloadId: null, resume: {
      recordId: null, agent: "codex", agentSessionId: "saved-thread", cwd: "/project", program: null, title: null,
    } };
    const restored = decodeWorkspace(encodeWorkspace(before))!;
    expect(restored.panes.a.resume).toEqual(before.panes.a.resume);
    expect(restored.panes.a.phase).toBe("exited");
    expect(decodeWorkspace(encodeWorkspace(restored))?.panes.a.resume).toEqual(before.panes.a.resume);
  });

  it("rejects invalid saved conversation IDs without losing valid terminal history", () => {
    const before = workspace();
    const raw = JSON.parse(encodeWorkspace(before));
    raw.panes.a.resume = { agent: "codex", agentSessionId: "--yolo", cwd: "/project" };
    const restored = decodeWorkspace(JSON.stringify(raw))!;
    expect(restored.panes.a.resume).toBeNull();
    expect(restored.panes.a.sessionId).toBe("session-a");
  });
  it("round-trips tab names, split ratios, selection and session references without transient metrics", () => {
    const before = workspace();
    const restored = decodeWorkspace(encodeWorkspace(before))!;
    expect(restored.tabs).toEqual(before.tabs);
    expect(restored.activeTabId).toBe("tab");
    expect(restored.focusedLeafId).toBe("b");
    expect(restored.panes.a).toMatchObject({ sessionId: "session-a", workloadId: "workload-a", phase: "replaying", usage: null });
  });
  it("v3 preserves a host on each leaf and scopes duplicate wire session ids by host", () => {
    const before = workspace();
    before.panes.a.hostId = "host-a";
    before.panes.b.hostId = "host-b";
    before.panes.b.sessionId = before.panes.a.sessionId;
    const encoded = encodeWorkspace(before);
    expect(JSON.parse(encoded).version).toBe(3);
    const restored = decodeWorkspace(encoded)!;
    const root = restored.tabs[0].kind === "terminal" ? restored.tabs[0].root : null;
    expect(root).toMatchObject({ first: { host_id: "host-a" }, second: { host_id: "host-b" } });
    expect(restored.panes.a.hostId).toBe("host-a");
    expect(restored.panes.b.hostId).toBe("host-b");
    expect(restored.panes.b.sessionId).toBe(before.panes.a.sessionId);
    const legacy = JSON.parse(encodeWorkspace(workspace()));
    legacy.version = 2;
    const migrated = decodeWorkspace(JSON.stringify(legacy));
    expect(migrated?.panes.a.hostId).toBeUndefined();
    expect(migrated?.panes.b.hostId).toBeUndefined();
  });

  it("keeps the 'renamed by hand' mark across a save, and writes nothing for tabs without it", () => {
    const plain = workspace();
    expect(encodeWorkspace(plain)).not.toContain("titleEdited");
    const edited: SavedWorkspace = { ...plain, tabs: plain.tabs.map((tab) => ({ ...tab, titleEdited: true })) };
    expect(decodeWorkspace(encodeWorkspace(edited))!.tabs[0]).toMatchObject({ title: "My project", titleEdited: true });
  });
  it.each([1, 2])("restores a v%i workspace with long terminal titles, including its sessions and focus", (version) => {
    const state = workspace();
    const tabTitle = "프로젝트 작업 기록 ".repeat(500).trimEnd();
    const paneTitle = "개발 환경 ".repeat(900).trimEnd();
    const tab = state.tabs[0];
    if (tab.kind !== "terminal") throw new Error("expected terminal fixture");
    state.tabs[0] = { ...tab, title: tabTitle, titleEdited: true };
    state.panes.a = { ...state.panes.a, title: paneTitle };
    if (version === 1) {
      stubLocalStorage({ [WORKSPACE_STORAGE_KEY]: v1JsonFor(state) });
    } else {
      stubLocalStorage();
      saveWorkspace(state);
    }

    const restored = readWorkspace();
    expect(restored?.activeTabId).toBe("tab");
    expect(restored?.focusedLeafId).toBe("b");
    expect(restored?.tabs[0]).toMatchObject({ kind: "terminal", title: tabTitle, root: tab.root });
    if (version === 2) expect(restored?.tabs[0]).toHaveProperty("titleEdited", true);
    expect(restored?.panes.a).toMatchObject({ title: paneTitle, sessionId: "session-a" });
    expect(restored?.panes.b.sessionId).toBe("session-b");
  });

  it("retains the identifier length limit in both workspace formats", () => {
    const state = workspace();
    state.panes.a.viewId = "v".repeat(4097);
    expect(decodeWorkspaceV1(v1JsonFor(state))).toBeNull();
    expect(decodeWorkspace(encodeWorkspace(state))?.tabs).toEqual([]);
  });

  it("prunes failed launches and collapses their split instead of restoring a new launch", () => {
    const before = workspace();
    before.panes.a.sessionId = null;
    const restored = decodeWorkspace(encodeWorkspace(before))!;
    const root = restored.tabs[0].kind === "terminal" ? restored.tabs[0].root : null;
    expect(root).toMatchObject({kind: "leaf", id: "b"});
    expect(Object.keys(restored.panes)).toEqual(["b"]);
  });
  it.each([false, true])("실행 실패한 활성 탭을 저장에서 제외하면 탭을 닫을 때처럼 이웃 세션을 복원한다 (마지막 탭 %s)", last => {
    const state = workspace();
    const root = state.tabs[0].kind === "terminal" ? state.tabs[0].root : null;
    if (root?.kind !== "split") throw new Error("expected split");
    const failed = manyPaneWorkspace(1);
    state.panes["pane-0"] = { ...failed.panes["pane-0"], phase: "failed", sessionId: null, workloadId: null };
    state.tabs = [
      { kind: "terminal", id: "first", title: "First", root: null },
      { kind: "terminal", id: "left", title: "Left", root: root.first },
      { kind: "terminal", id: "right", title: "Right", root: root.second },
    ];
    state.tabs.splice(last ? 3 : 2, 0, failed.tabs[0]);
    state.activeTabId = failed.activeTabId;
    state.focusedLeafId = failed.focusedLeafId;

    const restored = decodeWorkspace(encodeWorkspace(state))!;
    expect(restored.tabs.map(tab => tab.id)).toEqual(["first", "left", "right"]);
    expect(restored.activeTabId).toBe("right");
    expect(restored.focusedLeafId).toBe("b");
  });

  it.each([false, true])("복원 중 활성 탭이 격리되면 오른쪽 세션을 우선하고 없으면 왼쪽 세션을 연다 (마지막 탭 %s)", last => {
    const saved = JSON.parse(encodeWorkspace(workspace()));
    const { first, second } = saved.tabs[0].root;
    const broken = { kind: "terminal", id: "broken", title: "Broken", root: { kind: "leaf", id: "missing" } };
    saved.tabs = [
      { kind: "terminal", id: "left", title: "Left", root: first },
      { kind: "terminal", id: "right", title: "Right", root: second },
    ];
    saved.tabs.splice(last ? 2 : 1, 0, broken);
    if (!last) saved.tabs.push({ kind: "terminal", id: "extra", title: "Extra", root: null });
    saved.activeTabId = broken.id;
    saved.focusedLeafId = "missing";

    const restored = decodeWorkspace(JSON.stringify(saved))!;
    expect(restored.tabs.map(tab => tab.id)).toEqual(last ? ["left", "right"] : ["left", "right", "extra"]);
    expect(restored.activeTabId).toBe("right");
    expect(restored.focusedLeafId).toBe("b");
    expect(restored.panes.b.sessionId).toBe("session-b");
  });

  it("rejects corrupt, unsupported and duplicate session layouts", () => {
    expect(decodeWorkspace("{broken")).toBeNull();
    expect(decodeWorkspace('{"version":1}')).toBeNull(); // v1 페이로드는 v2 decoder가 거절
    const duplicate = workspace();
    duplicate.panes.b.sessionId = duplicate.panes.a.sessionId;
    // v2: 세션 중복 탭은 그 탭만 격리된다(전체 폐기 대신 — 05 §2).
    const quarantined = decodeWorkspace(encodeWorkspace(duplicate))!;
    expect(quarantined.tabs).toEqual([]);
    expect(quarantined.panes).toEqual({});
    expect(decodeWorkspace(" ".repeat(512_001))).toBeNull(); // 512,000 bytes 한도 유지
  });
  it("keeps restored focus inside the selected tab", () => {
    const before = workspace();
    const root = before.tabs[0].kind === "terminal" ? before.tabs[0].root : null;
    if (!root || root.kind !== "split") throw new Error("expected split");
    before.tabs = [
      { kind: "terminal", id: "first", title: "First", root: root.first },
      { kind: "terminal", id: "second", title: "Second", root: root.second },
    ];
    before.activeTabId = "second";
    before.focusedLeafId = "a";
    expect(decodeWorkspace(encodeWorkspace(before))?.focusedLeafId).toBe("b");
  });
});

describe("workspace v2 — mission tab persistence (05-ui §2)", () => {
  it("통합 관제와 AI 오피스 탭은 각각 한 개만 복원하고 이전 좌석 정보를 저장하지 않는다", () => {
    const state = workspace();
    state.tabs.push({ kind: "fleet", id: "fleet", title: "통합 관제", visit: 1 },
      { kind: "ai-office", id: "office", title: "AI 오피스", missionId: "private-room", visit: 3 });
    state.activeTabId = "office";
    const encoded = encodeWorkspace(state);
    expect(encoded).not.toContain("private-room");
    const data = JSON.parse(encoded);
    data.tabs.push({ kind: "fleet", id: "duplicate" }, { kind: "ai-office", id: "another" });
    const restored = decodeWorkspace(JSON.stringify(data))!;
    expect(restored.tabs.slice(state.tabs.length - 2)).toMatchObject([
      { kind: "fleet", id: "fleet", visit: 0 }, { kind: "ai-office", id: "office", visit: 0 },
    ]);
    expect(restored).toMatchObject({ activeTabId: "office", focusedLeafId: null });
  });

  it("mission/agent-view 탭은 참조만 저장하고 복원된다(제목은 폴백 공백)", () => {
    const before = workspace();
    before.tabs = [
      ...before.tabs,
      { kind: "mission", id: "mt", title: "스냅샷에 없는 제목", missionId: "m-1" },
      { kind: "agent-view", id: "at", title: "task 뷰", missionId: "m-1", taskId: "t-1" },
    ];
    const encoded = encodeWorkspace(before);
    expect(JSON.parse(encoded).version).toBe(3);
    const restored = decodeWorkspace(encoded)!;
    expect(restored.tabs.find(t => t.id === "mt")).toEqual({ kind: "mission", id: "mt", title: "", missionId: "m-1" });
    expect(restored.tabs.find(t => t.id === "at")).toEqual({ kind: "agent-view", id: "at", title: "", missionId: "m-1", taskId: "t-1" });
    // mission 탭이 활성 탭이면 leaf 초점은 없다.
    before.activeTabId = "mt";
    expect(decodeWorkspace(encodeWorkspace(before))?.focusedLeafId).toBeNull();
  });

  it("malformed v2 entry는 해당 탭만 격리하고 나머지 탭·pane을 복원한다", () => {
    const good = workspace();
    const parsed = JSON.parse(encodeWorkspace(good));
    // 잘못된 terminal 탭(비율 9) — 뒤의 좋은 탭은 살아야 한다.
    const badTerminal: { kind: string; id: string; title: string; root: SplitNode } = {
      kind: "terminal", id: "tab-bad", title: "bad",
      root: { kind: "split", id: "sb", axis: "row", ratio: 9, first: { kind: "leaf", id: "x", view_id: "vx", session_id: "sx" }, second: { kind: "leaf", id: "y", view_id: "vy", session_id: "sy" } },
    };
    // missionId 없는 mission 탭, missionId 중복 탭.
    const badMission = { kind: "mission", id: "m-bad" };
    const dupMissionA = { kind: "mission", id: "ma", missionId: "same" };
    const dupMissionB = { kind: "mission", id: "mb", missionId: "same" };
    parsed.tabs = [badTerminal, ...parsed.tabs, badMission, dupMissionA, dupMissionB];
    const restored = decodeWorkspace(JSON.stringify(parsed))!;
    expect(restored.tabs.map(t => ({ kind: t.kind, id: t.id }))).toEqual([
      { kind: "terminal", id: "tab" },
      { kind: "mission", id: "ma" },
    ]);
    // 격리된 탭의 pane은 orphan로 남지 않는다.
    expect(restored.panes).toHaveProperty("a");
    expect(restored.panes).toHaveProperty("b");
    expect(Object.keys(restored.panes)).toHaveLength(2);
    expect(restored.activeTabId).toBe("tab");
  });
});

describe("workspace v1 → v2 migration (U01)", () => {
  it("v1 페이로드(kind 없음)를 terminal로 마이그레이션해 id/title/root/panes/ratio/focus를 그대로 보존한다", () => {
    const before = workspace();
    const restored = decodeWorkspaceV1(v1JsonFor(before))!;
    expect(restored.tabs).toEqual(before.tabs.map(tab => ({ ...tab, kind: "terminal" })));
    // pane은 참조 필드가 그대로 이어진다(복원 규칙대로 phase/usage는 정규화).
    expect(restored.panes.a).toMatchObject({
      sessionId: before.panes.a.sessionId,
      workloadId: before.panes.a.workloadId,
      viewId: before.panes.a.viewId,
      title: before.panes.a.title,
      cwd: before.panes.a.cwd,
      phase: "replaying",
      usage: null,
    });
    expect(restored.panes.b).toMatchObject({ sessionId: "session-b" });
    expect(restored.activeTabId).toBe("tab");
    expect(restored.focusedLeafId).toBe("b");
    const root = restored.tabs[0].kind === "terminal" ? restored.tabs[0].root : null;
    if (!root || root.kind !== "split") throw new Error("expected split");
    expect(root.ratio).toBe(0.37);
    // 깨진 v1은 여전히 전체 거부(부분 복원 없음).
    expect(decodeWorkspaceV1('{"version":1,"tabs":[{"id":"x"}],"panes":{}}')).toBeNull();
    expect(decodeWorkspaceV1('{"version":2,"tabs":[],"panes":{}}')).toBeNull();
  });

  it("v1의 빈 그룹이 있어도 나머지 세션·분할·선택 상태와 그룹을 함께 복원한다", () => {
    const before = workspace();
    before.tabs.push({ kind: "terminal", id: "empty", title: "Empty group", root: null });
    before.activeTabId = "empty";
    before.focusedLeafId = null;
    const restored = decodeWorkspaceV1(v1JsonFor(before));
    expect(restored?.tabs.map(tab => [tab.id, tab.kind === "terminal" ? tab.root?.kind ?? null : null])).toEqual([
      ["tab", "split"],
      ["empty", null],
    ]);
    expect(restored?.activeTabId).toBe("empty");
    expect(restored?.focusedLeafId).toBeNull();
    expect(restored?.panes.a).toMatchObject({ sessionId: "session-a" });
    expect(restored?.panes.b).toMatchObject({ sessionId: "session-b" });
  });

  it("read 순서는 v3 → v2 → 유효한 v1 → 빈 상태이고, v3 저장 후에도 이전 키를 지우지 않는다", () => {
    const v1State = workspace();
    const v1 = v1JsonFor(v1State);
    const storage = stubLocalStorage({ [WORKSPACE_STORAGE_KEY]: v1 });
    // v2 없음 → v1 마이그레이션.
    let restored = readWorkspace()!;
    expect(restored.tabs[0]).toMatchObject({ kind: "terminal", id: "tab" });
    // 새 저장은 v3 키에만.
    saveWorkspace(restored);
    expect(storage.has(WORKSPACE_STORAGE_KEY_V3)).toBe(true);
    expect(JSON.parse(storage.get(WORKSPACE_STORAGE_KEY_V3)!).version).toBe(3);
    expect(storage.get(WORKSPACE_STORAGE_KEY)).toBe(v1); // 자동 삭제 금지(05 §2)
    // v3가 없으면 저장된 v2가 v1보다 우선한다.
    const v2State = workspace();
    v2State.tabs = [{ kind: "terminal", id: "v2-tab", title: "V2", root: v2State.tabs[0].kind === "terminal" ? v2State.tabs[0].root : null }];
    storage.delete(WORKSPACE_STORAGE_KEY_V3);
    storage.set(WORKSPACE_STORAGE_KEY_V2, JSON.stringify({ ...JSON.parse(encodeWorkspace(v2State)), version: 2 }));
    restored = readWorkspace()!;
    expect(restored.tabs[0].id).toBe("v2-tab");
    // 둘 다 없으면 빈 상태.
    storage.clear();
    expect(readWorkspace()).toBeNull();
  });
});

describe("scheduleWorkspaceSave — LocalStorage write throttle", () => {
  /** 모듈 상태(lastWriteAt·pending)가 테스트 사이에 새지 않게 매번 새로 불러온다. */
  async function freshModule() {
    vi.resetModules();
    return import("./workspaceStorage");
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("persists a reservation uncertainty change even when the layout is unchanged", async () => {
    vi.useFakeTimers();
    stubLocalStorage();
    const mod = await freshModule();
    const state = workspace();
    state.panes.a = { ...state.panes.a, reservedPlacement: true };
    mod.scheduleWorkspaceSave(state);
    const changed = { ...state, panes: { ...state.panes, a: {
      ...state.panes.a, reservedLaunchUncertain: true,
    } } };
    mod.scheduleWorkspaceSave(changed);
    mod.flushWorkspaceSave();
    expect(mod.readWorkspace()?.panes.a.reservedLaunchUncertain).toBe(true);
  });

  it("persists an architecture change when the layout and reservation mode are unchanged", async () => {
    vi.useFakeTimers();
    stubLocalStorage();
    const mod = await freshModule();
    const state = workspace();
    state.panes.a = { ...state.panes.a, reservedPlacement: true };
    mod.scheduleWorkspaceSave(state);
    const changed = { ...state, panes: { ...state.panes, a: {
      ...state.panes.a, reservedArchitecture: "aarch64" as const,
    } } };
    mod.scheduleWorkspaceSave(changed);
    mod.flushWorkspaceSave();
    expect(mod.readWorkspace()?.panes.a.reservedArchitecture).toBe("aarch64");
  });

  it.each([-3_600_000, 3_600_000, -100_000_000_000])(
    "keeps the save interval and latest layout when the system clock shifts by %i ms",
    async shift => {
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      stubLocalStorage();
      const setItem = vi.spyOn(globalThis.localStorage, "setItem");
      const mod = await freshModule();
      const base = workspace();
      mod.scheduleWorkspaceSave(withTitle(base, "initial"));
      const elapsed = 250;
      vi.advanceTimersByTime(elapsed);
      vi.setSystemTime(Date.now() + shift);
      mod.scheduleWorkspaceSave(withTitle(base, "intermediate"));
      mod.scheduleWorkspaceSave(withTitle(base, "latest"));

      vi.advanceTimersByTime(mod.WORKSPACE_SAVE_INTERVAL_MS - elapsed - 1);
      expect(setItem).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(setItem).toHaveBeenCalledTimes(2);
      expect(mod.readWorkspace()?.panes.a.title).toBe("latest");
    },
  );

  it("writes the first change at once, then coalesces rapid title churn into one trailing write", async () => {
    vi.useFakeTimers();
    const storage = stubLocalStorage();
    const setItem = vi.spyOn(globalThis.localStorage, "setItem");
    const mod = await freshModule();
    const base = workspace();

    mod.scheduleWorkspaceSave(withTitle(base, "step 0"));
    expect(setItem).toHaveBeenCalledTimes(1);

    for (const step of [1, 2, 3, 4, 5, 6, 7, 8]) {
      vi.advanceTimersByTime(50);
      mod.scheduleWorkspaceSave(withTitle(base, `step ${step}`));
    }
    expect(setItem).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(mod.WORKSPACE_SAVE_INTERVAL_MS);
    expect(setItem).toHaveBeenCalledTimes(2);
    const saved = mod.decodeWorkspace(storage.get(mod.WORKSPACE_STORAGE_KEY_V3) ?? null);
    expect(saved?.panes.a.title).toBe("step 8");
  });

  it("retries a failed pane swap on pagehide before restoring the workbench", async () => {
    vi.useFakeTimers();
    stubLocalStorage();
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    const mod = await freshModule();
    const { useWorkbenchStore } = await import("./workbenchStore");
    const { resolveLayoutDrop } = await import("../features/terminal/layoutDrag");
    useWorkbenchStore.setState(workspace());
    const state = useWorkbenchStore.getState();
    const { action } = resolveLayoutDrop(state.tabs, { kind: "pane", leafId: "a" },
      { kind: "pane", leafId: "b", zone: "center" });
    if (action?.kind !== "swap-panes") throw new Error("Expected a pane swap");
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new Error("storage unavailable"); });
    expect(state.swapPanes(action.leafId, action.targetLeafId)).toBe(true);
    vi.advanceTimersByTime(mod.WORKSPACE_SAVE_INTERVAL_MS);
    expect(mod.getWorkspaceSaveIssue()).toBe("unavailable");
    expect(mod.readWorkspace()?.tabs).toEqual(state.tabs);

    page.dispatchEvent(new Event("pagehide"));
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    const restored = (await import("./workbenchStore")).useWorkbenchStore.getState();
    expect(restored.tabs).toEqual(useWorkbenchStore.getState().tabs);
    expect(restored.focusedLeafId).toBe("a");
  });

  it("pagehide saves the pending conversation for a fresh workbench store", async () => {
    vi.useFakeTimers();
    stubLocalStorage();
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    vi.resetModules();
    const { useWorkbenchStore } = await import("./workbenchStore");
    useWorkbenchStore.setState(workspace());
    const resume = {
      recordId: null, agent: "codex", agentSessionId: "last-thread", cwd: "/project", program: null, title: null,
    } as const;
    useWorkbenchStore.getState().paneResume("b", resume);
    expect(readWorkspace()?.panes.b.resume).toBeNull();
    page.dispatchEvent(new Event("pagehide"));

    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    const restored = (await import("./workbenchStore")).useWorkbenchStore.getState();
    expect(restored.activeTabId).toBe("tab");
    expect(restored.focusedLeafId).toBe("b");
    expect(restored.panes.b).toMatchObject({
      sessionId: "session-b", workloadId: "workload-b", phase: "replaying", resume,
    });
  });

  it("flushWorkspaceSave writes the pending change immediately and leaves nothing for the timer", async () => {
    vi.useFakeTimers();
    stubLocalStorage();
    const setItem = vi.spyOn(globalThis.localStorage, "setItem");
    const mod = await freshModule();
    const base = workspace();

    mod.scheduleWorkspaceSave(withTitle(base, "one"));
    mod.scheduleWorkspaceSave(withTitle(base, "two"));
    expect(setItem).toHaveBeenCalledTimes(1);

    mod.flushWorkspaceSave();
    expect(setItem).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(mod.WORKSPACE_SAVE_INTERVAL_MS * 3);
    expect(setItem).toHaveBeenCalledTimes(2);
  });

  it("does not write again for the same state reference", async () => {
    vi.useFakeTimers();
    stubLocalStorage();
    const setItem = vi.spyOn(globalThis.localStorage, "setItem");
    const mod = await freshModule();
    const state = workspace();

    mod.scheduleWorkspaceSave(state);
    mod.scheduleWorkspaceSave(state);
    vi.advanceTimersByTime(mod.WORKSPACE_SAVE_INTERVAL_MS * 3);
    expect(setItem).toHaveBeenCalledTimes(1);
  });

  it("skips layout serialization for telemetry updates and saves a subsequent cwd change", async () => {
    vi.useFakeTimers();
    stubLocalStorage();
    const mod = await freshModule();
    const state = workspace();
    mod.scheduleWorkspaceSave(state);
    const encode = vi.spyOn(JSON, "stringify");
    try {
      const sampled = { ...state, panes: { ...state.panes, a: {
        ...state.panes.a, usage: { cpuCores: 2, residentBytes: 2048 }, protected: true,
      } } };
      mod.scheduleWorkspaceSave(sampled);
      vi.advanceTimersByTime(mod.WORKSPACE_SAVE_INTERVAL_MS);
      expect(encode).not.toHaveBeenCalled();
      mod.scheduleWorkspaceSave({ ...sampled, panes: { ...sampled.panes, a: { ...sampled.panes.a, cwd: "/new" } } });
      mod.flushWorkspaceSave();
      expect(encode).toHaveBeenCalledTimes(1);
      expect(mod.readWorkspace()?.panes.a.cwd).toBe("/new");
    } finally {
      encode.mockRestore();
    }
  });

  it("keeps the last restorable save when the new layout exceeds the read limit", async () => {
    const storage = stubLocalStorage();
    const mod = await freshModule();
    const original = workspace();
    mod.saveWorkspace(original);
    const previous = storage.get(mod.WORKSPACE_STORAGE_KEY_V3);
    const oversized = { ...original, panes: { ...original.panes, a: { ...original.panes.a, cwd: "x".repeat(512_001) } } };
    mod.saveWorkspace(oversized);
    expect(storage.get(mod.WORKSPACE_STORAGE_KEY_V3)).toBe(previous);
    expect(mod.decodeWorkspace(previous ?? null)?.panes.a.cwd).toBe("/project");
  });

  it("reports a save failure once and clears it only after storage accepts a retry", async () => {
    stubLocalStorage();
    const mod = await freshModule();
    const state = workspace();
    const changes: Array<ReturnType<typeof mod.getWorkspaceSaveIssue>> = [];
    const unsubscribe = mod.subscribeWorkspaceSaveIssue(() => changes.push(mod.getWorkspaceSaveIssue()));
    mod.saveWorkspace(state);

    const oversized = { ...state, panes: { ...state.panes, a: { ...state.panes.a, cwd: "x".repeat(512_001) } } };
    mod.saveWorkspace(oversized);
    mod.saveWorkspace(oversized);
    expect(changes).toEqual(["too-large"]);

    const setItem = vi.spyOn(globalThis.localStorage, "setItem").mockImplementation(() => { throw new Error("full"); });
    mod.saveWorkspace(state); // Same as the last successful save, but storage must be retried.
    expect(changes).toEqual(["too-large", "unavailable"]);
    setItem.mockRestore();
    mod.saveWorkspace(state);
    expect(changes).toEqual(["too-large", "unavailable", null]);
    unsubscribe();
  });

  it("retries the current workspace instead of a stale queued update", async () => {
    vi.useFakeTimers();
    const storage = stubLocalStorage();
    const mod = await freshModule();
    const state = workspace();
    mod.scheduleWorkspaceSave(state);
    const setItem = vi.spyOn(globalThis.localStorage, "setItem").mockImplementation(() => { throw new Error("full"); });
    mod.scheduleWorkspaceSave(withTitle(state, "failed"));
    vi.advanceTimersByTime(mod.WORKSPACE_SAVE_INTERVAL_MS);
    expect(mod.getWorkspaceSaveIssue()).toBe("unavailable");

    mod.scheduleWorkspaceSave(withTitle(state, "stale"));
    setItem.mockRestore();
    mod.retryWorkspaceSave(withTitle(state, "current"));
    vi.advanceTimersByTime(mod.WORKSPACE_SAVE_INTERVAL_MS);
    expect(mod.decodeWorkspace(storage.get(mod.WORKSPACE_STORAGE_KEY_V3) ?? null)?.panes.a.title).toBe("current");
    expect(mod.getWorkspaceSaveIssue()).toBeNull();
  });
});

describe("spinner glyph never reaches storage", () => {
  const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

  it("persistedTitle drops only a leading braille spinner", async () => {
    const { persistedTitle } = await import("../features/terminal/osc");
    expect(persistedTitle("⠧ 오픈월드 검토 | seoul-3d")).toBe("오픈월드 검토 | seoul-3d");
    expect(persistedTitle("⠇⠏  two glyphs")).toBe("two glyphs");
    expect(persistedTitle("plain ⠋ inside")).toBe("plain ⠋ inside");
    expect(persistedTitle("⠋")).toBe("⠋");
    expect(persistedTitle(null)).toBeNull();
  });

  it("encodeWorkspace is identical across spinner frames, so saves are deduplicated", () => {
    const base = workspace();
    const encoded = new Set(spinnerFrames.map((frame) =>
      encodeWorkspace({ ...base, panes: { ...base.panes, a: { ...base.panes.a, title: `${frame} working` } } })));
    expect(encoded.size).toBe(1);
    expect(JSON.parse([...encoded][0]).panes.a.title).toBe("working");
  });

  it("encodeWorkloadMemory is identical across spinner frames", async () => {
    const { encodeWorkloadMemory } = await import("./workloadMemory");
    const encoded = new Set(spinnerFrames.map((frame) =>
      encodeWorkloadMemory({ w1: { title: `${frame} working`, agent: null } })));
    expect(encoded.size).toBe(1);
  });

  // 2026-12-07 실측: Claude Code가 스피너를 점자에서 반원(◐◑)으로 바꾼 뒤 점자만 떼는 규칙이
  // 빗나가, 작업 중인 세션마다 두 키가 매초 다시 쓰졌고 실제 앱의 WAL이 시간당 125 MiB 자랐다.
  const halfCircle = ["\u25d0", "\u25d1"];
  const otherGlyphs = ["\u2736", "\u2737"]; // 목록에 없는 기호 — 다음에 스피너가 또 바뀌어도

  it("encodeWorkspace and encodeWorkloadMemory are identical across half-circle spinner frames", async () => {
    const { encodeWorkloadMemory } = await import("./workloadMemory");
    const base = workspace();
    expect(new Set(halfCircle.map((frame) => encodeWorkspace(withTitle(base, `${frame} working`)))).size).toBe(1);
    expect(new Set(halfCircle.map((frame) => encodeWorkloadMemory({ w1: { title: `${frame} working`, agent: null } }))).size).toBe(1);
  });

  it("a spinner whose glyph is not in the list causes no write either — it rides along with the next real change", async () => {
    vi.useFakeTimers();
    const storage = stubLocalStorage();
    const setItem = vi.spyOn(globalThis.localStorage, "setItem");
    vi.resetModules();
    const mod = await import("./workspaceStorage");
    const base = workspace();

    mod.scheduleWorkspaceSave(withTitle(base, `${otherGlyphs[0]} Build`));
    expect(setItem).toHaveBeenCalledTimes(1);
    for (const title of [`${otherGlyphs[1]} Build`, `${otherGlyphs[0]} Build`, `${otherGlyphs[1]} Build`]) {
      vi.advanceTimersByTime(mod.WORKSPACE_SAVE_INTERVAL_MS + 1);
      mod.scheduleWorkspaceSave(withTitle(base, title));
    }
    vi.advanceTimersByTime(mod.WORKSPACE_SAVE_INTERVAL_MS + 1);
    expect(setItem).toHaveBeenCalledTimes(1);

    // A real change is still saved within the second, carrying the latest frame.
    const latest = withTitle(base, `${otherGlyphs[1]} Build`);
    mod.scheduleWorkspaceSave({ ...latest, panes: { ...latest.panes, a: { ...latest.panes.a, cwd: "/new" } } });
    vi.advanceTimersByTime(mod.WORKSPACE_SAVE_INTERVAL_MS + 1);
    expect(setItem).toHaveBeenCalledTimes(2);
    expect(mod.decodeWorkspace(storage.get(mod.WORKSPACE_STORAGE_KEY_V3) ?? null)?.panes.a).toMatchObject({ cwd: "/new", title: `${otherGlyphs[1]} Build` });
  });
});

describe("spinner frames through the real store", () => {
  const halfCircle = ["◐", "◑"];

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * 실제 경로 그대로: paneTerminalTitle → store 구독 → 두 저장기. 에이전트가 작업하는 동안
   * 초당 한 번 온 프레임이 저장소에 닿으면, 실제 기기에서 본 것처럼 WAL이 계속 자란다.
   */
  it("1초에 한 번 온 반원 프레임동안 두 키 모두 한 번도 쓰지 않는다", async () => {
    vi.useFakeTimers();
    stubLocalStorage();
    const setItem = vi.spyOn(globalThis.localStorage, "setItem");
    vi.resetModules();
    const mod = await import("./workspaceStorage");
    const memory = await import("./workloadMemory");
    const { useWorkbenchStore } = await import("./workbenchStore");
    const { makeLeaf } = await import("../features/terminal/splitTree");
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "work", root: makeLeaf("a", "view-a", "session-a") }],
      panes: { a: { leafId: "a", viewId: "view-a", sessionId: "session-a", workloadId: "workload-a", title: `${halfCircle[0]} Working on the importer`, cwd: "/project", phase: "live", error: null, usage: null, flowBlocked: false } as PaneMeta },
      activeTabId: "tab",
      focusedLeafId: "a",
    });
    // 첫 제목("zsh" → 작업 제목)은 실제 변경이라 저장되는 것이 맞다 — 그 저장이 끝난 뒤부터 센다.
    useWorkbenchStore.getState().paneTerminalTitle("a", `${halfCircle[0]} Working on the importer`);
    vi.advanceTimersByTime(mod.WORKSPACE_SAVE_INTERVAL_MS + 1);
    const afterLayout = setItem.mock.calls.length;
    expect(mod.decodeWorkspace(localStorage.getItem(mod.WORKSPACE_STORAGE_KEY_V3))?.panes.a.title)
      .toBe("Working on the importer");
    // 저장된 제목에는 스피너 글리프가 없다(프레임이 달라도 같은 값).
    expect(memory.readWorkloadMemory()["workload-a"].title).toBe("Working on the importer");

    for (let second = 0; second < 60; second += 1) {
      vi.advanceTimersByTime(1000);
      useWorkbenchStore.getState().paneTerminalTitle("a", `${halfCircle[second % 2]} Working on the importer`);
    }
    vi.advanceTimersByTime(5000);
    expect(setItem.mock.calls.length).toBe(afterLayout);
    // 저장된 제목에는 스피너 글리프가 없다(프레임이 달라도 같은 값).
    expect(memory.readWorkloadMemory()["workload-a"].title).toBe("Working on the importer");

    // 제목 글자가 실제로 바뀌면 여전히 1초 안에 저장된다 (동작 그대로).
    vi.advanceTimersByTime(1000);
    useWorkbenchStore.getState().paneTerminalTitle("a", "Fixed the importer");
    vi.advanceTimersByTime(mod.WORKSPACE_SAVE_INTERVAL_MS + 1);
    expect(setItem.mock.calls.length).toBeGreaterThan(afterLayout);
    expect(mod.decodeWorkspace(localStorage.getItem(mod.WORKSPACE_STORAGE_KEY_V3))?.panes.a.title).toBe("Fixed the importer");
    expect(memory.readWorkloadMemory()["workload-a"].title).toBe("Fixed the importer");
  });
});
