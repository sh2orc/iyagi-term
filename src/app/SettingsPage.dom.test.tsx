import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import type { SettingsGroupId } from "../features/settings/schema";
import * as hints from "../features/settings/shortcutHints";
import { t } from "../i18n";
import { DEFAULT_PREFERENCES, usePreferences } from "../store/preferences";
import { useWorkbenchStore } from "../store/workbenchStore";
import { useShellProfileStore } from "../stores/shellProfileStore";
import { SettingsPage } from "./SettingsPage";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";
import type { SessionController } from "../features/terminal/sessionController";

let container: HTMLElement;
let root: Root;
let client: MockDaemonClient;
const initialGroup = useWorkbenchStore.getState().settingsGroup;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new MockDaemonClient({ resourceIntervalMs: 0 });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.dispose();
  useWorkbenchStore.setState({ settingsGroup: initialGroup, page: "terminal", modal: null });
  usePreferences.getState().resetAll();
  vi.unstubAllGlobals();
});

async function mount(group: SettingsGroupId) {
  useWorkbenchStore.setState({ settingsGroup: group });
  await act(async () => root.render(<SettingsPage client={client} platform="darwin" />));
}

async function openGroup(group: SettingsGroupId) {
  const button = [...container.querySelectorAll<HTMLButtonElement>(".settings-nav > button")]
    .find((item) => item.querySelector("span")?.textContent === t(`settings.${group}`));
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

async function searchSettings(query: string) {
  const input = container.querySelector<HTMLInputElement>(".settings-search")!;
  await act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}

function press(input: HTMLElement, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { input.dispatchEvent(event); });
  return event.defaultPrevented;
}

const enter = (input: HTMLInputElement, init: KeyboardEventInit = {}) => press(input, "Enter", init);

it("연동 설정을 처음 불러오는 동안 선택한 검색 결과에도 초점을 옮긴다", async () => {
  await mount("general");
  const input = await searchSettings("codexHooks");
  expect(enter(input)).toBe(true);
  await act(async () => { await vi.dynamicImportSettled(); });
  const row = container.querySelector('[data-setting-id="codexHooks"]')!;
  expect(row.contains(document.activeElement)).toBe(true);
  expect(row.classList.contains("setting-row-highlight")).toBe(true);
});

