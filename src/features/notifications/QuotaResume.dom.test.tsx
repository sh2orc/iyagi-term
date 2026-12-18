import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import type { SessionController } from "../terminal/sessionController";
import { NotificationBell } from "./NotificationBell";
import { useNotificationStore } from "./notificationStore";

it("한도 알림에서 재개할 터미널이 없으면 이유를 알리고 이동에 성공할 때 패널을 닫는다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const initial = useNotificationStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    useNotificationStore.setState(initial, true);
    vi.unstubAllGlobals();
  });
  const controller = {
    focusAgentToResume: vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true),
    toast: vi.fn(),
    focusPaneTerminal: vi.fn(),
  };
  initial.push({
    id: "quota", kind: "intervention", notificationType: "quota_auto_resume_stale",
    title: "재개 확인", detail: "직접 확인해 주세요.", sessionId: "s1",
    at: new Date().toISOString(), acknowledged: false,
  });
  useNotificationStore.setState({ panelOpen: true });
  act(() => root.render(
    <ControllerContext.Provider value={controller as unknown as SessionController}>
      <NotificationBell />
    </ControllerContext.Provider>,
  ));
  const resume = host.querySelector<HTMLButtonElement>(".notif-action")!;
  resume.focus();
  act(() => resume.click());
  expect(controller.focusAgentToResume).toHaveBeenCalledWith("s1");
  expect(controller.toast).toHaveBeenCalledWith(t("notifications.paneClosed"));
  expect(useNotificationStore.getState().panelOpen).toBe(true);
  expect(document.activeElement).toBe(resume);
  act(() => resume.click());
  expect(controller.focusAgentToResume).toHaveBeenCalledTimes(2);
  expect(controller.toast).toHaveBeenCalledTimes(1);
  expect(useNotificationStore.getState().panelOpen).toBe(false);
});
