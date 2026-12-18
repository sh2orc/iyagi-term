/**
 * "이 터미널만 다시 시도"와 목록 갱신의 경합 — happy-dom(*.dom.test.tsx).
 *
 * 데몬은 재시도를 접수하면 다음 틱에 바로 가져간다. 응답이 늦으면 재시도가 시작됐거나 이미 끝난 목록이 접수
 * 응답보다 먼저 화면에 반영된다. 접수된 재시도를 거절로 알리지 않고, 토스트("다시 시도합니다")는 행이 실제로
 * 보이는 상태와 맞을 때만 띄운다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { useScheduleStore } from "../schedule/scheduleStore";
import { makeLeaf } from "../terminal/splitTree";
import { useAutomationStore } from "./automationStore";
import { AutomationPage, type AutomationPageClient } from "./AutomationPage";

let root: Root | null = null;
let container: HTMLElement | null = null;

type Target = AutomationRule["targets"][number];

function pane(leafId: string): PaneMeta {
  return {
    leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, workloadId: `wl-${leafId}`,
    title: "zsh", terminalTitle: null, cwd: null, phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
  } as PaneMeta;
}

/** `revision`은 실행 버전 — 재시도 접수 전 상태와 접수 응답은 BEFORE, 그 뒤 사건이 난 목록은 AFTER다. */
const BEFORE = "18446744073709551617";
const AFTER = "18446744073709551618";

/** 다시 시도할 수 있는 실패한 대상(터미널 a)과 다른 터미널(b)을 가진 AI 작성 규칙. */
function rule(targets: Target[], revision: string = BEFORE): AutomationRule {
  return {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1, execution_revision: revision,
    spec: {
      name: "nudge", target: { kind: "sessions", session_ids: ["sess-a", "sess-b"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true, writer: { goal: "검토" },
    },
    targets,
  } as unknown as AutomationRule;
}

const failed: Target = {
  session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error", detail: "AI timeout", next_fire_at_ms: 1_900_000_000_000,
};
const idle: Target = { session_id: "sess-b", phase: "watching", fires: 0 };
/** 데몬의 다음 틱이 접수된 재시도를 가져간 뒤의 대상. */
const writing: Target = { session_id: "sess-a", phase: "watching", fires: 0, in_flight: true, reason_code: "ai-writing" };

async function settle(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) await act(async () => { await Promise.resolve(); });
}

/** 데몬의 목록은 `listed()`가 주는 규칙이고, 재시도 요청은 시험이 응답할 때까지 대기한다. */
async function render(listed: () => AutomationRule, respond: () => AutomationRule) {
  let finish!: (value: AutomationRule) => void;
  const automationUpdate = vi.fn((_params: AutomationUpdateParams) => new Promise<AutomationRule>(resolve => { finish = resolve; }));
  const client = {
    automationList: vi.fn(async () => ({ rules: [structuredClone(listed())], history: [] })),
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null }),
    automationUpdate,
  } as unknown as AutomationPageClient;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  await settle();
  const retry = [...container.querySelectorAll("button")]
    .find(item => item.textContent?.trim() === t("automation.target.retry"));
  expect(retry, "이 터미널만 다시 시도 단추").toBeTruthy();
  return {
    el: container, client, automationUpdate, retry: retry!,
    // 데몬의 접수 응답 — 다음 틱에 실행되므로 직전 오류가 아직 남아 있다.
    answer: () => finish(respond()),
  };
}

const alertText = (el: HTMLElement) => el.querySelector(".automation-rule [role=alert]")?.textContent ?? null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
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

const rowText = (el: HTMLElement) => el.querySelector(".automation-target")?.textContent ?? "";
const toast = () => useWorkbenchStore.getState().toast;

/** "이 터미널만 다시 시도"를 누른 뒤 접수 응답을 보류한다. `serve`는 데몬이 다음에 줄 목록, `lands`는 그것을 응답 전에 바로 반영한다. */
async function pressRetry() {
  let listed = rule([failed, idle]);
  const page = await render(() => listed, () => rule([failed, idle]));
  const { el, client, automationUpdate, retry } = page;
  await act(async () => { retry.click(); });
  await settle();
  expect(automationUpdate).toHaveBeenCalledTimes(1);
  expect(automationUpdate.mock.calls[0][0]).toMatchObject({ rule_id: "r-1", action: "retry_target", session_id: "sess-a" });
  const serve = (next: AutomationRule) => { listed = next; };
  const lands = async (next: AutomationRule) => {
    serve(next);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    await settle();
  };
  const reply = async () => {
    await act(async () => { page.answer(); });
    await settle();
  };
  return { el, client, automationUpdate, serve, lands, reply };
}

