import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import * as i18n from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { SplitContainer } from "./SplitContainer";
import { activitySessionKey, clearTerminalActivity, recordSessionOutput, useTerminalActivity } from "./activity";
import { makeLeaf, type SplitAxis, type SplitNode } from "./splitTree";

vi.mock("./TerminalPane", () => ({ TerminalPane: () => null }));

it.each<SplitAxis>(["row", "column"])("%s 분할선을 옮기고 Enter로 균등하게 맞출 때 다른 축의 분할선은 다시 렌더링하지 않는다", (axis) => {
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
  const label = vi.fn(i18n.t);
  const locale = vi.spyOn(i18n, "useI18n").mockReturnValue({ language: "ko", t: label });
  const crossLabel = axis === "row" ? "terminal.divider.column" : "terminal.divider.row";
  try {
    useWorkbenchStore.setState({ tabs: [{ kind: "terminal", id: "tab", title: "work", root: tree }], activeTabId: "tab" });
    act(() => root.render(<SplitContainer tabId="tab" />));
    const dividers = [...host.querySelectorAll<HTMLElement>('[role="separator"]')];
    const ratios = () => dividers.map(divider => Number(divider.getAttribute("aria-valuenow")));
    const inner = dividers[1];
    inner.parentElement!.getBoundingClientRect = () => ({ width: 4004, height: 2004 }) as DOMRect;
    expect(inner.tabIndex).toBe(0);
    inner.focus();
    const press = (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
      act(() => { document.activeElement!.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    // Alt+좌우는 브라우저의 뒤로·앞으로 가기에 맡긴다.
    for (const key of axis === "row" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"]) {
      expect(press(key, { altKey: true })).toBe(false);
      expect(ratios()).toEqual([70, 80, 60]);
      expect(document.activeElement).toBe(inner);
    }
    expect(press("Enter", { ctrlKey: true })).toBe(false);
    expect(ratios()).toEqual([70, 80, 60]);
    expect(label).toHaveBeenCalledWith(crossLabel);
    label.mockClear();
    expect(press(axis === "row" ? "ArrowRight" : "ArrowDown")).toBe(true);
    expect(ratios()).toEqual([70, 82, 60]);
    expect(press(axis === "row" ? "ArrowLeft" : "ArrowUp", { shiftKey: true })).toBe(true);
    expect(ratios()).toEqual([70, 72, 60]);
    expect(press("Enter")).toBe(true);
    expect(ratios()).toEqual([33, 50, 60]);
    expect(label).not.toHaveBeenCalledWith(crossLabel);
    expect(document.activeElement).toBe(inner);
  } finally {
    act(() => root.unmount());
    locale.mockRestore();
    host.remove();
    useWorkbenchStore.setState({ tabs, activeTabId });
    vi.unstubAllGlobals();
  }
});

it.each([
  { label: "Cmd", mods: { metaKey: true } },
  { label: "Ctrl+Shift", mods: { ctrlKey: true, shiftKey: true } },
])("$label+화살표는 분할선을 움직이지 않는다 — 창 사이 이동 단축키는 워크벤치가 처리한다", ({ mods }) => {
  const { tabs, activeTabId } = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    useWorkbenchStore.setState({
      tabs: [{
        kind: "terminal", id: "tab", title: "work",
        root: { kind: "split", id: "outer", axis: "row", ratio: 0.7, first: makeLeaf("a", "va"), second: makeLeaf("b", "vb") },
      }],
      activeTabId: "tab",
    });
    act(() => root.render(<SplitContainer tabId="tab" />));
    // 분할 비율의 한계는 부모 상자 크기로 계산한다 — 브라우저처럼 크기를 준다.
    host.querySelector<HTMLElement>(".split")!.getBoundingClientRect = () => ({ width: 1000, height: 800 }) as DOMRect;
    const divider = host.querySelector<HTMLElement>('[role="separator"]')!;
    const value = () => Number(divider.getAttribute("aria-valuenow"));
    divider.focus();
    const press = (options: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true, ...options });
      act(() => { document.activeElement!.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(press(mods)).toBe(false);
    expect(value()).toBe(70);
    // 맨 화살표는 그대로 분할선을 옮긴다.
    expect(press({})).toBe(true);
    expect(value()).toBe(68);
    expect(document.activeElement).toBe(divider);
  } finally {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState({ tabs, activeTabId });
    vi.unstubAllGlobals();
  }
});


it("보이는 탭과 다른 탭의 출력을 구분하고, 탭을 내리면 미확인 추적을 다시 시작한다", () => {
  const { tabs, activeTabId } = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  act(() => {
    clearTerminalActivity("sa");
    clearTerminalActivity("sb");
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "work", root: makeLeaf("a", "va", "sa") }],
      activeTabId: "tab",
    });
    root.render(<SplitContainer tabId="tab" />);
  });
  try {
    act(() => recordSessionOutput("sa"));
    expect(useTerminalActivity.getState().unread.has("sa")).toBe(false);
    act(() => recordSessionOutput("sb"));
    expect(useTerminalActivity.getState().unread.has("sb")).toBe(true);

    act(() => root.unmount());
    act(() => recordSessionOutput("sa"));
    expect(useTerminalActivity.getState().unread.has("sa")).toBe(true);
  } finally {
    act(() => {
      root.unmount();
      clearTerminalActivity("sa");
      clearTerminalActivity("sb");
    });
    host.remove();
    useWorkbenchStore.setState({ tabs, activeTabId });
    vi.unstubAllGlobals();
  }
});

