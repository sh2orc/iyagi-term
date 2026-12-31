/**
 * '지금 보내기'를 접수한 뒤 대상 터미널이 끝나면 — 데몬은 끝난 터미널에 보내지 않고 예약을 조용히 닫는다 —
 * 그 터미널에는 실행하지 못했다고 알린다. 보낸 터미널과 결과를 모르는 전송은 미실행으로 알리지 않는다.
 * 모든 터미널 규칙은 끝난 터미널의 대상을 목록에서 뺄 뿐이라, 이 창이 그 터미널의 종료를 본 때에만 알린다.
 */
import { afterEach, expect, it } from "vitest";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationRule } from "../../generated/AutomationRule";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { DaemonEvent } from "../daemon/client";
import { resetTransportFeedForTests } from "../daemon/transportFeed";
import { useNotificationStore } from "../notifications/notificationStore";
import { resetTerminalNamesForTests } from "../notifications/terminalNames";
import { makeLeaf } from "../terminal/splitTree";
import { invalidateRuleReads, startAutomationSync, useAutomationStore } from "./automationStore";

type Target = AutomationRule["targets"][number];
type Receipt = NonNullable<Target["manual_fire"]>;

const initialTabs = useWorkbenchStore.getState().tabs;
const receipt = (status: Receipt["status"]): Receipt => ({ request_id: "fire-1", target_count: 2, status });
const sent: Omit<Target, "session_id"> = { phase: "watching", fires: 1, manual_fire: receipt("completed") };
const waiting: Omit<Target, "session_id"> = { phase: "watching", fires: 0, manual_fire: receipt("pending") };
const closed: Omit<Target, "session_id"> = { phase: "done", fires: 0, reason_code: "session-exited", manual_fire: receipt("unconfirmed") };

/** 탭 "work"의 터미널 a·b를 고른 텍스트 규칙. `a`가 null이면 터미널 a의 대상이 목록에 없다. */
function rule(a: Omit<Target, "session_id"> | null, b: Omit<Target, "session_id"> = sent, kind: "sessions" | "all" = "sessions"): AutomationRule {
  return {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1,
    spec: { name: "nudge", target: kind === "all" ? { kind } : { kind, session_ids: ["sess-a", "sess-b"] }, text: "make test", submit: true,
      trigger: { kind: "every", interval_ms: 60_000 } },
    targets: [...(a ? [{ session_id: "sess-a", ...a }] : []), { session_id: "sess-b", ...b }],
  } as unknown as AutomationRule;
}
/** 같은 터미널들을 보는 모든 터미널 규칙. */
const all = (a: Omit<Target, "session_id"> | null, b = sent) => rule(a, b, "all");

function harness(first: AutomationRule) {
  let listener: ((event: DaemonEvent) => void) | null = null;
  const daemon = { rule: first, history: [] as AutomationChangedPayload[] };
  // 데몬처럼 규칙과 기록(새것이 앞)을 한 번에 읽어 준다.
  const read = () => structuredClone({ rules: [daemon.rule], history: daemon.history, history_total: daemon.history.length });
  let held: (() => void)[] | null = null;
  const client = {
    events: { subscribe(current: (event: DaemonEvent) => void) { listener = current; return { dispose: () => undefined }; } },
    automationList: () => new Promise(resolve => {
      const answer = () => resolve(read());
      if (held) held.push(answer);
      else answer();
    }),
  } as unknown as Parameters<typeof startAutomationSync>[0];
  let at = 1_800_000_000_000;
  const record = (payload: Partial<AutomationChangedPayload>) => {
    const entry = { rule_id: "r-1", name: "nudge", at_ms: (at += 60_000), ...payload } as AutomationChangedPayload;
    daemon.history.unshift(entry);
    return entry;
  };
  return {
    client,
    /** 데몬의 상태를 바꾸고 그 변화들을 기록에 남긴 뒤 이벤트로 알린다 — 변화가 여럿이어도 다음 조회 하나에 합쳐진다. */
    change(next: AutomationRule, ...payloads: Partial<AutomationChangedPayload>[]) {
      daemon.rule = next;
      for (const entry of payloads.map(record)) listener?.({ kind: "automation.changed", payload: entry } as DaemonEvent);
    },
    /** 터미널이 끝났다고 알린다. */
    exit(sessionId: string) {
      listener?.({ kind: "session.exited", payload: { session_id: sessionId, exit_code: 1 } } as DaemonEvent);
    },
    /** 떠 있던 조회에 지금의 데몬 상태로 답한다. `holding`이면 그 뒤의 조회를 붙잡아 둔다. */
    answer(holding: boolean) {
      const waiting = held ?? [];
      held = holding ? [] : null;
      for (const reply of waiting) reply();
    },
  };
}