describe("이 터미널만 다시 시도와 목록 갱신의 경합", () => {
  it("재시도 응답을 잃으면 목록을 확인할 때까지 이전 실패의 재시도 안내를 보이지 않는다", async () => {
    const listed = rule([failed, idle]);
    const { el, client, automationUpdate, retry } = await render(() => listed, () => listed);
    const recovery = el.querySelector(".automation-recovery")!;
    expect(recovery.textContent).toContain("재시도 옵션");
    let finish!: () => void;
    vi.mocked(client.automationList!).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ rules: [structuredClone(listed)], history: [] });
    }));
    automationUpdate.mockRejectedValueOnce(new Error("reply lost"));
    await act(async () => { retry.click(); });
    await settle();
    expect(el.querySelector(".automation-phase")?.textContent).toBe(t("automation.target.retryUnconfirmed"));
    expect(recovery.textContent).toContain(t("automation.target.retryUnconfirmed"));
    expect(recovery.textContent).not.toMatch(/재시도 옵션|다음 시도 예상|자동 재시도 대기/);
    expect(recovery.textContent).toContain("확인 방법 보기");
    await act(async () => { finish(); });
    await settle();
    expect(recovery.textContent).not.toContain(t("automation.target.retryUnconfirmed"));
    expect(recovery.textContent).toContain("재시도 옵션");
    expect(automationUpdate).toHaveBeenCalledTimes(1);
  });

  it("접수 응답보다 먼저 '이미 작성 중' 목록이 와도 거절로 알리지 않는다 — 재시도 접수로 알리고 작성 중 상태를 지킨다", async () => {
    // 데몬의 다음 틱이 접수된 재시도를 가져갔다 — 느린 응답 사이에 그 목록이 먼저 반영된다.
    const { el, lands, reply } = await pressRetry();
    await lands(rule([writing, idle], AFTER));
    await reply();

    expect(alertText(el)).toBeNull();
    expect(toast()).toBe(t("automation.target.retryRequested"));
    expect(el.querySelector(".automation-target .automation-phase")?.textContent).toContain(t("automation.reason.ai-writing"));
  });

  it("응답 전에 '다시 실패'한 목록이 오면 '다시 시도합니다'라고 알리지 않는다 — 토스트가 행(실패)과 어긋나지 않는다", async () => {
    const { el, client, automationUpdate, lands, reply } = await pressRetry();
    const again: Target = { ...failed, detail: "HTTP 503", next_fire_at_ms: 1_900_000_060_000 };
    await lands(rule([again, idle], AFTER));
    const reads = vi.mocked(client.automationList).mock.calls.length;
    await reply();

    expect(toast()).toBeNull();
    expect(alertText(el)).toBeNull();
    expect(rowText(el)).toContain("HTTP 503");
    expect(rowText(el)).not.toContain(t("automation.target.retryQueued"));
    // 거짓 접수 알림 대신 현재 상태를 다시 읽는다.
    expect(vi.mocked(client.automationList).mock.calls.length).toBeGreaterThan(reads);
    expect(automationUpdate).toHaveBeenCalledTimes(1);
  });

  it("응답 전에 재시도가 끝나 '보냄'이 된 목록이 오면 '다시 시도합니다'라고 알리지 않는다", async () => {
    const { el, lands, reply } = await pressRetry();
    await lands(rule([{ session_id: "sess-a", phase: "watching", fires: 1 }, idle], AFTER));
    await reply();

    expect(toast()).toBeNull();
    expect(alertText(el)).toBeNull();
    expect(el.querySelector(".automation-target .automation-target-fires")?.textContent).toBe(t("automation.list.fires", { n: 1 }));
  });

  it("응답 전에 아직 실행 전의 실패가 다른 값으로 바뀌어 오면 알리지 않고 다시 읽어 실행 중으로 바뀐다", async () => {
    const { el, serve, lands, reply } = await pressRetry();
    await lands(rule([{ ...failed, next_fire_at_ms: 1_900_000_030_000 }, idle]));
    // 접수 응답 뒤의 다시 읽기가 나가기 전에 데몬의 틱이 재시도를 가져갔다.
    serve(rule([writing, idle], AFTER));
    await reply();

    expect(toast()).toBeNull();
    expect(alertText(el)).toBeNull();
    expect(el.querySelector(".automation-target .automation-phase")?.textContent).toContain(t("automation.reason.ai-writing"));
  });

  it.each([
    ["AI timeout", "AI 요청을 처리하지 못했습니다."],
    ["AI request timed out", "AI 응답 시간이 초과됐습니다"],
    ["provider temporarily unavailable", "AI 공급자가 일시적으로 응답하지 않습니다"],
  ])("복구 안내에서 원인을 구분하고 목록이 그대로면 재시도 접수를 알린다 (%s)", async (detail, reason) => {
    const listed = rule([{ ...failed, detail }, idle]);
    const { el, automationUpdate, retry, answer } = await render(() => listed, () => structuredClone(listed));
    const options = el.querySelector(".automation-recovery-row button")!;
    const description = document.getElementById(options.getAttribute("aria-describedby")!)!;
    expect(description.textContent).toContain("자동 재시도 대기");
    expect(description.textContent).toContain("다음 시도 예상");
    expect(description.textContent).toContain(reason);
    expect(description.textContent).not.toContain(detail);
    await act(async () => { retry.click(); });
    await settle();
    expect(automationUpdate).toHaveBeenCalledTimes(1);
    expect(automationUpdate.mock.calls[0][0]).toMatchObject({ action: "retry_target", session_id: "sess-a" });
    await act(async () => { answer(); });
    await settle();
    expect(useAutomationStore.getState().rules[0].spec.writer?.goal).toBe("검토");
    expect(alertText(el)).toBeNull();
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.target.retryRequested"));
    expect(el.querySelector(".automation-target")?.textContent).toContain(t("automation.target.retryQueued"));
  });
});
