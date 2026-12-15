import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { MobileTerminal } from "./MobileTerminal";
import { TerminalRegistry, type TerminalLike } from "../terminal/registry";
import { currentPlatform } from "../terminal/shortcuts";
import { RpcClientError, type DaemonClient, type DaemonEvent } from "../daemon/client";
import type { InputParams } from "../../generated/InputParams";
import type { AttachParams } from "../../generated/AttachParams";
import { base64ToBytes } from "../daemon/base64";
import { useDraftStore } from "../summary/draftStore";
import { useSummaryStore } from "../summary/summaryStore";
import { t } from "../../i18n";

function terminalLike(): TerminalLike {
  return {
    open: () => undefined, write: (_data, callback) => callback?.(), resize: () => undefined,
    reset: () => undefined, dispose: () => undefined, onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false, getSelection: () => "", attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined, element: null,
  };
}

describe("MobileTerminal draft", () => {
  it("명령 모달에서 Tab을 순환하고 Esc나 뒤로 가기로 닫으면 실제 호출 위치로 돌아간다", async () => {
    const client = {
      events: { subscribe: () => ({ dispose: () => undefined }) },
      sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
      sessionAck: vi.fn(), sessionUnsubscribe: vi.fn(), sessionDetach: vi.fn(async () => ({ detached: true })),
      sessionInput: vi.fn(),
    } as unknown as DaemonClient;
    const registry = new TerminalRegistry({ createTerminal: terminalLike, createDom: () => document.createElement("div") });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const onClose = vi.fn();
    const key = (key: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
      act(() => { document.activeElement!.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    const previous = useDraftStore.getState().storage;
    useDraftStore.setState({ storage: "ready" });
    try {
      await act(async () => root.render(<MobileTerminal client={client} hostName="host" title="sh"
        sessionId="session" writer registry={registry} onClose={onClose} />));
      const editor = host.querySelector<HTMLTextAreaElement>(".mobile-input textarea")!;
      const opener = host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
      editor.focus();
      act(() => { opener.click(); });
      const dialog = host.querySelector<HTMLDialogElement>("dialog[open]")!;
      expect(opener.getAttribute("aria-controls")).toBe(dialog.id);
      expect(opener.getAttribute("aria-expanded")).toBe("true");
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      expect(dialog.getAttribute("aria-label")).toBe(t("palette.aria"));
      const search = dialog.querySelector<HTMLInputElement>('[role="combobox"]')!;
      expect(document.activeElement).toBe(search);
      expect(dialog.querySelector("label")?.htmlFor).toBe(search.id);
      expect(key("Escape", { isComposing: true })).toBe(false);
      expect(dialog.open).toBe(true);
      const back = dialog.querySelector<HTMLButtonElement>('[aria-keyshortcuts="Escape"]')!;
      const last = Array.from(dialog.querySelectorAll("button")).at(-1)!;
      back.focus();
      expect(key("Tab", { shiftKey: true })).toBe(true);
      expect(document.activeElement).toBe(last);
      expect(key("Tab")).toBe(true);
      expect(document.activeElement).toBe(back);
      expect(key("Escape")).toBe(true);
      expect(host.querySelector("dialog")).toBeNull();
      expect(document.activeElement).toBe(opener);
      expect(opener.getAttribute("aria-expanded")).toBe("false");
      expect(opener.hasAttribute("aria-controls")).toBe(false);
      editor.focus();
      const mac = currentPlatform() === "darwin";
      expect(key("k", { code: "KeyK", ctrlKey: !mac, metaKey: mac })).toBe(true);
      act(() => { host.querySelector<HTMLButtonElement>("dialog > button")!.click(); });
      expect(document.activeElement).toBe(editor);
      expect(onClose).not.toHaveBeenCalled();
      expect(client.sessionInput).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      useDraftStore.setState({ storage: previous });
      host.remove();
    }
  });

  it("ignores replay requests for the previous epoch after reconnecting", async () => {
    let emit: ((event: DaemonEvent) => void) | undefined;
    let count = 0;
    const attach = vi.fn(async (_params: AttachParams) => ({ epoch: `epoch-${++count}`, replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }));
    const client = {
      events: { subscribe: (listener: (event: DaemonEvent) => void) => { emit = listener; return { dispose: () => undefined }; } },
      sessionAttach: attach, sessionAck: vi.fn(), sessionUnsubscribe: vi.fn(),
      sessionDetach: vi.fn(async () => ({ detached: true as const })),
    } as unknown as DaemonClient;
    const registry = new TerminalRegistry({ createTerminal: () => terminalLike(), createDom: () => document.createElement("div") });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(<MobileTerminal client={client} hostName="host" title="sh" sessionId="session" writer registry={registry} onClose={() => undefined} />));
      const viewId = attach.mock.calls[0][0].view_id;
      const replay = (epoch: string) => emit?.({ kind: "session.replay_required", payload: { session_id: "session", view_id: viewId, epoch, first_seq: "1" } });
      await act(async () => { replay("epoch-1"); for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
      expect(attach).toHaveBeenCalledTimes(2);
      await act(async () => { replay("epoch-1"); for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
      expect(attach).toHaveBeenCalledTimes(2);
      await act(async () => { replay("epoch-2"); for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
      expect(attach).toHaveBeenCalledTimes(3);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("submits a mobile prompt only once while its input is awaiting acceptance", async () => {
    useDraftStore.setState({ drafts: {}, origins: {}, storage: "ready" });
    let accept!: () => void;
    const input = vi.fn((params: InputParams) => new Promise<{ input_id: string; accepted_bytes: number }>((resolve) => {
      accept = () => resolve({ input_id: params.input_id, accepted_bytes: 1 });
    }));
    const client = {
      events: { subscribe: () => ({ dispose: () => undefined }) },
      sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
      sessionInput: input, sessionAck: vi.fn(), sessionUnsubscribe: vi.fn(),
      sessionDetach: vi.fn(async () => ({ detached: true as const })),
    } as unknown as DaemonClient;
    const registry = new TerminalRegistry({ createTerminal: () => terminalLike(), createDom: () => document.createElement("div") });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      useDraftStore.getState().set("local", "session", "check the tests");
      await act(async () => root.render(<MobileTerminal client={client} hostName="host" title="AI" sessionId="session" writer registry={registry} onClose={() => undefined} />));
      const submit = () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await act(async () => { submit(); submit(); });
      expect(input).toHaveBeenCalledTimes(1);
      expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
      await act(async () => { accept(); for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
      expect(input).toHaveBeenCalledTimes(1);
      expect(new TextDecoder().decode(base64ToBytes(input.mock.calls[0][0].data_b64))).toBe("check the tests\r");
      expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false);
      expect(host.querySelector("textarea")?.value).toBe("");
      await act(async () => { useDraftStore.getState().set("local", "session", "next prompt"); });
      await act(async () => { submit(); });
      expect(input).toHaveBeenCalledTimes(2);
      expect(new TextDecoder().decode(base64ToBytes(input.mock.calls[1][0].data_b64))).toBe("next prompt\r");
      await act(async () => { accept(); for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
    } finally {
      await act(async () => root.unmount());
      useDraftStore.setState({ drafts: {}, origins: {} });
      host.remove();
    }
  });

  it.each([
    ["refused", "summary.sendOutputChanged"],
    ["sent", null],
  ] as const)("sends an AI draft only through the guarded RPC (%s)", async (outcome, message) => {
    const input = vi.fn();
    const guarded = vi.fn(async (params: { input_id: string; data_b64: string }) => {
      if (outcome === "refused") throw new RpcClientError("INVALID_STATE", "changed", false, { reason_code: "OUTPUT_CHANGED" });
      return { input_id: params.input_id, accepted_bytes: base64ToBytes(params.data_b64).length, queued: false };
    });
    const record = { session_id: "session", enabled: true, status: "working" as const, summary: "review", needs_attention: false, suggested_input: "do something", source_seq: "2", updated_at_ms: 3, stale: false };
    useDraftStore.setState({ drafts: { session: "do something" }, origins: { session: { sourceSeq: "2", updatedAtMs: 3 } }, storage: "ready" });
    useSummaryStore.getState().reset();
    useSummaryStore.setState({ records: { session: record } });
    const client = {
      events: { subscribe: () => ({ dispose: () => undefined }) },
      sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
      sessionInput: input, summaryDraftSend: guarded, summaryList: async () => ({ items: [record] }),
      sessionAck: vi.fn(), sessionUnsubscribe: vi.fn(), sessionDetach: vi.fn(async () => ({ detached: true as const })),
    } as unknown as DaemonClient;
    const registry = new TerminalRegistry({ createTerminal: () => terminalLike(), createDom: () => document.createElement("div") });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<MobileTerminal client={client} hostName="host" title="sh" sessionId="session" writer registry={registry} onClose={() => undefined} />));
      await act(async () => {
        host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
      });
      expect(guarded).toHaveBeenCalledTimes(1);
      expect(guarded.mock.calls[0][0]).toMatchObject({ session_id: "session", epoch: "epoch", expected_output_seq: "0" });
      expect(new TextDecoder().decode(base64ToBytes(guarded.mock.calls[0][0].data_b64))).toBe("do something\r");
      expect(input).not.toHaveBeenCalled();
      if (message) {
        const alert = host.querySelector('[role="alert"]')!;
        expect(alert.textContent).toBe(t(message));
        for (const control of host.querySelectorAll('.mobile-input textarea, .mobile-input button[type="submit"]')) {
          expect(control.getAttribute("aria-describedby")!.split(" ")).toContain(alert.id);
        }
        expect(host.querySelector("textarea")?.value).toBe("do something");
      } else {
        expect(host.querySelector('[role="alert"]')).toBeNull();
        expect(useDraftStore.getState().drafts.session).toBeUndefined();
        // The AI text must not come back without its origin (that would send it unguarded).
        expect(host.querySelector("textarea")?.value).toBe("");
      }
    } finally {
      await act(async () => root.unmount());
      useDraftStore.setState({ drafts: {}, origins: {} });
      useSummaryStore.getState().reset();
      host.remove();
    }
  });

  it("blocks hidden terminal controls and lets the user correct the draft before sending", async () => {
    const input = vi.fn(async (params: InputParams) => ({ input_id: params.input_id, accepted_bytes: 1 }));
    const client = {
      events: { subscribe: () => ({ dispose: () => undefined }) },
      sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
      sessionInput: input, sessionAck: vi.fn(), sessionUnsubscribe: vi.fn(),
      sessionDetach: vi.fn(async () => ({ detached: true as const })),
    } as unknown as DaemonClient;
    const registry = new TerminalRegistry({ createTerminal: terminalLike, createDom: () => document.createElement("div") });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const submit = () => act(async () => {
      host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    const draft = "echo \x03한글\x1b[201~";
    useDraftStore.getState().set("local", "controls", draft);
    try {
      await act(async () => root.render(<MobileTerminal client={client} hostName="host" title="sh"
        sessionId="controls" writer registry={registry} onClose={() => undefined} />));
      await submit();
      expect(input).not.toHaveBeenCalled();
      const textarea = host.querySelector("textarea")!;
      expect(textarea.value).toBe(draft);
      const alert = host.querySelector('[role="alert"]')!;
      expect(alert.textContent).toBe(t("mobile.inputControlChars"));
      expect(textarea.getAttribute("aria-describedby")?.split(" ")).toContain(alert.id);
      act(() => useDraftStore.getState().set("local", "controls", "echo 한글"));
      await submit();
      expect(input).toHaveBeenCalledTimes(1);
      expect(new TextDecoder().decode(base64ToBytes(input.mock.calls[0][0].data_b64))).toBe("echo 한글\r");
      expect(host.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("fills the native input without sending until the person submits", async () => {
    const inputs: InputParams[] = [];
    const client = {
      events: { subscribe: () => ({ dispose: () => undefined }) },
      sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
      sessionInput: async (params: InputParams) => { inputs.push(params); return { input_id: params.input_id, accepted_bytes: 1 }; },
      sessionAck: vi.fn(), sessionUnsubscribe: vi.fn(),
      sessionDetach: vi.fn(async () => ({ detached: true as const })),
    } as unknown as DaemonClient;
    const registry = new TerminalRegistry({
      createTerminal: () => terminalLike(),
      createDom: () => document.createElement("div"),
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    useDraftStore.getState().set("local", "session", "echo 한글");
    await act(async () => {
      root.render(<MobileTerminal client={client} hostName="ec2" title="sh" sessionId="session" writer registry={registry} onClose={() => undefined} />);
      await Promise.resolve();
    });
    const textarea = host.querySelector("textarea")!;
    expect(textarea.value).toBe("echo 한글");
    const label = host.querySelector<HTMLLabelElement>(".mobile-input label")!;
    expect(label.htmlFor).toBe(textarea.id);
    expect(label.textContent).toBe(t("mobile.inputLabel"));
    const storage = host.querySelector('.mobile-input small[role="status"]')!;
    const send = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(textarea.getAttribute("aria-describedby")).toBe(storage.id);
    expect(send.getAttribute("aria-describedby")).toBe(storage.id);
    expect(inputs).toHaveLength(0);

    await act(async () => {
      host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    });
    expect(inputs).toHaveLength(1);
    expect(new TextDecoder().decode(base64ToBytes(inputs[0].data_b64))).toBe("echo 한글\r");
    expect(textarea.hasAttribute("aria-describedby")).toBe(false);
    expect(send.hasAttribute("aria-describedby")).toBe(false);
    await act(async () => root.unmount());
    host.remove();
  });

  it("returns from the background as a reader and blocks input owned elsewhere", async () => {
    let emit: ((event: DaemonEvent) => void) | undefined;
    const attach = vi.fn(async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24, owner_view_id: "another-view", owner_label: "laptop" }));
    const reconnect = vi.fn(async () => undefined);
    const input = vi.fn();
    const client = {
      events: { subscribe: (listener: (event: DaemonEvent) => void) => { emit = listener; return { dispose: () => undefined }; } },
      sessionAttach: attach, reconnectTransport: reconnect, sessionInput: input,
      sessionAck: vi.fn(), sessionUnsubscribe: vi.fn(),
      sessionDetach: vi.fn(async () => ({ detached: true as const })),
    } as unknown as DaemonClient;
    const registry = new TerminalRegistry({ createTerminal: () => terminalLike(), createDom: () => document.createElement("div") });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<MobileTerminal client={client} hostName="ec2" title="sh" sessionId="session" writer registry={registry} onClose={() => undefined} />);
      });
      await act(async () => emit?.({ kind: "session.owner_changed", payload: { session_id: "session", epoch: "new", owner_view_id: "another-view", new_owner_label: "laptop" } }));
      expect(host.querySelector<HTMLTextAreaElement>("textarea")?.disabled).toBe(true);
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
      });
      expect(reconnect).toHaveBeenCalledTimes(1);
      expect(attach).toHaveBeenLastCalledWith(expect.objectContaining({ access: "reader" }));
      expect(host.querySelector<HTMLTextAreaElement>("textarea")?.disabled).toBe(true);
      expect(input).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps unsent edits across terminal unmount and remount", async () => {
    useDraftStore.setState({ drafts: {} });
    const input = vi.fn();
    const client = {
      events: { subscribe: () => ({ dispose: () => undefined }) },
      sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
      sessionInput: input, sessionAck: vi.fn(), sessionUnsubscribe: vi.fn(),
      sessionDetach: vi.fn(async () => ({ detached: true as const })),
    } as unknown as DaemonClient;
    const registry = new TerminalRegistry({ createTerminal: () => terminalLike(), createDom: () => document.createElement("div") });
    const host = document.createElement("div");
    document.body.appendChild(host);
    let root = createRoot(host);
    const render = () => root.render(<MobileTerminal client={client} hostId="remote" hostName="ec2" title="sh" sessionId="session" writer registry={registry} onClose={() => undefined} />);
    try {
      await act(async () => render());
      const textarea = host.querySelector("textarea")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "unsent 한글");
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => root.unmount());
      root = createRoot(host);
      await act(async () => render());
      expect(host.querySelector("textarea")?.value).toBe("unsent 한글");
      expect(input).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      useDraftStore.setState({ drafts: {} });
      host.remove();
    }
  });
});
