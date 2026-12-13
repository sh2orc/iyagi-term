/**
 * 자동 입력 스토어·동기화: 구 데몬 감지, 겹친 조회, automation.changed → 목록 갱신 +
 * 사람이 볼 변화만 토스트·알림 센터로.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonEvent } from "../daemon/client";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationListResult } from "../../generated/AutomationListResult";
import type { AutomationRule } from "../../generated/AutomationRule";
import { useNotificationStore } from "../notifications/notificationStore";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { makeLeaf } from "../terminal/splitTree";
import { t } from "../../i18n";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import { BACKGROUND_REFRESH_MS, forgetFailureNotices, startAutomationSync, useAutomationStore } from "./automationStore";

const EMPTY: AutomationListResult = { rules: [], history: [] };

function harness(list: () => Promise<AutomationListResult> = () => Promise.resolve(EMPTY)) {
  let listener: ((event: DaemonEvent) => void) | null = null;
  let disposed = false;
  const automationList = vi.fn(list);
  const client = {
    events: {
      subscribe(l: (event: DaemonEvent) => void) {
        listener = l;
        return { dispose: () => (disposed = true) };
      },
    },
    automationList,
  } as unknown as Parameters<typeof startAutomationSync>[0];
  return {
    client,
    automationList,
    emit: (payload: Partial<AutomationChangedPayload>) =>
      listener?.({
        kind: "automation.changed",
        payload: { rule_id: "r-1", change: "fired", at_ms: 1_800_000_000_000, ...payload },
      } as DaemonEvent),
    disposed: () => disposed,
  };
}

/** 조회 약속과 그 뒤처리(finally)까지 다 돌게 한다. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

const initialTabs = useWorkbenchStore.getState().tabs;

afterEach(() => {
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null });
  useNotificationStore.setState({ items: [], panelOpen: false });
  useWorkbenchStore.setState({ toast: null, panes: {}, tabs: initialTabs });
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetTransportFeedForTests();
});

describe("useAutomationStore.refresh", () => {
  it("구 데몬의 '모르는 메서드'는 unsupported로 표시한다", async () => {
    const { client } = harness(() => Promise.reject(new Error('unknown method "automation.list"')));
    await useAutomationStore.getState().refresh(client);
    expect(useAutomationStore.getState()).toMatchObject({ loaded: true, unsupported: true, error: null });
  });

  it("다른 실패는 직전 목록을 남기고 오류만 적는다", async () => {
    const list = vi.fn()
      .mockResolvedValueOnce({ rules: [{ rule_id: "kept" }], history: [] })
      .mockRejectedValueOnce(new Error("socket closed"));
    const { client } = harness(list);
    await useAutomationStore.getState().refresh(client);
    await useAutomationStore.getState().refresh(client);
    expect(useAutomationStore.getState().rules).toHaveLength(1);
    expect(useAutomationStore.getState().error).toBe("socket closed");
  });

  it("겹친 조회의 늦은 응답은 새 응답을 덮지 않는다", async () => {
    let resolveSlow: (value: AutomationListResult) => void = () => undefined;
    const slow = new Promise<AutomationListResult>((resolve) => (resolveSlow = resolve));
    const fresh: AutomationListResult = { rules: [], history: [{ rule_id: "new", change: "created", at_ms: 2 }] };
    const calls = [() => slow, () => Promise.resolve(fresh)];
    const { client } = harness(() => calls.shift()!());
    const first = useAutomationStore.getState().refresh(client);
    await useAutomationStore.getState().refresh(client);
    resolveSlow({ rules: [], history: [{ rule_id: "old", change: "created", at_ms: 1 }] });
    await first;
    expect(useAutomationStore.getState().history[0].rule_id).toBe("new");
  });

  it("클라이언트를 바꾸면 새 목록을 기다리는 동안 이전 클라이언트의 응답을 표시하지 않는다", async () => {
    let finishOld!: (result: AutomationListResult) => void;
    let finishNew!: (result: AutomationListResult) => void;
    const oldClient = harness(() => new Promise((resolve) => { finishOld = resolve; })).client;
    const newClient = harness(() => new Promise((resolve) => { finishNew = resolve; })).client;
    const { refresh } = useAutomationStore.getState();
    const oldRequest = refresh(oldClient);
    const newRequest = refresh(newClient);

    finishOld({ rules: [], history: [{ rule_id: "old", change: "fired", at_ms: 1 }] });
    await oldRequest;
    expect(useAutomationStore.getState()).toMatchObject({ loaded: false, history: [] });

    finishNew(EMPTY);
    await newRequest;
    expect(useAutomationStore.getState()).toMatchObject({ loaded: true, history: [] });
  });
});

describe("startAutomationSync", () => {
  it("연결이 끊겨 실패한 조회는 다시 붙으면 다시 읽어 오류를 지운다", async () => {
    const calls = [
      () => Promise.reject(new Error("daemon connection closed")),
      () => Promise.resolve(EMPTY),
    ];
    const h = harness(() => calls.shift()!());
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      expect(useAutomationStore.getState().error).toBe("daemon connection closed");
      publishTransportStatus({ connected: true, generation: 1 });
      await settle();
      expect(h.automationList).toHaveBeenCalledTimes(1);
      publishTransportStatus({ connected: true, generation: 2 });
      await settle();
      expect(h.automationList).toHaveBeenCalledTimes(2);
      expect(useAutomationStore.getState().error).toBeNull();
    } finally {
      stop();
    }
  });

  it("연결 단절 중 놓친 실패는 재연결 조회에서 해당 터미널 알림으로 복구하고 첫 기록은 되풀이하지 않는다", async () => {
    const pane = (leafId: string, sessionId: string) => ({ leafId, sessionId, title: "zsh", phase: "live" }) as unknown as PaneMeta;
    useWorkbenchStore.setState({
      tabs: [
        { kind: "terminal", id: "tab-1", title: "api", root: makeLeaf("a", "view-a") },
        { kind: "terminal", id: "tab-2", title: "web", root: makeLeaf("b", "view-b") },
      ],
      panes: { a: pane("a", "sess-1"), b: pane("b", "sess-2") },
    });
    const oldFailure: AutomationChangedPayload = {
      rule_id: "r-1", change: "failed", session_id: "sess-1", reason_code: "write-failed",
      name: "driver", at_ms: 1_800_000_000_000,
    };
    const missedFailure: AutomationChangedPayload = {
      rule_id: "r-1", change: "failed", session_id: "sess-2", reason_code: "ai-error",
      name: "driver", detail: "HTTP 503 Service Unavailable", at_ms: 1_800_000_001_000,
    };
    const h = harness(() => Promise.resolve({ rules: [], history: [oldFailure] }));
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      expect(useNotificationStore.getState().items).toHaveLength(0);

      h.automationList.mockResolvedValue({ rules: [], history: [missedFailure, oldFailure] });
      publishTransportStatus({ connected: true, generation: 2 });
      await settle();
      const reason = `${t("automation.reason.ai-error")}: HTTP 503 Service Unavailable`;
      expect(useNotificationStore.getState().items).toMatchObject([{
        title: "driver · web · zsh", detail: reason, sessionId: "sess-2",
      }]);
      expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.failed", {
        rule: "driver · web · zsh", reason,
      }));

      publishTransportStatus({ connected: true, generation: 3 });
      await settle();
      expect(useNotificationStore.getState().items).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("승인 메뉴 보류는 토스트·알림으로, 보낸 것(fired)은 조용히 목록만", async () => {
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      h.emit({ change: "fired", text: "continue" });
      await settle();
      expect(useWorkbenchStore.getState().toast).toBeNull();
      expect(useNotificationStore.getState().items).toHaveLength(0);

      h.emit({ change: "held", reason_code: "approval-pending", session_id: "sess-1", name: "nudge" });
      await settle();
      expect(useWorkbenchStore.getState().toast).toBe(
        t("automation.toast.held", { rule: "nudge", reason: t("automation.reason.approval-pending") }),
      );
      expect(useNotificationStore.getState().items[0]).toMatchObject({
        kind: "automation",
        title: "nudge",
        sessionId: "sess-1",
        detail: t("automation.reason.approval-pending"),
      });
      // 첫 조회 + 이벤트 두 번.
      expect(h.automationList).toHaveBeenCalledTimes(3);
    } finally {
      stop();
    }
    expect(h.disposed()).toBe(true);
  });

  it("같은 기다림을 '질문 대기'로 이미 알렸으면 보류는 토스트만 보인다 — 답한 뒤·다른 터미널·다른 보류는 알림 센터에도 오른다", async () => {
    const h = harness();
    const stop = startAutomationSync(h.client);
    const held = (reason_code: string, session_id: string, at_ms: number) => {
      useWorkbenchStore.setState({ toast: null });
      h.emit({ change: "held", reason_code, session_id, name: "nudge", at_ms });
      expect(useWorkbenchStore.getState().toast).toContain(t(`automation.reason.${reason_code}`));
    };
    const holds = () => useNotificationStore.getState().items.filter((item) => item.kind === "automation").map((item) => item.sessionId);
    try {
      useNotificationStore.getState().push({
        id: "waiting:sess-1:1", kind: "intervention", interventionKind: "question", title: "Claude · build", detail: null,
        at: "2026-12-12T00:00:00Z", sessionId: "sess-1", acknowledged: false, awaitingVisit: true, awaitingAnswer: true,
      });
      held("agent-waiting", "sess-1", 1);
      held("approval-pending", "sess-1", 2);
      expect(holds()).toEqual([]);
      held("unsent-input", "sess-1", 3);
      held("agent-waiting", "sess-2", 4);
      expect(holds()).toEqual(["sess-2", "sess-1"]);
      useNotificationStore.getState().answered("sess-1");
      held("agent-waiting", "sess-1", 5);
      expect(holds()).toEqual(["sess-1", "sess-2", "sess-1"]);
    } finally {
      stop();
    }
  });

  it("연결이 끊긴 사이의 보류도 이미 알린 기다림이면 알림 센터에 겹쳐 올리지 않는다", async () => {
    const missed = { rule_id: "r-1", change: "held", reason_code: "agent-waiting", session_id: "sess-1", name: "nudge", at_ms: 9 } as AutomationChangedPayload;
    const calls = [() => Promise.resolve(EMPTY), () => Promise.resolve({ rules: [], history: [missed] })];
    const h = harness(() => calls.shift()!());
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      useNotificationStore.getState().push({
        id: "waiting:sess-1:1", kind: "intervention", interventionKind: "question", title: "Claude · build", detail: null,
        at: "2026-12-12T00:00:00Z", sessionId: "sess-1", acknowledged: false, awaitingVisit: true, awaitingAnswer: true,
      });
      publishTransportStatus({ connected: true, generation: 2 });
      await settle();
      expect(h.automationList).toHaveBeenCalledTimes(2);
      expect(useNotificationStore.getState().items.map((item) => item.kind)).toEqual(["intervention"]);
    } finally {
      stop();
    }
  });

  it("몰려온 변화는 겹친 조회 없이 끝난 뒤 한 번 더 읽는 것으로 모은다", async () => {
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      expect(h.automationList).toHaveBeenCalledTimes(1);
      // 모든 터미널 규칙이 한 틱에 열 터미널로 보냈다.
      for (let i = 0; i < 10; i += 1) h.emit({ change: "fired", session_id: `sess-${i}` });
      await settle();
      expect(h.automationList).toHaveBeenCalledTimes(3);
      // 멈춘 뒤에는 읽지 않는다.
      stop();
      h.emit({ change: "fired" });
      await settle();
      expect(h.automationList).toHaveBeenCalledTimes(3);
    } finally {
      stop();
    }
  });

  it("뒤늦은 AI 응답은 기존 초안을 바꾸지 않고 검토 안내만 한 번 남긴다", async () => {
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      const event: AutomationChangedPayload = {
        change: "held", reason_code: "ai-request-superseded", rule_id: "r-1",
        session_id: "sess-a", name: "loop", at_ms: 42,
      };
      h.emit({ ...event, change: "paused", reason_code: "cli-draft", text: "latest", at_ms: 41 });
      h.emit(event);
      h.emit(event);
      await settle();
      const items = useNotificationStore.getState().items;
      expect(items).toHaveLength(2);
      expect(items[0].detail).toBe(t("automation.error.rejected.automation_request_superseded"));
      expect(items[0].draftText).toBeUndefined();
      expect(items[1].draftText).toBe("latest");
    } finally {
      stop();
    }
  });

  it("작성 중 종료된 터미널은 규칙에만 연결해 한 번 알리고 복구 기록도 중복하지 않는다", async () => {
    const h = harness();
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startAutomationSync(h.client);
    const ended: AutomationChangedPayload = {
      change: "target_done", reason_code: "ai-session-ended", rule_id: "r-1",
      session_id: "removed", name: "loop", at_ms: 42,
    };
    const ruleEnd = { ...ended, change: "ended" as const, session_id: null };
    try {
      await settle();
      h.emit(ended);
      h.emit(ruleEnd);
      await settle();
      const detail = t("automation.reason.ai-session-ended");
      expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.targetStopped", { rule: "loop", reason: detail }));
      const missed = { ...ended, session_id: "also-removed", at_ms: 43 };
      h.automationList.mockResolvedValue({ rules: [], history: [missed, ruleEnd, ended] });
      publishTransportStatus({ connected: true, generation: 2 });
      await settle();
      const items = useNotificationStore.getState().items;
      expect(items).toHaveLength(2);
      for (const item of items) {
        expect(item).toMatchObject({ sessionId: null, automationRuleId: "r-1", detail });
        expect(item.draftText).toBeUndefined();
      }
    } finally {
      stop();
    }
  });

  it("파일 변경이 없어 멈춘 터미널은 알리고, 같은 이유의 규칙 끝은 되풀이하지 않는다", async () => {
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      // 다른 이유로 끝난 터미널(멈춤 문구 등)은 규칙이 끝날 때 한 번 알린다.
      h.emit({ change: "target_done", reason_code: "stop-phrase", session_id: "sess-1", name: "loop" });
      await settle();
      expect(useNotificationStore.getState().items).toHaveLength(0);

      h.emit({ change: "target_done", reason_code: "no-progress", session_id: "sess-1", name: "loop" });
      await settle();
      expect(useWorkbenchStore.getState().toast).toBe(
        t("automation.toast.stalled", { rule: "loop", reason: t("automation.reason.no-progress") }),
      );
      expect(useNotificationStore.getState().items).toHaveLength(1);
      h.emit({ change: "ended", reason_code: "no-progress", name: "loop" });
      await settle();
      expect(useNotificationStore.getState().items).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("AI가 사람을 불러 멈추거나 부르지 못하면 그 이유를 이유 문구 뒤에 붙여 알린다", async () => {
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      h.emit({
        change: "paused",
        reason_code: "ai-hold",
        detail: "the agent asks which database to use",
        session_id: "sess-1",
        name: "driver",
      });
      await settle();
      const reason = `${t("automation.reason.ai-hold")}: the agent asks which database to use`;
      expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.paused", { rule: "driver", reason }));
      expect(useNotificationStore.getState().items[0]).toMatchObject({ title: "driver", detail: reason });

      h.emit({ change: "failed", reason_code: "ai-error", detail: "HTTP 401 Unauthorized", name: "driver" });
      await settle();
      expect(useWorkbenchStore.getState().toast).toBe(
        t("automation.toast.failed", {
          rule: "driver",
          reason: `${t("automation.reason.ai-error")}: HTTP 401 Unauthorized`,
        }),
      );
    } finally {
      stop();
    }
  });

  it("AI CLI에 보낼 글은 초안으로 알린다 — 토스트와 알림에 그 글을 싣는다", async () => {
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      h.emit({ change: "paused", reason_code: "cli-draft", text: "run the tests", session_id: "sess-1", name: "driver" });
      await settle();
      const reason = `${t("automation.reason.cli-draft")}: run the tests`;
      expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.draft", { rule: "driver", reason }));
      expect(useNotificationStore.getState().items[0]).toMatchObject({
        title: "driver", detail: reason, sessionId: "sess-1", automationRuleId: "r-1", draftText: "run the tests",
      });
    } finally {
      stop();
    }
  });

  it("초안은 규칙이 Enter까지 보내라고 하면 그렇다고 싣는다 — Enter만인 규칙도 무엇을 할지 보인다", async () => {
    const rule = (rule_id: string, submit: boolean) => ({ rule_id, spec: { submit } }) as unknown as AutomationRule;
    const h = harness(() => Promise.resolve({ rules: [rule("r-1", true), rule("r-2", true), rule("r-3", false)], history: [] }));
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      const draft = (rule_id: string, text: string, at_ms: number) =>
        h.emit({ rule_id, change: "paused", reason_code: "cli-draft", text, session_id: "sess-1", at_ms });
      draft("r-1", "continue", 1);
      draft("r-2", "", 2);
      draft("r-3", "y", 3);
      await settle();
      const reason = (detail: string) => `${t("automation.reason.cli-draft")}: ${detail}`;
      expect(useNotificationStore.getState().items.map((item) => item.detail).sort()).toEqual([
        reason(t("automation.draft.enter", { text: "continue" })),
        reason(t("automation.draft.enterOnly")),
        reason("y"),
      ].sort());
      // 복사할 글은 Enter 안내를 뺀 그대로 — Enter만인 초안에는 복사할 글이 없다.
      expect(useNotificationStore.getState().items.map((item) => item.draftText).sort()).toEqual(["continue", "y", undefined]);
    } finally {
      stop();
    }
  });

  it("터미널의 알림·토스트에는 자동 입력 화면과 같은 터미널 이름을 붙인다 — 모든 터미널 규칙의 알림이 서로 구별된다", async () => {
    const pane = (leafId: string, sessionId: string) => ({ leafId, sessionId, title: "zsh", phase: "live" }) as unknown as PaneMeta;
    useWorkbenchStore.setState({
      tabs: [
        { kind: "terminal", id: "tab-1", title: "api", root: makeLeaf("a", "view-a") },
        { kind: "terminal", id: "tab-2", title: "web", root: makeLeaf("b", "view-b") },
      ],
      panes: { a: pane("a", "sess-1"), b: pane("b", "sess-2") },
    });
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      const draft = (session_id: string, text: string, at_ms: number) =>
        h.emit({ change: "paused", reason_code: "cli-draft", text, session_id, name: "driver", at_ms });
      draft("sess-1", "continue", 1);
      await settle();
      const reason = `${t("automation.reason.cli-draft")}: continue`;
      expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.draft", { rule: "driver · api · zsh", reason }));
      draft("sess-2", "continue", 2);
      // 규칙 전체의 변화와 닫힌 터미널의 변화는 규칙 이름만 — 붙일 터미널이 없다.
      h.emit({ change: "ended", reason_code: "ai-done", name: "driver", at_ms: 3 });
      draft("sess-gone", "y", 4);
      await settle();
      expect(useNotificationStore.getState().items.map((item) => item.title)).toEqual([
        "driver", "driver", "driver · web · zsh", "driver · api · zsh",
      ]);
    } finally {
      stop();
    }
  });

  it("데몬이 다시 떠 끝난 터미널의 초안은 이어 간 터미널의 같은 초안이 대신한다 — 열린 터미널·다른 글은 둔다", async () => {
    const panes = (...sessions: string[]) =>
      useWorkbenchStore.setState({
        panes: Object.fromEntries(sessions.map((sessionId, i) => [`p${i}`, { sessionId } as unknown as PaneMeta])),
      });
    const h = harness();
    const stop = startAutomationSync(h.client);
    const drafts = () =>
      useNotificationStore.getState().items.map((item) => `${item.sessionId}:${item.detail?.split(": ").pop()}`).sort();
    try {
      await settle();
      const draft = (session_id: string, text: string, at_ms: number, rule_id = "r-1") =>
        h.emit({ rule_id, change: "paused", reason_code: "cli-draft", text, session_id, at_ms });
      // 모든 터미널 규칙이 열린 두 터미널에 같은 글을 알렸다 — 둘 다 보낼 일이다.
      panes("sess-1", "sess-2");
      draft("sess-1", "continue", 1);
      draft("sess-2", "continue", 2);
      draft("sess-2", "continue", 3, "r-2");
      await settle();
      expect(drafts()).toEqual(["sess-1:continue", "sess-2:continue", "sess-2:continue"]);
      // 데몬이 다시 떴다: sess-1은 끝나고 같은 pane에서 sess-3으로 이어 갔다.
      panes("sess-3", "sess-2");
      draft("sess-3", "write tests", 4);
      await settle();
      expect(drafts(), "글이 다르면 둔다").toContain("sess-1:continue");
      draft("sess-3", "continue", 5);
      await settle();
      // sess-3의 앞 초안("write tests")은 같은 터미널의 새 초안이 대신한다.
      expect(drafts()).toEqual(["sess-2:continue", "sess-2:continue", "sess-3:continue"]);
    } finally {
      stop();
    }
  });

  it("같은 규칙이 같은 터미널에 새 초안을 내면 앞 초안은 알림 센터에서 빠진다 — 다른 터미널·다른 규칙·다른 알림은 둔다", async () => {
    // 연속 작성 규칙: 사람이 그 터미널에서 보낸 뒤에야 다음 초안이 온다 — 앞 초안은 끝난 일이다.
    useWorkbenchStore.setState({ panes: { p1: { sessionId: "sess-1" } as unknown as PaneMeta, p2: { sessionId: "sess-2" } as unknown as PaneMeta } });
    const h = harness();
    const stop = startAutomationSync(h.client);
    const items = () => useNotificationStore.getState().items.map((item) => `${item.sessionId}:${item.draftText ?? item.detail}`);
    try {
      await settle();
      const draft = (session_id: string, text: string, at_ms: number, rule_id = "r-1") =>
        h.emit({ rule_id, change: "paused", reason_code: "cli-draft", text, session_id, at_ms });
      draft("sess-1", "run the tests", 1);
      draft("sess-2", "run the tests", 2);
      draft("sess-1", "y", 3, "r-2");
      h.emit({ change: "paused", reason_code: "ai-hold", detail: "which database?", session_id: "sess-1", at_ms: 4 });
      await settle();
      expect(items()).toHaveLength(4);

      draft("sess-1", "fix the failing test", 5);
      await settle();
      expect(items()).toEqual([
        "sess-1:fix the failing test",
        `sess-1:${t("automation.reason.ai-hold")}: which database?`,
        "sess-1:y",
        "sess-2:run the tests",
      ]);
      // 같은 이벤트가 다시 와도 그 알림을 지웠다가 안 읽은 새 알림으로 되살리지 않는다.
      const latest = useNotificationStore.getState().items[0]!;
      useNotificationStore.getState().acknowledge(latest.id);
      draft("sess-1", "fix the failing test", 5);
      await settle();
      expect(useNotificationStore.getState().items.filter((item) => item.id === latest.id)).toMatchObject([{ acknowledged: true }]);
      // Enter만인 초안도 초안이다.
      draft("sess-2", "", 6);
      await settle();
      expect(items()).not.toContain("sess-2:run the tests");
    } finally {
      stop();
    }
  });

  it("같은 밀리초에 다시 만든 초안도 낡은 알림과 ID 충돌 없이 새 글로 교체한다", async () => {
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      h.emit({ change: "paused", reason_code: "cli-draft", text: "old instruction", session_id: "sess-1", at_ms: 100 });
      await settle();
      expect(useNotificationStore.getState().items[0]).toMatchObject({ draftText: "old instruction" });

      h.emit({ change: "paused", reason_code: "cli-draft", text: "fresh instruction", session_id: "sess-1", at_ms: 100 });
      await settle();
      expect(useNotificationStore.getState().items).toHaveLength(1);
      expect(useNotificationStore.getState().items[0]).toMatchObject({
        sessionId: "sess-1",
        draftText: "fresh instruction",
        acknowledged: false,
      });
    } finally {
      stop();
    }
  });

  it("같은 오류 코드라도 상세 원인이 바뀌면 다시 알리고 같은 상세는 반복해서 알리지 않는다", async () => {
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      const fail = (detail: string, at_ms: number) => h.emit({
        change: "failed", reason_code: "ai-error", session_id: "sess-1", name: "driver", detail, at_ms,
      });
      fail("HTTP 503 Service Unavailable", 1_800_000_000_000);
      fail("HTTP 503 Service Unavailable", 1_800_000_030_000);
      expect(useNotificationStore.getState().items).toHaveLength(1);

      fail("HTTP 401 Unauthorized", 1_800_000_060_000);
      fail("HTTP 401 Unauthorized", 1_800_000_090_000);
      expect(useNotificationStore.getState().items).toHaveLength(2);
      expect(useNotificationStore.getState().items[0].detail).toContain("HTTP 401 Unauthorized");
      expect(useWorkbenchStore.getState().toast).toContain("HTTP 401 Unauthorized");
    } finally {
      stop();
    }
  });

  it("재연결 기록에서 같은 코드의 달라진 실패 원인도 알린다", async () => {
    const first: AutomationChangedPayload = {
      rule_id: "r-1", change: "failed", reason_code: "ai-error", session_id: "sess-1",
      name: "driver", detail: "HTTP 503", at_ms: 1_800_000_000_000,
    };
    const second = { ...first, detail: "HTTP 401", at_ms: first.at_ms + 30_000 };
    const h = harness();
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      h.emit(first);
      await settle();
      h.automationList.mockResolvedValue({ rules: [], history: [second, first] });
      publishTransportStatus({ connected: true, generation: 2 });
      await settle();
      expect(useNotificationStore.getState().items).toHaveLength(2);
      expect(useNotificationStore.getState().items[0].detail).toContain("HTTP 401");
    } finally {
      stop();
    }
  });

  it("같은 터미널의 같은 실패가 되풀이되면 처음만 알리고, 보냄·규칙 변화·지금 보내기 뒤에는 다시 알린다", async () => {
    // 연결이 끊긴 밤: 데몬은 30초 → 30분 간격으로 끝없이 다시 하고 매번 failed를 보낸다.
    const h = harness();
    const stop = startAutomationSync(h.client);
    let at = 1_800_000_000_000;
    const fail = (session_id: string, reason_code = "ai-error") =>
      h.emit({ change: "failed", reason_code, session_id, name: "driver", at_ms: (at += 30_000) });
    const notices = () => useNotificationStore.getState().items.length;
    try {
      await settle();
      fail("sess-1");
      fail("sess-1");
      fail("sess-1");
      await settle();
      expect(notices()).toBe(1);

      fail("sess-2");
      fail("sess-1", "ai-rate-limited");
      await settle();
      expect(notices()).toBe(3);

      h.emit({ change: "fired", session_id: "sess-1", at_ms: (at += 1) });
      fail("sess-1", "ai-rate-limited");
      fail("sess-2");
      await settle();
      expect(notices()).toBe(4);

      h.emit({ change: "updated", at_ms: (at += 1) });
      fail("sess-2");
      await settle();
      expect(notices()).toBe(5);

      forgetFailureNotices("r-1");
      fail("sess-2");
      await settle();
      expect(notices()).toBe(6);

      fail("sess-1");
      await settle();
      expect(notices()).toBe(7);
      // 한 터미널만 다시 시도하면 그 실패는 다시 알리되 다른 터미널의 중복 억제는 유지한다.
      forgetFailureNotices("r-1", "sess-1");
      fail("sess-1");
      fail("sess-2");
      await settle();
      expect(notices()).toBe(8);
    } finally {
      stop();
    }
  });

  it("곧 풀리는 보류(직접 입력 중)는 알리지 않는다", async () => {
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      h.emit({ change: "held", reason_code: "user-typing" });
      await Promise.resolve();
      expect(useNotificationStore.getState().items).toHaveLength(0);
    } finally {
      stop();
    }
  });

  it("같은 탭을 복원해도 지운 완료를 실시간 방송과 재연결 기록으로 다시 알리지 않는다", async () => {
    let saved = "";
    vi.stubGlobal("sessionStorage", {
      getItem: () => saved || null,
      setItem: (_key: string, value: string) => { saved = value; },
    });
    const event = {
      change: "ended" as const, rule_id: "r-1", at_ms: 41, event_id: "completed-1",
      name: "private title", text: "private result",
    };
    const first = harness();
    let stop = startAutomationSync(first.client);
    try {
      await settle();
      first.emit(event);
      expect(useNotificationStore.getState().items).toHaveLength(1);
      expect(saved).not.toContain("private");
      useNotificationStore.getState().clear();
      useWorkbenchStore.setState({ toast: null });
      stop();

      const restored = harness();
      stop = startAutomationSync(restored.client);
      await settle();
      publishTransportStatus({ connected: false, generation: 1 });
      restored.automationList.mockResolvedValue({ rules: [], history: [event] });
      publishTransportStatus({ connected: true, generation: 2 });
      await settle();
      expect(useAutomationStore.getState().history).toHaveLength(1);
      restored.emit({ ...event, name: "다시 읽은 이름", at_ms: 42 });
      expect(useWorkbenchStore.getState().toast).toBeNull();
      expect(useNotificationStore.getState().items).toHaveLength(0);

      const next = { ...event, at_ms: 43, event_id: "completed-2" };
      restored.emit(next);
      expect(useNotificationStore.getState().items).toHaveLength(1);
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });

  it("실시간과 조회 복구가 같은 OS 알림을 공유하되 새 결과와 탭별 알림 센터는 유지한다", async () => {
    const doc = { hidden: true, addEventListener() {}, removeEventListener() {} };
    vi.stubGlobal("document", doc);
    let saved = "";
    vi.stubGlobal("localStorage", {
      getItem: () => saved || null,
      setItem: (_key: string, value: string) => { saved = value; },
    });
    let queue = Promise.resolve();
    vi.stubGlobal("navigator", { locks: {
      request: (_key: string, fn: () => void) => (queue = queue.then(fn)),
    } });
    const shown: string[] = [];
    vi.stubGlobal("Notification", class {
      static permission = "granted";
      constructor(_title: string, options: NotificationOptions) { shown.push(options.tag!); }
    });
    const event: AutomationChangedPayload = { rule_id: "r-1", change: "ended", at_ms: 41, name: "private title", text: "private result" };
    const live = harness();
    let stop = startAutomationSync(live.client);
    try {
      await settle();
      live.emit(event);
      await queue;
      expect(shown).toHaveLength(1);
      expect(saved).not.toContain("private");
      stop();
      useNotificationStore.setState({ items: [] });
      let history: AutomationChangedPayload[] = [];
      const peer = harness(async () => ({ ...EMPTY, history }));
      stop = startAutomationSync(peer.client);
      await settle();
      history = [event];
      peer.emit({ change: "fired" });
      await settle();
      await queue;
      expect(useNotificationStore.getState().items).toHaveLength(1);
      expect(shown).toHaveLength(1);
      peer.emit({ ...event, at_ms: 42 });
      await queue;
      expect(new Set(shown).size).toBe(2);
      peer.emit({ ...event, at_ms: 43 });
      doc.hidden = false;
      await queue;
      expect(shown).toHaveLength(2);
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });

  it("규칙이 멈추거나(키·요청 거절) 끝나면 창이 숨어 있을 때 데스크톱 알림으로 알린다 — 조용한 변화는 알리지 않는다", async () => {
    // 밤새 돌린 규칙: 창이 숨어 있는 동안 토스트는 보이지 않고 4초면 사라진다. 키가 거절돼
    // 멈추거나 끝낼 시각에 끝난 것은 알림 센터에만 남았다 — 돌아온 사람은 멈춘 줄도 몰랐다.
    vi.stubGlobal("document", { hidden: true, addEventListener: () => undefined, removeEventListener: () => undefined });
    const shown: Array<[string, string]> = [];
    vi.stubGlobal("Notification", class {
      static permission = "granted";
      constructor(title: string, options: { body?: string }) { shown.push([title, options.body ?? ""]); }
    });
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      // 알림 센터에 남지 않는 변화(보냄·곧 풀리는 보류·조용히 끝난 터미널)는 데스크톱에도 없다.
      h.emit({ change: "fired" });
      h.emit({ change: "held", reason_code: "user-typing" });
      h.emit({ change: "target_done", reason_code: "stop-phrase", name: "loop" });
      await settle();
      expect(shown).toEqual([]);

      h.emit({ change: "paused", reason_code: "ai-auth", detail: "HTTP 401 Unauthorized", name: "driver" });
      await settle();
      expect(shown).toEqual([
        [t("automation.title"), t("automation.toast.paused", {
          rule: "driver",
          reason: `${t("automation.reason.ai-auth")}: HTTP 401 Unauthorized`,
        })],
      ]);
      h.emit({ change: "ended", reason_code: "end-time", name: "driver" });
      h.emit({ change: "target_done", reason_code: "no-progress", name: "driver" });
      await settle();
      expect(shown).toHaveLength(3);
      expect(shown[1]).toEqual([t("automation.title"), t("automation.toast.ended", {
        rule: "driver", reason: t("automation.reason.end-time"),
      })]);
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });

  it("살아 있는 규칙이 있을 때만 가끔 다시 읽는다", async () => {
    vi.useFakeTimers();
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      expect(h.automationList).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(BACKGROUND_REFRESH_MS);
      expect(h.automationList).toHaveBeenCalledTimes(1);
      useAutomationStore.setState({ rules: [{ rule_id: "r", status: "active" } as never] });
      vi.advanceTimersByTime(BACKGROUND_REFRESH_MS);
      expect(h.automationList).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });

  it("창이 숨어 있으면 배경 조회를 쉬고, 다시 보이면 바로 맞춘다", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, () => void>();
    const doc = {
      hidden: true,
      addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    vi.stubGlobal("document", doc);
    const h = harness(() => Promise.resolve({ rules: [{ rule_id: "r", status: "active" } as never], history: [] }));
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      vi.advanceTimersByTime(BACKGROUND_REFRESH_MS * 3);
      expect(h.automationList).toHaveBeenCalledTimes(1);
      // 숨어 있어도 이벤트로 온 변화는 읽는다.
      h.emit({ change: "fired" });
      await settle();
      expect(h.automationList).toHaveBeenCalledTimes(2);

      doc.hidden = false;
      listeners.get("visibilitychange")?.();
      await settle();
      expect(h.automationList).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(BACKGROUND_REFRESH_MS);
      expect(h.automationList).toHaveBeenCalledTimes(4);
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
    expect(listeners.has("visibilitychange")).toBe(false);
  });
});
