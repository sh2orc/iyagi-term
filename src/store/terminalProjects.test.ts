import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DaemonClient } from "../features/daemon/client";
import { mockProject } from "../features/daemon/mockProject";
import type { TerminalProjectRequest } from "../generated/TerminalProjectRequest";
import { TerminalProjects } from "./terminalProjects";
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
