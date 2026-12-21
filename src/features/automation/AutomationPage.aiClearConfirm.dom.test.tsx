/**
 * AI 연결 "지우기" 확인 — happy-dom(*.dom.test.tsx).
 *
 * 연결 지우기는 두 단계다: 첫 누름은 단추를 "한 번 더 누르면 지움"으로 바꾸고, 그 뒤의 누름이 지운다. 확인 단계의
 * 의미는 사람이 그 문구를 보고 다시 누른다는 것이다. 같은 손길로 이어지는 입력 — 두 번 누르기, Enter를 길게 누른
 * 반복 — 이 그대로 지우면 확인을 건너뛴 것이 된다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutomationAiConfig } from "../../generated/AutomationAiConfig";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { useScheduleStore } from "../schedule/scheduleStore";
import { makeLeaf } from "../terminal/splitTree";
import { useAutomationStore } from "./automationStore";
import { AutomationPage, type AutomationPageClient } from "./AutomationPage";

let root: Root | null = null;
let container: HTMLElement | null = null;

function pane(leafId: string): PaneMeta {
  return {
    leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, workloadId: `wl-${leafId}`,
    title: "zsh", terminalTitle: null, cwd: null, phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
  } as PaneMeta;
}

const settle = async (turns = 8): Promise<void> => {
  for (let i = 0; i < turns; i += 1) await act(async () => { await Promise.resolve(); });
};

const saved: AutomationAiConfig = { base_url: "http://localhost:11434/v1", model: "local", has_key: true };

/** 저장된 연결이 있는 규칙 만들기 화면. 지우면 연결이 없어지고 단추도 사라진다. */
async function open() {
  let config: AutomationAiConfig | null = saved;
  const automationAiClear = vi.fn(async () => {
    config = null;
    return { config, supports_continuous: true };
  });
  const client = {
    automationList: async () => ({ rules: [], history: [] }),
    scheduleList: async () => [],
    automationAiGet: async () => ({ config, supports_continuous: true }),
    automationAiClear,
  } as unknown as AutomationPageClient;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  await settle();
  const byText = (scope: ParentNode, text: string) =>
    [...scope.querySelectorAll("button")].find(item => item.textContent?.trim() === text);
  await act(async () => { byText(container!, t("automation.form.aiIntro.action"))!.click(); });
  await settle();
  const panel = () => container!.querySelector<HTMLElement>(".automation-ai")!;
  const clearButton = () => panel().querySelector<HTMLButtonElement>(".automation-ai-actions button:last-child")!;
  /** 포인터 누름. `detail`은 같은 자리에서 이어진 누름의 차례다(두 번 누르기의 둘째 누름은 2). */
  const click = async (target: HTMLElement, detail = 1) => {
    await act(async () => {
      target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
    });
    await settle();
  };
  /** Enter: 브라우저는 기본 동작으로 단추를 누른다 — 누름이 취소되지 않았을 때만. 길게 누르면 keydown이 반복된다. */
  const enter = async (target: HTMLElement, repeat = false) => {
    await act(async () => {
      const event = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, repeat });
      const allowed = target.dispatchEvent(event);
      if (allowed) target.click();
    });
    await settle();
  };
  return { panel, clearButton, click, enter, cleared: () => automationAiClear.mock.calls.length };
}

const label = (target: HTMLElement) => target.textContent?.trim() ?? "";
const hasClearButton = (panel: HTMLElement) => [...panel.querySelectorAll("button")]
  .some(item => [t("automation.ai.clear"), t("automation.ai.clearConfirm")].includes(label(item)));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  localStorage.clear();
  useWorkbenchStore.setState({
    tabs: [{
      kind: "terminal", id: "tab-1", title: "work",
      root: { kind: "split", id: "split-1", axis: "row", ratio: 0.5, first: makeLeaf("a", "view-a"), second: makeLeaf("b", "view-b") },
    }],
    panes: { a: pane("a"), b: pane("b") },
    page: "automation", homeDir: null, automationLeafId: "a", modal: null, toast: null,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useWorkbenchStore.setState({ tabs: [], panes: {}, page: "terminal" });
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null, draft: null });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  vi.unstubAllGlobals();
});

