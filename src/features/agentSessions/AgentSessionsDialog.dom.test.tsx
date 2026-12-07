import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { MockDaemonClient } from "../daemon/mockClient";
import type { SessionController } from "../terminal/sessionController";
import { AgentSessionsDialog } from "./AgentSessionsDialog";

const home = "/home/dev";
const folder = home + "/my project";
const other = home + "/other";
let root: Root;
let host: HTMLElement;
let client: MockDaemonClient;

function record(id: number, cwd: string): AgentSessionRecord {
  const at = new Date(Date.UTC(2026, 0, 1) + id * 60_000).toISOString();
  return {
    id: String(id), workload_id: "w-" + id, agent: "claude", agent_session_id: "sess-" + id,
    title: "Session " + id, cwd, source: "registry", active: false, first_seen_at: at, last_seen_at: at,
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useWorkbenchStore.setState({
    homeDir: home, focusedLeafId: "pane",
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
  useWorkbenchStore.setState({ homeDir: null, focusedLeafId: null, panes: {} });
  vi.unstubAllGlobals();
});

async function open() {
  await act(async () => root.render(
    <ControllerContext.Provider value={{} as SessionController}>
      <AgentSessionsDialog client={client} />
    </ControllerContext.Provider>,
  ));
}

const toggle = () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
const titles = () => Array.from(host.querySelectorAll(".agent-session-label"), (el) => el.textContent);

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
  const remove = host.querySelector<HTMLButtonElement>('button[aria-label]')!;
  act(() => remove.click());
  await act(async () => toggle().click());
  list.mockClear();
  await act(async () => finish({ forgotten: true }));
  expect(list).toHaveBeenCalledTimes(1);
  expect(list).toHaveBeenCalledWith({ limit: 100, cwd: folder });
  expect(titles()).toEqual(["Session 1"]);
});

it("현재 터미널이 없으면 전체 기록을 보여 준다", async () => {
  useWorkbenchStore.setState({ focusedLeafId: null });
  client.seedAgentSessions([record(1, other)]);
  await open();
  expect(toggle()).toBeNull();
  expect(titles()).toEqual(["Session 1"]);
});
