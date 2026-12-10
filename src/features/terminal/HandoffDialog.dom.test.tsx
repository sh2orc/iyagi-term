import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { HandoffContext } from "../daemon/client";
import type { SessionController } from "./sessionController";
import type { HandoffCandidate, HandoffSource } from "./handoff";
import { HandoffDialog } from "./HandoffDialog";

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
  host.remove();
  vi.unstubAllGlobals();
});

describe("HandoffDialog", () => {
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
