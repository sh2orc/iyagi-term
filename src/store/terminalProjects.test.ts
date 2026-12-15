import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DaemonClient } from "../features/daemon/client";
import { mockProject } from "../features/daemon/mockProject";
import type { TerminalProjectRequest } from "../generated/TerminalProjectRequest";
import { TerminalProjects } from "./terminalProjects";
import * as storage from "./workspaceStorage";
import { decodeWorkspace, encodeWorkspace, PROJECT_POINTER, projectKey, type SavedWorkspace } from "./workspaceStorage";

function layout(count = 1): SavedWorkspace {
  return {
    tabs: Array.from({ length: count }, (_, i) => ({ id: "tab-" + i, kind: "terminal", title: "탭 " + i, root: {
      kind: "leaf", id: "leaf-" + i, session_id: "session-" + i, view_id: "view-" + i,
    } })),
    activeTabId: "tab-0", focusedLeafId: "leaf-0",
    panes: Object.fromEntries(Array.from({ length: count }, (_, i) => ["leaf-" + i, {
      leafId: "leaf-" + i, viewId: "view-" + i, sessionId: "session-" + i, workloadId: "work-" + i,
      title: "zsh", cwd: "/work/개발", environment: { LANG: "ko_KR.UTF-8" }, scrollOffset: 25,
      phase: "live", usage: null, flowBlocked: false, error: null,
    }])),
  };
}
const client = () => ({ terminalProject: vi.fn(async (req: TerminalProjectRequest) => mockProject(req)) });
const connect = (api: ReturnType<typeof client>) => new TerminalProjects(api as unknown as DaemonClient);

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, raw: string) => { store.set(key, raw); },
    removeItem: (key: string) => { store.delete(key); },
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

it("이름 저장이 자동 저장을 기다리는 동안 바뀐 최신 배치를 이전 배치로 덮지 않는다", async () => {
  const api = client();
  const service = connect(api);
  const initial = layout();
  const latest = layout(2);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  api.terminalProject.mockImplementationOnce(async request => {
    await gate;
    return mockProject(request);
  });
  try {
    service.watch(initial);
    const rename = service.save(initial, "분석");
    storage.saveWorkspace(latest);
    release();
    await rename;
    const [row] = await service.list();
    expect(row.name).toBe("분석");
    expect((await service.read(row)).tabs).toEqual(latest.tabs);
    expect(localStorage.getItem(projectKey(row.id))).toBe(encodeWorkspace(latest));
  } finally {
    release();
    service.dispose();
  }
});

it("자동 저장 실패 후 현재 배치와 이름을 다시 저장하면 오류가 해제된다", async () => {
  const api = client();
  const service = connect(api);
  const draft = layout(3);
  api.terminalProject.mockRejectedValueOnce(new Error("offline"));
  try {
    service.watch(draft);
    await vi.waitFor(() => expect(service.failed()).toBe(true));
    await service.save(draft, "재시도");
    expect(service.failed()).toBe(false);
    const [row] = await service.list();
    expect(row.name).toBe("재시도");
    expect((await service.read(row)).tabs).toEqual(draft.tabs);
  } finally {
    service.dispose();
  }
});

it.each(["first", "latest"])("연속 복원에서 마지막으로 선택한 프로젝트만 연다 (%s 응답 먼저)", async firstResponse => {
  const service = connect(client());
  const state = layout();
  await service.save(state);
  const [row] = await service.list();
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  const switched = vi.spyOn(storage, "switchWorkspace").mockImplementation(() => {});
  const pending = new Map<string, (workspace: SavedWorkspace) => void>();
  vi.spyOn(service, "read").mockImplementation(project =>
    new Promise(resolve => pending.set(project.id, resolve)));
  try {
    // 복원 도중 창을 닫았다 다시 열면 같은 서비스에 두 요청이 들어올 수 있다.
    const first = service.open(state, { ...row, id: "first" });
    await vi.waitFor(() => expect(pending.has("first")).toBe(true));
    const latest = service.open(state, { ...row, id: "latest" });
    await vi.waitFor(() => expect(pending.has("latest")).toBe(true));
    const order = firstResponse === "first" ? ["first", "latest"] : ["latest", "first"];
    for (const id of order) {
      pending.get(id)!(id === "first" ? layout(2) : layout(3));
      await (id === "first" ? first : latest);
    }
    expect(switched.mock.calls.map(([, id]) => id)).toEqual(["latest"]);
    expect(switched.mock.calls[0][0]).toBe(encodeWorkspace(layout(3)));
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    switched.mockRestore();
  }
});

