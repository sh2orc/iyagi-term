import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { useModalFocusReturn } from "../../app/focusTerminal";
import { ModalHost } from "../../app/Modals";
import { t } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { HandoffContext, HandoffRule } from "../daemon/client";
import type { SessionController } from "./sessionController";
import * as handoff from "./handoff";
import type { HandoffCandidate, HandoffSource } from "./handoff";
import { HandoffDialog } from "./HandoffDialog";
import { useHandoffRules } from "./autoHandoff";

vi.mock("./handoff", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./handoff")>()),
  handoffCandidates: async (): Promise<HandoffCandidate[]> => [
    { program: "/bin/codex", interpreter: null, kind: "codex", provider: "codex", selection: { model: "", effort: "" }, quota: "unknown" },
    { program: "/bin/opencode", interpreter: null, kind: "opencode", provider: "opencode", selection: { model: "", effort: "" }, quota: "unknown" },
  ],
}));

const context: HandoffContext = {
  recent: "", first_seq: "1", last_seq: "1", reader_argv: [], source_pid: 42, cwd: "/work", children: [],
};
const source: HandoffSource = { leafId: "leaf-1", sessionId: "s-1", agent: "claude", pid: 42, conversation: null, cwd: "/work" };
const controller = { readHandoff: async () => context, toast: () => {} } as unknown as SessionController;

