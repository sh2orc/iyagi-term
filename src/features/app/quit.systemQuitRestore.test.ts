/**
 * 앱을 다시 만든 뒤의 복원. macOS가 앱을 끝낼 때(Dock의 종료, 로그아웃) 저장한 보내지 않은 초안과 화면 스냅샷이
 * 다음 실행에 돌아오는가: 첫 실행이 종료 요청에 답하고(app_quit) 끝난 뒤, 같은 저장소로 앱을 새로 만든다.
 *
 * 실제 컨트롤러, 초안 저장소(암호화), 스냅샷 저장소, 종료 포트, 메뉴 설치를 쓴다. 가짜는 데몬(앱보다 오래 산다),
 * IndexedDB 엔진(메모리 구현), Tauri뿐이다. 실제 앱도 키체인도 쓰지 않는다: 키는 Node의 WebCrypto가 만든다.
 * 앱 프로세스는 app_quit에서 끝난다: 그때 저장소 연결을 끊어, 그 뒤에 시작한 저장은 남지 않게 한다.
 */

import { IDBFactory } from "fake-indexeddb";
import { afterEach, expect, it, vi } from "vitest";
import type { MockDaemonClient as MockDaemon } from "../daemon/mockClient";
import type { FitAddonLike, RegistryDom, TerminalLike } from "../terminal/registry";
import type { ReplaySnapshot } from "../terminal/replaySnapshot";