/** 조회 약속과 그 뒤처리까지 다 돌게 한다. */
async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function twoTerminals(): void {
  const pane = (leafId: string) => ({ leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, title: "zsh", phase: "live" }) as unknown as PaneMeta;
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "work",
      root: { kind: "split", id: "split-1", axis: "row", ratio: 0.5, first: makeLeaf("a", "view-a"), second: makeLeaf("b", "view-b") } }],
    panes: { a: pane("a"), b: pane("b") },
    toast: null,
  });
}

const notices = () => useNotificationStore.getState().items.map(item => [item.title, item.automationChange, item.detail, item.sessionId]);
/** 그 전송에 대해 쌓인 알림 — 실제 실패("failed")와 미실행("not_run"). 다른 터미널의 보냄 같은 것은 뺀다. */
const problems = () => notices().filter(([, change]) => change === "failed" || change === "not_run");
const toast = () => useWorkbenchStore.getState().toast;
const unsent = "터미널이 끝나 예약한 ‘지금 보내기’를 실행하지 못했습니다";
const targetDone = { change: "target_done", session_id: "sess-a", reason_code: "session-exited" } as const;

afterEach(() => {
  useAutomationStore.setState({ rules: [], reviewRequests: [], history: [], loaded: false, unsupported: false, error: null });
  useNotificationStore.setState({ items: [], panelOpen: false });
  useWorkbenchStore.setState({ toast: null, panes: {}, tabs: initialTabs });
  useI18nStore.setState({ language: "ko" });
  resetTerminalNamesForTests();
  resetTransportFeedForTests();
});

it("예약만 된 터미널이 끝나면 그 터미널에는 실행하지 못했다고 한 번 알린다", async () => {
  twoTerminals();
  const h = harness(rule(waiting));
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    expect(notices()).toEqual([]);
    h.change(rule(closed), targetDone);
    // 터미널이 끝났다는 변화 자체는 전처럼 조용하다 — 목록을 읽은 뒤에 예약의 결과로 알린다.
    expect(toast()).toBeNull();
    await settle();
    expect(t("automation.reason.fire-session-exited")).toBe(unsent);
    expect(toast()).toBe(`자동 입력 미실행: nudge · work · zsh #1 — ${unsent}`);
    expect(notices()).toEqual([["nudge · work · zsh #1", "not_run", unsent, "sess-a"]]);

    // 같은 상태를 다시 읽거나 다른 변화가 와도 되풀이하지 않는다.
    useWorkbenchStore.setState({ toast: null });
    h.change(rule(closed, { ...sent, fires: 2 }), { change: "fired", session_id: "sess-b" });
    await settle();
    expect(toast()).toBeNull();
    expect(notices()).toHaveLength(1);
  } finally {
    stop();
  }
});

