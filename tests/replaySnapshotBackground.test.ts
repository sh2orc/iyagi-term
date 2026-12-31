/**
 * 뒤에서 뜨는 화면 스냅샷(SessionController + MockDaemonClient): 숨긴 탭, 숨은 창, 주기 점검.
 * 종료 절차를 지나지 못하고 끝난 실행(강제 종료·충돌·전원)의 다음 시작이 기댈 수 있는 것은 이 셋이 저장한
 * 화면뿐이다. replaySnapshotRestore.test.ts는 종료 때 저장한 화면의 복원만, replaySnapshotBudget.test.ts는
 * 떴는지만 본다 — 여기서는 이 셋이 저장한 화면에서 다음 실행이 시작하는지를 본다.
 *
 * 저장소는 실제 IndexedDB 저장소(메모리 엔진)이고, 화면은 그 터미널에 쓴 글 전체다: 되살린 화면이 끝난
 * 실행의 마지막 화면과 같으면 출력이 빠지지도 두 번 들어가지도 않았다.
 */

import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockDaemonClient } from "../src/features/daemon/mockClient";
import { TerminalRegistry, type MountPoint, type RegistryDom, type TerminalLike } from "../src/features/terminal/registry";
import { SessionController } from "../src/features/terminal/sessionController";
import { createIndexedDbSnapshotStore, type ReplaySnapshot } from "../src/features/terminal/replaySnapshot";
import { useWorkbenchStore, type PaneMeta, type WorkbenchState } from "../src/store/workbenchStore";
import { usePreferences } from "../src/store/preferences";
import { decodeWorkspace, encodeWorkspace } from "../src/store/workspaceStorage";

class ScreenTerminal implements TerminalLike {
  /** 이 터미널에 쓴 글 전체 = 화면. */
  screen = "";
  open(): void {}
  write(data: Uint8Array | string, callback?: () => void): void {
    this.screen += typeof data === "string" ? data : new TextDecoder().decode(data);
    if (callback) queueMicrotask(() => callback());
  }
  clear(): void {
    this.screen = "";
  }
  resize(): void {}
  dispose(): void {}
  onData(): { dispose(): void } {
    return { dispose: () => undefined };
  }
  hasSelection(): boolean {
    return false;
  }
  getSelection(): string {
    return "";
  }
  attachCustomKeyEventHandler(): void {}
  loadAddon(): void {}
  element: unknown = null;
  modes = { bracketedPasteMode: false };
}

const encode = (text: string) => new TextEncoder().encode(text);
const panes = (): PaneMeta[] => Object.values(useWorkbenchStore.getState().panes);

function resetStore(): void {
  useWorkbenchStore.setState({
    tabs: [],
    activeTabId: null,
    focusedLeafId: null,
    panes: {},
    workloads: [],
    queue: [],
    host: null,
    revision: 0,
    workloadMemory: {},
    modal: null,
    toast: null,
  } as Partial<WorkbenchState>);
}

/** 창을 숨기거나 보인다(시험마다 새 창). */
let setWindowHidden: (hidden: boolean) => void;

/** 창의 표시 상태(document.hidden과 visibilitychange). */
function appWindow() {
  const listeners = new Set<() => void>();
  const fake = {
    hidden: false,
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  };
  vi.stubGlobal("document", fake);
  return (hidden: boolean) => {
    fake.hidden = hidden;
    for (const listener of [...listeners]) listener();
  };
}

/** 한 번의 앱 실행. `disk`와 `daemon`은 실행보다 오래 산다. */
function launch(daemon: MockDaemonClient, disk: IDBFactory) {
  const terminals: ScreenTerminal[] = [];
  const registry = new TerminalRegistry({
    createTerminal: () => {
      const terminal = new ScreenTerminal();
      terminals.push(terminal);
      return terminal;
    },
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom,
  });
  const store = createIndexedDbSnapshotStore(disk);
  const saves: ReplaySnapshot[] = [];
  const controller = new SessionController({
    client: daemon,
    registry,
    platform: "darwin",
    replaySnapshots: { ...store, save: (snapshot) => { saves.push(snapshot); return store.save(snapshot); } },
    serializeTerminal: (terminal) => ({ data: (terminal as ScreenTerminal).screen, cols: 80, rows: 24 }),
  });
  controller.start();
  return { controller, registry, terminals, saves };
}
type App = ReturnType<typeof launch>;

async function liveTerminal(app: App): Promise<PaneMeta> {
  app.controller.newTerminal();
  await vi.waitFor(() => expect(panes()[0]?.phase).toBe("live"));
  return panes()[0];
}

/** 프로그램이 출력하고 화면에 반영된다(숨은 pane의 표시 묶음 300 ms보다 길게 기다린다). */
async function output(daemon: MockDaemonClient, pane: PaneMeta, text: string): Promise<void> {
  daemon.emitProgramOutput(pane.sessionId!, encode(text));
  await vi.advanceTimersByTimeAsync(400);
}

