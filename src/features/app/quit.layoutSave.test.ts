/**
 * 앱 종료와 배치 저장: 배치 저장은 1초 간격으로 모아 쓰고(workspaceStorage.ts), 네이티브 종료는
 * 페이지에 pagehide를 보내지 않는다. 종료를 요청하는 시점에 저장소에 있는 값이 다음 실행이 읽는 값이다.
 */

import { afterEach, expect, it, vi } from "vitest";
import type { FitAddonLike, RegistryDom, TerminalLike } from "../terminal/registry";

function fakeTerminal(): TerminalLike {
  return {
    open: () => undefined,
    write: (_data, callback) => {
      if (callback) queueMicrotask(callback);
    },
    resize: () => undefined,
    dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false,
    getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined,
    element: null,
  };
}

// 모듈을 새로 읽는 시험이라 다른 작업이 CPU를 쓰는 동안에는 기본 제한(5초·1초)에 걸린다.
const BUSY_MACHINE_MS = 20_000;

/** 탭 두 개에 실행 중인 터미널이 하나씩 있는 앱. 종료 포트는 실제 Tauri 포트이고 IPC만 가짜다. */
async function appWithTwoTabs() {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
  vi.stubGlobal("window", new EventTarget());
  vi.resetModules();
  const { MockDaemonClient } = await import("../daemon/mockClient");
  const { TerminalRegistry } = await import("../terminal/registry");
  const { SessionController } = await import("../terminal/sessionController");
  const { useWorkbenchStore } = await import("../../store/workbenchStore");
  const { WORKSPACE_STORAGE_KEY_V3 } = await import("../../store/workspaceStorage");
  const { tauriQuitPort } = await import("./quit");

  const savedLayout = () => {
    const saved = JSON.parse(storage.get(WORKSPACE_STORAGE_KEY_V3) ?? "null") as { tabs: { id: string }[]; activeTabId: string | null } | null;
    return saved && { tabs: saved.tabs.map((tab) => tab.id), activeTabId: saved.activeTabId };
  };
  // 네이티브 종료는 프로세스를 끝낸다: 그 뒤에 도는 타이머는 없다.
  const savedAtExit: ReturnType<typeof savedLayout>[] = [];
  const invoke = async <T>(command: string): Promise<T> => {
    if (command === "app_quit") savedAtExit.push(savedLayout());
    return undefined as T;
  };
  let n = 0;
  const controller = new SessionController({
    client: new MockDaemonClient({ schedule: (fn) => fn(), resourceIntervalMs: 0, uuid: () => `u${++n}` }),
    registry: new TerminalRegistry({
      createTerminal: fakeTerminal,
      createFitAddon: (): FitAddonLike => ({ proposeDimensions: () => ({ cols: 80, rows: 24 }) }),
      createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom,
    }),
    platform: "darwin",
    quit: tauriQuitPort({ invoke, channel: () => ({}) }),
  });
  controller.start();
  for (const count of [1, 2]) {
    if (count > 1) controller.newTab();
    controller.newTerminal();
    await vi.waitFor(() => {
      const panes = Object.values(useWorkbenchStore.getState().panes);
      expect(panes).toHaveLength(count);
      expect(panes.every((pane) => pane.phase === "live")).toBe(true);
    }, BUSY_MACHINE_MS);
  }
  /** 같은 저장소로 앱을 다시 켰을 때의 첫 상태. */
  const restart = async () => {
    controller.stop();
    vi.resetModules();
    return (await import("../../store/workbenchStore")).useWorkbenchStore.getState();
  };
  return { controller, store: useWorkbenchStore, savedAtExit, restart };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("터미널을 유지하고 종료하면 직전에 고른 탭과 옮긴 탭 순서를 종료 요청 전에 저장한다", async () => {
  const { controller, store, savedAtExit, restart } = await appWithTwoTabs();
  const [first, second] = store.getState().tabs.map((tab) => tab.id);
  expect(store.getState().activeTabId).toBe(second);

  store.getState().setActiveTab(first);
  store.getState().moveTab(second, 0);
  await controller.confirmQuit(false);

  expect(savedAtExit).toEqual([{ tabs: [second, first], activeTabId: first }]);
  const restored = await restart();
  expect(restored.tabs.map((tab) => tab.id)).toEqual([second, first]);
  expect(restored.activeTabId).toBe(first);
}, BUSY_MACHINE_MS);

it("모두 강제 종료를 고르면 종료 요청 전에 빈 배치를 저장해 다음 실행이 끝난 터미널의 탭을 되살리지 않는다", async () => {
  const { controller, store, savedAtExit, restart } = await appWithTwoTabs();

  await controller.confirmQuit(true);

  expect(store.getState().tabs).toEqual([]);
  expect(savedAtExit).toEqual([{ tabs: [], activeTabId: null }]);
  const restored = await restart();
  expect(restored.tabs).toEqual([]);
  expect(restored.panes).toEqual({});
}, BUSY_MACHINE_MS);
