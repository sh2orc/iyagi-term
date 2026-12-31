/**
 * 터미널이 끝나기 전과 뒤의 알림 이름.
 *
 * 같은 탭·같은 제목의 터미널은 놓인 순서의 순번(#1, #2…)으로 부른다. 끝난 터미널은 닫기 전까지 그 자리에 남아
 * 있다(종료 표시와 "이어서 열기"). 살아 있는 터미널만 세면 한 터미널이 끝날 때 남은 터미널의 번호가 당겨져 이미
 * 쌓인 알림의 이름이 다른 터미널을 가리키고, 그 자리에서 이어서 열면 번호가 도로 밀린다. 끝난 터미널을 알리는
 * 이벤트는 종료 처리보다 늦게 오므로 그 터미널의 이름도 잃었다.
 */
import { afterEach, expect, it } from "vitest";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { DaemonEvent } from "../daemon/client";
import { resetTransportFeedForTests } from "../daemon/transportFeed";
import { useNotificationStore } from "../notifications/notificationStore";
import { makeLeaf } from "../terminal/splitTree";
import { liveTerminals, namedTerminals, terminalLabels } from "./automationForm";
import { startAutomationSync, useAutomationStore } from "./automationStore";

const initialTabs = useWorkbenchStore.getState().tabs;

function harness() {
  let listener: ((event: DaemonEvent) => void) | null = null;
  /** 데몬의 기록 — 이벤트로 오지 않은 변화를 여기에 넣으면 다음 조회가 알림으로 되살린다. */
  const history: Partial<AutomationChangedPayload>[] = [];
  const client = {
    events: { subscribe(current: (event: DaemonEvent) => void) { listener = current; return { dispose: () => undefined }; } },
    automationList: async () => ({ rules: [], history: [...history] }),
  } as unknown as Parameters<typeof startAutomationSync>[0];
  let at = 1_800_000_000_000;
  return {
    client,
    history,
    /** 터미널 하나의 변화 — 시각은 매번 다르다(같은 사건으로 묶이지 않는다). */
    emit: (payload: Partial<AutomationChangedPayload>) => listener?.({
      kind: "automation.changed", payload: { rule_id: "r-1", change: "paused", name: "driver", at_ms: (at += 60_000), ...payload },
    } as DaemonEvent),
  };
}

/** 조회 약속과 그 뒤처리까지 다 돌게 한다. */
async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

/** 탭 "work"에 제목이 모두 "claude"인 세 터미널 x·a·b(놓인 순서). */
function threeClaudes(): void {
  const pane = (leafId: string) => ({ leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, title: "claude", phase: "live" }) as unknown as PaneMeta;
  useWorkbenchStore.setState({
    tabs: [{
      kind: "terminal", id: "tab-1", title: "work",
      root: {
        kind: "split", id: "split-1", axis: "row", ratio: 0.5, first: makeLeaf("x", "view-x"),
        second: { kind: "split", id: "split-2", axis: "column", ratio: 0.5, first: makeLeaf("a", "view-a"), second: makeLeaf("b", "view-b") },
      },
    }],
    panes: { x: pane("x"), a: pane("a"), b: pane("b") },
    toast: null,
  });
}

const patchPane = (leafId: string, patch: Partial<PaneMeta>) =>
  useWorkbenchStore.setState((s) => ({ panes: { ...s.panes, [leafId]: { ...s.panes[leafId], ...patch } } }));
/** 알림 센터의 제목 — 온 순서대로. */
const titles = () => useNotificationStore.getState().items.map((item) => item.title).reverse();
const toast = () => useWorkbenchStore.getState().toast;
const approval = { change: "paused", reason_code: "ai-approval" } as const;
const ended = { change: "target_done", reason_code: "ai-session-ended" } as const;

afterEach(() => {
  useAutomationStore.setState({ rules: [], reviewRequests: [], history: [], loaded: false, unsupported: false, error: null });
  useNotificationStore.setState({ items: [], panelOpen: false });
  useWorkbenchStore.setState({ toast: null, panes: {}, tabs: initialTabs });
  useI18nStore.setState({ language: "ko" });
  resetTransportFeedForTests();
});

it("이름을 세는 목록은 끝났거나 연결에 실패한 터미널도 그 자리에 있는 동안 든다 — 대상은 살아 있는 것뿐이다", () => {
  threeClaudes();
  patchPane("x", { phase: "exited" });
  patchPane("a", { phase: "failed" });
  const { tabs, panes } = useWorkbenchStore.getState();
  expect(liveTerminals(tabs, panes).map((terminal) => terminal.sessionId)).toEqual(["sess-b"]);
  expect(namedTerminals(tabs, panes).map((terminal) => terminal.sessionId)).toEqual(["sess-x", "sess-a", "sess-b"]);
  expect(Object.fromEntries(terminalLabels(namedTerminals(tabs, panes)))).toEqual({
    "sess-x": "work · claude #1", "sess-a": "work · claude #2", "sess-b": "work · claude #3",
  });
  // 세션이 아직 없는(여는 중인) 자리는 부를 이름이 없다.
  patchPane("x", { sessionId: null, phase: "starting" });
  expect(namedTerminals(tabs, useWorkbenchStore.getState().panes).map((terminal) => terminal.sessionId)).toEqual(["sess-a", "sess-b"]);
});

