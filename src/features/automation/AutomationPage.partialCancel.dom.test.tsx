/**
 * 다중 터미널 "지금 보내기"에서 일부만 보낸 뒤 멈추는 경합 — happy-dom(*.dom.test.tsx).
 *
 * 데몬 계약(`crates/iyagi-termd/src/automation/mod.rs`): 멈춤(`pause_writes`)은 쓰기 중인 AI 작업을 버리고 그
 * 영수증을 취소(입력 없음)로 확정하며, 아직 시작 전인 예약은 보내지 않고 영수증만 미확정으로 남긴다. 재개
 * (`rearm`)는 취소로 끝나는 중인 대상도 이유를 지운다. 이 상태들에서 화면이 무엇을 보이는지 고정한다 — 그런
 * 대상의 행은 풀릴 때까지 "AI 작성 취소 중"으로 보여야 카드의 "일부 터미널에서 처리 중" 안내와 어긋나지 않는다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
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

/** 설정 버전을 아는 데몬의 FULL ACCESS AI 작성 규칙 — 터미널 a·b가 대상이다. */
function writerRule(): AutomationRule {
  return {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1, rule_revision: "rev1", execution_revision: "1",
    spec: {
      name: "nudge", target: { kind: "sessions", session_ids: ["sess-a", "sess-b"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true, writer: { goal: "검토" },
    },
    targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }, { session_id: "sess-b", phase: "watching", fires: 0 }],
  } as unknown as AutomationRule;
}

/** 데몬의 대상 상태 기계 — 접수·틱·멈춤·취소·재개를 계약대로 옮긴다. 영수증은 대상에 남는다. */
function fakeDaemon() {
  const rule = writerRule();
  /** 실행 기록 — 최신부터. 데몬은 새 작업의 시작은 남기고 버려진 작업의 끝은 남기지 않는다. */
  const events: AutomationChangedPayload[] = [];
  const armed = new Set<string>();
  const target = (id: string) => rule.targets.find(item => item.session_id === id)!;
  return {
    rule,
    events,
    /** 규칙이 많아 한 응답 프레임에 기록이 들어가지 않으면 데몬은 기록 없이 목록을 보낸다. */
    omitHistory: false,
    /** 이 터미널에 멈춤 전부터 있던 기록. */
    held(id: string) {
      events.unshift({ rule_id: rule.rule_id, change: "held", session_id: id, reason_code: "cooldown", at_ms: 1, event_id: `ev-${events.length + 1}` });
    },
    /** FULL ACCESS 규칙이 승인 메뉴에 자동으로 답한다 — 이유 없이 in_flight, 시작이 기록에 남는다. */
    approveOnly(id: string) {
      Object.assign(target(id), { in_flight: true, reason_code: null });
      events.unshift({ rule_id: rule.rule_id, change: "updated", session_id: id, reason_code: "full-access-approve",
        at_ms: 10 * (events.length + 1), event_id: `ev-${events.length + 1}` });
    },
    /** 다음 엔진 틱: 예약된 대상의 AI 작성이 시작된다. */
    tick() {
      for (const id of armed) Object.assign(target(id), { in_flight: true, reason_code: "ai-writing" });
      armed.clear();
    },
    /** 쓰기가 끝난다. 멈춤 뒤의 결과는 버린다 — 재개로 이유가 지워졌으면 취소 표시도 남지 않는다. */
    finish(id: string, result: "sent" | "cancelled") {
      const state = target(id);
      const manual_fire = state.manual_fire;
      delete state.in_flight;
      if (result === "sent") {
        Object.assign(state, { reason_code: null, fires: state.fires + 1, last_pty_submitted: true,
          manual_fire: manual_fire && { ...manual_fire, status: "completed" } });
      } else {
        Object.assign(state, { reason_code: rule.status === "paused" ? "ai-cancelled" : null,
          manual_fire: manual_fire && { ...manual_fire, status: "cancelled" } });
      }
    },
    update: vi.fn(async (params: AutomationUpdateParams) => {
      if (params.action === "fire_now") {
        const sessions = params.expected_session_ids ?? [];
        for (const id of sessions) {
          armed.add(id);
          Object.assign(target(id), { manual_fire: { request_id: params.request_id!, status: "pending" as const, target_count: sessions.length } });
        }
      } else if (params.action === "pause") {
        rule.status = "paused";
        // 쓰기 중인 대상은 결과까지 영수증을 보류하고, 시작 전 예약은 미확정으로 끝낸다.
        for (const id of [...armed]) Object.assign(target(id), { manual_fire: { ...target(id).manual_fire!, status: "unconfirmed" as const } });
        armed.clear();
      } else if (params.action === "resume") {
        rule.status = "active";
        for (const state of rule.targets) Object.assign(state, { reason_code: null, phase: "watching" });
      }
      return structuredClone(rule);
    }),
  };
}

