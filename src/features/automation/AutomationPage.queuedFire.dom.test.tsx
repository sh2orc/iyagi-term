/**
 * 앞선 "지금 보내기"가 데몬에 접수된 채 기다리는 터미널 — happy-dom(*.dom.test.tsx).
 *
 * 접수된 터미널에는 수동 실행 영수증(manual_fire)이 pending으로 남는다. 데몬은 그 터미널을 이미 예약하고
 * 있어서 새 요청의 대상 목록에서 빼며, 섞여 오면 "전송 대상이 바뀌었다"고 거절한다. 화면도 같은 대상만
 * 골라 보내는지, 다른 터미널 한 때문에 요청 전체가 거절되지 않는지를 고정한다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutomationFireStatus } from "../../generated/AutomationFireStatus";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { useScheduleStore } from "../schedule/scheduleStore";
import { MockDaemonClient } from "../daemon/mockClient";
import { makeLeaf } from "../terminal/splitTree";
import { useAutomationStore } from "./automationStore";
import { canFireTargetNow } from "./automationSpec";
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

const receipt = (status: AutomationFireStatus) => ({ request_id: "earlier", target_count: 2, status });
const idle = (session_id: string): Target => ({ session_id, phase: "watching", fires: 0 });
/** 앞선 "지금 보내기"가 접수되어 데몬의 다음 틱을 기다리는 터미널. */
const queued = (session_id: string): Target => ({ ...idle(session_id), manual_fire: receipt("pending") });

/** 설정 버전을 아는 데몬의 FULL ACCESS AI 작성 규칙 — 터미널 a·b가 대상이다. */
function writerRule(targets: Target[]): AutomationRule {
  return {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1,
    spec: {
      name: "nudge", target: { kind: "sessions", session_ids: ["sess-a", "sess-b"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true, writer: { goal: "검토" },
    },
    targets, rule_revision: "rev1", execution_revision: "1",
  } as unknown as AutomationRule;
}

async function render(targets: Target[]) {
  const rule = writerRule(targets);
  // 데몬처럼: 요청에 실린 터미널만 접수한다(접수된 터미널에는 pending 영수증이 생긴다). 그 상태가 다음 조회에 보인다.
  const automationUpdate = vi.fn(async (params: AutomationUpdateParams) => {
    // 설정 버전을 아는 규칙에는 화면이 반드시 요청 ID와 대상 목록을 실어 보낸다.
    const requestId = params.request_id;
    const sent = params.expected_session_ids;
    if (!requestId || !sent) throw new Error("fire_now without a request id or target list");
    rule.targets = rule.targets.map(target => sent.includes(target.session_id) ? { ...target,
      manual_fire: { request_id: requestId, status: "pending" as const, target_count: sent.length } } : target);
    return structuredClone(rule);
  });
  const client = {
    automationList: async () => ({ rules: [structuredClone(rule)], history: [] }),
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null }),
    automationUpdate,
  } as unknown as AutomationPageClient;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
  const send = [...container.querySelectorAll("button")]
    .find(item => item.textContent?.trim() === t("automation.list.fireNow"));
  expect(send, "지금 보내기 단추").toBeTruthy();
  return { el: container, automationUpdate, send: send!, rule, client };
}

async function press(send: HTMLElement): Promise<void> {
  await act(async () => { send.click(); });
  for (let i = 0; i < 6; i += 1) await act(async () => { await Promise.resolve(); });
}

const sentTo = (automationUpdate: ReturnType<typeof vi.fn>) =>
  automationUpdate.mock.calls.map(call => (call[0] as AutomationUpdateParams).expected_session_ids);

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

describe("canFireTargetNow", () => {
  it("접수가 아직 처리 전(pending)인 터미널은 데몬이 이미 예약했으므로 새 지금 보내기에서 뺀다", () => {
    expect(canFireTargetNow(queued("sess-a"))).toBe(false);
    expect(canFireTargetNow({ ...queued("sess-a"), in_flight: true })).toBe(false);
  });

  it.each<AutomationFireStatus>(["completed", "cancelled", "failed", "unconfirmed"])(
    "접수가 %s로 끝난 터미널은 다시 보낼 수 있다", status => {
      expect(canFireTargetNow({ ...idle("sess-a"), manual_fire: receipt(status) })).toBe(true);
    });

  it("영수증이 없는 터미널(옛 데몬)은 그대로 보낼 수 있다", () => {
    expect(canFireTargetNow(idle("sess-a"))).toBe(true);
    expect(canFireTargetNow({ ...idle("sess-a"), manual_fire: null } as unknown as Target)).toBe(true);
  });
});

