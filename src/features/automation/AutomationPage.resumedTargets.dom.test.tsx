/**
 * 데몬 재시작으로 끝난 자동 입력 규칙을 고칠 때 — happy-dom(*.dom.test.tsx).
 *
 * 데몬 재시작은 고른 터미널을 겨누던 규칙을 끝낸다. "이어서 열기"로 그 터미널들이 다시 열렸으면
 * 편집 폼이 그 터미널을 대신 고르고 몇 개를 바꿨는지 알리는지, 이 규칙의 대상이 아니던 터미널과
 * 다른 이유로 끝난 규칙은 건드리지 않는지를 고정한다. 폼을 거치지 않는 "재개"와 "모두 다시 시작"도 같은
 * 터미널을 고르는지, 규칙 하나가 거절돼도 나머지는 켜지는지 함께 고정한다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { RpcClientError } from "../daemon/client";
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

async function render(endedReason: NonNullable<AutomationRule["ended_reason"]>, opener: "edit" | "copy" | "resume" | null) {
  // 이 규칙은 a·b와 이어서 열리지 않은 터미널을 겨눴다 — c는 다른 규칙의 터미널이다.
  const rule: AutomationRule = {
    rule_id: "r-old", status: "ended", created_at_ms: 1, updated_at_ms: 1, ended_reason: endedReason,
    spec: { name: "loop", target: { kind: "sessions", session_ids: ["sess-a", "sess-b", "sess-gone"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "continue", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true },
    targets: [],
  };
  const { el, automationUpdate } = await mount([rule]);
  if (opener === null) return { el, automationUpdate };
  const button = [...el.querySelectorAll("button")]
    .find((item) => item.textContent?.trim() === t(`automation.list.${opener}`));
  expect(button, `${opener} 단추`).toBeTruthy();
  await act(async () => { button!.click(); });
  await act(async () => { await Promise.resolve(); });
  return { el, automationUpdate };
}

/**
 * 규칙 목록을 든 데몬 흉내로 화면을 연다. 정의나 재개를 받으면 그 규칙을 켜고(끝난 규칙도), `rejected`에 든
 * 규칙은 거절한다 — 목록을 다시 읽으면 데몬이 실제로 받아 준 것만 켜져 있다.
 */
async function mount(initial: AutomationRule[], rejected: Map<string, Error> = new Map()) {
  let server = initial;
  const automationUpdate = vi.fn(async (params: AutomationUpdateParams) => {
    const failure = rejected.get(params.rule_id);
    if (failure) throw failure;
    const saved = server.find((item) => item.rule_id === params.rule_id)!;
    const updated: AutomationRule = {
      ...saved, status: "active", ended_reason: null, updated_at_ms: saved.updated_at_ms + 1, spec: params.spec ?? saved.spec,
    };
    server = server.map((item) => item === saved ? updated : item);
    return updated;
  });
  const client = {
    automationList: async () => ({ rules: server, history: [] }),
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null }),
    automationUpdate,
  } as unknown as AutomationPageClient;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  await act(async () => { await Promise.resolve(); });
  return { el: container, automationUpdate };
}

/** 데몬 재시작으로 끝난 규칙 하나(대상만 다르다). */
function endedRule(id: string, sessionIds: string[], overrides: Partial<AutomationRule> = {}, endAtMs?: number): AutomationRule {
  return {
    rule_id: id, status: "ended", created_at_ms: 1, updated_at_ms: 1, ended_reason: "daemon-restart",
    spec: { name: id, target: { kind: "sessions", session_ids: sessionIds }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "continue", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true, ...(endAtMs != null ? { end_at_ms: endAtMs } : {}) },
    targets: [],
    ...overrides,
  };
}