async function open(options: { loseReply?: boolean } = {}) {
  const daemon = fakeDaemon();
  const automationUpdate = vi.fn(async (params: AutomationUpdateParams) => {
    const updated = await daemon.update(params);
    if (params.action === "fire_now" && options.loseReply) {
      options.loseReply = false;
      throw new RpcClientError("BUSY", "rpc timed out", true);
    }
    return updated;
  });
  const client = {
    automationList: async () => ({ rules: [structuredClone(daemon.rule)], history: daemon.omitHistory ? [] : structuredClone(daemon.events) }),
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null }),
    automationUpdate,
  } as unknown as AutomationPageClient;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  await settle();
  const el = container;
  const button = (label: string) => [...el.querySelectorAll("button")].find(item => item.textContent?.trim() === label);
  const press = async (label: string) => {
    const target = button(label);
    expect(target, `${label} 단추 — 화면의 단추: ${[...el.querySelectorAll("button")].map(item => item.textContent?.trim()).join(" | ") || "(없음)"}`).toBeTruthy();
    expect(target!.disabled, `${label} 단추가 눌림`).toBe(false);
    await act(async () => { target!.click(); });
    await settle();
  };
  const refresh = async () => {
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    await settle();
  };
  const row = (id: string) => text(el.querySelectorAll(".automation-target")[id === "sess-a" ? 0 : 1]);
  const send = () => button(t("automation.list.fireNow"));
  /** "지금 보내기" 단추가 가리키는 안내. 막힌 이유가 여기에 있다. */
  const hint = () => {
    const described = send()?.getAttribute("aria-describedby");
    return described ? described.split(" ").map(id => text(document.getElementById(id))).join(" ") : null;
  };
  /** 카드의 안내 문단 — 미해결 요청 결과와 전체 실행을 막은 이유. */
  const notices = () => [...el.querySelectorAll(".automation-rule .automation-safety-summary")].map(text).join(" || ");
  const actions = () => automationUpdate.mock.calls.map(call => (call[0] as AutomationUpdateParams).action);
  /** 터미널 a에는 보내고, 터미널 b는 아직 쓰는 중까지 진행한다. */
  const sendFirstTerminal = async () => {
    await press(t("automation.list.fireNow"));
    daemon.tick();
    await refresh();
    daemon.finish("sess-a", "sent");
    await refresh();
  };
  return { el, daemon, automationUpdate, press, refresh, row, send, hint, notices, actions, sendFirstTerminal };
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

