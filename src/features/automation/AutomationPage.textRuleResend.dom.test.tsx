/**
 * 한 글 텍스트 규칙의 전체 실행 — happy-dom(*.dom.test.tsx).
 *
 * 단계가 없는 텍스트 규칙은 매회 같은 글을 보내므로, 이미 받은 터미널이 있는 상태에서 "지금 보내기"를 다시 누르면
 * 그 터미널에 같은 글이 또 간다. 데몬의 `fire_now`는 준비된 대상 전체 목록만 받으므로, 받지 못한 터미널의 상태별로
 * 이렇게 막는다.
 * - 보류·입력 중·재시도 대기: 지금 받을 수 없거나 데몬이 저절로 다시 보내므로 기다리라고 막는다.
 * - 아직 받지 않음(실패 아님): "받지 않은 터미널만 보내기"(`fire_unreceived`)로 그 터미널만 보낸다. 데몬이 대상마다
 *   받았는지 다시 확인하므로 받은 터미널에 같은 글이 다시 가지 않는다. 텍스트 규칙에는 설정 버전이 없어 요청 ID·
 *   영수증 없이 보내고, 접수 뒤 목록에 반영될 때까지(다음 엔진 틱) 단추를 잠근다.
 * - 이 액션을 모르는 이전 데몬: 먼저 알리고 한 번 더 눌러야 전체를 보낸다.
 * 차례대로 보내기는 대상마다 다음 단계가 가므로 해당하지 않는다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import { RpcClientError } from "../daemon/client";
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

const settle = async (turns = 8): Promise<void> => {
  for (let i = 0; i < turns; i += 1) await act(async () => { await Promise.resolve(); });
};

const fireUnreceived = () => t("automation.list.fireUnreceived");
const fireNow = () => t("automation.list.fireNow");
const toast = () => useWorkbenchStore.getState().toast;

/** 데몬의 대상 상태 기계 — 터미널 a는 이미 한 번 받았고 b는 아직 못 받았다. */
function fakeDaemon(options: { protectedRule?: boolean; steps?: string[]; third?: Target } = {}) {
  const text = "make test";
  const rule = {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1, execution_revision: "1",
    spec: {
      name: "nudge", target: { kind: "sessions", session_ids: ["sess-a", "sess-b", ...(options.third ? ["sess-c"] : [])] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text, steps: options.steps, submit: true, stop_phrase: null, max_fires: null,
      ...(options.protectedRule ? { protected: true } : {}),
    },
    targets: [
      { session_id: "sess-a", phase: "watching", fires: 1 },
      { session_id: "sess-b", phase: "watching", fires: 0 },
      ...(options.third ? [options.third] : []),
    ],
  } as unknown as AutomationRule;
  /** 데몬이 예약했지만 엔진 틱이 아직 가져가지 않은 대상 — 목록에는 보이지 않는다. */
  const armed = new Set<string>();
  const daemon = {
    rule,
    /** 터미널에 실제로 들어간 글 — 대상별로 받은 차례다. */
    delivered: [] as { id: string; text: string }[],
    /** 이전 데몬: `fire_unreceived`를 모른다. */
    legacy: false,
    /** `fire_unreceived`를 이 사유로 거절하게 한다(예: 누르기 전에 그 터미널이 받았다). */
    refuse: null as "automation_target_received" | "automation_target_not_ready" | "automation_rule_not_text" | null,
    isArmed: (id: string) => armed.has(id),
    hold: (reason: string) => Object.assign(target("sess-b"), { phase: "held", reason_code: reason }),
    typing: () => Object.assign(target("sess-b"), { in_flight: true }),
    /** 못 보낸 뒤 데몬이 다시 보낼 때까지의 모습 — 실패 이유와 다음 시도 시각. */
    failed: (reason: string) => Object.assign(target("sess-b"), { reason_code: reason, next_fire_at_ms: 1_900_000_000_000 }),
    /** 규칙의 조건이 채워져 터미널이 저절로 받는다. */
    receives: (id: string) => Object.assign(target(id), { phase: "watching", reason_code: null, fires: target(id).fires + 1 }),
    /** 다음 엔진 틱: 보류 중인 대상의 수동 예약은 끝낸다(비보호 규칙의 쿨다운은 유지). 나머지는 입력이 시작된다. */
    tick() {
      for (const id of [...armed]) {
        const state = target(id);
        if (state.phase !== "held") Object.assign(state, { in_flight: true });
        else if (state.reason_code === "cooldown" && options.protectedRule !== true) continue;
        armed.delete(id);
      }
    },
    /** 입력이 끝난다 — 한 글 규칙은 같은 글, 차례대로 보내기는 그 대상의 다음 단계. */
    deliver(id: string) {
      const state = target(id);
      const step = options.steps?.[state.fires];
      delete state.in_flight;
      if (options.steps && step === undefined) Object.assign(state, { phase: "done", reason_code: "steps-done" });
      else {
        this.delivered.push({ id, text: step ?? text });
        Object.assign(state, { fires: state.fires + 1, reason_code: null });
      }
    },
    update: vi.fn(async (params: AutomationUpdateParams) => {
      if (params.action === "fire_now") {
        // 지금 보내기: 적어 보낸 터미널을 예약한다(목록 없는 요청은 보낼 수 있는 대상 전체).
        const ready = rule.targets.filter(state => state.phase !== "done" && state.phase !== "paused" && !state.in_flight);
        const sessions = params.expected_session_ids ?? ready.map(state => state.session_id);
        for (const id of sessions) armed.add(id);
      } else if (params.action === "fire_unreceived") {
        // 이전 데몬은 계약 enum에서 이 액션을 읽지 못한다.
        if (daemon.legacy) throw new RpcClientError("INVALID_ARGUMENT", "invalid automation update payload");
        const state = rule.targets.find(item => item.session_id === params.session_id);
        if (!state) {
          throw new RpcClientError("INVALID_ARGUMENT", "terminal is not a target of this rule", false, { reason_code: "automation_target_missing" });
        }
        if (daemon.refuse) {
          throw new RpcClientError("INVALID_STATE", daemon.refuse, false, { reason_code: daemon.refuse });
        }
        if (state.fires > 0) {
          throw new RpcClientError("INVALID_STATE", "terminal already received this rule's input", false, { reason_code: "automation_target_received" });
        }
        // 데몬의 ready_for_fire: 끝남·멈춤·입력 중·이미 예약됨은 아니다(보류 중은 예약할 수 있다).
        if (state.phase === "done" || state.phase === "paused" || state.in_flight || armed.has(state.session_id)) {
          throw new RpcClientError("INVALID_STATE", "terminal cannot take input now", false, { reason_code: "automation_target_not_ready" });
        }
        armed.add(state.session_id);
      }
      return structuredClone(rule);
    }),
  };
  function target(id: string) {
    return rule.targets.find(item => item.session_id === id)!;
  }
  return daemon;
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
  const fire = () => container!.querySelector<HTMLButtonElement>(".automation-rule-fire")!;
  /** 전체 실행 단추의 글 — 상태에 따라 바뀐다. */
  const label = () => fire().textContent?.trim() ?? "";
  /** 전체 실행 단추가 가리키는 안내 — 막힌 이유가 여기에 있다. */
  const hint = () => fire().getAttribute("aria-describedby")?.split(" ").map(id => document.getElementById(id)?.textContent ?? "").join(" ") || null;
  /** 누른 직후까지. 접수 뒤 단추는 다음 엔진 틱까지(600ms) 잠기고 확인에도 시간 가드가 있어 시계를 가짜로 돌린다
   * (한 번만 켠다 — 다시 켜면 흘린 시간이 리셋된다). */
  const press = async () => {
    if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await act(async () => { fire().click(); });
    await settle();
  };
  /** 시간이 흐르기 전에 한 번 더 누른다 — 두 번 누르기·Enter를 길게 누르는 경우의 이어지는 누름. */
  const clickAgain = async () => {
    await act(async () => { fire().click(); });
    await settle();
  };
  /** 다음 엔진 틱(500ms)과 확인 가드(600ms)가 지나도록 흘린다. 가짜 시계는 시험이 끝날 때까지 유지한다. */
  const tick = async () => {
    for (let i = 0; i < 6; i += 1) {
      await settle();
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    }
    await settle();
  };
  const click = async () => { await press(); await tick(); };
  const refresh = async () => { await act(async () => { await useAutomationStore.getState().refresh(client); }); await settle(); };
  /** 데몬에 간 요청 — 액션과 대상. */
  const requests = () => daemon.update.mock.calls.map(([params]) => {
    // 지금 보내기는 누를 때 본, 받을 수 있는 터미널을 적어 보낸다 — 목록 없이 가면 "all"로 적는다.
    const sent = params.action === "fire_now" ? (params.expected_session_ids ?? []).join("+") || "all" : params.session_id;
    return `${params.action}:${sent}`;
  });
  return { fire, label, hint, press, clickAgain, tick, click, refresh, requests };
}

/** 전체 실행을 누르고 데몬이 처리한 뒤의 기록. */
async function pressAndRun(h: Awaited<ReturnType<typeof open>>, daemon: ReturnType<typeof fakeDaemon>): Promise<void> {
  await h.click();
  daemon.tick();
  for (const state of daemon.rule.targets) if (state.in_flight) daemon.deliver(state.session_id);
}

const textsFor = (daemon: ReturnType<typeof fakeDaemon>, id: string) => daemon.delivered.filter(item => item.id === id).map(item => item.text);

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
  vi.useRealTimers();
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useWorkbenchStore.setState({ tabs: [], panes: {}, page: "terminal" });
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null, draft: null });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  vi.unstubAllGlobals();
});

