import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { useModalFocusReturn } from "../../app/focusTerminal";
import { ModalHost } from "../../app/Modals";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { MockDaemonClient } from "../daemon/mockClient";
import * as agentNames from "../terminal/agentNames";
import { TerminalRegistry } from "../terminal/registry";
import { SessionController } from "../terminal/sessionController";
import { makeLeaf } from "../terminal/splitTree";
import { setManagedRunDeps } from "../workloads/managedRunDeps";
import { AgentSessionsDialog } from "./AgentSessionsDialog";
import * as sessionTypes from "./types";

const home = "/home/dev";
const folder = home + "/my project";
const other = home + "/other";
let root: Root;
let host: HTMLElement;
let client: MockDaemonClient;
let previous: Pick<ReturnType<typeof useWorkbenchStore.getState>, "homeDir" | "focusedLeafId" | "panes" | "tabs" | "activeTabId">;

function record(id: number, cwd: string): AgentSessionRecord {
  const at = new Date(Date.UTC(2026, 0, 1) + id * 60_000).toISOString();
  return {
    id: String(id), workload_id: "w-" + id, agent: "claude", agent_session_id: "sess-" + id,
    title: "Session " + id, cwd, source: "registry", active: false, first_seen_at: at, last_seen_at: at,
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { homeDir, focusedLeafId, panes, tabs, activeTabId } = useWorkbenchStore.getState();
  previous = { homeDir, focusedLeafId, panes, tabs, activeTabId };
  useWorkbenchStore.setState({
    homeDir: home, focusedLeafId: "pane",
    tabs: [{ kind: "terminal", id: "tab", title: "shell", root: makeLeaf("pane", "v") }],
    activeTabId: "tab",
    panes: { pane: {
      leafId: "pane", viewId: "v", sessionId: "s", workloadId: "w", title: "shell", cwd: folder,
      phase: "live", error: null, usage: null, flowBlocked: false,
    } },
  });
  client = new MockDaemonClient({ resourceIntervalMs: 0 });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  client.dispose();
  setManagedRunDeps(null);
  useWorkbenchStore.getState().closeModal();
  useWorkbenchStore.setState(previous);
  vi.unstubAllGlobals();
});

async function open(controller: Partial<SessionController> = {}) {
  await act(async () => root.render(
    <ControllerContext.Provider value={controller as SessionController}>
      <AgentSessionsDialog client={client} />
    </ControllerContext.Provider>,
  ));
}

const toggle = () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
const titles = () => Array.from(host.querySelectorAll(".agent-session-label"), (el) => el.textContent);
const search = () => host.querySelector<HTMLInputElement>('input[type="search"]')!;
function filterSessions(value: string) {
  act(() => {
    const input = search();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const button = (key: string) => Array.from(host.querySelectorAll("button")).find(el => el.textContent === t(key));

function SessionModals() {
  const modal = useWorkbenchStore(s => s.modal);
  useModalFocusReturn(modal);
  return modal ? <ModalHost platform="darwin" /> : null;
}

async function openModal(controller: Partial<SessionController> = {}) {
  setManagedRunDeps({ client, probe: null });
  const opener = host.parentElement!.appendChild(document.createElement("button"));
  act(() => root.render(
    <ControllerContext.Provider value={controller as SessionController}><SessionModals /></ControllerContext.Provider>,
  ));
  opener.focus();
  await act(async () => { useWorkbenchStore.getState().openModal({ kind: "agent-sessions" }); });
  return opener;
}

function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { document.activeElement!.dispatchEvent(event); });
  return event.defaultPrevented;
}

it.each(["Escape", "button"])("최근 세션에서 초점을 순환하고 %s로 닫으면 호출 단추로 돌아간다", async method => {
  client.seedAgentSessions([record(1, other)]);
  const opener = await openModal();
  try {
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const close = button("agentSessions.close")!;
    expect(document.activeElement).toBe(close);
    expect(close.getAttribute("aria-keyshortcuts")).toBe("Escape");
    expect(document.getElementById(dialog.getAttribute("aria-describedby")!)?.textContent).toBe(t("agentSessions.hint"));
    expect(toggle().closest("label")!.htmlFor).toBe(toggle().id);
    expect(document.getElementById(toggle().getAttribute("aria-controls")!)).toBe(host.querySelector("ul"));
    expect(press("Tab")).toBe(true);
    expect(document.activeElement).toBe(toggle());
    expect(press("Tab", { shiftKey: true })).toBe(true);
    expect(document.activeElement).toBe(close);
    await act(async () => toggle().click());
    expect(toggle().hasAttribute("aria-controls")).toBe(false);
    toggle().focus();
    press("Tab");
    expect(document.activeElement).toBe(button("agentSessions.showAllFolders"));
    press("Tab");
    expect(document.activeElement).toBe(button("agentSessions.refresh"));
    opener.focus();
    expect(document.activeElement).toBe(button("agentSessions.refresh"));
    for (const options of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
      press("Escape", options);
      expect(dialog.isConnected).toBe(true);
    }
    if (method === "Escape") expect(press("Escape")).toBe(true);
    else act(() => close.click());
    expect(dialog.isConnected).toBe(false);
    expect(document.activeElement).toBe(opener);
  } finally {
    opener.remove();
  }
});

it("이전 창의 늦은 재개 응답은 새로 연 창과 초점을 그대로 둔다", async () => {
  client.seedAgentSessions([record(1, folder)]);
  let finish!: () => void;
  const opener = await openModal({ resumeAgentSession: () => new Promise<void>(resolve => { finish = resolve; }) });
  try {
    await act(async () => button("agentSessions.resume")!.click());
    press("Escape");
    expect(document.activeElement).toBe(opener);
    await act(async () => { useWorkbenchStore.getState().openModal({ kind: "agent-sessions" }); });
    const filter = toggle();
    filter.focus();
    await act(async () => finish());
    expect(filter.isConnected).toBe(true);
    expect(document.activeElement).toBe(filter);
  } finally {
    opener.remove();
  }
});

it("첫 조회 실패 뒤 같은 창에서 목록을 새로 고치고, 응답 대기 중에는 재요청하지 않는다", async () => {
  useWorkbenchStore.setState({ focusedLeafId: null });
  let finish!: (records: AgentSessionRecord[]) => void;
  const list = vi.spyOn(client, "agentSessionList").mockRejectedValueOnce(new Error("disconnected"))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await open();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("agentSessions.error"));
  const refresh = button("agentSessions.refresh");
  expect(refresh).toBeDefined();
  expect(document.getElementById(refresh!.getAttribute("aria-describedby")!)).toBe(host.querySelector('[role="alert"]'));
  refresh!.focus();
  await act(async () => refresh!.click());
  expect(host.querySelector('[role="status"]')?.textContent).toBe(t("agentSessions.loading"));
  await act(async () => refresh!.click());
  expect(list).toHaveBeenCalledTimes(2);
  await act(async () => finish([record(1, folder)]));
  expect(titles()).toEqual(["Session 1"]);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(refresh!.hasAttribute("aria-describedby")).toBe(false);
  expect(document.activeElement).toBe(refresh);
});

