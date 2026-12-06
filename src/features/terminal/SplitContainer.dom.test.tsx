import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { SplitContainer } from "./SplitContainer";
import { makeLeaf, type SplitAxis, type SplitNode } from "./splitTree";

vi.mock("./TerminalPane", () => ({ TerminalPane: () => null }));

it.each<SplitAxis>(["row", "column"])("Enter로 %s 분할선의 축 그룹만 균등하게 맞추고 초점을 유지한다", (axis) => {
  const tree: SplitNode = {
    kind: "split", id: "outer", axis, ratio: 0.7, first: makeLeaf("a", "va"),
    second: {
      kind: "split", id: "inner", axis, ratio: 0.8, first: makeLeaf("b", "vb"),
      second: {
        kind: "split", id: "cross", axis: axis === "row" ? "column" : "row", ratio: 0.6,
        first: makeLeaf("c", "vc"), second: makeLeaf("d", "vd"),
      },
    },
  };
  const { tabs, activeTabId } = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    useWorkbenchStore.setState({ tabs: [{ kind: "terminal", id: "tab", title: "work", root: tree }], activeTabId: "tab" });
    act(() => root.render(<SplitContainer tabId="tab" />));
    const dividers = [...host.querySelectorAll<HTMLElement>('[role="separator"]')];
    const ratios = () => dividers.map(divider => Number(divider.getAttribute("aria-valuenow")));
    const inner = dividers[1];
    expect(inner.tabIndex).toBe(0);
    inner.focus();
    const enter = (options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options });
      act(() => { document.activeElement!.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(enter({ ctrlKey: true })).toBe(false);
    expect(ratios()).toEqual([70, 80, 60]);
    expect(enter()).toBe(true);
    expect(ratios()).toEqual([33, 50, 60]);
    expect(document.activeElement).toBe(inner);
  } finally {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState({ tabs, activeTabId });
    vi.unstubAllGlobals();
  }
});
