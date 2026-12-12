import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { DaemonClient, DaemonEvent } from "../daemon/client";
import { TerminalRegistry, type TerminalLike } from "../terminal/registry";
import { MobileTerminal } from "./MobileTerminal";

vi.mock("./notifications", () => ({ showMobileForegroundNotification: vi.fn(async () => false) }));

it("disables auxiliary keys when the terminal exits", async () => {
  let emit!: (event: DaemonEvent) => void;
  const input = vi.fn();
  const terminal: TerminalLike = {
    open: () => undefined, write: (_data, callback) => callback?.(), resize: () => undefined,
    dispose: () => undefined, onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false, getSelection: () => "", attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined, element: null,
  };
  const client = {
    events: { subscribe: (listener: (event: DaemonEvent) => void) => { emit = listener; return { dispose: () => undefined }; } },
    sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
    sessionInput: input, sessionAck: vi.fn(), sessionUnsubscribe: vi.fn(), sessionDetach: vi.fn(async () => ({ detached: true })),
  } as unknown as DaemonClient;
  const registry = new TerminalRegistry({ createTerminal: () => terminal, createDom: () => document.createElement("div") });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<MobileTerminal client={client} hostName="host" title="sh" sessionId="session" writer registry={registry} onClose={() => undefined} />));
    const buttons = () => [...host.querySelectorAll<HTMLButtonElement>(".mobile-aux button")];
    expect(buttons()).toHaveLength(11);
    expect(buttons().every(button => !button.disabled)).toBe(true);
    await act(async () => emit({ kind: "session.exited", payload: {
      session_id: "session", exit_code: 0, descendants_remaining: false, reason: "process_exit",
    } }));
    expect(buttons().every(button => button.disabled)).toBe(true);
    await act(async () => buttons().forEach(button => button.click()));
    expect(input).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    registry.disposeAll();
    host.remove();
    vi.unstubAllGlobals();
  }
});