it.each([
  null,
  { ...record(2, other), id: " " },
  { ...record(2, other), agent_session_id: undefined },
  { ...record(2, other), active: "false" },
  { ...record(2, other), cwd: null },
  { ...record(2, other), agent: null },
  { ...record(2, other), title: 42 },
])("식별할 수 없는 기록이 섞이면 기존 목록과 검색어를 유지하고 새로고침으로 복구한다 (%#)", async invalid => {
  const list = vi.spyOn(client, "agentSessionList")
    .mockResolvedValueOnce([record(1, folder)])
    .mockResolvedValueOnce([record(3, folder), invalid as AgentSessionRecord])
    .mockResolvedValueOnce([record(4, folder)]);
  await open();
  filterSessions("sess-");
  const refresh = button("agentSessions.refresh")!;
  await act(async () => refresh.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("agentSessions.refreshFailed"));
  expect(titles()).toEqual(["Session 1"]);
  expect(search().value).toBe("sess-");
  expect(refresh.hasAttribute("aria-disabled")).toBe(false);
  await act(async () => refresh.click());
  expect(list).toHaveBeenCalledTimes(3);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(titles()).toEqual(["Session 4"]);
  expect(search().value).toBe("sess-");
});

it("실행 여부가 누락된 응답으로 실행 중인 세션의 이동 버튼을 이어서 열기로 바꾸지 않는다", async () => {
  const live = { ...record(1, folder), active: true, pty_session_id: "s" };
  vi.spyOn(client, "agentSessionList")
    .mockResolvedValueOnce([live])
    .mockResolvedValueOnce([{ ...live, active: undefined } as unknown as AgentSessionRecord])
    .mockResolvedValueOnce([{ ...live, active: false }]);
  await open();
  filterSessions("sess-1");
  const refresh = button("agentSessions.refresh")!;
  await act(async () => refresh.click());
  expect(button("agentSessions.resume")).toBeUndefined();
  expect(button("agentSessions.goto")?.disabled).toBe(false);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("agentSessions.refreshFailed"));
  expect(search().value).toBe("sess-1");
  await act(async () => refresh.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(button("agentSessions.resume")?.disabled).toBe(false);
});

it("조회 실패 후 목록이 아닌 응답이 오면 오류를 유지하고 빈 배열로 복구된 뒤에만 빈 상태를 표시한다", async () => {
  const list = vi.spyOn(client, "agentSessionList")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(null as unknown as AgentSessionRecord[])
    .mockResolvedValueOnce([]);
  await open();
  const refresh = button("agentSessions.refresh")!;
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("agentSessions.error"));
  await act(async () => refresh.click());
  expect(host.textContent).not.toContain(t("agentSessions.empty"));
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("agentSessions.error"));
  await act(async () => refresh.click());
  expect(list).toHaveBeenCalledTimes(3);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector('[role="status"]')?.textContent).toBe(t("agentSessions.empty"));
});

