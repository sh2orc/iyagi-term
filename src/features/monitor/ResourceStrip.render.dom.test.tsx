/**
 * 상태 표시줄 다시 그리기(happy-dom): 표시줄이 panes에서 읽는 것은 에이전트 감지뿐이다.
 * 에이전트가 작업 중이면 제목이 초당 ~1회 스피너 프레임으로 바뀌는데(2026-12-07 실측), 그때마다
 * panes 객체가 바뀌어 표시줄이 함께 다시 그려졌다 — 감지가 같으면 다시 그리지 않는다.
 * 실제 엔진에서는 초당 오는 자원 표본(host) 때문에 표시줄이 이미 초당 한 번 그려진다.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t, useI18nStore } from "../../i18n";
import type { AgentStatus } from "../../generated/AgentStatus";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { SessionController } from "../terminal/sessionController";
import { makeLeaf } from "../terminal/splitTree";
import { clearTerminalActivity, markTerminalActivity } from "../terminal/activity";
import { ResourceStrip } from "./ResourceStrip";

const probe = vi.hoisted(() => ({ renders: 0 }));
// 표시줄 안에서 늘 그려지는 자식 — 표시줄의 렌더 수를 센다.
vi.mock("../subscriptions/SubscriptionUsageIndicator", () => ({
  SubscriptionUsageIndicator: () => { probe.renders += 1; return null; },
}));

let root: Root | null = null;
let host: HTMLElement | null = null;

const FRAME_A = "\u25d0"; // ◐
const FRAME_B = "\u25d1"; // ◑
const claude = { agent: "claude", pid: 7, detected_at_ms: 1 } as AgentStatus;
const pane = (title: string): PaneMeta => ({
  leafId: "a", viewId: "view-a", sessionId: "sess-a", workloadId: "wl-a", title, cwd: "/work", phase: "live",
  error: null, usage: null, flowBlocked: false, agent: claude,
} as PaneMeta);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  probe.renders = 0;
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a", "sess-a") }],
    panes: { a: pane(`${FRAME_A} Build the importer`) },
    activeTabId: "tab-1",
    focusedLeafId: "a",
    page: "terminal",
    modal: null,
    queueDrawerOpen: false,
    graphDrawerOpen: false,
    workloads: [],
    queue: [],
    host: null,
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(
    <ControllerContext.Provider value={{} as SessionController}>
      <ResourceStrip />
    </ControllerContext.Provider>,
  ));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  useWorkbenchStore.setState({ panes: {}, tabs: [], focusedLeafId: null, workloadMemory: {} });
  vi.unstubAllGlobals();
});

const managed = (): HTMLElement => host!.querySelector<HTMLElement>(".strip-managed")!;

it("스피너 프레임만 바뀌면(panes 객체는 바뀌어도) 에이전트 감지가 같아 다시 그리지 않는다", () => {
  const renders = probe.renders;
  const text = managed().textContent;
  expect(text).toBe("AI 1");
  expect(managed().title).toContain("Claude Code 1");
  for (const frame of [FRAME_B, FRAME_A, FRAME_B]) {
    act(() => { useWorkbenchStore.getState().paneTerminalTitle("a", `${frame} Build the importer`); });
    expect(probe.renders, JSON.stringify(frame)).toBe(renders);
    expect(managed().textContent).toBe(text);
  }
});

it("제목만 바뀔 때는 작업 목록을 다시 읽지 않고 새 목록의 표시값이 달라질 때만 그린다", () => {
  let reads = 0;
  const workloads = Array.from({ length: 100 }, (_, index) => ({
    workload_id: String(index),
    get mode() { reads++; return "managed" as const; },
    state: "RUNNING",
    heavy_task: "cargo",
  } as WorkloadSummary));
  act(() => useWorkbenchStore.setState({ workloads }));
  expect(managed().title).toContain(t("monitor.strip.managed", { running: 100, queued: 0 }));
  expect(managed().title).toContain("cargo");
  const renders = probe.renders;
  reads = 0;
  for (let i = 0; i < 10; i++) {
    act(() => useWorkbenchStore.getState().paneTerminalTitle("a", "Build " + i));
  }
  expect(reads).toBe(0);
  act(() => useWorkbenchStore.setState({ workloads: [...workloads] }));
  expect(reads).toBe(100);
  expect(probe.renders).toBe(renders);
  act(() => useWorkbenchStore.setState({ workloads: [] }));
  expect(probe.renders).toBe(renders + 1);
  expect(managed().title).not.toContain("cargo");
  expect(managed().title).not.toContain(t("monitor.strip.managed", { running: 100, queued: 0 }));
});

it("에이전트 감지가 바뀌면 다시 그린다", () => {
  const renders = probe.renders;
  act(() => { useWorkbenchStore.getState().paneAgent("a", null); });
  expect(probe.renders).toBe(renders + 1);
  expect(managed().textContent).toBe("AI 0");
  expect(managed().title).toContain(t("monitor.strip.noAgents"));
});

// 활동은 다른 스토어(useTerminalActivity)에서 온다 — 요약을 panes 하나의 구독 안에서 계하게
// 바꿨으므로, 그쪽이 바뀔 때도 표시줄이 따라 그려져야 한다.
it("자체 상태를 알리지 않는 에이전트(Codex)는 출력 활동으로 '작업 중'을 따라간다", () => {
  const codex = { agent: "codex", pid: 8, detected_at_ms: 1 } as AgentStatus;
  act(() => { useWorkbenchStore.getState().paneAgent("a", codex); });
  expect(managed().querySelector(".strip-agents-working")).toBeNull();
  act(() => { markTerminalActivity("sess-a"); });
  expect(managed().querySelector(".strip-agents-working")?.textContent).toBe("▶1");
  expect(managed().title).toContain(t("monitor.strip.agentsWorking", { n: 1 }));
  act(() => { clearTerminalActivity("sess-a"); });
  expect(managed().querySelector(".strip-agents-working")).toBeNull();
});

it("에이전트가 사라졌다가 돌아오면 표시도 따라 돌아온다", () => {
  act(() => { useWorkbenchStore.getState().paneAgent("a", null); });
  act(() => { useWorkbenchStore.getState().paneAgent("a", claude); });
  expect(managed().textContent).toBe("AI 1");
  expect(managed().title).toContain("Claude Code 1");
});

it("고정된 CPU 슬롯 대기 안내는 다른 상태가 바뀌어도 전체 작업을 조회하지 않는다", () => {
  let reads = 0;
  const workloads = Array.from({ length: 1000 }, (_, i): WorkloadSummary => ({
    get workload_id() { reads++; return String(i); },
    title: "build", cwd: "/work", program: "make", mode: "managed", state: i ? "RUNNING" : "QUEUED",
    priority: 1, cpu_slots: 1, reservation_bytes: "0", enforcement: "observe",
    root_exited: false, cancel_requested: false, connection: "detached", relief: { kind: "NONE" },
    protected: false, guard: { kind: "NONE" },
  }));
  const entry = { workload_id: "0", request_id: "r", priority: 1, effective_priority: 1, queued_at_ms: 1 };
  act(() => useWorkbenchStore.setState({ workloads, queue: [{ ...entry, wait_reason: "WAIT_CPU_SLOTS" }] }));
  expect(managed().title).toContain(t("monitor.queue.cpuSlots"));
  reads = 0;
  for (let i = 0; i < 10; i++) {
    act(() => useWorkbenchStore.getState().paneTerminalTitle("a", `build ${i}`));
  }
  expect(reads).toBe(0);
  act(() => useWorkbenchStore.setState({ queue: [{ ...entry, wait_reason: "WAIT_CONCURRENCY" }] }));
  expect(managed().title).toContain(t("monitor.queue.concurrency", { count: 999 }));
});

it("작업 대기열 단추에서 에이전트·대기·일시정지 상태와 패널 열림을 읽을 수 있다", () => {
  const workload: WorkloadSummary = {
    workload_id: "w1", session_id: "sess-a", title: "build", cwd: "/work", program: "make",
    mode: "managed", state: "RUNNING", priority: 1, cpu_slots: 1, reservation_bytes: "0", enforcement: "observe",
    root_exited: false, cancel_requested: false, connection: "attached", relief: { kind: "NONE" }, protected: false,
    guard: { kind: "SUSPENDED", since_ms: "1", reason: "manual", manual: true, partial: false },
  };
  act(() => {
    useWorkbenchStore.getState().paneAgent("a", { ...claude, session_status: "waiting" });
    useWorkbenchStore.setState({
      workloads: [workload],
      queue: [{ workload_id: "w2", request_id: "r2", priority: 1, effective_priority: 1, queued_at_ms: 1 }],
    });
  });
  expect(managed().getAttribute("aria-label")).toBe(t("monitor.strip.openQueue"));
  expect(managed().querySelector(".strip-agents-waiting")?.textContent).toBe("!1");
  const description = document.getElementById(managed().getAttribute("aria-describedby") ?? "")?.textContent ?? "";
  expect(managed().title).toContain(description);
  expect(description).toContain("Claude Code 1");
  expect(description).toContain(t("monitor.strip.agentsWaiting", { n: 1 }));
  expect(description).toContain(t("monitor.strip.managed", { running: 1, queued: 1 }));
  expect(description).toContain(t("monitor.strip.suspended", { n: 1 }));
  expect(managed().getAttribute("aria-expanded")).toBe("false");
  act(() => managed().click());
  expect(managed().getAttribute("aria-expanded")).toBe("true");
});

it("자원 수치 단추는 그래프의 펼침 상태와 다음 동작을 알리고 다시 누르면 닫는다", () => {
  // 예전에는 열기만 해서, 초점이 터미널에 있으면 패널의 작은 "×"로만 닫을 수 있었다.
  // 닫히면 초점 복귀 훅이 컨트롤러를 부른다 — 그 자리만 채운다.
  const controller = { focusPaneTerminal: vi.fn() } as unknown as SessionController;
  act(() => root!.render(
    <ControllerContext.Provider value={controller}>
      <ResourceStrip />
    </ControllerContext.Provider>,
  ));
  const metrics = host!.querySelector<HTMLButtonElement>(".strip-metrics")!;
  act(() => metrics.click());
  expect(useWorkbenchStore.getState().graphDrawerOpen).toBe(true);
  expect(metrics.getAttribute("aria-label")).toBe(t("monitor.graph.close"));
  expect(metrics.getAttribute("aria-expanded")).toBe("true");
  act(() => metrics.click());
  expect(useWorkbenchStore.getState().graphDrawerOpen).toBe(false);
  expect(metrics.getAttribute("aria-label")).toBe(t("monitor.strip.openGraph"));
  expect(metrics.getAttribute("aria-expanded")).toBe("false");
});
