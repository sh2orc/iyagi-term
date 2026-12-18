import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { SessionController } from "../terminal/sessionController";
import { useDraftStore } from "./draftStore";
import { SummaryPanel } from "./SummaryPanel";
import { useSummaryStore } from "./summaryStore";

it.each([
  ["insert", "its host changes"],
  ["send", "its host changes"],
  ["send", "the panel closes and reopens before rendering"],
  ["insert", "the panel closes and reopens before rendering"],
  ["send", "the host client is replaced under the same ID"],
  ["insert", "the host client is replaced under the same ID"],
  ["send", "the host is re-registered with the same client"],
  ["insert", "the host is re-registered with the same client"],
  ["send", "input control is lost and restored"],
  ["send", "terminal input changes without output"],
  ["send", "IME composition starts before the first text change"],
  ["insert", "IME composition starts before the first text change"],
  ["send", "input control returns before a late error"],
  ["send", "the same view disconnects and returns live"],
  ["send", "the transport generation changes before the next poll"],
  ["send", "the transport reports initial control as a string"],
  ["insert", "the transport reports initial data as a number"],
  ["send", "the transport omits initial data"],
  ["insert", "the transport omits initial control"],
  ["send", "the transport reports data as a string on recheck"],
  ["insert", "the transport reports control as a number on recheck"],
  ["send", "the transport omits control on recheck"],
  ["insert", "the transport omits data on recheck"],
  ["send", "the transport loses its status method on recheck"],
  ["insert", "the transport loses its status method on recheck"],
  ["send", "the transport omits its initial generation"],
  ["insert", "the transport omits its initial generation"],
  ["send", "the transport changes before a late summary"],
  ["send", "the transport data channel disconnects before the next poll"],
  ["send", "the transport status check fails before the next poll"],
  ["insert", "the transport generation changes before the next poll"],
  ["insert", "the transport changes before a late summary"],
  ["insert", "the transport data channel disconnects before the next poll"],
  ["insert", "the transport status check fails before the next poll"],
  ["send", "the view reconnects before a late summary"],
  ["send", "output catches up to the summary"],
  ["send", "the stale warning has not rendered yet"],
  ["send", "the first summary has not rendered yet"],
  ["send", "the daemon returns an older summary"],
  ["insert", "the daemon returns an older summary"],
  ["send", "the daemon mixes sessions in a single-session reply"],
  ["insert", "the daemon mixes sessions in a single-session reply"],
  ["send", "the daemon returns conflicting summaries for one session"],
  ["insert", "the daemon returns conflicting summaries for one session"],
  ["send", "the refresh wraps the session ID in an array"],
  ["insert", "the refresh wraps the session ID in an array"],
  ["send", "the refresh exceeds the journal sequence limit"],
  ["insert", "the refresh exceeds the journal sequence limit"],
  ["send", "the refresh exceeds the timestamp limit"],
  ["insert", "the refresh exceeds the timestamp limit"],
  ["send", "the refresh omits the stale flag"],
  ["insert", "the refresh returns a non-boolean stale flag"],
  ["send", "the refresh omits the summary status"],
  ["insert", "the refresh returns an unknown summary status"],
  ["insert", "output catches up to the summary"],
  ["send", "only the suggestion changes"],
  ["insert", "only the suggestion changes"],
  ["send", "a summary error appears"],
  ["send", "the summary error changes"],
  ["send", "summarization is disabled"],
  ["insert", "summarization is disabled"],
  ["send", "only the attention flag changes"],
  ["insert", "a summary error appears"],
  ["insert", "only the summary changes"],
] as const)("does not %s an AI suggestion after %s during refresh", async (action, change) => {
  const savedSummary = useSummaryStore.getState();
  const savedDrafts = useDraftStore.getState();
  const savedWorkbench = useWorkbenchStore.getState();
  const record = { session_id: "session", enabled: true, status: "working" as const, summary: "progress", needs_attention: false,
    suggested_input: "old host suggestion", source_seq: "2", updated_at_ms: 2, stale: false };
  const errorChanged = change === "the summary error changes";
  const newWarning = errorChanged || change === "a summary error appears";
  const attention = change === "only the attention flag changes";
  const disabled = change === "summarization is disabled";
  const previous: SummaryRecord = errorChanged ? { ...record, status: "error", error: "previous error" } : record;
  let finish!: (value: { items: SummaryRecord[] }) => void;
  let fail!: (error: Error) => void;
  const pending = new Promise<{ items: SummaryRecord[] }>((resolve, reject) => { finish = resolve; fail = reject; });
  const initial = change === "the first summary has not rendered yet" ? [] : [previous];
  const listA = vi.fn().mockResolvedValueOnce({ items: initial }).mockReturnValueOnce(pending).mockResolvedValue({ items: [record] });
  const transport = { controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: false };
  const transportStatus = vi.fn(async () => ({ ...transport }));
  // Simulate IPC payloads that violate the declared transport contract.
  const initialFailures: Record<string, unknown> = {
    "the transport reports initial control as a string": { ...transport, controlAlive: "false" },
    "the transport reports initial data as a number": { ...transport, dataAlive: 1 },
    "the transport omits initial data": { controlAlive: true, generation: 1, daemonOutdated: false },
    "the transport omits initial control": { dataAlive: true, generation: 1, daemonOutdated: false },
    "the transport omits its initial generation": { controlAlive: true, dataAlive: true, daemonOutdated: false },
  };
  const recheckFailures: Record<string, unknown> = {
    "the transport reports data as a string on recheck": { ...transport, dataAlive: "false" },
    "the transport reports control as a number on recheck": { ...transport, controlAlive: 1 },
    "the transport omits control on recheck": { dataAlive: true, generation: 1, daemonOutdated: false },
    "the transport omits data on recheck": { controlAlive: true, generation: 1, daemonOutdated: false },
  };
  const invalidInitial = change in initialFailures;
  if (invalidInitial) transportStatus.mockResolvedValueOnce(initialFailures[change] as typeof transport);
  const clientA = {
    systemSnapshot: async () => ({ workloads: [{ session_id: "session", title: "A" }] }),
    summaryList: listA,
    transportStatus: change.startsWith("the transport ") ? transportStatus : undefined,
  };
  const clientB = { systemSnapshot: async () => ({ workloads: [{ session_id: "session", title: "B" }] }), summaryList: async () => ({ items: [record] }) };
  const hosts: HostDescriptor[] = ["a", "b"].map((id) => ({
    host_id: id, name: id, direct_addr: `${id}:1234`, color: "#123456", control_alive: true, data_alive: true,
  }));
  let currentA = clientA;
  const listeners = new Set<(hostId?: string) => void>();
  const register = (id: string) => {
    for (const listener of [...listeners]) listener(id);
  };
  const manager = { get: (id: string) => id === "a" ? currentA : clientB, hosts: () => hosts,
    has: () => true, subscribe: (listener: (hostId?: string) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    } } as unknown as HostClientManager;
  const insertDraft = vi.fn(async () => true);
  const sendDraft = vi.fn(async () => true);
  const revisions = new Map<string, number>();
  const draftInputGuard = (viewId: string) => {
    const revision = revisions.get(viewId);
    return () => revisions.get(viewId) === revision;
  };
  const controller = { insertDraft, sendDraft, draftInputGuard } as unknown as SessionController;
  useSummaryStore.getState().reset();
  useSummaryStore.setState({ openHostId: "a" });
  const origin = { sourceSeq: "2", updatedAtMs: 2 };
  useDraftStore.setState({ drafts: { "a:session": "draft text" }, origins: { "a:session": origin }, storage: "ready" });
  useWorkbenchStore.setState({ panes: {
    a: { leafId: "a", viewId: "va", hostId: "a", sessionId: "session", phase: "live" } as never,
    b: { leafId: "b", viewId: "vb", hostId: "b", sessionId: "session" } as never,
  } });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ControllerContext.Provider value={controller}><SummaryPanel manager={manager} /></ControllerContext.Provider>));
    const composingInsert = action === "insert" && change === "IME composition starts before the first text change";
    if (composingInsert) {
      const edit = [...container.querySelectorAll("button")].find(button => button.textContent === t("summary.editDraft"))!;
      act(() => edit.click());
      act(() => useDraftStore.getState().set("a", "session", ""));
    }
    if (action === "insert") {
      const insert = [...container.querySelectorAll("button")].find((button) => button.textContent === t("summary.insertDraft"))!;
      await act(async () => insert.click());
    } else {
      const edit = [...container.querySelectorAll("button")].find((button) => button.textContent === t("summary.editDraft"))!;
      act(() => edit.click());
      await act(async () => {
        if (change === "the first summary has not rendered yet") {
          useSummaryStore.getState().upsert("a", record);
          expect(container.querySelector(".summary-text")).toBeNull();
        }
        if (change === "the stale warning has not rendered yet") {
          useSummaryStore.getState().upsert("a", { ...record, stale: true });
          expect(container.textContent).not.toContain(t("summary.stale"));
        }
        container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
    }
    if (!invalidInitial) expect(listA).toHaveBeenCalledTimes(2);
    if (change === "the transport generation changes before the next poll" ||
        change === "the transport changes before a late summary") transport.generation++;
    if (change in recheckFailures) transportStatus.mockResolvedValueOnce(recheckFailures[change] as typeof transport);
    if (change === "the transport loses its status method on recheck") {
      expect(transportStatus).toHaveBeenCalledOnce();
      clientA.transportStatus = undefined;
    }
    if (change === "the transport data channel disconnects before the next poll") {
      transportStatus.mockResolvedValueOnce({ ...transport, dataAlive: false });
    }
    if (change === "the transport status check fails before the next poll") {
      transportStatus.mockRejectedValueOnce(new Error("transport unavailable"));
    }
    const registered = change === "the host is re-registered with the same client";
    const reopened = change === "the panel closes and reopens before rendering";
    if (reopened) {
      act(() => {
        useSummaryStore.getState().close();
        useSummaryStore.getState().open("a");
      });
    } else if (registered) {
      act(() => register("a"));
    } else if (change === "its host changes") {
      await act(async () => useSummaryStore.getState().open("b"));
      expect(container.querySelector("textarea")).toBeNull();
    } else if (change === "the host client is replaced under the same ID") {
      currentA = { ...clientA, summaryList: vi.fn().mockResolvedValue({ items: [record] }) };
    } else if (change === "terminal input changes without output") {
      revisions.set("va", 1);
    } else if (change === "IME composition starts before the first text change") {
      act(() => {
        container.querySelector("textarea")!.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      });
    } else if (change === "output catches up to the summary") {
      act(() => useSummaryStore.getState().observeOutput("a", "session", record.source_seq));
    } else if (change === "the same view disconnects and returns live" || change === "the view reconnects before a late summary") {
      const { panePhase } = useWorkbenchStore.getState();
      act(() => {
        panePhase("a", "detached");
        panePhase("a", "replaying");
        panePhase("a", "live");
      });
    } else if (change === "input control is lost and restored" || change === "input control returns before a late error") {
      const { panes } = useWorkbenchStore.getState();
      act(() => {
        useWorkbenchStore.setState({ panes: { ...panes, a: { ...panes.a, readOnly: true, ownerViewId: "other" } } });
        useWorkbenchStore.setState({ panes });
      });
    }
    const replaced = currentA !== clientA;
    const refreshed: SummaryRecord = newWarning ? { ...record, status: "error", error: "new error" } :
      attention ? { ...record, needs_attention: true } :
      disabled ? { ...record, enabled: false } :
      change === "the daemon returns an older summary" ? { ...record, source_seq: "1" } :
      change === "only the summary changes" ? { ...record, summary: "new context" } :
      change === "only the suggestion changes" ? { ...record, suggested_input: "replacement" } : record;
    await act(async () => {
      if (change === "input control returns before a late error") return fail(new Error("old connection error"));
      if (change === "the refresh exceeds the journal sequence limit") {
        return finish({ items: [{ ...record, source_seq: "9223372036854775808", suggested_input: "unreviewed" }] });
      }
      if (change === "the refresh exceeds the timestamp limit") {
        return finish({ items: [{ ...record, updated_at_ms: Number.MAX_SAFE_INTEGER, suggested_input: "unreviewed" }] });
      }
      if (change === "the refresh omits the stale flag") {
        const incomplete: Partial<SummaryRecord> = { ...record };
        delete incomplete.stale;
        return finish({ items: [incomplete as SummaryRecord] });
      }
      if (change === "the refresh returns a non-boolean stale flag") {
        return finish({ items: [{ ...record, stale: 0 } as unknown as SummaryRecord] });
      }
      if (change === "the refresh omits the summary status" || change === "the refresh returns an unknown summary status") {
        const status = change === "the refresh omits the summary status" ? undefined : "unknown";
        return finish({ items: [{ ...record, status, suggested_input: "unreviewed" } as unknown as SummaryRecord] });
      }
      if (change === "the refresh wraps the session ID in an array") {
        return finish({ items: [{ ...record, session_id: [record.session_id] } as unknown as SummaryRecord] });
      }
      if (change === "the daemon mixes sessions in a single-session reply") {
        return finish({ items: [record, { ...record, session_id: "other" }] });
      }
      if (change === "the daemon returns conflicting summaries for one session") {
        return finish({ items: [record, { ...record, summary: "ambiguous", suggested_input: "unreviewed" }] });
      }
      const outdated = replaced || change === "the view reconnects before a late summary" ||
        change === "the transport changes before a late summary";
      finish({ items: [outdated ? { ...record, summary: "old connection" } : refreshed] });
    });
    expect(insertDraft).not.toHaveBeenCalled();
    expect(sendDraft).not.toHaveBeenCalled();
    if (change === "the transport loses its status method on recheck") clientA.transportStatus = transportStatus;
    if (composingInsert) {
      expect(container.textContent).toContain(t("summary.insertDraftChanged"));
      const field = container.querySelector("textarea")!;
      expect(field.value).toBe("");
      expect(useDraftStore.getState().origins["a:session"]).toBeUndefined();
      const retry = [...container.querySelectorAll("button")].find(button => button.textContent === t("summary.insertDraft"))!;
      // A second click while the IME is still composing must not start a fresh insertion.
      expect(retry.disabled).toBe(false);
      const reads = listA.mock.calls.length;
      await act(async () => retry.click());
      expect(insertDraft).not.toHaveBeenCalled();
      expect(listA).toHaveBeenCalledTimes(reads);
      expect(field.value).toBe("");
      expect(useDraftStore.getState().origins["a:session"]).toBeUndefined();
      act(() => { field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
      await act(async () => retry.click());
      expect(insertDraft).toHaveBeenCalledTimes(1);
      expect(sendDraft).not.toHaveBeenCalled();
      return;
    }
    if (invalidInitial) expect(listA).toHaveBeenCalledOnce();
    expect(useDraftStore.getState().drafts["a:session"]).toBe("draft text");
    expect(useDraftStore.getState().origins["a:session"]).toEqual(origin);
    if (replaced || registered || reopened) {
      expect(useSummaryStore.getState().records["a:session"].summary).toBe(record.summary);
      const retry = [...container.querySelectorAll("button")].find(button =>
        button.textContent === t(action === "send" ? "summary.sendDraft" : "summary.insertDraft"))!;
      expect(retry.disabled).toBe(false);
      const previousCalls = currentA.summaryList.mock.calls.length;
      await act(async () => {
        retry.click();
        register("b");
      });
      expect(currentA.summaryList).toHaveBeenCalledTimes(previousCalls + 1);
      expect(action === "send" ? sendDraft : insertDraft).toHaveBeenCalledTimes(1);
    } else if (change === "output catches up to the summary" || change === "the stale warning has not rendered yet") {
      expect(container.textContent).toContain(t("summary.stale"));
      if (change === "the stale warning has not rendered yet") {
        await act(async () => container.querySelector<HTMLButtonElement>('form.summary-draft button[type="submit"]')!.click());
        expect(sendDraft).toHaveBeenCalledTimes(1);
      }
    } else if (newWarning || attention || disabled) {
      expect(container.textContent).toContain(t("summary.changed"));
      if (disabled) expect(container.querySelector<HTMLInputElement>('.summary-item input[type="checkbox"]')?.checked).toBe(false);
      else if (attention) expect(container.querySelector(".summary-item")?.textContent).toContain(t("summary.attentionTitle"));
      else expect(container.querySelector(".summary-item .summary-error")?.textContent).toContain("new error");
      listA.mockResolvedValueOnce({ items: [refreshed] });
      const retry = [...container.querySelectorAll("button")].find(button =>
        button.textContent === t(action === "send" ? "summary.sendDraft" : "summary.insertDraft"))!;
      await act(async () => retry.click());
      expect(action === "send" ? sendDraft : insertDraft).toHaveBeenCalledTimes(1);
    } else if (change === "the daemon returns an older summary" ||
        change === "the refresh wraps the session ID in an array" ||
        change === "the refresh exceeds the journal sequence limit" ||
        change === "the refresh exceeds the timestamp limit" ||
        change === "the refresh omits the stale flag" || change === "the refresh returns a non-boolean stale flag" ||
        change === "the refresh omits the summary status" || change === "the refresh returns an unknown summary status" ||
        change === "the daemon mixes sessions in a single-session reply" ||
        change === "the daemon returns conflicting summaries for one session") {
      expect(container.textContent).toContain(t("summary.changed"));
      expect.soft(useSummaryStore.getState().records["a:session"]).toEqual(record);
      const retry = [...container.querySelectorAll("button")].find(button =>
        button.textContent === t(action === "send" ? "summary.sendDraft" : "summary.insertDraft"))!;
      await act(async () => retry.click());
      expect(action === "send" ? sendDraft : insertDraft).toHaveBeenCalledTimes(1);
    } else if (change === "IME composition starts before the first text change") {
      expect(container.textContent).toContain(t("summary.draftChanged"));
      const editor = container.querySelector("textarea")!;
      expect(editor.value).toBe("draft text");
      act(() => { editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
      expect(sendDraft).not.toHaveBeenCalled();
      await act(async () => container.querySelector<HTMLButtonElement>('form.summary-draft button[type="submit"]')!.click());
      expect(sendDraft).toHaveBeenCalledTimes(1);
    } else if (change === "the first summary has not rendered yet") {
      expect(container.textContent).toContain(t("summary.changed"));
      expect(container.querySelector(".summary-text")?.textContent).toBe(record.summary);
      await act(async () => container.querySelector<HTMLButtonElement>('form.summary-draft button[type="submit"]')!.click());
      expect(sendDraft).toHaveBeenCalledTimes(1);
    } else if (change === "only the suggestion changes" || change === "only the summary changes") {
      expect(container.textContent).toContain(t("summary.changed"));
      if (action === "insert") {
        const retry = [...container.querySelectorAll("button")].find(button => button.textContent === t("summary.insertDraft"))!;
        const calls = listA.mock.calls.length;
        listA.mockResolvedValueOnce({ items: [refreshed] });
        const heldEnter = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
        await act(async () => {
          retry.dispatchEvent(heldEnter);
          retry.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true, cancelable: true }));
          // A cancelled click cannot confirm the replacement suggestion.
          retry.addEventListener("click", event => event.preventDefault(), { capture: true, once: true });
          retry.click();
        });
        expect.soft(heldEnter.defaultPrevented).toBe(true);
        expect(insertDraft).not.toHaveBeenCalled();
        expect(listA).toHaveBeenCalledTimes(calls);
        expect(container.textContent).toContain(t("summary.changed"));
        await act(async () => retry.click());
        expect(insertDraft).toHaveBeenCalledTimes(1);
        expect(insertDraft).toHaveBeenCalledWith("a", refreshed.suggested_input, { sourceSeq: "2", updatedAtMs: 2 });
        expect(sendDraft).not.toHaveBeenCalled();
      }
    } else if (change !== "its host changes") {
      expect(useSummaryStore.getState().records["a:session"].summary).toBe(record.summary);
      expect(container.textContent).toContain(t("summary.sendNotReady"));
      if (action === "insert") {
        const retry = [...container.querySelectorAll("button")].find(button => button.textContent === t("summary.insertDraft"))!;
        await act(async () => retry.click());
        expect(insertDraft).toHaveBeenCalledTimes(1);
        expect(sendDraft).not.toHaveBeenCalled();
        return;
      }
      await act(async () => {
        container.querySelector<HTMLButtonElement>('form.summary-draft button[type="submit"]')!.click();
        revisions.set("vb", 1);
      });
      expect(sendDraft).toHaveBeenCalledTimes(1);
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useSummaryStore.setState(savedSummary);
    useDraftStore.setState(savedDrafts);
    useWorkbenchStore.setState(savedWorkbench);
  }
});

it.each(["send", "insert", "send after re-edit", "send awaiting summary", "unconfirmed send"] as const)("keeps the newly selected editor when an earlier %s finishes", async (action) => {
  const savedSummary = useSummaryStore.getState();
  const savedDrafts = useDraftStore.getState();
  const savedWorkbench = useWorkbenchStore.getState();
  const record = { session_id: "first", enabled: true, status: "working", summary: "progress", needs_attention: false,
    suggested_input: "first draft", source_seq: "2", updated_at_ms: 2, stale: false };
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const client = {
    systemSnapshot: async () => ({ workloads: ["first", "second"].map(session_id => ({ session_id, title: session_id })) }),
    summaryList: vi.fn().mockResolvedValueOnce({ items: [record] }).mockImplementation(async () => {
      if (action === "send awaiting summary") await pending;
      return { items: [record] };
    }),
  };
  const hosts: HostDescriptor[] = [];
  const manager = { get: () => client, hosts: () => hosts, has: () => true, subscribe: () => () => undefined } as unknown as HostClientManager;
  const sendDraft = vi.fn(async () => {
    await pending;
    if (action === "unconfirmed send") throw new Error(t("summary.sendUnknown"));
  });
  const insertDraft = vi.fn(async () => {
    await pending;
    useDraftStore.getState().set("local", "first", record.suggested_input);
    return true;
  });
  const controller = { insertDraft, sendDraft, draftInputGuard: () => () => true } as unknown as SessionController;
  useSummaryStore.getState().reset();
  useSummaryStore.setState({ openHostId: "local" });
  useDraftStore.setState({ drafts: { second: "second draft", ...(action !== "insert" ? { first: "first draft" } : {}) },
    origins: {}, storage: "ready" });
  useWorkbenchStore.setState({ panes: { leaf: { leafId: "leaf", sessionId: "first", phase: "live" } as never } });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const button = (id: string, label: string) => [...container.querySelectorAll<HTMLButtonElement>(`[data-session-id="${id}"] button`)]
    .find(item => item.textContent === label)!;
  try {
    await act(async () => root.render(<ControllerContext.Provider value={controller}><SummaryPanel manager={manager} /></ControllerContext.Provider>));
    if (action !== "insert") {
      act(() => button("first", t("summary.editDraft")).click());
      await act(async () => button("first", t("summary.sendDraft")).click());
      if (action === "send awaiting summary") {
        expect(client.summaryList).toHaveBeenCalledTimes(2);
        expect(sendDraft).not.toHaveBeenCalled();
      } else {
        expect(sendDraft).toHaveBeenCalledTimes(1);
      }
      if (action === "send after re-edit") {
        act(() => {
          useDraftStore.getState().set("local", "first", "edited");
          useDraftStore.getState().set("local", "first", "first draft");
        });
      }
    } else {
      await act(async () => button("first", t("summary.insertDraft")).click());
      expect(insertDraft).toHaveBeenCalledTimes(1);
    }
    act(() => button("second", t("summary.editDraft")).click());
    const editor = container.querySelector<HTMLTextAreaElement>('[data-session-id="second"] textarea')!;
    expect(editor.value).toBe("second draft");
    editor.focus();
    await act(async () => finish());
    if (action === "send awaiting summary") {
      expect(sendDraft).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("summary unavailable");
    }
    if (action === "unconfirmed send") expect(container.textContent).toContain(t("summary.sendUnknown"));
    expect(container.querySelector("textarea")).toBe(editor);
    expect(document.activeElement).toBe(editor);
    expect(useDraftStore.getState().drafts.first).toBe(action === "send" ? undefined : "first draft");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useSummaryStore.setState(savedSummary);
    useDraftStore.setState(savedDrafts);
    useWorkbenchStore.setState(savedWorkbench);
  }
});
