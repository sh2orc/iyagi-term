/**
 * AI 실패 결과 → 앱 상태 반영 경로(목 응답만, 네트워크 호출 없음).
 *
 * 데몬이 보내는 `automation.changed` 실패 이벤트와 목록 조회가 앱 상태에 어떻게 실리는지: 대상 상태에는 데몬의
 * 원문이 그대로 남고, 사람이 읽는 곳(토스트·알림 센터·상단 바 요약)에는 사용자 언어의 원인이 실린다.
 * AI가 기다리자고 하거나 거절한 이유는 사용자가 할 일이라 문장에 함께 남는다.
 */
import { afterEach, expect, it, vi } from "vitest";
import type { DaemonEvent } from "../daemon/client";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationListResult } from "../../generated/AutomationListResult";
import type { AutomationRule } from "../../generated/AutomationRule";
import { useNotificationStore } from "../notifications/notificationStore";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { makeLeaf } from "../terminal/splitTree";
import { resolveLanguage, t, translate, useI18nStore } from "../../i18n";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import { automationFailureText, automationLoopStatus } from "./automationLoopStatus";
import { startAutomationSync, useAutomationStore } from "./automationStore";

const NOW = 1_800_000_000_000;
const WAITING = "the AI asked to wait for the user (Which database should I migrate?) — asking again later";
const BAD_INSTRUCTION = "invalid next instruction";
const UNSCHEDULABLE = "local scheduler cannot admit this model call";
// 키체인이 저장된 AI 키 읽기를 거절했을 때 데몬이 남기는 문장(2026-12-24 실제 로그의 OS 상태 코드).
const KEY_DENIED = "the saved API key could not be read from the OS credential store (credential_denied -25293)";
const keyDenied = (language: "ko" | "en") => [
  translate(language, "automation.ai.storeError.read"), translate(language, "automation.ai.storeError.cause.denied"),
  translate(language, "automation.ai.storeError.status", { status: -25293 }),
].join(" ");

function pane(leafId: string, sessionId: string): PaneMeta {
  return { leafId, sessionId, title: "zsh", phase: "live" } as unknown as PaneMeta;
}

/** 데몬 목록에 남아 있는, AI 실패로 다음 차례를 기다리는 대상. */
function failedRule(sessionId: string, detail: string): AutomationRule {
  return {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1,
    spec: {
      name: "driver", target: { kind: "sessions", session_ids: [sessionId] }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "g" }, submit: true, pause_on_user_input: true,
    },
    targets: [{ session_id: sessionId, phase: "watching", fires: 0, reason_code: "ai-error", detail, next_fire_at_ms: NOW + 60_000 }],
  };
}

/** 목 클라이언트: 구독한 리스너에게 이벤트를 그대로 건넨다. */
function harness(list: () => Promise<AutomationListResult>) {
  let listener: ((event: DaemonEvent) => void) | null = null;
  const client = {
    events: { subscribe(subscriber: (event: DaemonEvent) => void) { listener = subscriber; return { dispose: () => undefined }; } },
    automationList: vi.fn(list),
  } as unknown as Parameters<typeof startAutomationSync>[0];
  return {
    client,
    emit: (payload: Partial<AutomationChangedPayload>) => listener?.({
      kind: "automation.changed", payload: { rule_id: "r-1", change: "failed", at_ms: NOW, ...payload },
    } as DaemonEvent),
  };
}

const settle = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };
const initialTabs = useWorkbenchStore.getState().tabs;

afterEach(() => {
  useAutomationStore.setState({ rules: [], reviewSyncRequired: false, reviewRequests: [], fieldMutations: [], regenerations: [], pauseFailures: new Map(), providerPaused: false, providerRevision: null, ruleStatusFilter: "all", ruleSort: "priority", history: [], loaded: false, unsupported: false, error: null });
  useNotificationStore.setState({ items: [], panelOpen: false });
  useWorkbenchStore.setState({ toast: null, panes: {}, tabs: initialTabs });
  useI18nStore.setState({ language: "ko" });
  vi.restoreAllMocks();
  resetTransportFeedForTests();
});

it.each([
  ["ko", WAITING, "AI가 사용자 응답을 기다리자고 답했습니다 (Which database should I migrate?) — 잠시 뒤 다시 묻습니다"],
  ["en", WAITING, "The AI asked to wait for the user (Which database should I migrate?) — it will be asked again later"],
  ["ko", BAD_INSTRUCTION, "AI가 보낸 다음 지시 형식이 올바르지 않아 보내지 않았습니다"],
  ["ko", UNSCHEDULABLE, "이 컴퓨터의 자원 한도로 AI 호출을 할 수 없습니다"],
  ["ko", KEY_DENIED, keyDenied("ko")],
  ["en", KEY_DENIED, keyDenied("en")],
])("AI 실패 결과가 대상 상태·토스트·알림 센터·상단 바 요약에 실린다 (%s, %s)", async (language, detail, cause) => {
  useI18nStore.setState({ language: language as "ko" | "en" });
  const rule = failedRule("sess-2", detail);
  const h = harness(() => Promise.resolve({ rules: [rule], history: [] }));
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-2", title: "web", root: makeLeaf("b", "view-b") }],
    panes: { b: pane("b", "sess-2") },
    toast: null,
  });
  publishTransportStatus({ connected: true, generation: 1 });
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    // 목록 조회 결과: 데몬이 남긴 원문이 대상 상태에 그대로 있다.
    expect(useAutomationStore.getState().rules[0]?.targets[0]).toMatchObject({ reason_code: "ai-error", detail });

    // 같은 실패의 실시간 이벤트: 사람이 읽는 곳에는 사용자 언어의 원인이 실린다.
    h.emit({ session_id: "sess-2", reason_code: "ai-error", name: "driver", detail, at_ms: NOW + 1 });
    await settle();
    // 터미널 제목은 같은 이름이 둘 이상일 때만 "탭 · 제목"으로 가린다 — 여기서는 하나뿐이다.
    const reason = `${t("automation.reason.ai-error")}: ${cause}`;
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.failed", { rule: "driver · zsh", reason }));
    expect(useNotificationStore.getState().items).toMatchObject([{ detail: reason }]);
    expect(useNotificationStore.getState().items[0]?.detail).not.toContain(detail);

    // 상단 바 요약은 대상 상태의 원문에서 원인을 읽는다.
    expect(automationLoopStatus(useAutomationStore.getState().rules, NOW)).toMatchObject({ failures: 1, retryAtMs: NOW + 60_000 });
    expect(useWorkbenchStore.getState().toast).not.toContain("{reason}");
  } finally {
    stop();
  }
});

