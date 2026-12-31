/**
 * 긴 규칙 목록에서 현재 터미널의 규칙 카드가 붙을 때(처음·다시) — happy-dom(*.dom.test.tsx).
 *
 * 터미널에서 자동 입력 화면을 열면 그 터미널을 보는 규칙 카드를 한 번 찾아가 보인다(초점이 화면 제목이나 본문에 있을 때).
 * 규칙이 12개를 넘으면 목록이 화면 밖 카드를 떼었다가 스크롤해 돌아오면 다시 붙이는데, 그때마다 같은 찾아가기가 다시
 * 실행되어 위로 스크롤하던 화면이 그 카드로 끌려갔다(브라우저에서 420~460px). 현재 규칙이 처음 붙는 카드들 밖에 있으면
 * 들어올 때는 찾아가지 못하고, 스크롤하다 카드가 처음 붙는 순간에야 끌려갔다(700 → 1120). happy-dom에는 레이아웃이 없어
 * 목록의 스크롤 위치를 꾸며 넣는다 — 실제 스크롤은 tests/terminal-ui/automation-current-rule-remount.spec.ts가 본다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutomationRule } from "../../generated/AutomationRule";
import { useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { useScheduleStore } from "../schedule/scheduleStore";
import { makeLeaf } from "../terminal/splitTree";
import { useAutomationStore } from "./automationStore";
import { AutomationPage, type AutomationPageClient } from "./AutomationPage";

const COUNT = 24;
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

/** 규칙 24개 — `own`번째만 화면을 연 터미널(sess-a)을 본다. `paused`번째는 그 터미널에서 멈춰 사람이 볼 대상이 있다. */
function rules(own: number[], paused: number[] = []): AutomationRule[] {
  return Array.from({ length: COUNT }, (_, i) => {
    const session = own.includes(i) || paused.includes(i) ? "sess-a" : "sess-b";
    return {
      rule_id: `r-${i}`, status: "active", created_at_ms: COUNT - i, updated_at_ms: 1, execution_revision: "1", rule_revision: "rev1",
      spec: {
        name: `rule ${i}`, target: { kind: "sessions", session_ids: [session] }, agents: [],
        trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, stop_phrase: null, max_fires: null,
        writer: { goal: "로그인 폼이 동작한다" },
      },
      targets: [{ session_id: session, fires: 0, ...(paused.includes(i) ? { phase: "paused", reason_code: "ai-turn-cancelled" } : { phase: "watching" }) }],
    } as unknown as AutomationRule;
  });
}

/** `held`면 목록 응답을 `load()`까지 붙잡아 둔다 — 그동안 사람이 다른 곳에 들어간 경우를 만든다. */
async function show(initial: AutomationRule[], held = false) {
  let current = initial;
  let release = (): void => undefined;
  const gate = held ? new Promise<void>(resolve => { release = resolve; }) : null;
  const client = {
    automationList: async () => { await gate; return { rules: current, history: [] }; },
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null, supports_continuous: true }),
  } as unknown as AutomationPageClient;
  const located = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  await settle();
  const side = container.querySelector<HTMLElement>(".automation-side")!;
  const body = container.querySelector<HTMLElement>(".automation-body")!;
  // 보이는 영역은 300px, 카드는 측정값이 없어 어림 높이(56px + 간격)로 놓인다.
  for (const view of [side, body]) {
    Object.defineProperty(view, "clientHeight", { value: 300, configurable: true });
    view.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
  }
  return {
    card: (index: number) => container!.querySelector<HTMLElement>(`#automation-rule-r-${index}`),
    /** 찾아간 카드의 규칙 id — 순서대로. */
    located: () => located.mock.contexts.map(card => (card as Element).id).filter(id => id.startsWith("automation-rule-"))
      .map(id => id.slice("automation-rule-".length)),
    load: async () => { release(); await settle(); },
    scroll: (offset: number) => {
      container!.querySelector<HTMLElement>("#automation-rule-results")!.getBoundingClientRect = () => new DOMRect(0, -offset, 400, COUNT * 62);
      act(() => { for (const view of [side, body]) view.dispatchEvent(new Event("scroll")); });
    },
    publish: async (next: AutomationRule[]) => {
      current = next;
      await act(async () => { useAutomationStore.setState({ rules: current }); });
    },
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
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null, draft: null, listScrollTop: 0 });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("화면을 열 때는 현재 터미널의 규칙을 찾아가고, 스크롤해 떠났다 돌아와 카드가 다시 붙을 때는 찾아가지 않는다", async () => {
  const page = await show(rules([2]));
  expect(page.card(2)!.getAttribute("aria-current")).toBe("true");
  expect(page.located()).toEqual(["r-2"]);

  // 초점은 화면 제목에 있다(화면을 연 직후의 상태) — 휠로만 스크롤하면 그대로다.
  document.getElementById("automation-title")!.focus();
  expect(document.activeElement?.id).toBe("automation-title");
  for (let round = 0; round < 2; round += 1) {
    page.scroll(1200);
    expect(page.card(2)).toBeNull();
    expect(page.card(20)).not.toBeNull();
    page.scroll(0);
    expect(page.card(2)!.getAttribute("aria-current")).toBe("true");
    expect(page.located()).toEqual(["r-2"]);
  }
});