describe("한 글 텍스트 규칙의 전체 실행", () => {
  it.each(["approval-pending", "secret-prompt", "unsent-input", "user-typing"])(
    "다른 터미널이 %s 보류 중이면 전체 실행을 막는다 — 같은 글이 이미 받은 터미널에 다시 가지 않는다", async reason => {
      const daemon = fakeDaemon();
      daemon.hold(reason);
      const h = await open(daemon);

      await pressAndRun(h, daemon);
      expect(textsFor(daemon, "sess-a")).toEqual([]);
      expect(h.requests()).toEqual([]);
      expect(h.fire().disabled).toBe(true);
      expect(h.label()).toBe(fireNow());
      expect(h.hint()).toBe(t("automation.list.checkPartial"));
      expect(daemon.rule.targets[1]).toMatchObject({ phase: "held", fires: 0, reason_code: reason });
    });

  it("다른 터미널이 입력 중이면 끝날 때까지 기다리라고 안내하고 전체 실행을 막는다", async () => {
    const daemon = fakeDaemon();
    daemon.typing();
    const h = await open(daemon);

    await pressAndRun(h, daemon);
    expect(textsFor(daemon, "sess-a")).toEqual([]);
    expect(h.requests()).toEqual([]);
    expect(h.fire().disabled).toBe(true);
    expect(h.hint()).toBe(t("automation.list.waitForTargets"));
  });

  it.each(["write-failed", "cli-not-reading", "input-blocked"])(
    "다른 터미널이 %s로 못 보내 재시도를 기다리는 중이면 기다리라고 안내하고 전체 실행을 막는다 — 데몬이 저절로 다시 보낸다",
    async reason => {
      const daemon = fakeDaemon();
      daemon.failed(reason);
      const h = await open(daemon);

      await pressAndRun(h, daemon);
      expect(textsFor(daemon, "sess-a")).toEqual([]);
      expect(h.requests()).toEqual([]);
      expect(h.fire().disabled).toBe(true);
      expect(h.hint()).toBe(t("automation.list.waitForTargets"));
      expect(daemon.rule.targets[1]).toMatchObject({ fires: 0, reason_code: reason });
    });

  it("다른 터미널의 쓰기 결과를 모르면 받지 않은 터미널로 보고 다시 보내지 않는다 — 전체 실행도 막는다", async () => {
    const daemon = fakeDaemon();
    // 글이 뒤늦게 닿을 수 있다 — 받은 횟수는 0이지만 받지 않았다고 할 수 없다.
    daemon.failed("delivery-unconfirmed");
    const h = await open(daemon);

    await pressAndRun(h, daemon);
    expect(h.requests()).toEqual([]);
    expect(textsFor(daemon, "sess-b")).toEqual([]);
    expect(h.fire().disabled).toBe(true);
    expect(h.label()).toBe(fireNow());
    expect(h.hint()).toBe(t("automation.list.checkPartial"));
  });

  it("보호 규칙의 쿨다운 보류는 예약을 유지하지 않으므로 전체 실행을 막는다", async () => {
    const daemon = fakeDaemon({ protectedRule: true });
    daemon.hold("cooldown");
    const h = await open(daemon);

    await pressAndRun(h, daemon);
    expect(textsFor(daemon, "sess-a")).toEqual([]);
    expect(h.requests()).toEqual([]);
    expect(h.hint()).toBe(t("automation.list.checkPartial"));
  });

  it("아직 받지 않은 터미널이 있으면 받지 않은 터미널만 보낸다 — 받은 터미널은 요청에 없다", async () => {
    const daemon = fakeDaemon();
    const h = await open(daemon);

    expect(h.label()).toBe(fireUnreceived());
    expect(h.fire().disabled).toBe(false);
    expect(h.hint()).toBe(t("automation.list.unreceivedHint"));

    await h.click();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b"]);
    // 텍스트 규칙에는 설정 버전이 없어 요청 ID도 버전도 실지 않는다(텍스트 규칙의 지금 보내기와 같다).
    expect(daemon.update.mock.calls[0][0]).toEqual({ rule_id: "r-1", action: "fire_unreceived", session_id: "sess-b" });
    expect(toast()).toBe(t("automation.toast.fireUnreceived"));
    expect(textsFor(daemon, "sess-a")).toEqual([]);

    // 엔진 틱이 그 대상을 가져가면 목록에 반영된다 — 처리를 기다린다.
    daemon.tick();
    await h.refresh();
    expect(h.fire().disabled).toBe(true);
    expect(h.hint()).toBe(t("automation.list.waitForTargets"));
  });

  it("접수된 대상은 목록에 보이기 전까지 단추를 잠근다 — 틱 전에 다시 눌러 거절 안내를 보지 않는다", async () => {
    const daemon = fakeDaemon();
    const h = await open(daemon);

    await h.press();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b"]);
    expect(daemon.isArmed("sess-b")).toBe(true);
    expect(toast()).toBe(t("automation.toast.fireUnreceived"));
    expect(h.fire().disabled).toBe(true);

    await h.tick();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b"]);
    expect(h.fire().disabled).toBe(false);
  });

  it.each([
    ["받지 않은 터미널이 여럿이면", { session_id: "sess-c", phase: "watching", fires: 0 } as Target, ["fire_unreceived:sess-b", "fire_unreceived:sess-c"]],
    ["끝낸 터미널은 요청에서 빼고", { session_id: "sess-c", phase: "done", fires: 2, reason_code: "max-fires" } as Target, ["fire_unreceived:sess-b"]],
    ["아직 못 받았지만 지금은 받을 수 없는(멈춘) 터미널도 요청에서 빼고", { session_id: "sess-c", phase: "paused", fires: 0 } as Target, ["fire_unreceived:sess-b"]],
  ])("%s 대상마다 한 번씩 보낸다", async (_kind, third, requests) => {
    const daemon = fakeDaemon({ third });
    const h = await open(daemon);

    expect(h.label()).toBe(fireUnreceived());
    await h.click();
    expect(h.requests()).toEqual(requests);
  });

  it("누르기 전에 그 터미널이 받았으면 데몬의 거절 이유를 보이고 전체 실행으로 대체하지 않는다", async () => {
    const daemon = fakeDaemon();
    daemon.refuse = "automation_target_received";
    const h = await open(daemon);

    await h.click();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b"]);
    expect(toast()).toBe(t("automation.error.rejected.automation_target_received"));
    expect(h.label()).toBe(fireUnreceived());
    expect(h.fire().disabled).toBe(false);
  });

  it("누르기 전에 다른 곳에서 AI 규칙으로 바뀌었으면 데몬의 영어 원문 대신 번역된 거절 이유를 보인다", async () => {
    const daemon = fakeDaemon();
    daemon.refuse = "automation_rule_not_text";
    const h = await open(daemon);

    await h.click();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b"]);
    const shown = t("automation.error.rejected.automation_rule_not_text");
    expect(shown).not.toBe("automation.error.rejected.automation_rule_not_text");
    expect(toast()).toBe(shown);
    expect(h.label()).toBe(fireUnreceived());
  });

  it("이 액션을 모르는 이전 데몬이면 전체 실행 확인으로 돌아간다 — 한 번 더 눌러야 전체를 보낸다", async () => {
    const daemon = fakeDaemon();
    daemon.legacy = true;
    const h = await open(daemon);

    expect(h.label()).toBe(fireUnreceived());
    await h.click();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b"]);
    expect(h.label()).toBe("그래도 보내기");
    expect(h.hint()).toContain("같은 글이 다시 들어갑니다");

    await h.click();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b", "fire_now:sess-a+sess-b"]);
  });

  it("이전 데몬: 이어지는 두 번째 누름(두 번 누르기·Enter 길게)은 전체 실행으로 넘어가지 않는다 — 안내를 읽은 뒤의 누름만 전체를 보낸다", async () => {
    const daemon = fakeDaemon();
    daemon.legacy = true;
    const h = await open(daemon);

    // 첫 누름: 이전 데몬은 곧바로 거절하므로 단추는 그 자리에서 "그래도 보내기"로 바뀐다.
    await h.press();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b"]);
    expect(h.label()).toBe("그래도 보내기");
    expect(h.hint()).toBe(t("automation.list.repeatWarning"));

    // 그 사이에 이어지는 누름은 사람이 안내를 읽은 누름이 아니다 — 전체 실행을 보내지 않는다.
    await h.clickAgain();
    await h.clickAgain();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b"]);
    expect(daemon.isArmed("sess-a")).toBe(false);

    // 잠금 시간이 지난 뒤의 누름은 확인으로 받는다.
    await h.tick();
    await h.clickAgain();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b", "fire_now:sess-a+sess-b"]);
  });

  it("이전 데몬: 확인 뒤 한 번만 전체를 보내고, 지금 보내기는 받을 수 있는 터미널 전체를 적어 보낸다", async () => {
    const daemon = fakeDaemon();
    daemon.legacy = true;
    const h = await open(daemon);

    await h.click();
    await h.click();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b", "fire_now:sess-a+sess-b"]);
    expect(daemon.update.mock.calls[1][0]).toEqual({ rule_id: "r-1", action: "fire_now", expected_session_ids: ["sess-a", "sess-b"] });
    // 확인은 한 번 쓰면 풀린다 — 다시 누르면 다시 받지 않은 터미널만 보내려 한다.
    expect(h.label()).toBe(fireUnreceived());
  });

  it("지원하는 데몬에서는 확인 상태가 생기지 않는다 — 어떤 누름도 전체 실행을 보내지 않는다", async () => {
    const daemon = fakeDaemon();
    const h = await open(daemon);

    await h.press();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b"]);
    expect(h.label()).toBe(fireUnreceived());
    // 접수 뒤 단추는 다음 엔진 틱까지 잠긴다. 풀린 뒤 다시 누르면 데몬이(이미 예약됨) 거절할 뿐 전체 실행은 가지 않는다.
    await h.clickAgain();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b"]);
    await h.tick();
    await h.clickAgain();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b", "fire_unreceived:sess-b"]);
    expect(h.label()).toBe(fireUnreceived());
  });

  it("확인을 기다리는 사이 그 터미널이 저절로 받으면 확인은 풀리고 다음 누름은 바로 새 실행이 된다", async () => {
    const daemon = fakeDaemon();
    daemon.legacy = true;
    const h = await open(daemon);

    await h.click();
    expect(h.label()).toBe("그래도 보내기");
    daemon.receives("sess-b");
    await h.refresh();
    expect(h.label()).toBe(fireNow());
    expect(h.hint()).toBeNull();

    await h.click();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b", "fire_now:sess-a+sess-b"]);
  });

  it("확인을 기다리는 사이 그 터미널이 입력 중이 되면 확인은 풀리고 전체 실행은 막힌다 — 보낼 수 없는 대상으로 요청하지 않는다", async () => {
    const daemon = fakeDaemon();
    daemon.legacy = true;
    const h = await open(daemon);

    await h.click();
    expect(h.label()).toBe("그래도 보내기");
    daemon.typing();
    await h.refresh();
    expect(h.label()).toBe(fireNow());
    expect(h.fire().disabled).toBe(true);
    expect(h.hint()).toBe(t("automation.list.waitForTargets"));

    await h.click();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b"]);
    expect(textsFor(daemon, "sess-a")).toEqual([]);
  });

  it("target changes invalidate an earlier whole-rule confirmation", async () => {
    const daemon = fakeDaemon({ third: { session_id: "sess-c", phase: "watching", fires: 0 } });
    daemon.legacy = true;
    const h = await open(daemon);

    await h.click();
    expect(h.label()).toBe(t("automation.list.fireAnyway"));
    daemon.receives("sess-b");
    await h.refresh();
    expect(h.label()).toBe(fireUnreceived());

    await h.click();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b", "fire_unreceived:sess-c"]);
    expect(daemon.isArmed("sess-a")).toBe(false);
  });

  it("확인을 잠시 누르지 않으면 풀려 받지 않은 터미널만 보내기로 돌아온다", async () => {
    const daemon = fakeDaemon();
    daemon.legacy = true;
    const h = await open(daemon);

    await h.press();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b"]);
    expect(h.label()).toBe("그래도 보내기");
    await act(async () => { await vi.advanceTimersByTime(4_001); });
    expect(h.label()).toBe(fireUnreceived());
    vi.useRealTimers();
    await settle();

    await h.click();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b", "fire_unreceived:sess-b"]);
  });

  it.each([["ko", "받지 않은 터미널만 보내기", "다시 보내지 않습니다"],
    ["en", "Send only to unreceived terminals", "are left alone"]] as const)("받지 않은 터미널만 보내기 단추와 안내는 %s(으)로 보인다", async (language, label, hint) => {
    useI18nStore.setState({ language });
    const h = await open(fakeDaemon());

    expect(h.label()).toBe(label);
    expect(h.hint()).toContain(hint);
    await h.click();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b"]);
  });

  it("대조: 모든 터미널이 이미 한 번 이상 받았으면 받지 않은 터미널만 보내기를 쓰지 않고 바로 새 실행으로 보낸다", async () => {
    const daemon = fakeDaemon();
    daemon.receives("sess-b");
    const h = await open(daemon);

    expect(h.label()).toBe(fireNow());
    expect(h.fire().disabled).toBe(false);
    expect(h.hint()).toBeNull();
    await pressAndRun(h, daemon);
    expect(h.requests()).toEqual(["fire_now:sess-a+sess-b"]);
    expect(textsFor(daemon, "sess-a")).toEqual(["make test"]);
    expect(textsFor(daemon, "sess-b")).toEqual(["make test"]);
  });

  it("대조: 받았지만 입력 중인 터미널은 요청에서 빠지므로 받지 않은 터미널만 보내기를 쓰지 않는다", async () => {
    const daemon = fakeDaemon();
    Object.assign(daemon.rule.targets[0], { in_flight: true });
    const h = await open(daemon);

    expect(h.label()).toBe(fireNow());
    expect(h.hint()).toBeNull();
    await h.click();
    expect(h.requests()).toEqual(["fire_now:sess-b"]);
  });

  it("대조: 비보호 규칙의 쿨다운 보류는 예약을 유지하므로 그 터미널만 보낸다", async () => {
    const daemon = fakeDaemon();
    daemon.hold("cooldown");
    const h = await open(daemon);

    expect(h.label()).toBe(fireUnreceived());
    expect(h.fire().disabled).toBe(false);
    await h.click();
    expect(h.requests()).toEqual(["fire_unreceived:sess-b"]);
    expect(daemon.isArmed("sess-b")).toBe(true);
    expect(daemon.isArmed("sess-a")).toBe(false);
  });

  it.each(["approval-pending", null])("대조: 차례대로 보내기는 대상마다 다음 단계가 가므로 막지도 따로 보내지도 않는다 (보류 %s)", async reason => {
    const daemon = fakeDaemon({ steps: ["git pull", "make test"] });
    if (reason) daemon.hold(reason);
    const h = await open(daemon);

    expect(h.fire().disabled).toBe(false);
    expect(h.label()).toBe(fireNow());
    await pressAndRun(h, daemon);
    expect(h.requests()).toEqual(["fire_now:sess-a+sess-b"]);
    expect(textsFor(daemon, "sess-a")).toEqual(["make test"]);
  });

  it("대조: 아직 한 번도 보내지 않은 규칙은 받지 않은 터미널만 보내기를 쓰지 않는다", async () => {
    const daemon = fakeDaemon();
    Object.assign(daemon.rule.targets[0], { fires: 0 });
    daemon.hold("approval-pending");
    const h = await open(daemon);

    expect(h.fire().disabled).toBe(false);
    expect(h.label()).toBe(fireNow());
    await pressAndRun(h, daemon);
    expect(h.requests()).toEqual(["fire_now:sess-a+sess-b"]);
    expect(textsFor(daemon, "sess-a")).toEqual(["make test"]);
  });
});
