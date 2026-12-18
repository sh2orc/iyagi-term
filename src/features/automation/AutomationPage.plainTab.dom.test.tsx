/**
 * 자동 입력 화면의 plain Tab — happy-dom(*.dom.test.tsx).
 *
 * macOS WebKit의 기본 설정("텍스트 상자와 목록만")에서 Tab은 `tabindex` 없는 단추·체크 상자를 지나친다
 * (src/app/plainTabStops.ts). 여기서는 감싸는 구성요소(AutomationPagePlainTab.tsx)가 단추들에 `tabindex="0"`을 적는지만 본다 —
 * 처음 한 번과 조회로 새로 그려진 규칙의 단추에도. Workbench가 그 구성요소를 쓰는지는
 * src/app/Workbench.plainTab.dom.test.tsx가, 실제로 Tab이 거기 멈추는지는 tests/terminal-ui/automation-plain-tab.spec.ts가 본다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutomationRule } from "../../generated/AutomationRule";
import { useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { makeLeaf } from "../terminal/splitTree";
import { useScheduleStore } from "../schedule/scheduleStore";
import { useAutomationStore } from "./automationStore";
import { defaultForm } from "./automationForm";
import type { AutomationPageClient } from "./AutomationPage";
import { AutomationPagePlainTab } from "./AutomationPagePlainTab";

let root: Root | null = null;
let container: HTMLElement | null = null;

const SKIPPED_BY_WEBKIT = "button, input:is([type=checkbox], [type=radio], [type=submit], [type=button], [type=reset]), a[href]";

function pane(leafId: string): PaneMeta {
  return { leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, workloadId: `wl-${leafId}`, title: "zsh", cwd: null,
    phase: "live", error: null, usage: null, flowBlocked: false, agent: null } as PaneMeta;
}

function rule(n: number, status: AutomationRule["status"] = "active"): AutomationRule {
  return {
    rule_id: `r-${n}`, status, created_at_ms: n, updated_at_ms: n, ended_reason: status === "ended" ? "max-fires" : null,
    spec: { name: `rule ${n}`, target: { kind: "sessions", session_ids: ["sess-a"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "continue", submit: true, stop_phrase: null, max_fires: null, pause_on_user_input: true },
    targets: status === "ended" ? [] : [{ session_id: "sess-a", phase: "watching", fires: 0 }],
  } as AutomationRule;
}

async function render(rules: AutomationRule[]): Promise<HTMLElement> {
  useAutomationStore.setState({ rules });
  const client = {
    automationList: async () => ({ rules, history: [] }),
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null }),
  } as unknown as AutomationPageClient;
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: { kind: "split", id: "split-1", axis: "row", ratio: 0.5,
      first: makeLeaf("a", "view-a"), second: makeLeaf("b", "view-b") } }],
    panes: { a: pane("a"), b: pane("b") }, page: "automation", homeDir: null, automationLeafId: null, modal: null, toast: null,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPagePlainTab client={client} />); });
  for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });
  return container;
}

/** 화면 안 단추·체크 상자·라디오 가운데 `tabindex`가 없는 것. 열린 확인창 안은 제외한다(대화상자가 따로 돈다). */
function unmarked(page: HTMLElement): string[] {
  return [...page.querySelectorAll<HTMLElement>(`main.automation-page ${SKIPPED_BY_WEBKIT}`)]
    .filter(node => !node.closest("dialog") && !node.hasAttribute("tabindex"))
    .map(node => node.getAttribute("aria-label") ?? node.textContent?.trim() ?? node.tagName);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useWorkbenchStore.setState({ tabs: [], panes: {}, page: "terminal" });
  useAutomationStore.setState({ rules: [], reviewRequests: [], history: [], loaded: false, unsupported: false, error: null, draft: null,
    providerPaused: false, providerRevision: null, ruleQuery: "", ruleStatusFilter: "all", ruleSort: "priority", terminalQuery: "", openDraft: null, listScrollTop: 0 });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  vi.unstubAllGlobals();
});