describe("AI 연결 지우기 확인", () => {
  it("Esc로 지우기를 취소한 뒤 Enter를 누르면 삭제하지 않고 새 확인을 시작한다", async () => {
    const h = await open();
    const button = h.clearButton();
    await h.click(button);
    expect(label(button)).toBe(t("automation.ai.clearConfirm"));
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    expect(document.activeElement).toBe(button);
    act(() => { document.activeElement!.dispatchEvent(escape); });
    expect(label(button)).toBe(t("automation.ai.clear"));
    expect(useWorkbenchStore.getState().page).toBe("automation");
    expect(document.activeElement).toBe(button);
    await h.enter(button);
    expect(h.cleared()).toBe(0);
    expect(label(button)).toBe(t("automation.ai.clearConfirm"));
  });

  it("두 번 누르기의 둘째 누름으로 지우지 않는다 — 문구를 보고 다시 누른 누름만 지운다", async () => {
    const h = await open();
    const button = h.clearButton();
    expect(label(button)).toBe(t("automation.ai.clear"));

    await h.click(button);
    expect(label(button)).toBe(t("automation.ai.clearConfirm"));
    // 같은 손길의 둘째 누름 — 문구를 읽을 새도 없이 바로 이어진다.
    await h.click(button, 2);
    expect(h.cleared()).toBe(0);
    expect(label(h.clearButton()), "확인은 그대로다").toBe(t("automation.ai.clearConfirm"));

    // 잠시 뒤의 새로운 누름은 확인으로 받는다.
    await h.click(h.clearButton());
    expect(h.cleared()).toBe(1);
    // 연결이 없어지면 패널은 연결 설정 폼으로 바뀌고 지우기 단추는 사라진다.
    expect(hasClearButton(h.panel())).toBe(false);
  });

  it("세 번 이상 이어서 눌러도 지우지 않는다", async () => {
    const h = await open();

    await h.click(h.clearButton());
    await h.click(h.clearButton(), 2);
    await h.click(h.clearButton(), 3);
    expect(h.cleared()).toBe(0);
    expect(label(h.clearButton())).toBe(t("automation.ai.clearConfirm"));

    await h.click(h.clearButton());
    expect(h.cleared()).toBe(1);
  });

  it("Enter를 길게 눌러 반복되는 누름으로 지우지 않는다", async () => {
    const h = await open();

    await h.enter(h.clearButton());
    expect(label(h.clearButton())).toBe(t("automation.ai.clearConfirm"));
    await h.enter(h.clearButton(), true);
    await h.enter(h.clearButton(), true);
    await h.enter(h.clearButton(), true);
    expect(h.cleared()).toBe(0);
    expect(label(h.clearButton())).toBe(t("automation.ai.clearConfirm"));

    // 손을 뗐다가 다시 누른 Enter는 새로운 누름이다.
    await h.enter(h.clearButton());
    expect(h.cleared()).toBe(1);
  });

  it("막는 것은 단추를 누르는 키의 반복만이다 — 방향키의 반복은 그대로 둔다", async () => {
    const h = await open();
    let allowed = true;
    act(() => {
      allowed = h.clearButton().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true, repeat: true }));
    });
    expect(allowed, "길게 누른 ArrowDown의 기본 동작(스크롤)은 막지 않는다").toBe(true);
    expect(h.cleared()).toBe(0);
  });

  it("대조: 문구를 보고 다시 누르면 한 번만 지운다", async () => {
    const h = await open();

    await h.click(h.clearButton());
    expect(label(h.clearButton())).toBe(t("automation.ai.clearConfirm"));
    await h.click(h.clearButton());
    expect(h.cleared()).toBe(1);
    expect(hasClearButton(h.panel())).toBe(false);
  });
});
