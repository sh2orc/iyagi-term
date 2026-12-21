/**
 * 설정 화면 본문의 plain Tab — happy-dom(*.dom.test.tsx).
 *
 * macOS WebKit의 기본 설정("텍스트 상자와 목록만")에서 Tab은 `tabindex` 없는 단추·체크 상자를 지나친다
 * (src/app/plainTabStops.ts). 머리말·탐색 메뉴는 SettingsPage가 tabIndex를 직접 적고, 패널 본문은
 * `keepTabStops(contentRef)`가 채운다. 실제로 Tab이 거기 멈추는지는 tests/terminal-ui/settings-plain-tab.spec.ts가 본다.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { t } from "../i18n";
import { usePreferences } from "../store/preferences";
import { useWorkbenchStore } from "../store/workbenchStore";
import { SettingsPage } from "./SettingsPage";

const SKIPPED_BY_WEBKIT = "button, input:is([type=checkbox], [type=radio], [type=submit], [type=button], [type=reset]), a[href]";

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

/** 본문(.settings-content)의 단추·체크 상자 가운데 `tabindex`가 없는 것 — WebKit 기본 Tab이 건너뛴다. */
const unmarked = () => [...container.querySelectorAll<HTMLElement>(`.settings-content ${SKIPPED_BY_WEBKIT}`)]
  .filter(node => !node.hasAttribute("tabindex"))
  .map(node => node.closest("[data-setting-id]")?.getAttribute("data-setting-id") ?? node.textContent?.trim() ?? node.tagName);

it("터미널 그룹의 체크 상자와 단추가 tabindex를 가진다 — 입력 칸·선택란은 그대로", async () => {
  useWorkbenchStore.setState({ settingsGroup: "terminal" });
  await act(async () => root.render(<SettingsPage client={client} platform="darwin" />));
  const toggles = [...container.querySelectorAll<HTMLInputElement>(".settings-panel:not([hidden]) input[type=checkbox]")];
  expect(toggles.length).toBeGreaterThan(5);
  expect(toggles.every(toggle => toggle.getAttribute("tabindex") === "0")).toBe(true);
  expect(unmarked()).toEqual([]);
  const native = [...container.querySelectorAll<HTMLElement>(".settings-content :is(select, textarea, input:not([type=checkbox], [type=radio], [type=submit], [type=button], [type=reset]))")];
  expect(native.length).toBeGreaterThan(3);
  expect(native.filter(node => node.hasAttribute("tabindex"))).toEqual([]);
});

it("처음 방문해서 나중에 그려지는 단축키 패널의 단추에도 적힌다", async () => {
  useWorkbenchStore.setState({ settingsGroup: "general" });
  await act(async () => root.render(<SettingsPage client={client} platform="darwin" />));
  const nav = [...container.querySelectorAll<HTMLButtonElement>(".settings-nav > button")]
    .find(item => item.querySelector("span")?.textContent === t("settings.shortcuts"));
  await act(async () => nav!.click());
  const buttons = [...container.querySelectorAll<HTMLButtonElement>(".settings-panel:not([hidden]) button")];
  expect(buttons.length).toBeGreaterThan(20);
  expect(buttons.every(button => button.getAttribute("tabindex") === "0")).toBe(true);
  expect(unmarked()).toEqual([]);
});
