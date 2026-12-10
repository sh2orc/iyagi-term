import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePreferences } from "../../store/preferences";
import { TrackpadPanel } from "./TrackpadPanel";

let host: HTMLDivElement;
let root: Root;
const previous = usePreferences.getState().tabSwipe;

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
  usePreferences.setState({ tabSwipe: previous });
  vi.unstubAllGlobals();
});

const control = (id: string) =>
  host.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-setting-id="${id}"] select, [data-setting-id="${id}"] input`)!;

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
