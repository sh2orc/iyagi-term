import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { MobileTerminal } from "./MobileTerminal";
import { TerminalRegistry, type TerminalLike } from "../terminal/registry";
import type { DaemonClient } from "../daemon/client";
import type { InputParams } from "../../generated/InputParams";
import { base64ToBytes } from "../daemon/base64";

function terminalLike(): TerminalLike {
  return {
    open: () => undefined, write: (_data, callback) => callback?.(), resize: () => undefined,
    reset: () => undefined, dispose: () => undefined, onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false, getSelection: () => "", attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined, element: null,
  };
}

describe("MobileTerminal draft", () => {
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
    await act(async () => {
      root.render(<MobileTerminal client={client} hostName="ec2" title="sh" sessionId="session" writer initialDraft="echo 한글" registry={registry} onClose={() => undefined} />);
      await Promise.resolve();
    });
    const textarea = host.querySelector("textarea")!;
    expect(textarea.value).toBe("echo 한글");
    expect(inputs).toHaveLength(0);

    await act(async () => {
      host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    });
    expect(inputs).toHaveLength(1);
    expect(new TextDecoder().decode(base64ToBytes(inputs[0].data_b64))).toBe("echo 한글\r");
    await act(async () => root.unmount());
    host.remove();
  });
});
