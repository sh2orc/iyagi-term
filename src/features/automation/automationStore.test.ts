/**
 * 자동 입력 스토어·동기화: 구 데몬 감지, 겹친 조회, automation.changed → 목록 갱신 +
 * 사람이 볼 변화만 토스트·알림 센터로.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonEvent } from "../daemon/client";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationListResult } from "../../generated/AutomationListResult";
import { useNotificationStore } from "../notifications/notificationStore";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { t } from "../../i18n";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import { BACKGROUND_REFRESH_MS, startAutomationSync, useAutomationStore } from "./automationStore";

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

afterEach(() => {
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null });
  useNotificationStore.setState({ items: [], panelOpen: false });
  useWorkbenchStore.setState({ toast: null });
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
    useAutomationStore.setState({ rules: [{ rule_id: "kept" } as never] });
    const { client } = harness(() => Promise.reject(new Error("socket closed")));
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
