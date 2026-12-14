/**
 * 탭 막대의 tablist 계약(happy-dom): 탭만 tablist에 담기고(새 탭 단추·복원 안내는 바깥), Tab 정지점은
 * 활성 탭 하나이며(로빙 tabIndex), 좌우 화살표·Home/End는 초점만 옮긴다 — 활성 탭은 Enter/Space가
 * 고른다(수동 활성화). 화살표가 활성 탭까지 바꾸면 지나가는 탭마다 터미널이 다시 붙는다.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";

let host: HTMLDivElement;
let root: Root;
let client: MockDaemonClient;
let previous: ReturnType<typeof useWorkbenchStore.getState>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  previous = useWorkbenchStore.getState();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  client = new MockDaemonClient({ resourceIntervalMs: 0 });
});

afterEach(() => {
  act(() => root.unmount());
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

  it("조합 키(⌘·Ctrl·Shift·Alt)가 붙은 화살표는 탭 이동이 아니다 — 앱 단축키 몫으로 남긴다", async () => {
    const tabs = await mountTabs(2);
    tabs[0].focus();
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
      expect(key(tabs[0], { key: "ArrowRight", ...init }).defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(tabs[0]);
    }
  });
});
