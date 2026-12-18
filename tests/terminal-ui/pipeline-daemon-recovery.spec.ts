import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcAdapter } from "../../src/features/bridge/ipc";
import type { PipelineCallbacks, SessionPipeline } from "../../src/features/terminal/pipeline";
import { createServer } from "vite";
import { rpc, startTestDaemon } from "./daemonRpc";

// Keep the control hello and its paired data socket alive across multiple RPCs.
// The one-shot rpc() helper is only suitable for startup and workload launch.
function wire(endpoint: string, event: (frame: unknown) => void) {
  const socket = createConnection(endpoint);
  const replies = new Map<string, { resolve(value: unknown): void; reject(error: unknown): void }>();
  let bytes = Buffer.alloc(0);
  socket.on("data", chunk => {
    bytes = Buffer.concat([bytes, chunk]);
    while (bytes.length >= 4 && bytes.length >= 4 + bytes.readUInt32LE()) {
      const end = 4 + bytes.readUInt32LE();
      const frame = JSON.parse(bytes.subarray(4, end).toString());
      bytes = bytes.subarray(end);
      if (frame.event) event(frame);
      const reply = replies.get(frame.id);
      if (!reply) continue;
      replies.delete(frame.id);
      if (frame.error) reply.reject(frame.error);
      else reply.resolve(frame.result);
    }
  });
  const fail = (error: Error) => {
    for (const reply of replies.values()) reply.reject(error);
    replies.clear();
  };
  socket.on("error", fail);
  socket.on("close", () => fail(new Error("daemon connection closed")));
  function send(id: string, method: string, params: unknown) {
    const body = Buffer.from(JSON.stringify({ v: 1, id, method, params }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    socket.write(Buffer.concat([header, body]));
  }
  return {
    close: () => socket.destroy(),
    send,
    request(method: string, params: unknown) {
      return new Promise<unknown>((resolve, reject) => {
        if (socket.destroyed) return reject(new Error("closed socket"));
        const id = randomUUID();
        replies.set(id, { resolve, reject });
        send(id, method, params);
      });
    },
  };
}

// Replace only the webview IPC boundary. No daemon credentials enter a page.
function bridge(dir: string) {
  const runtime = async (name: string) => (await readFile(join(dir, "runtime", name), "utf8")).trim();
  let endpoint: string;
  type Channel = { id: number; emit(frame: unknown): void };
  let control: ReturnType<typeof wire>, data: ReturnType<typeof wire>;
  let events: Channel | undefined, output: Channel | undefined;
  let dataToken: string;
  let channelId = 0;
  const subscriptions: number[] = [];
  const inputs: string[] = [];
  const drafts: Draft[] = [];
  function disconnect() {
    control?.close();
    data?.close();
    events = output = undefined;
  }
  const ipc: IpcAdapter = {
    channel: emit => ({ id: ++channelId, emit }),
    async invoke<T>(command: string, args = {} as Record<string, unknown>): Promise<T> {
      switch (command) {
        case "bridge_connect": {
          // A replacement daemon can publish a different socket and token.
          endpoint = await runtime("endpoint");
          const token = await runtime("token");
          control = wire(endpoint, frame => events?.emit(frame));
          const hello = await control.request("hello", { client_id: randomUUID(), token, role: "control" }) as {
            connection_id: string; data_token: string;
          };
          dataToken = hello.data_token;
          return { connection_id: hello.connection_id } as T;
        }
        case "bridge_open_data":
          data = wire(endpoint, frame => output?.emit(frame));
          await data.request("hello", { client_id: randomUUID(), token: dataToken, role: "data" });
          break;
        case "bridge_subscribe_events": events = args.onEvent as Channel; break;
        case "bridge_subscribe_session":
          output = args.onOutput as Channel;
          subscriptions.push(output.id);
          break;
        case "bridge_rpc":
          if (args.method === "summary.draft_send") drafts.push(args.params as Draft);
          if (args.method === "session.input") inputs.push((args.params as { epoch: string }).epoch);
          return await control.request(String(args.method), args.params) as T;
        case "bridge_ack":
          data.send(randomUUID(), "session.ack", {
            session_id: args.sessionId, epoch: args.epoch, through_seq: args.throughSeq,
          });
          break;
        case "bridge_disconnect": disconnect(); break;
        default: throw new Error("Unexpected bridge command: " + command);
      }
      return undefined as T;
    },
  };
  // Harness probes use the same writer connection but are not UI RPCs.
  const replay = (draft: Draft) => control.request("summary.draft_send", draft);
  const finish = (draft: Draft) => control.request("session.input", {
    session_id: draft.session_id, epoch: draft.epoch, input_id: randomUUID(),
    data_b64: Buffer.from("end\r").toString("base64"),
  });
  return { ipc, inputs, drafts, subscriptions, disconnect, replay, finish };
}

type Client = import("../../src/features/bridge/realClient").RealDaemonClient;
type Draft = import("../../src/generated/SummaryDraftSendParams").SummaryDraftSendParams;

type TerminalFixture = {
  client: Client;
  adapter: ReturnType<typeof bridge>;
  launch: Awaited<ReturnType<Client["workloadLaunch"]>>;
  dir: string;
  vite: Awaited<ReturnType<typeof createServer>>;
  restart(): Promise<void>;
};

async function withTerminal(run: (fixture: TerminalFixture) => Promise<void>) {
  test.skip(!process.env.IYAGI_TEST_DAEMON || process.platform === "win32", "requires isolated daemon and POSIX shell");
  // App modules depend on import.meta.env. Transform them in Node without a listener or watcher.
  const vite = await createServer({ configFile: false, server: { middlewareMode: true, watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true } });
  const dir = await mkdtemp(join(tmpdir(), "iyagi-pipe-"));
  let daemon = startTestDaemon(dir);
  let closed = once(daemon, "close");
  try {
    const { RealDaemonClient } = await vite.ssrLoadModule("/src/features/bridge/realClient.ts") as typeof import("../../src/features/bridge/realClient");
    const waitReady = () => expect.poll(async () => {
      if (daemon.exitCode !== null || daemon.signalCode !== null) throw new Error("daemon exited during startup");
      try { return !!(await rpc(dir, "system.snapshot", {})).result; }
      catch (error) {
        if (["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
        throw error;
      }
    }, { timeout: 15000 }).toBe(true);
    const restart = async () => {
      const previousPid = daemon.pid;
      expect(daemon.kill("SIGKILL")).toBe(true);
      await closed;
      expect(daemon.signalCode).toBe("SIGKILL");
      daemon = startTestDaemon(dir);
      closed = once(daemon, "close");
      await waitReady();
      expect(daemon.pid).not.toBe(previousPid);
    };
    await waitReady();
    const launch = await rpc(dir, "workload.launch", {
      request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: "/bin/sh",
      argv: ["-c", 'stty -echo && : >received && echo READY; while IFS= read -r line; do echo "$line" >>received; echo "seen:$line"; [ "$line" = end ] && break; done'],
      env_overrides: { ENV: "/dev/null" }, mode: "shell", cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
    });
    expect(launch.error).toBeUndefined();
    const adapter = bridge(dir);
    const client = new RealDaemonClient(adapter.ipc, randomUUID);
    try {
      await run({ client, adapter, launch: launch.result, dir, vite, restart });
    } finally {
      client.dispose();
      adapter.disconnect();
    }
  } finally {
    daemon.kill();
    await closed;
    await rm(dir, { recursive: true, force: true });
    await vite.close();
  }
}

async function withAttachedPipeline(
  { client, adapter, launch, vite }: TerminalFixture,
  run: (pipeline: SessionPipeline, screen: { text: string }, epoch: string) => Promise<void>,
  callbacks: PipelineCallbacks = {},
) {
  const { SessionPipeline } = await vite.ssrLoadModule("/src/features/terminal/pipeline.ts") as typeof import("../../src/features/terminal/pipeline");
  const screen = { text: "" };
  const pipeline = new SessionPipeline({
    client, sessionId: launch.session_id!, viewId: randomUUID(), uuid: randomUUID,
    terminal: {
      reset() { screen.text = ""; }, resize() {}, onData: () => ({ dispose() {} }),
      write(bytes, done) { screen.text += Buffer.from(bytes).toString(); done?.(); },
    },
  }, callbacks);
  const sub = client.events.subscribe(event => {
    if (event.kind === "session.output") pipeline.handleOutput(event.payload);
  });
  try {
    const first = await pipeline.attach();
    await expect.poll(() => screen.text).toContain("READY");
    expect(adapter.subscriptions).toHaveLength(1);
    await run(pipeline, screen, first.epoch);
  } finally {
    sub.dispose();
    pipeline.dispose();
  }
}

test("실제 데몬 재연결 후 출력을 다시 구독하고 보류한 입력을 한 번만 전달한다", async () => {
  await withTerminal(async fixture => {
    const { client, adapter } = fixture;
    await withAttachedPipeline(fixture, async (pipeline, screen, epoch) => {
      adapter.disconnect();
      pipeline.holdInputUntilAttach();
      expect(await pipeline.sendLargeInput("once\r")).toBe(true);
      expect(adapter.inputs).toEqual([]);
      await client.reconnectTransport();
      screen.text = "";
      const second = await pipeline.attach(true);
      expect(second.epoch).not.toBe(epoch);
      expect(adapter.subscriptions).toHaveLength(2);
      expect(new Set(adapter.subscriptions).size).toBe(2);
      await expect.poll(() => screen.text).toMatch(/READY[\s\S]*seen:once/);
      expect(pipeline.currentMode).toBe("live");
      expect(adapter.inputs).toEqual([second.epoch]);
      // A second line is a PTY barrier for any duplicate of the held line.
      expect(await pipeline.sendLargeInput("end\r")).toBe(true);
      await expect.poll(() => screen.text).toContain("seen:end");
      expect(screen.text.match(/seen:once/g)).toHaveLength(1);
      expect(adapter.inputs).toEqual([second.epoch, second.epoch]);
    });
  });
});

test("실행 중인 데몬을 종료하고 다시 시작하면 같은 세션의 출력을 복구하고 대기 입력을 폐기한다", async () => {
  await withTerminal(async fixture => {
    const { client, adapter, restart } = fixture;
    const discarded: string[] = [];
    await withAttachedPipeline(fixture, async (pipeline, screen, epoch) => {
      const marker = randomUUID();
      expect(await pipeline.sendLargeInput(marker + "\r")).toBe(true);
      await expect.poll(() => screen.text).toMatch(new RegExp(`seen:${marker}\\r?\\n`));
      const original = screen.text;

      await restart();
      pipeline.holdInputUntilAttach();
      expect(await pipeline.sendLargeInput("held\r")).toBe(true);
      expect(discarded).toEqual([]);
      screen.text = "";
      await client.reconnectTransport();
      const restored = await pipeline.attach(true);
      expect(restored.epoch).not.toBe(epoch);
      expect(restored.exited).toBe(true);
      expect(new Set(adapter.subscriptions).size).toBe(2);
      await expect.poll(() => pipeline.currentMode).toBe("exited");
      expect(screen.text).toBe(original);
      expect(discarded).toEqual(["exited"]);
      expect(pipeline.sendInput("late\r")).toBe(false);
      expect(adapter.inputs).toEqual([epoch]);
      const snapshot = await client.systemSnapshot();
      expect(snapshot.workloads.some(w => w.state === "RUNNING")).toBe(false);
    }, { onPendingInputDiscarded: reason => discarded.push(reason) });
  });
});

test("모바일 요약은 명시적 전송만 PTY에 한 번 쓰고 출력 변경 후에는 거절한다", async ({ page }) => {
  await withTerminal(async ({ client, adapter, launch, dir }) => {
    const session = launch.session_id!;
    const workload = (await client.systemSnapshot()).workloads.find(w => w.session_id === session)!;
    expect(workload).toBeDefined();
    const received = () => readFile(join(dir, "received"), "utf8");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
    });
    await page.goto("/");
    const open = page.locator(".mobile-host-card button.primary").first();
    await expect(open).toBeVisible();

    // Only expose session operations for the fixed read loop. Launch and credentials stay in Node.
    const methods = ["sessionAttach", "sessionDetach", "sessionTakeControl", "sessionResize",
      "sessionAck", "sessionInput", "summaryDraftSend"] as const;
    const outcomes: unknown[] = [];
    type Method = typeof methods[number];
    type Params = Parameters<Client[Method]>[0];
    await page.exposeFunction("ptyCall", async (method: Method, params: Params) => {
      if (!methods.includes(method) || params.session_id !== session) throw new Error("Unexpected session operation");
      try {
        const call = client[method].bind(client) as (arg: Params) => unknown;
        const result = await call(params);
        if (method === "summaryDraftSend") outcomes.push(result);
        return { result };
      } catch (error) {
        const { code, message, details } = error as { code: string; message: string; details: unknown };
        if (method === "summaryDraftSend") outcomes.push({ code, details });
        return { error: { code, message, details } };
      }
    });
    await page.evaluate(({ methods, launch, workload }) => {
      const mock = window.__mockDaemon!.client;
      mock.workloadLaunch = async () => launch;
      const snapshot = mock.systemSnapshot.bind(mock);
      mock.systemSnapshot = async () => ({ ...await snapshot(), workloads: [workload] });
      for (const method of methods) {
        Object.assign(mock, { [method]: async (params: unknown) => {
          const { result, error } = await (window as unknown as {
            ptyCall(name: string, params: unknown): Promise<{ result: unknown; error?: { message: string } }>;
          }).ptyCall(method, params);
          if (error) throw Object.assign(new Error(error.message), error);
          return result;
        } });
      }
    }, { methods, launch, workload });

    let screen = "";
    let sourceSeq = "";
    let delivery = Promise.resolve();
    const sub = client.events.subscribe(event => {
      if (event.kind !== "session.output" && event.kind !== "session.resize_applied") return;
      if (event.kind === "session.output" && event.payload.kind === "output") {
        screen += Buffer.from(event.payload.data_b64!, "base64").toString();
        if (!sourceSeq && screen.includes("READY")) sourceSeq = String(event.payload.seq);
      }
      delivery = delivery.then(() => page.evaluate(frame => {
        const mock = window.__mockDaemon!.client as unknown as { emit(value: unknown): void; flush(): void };
        mock.emit(frame);
        mock.flush();
      }, event));
    });
    try {
      await open.click();
      const editor = page.locator(".mobile-input textarea");
      await expect(editor).toBeEnabled();
      await expect.poll(() => sourceSeq).not.toBe("");
      await page.evaluate(({ session, sourceSeq }) => {
        window.__mockDaemon!.client.summaryList = async () => ({ items: [{
          session_id: session, enabled: true, status: "working", summary: "review", needs_attention: false,
          suggested_input: "suggested", source_seq: sourceSeq, updated_at_ms: 1, stale: false,
        }] });
      }, { session, sourceSeq });
      const insert = async () => {
        await page.getByRole("button", { name: "호스트 홈으로" }).click();
        await page.getByRole("button", { name: "입력창에 넣기" }).click();
        const take = page.getByRole("button", { name: "입력 가져오기" });
        if (await take.isVisible()) await take.click();
        await expect(editor).toHaveValue("suggested");
      };
      await insert();
      await editor.fill("reviewed");
      expect(adapter.inputs).toEqual([]);
      expect(adapter.drafts).toEqual([]);
      expect(await received()).toBe("");

      const send = page.getByRole("button", { name: "전송", exact: true });
      await send.click();
      await expect.poll(() => outcomes).toHaveLength(1);
      await expect(editor).toHaveValue("");
      await expect.poll(() => screen).toContain("seen:reviewed");
      expect(adapter.drafts).toHaveLength(1);
      const first = adapter.drafts[0];
      expect(first).toMatchObject({ session_id: session, expected_output_seq: sourceSeq,
        data_b64: Buffer.from("reviewed\r").toString("base64") });
      expect(outcomes).toEqual([expect.objectContaining({ accepted_bytes: 9, queued: false })]);
      // Simulate a lost reply by repeating the same ID from Node, before releasing writer ownership.
      expect(await adapter.replay(first)).toEqual(outcomes[0]);

      await insert();
      await send.click();
      await expect(page.locator(".mobile-error")).toContainText("검토한 뒤 터미널에 새 출력이 생겨 보내지 않았습니다");
      await expect(editor).toHaveValue("suggested");
      expect(outcomes[1]).toMatchObject({ code: "INVALID_STATE", details: { reason_code: "OUTPUT_CHANGED" } });
      expect(adapter.drafts).toHaveLength(2);
      const stale = adapter.drafts[1];
      expect(stale.input_id).not.toBe(first.input_id);
      expect(stale.expected_output_seq).toBe(sourceSeq);
      expect(adapter.inputs).toEqual([]);
      // Drain the PTY through a known final line so late duplicates cannot escape the assertion.
      await adapter.finish(stale);
      await expect.poll(received).toBe("reviewed\nend\n");
      expect(adapter.inputs).toEqual([]);
      expect(adapter.drafts).toHaveLength(2);
    } finally {
      sub.dispose();
      await delivery;
    }
  });
});
