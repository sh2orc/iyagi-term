/**
 * "지금 보내기"를 누를 때 본 터미널과 실제로 보내는 터미널 — happy-dom(*.dom.test.tsx).
 *
 * 보호 모드가 아닌 AI 규칙은 누른 뒤에 규칙이 바뀌어도 최신 목표·세대로 이어 간다(전송 직전의 재조회, 데몬이 충돌로
 * 거절한 뒤의 한 번 재시도). 이어 가는 것은 규칙의 내용뿐이다: 보내는 곳은 누를 때 화면에 있던 터미널 그대로여야
 * 한다. 그 사이 대상이 늘거나 바뀌거나 줄었으면 최신 대상으로 돌려 보내지 않고, 보내지 않았다는 것과 그 이유를
 * 알린다 — 새 목록을 보고 다시 누른 요청만 그 대상에 간다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { RpcClientError } from "../daemon/client";
import { useScheduleStore } from "../schedule/scheduleStore";
import { makeLeaf } from "../terminal/splitTree";
import { canFireTargetNow } from "./automationSpec";
import { useAutomationStore } from "./automationStore";
import { AutomationPage, type AutomationPageClient } from "./AutomationPage";

let root: Root | null = null;
let container: HTMLElement | null = null;

type Target = AutomationRule["targets"][number];
type Reason = "automation_rule_changed" | "automation_targets_changed" | "automation_session_busy" | "automation_request_superseded";

function pane(leafId: string): PaneMeta {
  return {
    leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, workloadId: `wl-${leafId}`,
    title: "zsh", terminalTitle: null, cwd: null, phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
  } as PaneMeta;
}

const idle = (session_id: string): Target => ({ session_id, phase: "watching", fires: 0 });
const A = "sess-a", B = "sess-b", C = "sess-c";

/** 누른 뒤 데몬에서 달라진 대상. */
const changes = {
  "터미널이 늘었다": () => [idle(A), idle(B), idle(C)],
  "터미널이 바뀌었다": () => [idle(A), idle(C)],
  // 그 사이 다른 실행이 잡은 터미널은 지금 받을 수 없다.
  "터미널이 줄었다": () => [idle(A), { ...idle(B), in_flight: true }],
} satisfies Record<string, () => Target[]>;

/**
 * 데몬처럼 구는 가짜: 요청의 설정 버전과 대상 목록이 지금과 같을 때만 접수하고, 접수한 터미널을 적는다(`delivered`).
 * 모든 터미널이 대상인 보호 모드가 아닌 AI 작성 규칙 하나를 가진다.
 */
function daemon() {
  const state = { revision: "rev1", generation: 1, goal: "기존 목표", targets: [idle(A), idle(B)] };
  const delivered: string[][] = [];
  const hooks: { beforeFirstCheck?: () => Reason | void } = {};
  const snapshot = (): AutomationRule => structuredClone({
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1,
    spec: {
      name: "nudge", target: { kind: "all" }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true, writer: { goal: state.goal },
    },
    targets: state.targets, rule_revision: state.revision, fire_generation: String(state.generation), execution_revision: "1",
  } as unknown as AutomationRule);
  const reject = (reason: Reason) => new RpcClientError(
    reason === "automation_session_busy" ? "INVALID_STATE" : "REVISION_CONFLICT", reason, false, { reason_code: reason });
  const automationUpdate = vi.fn(async (params: AutomationUpdateParams) => {
    // 누른 뒤 데몬이 요청을 받기 전에 일어난 일 — 첫 요청에서만.
    const forced = automationUpdate.mock.calls.length === 1 ? hooks.beforeFirstCheck?.() : undefined;
    if (forced) throw reject(forced);
    if (params.expected_rule_revision !== state.revision) throw reject("automation_rule_changed");
    const sent = params.expected_session_ids ?? [];
    const ready = state.targets.filter(canFireTargetNow).map(target => target.session_id);
    if (!params.request_id || sent.length !== ready.length || ready.some(id => !sent.includes(id))) {
      throw reject("automation_targets_changed");
    }
    delivered.push([...sent].sort());
    state.targets = state.targets.map(target => sent.includes(target.session_id) ? { ...target,
      manual_fire: { request_id: params.request_id!, status: "pending" as const, target_count: sent.length } } : target);
    return snapshot();
  });
  const client = {
    automationList: async () => ({ rules: [snapshot()], history: [] }),
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null }),
    automationUpdate,
  } as unknown as AutomationPageClient;
  return { state, delivered, hooks, automationUpdate, client };
}

async function settle(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) await act(async () => { await Promise.resolve(); });
}

async function render(client: AutomationPageClient) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  await settle(4);
  return container;
}

async function pressSend(el: HTMLElement): Promise<void> {
  const send = [...el.querySelectorAll("button")].find(item => item.textContent?.trim() === t("automation.list.fireNow"));
  expect(send, "지금 보내기 단추").toBeTruthy();
  await act(async () => { send!.click(); });
  await settle();
}

