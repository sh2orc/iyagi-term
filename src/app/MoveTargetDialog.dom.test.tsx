import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { gridLayout, makeLeaf, MAX_PANES_PER_TAB } from "../features/terminal/splitTree";
import { useWorkbenchStore, type TabState } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { MoveTargetDialog } from "./MoveTargetDialog";
import type { MoveTargetModal } from "./moveTargets";

function tab(id: string, count = 1): TabState {
  const leaves = Array.from({ length: count }, (_, i) => makeLeaf(`${id}-${i}`, `view-${id}-${i}`));
  let split = 0;
  return { kind: "terminal", id, title: id, root: gridLayout(leaves, () => `${id}-split-${++split}`) };
}

describe("이동·합치기 대상 선택", () => {
  let host: HTMLDivElement;
  let root: Root;
  const mergeTabs = vi.fn();
  const movePaneToTab = vi.fn();
  const detachPaneToNewTab = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState({ tabs: [] });
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  function render(modal: MoveTargetModal, tabs: TabState[]) {
    useWorkbenchStore.setState({ tabs });
    const controller = { mergeTabs, movePaneToTab, detachPaneToNewTab } as unknown as SessionController;
    act(() => root.render(
      <ControllerContext.Provider value={controller}>
        <MoveTargetDialog modal={modal} />
      </ControllerContext.Provider>,
    ));
  }

  function press(key: string) {
    const list = host.querySelector('[role="listbox"]')!;
    act(() => { list.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
  }

  it("탭 순서가 바뀌어도 처음 고른 대상으로 합친다", () => {
    const tabs = [tab("src"), tab("first"), tab("chosen")];
    render({ kind: "merge-tab", tabId: "src" }, tabs);
    press("ArrowDown");
    act(() => useWorkbenchStore.setState({ tabs: [tabs[0], tabs[2], tabs[1]] }));
    expect(host.querySelector('[aria-selected="true"]')?.textContent).toContain("chosen");
    press("Enter");
    expect(mergeTabs).toHaveBeenCalledWith("src", "chosen");
  });

  it("대상이 사라지면 Enter로 다른 탭에 보내지 않고, 다시 고를 때 가득 찬 탭을 건너뛴다", () => {
    const tabs = [tab("src"), tab("chosen"), tab("full", MAX_PANES_PER_TAB), tab("other")];
    render({ kind: "move-pane", leafId: "src-0" }, tabs);
    act(() => useWorkbenchStore.setState({ tabs: [tabs[0], tabs[2], tabs[3]] }));
    press("Enter");
    expect(host.querySelector('[aria-selected="true"]')).toBeNull();
    expect(movePaneToTab).not.toHaveBeenCalled();
    press("ArrowDown");
    press("Enter");
    expect(movePaneToTab).toHaveBeenCalledWith("src-0", "other");
  });

  it("새 탭으로 분리할 수 없게 되면 같은 자리에 나타난 탭을 선택하지 않는다", () => {
    render({ kind: "move-pane", leafId: "src-0" }, [tab("src", 2), tab("other")]);
    act(() => useWorkbenchStore.setState({ tabs: [tab("src"), tab("other")] }));
    press("Enter");
    expect(movePaneToTab).not.toHaveBeenCalled();
    expect(detachPaneToNewTab).not.toHaveBeenCalled();
  });
});