it.each(["resume", "forget"] as const)("%s 처리 중 같은 기록의 반대 동작을 막고 실패 후 다시 허용한다", async first => {
  vi.stubGlobal("confirm", () => true);
  client.seedAgentSessions([record(1, folder), record(2, other)]);
  let fail!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => { fail = reject; });
  const resumeAgentSession = vi.fn(async () => undefined);
  const forget = vi.spyOn(client, "agentSessionForget");
  if (first === "resume") resumeAgentSession.mockReturnValueOnce(pending);
  else forget.mockReturnValueOnce(pending);
  await open({ resumeAgentSession });
  const opposite = first === "resume" ? "forget" : "resume";
  const otherAction = first === "resume" ? forget : resumeAgentSession;
  const buttons = Array.from(host.querySelectorAll("button"))
    .filter(el => el.textContent === t("agentSessions." + opposite));
  await act(async () => button("agentSessions." + first)!.click());
  await act(async () => buttons[0].click());
  expect(otherAction).not.toHaveBeenCalled();
  expect(buttons[0].disabled).toBe(true);
  expect(buttons[1].disabled).toBe(false);
  await act(async () => fail(new Error("offline")));
  expect(buttons[0].disabled).toBe(false);
  await act(async () => buttons[0].click());
  expect(otherAction).toHaveBeenCalledOnce();
});

it("재조회 실패 후 검색창에서 이전 목록의 무결과와 조회 오류를 함께 확인하고 최신 검색어로 복구한다", async () => {
  let finish!: (records: AgentSessionRecord[]) => void;
  const list = vi.spyOn(client, "agentSessionList")
    .mockResolvedValueOnce([record(1, folder)])
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await open();
  const refresh = button("agentSessions.refresh")!;
  await act(async () => refresh.click());
  toggle().focus();
  press("Tab");
  expect(document.activeElement).toBe(search());
  const descriptions = () => search().getAttribute("aria-describedby")?.split(" ")
    .map(id => document.getElementById(id)?.textContent);
  expect.soft(descriptions()).toEqual([t("agentSessions.refreshFailed")]);
  filterSessions("sess-2");
  expect.soft(descriptions()).toEqual([t("agentSessions.refreshFailed"), t("agentSessions.noMatches")]);
  await act(async () => refresh.click());
  expect(descriptions()).toEqual([t("agentSessions.loading")]);
  for (const term of ["s", "sess-1", "sess-3"]) filterSessions(term);
  await act(async () => finish([record(1, folder), record(3, folder)]));
  expect(list).toHaveBeenCalledTimes(3);
  expect(titles()).toEqual(["Session 3"]);
  expect(search().value).toBe("sess-3");
  expect(search().hasAttribute("aria-describedby")).toBe(false);
});

it("첫 조회는 로딩만 표시하고 재조회 실패·재시도 중에는 같은 행과 검색어를 유지한다", async () => {
  let finish!: (records: AgentSessionRecord[]) => void;
  let fail!: (error: Error) => void;
  const list = vi.spyOn(client, "agentSessionList").mockImplementation(() => new Promise((resolve, reject) => {
    finish = resolve;
    fail = reject;
  }));
  await open();
  const refresh = button("agentSessions.refresh")!;
  const rows = () => [...host.querySelectorAll(".agent-session-row")];
  const status = () => host.querySelector('[role="status"]')?.textContent;
  expect(status()).toBe(t("agentSessions.loading"));
  expect(rows()).toHaveLength(0);
  await act(async () => finish(Array.from({ length: 100 }, (_, i) => record(i, folder))));
  filterSessions("sess-");
  const before = rows();
  expect(before).toHaveLength(100);
  const retained = () => rows().filter((row, i) => row === before[i]).length;
  await act(async () => refresh.click());
  expect(status()).toBe(t("agentSessions.loading"));
  expect(retained()).toBe(100);
  await act(async () => fail(new Error("offline")));
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("agentSessions.refreshFailed"));
  expect(retained()).toBe(100);
  expect(refresh.hasAttribute("aria-disabled")).toBe(false);
  await act(async () => refresh.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(retained()).toBe(100);
  await act(async () => refresh.click());
  expect(list).toHaveBeenCalledTimes(3);
  await act(async () => finish([{ ...record(0, folder), title: "Updated" }, record(100, folder)]));
  expect(titles()).toEqual(["Updated", "Session 100"]);
  expect(rows()[0] === before[0]).toBe(true);
  expect(search().value).toBe("sess-");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(status()).toBeUndefined();
});

it("최근 세션 검색에서 이동하면 같은 ID의 원격 탭보다 로컬 기록의 터미널을 연다", async () => {
  const local = useWorkbenchStore.getState().panes.pane;
  const remote = { ...local, leafId: "remote", viewId: "remote-view", hostId: "remote", workloadId: "remote-work" };
  useWorkbenchStore.setState({
    panes: { remote, pane: local },
    tabs: [
      { kind: "terminal", id: "remote-tab", title: "Remote", root: makeLeaf("remote", "remote-view", "s", "remote") },
      { kind: "terminal", id: "local-tab", title: "Local", root: makeLeaf("pane", "v", "s") },
    ],
    activeTabId: "remote-tab", focusedLeafId: "remote",
  });
  client.seedAgentSessions([{ ...record(1, folder), active: true, pty_session_id: "s" }, record(2, other)]);
  const registry = new TerminalRegistry({ createTerminal: () => { throw new Error("unexpected terminal"); } });
  const controller = new SessionController({ client, registry, platform: "darwin" });
  const attach = vi.spyOn(controller, "attachSessionAt");
  try {
    await open(controller);
    filterSessions("sess-1");
    search().focus();
    expect(press("ArrowDown")).toBe(true);
    expect(document.activeElement).toBe(button("agentSessions.goto"));
    act(() => button("agentSessions.goto")!.click());
    expect(useWorkbenchStore.getState()).toMatchObject({ activeTabId: "local-tab", focusedLeafId: "pane" });
    expect(attach).not.toHaveBeenCalled();
  } finally {
    controller.dispose();
  }
});

