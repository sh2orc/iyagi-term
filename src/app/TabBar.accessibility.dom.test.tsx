/**
 * 탭 막대의 tablist 계약(happy-dom): 탭만 tablist에 담기고(새 탭 단추·복원 안내는 바깥), Tab 정지점은
 * 활성 탭 하나이며(로빙 tabIndex), 좌우 화살표·Home/End는 초점만 옮긴다 — 활성 탭은 Enter/Space가
 * 고른다(수동 활성화). 화살표가 활성 탭까지 바꾸면 지나가는 탭마다 터미널이 다시 붙는다.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { useMissionStore } from "../features/missions/store";
import { fakeTask } from "../features/missions/testSupport";
import { SessionController } from "../features/terminal/sessionController";
import { decodeWorkspace, encodeWorkspace } from "../store/workspaceStorage";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";

let host: HTMLDivElement;
let root: Root;
let client: MockDaemonClient;
let previous: ReturnType<typeof useWorkbenchStore.getState>;
let previousHistoryState: unknown;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // happy-dom은 테스트 간 방문 기록을 공유하므로 이전 탭 선택을 복원하지 않게 한다.
  previousHistoryState = window.history.state;
  window.history.replaceState(null, "");
  previous = useWorkbenchStore.getState();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  client = new MockDaemonClient({ resourceIntervalMs: 0 });
});

afterEach(() => {
  act(() => root.unmount());
  window.history.replaceState(previousHistoryState, "");
  host.remove();
  client.dispose();
  useWorkbenchStore.setState(previous);
  vi.unstubAllGlobals();
});

/** 탭 n개를 만들고 첫 탭을 활성으로 둔 뒤 워크벤치를 띄운다. 돌려주는 값은 탭 요소들(순서대로). */
async function mountTabs(count: number): Promise<HTMLElement[]> {
  act(() => {
    const store = useWorkbenchStore.getState();
    for (let index = 0; index < count; index += 1) store.addTab(`tab-${index + 1}`, `탭 ${index + 1}`);
    useWorkbenchStore.getState().setActiveTab("tab-1");
  });
  await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
  return [...host.querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]')];
}

function key(target: Element, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
}

