/**
 * RealDaemonClient unit tests against a fake IpcAdapter harness: scripted
 * hello/connect, RPC mapping with out-of-order resolutions, error mapping,
 * the single DAEMON_UNAVAILABLE retry, per-session output channels, and the
 * isTauri fallback. No Tauri runtime is involved.
 */

import { describe, expect, it, vi } from "vitest";
import type { AutomationSpec } from "../../generated/AutomationSpec";
import type { Policy } from "../../generated/Policy";
import type { CliCandidate } from "./systemProbe";
import { mockSystemProbe, tauriSystemProbe } from "./systemProbe";
import { isTauri } from "./ipc";
import type { IpcAdapter } from "./ipc";
import { createDaemonClient, RealDaemonClient } from "./realClient";
import { HostClientManager } from "./hostClients";
import { MockDaemonClient } from "../daemon/mockClient";
import { RpcClientError } from "../daemon/client";
import { hostErrorText } from "../hosts/hostErrors";
import { t } from "../../i18n";
import { GraphCollector } from "../monitor/graphRing";
import { SessionPipeline } from "../terminal/pipeline";
import type { LaunchRequest } from "../../generated/LaunchRequest";

/** Fake channel: records the sink so tests can push messages into it. */
interface FakeChannel {
  __fakeChannel: true;
  id: number;
  onmessage: (message: unknown) => void;
}

class FakeIpc implements IpcAdapter {
  readonly calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  readonly channels: FakeChannel[] = [];
  private readonly handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();

  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    this.calls.push({ command, args });
    const handler = this.handlers.get(command);
    if (!handler) return Promise.reject(new Error(`no handler for ${command}`));
    return handler(args ?? {}) as Promise<T>;
  }

  channel<T>(onMessage: (message: T) => void): unknown {
    const channel: FakeChannel = {
      __fakeChannel: true,
      id: this.channels.length + 1,
      onmessage: (message) => onMessage(message as T),
    };
    this.channels.push(channel);
    return channel;
  }

  handle(command: string, handler: (args: Record<string, unknown>) => Promise<unknown>): void {
    this.handlers.set(command, handler);
  }

  commandNames(): string[] {
    return this.calls.map((call) => call.command);
  }

  /** Deliver a message to the nth created channel (0 = events). */
  emit(index: number, message: unknown): void {
    this.channels[index].onmessage(message);
  }

  bridgeRpcArgs(): Array<{ id: string; method: string; params: unknown }> {
    return this.calls
      .filter((call) => call.command === "bridge_rpc")
      .map((call) => call.args as { id: string; method: string; params: unknown });
  }
}

function helloResult() {
  return {
    daemon_id: "d-1",
    protocol: 1,
    connection_id: "00000000-0000-4000-8000-000000000001",
    data_token: "secret-data-token",
    capabilities: { platform: "test" },
  };
}

/** Standard lifecycle handlers; tests override bridge_rpc as needed. */
function stubLifecycle(ipc: FakeIpc): void {
  ipc.handle("bridge_connect", async () => helloResult());
  ipc.handle("bridge_open_data", async () => null);
  ipc.handle("bridge_disconnect", async () => null);
  ipc.handle("bridge_subscribe_events", async () => null);
  ipc.handle("bridge_subscribe_session", async () => null);
  ipc.handle("bridge_unsubscribe_session", async () => null);
  ipc.handle("bridge_ack", async () => null);
  ipc.handle("bridge_connection_status", async () => ({
    control_alive: true,
    data_alive: true,
  }));
}

/** The connected daemon predates this app build (what the restart strip offers to fix). */
function stubOutdated(ipc: FakeIpc): void {
  ipc.handle("bridge_connection_status", async () => ({
    control_alive: true,
    data_alive: true,
    daemon_outdated: true,
  }));
}

async function flush(times = 8): Promise<void> {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}

