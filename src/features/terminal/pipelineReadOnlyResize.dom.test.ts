// @vitest-environment happy-dom
/**
 * 읽기 전용 view의 크기 맞춤 — 덮개(zoom preview) 회귀.
 *
 * registry의 fit은 격자가 달라질 때 화면을 덮개로 가린 뒤 pipeline에 크기를 요청한다.
 * 다른 기기가 입력을 쥔 세션을 보기만 하는 view(관찰 중인 모바일 화면, 다른 컴퓨터가
 * 연 세션)는 PTY 크기를 바꾸지 않으므로 덮개가 기다리는 다시 그리기가 오지 않는다.
 * 요청이 덮개를 걷지 않으면 탭으로 돌아오거나 창을 조절할 때마다 옛 화면이 얼어
 * 출력이 5초 멈추거나 건드릴 때까지 그대로 있다.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { SessionOutput } from "../../generated/SessionOutput";
import type { PipelineClient } from "../daemon/client";
import { SessionPipeline } from "./pipeline";
import { TerminalRegistry, type RegistryEntry, type TerminalLike } from "./registry";

interface FakeTerminal extends TerminalLike {
  element: HTMLElement;
  cols: number;
  rows: number;
  modes: TerminalLike["modes"] & { synchronizedOutputMode: boolean };
  parser: { registerCsiHandler(): { dispose(): void } };
  _core: { _renderService: { _renderRows(): void } };
  /** 한 프레임: 가로챈 렌더 입구를 그대로 지나 xterm의 onRender를 부른다. */
  paint(): void;
}

/** xterm 표면: registry·pipeline·덮개가 쓰는 부분만, DOM 요소는 진짜(happy-dom). */
function fakeTerminal(): FakeTerminal {
  const element = document.createElement("div");
  element.innerHTML = '<div class="xterm-screen"><div>$ prompt</div></div>';
  let cols = 80;
  let rows = 24;
  const renders = new Set<() => void>();
  const renderService = { _renderRows: () => { for (const render of renders) render(); } };
  return {
    element,
    open: (dom) => { (dom as HTMLElement).appendChild(element); },
    get cols() { return cols; },
    get rows() { return rows; },
    options: { fontSize: 13 },
    modes: { synchronizedOutputMode: false },
    buffer: {
      active: {
        type: "normal", baseY: 0, viewportY: 0, cursorY: 0,
        getLine: (index: number) => (index < rows ? { isWrapped: false, translateToString: () => "$" } : undefined),
      },
    },
    refresh: () => undefined,
    reset: () => undefined,
    write: (_data, callback) => { callback?.(); },
    resize: (nextCols, nextRows) => { cols = nextCols; rows = nextRows; },
    focus: () => undefined,
    dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false,
    getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined,
    onRender: (handler: () => void) => {
      renders.add(handler);
      return { dispose: () => { renders.delete(handler); } };
    },
    parser: { registerCsiHandler: () => ({ dispose: () => undefined }) },
    _core: { _renderService: renderService },
    paint: () => renderService._renderRows(),
  };
}

function fakeClient(sessionResize: PipelineClient["sessionResize"]): PipelineClient {
  return {
    sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
    sessionInput: async () => ({ input_id: "input", accepted_bytes: 0 }),
    sessionResize,
    sessionAck: () => undefined,
  };
}

function resizeRecord(sessionId: string, seq: string, cols: number, rows: number): SessionOutput {
  return { session_id: sessionId, epoch: "epoch", seq, kind: "resize", data_b64: "", raw_len: 0, cols, rows };
}

const coverOf = (terminal: FakeTerminal): Element | null =>
  terminal.element.querySelector(".terminal-zoom-preview");

interface Opened {
  entry: RegistryEntry;
  host: HTMLDivElement;
  pipeline: SessionPipeline;
  sessionResize: Mock<() => Promise<{ resize_id: string; applied_seq: string }>>;
  terminal: FakeTerminal;
}

