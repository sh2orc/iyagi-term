/**
 * 동시 입력에서 입력이 거절돼 멈춘 창의 배지와 "입력 다시 받기" — happy-dom.
 * 눌러야만 멈춤이 풀리고(다른 창의 멈춤은 그대로), 초점은 그 창의 터미널로 간다.
 */

import { afterEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { t } from "../../i18n";
import { ControllerContext } from "../../app/controllerContext";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { BroadcastHoldBadge } from "./BroadcastHoldBadge";
import { heldPanes, inputHeld, useBroadcastHolds } from "./broadcastDrop";
import { gridLayout, makeLeaf } from "./splitTree";
import type { SessionController } from "./sessionController";

let root: Root | null = null;

const pane = (id: string, sessionId: string | null = `session-${id}`): PaneMeta => ({
  leafId: `leaf-${id}`, viewId: `view-${id}`, sessionId, workloadId: `work-${id}`, title: "zsh", cwd: null,
  phase: "live", error: null, usage: null, flowBlocked: false,
});

function render(panes: PaneMeta[]) {
  const focusPaneTerminal = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(createElement(ControllerContext.Provider, { value: { focusPaneTerminal } as unknown as SessionController },
    panes.map((each) => createElement("div", { key: each.leafId, "data-leaf": each.leafId }, createElement(BroadcastHoldBadge, { pane: each }))))));
  return { host, focusPaneTerminal, badge: (id: string) => host.querySelector(`[data-leaf="leaf-${id}"] .pane-input-stalled`) };
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  useBroadcastHolds.setState({ held: new Map() });
  useWorkbenchStore.setState({ broadcastInput: false, tabs: [], activeTabId: null, panes: {} });
});

it("멈춘 창에만 배지와 단추를 보이고, 누르면 그 창만 풀고 그 창의 터미널로 초점을 옮긴다", () => {
  const { focusPaneTerminal, badge } = render([pane("a"), pane("b"), pane("c")]);
  expect(badge("a")).toBeNull();
  act(() => useBroadcastHolds.setState({ held: new Map([["view-b", "session-b"], ["view-c", "session-c"]]) }));
  expect(badge("a")).toBeNull();
  const held = badge("b");
  expect(held?.getAttribute("role")).toBe("status");
  expect(held?.getAttribute("title")).toBe(t("terminal.input.broadcastHeld", { title: "zsh" }));
  expect(held?.firstChild?.textContent).toBe(t("terminal.pane.inputHeld"));
  // 동시 입력을 켰다 꺼도 배지와 단추는 남는다 — 눌러야만 풀린다.
  act(() => useWorkbenchStore.getState().toggleBroadcastInput(true));
  act(() => useWorkbenchStore.getState().toggleBroadcastInput(false));
  expect(badge("b")).toBe(held);
  expect(inputHeld("view-b", "session-b")).toBe(true);
  const button = held?.querySelector("button");
  expect(button?.textContent).toBe(t("terminal.pane.inputHeldResume"));

  act(() => button?.click());
  expect(inputHeld("view-b", "session-b")).toBe(false);
  expect(inputHeld("view-c", "session-c")).toBe(true);
  expect(focusPaneTerminal.mock.calls).toEqual([["leaf-b"]]);
  expect(badge("b")).toBeNull();
  expect(badge("c")).not.toBeNull();
});

it("키보드 Enter는 뗄 때 확인한다 — 길게 눌러 반복되는 Enter가 방금 푼 터미널로 들어가지 않게", () => {
  const { focusPaneTerminal, badge } = render([pane("a")]);
  act(() => useBroadcastHolds.setState({ held: new Map([["view-a", "session-a"]]) }));
  const button = badge("a")?.querySelector("button") as HTMLButtonElement;
  expect(button.getAttribute("tabindex")).toBe("0");
  const key = (type: "keydown" | "keyup", init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent(type, { key: "Enter", bubbles: true, cancelable: true, ...init });
    act(() => { button.dispatchEvent(event); });
    return event;
  };
  // 다른 곳에서 누르기 시작한 Enter(반복 중에 초점이 왔다)는 떼어도 확인이 아니다.
  expect(key("keydown", { repeat: true }).defaultPrevented).toBe(true);
  key("keyup");
  expect(inputHeld("view-a", "session-a")).toBe(true);

  // 누르고 있는 동안은 멈춘 채다(단추의 기본 동작 — 누를 때 click — 도 막는다).
  expect(key("keydown").defaultPrevented).toBe(true);
  key("keydown", { repeat: true });
  key("keydown", { repeat: true });
  expect(inputHeld("view-a", "session-a")).toBe(true);
  expect(focusPaneTerminal).not.toHaveBeenCalled();
  key("keyup");
  expect(inputHeld("view-a", "session-a")).toBe(false);
  expect(focusPaneTerminal.mock.calls).toEqual([["leaf-a"]]);
  expect(badge("a")).toBeNull();
});

it("같은 자리에 다른 세션이 오면 지난 세션의 멈춤을 보이지 않는다", () => {
  act(() => useBroadcastHolds.setState({ held: new Map([["view-a", "session-old"]]) }));
  const { badge } = render([pane("a", "session-new"), pane("b", null)]);
  expect(badge("a")).toBeNull();
  expect(badge("b")).toBeNull();
  expect(inputHeld("view-a", "session-new")).toBe(false);
});

it("제목이 같은 창이 함께 멈추면 배지마다 알림과 명령 팔레트가 부르는 이름으로 가려 적는다 — 창을 닫아 번호가 당겨지면 따라 바뀐다", () => {
  const all = [pane("a"), pane("b"), pane("c")];
  let split = 0;
  const place = (placed: PaneMeta[]) => useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "작업", root: gridLayout(placed.map((each) => makeLeaf(each.leafId, each.viewId)), () => `split-${++split}`) }],
    activeTabId: "tab-1", panes: Object.fromEntries(placed.map((each) => [each.leafId, each])),
  });
  place(all);
  const { badge } = render(all);
  act(() => useBroadcastHolds.setState({ held: new Map([["view-b", "session-b"], ["view-c", "session-c"]]) }));
  const shown = (id: string) => ({
    tooltip: badge(id)?.getAttribute("title"), button: badge(id)?.querySelector("button")?.getAttribute("aria-label"),
  });
  const named = (name: string) => ({
    tooltip: t("terminal.input.broadcastHeld", { title: name }), button: t("palette.resumeHeldInput", { title: name }),
  });

  expect(shown("b")).toEqual(named("작업 · zsh #2"));
  expect(shown("c")).toEqual(named("작업 · zsh #3"));
  // 명령 팔레트가 내는 이름과 같다 — 팔레트에서 고른 창과 창 머리의 단추가 같은 창을 가리킨다.
  expect(heldPanes(useBroadcastHolds.getState().held).map(({ name }) => named(name))).toEqual([shown("b"), shown("c")]);
  // 보이는 글은 그대로고, 읽히는 이름은 그 글로 시작한다.
  const button = badge("b")?.querySelector("button");
  expect(button?.textContent).toBe(t("terminal.pane.inputHeldResume"));
  expect(button?.getAttribute("aria-label")?.startsWith(t("terminal.pane.inputHeldResume"))).toBe(true);

  // 앞의 같은 제목 창을 닫으면 알림이 부르는 번호가 당겨진다 — 배지도 지금 이름으로 부른다.
  act(() => place(all.slice(1)));
  expect(shown("b")).toEqual(named("작업 · zsh #1"));
  expect(shown("c")).toEqual(named("작업 · zsh #2"));
});