/** 요청과 그 뒤의 목록 조회가 끝날 때까지 기다린다. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const restartAllButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('[data-testid="restart-all-automation"]');
const rowError = (el: HTMLElement, id: string) =>
  el.querySelector(`#automation-rule-${id} .automation-error, #automation-rule-${id} [role="alert"]`)?.textContent ?? null;
const statusOf = (id: string) => useAutomationStore.getState().rules.find((rule) => rule.rule_id === id)?.status;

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

const resumeButton = (el: HTMLElement) => [...el.querySelectorAll("button")]
  .find((item) => item.textContent?.trim() === t("automation.list.resume"));

it("데몬 재시작으로 끝난 규칙은 재개 한 번으로 이어서 열린 터미널에서 다시 돈다 — 열리지 않은 터미널은 빼고 알린다", async () => {
  afterDaemonRestart();
  const { automationUpdate } = await render("daemon-restart", "resume");

  // 원래 세션은 모두 끝났다 — 재개 액션이 아니라 대상을 바꾼 정의를 보낸다.
  expect(automationUpdate).toHaveBeenCalledTimes(1);
  const [params] = automationUpdate.mock.calls[0];
  expect(params.rule_id).toBe("r-old");
  expect(params.action).toBeUndefined();
  expect(params.spec).toEqual({
    name: "loop", target: { kind: "sessions", session_ids: ["sess-a2", "sess-b2"] }, agents: [],
    trigger: { kind: "idle", quiet_ms: 300_000 }, text: "continue", submit: true, stop_phrase: null, max_fires: null,
    pause_on_user_input: true,
  });
  expect(useWorkbenchStore.getState().toast)
    .toBe(`${t("automation.list.restarted", { n: 2 })} ${t("automation.list.restartedSkipped", { n: 1 })}`);
});

it("이어서 열린 터미널이 없거나 다른 이유로 끝난 규칙에는 재개 단추가 없다", async () => {
  afterDaemonRestart();
  expect(resumeButton((await render("max-fires", null)).el)).toBeUndefined();
  act(() => root?.unmount());
  container?.remove();

  useWorkbenchStore.setState({ workloadMemory: {} });
  expect(resumeButton((await render("daemon-restart", null)).el)).toBeUndefined();
});

it("모두 다시 시작은 재개할 수 있는 규칙 수를 보여 주고 규칙마다 따로 다시 돌린다 — 하나가 거절돼도 나머지는 켜진다", async () => {
  afterDaemonRestart();
  const rejected = new Map<string, Error>([["r-c", new RpcClientError("INVALID_STATE", "boom")]]);
  const { el, automationUpdate } = await mount([
    endedRule("r-a", ["sess-a"]),
    endedRule("r-b", ["sess-b", "sess-gone"]),
    endedRule("r-c", ["sess-c"]),
    // 대상이 재시작 뒤에도 살아 있는 규칙은 정의를 바꾸지 않고 재개만 한다.
    endedRule("r-live", ["sess-c2"]),
    // 세지 않는 규칙: 다른 이유로 끝남 · 이어서 열린 터미널 없음 · 종료 시각이 지남.
    endedRule("r-done", ["sess-a"], { ended_reason: "max-fires" }),
    endedRule("r-closed", ["sess-gone"]),
    endedRule("r-late", ["sess-a"], {}, 1),
  ], rejected);

  const button = restartAllButton(el)!;
  expect(button.textContent?.trim()).toBe(t("automation.list.restartAll", { n: 4 }));
  expect(button.title).toBe(t("automation.list.restartAllHint", { n: 4 }));

  await act(async () => { button.click(); });
  await settle();

  const sent = new Map(automationUpdate.mock.calls.map(([params]) => [params.rule_id, params]));
  expect([...sent.keys()].sort()).toEqual(["r-a", "r-b", "r-c", "r-live"]);
  expect(automationUpdate).toHaveBeenCalledTimes(4);
  expect(sent.get("r-a")).toMatchObject({ spec: { target: { kind: "sessions", session_ids: ["sess-a2"] } } });
  expect(sent.get("r-b")).toMatchObject({ spec: { target: { kind: "sessions", session_ids: ["sess-b2"] } } });
  expect(sent.get("r-c")).toMatchObject({ spec: { target: { kind: "sessions", session_ids: ["sess-c2"] } } });
  expect(sent.get("r-a")?.action).toBeUndefined();
  expect(sent.get("r-live")).toEqual({ rule_id: "r-live", action: "resume" });

  // 거절된 규칙만 끝난 채로 남고, 이유는 그 행과 알림에 남는다.
  const reason = t("automation.error.request", { message: "boom" });
  expect(["r-a", "r-b", "r-c", "r-live"].map(statusOf)).toEqual(["active", "active", "ended", "active"]);
  expect(["r-done", "r-closed", "r-late"].map(statusOf)).toEqual(["ended", "ended", "ended"]);
  expect(useWorkbenchStore.getState().toast)
    .toBe(`${t("automation.list.restartedAll", { n: 3 })} ${t("automation.list.restartAllFailed", { n: 1, reason })}`);
  expect(rowError(el, "r-c")).toBe(reason);
  expect(rowError(el, "r-a")).toBeNull();
  expect(restartAllButton(el)!.textContent?.trim()).toBe(t("automation.list.restartAll", { n: 1 }));

  // 다시 누르면 남은 규칙만 보내고, 켜지면 그 행의 지난 오류와 단추가 함께 사라진다.
  rejected.clear();
  automationUpdate.mockClear();
  await act(async () => { restartAllButton(el)!.click(); });
  await settle();
  expect(automationUpdate.mock.calls.map(([params]) => params.rule_id)).toEqual(["r-c"]);
  expect(statusOf("r-c")).toBe("active");
  expect(rowError(el, "r-c")).toBeNull();
  expect(useWorkbenchStore.getState().toast).toBe(t("automation.list.restartedAll", { n: 1 }));
  expect(restartAllButton(el)).toBeNull();
});

it("모두 거절되면 켜진 규칙 없이 실패만 알리고, 이어지는 누름(두 번 누르기)으로는 보내지 않는다", async () => {
  afterDaemonRestart();
  // 데몬의 거절과, 응답을 받지 못해 결과를 모르는 요청.
  const rejected = new Map<string, Error>([["r-a", new RpcClientError("INVALID_STATE", "first")], ["r-b", new Error("lost")]]);
  const { el, automationUpdate } = await mount([endedRule("r-a", ["sess-a"]), endedRule("r-b", ["sess-b"])], rejected);

  await act(async () => { restartAllButton(el)!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })); });
  await settle();
  expect(automationUpdate).not.toHaveBeenCalled();

  await act(async () => { restartAllButton(el)!.click(); });
  await settle();
  expect(automationUpdate).toHaveBeenCalledTimes(2);
  expect(["r-a", "r-b"].map(statusOf)).toEqual(["ended", "ended"]);
  expect(useWorkbenchStore.getState().toast).toBe(t("automation.list.restartAllFailed", {
    n: 2, reason: t("automation.error.request", { message: "first" }),
  }));
  expect(rowError(el, "r-a")).toBe(t("automation.error.request", { message: "first" }));
  expect(rowError(el, "r-b")).toBe(t("automation.error.ruleUnconfirmed", { message: "lost" }));
  expect(restartAllButton(el)!.textContent?.trim()).toBe(t("automation.list.restartAll", { n: 2 }));
});

/** 마우스나 터치로 누른다(누름 횟수 `detail`, 시각 `at`). 시험 DOM의 단추 자리는 (0, 0)이라 `x`가 0이면 같은 자리다. */
async function press(target: Element, pointerType: "mouse" | "touch", detail: number, at: number, x = 0) {
  const click = new MouseEvent("click", { bubbles: true, detail, clientX: x });
  Object.defineProperty(click, "timeStamp", { value: at });
  await act(async () => {
    target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType }));
    target.dispatchEvent(click);
  });
  await settle();
}
const pauseAllButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('[data-testid="pause-all-automation"]')!;
const sentActions = (automationUpdate: { mock: { calls: [AutomationUpdateParams][] } }) =>
  automationUpdate.mock.calls.map(([params]) => params.action ?? "spec");

