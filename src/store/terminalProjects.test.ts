import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DaemonClient } from "../features/daemon/client";
import { mockProject } from "../features/daemon/mockProject";
import { bytesToBase64 } from "../features/daemon/base64";
import type { TerminalProjectRequest } from "../generated/TerminalProjectRequest";
import { IDBFactory } from "fake-indexeddb";
import { readFile, readFileDraft, saveFile, writeFileDraft } from "./projectFiles";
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

it("관제 탭은 로컬에 남기고 데몬에는 복원 가능한 탭과 유효한 선택만 보낸다", async () => {
  const projects = connect(client());
  const state = layout();
  state.tabs.push({ kind: "fleet", id: "fleet", title: "통합 관제", visit: 1 },
    { kind: "ai-office", id: "office", title: "AI 오피스", visit: 1 },
    { kind: "mission", id: "detail", title: "작업", missionId: "m" });
  state.activeTabId = "office";
  state.focusedLeafId = null;
  await projects.save(state);
  const [saved] = await projects.list();
  expect(saved.tabs).toBe(2);
  const remote = await projects.read(saved);
  expect(remote.tabs.map(tab => tab.id)).toEqual(["tab-0", "detail"]);
  expect(remote.activeTabId).toBe("detail");
  expect(remote.focusedLeafId).toBeNull();
  expect(decodeWorkspace(encodeWorkspace(state))?.activeTabId).toBe("office");
  expect(projects.failed()).toBe(false);
});

it("브라우저 프로젝트 목록도 데몬처럼 수정 시각 내림차순, 같은 시각에는 ID 오름차순으로 표시한다", async () => {
  const data = bytesToBase64(new TextEncoder().encode(encodeWorkspace(layout())));
  const write = (id: string) => mockProject({
    action: "write", id, name: "개발", revision: null, upload: crypto.randomUUID(),
    offset: 0, complete: true, data_b64: data,
  });
  const older = "00000000-0000-4000-8000-000000000001";
  const newer = "10000000-0000-4000-8000-000000000002";
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    write(older);
    now.mockReturnValue(2000);
    write(newer);
    write("default");
    expect((await connect(client()).list()).map(row => row.id)).toEqual([newer, "default", older]);
  } finally {
    now.mockRestore();
  }
});

it("시작 중인 창이 빠진 복구 사본을 쓰거나 전환하지 않고 시작 후 두 창을 모두 복구한다", async () => {
  const api = client();
  const service = connect(api);
  const state = layout(2);
  const pane = state.panes["leaf-1"];
  state.panes["leaf-1"] = { ...pane, phase: "starting", sessionId: null, workloadId: null };
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  const switched = vi.spyOn(storage, "switchWorkspace").mockImplementation(() => {});
  try {
    await expect(service.open(state, "복구", true)).rejects.toThrow("busy");
    expect(api.terminalProject).not.toHaveBeenCalled();
    expect(switched).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    state.panes["leaf-1"] = pane;
    await service.open(state, "복구", true);
    expect(switched).toHaveBeenCalledOnce();
    expect(decodeWorkspace(switched.mock.calls[0][0])?.tabs).toEqual(state.tabs);
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    switched.mockRestore();
    service.dispose();
  }
});

it("초기 조회 실패 후 저장 재시도 중 배치 편집을 떠나면 마지막 그룹 이름을 저장한다", async () => {
  const api = client();
  const service = connect(api);
  const initial = layout();
  api.terminalProject.mockRejectedValueOnce(Error("offline"));
  await service.prepare(initial);
  expect(service.failed()).toBe(true);
  service.watch(initial);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  api.terminalProject.mockImplementationOnce(async request => {
    await gate;
    return mockProject(request);
  });
  try {
    const retry = service.save(initial, "개발");
    for (const title of ["서버", "서버 작업"]) {
      const edited = layout();
      const tab = edited.tabs[0];
      if (tab.kind !== "terminal") throw new Error("expected terminal tab");
      edited.tabs[0] = { ...tab, title, titleEdited: true };
      storage.scheduleWorkspaceSave(edited);
    }
    storage.flushWorkspaceSave();
    expect(api.terminalProject.mock.calls.map(([req]) => req.action)).toEqual(["list", "list"]);
    release();
    await retry;
    const [row] = await service.list();
    expect(row.name).toBe("개발");
    const saved = await service.read(row);
    expect(saved.tabs[0]).toMatchObject({ title: "서버 작업", titleEdited: true });
    expect(localStorage.getItem(projectKey(row.id))).toBe(encodeWorkspace(saved));
    expect(service.failed()).toBe(false);
  } finally {
    release();
    service.dispose();
  }
});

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

