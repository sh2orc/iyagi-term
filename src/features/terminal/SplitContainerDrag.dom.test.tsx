import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { SplitContainer } from "./SplitContainer";
import { makeLeaf, type SplitNode } from "./splitTree";

vi.mock("./TerminalPane", () => ({ TerminalPane: () => null }));

it.each(["switch tab", "replace split", "replace nested split"])("discards a pending divider drag on %s", (change) => {
  const initial = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = ++nextFrame;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  const tree = (id: string): SplitNode => ({
    kind: "split", id, axis: "row", ratio: 0.5,
    first: makeLeaf(`${id}-a`, `${id}-va`), second: makeLeaf(`${id}-b`, `${id}-vb`),
  });
  const tab = (id: string, splitId: string) => ({ kind: "terminal" as const, id, title: id, root: tree(splitId) });
  const nestedTab = (innerId: string) => ({
    kind: "terminal" as const, id: "first", title: "first",
    root: { kind: "split" as const, id: "outer", axis: "row" as const, ratio: 0.5, first: makeLeaf("outer-a", "outer-va"), second: tree(innerId) },
  });
  try {
    act(() => {
      useWorkbenchStore.setState({ tabs: [change === "replace nested split" ? nestedTab("inner-a") : tab("first", "split-a"), tab("second", "split-b")], activeTabId: "first" });
      root.render(<SplitContainer tabId="first" />);
    });
    const dividers = [...host.querySelectorAll<HTMLElement>('[role="separator"]')];
    const divider = dividers[dividers.length - 1];
    divider.parentElement!.getBoundingClientRect = () => ({ width: 1004, height: 800 }) as DOMRect;
    divider.setPointerCapture = vi.fn();
    act(() => {
      divider.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: 0 }));
      divider.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 100 }));
    });
    expect(frames.size).toBe(1);
    act(() => {
      if (change === "switch tab") {
        useWorkbenchStore.setState({ activeTabId: "second" });
        root.render(<SplitContainer tabId="second" />);
      } else if (change === "replace split") {
        useWorkbenchStore.setState({ tabs: [tab("first", "replacement"), tab("second", "split-b")] });
      } else {
        useWorkbenchStore.setState({ tabs: [nestedTab("inner-b"), tab("second", "split-b")] });
      }
    });
    expect(frames.size).toBe(0);
    expect(host.querySelector('[role="separator"]')?.getAttribute("aria-valuenow")).toBe("50");
    for (const callback of frames.values()) act(() => callback(16));
    expect(useWorkbenchStore.getState().tabs.map((item) => item.kind === "terminal" && item.root?.kind === "split" ? item.root.ratio : null)).toEqual([0.5, 0.5]);
  } finally {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState({ tabs: initial.tabs, activeTabId: initial.activeTabId });
    vi.unstubAllGlobals();
  }
});
