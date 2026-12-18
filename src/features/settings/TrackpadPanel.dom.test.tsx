import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePreferences } from "../../store/preferences";
import { TrackpadPanel } from "./TrackpadPanel";

let host: HTMLDivElement;
let root: Root;
const previous = usePreferences.getState().tabSwipe;
const previousEffect = usePreferences.getState().tabSwitchEffect;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<TrackpadPanel />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  usePreferences.setState({ tabSwipe: previous, tabSwitchEffect: previousEffect });
  vi.unstubAllGlobals();
});

const control = (id: string) =>
  host.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-setting-id="${id}"] select, [data-setting-id="${id}"] input`)!;

it("켜짐·꺼짐 문구로 바꾼 트랙패드 설정을 저장하고 다시 불러온다", async () => {
  const toggle = (id: string) => act(() => {
    host.querySelector<HTMLElement>(`[data-setting-id="${id}"] .setting-toggle-state`)!.click();
  });
  toggle("tabSwipeReverse");
  toggle("tabSwipeWrap");
  toggle("tabSwitchEffect");
  toggle("tabSwipe");
  const expected = { enabled: false, reverse: true, wrap: true };
  expect(usePreferences.getState().tabSwipe).toMatchObject(expected);
  expect(usePreferences.getState().tabSwitchEffect).toBe(false);
  toggle("tabSwipeReverse");
  expect(usePreferences.getState().tabSwipe.reverse).toBe(true);

  const key = usePreferences.persist.getOptions().name!;
  const saved = localStorage.getItem(key)!;
  act(() => usePreferences.setState({ tabSwipe: previous, tabSwitchEffect: previousEffect }));
  localStorage.setItem(key, saved);
  await act(async () => { await usePreferences.persist.rehydrate(); });
  expect(usePreferences.getState().tabSwipe).toMatchObject(expected);
  expect((control("tabSwitchEffect") as HTMLInputElement).checked).toBe(false);
  expect(control("tabSwipeReverse").disabled).toBe(true);
});

it("스와이프를 끄면 스와이프에만 쓰이는 감도·방향 반전을 잠그고, 키보드에도 쓰이는 순환·애니메이션은 둔다", () => {
  // 예전에는 감도만 잠기고 방향 반전은 켜고 꺼도 아무 효과가 없었다.
  act(() => usePreferences.getState().setTabSwipe({ enabled: false }));
  expect(control("tabSwipeSensitivity").disabled).toBe(true);
  expect(control("tabSwipeReverse").disabled).toBe(true);
  expect(control("tabSwipeWrap").disabled).toBe(false);
  expect(control("tabSwitchEffect").disabled).toBe(false);

  act(() => usePreferences.getState().setTabSwipe({ enabled: true }));
  expect(control("tabSwipeReverse").disabled).toBe(false);
});

it.each(["tabSwipeSensitivity", "tabSwipeReverse"])("스와이프가 꺼진 채 %s 초기화 시 스와이프 체크박스로 초점을 돌린다", id => {
  act(() => usePreferences.getState().setTabSwipe({ enabled: false, sensitivity: "high", reverse: true }));
  const reset = host.querySelector<HTMLButtonElement>(`[data-setting-id="${id}"] .setting-reset`)!;
  expect(control(id).disabled).toBe(true);
  reset.focus();
  act(() => reset.click());
  expect(reset.isConnected).toBe(false);
  expect(document.activeElement).toBe(control("tabSwipe"));
});