it("마우스: 그 자리에 새로 생긴 모두 멈춤은 두 번 누르기의 둘째 누름을 받지 않고, 새로 누르면 바로 받는다", async () => {
  afterDaemonRestart();
  const { el, automationUpdate } = await mount([endedRule("r-a", ["sess-a"])]);

  await press(restartAllButton(el)!, "mouse", 1, 1000);
  expect(restartAllButton(el)).toBeNull();
  // 넓은 창에서는 새로 생긴 "모두 멈춤"이 그 자리에 온다 — 둘째 누름이 방금 켠 규칙을 멈추면 안 된다.
  await press(pauseAllButton(el), "mouse", 2, 1100);
  expect(sentActions(automationUpdate)).toEqual(["spec"]);

  // 마우스의 새 누름은 누름 횟수가 1이다 — 같은 자리여도 기다리지 않고 듣는다.
  await press(pauseAllButton(el), "mouse", 1, 1101);
  expect(sentActions(automationUpdate)).toEqual(["spec", "pause"]);
  // 새 누름 뒤에는 잊는다 — 머리줄 단추의 빠른 연속 누름(승인 대기를 넘겨 보는 등)을 계속 막지 않는다.
  await press(el.querySelector(".automation-jump")!, "mouse", 2, 1200);
  expect(document.activeElement?.id).toBe("automation-form-title");
});

