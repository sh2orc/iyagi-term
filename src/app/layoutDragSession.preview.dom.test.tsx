import type { PointerEvent as ReactPointerEvent } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useWorkbenchStore } from "../store/workbenchStore";
import { startLayoutDrag, useLayoutDragStore, type LayoutDragController } from "./layoutDragSession";

const initialState = useWorkbenchStore.getState();

it("keeps the insertion marker visible when the target tab is partially scrolled out", () => {
  const rect = (left: number, width: number, top = 0, height = 40) =>
    () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  const header = document.body.appendChild(document.createElement("header"));
  header.className = "top-bar";
  header.getBoundingClientRect = rect(0, 600);
  const bar = header.appendChild(document.createElement("nav"));
  bar.className = "tab-bar";
  bar.getBoundingClientRect = rect(100, 300);
  const first = bar.appendChild(document.createElement("div"));
  first.dataset.tabId = "first";
  first.getBoundingClientRect = rect(-60, 110, 6, 28);
  const second = bar.appendChild(document.createElement("div"));
  second.dataset.tabId = "second";
  second.getBoundingClientRect = rect(60, 120, 6, 28);
  const third = bar.appendChild(document.createElement("div"));
  third.dataset.tabId = "third";
  third.getBoundingClientRect = rect(190, 110, 6, 28);
  useWorkbenchStore.setState({
    tabs: ["first", "second", "third"].map(id => ({ kind: "terminal" as const, id, title: id, root: null })),
    activeTabId: "third", modal: null,
  });
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  const pointer = (type: string, x: number) => {
    const event = new Event(type);
    Object.defineProperties(event, { pointerId: { value: 1 }, clientX: { value: x }, clientY: { value: 20 }, buttons: { value: 1 } });
    return event;
  };
  const controller = { applyLayoutDrop: vi.fn(() => true), toast: vi.fn(), focusPaneTerminal: vi.fn() } satisfies LayoutDragController;
  startLayoutDrag({
    button: 0, isPrimary: true, target: third, currentTarget: third, nativeEvent: pointer("pointerdown", 250),
  } as unknown as ReactPointerEvent<HTMLElement>, { kind: "tab", tabId: "third" }, controller);
  window.dispatchEvent(pointer("pointermove", 105));
  frames.splice(0).forEach(callback => callback(0));
  expect(useLayoutDragStore.getState().view?.resolution.action).toEqual({ kind: "reorder-tab", tabId: "third", toIndex: 1 });
  expect(useLayoutDragStore.getState().view?.preview).toEqual({ kind: "insert", x: 100, top: 6, height: 28 });
  window.dispatchEvent(pointer("pointerup", 105));
  expect(controller.applyLayoutDrop).toHaveBeenCalledWith({ kind: "reorder-tab", tabId: "third", toIndex: 1 });
});

afterEach(() => {
  window.dispatchEvent(new Event("blur"));
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  useWorkbenchStore.setState({ tabs: initialState.tabs, activeTabId: initialState.activeTabId, modal: initialState.modal });
});