it("활성 프로젝트 읽기 권한이 없으면 저장하지 않고 재시도 시 다른 창의 전환을 확인한다", async () => {
  const api = client();
  const service = connect(api);
  const state = layout();
  const other = { id: crypto.randomUUID(), revision: "1" };
  localStorage.setItem(PROJECT_POINTER, JSON.stringify(other));
  vi.spyOn(localStorage, "getItem").mockImplementationOnce(() => {
    throw new DOMException("Storage access denied", "SecurityError");
  });
  try {
    await expect(service.save(state)).rejects.toThrow();
    expect(service.failed()).toBe(true);
    expect(api.terminalProject).not.toHaveBeenCalled();
    await expect(service.save(state)).rejects.toThrow("switched");
    expect(api.terminalProject).not.toHaveBeenCalled();
    expect(storage.readProjectPointer()).toEqual(other);

    localStorage.removeItem(PROJECT_POINTER);
    await service.save(state);
    expect(service.failed()).toBe(false);
    expect(api.terminalProject).toHaveBeenCalledOnce();
    expect(storage.readProjectPointer().id).toBe("default");
  } finally {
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

it.each(["NFC", "NFD"])("생성 중 대화상자를 다시 열어 같은 프로젝트를 제출해도 한 번만 쓰고 전환한다 (%s)", async form => {
  const api = client();
  const service = connect(api);
  const state = layout();
  await service.save(state);
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const writes = vi.fn();
  api.terminalProject.mockImplementation(async request => {
    if (request.action === "write") {
      writes(request.id);
      await gate;
    }
    return mockProject(request);
  });
  const first = service.open(state, "분석");
  await vi.waitFor(() => expect(writes).toHaveBeenCalledOnce());
  const second = service.open(state, "분석".normalize(form));
  await new Promise(resolve => setTimeout(resolve, 0));
  release();
  const results = await Promise.allSettled([first, second]);
  expect(writes).toHaveBeenCalledOnce();
  expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled"]);
  expect(reload).toHaveBeenCalledOnce();
});

it.each(["NFC", "NFD"])("생성 응답이 유실되면 재시도에서 이미 저장된 프로젝트를 다시 쓰지 않고 연다 (%s)", async form => {
  const api = client();
  const service = connect(api);
  const state = layout();
  await service.save(state);
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  api.terminalProject.mockClear().mockImplementationOnce(async request => {
    mockProject(request);
    throw Error("disconnected");
  });
  const original = "분석".normalize(form);
  await expect(service.open(state, original)).rejects.toThrow("disconnected");
  expect(reload).not.toHaveBeenCalled();
  await service.open(state, "분석");
  expect(api.terminalProject.mock.calls.filter(([request]) => request.action === "write")).toHaveLength(1);
  expect((await service.list()).filter(row => row.id !== "default").map(row => row.name)).toEqual([original]);
  expect(reload).toHaveBeenCalledOnce();
});

it.each(["없음", "선택", "배치"])("전환 전 선택 기록 실패를 재시도할 때 기존 배치와 다른 창의 변경을 보존한다 (다른 창 변경: %s)", async change => {
  const api = client();
  const service = connect(api);
  await service.save(layout());
  const pointer = storage.readProjectPointer();
  const current = { ...layout(2), activeTabId: "tab-1", focusedLeafId: "leaf-1" };
  const key = projectKey(pointer.id);
  localStorage.setItem(key, encodeWorkspace(current));
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  const write = localStorage.setItem.bind(localStorage);
  const failure = vi.spyOn(localStorage, "setItem").mockImplementation((k, value) => {
    if (k === PROJECT_POINTER) throw Error("quota");
    write(k, value);
  });
  try {
    await expect(service.open(current, "분석")).rejects.toThrow("quota");
    expect(service.failed()).toBe(true);
    expect(storage.readProjectPointer()).toEqual(pointer);
    expect(localStorage.getItem(key)).toBe(encodeWorkspace(current));
    expect(reload).not.toHaveBeenCalled();
  } finally {
    failure.mockRestore();
  }
  api.terminalProject.mockClear();
  if (change !== "없음") {
    if (change === "선택") {
      localStorage.setItem(PROJECT_POINTER, JSON.stringify({ id: crypto.randomUUID(), revision: "1" }));
    } else {
      const [remote] = await service.list();
      mockProject({ action: "write", id: remote.id, name: remote.name, revision: remote.revision,
        upload: crypto.randomUUID(), offset: 0, complete: true,
        data_b64: bytesToBase64(new TextEncoder().encode(encodeWorkspace(layout(3)))) });
    }
    const latest = storage.readProjectPointer();
    await expect(service.open(current, "분석")).rejects.toThrow("switched");
    expect(storage.readProjectPointer()).toEqual(latest);
    expect(api.terminalProject.mock.calls.some(([req]) => req.action === "write")).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    return;
  }
  await service.open(current, "분석");
  expect(reload).toHaveBeenCalledOnce();
  expect(service.failed()).toBe(false);
  expect(api.terminalProject.mock.calls.filter(([req]) => req.action === "write" && req.id === pointer.id)).toHaveLength(0);
  const rows = await service.list();
  expect(rows.find(row => row.id === storage.readProjectPointer().id)?.name).toBe("분석");
  expect(await service.read(rows.find(row => row.id === pointer.id)!)).toMatchObject({
    activeTabId: "tab-1", focusedLeafId: "leaf-1",
  });
});

it("전환 대상 조회 중 추가된 세션과 선택한 탭을 현재 프로젝트에 저장한 뒤 전환한다", async () => {
  // 실제 전환을 마친 모듈은 재로드까지 자동 저장을 중지하므로 새 창처럼 시작한다.
  vi.resetModules();
  const storage = await import("./workspaceStorage");
  const { TerminalProjects } = await import("./terminalProjects");
  const api = client();
  const service = new TerminalProjects(api as unknown as DaemonClient);
  const initial = layout();
  const latest = { ...layout(2), activeTabId: "tab-1", focusedLeafId: "leaf-1" };
  const id = crypto.randomUUID();
  mockProject({ action: "write", id, name: "분석", revision: null, upload: crypto.randomUUID(),
    offset: 0, complete: true, data_b64: bytesToBase64(new TextEncoder().encode(encodeWorkspace(layout(3)))) });
  const target = (await service.list()).find(row => row.id === id)!;
  const switched = vi.spyOn(storage, "switchWorkspace").mockImplementation(() => {});
  vi.stubGlobal("location", { reload: vi.fn() });
  try {
    service.watch(initial);
    storage.scheduleWorkspaceSave(initial);
    await service.save(initial);
    api.terminalProject.mockImplementationOnce(async request => {
      expect(request.action).toBe("read");
      storage.scheduleWorkspaceSave(latest);
      return mockProject(request);
    });
    await service.open(initial, target);
    expect(switched).toHaveBeenCalledOnce();
    const original = (await service.list()).find(row => row.id === "default")!;
    const saved = await service.read(original);
    expect(saved.tabs).toEqual(latest.tabs);
    expect(saved.activeTabId).toBe(latest.activeTabId);
    expect(saved.focusedLeafId).toBe(latest.focusedLeafId);
  } finally {
    service.dispose();
    storage.flushWorkspaceSave();
    switched.mockRestore();
  }
});

it("전환 대상이 읽기 응답 전에 삭제되면 기존 선택과 배치를 유지하고 다시 저장할 수 있다", async () => {
  const api = client();
  const service = connect(api);
  const state = layout();
  await service.save(state);
  const active = storage.currentProject();
  const id = crypto.randomUUID();
  mockProject({ action: "write", id, name: "분석", revision: null, upload: crypto.randomUUID(),
    offset: 0, complete: true, data_b64: bytesToBase64(new TextEncoder().encode(encodeWorkspace(layout(2)))) });
  const target = (await service.list()).find(row => row.id === id)!;
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  api.terminalProject.mockImplementationOnce(async request => {
    expect(request.action).toBe("read");
    const response = mockProject(request);
    await connect(api).remove(target);
    return response;
  });
  await expect(service.open(state, target)).rejects.toThrow("switched");
  expect(reload).not.toHaveBeenCalled();
  expect(storage.currentProject()).toEqual(active);
  expect(localStorage.getItem(projectKey(id))).toBeNull();
  await service.save(layout(3));
  expect(await service.list()).toEqual([expect.objectContaining({ id: active.id, tabs: 3 })]);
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
  vi.spyOn(service, "list").mockResolvedValue([{ ...row, id: "first" }, { ...row, id: "latest" }]);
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
  vi.spyOn(service, "list").mockResolvedValue([row, selected]);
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

it.each(["switch", "revision"])("배치가 그대로여서 저장을 생략해도 다른 창의 변경을 유지한다 (%s)", async change => {
  const service = connect(client());
  const state = layout();
  await service.save(state);
  const [row] = await service.list();
  const target = { ...row, id: crypto.randomUUID() };
  const newer = change === "switch"
    ? { id: crypto.randomUUID(), revision: row.revision }
    : { id: row.id, revision: "newer" };
  const read = vi.spyOn(service, "read").mockResolvedValue(layout(2));
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  const switched = vi.spyOn(storage, "switchWorkspace").mockImplementation(() => {});
  try {
    const opening = service.open(state, target);
    localStorage.setItem(PROJECT_POINTER, JSON.stringify(newer));
    await expect(opening).rejects.toThrow("switched");
    expect(storage.currentProject()).toEqual(newer);
    expect(read).not.toHaveBeenCalled();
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

it("복원 배치 저장이 실패해도 다음 실행에서 이전 배치를 최신으로 오인하지 않는다", async () => {
  const api = client();
  const service = connect(api);
  const old = layout();
  const latest = { ...layout(2), activeTabId: "tab-1", focusedLeafId: "leaf-1" };
  await service.save(old);
  const pointer = localStorage.getItem(PROJECT_POINTER)!;
  await service.save(latest);
  const key = projectKey("default");
  localStorage.setItem(key, encodeWorkspace(old));
  localStorage.setItem(PROJECT_POINTER, pointer);

  const write = localStorage.setItem.bind(localStorage);
  const failCache = vi.spyOn(localStorage, "setItem").mockImplementation((k, value) => {
    if (k === key) throw new Error("quota");
    write(k, value);
  });
  const first = connect(api);
  try {
    await first.prepare(storage.readWorkspace()!);
    expect(first.failed()).toBe(true);
  } finally {
    failCache.mockRestore();
  }
  const restored = await connect(api).prepare(storage.readWorkspace()!);
  expect(restored).toMatchObject({
    activeTabId: "tab-1", focusedLeafId: "leaf-1", panes: { "leaf-1": { sessionId: "session-1" } },
  });
  expect(localStorage.getItem(key)).toBe(encodeWorkspace(latest));
});

it("복원 중 활성 프로젝트 기록에 실패하면 기존 탭 선택을 보존하고 다시 열 수 있다", async () => {
  const service = connect(client());
  const saved = layout();
  await service.save(saved);
  const [row] = await service.list();
  const current = { ...layout(2), activeTabId: "tab-1", focusedLeafId: "leaf-1" };
  const key = projectKey(row.id);
  localStorage.setItem(key, encodeWorkspace(current));
  const pointer = localStorage.getItem(PROJECT_POINTER);
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  const write = localStorage.setItem.bind(localStorage);
  const failure = vi.spyOn(localStorage, "setItem").mockImplementation((k, value) => {
    if (k === PROJECT_POINTER) throw new Error("quota");
    write(k, value);
  });
  await expect(service.open(current, row)).rejects.toThrow("quota");
  failure.mockRestore();
  expect(reload).not.toHaveBeenCalled();
  expect(localStorage.getItem(PROJECT_POINTER)).toBe(pointer);
  expect(localStorage.getItem(key)).toBe(encodeWorkspace(current));

  await service.open(current, row);
  expect(localStorage.getItem(key)).toBe(encodeWorkspace(saved));
  expect(reload).toHaveBeenCalledOnce();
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

it("활성 프로젝트를 확인할 수 없으면 삭제 요청을 보내지 않고 읽기가 복구되면 다시 확인한다", async () => {
  const api = client();
  const service = connect(api);
  const row = { id: crypto.randomUUID(), name: "분석", revision: "1", tabs: 1, bytes: 512, updated_ms: 0 };
  api.terminalProject.mockResolvedValue({ kind: "deleted" });
  localStorage.setItem(PROJECT_POINTER, JSON.stringify({ id: row.id, revision: row.revision }));
  vi.spyOn(localStorage, "getItem").mockImplementationOnce(() => { throw new Error("storage denied"); });
  await expect(service.remove(row)).rejects.toThrow();
  await expect(service.remove(row)).rejects.toThrow("active");
  for (const damaged of ["{", "{}"]) {
    localStorage.setItem(PROJECT_POINTER, damaged);
    await expect(service.remove(row)).rejects.toThrow();
    expect(storage.currentProject()).toEqual({ id: "default", revision: null });
  }
  expect(api.terminalProject).not.toHaveBeenCalled();

  localStorage.removeItem(PROJECT_POINTER);
  await service.remove(row);
  expect(api.terminalProject).toHaveBeenCalledOnce();
  expect(api.terminalProject).toHaveBeenCalledWith({ action: "trash", id: row.id, revision: row.revision });
});

it("프로젝트 삭제가 확인된 뒤에만 해당 초안을 지우고 저장 파일과 다른 초안은 유지한다", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const api = client();
  const service = connect(api);
  const row = { id: crypto.randomUUID(), name: "A", revision: "1", tabs: 1, bytes: 512, updated_ms: 0 };
  const draft = { name: "note", text: "unsaved", original: "saved" };
  await saveFile(row.id, "note", "saved");
  await writeFileDraft(row.id, draft);
  await writeFileDraft("default", draft);
  api.terminalProject.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ kind: "deleted" });
  await expect(service.remove(row)).rejects.toThrow("offline");
  expect(await readFileDraft(row.id)).toEqual(draft);
  await service.remove(row);
  expect(await readFileDraft(row.id)).toBeUndefined();
  expect(await readFile(row.id, "note")).toBe("saved");
  expect(await readFileDraft("default")).toEqual(draft);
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

it("이전 창의 배치 복구가 늦게 끝나도 다른 창에서 전환한 프로젝트와 선택을 유지한다", async () => {
  const api = client();
  await connect(api).save(layout());
  localStorage.setItem(projectKey("default"), "{broken");
  vi.stubGlobal("location", { reload: vi.fn() });
  const old = connect(api);
  const read = old.read.bind(old);
  const next = { ...layout(2), activeTabId: "tab-1", focusedLeafId: "leaf-1" };
  vi.spyOn(old, "read").mockImplementationOnce(async row => {
    const recovered = await read(row);
    await connect(api).open(next, "분석", true);
    return recovered;
  });

  await old.prepare(layout());
  const selected = (await old.list()).find(row => row.name === "분석")!;
  expect(storage.currentProject()).toMatchObject({ id: selected.id, revision: selected.revision });
  expect(storage.readWorkspace()).toMatchObject({
    activeTabId: "tab-1", focusedLeafId: "leaf-1",
    panes: { "leaf-1": { sessionId: "session-1" } },
  });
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

it("삭제한 프로젝트의 동일 리비전만 복구하고 저장된 세션 참조를 다시 연결한다", async () => {
  const api = client();
  vi.stubGlobal("location", { reload: vi.fn() });
  await connect(api).open(layout(), "named", true);
  localStorage.removeItem(PROJECT_POINTER);
  const service = connect(api);
  const [row] = await service.list();
  const key = JSON.stringify(["local", "session-0"]);
  await service.remove(row);
  expect(await service.unclaimed([key])).toEqual(new Set([key]));
  const reopened = connect(api);
  const receive = vi.fn();
  expect(await reopened.list(receive)).toEqual([]);
  const [deleted] = receive.mock.calls[0][0];
  expect(deleted).toMatchObject({ id: row.id, name: row.name, revision: row.revision });
  await expect(reopened.undoDelete({ ...deleted, revision: "stale" })).rejects.toThrow();
  await reopened.undoDelete(deleted);
  await expect(reopened.undoDelete(deleted)).rejects.toThrow();
  const [restored] = await reopened.list(receive);
  expect(restored.id).toBe(row.id);
  expect(restored.revision).not.toBe(row.revision);
  expect(receive).toHaveBeenLastCalledWith([]);
  expect(await reopened.unclaimed([key])).toEqual(new Set());
});
