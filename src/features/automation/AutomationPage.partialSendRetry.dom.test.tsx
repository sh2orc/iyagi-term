/**
 * 일부 터미널에만 보낸 뒤 다시 보내기 — happy-dom(*.dom.test.tsx).
 *
 * 데몬은 보류(held) 중인 대상에 온 "지금 보내기"를 보내지 않고 그 이유만 보인다(`hold_target` — "지금 보내기는
 * 한 번만"). 예외는 비보호 규칙의 쿨다운뿐이라 예약을 유지한다. 요청의 대상 목록에서 보류된 대상을 뺄 수도 없다
 * (데몬은 준비된 대상 전체 목록만 받는다). 그러니 이미 보낸 터미널이 있고 다른 터미널이 보류 중일 때 전체 실행을
 * 누르면 입력은 이미 보낸 터미널에만 다시 간다. 대상별 재시도("이 터미널만 다시 시도")는 지정한 터미널만 보낸다.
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

const text = (node: Element | null | undefined) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();
const settle = async (turns = 8): Promise<void> => {
  for (let i = 0; i < turns; i += 1) await act(async () => { await Promise.resolve(); });
};

/** 데몬의 대상 상태 기계 — 터미널 a는 이미 한 번 받았다. `hold`은 터미널 b를 보류시킨다(다음 틱에도 그대로다). */
function fakeDaemon(options: { protectedRule?: boolean } = {}, third?: Target) {
  const rule = {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1, rule_revision: "rev1", execution_revision: "1",
    spec: {
      name: "nudge", target: { kind: "sessions", session_ids: ["sess-a", "sess-b", ...(third ? ["sess-c"] : [])] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true, writer: { goal: "검토" }, ...(options.protectedRule ? { protected: true } : {}),
    },
    targets: [
      { session_id: "sess-a", phase: "watching", fires: 1 },
      { session_id: "sess-b", phase: "watching", fires: 0 },
      ...(third ? [third] : []),
    ],
  } as unknown as AutomationRule;
  const armed = new Set<string>();
  const target = (id: string) => rule.targets.find(item => item.session_id === id)!;
  return {
    rule,
    fires: (id: string) => target(id).fires,
    hold: (reason: string) => Object.assign(target("sess-b"), { phase: "held", reason_code: reason }),
    unsent: () => Object.assign(target("sess-a"), { fires: 0 }),
    /** 다음 엔진 틱: 보류 중인 대상의 수동 예약은 끝낸다(비보호 규칙의 쿨다운은 유지). 나머지는 AI 작성이 시작된다. */
    tick() {
      for (const id of [...armed]) {
        const state = target(id);
        if (state.phase !== "held") {
          Object.assign(state, { in_flight: true, reason_code: "ai-writing" });
          armed.delete(id);
        } else if (state.reason_code !== "cooldown" || options.protectedRule === true) {
          Object.assign(state, { manual_fire: state.manual_fire && { ...state.manual_fire, status: "unconfirmed" as const } });
          armed.delete(id);
        }
      }
    },
    /** 시작된 작성이 입력으로 끝난다. */
    deliver(id: string) {
      const state = target(id);
      delete state.in_flight;
      Object.assign(state, { reason_code: null, fires: state.fires + 1,
        manual_fire: state.manual_fire && { ...state.manual_fire, status: "completed" as const } });
    },
    update: vi.fn(async (params: AutomationUpdateParams) => {
      if (params.action === "fire_now") {
        const sessions = params.expected_session_ids ?? [];
        for (const id of sessions) {
          armed.add(id);
          Object.assign(target(id), { manual_fire: { request_id: params.request_id!, status: "pending" as const, target_count: sessions.length } });
        }
      }
      return structuredClone(rule);
    }),
  };
}

async function open(daemon: ReturnType<typeof fakeDaemon>) {
  const client = {
    automationList: async () => ({ rules: [structuredClone(daemon.rule)], history: [] }),
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null }),
    automationUpdate: daemon.update,
  } as unknown as AutomationPageClient;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  await settle();
  const el = container;
  const fire = () => el.querySelector<HTMLButtonElement>(".automation-rule-fire")!;
  /** 전체 실행 단추가 가리키는 안내 — 막힌 이유가 여기에 있다. */
  const hint = () => fire().getAttribute("aria-describedby")?.split(" ").map(id => text(document.getElementById(id))).join(" ") || null;
  const sentTo = () => daemon.update.mock.calls.map(call => call[0] as AutomationUpdateParams)
    .filter(params => params.action === "fire_now").map(params => params.expected_session_ids);
  return { el, fire, hint, sentTo };
}