describe("RealDaemonClient lifecycle", () => {
  it("cancels the dispatched summary RPC by request id", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const client = new RealDaemonClient(ipc);
    let finish!: () => void;
    ipc.handle("bridge_rpc", async ({ method }) => {
      if (method === "summary.run_now") await new Promise<void>(resolve => { finish = resolve; });
      return {};
    });
    try {
      const controller = new AbortController();
      const pending = client.summaryRunNow("shell", controller.signal);
      await flush();
      const [run] = ipc.bridgeRpcArgs();
      expect(run.params).toEqual({ session_id: "shell" });
      controller.abort();
      expect(ipc.bridgeRpcArgs()[1]).toEqual({
        id: expect.any(String), method: "summary.cancel", params: { request_id: run.id },
      });
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      finish?.();
      client.dispose();
    }
  });

  it.each([
    { code: "INVALID_ARGUMENT", message: 'unknown method "automation.ai.outline"' },
    { code: "METHOD_NOT_FOUND", message: "automation.ai.outline" },
  ])("remembers unsupported outline only for the same daemon ($code)", async error => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    stubOutdated(ipc);
    let daemon = "old";
    ipc.handle("bridge_connect", async () => ({ ...helloResult(), daemon_id: daemon, connection_id: crypto.randomUUID() }));
    const params = {
      current: { goal: "draft", steps: [], requirements: [] },
      language: "en", model: "fixture", base_url: "http://localhost/v1", instruction: "", repository: null,
    };
    const client = new RealDaemonClient(ipc);
    ipc.handle("bridge_rpc", async ({ method, params: input }) => {
      if (method === "automation.ai.get") return {};
      if (daemon === "old") throw { ...error, retryable: false };
      if (!(input as typeof params).current.goal) throw { code: "INVALID_ARGUMENT", message: "outline_input", retryable: false };
      return params.current;
    });
    try {
      await client.automationAiGet();
      expect((await client.transportStatus()).daemonOutdated).toBe(true);
      await expect(client.missionOutline(params)).rejects.toThrow(/unknown method/);
      await expect(client.missionOutline(params)).rejects.toThrow(/unknown method/);
      await client.reconnectTransport();
      await client.automationAiGet();
      await expect(client.missionOutline(params)).rejects.toThrow(/unknown method/);
      expect(ipc.bridgeRpcArgs().map(call => call.method)).toEqual([
        "automation.ai.get", "automation.ai.outline", "automation.ai.get",
      ]);
      daemon = "new";
      await client.reconnectTransport();
      const invalid = { ...params, current: { ...params.current, goal: "" } };
      await expect(client.missionOutline(invalid)).rejects.toThrow("outline_input");
      await expect(client.missionOutline(params)).resolves.toEqual(params.current);
    } finally {
      client.dispose();
    }
  });

  it("keeps the legacy outline payload when a previous daemon's capability arrives late", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const client = new RealDaemonClient(ipc);
    let finish!: () => void;
    ipc.handle("bridge_rpc", () => new Promise(resolve => {
      finish = () => resolve({ supports_outline_generation: true });
    }));
    const params = {
      current: { goal: "draft", steps: [], requirements: [] },
      language: "en", model: "fixture", base_url: "http://localhost/v1", instruction: "", repository: null,
    };
    try {
      const previous = client.automationAiGet();
      await flush();
      await client.reconnectTransport();
      ipc.handle("bridge_rpc", async ({ method, params: input }) => {
        if (method === "automation.ai.get") return {};
        if ("generation" in (input as object)) {
          throw { code: "INVALID_ARGUMENT", message: "outline_input", retryable: false };
        }
        return params.current;
      });
      await client.automationAiGet();
      finish();
      await previous;
      await expect(client.missionOutline(params)).resolves.toEqual(params.current);
      expect(ipc.bridgeRpcArgs().at(-1)?.params).toEqual(params);
    } finally {
      client.dispose();
    }
  });

  it.each([true, false])("cancels only the dispatched outline RPC and keeps AbortSignal out of IPC (generation %s)", async supported => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const ids = ["config", "draft", "cancel", "draft"];
    const client = new RealDaemonClient(ipc, () => ids.shift()!);
    const params = {
      current: { goal: "draft", steps: [], requirements: [] },
      language: "en", model: "fixture", base_url: "http://localhost/v1", instruction: "", repository: null,
    };
    let finish!: () => void;
    ipc.handle("bridge_rpc", async ({ method }) => {
      if (method === "automation.ai.get") return supported ? { supports_outline_generation: true } : {};
      if (method === "automation.ai.outline") await new Promise<void>(resolve => { finish = resolve; });
      return {};
    });
    try {
      const skipped = new AbortController();
      const queued = client.missionOutline(params, skipped.signal);
      skipped.abort();
      await expect(queued).rejects.toMatchObject({ name: "AbortError" });
      expect(ipc.bridgeRpcArgs()).toHaveLength(0);
      await client.automationAiGet();
      const controller = new AbortController();
      const pending = client.missionOutline(params, controller.signal);
      await flush();
      const [, draft] = ipc.bridgeRpcArgs();
      const token = supported ? { generation: (draft.params as { generation: string }).generation } : {};
      if (supported) expect(token.generation).toEqual(expect.stringMatching(/.+/));
      expect(draft.params).toEqual({ ...params, ...token });
      controller.abort();
      expect(ipc.bridgeRpcArgs().slice(1)).toEqual([
        draft,
        { id: expect.any(String), method: "automation.ai.outline_cancel", params: { request_id: draft.id, ...token } },
      ]);
      expect(ipc.bridgeRpcArgs()[2].id).not.toBe(draft.id);
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      finish();
      if (supported) {
        const next = client.missionOutline(params, new AbortController().signal);
        await flush();
        const repeated = ipc.bridgeRpcArgs()[3];
        expect(repeated.id).toBe(draft.id);
        expect(repeated.params).toMatchObject({ generation: expect.stringMatching(/.+/) });
        expect(repeated.params).not.toMatchObject(token);
        finish();
        await next;
      }
    } finally {
      client.dispose();
    }
  });

  it("does not send a queued detach after the client is disposed and replaced", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => ({ epoch: "new-epoch" }));
    const oldClient = new RealDaemonClient(ipc);
    await oldClient.systemSnapshot();

    const detach = oldClient.sessionDetach({ session_id: "s1", view_id: "v1" })
      .catch((error: unknown) => error);
    oldClient.dispose();
    const replacement = new RealDaemonClient(ipc);
    try {
      await expect(replacement.sessionAttach({ session_id: "s1", view_id: "v1", access: "writer" }))
        .resolves.toMatchObject({ epoch: "new-epoch" });
      await expect(detach).resolves.toMatchObject({ message: "daemon client disposed" });
      expect(ipc.bridgeRpcArgs().filter((call) => call.method === "session.detach")).toHaveLength(0);
      expect(ipc.bridgeRpcArgs().filter((call) => call.method === "session.attach")).toHaveLength(1);
    } finally {
      replacement.dispose();
    }
  });

  it("does not subscribe a session when disposed after an already-connected attach starts", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => ({}));
    const client = new RealDaemonClient(ipc);
    await client.systemSnapshot();

    const attach = client.sessionAttach({ session_id: "s1", view_id: "v1", access: "writer" });
    client.dispose();

    await expect(attach).rejects.toThrow("daemon client disposed");
    expect(ipc.commandNames()).not.toContain("bridge_subscribe_session");
    expect(ipc.bridgeRpcArgs().filter((call) => call.method === "session.attach")).toHaveLength(0);
  });

  it.each(["bridge_open_data", "bridge_subscribe_events"])(
    "does not attach a disposed client after a pending %s completes",
    async (delayedCommand) => {
      const ipc = new FakeIpc();
      stubLifecycle(ipc);
      ipc.handle("bridge_rpc", async () => ({ epoch: "new-epoch" }));
      let resume!: () => void;
      let started!: () => void;
      const blocked = new Promise<void>((resolve) => { resume = resolve; });
      const reached = new Promise<void>((resolve) => { started = resolve; });
      let first = true;
      ipc.handle(delayedCommand, async () => {
        if (first) {
          first = false;
          started();
          await blocked;
        }
        return null;
      });

      const oldClient = new RealDaemonClient(ipc);
      const params = { session_id: "s1", view_id: "v1", access: "writer" as const };
      const oldAttach = oldClient.sessionAttach(params).catch((error: unknown) => error);
      await reached;
      oldClient.dispose();

      const replacement = new RealDaemonClient(ipc);
      await expect(replacement.sessionAttach(params)).resolves.toMatchObject({ epoch: "new-epoch" });
      resume();
      await expect(oldAttach).resolves.toMatchObject({ message: "daemon client disposed" });

      expect(ipc.commandNames().filter((name) => name === "bridge_subscribe_session")).toHaveLength(1);
      expect(ipc.bridgeRpcArgs().filter((call) => call.method === "session.attach")).toHaveLength(1);
      expect(ipc.commandNames()).not.toContain("bridge_disconnect");
      replacement.dispose();
    },
  );

  it("preserves audit versions and never replays a confirmed clear on a retryable error", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const client = new RealDaemonClient(ipc);
    try {
      ipc.handle("bridge_rpc", async () => ({ rules: [], history: [], history_revision: "rev", history_total: 125 }));
      expect(await client.automationList()).toMatchObject({ history_revision: "rev", history_total: 125 });
      const query = { search: "build", before: "older", status: "failed", oldest_first: true };
      await client.automationHistoryQuery(query);
      const clear = { action: "clear", days: null, revision: "rev", confirm: true };
      ipc.handle("bridge_rpc", async () => { throw { code: "BUSY", message: "retry", retryable: true }; });
      await expect(client.automationHistoryManage(clear)).rejects.toBeInstanceOf(RpcClientError);
      expect(ipc.bridgeRpcArgs()).toMatchObject([
        { method: "automation.list" },
        { method: "automation.history_query", params: query },
        { method: "automation.history_manage", params: clear },
      ]);
    } finally { client.dispose(); }
  });

  it("reads automation history through a read-only cursor without sending review credentials", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const page = { history: [], pending_save: false };
    ipc.handle("bridge_rpc", async () => page);
    const client = new RealDaemonClient(ipc);
    try {
      await expect(client.automationHistoryPage()).resolves.toEqual(page);
      await client.automationHistoryPage("older");
      expect(ipc.bridgeRpcArgs()).toMatchObject([
        { method: "automation.history", params: {} },
        { method: "automation.history", params: { before: "older" } },
      ]);
    } finally { client.dispose(); }
  });

  it("sends journal disk requirements through the versioned resources RPC without fallback", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => { throw { code: "INVALID_ARGUMENT", message: "unknown resources method", retryable: false }; });
    const client = new RealDaemonClient(ipc);
    const request = { request_id: "one" } as unknown as LaunchRequest;
    try {
      await expect(client.workloadLaunchReservedShellResources(request, 1024 ** 3, true, "aarch64")).rejects.toBeInstanceOf(RpcClientError);
      expect(ipc.bridgeRpcArgs()).toEqual([expect.objectContaining({ method: "workload.launch_reserved_shell_resources_v1", params: { ...request, required_disk_bytes: String(1024 ** 3), require_gpu: true, required_architecture: "aarch64" } })]);
    } finally { client.dispose(); }
  });
  it("sends a GPU requirement through the versioned RPC without fallback", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => { throw { code: "INVALID_ARGUMENT", message: "unknown GPU method", retryable: false }; });
    const client = new RealDaemonClient(ipc);
    const request = { request_id: "one" } as unknown as LaunchRequest;
    try {
      await expect(client.workloadLaunchReservedShellGpu(request, "aarch64")).rejects.toBeInstanceOf(RpcClientError);
      expect(ipc.bridgeRpcArgs()).toEqual([expect.objectContaining({ method: "workload.launch_reserved_shell_gpu_v1", params: { ...request, required_architecture: "aarch64" } })]);
    } finally { client.dispose(); }
  });
  it("sends architecture through the guarded method and never falls back", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => { throw { code: "INVALID_ARGUMENT", message: "unknown method workload.launch_reserved_shell_arch", retryable: false }; });
    const client = new RealDaemonClient(ipc);
    const request = { request_id: "one" } as unknown as LaunchRequest;
    try {
      await expect(client.workloadLaunchReservedShellArch(request, "aarch64")).rejects.toBeInstanceOf(RpcClientError);
      expect(ipc.bridgeRpcArgs()).toEqual([expect.objectContaining({ method: "workload.launch_reserved_shell_arch", params: { ...request, required_architecture: "aarch64" } })]);
    } finally {
      client.dispose();
    }
  });
  it.each([
    { code: "INVALID_ARGUMENT", message: "unknown method workload.launch_reserved_shell", retryable: false },
    { code: "DAEMON_UNAVAILABLE", message: "reply lost", retryable: true },
  ])("does not fall back or retry reserved shell launch on $code", async (failure) => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => { throw failure; });
    const client = new RealDaemonClient(ipc);
    const request = { request_id: "one", policy: { reservation_bytes: "2147483648", cpu_slots: 1 } } as unknown as LaunchRequest;
    try {
      await expect(client.workloadLaunchReservedShell(request)).rejects.toBeInstanceOf(RpcClientError);
      expect(ipc.bridgeRpcArgs()).toEqual([expect.objectContaining({
        method: "workload.launch_reserved_shell", params: request,
      })]);
    } finally {
      client.dispose();
    }
  });
  it("binds an automatic placement to the daemon connection it was decided on", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let connectionId = helloResult().connection_id;
    ipc.handle("bridge_connection_status", async () => ({ control_alive: true, data_alive: true, connection_id: connectionId }));
    ipc.handle("bridge_rpc", async () => ({ workload_id: "w", session_id: "s", state: "RUNNING" }));
    const client = new RealDaemonClient(ipc);
    const request = { request_id: "one" } as unknown as LaunchRequest;
    try {
      const placed = await client.transportStatus();
      await client.workloadLaunchReservedShellResources(request, 1024 ** 3, false, undefined, placed.generation);
      expect(ipc.bridgeRpcArgs().at(-1)).toMatchObject({ params: { ...request, expected_connection_id: connectionId } });
      // Another client of the shared host bridge reconnected it.
      connectionId = "00000000-0000-4000-8000-000000000002";
      expect((await client.transportStatus()).generation).toBe(placed.generation + 1);
      const sent = ipc.bridgeRpcArgs().length;
      await expect(client.workloadLaunchReservedShell(request, placed.generation))
        .rejects.toMatchObject({ code: "INVALID_STATE", details: { reason_code: "connection_changed" } });
      expect(ipc.bridgeRpcArgs()).toHaveLength(sent);
    } finally { client.dispose(); }
  });
  it.each(["success", "failure"])("ignores a late connection %s after reconnecting the same remote host", async outcome => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    ipc.handle("bridge_connect", async () => {
      await pending;
      if (outcome === "failure") throw { code: "PROTOCOL_MISMATCH", message: "old host", retryable: false };
      return helloResult();
    });
    ipc.handle("bridge_rpc", async () => ({}));
    const client = new RealDaemonClient(ipc, () => "id", "remote");
    try {
      const old = client.systemSnapshot().catch((error: unknown) => error);
      await flush();
      ipc.handle("bridge_connect", async () => ({ ...helloResult(), connection_id: "new" }));
      await client.reconnectTransport();
      const connected = await client.transportStatus();
      release();
      const result = await old;
      expect(await client.transportStatus()).toEqual(connected);
      expect(result).toBeInstanceOf(Error);
      expect(ipc.bridgeRpcArgs()).toHaveLength(0);
      await client.systemSnapshot();
      expect(ipc.commandNames().filter(name => name === "bridge_disconnect")).toHaveLength(1);
      expect(ipc.commandNames().filter(name => name === "bridge_open_data")).toHaveLength(1);
      expect(ipc.commandNames().filter(name => name === "bridge_connect")).toHaveLength(2);
    } finally { release(); client.dispose(); }
  });

  it.each(["bridge_open_data", "bridge_subscribe_events"])("retires a pending %s and its event channel on reconnect", async command => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let release!: () => void;
    ipc.handle(command, () => new Promise<void>(resolve => { release = resolve; }));
    const client = new RealDaemonClient(ipc, () => "id", "remote");
    const seen = vi.fn();
    try {
      client.events.subscribe(seen);
      await flush();
      expect(ipc.commandNames().at(-1)).toBe(command);
      ipc.handle(command, async () => null);
      await client.reconnectTransport();
      release();
      await flush();
      for (const channel of ipc.channels) {
        channel.onmessage({ host_id: "remote", event: "queue.changed", payload: { queue: [], revision: channel.id } });
      }
      expect(seen).toHaveBeenCalledTimes(1);
      expect(seen).toHaveBeenCalledWith(expect.objectContaining({ payload: { queue: [], revision: ipc.channels.at(-1)!.id } }));
    } finally { client.dispose(); }
  });

  it("holds new calls until the pending disconnect finishes", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let release!: () => void;
    ipc.handle("bridge_disconnect", () => new Promise<void>(resolve => { release = resolve; }));
    ipc.handle("bridge_rpc", async () => ({}));
    const client = new RealDaemonClient(ipc, () => "id", "remote");
    try {
      const reconnect = client.reconnectTransport();
      const snapshot = client.systemSnapshot();
      await flush();
      const beforeRelease = ipc.commandNames();
      release();
      await Promise.all([reconnect, snapshot]);
      expect(beforeRelease).toEqual(["bridge_disconnect"]);
      expect(ipc.commandNames()).toEqual(["bridge_disconnect", "bridge_connect", "bridge_open_data", "bridge_subscribe_events", "bridge_rpc"]);
    } finally { client.dispose(); }
  });

  it("does not revert the transport identity when an old status arrives after reconnect", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => ({}));
    const client = new RealDaemonClient(ipc, () => "id", "remote");
    try {
      await client.systemSnapshot();
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      ipc.handle("bridge_connection_status", async () => {
        await pending;
        return { control_alive: true, data_alive: false, connection_id: helloResult().connection_id };
      });
      const old = client.transportStatus();
      ipc.handle("bridge_connect", async () => ({ ...helloResult(), connection_id: "new" }));
      await client.reconnectTransport();
      ipc.handle("bridge_connection_status", async () => ({ control_alive: true, data_alive: true, connection_id: "new" }));
      const current = await client.transportStatus();
      release();
      expect(await old).toEqual(current);
      expect(await client.transportStatus()).toEqual(current);
    } finally { client.dispose(); }
  });

  it("counts its own reconnect once even though the new hello names a new connection", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let hello = helloResult();
    ipc.handle("bridge_connect", async () => hello);
    ipc.handle("bridge_rpc", async () => ({}));
    const client = new RealDaemonClient(ipc);
    try {
      await client.systemSnapshot();
      const before = (await client.transportStatus()).generation;
      hello = { ...hello, connection_id: "00000000-0000-4000-8000-000000000002" };
      await client.reconnectTransport();
      expect((await client.transportStatus()).generation).toBe(before + 1);
    } finally { client.dispose(); }
  });
  it("shows the device cooldown when a remote reconnect is blocked before pairing", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_connect", async () => {
      throw {
        code: "INVALID_ARGUMENT", message: "pairing failed", retryable: false,
        details: { temporarily_blocked: true },
      };
    });
    const client = new RealDaemonClient(ipc, () => "id", "host-a");
    try {
      const error = await client.reconnectTransport().catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(RpcClientError);
      expect(hostErrorText(error)).toBe(t("hosts.pairingBlocked"));
      expect(ipc.commandNames()).not.toContain("bridge_open_data");
    } finally {
      client.dispose();
    }
  });

  it("marks only the affected remote host as needing an update after protocol mismatch", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_connect", async (args) => {
      if (args.hostId === "host-a") throw { code: "PROTOCOL_MISMATCH", message: "version", retryable: false };
      return helloResult();
    });
    const incompatible = new RealDaemonClient(ipc, () => "id", "host-a");
    const compatible = new RealDaemonClient(ipc, () => "id", "host-b");
    await incompatible.systemSnapshot().catch(() => undefined);
    compatible.events.subscribe(() => undefined);
    await flush();
    expect((await incompatible.transportStatus()).daemonOutdated).toBe(true);
    expect((await compatible.transportStatus()).daemonOutdated).toBe(false);
    incompatible.dispose();
    compatible.dispose();
  });

  it("requests a mission queue position only for the selected mission and task", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const rank = { position: 2, total: 3 };
    ipc.handle("bridge_rpc", async () => ({ mission_queue_v1: rank }));
    const client = new RealDaemonClient(ipc);
    const target = { mission_id: "m-1", task_id: "t-2" };
    await client.hostInfo();
    expect((await client.hostInfo(target)).mission_queue_v1).toEqual(rank);
    expect(ipc.bridgeRpcArgs()).toEqual([
      { id: expect.any(String), method: "host.info", params: {} },
      { id: expect.any(String), method: "host.info", params: { mission_queue_v1: target } },
    ]);
    client.dispose();
  });

  it("marks a remote host for update when its daemon does not know a method", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => { throw { code: "INVALID_ARGUMENT", message: 'unknown method "host.info"', retryable: false }; });
    const client = new RealDaemonClient(ipc, () => "id", "host-a");
    await client.hostInfo().catch(() => undefined);
    expect((await client.transportStatus()).daemonOutdated).toBe(true);
    client.dispose();
  });

  it("maps daemon ownership events and take-control replies to the client contract", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => ({ epoch: "next", owner: "view-2" }));
    const client = new RealDaemonClient(ipc);
    const changes: unknown[] = [];
    client.events.subscribe((event) => {
      if (event.kind === "session.owner_changed") changes.push(event.payload);
    });
    await flush();
    ipc.emit(0, {
      event: "session.owner_changed",
      payload: { session_id: "session-1", epoch: "next", old_owner: "view-1", new_owner: "view-2", new_owner_label: "phone" },
    });
    expect(changes).toMatchObject([{ owner_view_id: "view-2", new_owner_label: "phone" }]);
    await expect(client.sessionTakeControl({ session_id: "session-1", view_id: "view-2", expected_owner: "view-1" }))
      .resolves.toMatchObject({ epoch: "next", owner_view_id: "view-2" });
    client.dispose();
  });

  it.each(["bridge_connect", "bridge_open_data", "bridge_subscribe_events"])(
    "preserves typed errors from %s so launch failures show their cause",
    async (command) => {
      const ipc = new FakeIpc();
      stubLifecycle(ipc);
      ipc.handle(command, async () => {
        throw { code: "PROTOCOL_MISMATCH", message: "hello result malformed", retryable: false };
      });
      const client = new RealDaemonClient(ipc);
      const error = await client.systemSnapshot().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(RpcClientError);
      expect(error).toMatchObject({ code: "PROTOCOL_MISMATCH", message: "hello result malformed" });
      expect(ipc.bridgeRpcArgs()).toHaveLength(0);
    },
  );

  it("connects, opens data, then subscribes events on first subscribe", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const client = new RealDaemonClient(ipc);

    const seen: string[] = [];
    client.events.subscribe((event) => seen.push(event.kind));
    await flush();

    expect(ipc.commandNames().slice(0, 3)).toEqual([
      "bridge_connect",
      "bridge_open_data",
      "bridge_subscribe_events",
    ]);
    expect(ipc.channels.length).toBe(1);
    expect(seen).toEqual([]);
  });

  it("connect is single-flight across concurrent calls", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const client = new RealDaemonClient(ipc);
    const sub1 = client.events.subscribe(() => undefined);
    void client.systemSnapshot().catch(() => undefined);
    await flush();
    const connects = ipc.calls.filter((call) => call.command === "bridge_connect").length;
    expect(connects).toBe(1);
    sub1.dispose();
  });

  it("reports split-transport health and advances generation after reconnect", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_connection_status", async () => ({
      control_alive: true,
      data_alive: false,
    }));
    const client = new RealDaemonClient(ipc);

    expect(await client.transportStatus()).toEqual({
      controlAlive: true,
      dataAlive: false,
      generation: 0,
      daemonOutdated: false,
    });
    await client.reconnectTransport();
    expect((await client.transportStatus()).generation).toBe(1);
    expect(ipc.commandNames()).toContain("bridge_disconnect");
  });

  it("maps the daemon-outdated flag from bridge_connection_status", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_connection_status", async () => ({
      control_alive: true,
      data_alive: true,
      daemon_outdated: true,
    }));
    const client = new RealDaemonClient(ipc);
    expect((await client.transportStatus()).daemonOutdated).toBe(true);
  });

  it("manages the macOS login item even while the daemon is offline", async () => {
    const ipc = new FakeIpc();
    ipc.handle("macos_login_agent", async ({ enabled }) => enabled ? "registered" : "disabled");
    const client = new RealDaemonClient(ipc);
    expect(await client.loginAgent()).toBe("disabled");
    expect(await client.loginAgent(true)).toBe("registered");
    expect(await client.loginAgent(false)).toBe("disabled");
    expect(ipc.calls).toEqual([null, true, false].map(enabled => ({
      command: "macos_login_agent", args: { enabled },
    })));
  });

  it("restartDaemon retires the daemon without killing workloads, then reconnects", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    stubOutdated(ipc);
    ipc.handle("bridge_rpc", async () => ({ shutting_down: true }));
    const client = new RealDaemonClient(ipc);
    // Establish the control connection first (restartDaemon ensures it).
    client.events.subscribe(() => undefined);
    await flush();

    await client.restartDaemon();

    const shutdown = ipc
      .bridgeRpcArgs()
      .find((call) => call.method === "daemon.shutdown");
    expect(shutdown?.params).toEqual({ stop_workloads: false });
    // Reconnect path: disconnect then a fresh connect spawns a new daemon.
    const names = ipc.commandNames();
    expect(names).toContain("bridge_disconnect");
    expect(names.indexOf("bridge_connect")).toBeGreaterThanOrEqual(0);
  });

  it("restartDaemon reconnects even when the shutdown request is dropped", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    stubOutdated(ipc);
    // The daemon drops the control connection as it retires — the request
    // rejects, but the reconnect must still bring a fresh daemon up.
    ipc.handle("bridge_rpc", async () => {
      throw { code: "DAEMON_UNAVAILABLE", message: "daemon connection closed", retryable: true };
    });
    const client = new RealDaemonClient(ipc);
    client.events.subscribe(() => undefined);
    await flush();

    await expect(client.restartDaemon()).resolves.toBeUndefined();
    expect(ipc.commandNames()).toContain("bridge_disconnect");
  });

  it("restartDaemon leaves a daemon that is already current running", async () => {
    // An earlier restart timed out but the fresh daemon came up meanwhile: a
    // second click must not retire it (and every terminal with it).
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => ({ shutting_down: true }));
    const client = new RealDaemonClient(ipc);
    client.events.subscribe(() => undefined);
    await flush();
    const before = ipc.commandNames().length;

    await client.restartDaemon();

    expect(ipc.bridgeRpcArgs().some((call) => call.method === "daemon.shutdown")).toBe(false);
    expect(ipc.commandNames().slice(before)).not.toContain("bridge_disconnect");
  });

  it("restartDaemon with force retires even a current daemon", async () => {
    // Settings → General: the user confirmed the restart, so a current (but
    // perhaps stuck) daemon is retired too.
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => ({ shutting_down: true }));
    const client = new RealDaemonClient(ipc);
    client.events.subscribe(() => undefined);
    await flush();

    await client.restartDaemon({ force: true });

    const shutdown = ipc.bridgeRpcArgs().find((call) => call.method === "daemon.shutdown");
    expect(shutdown?.params).toEqual({ stop_workloads: false });
    expect(ipc.commandNames()).toContain("bridge_disconnect");
  });

  it("a throwing listener does not starve the others or later events", async () => {
    // Tauri's Channel only advances its message index after onmessage
    // returns: an exception escaping dispatch froze every later event.
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const client = new RealDaemonClient(ipc);
    const seen: string[] = [];
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    client.events.subscribe(() => {
      throw new Error("listener bug");
    });
    client.events.subscribe((event) => seen.push(event.kind));
    await flush();

    expect(() => ipc.emit(0, { event: "queue.changed", payload: { queue: [], revision: 1 } })).not.toThrow();
    ipc.emit(0, { event: "queue.changed", payload: { queue: [], revision: 2 } });
    expect(seen).toEqual(["queue.changed", "queue.changed"]);
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });

  it("drops listeners when an HMR-owned client is disposed", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const client = new RealDaemonClient(ipc);
    const seen: string[] = [];
    client.events.subscribe((event) => seen.push(event.kind));
    await flush();
    client.dispose();

    ipc.emit(0, { event: "queue.changed", payload: { queue: [], revision: 1 } });
    expect(seen).toEqual([]);
  });
});

