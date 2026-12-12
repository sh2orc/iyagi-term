import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { MockDaemonClient } from "../daemon/mockClient";
import type { SessionController } from "../terminal/sessionController";
import { makeLeaf } from "../terminal/splitTree";
import { AgentSessionsDialog } from "./AgentSessionsDialog";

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
const button = (key: string) => Array.from(host.querySelectorAll("button")).find(el => el.textContent === t(key));

it("첫 조회 실패 뒤 같은 창에서 목록을 새로 고치고, 응답 대기 중에는 재요청하지 않는다", async () => {
  useWorkbenchStore.setState({ focusedLeafId: null });
  let finish!: (records: AgentSessionRecord[]) => void;
  const list = vi.spyOn(client, "agentSessionList").mockRejectedValueOnce(new Error("disconnected"))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await open();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("agentSessions.error"));
  const refresh = button("agentSessions.refresh");
  expect(refresh).toBeDefined();
  refresh!.focus();
  await act(async () => refresh!.click());
  expect(host.querySelector('[role="status"]')?.textContent).toBe(t("agentSessions.loading"));
  await act(async () => refresh!.click());
  expect(list).toHaveBeenCalledTimes(2);
  await act(async () => finish([record(1, folder)]));
  expect(titles()).toEqual(["Session 1"]);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(document.activeElement).toBe(refresh);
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
  }), { newPane: true });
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

it("기록을 제거하는 동안 범위를 바꾸면 제거 완료 후에도 선택한 범위를 새로 읽는다", async () => {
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

it("기록을 제거하면 초점이 대화상자 안의 다음 행(마지막이었으면 그 위, 다 지우면 닫기)으로 옮겨 간다", async () => {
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