/** 전체 실행을 누르고 데몬이 처리한 뒤, 터미널 a가 몇 번 받았는지. */
async function pressAndRun(h: Awaited<ReturnType<typeof open>>, daemon: ReturnType<typeof fakeDaemon>): Promise<void> {
  await act(async () => { h.fire().click(); });
  await settle();
  daemon.tick();
  if (daemon.rule.targets[0].in_flight) daemon.deliver("sess-a");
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

describe("일부만 보낸 뒤 다시 보내기", () => {
  it.each(["approval-pending", "secret-prompt", "unsent-input", "agent-waiting", "user-typing", "guard-suspended"])(
    "다른 터미널이 %s 보류 중이면 전체 실행을 막는다 — 이미 보낸 터미널에 중복 입력이 생기지 않는다", async reason => {
      const daemon = fakeDaemon();
      daemon.hold(reason);
      const h = await open(daemon);

      await pressAndRun(h, daemon);
      // 보류 중인 터미널 b는 받지 못하고 이미 보낸 a만 다시 받는다 — 그러면 안 된다.
      expect(daemon.fires("sess-a")).toBe(1);
      expect(h.sentTo()).toEqual([]);
      expect(h.fire().disabled).toBe(true);
      expect(h.hint()).toBe(t("automation.list.checkPartial"));
      expect(daemon.rule.targets[1]).toMatchObject({ phase: "held", fires: 0, reason_code: reason });
    });

  // 쓰기 결과를 받지 못한 터미널은 다음 차례가 올 때까지 보류로 바뀌지 않는다 — 그 사이에도 글은 뒤늦게 닿을 수 있다.
  it("다른 터미널의 쓰기 결과를 모르면 전체 실행을 막는다 — 입력이 확인된 터미널에만 다시 가지 않는다", async () => {
    const daemon = fakeDaemon();
    const receipt = { request_id: "earlier", target_count: 2 };
    Object.assign(daemon.rule.targets[0], { manual_fire: { ...receipt, status: "completed" as const } });
    Object.assign(daemon.rule.targets[1], { reason_code: "delivery-unconfirmed", manual_fire: { ...receipt, status: "unconfirmed" as const } });
    const h = await open(daemon);

    await pressAndRun(h, daemon);
    expect(daemon.fires("sess-a")).toBe(1);
    expect(h.sentTo()).toEqual([]);
    expect(h.fire().disabled).toBe(true);
    expect(h.hint()).toBe(t("automation.list.checkPartial"));
    // 어느 터미널의 입력 줄을 볼지는 그 행이 말한다.
    expect(text(h.el.querySelectorAll(".automation-target")[1])).toContain(t("schedule.reason.delivery-unconfirmed"));
  });

  it("성공·미실행·결과 미확인이 섞이면 결과를 모르는 터미널 때문에 전체 실행을 막는다", async () => {
    const receipt = { request_id: "earlier", target_count: 3 };
    const daemon = fakeDaemon({}, { session_id: "sess-c", phase: "watching", fires: 0, reason_code: "delivery-unconfirmed",
      manual_fire: { ...receipt, status: "unconfirmed" } });
    Object.assign(daemon.rule.targets[0], { manual_fire: { ...receipt, status: "completed" as const } });
    Object.assign(daemon.rule.targets[1], { phase: "done", reason_code: "session-exited", manual_fire: { ...receipt, status: "not_run" as const } });
    const h = await open(daemon);

    await pressAndRun(h, daemon);
    expect(daemon.fires("sess-a")).toBe(1);
    expect(h.sentTo()).toEqual([]);
    expect(h.fire().disabled).toBe(true);
    expect(h.hint()).toBe(t("automation.list.checkPartial"));
  });

  it("대조: 성공과 미실행만 섞였으면 결과를 모르는 터미널이 없으므로 막지 않고, 끝난 터미널은 요청에 넣지 않는다", async () => {
    const daemon = fakeDaemon();
    const receipt = { request_id: "earlier", target_count: 2 };
    Object.assign(daemon.rule.targets[0], { manual_fire: { ...receipt, status: "completed" as const } });
    Object.assign(daemon.rule.targets[1], { phase: "done", reason_code: "session-exited", manual_fire: { ...receipt, status: "not_run" as const } });
    const h = await open(daemon);

    expect(h.fire().disabled).toBe(false);
    expect(h.hint()).toBeNull();
    await pressAndRun(h, daemon);
    expect(h.sentTo()).toEqual([["sess-a"]]);
  });

  it("대조: 아직 한 번도 보내지 않은 규칙은 보류 중인 터미널이 있어도 전체 실행을 막지 않는다", async () => {
    const daemon = fakeDaemon();
    daemon.unsent();
    daemon.hold("approval-pending");
    const h = await open(daemon);

    expect(h.fire().disabled).toBe(false);
    expect(h.hint()).toBeNull();
    await pressAndRun(h, daemon);
    expect(h.sentTo()).toEqual([["sess-a", "sess-b"]]);
    expect(daemon.fires("sess-a")).toBe(1);
  });

  it("대조: 비보호 규칙의 쿨다운 보류는 예약을 유지하므로 전체 실행을 막지 않는다", async () => {
    const daemon = fakeDaemon();
    daemon.hold("cooldown");
    const h = await open(daemon);

    expect(h.fire().disabled).toBe(false);
    await pressAndRun(h, daemon);
    expect(h.sentTo()).toEqual([["sess-a", "sess-b"]]);
    expect(daemon.rule.targets[1].manual_fire).toMatchObject({ status: "pending" });
  });

  it("보호 규칙의 쿨다운 보류는 예약을 유지하지 않으므로 전체 실행을 막는다", async () => {
    const daemon = fakeDaemon({ protectedRule: true });
    daemon.hold("cooldown");
    const h = await open(daemon);

    await pressAndRun(h, daemon);
    expect(daemon.fires("sess-a")).toBe(1);
    expect(h.sentTo()).toEqual([]);
    expect(h.fire().disabled).toBe(true);
    expect(h.hint()).toBe(t("automation.list.checkPartial"));
  });

  it("대조: 다른 터미널이 앞선 요청으로 예약돼 있으면 그 터미널을 빼고 보낸다 — AI 규칙은 보낼 때마다 새 지시라 기다리지 않는다", async () => {
    const daemon = fakeDaemon();
    Object.assign(daemon.rule.targets[1], { manual_fire: { request_id: "earlier", status: "pending" as const, target_count: 1 } });
    const h = await open(daemon);

    expect(h.fire().disabled).toBe(false);
    expect(h.hint()).toBeNull();
    await pressAndRun(h, daemon);
    expect(h.sentTo()).toEqual([["sess-a"]]);
    expect(daemon.fires("sess-a")).toBe(2);
  });

  it("보류된 터미널과 실패한 터미널이 함께 있으면 실패한 터미널의 재시도를 안내하고, 그 재시도는 그 터미널만 보낸다", async () => {
    const daemon = fakeDaemon({}, { session_id: "sess-c", phase: "watching", fires: 0, reason_code: "ai-error" });
    daemon.hold("approval-pending");
    const h = await open(daemon);

    expect(h.fire().disabled).toBe(true);
    expect(h.hint()).toBe(t("automation.list.retryOnly", { retry: t("automation.target.retry") }));
    const retry = [...h.el.querySelectorAll(".automation-target")[2].querySelectorAll("button")]
      .find(item => item.textContent?.trim() === t("automation.target.retry"))!;
    expect(retry.disabled).toBe(false);
    await act(async () => { retry.click(); });
    await settle();
    expect(daemon.update.mock.calls.map(call => call[0] as AutomationUpdateParams))
      .toEqual([expect.objectContaining({ action: "retry_target", session_id: "sess-c" })]);
    expect(daemon.fires("sess-a")).toBe(1);
  });

  it("보류된 터미널과 처리 중인 터미널이 함께 있으면 처리가 끝날 때까지 기다리라고 안내한다", async () => {
    const daemon = fakeDaemon({}, { session_id: "sess-c", phase: "watching", fires: 0, in_flight: true, reason_code: "ai-writing" });
    daemon.hold("approval-pending");
    const h = await open(daemon);

    expect(h.fire().disabled).toBe(true);
    expect(h.hint()).toBe(t("automation.list.waitForTargets"));
  });
});
