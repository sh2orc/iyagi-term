import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ContextMenuList } from "./ContextMenu";
import type { ContextMenuEntry } from "./contextMenuTypes";

it("터미널 메뉴는 Ctrl·Command 단축키를 가로채지 않고 상위 화면에 전달한다", () => {
  const entries: ContextMenuEntry[] = [
    { kind: "item", id: "first", label: "First" },
    { kind: "item", id: "second", label: "Second" },
  ];
  const onClose = vi.fn();
  const onSelect = vi.fn();
  const onActiveChange = vi.fn();
  const parentKey = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    act(() => root.render(
      <div onKeyDown={parentKey}>
        <ContextMenuList entries={entries} x={0} y={0} ariaLabel="Terminal menu" activeId="first"
          onClose={onClose} onSelect={onSelect} onActiveChange={onActiveChange} />
      </div>,
    ));
    const menu = host.querySelector<HTMLElement>('[role="menu"]')!;
    for (const options of [
      { key: "ArrowRight", metaKey: true },
      { key: "ArrowLeft", ctrlKey: true },
      { key: "Home", ctrlKey: true },
      { key: "End", metaKey: true },
      { key: "Enter", ctrlKey: true },
      { key: "c", metaKey: true },
    ]) {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...options });
      act(() => menu.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
    }
    expect(onClose.mock.calls).toEqual(Array.from({ length: 6 }, () => ["outside"]));
    expect(parentKey).toHaveBeenCalledTimes(6);
    expect(onSelect).not.toHaveBeenCalled();
    expect(onActiveChange).not.toHaveBeenCalled();

    const modifier = new KeyboardEvent("keydown", { key: "Control", ctrlKey: true, bubbles: true, cancelable: true });
    act(() => menu.dispatchEvent(modifier));
    expect(onClose).toHaveBeenCalledTimes(6);
    const arrow = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    act(() => menu.dispatchEvent(arrow));
    expect(arrow.defaultPrevented).toBe(true);
    expect(onActiveChange).toHaveBeenCalledWith("second");
    expect(parentKey).toHaveBeenCalledTimes(7);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
