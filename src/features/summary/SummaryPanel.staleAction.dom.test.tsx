import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { SessionController } from "../terminal/sessionController";
import { useDraftStore } from "./draftStore";
import { SummaryPanel } from "./SummaryPanel";
import { useSummaryStore } from "./summaryStore";

it.each(["insert", "send"] as const)("does not %s an AI suggestion after its host changes during refresh", async (action) => {
  const savedSummary = useSummaryStore.getState();
  const savedDrafts = useDraftStore.getState();
  const savedWorkbench = useWorkbenchStore.getState();
  const record = { session_id: "session", enabled: true, status: "working" as const, summary: "progress", needs_attention: false,
    suggested_input: "old host suggestion", source_seq: "2", updated_at_ms: 2, stale: false };
  let finish!: (value: { items: typeof record[] }) => void;
  const pending = new Promise<{ items: typeof record[] }>((resolve) => { finish = resolve; });
  const listA = vi.fn().mockResolvedValueOnce({ items: [record] }).mockReturnValueOnce(pending);
  const clientA = { systemSnapshot: async () => ({ workloads: [{ session_id: "session", title: "A" }] }), summaryList: listA };
  const clientB = { systemSnapshot: async () => ({ workloads: [{ session_id: "session", title: "B" }] }), summaryList: async () => ({ items: [record] }) };
  const hosts: HostDescriptor[] = ["a", "b"].map((id) => ({
    host_id: id, name: id, direct_addr: `${id}:1234`, color: "#123456", control_alive: true, data_alive: true,
  }));
  const manager = { get: (id: string) => id === "a" ? clientA : clientB, hosts: () => hosts,
    has: () => true, subscribe: () => () => undefined } as unknown as HostClientManager;
  const insertDraft = vi.fn(async () => true);
  const sendDraft = vi.fn(async () => true);
  const controller = { insertDraft, sendDraft } as unknown as SessionController;
  useSummaryStore.getState().reset();
  useSummaryStore.setState({ openHostId: "a" });
  useDraftStore.setState({ drafts: { "a:session": "draft text" }, origins: {}, storage: "ready" });
  useWorkbenchStore.setState({ panes: {
    a: { leafId: "a", viewId: "va", hostId: "a", sessionId: "session" } as never,
    b: { leafId: "b", viewId: "vb", hostId: "b", sessionId: "session" } as never,
  } });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ControllerContext.Provider value={controller}><SummaryPanel manager={manager} /></ControllerContext.Provider>));
    if (action === "insert") {
      const insert = [...container.querySelectorAll("button")].find((button) => button.textContent === t("summary.insertDraft"))!;
      act(() => insert.click());
    } else {
      const edit = [...container.querySelectorAll("button")].find((button) => button.textContent === t("summary.editDraft"))!;
      act(() => edit.click());
      act(() => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    }
    expect(listA).toHaveBeenCalledTimes(2);
    await act(async () => useSummaryStore.getState().open("b"));
    await act(async () => finish({ items: [record] }));
    expect(insertDraft).not.toHaveBeenCalled();
    expect(sendDraft).not.toHaveBeenCalled();
    expect(useDraftStore.getState().drafts["a:session"]).toBe("draft text");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useSummaryStore.setState(savedSummary);
    useDraftStore.setState(savedDrafts);
    useWorkbenchStore.setState(savedWorkbench);
  }
});
