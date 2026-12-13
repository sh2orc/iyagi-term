import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { useModalFocusReturn } from "../../app/focusTerminal";
import { ModalHost } from "../../app/Modals";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { HandoffContext, HandoffRule } from "../daemon/client";
import type { SessionController } from "./sessionController";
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
  vi.unstubAllGlobals();
});

describe("HandoffDialog", () => {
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

  // Each target repeats "Switch once when the limit is reached": without a group
  // name a screen reader hears identical buttons and never learns the target.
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
