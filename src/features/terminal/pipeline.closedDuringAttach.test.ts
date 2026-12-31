/**
 * attach가 끝나기 전에 닫힌 터미널이 데몬과 브리지에 남기는 것.
 *
 * 실제 클라이언트는 `session.attach`를 보내기 전에 연결과 출력 채널 등록을 기다린다. 그 사이에 창을 닫으면 닫는 쪽의
 * 채널 해제와 `session.detach`가 먼저 나가고 attach가 뒤따라 붙는다: 닫힌 창의 view(세션당 자리 수가 정해져 있다)와
 * 출력 채널이 연결이 끊길 때까지 남는다. 터미널을 계속 실행해 둔 채 창만 닫으면 그 세션에 남는다.
 *
 * 클라이언트는 실제 RealDaemonClient이고, 그 아래의 브리지만 가짜다. 실제 앱이나 데몬은 쓰지 않는다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IpcAdapter } from "../bridge/ipc";
import { RealDaemonClient } from "../bridge/realClient";
import { MockDaemonClient } from "../daemon/mockClient";
import { usePreferences } from "../../store/preferences";
import { useWorkbenchStore, type PaneMeta, type WorkbenchState } from "../../store/workbenchStore";
import { SessionPipeline } from "./pipeline";
import { TerminalRegistry, type RegistryDom, type TerminalLike } from "./registry";
import { SessionController } from "./sessionController";

const VIEW = { session_id: "session", view_id: "view" };

/** 브리지와 데몬이 view마다 쥐고 있는 것만 흉내 낸다: 출력 채널 표와 붙은 view. */
class Bridge implements IpcAdapter {
  /** view → 채널 id. 다시 등록하면 갈아 끼우고, 해제는 같은 채널일 때만 지운다(브리지의 계약). */
  readonly channels = new Map<string, number>();
  /** 데몬에 붙어 있는 view. */
  readonly views = new Set<string>();
  /** 페이지를 떠난 순서. */
  readonly sent: string[] = [];
  /** attach를 거절한다(세션이 이미 끝났다). */
  attachFails = false;
  private nextChannel = 0;

  async invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    const view = `${String(args.sessionId)}/${String(args.viewId)}`;
    if (command === "bridge_connect") {
      return { daemon_id: "d", protocol: 1, connection_id: "00000000-0000-4000-8000-000000000001", data_token: "t", capabilities: { platform: "test" } } as T;
    }
    if (command === "bridge_connection_status") return { control_alive: true, data_alive: true } as T;
    if (command === "bridge_subscribe_session") {
      this.sent.push("subscribe");
      this.channels.set(view, (args.onOutput as { id: number }).id);
    } else if (command === "bridge_unsubscribe_session") {
      this.sent.push("unsubscribe");
      if (this.channels.get(view) === args.channelId) this.channels.delete(view);
    } else if (command === "bridge_rpc") {
      const params = args.params as { session_id: string; view_id: string };
      const target = `${params.session_id}/${params.view_id}`;
      if (args.method === "session.attach") {
        this.sent.push("attach");
        if (this.attachFails) throw { code: "INVALID_STATE", message: "session exited", retryable: false };
        this.views.add(target);
        return { epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 } as T;
      }
      if (args.method === "session.detach") {
        this.sent.push("detach");
        this.views.delete(target);
        return { detached: true } as T;
      }
    }
    return null as T;
  }

  channel(): { id: number } {
    return { id: ++this.nextChannel };
  }
}

const terminal = () => ({
  write: (_data: unknown, callback?: () => void) => callback?.(),
  reset() {}, resize() {}, clear() {},
  onData: () => ({ dispose() {} }),
  cols: 80, rows: 24, options: {}, buffer: { active: {} }, modes: {},
});

function pipelineOn(client: RealDaemonClient, sessionId = VIEW.session_id, viewId = VIEW.view_id): SessionPipeline {
  return new SessionPipeline({ client, terminal: terminal() as never, sessionId, viewId, outputCoalesceMs: 0 });
}

