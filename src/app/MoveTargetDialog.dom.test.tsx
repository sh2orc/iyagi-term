import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { gridLayout, makeLeaf, MAX_PANES_PER_TAB } from "../features/terminal/splitTree";
import * as i18n from "../i18n";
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

  function render(modal: MoveTargetModal, tabs: TabState[], hostManager?: SessionController["hostManager"]) {
    useWorkbenchStore.setState({ tabs });
    const controller = { mergeTabs, movePaneToTab, detachPaneToNewTab, hostManager } as unknown as SessionController;
    act(() => root.render(
      <ControllerContext.Provider value={controller}>
        <MoveTargetDialog modal={modal} />
      </ControllerContext.Provider>,
    ));
  }

  function press(key: string, options: KeyboardEventInit = {}) {
    const list = host.querySelector('[role="listbox"]')!;
    act(() => { list.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...options })); });
  }

  it("목록이 스크롤돼 포인터 밑에 온 대상은 포인터가 움직여야 선택된다", () => {
    render({ kind: "merge-tab", tabId: "src" }, [tab("src"), tab("a"), tab("b"), tab("c")]);
    const options = [...host.querySelectorAll('[role="option"]')];
    const selected = () => options.findIndex(option => option.getAttribute("aria-selected") === "true");
    const move = (index: number, clientX: number) =>
      act(() => { options[index].dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX })); });
    move(0, 10);
    press("End");
    move(1, 10);
    expect(selected()).toBe(2);
    move(1, 11);
    expect(selected()).toBe(1);
  });

  it.each(["move-pane", "merge-tab"] as const)("같은 이름의 대상도 호스트와 작업 폴더로 구분한다 (%s)", kind => {
    const { panes, homeDir } = useWorkbenchStore.getState();
    const pane = (leafId: string, cwd: string, hostId = "local") => ({
      leafId, viewId: "view-" + leafId, sessionId: null, workloadId: null, title: "shell", cwd, hostId,
      homeDir: "/remote", phase: "live" as const, error: null, usage: null, flowBlocked: false,
    });
    const hosts = [{ host_id: "server", name: "build" }];
    const manager = { hosts: () => hosts, subscribe: () => () => undefined } as unknown as SessionController["hostManager"];
    useWorkbenchStore.setState({ homeDir: "/Users/me", panes: {
      "a-0": pane("a-0", "/Users/me/api"), "a-1": pane("a-1", "/Users/me/api"),
      "b-0": pane("b-0", "/remote/api", "server"), "b-1": pane("b-1", "/srv/web", "server"),
    } });
    try {
      render(kind === "move-pane" ? { kind, leafId: "src-0" } : { kind, tabId: "src" },
        [tab("src"), { ...tab("a", 2), title: "api" }, { ...tab("b", 2), title: "api" }], manager);
      const options = host.querySelectorAll<HTMLButtonElement>('[role="option"] button');
      expect(options[0].textContent).toContain("api #1");
      expect(options[0].querySelector(".move-target-locations")?.textContent).toBe("~/api");
      expect(options[0].querySelector(".move-target-locations")?.getAttribute("title")).toBe("/Users/me/api");
      act(() => useWorkbenchStore.getState().paneCwd("a-1", "/Users/me/token=private"));
      expect(options[0].outerHTML).not.toContain("token=private");
      expect(options[1].textContent).toContain("build:~/api");
      expect(options[1].textContent).toContain("build:/srv/web");
      act(() => useWorkbenchStore.getState().paneCwd("b-1", "/srv/new"));
      expect(options[1].textContent).toContain("build:/srv/new");
      act(() => options[1].click());
      if (kind === "move-pane") expect(movePaneToTab).toHaveBeenCalledWith("src-0", "b");
      else expect(mergeTabs).toHaveBeenCalledWith("src", "b");
    } finally {
      act(() => useWorkbenchStore.setState({ panes, homeDir }));
    }
  });

  it("대상 200개에서 방향키로 이동하면 이전·현재 행만 다시 그린다", () => {
    // 대상 행을 그릴 때 한 번씩 계산하는 창 개수 문구로 렌더링 횟수를 센다.
    let counts = 0;
    const translate = vi.spyOn(i18n, "useI18n").mockReturnValue({
      language: "ko",
      t(key, params) {
        if (key === "moveTarget.paneCount") counts++;
        return i18n.t(key, params);
      },
    });
    try {
      const targets = Array.from({ length: 200 }, (_, i) => tab("target-" + i));
      render({ kind: "merge-tab", tabId: "src" }, [tab("src"), ...targets]);
      expect(counts).toBe(targets.length);
      counts = 0;
      for (let i = 0; i < 10; i++) press("ArrowDown");
      expect(host.querySelector('[aria-selected="true"] .move-target-title')?.textContent).toBe("target-10");
      expect(counts).toBe(20);
      press("Enter");
      expect(mergeTabs).toHaveBeenCalledWith("src", "target-10");
    } finally {
      translate.mockRestore();
    }
  });

  it("초성으로 합칠 탭을 순환하며 가득 찬 탭은 건너뛰고 Enter로 확정한다", () => {
    render({ kind: "merge-tab", tabId: "src" }, [
      tab("src"), tab("작업"), tab("개발"), tab("기록", MAX_PANES_PER_TAB), tab("검토"),
    ]);
    const selected = () => host.querySelector('[aria-selected="true"] .move-target-title')?.textContent;
    press("ㄱ");
    expect(selected()).toBe("개발");
    press("ㄱ");
    expect(selected()).toBe("검토");
    press("ㄱ");
    expect(selected()).toBe("개발");
    expect(mergeTabs).not.toHaveBeenCalled();
    press("Enter");
    expect(mergeTabs).toHaveBeenCalledWith("src", "개발");
  });

  it("창 이동에서 단축키와 조합 중 입력은 무시하고 영문 첫 글자는 대소문자 없이 찾는다", () => {
    render({ kind: "move-pane", leafId: "src-0" }, [tab("src"), tab("first"), tab("Build")]);
    press("b", { metaKey: true });
    press("b", { isComposing: true });
    expect(host.querySelector('[aria-selected="true"]')?.textContent).toContain("first");
    press("b");
    press("z");
    press("Enter");
    expect(movePaneToTab).toHaveBeenCalledWith("src-0", "Build");
  });

  it.each(["ctrlKey", "altKey", "metaKey"] as const)("%s와 함께 누른 Enter는 탭 합치기를 확정하지 않는다", (modifier) => {
    render({ kind: "merge-tab", tabId: "src" }, [tab("src"), tab("first"), tab("chosen")]);
    press("ArrowDown");
    press("Enter", { [modifier]: true });
    expect(mergeTabs).not.toHaveBeenCalled();
    press("Enter");
    expect(mergeTabs.mock.calls).toEqual([["src", "chosen"]]);
  });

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