// 메뉴 막대는 이 시험의 대상이 아니다: 만들지 못해도(Tauri 없음) 종료 요청은 이어져야 한다.
vi.mock("@tauri-apps/api/menu", () => {
  const unavailable = { new: async () => { throw new Error("no Tauri"); } };
  return { CheckMenuItem: unavailable, Menu: unavailable, MenuItem: unavailable, PredefinedMenuItem: unavailable, Submenu: unavailable };
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.0.0" }));

// 모듈을 새로 읽는 시험이라 다른 작업이 CPU를 쓰는 동안에는 기본 제한(5초·1초)에 걸린다.
const BUSY_MACHINE_MS = 30_000;
const WAIT_MS = 10_000;
const DRAFT = "git push --force-with-lease";

type RecordingTerminal = TerminalLike & { written: string[] };

/** 쓴 것을 차례로 기억하는 터미널: 그 이어 붙인 것이 "화면"이다. */
function recordingTerminal(all: RecordingTerminal[]): RecordingTerminal {
  const written: string[] = [];
  const terminal: RecordingTerminal = {
    written,
    open: () => undefined,
    write: (data, callback) => {
      written.push(typeof data === "string" ? data : new TextDecoder().decode(data));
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
  all.push(terminal);
  return terminal;
}

/** 디스크: localStorage와 IndexedDB. 프로세스가 끝나면 연결만 사라지고 내용은 남는다. */
function disk() {
  const engine = new IDBFactory();
  const connections: IDBDatabase[] = [];
  let local = new Map<string, string>();
  const indexedDb = {
    open(name: string, version?: number) {
      const request = engine.open(name, version);
      request.addEventListener("success", () => connections.push(request.result));
      return request;
    },
  } as unknown as IDBFactory;
  return {
    /** 새 프로세스가 보는 저장소. */
    mount() {
      const current = local;
      vi.stubGlobal("indexedDB", indexedDb);
      vi.stubGlobal("localStorage", {
        getItem: (key: string) => current.get(key) ?? null,
        setItem: (key: string, value: string) => void current.set(key, value),
        removeItem: (key: string) => void current.delete(key),
      });
      vi.stubGlobal("window", new EventTarget());
    },
    /** 프로세스가 끝났다: 이미 시작한 쓰기는 끝나고, 그 뒤에 시작하는 쓰기는 실패한다. */
    endProcess() {
      local = new Map(local);
      for (const connection of connections.splice(0)) connection.close();
    },
  };
}

/** 한 번의 앱 실행. `daemon`을 주면 그 데몬에 다시 붙는다(데몬은 앱이 끝나도 산다). */
async function launchApp(storage: ReturnType<typeof disk>, daemon?: MockDaemon) {
  storage.mount();
  vi.resetModules();
  const { MockDaemonClient } = await import("../daemon/mockClient");
  const { TerminalRegistry } = await import("../terminal/registry");
  const { SessionController } = await import("../terminal/sessionController");
  const { createIndexedDbSnapshotStore } = await import("../terminal/replaySnapshot");
  const { useDraftStore } = await import("../summary/draftStore");
  const { useWorkbenchStore } = await import("../../store/workbenchStore");
  const { tauriQuitPort } = await import("./quit");
  const { installNativeMenu } = await import("../../app/nativeMenu");

  const terminals: RecordingTerminal[] = [];
  const snapshots = createIndexedDbSnapshotStore();
  const saved: ReplaySnapshot[] = [];
  let quits = 0;
  const handlers = new Map<string, () => void>();
  let n = 0;
  const client = daemon ?? new MockDaemonClient({ schedule: (fn) => fn(), resourceIntervalMs: 0, uuid: () => `u${++n}` });
  const attaches = vi.spyOn(client, "sessionAttach");
  const controller = new SessionController({
    client,
    registry: new TerminalRegistry({
      createTerminal: () => recordingTerminal(terminals),
      createFitAddon: (): FitAddonLike => ({ proposeDimensions: () => ({ cols: 80, rows: 24 }) }),
      createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom,
    }),
    platform: "darwin",
    replaySnapshots: { ...snapshots, save: (snapshot) => { saved.push(snapshot); return snapshots.save(snapshot); } },
    serializeTerminal: (terminal) => ({ data: (terminal as RecordingTerminal).written.join(""), cols: 80, rows: 24 }),
    quit: tauriQuitPort({
      invoke: async <T>(command: string): Promise<T> => {
        if (command === "app_quit") {
          quits += 1;
          storage.endProcess();
        }
        return undefined as T;
      },
      channel: () => ({}),
    }, async (event, handler) => {
      handlers.set(event, handler);
      return () => undefined;
    }),
  });
  controller.start();
  // Workbench.tsx와 같은 순서: 배치를 되살린 뒤 메뉴를 설치한다(입력 감시와 셸 탐색만 끈다).
  await controller.restoreWorkspace();
  const uninstallMenu = installNativeMenu({
    platform: "darwin",
    controller,
    onAbout: () => undefined,
    onError: () => undefined,
    keydowns: () => () => undefined,
    settles: () => () => undefined,
    detectShells: async () => [],
  });
  const live = async (count: number) => {
    await vi.waitFor(() => {
      const panes = Object.values(useWorkbenchStore.getState().panes);
      expect(panes.map((pane) => pane.phase)).toEqual(Array.from({ length: count }, () => "live"));
    }, WAIT_MS);
    return Object.values(useWorkbenchStore.getState().panes);
  };
  await vi.waitFor(() => expect(useDraftStore.getState().storage).toBe("ready"), WAIT_MS);
  return {
    client, controller, terminals, saved, attaches, live, uninstallMenu,
    drafts: useDraftStore,
    quits: () => quits,
    /** 셸이 macOS의 종료를 미뤄 두고 보낸 저장 요청. */
    terminate: () => handlers.get("iyagi://terminate-requested")?.(),
  };
}

/**
 * 터미널 하나를 열고 초안을 쓴 직후에 앱이 끝난다. 돌려주는 것은 그 실행이 남긴 것이다.
 * system-quit: macOS가 끝낸다(Dock의 종료). keep-and-quit: 종료 확인에서 터미널 유지를 고른다.
 * unwired-system-quit: macOS가 끝내는데 그 요청이 컨트롤러에 이어져 있지 않다(대조).
 */
async function firstRun(storage: ReturnType<typeof disk>, end: "system-quit" | "keep-and-quit" | "unwired-system-quit") {
  const app = await launchApp(storage);
  app.controller.newTerminal();
  const [pane] = await app.live(1);
  const sessionId = pane.sessionId!;
  if (end === "unwired-system-quit") app.uninstallMenu();

  app.drafts.getState().set(undefined, sessionId, DRAFT);
  if (end === "keep-and-quit") void app.controller.confirmQuit(false);
  else app.terminate();
  await vi.waitFor(() => expect(app.quits()).toBe(1), WAIT_MS);
  app.controller.stop();
  return { client: app.client, sessionId, snapshot: app.saved.at(-1) ?? null };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ["Dock 종료", "system-quit"],
  ["종료 확인의 터미널 유지", "keep-and-quit"],
] as const)("%s 직전에 쓴 초안과 그때의 화면이 앱을 다시 만든 뒤에 돌아온다", async (_name, end) => {
  const storage = disk();
  const first = await firstRun(storage, end);
  expect(first.snapshot).toMatchObject({ sessionId: first.sessionId, cols: 80, rows: 24 });
  expect(first.snapshot!.data.length).toBeGreaterThan(0);

  const second = await launchApp(storage, first.client);
  const [pane] = await second.live(1);

  // 같은 터미널이 돌아왔고, 보내지 않은 초안이 그 터미널에 남아 있다.
  expect(pane.sessionId).toBe(first.sessionId);
  expect(second.drafts.getState()).toMatchObject({ drafts: { [first.sessionId]: DRAFT }, lost: false });
  // 화면은 저장한 스냅샷에서 시작한다: 데몬에는 그다음 레코드부터만 다시 달라고 했고 그렇게 받았다.
  const next = String(BigInt(first.snapshot!.seq) + 1n);
  const attach = second.attaches.mock.calls.map(([params]) => params).find((params) => params.session_id === first.sessionId);
  expect(attach?.resume_from_seq).toBe(next);
  expect((await second.attaches.mock.results[0].value).replay_from_seq).toBe(next);
  const restored = second.terminals.find((terminal) => terminal.written.length > 0);
  expect(restored?.written[0]).toBe(first.snapshot!.data);
  second.controller.stop();
}, BUSY_MACHINE_MS);

it("앱이 꺼져 있던 동안 터미널이 낸 출력은 저장한 화면 뒤에 한 번만 이어진다", async () => {
  const storage = disk();
  const first = await firstRun(storage, "system-quit");
  const whileClosed = "built in 42s\r\n";
  first.client.emitProgramOutput(first.sessionId, new TextEncoder().encode(whileClosed));

  const second = await launchApp(storage, first.client);
  await second.live(1);

  const restored = second.terminals.find((terminal) => terminal.written.length > 0)!;
  await vi.waitFor(() => expect(restored.written.join("")).toContain(whileClosed), WAIT_MS);
  // 앞부분은 스냅샷 그대로이고, 그 뒤로는 꺼져 있던 동안의 출력만 온다: 지난 출력을 다시 받지 않았다.
  expect(restored.written.join("")).toBe(first.snapshot!.data + whileClosed);
  second.controller.stop();
}, BUSY_MACHINE_MS);

it("대조: 종료 요청이 컨트롤러에 이어지지 않으면 초안과 화면은 남지 않는다(창 배치만 남는다)", async () => {
  const storage = disk();
  const first = await firstRun(storage, "unwired-system-quit");
  expect(first.snapshot).toBeNull();

  const second = await launchApp(storage, first.client);
  const [pane] = await second.live(1);

  expect(pane.sessionId).toBe(first.sessionId);
  expect(second.drafts.getState().drafts).toEqual({});
  const attach = second.attaches.mock.calls.map(([params]) => params).find((params) => params.session_id === first.sessionId);
  expect(attach?.resume_from_seq).toBeUndefined();
  second.controller.stop();
}, BUSY_MACHINE_MS);
