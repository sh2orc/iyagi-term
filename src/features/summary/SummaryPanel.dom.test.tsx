import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { SessionController } from "../terminal/sessionController";
import { useDraftStore } from "./draftStore";
import { submitReviewedDraft } from "./draftSubmission";
import { useSummaryStore } from "./summaryStore";
import { SummaryPanel } from "./SummaryPanel";

it("sends only on plain Enter after IME confirmation and keeps the draft on refusal", async () => {
  const record = { session_id: "session", enabled: true, status: "working" as const, summary: "progress", needs_attention: false, suggested_input: "echo old", source_seq: "2", updated_at_ms: 2, stale: false };
  let stale = false;
  const client = {
    systemSnapshot: async () => ({ workloads: [{ session_id: "session", title: "shell" }] }),
    summaryList: vi.fn(async () => ({ items: [{ ...record, stale }] })),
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
  const controller = { insertDraft, sendDraft, draftInputGuard: () => () => true } as unknown as SessionController;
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
    // A replacement can share both the output sequence and timestamp.
    record.suggested_input = "echo safe";
    await act(async () => insert.click());
    expect(insertDraft).not.toHaveBeenCalled();
    expect(sendDraft).not.toHaveBeenCalled();
    expect(container.textContent).toContain(t("summary.changed"));
    expect(container.querySelector(".summary-draft pre")?.textContent).toBe("echo safe");
    expect(container.querySelector("textarea")).toBeNull();
    expect(useDraftStore.getState().drafts).toEqual({});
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
    await pressEnter({ altKey: true });
    await pressEnter({ ctrlKey: true });
    await pressEnter({ metaKey: true });
    expect(sendDraft).not.toHaveBeenCalled();
    expect(await pressEnter({ isComposing: true })).toBe(false);
    act(() => { draft.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
    expect.soft(await pressEnter()).toBe(false);
    const readsDuringComposition = client.summaryList.mock.calls.length;
    await act(async () => draft.form!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    expect(client.summaryList).toHaveBeenCalledTimes(readsDuringComposition);
    expect(sendDraft).not.toHaveBeenCalled();
    expect(draft.value).toBe("echo safe");
    act(() => { draft.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
    expect.soft(await pressEnter({ keyCode: 229 })).toBe(false);
    expect(sendDraft).not.toHaveBeenCalled();
    // A capture handler can consume Enter without stopping propagation.
    const reads = client.summaryList.mock.calls.length;
    draft.addEventListener("keydown", event => event.preventDefault(), { capture: true, once: true });
    expect(await pressEnter()).toBe(true);
    expect(sendDraft).not.toHaveBeenCalled();
    // A button submit can be cancelled independently of any keyboard event.
    draft.form!.addEventListener("submit", event => event.preventDefault(), { capture: true, once: true });
    await act(async () => draft.form!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    expect(sendDraft).not.toHaveBeenCalled();
    expect(client.summaryList).toHaveBeenCalledTimes(reads);
    let finishPrevious!: () => void;
    const target = { sendReviewedDraft: () => new Promise<boolean>(resolve => { finishPrevious = () => resolve(true); }) };
    const previous = submitReviewedDraft(target, "echo safe", "1", () => true, "session");
    try {
      await pressEnter();
      expect(client.summaryList).toHaveBeenCalledTimes(reads);
      expect(sendDraft).not.toHaveBeenCalled();
      expect(container.textContent).toContain(t("summary.sendPending"));
    } finally {
      finishPrevious();
      await previous;
    }
    expect(draft.value).toBe("echo safe");
    expect(useDraftStore.getState().origins.session).toEqual({ sourceSeq: "1", updatedAtMs: 2 });
    expect(await pressEnter()).toBe(true);
    expect(sendDraft).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("echo safe");
    expect(container.textContent).toContain(t("summary.safeSendUnavailable"));
    // The daemon checks output after the draft's own seq, not the refreshed summary's.
    expect(sendDraft).toHaveBeenCalledWith("leaf", "echo safe", expect.any(Function), "1");

    // A fast ambiguous reply unlocks the button before the second click or key repeat.
    const send = container.querySelector<HTMLButtonElement>("form.summary-draft button[type=submit]")!;
    sendDraft.mockRejectedValue(new Error(t("summary.sendUnknown")));
    await act(async () => send.click());
    expect(sendDraft).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain(t("summary.sendUnknown"));
    expect(send.disabled).toBe(false);
    const secondClick = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 });
    const heldEnter = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", repeat: true });
    await act(async () => {
      send.dispatchEvent(secondClick);
      send.dispatchEvent(heldEnter);
    });
    expect(secondClick.defaultPrevented).toBe(true);
    expect(heldEnter.defaultPrevented).toBe(true);
    expect(sendDraft).toHaveBeenCalledTimes(2);
    expect(draft.value).toBe("echo safe");
    expect(useDraftStore.getState().origins.session).toEqual({ sourceSeq: "1", updatedAtMs: 2 });
    await act(async () => send.click());
    expect(sendDraft).toHaveBeenCalledTimes(3);

    // Two submit events can arrive before React commits the disabled button.
    // A slower second refresh must not restart the send after an unknown reply.
    const reply = { items: [{ ...record, stale }] };
    let finish!: () => void;
    const delayed = new Promise<typeof reply>(resolve => { finish = () => resolve(reply); });
    client.summaryList.mockClear().mockResolvedValueOnce(reply).mockReturnValueOnce(delayed);
    sendDraft.mockClear();
    await act(async () => {
      draft.form!.requestSubmit();
      draft.form!.requestSubmit();
    });
    expect(sendDraft).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(t("summary.sendUnknown"));
    await act(async () => finish());
    expect(sendDraft).toHaveBeenCalledTimes(1);
    expect(client.summaryList).toHaveBeenCalledTimes(1);
    expect(draft.value).toBe("echo safe");
    expect(useDraftStore.getState().origins.session).toEqual({ sourceSeq: "1", updatedAtMs: 2 });

    // 전송 실패 후 편집 중 입력기 후보만 취소하면 편집창은 유지한다.
    const escape = async (options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...options });
      if (options.keyCode === 229) Object.defineProperty(event, "keyCode", { value: 229 });
      await act(async () => { draft.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(false);
    };
    await escape({ keyCode: 229 });
    expect(container.querySelector("textarea")).toBe(draft);
    await escape({ isComposing: true });
    expect(container.querySelector("textarea")).toBe(draft);
    await escape();
    expect(container.querySelector(".summary-panel")).toBeNull();
    expect(useDraftStore.getState().drafts.session).toBe("echo safe");
    expect(sendDraft).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    useSummaryStore.getState().reset();
    useDraftStore.setState({ drafts: {}, origins: {} });
    useWorkbenchStore.setState({ panes: {} });
    container.remove();
  }
});