const requests = (automationUpdate: ReturnType<typeof vi.fn>) => automationUpdate.mock.calls.map(([params]) => {
  const { expected_rule_revision, expected_session_ids, expected_fire_generation } = params as AutomationUpdateParams;
  return { revision: expected_rule_revision, sessions: [...(expected_session_ids ?? [])].sort(), generation: expected_fire_generation };
});
const alertText = (el: HTMLElement) => el.querySelector(".automation-rule [role=alert]")?.textContent ?? "";
/** 화면의 규칙 카드가 보이는 대상 수. */
const shownTargets = (el: HTMLElement) => el.querySelectorAll(".automation-rule .automation-target").length;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({
    tabs: [{
      kind: "terminal", id: "tab-1", title: "work",
      root: { kind: "split", id: "split-1", axis: "row", ratio: 0.5, first: makeLeaf("a", "view-a"),
        second: { kind: "split", id: "split-2", axis: "row", ratio: 0.5, first: makeLeaf("b", "view-b"), second: makeLeaf("c", "view-c") } },
    }],
    panes: { a: pane("a"), b: pane("b"), c: pane("c") },
    page: "automation", homeDir: null, automationLeafId: "a", modal: null, toast: null,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useWorkbenchStore.setState({ tabs: [], panes: {}, page: "terminal", toast: null });
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null, draft: null });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  vi.unstubAllGlobals();
});

describe("데몬이 충돌로 거절한 뒤의 재시도", () => {
  const reasons: Reason[] = ["automation_rule_changed", "automation_targets_changed", "automation_session_busy", "automation_request_superseded"];

  it.each(reasons.filter(reason => reason !== "automation_targets_changed"))(
    "대상이 그대로면 누를 때 본 터미널에 최신 버전으로 한 번 다시 보낸다 (%s)", async reason => {
      const { state, delivered, hooks, automationUpdate, client } = daemon();
      const el = await render(client);
      hooks.beforeFirstCheck = () => {
        // 다른 창이 목표만 고쳐 저장했다 — 터미널은 같다.
        Object.assign(state, { revision: "rev2", generation: 2, goal: "새 목표" });
        return reason;
      };
      await pressSend(el);

      expect(requests(automationUpdate)).toEqual([
        { revision: "rev1", sessions: [A, B], generation: "1" },
        { revision: "rev2", sessions: [A, B], generation: "2" },
      ]);
      expect(delivered).toEqual([[A, B]]);
      expect(alertText(el)).toBe("");
    });

  it.each(reasons.flatMap(reason => Object.keys(changes).map(change => [reason, change as keyof typeof changes] as const)))(
    "그 사이 대상이 달라졌으면 최신 대상으로 돌려 보내지 않고, 보내지 않았다는 것과 데몬의 이유를 카드에 남긴다 (%s · %s)", async (reason, change) => {
      const { state, delivered, hooks, automationUpdate, client } = daemon();
      const el = await render(client);
      expect(shownTargets(el)).toBe(2);
      hooks.beforeFirstCheck = () => {
        state.targets = changes[change]();
        // 대상을 바꾼 저장은 설정 버전도 올린다.
        if (reason === "automation_rule_changed") Object.assign(state, { revision: "rev2", generation: 2 });
        return reason;
      };
      await pressSend(el);

      // 누를 때 본 두 터미널로 보낸 요청 하나뿐이다 — 거절됐고, 최신 대상으로 다시 보내지 않았다.
      expect(requests(automationUpdate)).toEqual([{ revision: "rev1", sessions: [A, B], generation: "1" }]);
      expect(delivered).toEqual([]);
      const refusal = t(`automation.error.rejected.${reason}`);
      expect(refusal).toMatch(/(않았습니다|예약되지 않았습니다)/);
      expect(alertText(el)).toContain(refusal);
      expect(useWorkbenchStore.getState().toast).toBe(refusal);
      // 카드는 최신 대상을 보인다 — 확인하고 다시 누를 수 있다.
      expect(shownTargets(el)).toBe(state.targets.length);
    });

  it("새 목록을 확인하고 다시 누른 요청만 달라진 대상에 간다", async () => {
    const { state, delivered, hooks, automationUpdate, client } = daemon();
    const el = await render(client);
    hooks.beforeFirstCheck = () => {
      state.targets = changes["터미널이 늘었다"]();
      return "automation_targets_changed";
    };
    await pressSend(el);
    expect(delivered).toEqual([]);
    expect(shownTargets(el)).toBe(3);

    await pressSend(el);
    expect(requests(automationUpdate).map(request => request.sessions)).toEqual([[A, B], [A, B, C]]);
    expect(delivered).toEqual([[A, B, C]]);
    expect(alertText(el)).toBe("");
  });
});

describe("전송 직전의 재조회(탭 간 잠금 안)", () => {
  beforeEach(() => {
    vi.stubGlobal("navigator", { locks: {
      request: (name: string, _options: LockOptions, callback: LockGrantedCallback<Promise<void>>) =>
        callback({ name, mode: "exclusive" }),
    } });
  });

  it("목표·세대만 바뀌었으면 최신 버전으로, 누를 때 본 터미널에 보낸다", async () => {
    const { state, delivered, automationUpdate, client } = daemon();
    const el = await render(client);
    // 화면이 알기 전에 다른 창이 목표를 고쳐 저장했다.
    Object.assign(state, { revision: "rev2", generation: 2, goal: "새 목표" });
    await pressSend(el);

    expect(requests(automationUpdate)).toEqual([{ revision: "rev2", sessions: [A, B], generation: "2" }]);
    expect(delivered).toEqual([[A, B]]);
    expect(useWorkbenchStore.getState().toast).not.toBe(t("automation.toast.checkRule"));
  });

  it.each(Object.keys(changes) as (keyof typeof changes)[])(
    "대상이 달라졌으면 보내지 않고 목록을 확인하라고 알린다 (%s)", async change => {
      const { state, delivered, automationUpdate, client } = daemon();
      const el = await render(client);
      expect(shownTargets(el)).toBe(2);
      state.targets = changes[change]();
      await pressSend(el);

      expect(automationUpdate).not.toHaveBeenCalled();
      expect(delivered).toEqual([]);
      expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.checkRule"));
      expect(shownTargets(el)).toBe(state.targets.length);
    });
});
