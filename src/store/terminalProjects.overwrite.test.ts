import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bytesToBase64 } from "../features/daemon/base64";
import type { DaemonClient } from "../features/daemon/client";
import { mockProject } from "../features/daemon/mockProject";
import type { TerminalProjectRequest } from "../generated/TerminalProjectRequest";
import { TerminalProjects } from "./terminalProjects";
import { encodeWorkspace, PROJECT_POINTER, saveWorkspace, type SavedWorkspace } from "./workspaceStorage";

function layout(count = 1): SavedWorkspace {
  return {
    tabs: Array.from({ length: count }, (_, i) => ({ id: "tab-" + i, kind: "terminal", title: "탭 " + i, root: {
      kind: "leaf", id: "leaf-" + i, session_id: "session-" + i, view_id: "view-" + i,
    } })),
    activeTabId: "tab-0", focusedLeafId: "leaf-0",
    panes: Object.fromEntries(Array.from({ length: count }, (_, i) => ["leaf-" + i, {
      leafId: "leaf-" + i, viewId: "view-" + i, sessionId: "session-" + i, workloadId: "work-" + i,
      title: "zsh", cwd: "/work", environment: {}, scrollOffset: 0,
      phase: "live", usage: null, flowBlocked: false, error: null,
    }])),
  };
}
const client = () => ({ terminalProject: vi.fn(async (req: TerminalProjectRequest) => mockProject(req)) });
const connect = (api: ReturnType<typeof client>) => new TerminalProjects(api as unknown as DaemonClient);
const remote = () => {
  const result = mockProject({ action: "list" });
  return result.kind === "list" ? result.projects.find(project => project.id === "default") : undefined;
};
const pointer = () => localStorage.getItem(PROJECT_POINTER);
const writes = (api: ReturnType<typeof client>) => api.terminalProject.mock.calls.filter(([request]) => request.action === "write").length;
// 선택 기록을 따로 두는 다른 앱 창이 같은 프로젝트를 저장한다: 이 창이 아는 리비전은 낡는다.
function otherWindowSaves(state: SavedWorkspace) {
  mockProject({ action: "write", id: "default", name: "Default", revision: remote()?.revision ?? null, upload: crypto.randomUUID(),
    offset: 0, data_b64: bytesToBase64(new TextEncoder().encode(encodeWorkspace(state))), complete: true });
}
/** 이 창이 탭 1개를 저장한 뒤 다른 창이 탭 3개로 바꿔, 탭 2개인 이 창의 저장이 거절된 상태. */
// saveWorkspace는 직전과 같은 배치를 다시 알리지 않는다(모듈 전역): 여기서는 직접 저장으로 거절을 만든다.
async function diverged(api: ReturnType<typeof client>) {
  const service = connect(api);
  service.watch(layout());
  await vi.waitFor(() => expect(service.layoutSaveStatus()).toBe("saved"));
  otherWindowSaves(layout(3));
  await expect(service.save(layout(2))).rejects.toThrow();
  expect(service.failed()).toBe(true);
  return service;
}

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, raw: string) => { store.set(key, raw); },
    removeItem: (key: string) => { store.delete(key); },
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

it("다른 창이 바꾼 저장본은 직접 저장으로는 못 덮고, 덮어쓰기는 이 창의 배치를 올린 뒤 자동 저장을 잇는다", async () => {
  const api = client();
  const service = await diverged(api);
  try {
    expect(remote()?.tabs).toBe(3);

    await service.overwrite(layout(2));
    expect(service.failed()).toBe(false);
    expect(remote()?.tabs).toBe(2);
    expect(JSON.parse(pointer()!).revision).toBe(remote()!.revision);

    saveWorkspace(layout(4));
    await vi.waitFor(() => expect(remote()?.tabs).toBe(4));
    expect(service.failed()).toBe(false);
  } finally {
    service.dispose();
  }
});

it("시작할 때 갈린 배치로 막힌 저장도 덮어쓰기로 풀리고, 덮어쓰는 동안 바뀐 배치는 이어서 올린다", async () => {
  otherWindowSaves(layout(3));
  saveWorkspace(layout(2));
  localStorage.setItem(PROJECT_POINTER, JSON.stringify({ id: "default", revision: crypto.randomUUID() }));
  const api = client();
  const service = connect(api);
  try {
    await service.prepare(layout(2));
    expect(service.failed()).toBe(true);
    service.watch(layout(2));
    // 막힌 동안에는 바뀐 배치도 올리지 않는다.
    saveWorkspace(layout(6));
    expect(writes(api)).toBe(0);

    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    api.terminalProject.mockImplementation(async request => {
      if (request.action === "write") await held;
      return mockProject(request);
    });
    const done = service.overwrite(layout(6));
    await vi.waitFor(() => expect(writes(api)).toBe(1));
    saveWorkspace(layout(5));
    release();
    await done;
    expect(remote()?.tabs).toBe(5);
    // 덮어쓴 배치를 한 번, 그동안 바뀐 배치를 한 번 올린다.
    expect(writes(api)).toBe(2);
    expect(service.failed()).toBe(false);
    expect(JSON.parse(pointer()!).revision).toBe(remote()!.revision);
  } finally {
    service.dispose();
  }
});

it("덮어쓰기가 실패하면 저장본과 이 창의 선택 기록은 그대로이고 안내가 남으며, 다시 누르면 된다", async () => {
  const api = client();
  const service = await diverged(api);
  try {
    const before = { revision: remote()!.revision, pointer: pointer() };
    api.terminalProject.mockImplementation(async request => {
      if (request.action === "write") throw new Error("offline");
      return mockProject(request);
    });
    await expect(service.overwrite(layout(2))).rejects.toThrow("offline");
    expect(service.failed()).toBe(true);
    expect({ revision: remote()!.revision, pointer: pointer() }).toEqual(before);

    api.terminalProject.mockImplementation(async request => mockProject(request));
    await service.overwrite(layout(2));
    expect(service.failed()).toBe(false);
    expect(remote()?.tabs).toBe(2);
  } finally {
    service.dispose();
  }
});

it("안내가 없던 상태에서 실패한 덮어쓰기도 저장 실패로 알린다", async () => {
  const api = client();
  const service = connect(api);
  api.terminalProject.mockRejectedValue(new Error("offline"));
  try {
    await expect(service.overwrite(layout())).rejects.toThrow("offline");
    expect(service.failed()).toBe(true);
  } finally {
    service.dispose();
  }
});

it("같은 앱의 다른 창이 선택 기록까지 갱신해 리비전이 어긋난 경우에도 덮어쓴다", async () => {
  const api = client();
  const service = await diverged(api);
  try {
    localStorage.setItem(PROJECT_POINTER, JSON.stringify({ id: "default", revision: remote()!.revision }));
    await service.overwrite(layout(2));
    expect(service.failed()).toBe(false);
    expect(remote()?.tabs).toBe(2);
    expect(JSON.parse(pointer()!).revision).toBe(remote()!.revision);
  } finally {
    service.dispose();
  }
});

it("다른 프로젝트로 전환한 뒤에는 덮어쓰지 않는다", async () => {
  const api = client();
  const service = await diverged(api);
  try {
    localStorage.setItem(PROJECT_POINTER, JSON.stringify({ id: crypto.randomUUID(), revision: crypto.randomUUID() }));
    const sent = writes(api);
    await expect(service.overwrite(layout(2))).rejects.toThrow("switched");
    expect(writes(api)).toBe(sent);
    expect(remote()?.tabs).toBe(3);
    expect(service.failed()).toBe(true);
  } finally {
    service.dispose();
  }
});