describe("일부만 보낸 뒤 멈추기", () => {
  it("첫 저장 실패 후 복구 기록을 저장하면 다른 탭의 결과 확인도 반영한다", async () => {
    const h = await open({ loseReply: true });
    const key = "iyagi.automation.unconfirmed.r-1";
    const storage = localStorage;
    let failed = false;
    vi.stubGlobal("localStorage", new Proxy(storage, {
      get(target, prop) {
        if (prop === "setItem") return (name: string, value: string) => {
          if (name === key && !failed) {
            failed = true;
            throw new DOMException("Storage full", "QuotaExceededError");
          }
          target.setItem(name, value);
        };
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }));
    await h.sendFirstTerminal();
    expect(failed).toBe(true);
    const request = h.automationUpdate.mock.calls[0][0].request_id!;
    expect(localStorage.getItem(key)).toBe(request);
    await h.press(t("automation.list.pause"));
    h.daemon.finish("sess-b", "cancelled");
    await h.refresh();
    await h.press(t("automation.list.resume"));
    expect(h.notices()).toContain(t("automation.recovery.unconfirmed"));
    expect(h.send()?.disabled).toBe(true);

    // 다른 탭에서 결과를 확인하고 안내를 닫으면 이 탭에는 storage 이벤트가 온다.
    localStorage.removeItem(key);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key, oldValue: request, newValue: null })); });
    expect(h.notices()).not.toContain(t("automation.recovery.unconfirmed"));
    expect(h.send()?.disabled).toBe(false);
    expect(h.actions()).toEqual(["fire_now", "pause", "resume"]);
  });

  it("보낸 터미널은 입력 완료로, 쓰기 중이던 터미널은 취소 중 → 취소됨(입력 없음)으로 보이고 그동안 전체 실행을 막는다", async () => {
    const h = await open();
    await h.sendFirstTerminal();
    expect(h.row("sess-a")).toContain("AI 입력 완료 · Enter 전송됨");
    expect(h.row("sess-b")).toContain(t("automation.reason.ai-writing"));
    expect(h.send()?.disabled).toBe(true);
    expect(h.hint()).toBe(t("automation.list.waitForTargets"));

    await h.press(t("automation.list.pause"));
    expect(h.actions()).toEqual(["fire_now", "pause"]);
    expect(h.send()).toBeUndefined();
    expect(h.row("sess-a")).toContain("AI 입력 완료 · Enter 전송됨");
    expect(h.row("sess-b")).toContain(t("automation.target.cancelling"));

    h.daemon.finish("sess-b", "cancelled");
    await h.refresh();
    expect(h.row("sess-b")).toContain(t("automation.target.cancelled"));
    expect(h.row("sess-b")).not.toContain("AI 입력 완료");
    // 멈춤으로 입력하지 않은 터미널은 실패가 아니라 재시도할 수 없고, 직접 입력할 터미널로 안내한다.
    const recoveries = [...h.el.querySelectorAll(".automation-recovery-row")].map(text);
    expect(recoveries).toEqual([expect.stringContaining("AI 작성 취소됨 · 입력하지 않았습니다")]);
    expect(recoveries[0]).toContain("터미널에서 직접 입력");
    expect(h.actions()).toEqual(["fire_now", "pause"]);
  });

  it("취소가 끝나기 전에 재개하면 그 터미널이 풀릴 때까지 전체 실행을 막고, 풀린 뒤엔 이미 보낸 터미널까지 다시 대상이 된다", async () => {
    const h = await open();
    await h.sendFirstTerminal();
    await h.press(t("automation.list.pause"));
    await h.press(t("automation.list.resume"));
    expect(h.actions()).toEqual(["fire_now", "pause", "resume"]);
    // 버려진 작업이 아직 그 터미널을 차지한다 — 데몬은 준비된 대상 전체 목록만 받으므로 지금은 보낼 수 없다.
    expect(h.send()?.disabled).toBe(true);
    expect(h.hint()).toBe(t("automation.list.waitForTargets"));

    h.daemon.finish("sess-b", "cancelled");
    await h.refresh();
    expect(h.send()?.disabled).toBe(false);
    expect(h.hint()).toBeNull();
    // 남은 터미널만 골라 보내는 방법은 없다: 전체 실행은 이미 입력받은 터미널도 다시 대상으로 삼는다.
    await h.press(t("automation.list.fireNow"));
    const requests = h.automationUpdate.mock.calls.map(call => call[0] as AutomationUpdateParams).filter(params => params.action === "fire_now");
    expect(requests.map(params => params.expected_session_ids)).toEqual([["sess-a", "sess-b"], ["sess-a", "sess-b"]]);
  });

  it("접수 응답을 잃은 요청이면 취소가 끝나기 전엔 '처리 중', 끝난 뒤엔 '결과를 확인할 수 없음'으로 안내하고 안내를 닫기 전에는 다시 보내지 않는다", async () => {
    const h = await open({ loseReply: true });
    await h.sendFirstTerminal();
    expect(h.notices()).toContain(t("automation.recovery.pending"));
    await h.press(t("automation.list.pause"));
    // 취소로 끝나는 중인 대상의 영수증은 아직 보류 중이다.
    expect(h.notices()).toContain(t("automation.recovery.pending"));

    h.daemon.finish("sess-b", "cancelled");
    await h.refresh();
    // 보냄과 취소가 섞였다 — "입력하지 않았습니다"라고 단정할 수 없어 결과 확인 안내를 남긴다.
    expect(h.notices()).toContain(t("automation.recovery.unconfirmed"));
    expect(h.notices()).not.toContain("다시 보내지 않아도 됩니다");

    await h.press(t("automation.list.resume"));
    expect(h.send()?.disabled).toBe(true);
    await h.press(t("automation.recovery.dismiss"));
    expect(h.send()?.disabled).toBe(false);
    expect(h.actions()).toEqual(["fire_now", "pause", "resume"]);
  });
});

