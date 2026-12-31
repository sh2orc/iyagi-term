import { afterEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta, type TabState } from "../../store/workbenchStore";
import type { DaemonClient } from "../daemon/client";
import type { HostClientManager } from "../bridge/hostClients";
import { TerminalRegistry } from "./registry";
import { SessionController } from "./sessionController";
import { makeLeaf } from "./splitTree";

// 세션 상한(32)은 호스트의 데몬마다 따로다. 화면이 여러 호스트의 터미널을 한데 세면, 두 호스트에 합쳐 32개를 넘게 복원한
// 뒤에는 자리가 남은 호스트에도 새 터미널을 열지 못했다("살아 있는 session 상한(32)에 도달했습니다").
const REMOTE = "host-b";
const LIMIT = 32;

const saved = useWorkbenchStore.getState();
afterEach(() => {
  useWorkbenchStore.setState({ tabs: saved.tabs, panes: saved.panes, activeTabId: saved.activeTabId,
    focusedLeafId: saved.focusedLeafId, toast: saved.toast });
});

/** 상한을 채운 호스트 하나(`full`)와 터미널 하나가 초점을 가진 탭, 빈 탭. `focused`는 초점 터미널의 호스트다. */
function setup(full: "local" | typeof REMOTE, focused: "local" | typeof REMOTE | null) {
  const host = focused === REMOTE ? REMOTE : undefined;
  const pane: PaneMeta = { leafId: "leaf", viewId: "view", sessionId: "open-0", workloadId: "workload", ...(host ? { hostId: host } : {}),
    title: "shell", cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false };
  const terminal: TabState = { kind: "terminal", id: "terminal", title: "Terminal", root: makeLeaf("leaf", "view", "open-0", host) };
  const empty: TabState = { kind: "terminal", id: "empty", title: "Empty", root: null };
  useWorkbenchStore.setState({ tabs: [terminal, empty], panes: { leaf: pane }, activeTabId: focused ? "terminal" : "empty",
    focusedLeafId: focused ? "leaf" : null, toast: null });
  let next = 0;
  const uuid = vi.fn(() => `new-${next += 1}`);
  const registry = new TerminalRegistry({ createTerminal: () => { throw new Error("must not create a terminal"); } });
  const controller = new SessionController({ client: { workloadCancel: vi.fn() } as unknown as DaemonClient, registry, platform: "darwin", uuid });
  const internal = controller as unknown as { liveSessions: Set<string>; sessionHosts: Map<string, string> };
  for (let i = 0; i < LIMIT; i += 1) {
    internal.liveSessions.add(`session-${i}`);
    // 로컬 세션은 호스트를 적지 않는다(복원 경로) — 적힌 것이 없으면 로컬이다.
    if (full === REMOTE) internal.sessionHosts.set(`session-${i}`, REMOTE);
  }
  return { controller, uuid };
}
const paneCount = () => Object.keys(useWorkbenchStore.getState().panes).length;
const limitToast = t("terminal.session.limit", { count: LIMIT });
/** 다른 호스트의 상한은 그 호스트 이름을 앞에 붙인다 — 등록된 이름이 없으면 id의 앞 8자. */
const remoteLimitToast = `${REMOTE.slice(0, 8)} · ${limitToast}`;

it("opens the first terminal on a host with room while another host is at its limit", () => {
  const { controller } = setup(REMOTE, null);
  try {
    expect(controller.createFirstPane("empty", undefined, { deferLaunch: true })).toBe(true);
    expect(paneCount()).toBe(2);
    expect(useWorkbenchStore.getState().toast).toBeNull();
  } finally { controller.dispose(); }
});

it("opens a terminal on another host while this computer is at its limit", () => {
  const { controller } = setup("local", null);
  try {
    expect(controller.createFirstPane("empty", undefined, { deferLaunch: true, hostId: REMOTE })).toBe(true);
    expect(useWorkbenchStore.getState().panes[useWorkbenchStore.getState().focusedLeafId!].hostId).toBe(REMOTE);
    expect(useWorkbenchStore.getState().toast).toBeNull();
  } finally { controller.dispose(); }
});

