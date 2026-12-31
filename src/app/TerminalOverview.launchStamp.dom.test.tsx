/**
 * 터미널 관제 카드의 확인 전 표시(happy-dom). 데몬이 실행 명령만 보고 한 임시 식별(`launch_stamp`)은 AI 터미널이
 * 아니다 — 카드의 CLI 칸은 "AI CLI 미감지"로 남고(검색·단추 이름도 그대로), 그 아래에 "확인 중"만 덧붙는다. 확인되면
 * CLI 칸이 그 CLI로 바뀌고 표시를 내리며, 끝내 확인되지 않으면 표시만 내린다. 관제의 카드 목록은 임시 식별만 바뀐
 * 통지로는 다시 만들어지지 않으므로, 표시가 스스로 내려가는지도 여기서 지킨다.
 *
 * 카드에서 초점을 받는 것은 이동 단추뿐이다. 단추 이름은 "AI CLI 미감지"라고만 하므로, 보이는 "확인 중"은 단추의
 * 설명(aria-describedby)에 실려야 화면 낭독기로 카드를 오갈 때도 들린다.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { makeLeaf } from "../features/terminal/splitTree";
import type { AgentStatus } from "../generated/AgentStatus";
import type { WorkloadSummary } from "../generated/WorkloadSummary";
import { t } from "../i18n";
import { useWorkbenchStore as store, type PaneMeta } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { TerminalOverview } from "./TerminalOverview";

const initial = store.getState();
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

const stamp: AgentStatus = { agent: "codex", pid: 4242, detected_at_ms: 1, session_id: "conversation-1", session_source: "launch" };
const confirmed: AgentStatus = { ...stamp, pid: 4250, detected_at_ms: 2 };

/** 데몬이 작업 요약을 알린다. `id`가 창에 붙은 작업이면 그 창의 카드에, 아니면 창 없는 세션의 카드에 닿는다. */
const arrive = (id: string, change: Partial<WorkloadSummary>): void => {
  act(() => store.getState().upsertWorkload({
    workload_id: `workload-${id}`, session_id: `session-${id}`, mode: "shell", state: "RUNNING", title: id, cwd: "/work",
    program: "/bin/zsh", ...change,
  } as WorkloadSummary));
};

function card(title: string) {
  const found = [...host.querySelectorAll("article")].find(item => item.querySelector("h3")!.textContent === title)!;
  const button = found.querySelector("button")!;
  return {
    cli: found.querySelector("b")!.textContent,
    state: found.querySelector("[data-phase]")!.textContent,
    checking: found.querySelector(".terminal-overview-checking"),
    action: button.getAttribute("aria-label")!,
    // 단추의 설명: aria-describedby가 가리키는 글을 순서대로. 가리키는 곳이 없으면(끊긴 참조) 여기서 실패한다.
    described: button.getAttribute("aria-describedby")!.split(" ").map(id => document.getElementById(id)!.textContent).join(" "),
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const pane: PaneMeta = {
    leafId: "run", viewId: "view-run", title: "run", phase: "live", sessionId: "session-run", workloadId: "workload-run",
    cwd: null, error: null, usage: null, flowBlocked: false,
  };
  store.setState({
    tabs: [{ kind: "terminal", id: "tab-run", title: "Tab", root: makeLeaf("run", "view-run") }],
    panes: { run: pane }, activeTabId: "tab-run", focusedLeafId: "run", page: "terminal",
  });
  act(() => root.render(<ControllerContext.Provider value={{} as SessionController}>
    <TerminalOverview />
  </ControllerContext.Provider>));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  store.setState(initial, true);
  vi.unstubAllGlobals();
});

it("확인 전의 카드는 CLI를 'AI CLI 미감지'로 두고 '확인 중'만 덧붙이며, 확인되면 그 CLI로 바뀐다", () => {
  arrive("run", { launch_stamp: stamp });
  const before = card("run");
  expect(before.cli).toBe(t("terminalOverview.unknown"));
  expect(before.checking?.textContent).toBe(t("terminal.agent.checking", { name: "Codex" }));
  expect(before.checking?.getAttribute("title")).toBe(t("terminal.agent.checkingTooltip", { name: "Codex" }));
  // 목록 낭독을 늘리지 않는다 — 알림 영역이 아니다.
  expect(before.checking?.hasAttribute("role")).toBe(false);
  // 단추 이름(동작 · 그룹 · 제목 · CLI)은 확정된 CLI만 싣는다.
  expect(before.action).toContain(t("terminalOverview.unknown"));
  expect(before.action).not.toContain("Codex");
  // 단추에 초점이 오면 상태 뒤에 "확인 중"이 설명으로 읽힌다.
  expect(before.described).toBe(`${before.state} ${t("terminal.agent.checking", { name: "Codex" })}`);

  arrive("run", { agent: confirmed });
  const after = card("run");
  expect(after.cli).toBe("Codex");
  expect(after.checking).toBeNull();
  expect(after.action).toContain("Codex");
  expect(after.described).toBe(after.state);
});

it("끝내 확인되지 않아 임시 식별만 내려가도 '확인 중'이 남지 않는다", () => {
  arrive("run", { launch_stamp: stamp });
  expect(card("run").checking).not.toBeNull();

  // 임시 식별만 바뀐 통지 — 카드 목록은 다시 만들어지지 않는다.
  arrive("run", {});
  expect(card("run").checking).toBeNull();
  expect(card("run").cli).toBe(t("terminalOverview.unknown"));
  expect(card("run").described).toBe(card("run").state);
});

it("창이 없는 세션의 카드에도 확인 전이면 '확인 중'을 보이고, 끝난 창에는 보이지 않는다", () => {
  arrive("loose", { launch_stamp: stamp });
  expect(card("loose").cli).toBe(t("terminalOverview.unknown"));
  expect(card("loose").checking?.textContent).toBe(t("terminal.agent.checking", { name: "Codex" }));
  expect(card("loose").described).toBe(`${card("loose").state} ${t("terminal.agent.checking", { name: "Codex" })}`);
  arrive("loose", {});
  expect(card("loose").checking).toBeNull();
  expect(card("loose").described).toBe(card("loose").state);

  arrive("run", { launch_stamp: stamp });
  act(() => store.setState({ panes: { run: { ...store.getState().panes.run, phase: "exited" } } }));
  expect(card("run").checking).toBeNull();
  expect(card("run").described).toBe(card("run").state);
});