it("터치: 두 번 두드림은 누름 횟수가 1로 와도 받지 않는다 — 제약: 같은 자리의 새 두드림도 0.5초 안에는 받지 않는다", async () => {
  afterDaemonRestart();
  const { el, automationUpdate } = await mount([endedRule("r-a", ["sess-a"])]);

  await press(restartAllButton(el)!, "touch", 1, 1000);
  // WebKit은 두 번 두드려도 둘째 두드림의 누름 횟수를 1로 알린다. 그래서 바로 뒤 같은 자리의 두드림은 모두
  // 이어지는 두드림으로 본다 — 0.5초 안에 그 자리의 "모두 멈춤"을 새로 두드린 것과 가를 방법이 없다.
  await press(pauseAllButton(el), "touch", 1, 1499);
  expect(sentActions(automationUpdate)).toEqual(["spec"]);

  await press(pauseAllButton(el), "touch", 1, 1500);
  expect(sentActions(automationUpdate)).toEqual(["spec", "pause"]);
});

it("터치: 다른 자리의 단추는 바로 두드려도 듣는다", async () => {
  afterDaemonRestart();
  const { el, automationUpdate } = await mount([endedRule("r-a", ["sess-a"])]);

  await press(restartAllButton(el)!, "touch", 1, 1000);
  await press(pauseAllButton(el), "touch", 1, 1001, 50);
  expect(sentActions(automationUpdate)).toEqual(["spec", "pause"]);
});

it("AI CLI가 돌던 자리에 새 셸을 열었으면 재개도 모두 다시 시작도 없다 — 그 터미널에서 AI CLI가 돌면 생긴다", async () => {
  afterDaemonRestart();
  // pane a에서는 Claude Code가 돌았고, 재시작 뒤 그 자리에 연 것은 새 셸이다(같은 연결이 남지만 AI CLI는 돌지 않는다).
  useWorkbenchStore.setState((state) => ({
    workloadMemory: { ...state.workloadMemory, "wl-a": { title: null, agent: "claude", recoveredBy: "wl-a2" } },
  }));
  // AI CLI 조건이 없는 규칙 — 맨 셸로 옮기면 보낼 글이 셸 명령으로 실행된다.
  const rule = endedRule("r-a", ["sess-a"]);
  rule.spec.agents = null;
  const { el, automationUpdate } = await mount([rule]);
  expect(restartAllButton(el)).toBeNull();
  expect(resumeButton(el)).toBeUndefined();

  await act(async () => {
    useWorkbenchStore.getState().paneAgent("a", { agent: "claude", pid: 1, detected_at_ms: 1 });
  });
  expect(restartAllButton(el)?.textContent).toBe(t("automation.list.restartAll", { n: 1 }));
  await act(async () => { restartAllButton(el)!.click(); });
  await settle();
  expect(automationUpdate.mock.calls.map(([params]) => params.spec?.target))
    .toEqual([{ kind: "sessions", session_ids: ["sess-a2"] }]);
});

