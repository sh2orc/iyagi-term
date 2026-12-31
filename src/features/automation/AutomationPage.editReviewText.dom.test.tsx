/**
 * 저장 뒤 다시 작성(최신 저장 목표 검토)의 안내 문구 — happy-dom(*.dom.test.tsx).
 *
 * AI 작성 중 규칙이 저장되면 대상은 `edit-review`로 멈추고, 카드는 "다시 작성해 적용"이 무엇을 하는지 한 문장으로
 * 알린다. 보호 규칙은 다시 작성한 입력도 승인 대기에 두므로(데몬 `write_job`의 승인 경로) "입력하고 Enter를
 * 누릅니다"라고 말하면 안 된다. 문장은 지금 보내기 단추의 도움말과 같은 순서로 고른다.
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
import { defaultSafety } from "./executionSafety";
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

const goal = "로그인 폼이 동작한다";

/** AI 작성 중 저장되어 검토를 기다리는 규칙 하나. `spec`은 모드를 정하는 필드다. */
function rule(spec: Record<string, unknown>): AutomationRule {
  return {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1, execution_revision: "1", rule_revision: "rev1",
    spec: {
      name: "writer", target: { kind: "sessions", session_ids: ["sess-a"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, stop_phrase: null, max_fires: null,
      writer: { goal }, ...spec,
    },
    targets: [{ session_id: "sess-a", phase: "paused", reason_code: "edit-review", fires: 0 }],
  } as unknown as AutomationRule;
}

/** 검토 블록을 펼쳐 읽는다: 대상 이름(같은 블록의 중단 안내에 들어간 그대로)과 적용이 하는 일을 알리는 문장. */
async function review(spec: Record<string, unknown>) {
  const current = rule(spec);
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
  const block = container.querySelector<HTMLElement>("#automation-rule-r-1 .automation-safety-summary:has(details)")!;
  const details = block.querySelector("details")!;
  details.open = true;
  const [head, tail] = t("automation.editReview.notice", { target: "\u0000" }).split("\u0000");
  const notice = block.querySelector('p[role="alert"]')!.textContent!;
  expect(notice.startsWith(head) && notice.endsWith(tail), notice).toBe(true);
  return {
    target: notice.slice(head.length, notice.length - tail.length),
    sentence: () => [...details.querySelectorAll(":scope > p")].at(-1)!.textContent!,
    apply: [...details.querySelectorAll("button")].map(button => button.textContent),
  };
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

describe("저장 뒤 다시 작성의 안내 문구", () => {
  const policy = { base_url: "http://localhost:1234/v1", model: "model", threshold: "risky" };

  it.each([
    ["보호 모드 · 입력 후 Enter", { protected: true }],
    ["보호 모드 · 입력만", { protected: true, submit: false }],
  ])("%s 규칙은 승인 전에는 입력하지 않는다고 알린다", async (_name, spec) => {
    const shown = await review(spec);
    expect(shown.target).not.toBe("");
    expect(shown.sentence()).toBe(t("automation.editReview.approval", { target: shown.target }));
    expect(shown.sentence()).toBe(`저장된 목표와 현재 화면으로 다시 작성합니다. 승인 전에는 ${shown.target}에 입력하지 않습니다.`);
    expect(shown.sentence()).not.toContain("Enter");
    expect(shown.apply).toEqual([t("automation.editReview.apply")]);
  });

  it.each([
    ["일반 모드 · 입력 후 Enter", { protected: false }, "automation.editReview.submit", "입력하고 Enter를 누릅니다."],
    ["일반 모드 · 입력만", { protected: false, submit: false }, "automation.editReview.type", "입력합니다."],
    // FULL ACCESS 규칙은 승인 대기를 만들지 않는다 — 보호 필드가 남아 있어도 바로 입력한다.
    ["FULL ACCESS", { protected: true, full_access: true }, "automation.editReview.submit", "입력하고 Enter를 누릅니다."],
  ])("%s 규칙은 바로 입력한다고 알린다", async (_name, spec, key, ending) => {
    const shown = await review(spec);
    expect(shown.sentence()).toBe(t(key, { target: shown.target }));
    expect(shown.sentence().endsWith(`${shown.target}에 ${ending}`), shown.sentence()).toBe(true);
    expect(shown.sentence()).not.toContain("승인");
  });

  it("자동 실행 정책이 있는 보호 규칙은 지금 보내기 도움말과 같은 정책 안내를 보인다", async () => {
    const shown = await review({ protected: true, writer: { goal, policy: { ...policy, safety: { ...defaultSafety, low: "auto" } } } });
    expect(shown.sentence()).toBe(t("automation.safe.runHint"));
    expect(shown.sentence()).toBe("대상마다 게시된 실행 정책을 적용합니다. 자동 실행 기준에 맞으면 추가 승인 없이 입력합니다.");
  });

  it("화면 언어를 바꾸면 승인 안내도 바뀐다", async () => {
    const shown = await review({ protected: true });
    act(() => { useI18nStore.setState({ language: "en" }); });
    await settle();
    expect(shown.sentence()).toMatch(
      /^AI will use the saved goal and current screen to write a new instruction\. Nothing is typed in .+ before you approve it\.$/);
  });
});
