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
  useWorkbenchStore.setState({ settingsGroup: initialGroup });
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