/** 창을 닫는 쪽이 하는 일(SessionController.closePaneOnce, MobileTerminal의 정리). */
function close(pipeline: SessionPipeline, client: RealDaemonClient): void {
  pipeline.dispose();
  client.sessionUnsubscribe(VIEW);
  void client.sessionDetach(VIEW).catch(() => undefined);
}

const turns = async (count: number) => { for (let i = 0; i < count; i++) await Promise.resolve(); };

describe("attach가 끝나기 전에 닫힌 pipeline", () => {
  let bridge: Bridge;
  let client: RealDaemonClient;
  beforeEach(() => {
    bridge = new Bridge();
    client = new RealDaemonClient(bridge);
  });
  afterEach(() => client.dispose());

  it.each([
    ["연결을 기다리는 중", false, 0],
    ["attach를 시작한 바로 그 차례", true, 0],
    ["출력 채널을 등록하는 중", true, 2],
    ["attach를 보낸 뒤 응답을 기다리는 중", true, 8],
  ])("%s에 닫아도 데몬에 붙은 view와 브리지의 출력 채널이 남지 않는다", async (_when, connected, turnsBeforeClose) => {
    if (connected) await client.sessionDetach(VIEW);
    bridge.sent.length = 0;
    const pipeline = pipelineOn(client);
    const attached = pipeline.attach(false, null);
    await turns(turnsBeforeClose);

    close(pipeline, client);
    await attached;
    await turns(50);

    // attach가 나갔다는 것부터 확인한다: 나가지 않았다면 남을 것도 없어 아래가 헛되이 통과한다.
    expect(bridge.sent).toContain("attach");
    expect([...bridge.views]).toEqual([]);
    expect([...bridge.channels]).toEqual([]);
  });

  it("닫은 뒤 attach가 거절돼도(세션이 이미 끝났다) 등록해 둔 출력 채널을 놓는다", async () => {
    bridge.attachFails = true;
    const pipeline = pipelineOn(client);
    const attached = pipeline.attach(false, null).catch(() => undefined);

    close(pipeline, client);
    await attached;
    await turns(50);

    expect(bridge.sent).toContain("attach");
    expect([...bridge.channels]).toEqual([]);
  });

  it("같은 view를 새 pipeline이 다시 붙이는 중이면 그 연결을 떼지 않는다", async () => {
    const first = pipelineOn(client);
    const firstAttach = first.attach(false, null);
    close(first, client);
    // 컨트롤러를 다시 만들 때처럼, 저장된 같은 view로 곧바로 다시 붙는다.
    const second = pipelineOn(client);
    const secondAttach = second.attach(false, null);
    await Promise.all([firstAttach, secondAttach]);
    await turns(50);

    expect([...bridge.views]).toEqual(["session/view"]);
    expect(bridge.channels.size).toBe(1);

    close(second, client);
    await turns(50);
    expect([...bridge.views]).toEqual([]);
    expect([...bridge.channels]).toEqual([]);
  });

  it("새 pipeline이 먼저 붙기 시작한 뒤에 옛 pipeline을 버려도 새 연결을 떼지 않는다", async () => {
    const first = pipelineOn(client);
    const firstAttach = first.attach(false, null);
    const second = pipelineOn(client);
    const secondAttach = second.attach(false, null);
    first.dispose();
    await Promise.all([firstAttach, secondAttach]);
    await turns(50);

    expect([...bridge.views]).toEqual(["session/view"]);
    expect(bridge.channels.size).toBe(1);
    expect(bridge.sent).not.toContain("detach");
    second.dispose();
  });

  it("같은 창에서 새 세션이 붙는 중이어도(새 셸로 다시 시작) 닫힌 옛 세션의 view는 놓는다", async () => {
    const old = pipelineOn(client, "old-session");
    const oldAttach = old.attach(false, null);
    old.dispose();
    const fresh = pipelineOn(client);
    await Promise.all([oldAttach, fresh.attach(false, null)]);
    await turns(50);

    expect([...bridge.views]).toEqual(["session/view"]);
    expect([...bridge.channels.keys()]).toEqual(["session/view"]);
    fresh.dispose();
  });

  it("같은 세션을 다른 창이 보고 있어도 닫힌 창의 view는 놓는다", async () => {
    const other = pipelineOn(client, VIEW.session_id, "other-view");
    await other.attach(false, null);
    const pipeline = pipelineOn(client);
    const attached = pipeline.attach(false, null);

    close(pipeline, client);
    await attached;
    await turns(50);

    expect([...bridge.views]).toEqual(["session/other-view"]);
    expect([...bridge.channels.keys()]).toEqual(["session/other-view"]);
    other.dispose();
  });

  it("닫지 않은 pipeline은 붙은 채로 둔다", async () => {
    const pipeline = pipelineOn(client);
    await pipeline.attach(false, null);
    await turns(50);

    expect([...bridge.views]).toEqual(["session/view"]);
    expect(bridge.channels.size).toBe(1);
    expect(bridge.sent).not.toContain("detach");
    expect(bridge.sent).not.toContain("unsubscribe");
    pipeline.dispose();
  });
});