describe("지금 보내기와 데몬에 접수된 터미널", () => {
  it("접수 대기 중인 터미널은 빼고 나머지 터미널만 보낸다 — 한 터미널 때문에 요청 전체가 거절되지 않는다", async () => {
    const { el, automationUpdate, send } = await render([queued("sess-a"), idle("sess-b")]);
    expect(send.disabled).toBe(false);
    await press(send);
    expect(automationUpdate).toHaveBeenCalledTimes(1);
    expect(automationUpdate.mock.calls[0][0]).toMatchObject({ rule_id: "r-1", action: "fire_now", expected_session_ids: ["sess-b"] });
    expect(el.querySelector(".automation-rule [role=alert]")).toBeNull();
  });

  it("모든 터미널이 접수 대기면 지금 보내기를 누를 수 없다", async () => {
    const { automationUpdate, send } = await render([queued("sess-a"), queued("sess-b")]);
    expect(send.disabled).toBe(true);
    await press(send);
    expect(automationUpdate).not.toHaveBeenCalled();
  });

  it.each<AutomationFireStatus>(["completed", "cancelled", "failed", "unconfirmed"])(
    "접수가 %s로 끝났으면 그 터미널도 다시 보낸다", async status => {
      const settled: Target = { ...idle("sess-a"), manual_fire: receipt(status) };
      const { automationUpdate, send } = await render([settled, idle("sess-b")]);
      await press(send);
      expect(sentTo(automationUpdate)).toEqual([["sess-a", "sess-b"]]);
    });

  it("방금 접수한 터미널이 목록에 pending으로 나타나면 다음 지금 보내기는 그 터미널을 다시 보내지 않는다", async () => {
    const { automationUpdate, send } = await render([idle("sess-a"), idle("sess-b")]);
    await press(send);
    expect(sentTo(automationUpdate)).toEqual([["sess-a", "sess-b"]]);
    // 접수 응답·다음 조회: 두 터미널 모두 아직 데몬의 다음 틱을 기다린다.
    const receiptNow = useAutomationStore.getState().rules[0].targets.map(target => target.manual_fire?.status);
    expect(receiptNow).toEqual(["pending", "pending"]);
    expect(send.disabled).toBe(true);
    await press(send);
    expect(automationUpdate).toHaveBeenCalledTimes(1);
  });

  it("AI 입력이 한 터미널에서만 완료됐을 때 지금 보내기를 연타해도 완료한 터미널에 다시 요청하지 않는다", async () => {
    const { automationUpdate, send, rule, client } = await render([idle("sess-a"), idle("sess-b")]);
    await press(send);
    const complete = async (sessionId: string) => {
      const target = rule.targets.find(item => item.session_id === sessionId)!;
      target.manual_fire!.status = "completed";
      target.fires++;
      await act(async () => { await useAutomationStore.getState().refresh(client); });
    };

    // 한 요청에서 A는 전송을 마쳤고 B는 접수됐지만 아직 작성을 시작하지 않았다.
    await complete("sess-a");
    await act(async () => { send.click(); send.click(); send.click(); });
    expect(sentTo(automationUpdate)).toEqual([["sess-a", "sess-b"]]);
    expect(send.disabled).toBe(true);
    expect(document.getElementById(send.getAttribute("aria-describedby")!)?.textContent)
      .toBe(t("automation.list.waitForTargets"));

    await complete("sess-b");
    expect(send.disabled).toBe(false);
    await press(send);
    expect(sentTo(automationUpdate)).toEqual([["sess-a", "sess-b"], ["sess-a", "sess-b"]]);
  });
});

describe("데몬과 같은 거절(모의 데몬)", () => {
  it("접수 대기 중인 터미널을 실은 요청은 '전송 대상이 바뀌었다'로 거절되고, 그 터미널을 빼면 접수된다", async () => {
    const daemon = new MockDaemonClient({ resourceIntervalMs: 0 });
    try {
      daemon.seedAutomationRules([writerRule([queued("sess-a"), idle("sess-b")])]);
      const request = { rule_id: "r-1", action: "fire_now" as const, expected_rule_revision: "rev1" };
      await expect(daemon.automationUpdate({ ...request, request_id: "later", expected_session_ids: ["sess-a", "sess-b"] }))
        .rejects.toMatchObject({ code: "REVISION_CONFLICT", details: { reason_code: "automation_targets_changed" } });
      const accepted = await daemon.automationUpdate({ ...request, request_id: "later-2", expected_session_ids: ["sess-b"] });
      expect(accepted.targets.map(target => [target.session_id, target.manual_fire?.status])).toEqual([
        ["sess-a", "pending"], ["sess-b", "completed"],
      ]);
    } finally {
      daemon.dispose?.();
    }
  });
});