it("다시 돌릴 규칙이 없으면 모두 다시 시작 단추가 없다", async () => {
  afterDaemonRestart();
  const { el } = await mount([endedRule("r-done", ["sess-a"], { ended_reason: "max-fires" }), endedRule("r-closed", ["sess-gone"])]);
  expect(restartAllButton(el)).toBeNull();
});

function checked(el: HTMLElement): boolean[] {
  return [...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")].map((box) => box.checked);
}

// 아래 셋은 초당 사용량 표본이 화면을 깨우지 않아도 재개 표시가 따라오는지 본다 — 전에는 그 표본이 화면을 다시 그려 줬다.

it("이어받은 연결이 pane 변경 없이 기록돼도 재개와 모두 다시 시작이 생긴다", async () => {
  afterDaemonRestart();
  // "이어서 열기"가 pane을 먼저 붙이고 연결은 뒤에 기록한 경우 — 연결 기록은 작업 기억만 바꾼다.
  useWorkbenchStore.setState({ workloadMemory: {} });
  const { el } = await mount([endedRule("r-a", ["sess-a"])]);
  expect(restartAllButton(el)).toBeNull();
  expect(resumeButton(el)).toBeUndefined();

  act(() => useWorkbenchStore.getState().markWorkloadRecovered("wl-a", "wl-a2"));
  expect(restartAllButton(el)?.textContent).toBe(t("automation.list.restartAll", { n: 1 }));
  expect(resumeButton(el)).toBeTruthy();
});

it("끝난 세션의 작업이 색인에 늦게 와도 재개가 생기고, 사용량 표본은 그 표시를 바꾸지 않는다", async () => {
  afterDaemonRestart();
  const { workloads } = useWorkbenchStore.getState();
  // 끝난 작업(wl-a)이 아직 snapshot에 오지 않았다 — 어느 작업이 이어받았는지 찾을 수 없다.
  const without = workloads.filter((item) => item.workload_id !== "wl-a");
  useWorkbenchStore.setState({ workloads: without, workloadBySession: new Map(without.map((item) => [item.session_id!, item])) });
  const { el } = await mount([endedRule("r-a", ["sess-a"])]);
  expect(restartAllButton(el)).toBeNull();

  act(() => useWorkbenchStore.setState({ workloads, workloadBySession: new Map(workloads.map((item) => [item.session_id!, item])) }));
  expect(restartAllButton(el)?.textContent).toBe(t("automation.list.restartAll", { n: 1 }));

  // 초당 표본은 작업 목록·색인·pane을 모두 새 객체로 바꾼다.
  const metric = { source: "test", quality: "measured", reason: null } as const;
  useWorkbenchStore.setState({ workloads: workloads.map((item) => ({ ...item, state: "RUNNING" as const })) });
  for (let value = 1; value <= 3; value++) {
    act(() => {
      expect(useWorkbenchStore.getState().applyUsage(["wl-a2", "wl-b2"].map((workload_id) => ({
        workload_id, cpu_cores: { ...metric, value }, resident_bytes: { ...metric, value: String(1024 * value) },
      })))).toBe(true);
    });
  }
  expect(useWorkbenchStore.getState().panes.a.usage?.cpuCores).toBe(3);
  expect(restartAllButton(el)?.textContent).toBe(t("automation.list.restartAll", { n: 1 }));
  expect(resumeButton(el)).toBeTruthy();
});

it("기한이 지난 규칙은 다른 갱신이 없어도 모두 다시 시작에서 빠진다", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  try {
    afterDaemonRestart();
    const { el } = await mount([endedRule("r-a", ["sess-a"], {}, 1_000_500), endedRule("r-b", ["sess-b"])]);
    expect(restartAllButton(el)?.textContent).toBe(t("automation.list.restartAll", { n: 2 }));
    // 1초 틱 한 번 — 2초마다 도는 목록 조회보다 앞이다.
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(restartAllButton(el)?.textContent).toBe(t("automation.list.restartAll", { n: 1 }));
  } finally {
    vi.useRealTimers();
  }
});
