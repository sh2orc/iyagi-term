import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ActionMenu, actionMenuPosition } from "./ActionMenu";

it.each(["isComposing", "keyCode"] as const)("IME %s 조합 중에는 메뉴를 이동·실행·닫지 않고 일반 Enter만 실행한다", signal => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onClose = vi.fn();
  const rename = vi.fn();
  const closeTerminal = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    act(() => root.render(<ActionMenu x={10} y={10} label="터미널 메뉴" onClose={onClose}
      items={[{ label: "이름 바꾸기", onSelect: rename }, { label: "터미널 창 닫기", onSelect: closeTerminal }]} />));
    const menu = document.body.querySelector<HTMLElement>('[role="menu"]')!;
    const first = menu.querySelector<HTMLButtonElement>("button")!;
    expect(document.activeElement).toBe(first);
    const press = (key: string, composing = false) => {
      const event = new KeyboardEvent("keydown", {
        key, bubbles: true, cancelable: true, isComposing: composing && signal === "isComposing",
      });
      if (composing && signal === "keyCode") Object.defineProperty(event, "keyCode", { value: 229 });
      act(() => { first.dispatchEvent(event); });
    };

    press("ㅌ", true);
    expect(document.activeElement).toBe(first);
    press("Enter", true);
    press("Escape", true);
    expect(menu.isConnected).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    expect(closeTerminal).not.toHaveBeenCalled();

    press("Enter");
    expect(rename).toHaveBeenCalledOnce();
    expect(closeTerminal).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps a tall pane menu scrollable and its last action reachable by keyboard", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onClose = vi.fn();
  const onSelect = vi.fn();
  const items = Array.from({ length: 12 }, (_, index) => ({ label: `Action ${index + 1}`, onSelect }));
  const position = actionMenuPosition(200, 230, items.length, { width: 300, height: 240 });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    act(() => root.render(<ActionMenu {...position} label="Pane menu" items={items} onClose={onClose} />));
    const menu = document.body.querySelector<HTMLElement>('[role="menu"]')!;
    const buttons = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')];
    expect(position.y).toBe(8);
    expect(menu.style.maxHeight).toBe("calc(100vh - 16px)");
    expect(menu.style.overflowY).toBe("auto");
    expect(buttons.every((button) => button.style.flexShrink === "0")).toBe(true);
    expect(document.activeElement).toBe(buttons[0]);

    act(() => buttons[0].dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
    expect(document.activeElement).toBe(buttons[11]);
    act(() => buttons[11].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
