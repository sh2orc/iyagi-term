/**
 * 워크벤치가 자동 입력 화면을 감싸는 구성요소로 그리는지 — happy-dom(*.dom.test.tsx).
 * macOS WebKit의 기본 Tab은 단추를 지나친다(src/app/plainTabStops.ts). 연결 지점은 Workbench.tsx의 lazy
 * 가져오기 한 줄이라 AutomationPage.tsx는 그대로다. 실제로 Tab이 거기 멈추는지는
 * tests/terminal-ui/automation-plain-tab.spec.ts가 본다.
 */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { useI18nStore } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { useAutomationStore } from "../features/automation/automationStore";
import { Workbench } from "./Workbench";

const SKIPPED_BY_WEBKIT = "button, input:is([type=checkbox], [type=radio], [type=submit], [type=button], [type=reset]), a[href]";

it("자동 입력 화면을 열면(lazy 불러오기 뒤) 화면의 단추·체크 상자가 모두 tabindex를 가진다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previousState = useWorkbenchStore.getState();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    act(() => useWorkbenchStore.getState().setPage("automation"));
    // 화면은 lazy라 처음 열 때는 자리 표시만 그려진다 — 불러오기가 끝나 화면이 그려질 때까지 기다린다.
    let page: HTMLElement | null = null;
    for (let i = 0; i < 400 && !(page = host.querySelector<HTMLElement>("main.automation-page")); i++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
    }
    expect(page, "자동 입력 화면").toBeTruthy();
    const controls = [...page!.querySelectorAll<HTMLElement>(SKIPPED_BY_WEBKIT)];
    expect(controls.length).toBeGreaterThan(10);
    expect(controls.filter(node => !node.closest("dialog") && !node.hasAttribute("tabindex")).map(node => node.textContent?.trim()))
      .toEqual([]);
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previousState);
    useAutomationStore.setState({ rules: [], reviewRequests: [], history: [], loaded: false, unsupported: false, error: null, draft: null });
    vi.unstubAllGlobals();
  }
});

it.each([["AI 오피스", ".ai-office"], ["통합 관제", ".mission-fleet-page"]])("%s 탭의 단추가 모두 tabindex를 가진다", async (name, screen) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previousState = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    act(() => host.querySelector<HTMLButtonElement>(`.top-actions button[aria-label="${name}"]`)!.click());
    const controls = () => [...host.querySelectorAll<HTMLElement>(`.split-scroll ${screen} :is(${SKIPPED_BY_WEBKIT})`)];
    for (let i = 0; i < 400 && controls().length < 3; i++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
    }
    expect(controls().length).toBeGreaterThan(2);
    expect(controls().filter(node => !node.hasAttribute("tabindex")).map(node => node.textContent?.trim())).toEqual([]);
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previousState);
    vi.unstubAllGlobals();
  }
});
