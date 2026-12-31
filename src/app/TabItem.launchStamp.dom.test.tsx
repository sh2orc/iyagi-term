/**
 * 탭의 확인 전 표시(happy-dom). 데몬이 실행 명령만 보고 한 임시 식별(`launch_stamp`)은 AI 터미널이 아니다 — 탭은
 * AI 아이콘·색·활동 점을 붙이지 않고, 보고 있지 않은 탭에만 "확인 중"을 대기·종료 배지와 같은 자리에 둔다(보고 있는
 * 탭은 창 머리글이 알린다). 확인되면 표시를 내리고 AI 탭으로 바뀌며, 끝내 확인되지 않으면 표시만 내린다.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { summarizeAgents } from "../features/monitor/agentSummary";
import { makeLeaf } from "../features/terminal/splitTree";
import type { AgentStatus } from "../generated/AgentStatus";
import type { WorkloadSummary } from "../generated/WorkloadSummary";
import { t, useI18nStore } from "../i18n";
import { useWorkbenchStore as store, type PaneMeta, type TabState } from "../store/workbenchStore";
import { LiveTabItem } from "./TabItem";

const initial = store.getState();
const noop = () => {};
let host: HTMLElement;
let root: Root;

const stamp: AgentStatus = { agent: "codex", pid: 4242, detected_at_ms: 1, session_id: "conversation-1", session_source: "launch" };
const confirmed: AgentStatus = { ...stamp, pid: 4250, detected_at_ms: 2 };

const pane = (id: string): PaneMeta => ({
  leafId: id, viewId: `view-${id}`, sessionId: `session-${id}`, workloadId: `workload-${id}`,
  title: id, cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
});

/** 데몬이 이 창의 작업 요약을 알린다. */
const arrive = (id: string, change: Partial<WorkloadSummary>): void => {
  act(() => store.getState().upsertWorkload({
    workload_id: `workload-${id}`, session_id: `session-${id}`, mode: "shell", state: "RUNNING", title: id, cwd: "/work",
    program: "/bin/zsh", ...change,
  } as WorkloadSummary));
};

const tabOf = (id: string): Element => host.querySelector(`[data-tab-id="${id}"]`)!;
const checking = (id: string): Element | null => tabOf(id).querySelector(".tab-badge-checking");
const aiTerminals = (): number => summarizeAgents(Object.values(store.getState().panes), new Set()).total;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const panes = [pane("seen"), pane("other")];
  store.setState({
    tabs: panes.map((p): TabState => ({ id: p.leafId, title: p.title, kind: "terminal", root: makeLeaf(p.leafId, p.viewId, p.sessionId) })),
    panes: Object.fromEntries(panes.map(p => [p.leafId, p])),
    activeTabId: "seen", focusedLeafId: "seen",
  });
  host = document.body.appendChild(document.createElement("nav"));
  root = createRoot(host);
  function Tabs() {
    const tabs = store(s => s.tabs);
    const activeTabId = store(s => s.activeTabId);
    return tabs.map((tab, i) => (
      <LiveTabItem key={tab.id} tab={tab} index={i} tabCount={tabs.length} active={tab.id === activeTabId} renaming={false}
        onSelect={noop} onClose={noop} onCloseAll={noop} onRenameStart={noop} onRenameCommit={noop} onRenameCancel={noop} />
    ));
  }
  act(() => root.render(<Tabs />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  store.setState(initial, true);
  vi.unstubAllGlobals();
});

it("확인 전의 탭은 AI 탭으로 그리지 않고 '확인 중'만 붙이며, 확인되면 AI 탭으로 바뀐다", () => {
  arrive("other", { launch_stamp: stamp });
  const badge = checking("other")!;
  expect(badge.textContent).toBe(t("terminal.agent.checkingTab", { name: "Codex" }));
  expect(badge.getAttribute("role")).toBe("status");
  expect(badge.getAttribute("title")).toBe(t("terminal.agent.checkingTooltip", { name: "Codex" }));
  // 탭 이름(제목과 상태)에 들어 읽힌다.
  expect(badge.closest("[id]")?.id).toContain("tablabel");
  // AI 탭의 표시는 하나도 붙지 않고, AI 터미널로 세지도 않는다.
  expect(tabOf("other").querySelector(".tab-title")!.className).toBe("tab-title");
  expect(tabOf("other").querySelector(".tab-agent-marker, .agent-icon, svg")).toBeNull();
  expect(aiTerminals()).toBe(0);

  // 확인: 데몬이 임시 식별을 내리고 `agent`를 싣는다(컨트롤러가 창에 옮겨 적는다).
  arrive("other", { agent: confirmed });
  act(() => store.getState().paneAgent("other", confirmed));
  expect(checking("other")).toBeNull();
  expect(tabOf("other").querySelector(".tab-title")!.classList.contains("agent-codex")).toBe(true);
  expect(aiTerminals()).toBe(1);
});

it("끝내 확인되지 않으면 표시만 내리고, 보고 있는 탭에는 처음부터 두지 않는다", () => {
  arrive("other", { launch_stamp: stamp });
  arrive("seen", { launch_stamp: stamp });
  expect(checking("other")).not.toBeNull();
  // 보고 있는 탭은 창 머리글이 알린다 — 대기·종료 배지와 같다.
  expect(checking("seen")).toBeNull();

  arrive("other", {});
  expect(checking("other")).toBeNull();
  expect(tabOf("other").querySelector(".tab-title")!.className).toBe("tab-title");
  expect(aiTerminals()).toBe(0);

  // 다른 탭으로 옮겨 가면 아직 확인 전인 탭에 표시가 붙는다.
  act(() => store.setState({ activeTabId: "other", focusedLeafId: "other" }));
  expect(checking("seen")).not.toBeNull();
});

// 탭 배지는 90px에서 말줄임된다 — 상태가 문구 끝에 있으면("Claude Code 확인 중…") 긴 이름에서 상태가 잘린다.
// 실제 폭은 tests/terminal-ui/tab-launch-stamp.spec.ts가 두 엔진에서 잰다.
it.each([["ko", "확인 중"], ["en", "Checking"]] as const)("탭의 문구(%s)는 상태로 시작하고 CLI 이름은 그 뒤에 둔다", (language, state) => {
  const previous = useI18nStore.getState().language;
  try {
    act(() => useI18nStore.setState({ language }));
    arrive("other", { launch_stamp: { ...stamp, agent: "claude" } });
    const badge = checking("other")!;
    expect(badge.textContent!.startsWith(state)).toBe(true);
    expect(badge.textContent).toContain("Claude Code");
    expect(badge.getAttribute("title")).toBe(t("terminal.agent.checkingTooltip", { name: "Claude Code" }));
  } finally {
    act(() => useI18nStore.setState({ language: previous }));
  }
});
