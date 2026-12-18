/**
 * 머리글 다시 그리기(happy-dom): 에이전트가 작업 중이면 제목 맨 앞 스피너가 초당 ~1회 바뀐다
 * (2026-12-07 실측). 프레임마다 머리글 전체를 다시 그리면 실제 엔진에서 프레임당 수 ms가
 * 들었다 — 제목 글자만 바뀌고 나머지는 가만히 있어야 한다. 제목 글자가 실제로 바뀌거나 다른
 * pane 값이 바뀌면 여전히 다시 그린다. 실제 엔진의 초점·입력 경로는
 * tests/terminal-ui/focus.spec.ts가 지킨다. 글리프는 이스케이프로 — 점자·반원은 글자가 서로 비슷하다.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { SessionController } from "./sessionController";
import { TerminalRegistry } from "./registry";
import { MockDaemonClient } from "../daemon/mockClient";
import { resetTransportFeedForTests } from "../daemon/transportFeed";
import { makeLeaf } from "./splitTree";
import { TerminalPane } from "./TerminalPane";
import { markDropTarget } from "./dropPaste";

const probe = vi.hoisted(() => ({ renders: 0 }));
// TerminalView는 TerminalPane의 자식이라 머리글이 그려질 때마다 함께 그려진다 — 머리글 렌더 수.
vi.mock("./TerminalView", () => ({
  TerminalView: () => { probe.renders += 1; return null; },
}));
// 브랜치 표시는 저장소를 폴링한다 — 이 시험의 대상이 아니다.
vi.mock("./GitBranchBadge", () => ({ GitBranchBadge: () => null }));

let root: Root | null = null;
let host: HTMLElement | null = null;

const FRAME_A = "\u25d0"; // ◐
const FRAME_B = "\u25d1"; // ◑
const UNKNOWN_A = "\u2736"; // ✶ — 목록에 없는 글리프
const UNKNOWN_B = "\u2737"; // ✷
const TASK = "Build the importer";

function pane(title: string): PaneMeta {
  return {
    leafId: "a", viewId: "view-a", sessionId: "sess-a", workloadId: "wl-a", title, terminalTitle: title, cwd: "/work",
    phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
  } as PaneMeta;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  probe.renders = 0;
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a", "sess-a") }],
    panes: { a: pane(`${FRAME_A} ${TASK}`) },
    activeTabId: "tab-1",
    focusedLeafId: "a",
    page: "terminal",
    modal: null,
    renamingTabId: null,
    broadcastInput: false,
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(
    <ControllerContext.Provider value={{} as SessionController}>
      <TerminalPane leafId="a" />
    </ControllerContext.Provider>,
  ));
});

afterEach(() => {
  act(() => root?.unmount());
  vi.useRealTimers();
  root = null;
  host?.remove();
  host = null;
  useWorkbenchStore.setState({ panes: {}, tabs: [], focusedLeafId: null, workloadMemory: {}, modal: null });
  vi.unstubAllGlobals();
});

/** 머리글에 보이는 제목 글자(경로 칸 앞). */
const shownTitle = (): string | null | undefined => host!.querySelector(".pane-title")?.firstChild?.textContent;
const setTitle = (title: string): void => {
  act(() => { useWorkbenchStore.getState().paneTerminalTitle("a", title); });
};

it("파일을 끄는 동안 로컬 창이 읽기 전용이면 강조하지 않고 입력 권한이 돌아오면 다시 강조한다", () => {
  const target = host!.querySelector(".terminal-pane")!;
  for (const readOnly of [false, true, false]) {
    act(() => { useWorkbenchStore.setState({ panes: { a: { ...pane("local"), readOnly } } }); });
    markDropTarget("a", document);
    expect(target.classList.contains("drop-target")).toBe(!readOnly);
  }
});

it("파일을 로컬 창에서 원격 창으로 끌면 이전 강조를 지우고 원격 창은 강조하지 않는다", () => {
  act(() => {
    useWorkbenchStore.setState({ panes: {
      a: pane("local"),
      b: { ...pane("remote"), leafId: "b", viewId: "view-b", sessionId: "sess-b", hostId: "remote" },
    } });
    root!.render(<ControllerContext.Provider value={{} as SessionController}>
      <TerminalPane leafId="a" /><TerminalPane leafId="b" />
    </ControllerContext.Provider>);
  });
  markDropTarget("a", document);
  expect(host!.querySelector(".drop-target")?.getAttribute("data-leaf-id")).toBe("a");
  markDropTarget("b", document);
  expect(host!.querySelectorAll(".drop-target")).toHaveLength(0);
});