describe("RealDaemonClient rpc mapping", () => {
  it("uses only the versioned queued cancellation method when the daemon rejects it", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => { throw new Error("unknown method"); });
    const client = new RealDaemonClient(ipc);
    await expect(client.workloadCancelQueued({ request_id: "request", workload_id: "workload" })).rejects.toThrow();
    expect(ipc.bridgeRpcArgs().map((call) => call.method)).toEqual(["workload.cancel_queued_v1"]);
  });

  it("maps methods to bridge_rpc with fresh printable ids", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async (args) => {
      const { method } = args as { method: string };
      return { method };
    });
    const client = new RealDaemonClient(ipc);

    const snapshot = await client.systemSnapshot();
    expect((snapshot as unknown as { method: string }).method).toBe("system.snapshot");

    await client.workloadCancel({
      request_id: "00000000-0000-4000-8000-0000000000aa",
      workload_id: "00000000-0000-4000-8000-0000000000bb",
    });
    const rpcArgs = ipc.bridgeRpcArgs();
    expect(rpcArgs.map((call) => call.method)).toEqual(["system.snapshot", "workload.cancel"]);
    for (const call of rpcArgs) {
      expect(call.id).toMatch(/^[0-9a-f-]{36}$/);
    }
    expect(rpcArgs[1].params).toEqual({
      request_id: "00000000-0000-4000-8000-0000000000aa",
      workload_id: "00000000-0000-4000-8000-0000000000bb",
    });
  });

  it("matches responses to callers even when resolutions are out of order", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async (args) => {
      const { method } = args as { method: string };
      if (method === "system.snapshot") {
        // Slow call resolves LAST; the fast one must not steal its result.
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { revision: 1, slow: true };
      }
      return { fast: true };
    });
    const client = new RealDaemonClient(ipc);

    const slow = client.systemSnapshot() as Promise<unknown> as Promise<{ slow: boolean }>;
    const fast = (await client.workloadCancel({
      request_id: "r",
      workload_id: "w",
    })) as unknown as { fast: boolean };
    expect(fast.fast).toBe(true);
    expect((await slow).slow).toBe(true);
  });

  it("maps serialized RpcError rejections to RpcClientError", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => {
      throw { code: "STALE_EPOCH", message: "epoch rotated", retryable: false };
    });
    const client = new RealDaemonClient(ipc);

    const error = await client
      .sessionInput({
        session_id: "s",
        epoch: "e",
        input_id: "i",
        data_b64: "aGk=",
      })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(RpcClientError);
    const rpcError = error as RpcClientError;
    expect(rpcError.code).toBe("STALE_EPOCH");
    expect(rpcError.retryable).toBe(false);
    expect(rpcError.message).toBe("epoch rotated");
  });

  it("wraps non-RPC rejections as plain errors (never crashes on odd shapes)", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => {
      throw "wire cut";
    });
    const client = new RealDaemonClient(ipc);
    await expect(client.systemSnapshot()).rejects.toThrow("wire cut");
  });
});

