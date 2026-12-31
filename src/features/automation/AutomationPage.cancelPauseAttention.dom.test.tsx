/**
 * AI 작성이 취소된 채 멈춘 터미널의 '확인 필요' 집계 — happy-dom(*.dom.test.tsx).
 *
 * 데몬은 `ai-owner-changed`·`ai-shell-changed`로 대상을 멈춘 뒤 스스로 다시 시도하지 않고 결정 토큰도 주지 않는다
 * — 사람이 확인하고 카드의 '재개'를 눌러야 다시 돈다. 세지 않으면 카드는 '실행 중'으로만 보이고, 접힌 대상 행은
 * "확인한 뒤 재개하세요"라는 사유를 가린다(접힌 행은 이름·단계·횟수만 보인다). 터미널 전환·직접 입력·터미널에서의
 * 취소로 멈춘 대상은 결정 토큰이 있어 그 행의 재개·취소로 답한다 — 상단 단추도 같은 판정을 쓴다(automationSpec).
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
import { holdViewBelow } from "./holdViewBelow";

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

/** 두 터미널을 보는 실행 중인 AI 규칙 — 첫 터미널(sess-a)만 `first`의 상태다. */
function rule(first: Record<string, unknown>, second: Record<string, unknown> = { phase: "watching" }): AutomationRule {
  return {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1, execution_revision: "1", rule_revision: "rev1",
    spec: {
      name: "writer", target: { kind: "sessions", session_ids: ["sess-a", "sess-b"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, stop_phrase: null, max_fires: null,
      writer: { goal: "로그인 폼이 동작한다" },
    },
    targets: [{ session_id: "sess-a", fires: 0, ...first }, { session_id: "sess-b", fires: 0, ...second }],
  } as unknown as AutomationRule;
}

async function show(first: Record<string, unknown>) {
  let current = rule(first);
  const automationUpdate = vi.fn(async (params: { action?: string }) => {
    // 데몬의 재개는 멈춘 대상을 다시 감시로 돌린다(사유를 지운다).
    if (params.action === "resume" || params.action === "resume_interrupted") current = rule({ phase: "watching" });
    return current;
  });
  const client = {
    automationList: async () => ({ rules: [current], history: [] }),
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null, supports_continuous: true }),
    automationUpdate,
  } as unknown as AutomationPageClient;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  await settle();
  const card = container.querySelector<HTMLElement>("#automation-rule-r-1")!;
  const row = (session: string) => card.querySelector<HTMLElement>(`#automation-target-r-1-${session}`)!;
  // 카드가 목록에서 빠졌다 돌아오면 새 요소다 — 펼침 상태는 그때그때 찾아 읽는다.
  const find = () => container!.querySelector<HTMLElement>("#automation-rule-r-1");
  const toggle = () => find()!.querySelector<HTMLButtonElement>(".automation-rule-toggle")!;
  return {
    card, row, automationUpdate, find, toggle,
    expanded: () => toggle().getAttribute("aria-expanded"),
    /** 데몬이 알린 새 상태 — 이후의 목록 재조회도 같은 상태를 돌려준다. */
    publish: async (first: Record<string, unknown>, second?: Record<string, unknown>) => {
      current = rule(first, second);
      await act(async () => { useAutomationStore.setState({ rules: [current] }); });
    },
    filter: (name: string) => act(async () => {
      container!.querySelector<HTMLButtonElement>(`[data-rule-filter="${name}"]`)!.click();
    }),
    summary: () => card.querySelector(".automation-rule-summary")!.textContent!,
    filterCount: () => container!.querySelector('[data-rule-filter="attention"] [data-count]')!.getAttribute("data-count"),
    resume: () => [...card.querySelectorAll<HTMLButtonElement>(".automation-rule-actions button")]
      .find(button => button.textContent === t("automation.list.resume")),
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
  // 화면은 떠날 때 목록의 스크롤 위치를 스토어에 남겼다가 돌아오면 되돌린다 — 다음 시험으로 넘어가지 않게 지운다.
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null, draft: null, listScrollTop: 0 });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  vi.unstubAllGlobals();
});

