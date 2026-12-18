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
      divider.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, isPrimary: true, clientX: 0 }));
      divider.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, isPrimary: true, clientX: 100 }));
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


it.each(["pointercancel", "Escape"])("ignores a second finger, rolls back on %s and stops resizing on capture loss", (cancel) => {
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
  const pointer = (type: string, pointerId: number, isPrimary: boolean, clientX: number) => {
    const event = new PointerEvent(type, { bubbles: true, button: 0, pointerId, clientX });
    Object.defineProperty(event, "isPrimary", { value: isPrimary });
    return event;
  };
  const ratio = () => {
    const tab = useWorkbenchStore.getState().tabs[0];
    return tab.kind === "terminal" && tab.root?.kind === "split" ? tab.root.ratio : null;
  };
  try {
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "first", title: "first", root: {
        kind: "split", id: "split-a", axis: "row", ratio: 0.5,
        first: makeLeaf("a", "va"), second: makeLeaf("b", "vb"),
      } }],
      activeTabId: "first",
    });
    act(() => root.render(<SplitContainer tabId="first" />));
    const divider = host.querySelector<HTMLElement>('[role="separator"]')!;
    divider.parentElement!.getBoundingClientRect = () => ({ width: 1004, height: 800 }) as DOMRect;
    const capture = vi.fn();
    const release = vi.fn();
    divider.setPointerCapture = capture;
    divider.releasePointerCapture = release;
    divider.hasPointerCapture = vi.fn(() => true);
    const flush = () => {
      for (const callback of frames.values()) act(() => callback(16));
      frames.clear();
    };

    act(() => {
      divider.dispatchEvent(pointer("pointerdown", 1, true, 0));
      divider.dispatchEvent(pointer("pointermove", 1, true, 100));
    });
    flush();
    expect(ratio()).toBe(0.6);
    act(() => divider.dispatchEvent(pointer("pointerdown", 2, false, 200)));
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(1);

    act(() => divider.dispatchEvent(pointer("pointermove", 1, true, 200)));
    flush();
    expect(ratio()).toBe(0.7);
    act(() => divider.dispatchEvent(pointer("pointerup", 2, false, 200)));
    expect(release).not.toHaveBeenCalled();

    // 마지막 이동과 버튼을 놓은 위치가 다르면 놓은 위치를 반영한다.
    act(() => divider.dispatchEvent(pointer("pointermove", 1, true, 230)));
    act(() => divider.dispatchEvent(pointer("pointerup", 1, true, 250)));
    flush();
    expect(ratio()).toBe(0.75);
    expect(release).toHaveBeenCalledWith(1);

    // 폭이 좁아져 오른쪽 창이 최소 240px에 닿으면 실제 분할선은 360px에서 시작한다.
    divider.parentElement!.getBoundingClientRect = () => ({ width: 604, height: 800 }) as DOMRect;
    act(() => {
      divider.dispatchEvent(pointer("pointerdown", 3, true, 360));
      divider.dispatchEvent(pointer("pointermove", 3, true, 300));
    });
    flush();
    expect(ratio()).toBe(0.5);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      divider.dispatchEvent(pointer("pointermove", 3, true, 270));
      if (cancel === "Escape") {
        document.body.dispatchEvent(escape);
        divider.dispatchEvent(pointer("pointerup", 3, true, 270));
      } else {
        divider.dispatchEvent(pointer("pointercancel", 3, true, 0));
      }
      divider.dispatchEvent(pointer("lostpointercapture", 3, true, 0));
    });
    expect(frames.size).toBe(0);
    // 취소 시 화면에 보이던 60%가 아니라 창을 좁히기 전의 75%를 유지한다.
    expect(ratio()).toBe(0.75);
    if (cancel === "Escape") expect(escape.defaultPrevented).toBe(true);
    expect(release).toHaveBeenCalledWith(3);
    const idleEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.body.dispatchEvent(idleEscape);
    expect(idleEscape.defaultPrevented).toBe(false);

    act(() => {
      divider.dispatchEvent(pointer("pointerdown", 1, true, 360));
      divider.dispatchEvent(pointer("pointermove", 1, true, 300));
      divider.hasPointerCapture = () => false;
      divider.dispatchEvent(pointer("lostpointercapture", 1, true, 0));
    });
    flush();
    expect(ratio()).toBe(0.5);
    // 창 밖에서 버튼을 놓은 뒤 같은 마우스가 분할선을 지나도 크기는 유지된다.
    act(() => divider.dispatchEvent(pointer("pointermove", 1, true, 250)));
    flush();
    expect(ratio()).toBe(0.5);
    expect(release).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState({ tabs: initial.tabs, activeTabId: initial.activeTabId });
    vi.unstubAllGlobals();
  }
});

it("keeps the mouse release position when a primary pen touches the same divider", () => {
  const initial = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "tab", root: {
        kind: "split", id: "split", axis: "row", ratio: 0.5,
        first: makeLeaf("a", "va"), second: makeLeaf("b", "vb"),
      } }],
      activeTabId: "tab",
    });
    act(() => root.render(<SplitContainer tabId="tab" />));
    const divider = host.querySelector<HTMLElement>('[role="separator"]')!;
    divider.parentElement!.getBoundingClientRect = () => ({ width: 1004, height: 800 }) as DOMRect;
    divider.setPointerCapture = vi.fn();
    const send = (type: string, pointerType: string, pointerId: number, clientX: number) => {
      act(() => { divider.dispatchEvent(new PointerEvent(type, {
        bubbles: true, button: 0, isPrimary: true, pointerType, pointerId, clientX,
      })); });
    };
    send("pointerdown", "mouse", 1, 500);
    send("pointerdown", "pen", 2, 500);
    send("pointerup", "mouse", 1, 600);
    send("pointerup", "pen", 2, 400);
    expect(useWorkbenchStore.getState().tabs[0]).toMatchObject({ root: { ratio: 0.6 } });
    expect(divider.setPointerCapture).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState({ tabs: initial.tabs, activeTabId: initial.activeTabId });
    vi.unstubAllGlobals();
  }
});
