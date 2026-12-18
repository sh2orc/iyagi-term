/**
 * 자동 continue 동기화: 이벤트 → 토스트/알림 매핑과 사유 문구.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonEvent } from "../daemon/client";
import { autoContinueReasonText, startAutoContinueSync } from "./autoContinueSync";
import { useNotificationStore } from "../notifications/notificationStore";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { t } from "../../i18n";

function event(state: "armed" | "fired" | "disarmed", reason?: string, atMs = 1_800_000_000_000): DaemonEvent {
  return {
    kind: "auto_continue.changed",
    payload: {
      session_id: "sess-1",
      workload_id: "wl-1",
      state,
      reason: reason ?? null,
      at_ms: atMs,
    },
  } as DaemonEvent;
}

function harness(): { client: Parameters<typeof startAutoContinueSync>[0]; emit(e: DaemonEvent): void } {
  let listener: ((e: DaemonEvent) => void) | null = null;
  const client = {
    events: {
      subscribe(l: (e: DaemonEvent) => void) {
        listener = l;
        return { dispose: () => (listener = null) };
      },
    },
  } as unknown as Parameters<typeof startAutoContinueSync>[0];
  return { client, emit: (e) => listener?.(e) };
}

afterEach(() => {
  useNotificationStore.setState({ items: [], panelOpen: false });
  useWorkbenchStore.setState({ toast: null });
  vi.restoreAllMocks();
});

describe("autoContinueReasonText", () => {
  it("아는 사유는 문구로, 모르는 사유는 원문으로", () => {
    expect(autoContinueReasonText("user-input")).toBe(t("autoContinue.reason.user-input"));
    expect(autoContinueReasonText("delivery-unconfirmed")).toBe(t("autoContinue.reason.delivery-unconfirmed"));
    expect(autoContinueReasonText("left-unsent")).toBe(t("automation.reason.left-unsent"));
    for (const reason of ["agent-missing", "cli-not-reading"]) {
      expect(autoContinueReasonText(reason)).toBe(t(`automation.reason.${reason}`));
      expect(t(`automation.reason.${reason}`)).not.toBe(`automation.reason.${reason}`);
    }
    expect(autoContinueReasonText("brand-new")).toBe("brand-new");
    expect(autoContinueReasonText(null)).toBe(t("autoContinue.reason.unknown"));
  });
});

describe("startAutoContinueSync", () => {
  it("같은 회복 이벤트가 다시 와도 최근 오류 안내를 덮거나 데스크톱 알림을 반복하지 않는다", () => {
    const notify = Object.assign(vi.fn(), { permission: "granted" });
    vi.stubGlobal("Notification", notify);
    const h = harness();
    const stop = startAutoContinueSync(h.client);
    try {
      h.emit(event("fired"));
      expect(notify).toHaveBeenCalledTimes(1);
      h.emit(event("disarmed", "delivery-unconfirmed", 1_800_000_001_000));
      const warning = t("autoContinue.disarmed", { reason: t("autoContinue.reason.delivery-unconfirmed") });
      expect(useWorkbenchStore.getState().toast).toBe(warning);

      h.emit(event("fired"));
      expect(useWorkbenchStore.getState().toast).toBe(warning);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(useNotificationStore.getState().items).toHaveLength(1);

      h.emit(event("fired", undefined, 1_800_000_002_000));
      expect(useWorkbenchStore.getState().toast).toBe(t("autoContinue.fired"));
      expect(notify).toHaveBeenCalledTimes(2);
      expect(useNotificationStore.getState().items).toHaveLength(2);
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });

  it("armed는 토스트만, fired는 토스트+알림, disarmed는 사유 토스트", () => {
    const h = harness();
    const stop = startAutoContinueSync(h.client);

    h.emit(event("armed"));
    expect(useWorkbenchStore.getState().toast).toBe(t("autoContinue.armed"));
    expect(useNotificationStore.getState().items).toHaveLength(0);

    h.emit(event("fired"));
    expect(useWorkbenchStore.getState().toast).toBe(t("autoContinue.fired"));
    const item = useNotificationStore.getState().items[0];
    expect(item).toMatchObject({
      id: "auto-continue:sess-1:1800000000000",
      kind: "auto-continue",
      sessionId: "sess-1",
    });

    h.emit(event("disarmed", "user-input"));
    expect(useWorkbenchStore.getState().toast).toBe(
      t("autoContinue.disarmed", { reason: t("autoContinue.reason.user-input") }),
    );

    stop();
  });

  it("회복 알림은 어느 터미널인지 이름을 단다 — 여러 터미널이 함께 회복돼도 구별된다", () => {
    const saved = useWorkbenchStore.getState().panes;
    useWorkbenchStore.setState({
      panes: { leaf: { leafId: "leaf", viewId: "view", sessionId: "sess-1", workloadId: "wl-1", title: "zsh", terminalTitle: "⠂ claude · api" } as never },
    });
    const h = harness();
    const stop = startAutoContinueSync(h.client);
    try {
      h.emit(event("fired"));
      // 맨 앞 스피너 프레임은 떼고 단다.
      expect(useWorkbenchStore.getState().toast).toBe(`claude · api · ${t("autoContinue.fired")}`);
      expect(useNotificationStore.getState().items[0]).toMatchObject({ title: `claude · api · ${t("autoContinue.fired")}` });
    } finally {
      stop();
      useWorkbenchStore.setState({ panes: saved });
    }
  });

  it("세션 종료 해제는 조용히 넘어간다", () => {
    const h = harness();
    const stop = startAutoContinueSync(h.client);
    try {
      useWorkbenchStore.setState({ toast: null });
      h.emit(event("disarmed", "session-gone"));
      expect(useWorkbenchStore.getState().toast).toBeNull();
    } finally {
      stop();
    }
  });
});