describe("작성이 취소된 채 멈춘 터미널의 확인 필요 집계", () => {
  it.each(["ai-owner-changed", "ai-shell-changed"] as const)(
    "%s로 멈춘 터미널을 확인 필요로 세고 사유를 펼쳐 보이며, 재개하면 지운다", async reason => {
      const page = await show({ phase: "paused", reason_code: reason });
      const needs = t("automation.list.needsAttention", { n: 1 });

      // 카드와 필터가 이 터미널을 센다 — 규칙은 여전히 '실행 중'이다.
      expect(page.summary()).toContain(needs);
      expect(page.card.getAttribute("data-attention")).toBe("true");
      expect(page.filterCount()).toBe("1");
      expect(page.card.querySelector(".automation-status")!.textContent).toBe(t("automation.status.active"));

      // 멈춘 행만 펼쳐져 어느 터미널이 왜 멈췄고 무엇을 해야 하는지 보인다.
      const paused = page.row("sess-a");
      expect(paused.classList.contains("collapsed")).toBe(false);
      expect(paused.querySelector(".automation-collapse-toggle")).toBeNull();
      const notice = paused.querySelector('[role="alert"]')!.textContent!;
      expect(notice).toContain(paused.querySelector(".automation-target-name")!.textContent!);
      expect(notice).toContain(t(`automation.reason.${reason}`));
      expect(notice).toContain("재개하세요");
      expect(page.row("sess-b").classList.contains("collapsed")).toBe(true);
      expect(page.row("sess-b").querySelector('[role="alert"]')).toBeNull();
      // 결정 토큰이 없어 행에는 재개·취소 단추가 없다 — 복구는 카드의 '재개'다.
      expect(paused.textContent).not.toContain(t("automation.interruption.resume"));

      await act(async () => { page.resume()!.click(); });
      await settle();
      expect(page.automationUpdate).toHaveBeenCalledTimes(1);
      expect(page.automationUpdate).toHaveBeenCalledWith(expect.objectContaining({ rule_id: "r-1", action: "resume" }));
      expect(page.summary()).not.toContain(needs);
      expect(page.card.hasAttribute("data-attention")).toBe(false);
      expect(page.filterCount()).toBe("0");
      expect(page.row("sess-a").classList.contains("collapsed")).toBe(true);
      expect(page.row("sess-a").querySelector('[role="alert"]')).toBeNull();
    });

  it.each(["ai-focus-changed", "ai-input-changed", "ai-input-cancelled"] as const)(
    "%s로 멈춘 터미널을 확인 필요로 세고, 그 행의 재개가 결정 토큰으로 답하면 지운다", async reason => {
      const page = await show({ phase: "paused", reason_code: reason, review_id: "turn-1" });
      const needs = t("automation.list.needsAttention", { n: 1 });
      expect(page.summary()).toContain(needs);
      expect(page.card.getAttribute("data-attention")).toBe("true");
      expect(page.filterCount()).toBe("1");

      const paused = page.row("sess-a");
      expect(paused.classList.contains("collapsed")).toBe(false);
      expect(paused.querySelector('[role="alert"]')!.textContent).toContain(t(`automation.reason.${reason}`));
      // 결정은 행에서 한다 — 카드의 '재개'는 이 대상만으로는 나오지 않는다.
      expect(page.resume()).toBeUndefined();
      const decisions = [...paused.querySelectorAll<HTMLButtonElement>("button")].map(button => button.textContent);
      expect(decisions).toEqual(expect.arrayContaining([t("automation.interruption.resume"), t("automation.interruption.cancel")]));

      const resume = [...paused.querySelectorAll<HTMLButtonElement>("button")]
        .find(button => button.textContent === t("automation.interruption.resume"))!;
      await act(async () => { resume.click(); });
      await settle();
      expect(page.automationUpdate).toHaveBeenCalledTimes(1);
      expect(page.automationUpdate).toHaveBeenCalledWith({
        rule_id: "r-1", session_id: "sess-a", expected_rule_revision: "rev1", review_id: "turn-1", action: "resume_interrupted",
      });
      expect(page.summary()).not.toContain(needs);
      expect(page.card.hasAttribute("data-attention")).toBe(false);
      expect(page.filterCount()).toBe("0");
      expect(page.row("sess-a").querySelector('[role="alert"]')).toBeNull();
    });

  // 접힌 카드는 머리줄만 보인다(대상 행과 카드의 '재개'가 가려진다) — 확인을 기다리는 대상이 있으면 처음부터 펼친다.
  it.each([
    ["ai-owner-changed", {}], ["ai-shell-changed", {}],
    ["ai-focus-changed", { review_id: "turn-1" }], ["ai-input-changed", { review_id: "turn-1" }],
    ["ai-input-cancelled", { review_id: "turn-1" }],
  ] as const)("%s로 멈춘 대상이 있는 카드는 누르지 않아도 펼쳐져 사유와 복구 동작이 보인다", async (reason, token) => {
    const page = await show({ phase: "paused", reason_code: reason, ...token });
    expect(page.toggle().getAttribute("aria-expanded")).toBe("true");
    expect(page.card.classList.contains("collapsed")).toBe(false);
    const paused = page.row("sess-a");
    expect(paused.classList.contains("collapsed")).toBe(false);
    expect(paused.querySelector('[role="alert"]')!.textContent).toContain(t(`automation.reason.${reason}`));
    // 복구 동작: 결정 토큰이 있으면 행의 재개·취소, 없으면 카드의 '재개'.
    const rowButtons = [...paused.querySelectorAll("button")].map(button => button.textContent);
    if ("review_id" in token) {
      expect(rowButtons).toEqual(expect.arrayContaining([t("automation.interruption.resume"), t("automation.interruption.cancel")]));
    } else {
      expect(page.resume()).toBeDefined();
    }

    // 사람이 접으면 확인을 기다리는 동안에도 접힌 채로 둔다.
    await act(async () => { page.toggle().click(); });
    expect(page.toggle().getAttribute("aria-expanded")).toBe("false");
    await act(async () => { page.toggle().click(); });
    // 다른 창에서 재개되어 상태가 풀려도 읽던 카드가 저절로 접히지 않는다.
    await act(async () => { useAutomationStore.setState({ rules: [rule({ phase: "watching" })] }); });
    expect(page.toggle().getAttribute("aria-expanded")).toBe("true");
  });

  it.each([
    ["사람이 직접 취소해 멈춰 둔 터미널", { phase: "paused", reason_code: "ai-turn-cancelled" }],
    ["감시 중인 터미널", { phase: "watching" }],
  ] as const)("%s뿐인 카드는 접힌 채로 연다", async (_name, first) => {
    const page = await show(first);
    expect(page.toggle().getAttribute("aria-expanded")).toBe("false");
    expect(page.card.classList.contains("collapsed")).toBe(true);
  });

  it("사람이 직접 취소해 멈춰 둔 터미널(ai-turn-cancelled)은 세지 않는다 — 사유는 접힌 행에도 보인다", async () => {
    const page = await show({ phase: "paused", reason_code: "ai-turn-cancelled" });
    expect(page.summary()).not.toContain(t("automation.list.needsAttention", { n: 1 }));
    expect(page.filterCount()).toBe("0");
    expect(page.row("sess-a").querySelector(".automation-phase")!.textContent)
      .toContain(t("automation.reason.ai-turn-cancelled"));
  });
});

