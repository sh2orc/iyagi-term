import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sanitizePreferences, usePreferences } from "../../store/preferences";
import { t } from "../../i18n";
import { OVERRIDABLE_ACTIONS } from "../terminal/shortcuts";
import { ShortcutsPanel } from "./ShortcutsPanel";
import { shortcutBindingLabel } from "./ShortcutTable";
import { shortcutHints } from "./shortcutHints";

let host: HTMLDivElement;
let root: Root;
const previous = usePreferences.getState().shortcutOverrides;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  usePreferences.setState({ shortcutOverrides: {} });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<><input type="search" /><ShortcutsPanel platform="darwin" /></>));
  host.querySelector("details")!.open = true;
  act(() => host.querySelector<HTMLButtonElement>(".shortcut-override-list button")!.click());
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  usePreferences.setState({ shortcutOverrides: previous });
  vi.unstubAllGlobals();
});

function press(target: Element, key: string, code: string, modifiers: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, code, ...modifiers, bubbles: true, cancelable: true });
  act(() => { target.dispatchEvent(event); });
  return event;
}

it("재정의한 조합도 기본 조합과 같은 표기로 보인다", () => {
  // 예전에는 재정의한 행만 "Cmd+Shift+Y"처럼 낱말로 적혀, 같은 표 안에서 기본 행(⇧ ⌘ Y)과 모양이 달랐다.
  const combo = { code: "KeyY", ctrl: false, meta: true, shift: true };
  expect(shortcutBindingLabel("split-row", "darwin", { "split-row": combo }, "passed")).toBe("⇧⌘Y");
  expect(shortcutBindingLabel("split-row", "windows", { "split-row": combo }, "passed")).toBe("Win+Shift+Y");
  expect(shortcutBindingLabel("split-row", "darwin", { "split-row": "pass" }, "passed")).toBe("passed");
});

it("설정 검색으로 초점을 옮기면 검색 입력과 단축키를 가로채지 않는다", () => {
  const search = host.querySelector("input")!;
  act(() => search.focus());
  expect(press(search, "a", "KeyA").defaultPrevented).toBe(false);
  expect(press(search, "y", "KeyY", { metaKey: true }).defaultPrevented).toBe(false);
  expect(usePreferences.getState().shortcutOverrides).toEqual({});
  expect(host.querySelector(".shortcut-capturing")).toBeNull();
});

it("기록 중 Tab으로 빠져나가고, 다시 변경을 선택한 뒤에만 새 조합을 저장한다", () => {
  expect(press(document.activeElement!, "Tab", "Tab").defaultPrevented).toBe(false);
  expect(host.querySelector(".shortcut-capturing")).toBeNull();
  act(() => host.querySelector<HTMLButtonElement>(".shortcut-override-list button")!.click());
  expect(press(document.activeElement!, "y", "KeyY", { metaKey: true }).defaultPrevented).toBe(true);
  expect(usePreferences.getState().shortcutOverrides[OVERRIDABLE_ACTIONS[0]]).toEqual({
    code: "KeyY", meta: true, ctrl: false, shift: false,
  });
});

it("Alt 조합은 받지 않는다 — Alt를 빼고 다른 조합으로 저장하지 않고 사유를 보인 채 계속 기록한다", () => {
  // ⌘⌥L: 예전에는 Alt를 빼고 ⌘L로 저장해, 누른 조합은 안 되고 ⌘L이 동작했다.
  expect(press(document.activeElement!, "¬", "KeyL", { metaKey: true, altKey: true }).defaultPrevented).toBe(true);
  expect(usePreferences.getState().shortcutOverrides).toEqual({});
  expect(host.textContent).toContain(t("settings.shortcuts.error.reserved"));
  expect(host.querySelector(".shortcut-capturing")).not.toBeNull();
});

it.each(["", "MediaTrackPrevious"])("복원할 수 없는 코드 %j는 기존 조합을 유지하고 다시 입력받는다", code => {
  const action = OVERRIDABLE_ACTIONS[0];
  const original = { [action]: "pass" as const };
  act(() => usePreferences.setState({ shortcutOverrides: original }));
  press(document.activeElement!, code || "x", code, { metaKey: true });
  expect(usePreferences.getState().shortcutOverrides).toEqual(original);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("settings.shortcuts.error.code"));
  expect(host.querySelector(".shortcut-capturing")).not.toBeNull();
  press(document.activeElement!, "y", "KeyY", { metaKey: true });
  expect(sanitizePreferences(usePreferences.getState()).shortcutOverrides[action]).toMatchObject({ code: "KeyY", meta: true });
});

it("겹치는 조합은 기록 중인 행 바로 아래에서 어느 동작과 겹치는지 알린다", () => {
  // 예전에는 목록 맨 아래에 "다른 동작이 이미…"만 떠서, 긴 목록에서는 화면 밖이었고 상대 동작도 알 수 없었다.
  const row = document.activeElement!.closest("li");
  expect(press(document.activeElement!, "t", "KeyT", { metaKey: true }).defaultPrevented).toBe(true);
  expect(usePreferences.getState().shortcutOverrides).toEqual({});
  const alert = host.querySelector<HTMLElement>('[role="alert"]');
  expect(alert?.closest("li")).toBe(row);
  const newTab = shortcutHints("darwin").find((hint) => hint.action === "new-tab")!;
  expect(alert?.textContent).toBe(t("settings.shortcuts.error.conflicts", { action: t(newTab.labelKey) }));
  expect(alert?.textContent).toContain(t(newTab.labelKey));
});

it("저장된 재정의가 어긋나면 개수만이 아니라 그 행에 사유를 보인다", () => {
  // 두 동작이 같은 조합을 저장하고 있다(기본 조합이 바뀐 새 버전 등). 예전에는 "1개가 충돌"만 보여 어느 행인지 몰랐다.
  const combo = { code: "KeyY", ctrl: false, meta: true, shift: true };
  act(() => usePreferences.setState({ shortcutOverrides: { "split-row": combo, "split-column": combo } }));
  const label = (action: string) => t(shortcutHints("darwin").find((hint) => hint.action === action)!.labelKey);
  const rows = [...host.querySelectorAll(".shortcut-override-list li")];
  const rowOf = (action: string) => rows.find((row) => row.querySelector(".shortcut-override-action")!.textContent === label(action))!;
  const notice = rowOf("split-column").querySelector<HTMLElement>("p.setting-error");
  expect(notice?.textContent).toBe(t("settings.shortcuts.error.conflicts", { action: label("split-row") }));
  // 변경 단추를 고르면 사유도 함께 읽힌다.
  const change = rowOf("split-column").querySelector("button")!;
  expect(change.getAttribute("aria-describedby")?.split(" ")).toContain(notice!.id);
  expect(rowOf("split-row").querySelector("p.setting-error")).toBeNull();
});