describe("RealDaemonClient retry semantics", () => {
  it("does not restore an old session subscription after disposal during reconnect", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let resumeDisconnect!: () => void;
    let disconnectStarted!: () => void;
    const blocked = new Promise<void>((resolve) => { resumeDisconnect = resolve; });
    const started = new Promise<void>((resolve) => { disconnectStarted = resolve; });
    ipc.handle("bridge_disconnect", async () => {
      disconnectStarted();
      await blocked;
      return null;
    });
    let attachAttempts = 0;
    ipc.handle("bridge_rpc", async (args) => {
      if (args.method === "session.attach" && attachAttempts++ === 0) {
        throw { code: "DAEMON_UNAVAILABLE", message: "connection lost", retryable: true };
      }
      return { epoch: "new-epoch" };
    });

    const params = { session_id: "s1", view_id: "v1", access: "writer" as const };
    const oldClient = new RealDaemonClient(ipc);
    const oldAttach = oldClient.sessionAttach(params).catch((error: unknown) => error);
    await started;
    oldClient.dispose();
    const replacement = new RealDaemonClient(ipc);
    try {
      await expect(replacement.sessionAttach(params)).resolves.toMatchObject({ epoch: "new-epoch" });
      resumeDisconnect();
      await expect(oldAttach).resolves.toMatchObject({ message: "daemon client disposed" });
      expect(ipc.commandNames().filter((name) => name === "bridge_subscribe_session")).toHaveLength(2);
      expect(ipc.bridgeRpcArgs().filter((call) => call.method === "session.attach")).toHaveLength(2);
    } finally {
      resumeDisconnect();
      replacement.dispose();
    }
  });

  it("does not hide an ambiguous managed launch behind an automatic reconnect and retry", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let attempts = 0;
    ipc.handle("bridge_rpc", async () => {
      attempts += 1;
      if (attempts === 1) throw { code: "DAEMON_UNAVAILABLE", message: "reply lost", retryable: true };
      throw { code: "CWD_UNAVAILABLE", message: "directory disappeared", retryable: false };
    });
    const client = new RealDaemonClient(ipc);
    const request = { request_id: "managed-one", mode: "managed" } as LaunchRequest;
    try {
      await expect(client.workloadLaunch(request)).rejects.toMatchObject({ code: "DAEMON_UNAVAILABLE" });
      expect(ipc.bridgeRpcArgs()).toEqual([expect.objectContaining({ method: "workload.launch", params: request })]);
    } finally { client.dispose(); }
  });

  it.each(["daemon connection closed", "connection closed during rpc"])(
    "reconnects without replaying session input after a lost reply (%s)", async (message) => {
      const ipc = new FakeIpc();
      stubLifecycle(ipc);
      ipc.handle("bridge_rpc", async () => {
        throw { code: "DAEMON_UNAVAILABLE", message, retryable: true };
      });
      const client = new RealDaemonClient(ipc);
      try {
        await expect(client.sessionInput({
          session_id: "s", epoch: "old", input_id: "i", data_b64: "aGk=",
        })).rejects.toMatchObject({ code: "DAEMON_UNAVAILABLE", message });
        expect(ipc.commandNames()).toContain("bridge_disconnect");
        expect(ipc.bridgeRpcArgs().filter(call => call.method === "session.input")).toHaveLength(1);
      } finally { client.dispose(); }
    },
  );

  it("retries exactly once on DAEMON_UNAVAILABLE after a full reconnect", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let rpcAttempts = 0;
    ipc.handle("bridge_rpc", async () => {
      rpcAttempts += 1;
      if (rpcAttempts === 1) {
        throw { code: "DAEMON_UNAVAILABLE", message: "gone", retryable: true };
      }
      return { revision: 9 };
    });
    const client = new RealDaemonClient(ipc);

    const snapshot = (await client.systemSnapshot()) as unknown as { revision: number };
    expect(snapshot.revision).toBe(9);
    expect(rpcAttempts).toBe(2);
    const names = ipc.commandNames();
    // Reconnect ran between the two attempts.
    expect(names.indexOf("bridge_disconnect")).toBeGreaterThan(names.indexOf("bridge_rpc"));
    expect(names.indexOf("bridge_rpc", names.indexOf("bridge_disconnect"))).toBeGreaterThan(0);
  });

  it("does NOT retry non-retryable rejections", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let attempts = 0;
    ipc.handle("bridge_rpc", async () => {
      attempts += 1;
      throw { code: "INVALID_ARGUMENT", message: "bad", retryable: false };
    });
    const client = new RealDaemonClient(ipc);
    await expect(client.systemSnapshot()).rejects.toBeInstanceOf(RpcClientError);
    expect(attempts).toBe(1);
  });

  it("fails after one retry instead of looping forever", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let attempts = 0;
    ipc.handle("bridge_rpc", async () => {
      attempts += 1;
      throw { code: "DAEMON_UNAVAILABLE", message: "still gone", retryable: true };
    });
    const client = new RealDaemonClient(ipc);
    await expect(client.systemSnapshot()).rejects.toBeInstanceOf(RpcClientError);
    expect(attempts).toBe(2);
  });
});