/** pane이 든 탭을 보였다가 숨긴다(다른 탭으로 옮겼다). */
function hideTab(app: App, pane: PaneMeta): void {
  const host = {
    appendChild: (node: RegistryDom) => { node.parentElement = host as never; },
    getBoundingClientRect: () => ({ width: 800, height: 600 }),
  } as unknown as MountPoint;
  const entry = app.registry.get(pane.viewId)!;
  entry.mount(host);
  entry.unmount(host);
}

/**
 * 종료 절차 없이 끝난 실행의 다음 실행. 넘어가는 것은 저장된 배치와 디스크의 스냅샷뿐이다(데몬과 PTY는 산다).
 * `whileClosed`는 앱이 꺼져 있는 사이에 일어나는 일이다.
 */
async function nextRunAfterAbnormalEnd(
  app: App,
  daemon: MockDaemonClient,
  disk: IDBFactory,
  whileClosed: () => void = () => undefined,
): Promise<App> {
  const layout = encodeWorkspace(useWorkbenchStore.getState());
  const savedBefore = app.saves.length;
  app.controller.dispose();
  // 끝나는 길에 화면을 더 저장하지 않았다: 다음 실행이 읽는 것은 뒤에서 떠 둔 것이다.
  expect(app.saves).toHaveLength(savedBefore);
  whileClosed();
  resetStore();
  useWorkbenchStore.setState(decodeWorkspace(layout)!);
  setWindowHidden(false);
  const next = launch(daemon, disk);
  await vi.waitFor(() => expect(panes()[0]?.phase).toBe("live"));
  return next;
}