it("폴더 목록을 새로 고치면 그사이 종료된 대화를 같은 기록에서 이어서 열 수 있다", async () => {
  const session = record(1, folder);
  const list = vi.spyOn(client, "agentSessionList")
    .mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...session, active: true, pty_session_id: "live" }])
    .mockResolvedValueOnce([session]);
  const resumeAgentSession = vi.fn(async () => undefined);
  await open({ resumeAgentSession });
  await act(async () => toggle().click());
  expect(button("agentSessions.goto")).toBeDefined();
  const refresh = button("agentSessions.refresh");
  expect(refresh).toBeDefined();
  await act(async () => refresh!.click());
  expect(list).toHaveBeenLastCalledWith({ cwd: folder, limit: 100 });
  expect(button("agentSessions.goto")).toBeUndefined();
  expect(resumeAgentSession).not.toHaveBeenCalled();
  const resume = button("agentSessions.resume");
  expect(resume).toBeDefined();
  await act(async () => resume!.click());
  expect(resumeAgentSession).toHaveBeenCalledWith(expect.objectContaining({
    agentSessionId: session.agent_session_id, cwd: folder,
  }), { newPane: true, hostId: "local" });
});

it("세션 100건을 다시 조회하면 제목이 바뀐 행과 이름 중복이 생긴 행만 다시 그린다", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => record(i, folder));
  vi.spyOn(client, "agentSessionList").mockImplementation(async () => structuredClone(rows));
  await open();
  const resume = vi.spyOn(sessionTypes, "resumeInfoFrom");
  try {
    rows[0].title = rows[1].title;
    await act(async () => button("agentSessions.refresh")!.click());
    expect(titles().slice(0, 2)).toEqual(["Session 1", "Session 1"]);
    expect(resume.mock.calls.map(([row]) => row.id)).toEqual(["0", "1"]);
  } finally {
    resume.mockRestore();
  }
});

it("검색 중 세션 100건이 그대로면 새로고침에서 검색 필드와 중복 이름을 다시 만들지 않는다", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => record(i, folder));
  const list = vi.spyOn(client, "agentSessionList").mockImplementation(async () => structuredClone(rows));
  await open();
  filterSessions("~/my project");
  const before = titles();
  expect(before).toHaveLength(100);
  const display = vi.spyOn(agentNames, "agentDisplayName");
  const label = vi.spyOn(sessionTypes, "sessionDisplayLabel");
  const refresh = () => act(async () => button("agentSessions.refresh")!.click());
  try {
    await refresh();
    expect(list).toHaveBeenCalledTimes(2);
    expect(titles()).toEqual(before);
    expect([display.mock.calls.length, label.mock.calls.length]).toEqual([0, 0]);

    rows.reverse();
    await refresh();
    expect(titles()).toEqual([...before].reverse());
    rows[0].cwd = other;
    await refresh();
    expect(titles()).toEqual([...before].reverse().slice(1));
    expect(search().value).toBe("~/my project");
  } finally {
    display.mockRestore();
    label.mockRestore();
  }
});

it("세션 100건의 경로를 연속 검색할 때 검색용 표시 이름을 매번 변환하지 않는다", async () => {
  client.seedAgentSessions(Array.from({ length: 100 }, (_, i) => record(i, folder)));
  await open();
  const displayName = vi.spyOn(agentNames, "agentDisplayName");
  try {
    for (const term of ["~", "~/", "~/m", "~/my", "~/my p"]) {
      filterSessions(term);
      expect(titles()).toHaveLength(100);
    }
    expect(displayName.mock.calls.length).toBeLessThanOrEqual(100);
    filterSessions("~/my project 2");
    expect(titles()).toHaveLength(0);
    filterSessions("~/my project");
    expect(titles()[0]).toBe("Session 99");
  } finally {
    displayName.mockRestore();
  }
});

it("세션 100건을 표시할 때 이동만 가능한 실행 중 세션은 재개 정보를 만들지 않는다", async () => {
  client.seedAgentSessions(Array.from({ length: 100 }, (_, i) =>
    i === 0 ? record(i, folder) : { ...record(i, folder), active: true, pty_session_id: "pty-" + i },
  ));
  const resume = vi.spyOn(sessionTypes, "resumeInfoFrom");
  try {
    await open();
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".agent-session-actions button")].filter(button => !button.disabled);
    expect(buttons.filter(button => button.textContent === t("agentSessions.goto"))).toHaveLength(99);
    expect(buttons.filter(button => button.textContent === t("agentSessions.resume"))).toHaveLength(1);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ id: "0" }));
  } finally {
    resume.mockRestore();
  }
});

it("세션 100건을 숨긴 5분 동안 시각 렌더링을 멈추고 복귀 즉시 한 번 갱신한다", async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 1, 1, 39), toFake: ["Date", "setInterval", "clearInterval"] });
  const format = vi.spyOn(sessionTypes, "relativeTimeText");
  const setHidden = (hidden: boolean) => act(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  try {
    client.seedAgentSessions(Array.from({ length: 100 }, (_, i) => record(i, folder)));
    await open();
    expect(format).toHaveBeenCalledTimes(100);
    format.mockClear();
    setHidden(true);
    for (let tick = 0; tick < 10; tick++) act(() => { vi.advanceTimersByTime(30_000); });
    expect(format).toHaveBeenCalledTimes(0);
    setHidden(false);
    expect(format).toHaveBeenCalledTimes(100);
    expect(host.querySelector(".agent-session-at")?.textContent).toBe(t("agentSessions.time.minutes", { n: 5 }));
  } finally {
    Reflect.deleteProperty(document, "hidden");
    format.mockRestore();
    vi.useRealTimers();
  }
});