it.each([
  ["this computer", "local", undefined],
  ["another host", REMOTE, REMOTE],
] as const)("still refuses the first terminal on %s when that host is at its limit", (_name, full, hostId) => {
  const { controller, uuid } = setup(full, null);
  const before = useWorkbenchStore.getState();
  try {
    expect(controller.createFirstPane("empty", undefined, { deferLaunch: true, ...(hostId ? { hostId } : {}) })).toBe(false);
    expect(useWorkbenchStore.getState().tabs).toBe(before.tabs);
    expect(useWorkbenchStore.getState().panes).toBe(before.panes);
    expect(useWorkbenchStore.getState().toast).toBe(full === REMOTE ? remoteLimitToast : limitToast);
    expect(uuid).not.toHaveBeenCalled();
  } finally { controller.dispose(); }
});

it("splits next to a terminal of a host with room, and refuses next to one of the full host", () => {
  // 초점 터미널이 로컬이면 새 창도 로컬에 열린다 — 다른 호스트가 꽉 찼어도 된다.
  const roomy = setup(REMOTE, "local");
  try {
    expect(roomy.controller.splitFocused("row", undefined, { deferLaunch: true })).toBe(true);
    expect(paneCount()).toBe(2);
    expect(useWorkbenchStore.getState().toast).toBeNull();
  } finally { roomy.controller.dispose(); }

  // 초점 터미널이 꽉 찬 호스트의 것이면 새 창도 그 호스트라 거절한다. 호스트를 로컬로 고르면 열린다.
  const full = setup(REMOTE, REMOTE);
  try {
    expect(full.controller.splitFocused("row", undefined, { deferLaunch: true })).toBe(false);
    expect(paneCount()).toBe(1);
    expect(useWorkbenchStore.getState().toast).toBe(remoteLimitToast);
    expect(full.uuid).not.toHaveBeenCalled();
    useWorkbenchStore.getState().setToast(null);
    expect(full.controller.splitFocused("row", undefined, { deferLaunch: true, hostId: "local" })).toBe(true);
    expect(paneCount()).toBe(2);
  } finally { full.controller.dispose(); }
});

it("opens a new tab for a host with room when no terminal tab is active, and none for the full host", () => {
  const { controller, uuid } = setup(REMOTE, null);
  useWorkbenchStore.setState({ tabs: [], panes: {}, activeTabId: null, focusedLeafId: null });
  try {
    expect(controller.splitFocused("row", undefined, { deferLaunch: true, hostId: REMOTE })).toBe(false);
    expect(useWorkbenchStore.getState().tabs).toHaveLength(0);
    expect(useWorkbenchStore.getState().toast).toBe(remoteLimitToast);
    expect(uuid).not.toHaveBeenCalled();
    useWorkbenchStore.getState().setToast(null);
    expect(controller.splitFocused("row", undefined, { deferLaunch: true })).toBe(true);
    expect(useWorkbenchStore.getState().tabs).toHaveLength(1);
    expect(paneCount()).toBe(1);
  } finally { controller.dispose(); }
});

it("names the full host in the limit notice by its registered name, and leaves this computer unnamed", () => {
  // 호스트가 여럿이면 "상한에 도달했습니다"만으로는 어느 호스트가 찼는지 알 수 없다.
  const hosts = { hosts: () => [{ host_id: REMOTE, name: "Build server" }] } as unknown as HostClientManager;
  const registry = new TerminalRegistry({ createTerminal: () => { throw new Error("must not create a terminal"); } });
  const controller = new SessionController({ client: { workloadCancel: vi.fn() } as unknown as DaemonClient, hosts, registry, platform: "darwin" });
  const internal = controller as unknown as { liveSessions: Set<string>; sessionHosts: Map<string, string> };
  useWorkbenchStore.setState({ tabs: [{ kind: "terminal", id: "empty", title: "Empty", root: null }], panes: {}, activeTabId: "empty", focusedLeafId: null, toast: null });
  for (let i = 0; i < LIMIT; i += 1) {
    internal.liveSessions.add(`here-${i}`);
    internal.liveSessions.add(`there-${i}`);
    internal.sessionHosts.set(`there-${i}`, REMOTE);
  }
  try {
    expect(controller.createFirstPane("empty", undefined, { deferLaunch: true, hostId: REMOTE })).toBe(false);
    expect(useWorkbenchStore.getState().toast).toBe(`Build server · ${limitToast}`);
    expect(controller.createFirstPane("empty", undefined, { deferLaunch: true })).toBe(false);
    expect(useWorkbenchStore.getState().toast).toBe(limitToast);
  } finally { controller.dispose(); }
});