describe("RealDaemonClient session streams", () => {
  it("expands a native output batch without dropping resize or epoch boundaries or acknowledging early", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => ({ epoch: "e1", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }));
    const client = new RealDaemonClient(ipc);
    const seen: unknown[] = [];
    client.events.subscribe((event) => seen.push(event.payload));
    await client.sessionAttach({ session_id: "s1", view_id: "v1", access: "writer" });
    const records = [
      { session_id: "s1", epoch: "e1", seq: "1", kind: "output", data_b64: "YQ==", raw_len: 1 },
      { session_id: "s1", epoch: "e1", seq: "2", kind: "resize", data_b64: "", raw_len: 0, cols: 90, rows: 30 },
      { session_id: "s1", epoch: "e1", seq: "3", kind: "output", data_b64: "Yg==", raw_len: 1 },
      { session_id: "s1", epoch: "e2", seq: "4", kind: "output", data_b64: "Yw==", raw_len: 1 },
    ];
    ipc.emit(1, { event: "session.output.batch", payload: records });
    expect(seen).toEqual(records);
    expect(ipc.commandNames()).not.toContain("bridge_ack");
    client.dispose();
  });

  it("unwraps daemon resource snapshots before handing them to UI consumers", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const client = new RealDaemonClient(ipc);
    const mock = new MockDaemonClient({ resourceIntervalMs: 0 });
    const { host } = await mock.systemSnapshot();
    const graph = new GraphCollector();
    let received: unknown;
    client.events.subscribe((event) => {
      if (event.kind !== "resource.snapshot") return;
      received = event.payload;
      graph.push(event.payload.host);
    });
    await flush();

    // 구 데몬 모양({revision, host, pressure}): cpu_pressure·usage가 없다.
    expect(() => ipc.emit(0, {
      event: "resource.snapshot",
      payload: { revision: 7, host, pressure: "WARNING" },
    })).not.toThrow();
    expect(received).toEqual({
      revision: 7,
      host: { ...host, pressure: "WARNING", cpu_pressure: host.cpu_pressure },
      pressure: "WARNING",
      cpu_pressure: host.cpu_pressure,
      usage: [],
    });
    expect(graph.rings.cpuCores.length).toBe(1);
  });

  it("carries revision, both pressures and per-workload usage of the new daemon payload", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const client = new RealDaemonClient(ipc);
    const mock = new MockDaemonClient({ resourceIntervalMs: 0 });
    const { host } = await mock.systemSnapshot();
    const seen: unknown[] = [];
    client.events.subscribe((event) => {
      if (event.kind === "resource.snapshot") seen.push(event.payload);
    });
    await flush();
    const usage = [{
      workload_id: "w1",
      cpu_cores: { value: 1.5, source: "sysinfo", quality: "measured", reason: null },
      resident_bytes: { value: "1048576", source: "sysinfo", quality: "measured", reason: null },
    }];
    ipc.emit(0, {
      event: "resource.snapshot",
      payload: { revision: 12, host: { ...host, cpu_pressure: "NORMAL" }, pressure: "NORMAL", cpu_pressure: "CRITICAL", usage },
    });
    // host가 없는 깨진 표본은 버린다(소비자가 undefined를 읽지 않게).
    ipc.emit(0, { event: "resource.snapshot", payload: { revision: 13 } });
    expect(seen).toEqual([{
      revision: 12,
      host: { ...host, pressure: "NORMAL", cpu_pressure: "CRITICAL" },
      pressure: "NORMAL",
      cpu_pressure: "CRITICAL",
      usage,
    }]);
  });

  it("subscribes the session output channel BEFORE attach, then routes outputs", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async (args) => {
      const { method } = args as { method: string };
      if (method === "session.attach") {
        return { epoch: "e1", replay_from_seq: "1", last_seq: "2", cols: 80, rows: 24 };
      }
      return null;
    });
    const client = new RealDaemonClient(ipc);

    const seen: Array<{ kind: string; payload: unknown }> = [];
    client.events.subscribe((event) => seen.push({ kind: event.kind, payload: event.payload }));
    await flush();

    const attach = client.sessionAttach({
      session_id: "00000000-0000-4000-8000-0000000000cc",
      view_id: "00000000-0000-4000-8000-0000000000dd",
      access: "writer",
    });
    await flush();
    // Order check: subscribe_session precedes the attach rpc on the wire.
    const names = ipc.commandNames();
    expect(names.indexOf("bridge_subscribe_session")).toBeGreaterThan(
      names.indexOf("bridge_open_data"),
    );
    expect(names.indexOf("bridge_rpc")).toBeGreaterThan(names.indexOf("bridge_subscribe_session"));

    const result = await attach;
    expect(result.epoch).toBe("e1");
    // The bridge keys output channels by view so re-attaches replace instead
    // of accumulating — both ids travel with the subscription.
    const subscribe = ipc.calls.find((call) => call.command === "bridge_subscribe_session");
    expect(subscribe?.args).toMatchObject({
      sessionId: "00000000-0000-4000-8000-0000000000cc",
      viewId: "00000000-0000-4000-8000-0000000000dd",
    });

    // Push a session.output record through the session channel (index 1:
    // 0 = events, 1 = session) and see it fanned into the event stream.
    ipc.emit(1, {
      event: "session.output",
      payload: {
        session_id: "00000000-0000-4000-8000-0000000000cc",
        epoch: "e1",
        seq: "1",
        kind: "output",
        data_b64: "aGk=",
        raw_len: 2,
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].kind).toBe("session.output");
    expect((seen[0].payload as { data_b64: string }).data_b64).toBe("aGk=");
  });

  it("re-subscribes the view after the reconnect that precedes an attach retry", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let attachAttempts = 0;
    ipc.handle("bridge_rpc", async (args) => {
      const { method } = args as { method: string };
      if (method !== "session.attach") return null;
      attachAttempts += 1;
      if (attachAttempts === 1) {
        throw { code: "DAEMON_UNAVAILABLE", message: "gone", retryable: true };
      }
      return { epoch: "e2", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 };
    });
    const client = new RealDaemonClient(ipc);
    const result = await client.sessionAttach({
      session_id: "00000000-0000-4000-8000-0000000000cc",
      view_id: "00000000-0000-4000-8000-0000000000dd",
      access: "writer",
    });
    expect(result.epoch).toBe("e2");
    expect(attachAttempts).toBe(2);
    const names = ipc.commandNames();
    const disconnectAt = names.indexOf("bridge_disconnect");
    expect(disconnectAt).toBeGreaterThan(0);
    // bridge_disconnect wiped the bridge's channel table: a fresh
    // subscribe must land between the reconnect and the retried attach.
    const resubscribeAt = names.indexOf("bridge_subscribe_session", disconnectAt);
    const retryAt = names.lastIndexOf("bridge_rpc");
    expect(resubscribeAt).toBeGreaterThan(disconnectAt);
    expect(retryAt).toBeGreaterThan(resubscribeAt);
    expect(names.filter((name) => name === "bridge_subscribe_session")).toHaveLength(2);
  });

  it("defers attach until the next recovery when output subscription fails after reconnect", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let subscriptions = 0;
    ipc.handle("bridge_subscribe_session", async () => {
      if (++subscriptions === 2) {
        throw { code: "INVALID_STATE", message: "data connection is not open", retryable: false };
      }
    });
    let attempts = 0;
    ipc.handle("bridge_rpc", async ({ method }) => {
      if (method !== "session.attach") return null;
      if (++attempts === 1) throw { code: "DAEMON_UNAVAILABLE", message: "gone", retryable: true };
      return { epoch: "e2", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 };
    });
    const client = new RealDaemonClient(ipc);
    const params = { session_id: "s1", view_id: "v1", access: "reader" as const };
    try {
      await expect(client.sessionAttach(params)).rejects.toMatchObject({ code: "INVALID_STATE" });
      expect(attempts).toBe(1);
      await expect(client.sessionAttach(params)).resolves.toMatchObject({ epoch: "e2" });
      expect(subscriptions).toBe(3);
      expect(attempts).toBe(2);
      expect(ipc.commandNames().slice(-2)).toEqual(["bridge_subscribe_session", "bridge_rpc"]);
    } finally {
      client.dispose();
    }
  });

  it("unsubscribes a view through bridge_unsubscribe_session (fire-and-forget)", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => ({ epoch: "e1" }));
    const client = new RealDaemonClient(ipc);
    await client.sessionAttach({
      session_id: "00000000-0000-4000-8000-0000000000cc",
      view_id: "00000000-0000-4000-8000-0000000000dd", access: "writer",
    });
    client.sessionUnsubscribe({
      session_id: "00000000-0000-4000-8000-0000000000cc",
      view_id: "00000000-0000-4000-8000-0000000000dd",
    });
    await flush();
    const call = ipc.calls.find((entry) => entry.command === "bridge_unsubscribe_session");
    expect(call?.args).toEqual({
      sessionId: "00000000-0000-4000-8000-0000000000cc",
      viewId: "00000000-0000-4000-8000-0000000000dd",
      channelId: ipc.channels[1].id,
    });
    // A failing unsubscribe never surfaces (the bridge treats unknown ids as no-ops).
    ipc.handle("bridge_unsubscribe_session", async () => {
      throw new Error("boom");
    });
    await client.sessionAttach({ session_id: "s", view_id: "v", access: "writer" });
    expect(() => client.sessionUnsubscribe({ session_id: "s", view_id: "v" })).not.toThrow();
    await flush();
  });

  it("marks new session registrations as guarded and sends their channel id on release", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => ({ epoch: "e1" }));
    const client = new RealDaemonClient(ipc);
    const params = { session_id: "s", view_id: "v", access: "writer" as const };
    try {
      await client.sessionAttach(params);
      const subscription = ipc.calls.find((call) => call.command === "bridge_subscribe_session");
      expect(subscription?.args).toMatchObject({ guarded: true, sessionId: "s", viewId: "v" });
      client.sessionUnsubscribe(params);
      const unsubscribe = ipc.calls.find((call) => call.command === "bridge_unsubscribe_session");
      expect(unsubscribe?.args).toMatchObject({ channelId: ipc.channels[1].id, sessionId: "s", viewId: "v" });
    } finally {
      client.dispose();
    }
  });

  it("keeps a replacement channel when an older unsubscribe arrives late", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => ({ epoch: "e1" }));
    let registered: FakeChannel | undefined;
    let resume!: () => void;
    const blocked = new Promise<void>((resolve) => { resume = resolve; });
    ipc.handle("bridge_subscribe_session", async (args) => {
      registered = args.onOutput as FakeChannel;
      return null;
    });
    ipc.handle("bridge_unsubscribe_session", async (args) => {
      await blocked;
      if (registered?.id === args.channelId) registered = undefined;
      return null;
    });
    const params = { session_id: "s", view_id: "v", access: "writer" as const };
    const oldClient = new RealDaemonClient(ipc);
    const replacement = new RealDaemonClient(ipc);
    try {
      await oldClient.sessionAttach(params);
      const oldId = registered!.id;
      oldClient.sessionUnsubscribe(params);
      await replacement.sessionAttach(params);
      const newId = registered!.id;
      expect(newId).not.toBe(oldId);
      resume();
      await flush();
      expect(registered?.id).toBe(newId);
      expect(ipc.calls.find((call) => call.command === "bridge_unsubscribe_session")?.args?.channelId).toBe(oldId);
    } finally {
      resume();
      oldClient.dispose();
      replacement.dispose();
    }
  });

  it("retains the previous channel identity when replacement subscription fails", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => ({ epoch: "e1" }));
    let subscriptions = 0;
    ipc.handle("bridge_subscribe_session", async () => {
      if (++subscriptions === 2) throw new Error("subscription failed");
      return null;
    });
    const client = new RealDaemonClient(ipc);
    const params = { session_id: "s", view_id: "v", access: "writer" as const };
    try {
      await client.sessionAttach(params);
      const originalId = ipc.channels[1].id;
      await expect(client.sessionAttach(params)).rejects.toThrow("subscription failed");
      client.sessionUnsubscribe(params);
      expect(ipc.calls.find((call) => call.command === "bridge_unsubscribe_session")?.args?.channelId).toBe(originalId);
    } finally {
      client.dispose();
    }
  });

  it("routes control events from the event channel", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => null);
    const client = new RealDaemonClient(ipc);
    const seen: string[] = [];
    client.events.subscribe((event) => seen.push(event.kind));
    await flush();

    ipc.emit(0, { event: "workload.changed", payload: { workload_id: "w", state: "RUNNING" } });
    ipc.emit(0, { event: "queue.changed", payload: { queue: [], revision: 4 } });
    ipc.emit(0, { event: "not.a-real-event", payload: {} });
    expect(seen).toEqual(["workload.changed", "queue.changed"]);
  });

  it("sends ACKs through bridge_ack on the data connection (camelCase args)", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const client = new RealDaemonClient(ipc);
    client.events.subscribe(() => undefined);
    await flush();

    client.sessionAck({
      session_id: "00000000-0000-4000-8000-0000000000cc",
      epoch: "e1",
      through_seq: "3",
    });
    await flush();
    const ackCall = ipc.calls.find((call) => call.command === "bridge_ack");
    expect(ackCall?.args).toEqual({
      sessionId: "00000000-0000-4000-8000-0000000000cc",
      epoch: "e1",
      throughSeq: "3",
    });
  });
});

describe("RealDaemonClient session focus", () => {
  it("maps session.focus onto bridge_rpc and returns the daemon aggregate", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async (args) => {
      const { params } = args as { params: { session_id: string | null } };
      return { focused_session_ids: params.session_id ? [params.session_id] : [] };
    });
    const client = new RealDaemonClient(ipc);

    expect(await client.sessionFocus({ session_id: "session-1" })).toEqual({
      focused_session_ids: ["session-1"],
    });
    expect(await client.sessionFocus({ session_id: null })).toEqual({ focused_session_ids: [] });

    expect(ipc.bridgeRpcArgs()).toEqual([
      { id: expect.any(String), method: "session.focus", params: { session_id: "session-1" } },
      { id: expect.any(String), method: "session.focus", params: { session_id: null } },
    ]);
  });
});

// 08-pressure-relief §2: 수동 완화·정책 토글은 계약의 method 이름 그대로
// bridge_rpc에 실린다(전송만 — 의미는 데몬이 지킨다).
describe("RealDaemonClient relief methods", () => {
  it("maps session.relief / relief.set_policy onto bridge_rpc", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async (args) => {
      const { method, params } = args as { method: string; params: Record<string, unknown> };
      return method === "session.relief"
        ? { relief: { kind: "YIELDED", since_ms: "7", manual: true, partial: false }, protected: false }
        : { auto_yield: params.auto_yield };
    });
    const client = new RealDaemonClient(ipc);

    expect(await client.sessionRelief({ session_id: "session-1", action: "yield" })).toEqual({
      relief: { kind: "YIELDED", since_ms: "7", manual: true, partial: false },
      protected: false,
    });
    expect(await client.reliefSetPolicy({ auto_yield: false })).toEqual({ auto_yield: false });

    expect(ipc.bridgeRpcArgs()).toEqual([
      {
        id: expect.any(String),
        method: "session.relief",
        params: { session_id: "session-1", action: "yield" },
      },
      { id: expect.any(String), method: "relief.set_policy", params: { auto_yield: false } },
    ]);
  });
});

describe("RealDaemonClient agent session methods", () => {
  it("maps agent_session.list / agent_session.forget onto bridge_rpc", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async (args) => {
      const { method } = args as { method: string };
      return method === "agent_session.list" ? [{ id: "rec-1" }] : { forgotten: true };
    });
    const client = new RealDaemonClient(ipc);

    const records = await client.agentSessionList({ limit: 100 });
    expect(records).toEqual([{ id: "rec-1" }]);
    const forget = await client.agentSessionForget({ id: "rec-1" });
    expect(forget).toEqual({ forgotten: true });

    expect(ipc.bridgeRpcArgs()).toEqual([
      { id: expect.any(String), method: "agent_session.list", params: { limit: 100 } },
      { id: expect.any(String), method: "agent_session.forget", params: { id: "rec-1" } },
    ]);
  });

  it("sends an empty params object when the caller passes none", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => []);
    await new RealDaemonClient(ipc).agentSessionList();
    expect(ipc.bridgeRpcArgs()[0].params).toEqual({});
  });

  it("surfaces METHOD_NOT_FOUND from an older daemon as a typed error", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => {
      throw { code: "METHOD_NOT_FOUND", message: "agent_session.list", retryable: false };
    });
    const error = await new RealDaemonClient(ipc).agentSessionList().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(RpcClientError);
    expect((error as RpcClientError).code).toBe("METHOD_NOT_FOUND");
  });
});

describe("RealDaemonClient schedule paging", () => {
  it("전달받은 커서를 사용하고 구 데몬의 단일 목록도 구분한다", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async (args) => {
      const params = args.params as { cursor?: string };
      if (params.cursor === "old") return { items: [{ schedule_id: "legacy" }] };
      return { items: [{ schedule_id: "first" }], next_cursor: "next", pagination_supported: true };
    });
    const client = new RealDaemonClient(ipc);
    expect(await client.scheduleListPage()).toEqual({ items: [{ schedule_id: "first" }], nextCursor: "next", paginationSupported: true });
    expect(ipc.bridgeRpcArgs()[0].params).toEqual({ cursor: "" });
    // 지원하지 않는 서버가 커서를 무시해 동일 페이지를 반복하면 오류로 처리한다.
    await expect(client.scheduleListPage({ cursor: "old" })).rejects.toThrow("unavailable");
    ipc.handle("bridge_rpc", async () => ({ items: [{ schedule_id: "legacy" }] }));
    expect(await client.scheduleListPage()).toEqual({ items: [{ schedule_id: "legacy" }], nextCursor: null, paginationSupported: false });
  });

  it("진전하지 않는 커서를 거절한다", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => ({ items: [], next_cursor: "same", pagination_supported: true }));
    await expect(new RealDaemonClient(ipc).scheduleListPage({ cursor: "same" })).rejects.toThrow("cursor");
  });
});