it("여러 창의 닫기 버튼이 각 제목을 현재 언어로 알리고 제목 변경을 반영한다", () => {
  const previousLanguage = useI18nStore.getState().language;
  try {
    act(() => {
      useI18nStore.setState({ language: "ko" });
      useWorkbenchStore.setState({ panes: {
        a: pane("build"),
        b: { ...pane("tests"), leafId: "b", viewId: "view-b", sessionId: "sess-b", workloadId: "wl-b" },
      } });
      root!.render(<ControllerContext.Provider value={{} as SessionController}>
        <TerminalPane leafId="a" /><TerminalPane leafId="b" />
      </ControllerContext.Provider>);
    });
    const labels = () => [...host!.querySelectorAll(".pane-close")].map((button) => button.getAttribute("aria-label"));
    expect(labels()).toEqual(["터미널 창 build 닫기", "터미널 창 tests 닫기"]);
    act(() => { useWorkbenchStore.getState().paneTitle("a", "logs", null); });
    expect(labels()).toEqual(["터미널 창 logs 닫기", "터미널 창 tests 닫기"]);
    act(() => { useI18nStore.setState({ language: "en" }); });
    expect(labels()).toEqual(["Close terminal pane logs", "Close terminal pane tests"]);
  } finally {
    act(() => { useI18nStore.setState({ language: previousLanguage }); });
  }
});

it("한도에 걸린 터미널을 우클릭하면 당시의 대화를 대상으로 AI 전환 창을 연다", async () => {
  const controller = {
    paneMouseTrackingActive: () => true, paneHoveredLink: () => null, clearInterventionBadge: vi.fn(),
    paneHasSelection: () => false, paneFontSize: () => 13, focusPaneTerminal: vi.fn(),
  } as unknown as SessionController;
  const agent = {
    agent: "claude", pid: 7, detected_at_ms: 1, session_id: "original",
    usage_limits: { observed_at_unix_ms: Date.now(), five_hour: { used_percent: 100 } },
  };
  act(() => {
    useWorkbenchStore.getState().paneAgent("a", agent);
    root!.render(<ControllerContext.Provider value={controller}><TerminalPane leafId="a" /></ControllerContext.Provider>);
  });
  act(() => {
    host!.querySelector(".terminal-pane")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, button: 2 }));
  });
  await act(async () => vi.dynamicImportSettled());
  const first = document.querySelector<HTMLButtonElement>(".context-menu-item")!;
  expect(first.dataset.id).toBe("handoff");
  expect(useWorkbenchStore.getState().modal).toBeNull();
  act(() => { useWorkbenchStore.getState().paneAgent("a", { ...agent, session_id: "another" }); });
  act(() => first.click());
  expect(useWorkbenchStore.getState().modal).toMatchObject({
    kind: "handoff", source: { leafId: "a", sessionId: "sess-a", conversation: "original", cwd: "/work" },
  });
  expect(controller.focusPaneTerminal).not.toHaveBeenCalled();
});

it("스피너 프레임만 바뀌면 제목 글자만 바뀌고 머리글은 다시 그리지 않는다 — 반원·목록에 없는 글리프 모두", () => {
  const renders = probe.renders;
  expect(shownTitle()).toBe(`${FRAME_A} ${TASK}`);
  for (const frame of [FRAME_B, FRAME_A, UNKNOWN_A, UNKNOWN_B]) {
    setTitle(`${frame} ${TASK}`);
    expect(shownTitle(), JSON.stringify(frame)).toBe(`${frame} ${TASK}`);
    expect(probe.renders, JSON.stringify(frame)).toBe(renders);
  }
});

it("출력 흐름 제어가 짧게 반복돼도 배지를 띄우거나 창 전체를 다시 그리지 않는다", () => {
  vi.useFakeTimers();
  const renders = probe.renders;
  for (let i = 0; i < 24; i++) {
    act(() => { useWorkbenchStore.getState().paneFlowBlocked("a", i % 2 === 0); });
    act(() => { vi.advanceTimersByTime(100); });
    expect(host!.querySelector(".pane-flow")).toBeNull();
  }
  expect(probe.renders - renders).toBe(0);
});

it("출력 흐름 제어가 400ms 이어지면 배지만 표시하고 해제할 때도 같은 시간을 기다린다", () => {
  vi.useFakeTimers();
  const renders = probe.renders;
  const badge = () => host!.querySelector(".pane-flow")?.textContent;
  act(() => { useWorkbenchStore.getState().paneFlowBlocked("a", true); });
  act(() => { vi.advanceTimersByTime(399); });
  expect(badge()).toBeUndefined();
  act(() => { vi.advanceTimersByTime(1); });
  expect(badge()).toBe(t("terminal.pane.flowPaused"));
  act(() => { useWorkbenchStore.getState().paneFlowBlocked("a", false); });
  act(() => { vi.advanceTimersByTime(399); });
  expect(badge()).toBe(t("terminal.pane.flowPaused"));
  act(() => { vi.advanceTimersByTime(1); });
  expect(badge()).toBeUndefined();
  expect(probe.renders - renders).toBe(0);
});

