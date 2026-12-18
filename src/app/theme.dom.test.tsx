import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePreferences } from "../store/preferences";
import { startThemeSync } from "./theme";

const setWindowTheme = vi.hoisted(() => vi.fn());
const isTauri = vi.hoisted(() => vi.fn());
vi.mock("../features/bridge/ipc", () => ({ isTauri }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTheme: setWindowTheme }),
}));

let media: MediaQueryList;
let stop: () => void;

beforeEach(() => {
  isTauri.mockReturnValue(true);
  media = window.matchMedia("(prefers-color-scheme: light)");
  vi.spyOn(window, "matchMedia").mockReturnValue(media);
  vi.spyOn(media, "matches", "get").mockReturnValue(false);
  usePreferences.getState().setTheme("system");
  setWindowTheme.mockClear();
});

afterEach(() => {
  stop();
  vi.restoreAllMocks();
  usePreferences.getState().setTheme("system");
  delete document.documentElement.dataset.theme;
});

function changeSystemTheme(light: boolean): void {
  vi.spyOn(media, "matches", "get").mockReturnValue(light);
  media.dispatchEvent(new MediaQueryListEvent("change", { matches: light }));
}

it("브라우저에서는 시작 시 창 테마를 호출하지 않고 화면과 터미널에만 적용한다", async () => {
  isTauri.mockReturnValue(false);
  const applyToTerminals = vi.fn();
  stop = startThemeSync(applyToTerminals);
  await vi.dynamicImportSettled();
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(applyToTerminals).toHaveBeenCalledWith("dark");
  expect(setWindowTheme).not.toHaveBeenCalled();
});

it("시스템 설정으로 시작하면 창은 OS에 맡기고 화면과 터미널은 OS 테마 변경을 따라간다", async () => {
  const applyToTerminals = vi.fn();
  stop = startThemeSync(applyToTerminals);
  await vi.dynamicImportSettled();
  expect(setWindowTheme.mock.calls).toEqual([[null]]);
  expect(document.documentElement.dataset.theme).toBe("dark");

  changeSystemTheme(true);
  await vi.dynamicImportSettled();
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(applyToTerminals.mock.calls).toEqual([["dark"], ["light"]]);
  expect(setWindowTheme.mock.calls).toEqual([[null]]);
});

it.each([
  { intermediate: "system", last: "light", expected: "light" },
  { intermediate: "light", last: "system", expected: null },
] as const)("창 적용이 늦어져도 마지막 선택인 $last 테마가 화면·터미널·창에 남는다", async ({ intermediate, last, expected }) => {
  let finish!: () => void;
  const delayed = new Promise<void>(resolve => { finish = resolve; });
  let nativeTheme: string | null = null;
  setWindowTheme.mockImplementationOnce(async (theme: string) => {
    await delayed;
    nativeTheme = theme;
  }).mockImplementation((theme: string | null) => { nativeTheme = theme; });
  const applyToTerminals = vi.fn();
  usePreferences.getState().setTheme("dark");
  stop = startThemeSync(applyToTerminals);
  try {
    await vi.dynamicImportSettled();
    expect(setWindowTheme).toHaveBeenCalledWith("dark");
    changeSystemTheme(true);
    usePreferences.getState().setTheme(intermediate);
    usePreferences.getState().setTheme(last);
    await vi.dynamicImportSettled();
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(applyToTerminals).toHaveBeenLastCalledWith("light");
    finish();
    await vi.dynamicImportSettled();
    expect(nativeTheme).toBe(expected);
    expect(setWindowTheme.mock.calls).toEqual([["dark"], [expected]]);
  } finally {
    finish();
    setWindowTheme.mockReset();
  }
});

it("직접 고른 테마는 유지하고 시스템 설정을 다시 선택하면 창의 고정을 해제한다", async () => {
  usePreferences.getState().setTheme("light");
  const applyToTerminals = vi.fn();
  stop = startThemeSync(applyToTerminals);
  changeSystemTheme(true);
  await vi.dynamicImportSettled();
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(setWindowTheme.mock.calls).toEqual([["light"]]);

  usePreferences.getState().setTheme("system");
  await vi.dynamicImportSettled();
  expect(setWindowTheme.mock.calls).toEqual([["light"], [null]]);
  changeSystemTheme(false);
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(applyToTerminals).toHaveBeenLastCalledWith("dark");
});