it.each(["switch", "revision"])("복원 중 다른 창에서 갱신한 활성 프로젝트를 덮어쓰지 않는다 (%s)", async change => {
  const service = connect(client());
  const state = layout();
  await service.save(state);
  const [row] = await service.list();
  const selected = { ...row, id: crypto.randomUUID() };
  const newer = change === "switch"
    ? { id: crypto.randomUUID(), revision: row.revision }
    : { id: row.id, revision: "newer" };
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  const switched = vi.spyOn(storage, "switchWorkspace").mockImplementation(() => {});
  vi.spyOn(service, "read").mockImplementationOnce(async () => {
    localStorage.setItem(PROJECT_POINTER, JSON.stringify(newer));
    return layout(2);
  });
  try {
    await expect(service.open(state, selected)).rejects.toThrow("switched");
    expect(storage.currentProject()).toEqual(newer);
    expect(switched).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  } finally {
    switched.mockRestore();
  }
});

it.each([false, true])("프로젝트 쓰기 응답이 늦어도 다른 창의 새 선택을 유지한다 (복구 사본: %s)", async copy => {
  const api = client();
  const service = connect(api);
  const state = layout();
  await service.save(state);
  const newer = { id: crypto.randomUUID(), revision: "newer" };
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  const switched = vi.spyOn(storage, "switchWorkspace").mockImplementation(() => {});
  api.terminalProject.mockImplementationOnce(async request => {
    const result = mockProject(request);
    expect(result.kind).toBe("saved");
    // 데몬이 저장을 마쳤지만 응답을 받기 전에 다른 창에서 프로젝트를 전환한다.
    localStorage.setItem(PROJECT_POINTER, JSON.stringify(newer));
    return result;
  });
  try {
    await expect(service.open(state, "분석", copy)).rejects.toThrow("switched");
    expect(storage.currentProject()).toEqual(newer);
    expect(switched).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(await service.list()).toContainEqual(expect.objectContaining({ name: "분석", tabs: copy ? 1 : 0 }));
  } finally {
    switched.mockRestore();
  }
});

it("초기 화면 복원은 손상된 로컬 배치를 덮어쓰지 않고 데몬의 세션 ID와 선택을 복구한다", async () => {
  const api = client();
  const state = { ...layout(2), activeTabId: "tab-1", focusedLeafId: "leaf-1" };
  await connect(api).save(state);
  localStorage.setItem(projectKey("default"), "{broken");
  const { useWorkbenchStore } = await import("./workbenchStore");
  useWorkbenchStore.getState().setPage("terminal");
  storage.flushWorkspaceSave();
  const recovered = await connect(api).prepare(useWorkbenchStore.getState());
  expect(recovered).toMatchObject({
    activeTabId: "tab-1", focusedLeafId: "leaf-1",
    panes: { "leaf-0": { sessionId: "session-0" }, "leaf-1": { sessionId: "session-1" } },
  });
  expect(localStorage.getItem(projectKey("default"))).toBe(encodeWorkspace(state));
});

it("sends bounded UTF-8 chunks and recovers a quarantined tab from a complete checkpoint", async () => {
  const state = layout(500);
  const api = client();
  const service = connect(api);
  await service.save(state);
  const writes = api.terminalProject.mock.calls.map(call => call[0]);
  expect(writes.length).toBeGreaterThan(3);
  expect(writes.every(request => JSON.stringify(request).length < 64000)).toBe(true);
  const bad = JSON.parse(encodeWorkspace(state));
  bad.tabs[1].root.id = bad.tabs[0].root.id;
  const raw = JSON.stringify(bad);
  localStorage.setItem(projectKey("default"), raw);
  expect(decodeWorkspace(raw)?.tabs.length).toBe(499);
  const restored = await connect(api).prepare(decodeWorkspace(raw)!);
  expect(restored?.tabs).toEqual(state.tabs);
  expect(restored?.panes["leaf-499"]).toMatchObject({ cwd: "/work/개발", scrollOffset: 25, environment: { LANG: "ko_KR.UTF-8" } });
  expect(restored?.focusedLeafId).toBe("leaf-0");
  expect(restored?.activeTabId).toBe("tab-0");
});

it("rejects interrupted uploads, stale revisions, deletes of the active layout and oversized saves", async () => {
  const api = client();
  const service = connect(api);
  const state = layout();
  await service.save(state);
  const [row] = await service.list();
  await expect(service.remove(row)).rejects.toThrow();
  const conflict = connect(api);
  await expect(conflict.save(state)).rejects.toThrow();
  api.terminalProject.mockImplementationOnce(async req => mockProject(req)).mockRejectedValueOnce(Error("cut"));
  await expect(service.save(layout(300))).rejects.toThrow();
  state.tabs[0].title = "가".repeat(180_000);
  await expect(service.save(state)).rejects.toThrow();
  expect(await service.list()).toEqual([row]);
  expect((await service.read(row)).tabs[0].title).toBe("탭 0");
  expect(JSON.parse(localStorage.getItem(PROJECT_POINTER)!).revision).toBe(row.revision);
});

