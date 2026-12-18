import { expect, it } from "vitest";
import type { IpcAdapter } from "../bridge/ipc";
import { RealDaemonClient } from "../bridge/realClient";
import type { InputParams } from "../../generated/InputParams";
import { SessionPipeline } from "./pipeline";

it("restores bridge output and sends held typing once after replay on the new epoch", async () => {
  type Channel = { id: number; emit(message: unknown): void };
  const subscriptions: Channel[] = [];
  const inputs: InputParams[] = [];
  const held: boolean[] = [];
  let channelId = 0;
  let connection = 0;
  let output: Channel | undefined;
  function emit(channel: Channel, epoch: string, seq: number, text: string) {
    channel.emit({ event: "session.output", payload: {
      session_id: "s", epoch, seq: String(seq), kind: "output", data_b64: btoa(text), raw_len: text.length,
    } });
  }
  const ipc: IpcAdapter = {
    channel: emit => ({ id: ++channelId, emit }),
    async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
      if (command === "bridge_connect") return { connection_id: String(++connection) } as T;
      if (command === "bridge_disconnect") output = undefined;
      if (command === "bridge_subscribe_session") {
        output = args?.onOutput as Channel;
        subscriptions.push(output);
      }
      if (command !== "bridge_rpc") return null as T;
      if (args?.method === "session.attach") {
        if (!output) throw new Error("missing output subscription");
        if (subscriptions.length === 2) {
          throw { code: "DAEMON_UNAVAILABLE", message: "connection lost", retryable: true };
        }
        // The first replay record can arrive before the attach reply.
        if (connection === 2) emit(output, "e2", 1, "A");
        return { epoch: "e" + connection, replay_from_seq: "1", last_seq: connection === 1 ? "0" : "2",
          cols: 80, rows: 24 } as T;
      }
      if (args?.method === "session.input") {
        const params = args.params as InputParams;
        inputs.push(params);
        return { input_id: params.input_id, accepted_bytes: 1 } as T;
      }
      throw new Error("unexpected RPC " + args?.method);
    },
  };
  const client = new RealDaemonClient(ipc);
  let onData!: (data: string) => void;
  let onUserInput!: () => void;
  let screen = "";
  let delivered!: () => void;
  const delivery = new Promise<void>(resolve => { delivered = resolve; });
  const terminal = {
    _core: { coreService: {
      onUserInput(listener: () => void) { onUserInput = listener; return { dispose() {} }; },
    } },
    onData(listener: (data: string) => void) { onData = listener; return { dispose() {} }; },
    reset() { screen = ""; },
    resize() {},
    write(bytes: Uint8Array, done?: () => void) { screen += new TextDecoder().decode(bytes); done?.(); },
  };
  const pipeline = new SessionPipeline({
    client, sessionId: "s", viewId: "v", terminal,
  }, { onInputDelivered: delivered, onInputHeld: value => held.push(value) });
  const events = client.events.subscribe(event => {
    if (event.kind === "session.output") pipeline.handleOutput(event.payload);
  });
  try {
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("live");
    pipeline.holdInputUntilAttach();
    onUserInput();
    onData("x");
    await pipeline.attach(true);
    expect(connection).toBe(2);
    expect(subscriptions).toHaveLength(3);
    emit(subscriptions[0], "e1", 2, "old");
    expect(pipeline.currentMode).toBe("replay");
    expect(held).toEqual([true]);
    expect(inputs).toEqual([]);
    emit(subscriptions[2], "e2", 2, "B");
    await delivery;
    expect(held).toEqual([true, false]);
    expect(pipeline.currentMode).toBe("live");
    emit(subscriptions[2], "e2", 3, "C");
    expect(screen).toBe("ABC");
    expect(inputs).toEqual([expect.objectContaining({ session_id: "s", epoch: "e2", data_b64: btoa("x") })]);
  } finally {
    events.dispose();
    pipeline.dispose();
    client.dispose();
  }
});