describe("탭 막대 tablist", () => {
  it("비활성 탭에서 보조 키가 붙은 F2는 가로채지 않고 F2만 이름 편집을 연다", async () => {
    const [first, second] = await mountTabs(2);
    first.focus();
    key(first, { key: "ArrowRight" });
    for (const modifier of ["ctrlKey", "altKey", "metaKey", "shiftKey"]) {
      const event = key(second, { key: "F2", code: "F2", [modifier]: true });
      expect(useWorkbenchStore.getState().renamingTabId).toBeNull();
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement === second).toBe(true);
    }
    expect(key(second, { key: "F2", code: "F2" }).defaultPrevented).toBe(true);
    expect(second.querySelector("input")).toBe(document.activeElement);
    expect(useWorkbenchStore.getState().activeTabId).toBe("tab-1");
  });

  it("비활성 탭을 탐색하는 중 창 최대화 단축키로 선택 탭이 바뀌지 않는다", async () => {
    const [first, second] = await mountTabs(2);
    const dispatch = vi.spyOn(SessionController.prototype, "dispatchShortcut").mockImplementation(() => {});
    try {
      first.focus();
      key(first, { key: "ArrowRight" });
      expect(document.activeElement).toBe(second);
      key(second, { key: "Enter", code: "Enter", metaKey: true, shiftKey: true });
      expect(dispatch.mock.calls).toEqual([["maximize-pane"]]);
      expect(useWorkbenchStore.getState().activeTabId).toBe("tab-1");
      expect(first.getAttribute("aria-selected")).toBe("true");
      expect(second.getAttribute("aria-selected")).toBe("false");
      key(second, { key: "Enter", code: "Enter" });
      expect(useWorkbenchStore.getState().activeTabId).toBe("tab-2");
    } finally {
      dispatch.mockRestore();
    }
  });

  it("닫기 단추에서 ⌘2로 전환하면 이전 탭의 닫기 대신 선택한 탭에서 탐색을 이어간다", async () => {
    const [first, second, third] = await mountTabs(3);
    const close = first.querySelector<HTMLButtonElement>(".tab-close")!;
    act(() => { first.focus(); close.focus(); });
    expect(document.activeElement).toBe(close);
    expect(key(close, { key: "2", code: "Digit2", metaKey: true }).defaultPrevented).toBe(true);
    expect(second.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement === second).toBe(true);
    expect(close.tabIndex).toBe(-1);
    key(second, { key: "ArrowRight" });
    expect(document.activeElement === third).toBe(true);
    expect(second.getAttribute("aria-selected")).toBe("true");
  });

  it.each(["loading", "not-found"])("첫 탭 정지점인 본문 바로가기는 미션 상세가 없어도 이름 있는 본문에 초점을 둔다 (%s)", async state => {
    if (state === "loading") vi.spyOn(client, "missionSnapshot").mockImplementation(() => new Promise<never>(() => {}));
    useWorkbenchStore.getState().openMissionTab("loading-mission", "배포 확인");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    await act(async () => { await vi.dynamicImportSettled(); });
    const skip = host.querySelector<HTMLAnchorElement>('a[href="#workbench-main"]')!;
    expect(host.querySelector("a[href], button, input, [tabindex='0']") === skip).toBe(true);
    expect(skip.tabIndex).toBe(0);
    expect(skip.textContent).toBe(t("app.aria.skipToContent"));
    const loading = host.querySelector<HTMLElement>(".mission-page-loading")!;
    expect(loading.classList.contains("mission-not-found")).toBe(state === "not-found");
    act(() => { skip.focus(); skip.click(); });
    expect(document.activeElement === loading).toBe(true);
    expect(loading.getAttribute("role")).toBe("main");
    expect(loading.getAttribute("aria-label")).toBe(t(state === "loading" ? "missions.tabTitle" : "missions.notFound.title"));
    expect(loading.tabIndex).toBe(-1);
  });

  it("탭 막대에서 ⌘2로 미션을 선택하면 초점과 표시된 패널이 함께 이동한다", async () => {
    const store = useWorkbenchStore.getState();
    store.addTab("first", "터미널");
    store.openMissionTab("shortcut-mission", "배포 확인");
    store.setActiveTab("first");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    const [first, second] = host.querySelectorAll<HTMLElement>('[role="tab"]');
    first.focus();
    expect(key(first, { key: "2", code: "Digit2", metaKey: true }).defaultPrevented).toBe(true);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(first.getAttribute("aria-selected")).toBe("false");
    expect(second.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector('[role="tabpanel"]:not([hidden])')?.id).toBe(second.getAttribute("aria-controls"));
    expect(document.activeElement === second).toBe(true);
  });

  it("공백 제목으로 복원한 터미널 탭과 패널은 선택 상태와 기본 이름을 함께 제공한다", async () => {
    const restored = decodeWorkspace(encodeWorkspace({
      tabs: [{ kind: "terminal", id: "blank", title: "   ", root: null }],
      panes: {}, activeTabId: "blank", focusedLeafId: null,
    }))!;
    act(() => useWorkbenchStore.setState(restored));
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    const tab = host.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!;
    const title = t("app.tabTitle", { index: 1 });
    expect(document.getElementById(tab.getAttribute("aria-labelledby")!)?.textContent?.trim()).toBe(title);
    expect(tab.getAttribute("aria-label")).toBe(title);
    const panel = document.getElementById(tab.getAttribute("aria-controls")!)!;
    expect(panel.getAttribute("aria-labelledby")).toBe(tab.id);
    expect(panel.hidden).toBe(false);
  });

  it("복원한 터미널·미션·에이전트 탭마다 이름과 패널이 고유한 ID로 연결된다", async () => {
    const restored = decodeWorkspace(encodeWorkspace({
      tabs: [
        { kind: "terminal", id: "a b", title: "개발", root: null },
        { kind: "mission", id: "a%20b", missionId: "m", title: "" },
        { kind: "agent-view", id: "label-a%20b", missionId: "m", taskId: "task", title: "" },
      ],
      panes: {}, activeTabId: "a b", focusedLeafId: null,
    }))!;
    act(() => useWorkbenchStore.setState(restored));
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    const tabs = [...host.querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]')];
    expect(tabs).toHaveLength(3);
    const resolve = (element: HTMLElement, attribute: string) => {
      const id = element.getAttribute(attribute);
      expect(id).toMatch(/^\S+$/);
      const matches = host.querySelectorAll<HTMLElement>(`[id="${id}"]`);
      expect(matches).toHaveLength(1);
      return matches[0];
    };
    for (const tab of tabs) {
      const panel = resolve(tab, "aria-controls");
      expect(panel.getAttribute("role")).toBe("tabpanel");
      expect(resolve(panel, "aria-labelledby")).toBe(tab);
      const name = resolve(tab, "aria-labelledby").textContent?.trim();
      expect(name).toBeTruthy();
      expect(tab.getAttribute("aria-label")).toBe(name);
      expect(panel.hidden).toBe(tab.getAttribute("aria-selected") !== "true");
    }
    act(() => tabs[0].focus());
    for (const tab of tabs.slice(1)) {
      const previousTitle = document.title;
      key(document.activeElement!, { key: "ArrowRight" });
      expect(document.activeElement === tab).toBe(true);
      expect(tab.getAttribute("aria-selected")).toBe("false");
      expect(document.title).toBe(previousTitle);
      await act(async () => { key(tab, { key: "Enter" }); });
      expect(tab.tabIndex).toBe(0);
      expect(tab.getAttribute("aria-selected")).toBe("true");
      expect(resolve(tab, "aria-controls").hidden).toBe(false);
      expect(document.title).toBe(t("missions.tabTitle") + " — IYAGI Terminal");
    }
  });

  it("복원된 에이전트 탭과 패널은 동기화 전에도 이름이 있고 작업 제목을 함께 반영한다", async () => {
    await mountTabs(1);
    const restored = decodeWorkspace(encodeWorkspace({
      tabs: [{ kind: "agent-view", id: "view", missionId: "m", taskId: "task", title: "이전 제목" }],
      panes: {}, activeTabId: "view", focusedLeafId: null,
    }))!;
    act(() => useWorkbenchStore.setState(s => ({ tabs: [...s.tabs, ...restored.tabs] })));
    const tab = host.querySelector<HTMLElement>('[role="tab"][data-tab-id="view"]')!;
    const panel = document.getElementById(tab.getAttribute("aria-controls")!)!;
    expect(panel.getAttribute("role")).toBe("tabpanel");
    expect(panel.getAttribute("aria-labelledby")).toBe(tab.id);
    const label = () => document.getElementById(tab.getAttribute("aria-labelledby")!)?.textContent;
    expect(label()).toBe(t("missions.tabTitle"));
    expect(tab.getAttribute("aria-label")).toBe(label());
    const { tasks } = useMissionStore.getState();
    try {
      const task = fakeTask("m", "running", { id: "task", title: "접근성 점검" });
      act(() => useMissionStore.setState({ tasks: { ...tasks, task } }));
      expect(label()).toBe(task.title);
      expect(tab.getAttribute("aria-label")).toBe(task.title);
      expect(document.getElementById(panel.getAttribute("aria-labelledby")!)).toBe(tab);
    } finally {
      act(() => useMissionStore.setState({ tasks }));
    }
  });

  it("48개 탭 중 두 탭을 전환해도 나머지 46개의 제목은 다시 읽지 않는다", async () => {
    const tabs = await mountTabs(48);
    let reads = 0;
    act(() => useWorkbenchStore.setState(state => ({
      tabs: state.tabs.map((tab, index) => index < 2 ? tab : {
        ...tab, get title() { reads++; return tab.title; },
      }),
    })));
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    for (let i = 0; i < 10; i++) {
      const next = (i + 1) % 2;
      act(() => useWorkbenchStore.getState().setActiveTab(`tab-${next + 1}`));
      expect(tabs[next].getAttribute("aria-selected")).toBe("true");
    }
    expect(reads).toBe(0);
  });

  it("안내 문구가 바뀌어도 48개 탭의 제목을 다시 읽지 않고 이름 변경은 반영한다", async () => {
    const tabs = await mountTabs(48);
    expect(tabs).toHaveLength(48);
    let reads = 0;
    act(() => useWorkbenchStore.setState(state => ({
      tabs: state.tabs.map(tab => ({ ...tab, get title() { reads++; return tab.title; } })),
    })));
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    for (let i = 0; i < 10; i++) {
      act(() => useWorkbenchStore.getState().setToast(`안내 ${i}`));
    }
    expect(host.textContent).toContain("안내 9");
    expect(reads).toBe(0);
    act(() => useWorkbenchStore.getState().renameTab("tab-48", "새 이름"));
    expect(tabs[47].textContent).toContain("새 이름");
  });

  it("탭만 tablist 안에 있고, 새 탭 단추와 복원 안내는 목록 밖에 있다", async () => {
    const tabs = await mountTabs(3);
    expect(tabs).toHaveLength(3);
    const lists = host.querySelectorAll<HTMLElement>('[role="tablist"]');
    expect(lists).toHaveLength(1);
    const list = lists[0];
    expect([...list.children]).toEqual(tabs);
    expect([...list.children].every(child => child.getAttribute("role") === "tab")).toBe(true);
    // 단추(+)와 복원 안내(role="status")는 탭이 아니다 — tablist에 들어가면 화살표 이동이 그쪽으로 샌다.
    expect(list.querySelector(".tab-add")).toBeNull();
    expect(list.querySelector('[role="status"]')).toBeNull();
    expect(host.querySelector(".tab-add")).not.toBeNull();
  });

  it("Tab 정지점은 활성 탭 하나뿐이다(로빙 tabIndex)", async () => {
    const tabs = await mountTabs(3);
    const stops = tabs.filter(tab => tab.tabIndex === 0);
    expect(stops).toHaveLength(1);
    expect(stops[0].getAttribute("aria-selected")).toBe("true");
    expect(stops[0].dataset.tabId).toBe(useWorkbenchStore.getState().activeTabId);
    for (const tab of tabs) {
      if (tab === stops[0]) continue;
      expect(tab.tabIndex).toBe(-1);
    }
  });

  it("탭이 많아도 초점이 있는 탭의 닫기 단추만 Tab 순서에 들어가고 대상 이름을 알린다", async () => {
    const tabs = await mountTabs(24);
    const closeStops = () => [...host.querySelectorAll<HTMLButtonElement>(".tab-close")].filter(button => button.tabIndex === 0);
    expect(closeStops()).toHaveLength(0);
    act(() => tabs[0].focus());
    expect(closeStops()).toHaveLength(1);
    expect(closeStops()[0].closest('[role="tab"]')).toBe(tabs[0]);

    key(tabs[0], { key: "End" });
    expect(document.activeElement).toBe(tabs[23]);
    expect(closeStops()).toHaveLength(1);
    const [close] = closeStops();
    expect(close.closest('[role="tab"]')).toBe(tabs[23]);
    expect(close.getAttribute("aria-label")).toBe(t("app.closeTab", { title: "탭 24" }));
    act(() => close.focus());
    expect(document.activeElement).toBe(close);
    expect(close.tabIndex).toBe(0);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");

    act(() => host.querySelector<HTMLButtonElement>(".tab-add")!.focus());
    expect(closeStops()).toHaveLength(0);
    expect(tabs.filter(tab => tab.tabIndex === 0)).toEqual([tabs[0]]);
  });

  it.each([
    { kind: "mission", id: "tab-m", missionId: "m-1", title: "로그인 개선" },
    { kind: "agent-view", id: "tab-m", missionId: "m-1", taskId: "task-1", title: "로그인 검토" },
  ] as const)("비활성 $kind 탭의 닫기 단추는 이름을 알리고 키보드로 닫으면 활성 탭에 초점을 돌린다", async tab => {
    const [active, next] = await mountTabs(2);
    act(() => useWorkbenchStore.setState(s => ({ tabs: [...s.tabs, tab] })));
    active.focus();
    key(active, { key: "End" });
    const mission = host.querySelector<HTMLElement>('[data-tab-id="tab-m"]')!;
    expect(document.activeElement).toBe(mission);
    const close = mission.querySelector<HTMLButtonElement>(".tab-close")!;
    expect(close.getAttribute("aria-label")).toBe(t("app.closeTab", { title: tab.title }));
    expect(close.tabIndex).toBe(0);
    close.focus();
    act(() => close.click());
    expect(mission.isConnected).toBe(false);
    expect(document.activeElement === active).toBe(true);
    key(active, { key: "ArrowRight" });
    expect(document.activeElement).toBe(next);
  });

  it("마지막 빈 탭을 키보드로 닫으면 선택 표시가 사라지고 새 탭 단추에 초점이 남는다", async () => {
    const [tab] = await mountTabs(1);
    const close = tab.querySelector<HTMLButtonElement>(".tab-close")!;
    act(() => { tab.focus(); close.focus(); });
    expect(document.activeElement).toBe(close);
    await act(async () => close.click());
    await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    expect(tab.isConnected).toBe(false);
    expect(host.querySelector('[role="tab"][aria-selected="true"]')).toBeNull();
    expect(host.querySelector('[role="tabpanel"]')).toBeNull();
    const add = host.querySelector<HTMLButtonElement>(".tab-add")!;
    expect(add.getAttribute("aria-label")).toBe(t("app.newTab"));
    expect(document.activeElement === add).toBe(true);
  });

  it("활성 빈 탭을 키보드로 닫으면 새로 선택된 탭에서 탐색을 이어간다", async () => {
    const [first, second, third] = await mountTabs(3);
    await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    first.focus();
    const close = first.querySelector<HTMLButtonElement>(".tab-close")!;
    close.focus();
    await act(async () => close.click());
    await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    expect(first.isConnected).toBe(false);
    expect(second.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(second);
    key(second, { key: "ArrowRight" });
    expect(document.activeElement).toBe(third);
    expect(second.getAttribute("aria-selected")).toBe("true");
  });

  it("ArrowRight·ArrowLeft는 다음·이전 탭으로 초점을 옮기고 양 끝에서 감싼다", async () => {
    const tabs = await mountTabs(3);
    const activeId = useWorkbenchStore.getState().activeTabId;
    tabs[0].focus();
    expect(key(tabs[0], { key: "ArrowRight" }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(tabs[1]);
    key(tabs[1], { key: "ArrowRight" });
    expect(document.activeElement).toBe(tabs[2]);
    // 마지막에서 한 번 더 — 처음으로 돌아온다.
    key(tabs[2], { key: "ArrowRight" });
    expect(document.activeElement).toBe(tabs[0]);
    key(tabs[0], { key: "ArrowLeft" });
    expect(document.activeElement).toBe(tabs[2]);
    key(tabs[2], { key: "ArrowLeft" });
    expect(document.activeElement).toBe(tabs[1]);
    // 초점만 움직였다 — 활성 탭(터미널)은 그대로다(수동 활성화).
    expect(useWorkbenchStore.getState().activeTabId).toBe(activeId);
    expect(document.activeElement!.getAttribute("aria-selected")).toBe("false");
  });

  it("Home·End는 처음·마지막 탭으로 초점을 옮기고 활성 탭은 바꾸지 않는다", async () => {
    const tabs = await mountTabs(4);
    const activeId = useWorkbenchStore.getState().activeTabId;
    tabs[2].focus();
    key(tabs[2], { key: "End" });
    expect(document.activeElement).toBe(tabs[3]);
    key(tabs[3], { key: "Home" });
    expect(document.activeElement).toBe(tabs[0]);
    expect(useWorkbenchStore.getState().activeTabId).toBe(activeId);
  });

  it("활성 탭과 콘텐츠 패널을 양방향으로 연결하고 전환 뒤에도 유지한다", async () => {
    const tabs = await mountTabs(2);
    const panel = () => host.querySelector<HTMLElement>('[role="tabpanel"]');
    expect(tabs[0].getAttribute("aria-controls")).toBe(panel()?.id);
    expect(panel()?.getAttribute("aria-labelledby")).toBe(tabs[0].id);

    act(() => tabs[1].click());
    expect(tabs[1].getAttribute("aria-controls")).toBe(panel()?.id);
    expect(panel()?.getAttribute("aria-labelledby")).toBe(tabs[1].id);
  });

  it("화살표로 탐색한 비활성 탭도 패널과 연결되고 Enter로 선택한 탭의 패널만 표시된다", async () => {
    const tabs = await mountTabs(2);
    const checkPanels = (selected: HTMLElement) => {
      for (const tab of tabs) {
        const id = tab.getAttribute("aria-controls");
        const panels = host.querySelectorAll<HTMLElement>(`[id="${id}"]`);
        expect(panels).toHaveLength(1);
        const panel = panels[0];
        expect(panel.getAttribute("role")).toBe("tabpanel");
        expect(panel.getAttribute("aria-labelledby")).toBe(tab.id);
        expect(tab.getAttribute("aria-selected")).toBe(String(tab === selected));
        expect(panel.hidden).toBe(tab !== selected);
        if (tab !== selected) expect(panel.childElementCount).toBe(0);
      }
    };

    tabs[0].focus();
    key(tabs[0], { key: "ArrowRight" });
    expect(document.activeElement).toBe(tabs[1]);
    checkPanels(tabs[0]);

    key(tabs[1], { key: "Enter" });
    checkPanels(tabs[1]);
  });

  it.each(["isComposing", "keyCode"])("IME %s 후보 탐색 키는 탭 초점을 옮기지 않는다", async kind => {
    const [active, middle, next] = await mountTabs(3);
    active.focus();
    key(active, { key: "ArrowRight" });
    for (const keyName of ["ArrowRight", "ArrowLeft", "Home", "End"]) {
      const event = new KeyboardEvent("keydown", {
        key: keyName, bubbles: true, cancelable: true, isComposing: kind === "isComposing",
      });
      if (kind === "keyCode") Object.defineProperty(event, "keyCode", { value: 229 });
      act(() => { middle.dispatchEvent(event); });
      expect(document.activeElement).toBe(middle);
      expect(event.defaultPrevented).toBe(false);
    }
    key(middle, { key: "ArrowRight" });
    expect(document.activeElement).toBe(next);
    expect(active.getAttribute("aria-selected")).toBe("true");
  });

  it.each(["isComposing", "keyCode"])("IME %s 확정용 Enter는 탐색 중인 탭을 선택하지 않는다", async kind => {
    const [active, next] = await mountTabs(2);
    active.focus();
    key(active, { key: "ArrowRight" });
    const enter = new KeyboardEvent("keydown", {
      key: "Enter", bubbles: true, cancelable: true, isComposing: kind === "isComposing",
    });
    if (kind === "keyCode") Object.defineProperty(enter, "keyCode", { value: 229 });
    act(() => { next.dispatchEvent(enter); });
    expect(active.getAttribute("aria-selected")).toBe("true");
    expect(next.getAttribute("aria-selected")).toBe("false");
    expect(document.activeElement).toBe(next);
    expect(enter.defaultPrevented).toBe(false);

    key(next, { key: "Enter" });
    expect(next.getAttribute("aria-selected")).toBe("true");
  });

  it("조합 키(⌘·Ctrl·Shift·Alt)가 붙은 화살표는 탭 이동이 아니다 — 앱 단축키 몫으로 남긴다", async () => {
    const tabs = await mountTabs(2);
    tabs[0].focus();
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
      expect(key(tabs[0], { key: "ArrowRight", ...init }).defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(tabs[0]);
    }
  });

  it.each([
    { key: "Enter", saved: true },
    { key: "Escape", saved: false },
  ] as const)("$key로 이름 편집을 끝낼 때 뒤따르는 blur까지 한 번만 처리한다", async ({ key: keyName, saved }) => {
    const rename = useWorkbenchStore.getState().renameTab;
    const commit = vi.fn((id: string, title: string) => rename(id, title));
    useWorkbenchStore.setState({ renameTab: commit });
    const [tab] = await mountTabs(1);
    act(() => useWorkbenchStore.getState().startTabRename("tab-1"));
    const input = host.querySelector<HTMLInputElement>(".tab-title-input")!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      set.call(input, "바뀐 이름");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    key(input, { key: keyName });

    expect(useWorkbenchStore.getState().renamingTabId).toBeNull();
    expect(host.querySelector(".tab-title-input")).toBeNull();
    expect(commit).toHaveBeenCalledTimes(saved ? 1 : 0);
    if (saved) expect(commit).toHaveBeenCalledWith("tab-1", "바뀐 이름");
    const title = saved ? "바뀐 이름" : "탭 1";
    expect(tab.textContent).toContain(title);
    expect(tab.querySelector(".tab-close")?.getAttribute("aria-label")).toBe(t("app.closeTab", { title }));
  });

  it.each(["수정", "Escape", "blur"])("빈 탭 이름을 제출하면 편집을 유지하고 다시 수정하거나 취소할 수 있다 (%s)", async action => {
    const [tab] = await mountTabs(1);
    tab.focus();
    key(tab, { key: "F2" });
    const input = host.querySelector<HTMLInputElement>(".tab-title-input")!;
    const edit = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    edit(action === "Escape" ? "" : "   ");
    key(input, { key: "Enter", isComposing: true });
    expect(input.validationMessage).toBe("");
    expect(key(input, { key: "Enter" }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.validationMessage).toBe(t("app.tabNameRequired"));
    expect(useWorkbenchStore.getState().tabs[0].title).toBe("탭 1");
    if (action === "수정") {
      edit(" 새 이름 ");
      expect(input.validationMessage).toBe("");
      expect(input.hasAttribute("aria-invalid")).toBe(false);
      key(input, { key: "Enter" });
    } else if (action === "Escape") key(input, { key: "Escape" });
    else act(() => input.blur());
    expect(useWorkbenchStore.getState().renamingTabId).toBeNull();
    expect(useWorkbenchStore.getState().tabs[0].title).toBe(action === "수정" ? "새 이름" : "탭 1");
  });

  it.each(["Enter", "blur"])("축약된 탭 이름을 수정 없이 %s로 닫으면 자동 제목을 보존한다", async action => {
    const [tab] = await mountTabs(1);
    const title = "env -u NO_COLOR -u FORCE_COLOR -u CLICOLOR -u CLICOLOR_FORCE /bin/zsh -l -i";
    act(() => useWorkbenchStore.setState(s => ({ tabs: s.tabs.map(item => ({ ...item, title })) })));
    const original = useWorkbenchStore.getState().tabs[0];
    tab.focus();
    key(tab, { key: "F2" });
    const input = host.querySelector<HTMLInputElement>(".tab-title-input")!;
    expect(input.value).toBe("zsh");
    if (action === "blur") act(() => input.blur());
    else key(input, { key: "Enter" });
    expect(useWorkbenchStore.getState().renamingTabId).toBeNull();
    expect(useWorkbenchStore.getState().tabs[0]).toEqual(original);
  });

  it.each(["Enter", "Escape"])("조합 표시가 빠진 %s도 조합 중에는 탭 이름 편집을 끝내지 않는다", async keyName => {
    const [tab] = await mountTabs(1);
    tab.focus();
    key(tab, { key: "F2" });
    const input = host.querySelector<HTMLInputElement>(".tab-title-input")!;
    act(() => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "개발");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(key(input, { key: keyName }).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("개발");
    expect(useWorkbenchStore.getState().tabs[0].title).toBe("탭 1");

    act(() => { input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
    key(input, { key: keyName });
    expect(useWorkbenchStore.getState().renamingTabId).toBeNull();
    expect(tab.textContent).toContain(keyName === "Enter" ? "개발" : "탭 1");
  });

  it.each(["isComposing", "keyCode"] as const)("IME %s 상태의 Escape는 이름 편집을 끝내지 않고 일반 Escape만 취소한다", async kind => {
    const commit = vi.fn();
    useWorkbenchStore.setState({ renameTab: commit });
    await mountTabs(1);
    act(() => useWorkbenchStore.getState().startTabRename("tab-1"));
    const input = host.querySelector<HTMLInputElement>(".tab-title-input")!;
    const event = new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true, ...(kind === "isComposing" ? { isComposing: true } : {}),
    });
    if (kind === "keyCode") Object.defineProperty(event, "keyCode", { value: 229 });
    act(() => { input.dispatchEvent(event); });

    expect(useWorkbenchStore.getState().renamingTabId).toBe("tab-1");
    expect(input.isConnected).toBe(true);
    expect(commit).not.toHaveBeenCalled();

    key(input, { key: "Escape" });
    expect(useWorkbenchStore.getState().renamingTabId).toBeNull();
    expect(commit).not.toHaveBeenCalled();
  });
});