it("세션 100건의 상대 시각이 갱신될 때 행마다 재개 가능 여부를 다시 판정하지 않는다", async () => {
  const now = Date.UTC(2026, 0, 1, 1, 39, 40);
  vi.useFakeTimers({ now, toFake: ["Date", "setInterval", "clearInterval"] });
  const resume = vi.spyOn(sessionTypes, "resumeInfoFrom");
  try {
    client.seedAgentSessions(Array.from({ length: 100 }, (_, i) => record(i, folder)));
    await open();
    expect(resume).toHaveBeenCalledTimes(100);
    const latest = host.querySelector(".agent-session-at")!;
    expect(latest.textContent).toBe(t("agentSessions.time.now"));
    resume.mockClear();
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(latest.textContent).toBe(t("agentSessions.time.minutes", { n: 1 }));
    expect(resume).not.toHaveBeenCalled();
  } finally {
    resume.mockRestore();
    vi.useRealTimers();
  }
});

it("세션 100건에서 검색 결과가 유지되면 행의 상대 시각을 다시 계산하지 않는다", async () => {
  client.seedAgentSessions(Array.from({ length: 100 }, (_, i) => record(i, folder)));
  const format = vi.spyOn(sessionTypes, "relativeTimeText");
  try {
    await open();
    expect(titles()).toHaveLength(100);
    expect(format).toHaveBeenCalledTimes(100);
    format.mockClear();
    for (const term of ["s", "se", "ses", "sess"]) filterSessions(term);
    expect(titles()).toHaveLength(100);
    expect(format.mock.calls.length).toBe(0);
    filterSessions("sess-99");
    expect(titles()).toEqual(["Session 99"]);
    format.mockClear();
    filterSessions("");
    expect(titles()).toHaveLength(100);
    expect(format.mock.calls.length).toBeGreaterThanOrEqual(99);
  } finally {
    format.mockRestore();
  }
});

it("검색으로 첫 행만 빠지면 나머지 99행을 다시 그리지 않고 삭제 후 현재 위치로 돌아간다", async () => {
  vi.stubGlobal("confirm", () => true);
  client.seedAgentSessions(Array.from({ length: 100 }, (_, i) => record(i, i === 99 ? other : folder)));
  await open();
  expect(titles()[0]).toBe("Session 99");
  const format = vi.spyOn(sessionTypes, "relativeTimeText");
  try {
    filterSessions("my project");
    expect(titles()).toHaveLength(99);
    expect(titles()[0]).toBe("Session 98");
    expect(format).toHaveBeenCalledTimes(0);
  } finally {
    format.mockRestore();
  }
  const first = () => host.querySelector<HTMLButtonElement>(".agent-session-forget")!;
  first().focus();
  await act(async () => first().click());
  expect(titles()[0]).toBe("Session 97");
  expect(document.activeElement).toBe(first());
});

it("최근 목록을 제목·에이전트·경로·세션 ID로 좁히고 선택한 세션만 원래 경로에서 재개한다", async () => {
  client.seedAgentSessions([{ ...record(1, folder), title: "한글 작업" }, { ...record(2, other), agent: "codex" }]);
  const list = vi.spyOn(client, "agentSessionList");
  const resumeAgentSession = vi.fn(async () => undefined);
  await open({ resumeAgentSession });
  filterSessions("한글".normalize("NFD"));
  expect(titles()).toEqual(["한글 작업"]);
  filterSessions(" CODEX ");
  expect(titles()).toEqual(["Session 2"]);
  filterSessions("~/MY PROJECT");
  expect(titles()).toEqual(["한글 작업"]);
  filterSessions(other);
  expect(titles()).toEqual(["Session 2"]);
  filterSessions("sess-1");
  expect(titles()).toEqual(["한글 작업"]);
  expect(list).toHaveBeenCalledTimes(1);
  expect(resumeAgentSession).not.toHaveBeenCalled();
  await act(async () => button("agentSessions.resume")!.click());
  expect(resumeAgentSession).toHaveBeenCalledTimes(1);
  expect(resumeAgentSession).toHaveBeenCalledWith(
    expect.objectContaining({ agentSessionId: "sess-1", cwd: folder }), { newPane: true, hostId: "local" });
});

it("검색 경로 끝에 구분자를 붙여도 해당 폴더와 하위 폴더만 찾는다", async () => {
  client.seedAgentSessions([
    record(1, folder), record(2, folder + "/src"), record(3, folder + "-old"),
    record(4, "C:\\work\\api"), record(5, "C:\\work\\api-old"),
  ]);
  await open();
  for (const query of [folder + "/", "~/my project/"]) {
    filterSessions(query);
    expect(titles().sort()).toEqual(["Session 1", "Session 2"]);
  }
  filterSessions("C:\\work\\api\\");
  expect(titles()).toEqual(["Session 4"]);
});

