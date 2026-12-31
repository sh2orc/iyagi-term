// @vitest-environment happy-dom
/**
 * macOS가 앱을 끝낼 때(Dock의 종료, 로그아웃)의 저장. 이 종료는 확인 흐름을 거치지 않고 페이지에 pagehide도
 * 보내지 않는다. 셸은 끝내기 전에 `iyagi://terminate-requested`를 보내고 app_quit을 기다린다
 * (src-tauri/src/quit/terminate.rs): 페이지는 1초 간격으로 모아 쓰는 창 배치의 마지막 변경을 쓴 뒤에 답한다.
 * 저장할 것이 더 있는 쪽(화면 스냅샷, 보내지 않은 초안)은 `saveBeforeSystemQuit`으로 그 앞에 끼어든다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SavedWorkspace } from "../../store/workspaceStorage";

// 모듈을 새로 읽는 시험이라 다른 작업이 CPU를 쓰는 동안에는 기본 제한에 걸린다.
const BUSY_MACHINE_MS = 20_000;

function layout(activeTabId: string): SavedWorkspace {
  const names = ["a", "b"];
  return {
    tabs: names.map((name): SavedWorkspace["tabs"][number] => ({ id: "tab-" + name, kind: "terminal", title: name, root: {
      kind: "leaf", id: "leaf-" + name, session_id: "session-" + name, view_id: "view-" + name,
    } })),
    activeTabId, focusedLeafId: activeTabId.replace("tab-", "leaf-"),
    panes: Object.fromEntries(names.map(name => ["leaf-" + name, {
      leafId: "leaf-" + name, viewId: "view-" + name, sessionId: "session-" + name, workloadId: "work-" + name,
      title: "zsh", cwd: "/work", environment: { TERM: "xterm-256color", COLORTERM: "truecolor" },
      phase: "live", usage: null, flowBlocked: false, error: null,
    }])),
  };
}

/** 앱을 새로 읽는다. IPC와 이벤트 수신만 가짜다: 셸이 보낸 요청은 `terminate()`로 낸다. */
async function app(listening = true) {
  vi.resetModules();
  const { tauriQuitPort, saveBeforeSystemQuit } = await import("./quit");
  const { scheduleWorkspaceSave, WORKSPACE_STORAGE_KEY_V3 } = await import("../../store/workspaceStorage");
  const savedTab = () => (JSON.parse(localStorage.getItem(WORKSPACE_STORAGE_KEY_V3) ?? "null") as SavedWorkspace | null)?.activeTabId ?? null;
  const calls: [string, unknown][] = [];
  const order: string[] = [];
  const savedAtQuit: (string | null)[] = [];
  const handlers = new Map<string, () => void>();
  const ipc = { invoke: async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push([command, args]);
    order.push(command);
    if (command === "app_quit") savedAtQuit.push(savedTab());
    return (command === "app_quit_ack") as T;
  }, channel: () => ({}) };
  const listen = vi.fn(async (event: string, handler: () => void) => {
    if (!listening) throw new Error("no Tauri");
    order.push("listen");
    handlers.set(event, handler);
    return () => undefined;
  });
  const port = () => tauriQuitPort(ipc, listen);
  const first = port();
  await vi.advanceTimersByTimeAsync(0);
  const quits = () => calls.filter(([command]) => command === "app_quit").length;
  return { calls, order, savedAtQuit, savedTab, quits, listen, port, first, saveBeforeSystemQuit, scheduleWorkspaceSave, terminate: () => handlers.get("iyagi://terminate-requested")?.() };
}

beforeEach(() => {
  // happy-dom은 Storage 메서드를 처음 읽을 때 그 인스턴스에 묶어 둔다: 시험마다 새로 만든다.
  vi.stubGlobal("localStorage", new Storage());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); Reflect.deleteProperty(navigator, "storage"); });

it("듣기 시작한 뒤에 셸에 종료 직전 저장을 맡겠다고 알린다", async () => {
  const { calls, order } = await app();
  // 먼저 알리면 셸이 아직 듣지 않는 페이지를 기다린다.
  expect(order).toEqual(["listen", "app_quit_ack"]);
  expect(calls).toEqual([["app_quit_ack", { terminateSaves: true }]]);
}, BUSY_MACHINE_MS);

it("셸의 저장 요청을 받으면 모아 둔 마지막 탭 전환을 쓴 뒤에 app_quit으로 답한다", async () => {
  const { calls, savedAtQuit, scheduleWorkspaceSave, terminate } = await app();
  // 조용한 뒤의 첫 변경은 바로 쓰이고, 1초 안의 다음 변경은 간격이 끝날 때까지 메모리에만 있다.
  await vi.advanceTimersByTimeAsync(2_000);
  scheduleWorkspaceSave(layout("tab-a"));
  scheduleWorkspaceSave(layout("tab-b"));

  terminate();
  await vi.advanceTimersByTimeAsync(900);

  expect(calls.filter(([command]) => command === "app_quit")).toHaveLength(1);
  expect(savedAtQuit).toEqual(["tab-b"]);
}, BUSY_MACHINE_MS);