function availableCodex(): HandoffCandidate {
  return {
    program: "/bin/codex", interpreter: null, kind: "codex", provider: "codex", selection: { model: "", effort: "" }, quota: "available",
    usage: { provider: "codex", displayName: "Codex", status: "ready", reasonCode: null, detail: null, plan: null,
      observedAt: Math.floor(Date.now() / 1000), windows: [{ id: "primary", label: "5h", remainingPercent: 80, usedPercent: 20,
        used: null, limit: null, resetsAt: null, windowDurationMinutes: 300 }] },
  };
}

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  useWorkbenchStore.setState({ homeDir: null });
  useHandoffRules.setState({ rules: {} });
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("HandoffDialog", () => {
  it("전환 대상 조회 실패 후 연속 새로고침이 진행 중인 재시도를 대체하지 않는다", async () => {
    vi.spyOn(handoff, "sourceStillOpen").mockReturnValue(true);
    let finish!: (choices: HandoffCandidate[]) => void;
    const candidates = vi.spyOn(handoff, "handoffCandidates")
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue([availableCodex()]);
    await act(async () => {
      root.render(<ControllerContext.Provider value={controller}><HandoffDialog source={source} /></ControllerContext.Provider>);
    });
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(host.textContent).not.toContain(t("handoff.noTargets"));
    const refresh = [...host.querySelectorAll("button")].find(b => b.textContent === t("handoff.refresh"))!;
    refresh.focus();
    await act(async () => refresh.click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain(t("handoff.loading"));
    await act(async () => refresh.click());
    expect(candidates).toHaveBeenCalledTimes(2);
    expect(refresh.getAttribute("aria-disabled")).toBe("true");
    await act(async () => finish([]));
    expect(host.textContent).toContain(t("handoff.noTargets"));
    expect(host.textContent).not.toContain(t("handoff.loading"));
    expect(document.activeElement).toBe(refresh);
    await act(async () => refresh.click());
    expect(candidates).toHaveBeenCalledTimes(3);
    expect(host.textContent).not.toContain(t("handoff.noTargets"));
    expect(host.querySelector(".handoff-choice")?.getAttribute("aria-label")).toBe("Codex CLI");
  });

  it("전환 창의 직접 입력 칸도 Tab 순서에 포함하고 Esc로 닫으면 호출 위치로 돌아간다", async () => {
    function Host() {
      const modal = useWorkbenchStore(s => s.modal);
      useModalFocusReturn(modal);
      return modal ? <ModalHost platform="darwin" /> : null;
    }
    const opener = document.body.appendChild(document.createElement("button"));
    const key = (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
      act(() => { document.activeElement!.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    try {
      act(() => root.render(<ControllerContext.Provider value={controller}><Host /></ControllerContext.Provider>));
      opener.focus();
      await act(async () => { useWorkbenchStore.getState().openModal({ kind: "handoff", source }); });
      const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(document.getElementById(dialog.getAttribute("aria-describedby")!)?.textContent).toContain("/work");
      const resume = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      expect(resume.closest("label")?.htmlFor).toBe(resume.id);
      const model = dialog.querySelector("select")!;
      model.focus();
      act(() => {
        model.value = "<typed>";
        model.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const editor = document.getElementById(model.getAttribute("aria-controls")!)!;
      expect(key("Tab")).toBe(true);
      expect(document.activeElement).toBe(editor);
      opener.focus();
      expect(document.activeElement).toBe(editor);
      expect(key("Tab", { shiftKey: true })).toBe(true);
      expect(document.activeElement).toBe(model);
      const close = dialog.querySelector<HTMLButtonElement>('[aria-keyshortcuts="Escape"]')!;
      close.focus();
      expect(key("Tab")).toBe(true);
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(close);
      key("Tab", { shiftKey: true });
      expect(document.activeElement).toBe(close);
      editor.focus();
      expect(key("Escape", { isComposing: true })).toBe(false);
      expect(dialog.isConnected).toBe(true);
      expect(key("Escape")).toBe(true);
      expect(dialog.isConnected).toBe(false);
      expect(document.activeElement).toBe(opener);
    } finally {
      act(() => useWorkbenchStore.getState().closeModal());
      opener.remove();
    }
  });

  it("keeps the reservation when Codex sign-in expires after preview and switches only after sign-in and retry", async () => {
    const armed: HandoffRule = { source_id: source.sessionId, request_id: "reserve-1", status: "armed", provider: "kimi" };
    useHandoffRules.setState({ rules: { [source.sessionId]: armed } });
    vi.spyOn(handoff, "sourceStillOpen").mockReturnValue(true);
    vi.spyOn(usePreferences.getState(), "setHandoffModel").mockImplementation(() => {});
    const ready = availableCodex();
    const candidates = vi.spyOn(handoff, "handoffCandidates").mockResolvedValue([ready]);
    const handoffRules = vi.fn().mockResolvedValue([]);
    const launchHandoff = vi.fn().mockResolvedValue(undefined);
    const readHandoff = vi.fn().mockResolvedValue({ ...context, recent: "work in progress" });
    const local = { ...controller, readHandoff, handoffRules, launchHandoff } as unknown as SessionController;
    await act(async () => {
      root.render(<ControllerContext.Provider value={local}><HandoffDialog source={source} /></ControllerContext.Provider>);
    });
    const launch = () => host.querySelector<HTMLButtonElement>("button.primary")!;
    expect(launch().disabled).toBe(false);
    candidates.mockResolvedValueOnce([{ ...ready, quota: "login", usage: { ...ready.usage!, status: "error",
      reasonCode: "subscription_login_required", observedAt: null, windows: [] } }]);
    await act(async () => { launch().click(); });
    expect(handoffRules).not.toHaveBeenCalled();
    expect(useHandoffRules.getState().rules[source.sessionId]).toEqual(armed);
    expect(launchHandoff).not.toHaveBeenCalled();
    expect(readHandoff).toHaveBeenCalledOnce();
    expect(candidates).toHaveBeenLastCalledWith(source, true);
    expect(host.querySelector("pre")?.textContent).toBe("work in progress");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("handoff.loginRequired"));
    expect(host.textContent).toContain(t("handoff.quota.login"));
    expect(launch().disabled).toBe(true);

    const refresh = [...host.querySelectorAll("button")].find(button => button.textContent === t("handoff.refresh"))!;
    await act(async () => { refresh.click(); });
    expect(candidates).toHaveBeenLastCalledWith(source, true);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(launch().disabled).toBe(false);
    expect(handoffRules).not.toHaveBeenCalled();
    expect(launchHandoff).not.toHaveBeenCalled();
    await act(async () => { launch().click(); });
    expect(handoffRules).toHaveBeenCalledOnce();
    expect(handoffRules).toHaveBeenCalledWith({ action: "cancel", source_id: source.sessionId, request_id: armed.request_id });
    expect(launchHandoff).toHaveBeenCalledOnce();
    expect(launchHandoff.mock.calls[0][2].recent).toBe("work in progress");
    expect(handoffRules.mock.invocationCallOrder[0]).toBeLessThan(launchHandoff.mock.invocationCallOrder[0]);
  });

  it.each(["busy", "shell"])("preserves the reservation if the source resumes during handoff preparation (%s)", async status => {
    const previous = useWorkbenchStore.getState().panes;
    const agent = { agent: "claude", pid: 42, detected_at_ms: 1000, session_status: "idle" };
    const pane = { leafId: source.leafId, viewId: "view", sessionId: source.sessionId, workloadId: "work",
      title: "shell", cwd: source.cwd, phase: "live" as const, error: null, usage: null, flowBlocked: false, agent };
    const armed: HandoffRule = { source_id: source.sessionId, request_id: "reserve-1", status: "armed", provider: "kimi" };
    useHandoffRules.setState({ rules: { [source.sessionId]: armed } });
    vi.spyOn(usePreferences.getState(), "setHandoffModel").mockImplementation(() => {});
    let finish!: (value: HandoffContext) => void;
    const readHandoff = vi.fn().mockResolvedValue(context).mockResolvedValueOnce(context)
      .mockImplementationOnce(() => new Promise<HandoffContext>(resolve => { finish = resolve; }));
    const handoffRules = vi.fn().mockResolvedValue([]);
    const launchHandoff = vi.fn().mockResolvedValue(undefined);
    const local = { ...controller, readHandoff, handoffRules, launchHandoff } as unknown as SessionController;
    try {
      useWorkbenchStore.setState({ panes: { [source.leafId]: pane } });
      await act(async () => root.render(
        <ControllerContext.Provider value={local}><HandoffDialog source={source} /></ControllerContext.Provider>,
      ));
      const launch = host.querySelector<HTMLButtonElement>("button.primary")!;
      await act(async () => launch.click());
      expect(readHandoff).toHaveBeenCalledTimes(2);
      act(() => useWorkbenchStore.getState().paneAgent(source.leafId, { ...agent, session_status: status }));
      await act(async () => finish(context));
      expect(handoffRules).not.toHaveBeenCalled();
      expect(launchHandoff).not.toHaveBeenCalled();
      expect(useHandoffRules.getState().rules[source.sessionId]).toEqual(armed);
      expect(host.textContent).toContain(t("handoff.busy"));
      expect(launch.disabled).toBe(true);

      act(() => useWorkbenchStore.getState().paneAgent(source.leafId, agent));
      expect(host.textContent).not.toContain(t("handoff.busy"));
      expect(launch.disabled).toBe(false);
      await act(async () => launch.click());
      expect(handoffRules).toHaveBeenCalledWith({ action: "cancel", source_id: source.sessionId, request_id: armed.request_id });
      expect(launchHandoff).toHaveBeenCalledOnce();
    } finally {
      act(() => useWorkbenchStore.setState({ panes: previous }));
    }
  });

  it("한도 전환 예약을 재시도하면 이전 오류 대신 진행 상태를 표시하고 새 실패만 알린다", async () => {
    vi.spyOn(handoff, "sourceStillOpen").mockReturnValue(true);
    vi.spyOn(handoff, "handoffCandidates").mockResolvedValue([availableCodex()]);
    let reject!: (error: Error) => void;
    const reserveHandoff = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => new Promise<HandoffRule[]>((_, fail) => { reject = fail; }));
    const local = { ...controller, reserveHandoff, handoffRules: async () => [] } as unknown as SessionController;
    await act(async () => {
      root.render(<ControllerContext.Provider value={local}><HandoffDialog source={source} /></ControllerContext.Provider>);
    });
    const arm = [...host.querySelectorAll("button")].find(button => button.textContent === t("handoff.arm"))!;
    await act(async () => arm.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("offline");
    await act(async () => arm.click());
    expect(reserveHandoff).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    const pending = t("handoff.arming", { name: "Codex CLI" });
    expect([...host.querySelectorAll('[role="status"]')].map(node => node.textContent)).toContain(pending);
    await act(async () => reject(new Error("timeout")));
    expect(host.textContent).not.toContain(pending);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("timeout");
    expect(arm.disabled).toBe(false);
  });

  it("prevents repeated cancellation while pending and allows retry after an error", async () => {
    const armed: HandoffRule = { source_id: "s-1", request_id: "reserve-1", status: "armed", provider: "codex" };
    useHandoffRules.setState({ rules: { "s-1": armed } });
    let reject!: (error: unknown) => void;
    const handoffRules = vi.fn()
      .mockImplementationOnce(() => new Promise<HandoffRule[]>((_resolve, fail) => { reject = fail; }))
      .mockResolvedValueOnce([]);
    const local = { ...controller, handoffRules } as unknown as SessionController;
    await act(async () => {
      root.render(<ControllerContext.Provider value={local}><HandoffDialog source={source} /></ControllerContext.Provider>);
    });
    const cancel = [...host.querySelectorAll("button")].find(button => button.textContent === t("handoff.disarm"))!;
    expect(cancel.disabled).toBe(false);
    await act(async () => { cancel.click(); cancel.click(); });
    expect(handoffRules).toHaveBeenCalledTimes(1);
    expect(handoffRules).toHaveBeenCalledWith({ action: "cancel", source_id: "s-1", request_id: "reserve-1" });
    expect(cancel.disabled).toBe(true);
    expect([...host.querySelectorAll('[role="status"]')].map(item => item.textContent)).toContain(t("handoff.cancelling"));
    await act(async () => { reject(new Error("cancel failed")); });
    expect(cancel.disabled).toBe(false);
    expect(host.textContent).toContain("cancel failed");
    expect(host.textContent).not.toContain(t("handoff.cancelling"));
    await act(async () => { cancel.click(); });
    expect(handoffRules).toHaveBeenCalledTimes(2);
    expect(useHandoffRules.getState().rules).toEqual({});
    expect(host.textContent).not.toContain("cancel failed");
  });

  it("스크린 리더의 버튼 목록에서도 한도 전환 예약 대상을 구분할 수 있다", async () => {
    vi.spyOn(handoff, "handoffCandidates").mockResolvedValue([
      { program: "/bin/codex", interpreter: null, kind: "codex", provider: "codex", selection: { model: "", effort: "" }, quota: "available" },
      { program: "/bin/opencode", interpreter: null, kind: "opencode", provider: "opencode", selection: { model: "", effort: "" }, quota: "available" },
    ]);
    await act(async () => {
      root.render(<ControllerContext.Provider value={controller}><HandoffDialog source={source} /></ControllerContext.Provider>);
    });
    const buttons = [...host.querySelectorAll(".handoff-choice button")].filter(button => button.textContent === t("handoff.arm"));
    expect(buttons.map(button => button.getAttribute("aria-label") ?? button.textContent)).toEqual([
      `${t("handoff.arm")} — Codex CLI`, `${t("handoff.arm")} — OpenCode`,
    ]);
  });

  it("names each target group and explains its buttons with the quota line", async () => {
    await act(async () => {
      root.render(<ControllerContext.Provider value={controller}><HandoffDialog source={source} /></ControllerContext.Provider>);
    });
    const groups = [...host.querySelectorAll<HTMLElement>(".handoff-choice")];
    expect(groups.map(group => [group.getAttribute("role"), group.getAttribute("aria-label")]))
      .toEqual([["group", "Codex CLI"], ["group", "OpenCode"]]);
    for (const group of groups) {
      const buttons = [...group.querySelectorAll<HTMLButtonElement>(".modal-actions button")];
      expect(buttons.map(button => button.textContent)).toEqual([
        t("handoff.arm"), t("handoff.launch", { name: group.getAttribute("aria-label")! }),
      ]);
      for (const button of buttons) {
        const quota = document.getElementById(button.getAttribute("aria-describedby") ?? "");
        expect(quota?.textContent).toBe(t("handoff.quota.unknown"));
        expect(group.contains(quota)).toBe(true);
      }
    }
  });

  // The pane header and session lists show folders under home as ~; the dialog did not.
  it("shows the working folder under home as ~ and keeps the full path as the tooltip", async () => {
    useWorkbenchStore.setState({ homeDir: "/Users/me/" });
    const deep = { ...context, cwd: "/Users/me/work/app" };
    const local = { ...controller, readHandoff: async () => deep } as unknown as SessionController;
    await act(async () => {
      root.render(<ControllerContext.Provider value={local}><HandoffDialog source={{ ...source, cwd: deep.cwd }} /></ControllerContext.Provider>);
    });
    const folder = [...host.querySelectorAll("p")].find(p => p.title === deep.cwd);
    expect(folder?.textContent).toBe(t("handoff.folder", { cwd: "~/work/app" }));
  });
});
