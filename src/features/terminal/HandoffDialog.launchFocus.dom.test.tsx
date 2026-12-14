import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import type { SessionController } from "./sessionController";
import { useHandoffRules } from "./autoHandoff";
import { HandoffDialog } from "./HandoffDialog";

vi.mock("./HandoffModelFields", () => ({ HandoffModelFields: () => null }));
vi.mock("./handoff", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./handoff")>()),
  sourceStillOpen: () => true,
  handoffCandidates: async () => [{
    program: "/bin/codex", interpreter: null, kind: "codex", provider: "codex",
    selection: { model: "", effort: "" }, quota: "unknown",
  }],
}));

afterEach(() => { useHandoffRules.setState({ rules: {} }); vi.unstubAllGlobals(); });

it.each(["Completed work and next steps", null])("requests notes only at launch and keeps the previewed log (notes: %s)", async brief => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const source = { leafId: "leaf", sessionId: "session", agent: "claude", pid: 42, conversation: null, cwd: "/work" };
  const preview = { recent: "reviewed log", first_seq: "1", last_seq: "8", reader_argv: [], source_pid: 42,
    cwd: "/work", children: [], summary_available: true };
  const readHandoff = vi.fn().mockResolvedValueOnce(preview).mockResolvedValueOnce({ ...preview, brief });
  const launchHandoff = vi.fn().mockResolvedValue(undefined);
  const controller = { readHandoff, handoffRules: async () => [], launchHandoff } as unknown as SessionController;
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={controller}><HandoffDialog source={source} /></ControllerContext.Provider>,
    ));
    expect(readHandoff.mock.calls).toEqual([[source]]);
    expect(host.textContent).toContain(t("handoff.summaryHint"));
    await act(async () => { host.querySelector<HTMLButtonElement>("button.primary")!.click(); });
    expect(readHandoff).toHaveBeenLastCalledWith(source, preview);
    expect(launchHandoff.mock.calls[0][2]).toEqual({ ...preview, brief });
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each([false, true])("restores focus after a failed launch only if the user has not moved it (moved: %s)", async (moved) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let reject!: (error: Error) => void;
  const launchHandoff = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
  const context = { recent: "", first_seq: "1", last_seq: "1", reader_argv: [], source_pid: 42, cwd: "/work", children: [] };
  const controller = {
    readHandoff: async () => context,
    handoffRules: async () => [],
    launchHandoff,
    toast() {},
  } as unknown as SessionController;
  const source = { leafId: "leaf", sessionId: "session", agent: "claude", pid: 42, conversation: null, cwd: "/work" };
  try {
    await act(async () => { root.render(<ControllerContext.Provider value={controller}><HandoffDialog source={source} /></ControllerContext.Provider>); });
    const launch = [...host.querySelectorAll("button")].find(button => button.textContent === t("handoff.launch", { name: "Codex CLI" }))!;
    const close = [...host.querySelectorAll("button")].find(button => button.textContent === t("handoff.close"))!;
    act(() => launch.focus());
    await act(async () => { launch.click(); });
    expect(launchHandoff).toHaveBeenCalledOnce();
    expect(launch.disabled).toBe(true);
    act(() => { if (moved) close.focus(); else document.body.focus(); });
    if (!moved) {
      // happy-dom keeps focus on a disabled button; browsers may drop it to body.
      act(() => { host.tabIndex = -1; host.focus(); host.blur(); });
    }
    expect(document.activeElement).toBe(moved ? close : document.body);
    await act(async () => { reject(new Error("launch failed")); });
    expect(launch.disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("launch failed");
    expect(document.activeElement).toBe(moved ? close : launch);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