it("AI가 기다리자고 한 이유에 비밀번호 같은 낱말이 있어도 기다린다는 사실은 알리고 이유만 가린다", async () => {
  // 에이전트에게 없는 비밀번호가 필요할 때 데몬이 그대로 보내는 문장 — 값은 없다.
  const reason = "The agent needs the production database password to run the migration";
  const detail = `the AI asked to wait for the user (${reason}) — asking again later`;
  const rule = failedRule("sess-4", detail);
  const h = harness(() => Promise.resolve({ rules: [rule], history: [] }));
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-4", title: "web", root: makeLeaf("d", "view-d") }],
    panes: { d: pane("d", "sess-4") },
    toast: null,
  });
  publishTransportStatus({ connected: true, generation: 1 });
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    h.emit({ session_id: "sess-4", reason_code: "ai-error", name: "driver", detail, at_ms: NOW + 1 });
    await settle();
    const cause = "AI가 사용자 응답을 기다리자고 답했습니다 ([redacted]) — 잠시 뒤 다시 묻습니다";
    const text = `${t("automation.reason.ai-error")}: ${cause}`;
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.failed", { rule: "driver · zsh", reason: text }));
    expect(useNotificationStore.getState().items).toMatchObject([{ detail: text }]);
    // 규칙 줄·상단 바가 읽는 대상 상태도 같다: 원인은 남고, 모델이 쓴 이유는 어디에도 없다.
    const loop = automationLoopStatus(useAutomationStore.getState().rules, NOW);
    expect(loop).toMatchObject({ failures: 1, cause: "hold" });
    expect(automationFailureText(loop.detail, "ko")).toBe(cause);
    expect(JSON.stringify([useAutomationStore.getState().rules, useNotificationStore.getState().items, useWorkbenchStore.getState().toast]))
      .not.toContain("password");
  } finally {
    stop();
  }
});

it("모르는 실패 문장은 앱 상태의 원문 그대로 알린다", async () => {
  const detail = "policy refused";
  const rule = failedRule("sess-3", detail);
  const h = harness(() => Promise.resolve({ rules: [rule], history: [] }));
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-3", title: "web", root: makeLeaf("c", "view-c") }],
    panes: { c: pane("c", "sess-3") },
    toast: null,
  });
  publishTransportStatus({ connected: true, generation: 1 });
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    h.emit({ session_id: "sess-3", reason_code: "ai-error", name: "driver", detail, at_ms: NOW + 1 });
    await settle();
    const reason = `${t("automation.reason.ai-error")}: ${detail}`;
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.failed", { rule: "driver · zsh", reason }));
    expect(automationLoopStatus(useAutomationStore.getState().rules, NOW)).toMatchObject({ failures: 1, cause: "unknown" });
    expect(resolveLanguage(useI18nStore.getState().language)).toBe("ko");
  } finally {
    stop();
  }
});

it.each([
  // 비밀값이 없는 지시지만 "token " 때문에 화면 가림에 걸린다. 이름 없는 규칙은 보낸 글이 알림의 이름이 된다.
  ["가려진 글", "Review the token refresh flow and run the basic tests", t("automation.title")],
  ["가려지지 않은 글", "npm test", "npm test"],
])("이름 없는 규칙의 알림은 가림 표시가 아니라 고정된 이름으로 규칙을 부른다 (%s)", async (_case, sent, label) => {
  const named = failedRule("sess-5", "");
  const rule: AutomationRule = { ...named, spec: { ...named.spec, name: "" }, targets: [{ session_id: "sess-5", phase: "watching", fires: 0 }] };
  const h = harness(() => Promise.resolve({ rules: [rule], history: [] }));
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-5", title: "web", root: makeLeaf("e", "view-e") }],
    panes: { e: pane("e", "sess-5") },
    toast: null,
  });
  publishTransportStatus({ connected: true, generation: 1 });
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    // 터미널에 쓰지 못한 실패에는 데몬이 보내려던 글을 싣는다(이름은 없다).
    h.emit({ session_id: "sess-5", reason_code: "write-failed", text: sent, at_ms: NOW + 1 });
    await settle();
    const reason = t("automation.reason.write-failed");
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.failed", { rule: `${label} · zsh`, reason }));
    expect(useNotificationStore.getState().items).toMatchObject([{ title: `${label} · zsh`, detail: reason }]);
    // 가린 글은 이름 자리로도 새지 않는다.
    const shown = JSON.stringify([useNotificationStore.getState().items, useWorkbenchStore.getState().toast]);
    if (label !== sent) expect(shown).not.toContain("token");
    expect(shown).not.toContain("[redacted]");
  } finally {
    stop();
  }
});
