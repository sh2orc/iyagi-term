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

  it("Home·End로 비활성 행을 건너뛰어 처음과 마지막 대상으로 이동하고 선택한다", () => {
    const tabs = [tab("src"), tab("full-first", MAX_PANES_PER_TAB), tab("first"), tab("last"), tab("full-last", MAX_PANES_PER_TAB)];
    render({ kind: "merge-tab", tabId: "src" }, tabs);
    const list = host.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(document.activeElement).toBe(list);
    expect(host.querySelector('[aria-selected="true"]')?.textContent).toContain("first");
    press("End");
    expect(host.querySelector('[aria-selected="true"]')?.id).toBe("move-target-option-2");
    expect(list.getAttribute("aria-activedescendant")).toBe(host.querySelector('[aria-selected="true"]')?.id);
    press("Home");
    expect(host.querySelector('[aria-selected="true"]')?.id).toBe("move-target-option-1");
    press("End");
    press("Enter");
    expect(mergeTabs).toHaveBeenCalledOnce();
    expect(mergeTabs).toHaveBeenCalledWith("src", "last");
  });

  it("창 이동에서도 Home으로 새 탭을 선택할 수 있다", () => {
    render({ kind: "move-pane", leafId: "src-0" }, [tab("src", 2), tab("other")]);
    press("End");
    expect(host.querySelector('[aria-selected="true"]')?.id).toBe("move-target-option-1");
    press("Home");
    expect(host.querySelector('[aria-selected="true"]')?.id).toBe("move-target-option-0");
    press("Enter");
    expect(detachPaneToNewTab).toHaveBeenCalledWith("src-0");
  });

  it("선택 가능한 대상이 없으면 Home·End·Enter로 작업을 실행하지 않는다", () => {
    render({ kind: "merge-tab", tabId: "src" }, [tab("src"), tab("full", MAX_PANES_PER_TAB)]);
    press("End");
    press("Home");
    press("Enter");
    expect(host.querySelector('[aria-selected="true"]')).toBeNull();
    expect(mergeTabs).not.toHaveBeenCalled();
  });
});