it.each<[string, Omit<Target, "session_id">, Omit<Target, "session_id">]>([
  ["보낸 뒤 끝난 터미널은", waiting, { phase: "done", fires: 1, reason_code: "session-exited", manual_fire: receipt("completed") }],
  // 실행 중 끝나 결과를 모르는 전송 — 그 결과는 대상이 닫히기 전에 먼저 확정돼 읽혔다.
  ["결과를 모르는 전송은", { phase: "watching", fires: 0, reason_code: "submit-timeout", manual_fire: receipt("unconfirmed") }, closed],
])("%s 미실행으로 알리지 않는다", async (_name, before, after) => {
  twoTerminals();
  const h = harness(rule(before));
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    h.change(rule(after), targetDone);
    await settle();
    expect(toast()).toBeNull();
    expect(notices()).toEqual([]);
  } finally {
    stop();
  }
});

it("앱을 열었을 때 이미 닫혀 있던 예약은 새 알림으로 쏟지 않는다", async () => {
  twoTerminals();
  const h = harness(rule(closed));
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    expect(toast()).toBeNull();
    expect(notices()).toEqual([]);
  } finally {
    stop();
  }
});

const timedOut = "2초 동안 터미널 응답을 확인하지 못해 Enter를 보내지 않았습니다";
const submitTimeout = { change: "failed", session_id: "sess-a", reason_code: "submit-timeout" } as const;
const bFired = { change: "fired", session_id: "sess-b" } as const;

it("쓰다가 결과를 모르게 된 전송은 그 결과와 대상 닫힘이 한 번의 조회에 합쳐져도 미실행으로 알리지 않는다", async () => {
  twoTerminals();
  const h = harness(rule(waiting));
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    // 데몬: 쓰는 중에 터미널이 끝났다 → 결과를 모르는 채로 영수증을 확정하고 실패를 기록한 뒤, 다음 틱에 대상을 닫는다.
    // 이 창은 그 사이의 목록을 읽지 못했다 — 읽은 상태는 실행하지 않은 예약이 닫힌 것과 똑같다.
    h.change(rule(closed), submitTimeout, targetDone);
    await settle();
    expect(useAutomationStore.getState().rules[0].targets[0]).toMatchObject(closed);
    expect(notices()).toEqual([["nudge · work · zsh #1", "failed", timedOut, "sess-a"]]);
    expect(toast()).toBe(`자동 입력 실패: nudge · work · zsh #1 — ${timedOut}`);
  } finally {
    stop();
  }
});

it("모든 터미널 규칙에서 예약된 터미널이 끝나 목록에서 빠지면 실행하지 못했다고 한 번 알린다", async () => {
  twoTerminals();
  const h = harness(all(waiting, waiting));
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    h.exit("sess-a");
    // 데몬은 끝난 터미널의 대상을 아무 기록 없이 뺀다 — 다른 터미널의 전송으로 목록을 다시 읽는다.
    h.change(all(null), bFired);
    await settle();
    expect(toast()).toBe(`자동 입력 미실행: nudge · work · zsh #1 — ${unsent}`);
    expect(problems()).toEqual([["nudge · work · zsh #1", "not_run", unsent, "sess-a"]]);

    useWorkbenchStore.setState({ toast: null });
    h.change(all(null, { ...sent, fires: 2 }), bFired);
    await settle();
    expect(problems()).toHaveLength(1);
  } finally {
    stop();
  }
});

it.each<[string, boolean, Partial<AutomationChangedPayload>[], unknown[]]>([
  // 살아 있는 터미널이 조건을 벗어나 빠진 것일 수 있다 — 데몬은 예약째 맡아 두었다가 돌아오면 보낸다.
  ["터미널이 끝난 것을 보지 못했으면", false, [bFired], []],
  ["쓰다가 결과를 모르게 된 전송이면", true, [submitTimeout, bFired], [["nudge · work · zsh #1", "failed", timedOut, "sess-a"]]],
])("모든 터미널 규칙에서 목록에서 빠진 예약이 %s 미실행으로 알리지 않는다", async (_name, exited, changes, failures) => {
  twoTerminals();
  const h = harness(all(waiting, waiting));
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    if (exited) h.exit("sess-a");
    h.change(all(null), ...changes);
    await settle();
    expect(useAutomationStore.getState().rules[0].targets.map(target => target.session_id)).toEqual(["sess-b"]);
    expect(problems()).toEqual(failures);
  } finally {
    stop();
  }
});