it.each([false, true])("저장 응답 전에 삭제한 프로젝트를 다시 활성화하지 않는다 (복구 사본: %s)", async copy => {
  const api = client();
  const service = connect(api);
  const state = layout();
  await service.save(state);
  const active = storage.currentProject();
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  const switched = vi.spyOn(storage, "switchWorkspace").mockImplementation(() => {});
  api.terminalProject.mockImplementationOnce(async request => {
    const saved = mockProject(request);
    // 저장이 반영된 뒤 응답이 도착하기 전에 목록을 다시 열어 삭제한다.
    const row = (await service.list()).find(p => p.name === "분석")!;
    await service.remove(row);
    expect(localStorage.getItem(projectKey(row.id))).toBeNull();
    return saved;
  });
  try {
    await expect(service.open(state, "분석", copy)).rejects.toThrow("switched");
    expect(switched).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(storage.currentProject()).toEqual(active);
    expect((await service.list()).map(p => p.id)).toEqual([active.id]);
  } finally {
    switched.mockRestore();
  }
});

it("다른 창에서 활성 프로젝트를 저장하는 중에는 새 리비전을 삭제하지 않는다", async () => {
  const api = client();
  const other = connect(api);
  const state = layout();
  vi.stubGlobal("location", { reload: vi.fn() });
  await connect(api).open(state, "분석", true);
  const active = connect(api);
  await active.prepare(state);
  api.terminalProject.mockImplementationOnce(async request => {
    const result = mockProject(request);
    const [row] = await other.list();
    await expect(other.remove(row)).rejects.toThrow("active");
    return result;
  });
  await active.save(layout(2));
  const [row] = await other.list();
  expect(row.tabs).toBe(2);
  expect(storage.currentProject()).toMatchObject({ id: row.id, revision: row.revision });
});

it("deletes the remote project when local cache cleanup fails", async () => {
  const api = client();
  vi.stubGlobal("location", { reload: vi.fn() });
  await connect(api).open(layout(), "named", true);
  const [row] = await connect(api).list();
  localStorage.removeItem(PROJECT_POINTER); // 기본 프로젝트로 돌아온 뒤 비활성 프로젝트를 삭제한다.
  const service = connect(api);
  const removeItem = vi.spyOn(localStorage, "removeItem").mockImplementation(() => { throw new Error("storage denied"); });
  try {
    await expect(service.remove(row)).resolves.toBeUndefined();
    expect(removeItem).toHaveBeenCalledWith(projectKey(row.id));
    expect(await service.list()).toEqual([]);
  } finally {
    removeItem.mockRestore();
  }
});

it("does not automatically overwrite a diverging window and never claims another project's sessions", async () => {
  const api = client();
  const service = connect(api);
  const current = layout();
  await service.save(current);
  const other = layout(2);
  localStorage.setItem(projectKey("default"), encodeWorkspace(other));
  localStorage.setItem(PROJECT_POINTER, JSON.stringify({ id: "default", revision: "stale" }));
  const stale = connect(api);
  expect(await stale.prepare(other)).toBeUndefined();
  expect(stale.failed()).toBe(true);
  await expect(stale.save(other)).rejects.toThrow();
  expect((await stale.list())[0].tabs).toBe(1);
  const outsider = connect(api);
  outsider.id = crypto.randomUUID();
  const remote = JSON.stringify(["remote", "session-0"]);
  const local = JSON.stringify(["local", "session-0"]);
  expect(await outsider.unclaimed([local, remote])).toEqual(new Set([remote]));
  api.terminalProject.mockRejectedValueOnce(Error("disconnected"));
  expect(await outsider.unclaimed([local])).toEqual(new Set());
});

it("removes credentials, transient payloads and executable paths on both sides of storage", () => {
  const state = layout();
  const pane = state.panes["leaf-0"];
  pane.environment = { TERM: "xterm-256color", LANG: "ko_KR.UTF-8", LC_ALL: "private", PATH: "/private", TOKEN: "private" };
  pane.title = "Bearer private";
  pane.cwd = "https://user:private@example.org";
  pane.resume = { agent: "codex", agentSessionId: "thread", recordId: null, program: "/private", title: "password=private", cwd: "/work" };
  state.tabs[0].title = "api_key=private";
  const text = encodeWorkspace(state);
  expect(text).not.toContain("private");
  const raw = JSON.parse(text);
  raw.panes["leaf-0"].environment.AUTHORIZATION = "private";
  raw.panes["leaf-0"].scrollOffset = -1;
  raw.panes["leaf-0"].title = "ghp_0123456789";
  const decoded = decodeWorkspace(JSON.stringify(raw))!.panes["leaf-0"];
  expect(decoded.title).toBe("[redacted]");
  expect(decoded.cwd).toBeNull();
  expect(decoded.environment).toEqual({ TERM: "xterm-256color", LANG: "ko_KR.UTF-8" });
  expect(decoded.scrollOffset).toBeUndefined();
  expect(decoded.resume?.program).toBeNull();
});
