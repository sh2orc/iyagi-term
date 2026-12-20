/**
 * 규칙 행의 AI 실패 원인 — happy-dom(*.dom.test.tsx).
 *
 * 데몬(writer.rs)은 AI 실패에 영어 문장 한 줄을 남긴다. 규칙 행은 그 문장을 사용자 언어의 원인으로 보이고
 * 원문은 도움말(title)에 남긴다. AI가 기다리자고 한 이유는 사용자가 할 일이라 문장에 함께 싣는다.
 * 모르는 문장은 원문 그대로다. 끝난 대상에 남은 AI의 완성 설명은 실패가 아니므로 건드리지 않는다.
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
import { automationFailureText } from "./automationLoopStatus";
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

/** AI 작성 규칙 하나와 그 대상 하나. `target`은 대상의 실패 상태다. */
function rule(target: Record<string, unknown>): AutomationRule {
  return {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1, execution_revision: "1",
    spec: {
      name: "writer", target: { kind: "sessions", session_ids: ["sess-a"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, stop_phrase: null, max_fires: null,
      writer: { goal: "로그인 폼이 동작한다" },
    },
    targets: [{ session_id: "sess-a", phase: "watching", fires: 0, ...target }],
  } as unknown as AutomationRule;
}

async function open(target: Record<string, unknown>): Promise<HTMLElement> {
  const current = rule(target);
  const client = {
    automationList: async () => ({ rules: [current], history: [] }),
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null, supports_continuous: true }),
    automationUpdate: vi.fn(async () => current),
  } as unknown as AutomationPageClient;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  await settle();
  return container.querySelector<HTMLElement>("#automation-rule-r-1")!;
}

const failed = (detail: string) => ({ reason_code: "ai-error", detail, next_fire_at_ms: Date.now() + 60_000 });

/** 행이 보이는 원인(요약 줄과 펼친 본문)과 도움말에 남은 원문. */
function shownTexts(card: HTMLElement) {
  const details = card.querySelector<HTMLDetailsElement>("details.automation-failure-detail");
  return {
    summary: details?.querySelector("summary span.automation-target-detail")?.textContent ?? null,
    original: details?.querySelector("summary span.automation-target-detail")?.getAttribute("title") ?? null,
    body: details?.querySelector(":scope > p")?.textContent ?? null,
  };
}

/** 재시도 단추가 보조 기술에 읽어 주는 설명(단추의 aria-describedby가 가리키는 글). */
function retryDescription(card: HTMLElement): string {
  // 행 안의 단추다 — 카드 머리에는 같은 글자의 규칙 단추가 따로 있다.
  const row = card.querySelector<HTMLElement>(".automation-target")!;
  const retry = [...row.querySelectorAll("button")].find(button => button.textContent?.trim() === t("automation.target.retry"));
  expect(retry, "retry button").toBeTruthy();
  return (retry!.getAttribute("aria-describedby")?.split(/\s+/) ?? [])
    .map(id => document.getElementById(id)?.textContent ?? "").join(" ");
}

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

describe("규칙 행의 AI 실패 원인", () => {
  // 대상의 detail로 그대로 오는 문장들 — 보낸 뒤의 실패는 데몬이 일곱 문장으로 바꿔 놓는다.
  it.each([
    ["provider circuit open"],
    ["no usable provider response"],
    ["invalid next instruction"],
    ["local scheduler cannot admit this model call"],
    ["dispatch proof unavailable"],
    ["the AI asked to wait for the user (Which database should I migrate?) — asking again later"],
  ])("'%s'는 우리말 원인으로 보이고 원문은 도움말에 남는다", async detail => {
    const card = await open(failed(detail));
    const shown = automationFailureText(detail, "ko")!;
    expect(shown).not.toBe(detail);
    expect(card.textContent).toContain(t("automation.target.aiFailed"));
    expect(card.textContent).toContain(shown);
    expect(card.textContent).not.toContain(detail);
    expect(shownTexts(card)).toEqual({ summary: shown, original: detail, body: shown });
    const description = retryDescription(card);
    expect(description).toContain(shown);
    expect(description).not.toContain(detail);
  });

  it("AI가 기다리자고 한 이유는 그대로 실려 사용자가 무엇을 답해야 하는지 알 수 있다", async () => {
    const detail = "the AI asked to wait for the user (Which database should I migrate?) — asking again later";
    expect(shownTexts(await open(failed(detail))).summary)
      .toBe("AI가 사용자 응답을 기다리자고 답했습니다 (Which database should I migrate?) — 잠시 뒤 다시 묻습니다");
  });

  it("모르는 문장은 원문 그대로 보인다", async () => {
    const detail = "policy refused";
    expect(shownTexts(await open(failed(detail)))).toEqual({ summary: detail, original: detail, body: detail });
  });

  it("화면 언어를 바꾸면 원인 문장도 바뀐다", async () => {
    const detail = "invalid next instruction";
    const card = await open(failed(detail));
    act(() => { useI18nStore.setState({ language: "en" }); });
    await settle();
    expect(shownTexts(card).summary).toBe(automationFailureText(detail, "en"));
    expect(shownTexts(card).summary).toBe("The AI's next instruction was not in a usable form, so it was not sent");
  });

  it("끝난 대상에 남은 AI의 설명은 실패 원인으로 번역하지 않는다", async () => {
    const explanation = "invalid completion";
    const card = await open({ phase: "done", reason_code: "ai-done", detail: explanation });
    expect(card.textContent).toContain(explanation);
    expect(card.textContent).not.toContain(automationFailureText(explanation, "ko")!);
  });
});
