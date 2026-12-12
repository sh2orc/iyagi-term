import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { SessionController } from "../terminal/sessionController";
import { useDraftStore } from "./draftStore";
import { useSummaryStore } from "./summaryStore";
import { SummaryPanel } from "./SummaryPanel";

it("keeps the editable suggestion when the guarded send is refused", async () => {
  const record = { session_id: "session", enabled: true, status: "working" as const, summary: "progress", needs_attention: false, suggested_input: "echo safe", source_seq: "2", updated_at_ms: 2, stale: false };
  let stale = false;
  const client = {
    systemSnapshot: async () => ({ workloads: [{ session_id: "session", title: "shell" }] }),
    summaryList: async () => ({ items: [{ ...record, stale }] }),
  };
  const hosts: HostDescriptor[] = [];
  const manager = { get: () => client, hosts: () => hosts, has: () => true, subscribe: () => () => undefined } as unknown as HostClientManager;
  // Like the controller: staged with the seq of the screen the draft was written for.
  const insertDraft = vi.fn(async (_leaf: string, text: string) => {
    useDraftStore.getState().set("local", "session", text);
    useDraftStore.setState((state) => ({ origins: { ...state.origins, session: { sourceSeq: "1", updatedAtMs: 2 } } }));
    return true;
  });
  const sendDraft = vi.fn(async () => { throw new Error(t("summary.safeSendUnavailable")); });
  const controller = { insertDraft, sendDraft } as unknown as SessionController;
  useSummaryStore.setState({ records: {}, observedOutput: {}, openHostId: "local" });
  useDraftStore.setState({ drafts: {} });
  useWorkbenchStore.setState({ panes: { leaf: { leafId: "leaf", viewId: "view", sessionId: "session", workloadId: "work", title: "shell", cwd: null, phase: "live", error: null, usage: null, flowBlocked: false } } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ControllerContext.Provider value={controller}><SummaryPanel manager={manager} /></ControllerContext.Provider>));
    const insert = [...container.querySelectorAll("button")].find((button) => button.textContent === t("summary.insertDraft"))!;
    stale = true;
    await act(async () => insert.click());
    expect(insertDraft).not.toHaveBeenCalled();
    expect(container.textContent).toContain(t("summary.stale"));
    await act(async () => insert.click());
    expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("echo safe");
    expect(sendDraft).not.toHaveBeenCalled();
    await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("echo safe");
    expect(container.textContent).toContain(t("summary.safeSendUnavailable"));
    // The daemon checks output after the draft's own seq, not the refreshed summary's.
    expect(sendDraft).toHaveBeenCalledWith("leaf", "echo safe", expect.any(Function), "1");
  } finally {
    await act(async () => root.unmount());
    useSummaryStore.setState({ records: {}, observedOutput: {}, openHostId: null });
    useDraftStore.setState({ drafts: {}, origins: {} });
    useWorkbenchStore.setState({ panes: {} });
    container.remove();
  }
});
