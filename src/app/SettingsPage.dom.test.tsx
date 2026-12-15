import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import type { SettingsGroupId } from "../features/settings/schema";
import { t } from "../i18n";
import { DEFAULT_PREFERENCES, usePreferences } from "../store/preferences";
import { useWorkbenchStore } from "../store/workbenchStore";
import { SettingsPage } from "./SettingsPage";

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
    act(() => retry.click());
    expect(header.querySelector('[role="alert"]')).not.toBeNull();
    expect(document.activeElement).toBe(retry);
    full = false;
    act(() => retry.click());
    expect(header.querySelector('[role="alert"]')).toBeNull();
    expect(JSON.parse(localStorage.getItem(key)!).state.fontFamily).toBe("Consolas");
    expect(document.activeElement?.id).toBe("settings-title");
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
  expect(input.getAttribute("aria-activedescendant")).toBe(options()[target].id);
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
