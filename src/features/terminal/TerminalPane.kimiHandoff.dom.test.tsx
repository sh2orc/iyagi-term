import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { createStore } from "zustand";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { SessionController } from "./sessionController";
import { TerminalPane } from "./TerminalPane";

vi.mock("./TerminalView", () => ({ TerminalView: () => null }));
vi.mock("./GitBranchBadge", () => ({ GitBranchBadge: () => null }));

it("Kimi 전달 상태를 같은 영역에서 알리고 결과가 불확실하면 재전송을 제공하지 않는다", async () => {
  const pane: PaneMeta = {
    leafId: "leaf", viewId: "view", sessionId: "session", workloadId: "work",
    title: "Kimi", cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
  };
  const destination = { sessionId: "session", workloadId: "work", hostId: "local" };
  const retries = createStore<ReturnType<SessionController["kimiHandoffRetries"]["getState"]>>(() => new Map());
  const dismiss = vi.fn(() => retries.setState(new Map(), true));
  const controller = { kimiHandoffRetries: retries, dismissKimiHandoff: dismiss } as unknown as SessionController;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ panes: { leaf: pane }, tabs: [], focusedLeafId: null });
  try {
    act(() => root.render(<ControllerContext.Provider value={controller}>
      <TerminalPane leafId="leaf" />
    </ControllerContext.Provider>));
    let finish!: () => void;
    const send = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    act(() => retries.setState(new Map([["view", { ...destination, sessionId: "previous", send }]]), true));
    expect(host.querySelector(".pane-kimi-handoff")).toBeNull();
    act(() => retries.setState(new Map([["view", { ...destination, send }]]), true));
    const notice = host.querySelector(".pane-kimi-handoff")!;
    const status = notice.querySelector('[role="status"]')!;
    const [submit, cancel] = notice.querySelectorAll("button");
    expect(submit.textContent).toBe(t("handoff.kimiSend"));
    expect(cancel.textContent).toBe(t("handoff.kimiDiscard"));
    expect(send).not.toHaveBeenCalled();
    expect(status.textContent).toBe(t("handoff.kimiPaused"));
    expect(status.getAttribute("aria-atomic")).toBe("true");
    expect(status.id).toBeTruthy();
    expect(submit.getAttribute("aria-describedby")).toBe(status.id);
    expect(cancel.getAttribute("aria-describedby")).toBe(status.id);
    act(() => { submit.focus(); submit.click(); });
    expect(status.textContent).toBe(t("handoff.kimiSending"));
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    expect(cancel.disabled).toBe(true);
    act(() => submit.click());
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(status.textContent).toBe(t("handoff.kimiNotReady"));
    expect(document.activeElement).toBe(submit);
    expect(submit.getAttribute("aria-disabled")).toBe("false");
    act(() => submit.click());
    await act(async () => {
      retries.setState(new Map([["view", destination]]), true);
      finish();
    });
    expect(status.textContent).toBe(t("handoff.kimiNotSent"));
    expect(notice.querySelectorAll("button")).toHaveLength(1);
    const close = notice.querySelector("button")!;
    expect(close.textContent).toBe(t("handoff.close"));
    act(() => close.click());
    expect(dismiss).toHaveBeenCalledWith("view");
    expect(host.querySelector(".pane-kimi-handoff")).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.setState(previous, true);
    host.remove();
  }
});