describe("RealDaemonClient schedule mutations", () => {
  it.each(["schedule.create", "schedule.cancel"] as const)("%s 응답이 끊겨도 다시 보내지 않는다", async (method) => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => {
      throw { code: "DAEMON_UNAVAILABLE", message: "reply lost", retryable: true };
    });
    const client = new RealDaemonClient(ipc);
    const operation = method === "schedule.create"
      ? client.scheduleCreate({ session_id: "s", command: "deploy", fire_at_ms: 1_900_000_000_000 })
      : client.scheduleCancel({ schedule_id: "sch" });
    await expect(operation).rejects.toBeInstanceOf(RpcClientError);
    expect(ipc.bridgeRpcArgs()).toHaveLength(1);
    expect(ipc.bridgeRpcArgs()[0].method).toBe(method);
  });
});

it("reads a ranked page using its history revision and sends feedback only on rejection", async () => {
  const ipc = new FakeIpc();
  stubLifecycle(ipc);
  ipc.handle("bridge_rpc", async () => ({ rows: [], total: 0, revision: "v1" }));
  const client = new RealDaemonClient(ipc);
  await client.automationQuality(20, "v1");
  const decision = { rule_id: "r", session_id: "s", action: "reject", review_id: "single", feedback: "unsafe" } as const;
  await client.automationUpdate(decision);
  expect(ipc.bridgeRpcArgs()).toMatchObject([
    { method: "automation.quality", params: { offset: 20, revision: "v1" } },
    { method: "automation.update", params: decision },
  ]);
});

it.each([null, undefined, {}])("AI 규칙 편집 결과가 비거나 rule이 없으면 응답 오류로 안내한다 (%j)", async result => {
  const ipc = new FakeIpc();
  stubLifecycle(ipc);
  ipc.handle("bridge_rpc", async () => result);
  const spec: AutomationSpec = {
    name: "검토", target: { kind: "all" }, trigger: { kind: "agent_done" },
    text: "", writer: { goal: "배포 전 검토" }, submit: true, pause_on_user_input: true,
  };
  await expect(new RealDaemonClient(ipc).automationUpdate({ rule_id: "r", spec }))
    .rejects.toThrow(t("automation.provider.invalid_response"));
  expect(ipc.bridgeRpcArgs()).toHaveLength(1);
});

describe.each(["DAEMON_UNAVAILABLE", "BUSY"])("RealDaemonClient automation mutations on %s", (code) => {
  const spec: AutomationSpec = {
    name: "continue", target: { kind: "all" }, trigger: { kind: "agent_done" },
    text: "continue", submit: true, pause_on_user_input: true,
  };
  it.each(["approve", "reject", "regenerate", "retry_target"] as const)("%s never replays a decision after a lost reply", async action => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => {
      throw { code, message: "reply lost", retryable: true };
    });
    const params = { action, rule_id: "r", session_id: "s", ...(action === "retry_target" ? {} : { review_id: "proposal" }) };
    await expect(new RealDaemonClient(ipc).automationUpdate(params)).rejects.toMatchObject({ code });
    expect(ipc.bridgeRpcArgs().map(call => call.params)).toEqual([params]);
  });

  it.each(["create", "edit"] as const)("protected %s never falls back to an unprotected method", async action => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => {
      throw { code, message: "unknown method", retryable: true };
    });
    const client = new RealDaemonClient(ipc);
    const protectedSpec = { ...spec, protected: true };
    const request = action === "create"
      ? client.automationCreate({ spec: protectedSpec })
      : client.automationUpdate({ rule_id: "r", spec: protectedSpec });
    await expect(request).rejects.toMatchObject({ code });
    expect(ipc.bridgeRpcArgs().map(call => call.method)).toEqual([
      action === "create" ? "automation.create_protected" : "automation.update_protected",
    ]);
  });

  it.each(["create", "edit", "resume", "fire_now", "apply_draft"] as const)("%s is sent once when its reply is lost", async (action) => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => {
      throw { code, message: "reply lost", retryable: true };
    });
    const client = new RealDaemonClient(ipc);
    const operation = action === "create"
      ? client.automationCreate({ spec })
      : client.automationUpdate(action === "edit" ? { rule_id: "rule-1", spec } : { rule_id: "rule-1", action });
    await expect(operation).rejects.toMatchObject({ code, message: "reply lost" });
    expect(ipc.bridgeRpcArgs().map(call => call.method)).toEqual([
      action === "create" ? "automation.create" : "automation.update",
    ]);
  });
});

describe("RealDaemonClient mission RPCs", () => {
  function fakePolicy(): Policy {
    return {
      max_parallel_runs: 2,
      max_attempts_per_task: 3,
      max_repair_cycles: 2,
      max_automatic_starts: 1,
      active_time_limit_ms: "3600000",
      run_time_limit_ms: "1800000",
      max_cost_usd_micros: null,
      unknown_cost: "allow_with_notice",
      allow_network: false,
      allow_automatic_plan_apply: false,
      allow_recovery_of_unsent: false,
      allowed_binding_ids: [],
      allowed_roles: ["lead"],
      allowed_verification_ids: [],
      require_independent_review: true,
      require_enforced_verification: true,
    };
  }

  it("routes mission stop and archive separately from task retry", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => ({}));
    const client = new RealDaemonClient(ipc);
    const retry = {
      request_id: "req-1", mission_id: "m-1", expected_revision: "5",
      task_id: "t-1", action: "retry", binding_id: null,
    } as const;
    const stop = { request_id: "req-2", mission_id: "m-1", expected_revision: "6", action: "cancel" } as const;
    const archive = { request_id: "req-3", mission_id: "m-2", expected_revision: "2", action: "archive" } as const;
    await client.missionTaskControl(retry);
    await client.missionControl(stop);
    await client.missionControl(archive);
    expect(ipc.bridgeRpcArgs()).toEqual([
      { id: expect.any(String), method: "mission.task.control", params: retry },
      { id: expect.any(String), method: "mission.control", params: stop },
      { id: expect.any(String), method: "mission.control", params: archive },
    ]);
  });

  it("maps mission/artifact/config methods onto bridge_rpc verbatim", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async (args) => {
      const { method } = args as { method: string };
      return { method };
    });
    const client = new RealDaemonClient(ipc);
    const goalRef = {
      id: "00000000-0000-4000-8000-0000000000g1",
      sha256: "a".repeat(64),
      bytes: "128",
      media_type: "text/markdown",
    };

    await client.missionCreate({
      request_id: "req-1",
      title: "ship it",
      repository_path: "D:/repo",
      expected_base_oid: "b".repeat(40),
      goal_ref: goalRef,
      requirements: [],
      policy: fakePolicy(),
      role_bindings: [],
      follow_up_of: null,
    });
    await client.missionList({ cursor: null, limit: 50, archived: false });
    await client.missionSnapshot({ mission_id: "m-1", snapshot_id: null, cursor: null });
    await client.missionEvents({ mission_id: "m-1", after_seq: "0", limit: 100 });
    await client.missionControl({ request_id: "req-2", mission_id: "m-1", expected_revision: "3", action: "pause" });
    await client.missionRequestGet({ request_id: "req-2" });
    await client.missionActivity({ mission_id: "m-1", run_id: "r-1", after_offset: "0", max_bytes: 4096 });
    await client.missionRunAttestExited({
      request_id: "req-4",
      mission_id: "m-1",
      expected_revision: "5",
      run_id: "r-2",
      attestation: "process_absent_confirmed",
    });
    await client.workspaceUsage({ mission_id: null });
    await client.workspaceCleanup({ request_id: "req-5", mission_id: "m-1" });
    await client.bindingList();
    await client.bindingProbe({ binding_id: "b-1" });
    await client.runtimeDetect();
    await client.templateList({ repository_id: null });
    await client.verificationList({ repository_id: "repo-1" });
    await client.artifactBegin({
      request_id: "req-3",
      mission_id: null,
      media_type: "text/plain",
      bytes: "9450",
      sha256: "c".repeat(64),
    });
    await client.artifactWrite({ upload_id: "u-1", offset: "0", data_b64: "aGk=" });
    await client.artifactCommit({ upload_id: "u-1" });
    await client.artifactRead({ artifact_id: "a-1", offset: "0", max_bytes: 4096 });

    expect(ipc.bridgeRpcArgs()).toEqual([
      {
        id: expect.any(String),
        method: "mission.create",
        params: {
          request_id: "req-1",
          title: "ship it",
          repository_path: "D:/repo",
          expected_base_oid: "b".repeat(40),
          goal_ref: goalRef,
          requirements: [],
          policy: fakePolicy(),
          role_bindings: [],
          follow_up_of: null,
        },
      },
      { id: expect.any(String), method: "mission.list", params: { cursor: null, limit: 50, archived: false } },
      { id: expect.any(String), method: "mission.snapshot", params: { mission_id: "m-1", snapshot_id: null, cursor: null } },
      { id: expect.any(String), method: "mission.events", params: { mission_id: "m-1", after_seq: "0", limit: 100 } },
      {
        id: expect.any(String),
        method: "mission.control",
        params: { request_id: "req-2", mission_id: "m-1", expected_revision: "3", action: "pause" },
      },
      { id: expect.any(String), method: "mission.request.get", params: { request_id: "req-2" } },
      {
        id: expect.any(String),
        method: "mission.activity",
        params: { mission_id: "m-1", run_id: "r-1", after_offset: "0", max_bytes: 4096 },
      },
      {
        id: expect.any(String),
        method: "mission.run.attest_exited",
        params: {
          request_id: "req-4",
          mission_id: "m-1",
          expected_revision: "5",
          run_id: "r-2",
          attestation: "process_absent_confirmed",
        },
      },
      { id: expect.any(String), method: "workspace.usage", params: { mission_id: null } },
      { id: expect.any(String), method: "workspace.cleanup", params: { request_id: "req-5", mission_id: "m-1" } },
      { id: expect.any(String), method: "binding.list", params: {} },
      { id: expect.any(String), method: "binding.probe", params: { binding_id: "b-1" } },
      { id: expect.any(String), method: "runtime.detect", params: {} },
      { id: expect.any(String), method: "template.list", params: { repository_id: null } },
      { id: expect.any(String), method: "verification.list", params: { repository_id: "repo-1" } },
      {
        id: expect.any(String),
        method: "artifact.begin",
        params: { request_id: "req-3", mission_id: null, media_type: "text/plain", bytes: "9450", sha256: "c".repeat(64) },
      },
      { id: expect.any(String), method: "artifact.write", params: { upload_id: "u-1", offset: "0", data_b64: "aGk=" } },
      { id: expect.any(String), method: "artifact.commit", params: { upload_id: "u-1" } },
      { id: expect.any(String), method: "artifact.read", params: { artifact_id: "a-1", offset: "0", max_bytes: 4096 } },
    ]);
  });

  it("maps mission.changed notifications from the event channel", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const client = new RealDaemonClient(ipc);
    const seen: Array<{ kind: string; payload: unknown }> = [];
    client.events.subscribe((event) => seen.push({ kind: event.kind, payload: event.payload }));
    await flush();

    ipc.emit(0, { event: "mission.changed", payload: { mission_id: "m-1", latest_seq: "42" } });
    expect(seen).toEqual([{ kind: "mission.changed", payload: { mission_id: "m-1", latest_seq: "42" } }]);
  });

  it("preserves structured error details on RpcClientError (01 §7)", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => {
      throw {
        code: "REVISION_CONFLICT",
        message: "stale expected_revision",
        retryable: false,
        details: { current_revision: "7", retry_after_ms: null },
      };
    });
    const client = new RealDaemonClient(ipc);

    const error = await client
      .missionControl({ request_id: "r", mission_id: "m-1", expected_revision: "6", action: "start" })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(RpcClientError);
    const rpcError = error as RpcClientError;
    expect(rpcError.code).toBe("REVISION_CONFLICT");
    expect(rpcError.retryable).toBe(false);
    // null은 미관측이 아니라 '없음'으로 정규화 — 0으로 바꾸지 않는다.
    expect(rpcError.details).toEqual({ current_revision: "7" });
  });

  it("preserves a placement rejection reason from the daemon", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => {
      throw { code: "BUSY", message: "no GPU is available", retryable: true,
        details: { reason_code: "PLACEMENT_GPU_INSUFFICIENT" } };
    });
    const client = new RealDaemonClient(ipc);
    const error = await client.systemSnapshot().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(RpcClientError);
    expect((error as RpcClientError).details?.reason_code).toBe("PLACEMENT_GPU_INSUFFICIENT");
  });

  it("keeps retry_after_ms and decision_id details and omits absent ones", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let thrown = 0;
    ipc.handle("bridge_rpc", async () => {
      thrown += 1;
      throw {
        code: thrown === 1 ? "PROVIDER_RATE_LIMITED" : "STALE_DECISION",
        message: "limited",
        retryable: false,
        details:
          thrown === 1 ? { retry_after_ms: 30_000 } : { decision_id: "d-1", reason_code: null },
      };
    });
    const client = new RealDaemonClient(ipc);

    const rateLimited = (await client
      .missionMessage({
        request_id: "r1",
        mission_id: "m-1",
        expected_revision: "1",
        target_task_id: null,
        body_ref: { id: "g", sha256: "a".repeat(64), bytes: "1", media_type: "text/plain" },
      })
      .catch((err: unknown) => err)) as RpcClientError;
    expect(rateLimited.details).toEqual({ retry_after_ms: 30_000 });

    const stale = (await client
      .missionDecisionAnswer({
        request_id: "r2",
        mission_id: "m-1",
        expected_revision: "1",
        decision_id: "d-0",
        option_id: null,
        answer_ref: null,
      })
      .catch((err: unknown) => err)) as RpcClientError;
    expect(stale.details).toEqual({ decision_id: "d-1" });

    // details 없는 오류는 details 필드 자체가 없다.
    ipc.handle("bridge_rpc", async () => {
      throw { code: "INVALID_ARGUMENT", message: "no details", retryable: false };
    });
    const bare = (await client
      .missionList({ cursor: null, limit: 50, archived: false })
      .catch((err: unknown) => err)) as RpcClientError;
    expect(bare.details).toBeUndefined();
  });

  // 키체인이 키 저장을 거절한 방식 — 화면이 원인을 말하려면 데몬이 보낸 OS 상태 코드까지 닿아야 한다.
  it("keeps the credential store's OS status code and drops malformed ones", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let thrown = 0;
    ipc.handle("bridge_rpc", async () => {
      thrown += 1;
      throw {
        code: "CAPABILITY_UNAVAILABLE",
        message: "the OS credential store is unavailable, so the API key cannot be saved or read",
        retryable: false,
        details:
          thrown === 1
            ? { reason_code: "credential_locked", os_status: -25308 }
            : { reason_code: "credential_failed", os_status: "-25308" },
      };
    });
    const client = new RealDaemonClient(ipc);
    const params = { base_url: "https://api.example.com/v1", model: "m", api_key: null };

    const locked = (await client.automationAiSet(params).catch((err: unknown) => err)) as RpcClientError;
    expect(locked.code).toBe("CAPABILITY_UNAVAILABLE");
    expect(locked.details).toEqual({ reason_code: "credential_locked", os_status: -25308 });

    // 숫자가 아니면(문자열 등) 버린다 — 상태 코드는 정수다.
    const malformed = (await client.automationAiSet(params).catch((err: unknown) => err)) as RpcClientError;
    expect(malformed.details).toEqual({ reason_code: "credential_failed" });
  });
});

