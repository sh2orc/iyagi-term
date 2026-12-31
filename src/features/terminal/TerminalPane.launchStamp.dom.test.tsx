/**
 * 확인 전 터미널의 표시(happy-dom): 데몬의 작업 통지 → 저장소 → 창 머리글.
 *
 * 데몬은 실행 명령(`… codex resume <id>`)만 보고 한 임시 식별을 요약의 `launch_stamp`로 따로 알린다
 * (crates/iyagi-termd/tests/shell_resume_stamp.rs). 그 창은 아직 AI 터미널이 아니다 — 머리글은 AI 배지 대신
 * "확인 중"만 보이고 AI 터미널 집계에도 들지 않는다. 데몬이 그 CLI를 확인해 `agent`를 실으면 AI 배지로 바뀌고,
 * 끝내 확인하지 못해 임시 식별을 내리면 두 표시 모두 없다.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { AgentStatus } from "../../generated/AgentStatus";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { DaemonClient, DaemonEvent } from "../daemon/client";
import { summarizeAgents } from "../monitor/agentSummary";
import { TerminalRegistry } from "./registry";
import { SessionController } from "./sessionController";
import { makeLeaf } from "./splitTree";
import { TerminalPane } from "./TerminalPane";

vi.mock("./TerminalView", () => ({ TerminalView: () => null }));
vi.mock("./GitBranchBadge", () => ({ GitBranchBadge: () => null }));

const CONVERSATION = "019d9f4b-0d3e-7a3f-b111-2d6f6f6f0001";

/** 실행 명령에서 읽은 임시 식별: 셸 루트 pid, 출처 `launch`. */
const stamp: AgentStatus = { agent: "codex", pid: 4242, detected_at_ms: 1, session_id: CONVERSATION, session_source: "launch" };
/** 감시가 트리에서 본 그 CLI(런처가 띄운 다른 pid). */
const confirmed: AgentStatus = { ...stamp, pid: 4250, detected_at_ms: 2 };

const summary = (change: Partial<WorkloadSummary>): WorkloadSummary => ({
  workload_id: "w-1", session_id: "s-1", mode: "shell", state: "RUNNING", priority: 1, title: "zsh", cwd: "/work",
  program: "/bin/zsh", reservation_bytes: "0", cpu_slots: 1, enforcement: "observe", root_exited: false,
  cancel_requested: false, connection: "attached", ...change,
}) as WorkloadSummary;

let host: HTMLElement;
let root: Root;
let controller: SessionController;
let previous: ReturnType<typeof useWorkbenchStore.getState>;

/** 데몬이 이 작업의 새 요약을 알린다. */
const arrive = (change: Partial<WorkloadSummary>): void => {
  act(() => controller.handleEvent({ kind: "workload.changed", payload: summary(change) } as DaemonEvent));
};
const pane = (): PaneMeta => useWorkbenchStore.getState().panes.a;
const aiBadge = (): Element | null => host.querySelector(".pane-agent-badge");
const checking = (): Element | null => host.querySelector(".pane-launch-stamp");
/** AI가 확인되기 전의 알림 영역(비어 있거나 확인 전 표시를 싣는다). 글보다 먼저 있어야 낭독기가 그 변화를 읽는다. */
const live = (): Element | null => host.querySelector('.pane-launch-stamp-live[role="status"]');
/** 방금 끝난 AI를 알리는 글(화면에는 그리지 않는다). */
const ended = (): Element | null => host.querySelector(".pane-agent-ended");
/** 상태 줄·탭이 세는 AI 터미널 수. */
const aiTerminals = (): number => summarizeAgents(Object.values(useWorkbenchStore.getState().panes), new Set()).total;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a", "s-1") }],
    panes: {
      a: {
        leafId: "a", viewId: "view-a", sessionId: "s-1", workloadId: "w-1", title: "zsh", cwd: "/work",
        phase: "live", error: null, usage: null, flowBlocked: false,
      },
    },
    activeTabId: "tab-1", focusedLeafId: "a", page: "terminal", modal: null, workloads: [], queue: [], revision: 0,
  });
  controller = new SessionController({
    client: { events: { subscribe: () => ({ dispose: () => undefined }) } } as unknown as DaemonClient,
    registry: new TerminalRegistry({
      createTerminal: () => { throw new Error("no terminal in this test"); },
      createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
    }),
    platform: "darwin",
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root.render(
    <ControllerContext.Provider value={controller}>
      <TerminalPane leafId="a" />
    </ControllerContext.Provider>,
  ));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  controller.dispose();
  useWorkbenchStore.setState(previous, true);
  vi.unstubAllGlobals();
});

