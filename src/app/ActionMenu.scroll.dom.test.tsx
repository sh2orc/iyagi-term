import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ActionMenu, actionMenuPosition } from "./ActionMenu";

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
