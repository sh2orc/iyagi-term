/**
 * 상단 자동 입력 단추와 작성이 취소된 채 멈춘 터미널 — happy-dom(*.dom.test.tsx).
 *
 * 입력 권한·셸이 바뀌어 멈춘 터미널(`ai-owner-changed`·`ai-shell-changed`)과 재개·취소 결정을 기다리는 터미널
 * (`ai-focus-changed`·`ai-input-changed`·`ai-input-cancelled`, 결정 토큰이 있다)은 사람이 확인할 때까지 다시 돌지
 * 않는다. 자동 입력 화면의 카드·필터가 '확인 필요'로 세는 만큼 상단 단추도 같이 알린다 — 사람이 직접 취소해 멈춰 둔
 * 터미널(`ai-turn-cancelled`)과 스스로 풀리는 대기는 어느 쪽도 세지 않는다.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { AutomationButton } from "./AutomationButton";
import { useAutomationStore } from "./automationStore";

let root: Root | null = null;
let host: HTMLElement | null = null;

/** 두 터미널을 보는 실행 중인 AI 규칙 — 첫 터미널만 `first`의 상태다. */
function rule(first: Record<string, unknown>): AutomationRule {
  return {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1, ended_reason: null,
    spec: {
      name: "writer", target: { kind: "sessions", session_ids: ["s-1", "s-2"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", writer: { goal: "검토" },
      submit: true, stop_phrase: null, max_fires: null, pause_on_user_input: true,
    },
    targets: [{ session_id: "s-1", fires: 0, ...first }, { session_id: "s-2", phase: "watching", fires: 0 }],
  } as unknown as AutomationRule;
}

function render(first: Record<string, unknown>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useAutomationStore.setState({ rules: [rule(first)] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<AutomationButton />));
  const open = host.querySelector<HTMLButtonElement>(".automation-button")!;
  return {
    open,
    badge: () => host!.querySelector<HTMLElement>(".automation-global-badge")!,
    description: () => document.getElementById(open.getAttribute("aria-describedby")!)!.textContent!,
  };
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  useAutomationStore.setState({ rules: [], pauseFailures: new Map(), history: [], loaded: false, unsupported: false, error: null, providerPaused: false, providerRevision: null });
  useWorkbenchStore.setState({ page: "terminal" });
  vi.unstubAllGlobals();
});

it.each([
  ["ai-owner-changed", {}], ["ai-shell-changed", {}],
  // 데몬은 이 세 사유에 결정 토큰(review_id)을 함께 준다 — 대상 행의 재개·취소가 그 토큰으로 답한다.
  ["ai-focus-changed", { review_id: "turn-1" }], ["ai-input-changed", { review_id: "turn-1" }],
  ["ai-input-cancelled", { review_id: "turn-1" }],
] as const)(
  "%s로 멈춘 터미널을 상단 단추가 확인 필요로 알리고, 재개되면 평소 표시로 돌아간다", (reason, token) => {
    const { open, badge, description } = render({ phase: "paused", reason_code: reason, ...token });
    const attention = t("automation.attentionCount", { n: 1 });

    // 카드·필터와 같은 수(터미널 하나)를 보류 배지와 설명에 싣고 읽기 도구에도 알린다.
    expect(badge().textContent).toBe(t("automation.global.held", { n: 1 }));
    expect(badge().getAttribute("role")).toBe("status");
    expect(open.classList.contains("attention")).toBe(true);
    expect(open.getAttribute("aria-label")).toBe(t("automation.openAttention"));
    expect(description()).toBe(`${t("automation.runningCount", { n: 1 })} · ${attention}`);
    expect(open.title).toContain(attention);

    act(() => open.click());
    expect(useWorkbenchStore.getState().page).toBe("automation");

    // 카드의 '재개'로 다시 감시에 들어가면 확인할 것이 없다.
    act(() => useAutomationStore.setState({ rules: [rule({ phase: "watching" })] }));
    expect(badge().textContent).toBe(t("automation.global.running", { n: 1 }));
    expect(badge().getAttribute("role")).toBeNull();
    expect(open.classList.contains("attention")).toBe(false);
    expect(open.getAttribute("aria-label")).toBe(t("automation.open"));
    expect(description()).toBe(t("automation.runningCount", { n: 1 }));
  });

it.each([
  ["사람이 직접 취소해 멈춰 둔 터미널", { phase: "paused", reason_code: "ai-turn-cancelled" }],
  ["직접 입력이 끝나면 스스로 풀리는 보류", { phase: "held", reason_code: "user-typing" }],
  ["FULL ACCESS가 답을 버리고 다시 묻기를 기다리는 대기", { phase: "watching", reason_code: "retry-wait" }],
  ["작성이 아직 끝나지 않은(취소 중인) 대상", { phase: "paused", reason_code: "ai-focus-changed", review_id: "turn-1", in_flight: true }],
] as const)("%s은 상단 단추도 세지 않는다", (_name, first) => {
  const { open, badge, description } = render(first);
  expect(badge().textContent).toBe(t("automation.global.running", { n: 1 }));
  expect(badge().getAttribute("role")).toBeNull();
  expect(open.classList.contains("attention")).toBe(false);
  expect(open.getAttribute("aria-label")).toBe(t("automation.open"));
  expect(description()).toBe(t("automation.runningCount", { n: 1 }));
});