/**
 * 화면에 이미 떠 있는 카드 — 펼침은 "사람이 누른 값 ?? 카드가 마운트될 때 한 번 정한 값"이라, 보고 있는 동안 터미널이
 * 멈추면 머리줄의 '확인 필요 n'만 바뀌고 사유와 복구 단추는 접힌 채였다. 새 확인 대기(터미널·결정 토큰 기준)가 생길 때
 * 한 번만 펼치고, 그 뒤 사람이 접은 것은 같은 상태가 몇 번 다시 그려져도 지킨다.
 */
describe("이미 보이는 카드에 확인 대기가 새로 생길 때", () => {
  const WAITING = [
    ["ai-owner-changed", {}], ["ai-shell-changed", {}],
    ["ai-focus-changed", { review_id: "turn-1" }], ["ai-input-changed", { review_id: "turn-1" }],
    ["ai-input-cancelled", { review_id: "turn-1" }],
  ] as const;
  const fold = (page: Awaited<ReturnType<typeof show>>) => act(async () => { page.toggle().click(); });

  it.each(WAITING)("접힌 채 보던 카드의 터미널이 %s로 멈추면 누르지 않아도 사유와 복구 동작이 보인다", async (reason, token) => {
    const page = await show({ phase: "watching" });
    expect(page.expanded()).toBe("false");

    await page.publish({ phase: "paused", reason_code: reason, ...token });
    expect(page.summary()).toContain(t("automation.list.needsAttention", { n: 1 }));
    expect(page.expanded()).toBe("true");
    expect(page.card.classList.contains("collapsed")).toBe(false);
    const paused = page.row("sess-a");
    expect(paused.classList.contains("collapsed")).toBe(false);
    expect(paused.querySelector('[role="alert"]')!.textContent).toContain(t(`automation.reason.${reason}`));
    const rowButtons = [...paused.querySelectorAll("button")].map(button => button.textContent);
    if ("review_id" in token) {
      expect(rowButtons).toEqual(expect.arrayContaining([t("automation.interruption.resume"), t("automation.interruption.cancel")]));
    } else {
      expect(page.resume()).toBeDefined();
    }
  });

  it.each(WAITING)("사람이 전에 접어 둔 카드도 %s가 새로 생기면 한 번 펼친다", async (reason, token) => {
    const page = await show({ phase: "watching" });
    await fold(page);
    expect(page.expanded()).toBe("true");
    await fold(page);
    expect(page.expanded()).toBe("false");

    await page.publish({ phase: "paused", reason_code: reason, ...token });
    expect(page.expanded()).toBe("true");
  });

  it.each(WAITING)("펼친 뒤 사람이 접으면 같은 %s 상태가 다시 그려져도 펼치지 않고, 새 확인 대기에만 다시 한 번 펼친다", async (reason, token) => {
    const state = { phase: "paused", reason_code: reason, ...token };
    const page = await show({ phase: "watching" });
    await page.publish(state);
    expect(page.expanded()).toBe("true");
    await fold(page);
    expect(page.expanded()).toBe("false");

    // 같은 상태의 반복 갱신 — 새 객체, 다른 터미널의 변화, 횟수 변화.
    await page.publish({ ...state });
    expect(page.expanded()).toBe("false");
    await page.publish({ ...state }, { phase: "held", reason_code: "user-typing" });
    expect(page.expanded()).toBe("false");
    await page.publish({ ...state }, { phase: "watching", fires: 3 });
    expect(page.expanded()).toBe("false");
    // 카드가 목록에서 빠졌다 돌아와도(카드만 다시 마운트) 사람이 접은 대로다.
    await page.filter("success");
    expect(page.find()).toBeNull();
    await page.filter("all");
    expect(page.expanded()).toBe("false");

    // 풀릴 때는 건드리지 않는다.
    await page.publish({ phase: "watching" });
    expect(page.expanded()).toBe("false");
    // 다시 멈추면(새 결정 토큰·다시 생긴 사유) 새 확인 대기다 — 한 번 펼치고, 접으면 또 그대로 둔다.
    const again = { ...state, ...("review_id" in token ? { review_id: "turn-2" } : {}) };
    await page.publish(again);
    expect(page.expanded()).toBe("true");
    await fold(page);
    await page.publish({ ...again });
    expect(page.expanded()).toBe("false");
  });

  it("다른 터미널이 새로 멈추면 접어 둔 카드를 다시 한 번 펼친다", async () => {
    const first = { phase: "paused", reason_code: "ai-owner-changed" };
    const second = { phase: "paused", reason_code: "ai-focus-changed", review_id: "turn-9" };
    const page = await show(first);
    await fold(page);
    expect(page.expanded()).toBe("false");

    await page.publish(first, second);
    expect(page.expanded()).toBe("true");
    expect(page.row("sess-b").querySelector('[role="alert"]')!.textContent).toContain(t("automation.reason.ai-focus-changed"));
    await fold(page);
    await page.publish({ ...first }, { ...second });
    expect(page.expanded()).toBe("false");
  });

  it.each([
    ["사람이 직접 취소해 멈춰 둔 상태", { phase: "paused", reason_code: "ai-turn-cancelled" }],
    ["직접 입력이 끝나면 풀리는 보류", { phase: "held", reason_code: "user-typing" }],
    ["다시 묻기를 기다리는 대기", { phase: "watching", reason_code: "retry-wait" }],
  ] as const)("%s로 바뀔 때는 펼치지 않는다", async (_name, next) => {
    const page = await show({ phase: "watching" });
    await page.publish(next);
    expect(page.expanded()).toBe("false");
  });

  it("작성 취소가 아직 끝나지 않은 동안에는 기다렸다가, 결정을 받을 수 있게 되면 펼친다", async () => {
    const page = await show({ phase: "watching" });
    await page.publish({ phase: "paused", reason_code: "ai-focus-changed", review_id: "turn-1", in_flight: true });
    expect(page.expanded()).toBe("false");
    await page.publish({ phase: "paused", reason_code: "ai-focus-changed", review_id: "turn-1" });
    expect(page.expanded()).toBe("true");
  });
});