describe("취소가 끝나기 전에 재개한 대상", () => {
  it("버려진 작업이 끝날 때까지 'AI 작성 취소 중'으로 보이고, 풀린 뒤 새 작업은 다시 '쓰는 중'으로 보인다", async () => {
    const h = await open();
    await h.sendFirstTerminal();
    await h.press(t("automation.list.pause"));
    expect(h.row("sess-b")).toContain(t("automation.target.cancelling"));

    await h.press(t("automation.list.resume"));
    // 재개 응답: 규칙은 활성, 터미널 b는 아직 in_flight이고 이유는 지워졌다.
    expect(h.daemon.rule.status).toBe("active");
    expect(h.daemon.rule.targets[1]).toMatchObject({ in_flight: true, reason_code: null });
    expect(h.row("sess-b")).toContain(t("automation.target.cancelling"));
    expect(h.row("sess-b")).not.toContain("AI가 다음 지시를 쓰는 중");
    expect(h.hint()).toBe(t("automation.list.waitForTargets"));

    h.daemon.finish("sess-b", "cancelled");
    await h.refresh();
    expect(h.row("sess-b")).not.toContain(t("automation.target.cancelling"));
    expect(h.row("sess-b")).toContain("감시 중");
    expect(h.send()?.disabled).toBe(false);

    // 풀린 뒤 시작된 새 작성은 취소 중이 아니다.
    await h.press(t("automation.list.fireNow"));
    h.daemon.tick();
    await h.refresh();
    expect(h.row("sess-b")).toContain(t("automation.reason.ai-writing"));
    expect(h.row("sess-b")).not.toContain(t("automation.target.cancelling"));
  });

  it("대조: 멈춘 적 없는 활성 규칙의 쓰기 중인 대상에는 취소 안내를 붙이지 않는다", async () => {
    const h = await open();
    await h.press(t("automation.list.fireNow"));
    h.daemon.tick();
    await h.refresh();
    expect(h.row("sess-b")).toContain(t("automation.reason.ai-writing"));
    expect(h.row("sess-b")).not.toContain(t("automation.target.cancelling"));
  });

  it("조회 사이에 버려진 작업이 끝나고 같은 터미널에서 새 작업(승인 메뉴 자동 응답)이 시작되면 '취소 중'으로 보이지 않는다", async () => {
    const h = await open();
    await h.sendFirstTerminal();
    await h.press(t("automation.list.pause"));
    await h.press(t("automation.list.resume"));
    expect(h.row("sess-b")).toContain(t("automation.target.cancelling"));

    // 다음 조회 전에: 버려진 작업이 끝나고(기록 없음) 다음 틱이 승인 메뉴에 답한다(시작이 기록에 남는다).
    // 목록에는 여전히 "in_flight인데 이유 없음"으로 온다.
    h.daemon.finish("sess-b", "cancelled");
    h.daemon.approveOnly("sess-b");
    await h.refresh();
    expect(h.daemon.rule.targets[1]).toMatchObject({ in_flight: true, reason_code: null });
    expect(h.row("sess-b")).not.toContain(t("automation.target.cancelling"));
  });

  it("대조: 취소로 끝나는 동안 다른 터미널에서 새 작업이 시작돼도 그 터미널은 계속 '취소 중'으로 보인다", async () => {
    const h = await open();
    await h.sendFirstTerminal();
    await h.press(t("automation.list.pause"));
    await h.press(t("automation.list.resume"));
    h.daemon.approveOnly("sess-a");
    await h.refresh();
    expect(h.row("sess-b")).toContain(t("automation.target.cancelling"));
    expect(h.row("sess-a")).not.toContain(t("automation.target.cancelling"));
  });

  it("대조: 목록 응답에 기록이 실리지 않으면 아무것도 달라지지 않은 것으로 보고 계속 '취소 중'으로 보인다", async () => {
    const h = await open();
    await h.sendFirstTerminal();
    h.daemon.held("sess-b");
    await h.refresh();
    await h.press(t("automation.list.pause"));
    await h.press(t("automation.list.resume"));
    h.daemon.omitHistory = true;
    await h.refresh();
    expect(h.row("sess-b")).toContain(t("automation.target.cancelling"));
  });
});