describe("transport fallback", () => {
  it("isTauri is false in node (no window) and true with tauri internals", () => {
    expect(isTauri()).toBe(false);
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    try {
      expect(isTauri()).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    vi.stubGlobal("window", { location: {} });
    try {
      expect(isTauri()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("createDaemonClient picks mock outside tauri and real inside", () => {
    expect(createDaemonClient(new FakeIpc(), () => false)).toBeInstanceOf(MockDaemonClient);
    expect(createDaemonClient(new FakeIpc(), () => true)).toBeInstanceOf(RealDaemonClient);
  });

  it("does not select the preview mock in a production build", () => {
    vi.stubEnv("DEV", false);
    try {
      expect(createDaemonClient(new FakeIpc(), () => false)).toBeInstanceOf(RealDaemonClient);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("system probe", () => {
  it("mock is deterministic and defensive-copied", async () => {
    const probe = mockSystemProbe();
    const a = await probe.listClis();
    const b = await probe.listClis();
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    a.pop();
    expect((await probe.listClis()).length).toBe(3);

    expect(await probe.queryVersion("C:/x/codex.exe")).toBe("0.20.0");
    expect(await probe.queryVersion("/usr/bin/claude")).toBe("1.0.32");
    expect(await probe.queryVersion("opencode")).toBe("0.9.6");
    expect(await probe.queryVersion("C:/x/some-custom-tool.exe")).toBeNull();
  });

  it("tauri probe invokes the bridge commands with a fixed version arg", async () => {
    const ipc = new FakeIpc();
    ipc.handle("system_list_clis", async () => [
      { program: "C:/x/codex.exe", kind: "codex", resolvedTarget: null, installForm: "native" },
    ]);
    ipc.handle("system_query_version", async (args) => {
      const { program, arg } = args as { program: string; arg: string };
      return program.includes("codex") && arg === "--version" ? "0.20.0" : null;
    });
    const probe = tauriSystemProbe(ipc);

    const candidates = await probe.listClis();
    expect((candidates[0] as CliCandidate).kind).toBe("codex");

    expect(await probe.queryVersion("C:/x/codex.exe")).toBe("0.20.0");
    // Unknown binaries never trigger a version query at all.
    expect(await probe.queryVersion("C:/x/custom.exe")).toBeNull();
    const versionCalls = ipc.calls.filter((call) => call.command === "system_query_version");
    expect(versionCalls).toHaveLength(1);
    expect(versionCalls[0].args).toEqual({ program: "C:/x/codex.exe", arg: "--version" });
  });
});


describe("RealDaemonClient remote host routing", () => {
  it("isolates three concurrent terminals during a control handoff and a stalled EC2 input", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const ids = ["local", "mac-mini", "ec2"];
    ipc.handle("hosts_list", async () => ids.slice(1).map(host_id => ({
      host_id, name: host_id, direct_addr: host_id + ":1234", color: "#123456", control_alive: true, data_alive: true,
    })));
    const outputs = new Map<string, FakeChannel>();
    ipc.handle("bridge_subscribe_session", async ({ hostId = "local", onOutput }) => {
      outputs.set(String(hostId), onOutput as FakeChannel);
    });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const stalled = new Promise<void>(resolve => { started = resolve; });
    const writes: unknown[] = [];
    ipc.handle("bridge_rpc", async ({ hostId = "local", method, params }) => {
      if (method === "session.attach") {
        return { epoch: hostId, replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 };
      }
      if (method === "session.take_control" && hostId === "mac-mini") {
        expect(params).toMatchObject({ session_id: "same", view_id: "view", expected_owner: "phone" });
        return { epoch: "transferred", owner_view_id: "view" };
      }
      if (method !== "session.input") throw new Error("unexpected RPC " + method);
      writes.push({ hostId, params });
      if (hostId === "ec2") { started(); await pending; }
      return { input_id: hostId, accepted_bytes: 1 };
    });
    let next = 0;
    const client = (id: string) => new RealDaemonClient(ipc, () => String(++next), id);
    const local = client("local");
    const manager = new HostClientManager(local, ipc, client);
    try {
      await manager.ready;
      const seen: string[] = [];
      const sessions = await Promise.all(ids.map(async id => {
        const daemon = manager.get(id);
        daemon.events.subscribe(event => {
          if (event.kind === "session.output") seen.push(id + "/" + event.payload.data_b64);
        });
        return daemon.sessionAttach({ session_id: "same", view_id: "view", access: id === "mac-mini" ? "reader" : "writer" });
      }));
      expect(sessions.map(s => s.epoch)).toEqual(ids);
      const input = (id: string, epoch: string, data_b64: string) =>
        manager.get(id).sessionInput({ session_id: "same", epoch, input_id: id, data_b64 });
      const ec2 = input("ec2", sessions[2].epoch, "Qw==");
      await stalled;
      const owner = await manager.get("mac-mini").sessionTakeControl({
        session_id: "same", view_id: "view", expected_owner: "phone",
      });
      const replies = await Promise.all([input("local", sessions[0].epoch, "QQ=="), input("mac-mini", owner.epoch, "Qg==")]);
      expect(replies.map(reply => reply.input_id)).toEqual(["local", "mac-mini"]);
      expect(writes).toHaveLength(3);
      for (const [id, epoch, data] of [["local", "local", "QQ=="], ["mac-mini", "transferred", "Qg=="], ["ec2", "ec2", "Qw=="]]) {
        expect(writes).toContainEqual({ hostId: id, params: { session_id: "same", epoch, input_id: id, data_b64: data } });
        outputs.get(id)!.onmessage({ host_id: id, event: "session.output", payload: {
          session_id: "same", epoch, seq: "1", kind: "output", data_b64: data, raw_len: 1,
        } });
      }
      expect(seen).toEqual(["local/QQ==", "mac-mini/Qg==", "ec2/Qw=="]);
      ipc.handle("bridge_connection_status", async ({ hostId }) => ({
        control_alive: true, data_alive: hostId !== "ec2",
      }));
      const statuses = await manager.statuses();
      expect(statuses.map(({ hostId, dataAlive }) => [hostId, dataAlive])).toEqual([
        ["local", true], ["mac-mini", true], ["ec2", false],
      ]);
      release();
      expect((await ec2).input_id).toBe("ec2");
    } finally {
      release();
      manager.dispose();
      local.dispose();
    }
  });

  it("adds hostId to every bridge call, labels attach, and drops foreign events", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async (args) => {
      if (args.method === "session.attach") {
        return { epoch: "epoch-1", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 };
      }
      return { ok: true };
    });
    const client = new RealDaemonClient(ipc, () => "request-id", "host-a", "macbook");
    const seen: string[] = [];
    client.events.subscribe((event) => seen.push(event.kind));
    await client.sessionAttach({ session_id: "session-1", view_id: "view-1", access: "writer" });
    ipc.emit(0, { event: "session.owner_changed", host_id: "host-b", payload: { session_id: "session-1", epoch: "e", owner_view_id: null } });
    ipc.emit(0, { event: "session.owner_changed", host_id: "host-a", payload: { session_id: "session-1", epoch: "e", owner_view_id: null } });
    expect(seen).toEqual(["session.owner_changed"]);
    expect(ipc.calls.length).toBeGreaterThan(0);
    for (const call of ipc.calls) expect(call.args?.hostId).toBe("host-a");
    expect(ipc.bridgeRpcArgs()[0].params).toMatchObject({ client_label: "macbook" });
  });
});


describe("RealDaemonClient summary RPCs", () => {
  it("falls back to the journal without repeating a handoff model call after a lost reply", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const preview = { first_seq: "4", last_seq: "7", source_pid: 42, cwd: "/work", language: "ko" } as const;
    ipc.handle("bridge_rpc", async (args) => {
      if ((args.params as { summary_for?: unknown }).summary_for) {
        throw { code: "DAEMON_UNAVAILABLE", message: "reply lost", retryable: true };
      }
      return { recent: "original log" };
    });
    const client = new RealDaemonClient(ipc);
    try {
      expect((await client.sessionHandoff("s", "3", preview)).recent).toBe("original log");
      expect(ipc.bridgeRpcArgs().map(call => call.params)).toEqual([
        { session_id: "s", after_seq: "3", summary_for: preview },
        { session_id: "s", after_seq: "3" },
      ]);
    } finally {
      client.dispose();
    }
  });

  it("maps summary methods and summary.updated events", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    const record = { session_id: "s", enabled: true, status: "idle", summary: "quiet", needs_attention: false, source_seq: "1", updated_at_ms: 1, stale: false };
    ipc.handle("bridge_rpc", async (args) => {
      if (args.method === "summary.list") return { items: [record] };
      if (args.method === "summary.config_get") return { enabled: false, interval_min: 10, max_calls_per_hour: 12 };
      return record;
    });
    const client = new RealDaemonClient(ipc);
    expect((await client.summaryList()).items).toEqual([record]);
    await client.summarySet("s", true);
    await client.summaryRunNow("s");
    const draft = { session_id: "s", epoch: "e", input_id: "draft-1", data_b64: "eA0=", expected_output_seq: "1" };
    await client.summaryDraftSend(draft);
    expect(await client.summaryConfigGet()).toMatchObject({ interval_min: 10 });
    await client.summaryConfigSet({ enabled: true, interval_min: 5, max_calls_per_hour: 3 });
    expect(ipc.calls.filter((call) => call.command === "bridge_rpc").map((call) => call.args?.method)).toEqual([
      "summary.list", "summary.set", "summary.run_now", "summary.draft_send", "summary.config_get", "summary.config_set",
    ]);
    expect(ipc.bridgeRpcArgs().find((call) => call.method === "summary.draft_send")?.params).toEqual(draft);
    const seen: string[] = [];
    client.events.subscribe((event) => { if (event.kind === "summary.updated") seen.push(event.payload.record.summary); });
    ipc.emit(0, { event: "summary.updated", payload: { record } });
    expect(seen).toEqual(["quiet"]);
  });

  it.each([
    ["reconnect", "success"],
    ["shared bridge", "success"],
    ["reconnect", "error"],
  ] as const)(
    "reports an unknown outcome after connection replacement during draft IPC (%s, late %s)", async (replacement, outcome) => {
      const ipc = new FakeIpc();
      stubLifecycle(ipc);
      const client = new RealDaemonClient(ipc);
      const draft = { session_id: "s", epoch: "old", input_id: "old", data_b64: "eA0=", expected_output_seq: "1" };
      let started!: () => void;
      const dispatched = new Promise<void>(resolve => { started = resolve; });
      let finish!: () => void;
      const reply = new Promise<void>(resolve => { finish = resolve; });
      ipc.handle("bridge_rpc", async ({ params }) => {
        started();
        await reply;
        const { input_id } = params as typeof draft;
        if (input_id === draft.input_id && outcome === "error") {
          throw { code: "BUSY", message: "old connection", retryable: true };
        }
        return { input_id, accepted_bytes: 2 };
      });
      try {
        const pending = client.summaryDraftSend(draft);
        await dispatched;
        if (replacement === "reconnect") {
          await client.reconnectTransport();
        } else {
          ipc.handle("bridge_connection_status", async () => ({ control_alive: true, data_alive: true, connection_id: "replacement" }));
          await client.transportStatus();
        }
        finish();
        await expect(pending).rejects.toMatchObject({ code: "INPUT_OUTCOME_UNKNOWN", retryable: false });
        expect(ipc.bridgeRpcArgs().map(call => call.method)).toEqual(["summary.draft_send"]);
        const fresh = { ...draft, epoch: "new", input_id: "fresh" };
        await expect(client.summaryDraftSend(fresh)).resolves.toMatchObject({ input_id: "fresh" });
        expect(ipc.bridgeRpcArgs().map(call => call.params)).toEqual([draft, fresh]);
      } finally {
        finish();
        client.dispose();
      }
    },
  );

  it("drops a reviewed draft if reconnect finishes while earlier terminal input is pending", async () => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    let release!: () => void;
    const reply = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const dispatched = new Promise<void>(resolve => { started = resolve; });
    let epoch = 0;
    ipc.handle("bridge_rpc", async ({ method, params }) => {
      if (method === "session.attach") {
        return { epoch: String(++epoch), replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 };
      }
      if (method === "session.input") {
        started();
        await reply;
      }
      return { input_id: (params as { input_id: string }).input_id, accepted_bytes: method === "session.input" ? 1 : 3 };
    });
    const client = new RealDaemonClient(ipc);
    const pipeline = new SessionPipeline({
      client, sessionId: "s", viewId: "v",
      terminal: { write: (_, done) => done?.(), resize: () => {}, onData: () => ({ dispose() {} }) },
    });
    try {
      await pipeline.attach();
      expect(pipeline.sendInput("a")).toBe(true);
      await dispatched;
      const draft = pipeline.sendReviewedDraft("ls\r", "0", () => true);
      await client.reconnectTransport();
      release();
      expect(await draft).toBe(false);
      const requests = () => ipc.bridgeRpcArgs().filter(call => call.method === "summary.draft_send");
      expect(requests()).toHaveLength(0);
      await pipeline.attach(true);
      expect(await pipeline.sendReviewedDraft("ls\r", "0", () => true)).toBe(true);
      expect(requests().map(call => call.params)).toEqual([expect.objectContaining({ epoch: "2" })]);
    } finally {
      release();
      pipeline.dispose();
      client.dispose();
    }
  });

  it.each(["already running", "starting before IPC dispatch", "observed on the shared bridge"])(
    "rejects a reviewed draft with a reconnect %s", async timing => {
      const ipc = new FakeIpc();
      stubLifecycle(ipc);
      ipc.handle("bridge_rpc", async () => ({ input_id: "fresh", accepted_bytes: 2 }));
      const client = new RealDaemonClient(ipc);
      const draft = { session_id: "s", epoch: "old", input_id: "old", data_b64: "eA0=", expected_output_seq: "1" };
      try {
        await client.systemSnapshot();
        ipc.handle("bridge_connection_status", async () => ({ control_alive: true, data_alive: true, connection_id: "replacement" }));
        const pending = timing === "observed on the shared bridge" ? client.transportStatus()
          : timing === "already running" ? client.reconnectTransport() : null;
        const send = client.summaryDraftSend(draft);
        const reconnect = pending ?? client.reconnectTransport();
        await Promise.all([reconnect, expect(send).rejects.toMatchObject({ code: "INVALID_STATE", retryable: false })]);
        const requests = () => ipc.bridgeRpcArgs().filter(call => call.method === "summary.draft_send");
        expect(requests()).toHaveLength(0);
        const fresh = { ...draft, input_id: "fresh", epoch: "new" };
        await client.summaryDraftSend(fresh);
        expect(requests().map(call => call.params)).toEqual([fresh]);
      } finally {
        client.dispose();
      }
    },
  );

  it.each([
    { code: "DAEMON_UNAVAILABLE", message: "reply lost", retryable: true },
    { code: "BUSY", message: "the program did not accept input in time", retryable: true },
  ])("never retries a reviewed draft on $code", async (failure) => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => { throw failure; });
    const client = new RealDaemonClient(ipc);
    try {
      await expect(client.summaryDraftSend({ session_id: "s", epoch: "e", input_id: "draft-1", data_b64: "eA0=", expected_output_seq: "1" }))
        .rejects.toMatchObject({ code: failure.code });
      expect(ipc.bridgeRpcArgs().filter((call) => call.method === "summary.draft_send")).toHaveLength(1);
    } finally {
      client.dispose();
    }
  });
});

it("reads automation health and diagnostics without any terminal or AI inputs", async () => {
  const ipc = new FakeIpc();
  stubLifecycle(ipc);
  ipc.handle("bridge_rpc", async () => ({ ready: false, condition: "audit_blocked" }));
  const client = new RealDaemonClient(ipc);
  await expect(client.automationHealth()).resolves.toMatchObject({ ready: false });
  await client.automationDiagnostics();
  expect(ipc.bridgeRpcArgs()).toMatchObject([
    { method: "automation.health", params: {} },
    { method: "automation.diagnostics", params: {} },
  ]);
});

it.each(["save", "validate", "compare", "approve", "publish", "rollback", "discard", "canary", "stop", "promote", "revert"] as const)(
  "never replays a version %s operation after losing its reply", async action => {
    const ipc = new FakeIpc();
    stubLifecycle(ipc);
    ipc.handle("bridge_rpc", async () => { throw { code: "BUSY", message: "lost", retryable: true }; });
    const request = { action, revision: "expected", rule_id: "id" };
    await expect(new RealDaemonClient(ipc).automationVersions(request)).rejects.toMatchObject({ code: "BUSY" });
    expect(ipc.bridgeRpcArgs()).toMatchObject([{ method: "automation.versions", params: request }]);
  },
);

it.each(["apply", "undo"] as const)("does not replay field %s when the RPC reply is lost", async action => {
  const ipc = new FakeIpc();
  stubLifecycle(ipc);
  const client = new RealDaemonClient(ipc);
  try {
    ipc.handle("bridge_rpc", async () => { throw { code: "BUSY", message: "lost", retryable: true }; });
    const request = { action, review_id: "one", session_id: "sid", rule_id: "rule", choices: [], submit: false };
    await expect(client.automationFields(request)).rejects.toMatchObject({ code: "BUSY" });
    expect(ipc.bridgeRpcArgs()).toMatchObject([{ method: "automation.fields", params: request }]);
  } finally {
    client.dispose();
  }
});

it.each(["pause", "resume"] as const)("does not replay global %s when the provider RPC reply is lost", async action => {
  const ipc = new FakeIpc();
  stubLifecycle(ipc);
  const client = new RealDaemonClient(ipc);
  try {
    ipc.handle("bridge_rpc", async () => { throw { code: "BUSY", message: "lost", retryable: true }; });
    const request = { action, revision: 4 };
    await expect(client.automationProviders(request)).rejects.toMatchObject({ code: "BUSY" });
    expect(ipc.bridgeRpcArgs()).toMatchObject([{ method: "automation.providers", params: request }]);
  } finally {
    client.dispose();
  }
});

it("does not replay a project write after a lost reply", async () => {
  const ipc = new FakeIpc();
  stubLifecycle(ipc);
  const client = new RealDaemonClient(ipc);
  try {
    ipc.handle("bridge_rpc", async () => { throw { code: "BUSY", message: "lost", retryable: true }; });
    const params = { action: "write" as const, id: "default", revision: "v1", name: "Work", upload: "once", offset: 0, data_b64: "e30=", complete: true };
    await expect(client.terminalProject(params)).rejects.toMatchObject({ code: "BUSY" });
    expect(ipc.bridgeRpcArgs()).toMatchObject([{ method: "terminal.project", params }]);
  } finally {
    client.dispose();
  }
});

it("does not replay a palette execution after a lost reply", async () => {
  const ipc = new FakeIpc();
  stubLifecycle(ipc);
  const client = new RealDaemonClient(ipc);
  try {
    ipc.handle("bridge_rpc", async () => { throw { code: "BUSY", message: "lost", retryable: true }; });
    const params = { action: "execute" as const, ticket: "once", session_id: "sid", risk_confirmed: false };
    await expect(client.terminalPalette(params)).rejects.toMatchObject({ code: "BUSY" });
    expect(ipc.bridgeRpcArgs()).toMatchObject([{ method: "terminal.palette", params }]);
  } finally {
    client.dispose();
  }
});

it.each(["approve", "cancel"] as const)("does not replay context %s after a lost response", async action => {
  const ipc = new FakeIpc();
  stubLifecycle(ipc);
  const client = new RealDaemonClient(ipc);
  try {
    ipc.handle("bridge_rpc", async () => { throw { code: "BUSY", message: "lost", retryable: true }; });
    const request = { action, ticket: "one" };
    await expect(client.automationContext(request)).rejects.toMatchObject({ code: "BUSY" });
    expect(ipc.bridgeRpcArgs()).toMatchObject([{ method: "automation.context", params: request }]);
  } finally {
    client.dispose();
  }
});
