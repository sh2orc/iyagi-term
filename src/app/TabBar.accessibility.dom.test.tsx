/**
 * 탭 막대의 tablist 계약(happy-dom): 탭만 tablist에 담기고(새 탭 단추·복원 안내는 바깥), Tab 정지점은
 * 활성 탭 하나이며(로빙 tabIndex), 좌우 화살표·Home/End는 초점만 옮긴다 — 활성 탭은 Enter/Space가
 * 고른다(수동 활성화). 화살표가 활성 탭까지 바꾸면 지나가는 탭마다 터미널이 다시 붙는다.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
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
