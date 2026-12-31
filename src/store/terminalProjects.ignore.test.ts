import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DaemonClient } from "../features/daemon/client";
import { mockProject } from "../features/daemon/mockProject";
import type { TerminalProjectRequest } from "../generated/TerminalProjectRequest";
import { TerminalProjects } from "./terminalProjects";
import { saveWorkspace, type SavedWorkspace } from "./workspaceStorage";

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
// 실패한 자동 저장은 타이머 없이 끝난다: 한 번 양보하면 그 결과까지 반영된다.
const settled = () => new Promise(resolve => setTimeout(resolve));

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, raw: string) => { store.set(key, raw); },
    removeItem: (key: string) => { store.delete(key); },
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

it("무시한 저장 실패는 자동 저장이 또 실패해도 다시 알리지 않고, 직접 저장이 실패하면 다시 알리며, 저장이 성공한 뒤의 새 실패도 알린다", async () => {
  const api = client();
  const service = connect(api);
  const notified = vi.fn();
  service.subscribe(notified);
  api.terminalProject.mockRejectedValue(new Error("offline"));
  try {
    service.watch(layout());
    await vi.waitFor(() => expect(service.failed()).toBe(true));

    notified.mockClear();
    service.ignoreIssue();
    expect(service.failed()).toBe(false);
    expect(notified).toHaveBeenCalledOnce();

    const before = api.terminalProject.mock.calls.length;
    saveWorkspace(layout(2));
    await vi.waitFor(() => expect(api.terminalProject.mock.calls.length).toBeGreaterThan(before));
    await settled();
    expect(service.failed()).toBe(false);

    await expect(service.save(layout(2))).rejects.toThrow();
    expect(service.failed()).toBe(true);

    service.ignoreIssue();
    api.terminalProject.mockImplementation(async request => mockProject(request));
    await service.save(layout(2));
    expect(service.failed()).toBe(false);
    api.terminalProject.mockRejectedValue(new Error("offline"));
    saveWorkspace(layout(3));
    await vi.waitFor(() => expect(service.failed()).toBe(true));
  } finally {
    service.dispose();
  }
});

it("실패가 없을 때 누른 무시는 다음 저장 실패를 가리지 않는다", async () => {
  const api = client();
  const service = connect(api);
  const notified = vi.fn();
  service.subscribe(notified);
  try {
    service.ignoreIssue();
    expect(notified).not.toHaveBeenCalled();
    api.terminalProject.mockRejectedValue(new Error("offline"));
    service.watch(layout());
    await vi.waitFor(() => expect(service.failed()).toBe(true));
  } finally {
    service.dispose();
  }
});