it("확인 전에는 AI 배지 없이 '확인 중'만 보이고, 데몬이 그 CLI를 확인하면 AI 배지로 바뀐다", () => {
  // 알림 영역은 표시가 뜨기 전부터 비어 있다.
  const region = live();
  expect(region?.textContent).toBe("");
  arrive({ launch_stamp: stamp });
  // 확인 전: AI 터미널로 그리지도 세지도 않는다.
  expect(aiBadge()).toBeNull();
  expect(host.querySelector(".pane-agent-marker")).toBeNull();
  expect(pane().agent ?? null).toBeNull();
  expect(aiTerminals()).toBe(0);
  // 대신 무엇을 기다리는지 보인다 — AI 배지의 클래스(색·아이콘)를 빌리지 않는다.
  expect(checking()?.textContent).toBe(t("terminal.agent.checking", { name: "Codex" }));
  expect(checking()?.className).toBe("pane-launch-stamp");
  expect(checking()?.getAttribute("title")).toBe(t("terminal.agent.checkingTooltip", { name: "Codex" }));
  // 표시는 미리 있던 그 알림 영역 안에 들어온다 — 영역이 글과 함께 새로 생기지 않는다(표시 자체는 영역이 아니다).
  expect(checking()?.parentElement).toBe(region);
  expect(live()).toBe(region);
  expect(checking()?.hasAttribute("role")).toBe(false);
  // 다른 CLI로 바뀌어도 같은 영역의 글만 바뀐다.
  arrive({ launch_stamp: { ...stamp, agent: "claude" } });
  expect(live()).toBe(region);
  expect(region?.textContent).toBe(t("terminal.agent.checking", { name: "Claude Code" }));
  arrive({ launch_stamp: stamp });

  // 확인: 데몬이 임시 식별을 내리고 `agent`를 싣는다.
  arrive({ agent: confirmed });
  expect(checking()).toBeNull();
  expect(aiBadge()?.classList.contains("agent-codex")).toBe(true);
  expect(aiBadge()?.textContent).toContain("Codex");
  // AI 배지도 새 영역이 아니다 — "확인 중"을 읽던 그 영역의 글이 바뀐 것이다.
  expect(aiBadge()).toBe(region);
  expect(aiBadge()?.getAttribute("role")).toBe("status");
  expect(pane().agent).toMatchObject({ agent: "codex", pid: 4250, session_id: CONVERSATION });
  expect(aiTerminals()).toBe(1);
});

it("끝내 확인되지 않으면 표시를 내리고 AI 터미널로 남지 않는다", () => {
  const region = live();
  arrive({ launch_stamp: stamp });
  expect(checking()).not.toBeNull();

  // 데몬이 유예가 지나도 그 CLI를 보지 못해 임시 식별을 내린다.
  arrive({});
  expect(checking()).toBeNull();
  // 알림 영역은 비운 채 남는다 — 다음 표시도 같은 영역이 읽는다.
  expect(live()).toBe(region);
  expect(region?.textContent).toBe("");
  expect(aiBadge()).toBeNull();
  expect(pane().agent ?? null).toBeNull();
  expect(aiTerminals()).toBe(0);
});

