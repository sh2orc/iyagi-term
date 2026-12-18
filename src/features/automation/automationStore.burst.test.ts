/**
 * 규칙이 한 번에 멈추거나 실패할 때의 알림 — 예산 소진·연결 거절·같은 원인의 일시적 실패는 터미널 수만큼
 * 이벤트가 몰려 온다. 처음 것만 토스트·OS 알림으로 알리고 알림 센터에는 터미널 수를 적은 한 줄로 남긴다.
 * 터미널마다 사람이 뭔가 해야 하는 알림은 터미널마다 남긴다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationListResult } from "../../generated/AutomationListResult";
import { useNotificationStore } from "../notifications/notificationStore";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { makeLeaf } from "../terminal/splitTree";
import { resolveLanguage, t, useI18nStore } from "../../i18n";
import { automationFailureCause, automationFailureCauseText } from "./automationLoopStatus";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import type { DaemonEvent } from "../daemon/client";
import { startAutomationSync, useAutomationStore } from "./automationStore";

const EMPTY: AutomationListResult = { rules: [], history: [] };
const T = 1_800_000_000_000;
const initialTabs = useWorkbenchStore.getState().tabs;

function harness(list: () => Promise<AutomationListResult> = () => Promise.resolve(EMPTY)) {
  let listener: ((event: DaemonEvent) => void) | null = null;
  const automationList = vi.fn(list);
  const client = {
    events: {
      subscribe(current: (event: DaemonEvent) => void) {
        listener = current;
        return { dispose: () => undefined };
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
        payload: { rule_id: "r-1", change: "fired", name: "driver", at_ms: T, ...payload },
      } as DaemonEvent),
  };
}

/** 조회 약속과 그 뒤처리(finally)까지 다 돌게 한다. */
async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

/** 열린 터미널 4개 — 알림 제목은 "tab · 제목"으로 터미널을 구별한다. */
function openTerminals(...sessionIds: string[]): void {
  const names = ["api", "web", "db", "logs"];
  useWorkbenchStore.setState({
    tabs: sessionIds.map((_sessionId, index) => ({
      kind: "terminal" as const, id: `tab-${index}`, title: names[index], root: makeLeaf(`leaf-${index}`, `view-${index}`),
    })),
    panes: Object.fromEntries(sessionIds.map((sessionId, index) => [`leaf-${index}`, {
      leafId: `leaf-${index}`, sessionId, title: "zsh", phase: "live",
    } as unknown as PaneMeta])),
  });
}

const terminal = (index: number) => `driver · ${["api", "web", "db", "logs"][index]} · zsh`;
const terminals = (n: number) => `driver · ${t("automation.list.targetsCount", { n })}`;

/** 창이 숨겨진 것으로 두고 OS 알림을 기록한다. */
function hiddenWindow(): string[][] {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", { hidden: true, addEventListener: () => undefined, removeEventListener: () => undefined });
  const shown: string[][] = [];
  vi.stubGlobal("Notification", class {
    static permission = "granted";
    constructor(title: string, options: { body?: string }) { shown.push([title, options.body ?? ""]); }
  });
  return shown;
}

const items = () => useNotificationStore.getState().items;
const toast = () => useWorkbenchStore.getState().toast;

afterEach(() => {
  useAutomationStore.setState({ rules: [], reviewSyncRequired: false, reviewRequests: [], fieldMutations: [],
    regenerations: [], pauseFailures: new Map(), providerPaused: false, providerRevision: null, history: [],
    loaded: false, unsupported: false, error: null });
  useNotificationStore.setState({ items: [], panelOpen: false });
  useWorkbenchStore.setState({ toast: null, panes: {}, tabs: initialTabs });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetTransportFeedForTests();
});

