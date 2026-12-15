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

it("sends only on plain Enter after IME confirmation and keeps the draft on refusal", async () => {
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
  useSummaryStore.getState().reset();
  useSummaryStore.setState({ openHostId: "local" });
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
    const draft = container.querySelector("textarea")!;
    expect(draft.value).toBe("echo safe");
    const pressEnter = async (options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options });
      if (options.keyCode === 229) Object.defineProperty(event, "keyCode", { value: 229 });
      await act(async () => { draft.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(await pressEnter({ shiftKey: true })).toBe(false);
    expect(await pressEnter({ isComposing: true })).toBe(false);
    act(() => { draft.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
    expect.soft(await pressEnter()).toBe(false);
    act(() => { draft.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
    expect.soft(await pressEnter({ keyCode: 229 })).toBe(false);
    expect(sendDraft).not.toHaveBeenCalled();
    expect(await pressEnter()).toBe(true);
    expect(sendDraft).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("echo safe");
    expect(container.textContent).toContain(t("summary.safeSendUnavailable"));
    // The daemon checks output after the draft's own seq, not the refreshed summary's.
    expect(sendDraft).toHaveBeenCalledWith("leaf", "echo safe", expect.any(Function), "1");
  } finally {
    await act(async () => root.unmount());
    useSummaryStore.getState().reset();
    useDraftStore.setState({ drafts: {}, origins: {} });
    useWorkbenchStore.setState({ panes: {} });
    container.remove();
  }
});
