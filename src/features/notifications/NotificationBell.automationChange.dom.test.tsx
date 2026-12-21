/**
 * 자동 입력 알림 행은 토스트가 사라진 뒤에도 실패·멈춤·끝을 구분해 보인다.
 * 데몬의 `automation.changed` 이벤트 → automationStore가 쌓은 항목 → 알림 패널 행까지 이어서 본다.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DaemonEvent } from "../daemon/client";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationListResult } from "../../generated/AutomationListResult";
import { t, useI18nStore } from "../../i18n";
import { ControllerContext } from "../../app/controllerContext";
import type { SessionController } from "../terminal/sessionController";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import { startAutomationSync, useAutomationStore } from "../automation/automationStore";
import { NotificationBell } from "./NotificationBell";
import { useNotificationStore } from "./notificationStore";

const NOW = 1_800_000_000_000;
const initialLanguage = useI18nStore.getState().language;
let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useNotificationStore.getState().clear();
  useNotificationStore.setState({ panelOpen: false });
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null });
  useI18nStore.setState({ language: initialLanguage });
  resetTransportFeedForTests();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

/** 목 클라이언트: 구독한 리스너에게 이벤트를 그대로 건넨다. */
function harness() {
  let listener: ((event: DaemonEvent) => void) | null = null;
  const client = {
    events: { subscribe(subscriber: (event: DaemonEvent) => void) { listener = subscriber; return { dispose: () => undefined }; } },
    automationList: vi.fn((): Promise<AutomationListResult> => Promise.resolve({ rules: [], history: [] })),
  } as unknown as Parameters<typeof startAutomationSync>[0];
  return {
    client,
    emit: (payload: Partial<AutomationChangedPayload>) => listener?.({
      kind: "automation.changed", payload: { rule_id: "r-1", name: "build", at_ms: NOW, ...payload },
    } as DaemonEvent),
  };
}

const settle = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

function renderPanel(): HTMLElement {
  useNotificationStore.setState({ panelOpen: true });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => {
    root!.render(
      <ControllerContext.Provider value={{ focusPaneTerminal: vi.fn() } as unknown as SessionController}>
        <NotificationBell />
      </ControllerContext.Provider>,
    );
  });
  return container;
}

const kindTexts = (panel: HTMLElement) => [...panel.querySelectorAll(".notif-kind")].map(el => el.textContent).sort();

it("자동 입력 알림 행은 실패·멈춤·끝을 사건 종류로 구분하고, 종류가 없는 예전 항목은 그대로 둔다", async () => {
  const h = harness();
  publishTransportStatus({ connected: true, generation: 1 });
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    h.emit({ change: "failed", session_id: "s-1", reason_code: "ai-error", detail: "policy refused", at_ms: NOW + 1 });
    h.emit({ change: "paused", session_id: "s-2", reason_code: "ai-auth", at_ms: NOW + 2 });
    h.emit({ change: "ended", at_ms: NOW + 3 });
    await settle();
  } finally {
    stop();
  }
  expect(useNotificationStore.getState().items.map(item => item.automationChange).sort()).toEqual(["ended", "failed", "paused"]);
  // 이 사건 종류를 모르던 앱이 쌓은 항목.
  useNotificationStore.getState().push({
    id: "automation:legacy", kind: "automation", title: "build", detail: null, at: new Date(NOW).toISOString(),
    sessionId: null, automationRuleId: "r-1", acknowledged: false,
  });

  const panel = renderPanel();
  const kind = t("notifications.kind.automation");
  expect(kindTexts(panel)).toEqual([
    kind,
    `${kind} · ${t("automation.change.ended")}`,
    `${kind} · ${t("automation.change.failed")}`,
    `${kind} · ${t("automation.change.paused")}`,
  ].sort());
  // 원시 키가 아니라 번역된 문구다.
  expect(kindTexts(panel)).toContain("자동 입력 · 실패");

  act(() => useI18nStore.setState({ language: "en" }));
  expect(kindTexts(panel)).toContain("Auto input · Failed");
  expect(kindTexts(panel)).toContain("Auto input · Rule ended");
  expect(panel.textContent).not.toMatch(/automation\.change\./);
});

it("연결이 끊긴 사이의 변화를 다시 읽은 기록에서 복원한 알림도 사건 종류를 지킨다", async () => {
  const h = harness();
  publishTransportStatus({ connected: true, generation: 1 });
  const stop = startAutomationSync(h.client);
  try {
    await settle();
    // 끊긴 동안 생긴 변화는 이벤트로 오지 않고 다시 붙은 뒤의 목록 기록에만 있다(최신 먼저).
    // 보류·터미널 끝은 사람이 봐야 하는 사유일 때만 알림이 되므로 그 사유로 둔다.
    const missed = [
      { rule_id: "r-1", name: "build", change: "target_done", session_id: "s-5", reason_code: "ai-session-ended", at_ms: NOW + 40_000 },
      { rule_id: "r-1", name: "build", change: "target_done", session_id: "s-4", reason_code: "no-progress", at_ms: NOW + 30_000 },
      { rule_id: "r-1", name: "build", change: "held", session_id: "s-3", reason_code: "secret-prompt", at_ms: NOW + 20_000 },
      { rule_id: "r-1", name: "build", change: "paused", session_id: "s-2", reason_code: "ai-auth", at_ms: NOW + 10_000 },
      { rule_id: "r-1", name: "build", change: "failed", session_id: "s-1", reason_code: "ai-error", detail: "policy refused", at_ms: NOW + 1 },
    ] as AutomationChangedPayload[];
    vi.mocked(h.client.automationList).mockResolvedValue({ rules: [], history: missed });
    publishTransportStatus({ connected: false, generation: 1 });
    publishTransportStatus({ connected: true, generation: 1 });
    await settle();
  } finally {
    stop();
  }
  expect(h.client.automationList).toHaveBeenCalledTimes(2);
  expect(useNotificationStore.getState().items.map(item => item.automationChange).sort())
    .toEqual(["failed", "held", "paused", "target_done", "target_done"]);

  const panel = renderPanel();
  const kind = t("notifications.kind.automation");
  expect(kindTexts(panel)).toEqual(["failed", "paused", "held", "target_done", "target_done"]
    .map(change => `${kind} · ${t(`automation.change.${change}`)}`).sort());
  expect(kindTexts(panel)).toEqual(expect.arrayContaining(["자동 입력 · 실패", "자동 입력 · 보류", "자동 입력 · 터미널 끝"]));
});
