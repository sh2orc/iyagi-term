/**
 * 데몬 재시작으로 끝난 자동 입력 규칙을 고칠 때 — happy-dom(*.dom.test.tsx).
 *
 * 데몬 재시작은 고른 터미널을 겨누던 규칙을 끝낸다. "이어서 열기"로 그 터미널들이 다시 열렸으면
 * 편집 폼이 그 터미널을 대신 고르고 몇 개를 바꿨는지 알리는지, 이 규칙의 대상이 아니던 터미널과
 * 다른 이유로 끝난 규칙은 건드리지 않는지를 고정한다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { useScheduleStore } from "../schedule/scheduleStore";
import { makeLeaf } from "../terminal/splitTree";
import { useAutomationStore } from "./automationStore";
import { AutomationPage, type AutomationPageClient } from "./AutomationPage";

let root: Root | null = null;
let container: HTMLElement | null = null;

function pane(leafId: string, overrides: Partial<PaneMeta> = {}): PaneMeta {
  return {
    leafId,
    viewId: `view-${leafId}`,
    sessionId: `sess-${leafId}`,
    workloadId: `wl-${leafId}`,
    title: "zsh",
    terminalTitle: null,
    cwd: null,
    phase: "live",
    error: null,
    usage: null,
    flowBlocked: false,
    agent: null,
    ...overrides,
  } as PaneMeta;
}

/**
 * 재시작 전 pane a·b·c는 wl-a·wl-b·wl-c(sess-a·sess-b·sess-c)였고, "이어서 열기"로
 * wl-a2·wl-b2·wl-c2(sess-a2·sess-b2·sess-c2)가 각각 이어받았다.
 */
function afterDaemonRestart(): void {
  const workloads = ["a", "b", "c"].flatMap((leaf) => [
    { workload_id: `wl-${leaf}`, session_id: `sess-${leaf}` },
    { workload_id: `wl-${leaf}2`, session_id: `sess-${leaf}2` },
  ]) as unknown as WorkloadSummary[];
  useWorkbenchStore.setState({
    tabs: [{
      kind: "terminal", id: "tab-1", title: "work",
      root: {
        kind: "split", id: "split-1", axis: "row", ratio: 0.5,
        first: { kind: "split", id: "split-2", axis: "column", ratio: 0.5, first: makeLeaf("a", "view-a"), second: makeLeaf("b", "view-b") },
        second: makeLeaf("c", "view-c"),
      },
    }],
    panes: {
      a: pane("a", { sessionId: "sess-a2", workloadId: "wl-a2", terminalTitle: "claude a" }),
      b: pane("b", { sessionId: "sess-b2", workloadId: "wl-b2", terminalTitle: "claude b" }),
      c: pane("c", { sessionId: "sess-c2", workloadId: "wl-c2", terminalTitle: "claude c" }),
    },
    workloads,
    // 화면은 데몬 snapshot이 만든 색인(`applySnapshot`)에서 끝난 세션의 작업을 찾는다.
    workloadBySession: new Map(workloads.flatMap((item) => item.session_id ? [[item.session_id, item] as const] : [])),
    workloadMemory: {
      "wl-a": { title: null, agent: null, recoveredBy: "wl-a2" },
      "wl-b": { title: null, agent: null, recoveredBy: "wl-b2" },
      "wl-c": { title: null, agent: null, recoveredBy: "wl-c2" },
    },
    page: "automation",
    homeDir: null,
    automationLeafId: null,
    modal: null,
    toast: null,
  });
}

async function render(endedReason: NonNullable<AutomationRule["ended_reason"]>, opener: "edit" | "copy") {
  // 이 규칙은 a·b와 이어서 열리지 않은 터미널을 겨눴다 — c는 다른 규칙의 터미널이다.
  const rule: AutomationRule = {
    rule_id: "r-old", status: "ended", created_at_ms: 1, updated_at_ms: 1, ended_reason: endedReason,
    spec: { name: "loop", target: { kind: "sessions", session_ids: ["sess-a", "sess-b", "sess-gone"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "continue", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true },
    targets: [],
  };
  const automationUpdate = vi.fn(async (_params: AutomationUpdateParams) => rule);
  const client = {
    automationList: async () => ({ rules: [rule], history: [] }),
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null }),
    automationUpdate,
  } as unknown as AutomationPageClient;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  await act(async () => { await Promise.resolve(); });
  const button = [...container.querySelectorAll("button")]
    .find((item) => item.textContent?.trim() === t(opener === "edit" ? "automation.list.edit" : "automation.list.copy"));
  expect(button, `${opener} 단추`).toBeTruthy();
  await act(async () => { button!.click(); });
  await act(async () => { await Promise.resolve(); });
  return { el: container, automationUpdate };
}

/** 끝난 대상 안내 — 문장 전체가 같아야 하고, 대신 고른 문장이 이어지면 그대로 붙어 있다. */
const hint = (el: HTMLElement) => [...el.querySelectorAll(".automation-hint")]
  .map((item) => item.textContent).find((text) => text?.startsWith(t("automation.form.target.ended", { n: 3 })));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useWorkbenchStore.setState({ tabs: [], panes: {}, workloads: [], workloadBySession: new Map(), workloadMemory: {} });
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null, draft: null });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  vi.unstubAllGlobals();
});

it("데몬 재시작으로 끝난 규칙은 이어서 열린 터미널만 대신 고르고 그 수를 알린다 — 지우면 안내도 따라간다", async () => {
  afterDaemonRestart();
  const { el, automationUpdate } = await render("daemon-restart", "edit");

  // c는 이어서 열렸지만 이 규칙의 대상이 아니었다.
  expect(checked(el)).toEqual([true, true, false]);
  expect(hint(el)).toBe(`${t("automation.form.target.ended", { n: 3 })} ${t("automation.form.target.resumed", { n: 2 })}`);

  await act(async () => { el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")[1].click(); });
  expect(checked(el)).toEqual([true, false, false]);
  expect(hint(el)).toBe(`${t("automation.form.target.ended", { n: 3 })} ${t("automation.form.target.resumed", { n: 1 })}`);

  const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
  expect(submit.disabled).toBe(false);
  await act(async () => { submit.click(); });
  const saved = automationUpdate.mock.calls.map(([params]) => params).find((params) => params.spec)?.spec;
  expect(saved?.target).toEqual({ kind: "sessions", session_ids: ["sess-a2"] });
});

it("복사해서 만들기도 이어서 열린 터미널을 대신 고른다", async () => {
  afterDaemonRestart();
  const { el } = await render("daemon-restart", "copy");

  expect(checked(el)).toEqual([true, true, false]);
  expect(hint(el)).toBe(`${t("automation.form.target.ended", { n: 3 })} ${t("automation.form.target.resumed", { n: 2 })}`);
});

it("다른 이유로 끝난 규칙은 대신 고르지 않는다", async () => {
  afterDaemonRestart();
  const { el, automationUpdate } = await render("max-fires", "edit");

  expect(checked(el)).toEqual([false, false, false]);
  expect(hint(el)).toBe(t("automation.form.target.ended", { n: 3 }));
  expect(automationUpdate).not.toHaveBeenCalled();
});

function checked(el: HTMLElement): boolean[] {
  return [...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")].map((box) => box.checked);
}
