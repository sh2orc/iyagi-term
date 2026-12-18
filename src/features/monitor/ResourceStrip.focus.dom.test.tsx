/**
 * 하단 표시줄 단추의 초점(happy-dom): 마우스로 눌러도 초점을 가져가지 않고(벨·상단 바 토글과
 * 같은 규칙) 패널을 켜 둔 채 터미널에서 계속 일할 수 있다. 패널이 닫혀 초점이 사라지면
 * 키보드로 연 경우 그 단추로, 아니면 보고 있는 터미널로 돌려준다(useSurfaceFocus).
 * "마우스로 눌러도 초점이 터미널에 머문다"는 happy-dom이 재현하지 못한다 — 실제 엔진에서는
 * tests/terminal-ui/focus.spec.ts가 지킨다.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { SessionController } from "../terminal/sessionController";
import { makeLeaf } from "../terminal/splitTree";
import { ResourceStrip } from "./ResourceStrip";

let root: Root | null = null;
let host: HTMLElement | null = null;
const focusPaneTerminal = vi.fn();

const pane = (leafId: string): PaneMeta => ({
  leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, workloadId: `wl-${leafId}`, title: "zsh", cwd: null,
  phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
} as PaneMeta);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
    panes: { a: pane("a") },
    activeTabId: "tab-1",
    focusedLeafId: "a",
    page: "terminal",
    modal: null,
    renamingTabId: null,
    queueDrawerOpen: false,
    graphDrawerOpen: false,
    host: null,
  });
  focusPaneTerminal.mockClear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(
    <ControllerContext.Provider value={{ focusPaneTerminal } as unknown as SessionController}>
      <ResourceStrip />
    </ControllerContext.Provider>,
  ));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  useWorkbenchStore.setState({ queueDrawerOpen: false, graphDrawerOpen: false });
  vi.unstubAllGlobals();
});

const button = (selector: string): HTMLButtonElement => host!.querySelector<HTMLButtonElement>(selector)!;

it("그래프 버튼의 접근성 설명에 최신 자원 수치와 도구 설명을 함께 제공한다", () => {
  const trigger = button(".strip-metrics");
  const description = () => document.getElementById(trigger.getAttribute("aria-describedby") ?? "")?.textContent;
  const metric = <T,>(value: T) => ({ value, source: "host", quality: "measured" as const, reason: null });
  for (const cores of [2, 4]) {
    act(() => useWorkbenchStore.setState({ host: {
      monotonic_ms: cores * 1000, logical_cpu_count: 8, cpu_cores_used: metric(cores),
      physical_total_bytes: metric("4096"), physical_available_bytes: metric("1024"), swap_used_bytes: metric("0"),
      pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [], interfaces: [],
    } }));
    expect(description()).toContain(`CPU ${cores} / 8`);
    for (const segment of trigger.querySelectorAll<HTMLElement>(".strip-segment")) {
      expect(description()).toContain(segment.textContent);
      expect(description()).toContain(segment.title);
    }
  }
});

/** 마우스로 누르기: 돌려주는 값은 단추가 "초점을 단추로 옮기는" 기본 동작을 막았는가이다. */
function press(element: HTMLElement): boolean {
  const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  act(() => { element.dispatchEvent(event); });
  return event.defaultPrevented;
}

/** 패널 안의 단추를 눌러 닫는 순간: 그 단추가 사라지며 초점이 어디에도 없게 된다. */
function focusDisappears(): void {
  const gone = document.createElement("button");
  document.body.appendChild(gone);
  gone.focus();
  gone.remove();
}

it("실행 패널·리소스 그래프 단추는 마우스로 눌러도 초점을 가져가지 않고, 누르면 패널을 열고 닫는다", () => {
  expect(press(button(".strip-metrics"))).toBe(true);
  expect(press(button(".strip-managed"))).toBe(true);
  act(() => button(".strip-metrics").click());
  expect(useWorkbenchStore.getState().graphDrawerOpen).toBe(true);
  act(() => button(".strip-managed").click());
  expect(useWorkbenchStore.getState().queueDrawerOpen).toBe(true);
  act(() => button(".strip-managed").click());
  expect(useWorkbenchStore.getState().queueDrawerOpen).toBe(false);
});

it.each([".strip-metrics", ".strip-managed"])("%s: 키보드 경로는 그대로다 — Tab·Enter·Space를 막지 않는다", (selector) => {
  for (const key of ["Enter", " ", "Tab"]) {
    const keydown = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    act(() => { button(selector).dispatchEvent(keydown); });
    expect(keydown.defaultPrevented, key).toBe(false);
  }
});

it("키보드로 연 패널이 안의 단추로 닫히면 연 단추로 돌아온다", () => {
  const managed = button(".strip-managed");
  act(() => managed.focus());
  act(() => managed.click());
  expect(useWorkbenchStore.getState().queueDrawerOpen).toBe(true);
  focusDisappears();
  act(() => useWorkbenchStore.getState().toggleQueueDrawer(false));
  expect(document.activeElement).toBe(managed);
  expect(focusPaneTerminal).not.toHaveBeenCalled();
});

it.each([
  [".strip-metrics", "graphDrawerOpen", () => useWorkbenchStore.getState().setGraphDrawer(false)],
  [".strip-managed", "queueDrawerOpen", () => useWorkbenchStore.getState().toggleQueueDrawer(false)],
] as const)("%s: 마우스로 연 패널이 닫혀 초점이 사라지면 보고 있는 터미널로 돌려준다", (selector, flag, close) => {
  act(() => button(selector).click());
  expect(useWorkbenchStore.getState()[flag]).toBe(true);
  focusDisappears();
  act(() => close());
  expect(useWorkbenchStore.getState()[flag]).toBe(false);
  expect(focusPaneTerminal).toHaveBeenCalledTimes(1);
  expect(focusPaneTerminal).toHaveBeenCalledWith("a");
});