it("Windows 세션 경로는 구분자가 달라도 전체 경로와 홈 축약 경로로 검색된다", async () => {
  useWorkbenchStore.setState({ homeDir: "C:\\Users\\dev" });
  client.seedAgentSessions([
    record(1, "C:\\Users\\dev\\work\\project"),
    record(2, "C:/Users/dev/work/other"),
    record(3, "/tmp/work\\project"),
  ]);
  await open();
  filterSessions("C:/Users/dev/work/project");
  expect.soft(titles()).toEqual(["Session 1"]);
  filterSessions("~/work/project");
  expect.soft(titles()).toEqual(["Session 1"]);
  filterSessions("~\\work\\other");
  expect.soft(titles()).toEqual(["Session 2"]);
  filterSessions("work/project");
  expect(titles()).toEqual(["Session 1"]);
});

it("네트워크 공유 세션은 UNC 경로의 구분자가 달라도 폴더 경계를 지켜 검색한다", async () => {
  useWorkbenchStore.setState({ homeDir: "\\\\server\\share" });
  client.seedAgentSessions([
    record(1, "//server/share/project"),
    record(2, "\\\\server\\share\\project\\src"),
    record(3, "//server/share/project-old"),
    record(4, "/tmp/share\\project"),
  ]);
  await open();
  for (const query of ["\\\\server\\share\\project\\", "//server/share/project/", "~\\project\\"]) {
    filterSessions(query);
    expect(titles().sort()).toEqual(["Session 1", "Session 2"]);
  }
});

it("검색창에서 Escape는 폴더 범위를 유지하면서 검색어부터 지우고 다시 누르면 닫는다", async () => {
  client.seedAgentSessions([record(1, folder), record(2, other)]);
  const opener = await openModal();
  try {
    await act(async () => toggle().click());
    const input = search();
    input.focus();
    filterSessions("sess-2");
    expect(titles()).toEqual([]);
    press("Escape", { isComposing: true });
    expect(input.value).toBe("sess-2");
    expect(press("Escape")).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("");
    expect(toggle().checked).toBe(true);
    expect(titles()).toEqual(["Session 1"]);
    press("Escape", { repeat: true });
    expect(input.isConnected).toBe(true);
    press("Escape");
    expect(input.isConnected).toBe(false);
    expect(document.activeElement).toBe(opener);
  } finally {
    opener.remove();
  }
});

it("기록 자체가 없으면 검색 초기화 대신 새로 고침으로 새 기록을 확인할 수 있다", async () => {
  client.seedAgentSessions([]);
  await open();
  expect(host.querySelector('[role="status"]')?.textContent).toBe(t("agentSessions.empty"));
  expect(button("library.clearSearch")).toBeUndefined();
  client.seedAgentSessions([record(1, folder)]);
  await act(async () => button("agentSessions.refresh")!.click());
  expect(titles()).toEqual(["Session 1"]);
});

it("폴더 전환과 새로 고침 뒤에도 검색어를 유지하고 일치하는 세션이 없으면 검색을 지울 수 있다", async () => {
  client.seedAgentSessions([record(1, folder), record(2, other)]);
  await open();
  filterSessions("sess-2");
  await act(async () => toggle().click());
  expect(search().value).toBe("sess-2");
  expect(titles()).toEqual([]);
  expect(host.querySelector('[role="status"]')?.textContent).toBe(t("agentSessions.noMatches"));
  await act(async () => button("agentSessions.refresh")!.click());
  expect(search().value).toBe("sess-2");
  expect(titles()).toEqual([]);
  const clear = button("library.clearSearch");
  expect(clear).toBeDefined();
  clear!.focus();
  act(() => clear!.click());
  expect(document.activeElement).toBe(search());
  expect(search().value).toBe("");
  expect(button("library.clearSearch")).toBeUndefined();
  expect(titles()).toEqual(["Session 1"]);
  expect(toggle().checked).toBe(true);
});

it("전체 최신 100건에서 빠진 폴더 기록을 원래 경로로 조회하고 전체 목록으로 돌아간다", async () => {
  client.seedAgentSessions([record(0, folder), ...Array.from({ length: 100 }, (_, i) => record(i + 1, other))]);
  const list = vi.spyOn(client, "agentSessionList");
  await open();
  expect(titles()).toHaveLength(100);
  expect(titles()).not.toContain("Session 0");
  expect(toggle().labels?.[0]?.textContent).toContain(t("agentSessions.onlyFolder", { path: "~/my project" }));

  await act(async () => toggle().click());
  expect(list).toHaveBeenLastCalledWith({ limit: 100, cwd: folder });
  expect(titles()).toEqual(["Session 0"]);
  await act(async () => toggle().click());
  expect(list).toHaveBeenLastCalledWith({ limit: 100 });
  expect(titles()).toHaveLength(100);
});

it("전체 목록의 늦은 응답이 현재 폴더의 빈 결과를 덮지 않는다", async () => {
  let finish!: (records: AgentSessionRecord[]) => void;
  vi.spyOn(client, "agentSessionList").mockImplementationOnce(
    () => new Promise(resolve => { finish = resolve; }),
  );
  await open();
  await act(async () => toggle().click());
  await act(async () => finish([record(1, folder), record(2, other)]));
  expect(host.querySelector('[role="status"]')?.textContent).toBe(t("agentSessions.emptyFolder"));
  expect(titles()).toEqual([]);
});