/**
 * 저절로 펼쳐지는 카드가 보이는 영역보다 위에 있으면 늘어난 만큼 그 아래가 모두 밀린다. Chromium은 스크롤 앵커링으로
 * 스스로 맞추지만 앱의 WKWebView(macOS 26.6)는 overflow-anchor를 지원하지 않는다. happy-dom에는 레이아웃이 없어
 * 카드와 스크롤 영역의 위치를 꾸며 넣는다 — 실제 배치는 tests/terminal-ui/automation-waiting-open-scroll.spec.ts가 본다.
 */
describe("저절로 펼쳐질 때 보고 있던 규칙의 위치", () => {
  const WAITING = { phase: "paused", reason_code: "ai-owner-changed" };
  /**
   * 스크롤 영역의 위 끝은 0, 접힌 카드(54px)의 아래 끝은 `bottom`이다. 펼치면 133px 늘어난다 — 브라우저가 스스로
   * 맞추는 엔진(`anchored`)에서는 그만큼 스크롤되어 카드의 아래 끝이 제자리다.
   */
  function place(page: Awaited<ReturnType<typeof show>>, scroller: "side" | "body", bottom: number, anchored = false) {
    const side = container!.querySelector<HTMLElement>(".automation-side")!;
    const body = container!.querySelector<HTMLElement>(".automation-body")!;
    // 넓은 창은 목록 기둥이, 한 열로 쌓이면 바깥 본문이 스크롤한다.
    side.style.overflowY = scroller === "side" ? "auto" : "visible";
    for (const view of [side, body]) view.getBoundingClientRect = () => new DOMRect(0, 0, 400, 450);
    const card = page.card;
    card.getBoundingClientRect = () => {
      const grown = card.classList.contains("collapsed") ? 0 : 133;
      return new DOMRect(0, bottom - 54 - (anchored ? grown : 0), 400, 54 + grown);
    };
    return { view: scroller === "side" ? side : body, other: scroller === "side" ? body : side };
  }

  it.each(["side", "body"] as const)("보이는 곳보다 위의 카드가 펼쳐지면 늘어난 만큼 스크롤을 옮긴다 (%s가 스크롤)", async scroller => {
    const page = await show({ phase: "watching" });
    const { view, other } = place(page, scroller, -20);
    await page.publish(WAITING);
    expect(page.expanded()).toBe("true");
    expect(view.scrollTop).toBe(133);
    expect(other.scrollTop).toBe(0);

    // 사람이 접고 같은 상태가 다시 그려져도, 사람이 직접 다시 펼쳐도 스크롤은 건드리지 않는다.
    await act(async () => { page.toggle().click(); });
    await page.publish({ ...WAITING });
    await page.publish({ ...WAITING }, { phase: "watching", fires: 2 });
    expect(page.expanded()).toBe("false");
    expect(view.scrollTop).toBe(133);
    await act(async () => { page.toggle().click(); });
    expect(page.expanded()).toBe("true");
    expect(view.scrollTop).toBe(133);
  });

  it("브라우저가 이미 맞춘 엔진에서는 한 번 더 옮기지 않는다", async () => {
    const page = await show({ phase: "watching" });
    const { view } = place(page, "side", -20, true);
    await page.publish(WAITING);
    expect(page.expanded()).toBe("true");
    expect(view.scrollTop).toBe(0);
  });

  it("위의 카드 여럿이 함께 펼쳐지면 화면에 가장 가까운 카드를 기준으로 한 번만 옮기고, 펼쳐진 카드는 기준으로 삼지 않는다", () => {
    const side = document.body.appendChild(document.createElement("div"));
    side.className = "automation-side";
    side.style.overflowY = "auto";
    side.getBoundingClientRect = () => new DOMRect(0, 0, 400, 450);
    const bottoms = [-200, -40, -10];
    const cards = bottoms.map((_, i) => {
      const card = side.appendChild(document.createElement("li"));
      card.className = i === 2 ? "automation-rule" : "automation-rule collapsed";
      card.getBoundingClientRect = () => new DOMRect(0, bottoms[i] - 54, 400, 54);
      return card;
    });
    try {
      const restore = holdViewBelow([cards[0], null, cards[1], cards[2]])!;
      // 두 카드가 133px씩 늘었다 — 아래쪽 카드의 아래 끝은 둘의 합만큼 내려간다.
      bottoms[0] += 133;
      bottoms[1] += 266;
      restore();
      expect(side.scrollTop).toBe(266);
      expect(holdViewBelow([cards[2], null])).toBeNull();
    } finally {
      side.remove();
    }
  });

  it.each([["일부가 보이는", 30], ["화면 안의", 200], ["화면 아래의", 900]] as const)("%s 카드는 그 자리에서 펼친다", async (_name, bottom) => {
    const page = await show({ phase: "watching" });
    const { view, other } = place(page, "side", bottom);
    await page.publish(WAITING);
    expect(page.expanded()).toBe("true");
    expect(view.scrollTop).toBe(0);
    expect(other.scrollTop).toBe(0);
  });
});
