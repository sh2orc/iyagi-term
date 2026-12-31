/**
 * 자동 입력 스토어·동기화: 구 데몬 감지, 겹친 조회, automation.changed → 목록 갱신 +
 * 사람이 볼 변화만 토스트·알림 센터로.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { RpcClientError, type DaemonEvent } from "../daemon/client";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationListResult } from "../../generated/AutomationListResult";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import { useNotificationStore } from "../notifications/notificationStore";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { makeLeaf } from "../terminal/splitTree";
import { t } from "../../i18n";
import { resetTerminalNamesForTests } from "../notifications/terminalNames";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import { restoreReviewDraft, saveReviewReload } from "./reviewReload";
import { defaultForm } from "./automationForm";
import { BACKGROUND_REFRESH_MS, beginFieldMutation, changeRuleStatus, confirmProviderPause, forgetFailureNotices, forgetResumeFailure, pauseAllActiveRules, pollAutomation, refreshReviewIfCurrent, regenerateReview, resumeAllPausedRules, retryTarget, startAutomationSync, submitReview, useAutomationStore } from "./automationStore";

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
    emitEvent: (event: DaemonEvent) => listener?.(event),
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
  useAutomationStore.setState({ rules: [], reviewSyncRequired: false, reviewRequests: [], fieldMutations: [], regenerations: [], pauseFailures: new Map(), resumeFailures: new Map(), providerPaused: false, providerRevision: null, ruleStatusFilter: "all", ruleSort: "priority", history: [], loaded: false, unsupported: false, error: null });
  useNotificationStore.setState({ items: [], panelOpen: false });
  useWorkbenchStore.setState({ toast: null, panes: {}, tabs: initialTabs });
  // 앞 시험에서 탭에서 빠진 터미널의 이름이 다음 시험의 알림에 붙지 않게 한다(터미널을 비운 뒤에 지운다).
  resetTerminalNamesForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetTransportFeedForTests();
});

describe("useAutomationStore.refresh", () => {
  it("검토 후 조회가 진행 중이면 같은 연결의 후속 조회를 하나로 합친다", async () => {
    let release!: () => void;
    const pending = new Promise<AutomationListResult>(resolve => { release = () => resolve(EMPTY); });
    const h = harness(() => pending);
    const stop = startAutomationSync(h.client);
    try {
      const first = refreshReviewIfCurrent(h.client);
      const second = refreshReviewIfCurrent(h.client);
      expect(h.automationList).toHaveBeenCalledTimes(2);
      release();
      await Promise.all([first, second]);
      await settle();
      expect(h.automationList).toHaveBeenCalledTimes(2);
    } finally {
      release();
      stop();
    }
  });

  it("입력 수정 뒤 늦은 승인이 거부되면 이전 목록으로 재승인할 수 없다", async () => {
    const original = {
      rule_id: "r", rule_revision: "spec", execution_revision: "36893488147419103231",
      status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
        text: "", writer: { goal: "review" }, protected: true, submit: true, pause_on_user_input: true },
      targets: [{ session_id: "a", phase: "paused", fires: 0, review_id: "old", reason_code: "ai-approval",
        review_status: "pending", pending_text: "original",
        manual_fire: { request_id: "fire", status: "completed", target_count: 1 } }],
    } satisfies AutomationListResult["rules"][number];
    const edited = { ...original, execution_revision: "36893488147419103232", targets: [{
      ...original.targets[0], review_id: "new", pending_text: "edited", fields_applied: true,
    }] };
    const h = harness(async () => ({ rules: [original], history: [] }));
    const state = useAutomationStore.getState;
    await state().refresh(h.client);
    let reject!: (reason: RpcClientError) => void;
    h.client.automationUpdate = vi.fn(() => new Promise<AutomationRule>((_, fail) => { reject = fail; }));
    const request = { rule_id: "r", session_id: "a", review_id: "old", action: "approve" } as const;
    const late = submitReview(h.client, request, original);
    expect(h.client.automationUpdate).toHaveBeenCalledWith({ ...request, request_id: "fire",
      expected_rule_revision: "spec", expected_execution_revision: original.execution_revision });
    reject(new RpcClientError("REVISION_CONFLICT", "changed", false, { reason_code: "automation_execution_changed" }));
    expect(await late).toBe("conflict");
    expect(state().reviewRequests[0]?.blockedExecution).toBe(original.execution_revision);
    expect(await submitReview(h.client, request)).toBe("conflict");
    expect(beginFieldMutation(h.client, "r", "a", "old")).toBeUndefined();
    h.automationList.mockResolvedValueOnce({ rules: [edited], history: [] });
    await state().refresh(h.client);
    expect(state().reviewRequests).toEqual([]);
    expect(await submitReview(h.client, request)).toBe("changed");
    const next = { ...request, review_id: "new" };
    expect(await submitReview(h.client, { ...next, request_id: "other" })).toBe("changed");
    expect(await submitReview(h.client, { ...next, expected_execution_revision: original.execution_revision })).toBe("changed");
    expect(await submitReview(h.client, next, { ...edited, targets: [{ ...edited.targets[0],
      manual_fire: { ...original.targets[0].manual_fire, request_id: "other" } }] })).toBe("conflict");
    expect(state().rules).toEqual([edited]);
    expect(h.client.automationUpdate).toHaveBeenCalledTimes(1);
  });

  it("필드 적용 중 BUSY로 거절되면 실행 충돌로 잠그지 않고 다시 시도할 수 있다", async () => {
    const rule = {
      rule_id: "r", rule_revision: "spec", execution_revision: "36893488147419103231",
      status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
        text: "", writer: { goal: "review" }, protected: true, submit: true, pause_on_user_input: true },
      targets: [{ session_id: "a", phase: "paused", fires: 0, review_id: "same", reason_code: "ai-approval",
        review_status: "pending", pending_text: "original" }],
    } satisfies AutomationListResult["rules"][number];
    const h = harness(async () => ({ rules: [rule], history: [] }));
    const state = useAutomationStore.getState;
    await state().refresh(h.client);
    h.client.automationUpdate = vi.fn(async () => {
      throw new RpcClientError("BUSY", "review update in progress", true,
        { reason_code: "automation_review_changed" });
    });
    const request = { rule_id: "r", session_id: "a", review_id: "same", action: "approve" } as const;
    // 데몬은 필드 적용 창 동안 BUSY로 거절한다 — 접수되지 않은 일시적 상태다.
    expect(await submitReview(h.client, request, rule)).toBe("retry");
    expect(state().reviewRequests).toEqual([]);
    // 같은 검토본의 승인과 거절, 줄별 수정이 모두 다시 열려 있다.
    expect(await submitReview(h.client, request, rule)).toBe("retry");
    expect(await submitReview(h.client, { ...request, action: "reject" })).toBe("retry");
    expect(beginFieldMutation(h.client, "r", "a", "same")).toBeDefined();
  });

  it("승인 RPC와 응답 유실 후 결과 조회 중에는 같은 검토본의 중복 승인·거절·수정을 막는다", async () => {
    const rule: AutomationRule = {
      rule_id: "r", status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
        text: "", writer: { goal: "review" }, protected: true, submit: true, pause_on_user_input: true },
      targets: ["a", "b"].map(session_id => ({ session_id, phase: "paused", fires: 0, reason_code: "ai-approval",
        review_status: "pending", review_id: "same", pending_text: "original" })),
    };
    const { client, automationList } = harness(async () => ({ rules: [rule], history: [] }));
    const { refresh } = useAutomationStore.getState();
    await refresh(client);
    let loseReply!: () => void, reading!: () => void, finishRead!: () => void;
    const reply = new Promise<void>(resolve => { loseReply = resolve; });
    const started = new Promise<void>(resolve => { reading = resolve; });
    const read = new Promise<void>(resolve => { finishRead = resolve; });
    client.automationUpdate = vi.fn(async () => { await reply; throw Error("lost"); });
    automationList.mockImplementationOnce(async () => {
      reading();
      await read;
      const updated = structuredClone(rule);
      updated.targets[0] = { session_id: "a", phase: "watching", fires: 1, review_status: "approved" };
      return { rules: [updated], history: [] };
    });
    const request = { rule_id: "r", session_id: "a", review_id: "same", action: "approve" } as const;
    const first = submitReview(client, request);
    expect(await submitReview(client, request)).toBe("busy");
    expect(await submitReview(client, { ...request, action: "reject" })).toBe("busy");
    expect(beginFieldMutation(client, "r", "a", "same")).toBeUndefined();
    const independent = beginFieldMutation(client, "r", "b", "same")!;
    independent(false);
    loseReply();
    await started;
    expect(await submitReview(client, request)).toBe("busy");
    finishRead();
    expect(await first).toBe("superseded");
    expect(useAutomationStore.getState().reviewRequests).toEqual([]);
    expect(await submitReview(client, request)).toBe("changed");
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(automationList).toHaveBeenCalledTimes(2);
  });

  it.each(["같은 검토 ID", "다른 검토 ID", "검토 ID 없음"] as const)(
    "되돌리기 응답이 유실됐을 때 조회가 %s의 undone을 보여 주면 복구 확인이 갈린다", async kind => {
      const partial: AutomationRule = {
        rule_id: "r", status: "active", created_at_ms: 1, updated_at_ms: 1,
        spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
          text: "", writer: { goal: "review" }, protected: true, submit: true, pause_on_user_input: true },
        targets: [{ session_id: "a", phase: "paused", fires: 0, reason_code: "left-unsent",
          review_status: "partial", review_id: "undone-me", pending_text: "partially entered" }],
      };
      // 데몬은 되돌린 뒤 partial을 접고 검토 ID만 남긴다.
      const undone: AutomationRule = {
        ...partial,
        targets: [{ session_id: "a", phase: "watching", fires: 0, reason_code: "undone",
          review_status: "undone",
          ...(kind === "같은 검토 ID" ? { review_id: "undone-me" }
            : kind === "다른 검토 ID" ? { review_id: "other" } : {}) }],
      };
      const { client, automationList } = harness(async () => ({ rules: [partial], history: [] }));
      const { refresh } = useAutomationStore.getState();
      await refresh(client);
      client.automationUpdate = vi.fn(async () => { throw Error("lost"); });
      automationList.mockResolvedValueOnce({ rules: [undone], history: [] });
      const request = { rule_id: "r", session_id: "a", review_id: "undone-me", action: "undo" } as const;
      // 같은 검토 ID만 자기 되돌리기로 확인한다. 나머지는 다른 검토본이므로 확인하지 않는다.
      expect(await submitReview(client, request)).toBe(kind === "같은 검토 ID" ? "confirmed" : "superseded");
      expect(useAutomationStore.getState().reviewRequests).toEqual([]);
      // 확인을 마치기 전에는 다시 보내지 않는다.
      expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["success", "failure"])("이전 재생성의 늦은 %s는 최신 요청의 잠금·접수 상태를 바꾸지 않는다", async outcome => {
    const draft = (id: string, stale = true): AutomationRule => ({
      rule_id: "r", status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
        text: "", writer: { goal: "review" }, protected: true, submit: false, pause_on_user_input: true },
      targets: [{ session_id: "s", phase: "paused", fires: 0, reason_code: "ai-approval",
        review_status: "pending", review_id: id, pending_text: id, draft_stale: stale }],
    });
    let current = draft("first");
    const { client, automationList } = harness(async () => ({ rules: [current], history: [] }));
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
    const newGate = new Promise<void>(resolve => { releaseNew = resolve; });
    client.automationUpdate = vi.fn()
      .mockImplementationOnce(async () => {
        await oldGate;
        if (outcome === "failure") throw new Error("late");
        return draft("obsolete", false);
      })
      .mockImplementationOnce(async () => { await newGate; return draft("latest", false); });
    const { refresh } = useAutomationStore.getState();
    await refresh(client);
    const first = regenerateReview(client, "r", "s", "first");
    await regenerateReview(client, "r", "s", "first");
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    current = draft("second");
    await refresh(client);
    const second = regenerateReview(client, "r", "s", "second");
    releaseOld();
    await first;
    expect(automationList).toHaveBeenCalledTimes(2);
    expect(useAutomationStore.getState().regenerations).toMatchObject([{ reviewId: "second", phase: "requesting" }]);
    releaseNew();
    await second;
    expect(useAutomationStore.getState().regenerations).toMatchObject([{ reviewId: "second", phase: "accepted" }]);
    await regenerateReview(client, "r", "s", "second");
    expect(await submitReview(client, { rule_id: "r", session_id: "s", review_id: "second", action: "reject" })).toBe("changed");
    expect(client.automationUpdate).toHaveBeenCalledTimes(2);
    current = draft("latest", false);
    await refresh(client);
    expect(useAutomationStore.getState().regenerations).toHaveLength(0);
    expect(useAutomationStore.getState().rules[0].targets[0].pending_text).toBe("latest");
  });

  it("재연결 후 같은 검토본이 남아도 이전 연결의 늦은 재생성 응답이 규칙을 잠그지 않는다", async () => {
    const rule: AutomationRule = {
      rule_id: "r", status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
        text: "", writer: { goal: "review" }, protected: true, submit: false, pause_on_user_input: true },
      targets: [{ session_id: "s", phase: "paused", fires: 0, reason_code: "ai-approval",
        review_status: "pending", review_id: "same", pending_text: "draft", draft_stale: true }],
    };
    const { client, automationList } = harness(async () => ({ rules: [rule], history: [] }));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate = vi.fn().mockImplementationOnce(async () => {
      await gate;
      return { ...rule, targets: [{ ...rule.targets[0], review_id: "obsolete" }] };
    }).mockResolvedValueOnce(rule);
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startAutomationSync(client);
    try {
      await settle();
      const old = regenerateReview(client, "r", "s", "same");
      publishTransportStatus({ connected: false, generation: 1 });
      publishTransportStatus({ connected: true, generation: 2 });
      expect(useAutomationStore.getState().reviewSyncRequired).toBe(true);
      void regenerateReview(client, "r", "s", "same");
      expect(client.automationUpdate).toHaveBeenCalledTimes(1);
      await settle();
      expect(useAutomationStore.getState().reviewSyncRequired).toBe(false);
      release();
      await old;
      expect(useAutomationStore.getState().regenerations).toHaveLength(0);
      expect(automationList).toHaveBeenCalledTimes(2);
      await regenerateReview(client, "r", "s", "same");
      expect(client.automationUpdate).toHaveBeenCalledTimes(2);
    } finally {
      release();
      stop();
    }
  });

  it("취소한 검토본의 늦은 재생성은 승인 대기를 되살리지 않는다", async () => {
    const draft = (id: string, status: "pending" | "rejected" = "pending"): AutomationRule => ({
      rule_id: "r", status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
        text: "", writer: { goal: "review" }, protected: true, submit: false, pause_on_user_input: true },
      targets: [{ session_id: "s", phase: "paused", fires: 0, reason_code: "ai-approval",
        review_status: status, review_id: id, pending_text: id, draft_stale: true }],
    });
    let current = draft("first");
    const { client } = harness(async () => ({ rules: [current], history: [] }));
    let releaseOld!: () => void;
    const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
    client.automationUpdate = vi.fn()
      .mockImplementationOnce(async () => { await oldGate; return draft("obsolete"); });
    const { refresh } = useAutomationStore.getState();
    await refresh(client);
    const first = regenerateReview(client, "r", "s", "first");
    current = draft("first", "rejected" as const);
    await refresh(client);
    releaseOld();
    await first;
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(useAutomationStore.getState().regenerations).toHaveLength(0);
    expect(useAutomationStore.getState().reviewRequests).toHaveLength(0);
    expect(useAutomationStore.getState().rules[0].targets[0].review_status).toBe("rejected");
  });

  it("새 메시지를 승인·전송한 뒤 늦은 재생성은 승인 대기를 되살리지 않는다", async () => {
    const draft = (id: string, status: "pending" | "approved" = "pending", stale = status === "pending"): AutomationRule => ({
      rule_id: "r", status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
        text: "", writer: { goal: "review" }, protected: true, submit: true, pause_on_user_input: true },
      targets: [{ session_id: "s", phase: "paused", fires: 0, reason_code: status === "approved" ? "approved" : "ai-approval",
        review_status: status, review_id: id, pending_text: id, draft_stale: stale }],
    });
    let current = draft("A");
    const { client } = harness(async () => ({ rules: [current], history: [] }));
    let releaseOld!: () => void;
    const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
    client.automationUpdate = vi.fn()
      .mockImplementationOnce(async () => { await oldGate; return draft("obsolete"); })
      .mockImplementationOnce(async () => draft("B", "approved"));
    const { refresh } = useAutomationStore.getState();
    await refresh(client);
    const first = regenerateReview(client, "r", "s", "A");
    current = draft("B", "pending", false);
    await refresh(client);
    current = draft("B", "approved");
    expect(await submitReview(client, { rule_id: "r", session_id: "s", review_id: "B", action: "approve" })).toBe("confirmed");
    releaseOld();
    await first;
    expect(client.automationUpdate).toHaveBeenCalledTimes(2);
    expect(useAutomationStore.getState().regenerations).toHaveLength(0);
    expect(useAutomationStore.getState().reviewRequests).toHaveLength(0);
    expect(useAutomationStore.getState().rules[0].targets[0].review_status).toBe("approved");
  });

  it("같은 검토본의 동시 적용과 결정을 막고 이전 요청 완료가 다른 연결의 잠금을 풀지 않는다", async () => {
    const rule: AutomationRule = {
      rule_id: "r", status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
        text: "", writer: { goal: "review" }, protected: true, submit: false, pause_on_user_input: true },
      targets: ["a", "b"].map(session_id => ({ session_id, phase: "paused", fires: 0, reason_code: "ai-approval",
        review_status: "pending", review_id: "same", pending_text: "original" })),
    };
    const list = async () => ({ rules: [rule], history: [] });
    const { client } = harness(list);
    client.automationUpdate = vi.fn();
    const { refresh } = useAutomationStore.getState();
    await refresh(client);
    const first = beginFieldMutation(client, "r", "a", "same")!;
    expect(beginFieldMutation(client, "r", "a", "same")).toBeUndefined();
    const other = beginFieldMutation(client, "r", "b", "same")!;
    other(false);
    expect(await submitReview(client, { rule_id: "r", session_id: "a", review_id: "same", action: "approve" })).toBe("changed");
    expect(client.automationUpdate).not.toHaveBeenCalled();
    const next = harness(list).client;
    await refresh(next);
    const retry = beginFieldMutation(next, "r", "a", "same")!;
    first(false);
    expect(beginFieldMutation(next, "r", "a", "same")).toBeUndefined();
    retry(false);
    expect(useAutomationStore.getState().fieldMutations).toHaveLength(0);
  });

  it("같은 클라이언트가 재연결 후 동일한 규칙을 다시 읽으면 이전 연결의 늦은 멈춤 응답을 무시한다", async () => {
    const rule: AutomationRule = {
      rule_id: "r", status: "active", created_at_ms: 1, updated_at_ms: 1, targets: [],
      spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
        text: "", writer: { goal: "review" }, protected: true, submit: false, pause_on_user_input: true },
    };
    const { client, automationList } = harness(async () => ({ rules: [{ ...rule }], history: [] }));
    let finish!: (rule: AutomationRule) => void;
    client.automationUpdate = () => new Promise(resolve => { finish = resolve; });
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startAutomationSync(client);
    try {
      await settle();
      const pending = changeRuleStatus(client, "r", "pause");
      publishTransportStatus({ connected: false, generation: 1 });
      publishTransportStatus({ connected: true, generation: 2 });
      await settle();
      expect(automationList).toHaveBeenCalledTimes(2);
      expect(useAutomationStore.getState().reviewSyncRequired).toBe(false);
      finish({ ...rule, status: "paused", updated_at_ms: 2 });
      await pending;
      expect(useAutomationStore.getState().rules).toEqual([rule]);
    } finally { stop(); }
  });

  it("재개 전 조회가 늦게 도착해도 확인된 규칙은 유지하고 다른 규칙과 기록은 갱신한다", async () => {
    const paused = { rule_id: "a", updated_at_ms: 1, status: "paused", targets: [] } as unknown as AutomationRule;
    const other = { ...paused, rule_id: "b" };
    const resumed: AutomationRule = { ...paused, updated_at_ms: 2, status: "active",
      targets: [{ session_id: "s", phase: "watching", fires: 1 }] };
    const { client, automationList } = harness(async () => ({ rules: [paused, other], history: [] }));
    client.automationUpdate = vi.fn().mockResolvedValue(resumed);
    const { refresh } = useAutomationStore.getState();
    await refresh(client);
    let finish!: (result: AutomationListResult) => void;
    automationList.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const oldRequest = refresh(client);
    await changeRuleStatus(client, "a", "resume");
    expect(useAutomationStore.getState().rules[0]).toEqual(resumed);
    const history: AutomationChangedPayload[] = [{ rule_id: "b", change: "ended", at_ms: 3 }];
    finish({ rules: [paused, { ...other, status: "ended" }], history });
    await oldRequest;
    expect(useAutomationStore.getState()).toMatchObject({ rules: [resumed, { status: "ended" }], history });
    automationList.mockRejectedValueOnce(new Error("offline"));
    await refresh(client);
    expect(useAutomationStore.getState()).toMatchObject({ error: "offline", rules: [resumed, { status: "ended" }] });
    await refresh(client);
    expect(useAutomationStore.getState()).toMatchObject({ error: null, rules: [paused, other] });
  });

  it("전체 재개 중 성공한 규칙만 반영하고 실패한 규칙은 멈춘 채로 남긴다", async () => {
    const rules = ["a", "b"].map(rule_id => ({ rule_id, status: "paused", targets: [] } as unknown as AutomationRule));
    const { client } = harness(async () => ({ rules, history: [] }));
    const lost = new Error("timeout");
    client.automationUpdate = vi.fn().mockResolvedValueOnce({ ...rules[0], status: "active" }).mockRejectedValueOnce(lost);
    await useAutomationStore.getState().refresh(client);
    const { failed } = await resumeAllPausedRules(client);
    expect(failed).toEqual([{ status: "rejected", reason: lost }]);
    expect(useAutomationStore.getState().rules.map(rule => rule.status)).toEqual(["active", "paused"]);
  });

  it("재개가 거절된 규칙마다 이유를 남기고 재개되거나 켜지거나 사라지면 지운다", async () => {
    const paused = ["a", "b", "c", "d"].map(rule_id => ({ rule_id, status: "paused", targets: [] } as unknown as AutomationRule));
    const { client, automationList } = harness(async () => ({ rules: paused, history: [] }));
    const refusals = new Map<string, Error>([["b", new Error("late")], ["c", new Error("moved")], ["d", new Error("gone")]]);
    client.automationUpdate = vi.fn(async ({ rule_id }: { rule_id: string }) => {
      const refusal = refusals.get(rule_id);
      if (refusal) throw refusal;
      return { ...paused.find(rule => rule.rule_id === rule_id)!, status: "active" };
    }) as unknown as typeof client.automationUpdate;
    const { refresh } = useAutomationStore.getState();
    await refresh(client);
    const failures = () => [...useAutomationStore.getState().resumeFailures];

    // 화면과 무관하게 스토어에 남는다: 어느 규칙이 왜 거절됐는지.
    const { ids, failed } = await resumeAllPausedRules(client);
    expect(ids).toEqual(["a", "b", "c", "d"]);
    expect(failed).toHaveLength(3);
    expect(failures()).toEqual([["b", refusals.get("b")], ["c", refusals.get("c")], ["d", refusals.get("d")]]);

    // 다시 거절되면 새 이유로 바뀌고, 재개되면 그 규칙의 이유만 사라진다.
    const again = new Error("late again");
    refusals.set("b", again);
    await expect(changeRuleStatus(client, "b", "resume")).rejects.toBe(again);
    expect(failures()).toEqual([["b", again], ["c", refusals.get("c")], ["d", refusals.get("d")]]);
    refusals.delete("b");
    await changeRuleStatus(client, "b", "resume");
    expect(failures().map(([id]) => id)).toEqual(["c", "d"]);

    // 다른 창에서 켜졌거나(c) 삭제된(d) 규칙의 이유는 목록을 다시 읽을 때 지운다. 조회가 실패한 동안은 그대로 둔다.
    automationList.mockRejectedValueOnce(new Error("offline"));
    await refresh(client);
    expect(failures().map(([id]) => id)).toEqual(["c", "d"]);
    const [a, b, c] = paused.map(rule => ({ ...rule, status: "active" as const }));
    automationList.mockResolvedValue({ rules: [a, b, c], history: [] });
    await refresh(client);
    expect(failures()).toEqual([]);
    // 켜졌던 규칙이 다시 멈춰도 지난 이유는 돌아오지 않는다.
    automationList.mockResolvedValue({ rules: [a, b, { ...c, status: "paused" }], history: [] });
    await refresh(client);
    expect(failures()).toEqual([]);
  });

  it("편집이 저장된 규칙의 재개 거절 이유만 지우고 지운 것이 있었는지 알린다", () => {
    const moved = new Error("moved");
    useAutomationStore.setState({ resumeFailures: new Map([["a", new Error("late")], ["b", moved]]) });
    expect(forgetResumeFailure("a")).toBe(true);
    const kept = useAutomationStore.getState().resumeFailures;
    expect([...kept]).toEqual([["b", moved]]);
    // 이유가 없던 규칙의 편집은 스토어를 건드리지 않는다.
    expect(forgetResumeFailure("a")).toBe(false);
    expect(useAutomationStore.getState().resumeFailures).toBe(kept);
  });

  it("멈춤 거절과 이전 연결의 재개 거절은 재개 이유로 남기지 않고 연결이 바뀌면 비운다", async () => {
    const rules = [
      { rule_id: "on", status: "active", targets: [] },
      { rule_id: "off", status: "paused", targets: [] },
    ] as unknown as AutomationRule[];
    const { client } = harness(async () => ({ rules, history: [] }));
    const refused = new Error("refused");
    client.automationUpdate = vi.fn().mockRejectedValue(refused);
    const { refresh } = useAutomationStore.getState();
    await refresh(client);
    const failures = () => [...useAutomationStore.getState().resumeFailures.keys()];

    await expect(changeRuleStatus(client, "on", "pause")).rejects.toBe(refused);
    expect(failures()).toEqual([]);
    await expect(changeRuleStatus(client, "off", "resume")).rejects.toBe(refused);
    expect(failures()).toEqual(["off"]);

    // 연결이 바뀐 뒤 도착한 이전 연결의 거절은 새 데몬의 규칙에 붙이지 않는다.
    let refuse!: (reason: Error) => void;
    client.automationUpdate = () => new Promise((_, reject) => { refuse = reject; });
    const stale = changeRuleStatus(client, "off", "resume");
    await refresh(harness(async () => ({ rules, history: [] })).client);
    expect(failures()).toEqual([]);
    refuse(refused);
    await expect(stale).rejects.toBe(refused);
    expect(failures()).toEqual([]);
  });

  it.each(["새 상태", "데몬 교체", "규칙 삭제"])("%s 뒤에 도착한 옛 멈춤 응답은 반영하지 않는다", async kind => {
    const active = { rule_id: "a", status: "active", updated_at_ms: 1, targets: [] } as unknown as AutomationRule;
    const { client, automationList } = harness(async () => ({ rules: [active], history: [] }));
    const { refresh } = useAutomationStore.getState();
    await refresh(client);
    let finish!: (rule: AutomationRule) => void;
    client.automationUpdate = () => new Promise(resolve => { finish = resolve; });
    const pending = pauseAllActiveRules(client);
    const rules = kind === "규칙 삭제" ? [] : [{ ...active, updated_at_ms: kind === "새 상태" ? 3 : 1 }];
    const result = { rules, history: [] };
    automationList.mockResolvedValueOnce(result);
    await refresh(kind === "데몬 교체" ? harness(async () => result).client : client);
    finish({ ...active, updated_at_ms: 2, status: "paused" });
    await pending;
    expect(useAutomationStore.getState().rules).toEqual(rules);
  });

  it("멈춤 응답이 유실된 규칙만 추적하고 조회 실패 뒤에도 멈춤이 확인될 때까지 유지한다", async () => {
    const rules = ["first", "second"].map(rule_id => ({ rule_id, status: "active", targets: [] } as unknown as AutomationRule));
    const { client, automationList } = harness(async () => ({ rules, history: [] }));
    const lost = new Error("socket closed");
    client.automationUpdate = vi.fn().mockResolvedValueOnce({ ...rules[0], status: "paused" }).mockRejectedValueOnce(lost);
    const { refresh } = useAutomationStore.getState();
    await refresh(client);
    await pauseAllActiveRules(client);
    const failures = () => [...useAutomationStore.getState().pauseFailures.entries()];
    expect(failures()).toEqual([["second", lost]]);
    automationList.mockRejectedValueOnce(new Error("offline"));
    await refresh(client);
    expect(useAutomationStore.getState().rules.map(rule => rule.status)).toEqual(["paused", "active"]);
    await refresh(client);
    expect(failures()).toEqual([["second", lost]]);
    automationList.mockResolvedValueOnce({ rules: rules.map(rule => ({ ...rule, status: "paused" })), history: [] });
    await refresh(client);
    expect(failures()).toEqual([]);
  });

  it("같은 규칙 ID를 쓰는 다른 데몬으로 전환하면 이전 멈춤 실패를 무시한다", async () => {
    const rules = [{ rule_id: "r", status: "active", targets: [] } as unknown as AutomationRule];
    const { client } = harness(async () => ({ rules, history: [] }));
    const other = harness(async () => ({ rules, history: [] }));
    let reject!: (error: Error) => void;
    client.automationUpdate = () => new Promise((_, fail) => { reject = fail; });
    const { refresh } = useAutomationStore.getState();
    await refresh(client);
    const request = pauseAllActiveRules(client);
    await refresh(other.client);
    reject(new Error("late error"));
    await request;
    expect(useAutomationStore.getState().pauseFailures.size).toBe(0);
  });

  /** 데몬이 "실행 상태가 바뀌었다"고 거절할 때의 오류 — 멈춤·재개·결정이 옛 버전일 때. */
  function movedExecution() {
    return new RpcClientError("REVISION_CONFLICT", "automation execution changed", false,
      { reason_code: "automation_execution_changed" });
  }

  /** 도는 규칙 하나. 갱신 시각·설정 버전은 다른 창의 멈춤·재개·편집이 있어야 바뀐다. */
  function running(rule_id: string, execution_revision: string, change: Partial<AutomationRule> = {}): AutomationRule {
    return { rule_id, status: "active", updated_at_ms: 7, rule_revision: "spec", execution_revision, targets: [], ...change } as unknown as AutomationRule;
  }

  it("request_id가 없는 검토 대상은 현재 규칙에서 제거됐으면 복원하지 않는다", () => {
    const entry = {
      at: Date.now(),
      pending: [{ rule: "r", session: "removed", version: "1" }],
      draft: { ...defaultForm(null, 0), editingRuleId: "r", sessionIds: ["removed"] },
      editRevision: "spec",
    };
    expect(restoreReviewDraft(entry, [running("r", "1")])).toBeNull();
  });

  it("복원할 때 제거된 대상만 제외하고 현재 유효한 대상은 유지한다", async () => {
    const tab = new EventTarget();
    const storage = new Map<string, string>();
    vi.stubGlobal("window", tab);
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    const valid = { session_id: "valid", phase: "paused" as const, review_id: "valid-review", review_status: "pending" as const, fires: 0 };
    const removed = { session_id: "removed", phase: "paused" as const, review_id: "removed-review", review_status: "pending" as const, fires: 0 };
    const original = { ...running("r", "1"), targets: [valid, removed] };
    const draft = { ...defaultForm(null, 0), editingRuleId: "r", sessionIds: ["valid", "removed"], editBase: original.spec };
    saveReviewReload([original], draft, undefined, []);
    const current = { ...original, targets: [valid] };
    const h = harness(async () => ({ rules: [current], history: [] }));
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      expect(useAutomationStore.getState().rules).toEqual([current]);
      expect(useAutomationStore.getState().draft?.sessionIds).toEqual(["valid"]);
    } finally {
      stop();
    }
  });

  it("모든 터미널 규칙이 검토 중이던 터미널을 조용히 빼도 새로고침 뒤 목록을 보이고 초안을 지킨다", async () => {
    // 데몬은 닫힌 터미널을 모든 터미널 규칙에서 사건 없이 빼므로 실행 버전이 그대로다.
    const storage = new Map<string, string>();
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    useAutomationStore.setState({ draft: null });
    const closed = { session_id: "closed", phase: "paused" as const, review_id: "closed-review", review_status: "pending" as const, fires: 0 };
    const original = { ...running("r", "1"), targets: [closed] };
    const draft = { ...defaultForm(null, 0), editingRuleId: "r", targetKind: "all" as const, sessionIds: [], goal: "keep", editBase: original.spec };
    saveReviewReload([original], draft, undefined, []);
    const current = { ...original, targets: [] };
    const h = harness(async () => ({ rules: [current], history: [] }));
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      expect(useAutomationStore.getState().rules).toEqual([current]);
      expect(useAutomationStore.getState().draft).toMatchObject({ targetKind: "all", goal: "keep", editingRuleId: "r" });
    } finally {
      stop();
    }
  });

  it("방금 보내거나 실패해 실행 버전이 바뀐 규칙은 다시 읽어 한 번 더 멈춘다", async () => {
    // 데몬은 규칙이 보내거나 실패할 때마다 실행 버전을 바꾼다. 보내는 중에 누른 멈춤은 옛 버전이라 거절된다.
    let rules = [running("a", "1")];
    const { client } = harness(async () => ({ rules, history: [] }));
    const moved = movedExecution();
    const update = vi.fn().mockRejectedValueOnce(moved).mockImplementationOnce(async () => {
      rules = [{ ...rules[0], status: "paused" }];
      return rules[0];
    });
    client.automationUpdate = update;
    await useAutomationStore.getState().refresh(client);
    rules = [running("a", "2")];
    const { failed } = await pauseAllActiveRules(client);
    expect(update.mock.calls).toEqual([
      [{ rule_id: "a", action: "pause", expected_execution_revision: "1" }],
      [{ rule_id: "a", action: "pause", expected_execution_revision: "2" }],
    ]);
    expect(failed).toEqual([]);
    expect(useAutomationStore.getState().rules.map(rule => rule.status)).toEqual(["paused"]);
    expect(useAutomationStore.getState().pauseFailures.size).toBe(0);
  });

  it.each([
    ["재개", { updated_at_ms: 8 }],
    ["편집", { updated_at_ms: 8, rule_revision: "edited" }],
  ] as const)("다른 곳에서 %s된 규칙은 다시 멈추지 않고 거절을 그대로 알린다", async (_kind, change) => {
    let rules = [running("a", "1")];
    const { client } = harness(async () => ({ rules, history: [] }));
    const moved = movedExecution();
    const update = vi.fn().mockRejectedValue(moved);
    client.automationUpdate = update;
    await useAutomationStore.getState().refresh(client);
    rules = [running("a", "2", change)];
    const { failed } = await pauseAllActiveRules(client);
    expect(update).toHaveBeenCalledTimes(1);
    expect(failed).toEqual([{ status: "rejected", reason: moved }]);
    expect([...useAutomationStore.getState().pauseFailures.keys()]).toEqual(["a"]);
  });

  it("거절을 읽는 사이 이미 멈추거나 끝난 규칙은 실패로 세지 않는다", async () => {
    let rules = [running("a", "1")];
    const { client } = harness(async () => ({ rules, history: [] }));
    const update = vi.fn().mockRejectedValueOnce(movedExecution());
    client.automationUpdate = update;
    await useAutomationStore.getState().refresh(client);
    rules = [running("a", "2", { status: "paused", updated_at_ms: 8 })];
    const { failed } = await pauseAllActiveRules(client);
    expect(update).toHaveBeenCalledTimes(1);
    expect(failed).toEqual([]);
    expect(useAutomationStore.getState().pauseFailures.size).toBe(0);
  });

  it("다시 읽는 동안 목록을 못 읽으면 옛 버전으로 다시 멈추지 않는다", async () => {
    let rules = [running("a", "1")];
    const { client, automationList } = harness(async () => ({ rules, history: [] }));
    const moved = movedExecution();
    const update = vi.fn().mockRejectedValue(moved);
    client.automationUpdate = update;
    await useAutomationStore.getState().refresh(client);
    automationList.mockRejectedValueOnce(new Error("offline"));
    const { failed } = await pauseAllActiveRules(client);
    expect(update).toHaveBeenCalledTimes(1);
    expect(failed).toEqual([{ status: "rejected", reason: moved }]);
  });

  it("다시 멈춘 요청도 밀리면 상한까지 다시 읽고, 넘기면 거절을 알린다", async () => {
    let revision = 0;
    const { client, automationList } = harness(async () => ({ rules: [running("a", String(revision + 1))], history: [] }));
    const update = vi.fn().mockImplementation(async () => { revision += 1; throw movedExecution(); });
    client.automationUpdate = update;
    await useAutomationStore.getState().refresh(client);
    const { failed } = await pauseAllActiveRules(client);
    expect(update.mock.calls.map(([params]) => params.expected_execution_revision)).toEqual(["1", "2", "3"]);
    expect(automationList).toHaveBeenCalledTimes(3);
    expect(failed).toHaveLength(1);
  });

  it("모두 멈춤에서 밀린 규칙만 다시 멈추고 다시 읽는 것은 한 번이다", async () => {
    let rules = [running("a", "1"), running("b", "1")];
    const { client, automationList } = harness(async () => ({ rules, history: [] }));
    let aStopped = false;
    const update = vi.fn(async ({ rule_id }: AutomationUpdateParams) => {
      if (rule_id === "a" && !aStopped) {
        // 첫 멈춤이 데몬에 닿기 전에 a가 한 번 보냈다.
        aStopped = true;
        rules = rules.map(rule => rule.rule_id === "a" ? running("a", "2") : rule);
        throw movedExecution();
      }
      rules = rules.map(rule => rule.rule_id === rule_id ? { ...rule, status: "paused" as const } : rule);
      return { ...rules.find(rule => rule.rule_id === rule_id)! };
    });
    client.automationUpdate = update;
    await useAutomationStore.getState().refresh(client);
    const { failed } = await pauseAllActiveRules(client);
    expect(update.mock.calls.map(([params]) => `${params.rule_id}:${params.expected_execution_revision}`)).toEqual(["a:1", "b:1", "a:2"]);
    expect(automationList).toHaveBeenCalledTimes(2);
    expect(failed).toEqual([]);
    expect(useAutomationStore.getState().rules.map(rule => rule.status)).toEqual(["paused", "paused"]);
  });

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

  it("대량 규칙의 실행 횟수만 갱신할 때 긴 단계 본문을 직렬화하지 않고 단계 변경은 반영한다", async () => {
    const rules = Array.from({ length: 32 }, (_, i): AutomationRule => ({
      rule_id: `bulk-${i}`, status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "driver", target: { kind: "all" }, trigger: { kind: "agent_done" },
        text: "", submit: true, pause_on_user_input: true,
        steps: Array.from({ length: 40 }, (_, j) => `step-${i}-${j} ` + "x".repeat(490)) },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }],
    }));
    const { client } = harness(async () => ({ rules: structuredClone(rules), history: [] }));
    const { refresh } = useAutomationStore.getState();
    await refresh(client);
    const first = useAutomationStore.getState().rules;
    rules[0].targets[0].fires++;
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      await refresh(client);
      expect(stringify.mock.results.some(result => result.value?.includes("step-0-39"))).toBe(false);
    } finally {
      stringify.mockRestore();
    }
    const next = useAutomationStore.getState().rules;
    expect(next[0].targets[0].fires).toBe(1);
    expect(next[0].spec).toBe(first[0].spec);
    expect(next[1]).toBe(first[1]);
    rules[0].spec.steps![39] = "changed";
    await refresh(client);
    expect(useAutomationStore.getState().rules[0].spec.steps![39]).toBe("changed");
  });

  it("같은 조회 결과는 기존 규칙·대상·기록 객체를 재사용하고 바뀐 대상만 새로 만든다", async () => {
    const original = {
      rules: [{
        rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1, ended_reason: null,
        spec: { name: "driver", target: { kind: "all" }, agents: [], trigger: { kind: "agent_done" }, text: "continue", submit: true, pause_on_user_input: true },
        targets: [
          { session_id: "sess-a", phase: "watching", fires: 1 },
          { session_id: "sess-b", phase: "watching", fires: 2 },
        ],
      }],
      history: [{ rule_id: "r-1", change: "fired", session_id: "sess-b", text: "continue", at_ms: 10 }],
    } as AutomationListResult;
    let result = original;
    const firstClient = harness(() => Promise.resolve(result)).client;
    await useAutomationStore.getState().refresh(firstClient);
    const first = useAutomationStore.getState();

    const received = structuredClone(original);
    received.rules[0].targets[0].fires = 2;
    result = received;
    await useAutomationStore.getState().refresh(firstClient);
    const second = useAutomationStore.getState();
    expect(second.rules[0]).not.toBe(first.rules[0]);
    expect(second.rules[0].spec).toBe(first.rules[0].spec);
    expect(second.rules[0].targets[0]).not.toBe(first.rules[0].targets[0]);
    expect(second.rules[0].targets[1]).toBe(first.rules[0].targets[1]);
    expect(second.history[0]).toBe(first.history[0]);

    result = structuredClone(received);
    await useAutomationStore.getState().refresh(firstClient);
    expect(useAutomationStore.getState()).toBe(second);
    expect(useAutomationStore.getState().rules[0]).toBe(second.rules[0]);
    expect(useAutomationStore.getState().history[0]).toBe(second.history[0]);
  });

});