it("확인 중 없이 바로 감지된 AI도 미리 있던 알림 영역에 들어오고, AI가 끝나면 같은 영역이 끝났다고 알린다", () => {
  const region = live();
  expect(region?.textContent).toBe("");
  expect(ended()).toBeNull();

  arrive({ agent: confirmed });
  expect(aiBadge()).toBe(region);
  expect(aiBadge()?.getAttribute("role")).toBe("status");
  expect(aiBadge()?.textContent).toContain("Codex");
  // 모델이 바뀌어도 같은 영역의 글만 바뀐다.
  arrive({ agent: { ...confirmed, model: "gpt-5.2" } });
  expect(aiBadge()).toBe(region);

  // 그 CLI만 끝났다(터미널은 살아 있다): 영역은 남고 AI 배지의 모양과 풍선말을 내린다. 글이 지워지는 것은 낭독되지
  // 않으므로, 같은 영역에 끝났다는 글이 들어온다 — 그 글뿐이다.
  arrive({});
  expect(aiBadge()).toBeNull();
  expect(live()).toBe(region);
  expect(region?.hasAttribute("title")).toBe(false);
  expect(ended()?.parentElement).toBe(region);
  expect(region?.textContent).toBe(t("terminal.agent.ended", { name: "Codex" }));
  expect(pane().agent ?? null).toBeNull();
  expect(aiTerminals()).toBe(0);
  // 다음 AI도 같은 영역이 읽고, 끝났다는 글은 물러난다.
  arrive({ agent: { ...confirmed, agent: "claude" } });
  expect(aiBadge()).toBe(region);
  expect(aiBadge()?.textContent).toContain("Claude Code");
  expect(ended()).toBeNull();
});

it("끝났다는 글은 다음 표시가 오거나 터미널이 끝나면 물러나고, 지난 AI를 다시 알리지 않는다", () => {
  const region = live();
  arrive({ agent: confirmed });
  arrive({});
  expect(ended()).not.toBeNull();

  // 다음 실행이 확인을 기다린다: "확인 중"만 싣는다. 끝내 확인되지 못해도 앞서 끝난 AI를 다시 알리지 않는다.
  arrive({ launch_stamp: { ...stamp, agent: "claude" } });
  expect(region?.textContent).toBe(t("terminal.agent.checking", { name: "Claude Code" }));
  arrive({});
  expect(region?.textContent).toBe("");

  // 터미널이 끝났다: 그것은 종료 화면이 알린다 — AI가 먼저 끝났든 함께 끝났든 머리글은 따로 알리지 않는다.
  arrive({ agent: confirmed });
  arrive({});
  expect(ended()).not.toBeNull();
  act(() => useWorkbenchStore.setState({ panes: { a: { ...pane(), phase: "exited" } } }));
  expect(region?.textContent).toBe("");
  act(() => useWorkbenchStore.setState({ panes: { a: { ...pane(), phase: "live" } } }));
  arrive({ agent: confirmed });
  act(() => useWorkbenchStore.setState({ panes: { a: { ...pane(), phase: "exited", agent: null } } }));
  expect(aiBadge()).toBeNull();
  expect(live()).toBe(region);
  expect(region?.textContent).toBe("");
  // 같은 창에서 다시 시작해도 지난 AI를 알리지 않는다.
  act(() => useWorkbenchStore.setState({ panes: { a: { ...pane(), phase: "live" } } }));
  expect(region?.textContent).toBe("");
});

it("끝난 창과 다른 호스트의 같은 작업 ID에는 '확인 중'을 보이지 않는다", () => {
  arrive({ launch_stamp: stamp });
  act(() => useWorkbenchStore.setState({ panes: { a: { ...pane(), phase: "exited" } } }));
  expect(checking()).toBeNull();

  act(() => useWorkbenchStore.setState({ panes: { a: { ...pane(), phase: "live", hostId: "other-host" } } }));
  expect(checking()).toBeNull();
  act(() => useWorkbenchStore.setState({ panes: { a: { ...pane(), hostId: undefined } } }));
  expect(checking()).not.toBeNull();
});
