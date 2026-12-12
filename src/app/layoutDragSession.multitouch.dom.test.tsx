import type { PointerEvent as ReactPointerEvent } from "react";
import { expect, it, vi } from "vitest";
import { useWorkbenchStore } from "../store/workbenchStore";
import { startLayoutDrag, useLayoutDragStore, type LayoutDragController } from "./layoutDragSession";

it("keeps a tab drag active when another finger touches, but cancels on a new primary press", () => {
  const previous = useWorkbenchStore.getState();
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  useWorkbenchStore.setState({ tabs: [
    { kind: "terminal", id: "t1", title: "A", root: null },
    { kind: "terminal", id: "t2", title: "B", root: null },
  ], activeTabId: "t1", modal: null });
  const rect = (left: number, width: number, top = 0, height = 40) =>
    () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  const header = document.body.appendChild(document.createElement("header"));
  header.className = "top-bar";
  header.getBoundingClientRect = rect(0, 800);
  const bar = header.appendChild(document.createElement("nav"));
  bar.className = "tab-bar";
  bar.getBoundingClientRect = rect(100, 400);
  const tab = bar.appendChild(document.createElement("div"));
  tab.dataset.tabId = "t1";
  tab.getBoundingClientRect = rect(100, 100, 6, 28);
  const second = bar.appendChild(document.createElement("div"));
  second.dataset.tabId = "t2";
  second.getBoundingClientRect = rect(200, 100, 6, 28);
  const pointer = (type: string, id: number, primary: boolean, x: number) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, { pointerId: { value: id }, isPrimary: { value: primary }, button: { value: 0 },
      buttons: { value: type === "pointerup" ? 0 : 1 }, clientX: { value: x }, clientY: { value: 20 } });
    return event;
  };
  const applyLayoutDrop = vi.fn(() => true);
  const controller = { applyLayoutDrop, toast: vi.fn(), focusPaneTerminal: vi.fn() } satisfies LayoutDragController;
  const start = () => startLayoutDrag({ button: 0, isPrimary: true, target: tab, currentTarget: tab,
    nativeEvent: pointer("pointerdown", 1, true, 150) } as unknown as ReactPointerEvent<HTMLElement>,
  { kind: "tab", tabId: "t1" }, controller);
  const move = () => {
    window.dispatchEvent(pointer("pointermove", 1, true, 350));
    for (const frame of frames.splice(0)) frame(0);
  };
  try {
    start();
    move();
    expect(useLayoutDragStore.getState().view).not.toBeNull();
    window.dispatchEvent(pointer("pointerdown", 2, false, 350));
    window.dispatchEvent(pointer("pointerup", 2, false, 350));
    expect(useLayoutDragStore.getState().view).not.toBeNull();
    window.dispatchEvent(pointer("pointerup", 1, true, 350));
    expect(applyLayoutDrop).toHaveBeenCalledWith({ kind: "reorder-tab", tabId: "t1", toIndex: 1 });

    start();
    move();
    window.dispatchEvent(pointer("pointerdown", 3, true, 350));
    expect(useLayoutDragStore.getState().view).toBeNull();
    window.dispatchEvent(pointer("pointerup", 1, true, 350));
    expect(applyLayoutDrop).toHaveBeenCalledTimes(1);
  } finally {
    window.dispatchEvent(new Event("blur"));
    header.remove();
    useWorkbenchStore.setState(previous);
    vi.unstubAllGlobals();
  }
});