describe("startAutomationSync", () => {
  it("백그라운드에서 전체 일시정지를 읽고 낮은 revision의 늦은 응답은 버린다", async () => {
    useWorkbenchStore.setState({ page: "terminal" });
    const h = harness();
    let report = { revision: 4, paused: true, providers: [], recent: [] };
    h.client.automationProviders = vi.fn(async () => structuredClone(report));
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      expect(useAutomationStore.getState()).toMatchObject({ providerPaused: true, providerRevision: 4 });
      report = { revision: 5, paused: false, providers: [], recent: [] };
      h.emit({ change: "updated" });
      await settle();
      expect(useAutomationStore.getState()).toMatchObject({ providerPaused: false, providerRevision: 5 });
      confirmProviderPause({ revision: 4, paused: true });
      expect(useAutomationStore.getState()).toMatchObject({ providerPaused: false, providerRevision: 5 });
    } finally {
      stop();
    }
  });
  it.each(["draft", "sensitive"] as const)(
    "승인 응답 후 전송 확인 중 새로고침은 과거 승인을 차단하고 안전한 입력만 복구한다 (%s)", async scenario => {
      const tab = new EventTarget();
      const storage = new Map<string, string>();
      vi.stubGlobal("window", tab);
      vi.stubGlobal("sessionStorage", {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      });
      const receipt = { request_id: "fire-1", target_count: 1, status: "completed" } as const;
      const pending = {
        rule_id: "r", rule_revision: "spec", execution_revision: "36893488147419103231",
        status: "active", created_at_ms: 1, updated_at_ms: 1,
        spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
          text: "", writer: { goal: "server goal" }, protected: true, submit: true, pause_on_user_input: true },
        targets: [{ session_id: "a", phase: "paused", fires: 0, manual_fire: receipt,
          review_id: "single-use", review_status: "pending", reason_code: "ai-approval", pending_text: "private proposal" }],
      } satisfies AutomationListResult["rules"][number];
      const sending = { ...pending, execution_revision: "36893488147419103232", targets: [{
        session_id: "a", phase: "watching" as const, fires: 0, manual_fire: receipt,
        review_status: "approved" as const, reason_code: "approved", in_flight: true,
      }] };
      const waiting = { rules: [pending], history: [] };
      const old = harness(async () => waiting);
      old.client.automationUpdate = vi.fn(async () => sending);
      const state = useAutomationStore.getState;
      const priorDraft = state().draft;
      let stop = startAutomationSync(old.client);
      try {
        await settle();
        old.automationList.mockRejectedValueOnce(Error("delivery status unavailable"));
        const command = { rule_id: "r", session_id: "a", review_id: "single-use", action: "approve" } as const;
        expect(await submitReview(old.client, command)).toBe("confirmed");
        expect(state().reviewRequests).toEqual([]);
        expect(state().rules).toEqual([sending]);
        const draft = { ...defaultForm(null, 0), text: scenario === "draft" ? "next input" : "token=hidden-value" };
        useAutomationStore.setState({ draft });
        tab.dispatchEvent(new Event("pagehide"));
        const saved = [...storage.values()].join("");
        expect(saved).toContain(sending.execution_revision);
        expect(saved).not.toMatch(/single-use|private proposal|server goal|hidden-value/);
        stop();
        useAutomationStore.setState({ rules: [], draft: null, loaded: false, history: [] });
        const delivered = { ...sending, execution_revision: "36893488147419103233", targets: [{
          session_id: "a", phase: "watching" as const, fires: 1, last_pty_submitted: true, manual_fire: receipt,
        }] };
        const fresh = harness(async () => ({ rules: [delivered], history: [] }));
        fresh.automationList.mockResolvedValueOnce(waiting);
        fresh.client.automationUpdate = vi.fn(async () => delivered);
        stop = startAutomationSync(fresh.client);
        await settle();
        expect(state()).toMatchObject({ reviewSyncRequired: true, rules: [], draft: null });
        expect(await submitReview(fresh.client, command)).toBe("superseded");
        await state().refresh(fresh.client);
        expect(state()).toMatchObject({ reviewSyncRequired: false, rules: [delivered] });
        // 저장소를 거친 초안은 값이 없는 선택 필드(`endAtMs`)를 잃는다.
        expect(state().draft).toEqual(scenario === "draft" ? draft : null);
        expect(await submitReview(fresh.client, command)).toBe("changed");
        expect(fresh.client.automationUpdate).not.toHaveBeenCalled();
        expect(old.client.automationUpdate).toHaveBeenCalledTimes(1);
        tab.dispatchEvent(new Event("pagehide"));
        expect(storage.size).toBe(0);
      } finally {
        stop();
        useAutomationStore.setState({ draft: priorDraft });
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(["stale-first", "completion-first"] as const)(
    "승인 처리 후 응답 전 새로고침은 실행 영수증과 최신 입력만 복원한다 (%s)", async order => {
      const tab = new EventTarget();
      const storage = new Map<string, string>();
      vi.stubGlobal("window", tab);
      vi.stubGlobal("sessionStorage", {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      });
      const receipt = { request_id: "fire-1", target_count: 1, status: "completed" } as const;
      const rule = {
        rule_id: "r", rule_revision: "spec", execution_revision: "36893488147419103231",
        status: "active", created_at_ms: 1, updated_at_ms: 1,
        spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
          text: "", writer: { goal: "goal" }, protected: true, submit: true, pause_on_user_input: true },
        targets: [{ session_id: "a", phase: "paused", fires: 0, review_id: "single-use", manual_fire: receipt,
          reason_code: "ai-approval", review_status: "pending", pending_text: "private proposal" }],
      } satisfies AutomationListResult["rules"][number];
      const waiting = { rules: [rule], history: [] };
      const delivered = { ...rule, execution_revision: "36893488147419103233",
        targets: [{ session_id: "a", phase: "watching" as const, fires: 1, last_pty_submitted: true, manual_fire: receipt }] };
      const committed: AutomationListResult = { rules: [delivered], history: [{
        rule_id: "r", session_id: "a", change: "fired", at_ms: 2,
        audit: { proposal_id: "audit-1", submit: true, trigger: "every" },
      }] };
      const old = harness(async () => waiting);
      let release!: () => void;
      const delayed = new Promise<typeof delivered>(resolve => { release = () => resolve(delivered); });
      old.client.automationUpdate = vi.fn(() => delayed);
      const state = useAutomationStore.getState;
      const priorDraft = state().draft;
      let stop = startAutomationSync(old.client);
      try {
        await settle();
        const approve = { rule_id: "r", session_id: "a", review_id: "single-use", action: "approve" } as const;
        const late = submitReview(old.client, approve);
        if (order === "completion-first") {
          old.automationList.mockResolvedValueOnce(committed);
          await state().refresh(old.client);
          expect(state().rules).toEqual([delivered]);
        }
        const draft = { ...defaultForm(null, 0), text: "after click" };
        useAutomationStore.setState({ draft });
        tab.dispatchEvent(new Event("pagehide"));
        expect([...storage.values()].join("")).not.toMatch(/single-use|private proposal/);
        stop();
        useAutomationStore.setState({ rules: [], draft: null, loaded: false, history: [] });
        const fresh = harness(async () => committed);
        fresh.client.automationUpdate = vi.fn(async () => delivered);
        fresh.automationList.mockResolvedValueOnce(waiting);
        const commits: unknown[] = [];
        const unsubscribe = useAutomationStore.subscribe(s => {
          if (!s.reviewSyncRequired) commits.push([s.rules, s.history, s.draft]);
        });
        try {
          stop = startAutomationSync(fresh.client);
          await settle();
          if (order === "completion-first") {
            expect(state().reviewSyncRequired).toBe(true);
            await state().refresh(fresh.client);
          }
          release();
          expect(await late).toBe("superseded");
          expect(fresh.automationList).toHaveBeenCalledTimes(2);
          fresh.automationList.mockResolvedValueOnce(waiting);
          await state().refresh(fresh.client);
          expect(await submitReview(fresh.client, approve)).toBe("changed");
          expect(commits).toEqual([[[delivered], committed.history, draft]]);
          expect(fresh.client.automationUpdate).not.toHaveBeenCalled();
          expect(old.client.automationUpdate).toHaveBeenCalledTimes(1);
        } finally {
          unsubscribe();
        }
      } finally {
        release();
        stop();
        useAutomationStore.setState({ draft: priorDraft });
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(["pending", "delivered", "typing", "cleared", "sensitive", "ai", "manual-time", "invalid-time"] as const)(
    "승인 대기 중 새로고침은 데몬 확인 후에만 최신 폼과 실행을 복원한다 (%s)", async scenario => {
      const tab = new EventTarget();
      const storage = new Map<string, string>();
      vi.stubGlobal("window", tab);
      vi.stubGlobal("sessionStorage", {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      });
      const target = { session_id: "a", phase: "paused", fires: 0, review_id: "approval-token",
        reason_code: "ai-approval", review_status: "pending", pending_text: "daemon proposal",
        manual_fire: { request_id: "fire", target_count: 1, status: "completed" } } as const;
      const pending = {
        rule_id: "r", rule_revision: "spec", execution_revision: "36893488147419103231",
        status: "active", created_at_ms: 1, updated_at_ms: 1,
        spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
          text: "", writer: { goal: "server goal" }, protected: true, submit: true, pause_on_user_input: true },
        targets: [target],
      } satisfies AutomationListResult["rules"][number];
      const done = { ...pending, execution_revision: "36893488147419103232",
        targets: [{ session_id: "a", phase: "watching" as const, fires: 1, last_pty_submitted: true }] };
      const command = { rule_id: "r", session_id: "a", review_id: target.review_id, action: "approve" } as const;
      const old = harness(async () => ({ rules: [pending], history: [] }));
      let release!: () => void;
      const delayed = new Promise<typeof done>(resolve => { release = () => resolve(done); });
      old.client.automationUpdate = vi.fn(() => delayed);
      const state = useAutomationStore.getState;
      const previousDraft = state().draft;
      let stop = startAutomationSync(old.client);
      try {
        await settle();
        const form = { ...defaultForm(null, 0), text: scenario === "sensitive" ? "token=hidden-value" : "local edit" };
        if (scenario === "ai") {
          form.textMode = "ai";
          form.goal = "check the latest test results";
        }
        if (scenario === "manual-time") {
          form.onceAt = "2027-01-03T10:30";
          form.onceAtMs = undefined;
        }
        if (scenario === "invalid-time") form.onceAtMs = Number.MAX_SAFE_INTEGER;
        useAutomationStore.setState({ draft: form });
        const late = submitReview(old.client, command);
        tab.dispatchEvent(new Event("pagehide"));
        const saved = [...storage.values()].join("");
        for (const value of ["hidden-value", "server goal", target.pending_text, target.review_id]) {
          expect(saved).not.toContain(value);
        }
        stop();
        useAutomationStore.setState({ rules: [], draft: null, loaded: false, reviewSyncRequired: false });
        const fresh = scenario === "delivered" ? done : pending;
        const next = harness(async () => ({ rules: [fresh], history: [] }));
        next.client.automationUpdate = vi.fn(async () => done);
        next.automationList.mockResolvedValueOnce({ rules: [{ ...pending, execution_revision: "36893488147419103230" }], history: [] });
        next.automationList.mockResolvedValueOnce({ rules: [{ ...pending, targets: [{
          ...target, manual_fire: { ...target.manual_fire, request_id: "wrong" },
        }] }], history: [] });
        stop = startAutomationSync(next.client);
        await settle();
        expect(state()).toMatchObject({ rules: [], reviewSyncRequired: true, draft: null });
        await state().refresh(next.client);
        expect(state()).toMatchObject({ rules: [], reviewSyncRequired: true, draft: null });
        expect(await submitReview(next.client, command)).toBe("superseded");
        const newer = { ...form, text: "edited in the new document" };
        const loading = state().refresh(next.client);
        if (scenario === "typing" || scenario === "cleared") useAutomationStore.setState({ draft: newer });
        if (scenario === "cleared") useAutomationStore.setState({ draft: null });
        const commits: unknown[] = [];
        const unsubscribe = useAutomationStore.subscribe(s => commits.push([s.rules, s.draft, s.reviewSyncRequired]));
        await loading;
        release();
        expect(await late).toBe("superseded");
        unsubscribe();
        const expected = scenario === "typing" ? newer
          : scenario === "sensitive" || scenario === "cleared" || scenario === "invalid-time" ? null : form;
        expect(commits).toEqual([[[fresh], expected, false]]);
        expect(storage.size).toBe(0);
        expect(next.client.automationUpdate).not.toHaveBeenCalled();
        expect(old.client.automationUpdate).toHaveBeenCalledTimes(1);
      } finally {
        release();
        stop();
        useAutomationStore.setState({ draft: previousDraft });
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(["연결 해제", "재연결", "세대 변경"])("%s 후 이전 연결의 재시도 응답은 대상 상태를 바꾸지 않는다", async event => {
    const rule = {
      rule_id: "r", rule_revision: "spec", execution_revision: "10",
      status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "retry", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
        text: "", writer: { goal: "review" }, submit: true, pause_on_user_input: true },
      targets: [{ session_id: "a", phase: "watching", fires: 0, reason_code: "ai-error", detail: "timeout" }],
    } satisfies AutomationListResult["rules"][number];
    const h = harness(async () => ({ rules: [structuredClone(rule)], history: [] }));
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    h.client.automationUpdate = vi.fn(async () => {
      await gate;
      if (event === "연결 해제") throw new Error("offline");
      return rule;
    });
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      const pending = retryTarget(h.client, "r", "a");
      expect(h.client.automationUpdate).toHaveBeenCalledTimes(1);
      if (event !== "세대 변경") publishTransportStatus({ connected: false, generation: 1 });
      if (event !== "연결 해제") publishTransportStatus({ connected: true, generation: 2 });
      await settle();
      expect(h.automationList).toHaveBeenCalledTimes(event === "연결 해제" ? 1 : 2);
      finish();
      const result = await pending;
      expect(useAutomationStore.getState().rules[0].targets).toEqual(rule.targets);
      expect(result).toBe("superseded");
    } finally { stop(); }
  });

  it("재연결 조회는 끊긴 요청을 기다리지 않고 승인·진행·버전을 한 번에 복원한다", async () => {
    const pending = {
      rule_id: "r", rule_revision: "spec", execution_revision: "36893488147419103231",
      status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
        text: "", writer: { goal: "review" }, protected: true, submit: true, pause_on_user_input: true },
      targets: [{ session_id: "a", phase: "paused", fires: 0, review_id: "review",
        reason_code: "ai-approval", review_status: "pending", pending_text: "original" }],
    } satisfies AutomationListResult["rules"][number];
    const completed = { ...pending, execution_revision: "36893488147419103232",
      targets: [{ session_id: "a", phase: "watching" as const, fires: 1, last_pty_submitted: true }] };
    const initial = { rules: [pending], history: [], history_revision: "first" };
    const h = harness(async () => initial);
    const state = useAutomationStore.getState;
    const priorDraft = state().draft;
    const request = { rule_id: "r", session_id: "a", action: "approve", review_id: "review" } as const;
    let releaseOld!: () => void, releaseNew!: () => void, releaseApproval!: () => void;
    const approval = new Promise<void>(resolve => { releaseApproval = resolve; });
    h.client.automationUpdate = vi.fn(async () => { await approval; return completed; });
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      h.automationList.mockImplementationOnce(() => new Promise(resolve => {
        releaseOld = () => resolve(initial);
      }));
      pollAutomation(h.client);
      const decision = submitReview(h.client, request);
      expect(h.client.automationUpdate).toHaveBeenCalledWith({ ...request,
        expected_rule_revision: "spec", expected_execution_revision: pending.execution_revision });
      publishTransportStatus({ connected: false, generation: 1 });
      const draft = { ...defaultForm(null, 0), name: "latest local edit" };
      useAutomationStore.setState({ draft });
      h.automationList.mockResolvedValueOnce({ ...initial, history_revision: "stale",
        rules: [{ ...pending, execution_revision: "36893488147419103230" }] });
      publishTransportStatus({ connected: true, generation: 2 });
      await settle();
      expect(h.automationList).toHaveBeenCalledTimes(3);
      expect(state()).toMatchObject({ reviewSyncRequired: true, historyRevision: "first" });
      expect(await submitReview(h.client, request)).toBe("superseded");
      h.automationList.mockImplementationOnce(() => new Promise(resolve => {
        releaseNew = () => resolve({ rules: [completed], history: [], history_revision: "final" });
      }));
      pollAutomation(h.client);
      releaseOld();
      releaseApproval();
      expect(await decision).toBe("superseded");
      await settle();
      pollAutomation(h.client);
      expect(h.automationList).toHaveBeenCalledTimes(4);
      const commits: unknown[] = [];
      const unsubscribe = useAutomationStore.subscribe(s => {
        commits.push([s.reviewSyncRequired, s.historyRevision, s.rules, s.reviewRequests]);
      });
      releaseNew();
      await settle();
      unsubscribe();
      expect(commits).toEqual([[false, "final", [completed], []]]);
      expect(state().draft).toBe(draft);
      expect(await submitReview(h.client, request)).toBe("changed");
      expect(h.client.automationUpdate).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      useAutomationStore.setState({ draft: priorDraft });
    }
  });

  it("재접속 후 더 늦게 조회된 과거 실행은 만료된 승인 버튼을 되살리지 않는다", async () => {
    const pending = {
      rule_id: "r", status: "active", created_at_ms: 1, updated_at_ms: 1,
      execution_revision: "36893488147419103231",
      spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
        text: "", writer: { goal: "review" }, protected: true, submit: true, pause_on_user_input: true },
      targets: [{ session_id: "a", phase: "paused", fires: 0, review_id: "old",
        reason_code: "ai-approval", review_status: "pending", pending_text: "old input" }],
    } satisfies AutomationListResult["rules"][number];
    const recovered = { ...pending, status: "ended" as const, targets: [], ended_reason: "daemon-restart",
      execution_revision: "36893488147419103232", recovered_approval: "submitted" as const };
    const h = harness(async () => ({ rules: [pending], history: [] }));
    h.client.automationUpdate = vi.fn(async () => pending);
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      publishTransportStatus({ connected: false, generation: 1 });
      h.automationList.mockResolvedValueOnce({ rules: [recovered], history: [] });
      publishTransportStatus({ connected: true, generation: 2 });
      await settle();
      expect(useAutomationStore.getState().rules).toEqual([recovered]);
      await useAutomationStore.getState().refresh(h.client);
      expect(useAutomationStore.getState().rules).toEqual([recovered]);
      expect(await submitReview(h.client, {
        rule_id: "r", session_id: "a", action: "approve", review_id: "old",
      })).toBe("changed");
      expect(h.client.automationUpdate).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it.each(["exit", "reconnect"] as const)("%s 후 도착한 이전 연결의 승인 성공은 현재 검토를 덮어쓰지 않는다", async event => {
    const rule: AutomationRule = {
      rule_id: "r", status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "review", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
        text: "", writer: { goal: "review" }, protected: true, submit: true, pause_on_user_input: true },
      targets: [{ session_id: "a", phase: "paused", fires: 0, reason_code: "ai-approval",
        review_status: "pending", review_id: "old", pending_text: "original" }],
    };
    let current = rule;
    const h = harness(async () => ({ rules: [current], history: [] }));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.client.automationUpdate = vi.fn(async (): Promise<AutomationRule> => {
      await gate;
      return { ...rule, targets: [{ session_id: "a", phase: "watching", fires: 1, review_status: "approved" }] };
    });
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startAutomationSync(h.client);
    const state = useAutomationStore.getState;
    try {
      await settle();
      const request = { rule_id: "r", session_id: "a", review_id: "old", action: "approve" } as const;
      const late = submitReview(h.client, request);
      expect(state().reviewRequests).toHaveLength(1);
      if (event === "exit") {
        current = { ...rule, targets: [{ session_id: "a", phase: "done", fires: 0, reason_code: "session-exited" }] };
        h.emitEvent({ kind: "session.exited", payload: {
          session_id: "a", exit_code: 0, descendants_remaining: false, reason: "process_exit",
        } });
        expect(state().rules[0].targets[0].pending_text).toBeUndefined();
      } else {
        publishTransportStatus({ connected: false, generation: 1 });
        expect(state().reviewSyncRequired).toBe(true);
        expect(await submitReview(h.client, request)).toBe("superseded");
        current = { ...rule, targets: [{ ...rule.targets[0], review_id: "fresh", pending_text: "new" }] };
        publishTransportStatus({ connected: true, generation: 2 });
        expect(state().reviewSyncRequired).toBe(true);
      }
      await settle();
      expect(state().reviewRequests).toEqual([]);
      expect(state().reviewSyncRequired).toBe(false);
      const reads = h.automationList.mock.calls.length;
      release();
      expect(await late).toBe("superseded");
      expect(h.automationList).toHaveBeenCalledTimes(reads);
      expect(h.client.automationUpdate).toHaveBeenCalledTimes(1);
      expect(state().rules[0].targets).toEqual(current.targets);
    } finally {
      release();
      stop();
    }
  });

  it("화면 조회와 배경 조회는 진행 중인 요청을 공유하고 실제 변경만 한 번 더 읽는다", async () => {
    vi.useFakeTimers();
    const page = useWorkbenchStore.getState().page;
    useWorkbenchStore.setState({ page: "automation" });
    const result = { rules: [{ rule_id: "r", status: "active" } as AutomationRule], history: [] };
    let release!: () => void;
    const h = harness(async () => result);
    h.automationList.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(result); }));
    const stop = startAutomationSync(h.client);
    try {
      pollAutomation(h.client);
      pollAutomation(h.client);
      expect(h.automationList).toHaveBeenCalledTimes(1);
      h.emit({ change: "updated" });
      release();
      await settle();
      expect(h.automationList).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(BACKGROUND_REFRESH_MS);
      expect(h.automationList).toHaveBeenCalledTimes(2);
      useWorkbenchStore.setState({ page: "terminal" });
      await vi.advanceTimersByTimeAsync(BACKGROUND_REFRESH_MS);
      expect(h.automationList).toHaveBeenCalledTimes(3);
    } finally {
      stop();
      useWorkbenchStore.setState({ page });
    }
  });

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

  it.each(["live", "reconnect"])("일회성 컨텍스트 실패 알림은 자동 재시도 대신 재승인을 안내한다 (%s)", async source => {
    const rule: AutomationRule = {
      rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "review", trigger: { kind: "manual_context" }, target: { kind: "all" },
        text: "", writer: { goal: "review" }, protected: true, submit: true, pause_on_user_input: true },
      targets: [{ session_id: "a", phase: "watching", fires: 0, reason_code: "ai-rate-limited" }],
    };
    const failure: AutomationChangedPayload = {
      rule_id: rule.rule_id, change: "failed", session_id: "a", reason_code: "ai-rate-limited",
      name: rule.spec.name, at_ms: 1_800_000_000_000,
    };
    const h = harness(async () => ({ rules: [rule], history: [] }));
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      h.automationList.mockResolvedValue({ rules: [rule], history: [failure] });
      if (source === "live") h.emit(failure);
      else publishTransportStatus({ connected: true, generation: 2 });
      await settle();
      expect(useNotificationStore.getState().items).toMatchObject([{ detail: t("context.rateLimited") }]);
      expect(useWorkbenchStore.getState().toast).toContain(t("context.rateLimited"));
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

  it("구 데몬의 민감한 초안은 알림·토스트에서 가리고 복사 대상으로 남기지 않는다", async () => {
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      h.emit({ change: "paused", reason_code: "cli-draft", text: "curl --token hide-this", name: "API_KEY=hide-this" });
      await settle();
      const notice = useNotificationStore.getState().items[0];
      expect(notice.title).toBe("[redacted]");
      expect(notice.draftText).toBeUndefined();
      expect(notice.detail).not.toContain("hide-this");
      expect(useWorkbenchStore.getState().toast).not.toContain("hide-this");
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

  it("독립 이벤트 ID를 가진 새 초안 뒤에 늦게 도착한 이전 응답을 복구하지 않는다", async () => {
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      for (const at_ms of [1, 3, 2]) {
        h.emit({ change: "paused", event_id: "event-" + at_ms, reason_code: "cli-draft",
          session_id: "sess-1", text: "draft-" + at_ms, at_ms });
      }
      await settle();
      expect(useNotificationStore.getState().items.map(item => item.draftText)).toEqual(["draft-3"]);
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
    vi.stubGlobal("window", new EventTarget());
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
      useWorkbenchStore.setState({ toast: null });
      vi.unstubAllGlobals();
    }
  });

  it("규칙이 멈추거나(키·요청 거절) 끝나면 창이 숨어 있을 때 데스크톱 알림으로 알린다 — 조용한 변화는 알리지 않는다", async () => {
    // 밤새 돌린 규칙: 창이 숨어 있는 동안 토스트는 보이지 않고 4초면 사라진다. 키가 거절돼
    // 멈추거나 끝낼 시각에 끝난 것은 알림 센터에만 남았다 — 돌아온 사람은 멈춘 줄도 몰랐다.
    vi.stubGlobal("window", new EventTarget());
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
      useWorkbenchStore.setState({ toast: null });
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
