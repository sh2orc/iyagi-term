/**
 * AI 잔여량 팝오버의 초점(happy-dom): 단추는 마우스로 눌러도 초점을 가져가지 않고, 마우스로
 * 열면 초점이 팝오버 안의 첫 단추로 간다 — 초점이 터미널에 남으면 xterm이 Esc를 자기 것으로
 * 가져가 팝오버를 닫지 못한다. 닫혀 초점이 사라지면 키보드로 연 경우 단추로, 아니면 보고
 * 있는 터미널로 돌려준다(useSurfaceFocus).
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { SessionController } from "../terminal/sessionController";
import { makeLeaf } from "../terminal/splitTree";
import { SubscriptionUsageIndicator } from "./SubscriptionUsageIndicator";

let root: Root | null = null;
let host: HTMLElement | null = null;
const focusPaneTerminal = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
    panes: {
      a: {
        leafId: "a", viewId: "view-a", sessionId: "sess-a", workloadId: "wl-a", title: "zsh", cwd: null,
        phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
      } as PaneMeta,
    },
    activeTabId: "tab-1",
    focusedLeafId: "a",
    page: "terminal",
    modal: null,
    renamingTabId: null,
  });
  focusPaneTerminal.mockClear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(
    <ControllerContext.Provider value={{ focusPaneTerminal } as unknown as SessionController}>
      <SubscriptionUsageIndicator />
    </ControllerContext.Provider>,
  ));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  vi.unstubAllGlobals();
});

const button = (): HTMLButtonElement => host!.querySelector<HTMLButtonElement>(".strip-subscription-button")!;
const popoverOpen = (): boolean => host!.querySelector(".subscription-popover") !== null;
const panelButton = (): HTMLButtonElement | null => host!.querySelector<HTMLButtonElement>(".subscription-popover button");
const escape = (): void => {
  act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
};

it("브라우저에서는 사용량을 갱신하는 대신 확인 버튼으로 데스크톱 전용 안내를 닫는다", () => {
  act(() => button().click());
  const panel = host!.querySelector(".subscription-popover")!;
  expect(panel.textContent).toContain(t("monitor.quota.desktopOnly"));
  const confirm = panelButton()!;
  act(() => confirm.click());
  expect(popoverOpen()).toBe(false);
  expect(confirm.textContent).toBe(t("notice.confirm"));
  expect(focusPaneTerminal).toHaveBeenCalledWith("a");
});

it("단추는 마우스로 눌러도 초점을 가져가지 않고, 누르면 팝오버를 열고 닫는다", () => {
  const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  act(() => { button().dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(true);
  act(() => button().click());
  expect(popoverOpen()).toBe(true);
  act(() => button().click());
  expect(popoverOpen()).toBe(false);
});

it("마우스로 열면 초점이 팝오버 안의 첫 단추로 가고, Esc로 닫으면 보고 있는 터미널로 돌아간다", () => {
  act(() => button().click());
  expect(popoverOpen()).toBe(true);
  expect(document.activeElement).toBe(panelButton());
  escape();
  expect(popoverOpen()).toBe(false);
  expect(focusPaneTerminal).toHaveBeenCalledTimes(1);
  expect(focusPaneTerminal).toHaveBeenCalledWith("a");
});

it("키보드로 열면 단추에 초점이 머물고, 안의 단추를 두고 Esc로 닫으면 단추로 돌아온다", () => {
  act(() => button().focus());
  act(() => button().click());
  expect(document.activeElement).toBe(button());
  const panel = host!.querySelector(".subscription-popover")!;
  expect(button().getAttribute("aria-controls")).toBe(panel.id);
  expect(document.getElementById(panel.getAttribute("aria-labelledby")!)?.textContent).toBeTruthy();
  const tab = (shiftKey: boolean) => act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true }));
  });
  tab(false);
  expect(document.activeElement).toBe(panelButton());
  tab(false);
  expect(document.activeElement).toBe(button());
  tab(true);
  expect(document.activeElement).toBe(panelButton());
  act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true })); });
  expect(popoverOpen()).toBe(true);
  escape();
  expect(popoverOpen()).toBe(false);
  expect(document.activeElement).toBe(button());
  expect(focusPaneTerminal).not.toHaveBeenCalled();
});

it("팝오버 밖의 입력란에서 누른 Esc는 가로채지 않고 팝오버 안의 Esc만 처리한다", () => {
  button().focus();
  act(() => button().click());
  const outside = document.body.appendChild(document.createElement("input"));
  const pressEscape = (target: HTMLElement) => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  try {
    outside.focus();
    expect(pressEscape(outside)).toBe(false);
    expect(popoverOpen()).toBe(true);
    expect(document.activeElement).toBe(outside);
    panelButton()!.focus();
    expect(pressEscape(panelButton()!)).toBe(true);
    expect(popoverOpen()).toBe(false);
    expect(document.activeElement).toBe(button());
  } finally {
    outside.remove();
  }
});

it("바깥을 눌러 닫아 초점이 다른 곳에 살아 있으면 건드리지 않는다", () => {
  act(() => button().click());
  const outside = document.createElement("input");
  document.body.appendChild(outside);
  outside.focus();
  act(() => { document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
  expect(popoverOpen()).toBe(false);
  expect(document.activeElement).toBe(outside);
  expect(focusPaneTerminal).not.toHaveBeenCalled();
});

it("안의 단추에 초점이 있는 채 단추를 다시 눌러 닫으면(그 단추가 사라지면) 터미널로 돌려준다", () => {
  act(() => button().click());
  expect(document.activeElement).toBe(panelButton());
  act(() => button().click());
  expect(popoverOpen()).toBe(false);
  expect(focusPaneTerminal).toHaveBeenCalledTimes(1);
  expect(focusPaneTerminal).toHaveBeenCalledWith("a");
});

it("키보드 경로는 그대로다 — Tab·Enter·Space를 막지 않는다", () => {
  for (const key of ["Enter", " ", "Tab"]) {
    const keydown = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    act(() => { button().dispatchEvent(keydown); });
    expect(keydown.defaultPrevented, key).toBe(false);
  }
});