it("제목 글자가 실제로 바뀌면 다시 그리고 새 제목을 보인다", () => {
  const renders = probe.renders;
  setTitle(`${FRAME_A} Ship the importer`);
  expect(probe.renders).toBe(renders + 1);
  expect(shownTitle()).toBe(`${FRAME_A} Ship the importer`);
});

it("글리프가 사라진 제목은 다시 그린다 — 목록에 남을 이름이 바뀐다", () => {
  const renders = probe.renders;
  setTitle(TASK);
  expect(probe.renders).toBe(renders + 1);
  expect(shownTitle()).toBe(TASK);
});

it("상태줄에서 읽은 mcode의 프로그램·모델·effort를 제목 뒤에 붙인다", () => {
  expect(host!.querySelector(".pane-status-label")).toBeNull();
  act(() => { useWorkbenchStore.getState().paneMcodeStatus("a", { model: "M4", effort: "max" }); });
  expect(host!.querySelector(".pane-status-label")?.textContent).toBe("MiniMax Code · M4 · max");
  // 제목 글자는 그대로다 — 표시는 제목 뒤에 덧붙는다.
  expect(shownTitle()).toBe(`${FRAME_A} ${TASK}`);
  act(() => { useWorkbenchStore.getState().paneMcodeStatus("a", { model: "M4", effort: "low" }); });
  expect(host!.querySelector(".pane-status-label")?.textContent).toBe("MiniMax Code · M4 · low");
  act(() => { useWorkbenchStore.getState().paneMcodeStatus("a", null); });
  expect(host!.querySelector(".pane-status-label")).toBeNull();
});

it("제목이 아닌 pane 값이 바뀌면 여전히 다시 그린다", () => {
  const renders = probe.renders;
  act(() => { useWorkbenchStore.getState().paneCwd("a", "/other"); });
  expect(probe.renders).toBe(renders + 1);
  expect(host!.querySelector(".pane-cwd")?.textContent).toBe("/other");
});

it("초점 pane이 실패·종료되면 첫 단추(다시 시도)로 초점을 옮기고, 오버레이가 걷히면 터미널로 돌려준다", () => {
  // 끝난 터미널의 입력 칸에 초점이 남으면 타자는 버려지고 Tab도 터미널이 삼켜 단추에 갈 수 없었다.
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  const focusPaneTerminal = vi.fn();
  act(() => root!.render(
    <ControllerContext.Provider value={{ focusPaneTerminal } as unknown as SessionController}>
      <TerminalPane leafId="a" />
    </ControllerContext.Provider>,
  ));
  const typing = host!.querySelector(".terminal-pane")!.appendChild(document.createElement("textarea"));
  typing.focus();
  const setPhase = (phase: PaneMeta["phase"]) => act(() => {
    useWorkbenchStore.setState((s) => ({ panes: { a: { ...s.panes.a, phase, error: phase === "failed" ? "boom" : null } } }));
  });
  setPhase("failed");
  expect(document.activeElement?.textContent).toBe(t("terminal.overlay.retry"));
  // 다시 시도로 오버레이가 걷히면 눌렀던 단추가 사라진다 — 초점을 그 터미널로.
  setPhase("live");
  expect(focusPaneTerminal).toHaveBeenCalledWith("a");

  // 다른 곳(대화상자 입력 칸 등)에 초점이 있으면 빼앗지 않는다.
  const elsewhere = document.body.appendChild(document.createElement("input"));
  elsewhere.focus();
  setPhase("exited");
  expect(document.activeElement).toBe(elsewhere);
  elsewhere.remove();
});

it("읽기 전용 원격 세션이 종료되면 입력 가져오기 대신 종료 사유와 다시 시작을 보인다", () => {
  act(() => useWorkbenchStore.setState(s => ({ panes: { a: {
    ...s.panes.a, hostId: "remote", readOnly: true, ownerViewId: "phone",
  } } })));
  expect(host!.querySelector(".pane-owner button")?.textContent).toBe(t("hosts.takeControl"));

  act(() => {
    const store = useWorkbenchStore.getState();
    store.panePhase("a", "exited");
    store.paneExit("a", { reason: "process_exit", code: 1, detail: null });
  });
  expect(host!.querySelector(".pane-owner")).toBeNull();
  expect(host!.querySelector(".pane-exit-reason")?.textContent).toBe(t("monitor.exit.processExit", { code: 1 }));
  expect(host!.querySelector(".pane-overlay-exited button")?.textContent).toBe(t("terminal.overlay.restart"));
});