/** controller와 같은 연결로 세션을 연다: registry의 fit → pipeline.requestResize. */
function harness() {
  /** 이 창에 지금 들어가는 격자(창 크기) — 열린 pane이 함께 따른다. */
  const pane = { cols: 120, rows: 40 };
  const registry = new TerminalRegistry({
    createTerminal: () => fakeTerminal(),
    createFitAddon: () => ({ proposeDimensions: () => ({ ...pane }) }),
    createDom: () => document.createElement("div"),
  });
  const pipelines: SessionPipeline[] = [];
  return {
    pane,
    async open(sessionId: string): Promise<Opened> {
      const host = document.createElement("div");
      host.getBoundingClientRect = () => ({ width: 800, height: 600 }) as DOMRect;
      document.body.appendChild(host);
      const entry = registry.acquire(sessionId);
      entry.mount(host);
      const terminal = entry.terminal as FakeTerminal;
      const sessionResize = vi.fn(async () => ({ resize_id: "resize", applied_seq: "1" }));
      const pipeline = new SessionPipeline({
        client: fakeClient(sessionResize), terminal, sessionId, viewId: sessionId, uuid: () => "id",
      });
      pipelines.push(pipeline);
      registry.setFitHandler(sessionId, (dims) => pipeline.requestResize(dims.cols, dims.rows));
      await pipeline.attach();
      return { entry, host, pipeline, sessionResize, terminal };
    },
    close(): void {
      for (const pipeline of pipelines.splice(0)) pipeline.dispose();
      registry.disposeAll();
    },
  };
}

/** 다른 탭으로 떠난 뒤 창이 줄어들고 돌아온다 — mount가 다시 fit한다. */
function returnAfterWindowShrank(session: Opened, pane: { cols: number; rows: number }): void {
  session.entry.unmount();
  pane.cols = 100;
  pane.rows = 30;
  session.entry.mount(session.host);
}

describe("읽기 전용 view의 크기 맞춤", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    document.body.replaceChildren();
    vi.useRealTimers();
  });

  it("탭으로 돌아온 읽기 전용 view는 덮개에 얼지 않고 PTY 크기는 건드리지 않는다", async () => {
    const app = harness();
    const session = await app.open("view");
    // 다른 기기가 입력을 쥐고 있다 — 이 창은 보기만 한다.
    session.pipeline.setReadOnly(true);
    returnAfterWindowShrank(session, app.pane);

    expect(coverOf(session.terminal)).toBeNull();
    expect(session.sessionResize).not.toHaveBeenCalled();
    expect(session.terminal.cols).toBe(120);

    // 미뤄 둔 크기는 입력 권한이 돌아올 때 보낸다.
    session.pipeline.setReadOnly(false);
    expect(session.sessionResize).toHaveBeenCalledWith(expect.objectContaining({ cols: 100, rows: 30 }));
    app.close();
  });

  it("쓸 수 있는 view는 여전히 덮었다가 요청한 격자가 적용되면 드러난다", async () => {
    const app = harness();
    const session = await app.open("view");
    returnAfterWindowShrank(session, app.pane);
    expect(coverOf(session.terminal)).not.toBeNull();
    expect(session.sessionResize).toHaveBeenCalledWith(expect.objectContaining({ cols: 100, rows: 30 }));

    // 데몬이 크기를 바꾸고 저널에 기록한다 — 프로그램은 SIGWINCH에 답하지 않는다.
    await vi.advanceTimersByTimeAsync(0);
    session.pipeline.handleOutput(resizeRecord("view", "1", 100, 30));
    expect(session.terminal.cols).toBe(100);
    expect(coverOf(session.terminal)).not.toBeNull();
    vi.advanceTimersByTime(100);
    session.terminal.paint();
    expect(coverOf(session.terminal)).toBeNull();
    app.close();
  });

  it("읽기 전용 pane이 옆에 있어도 쓸 수 있는 pane은 준비되는 대로 드러난다", async () => {
    const app = harness();
    const observer = await app.open("observer");
    const writer = await app.open("writer");
    observer.pipeline.setReadOnly(true);
    // 창을 줄이면 두 pane이 같은 프레임에 맞춰진다.
    for (const session of [observer, writer]) returnAfterWindowShrank(session, app.pane);
    expect(coverOf(observer.terminal)).toBeNull();

    await vi.advanceTimersByTimeAsync(0);
    writer.pipeline.handleOutput(resizeRecord("writer", "1", 100, 30));
    vi.advanceTimersByTime(100);
    writer.terminal.paint();
    // 함께 드러내기 그룹에 읽기 전용 pane이 남아 120ms를 더 기다리지 않는다.
    expect(coverOf(writer.terminal)).toBeNull();
    app.close();
  });
});