it("설정 검색 중에는 숨긴 단축키 목록을 다시 계산하지 않고 단축키 필터에는 반응한다", async () => {
  const read = vi.spyOn(hints, "shortcutHints");
  try {
    await mount("shortcuts");
    expect(read).toHaveBeenCalled();
    await openGroup("general");
    read.mockClear();
    for (const query of ["a", "ab", "abc", ""]) await searchSettings(query);
    expect(read).not.toHaveBeenCalled();

    await openGroup("shortcuts");
    const filter = container.querySelector<HTMLInputElement>(".shortcut-filter input[type=search]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(filter, "no-such-shortcut");
      filter.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain(t("settings.shortcuts.noMatches"));
  } finally {
    read.mockRestore();
  }
});

it("다른 설정 그룹으로 이동해 검색이 초기화되면 결과를 지운 뒤 검색창으로 초점을 돌린다", async () => {
  await mount("general");
  const groups = () => container.querySelectorAll(".settings-nav > button");
  const total = groups().length;
  const input = await searchSettings("fontFamily");
  const result = container.querySelector<HTMLButtonElement>(".settings-results button")!;
  act(() => result.focus());
  expect(groups().length).toBeLessThan(total);
  const onFocus = vi.fn(() => ({
    value: input.value,
    expanded: input.getAttribute("aria-expanded"),
    active: input.getAttribute("aria-activedescendant"),
    count: groups().length,
  }));
  input.addEventListener("focus", onFocus, { once: true });
  await act(async () => useWorkbenchStore.getState().openSettings("compatibility"));
  expect(document.activeElement).toBe(input);
  expect(onFocus).toHaveReturnedWith({ value: "", expanded: "false", active: null, count: total });
  expect(container.querySelector('.settings-nav [aria-current="page"] span')?.textContent).toBe(t("settings.compatibility"));
  expect(container.querySelector(".settings-panel:not([hidden])")?.getAttribute("aria-label")).toBe(t("settings.compatibility"));
  expect(enter(input)).toBe(false);
});

it("그룹 하나만 검색되면 Enter로 선택하고 검색어를 지워도 그 그룹을 유지한다", async () => {
  await mount("general");
  const input = await searchSettings(t("settings.compatibility"));
  expect(container.querySelector(".settings-results")).toBeNull();
  expect(useWorkbenchStore.getState().settingsGroup).toBe("general");
  expect(enter(input, { isComposing: true })).toBe(false);
  expect(enter(input, { keyCode: 229 })).toBe(false);
  expect(document.activeElement).toBe(input);
  expect(enter(input)).toBe(true);
  expect(input.getAttribute("aria-keyshortcuts")).toBe("Enter");
  expect(useWorkbenchStore.getState().settingsGroup).toBe("compatibility");
  const selected = container.querySelector('.settings-nav > button[aria-current="page"]');
  expect(document.activeElement).toBe(selected);
  await searchSettings("");
  expect(container.querySelector('.settings-nav > button[aria-current="page"]')).toBe(selected);
  expect(enter(input)).toBe(false);
});

it("설정 검색은 같은 상태 영역에 항목 수, 그룹만 일치한 경우와 빈 결과를 알린다", async () => {
  await mount("general");
  const status = container.querySelector('.settings-nav [role="status"]')!;
  expect(status.textContent).toBe("");
  const input = await searchSettings("font");
  const count = container.querySelectorAll('.settings-results [role="option"]').length;
  expect(count).toBeGreaterThan(1);
  expect(status.textContent).toBe(t("settings.searchCount", { count }));
  await searchSettings(t("settings.compatibility"));
  expect(container.querySelector(".settings-results")).toBeNull();
  expect(status.textContent).toBe(t("settings.searchGroupCount", { count: 1 }));
  await searchSettings("zzzz987654");
  expect(status.textContent).toBe(t("settings.searchNone"));
  await searchSettings("   ");
  expect(status.textContent).toBe("");
  expect(container.querySelectorAll('.settings-nav [role="status"]')).toHaveLength(1);
  expect(document.activeElement).toBe(input);
});

it("방향 반전 저장을 재시도해도 다른 탭이 저장한 탭 순환을 함께 복원한다", async () => {
  await mount("trackpad");
  act(() => usePreferences.getState().resetAll());
  const storage = localStorage;
  const key = usePreferences.persist.getOptions().name!;
  const toggle = (id: string) => container.querySelector<HTMLInputElement>(`[data-setting-id="${id}"] input`)!;
  vi.stubGlobal("localStorage", {
    getItem: storage.getItem.bind(storage),
    setItem: vi.fn(storage.setItem.bind(storage)).mockImplementationOnce(() => {
      throw new DOMException("full", "QuotaExceededError");
    }),
  });
  try {
    act(() => toggle("tabSwipeReverse").click());
    expect(toggle("tabSwipeReverse").checked).toBe(true);
    const retry = container.querySelector<HTMLButtonElement>(".settings-header [role=alert] button")!;
    const other = JSON.parse(storage.getItem(key)!);
    other.state.tabSwipe.wrap = true;
    storage.setItem(key, JSON.stringify(other));
    act(() => retry.click());
    expect(container.querySelector(".settings-header [role=alert]")).toBeNull();
    await act(async () => { await usePreferences.persist.rehydrate(); });
    expect({ reverse: toggle("tabSwipeReverse").checked, wrap: toggle("tabSwipeWrap").checked })
      .toEqual({ reverse: true, wrap: true });
  } finally {
    vi.stubGlobal("localStorage", storage);
  }
});

it("에이전트 색 저장 재시도는 다른 탭에서 저장한 나머지 에이전트 색을 유지한다", async () => {
  await mount("terminal");
  act(() => usePreferences.getState().resetAll());
  const storage = localStorage;
  const key = usePreferences.persist.getOptions().name!;
  const color = (name: string) => container.querySelector<HTMLInputElement>(`input[type=color][aria-label$=" — ${name}"]`)!;
  vi.stubGlobal("localStorage", {
    getItem: storage.getItem.bind(storage),
    setItem: vi.fn(storage.setItem.bind(storage)).mockImplementationOnce(() => {
      throw new DOMException("full", "QuotaExceededError");
    }),
  });
  try {
    act(() => {
      const input = color("Kimi");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "#189a6c");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const alert = container.querySelector(".settings-header [role=alert]")!;
    expect(alert.textContent).toContain(t("settings.saveQuota"));
    expect(color("Kimi").value).toBe("#189a6c");
    const other = JSON.parse(storage.getItem(key)!);
    other.state.agentBackgroundColors.codex = "#a126bf";
    storage.setItem(key, JSON.stringify(other));
    act(() => alert.querySelector("button")!.click());
    expect(container.querySelector(".settings-header [role=alert]")).toBeNull();
    await act(async () => { await usePreferences.persist.rehydrate(); });
    expect([color("Kimi").value, color("Codex").value]).toEqual(["#189a6c", "#a126bf"]);
  } finally {
    vi.stubGlobal("localStorage", storage);
  }
});

it("저장 실패 후 커서 모양을 다시 선택해도 다른 탭에서 저장한 테마를 함께 복원한다", async () => {
  await mount("terminal");
  const storage = localStorage;
  const key = "iyagi.terminal-preferences.v1";
  const cursor = container.querySelector<HTMLSelectElement>('[data-setting-id="cursorStyle"] select')!;
  const choose = (value: string) => act(() => {
    cursor.value = value;
    cursor.dispatchEvent(new Event("change", { bubbles: true }));
  });
  act(() => usePreferences.getState().resetAll());
  let full = true;
  vi.stubGlobal("localStorage", {
    getItem: storage.getItem.bind(storage),
    setItem(name: string, value: string) {
      if (name === key && full) throw new DOMException("full", "QuotaExceededError");
      storage.setItem(name, value);
    },
  });
  try {
    choose("bar");
    expect(container.querySelector(".settings-header [role=alert]")?.textContent).toContain(t("settings.saveQuota"));
    const other = JSON.parse(storage.getItem(key)!);
    other.state.theme = "dark";
    storage.setItem(key, JSON.stringify(other));
    full = false;
    choose("underline");
    expect(container.querySelector(".settings-header [role=alert]")).toBeNull();
    await act(async () => { await usePreferences.persist.rehydrate(); });
    expect(usePreferences.getState()).toMatchObject({ theme: "dark", cursorStyle: "underline" });
    expect(cursor.value).toBe("underline");
  } finally {
    vi.stubGlobal("localStorage", storage);
  }
});

it("설정 저장 실패 원인이 바뀌면 재시도 안내를 갱신하고 성공하면 지운다", async () => {
  await mount("general");
  const storage = localStorage;
  const key = "iyagi.terminal-preferences.v1";
  let failure = "SecurityError";
  vi.stubGlobal("localStorage", {
    getItem: storage.getItem.bind(storage),
    setItem(name: string, value: string) {
      if (name === key && failure) throw new DOMException("internal detail", failure);
      storage.setItem(name, value);
    },
  });
  try {
    act(() => usePreferences.getState().setFontFamily("Consolas"));
    const alert = () => container.querySelector(".settings-header [role=alert]");
    expect(alert()?.textContent).toContain(t("settings.saveBlocked"));
    expect(alert()?.textContent).not.toContain("internal detail");
    const retry = alert()!.querySelector("button")!;
    const retryDescription = () => document.getElementById(retry.getAttribute("aria-describedby") ?? "")?.textContent;
    expect(retryDescription()).toContain(t("settings.saveBlocked"));
    failure = "QuotaExceededError";
    act(() => retry.click());
    expect(alert()?.textContent).toContain(t("settings.saveQuota"));
    expect(alert()?.textContent).not.toContain(t("settings.saveBlocked"));
    expect(retryDescription()).toContain(t("settings.saveQuota"));
    expect(retryDescription()).not.toContain(t("settings.saveBlocked"));
    failure = "";
    act(() => retry.click());
    expect(alert()).toBeNull();
    expect(retryDescription()).toBeUndefined();
    expect(container.querySelector(".settings-header [role=status]")?.textContent).toBe(t("settings.retrySaved"));
    expect(JSON.parse(storage.getItem(key)!).state.fontFamily).toBe("Consolas");
  } finally {
    vi.stubGlobal("localStorage", storage);
  }
});

it("저장 공간 부족으로 설정 쓰기가 실패해도 입력을 유지하고 재입력 없이 다시 저장한다", async () => {
  useWorkbenchStore.setState({ page: "settings" });
  await mount("terminal");
  const font = container.querySelector<HTMLInputElement>('[data-setting-id="fontFamily"] input')!;
  const key = "iyagi.terminal-preferences.v1";
  const original = localStorage;
  let full = true;
  const write = vi.fn((name: string, value: string) => {
    if (name === key && full) throw new DOMException("full", "QuotaExceededError");
    original.setItem(name, value);
  });
  vi.stubGlobal("localStorage", { getItem: original.getItem.bind(original), setItem: write });
  try {
    act(() => {
      font.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(font, "Consolas");
      font.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => font.blur());
    expect(write).toHaveBeenCalledWith(key, expect.any(String));
    expect(font.value).toBe("Consolas");
    const header = container.querySelector(".settings-header")!;
    expect(header.querySelector('[role="alert"]')).not.toBeNull();
    expect(header.textContent).not.toContain(t("settings.applied"));
    const retry = header.querySelector<HTMLButtonElement>('[role="alert"] button')!;
    retry.focus();
    // happy-dom에서는 취소되지 않은 Enter의 기본 버튼 활성화를 직접 수행한다.
    const retryWithEnter = (repeat = false) => {
      if (!press(retry, "Enter", { repeat })) act(() => retry.click());
    };
    for (const count of [1, 2]) {
      retryWithEnter();
      const attempts = write.mock.calls.length;
      retryWithEnter(true);
      expect(write).toHaveBeenCalledTimes(attempts);
      const alert = header.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain(t("settings.retrySaveFailed", { count }));
      expect(alert?.textContent).toContain(t("settings.saveQuota"));
      expect(document.activeElement).toBe(retry);
    }
    full = false;
    const status = header.querySelector('[role="status"]');
    retryWithEnter();
    expect(header.querySelector('[role="alert"]')).toBeNull();
    expect(JSON.parse(localStorage.getItem(key)!).state.fontFamily).toBe("Consolas");
    expect(status?.textContent).toBe(t("settings.retrySaved"));
    expect(header.contains(status)).toBe(true);
    expect(document.activeElement?.id).toBe("settings-title");
    full = true;
    act(() => usePreferences.getState().setFontFamily("Menlo"));
    expect(header.textContent).not.toContain(t("settings.retrySaved"));
    expect(header.textContent).toContain(t("settings.saveQuota"));
    expect(header.textContent).not.toContain(t("settings.retrySaveFailed", { count: 2 }));
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { document.activeElement!.dispatchEvent(escape); });
    expect(useWorkbenchStore.getState().page).toBe("terminal");
  } finally {
    vi.stubGlobal("localStorage", original);
  }
});

it("여러 검색 결과에서 고른 설정에 초점을 옮기고, 같은 항목을 다시 골라도 바로 편집할 수 있다", async () => {
  await mount("general");
  await searchSettings("a");
  const result = [...container.querySelectorAll<HTMLButtonElement>(".settings-results button")]
    .find(button => button.querySelector("span")?.textContent === t("settings.item.fontFamily.label"))!;
  for (let attempt = 0; attempt < 2; attempt++) {
    await act(async () => { result.focus(); result.click(); });
    const field = container.querySelector<HTMLInputElement>('.settings-panel:not([hidden]) [data-setting-id="fontFamily"] input');
    expect(field).not.toBeNull();
    expect(document.activeElement).toBe(field);
  }
});

it("사이드바 결과 단추에 초점을 옮기면 선택 표시와 검색 칸의 Enter 대상이 일치한다", async () => {
  await mount("general");
  const input = await searchSettings("font");
  const buttons = [...container.querySelectorAll<HTMLButtonElement>(".settings-results button")];
  const family = buttons.find(button => button.querySelector("span")?.textContent === t("settings.item.fontFamily.label"))!;
  act(() => buttons[0].focus());
  act(() => family.focus());
  // 다른 행 위로 포인터만 움직여도 Enter는 여전히 초점을 가진 단추를 누른다.
  const move = (button: HTMLElement, clientX: number) =>
    act(() => { button.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX })); });
  move(buttons[0], 10);
  expect(document.activeElement).toBe(family);
  const selected = container.querySelectorAll('.settings-results [aria-selected="true"]');
  expect(selected).toHaveLength(1);
  expect(selected[0]).toBe(family.closest('[role="option"]'));
  expect(input.getAttribute("aria-activedescendant")).toBe(selected[0].id);
  input.focus();
  // 목록이 스크롤돼 포인터 밑에 온 행은 포인터가 움직여야 선택된다.
  move(buttons[0], 10);
  expect(selected[0].getAttribute("aria-selected")).toBe("true");
  move(buttons[0], 11);
  expect(buttons[0].closest('[role="option"]')?.getAttribute("aria-selected")).toBe("true");
  move(family, 12);
  enter(input);
  expect(document.activeElement).toBe(container.querySelector('[data-setting-id="fontFamily"] input'));
  expect(container.querySelector('.settings-nav [aria-current="page"] span')?.textContent).toBe(t("settings.terminal"));
});