it("로컬 연결 상태 조회 중 재시도 버튼을 누르면 대기 시간 없이 한 번 재접속한다", async () => {
  vi.useFakeTimers();
  const status = { controlAlive: false, dataAlive: false, generation: 1, daemonOutdated: false };
  const transportStatus = vi.fn(async () => status);
  const reconnectTransport = vi.fn(async () => { throw new Error("offline"); });
  const client = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), { transportStatus, reconnectTransport });
  const registry = new TerminalRegistry({ createTerminal: () => { throw new Error("unexpected new view"); } });
  const controller = new SessionController({ client, registry, platform: "darwin" });
  const state = controller as unknown as {
    sessionIndex: Map<string, { leafId: string; viewId: string }>;
    pipelines: Map<string, unknown>;
    checkTransport(): Promise<void>;
  };
  state.sessionIndex.set("sess-a", { leafId: "a", viewId: "view-a" });
  state.pipelines.set("view-a", { holdInputUntilAttach() {} });
  try {
    act(() => root!.render(
      <ControllerContext.Provider value={controller}><TerminalPane leafId="a" /></ControllerContext.Provider>,
    ));
    for (const delay of [0, 2000, 4000, 8000, 16000, 32000]) {
      vi.setSystemTime(Date.now() + delay);
      await act(async () => { await state.checkTransport(); });
    }
    expect(reconnectTransport).toHaveBeenCalledTimes(6);
    const retry = () => [...host!.querySelectorAll<HTMLButtonElement>('[role="alert"] button')]
      .find(button => button.textContent === t("terminal.overlay.retry"));
    expect(retry()?.disabled).toBe(false);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    transportStatus.mockImplementationOnce(async () => { await pending; return status; });
    const check = state.checkTransport();
    act(() => retry()!.click());
    expect(retry()).toBeUndefined();
    await act(async () => { release(); await check; });
    expect(transportStatus).toHaveBeenCalledTimes(7);
    expect(reconnectTransport).toHaveBeenCalledTimes(7);
    expect(retry()?.disabled).toBe(false);
  } finally {
    state.pipelines.clear();
    controller.dispose();
    client.dispose();
    resetTransportFeedForTests();
  }
});

it("자원 예약 결과가 불확실하면 재시도 대신 호스트 확인을 안내하고 닫기에 초점을 둔다", () => {
  act(() => useWorkbenchStore.setState(s => ({ panes: { a: {
    ...s.panes.a, sessionId: null, workloadId: null, reservedPlacement: true,
    reservedLaunchUncertain: true, phase: "failed", error: "reply lost",
  } } })));
  const overlay = host!.querySelector(".pane-overlay-error")!;
  expect(overlay.textContent).not.toContain(t("terminal.overlay.retry"));
  expect(overlay.querySelector("p")?.textContent).toContain(t("terminal.overlay.launchUncertain"));
  const close = overlay.querySelector("button")!;
  expect(close.textContent).toBe(t("terminal.overlay.close"));
  expect(document.activeElement).toBe(close);
  expect(close.getAttribute("aria-describedby")).toBe(overlay.querySelector("p")!.id);
});

it("창 메뉴가 닫혀 있으면 제목 스피너 갱신마다 탭을 순회하지 않는다", () => {
  const controller = { clearInterventionBadge: vi.fn() } as unknown as SessionController;
  let reads = 0;
  const tabs = Array.from({ length: 10 }, (_, index) => ({
    get kind(): "terminal" { reads++; return "terminal"; },
    id: `tab-${10 - index}`,
    title: "work",
    root: makeLeaf(index === 9 ? "a" : `other-${index}`, `view-${index}`),
  }));
  act(() => {
    useWorkbenchStore.setState({ tabs });
    root!.render(<ControllerContext.Provider value={controller}><TerminalPane leafId="a" /></ControllerContext.Provider>);
  });
  reads = 0;
  for (let i = 0; i < 10; i++) setTitle(`${i % 2 ? FRAME_A : FRAME_B} ${TASK}`);
  expect.soft(reads).toBe(0);

  act(() => host!.querySelector<HTMLButtonElement>(".pane-menu")!.click());
  const item = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .find(button => button.textContent === label)!;
  expect(item(t("app.paneMenu.detach")).disabled).toBe(true);
  expect(item(t("app.paneMenu.moveTo")).disabled).toBe(false);
  act(() => useWorkbenchStore.setState({ tabs: [tabs[9]] }));
  expect(item(t("app.paneMenu.moveTo")).disabled).toBe(true);
});