it("does not mark another host's matching session as visible", () => {
  const { tabs, activeTabId, panes } = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const remoteKey = activitySessionKey("remote", "shared");
  try {
    act(() => {
      useWorkbenchStore.setState({
        tabs: [{ kind: "terminal", id: "tab", title: "work", root: makeLeaf("a", "va", "shared") }],
        activeTabId: "tab",
        panes: { a: { leafId: "a", viewId: "va", sessionId: "shared", hostId: "local" } as PaneMeta },
      });
      root.render(<SplitContainer tabId="tab" />);
    });
    act(() => recordSessionOutput("shared", "remote"));
    expect(useTerminalActivity.getState().unread.has(remoteKey)).toBe(true);
    act(() => recordSessionOutput("shared", "local"));
    expect(useTerminalActivity.getState().unread.has("shared")).toBe(false);
  } finally {
    act(() => { root.unmount(); clearTerminalActivity("shared"); clearTerminalActivity(remoteKey); });
    host.remove();
    useWorkbenchStore.setState({ tabs, activeTabId, panes });
  }
});

it("워크벤치를 덮는 화면이 열려 있는 동안의 출력은 미확인으로 남기고, 터미널로 돌아오면 읽은 것으로 한다", () => {
  const { tabs, activeTabId, modal } = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  act(() => {
    clearTerminalActivity("sa");
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "work", root: makeLeaf("a", "va", "sa") }],
      activeTabId: "tab",
    });
    root.render(<SplitContainer tabId="tab" />);
  });
  try {
    const unread = () => useTerminalActivity.getState().unread.has("sa");
    // 터미널이 보이는 동안의 출력은 보고 있는 사람이 있다.
    act(() => recordSessionOutput("sa"));
    expect(unread()).toBe(false);
    // 통합 관제는 터미널을 덮는다 — 그 화면의 로봇 카드가 이 출력을 '새 출력'으로 보여야 한다.
    act(() => useWorkbenchStore.setState({ modal: { kind: "mission-list" } }));
    act(() => recordSessionOutput("sa"));
    expect(unread()).toBe(true);
    // 통합 관제에서 AI 오피스로 넘어가도 화면은 덮여 있다 — 미확인 표시를 이어 간다.
    act(() => useWorkbenchStore.setState({ modal: { kind: "ai-office" } }));
    expect(unread()).toBe(true);
    // 덮개가 닫히면 터미널이 다시 보이므로 읽은 것으로 한다.
    act(() => useWorkbenchStore.setState({ modal: null }));
    expect(unread()).toBe(false);
    act(() => recordSessionOutput("sa"));
    expect(unread()).toBe(false);
  } finally {
    act(() => { root.unmount(); clearTerminalActivity("sa"); });
    host.remove();
    useWorkbenchStore.setState({ tabs, activeTabId, modal });
    vi.unstubAllGlobals();
  }
});