describe("background replay snapshots", () => {
  let daemon: MockDaemonClient;
  let disk: IDBFactory;

  beforeEach(() => {
    vi.useFakeTimers();
    resetStore();
    usePreferences.setState({ terminateOnClose: false });
    let n = 0;
    daemon = new MockDaemonClient({ schedule: (fn) => fn(), resourceIntervalMs: 0, uuid: () => `u${++n}` });
    disk = new IDBFactory();
    setWindowHidden = appWindow();
  });
  afterEach(() => {
    daemon.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ["주기 점검", async () => { await vi.advanceTimersByTimeAsync(5000); }],
    ["숨은 창", async () => { setWindowHidden(true); await vi.advanceTimersByTimeAsync(10); }],
    ["숨긴 탭", async (app: App, pane: PaneMeta) => { hideTab(app, pane); await vi.advanceTimersByTimeAsync(1000); }],
  ] as const)("%s이 저장한 화면에서 다음 실행이 시작한다 — 종료 절차 없이 끝나도 출력은 한 번씩만 남는다", async (_path, capture) => {
    const first = launch(daemon, disk);
    const pane = await liveTerminal(first);
    await output(daemon, pane, "before the snapshot\r\n");
    expect(first.saves).toHaveLength(0);

    await capture(first, pane);
    expect(first.saves).toHaveLength(1);
    const saved = first.saves[0];
    expect(saved.data).toBe(first.terminals[0].screen);

    // 스냅샷 뒤에도 실행은 이어지고, 저장 없이 끝난다. 앱이 꺼진 동안에도 프로그램은 출력한다.
    await output(daemon, pane, "after the snapshot\r\n");
    const lastScreen = first.terminals[0].screen;
    expect(lastScreen).toContain("after the snapshot");
    const attach = vi.spyOn(daemon, "sessionAttach");
    const second = await nextRunAfterAbnormalEnd(first, daemon, disk, () => {
      daemon.emitProgramOutput(pane.sessionId!, encode("while the app was closed\r\n"));
    });

    // 저장한 화면 다음 레코드부터만 다시 받았고, 화면은 끝난 실행의 마지막 화면에 그 뒤 출력을 이은 것이다.
    expect(attach.mock.calls[0][0].resume_from_seq).toBe(String(Number(saved.seq) + 1));
    await vi.waitFor(() => expect(second.terminals[0].screen).toContain("while the app was closed"));
    expect(second.terminals[0].screen).toBe(lastScreen + "while the app was closed\r\n");
    second.controller.dispose();
  });

  it("숨긴 탭은 1초 뒤에 저장하고, 탭을 오가도 60초 안에는 다시 뜨지 않는다 — 그 뒤 바뀐 화면은 주기 점검이 뜬다", async () => {
    const app = launch(daemon, disk);
    const pane = await liveTerminal(app);
    await output(daemon, pane, "one\r\n");

    hideTab(app, pane);
    // 탭을 바꾸는 순간에는 뜨지 않는다.
    await vi.advanceTimersByTimeAsync(999);
    expect(app.saves).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(app.saves).toHaveLength(1);

    await output(daemon, pane, "two\r\n");
    hideTab(app, pane);
    await vi.advanceTimersByTimeAsync(2000);
    expect(app.saves).toHaveLength(1);

    // 숨은 탭도 주기 점검의 대상이다: 최소 간격이 지나면 바뀐 화면을 뜬다.
    await vi.advanceTimersByTimeAsync(65_000);
    expect(app.saves).toHaveLength(2);
    expect(app.saves[1].data).toBe(app.terminals[0].screen);
    expect(app.saves[1].data).toContain("two");
    app.controller.dispose();
  });

  it("주기 점검은 바뀌지 않은 화면을 다시 뜨지 않고, 계속 바뀌는 화면은 60초에 한 번만 뜬다", async () => {
    const app = launch(daemon, disk);
    const pane = await liveTerminal(app);
    await output(daemon, pane, "one\r\n");
    await vi.advanceTimersByTimeAsync(5000);
    expect(app.saves).toHaveLength(1);

    // 출력이 없는 5분: 다시 직렬화하지 않는다.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(app.saves).toHaveLength(1);

    // 1초마다 출력하는 110초: 첫 점검에서 한 번, 그 60초 뒤에 한 번.
    for (let second = 0; second < 110; second++) {
      daemon.emitProgramOutput(pane.sessionId!, encode(`line ${second}\r\n`));
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(app.saves).toHaveLength(3);
    expect(app.saves[2].savedAt - app.saves[1].savedAt).toBe(60_000);
    expect(Number(app.saves[2].seq)).toBeGreaterThan(Number(app.saves[1].seq));
    app.controller.dispose();
  });

  it("창이 숨은 동안 쌓인 출력은 창이 돌아온 뒤의 주기 점검이 뜬다", async () => {
    const app = launch(daemon, disk);
    const pane = await liveTerminal(app);
    await output(daemon, pane, "before hiding\r\n");
    setWindowHidden(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(app.saves).toHaveLength(1);

    await output(daemon, pane, "while hidden\r\n");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(app.saves).toHaveLength(1);

    setWindowHidden(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(app.saves).toHaveLength(2);
    expect(app.saves[1].data).toContain("while hidden");
    app.controller.dispose();
  });

  it("길게 재생한 직후에는 간격을 기다리지 않고 다시 떠서, 그다음 시작은 같은 재생을 되풀이하지 않는다", async () => {
    const first = launch(daemon, disk);
    const pane = await liveTerminal(first);
    await output(daemon, pane, "before the snapshot\r\n");
    await vi.advanceTimersByTimeAsync(5000);
    expect(first.saves).toHaveLength(1);
    // 앱이 꺼진 동안 300 KiB가 쌓였다(곧바로 다시 뜨는 기준은 256 KiB).
    const second = await nextRunAfterAbnormalEnd(first, daemon, disk, () => {
      daemon.emitProgramOutput(pane.sessionId!, encode(`${"x".repeat(1022)}\r\n`.repeat(300)));
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(second.saves).toHaveLength(1);
    expect(second.saves[0].data).toBe(second.terminals[0].screen);
    expect(second.saves[0].data.length).toBeGreaterThan(300 * 1024);

    const attach = vi.spyOn(daemon, "sessionAttach");
    const third = await nextRunAfterAbnormalEnd(second, daemon, disk);
    await vi.advanceTimersByTimeAsync(1000);
    expect(attach.mock.calls[0][0].resume_from_seq).toBe(String(Number(second.saves[0].seq) + 1));
    expect(third.terminals[0].screen).toBe(second.terminals[0].screen);
    // 이번에는 재생한 것이 없어 다시 뜨지도 않는다.
    expect(third.saves).toHaveLength(0);
    third.controller.dispose();
  });

  it("짧게 재생한 뒤에는 곧바로 다시 뜨지 않는다 — 최소 간격을 지킨다", async () => {
    const first = launch(daemon, disk);
    const pane = await liveTerminal(first);
    await output(daemon, pane, "before the snapshot\r\n");
    await vi.advanceTimersByTimeAsync(5000);

    const second = await nextRunAfterAbnormalEnd(first, daemon, disk, () => {
      daemon.emitProgramOutput(pane.sessionId!, encode("a short tail\r\n"));
    });
    await vi.advanceTimersByTimeAsync(55_000);
    expect(second.saves).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(second.saves).toHaveLength(1);
    expect(second.saves[0].data).toContain("a short tail");
    second.controller.dispose();
  });

  it("화면을 지우면 레코드가 늘지 않아도 다시 뜬다 — 다음 시작에 지운 내용이 돌아오지 않는다", async () => {
    const first = launch(daemon, disk);
    const pane = await liveTerminal(first);
    // 저장소가 받지 않는 낱말(비밀번호·토큰 따위)은 쓰지 않는다: 첫 스냅샷이 실제로 저장돼 있어야 한다.
    await output(daemon, pane, "a line the user cleared\r\n");
    await vi.advanceTimersByTimeAsync(5000);
    expect(first.saves).toHaveLength(1);
    const stored = createIndexedDbSnapshotStore(disk).load(first.saves[0].sessionId);
    await vi.advanceTimersByTimeAsync(100);
    expect((await stored)?.data).toContain("cleared");

    first.controller.clearPaneScrollback(pane.leafId);
    await vi.advanceTimersByTimeAsync(5000);
    expect(first.saves).toHaveLength(2);
    expect(first.saves[1].seq).toBe(first.saves[0].seq);
    expect(first.saves[1].data).not.toContain("cleared");

    const second = await nextRunAfterAbnormalEnd(first, daemon, disk);
    await vi.advanceTimersByTimeAsync(1000);
    expect(second.terminals[0].screen).not.toContain("cleared");
    second.controller.dispose();
  });
});
