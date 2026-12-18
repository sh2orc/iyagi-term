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

it("단축키 변경 버튼은 입력 대기와 Esc 취소를 같은 공지 영역에서 알리고 동작 이름과 초점을 유지한다", () => {
  const button = document.activeElement as HTMLButtonElement;
  const row = button.closest("li")!;
  const action = row.querySelector(".shortcut-override-action")!;
  expect(button.getAttribute("aria-labelledby")?.split(" ")).toContain(action.id);
  const notice = row.querySelector('[role="status"], [aria-live="polite"]')!;
  expect(notice.textContent).toContain(t("settings.shortcuts.capturing"));
  expect(press(button, "Escape", "Escape").defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(button);
  expect(notice.isConnected).toBe(true);
  expect(notice.textContent).toBe(t("settings.shortcuts.change"));
  act(() => button.click());
  expect(notice.textContent).toContain(t("settings.shortcuts.capturing"));
  expect(button.getAttribute("aria-labelledby")?.split(" ")).toContain(action.id);
  expect(usePreferences.getState().shortcutOverrides).toEqual({});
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

it.each(["isComposing", "keyCode"] as const)("IME 조합 중에는 기존 단축키를 유지하고 조합 종료 후 변경·복원한다 (%s)", signal => {
  const action = OVERRIDABLE_ACTIONS[0];
  act(() => usePreferences.setState({ shortcutOverrides: { [action]: "pass" } }));
  const button = document.activeElement!;
  const event = new KeyboardEvent("keydown", {
    key: "Process", code: "KeyY", metaKey: true, isComposing: signal === "isComposing", bubbles: true, cancelable: true,
  });
  if (signal === "keyCode") Object.defineProperty(event, "keyCode", { value: 229 });
  act(() => { button.dispatchEvent(event); });
  expect(usePreferences.getState().shortcutOverrides[action]).toBe("pass");
  expect(event.defaultPrevented).toBe(false);
  expect(button.querySelector(".shortcut-capturing")).not.toBeNull();
  press(button, "y", "KeyY", { metaKey: true });
  expect(sanitizePreferences(usePreferences.getState()).shortcutOverrides[action]).toMatchObject({ code: "KeyY", meta: true });
  act(() => button.closest("li")!.querySelector<HTMLButtonElement>('button[id$="-reset"]')!.click());
  expect(sanitizePreferences(usePreferences.getState()).shortcutOverrides[action]).toBeUndefined();
});

it("변경 버튼을 누른 Enter가 자동 반복돼도 오류 없이 다음 단축키를 기다린다", () => {
  const button = document.activeElement!;
  expect(press(button, "Enter", "Enter", { repeat: true }).defaultPrevented).toBe(true);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector(".shortcut-capturing")).not.toBeNull();
  expect(usePreferences.getState().shortcutOverrides).toEqual({});
  press(button, "y", "KeyY", { metaKey: true });
  expect(usePreferences.getState().shortcutOverrides[OVERRIDABLE_ACTIONS[0]]).toMatchObject({ code: "KeyY", meta: true });
});

it("Alt 조합은 받지 않는다 — Alt를 빼고 다른 조합으로 저장하지 않고 사유를 보인 채 계속 기록한다", () => {
  // ⌘⌥L: 예전에는 Alt를 빼고 ⌘L로 저장해, 누른 조합은 안 되고 ⌘L이 동작했다.
  expect(press(document.activeElement!, "¬", "KeyL", { metaKey: true, altKey: true }).defaultPrevented).toBe(true);
  expect(usePreferences.getState().shortcutOverrides).toEqual({});
  expect(host.textContent).toContain(t("settings.shortcuts.error.reserved"));
  expect(host.querySelector(".shortcut-capturing")).not.toBeNull();
});

it.each(["", "Unidentified", "MediaTrackPrevious"])("복원할 수 없는 코드 %j는 기존 조합을 유지하고 다시 입력받는다", code => {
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

it("식별할 수 없는 키 입력 후 Esc로 취소하면 재진입해도 저장한 조합을 표시한다", () => {
  const action = OVERRIDABLE_ACTIONS[0];
  const button = document.activeElement as HTMLButtonElement;
  press(button, "y", "KeyY", { metaKey: true });
  act(() => button.click());
  press(button, "Unidentified", "Unidentified", { metaKey: true });
  expect(press(button, "Escape", "Escape").defaultPrevented).toBe(true);
  expect(host.querySelector('.shortcut-capturing, [role="alert"]')).toBeNull();

  act(() => root.render(null));
  const { shortcutOverrides } = sanitizePreferences(usePreferences.getState());
  expect(shortcutOverrides[action]).toMatchObject({ code: "KeyY", meta: true });
  usePreferences.setState({ shortcutOverrides });
  act(() => root.render(<ShortcutsPanel platform="darwin" />));
  expect(host.querySelector(".shortcut-override-binding")?.textContent).toContain("⌘Y");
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

it.each(["없는 단축키", "⇧⌘Y"])("단축키 충돌을 고급 목록 밖에서 알리고 필요한 경우에만 검색을 해제한다 (%s)", query => {
  const combo = { code: "KeyY", ctrl: false, meta: true, shift: true };
  const overrides = { "split-row": combo, "split-column": combo };
  act(() => usePreferences.setState({ shortcutOverrides: overrides }));
  const advanced = host.querySelector("details")!;
  advanced.open = false;
  const search = filterShortcuts(query);
  expect(advanced.hidden).toBe(query === "없는 단축키");
  const alert = host.querySelector('[role="alert"]')!;
  expect(alert.closest("details")).toBeNull();
  expect(alert.textContent).toContain(t("settings.shortcuts.persistedError", { count: 1 }));
  const show = [...host.querySelectorAll("button")].find(button => button.textContent === t("settings.shortcuts.showConflict"))!;
  act(() => { show.focus(); show.click(); });
  expect(advanced.hidden).toBe(false);
  expect(advanced.open).toBe(true);
  expect(search.value).toBe(query === "없는 단축키" ? "" : query);
  const change = host.querySelector<HTMLButtonElement>('button[id$="-split-column-change"]')!;
  expect(document.activeElement).toBe(change);
  expect(change.closest("li")?.querySelector(".setting-error")).toBeTruthy();
  expect(usePreferences.getState().shortcutOverrides).toEqual(overrides);
  act(() => host.querySelector<HTMLButtonElement>('button[id$="-split-column-reset"]')!.click());
  expect(usePreferences.getState().shortcutOverrides).toEqual({ "split-row": combo });
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(document.activeElement).toBe(query === "없는 단축키" ? change : search);
});

function filterShortcuts(value: string) {
  const field = host.querySelector<HTMLInputElement>(".shortcut-filter input[type=search]")!;
  act(() => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

it("방향키 기호와 키 이름으로 같은 단축키를 찾고 빈 결과에서 검색을 초기화한다", () => {
  const results = () => host.querySelector(".shortcut-table tbody")?.textContent;
  const all = results();
  for (const [symbol, code] of [["←", "ArrowLeft"], ["→", "ArrowRight"], ["↑", "ArrowUp"], ["↓", "ArrowDown"]]) {
    filterShortcuts("⌘" + symbol);
    const bySymbol = results();
    expect(bySymbol).toBeTruthy();
    filterShortcuts("Cmd+" + code);
    expect(results(), code).toBe(bySymbol);
  }
  const field = filterShortcuts("Cmd+ArrowUnknown");
  expect(results()).toBeUndefined();
  expect(host.textContent).toContain(t("settings.shortcuts.noMatches"));
  press(field, "Escape", "Escape");
  expect(results()).toBe(all);
});

it.each(["windows", "linux"] as const)("%s 탭 이동 키의 전체 이름과 약칭으로 검색하고 Escape로 초기화한다", platform => {
  act(() => root.render(<ShortcutsPanel platform={platform} />));
  const results = () => host.querySelector(".shortcut-table tbody")?.textContent;
  const all = results();
  const status = host.querySelector('[role="status"]')!;
  for (const [short, full, action] of [["PgDn", "PageDown", "next-tab"], ["PgUp", "PageUp", "prev-tab"]]) {
    filterShortcuts("Ctrl+" + short);
    const expected = results();
    expect(expected).toContain(t("settings.shortcut." + action));
    filterShortcuts("Ctrl+" + full);
    expect(results()).toBe(expected);
    expect(status.textContent).toBe(t("settings.shortcuts.count", { count: 1 }));
  }
  const field = filterShortcuts("Ctrl+PageUnknown");
  expect(results()).toBeUndefined();
  expect(status.textContent).toBe(t("settings.shortcuts.noMatches"));
  expect(press(field, "Escape", "Escape").defaultPrevented).toBe(true);
  expect(field.value).toBe("");
  expect(document.activeElement).toBe(field);
  expect(results()).toBe(all);
});

it.each(["darwin", "windows", "linux"] as const)("%s 글꼴 확대를 등호와 더하기 키 표기로 모두 찾는다", platform => {
  act(() => root.render(<ShortcutsPanel platform={platform} />));
  const mac = platform === "darwin";
  const results = () => [...host.querySelectorAll(".shortcut-table tbody th")].map(row => row.textContent);
  filterShortcuts(mac ? "⌘=" : "Ctrl+=");
  const expected = results();
  expect(expected).toEqual([t("settings.shortcut.zoom-in")]);
  for (const term of mac ? ["⌘+", "Cmd++", "⇧⌘+", "Command + Shift + ="] :
    ["Ctrl++", "Control + +", "Ctrl+Shift++", "Ctrl+Shift+="]) {
    filterShortcuts(term);
    expect(results(), term).toEqual(expected);
  }
  filterShortcuts(mac ? "Ctrl++" : "Cmd++");
  expect(results()).not.toContain(t("settings.shortcut.zoom-in"));
});

it("직접 기록한 문장부호 단축키를 키캡에 적힌 문자로 찾는다", () => {
  press(document.activeElement!, "/", "Slash", { metaKey: true });
  expect(usePreferences.getState().shortcutOverrides["split-row"]).toMatchObject({ code: "Slash", meta: true });
  filterShortcuts("Cmd+/");
  expect(host.querySelector(".shortcut-override-action")?.textContent).toBe(t("settings.shortcut.split-row"));
});

it("macOS 창 최대화 단축키를 Return 표기와 Enter 키 이름으로 모두 찾는다", () => {
  const label = t("settings.shortcut.maximize-pane");
  for (const term of ["⇧⌘Return", "Cmd+Shift+Ret", "Cmd+Shift+Enter"]) {
    filterShortcuts(term);
    expect(host.querySelector(".shortcut-table tbody th")?.textContent, term).toContain(label);
    expect(host.querySelector(".shortcut-override-action")?.textContent, term).toBe(label);
  }
});

it("탭 이동 단축키 범위에 포함된 개별 키로 검색하고 변경 항목 필터를 적용한다", () => {
  const label = t("settings.shortcut.select-tab");
  const results = () => host.querySelector(".shortcut-table tbody")?.textContent ?? "";
  for (const term of ["⌘2", "Cmd + 5", "Command+9", "7"]) {
    filterShortcuts(term);
    expect(results(), term).toContain(label);
  }
  filterShortcuts("⌘0");
  expect(results()).not.toContain(label);
  filterShortcuts("⌘5");
  act(() => host.querySelector<HTMLInputElement>(".shortcut-filter input[type=checkbox]")!.click());
  expect(host.querySelector(".shortcut-table")).toBeNull();
});

it("동작 이름과 기본 보조 조합, 사용자 조합으로 안내표와 고급 목록을 함께 검색한다", () => {
  const label = t("settings.shortcut.palette");
  act(() => usePreferences.setState({ shortcutOverrides: {
    palette: { code: "KeyY", meta: true, ctrl: false, shift: true },
  } }));
  for (const term of [label, "Cmd + Shift + P", "⇧⌘P", "cmd+shift+y"]) {
    filterShortcuts(term);
    expect(host.querySelectorAll(".shortcut-table tbody tr")).toHaveLength(1);
    expect(host.querySelector(".shortcut-table tbody th")?.textContent).toContain(label);
    expect(host.querySelectorAll(".shortcut-override-list li")).toHaveLength(1);
    expect(host.querySelector(".shortcut-override-action")?.textContent).toBe(label);
    expect(host.querySelector(".shortcut-override-binding small")?.textContent).toContain("⇧⌘P");
  }
});

it("변경한 단축키만 표시하고 마지막 통과 설정을 복원하면 검색창으로 돌아간다", () => {
  const search = filterShortcuts("");
  act(() => usePreferences.setState({ shortcutOverrides: { "split-row": "pass" } }));
  act(() => host.querySelector<HTMLInputElement>(".shortcut-filter input[type=checkbox]")!.click());
  expect(host.querySelectorAll(".shortcut-table tbody tr")).toHaveLength(1);
  expect(host.querySelector(".shortcut-table tbody td")?.textContent).toBe(t("settings.shortcuts.passedThrough"));
  const reset = host.querySelector<HTMLButtonElement>('.shortcut-override-list button[id$="-reset"]')!;
  act(() => { reset.focus(); reset.click(); });
  expect(document.activeElement).toBe(search);
  expect(host.querySelector(".shortcut-table")).toBeNull();
  expect(host.textContent).toContain(t("settings.shortcuts.noMatches"));
});

it("조합 중 Esc는 검색어를 유지하고 일반 Esc는 검색어만 지운다", () => {
  const field = filterShortcuts("없는 단축키");
  act(() => field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  press(field, "Escape", "Escape");
  expect(field.value).toBe("없는 단축키");
  act(() => field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  expect(press(field, "Escape", "Escape").defaultPrevented).toBe(true);
  expect(field.value).toBe("");
  expect(document.activeElement).toBe(field);
  expect(host.querySelectorAll(".shortcut-override-list li")).toHaveLength(OVERRIDABLE_ACTIONS.length);
});

it("macOS에서 직접 지정한 Enter를 Return으로도 찾고 Esc로 검색어만 초기화한다", () => {
  press(document.activeElement!, "Enter", "Enter", { metaKey: true });
  expect(usePreferences.getState().shortcutOverrides["split-row"]).toMatchObject({ code: "Enter", meta: true });
  act(() => host.querySelector<HTMLInputElement>(".shortcut-filter input[type=checkbox]")!.click());
  for (const term of ["Cmd+Enter", "⌘Return"]) {
    filterShortcuts(term);
    expect(host.querySelector(".shortcut-override-action")?.textContent, term).toBe(t("settings.shortcut.split-row"));
    expect(host.querySelectorAll(".shortcut-table tbody tr")).toHaveLength(1);
  }
  const field = filterShortcuts("없는 단축키");
  expect(host.querySelector(".shortcut-table")).toBeNull();
  press(field, "Escape", "Escape");
  expect(field.value).toBe("");
  expect(document.activeElement).toBe(field);
  expect(host.querySelectorAll(".shortcut-table tbody tr")).toHaveLength(1);
  expect(host.querySelector(".shortcut-override-action")?.textContent).toBe(t("settings.shortcut.split-row"));
});