it("요청을 들을 수 없으면(Tauri 없음) 셸에 알리지 않는다", async () => {
  const { calls } = await app(false);
  expect(calls).toEqual([]);
}, BUSY_MACHINE_MS);

it("종료 포트를 다시 만들어도 한 페이지는 한 번만 듣고 한 번만 답한다", async () => {
  const { calls, listen, port, terminate } = await app();
  port();
  await vi.advanceTimersByTimeAsync(0);
  expect(listen).toHaveBeenCalledTimes(1);

  terminate();
  await vi.advanceTimersByTimeAsync(900);
  expect(calls.filter(([command]) => command === "app_quit")).toHaveLength(1);
}, BUSY_MACHINE_MS);

it("등록된 저장이 끝난 뒤에 답한다: 그 저장이 exit()으로 보낸 app_quit 말고는 보내지 않는다", async () => {
  const { quits, first, saveBeforeSystemQuit, terminate } = await app();
  let saved!: () => void;
  saveBeforeSystemQuit(async () => {
    await new Promise<void>((resolve) => { saved = resolve; });
    await first.exit();
  });

  terminate();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(quits()).toBe(0);

  saved();
  await vi.advanceTimersByTimeAsync(900);
  expect(quits()).toBe(1);
}, BUSY_MACHINE_MS);

it("창 배치는 등록된 저장보다 먼저 쓴다: 그 저장이 길어져 셸이 먼저 끝내도 남는다", async () => {
  const { savedTab, saveBeforeSystemQuit, scheduleWorkspaceSave, terminate } = await app();
  const tabWhenSaveBegan: (string | null)[] = [];
  saveBeforeSystemQuit(() => {
    tabWhenSaveBegan.push(savedTab());
    return new Promise(() => undefined);
  });
  await vi.advanceTimersByTimeAsync(2_000);
  scheduleWorkspaceSave(layout("tab-a"));
  scheduleWorkspaceSave(layout("tab-b"));

  terminate();
  await vi.advanceTimersByTimeAsync(0);

  expect(tabWhenSaveBegan).toEqual(["tab-b"]);
}, BUSY_MACHINE_MS);

it("등록된 저장이 실패하거나 exit()에 닿지 못하면 직접 답한다", async () => {
  const { quits, saveBeforeSystemQuit, terminate } = await app();
  saveBeforeSystemQuit(async () => { throw new Error("snapshot store is gone"); });
  terminate();
  await vi.advanceTimersByTimeAsync(900);
  expect(quits()).toBe(1);

  // 종료 결정이 오류를 삼키고 exit() 없이 끝난 경우(controller.confirmQuit).
  saveBeforeSystemQuit(async () => undefined);
  terminate();
  await vi.advanceTimersByTimeAsync(900);
  expect(quits()).toBe(2);
}, BUSY_MACHINE_MS);

it("등록을 풀면 창 배치 저장만 하고 답한다. 다른 쪽이 새로 등록한 저장은 풀지 않는다", async () => {
  const { quits, saveBeforeSystemQuit, terminate } = await app();
  const older = vi.fn(async () => undefined);
  const newer = vi.fn(async () => undefined);
  const forgetOlder = saveBeforeSystemQuit(older);
  const forgetNewer = saveBeforeSystemQuit(newer);

  forgetOlder();
  terminate();
  await vi.advanceTimersByTimeAsync(900);
  expect([older.mock.calls.length, newer.mock.calls.length, quits()]).toEqual([0, 1, 1]);

  forgetNewer();
  terminate();
  await vi.advanceTimersByTimeAsync(900);
  expect([newer.mock.calls.length, quits()]).toEqual([1, 2]);
}, BUSY_MACHINE_MS);

it("요청을 듣는 포트가 아닌 포트가 exit()해도(컨트롤러를 바꾸면 포트도 새로 만든다) 셸이 저장소를 맞춘다는 답을 쓴다", async () => {
  const { quits, port, saveBeforeSystemQuit, terminate } = await app();
  // 저장소 프로세스가 쓰기를 받았다는 답(storageCommit.ts): 셸이 맞추면 이 답만 기다린다.
  Object.defineProperty(navigator, "storage", { configurable: true, value: { persisted: async () => false } });
  const later = port();
  saveBeforeSystemQuit(() => later.exit());
  localStorage.setItem("iyagi.test", "1");

  terminate();
  // 0.75초를 기다리는 길이면 아직 보내지 않았다.
  await vi.advanceTimersByTimeAsync(100);
  expect(quits()).toBe(1);
}, BUSY_MACHINE_MS);
