/**
 * 규칙 "삭제" 확인 — happy-dom(*.dom.test.tsx).
 *
 * 삭제는 두 단계다: 첫 누름은 단추를 "한 번 더 누르면 삭제"로 바꾸고, 그 뒤의 누름이 지운다. 확인 단계의 의미는
 * 사람이 그 문구를 보고 다시 누른다는 것이다. 같은 손길로 이어지는 입력 — 마우스·트랙패드의 두 번 누르기, Enter를
 * 길게 누른 반복 — 이 그대로 지우면 확인을 건너뛴 것이 된다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutomationRule } from "../../generated/AutomationRule";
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

function rule(id: string, name: string, session: string): AutomationRule {
  return {
    rule_id: id, status: "active", created_at_ms: 1, updated_at_ms: 1, execution_revision: "1",
    spec: {
      name, target: { kind: "sessions", session_ids: [session] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "continue", submit: true, stop_phrase: null, max_fires: null,
    },
    targets: [{ session_id: session, phase: "watching", fires: 0 }],
  } as unknown as AutomationRule;
}

const first = () => rule("r-1", "first", "sess-a");
const second = () => rule("r-2", "second", "sess-b");

async function open() {
  let rules: AutomationRule[] = [first(), second()];
  const automationDelete = vi.fn(async (params: { rule_id: string }) => {
    rules = rules.filter(item => item.rule_id !== params.rule_id);
    return { deleted: true };
  });
  const client = {
    automationList: async () => ({ rules: structuredClone(rules), history: [] }),
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null }),
    automationDelete,
  } as unknown as AutomationPageClient;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  await settle();
  /** 규칙 카드 동작 줄의 마지막 단추 — "삭제"/"한 번 더 누르면 삭제". */
  const button = (ruleId: string) => container!.querySelector<HTMLButtonElement>(`#automation-rule-${ruleId} .automation-rule-actions button:last-child`)!;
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
  return { button, click, enter, deletedIds: () => automationDelete.mock.calls.map(([params]) => params.rule_id) };
}

const label = (target: HTMLElement) => target.textContent?.trim() ?? "";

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

describe("규칙 삭제 확인", () => {
  it("두 번 누르기의 둘째 누름으로 지우지 않는다 — 문구를 보고 다시 누른 누름만 지운다", async () => {
    const h = await open();
    const deleteButton = h.button("r-1");
    expect(label(deleteButton)).toBe(t("automation.list.delete"));

    await h.click(deleteButton);
    expect(label(deleteButton)).toBe(t("automation.list.deleteConfirm"));
    // 같은 손길의 둘째 누름 — 문구를 읽을 새도 없이 바로 이어진다.
    await h.click(deleteButton, 2);
    expect(h.deletedIds()).toEqual([]);
    expect(label(deleteButton), "확인은 그대로다").toBe(t("automation.list.deleteConfirm"));

    // 잠시 뒤의 새로운 누름은 확인으로 받는다.
    await h.click(deleteButton);
    expect(h.deletedIds()).toEqual(["r-1"]);
  });

  it("세 번 이상 이어서 눌러도 지우지 않는다", async () => {
    const h = await open();
    const deleteButton = h.button("r-1");

    await h.click(deleteButton);
    await h.click(deleteButton, 2);
    await h.click(deleteButton, 3);
    expect(h.deletedIds()).toEqual([]);
    expect(label(deleteButton)).toBe(t("automation.list.deleteConfirm"));

    await h.click(deleteButton);
    expect(h.deletedIds()).toEqual(["r-1"]);
  });

  it("Enter를 길게 눌러 반복되는 누름으로 지우지 않는다", async () => {
    const h = await open();
    const deleteButton = h.button("r-1");

    await h.enter(deleteButton);
    expect(label(deleteButton)).toBe(t("automation.list.deleteConfirm"));
    await h.enter(deleteButton, true);
    await h.enter(deleteButton, true);
    await h.enter(deleteButton, true);
    expect(h.deletedIds()).toEqual([]);
    expect(label(deleteButton)).toBe(t("automation.list.deleteConfirm"));

    // 손을 뗐다가 다시 누른 Enter는 새로운 누름이다.
    await h.enter(deleteButton);
    expect(h.deletedIds()).toEqual(["r-1"]);
  });

  it("막는 것은 단추를 누르는 키의 반복만이다 — 방향키의 반복은 그대로 둔다", async () => {
    const h = await open();
    const deleteButton = h.button("r-1");
    /** 반복 keydown 하나. 반환은 기본 동작이 막혔는지다(false = 막았다). */
    const repeat = async (key: string) => {
      let allowed = true;
      await act(async () => {
        allowed = deleteButton.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true, repeat: true }));
      });
      return allowed;
    };
    // 길게 누른 Enter의 반복은 누름으로 이어지므로 막는다.
    expect(await repeat("Enter")).toBe(false);
    // 방향키·Page 키의 반복은 목록을 스크롤할 뿐이니 그대로 둔다 — 확인이 걸린 뒤에도 같다.
    expect(await repeat("ArrowDown"), "ArrowDown").toBe(true);
    expect(await repeat("PageDown"), "PageDown").toBe(true);
    await h.enter(deleteButton);
    expect(label(deleteButton)).toBe(t("automation.list.deleteConfirm"));
    expect(await repeat("ArrowDown"), "확인이 걸린 뒤의 ArrowDown").toBe(true);
    expect(await repeat("Enter"), "확인이 걸린 뒤의 Enter").toBe(false);
    expect(h.deletedIds()).toEqual([]);
  });

  it("대조: 문구를 보고 다시 누르면 한 번만 지운다", async () => {
    const h = await open();
    const deleteButton = h.button("r-1");

    await h.click(deleteButton);
    expect(label(deleteButton)).toBe(t("automation.list.deleteConfirm"));
    await h.click(deleteButton);
    expect(h.deletedIds()).toEqual(["r-1"]);
    // 지운 규칙의 카드는 사라진다.
    expect(document.getElementById("automation-rule-r-1")).toBeNull();
    expect(h.button("r-2")).toBeTruthy();
  });

  it("대조: 다른 규칙의 삭제 단추를 누르면 그 규칙으로 확인이 옮겨갈 뿐 지우지 않는다", async () => {
    const h = await open();

    await h.click(h.button("r-1"));
    expect(label(h.button("r-1"))).toBe(t("automation.list.deleteConfirm"));
    await h.click(h.button("r-2"));
    expect(h.deletedIds()).toEqual([]);
    expect(label(h.button("r-2"))).toBe(t("automation.list.deleteConfirm"));
    expect(label(h.button("r-1"))).toBe(t("automation.list.delete"));
  });
});
