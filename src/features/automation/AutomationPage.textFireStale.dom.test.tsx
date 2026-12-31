/**
 * 한 글 규칙의 "지금 보내기"와 한 박자 늦은 목록 — happy-dom(*.dom.test.tsx).
 *
 * 규칙이 스스로 두 터미널에 보내는 중이다: 한 터미널은 이미 받았고 다른 터미널은 아직 쓰는 중이다. 그 소식(`fired`)이
 * 와서 목록을 다시 읽는 사이에 사람이 "지금 보내기"를 누르면, 화면은 두 터미널 모두 아직 받지 않은 것으로 알고 있다.
 * 가짜 데몬은 실제 데몬의 `fire_now`처럼 군다(`fire_now_targets`): 받을 터미널을 적지 않은 요청은 그 순간 받을 수
 * 있는 터미널에 보내고 — 그래서 이미 받은 터미널에만 같은 글이 한 번 더 갔다 — 적은 요청은 그 목록이 지금과 다르면
 * `automation_targets_changed`로 거절한다. 화면은 설정 버전이 없는 한 글 규칙에도 누를 때 본 터미널을 적어 보낸다.
 *
 * 두 터미널이 모두 받은 뒤에는 받을 수 있는 터미널이 누를 때와 같다. 그 틈은 규칙의 전송 세대가 막는다: 데몬이 목록에
 * `fire_generation`을 실으면 화면은 누를 때 본 값을 `expected_fire_generation`으로 돌려주고, 그 사이 규칙이 보냈으면
 * 데몬이 `automation_request_superseded`로 거절한다(`crates/iyagi-termd/src/automation/text_fire.rs`).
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
const A = "sess-a", B = "sess-b";
const idle = (session_id: string): Target => ({ session_id, phase: "watching", fires: 0 });

function pane(leafId: string): PaneMeta {
  return {
    leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, workloadId: `wl-${leafId}`,
    title: "zsh", terminalTitle: null, cwd: null, phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
  } as PaneMeta;
}

function daemon() {
  /** `generation`: 규칙의 전송 세대 — 세대를 모르는 이전 데몬은 null(목록에 싣지 않고 요청의 값도 보지 않는다). */
  const state = { targets: [idle(A), idle(B)], generation: null as number | null };
  /** 요청마다 실제로 글이 간 터미널. */
  const delivered: string[][] = [];
  const snapshot = (): AutomationRule => structuredClone({
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1,
    spec: {
      name: "nudge", target: { kind: "sessions", session_ids: [A, B] }, agents: [],
      trigger: { kind: "every", interval_ms: 3_600_000 }, text: "계속", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true,
    },
    targets: state.targets,
    ...(state.generation != null ? { fire_generation: String(state.generation) } : {}),
  } as unknown as AutomationRule);
  const automationUpdate = vi.fn(async (params: AutomationUpdateParams) => {
    const ready = state.targets.filter(canFireTargetNow).map(target => target.session_id);
    // 세대를 먼저, 예약과 같은 자리에서 견준다.
    if (state.generation != null && params.expected_fire_generation != null &&
        params.expected_fire_generation !== String(state.generation)) {
      throw new RpcClientError("REVISION_CONFLICT", "this rule sent or changed after the request was made", false,
        { reason_code: "automation_request_superseded" });
    }
    const named = params.expected_session_ids;
    if (named && (named.length !== ready.length || ready.some(id => !named.includes(id)))) {
      throw new RpcClientError("REVISION_CONFLICT", "automation target sessions changed", false, { reason_code: "automation_targets_changed" });
    }
    delivered.push(ready);
    return snapshot();
  });
  /** 다시 읽는 목록을 붙잡아 둔다 — 풀면 그때의 데몬 상태가 온다. */
  let held: Promise<void> | null = null;
  const client = {
    automationList: async () => {
      await held;
      return { rules: [snapshot()], history: [] };
    },
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null }),
    automationUpdate,
  } as unknown as AutomationPageClient;
  const hold = () => {
    let release = () => {};
    held = new Promise<void>(resolve => { release = resolve; });
    return () => { held = null; release(); };
  };
  return { state, delivered, automationUpdate, client, hold };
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