describe("한 번에 멈추거나 실패한 여러 터미널의 알림", () => {
  it("예산이 다 해 4개 터미널이 함께 멈추면 토스트·OS 알림은 한 번, 알림 센터에는 터미널 수를 적은 한 줄", async () => {
    openTerminals("sess-1", "sess-2", "sess-3", "sess-4");
    const shown = hiddenWindow();
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      ["sess-1", "sess-2", "sess-3", "sess-4"].forEach((session_id, index) =>
        h.emit({ change: "paused", reason_code: "ai-budget", session_id, at_ms: T + index * 40 }));
      await settle();
      const reason = t("automation.reason.ai-budget");
      expect(toast()).toBe(t("automation.toast.paused", { rule: terminal(0), reason }));
      expect(items()).toMatchObject([{
        title: terminals(4), detail: reason, sessionId: null, automationRuleId: "r-1",
        at: new Date(T).toISOString(), acknowledged: false,
      }]);
      expect(shown).toEqual([[t("automation.title"), t("automation.toast.paused", { rule: terminal(0), reason })]]);
    } finally {
      stop();
    }
  });

  it("같은 원인으로 3개 터미널이 함께 실패해도 한 번만 알린다", async () => {
    openTerminals("sess-1", "sess-2", "sess-3");
    const shown = hiddenWindow();
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      ["sess-1", "sess-2", "sess-3"].forEach((session_id, index) =>
        h.emit({ change: "failed", reason_code: "ai-error", detail: "provider circuit open", session_id, at_ms: T + index }));
      await settle();
      // 알려진 AI 실패 원인은 영어 원문 대신 배지가 쓰는 이름으로 실린다.
      const language = resolveLanguage(useI18nStore.getState().language);
      const reason = `${t("automation.reason.ai-error")}: ${automationFailureCauseText(automationFailureCause("provider circuit open"), language)}`;
      expect(items()).toMatchObject([{ title: terminals(3), detail: reason, sessionId: null }]);
      expect(toast()).toBe(t("automation.toast.failed", { rule: terminal(0), reason }));
      expect(shown).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("5초 안의 같은 원인은 한 사건, 그 뒤의 같은 원인은 새 알림이다", async () => {
    openTerminals("sess-1", "sess-2", "sess-3");
    const shown = hiddenWindow();
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      const paused = (session_id: string, at_ms: number) => h.emit({ change: "paused", reason_code: "ai-auth", session_id, at_ms });
      paused("sess-1", T);
      paused("sess-2", T + 5_000);
      await settle();
      expect(items().map(item => item.title)).toEqual([terminals(2)]);
      expect(shown).toHaveLength(1);
      paused("sess-3", T + 5_001);
      await settle();
      expect(items().map(item => item.title)).toEqual([terminal(2), terminals(2)]);
      expect(toast()).toBe(t("automation.toast.paused", { rule: terminal(2), reason: t("automation.reason.ai-auth") }));
      expect(shown).toHaveLength(2);
    } finally {
      stop();
    }
  });

  it.each<[string, Partial<AutomationChangedPayload>, Partial<AutomationChangedPayload>]>([
    ["다른 실패 코드", { change: "failed", reason_code: "ai-error", detail: "HTTP 503" }, { change: "failed", reason_code: "write-failed", detail: "HTTP 503" }],
    ["다른 실패 원인", { change: "failed", reason_code: "ai-error", detail: "HTTP 503" }, { change: "failed", reason_code: "ai-error", detail: "HTTP 401" }],
    ["다른 멈춤 이유", { change: "paused", reason_code: "ai-budget" }, { change: "paused", reason_code: "ai-auth" }],
    ["같은 원인의 다른 규칙", { rule_id: "r-1", change: "paused", reason_code: "ai-budget" }, { rule_id: "r-2", change: "paused", reason_code: "ai-budget" }],
  ])("%s은 터미널마다 따로 알린다", async (_kind, first, second) => {
    openTerminals("sess-1", "sess-2");
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      h.emit({ ...first, session_id: "sess-1", at_ms: T });
      h.emit({ ...second, session_id: "sess-2", at_ms: T + 1 });
      await settle();
      expect(items().map(item => item.title)).toEqual([terminal(1), terminal(0)]);
      expect(items().map(item => item.sessionId)).toEqual(["sess-2", "sess-1"]);
    } finally {
      stop();
    }
  });

  it.each<[string, Partial<AutomationChangedPayload>]>([
    ["초안", { change: "paused", reason_code: "cli-draft", text: "continue" }],
    ["승인 대기", { change: "paused", reason_code: "ai-approval" }],
    ["질문 대기", { change: "held", reason_code: "agent-waiting" }],
    ["입력 실패", { change: "failed", reason_code: "write-failed", detail: "EIO" }],
    ["입력줄이 막힘", { change: "failed", reason_code: "input-blocked", detail: "line busy" }],
  ])("터미널마다 사람이 뭔가 해야 하는 알림(%s)은 합치지 않는다", async (_kind, event) => {
    openTerminals("sess-1", "sess-2");
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      h.emit({ ...event, session_id: "sess-1", at_ms: T });
      h.emit({ ...event, session_id: "sess-2", at_ms: T + 1 });
      await settle();
      expect(items().map(item => item.title)).toEqual([terminal(1), terminal(0)]);
      expect(items().map(item => item.sessionId)).toEqual(["sess-2", "sess-1"]);
    } finally {
      stop();
    }
  });

  it("같은 터미널의 되풀이 실패는 여전히 처음만 알리고, 30초 뒤 다른 터미널의 실패는 따로 알린다", async () => {
    openTerminals("sess-1", "sess-2");
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      for (const at_ms of [T, T + 30_000, T + 60_000]) h.emit({ change: "failed", reason_code: "ai-error", session_id: "sess-1", at_ms });
      await settle();
      expect(items()).toHaveLength(1);
      h.emit({ change: "failed", reason_code: "ai-error", session_id: "sess-2", at_ms: T + 90_000 });
      await settle();
      expect(items().map(item => item.title)).toEqual([terminal(1), terminal(0)]);
    } finally {
      stop();
    }
  });

  it("연결이 끊긴 사이 몰려 온 실패도 다시 붙은 뒤 한 줄로 알린다", async () => {
    openTerminals("sess-1", "sess-2", "sess-3");
    const shown = hiddenWindow();
    const h = harness();
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      const missed: AutomationChangedPayload[] = ["sess-1", "sess-2", "sess-3"].map((session_id, index) => ({
        rule_id: "r-1", change: "failed", reason_code: "ai-rate-limited", detail: "429", session_id, name: "driver", at_ms: T + index,
      }));
      // 데몬 기록은 새 것이 앞이다 — 복구 조회는 오래된 것부터 알린다.
      h.automationList.mockResolvedValue({ rules: [], history: [...missed].reverse() });
      publishTransportStatus({ connected: true, generation: 2 });
      await settle();
      expect(items()).toMatchObject([{
        title: terminals(3), sessionId: null, detail: `${t("automation.reason.ai-rate-limited")}: 429`,
        at: new Date(T).toISOString(),
      }]);
      expect(toast()).toBe(t("automation.toast.failed", {
        rule: terminal(0), reason: `${t("automation.reason.ai-rate-limited")}: 429`,
      }));
      expect(shown).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("규칙 전체의 이벤트(터미널 없음)는 묶지 않는다", async () => {
    const h = harness();
    const stop = startAutomationSync(h.client);
    try {
      await settle();
      h.emit({ change: "paused", reason_code: "ai-budget", session_id: null, at_ms: T });
      h.emit({ change: "paused", reason_code: "ai-budget", session_id: null, at_ms: T + 1 });
      await settle();
      expect(items().map(item => [item.title, item.sessionId])).toEqual([["driver", null], ["driver", null]]);
    } finally {
      stop();
    }
  });
});