it("이 창이 먼저 확인한 규칙을 남기는 조회에서도 그 응답의 기록은 그 응답의 규칙과 짝지어 본다", async () => {
  twoTerminals();
  const unknown: Omit<Target, "session_id"> = { phase: "watching", fires: 0, reason_code: "submit-timeout", manual_fire: receipt("unconfirmed") };
  const h = harness(rule(waiting));
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    h.answer(true);
    h.change(rule(waiting), bFired);
    // 다른 창의 알림으로 이 규칙을 확인했다 — 그 전에 시작한 조회로는 저장된 규칙을 바꾸지 않는다.
    invalidateRuleReads(h.client, new Set(["r-1"]));
    h.change(rule(unknown), submitTimeout);
    h.answer(true);
    await settle();
    // 저장된 규칙은 아직 접수 상태인데 기록은 이미 그 결과를 담았다.
    const stored = useAutomationStore.getState();
    expect(stored.rules[0].targets[0].manual_fire?.status).toBe("pending");
    expect(stored.history.map(entry => entry.reason_code)).toContain("submit-timeout");

    h.change(rule(closed), targetDone);
    h.answer(false);
    await settle();
    expect(useAutomationStore.getState().rules[0].targets[0]).toMatchObject(closed);
    expect(problems()).toEqual([["nudge · work · zsh #1", "failed", timedOut, "sess-a"]]);
  } finally {
    stop();
  }
});

it("목록이 아닌 응답으로 규칙만 먼저 바뀐 때에는 판단하지 않고, 기록을 함께 읽은 목록에서 판단한다", async () => {
  twoTerminals();
  const h = harness(rule(waiting));
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    // 멈춤 같은 요청의 응답은 규칙 하나만 새로 준다 — 그 전송의 결과 기록은 아직 읽지 않았다.
    useAutomationStore.setState({ rules: [rule(closed)] });
    expect(notices()).toEqual([]);
    h.change(rule(closed), submitTimeout, targetDone);
    await settle();
    expect(problems()).toEqual([["nudge · work · zsh #1", "failed", timedOut, "sess-a"]]);
  } finally {
    stop();
  }
});

// 미실행을 스스로 기록하는 데몬(not_run.rs): 영수증은 `not_run`, 그 터미널의 기록은 `target_done` · `fire-…`이다.
const notRun: Omit<Target, "session_id"> = { phase: "done", fires: 0, reason_code: "session-exited", manual_fire: receipt("not_run") };
const recorded = (reason_code: string) => ({ change: "target_done", session_id: "sess-a", reason_code, event_id: `ev-${reason_code}` }) as const;

it.each<[string, AutomationRule, AutomationRule, boolean, Partial<AutomationChangedPayload>[], string]>([
  ["고른 터미널이 끝나", rule(waiting), rule(notRun), true, [recorded("fire-session-exited"), targetDone], unsent],
  ["모든 터미널 규칙의 터미널이 끝나", all(waiting, waiting), all(null), true, [recorded("fire-session-exited")], unsent],
  ["살아 있는 터미널이 대상에서 빠져", all(waiting, waiting), all(null), false, [recorded("fire-target-excluded")],
    "터미널이 규칙의 대상에서 빠져 예약한 ‘지금 보내기’를 실행하지 못했습니다"],
  ["그 터미널에서 규칙이 먼저 끝나", rule(waiting), rule({ ...notRun, reason_code: "stop-phrase" }), false,
    [recorded("fire-target-done"), { ...targetDone, reason_code: "stop-phrase" }],
    "이 터미널에서 규칙이 끝나 예약한 ‘지금 보내기’를 실행하지 못했습니다"],
])("데몬이 %s 실행하지 못한 예약을 기록하면 그 기록 하나로 알린다", async (_name, before, after, ended, records, text) => {
  twoTerminals();
  const h = harness(before);
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    if (ended) h.exit("sess-a");
    h.change(after, ...records);
    await settle();
    expect(toast()).toBe(`자동 입력 미실행: nudge · work · zsh #1 — ${text}`);
    // 목록을 다시 읽은 뒤에도 이 창의 추정(unsentFire.ts)이 같은 예약을 겹쳐 알리지 않는다.
    expect(notices()).toEqual([["nudge · work · zsh #1", "not_run", text, "sess-a"]]);
  } finally {
    stop();
  }
});