it("Tab으로 진입한 설정 결과에서도 방향키로 초점과 선택을 옮기고 활성화한 페이지만 표시한다", async () => {
  await mount("general");
  const input = await searchSettings("font");
  const buttons = [...container.querySelectorAll<HTMLButtonElement>(".settings-results button")];
  const current = () => container.querySelector('.settings-nav [aria-current="page"]');
  const before = current();
  expect(buttons.length).toBeGreaterThan(1);
  expect(buttons[0].tabIndex).toBe(0);
  act(() => buttons[0].focus());
  press(buttons[0], "ArrowDown");
  expect(document.activeElement).toBe(buttons[1]);
  expect(buttons[1].closest('[role="option"]')?.getAttribute("aria-selected")).toBe("true");
  expect(input.getAttribute("aria-activedescendant")).toBe(buttons[1].closest("li")!.id);
  expect(current()).toBe(before);
  expect(press(buttons[1], "Tab")).toBe(false);
  expect(press(buttons[1], "ArrowUp", { altKey: true })).toBe(false);
  expect(press(buttons[1], "ArrowUp")).toBe(true);
  expect(document.activeElement).toBe(buttons[0]);
  await act(async () => buttons[0].click());
  expect(container.querySelectorAll('.settings-nav [aria-current="page"]')).toHaveLength(1);
  expect(current()?.querySelector("span")?.textContent).toBe(
    container.querySelector(".settings-panel:not([hidden])")?.getAttribute("aria-label"),
  );
});