it("같은 제목의 터미널이 끝나 자리에 남아 있어도, 그 자리에서 다시 열려도 다른 터미널의 알림 이름은 그대로다", async () => {
  useI18nStore.setState({ language: "ko" });
  threeClaudes();
  const h = harness();
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    h.emit({ ...approval, session_id: "sess-b" });
    await settle();
    expect(toast()).toBe(t("automation.toast.awaitApproval", { rule: "driver · work · claude #3" }));

    // x가 끝난다 — pane은 종료 표시와 함께 그 자리에 남는다. a·b의 이름은 바뀌지 않는다.
    patchPane("x", { phase: "exited" });
    h.emit({ ...approval, session_id: "sess-a" });
    h.emit({ ...approval, session_id: "sess-b" });
    await settle();
    // x를 그 자리에서 이어서 연다(새 세션). 번호가 도로 밀리지 않는다.
    patchPane("x", { sessionId: "sess-x2", phase: "live" });
    h.emit({ ...approval, session_id: "sess-a" });
    h.emit({ ...approval, session_id: "sess-x2" });
    await settle();

    expect(titles()).toEqual([
      "driver · work · claude #3",
      "driver · work · claude #2", "driver · work · claude #3",
      "driver · work · claude #2", "driver · work · claude #1",
    ]);
  } finally {
    stop();
  }
});

it.each([["종료 처리보다 먼저 온", false], ["종료 처리보다 늦게 온", true]] as const)(
  "%s 종료 알림도 끝난 터미널을 같은 이름으로 부른다", async (_order, exitedFirst) => {
    useI18nStore.setState({ language: "ko" });
    threeClaudes();
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      if (exitedFirst) patchPane("x", { phase: "exited" });
      h.emit({ ...ended, session_id: "sess-x" });
      await settle();
      const rule = "driver · work · claude #1";
      expect(toast()).toBe(t("automation.toast.targetStopped", { rule, reason: t("automation.reason.ai-session-ended") }));
      // 끝난 터미널로는 갈 수 없다 — 누르면 규칙 화면으로 간다.
      expect(useNotificationStore.getState().items.map((item) => [item.title, item.sessionId])).toEqual([[rule, null]]);
    } finally {
      stop();
    }
  });

it("닫아서 자리에서 사라진 터미널은 세지 않는다 — 뒤늦게 온 그 터미널의 알림은 빠지기 직전의 이름에 닫힘 표시를 붙인다", async () => {
  useI18nStore.setState({ language: "ko" });
  threeClaudes();
  const h = harness();
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    h.emit({ ...approval, session_id: "sess-a" });
    await settle();
    expect(titles()).toEqual(["driver · work · claude #2"]);

    useWorkbenchStore.getState().applyClose("x");
    h.emit({ ...approval, session_id: "sess-b" });
    // 사람이 터미널을 닫으면 데몬은 세션이 사라진 뒤에야 대상 종료를 알린다 — 그때는 화면에 그 터미널이 없다.
    h.emit({ ...ended, session_id: "sess-x" });
    await settle();
    const gone = t("terminal.closedName", { name: "work · claude #1" });
    expect(gone).toBe("work · claude #1 (닫힘)");
    expect(toast()).toBe(t("automation.toast.targetStopped", { rule: `driver · ${gone}`, reason: t("automation.reason.ai-session-ended") }));
    // 남은 터미널의 번호는 화면의 배치를 따라 당겨진다. 제목에 든 터미널을 기억해 알림 센터가 지금 이름으로 보인다.
    expect(useNotificationStore.getState().items.map((item) => [item.title, item.terminal]).reverse()).toEqual([
      ["driver · work · claude #2", { key: "sess-a", name: "work · claude #2" }],
      ["driver · work · claude #2", { key: "sess-b", name: "work · claude #2" }],
      // 닫힌 터미널의 이름은 더 바뀌지 않는다.
      [`driver · ${gone}`, undefined],
    ]);
    // 한 번도 놓인 적 없는 터미널의 변화는 전처럼 규칙 이름만 — 붙일 이름이 없다.
    h.emit({ ...approval, session_id: "sess-never" });
    await settle();
    expect(titles().at(-1)).toBe("driver");
  } finally {
    stop();
  }
});

it("여러 터미널의 일로 묶인 알림은 한 터미널을 가리키지 않는다", async () => {
  useI18nStore.setState({ language: "ko" });
  threeClaudes();
  const h = harness();
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    const auth = { change: "paused", reason_code: "ai-auth", at_ms: 1_800_000_000_000 } as const;
    h.emit({ ...auth, session_id: "sess-a" });
    await settle();
    expect(useNotificationStore.getState().items.map((item) => item.terminal)).toEqual([{ key: "sess-a", name: "work · claude #2" }]);
    h.emit({ ...auth, session_id: "sess-b" });
    await settle();
    expect(useNotificationStore.getState().items.map((item) => [item.title, item.sessionId, item.terminal])).toEqual([
      [`driver · ${t("automation.list.targetsCount", { n: 2 })}`, null, undefined],
    ]);
  } finally {
    stop();
  }
});

it("구독이 끊긴 동안의 변화를 기록에서 되살린 알림도 같은 이름으로 부르고 터미널을 기억한다", async () => {
  useI18nStore.setState({ language: "ko" });
  threeClaudes();
  const h = harness();
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    // b의 변화는 이벤트 없이 기록에만 있다 — a의 이벤트가 부른 조회가 그것을 알린다.
    h.history.push({ rule_id: "r-1", name: "driver", ...approval, session_id: "sess-b", at_ms: 1_799_999_000_000 });
    h.emit({ ...approval, session_id: "sess-a" });
    await settle();
    expect(useNotificationStore.getState().items.map((item) => [item.title, item.terminal]).sort()).toEqual([
      ["driver · work · claude #2", { key: "sess-a", name: "work · claude #2" }],
      ["driver · work · claude #3", { key: "sess-b", name: "work · claude #3" }],
    ]);
  } finally {
    stop();
  }
});