// 데몬은 마지막 대상을 닫은 그 틱에 규칙 끝도 알린다 — 세 기록의 시각이 같다.
const TICK = 1_900_000_000_000;
const sentThenExited: Omit<Target, "session_id"> = { phase: "done", fires: 1, reason_code: "session-exited", manual_fire: receipt("completed") };
const ruleEnded = { ...rule(notRun, sentThenExited), status: "ended", ended_reason: "sessions-exited" } as AutomationRule;
const ended = { change: "ended", session_id: null, reason_code: "sessions-exited", event_id: "ev-ended" } as const;
const endedText = "자동 입력 끝: nudge — 고른 터미널이 모두 끝났습니다";

it("마지막 터미널이 끝나 규칙까지 끝나도 규칙 끝 안내가 미실행 토스트를 덮지 않는다", async () => {
  twoTerminals();
  const h = harness(rule(waiting, sentThenExited));
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    h.exit("sess-a");
    h.change(ruleEnded, { ...recorded("fire-session-exited"), at_ms: TICK }, { ...targetDone, at_ms: TICK }, { ...ended, at_ms: TICK });
    await settle();
    expect(toast()).toBe(`자동 입력 미실행: nudge · work · zsh #1 — ${unsent}`);
    // 규칙 끝은 알림 센터에 그대로 남는다.
    expect(notices().map(([title, change]) => `${title} / ${change}`).sort()).toEqual(["nudge / ended", "nudge · work · zsh #1 / not_run"]);
  } finally {
    stop();
  }
});

it("미실행을 알린 뒤 다른 틱에 끝난 규칙의 안내는 전처럼 토스트로 보인다", async () => {
  twoTerminals();
  const h = harness(rule(waiting));
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    h.exit("sess-a");
    h.change(rule(notRun), { ...recorded("fire-session-exited"), at_ms: TICK }, { ...targetDone, at_ms: TICK });
    await settle();
    expect(toast()).toBe(`자동 입력 미실행: nudge · work · zsh #1 — ${unsent}`);
    h.change(ruleEnded, { ...ended, at_ms: TICK + 5_000 });
    await settle();
    expect(toast()).toBe(endedText);
  } finally {
    stop();
  }
});

it("실행하지 못한 예약만 덮지 않는다 — 다른 실패 뒤에 같은 틱으로 온 규칙 끝은 전처럼 보인다", async () => {
  twoTerminals();
  const h = harness(rule(waiting, sentThenExited));
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    h.change(ruleEnded, { ...submitTimeout, at_ms: TICK }, { ...targetDone, at_ms: TICK }, { ...ended, at_ms: TICK });
    await settle();
    expect(toast()).toBe(endedText);
  } finally {
    stop();
  }
});

it("다른 규칙이 같은 틱에 끝난 안내는 전처럼 토스트로 보인다", async () => {
  twoTerminals();
  const h = harness(rule(waiting));
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    h.exit("sess-a");
    h.change(rule(notRun), { ...recorded("fire-session-exited"), at_ms: TICK }, { ...targetDone, at_ms: TICK },
      { ...ended, rule_id: "r-2", name: "other", event_id: "ev-other", at_ms: TICK });
    await settle();
    expect(toast()).toBe("자동 입력 끝: other — 고른 터미널이 모두 끝났습니다");
  } finally {
    stop();
  }
});
