import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { base64ToBytes } from "../daemon/base64";
import type { InputParams } from "../../generated/InputParams";
import { TerminalRegistry, type TerminalLike } from "../terminal/registry";
import { MobileTerminal } from "./MobileTerminal";

it("uses the current cursor mode when a mobile arrow is pressed", async () => {
  let applicationCursorKeysMode = false;
  const terminal: TerminalLike = {
    open: () => undefined, write: (_data, callback) => callback?.(), resize: () => undefined,
    dispose: () => undefined, onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false, getSelection: () => "", attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined, element: null,
    get modes() { return { applicationCursorKeysMode }; },
  };
  const inputs: string[] = [];
  const client = {
    events: { subscribe: () => ({ dispose: () => undefined }) },
    sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
    sessionInput: async (params: InputParams) => {
      inputs.push(new TextDecoder().decode(base64ToBytes(params.data_b64)));
      return { input_id: params.input_id, accepted_bytes: 3 };
    },
    sessionAck: vi.fn(), sessionUnsubscribe: vi.fn(), sessionDetach: vi.fn(async () => ({ detached: true })),
  } as unknown as DaemonClient;
  const registry = new TerminalRegistry({ createTerminal: () => terminal, createDom: () => document.createElement("div") });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<MobileTerminal client={client} hostName="host" title="sh" sessionId="session" writer registry={registry} onClose={() => undefined} />));
    const button = (label: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === label)!;
    const press = async (label: string) => {
      await act(async () => {
        button(label).click();
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      });
    };
    await press("↑");
    applicationCursorKeysMode = true;
    await press("↑");
    await press("Alt");
    await press("↑");
    expect(inputs).toEqual(["\x1b[A", "\x1bOA", "\x1b[1;3A"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