describe("창만 닫기(계속 실행)", () => {
  class FakeTerminal implements TerminalLike {
    open(): void {}
    write(_data: Uint8Array | string, callback?: () => void): void { if (callback) queueMicrotask(callback); }
    clear(): void {}
    resize(): void {}
    dispose(): void {}
    onData(): { dispose(): void } { return { dispose: () => undefined }; }
    hasSelection(): boolean { return false; }
    getSelection(): string { return ""; }
    attachCustomKeyEventHandler(): void {}
    loadAddon(): void {}
    element: unknown = null;
    modes = { bracketedPasteMode: false };
  }
  const panes = (): PaneMeta[] => Object.values(useWorkbenchStore.getState().panes);

  beforeEach(() => {
    vi.useFakeTimers();
    useWorkbenchStore.setState({
      tabs: [], activeTabId: null, focusedLeafId: null, panes: {}, workloads: [], queue: [], host: null, revision: 0, workloadMemory: {}, modal: null, toast: null,
    } as Partial<WorkbenchState>);
    usePreferences.setState({ terminateOnClose: false });
  });
  afterEach(() => vi.useRealTimers());

  it("attach가 아직 나가지 않은 창을 닫으면, 계속 실행되는 세션에 그 창의 view가 남지 않는다", async () => {
    let n = 0;
    const daemon = new MockDaemonClient({ schedule: (fn) => fn(), resourceIntervalMs: 0, uuid: () => `u${++n}` });
    // 실제 클라이언트처럼 attach를 보내기 전에 한 번 기다린다(연결·출력 채널 등록).
    const attach = daemon.sessionAttach.bind(daemon);
    let send: (() => void) | null = null;
    daemon.sessionAttach = async (params) => {
      await new Promise<void>((resolve) => { send = resolve; });
      return attach(params);
    };
    const controller = new SessionController({
      client: daemon,
      registry: new TerminalRegistry({
        createTerminal: () => new FakeTerminal(),
        createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom,
      }),
      platform: "darwin",
    });
    controller.start();
    try {
      controller.newTerminal();
      await vi.waitFor(() => expect(send).not.toBeNull());
      const pane = panes()[0];
      const sessionId = pane.sessionId!;

      await controller.closePane(pane.leafId, false);
      expect(panes()).toEqual([]);
      send!();
      await vi.advanceTimersByTimeAsync(1000);

      // 세션은 살아 있고, 닫힌 창은 거기서 빠졌다: 다시 붙이면 입력 권한과 view 자리가 비어 있다.
      const reattached = await attach({ session_id: sessionId, view_id: "another-window", access: "reader" });
      expect(reattached.exited).toBeFalsy();
      expect(reattached.owner_view_id ?? null).toBeNull();
    } finally {
      controller.dispose();
      daemon.dispose();
    }
  });
});
