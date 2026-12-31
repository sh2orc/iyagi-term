/**
 * macOS가 앱을 끝낼 때(Dock의 종료, 로그아웃)의 저장. 메뉴 막대의 기본 Quit처럼 `terminate:`로 들어와 종료 확인
 * 흐름을 거치지 않는다. 셸은 끝내기 전에 `iyagi://terminate-requested`를 보내고 답(app_quit)을 기다린다.
 * 메뉴를 설치할 때 그 요청을 컨트롤러에 잇는다: 터미널을 남기는 종료와 같이 화면 스냅샷과 보내지 않은 초안을
 * 저장한 뒤에 답한다. 실제 컨트롤러·메뉴 설치·종료 포트이고 데몬, Tauri 메뉴, IPC만 가짜다.
 */

import { afterEach, expect, it, vi } from "vitest";
import type { FitAddonLike, RegistryDom, TerminalLike } from "../features/terminal/registry";

// 메뉴 막대는 이 시험의 대상이 아니다: 만들지 못해도(Tauri 없음) 종료 요청은 이어져야 한다.
vi.mock("@tauri-apps/api/menu", () => {
  const unavailable = { new: async () => { throw new Error("no Tauri"); } };
  return { CheckMenuItem: unavailable, Menu: unavailable, MenuItem: unavailable, PredefinedMenuItem: unavailable, Submenu: unavailable };
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.0.0" }));

// 모듈을 새로 읽는 시험이라 다른 작업이 CPU를 쓰는 동안에는 기본 제한(5초·1초)에 걸린다.
const BUSY_MACHINE_MS = 20_000;
// 기다림은 시험 제한보다 짧게: 이어지지 않았을 때 무엇을 기다렸는지 보인다.
const WAIT_MS = 10_000;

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

/** 실행 중인 터미널 하나가 있는 앱. `terminate()`는 셸이 보낸 저장 요청이다. */
async function appWithOneTerminal() {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
  vi.stubGlobal("window", new EventTarget());
  vi.resetModules();
  const { MockDaemonClient } = await import("../features/daemon/mockClient");
  const { TerminalRegistry } = await import("../features/terminal/registry");
  const { SessionController } = await import("../features/terminal/sessionController");
  const { useDraftStore } = await import("../features/summary/draftStore");
  const { useWorkbenchStore } = await import("../store/workbenchStore");
  const { tauriQuitPort } = await import("../features/app/quit");
  const { installNativeMenu } = await import("./nativeMenu");

  const snapshots: string[] = [];
  let draftsFlushed = false;
  let finishDrafts!: () => void;
  // 보내지 않은 초안은 비동기로 저장된다: 그 저장이 끝나는 때를 시험이 정한다.
  const flush = vi.spyOn(useDraftStore, "flush").mockImplementation(async () => {
    await new Promise<void>((resolve) => { finishDrafts = resolve; });
    draftsFlushed = true;
    return true;
  });
  /** app_quit을 받은 때에 저장돼 있던 것. 네이티브 종료는 프로세스를 끝낸다: 그 뒤의 저장은 없다. */
  const quits: { snapshots: string[]; draftsFlushed: boolean }[] = [];
  const handlers = new Map<string, () => void>();
  let n = 0;
  const controller = new SessionController({
    client: new MockDaemonClient({ schedule: (fn) => fn(), resourceIntervalMs: 0, uuid: () => `u${++n}` }),
    registry: new TerminalRegistry({
      createTerminal: fakeTerminal,
      createFitAddon: (): FitAddonLike => ({ proposeDimensions: () => ({ cols: 80, rows: 24 }) }),
      createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom,
    }),
    platform: "darwin",
    replaySnapshots: {
      load: async () => null,
      save: async (snapshot) => void snapshots.push(snapshot.sessionId),
      delete: async () => undefined,
      retain: async () => undefined,
    },
    serializeTerminal: () => ({ data: "screen", cols: 80, rows: 24 }),
    quit: tauriQuitPort({
      invoke: async <T>(command: string): Promise<T> => {
        if (command === "app_quit") quits.push({ snapshots: [...snapshots], draftsFlushed });
        return undefined as T;
      },
      channel: () => ({}),
    }, async (event, handler) => {
      handlers.set(event, handler);
      return () => undefined;
    }),
  });
  controller.start();
  controller.newTerminal();
  await vi.waitFor(() => {
    const panes = Object.values(useWorkbenchStore.getState().panes);
    expect(panes.map((pane) => pane.phase)).toEqual(["live"]);
  }, BUSY_MACHINE_MS);
  // Workbench.tsx가 메뉴를 설치하는 호출과 같다(입력 감시와 셸 탐색만 끈다).
  const uninstall = installNativeMenu({
    platform: "darwin",
    controller,
    onAbout: () => undefined,
    onError: () => undefined,
    keydowns: () => () => undefined,
    settles: () => () => undefined,
    detectShells: async () => [],
  });
  const sessionId = Object.values(useWorkbenchStore.getState().panes)[0].sessionId;
  return {
    controller, uninstall, snapshots, quits, flush, sessionId,
    finishDrafts: () => finishDrafts(),
    terminate: () => handlers.get("iyagi://terminate-requested")?.(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("Dock 종료 요청을 받으면 화면 스냅샷과 보내지 않은 초안을 저장한 뒤에 셸에 답한다", async () => {
  const app = await appWithOneTerminal();
  expect(app.snapshots).toEqual([]);

  app.terminate();
  await vi.waitFor(() => expect(app.flush).toHaveBeenCalledWith(1_000), WAIT_MS);
  // 초안 저장이 끝나기 전에는 답하지 않는다: 답하면 셸이 앱을 끝낸다.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(app.quits).toEqual([]);

  app.finishDrafts();
  await vi.waitFor(() => expect(app.quits).toHaveLength(1), WAIT_MS);
  expect(app.quits).toEqual([{ snapshots: [app.sessionId], draftsFlushed: true }]);
  app.controller.stop();
}, BUSY_MACHINE_MS);

it("묻지 않는다: 살아 있는 터미널이 있어도 종료 대화상자 없이 터미널을 남기고 끝낸다", async () => {
  const app = await appWithOneTerminal();
  const { useWorkbenchStore } = await import("../store/workbenchStore");
  const { usePreferences } = await import("../store/preferences");
  const cancelled = vi.spyOn(app.controller, "requestQuit");

  app.terminate();
  await vi.waitFor(() => expect(app.flush).toHaveBeenCalled(), WAIT_MS);
  app.finishDrafts();
  await vi.waitFor(() => expect(app.quits).toHaveLength(1), WAIT_MS);

  expect(cancelled).not.toHaveBeenCalled();
  expect(useWorkbenchStore.getState().modal).toBeNull();
  expect(Object.values(useWorkbenchStore.getState().panes).map((pane) => pane.phase)).toEqual(["live"]);
  // 고르지 않은 선택은 기억하지 않는다.
  expect(usePreferences.getState().quitBehavior).toBe("ask");
  app.controller.stop();
}, BUSY_MACHINE_MS);

it("메뉴 구독을 풀면(컨트롤러 교체) 그 컨트롤러로는 잇지 않고 창 배치 저장만으로 답한다", async () => {
  const app = await appWithOneTerminal();
  app.uninstall();

  app.terminate();
  await vi.waitFor(() => expect(app.quits).toHaveLength(1), WAIT_MS);

  expect(app.flush).not.toHaveBeenCalled();
  expect(app.quits).toEqual([{ snapshots: [], draftsFlushed: false }]);
  app.controller.stop();
}, BUSY_MACHINE_MS);