it("AI 초안으로 진입할 때 Tab 대상 전체를 한 번만 탐색한다", async () => {
  useAutomationStore.setState({ draft: { ...defaultForm(null, Date.now()), textMode: "ai", goal: "작업 확인" } });
  const query = vi.spyOn(Element.prototype, "querySelectorAll");
  try {
    const page = await render([]);
    const main = page.querySelector("main.automation-page");
    expect(page.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("작업 확인");
    expect(unmarked(page)).toEqual([]);
    const scans = query.mock.calls.filter(([selector], index) =>
      query.mock.contexts[index] === main && selector === SKIPPED_BY_WEBKIT);
    expect(scans).toHaveLength(1);
  } finally {
    query.mockRestore();
  }
});

it("화면의 단추·체크 상자·라디오가 모두 tabindex를 가진다 — 입력 칸·선택란·summary는 그대로", async () => {
  const page = await render([rule(1), rule(2), rule(3, "paused"), rule(4, "ended")]);
  const controls = [...page.querySelectorAll<HTMLElement>(`main.automation-page ${SKIPPED_BY_WEBKIT}`)];
  expect(controls.length).toBeGreaterThan(20);
  expect(new Set(controls.map(node => node.getAttribute("tabindex")))).toEqual(new Set(["0"]));
  expect(unmarked(page)).toEqual([]);
  // 폼 안 체크 상자(대상·조건·전송 방식)와 머리말 단추, 규칙 카드 단추가 빠지지 않았다.
  for (const selector of ["form.automation-form input[type=radio]", "form.automation-form input[type=checkbox]", ".automation-header button",
    ".automation-rule button", "[data-rule-filter]"]) {
    const found = [...page.querySelectorAll<HTMLElement>(`main.automation-page ${selector}`)];
    expect(found.length, selector).toBeGreaterThan(0);
    expect(found.every(node => node.getAttribute("tabindex") === "0"), selector).toBe(true);
  }
  // 이미 닿는 것들은 건드리지 않는다.
  for (const selector of ["main.automation-page input:not([type=checkbox]):not([type=radio]):not([type=submit])", "main.automation-page select",
    "main.automation-page textarea", "main.automation-page summary"]) {
    expect([...page.querySelectorAll<HTMLElement>(selector)].filter(node => node.closest("dialog") === null && node.hasAttribute("tabindex")), selector).toEqual([]);
  }
});

it.each([true, false])("FULL ACCESS 확인 단추가 사라지면 체크박스에서 탐색을 이어간다 (켜기=%s)", async enable => {
  const page = await render([]);
  const checkbox = page.querySelector<HTMLInputElement>("#automation-full-access")!;
  checkbox.focus();
  await act(async () => checkbox.click());
  const buttons = page.querySelectorAll<HTMLButtonElement>(".automation-full[data-confirm] button");
  const choice = buttons[enable ? 0 : 1];
  choice.focus();
  expect(document.activeElement).toBe(choice);
  await act(async () => choice.click());
  expect(choice.isConnected).toBe(false);
  expect(checkbox.checked).toBe(enable);
  expect(document.activeElement).toBe(checkbox);
});

it("FULL ACCESS 확인 단추 밖에 있는 초점은 옮기지 않는다", async () => {
  const page = await render([]);
  await act(async () => page.querySelector<HTMLInputElement>("#automation-full-access")!.click());
  const other = page.querySelector<HTMLButtonElement>(".automation-header button")!;
  other.focus();
  const cancel = page.querySelectorAll<HTMLButtonElement>(".automation-full[data-confirm] button")[1];
  await act(async () => cancel.click());
  expect(cancel.isConnected).toBe(false);
  expect(document.activeElement).toBe(other);
});

it("조회로 새로 그려진 규칙의 단추에도 적힌다", async () => {
  const page = await render([rule(1)]);
  const before = page.querySelectorAll("main.automation-page button[tabindex]").length;
  act(() => useAutomationStore.setState({ rules: [rule(1), rule(2)] }));
  await act(async () => { await Promise.resolve(); });
  const added = [...page.querySelectorAll<HTMLElement>("#automation-rule-r-2 button")];
  expect(added.length).toBeGreaterThan(3);
  expect(added.every(node => node.getAttribute("tabindex") === "0")).toBe(true);
  expect(page.querySelectorAll("main.automation-page button[tabindex]").length).toBeGreaterThan(before);
});