it("다른 규칙이 현재 규칙이 되면 그 규칙을, 원래 규칙으로 돌아오면 다시 그 규칙을 찾아간다(붙어 있는 카드의 기존 동작)", async () => {
  const page = await show(rules([2]));
  expect(page.located()).toEqual(["r-2"]);

  // 같은 터미널에서 멈춘 규칙이 생기면 사람이 볼 대상이 있는 그 규칙이 먼저다.
  await page.publish(rules([2], [5]));
  expect(page.card(5)!.getAttribute("aria-current")).toBe("true");
  expect(page.card(2)!.hasAttribute("aria-current")).toBe(false);
  expect(page.located()).toEqual(["r-2", "r-5"]);

  await page.publish(rules([2]));
  expect(page.card(2)!.getAttribute("aria-current")).toBe("true");
  expect(page.located()).toEqual(["r-2", "r-5", "r-2"]);

  // 그 뒤 스크롤해 떠났다 돌아와도 다시 찾아가지 않는다.
  page.scroll(1200);
  expect(page.card(2)).toBeNull();
  page.scroll(0);
  expect(page.card(2)).not.toBeNull();
  expect(page.located()).toEqual(["r-2", "r-5", "r-2"]);
});

it("현재 규칙이 처음 붙는 카드들 밖에 있어도 화면을 열 때 그 카드를 붙여 찾아가고, 그 뒤 스크롤에는 끼어들지 않는다", async () => {
  const page = await show(rules([20]));
  expect(page.located()).toEqual(["r-20"]);
  expect(page.card(20)!.getAttribute("aria-current")).toBe("true");

  // 들어올 때 한 번뿐이다 — 맨 위로 올라가면 그 카드는 떼어진 채고, 돌아와 다시 붙어도 찾아가지 않는다.
  document.getElementById("automation-title")!.focus();
  page.scroll(0);
  expect(page.card(20)).toBeNull();
  expect(page.card(0)).not.toBeNull();
  page.scroll(1000);
  expect(page.card(20)!.getAttribute("aria-current")).toBe("true");
  expect(page.located()).toEqual(["r-20"]);
});

it("들어온 뒤에 현재 규칙이 된, 아직 붙지 않은 카드는 스크롤하다 처음 붙을 때 찾아가지 않는다", async () => {
  const page = await show(rules([2]));
  expect(page.located()).toEqual(["r-2"]);

  document.getElementById("automation-title")!.focus();
  await page.publish(rules([2], [20]));
  expect(page.card(2)!.hasAttribute("aria-current")).toBe(false);
  expect(page.card(20)).toBeNull();
  expect(page.located()).toEqual(["r-2"]);

  page.scroll(1000);
  expect(page.card(20)!.getAttribute("aria-current")).toBe("true");
  expect(page.located()).toEqual(["r-2"]);
});

it("목록이 올 때 사람이 다른 칸에 들어가 있으면 목록을 움직이지 않고, 나중에 스크롤하다 카드가 처음 붙어도 찾아가지 않는다", async () => {
  const page = await show(rules([20]), true);
  const field = container!.querySelector<HTMLElement>(".automation-form input, .automation-form textarea")!;
  field.focus();
  expect(document.activeElement).toBe(field);
  await page.load();
  expect(page.card(0)).not.toBeNull();
  expect(page.card(20)).toBeNull();
  expect(page.located()).toEqual([]);

  // 제목으로 돌아와 휠로 내려간다.
  document.getElementById("automation-title")!.focus();
  page.scroll(1000);
  expect(page.card(20)!.getAttribute("aria-current")).toBe("true");
  expect(page.located()).toEqual([]);
});

it("그 터미널을 보는 규칙이 화면을 연 뒤의 조회로 처음 오면 그때 한 번 찾아간다", async () => {
  const page = await show(rules([]));
  expect(container!.querySelector(".automation-rule[aria-current]")).toBeNull();
  expect(page.located()).toEqual([]);

  document.getElementById("automation-title")!.focus();
  await page.publish(rules([20]));
  expect(page.card(20)!.getAttribute("aria-current")).toBe("true");
  expect(page.located()).toEqual(["r-20"]);

  // 그 뒤에 현재 규칙이 된 다른 규칙은 붙어 있지 않으면 찾아가지 않는다.
  page.scroll(0);
  expect(page.card(20)).toBeNull();
  await page.publish(rules([], [20, 22]));
  await page.publish(rules([22]));
  expect(page.card(22)).toBeNull();
  page.scroll(1000);
  expect(page.card(22)!.getAttribute("aria-current")).toBe("true");
  expect(page.located()).toEqual(["r-20"]);
});