const sendButton = (el: HTMLElement) =>
  [...el.querySelectorAll("button")].find(item => item.textContent?.trim() === t("automation.list.fireNow"));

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
  useWorkbenchStore.setState({ tabs: [], panes: {}, page: "terminal", toast: null });
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null, draft: null });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  vi.unstubAllGlobals();
});

describe("한 글 규칙의 지금 보내기와 늦은 목록", () => {
  it("받은 터미널의 소식을 읽는 사이에 눌러도 그 터미널에 같은 글을 다시 보내지 않는다", async () => {
    const d = daemon();
    const el = await render(d.client);
    expect(sendButton(el)?.disabled, "두 터미널 모두 받기 전").toBe(false);

    // 규칙이 스스로 두 터미널에 보냈다: A는 받았고 B는 아직 쓰는 중이다.
    d.state.targets = [{ ...idle(A), fires: 1 }, { ...idle(B), in_flight: true }];
    // 그 소식으로 목록을 다시 읽는 중이다(앱에서는 automation.changed가 이 조회를 부른다).
    const release = d.hold();
    void useAutomationStore.getState().refresh(d.client);
    await settle(2);

    const send = sendButton(el);
    expect(send?.disabled, "목록이 오기 전의 단추").toBe(false);
    await act(async () => { send!.click(); });
    await settle();
    release();
    await settle();

    // A는 이미 받았다 — 이 누름으로 A에만 같은 글이 한 번 더 가면 안 된다.
    expect(d.delivered).toEqual([]);
    expect(d.automationUpdate.mock.calls.map(([params]) => (params as AutomationUpdateParams).expected_session_ids)).toEqual([[A, B]]);
    expect(el.querySelector(".automation-rule [role=alert]")?.textContent ?? "")
      .toContain(t("automation.error.rejected.automation_targets_changed"));
  });

  it("목록이 최신이면 지금처럼 두 터미널에 한 번씩 보낸다", async () => {
    const d = daemon();
    const el = await render(d.client);
    await act(async () => { sendButton(el)!.click(); });
    await settle();
    expect(d.delivered).toEqual([[A, B]]);
    expect(el.querySelector(".automation-rule [role=alert]")).toBeNull();
    // 세대를 싣지 않는 이전 데몬에는 지금처럼 세대 없이 보낸다.
    expect(d.automationUpdate.mock.calls[0][0]).not.toHaveProperty("expected_fire_generation");
  });

  it("두 터미널이 모두 받은 뒤 늦은 목록으로 눌러도 다시 보내지 않고, 목록을 읽은 뒤의 누름은 새 실행으로 간다", async () => {
    const d = daemon();
    d.state.generation = 1;
    const el = await render(d.client);

    // 규칙이 스스로 두 터미널에 모두 보냈다 — 둘 다 다시 받을 수 있어 받을 터미널은 누를 때와 같다.
    d.state.targets = [{ ...idle(A), fires: 1 }, { ...idle(B), fires: 1 }];
    d.state.generation = 3;
    const release = d.hold();
    void useAutomationStore.getState().refresh(d.client);
    await settle(2);

    await act(async () => { sendButton(el)!.click(); });
    await settle();
    expect(d.delivered, "늦은 목록의 누름").toEqual([]);
    expect(d.automationUpdate.mock.calls[0][0]).toMatchObject({ expected_session_ids: [A, B], expected_fire_generation: "1" });
    expect(el.querySelector(".automation-rule [role=alert]")?.textContent ?? "")
      .toContain(t("automation.error.rejected.automation_request_superseded"));

    // 목록이 왔다: 두 터미널이 한 번씩 받은 것을 보고 누르는 것은 사람이 고른 새 실행이다.
    release();
    await settle();
    await act(async () => { sendButton(el)!.click(); });
    await settle();
    expect(d.delivered).toEqual([[A, B]]);
    expect(d.automationUpdate.mock.calls[1][0]).toMatchObject({ expected_fire_generation: "3" });
  });
});