it("설정 검색창에서 보조키와 함께 누른 방향키는 기본 동작을 막거나 활성 결과를 바꾸지 않는다", async () => {
  await mount("general");
  const input = await searchSettings("font");
  const options = container.querySelectorAll('.settings-results [role="option"]');
  expect(options.length).toBeGreaterThan(1);
  for (const modifier of [{ shiftKey: true }, { metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
    expect(press(input, "ArrowDown", modifier)).toBe(false);
    expect(input.getAttribute("aria-activedescendant")).toBe(options[0].id);
  }
  expect(press(input, "ArrowDown")).toBe(true);
  expect(press(input, "ArrowUp", { shiftKey: true })).toBe(false);
  expect(input.getAttribute("aria-activedescendant")).toBe(options[1].id);
  expect(options[1].getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(input);
});

it("검색 결과가 여럿이면 화살표로 고르고 Enter로 그 설정을 연다 — 초점은 검색 칸에 두고 고른 결과를 낭독기에 알린다", async () => {
  await mount("general");
  const input = await searchSettings("font");
  const options = () => [...container.querySelectorAll<HTMLElement>('.settings-results [role="option"]')];
  const selected = () => options().findIndex((option) => option.getAttribute("aria-selected") === "true");
  const target = options().findIndex((option) => option.querySelector("span")?.textContent === t("settings.item.fontFamily.label"));
  expect(options().length).toBeGreaterThan(1);
  expect(target).toBeGreaterThan(0);
  expect(input.getAttribute("role")).toBe("combobox");
  expect(input.getAttribute("aria-expanded")).toBe("true");
  expect(input.getAttribute("aria-keyshortcuts")).toBe("Enter");
  // 처음에는 첫 결과 — Enter가 무엇을 열지 보인다. 맨 위·맨 아래에서는 더 가지 않는다.
  expect(selected()).toBe(0);
  expect(press(input, "ArrowUp")).toBe(true);
  expect(selected()).toBe(0);
  for (let i = 0; i < options().length + 2; i++) press(input, "ArrowDown");
  expect(selected()).toBe(options().length - 1);
  // 한글 조합 중의 화살표는 입력기 몫이다.
  expect(press(input, "ArrowUp", { isComposing: true })).toBe(false);
  expect(selected()).toBe(options().length - 1);
  // 검색어를 바꾸면 다시 첫 결과부터.
  await searchSettings("fon");
  await searchSettings("font");
  expect(selected()).toBe(0);
  for (let i = 0; i < target; i++) press(input, "ArrowDown");
  expect(selected()).toBe(target);
  // 검색 조건이 그대로인 편집으로 Enter 대상이 첫 항목으로 돌아가지 않는다.
  for (const query of ["font ", "FONT ", "Font"]) {
    await searchSettings(query);
    expect(input.value).toBe(query);
    expect(selected()).toBe(target);
    expect(input.getAttribute("aria-activedescendant")).toBe(options()[target].id);
  }
  expect(document.activeElement).toBe(input);
  expect(enter(input)).toBe(true);
  const field = container.querySelector<HTMLInputElement>('.settings-panel:not([hidden]) [data-setting-id="fontFamily"] input');
  expect(field).not.toBeNull();
  expect(document.activeElement).toBe(field);
});

it("검색 결과가 하나면 조합을 확정한 뒤 Enter로 이동하고, 비활성 설정은 값을 바꾸지 않고 라벨에 초점을 둔다", async () => {
  usePreferences.getState().setTabSwipe({ enabled: false });
  await mount("general");
  const input = await searchSettings("tabSwipeSensitivity");
  expect(input.getAttribute("aria-keyshortcuts")).toBe("Enter");
  expect(enter(input, { isComposing: true })).toBe(false);
  expect(enter(input, { keyCode: 229 })).toBe(false);
  expect(document.activeElement).toBe(input);
  expect(enter(input)).toBe(true);
  const row = container.querySelector<HTMLElement>('[data-setting-id="tabSwipeSensitivity"]')!;
  expect(row.querySelector("select")?.disabled).toBe(true);
  expect(document.activeElement).toBe(row.querySelector("label"));
});

it("사용법 검색은 접힌 안내의 제목에 초점을 두고, 클라이언트가 지원하지 않는 재시작은 결과에서 제외한다", async () => {
  await mount("general");
  const input = await searchSettings("daemonRestart");
  expect(container.querySelector(".settings-results button")).toBeNull();
  expect(enter(input)).toBe(false);

  await searchSettings("missionGuide");
  expect(enter(input)).toBe(true);
  const guide = container.querySelector<HTMLDetailsElement>('details[data-setting-id="missionGuide"]')!;
  expect(document.activeElement).toBe(guide.querySelector("summary"));
  expect(guide.open).toBe(false);
});

it("미저장 프로필이 있으면 팔레트의 배치 편집 이동을 확인하고 취소 시 입력을 유지한다", async () => {
  function Pages() {
    const page = useWorkbenchStore(s => s.page);
    return <>
      {page === "settings" && <SettingsPage client={client} platform="darwin" />}
      <ModalHost platform="darwin" />
    </>;
  }
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  try {
    useWorkbenchStore.setState({ page: "settings", settingsGroup: "profiles" });
    await act(async () => root.render(
      <ControllerContext.Provider value={{} as SessionController}><Pages /></ControllerContext.Provider>,
    ));
    const create = [...container.querySelectorAll("button")].find(b => b.textContent === t("profile.new"))!;
    await act(async () => create.click());
    const name = () => container.querySelector<HTMLInputElement>(`input[aria-label="${t("profile.form.nameAria")}"]`);
    const edit = (input: HTMLInputElement, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    edit(name()!, "작업용 프로필");
    const leave = () => {
      act(() => useWorkbenchStore.getState().openModal({ kind: "palette" }));
      const input = container.querySelector<HTMLInputElement>(".palette-input")!;
      edit(input, t("layoutEditor.title"));
      enter(input);
    };
    leave();
    expect(name()?.value).toBe("작업용 프로필");
    expect(confirm).toHaveBeenCalledWith(t("profile.leaveUnsaved"));
    leave();
    expect(useWorkbenchStore.getState().page).toBe("layout");
    expect(name()).toBeNull();
  } finally { confirm.mockRestore(); }
});

it("프로필에서 지원 정보 조회가 실패해도 편집한 이름을 유지하며 다시 조회한다", async () => {
  const data = await client.systemSnapshot();
  let resolve!: (value: typeof data) => void;
  const pending = new Promise<typeof data>(done => { resolve = done; });
  const snapshot = vi.spyOn(client, "systemSnapshot")
    .mockRejectedValueOnce(new Error("offline"))
    .mockReturnValueOnce(pending);
  await mount("profiles");
  const panel = container.querySelector(".settings-panel:not([hidden])")!;
  const button = (key: string) => [...panel.querySelectorAll("button")].find(b => b.textContent === t(key))!;
  await act(async () => button("profile.new").click());
  const name = () => panel.querySelector<HTMLInputElement>(`input[aria-label="${t("profile.form.nameAria")}"]`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name(), "작업용 프로필");
    name().dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(panel.textContent).toContain(t("settings.capabilitiesError"));
  const retry = button("settings.capabilitiesRetry");
  retry.focus();
  await act(async () => retry.click());
  expect(panel.textContent).toContain(t("settings.capabilitiesLoading"));
  expect(retry.getAttribute("aria-disabled")).toBe("true");
  act(() => retry.click());
  expect(snapshot).toHaveBeenCalledTimes(2);
  await act(async () => resolve(data));
  expect(panel.querySelector(".capability-reality")).not.toBeNull();
  expect(panel.textContent).not.toContain(t("settings.capabilitiesError"));
  expect(button("settings.capabilitiesRetry")).toBeUndefined();
  expect(document.activeElement).toBe(container.querySelector('.settings-nav [aria-current="page"]'));
  expect(name().value).toBe("작업용 프로필");
});

it("호환성 조회 실패 후 기본 표를 유지하며 같은 화면에서 현재 환경을 다시 불러온다", async () => {
  const data = await client.systemSnapshot();
  let resolve!: (value: typeof data) => void;
  const pending = new Promise<typeof data>(done => { resolve = done; });
  const snapshot = vi.spyOn(client, "systemSnapshot")
    .mockRejectedValueOnce(new Error("offline"))
    .mockReturnValueOnce(pending);
  await mount("compatibility");
  await openGroup("general");
  await openGroup("compatibility");
  const panel = container.querySelector(".settings-panel:not([hidden])")!;
  expect(panel.textContent).toContain(t("settings.capabilitiesError"));
  expect(panel.querySelectorAll("tbody tr")).toHaveLength(3);
  const retry = [...panel.querySelectorAll("button")].find(b => b.textContent === t("settings.capabilitiesRetry"));
  expect(retry).toBeDefined();
  retry!.focus();
  await act(async () => retry!.click());
  expect(panel.textContent).toContain(t("settings.capabilitiesLoading"));
  expect(panel.textContent).not.toContain(t("settings.capabilitiesError"));
  act(() => retry!.click());
  expect(snapshot).toHaveBeenCalledTimes(2);
  await act(async () => resolve(data));
  expect(panel.querySelectorAll("tbody tr")).toHaveLength(4);
  expect(panel.textContent).not.toContain(t("settings.capabilitiesLoading"));
  expect(panel.textContent).not.toContain(t("settings.capabilitiesError"));
  expect(document.activeElement).toBe(panel.querySelector("h2"));
});

it("일반 설정에서는 다른 그룹의 조회를 시작하지 않고, AI 작업은 첫 방문에 한 번 조회한다", async () => {
  const snapshot = vi.spyOn(client, "systemSnapshot");
  const bindings = vi.spyOn(client, "bindingList");
  const templates = vi.spyOn(client, "templateList");
  await mount("general");
  expect(bindings).not.toHaveBeenCalled();
  expect(templates).not.toHaveBeenCalled();
  expect(snapshot).not.toHaveBeenCalled();

  await openGroup("missions");
  expect(bindings).toHaveBeenCalledTimes(1);
  expect(templates).toHaveBeenCalledTimes(1);
  await openGroup("compatibility");
  expect(snapshot).toHaveBeenCalledTimes(1);
  await openGroup("missions");
  expect(bindings).toHaveBeenCalledTimes(1);
  expect(templates).toHaveBeenCalledTimes(1);
});

it.each([
  ["managed.editProfile", "profiles"],
  ["managed.compatMatrix", "compatibility"],
] as const)("관리 실행에서 %s 링크로 이동한 뒤 설정을 다시 열어도 마지막 그룹을 유지한다", async (key, group) => {
  await mount("run");
  const link = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === t(key))!;
  await act(async () => link.click());
  expect(useWorkbenchStore.getState().settingsGroup).toBe(group);

  act(() => root.unmount());
  root = createRoot(container);
  await act(async () => root.render(<SettingsPage client={client} platform="darwin" />));
  expect(container.querySelector(".settings-panel:not([hidden])")?.getAttribute("aria-label")).toBe(t(`settings.${group}`));
});

it("관리 실행으로 바로 진입해도 그룹을 왕복하면 실행 인수와 최초 조회 결과를 유지한다", async () => {
  const snapshot = vi.spyOn(client, "systemSnapshot");
  await mount("run");
  const args = () => container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${t("managed.extraArgsAria")}"]`)!;
  act(() => {
    const input = args();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "--verbose");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await openGroup("general");
  await openGroup("run");
  expect(args().value).toBe("--verbose");
  expect(snapshot).toHaveBeenCalledTimes(1);
});

it("기본값 복원은 다른 창에서 방금 저장한 게이트웨이 차단을 유지한다", async () => {
  usePreferences.getState().setGatewayBlocked(false);
  usePreferences.getState().setBaseFontSize(20);
  await mount("general");
  await act(async () => container.querySelector<HTMLButtonElement>(".settings-reset-all")!.click());
  // 다른 창의 저장이 끝났지만 이 창에는 아직 storage 이벤트가 오지 않았다.
  const key = usePreferences.persist.getOptions().name!;
  const saved = JSON.parse(localStorage.getItem(key)!);
  saved.state.gatewayBlocked = true;
  localStorage.setItem(key, JSON.stringify(saved));
  expect(usePreferences.getState().gatewayBlocked).toBe(false);
  await act(async () => container.querySelector<HTMLButtonElement>(".settings-reset-actions button:last-child")!.click());
  const expected = { gatewayBlocked: true, baseFontSize: DEFAULT_PREFERENCES.baseFontSize };
  expect(JSON.parse(localStorage.getItem(key)!).state).toMatchObject(expected);
  expect(usePreferences.getState()).toMatchObject(expected);
  await act(async () => { await usePreferences.persist.rehydrate(); });
  expect(usePreferences.getState()).toMatchObject(expected);
});

it("기본값 저장 중 용량을 초과하면 재실행 시 일부만 초기화되지 않고 이전 설정이 복원된다", async () => {
  usePreferences.getState().setBaseFontSize(20);
  usePreferences.getState().setCursorStyle("bar");
  await mount("general");
  const storage = localStorage;
  const key = "iyagi.terminal-preferences.v1";
  // 글꼴 크기는 두 자리지만 커서가 bar에서 block으로 바뀌면 저장 공간을 초과한다.
  const limit = storage.getItem(key)!.length;
  vi.stubGlobal("localStorage", {
    getItem: storage.getItem.bind(storage),
    setItem(name: string, value: string) {
      if (name === key && value.length > limit) throw new DOMException("full", "QuotaExceededError");
      storage.setItem(name, value);
    },
  });
  try {
    await act(async () => container.querySelector<HTMLButtonElement>(".settings-reset-all")!.click());
    await act(async () => container.querySelector<HTMLButtonElement>(".settings-reset-actions button:last-child")!.click());
    expect(container.querySelector(".settings-header [role=alert]")?.textContent).toContain(t("settings.saveQuota"));
    await act(async () => { await usePreferences.persist.rehydrate(); });
    expect(usePreferences.getState()).toMatchObject({ baseFontSize: 20, cursorStyle: "bar" });
  } finally {
    vi.stubGlobal("localStorage", storage);
  }
});

it("'기본값으로 되돌리기'는 문구가 약속한 값만 되돌리고 연동·단축키·트랙패드는 그대로 둔다", async () => {
  const prefs = usePreferences.getState();
  prefs.setTheme("dark");
  prefs.setBaseFontSize(20);
  // 꺼 둔 자율 권한·켜 둔 게이트웨이 킬 스위치·다른 제공자·바꾼 단축키.
  prefs.setCliAutonomy("claude", false);
  prefs.setCliAutonomy("codex", false);
  prefs.setClaudeProvider("zai-coding-plan");
  prefs.setGatewayBlocked(true);
  prefs.setShortcutOverride("close-pane", { code: "KeyW", ctrl: false, meta: true, shift: true });
  prefs.setTabSwipe({ enabled: false });
  await mount("general");
  const button = (text: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === text);
  await act(async () => button(t("settings.resetAll"))!.click());
  expect(container.textContent).toContain(t("settings.resetAllConfirm"));
  await act(async () => button(t("settings.resetAllConfirmButton"))!.click());
  const after = usePreferences.getState();
  expect(after.theme).toBe(DEFAULT_PREFERENCES.theme);
  expect(after.baseFontSize).toBe(DEFAULT_PREFERENCES.baseFontSize);
  expect(after.claudeFullAutonomy).toBe(false);
  expect(after.codexFullAutonomy).toBe(false);
  expect(after.claudeProvider).toBe("zai-coding-plan");
  expect(after.gatewayBlocked).toBe(true);
  expect(after.shortcutOverrides["close-pane"]).toEqual({ code: "KeyW", ctrl: false, meta: true, shift: true });
  expect(after.tabSwipe.enabled).toBe(false);
  usePreferences.getState().resetAll();
});

it("설정 사이드바에서 첫 Esc는 초기화 확인만 닫고 다음 Esc가 터미널로 돌아간다", async () => {
  usePreferences.getState().setBaseFontSize(20);
  await mount("terminal");
  act(() => useWorkbenchStore.setState({ page: "settings" }));
  const reset = () => container.querySelector<HTMLButtonElement>(".settings-reset-all")!;
  reset().focus();
  act(() => reset().click());
  const cancel = container.querySelector<HTMLButtonElement>(".settings-reset-actions button")!;
  expect(document.activeElement).toBe(cancel);
  expect(press(cancel, "Escape")).toBe(true);
  expect(useWorkbenchStore.getState().page).toBe("settings");
  expect(useWorkbenchStore.getState().settingsGroup).toBe("terminal");
  expect(usePreferences.getState().baseFontSize).toBe(20);
  expect(document.activeElement).toBe(reset());
  expect(press(reset(), "Escape", { repeat: true })).toBe(false);
  expect(useWorkbenchStore.getState().page).toBe("settings");
  press(reset(), "Escape");
  expect(useWorkbenchStore.getState().page).toBe("terminal");
});

/** 초기화 영역의 단추를 마우스나 터치로 누른다(누름 횟수 `detail`, 시각 `at`). 터치인 것은 pointerdown만 알린다. */
async function pointerPress(target: Element, pointerType: "mouse" | "touch", detail: number, at: number) {
  const click = new MouseEvent("click", { bubbles: true, cancelable: true, detail });
  Object.defineProperty(click, "timeStamp", { value: at });
  await act(async () => {
    target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType }));
    target.dispatchEvent(click);
  });
}
const resetTrigger = () => container.querySelector<HTMLButtonElement>(".settings-reset-all");
const resetActions = () => [...container.querySelectorAll<HTMLButtonElement>(".settings-reset-actions button")];

it("기본값 복원 확인은 더블클릭의 둘째 클릭을 받지 않는다 — 그 자리에 온 되돌리기·취소는 새로 눌러야 듣는다", async () => {
  usePreferences.getState().setBaseFontSize(20);
  await mount("general");
  // 첫 클릭이 확인을 띄우면 되돌리기(오른쪽)·취소(왼쪽)가 그 자리에 온다. 둘째 클릭은 누름 횟수 2로 거기에 떨어진다.
  await pointerPress(resetTrigger()!, "mouse", 1, 1000);
  await pointerPress(resetActions()[1], "mouse", 2, 1100);
  expect(usePreferences.getState().baseFontSize).toBe(20);
  await pointerPress(resetActions()[0], "mouse", 2, 1100);
  expect(resetActions()).toHaveLength(2);

  // 취소한 자리에는 다시 초기화 단추가 온다 — 취소를 더블클릭해도 확인이 다시 뜨지 않는다.
  await pointerPress(resetActions()[0], "mouse", 1, 2000);
  await pointerPress(resetTrigger()!, "mouse", 2, 2100);
  expect(resetActions()).toHaveLength(0);

  // 마우스로 새로 누른 것(누름 횟수 1)은 바로 뒤여도 듣는다.
  await pointerPress(resetTrigger()!, "mouse", 1, 3000);
  await pointerPress(resetActions()[1], "mouse", 1, 3001);
  expect(usePreferences.getState().baseFontSize).toBe(DEFAULT_PREFERENCES.baseFontSize);
});

it("터치: 두 번 두드리기의 둘째 두드림은 누름 횟수가 1로 와도 기본값으로 되돌리지 않는다 — 0.5초 뒤의 새 두드림과 키보드는 듣는다", async () => {
  usePreferences.getState().setBaseFontSize(20);
  await mount("general");
  // WebKit은 두 번 두드려도 둘째 두드림의 클릭을 누름 횟수 1로 알린다.
  await pointerPress(resetTrigger()!, "touch", 1, 1000);
  await pointerPress(resetActions()[1], "touch", 1, 1499);
  expect(usePreferences.getState().baseFontSize).toBe(20);
  await pointerPress(resetActions()[0], "touch", 1, 1499);
  expect(resetActions()).toHaveLength(2);

  // 두드린 적이 있어도 키보드로 누르면(누름 횟수 0) 기다리지 않는다.
  await act(async () => resetActions()[0].click());
  await act(async () => resetTrigger()!.click());
  expect(resetActions()).toHaveLength(2);
  await act(async () => resetActions()[0].click());

  // 0.5초는 확인을 띄운 두드림부터 센다 — 받지 않은 두드림이 기다림을 늘리지 않는다.
  await pointerPress(resetTrigger()!, "touch", 1, 5000);
  await pointerPress(resetActions()[1], "touch", 1, 5499);
  expect(usePreferences.getState().baseFontSize).toBe(20);
  await pointerPress(resetActions()[1], "touch", 1, 5500);
  expect(usePreferences.getState().baseFontSize).toBe(DEFAULT_PREFERENCES.baseFontSize);
});

it.each(["compositionend", "blur"])("설정 검색 조합 중 Esc는 초점을 유지하고 %s 후에만 제목으로 이동한다", async end => {
  await mount("general");
  act(() => useWorkbenchStore.setState({ page: "settings" }));
  const input = await searchSettings("글꼴");
  input.dispatchEvent(new Event("compositionstart", { bubbles: true }));
  expect(press(input, "Escape", { keyCode: 27 })).toBe(false);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("글꼴");
  if (end === "blur") {
    input.blur();
    input.focus();
  } else {
    input.dispatchEvent(new Event("compositionend", { bubbles: true }));
  }
  expect(press(input, "Escape", { keyCode: 27 })).toBe(true);
  expect(document.activeElement).toBe(container.querySelector("#settings-title"));
  expect(input.value).toBe("글꼴");
  expect(useWorkbenchStore.getState().page).toBe("settings");
});

it("Esc는 입력 칸에서 초점만 빼고(검색어 유지) 페이지 다른 곳에서는 터미널로 돌아간다", async () => {
  await mount("general");
  act(() => useWorkbenchStore.setState({ page: "settings" }));
  const input = await searchSettings("font");
  expect(press(input, "Escape")).toBe(true);
  // 고치던 검색어를 한 번의 Esc로 잃지 않는다 — 초점만 제목으로 나온다.
  expect(useWorkbenchStore.getState().page).toBe("settings");
  expect(input.value).toBe("font");
  const heading = container.querySelector<HTMLElement>("#settings-title")!;
  expect(document.activeElement).toBe(heading);

  // 조합 중·누른 채 반복·이미 처리된 Esc는 아무것도 하지 않는다(다른 화면의 Esc 규칙과 같다).
  expect(press(heading, "Escape", { isComposing: true })).toBe(false);
  expect(press(heading, "Escape", { keyCode: 229 })).toBe(false);
  expect(press(heading, "Escape", { repeat: true })).toBe(false);
  const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  act(() => { handled.preventDefault(); heading.dispatchEvent(handled); });
  expect(useWorkbenchStore.getState().page).toBe("settings");

  // 페이지의 다른 곳에서 누른 Esc는 터미널로 돌아간다.
  expect(press(heading, "Escape")).toBe(true);
  expect(useWorkbenchStore.getState().page).toBe("terminal");
});

it("사용자 셸 삭제 확인이 열려 있으면 목록 밖의 Esc는 그 확인만 닫는다 — 초점과 입력은 그대로 두고, 확인이 없거나 패널이 가려지면 평소대로 동작한다", async () => {
  const previous = useShellProfileStore.getState().custom;
  useShellProfileStore.setState({ custom: [] });
  try {
    await mount("terminal");
    act(() => useWorkbenchStore.setState({ page: "settings" }));
    const [name, program] = container.querySelectorAll<HTMLInputElement>(".custom-shell-form input");
    const type = (input: HTMLInputElement, text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    type(name, "Dev");
    type(program, "/bin/sh");
    act(() => container.querySelector<HTMLButtonElement>(".custom-shell-form button")!.click());
    // 줄의 첫 단추는 삭제·취소, 확인이 열려 있을 때만 둘째 단추(삭제 확인)가 있다.
    const buttons = () => [...container.querySelectorAll<HTMLButtonElement>(".custom-shell-list button")];
    const heading = container.querySelector<HTMLElement>("#settings-title")!;
    const page = () => useWorkbenchStore.getState().page;

    // 이름 입력란: 첫 Esc는 확인만 닫는다 — 초점도 쓰던 글자도 그대로다.
    act(() => buttons()[0].click());
    type(name, "Next");
    name.focus();
    expect(press(name, "Escape")).toBe(true);
    expect(buttons()).toHaveLength(1);
    expect(page()).toBe("settings");
    expect(document.activeElement).toBe(name);
    expect(name.value).toBe("Next");
    expect(useShellProfileStore.getState().custom.map(profile => profile.label)).toEqual(["Dev"]);
    // 확인이 닫힌 뒤의 Esc는 평소대로 칸에서 빠져나와 제목으로 간다.
    expect(press(name, "Escape")).toBe(true);
    expect(document.activeElement).toBe(heading);
    expect(page()).toBe("settings");

    // 입력란이 아닌 곳(제목): 확인이 열려 있으면 터미널로 돌아가지 않고 확인만 닫는다.
    act(() => buttons()[0].click());
    heading.focus();
    expect(press(heading, "Escape")).toBe(true);
    expect(buttons()).toHaveLength(1);
    expect(page()).toBe("settings");
    expect(document.activeElement).toBe(heading);

    // 조합 중·누른 채 반복되는 Esc와 대화상자가 떠 있는 동안의 Esc는 확인도 건드리지 않는다.
    act(() => buttons()[0].click());
    expect(press(name, "Escape", { isComposing: true })).toBe(false);
    expect(press(name, "Escape", { repeat: true })).toBe(false);
    act(() => useWorkbenchStore.getState().openModal({ kind: "notice", message: "too large" }));
    expect(press(heading, "Escape")).toBe(false);
    act(() => useWorkbenchStore.setState({ modal: null }));
    expect(buttons()).toHaveLength(2);

    // 다른 그룹으로 옮겨 패널이 가려지면 보이지 않는 확인이 Esc를 가져가지 않는다 — 평소대로 터미널로 돌아간다.
    await openGroup("general");
    expect(buttons()).toHaveLength(2);
    expect(press(heading, "Escape")).toBe(true);
    expect(page()).toBe("terminal");
  } finally {
    useShellProfileStore.setState({ custom: previous });
  }
});

it("실행 프로필 삭제 확인이 열려 있으면 목록 밖의 Esc는 그 확인만 닫는다 — 확인이 저절로 닫혔거나 패널이 가려지면 평소대로 터미널로 돌아간다", async () => {
  vi.useFakeTimers();
  try {
    await mount("profiles");
    act(() => useWorkbenchStore.setState({ page: "settings" }));
    const rows = () => container.querySelectorAll(".profile-list-item").length;
    const count = rows();
    expect(count).toBeGreaterThan(0);
    // 줄의 둘째 단추가 삭제다 — 확인을 기다리는 동안에만 Esc 표시가 붙는다.
    const remove = container.querySelector<HTMLButtonElement>(".profile-list-item button + button")!;
    const confirming = () => remove.getAttribute("aria-keyshortcuts") === "Escape";
    const heading = container.querySelector<HTMLElement>("#settings-title")!;
    const search = container.querySelector<HTMLInputElement>(".settings-search")!;
    const create = [...container.querySelectorAll<HTMLButtonElement>(".profiles-panel .modal-actions button")]
      .find(button => button.textContent === t("profile.new"))!;
    const page = () => useWorkbenchStore.getState().page;

    // 목록 밖 세 곳(같은 패널의 단추, 제목, 입력란): 첫 Esc는 확인만 닫고 초점은 그대로 둔다.
    for (const outside of [create, heading, search]) {
      act(() => remove.click());
      expect(confirming()).toBe(true);
      outside.focus();
      expect(press(outside, "Escape", { repeat: true })).toBe(false);
      expect(confirming()).toBe(true);
      expect(press(outside, "Escape")).toBe(true);
      expect(confirming()).toBe(false);
      expect(page()).toBe("settings");
      expect(document.activeElement).toBe(outside);
      expect(rows()).toBe(count);
    }
    // 확인이 닫힌 뒤의 Esc는 평소대로: 입력란에서는 제목으로 나온다.
    expect(press(search, "Escape")).toBe(true);
    expect(document.activeElement).toBe(heading);
    expect(page()).toBe("settings");

    // 대화상자가 떠 있는 동안의 Esc는 확인도 건드리지 않고, 4초 뒤 저절로 닫힌 확인은 Esc를 가져가지 않는다.
    act(() => remove.click());
    act(() => useWorkbenchStore.getState().openModal({ kind: "notice", message: "too large" }));
    expect(press(heading, "Escape")).toBe(false);
    act(() => useWorkbenchStore.setState({ modal: null }));
    expect(confirming()).toBe(true);
    act(() => { vi.advanceTimersByTime(4_000); });
    expect(confirming()).toBe(false);
    expect(press(heading, "Escape")).toBe(true);
    expect(page()).toBe("terminal");

    // 다른 그룹으로 옮겨 패널이 가려지면 보이지 않는 확인도 Esc를 가져가지 않는다.
    act(() => useWorkbenchStore.setState({ page: "settings" }));
    act(() => remove.click());
    await openGroup("general");
    expect(confirming()).toBe(true);
    expect(press(heading, "Escape")).toBe(true);
    expect(page()).toBe("terminal");
  } finally {
    vi.useRealTimers();
  }
});

it("대화상자가 떠 있는 동안의 Esc는 설정 페이지를 닫지 않는다 — 그 Esc는 대화상자 몫이다", async () => {
  await mount("general");
  act(() => useWorkbenchStore.setState({ page: "settings" }));
  act(() => useWorkbenchStore.getState().openModal({ kind: "notice", message: "too large" }));
  const heading = container.querySelector<HTMLElement>("#settings-title")!;
  expect(press(heading, "Escape")).toBe(false);
  expect(useWorkbenchStore.getState().page).toBe("settings");
  expect(useWorkbenchStore.getState().modal?.kind).toBe("notice");
});

it("Option을 Meta로 쓰는 설정은 macOS에서만 검색된다 — 다른 OS의 Alt는 원래 Meta다", async () => {
  await mount("terminal");
  await searchSettings("optionAsMeta");
  expect(container.querySelectorAll(".settings-results button")).toHaveLength(1);
  await act(async () => root.render(<SettingsPage client={client} platform="windows" />));
  expect(container.querySelector(".settings-results button")).toBeNull();
});