it("빈 폴더에서 전체 세션 보기를 누르면 숨겨진 검색어도 지워 전체 목록으로 돌아간다", async () => {
  client.seedAgentSessions([record(1, other), record(2, other)]);
  const list = vi.spyOn(client, "agentSessionList");
  await open();
  filterSessions("sess-3");
  await act(async () => toggle().click());
  expect(host.querySelector('[role="status"]')?.textContent).toBe(t("agentSessions.emptyFolder"));
  expect(search()).toBeNull();
  expect(titles()).toEqual([]);
  const showAll = button("agentSessions.showAllFolders");
  expect(showAll).toBeDefined();

  await act(async () => showAll!.click());
  expect(toggle().checked).toBe(false);
  expect(list).toHaveBeenLastCalledWith({ limit: 100 });
  expect(search().value).toBe("");
  expect(titles()).toEqual(["Session 2", "Session 1"]);
  expect(document.activeElement).toBe(toggle());
});

it("다른 기록의 제거가 뒤늦게 완료돼도 재개 실패 안내와 재시도할 기록을 유지한다", async () => {
  vi.stubGlobal("confirm", () => true);
  client.seedAgentSessions([record(1, folder), record(2, other)]);
  const forget = client.agentSessionForget.bind(client);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(client, "agentSessionForget").mockImplementationOnce(async params => {
    await pending;
    return forget(params);
  });
  const resumeAgentSession = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  await open({ resumeAgentSession });
  const rows = host.querySelectorAll(".agent-session-row");
  act(() => rows[0].querySelector<HTMLButtonElement>(".agent-session-forget")!.click());
  await act(async () => rows[1].querySelector<HTMLButtonElement>("button.primary")!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("terminal.resume.launchFailed"));

  await act(async () => finish());
  expect(titles()).toEqual(["Session 1"]);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("terminal.resume.launchFailed"));
  await act(async () => button("agentSessions.resume")!.click());
  expect(resumeAgentSession).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("기록 제거 실패 후 수동 갱신으로 행이 사라지면 다른 제거 버튼 대신 검색창으로 돌아간다", async () => {
  vi.stubGlobal("confirm", () => true);
  client.seedAgentSessions([record(1, folder), record(2, folder), record(3, folder)]);
  const forget = vi.spyOn(client, "agentSessionForget").mockRejectedValueOnce(new Error("offline"));
  await open();
  const buttons = host.querySelectorAll<HTMLButtonElement>(".agent-session-forget");
  buttons[0].focus();
  await act(async () => buttons[0].click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("agentSessions.forgetFailed"));
  expect(document.activeElement).toBe(buttons[0]);

  let finish!: (rows: AgentSessionRecord[]) => void;
  vi.spyOn(client, "agentSessionList").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const refresh = button("agentSessions.refresh")!;
  refresh.focus();
  await act(async () => refresh.click());
  buttons[2].focus();
  await act(async () => finish([record(3, folder), record(2, folder)]));
  expect(titles()).toEqual(["Session 3", "Session 2"]);
  expect(document.activeElement).toBe(search());
  expect(forget).toHaveBeenCalledTimes(1);
});

it("기록을 제거하는 동안 범위를 바꾸면 제거 완료 후에도 선택한 범위를 새로 읽는다", async () => {
  vi.stubGlobal("confirm", () => true);
  client.seedAgentSessions([record(1, folder), record(2, other)]);
  const list = vi.spyOn(client, "agentSessionList");
  let finish!: (result: { forgotten: boolean }) => void;
  vi.spyOn(client, "agentSessionForget").mockImplementationOnce(
    () => new Promise(resolve => { finish = resolve; }),
  );
  await open();
  const remove = host.querySelector<HTMLButtonElement>(".agent-session-forget")!;
  act(() => remove.click());
  await act(async () => toggle().click());
  list.mockClear();
  await act(async () => finish({ forgotten: true }));
  expect(list).toHaveBeenCalledTimes(1);
  expect(list).toHaveBeenCalledWith({ limit: 100, cwd: folder });
  expect(titles()).toEqual(["Session 1"]);
});

it("검색에 일치하는 마지막 기록을 제거한 뒤 Escape로 검색을 지워 남은 기록을 본다", async () => {
  vi.stubGlobal("confirm", () => true);
  client.seedAgentSessions([record(1, folder), record(2, other)]);
  const opener = await openModal();
  try {
    filterSessions("sess-2");
    const remove = host.querySelector<HTMLButtonElement>(".agent-session-forget")!;
    remove.focus();
    await act(async () => remove.click());
    expect(titles()).toEqual([]);
    expect(search().value).toBe("sess-2");
    expect(document.activeElement).toBe(search());
    press("Escape");
    expect(titles()).toEqual(["Session 1"]);
  } finally {
    opener.remove();
  }
});

it("기록 제거 후 다음 행이 재개 중이면 검색창에서 키보드 탐색을 이어간다", async () => {
  vi.stubGlobal("confirm", () => true);
  client.seedAgentSessions([record(1, folder), record(2, folder)]);
  let finish!: () => void;
  const opener = await openModal({ resumeAgentSession: () => new Promise<void>(resolve => { finish = resolve; }) });
  try {
    search().focus();
    press("ArrowDown");
    press("ArrowDown");
    await act(async () => (document.activeElement as HTMLButtonElement).click());
    expect(document.activeElement?.getAttribute("aria-busy")).toBe("true");
    press("ArrowUp");
    press("Tab");
    expect(document.activeElement).toBe(host.querySelector(".agent-session-forget"));
    await act(async () => (document.activeElement as HTMLButtonElement).click());
    expect(titles()).toEqual(["Session 1"]);
    expect(host.querySelector<HTMLButtonElement>(".agent-session-forget")?.disabled).toBe(true);
    expect(document.activeElement).toBe(search());
    press("Escape");
    expect(document.activeElement).toBe(opener);
  } finally {
    await act(async () => finish?.());
    opener.remove();
  }
});

it("기록을 제거하면 초점이 대화상자 안의 다음 행(마지막이었으면 그 위, 다 지우면 닫기)으로 옮겨 간다", async () => {
  vi.stubGlobal("confirm", () => true);
  // 지운 행의 단추와 함께 초점이 body로 빠지면 Esc가 대화상자에 닿지 않고 Tab은 뒤의 탭 막대로 샜다.
  client.seedAgentSessions([record(1, other), record(2, other), record(3, other)]);
  await open();
  const removeOf = (n: number) => host.querySelector<HTMLButtonElement>(`button[aria-label="${t("agentSessions.forgetAria", { label: "Session " + n })}"]`);
  const forget = async (n: number) => {
    act(() => removeOf(n)!.focus());
    await act(async () => removeOf(n)!.click());
  };
  expect(titles()).toEqual(["Session 3", "Session 2", "Session 1"]);
  await forget(2);
  expect(titles()).toEqual(["Session 3", "Session 1"]);
  expect(document.activeElement).toBe(removeOf(1));
  await forget(1);
  expect(document.activeElement).toBe(removeOf(3));
  await forget(3);
  expect(titles()).toEqual([]);
  expect(document.activeElement).toBe(button("agentSessions.close"));
});

it("현재 터미널이 없으면 전체 기록을 보여 준다", async () => {
  useWorkbenchStore.setState({ focusedLeafId: null });
  client.seedAgentSessions([record(1, other)]);
  await open();
  expect(toggle()).toBeNull();
  expect(titles()).toEqual(["Session 1"]);
});

it("다른 탭을 보는 동안에는 숨은 pane의 경로를 현재 폴더로 제안하지 않는다", async () => {
  client.seedAgentSessions([record(1, folder), record(2, other)]);
  useWorkbenchStore.setState((state) => ({
    tabs: [...state.tabs, { kind: "terminal", id: "other", title: "other", root: makeLeaf("other-pane", "other-view") }],
    activeTabId: "other",
  }));
  const list = vi.spyOn(client, "agentSessionList");
  await open();
  expect(toggle()).toBeNull();
  expect(titles()).toHaveLength(2);
  expect(list).toHaveBeenCalledWith({ limit: 100 });
});

it("AI 작업 탭에서는 이전 터미널의 폴더 필터를 표시하지 않는다", async () => {
  useWorkbenchStore.setState((state) => ({
    tabs: [...state.tabs, { kind: "mission", id: "mission", title: "mission", missionId: "m1" }],
    activeTabId: "mission",
  }));
  await open();
  expect(toggle()).toBeNull();
});

it("재개 대기 중인 행에서 방향키로 이동할 수 있고 다시 탐색할 때는 그 행을 건너뛴다", async () => {
  client.seedAgentSessions([record(1, folder), record(2, folder), record(3, folder)]);
  let finish!: () => void;
  const resumeAgentSession = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  await open({ resumeAgentSession });
  const [first, middle, last] = host.querySelectorAll<HTMLButtonElement>(".agent-session-actions button.primary");
  search().focus();
  press("ArrowDown");
  press("ArrowDown");
  expect(document.activeElement).toBe(middle);
  await act(async () => middle.click());
  expect(middle.getAttribute("aria-busy")).toBe("true");
  expect(press("ArrowDown")).toBe(true);
  expect(document.activeElement).toBe(last);
  press("ArrowUp");
  expect(document.activeElement).toBe(first);
  expect(resumeAgentSession).toHaveBeenCalledTimes(1);
  await act(async () => finish());
});

it("최근 세션 검색 결과를 방향키로 이동할 때 재개하거나 제거하지 않는다", async () => {
  client.seedAgentSessions([record(1, folder), record(2, folder), record(3, other)]);
  const resumeAgentSession = vi.fn();
  const forget = vi.spyOn(client, "agentSessionForget");
  await open({ resumeAgentSession });
  const input = search();
  input.focus();
  filterSessions("my project");
  const actions = host.querySelectorAll(".agent-session-actions button.primary");
  expect(actions).toHaveLength(2);
  expect(press("ArrowDown", { isComposing: true })).toBe(false);
  expect(press("ArrowDown", { shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(input);
  expect(press("ArrowDown")).toBe(true);
  expect(document.activeElement).toBe(actions[0]);
  press("ArrowDown");
  expect(document.activeElement).toBe(actions[1]);
  press("ArrowUp");
  press("ArrowUp");
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("my project");
  filterSessions("no match");
  expect(press("ArrowDown")).toBe(false);
  expect(resumeAgentSession).not.toHaveBeenCalled();
  expect(forget).not.toHaveBeenCalled();
});
