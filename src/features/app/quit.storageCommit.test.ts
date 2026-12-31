// @vitest-environment happy-dom
/**
 * 종료 직전의 localStorage 쓰기. WKWebView는 쓰기를 0.5초 단위로 묶어 커밋하고, 그 전에 앱 프로세스가 끝나면
 * 묶음이 사라질 수 있다(storageCommit.ts). 종료 포트는 마지막 쓰기가 커밋될 시간이 지난 뒤에 네이티브 종료를 요청한다.
 * 셸이 app_quit에서 저장소를 직접 맞춘다고 답했으면(app_quit_ack → true) 쓰기가 저장소 프로세스에 도착한 것만 확인한다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import type { TerminalProjectRequest } from "../../generated/TerminalProjectRequest";
import type { SavedWorkspace } from "../../store/workspaceStorage";

// 모듈을 새로 읽는 시험이라 다른 작업이 CPU를 쓰는 동안에는 기본 제한에 걸린다.
const BUSY_MACHINE_MS = 20_000;

function layout(order: string[], activeTabId: string): SavedWorkspace {
  return {
    tabs: order.map((name): SavedWorkspace["tabs"][number] => ({ id: "tab-" + name, kind: "terminal", title: name, root: {
      kind: "leaf", id: "leaf-" + name, session_id: "session-" + name, view_id: "view-" + name,
    } })),
    activeTabId, focusedLeafId: activeTabId.replace("tab-", "leaf-"),
    panes: Object.fromEntries(order.map(name => ["leaf-" + name, {
      leafId: "leaf-" + name, viewId: "view-" + name, sessionId: "session-" + name, workloadId: "work-" + name,
      title: "zsh", cwd: "/work", environment: { TERM: "xterm-256color", COLORTERM: "truecolor" },
      phase: "live", usage: null, flowBlocked: false, error: null,
    }])),
  };
}

/**
 * 앱을 새로 읽고 실제 종료 포트를 만든다. IPC만 가짜다: app_quit을 받은 시각을 시험 시계로 남긴다.
 * ack는 app_quit_ack의 답을 만든다. 기본값은 값을 돌려주지 않는 옛 셸이다.
 */
async function quitPort(ack: () => Promise<unknown> = async () => undefined) {
  vi.resetModules();
  const { tauriQuitPort } = await import("./quit");
  const quitAt: number[] = [];
  const port = tauriQuitPort({ invoke: async <T>(command: string): Promise<T> => {
    if (command === "app_quit") quitAt.push(performance.now());
    if (command === "app_quit_ack") return await ack() as T;
    return undefined as T;
  }, channel: () => ({}) });
  return { port, quitAt };
}

beforeEach(() => {
  // happy-dom은 Storage 메서드를 처음 읽을 때 그 인스턴스에 묶어 둔다(브라우저는 매번 prototype에서 찾는다).
  // 시험마다 모듈을 새로 읽으므로 저장소도 새로 만들어 이번 모듈이 감싼 메서드가 쓰이게 한다.
  vi.stubGlobal("localStorage", new Storage());
  // 쓰기 시각과 대기 시간을 같은 시험 시계로 잰다.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("종료를 요청하기 직전에 쓴 값이 있으면 0.75초가 지난 뒤에 app_quit을 보낸다", async () => {
  const { port, quitAt } = await quitPort();
  const wroteAt = performance.now();
  localStorage.setItem("iyagi.project.active", JSON.stringify({ id: "default", revision: "r2" }));

  const exited = port.exit();
  await vi.advanceTimersByTimeAsync(749);
  expect(quitAt).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await exited;
  expect(quitAt).toEqual([wroteAt + 750]);
}, BUSY_MACHINE_MS);

it("기다리는 시간은 마지막 쓰기부터 잰다: 지운 지 0.5초가 지났으면 0.25초만 더 기다린다", async () => {
  const { port, quitAt } = await quitPort();
  localStorage.setItem("iyagi.test", "1");
  await vi.advanceTimersByTimeAsync(300);
  const removedAt = performance.now();
  localStorage.removeItem("iyagi.test");
  await vi.advanceTimersByTimeAsync(500);

  const exited = port.exit();
  await vi.advanceTimersByTimeAsync(249);
  expect(quitAt).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await exited;
  expect(quitAt).toEqual([removedAt + 750]);
}, BUSY_MACHINE_MS);

it("0.75초 안에 쓴 것이 없으면 기다리지 않고 종료를 요청한다", async () => {
  const { port, quitAt } = await quitPort();
  // 기다린다면 시험 시계의 타이머에 걸려 이 시험이 시간 초과로 끝난다.
  await port.exit();
  localStorage.setItem("iyagi.test", "1");
  await vi.advanceTimersByTimeAsync(750);
  await port.exit();
  expect(quitAt).toHaveLength(2);
}, BUSY_MACHINE_MS);

/** 저장소 프로세스에 묻는 질문(navigator.storage.persisted)을 가짜로 둔다. 답은 시험이 정한다. */
function storageQuestion(answer: () => Promise<boolean>) {
  const persisted = vi.fn(answer);
  Object.defineProperty(navigator, "storage", { configurable: true, value: { persisted } });
  return persisted;
}
afterEach(() => { Reflect.deleteProperty(navigator, "storage"); });

it("셸이 저장소를 맞추면 쓰기가 저장소 프로세스에 도착했다는 답을 받고 바로 종료를 요청한다", async () => {
  let arrived!: () => void;
  const asked = storageQuestion(() => new Promise<boolean>(resolve => { arrived = () => resolve(false); }));
  const { port, quitAt } = await quitPort(async () => true);
  await port.ack();
  const wroteAt = performance.now();
  localStorage.setItem("iyagi.test", "1");

  const exited = port.exit();
  await vi.advanceTimersByTimeAsync(100);
  // 답이 오기 전에 종료를 요청하면 셸의 맞춤 요청이 아직 가는 중인 쓰기를 앞지른다.
  expect(asked).toHaveBeenCalledTimes(1);
  expect(quitAt).toEqual([]);
  arrived();
  await exited;
  expect(quitAt).toEqual([wroteAt + 100]);
}, BUSY_MACHINE_MS);

it.each<[string, (() => Promise<boolean>) | null]>([
  ["물을 수 없으면(보안 컨텍스트가 아님)", null],
  ["질문이 실패하면", async () => { throw Error("storage process gone"); }],
  ["답이 오지 않으면", () => new Promise<boolean>(() => undefined)],
])("셸이 저장소를 맞춰도 도착을 %s 커밋될 시간을 기다린다", async (_case, answer) => {
  if (answer) storageQuestion(answer);
  const { port, quitAt } = await quitPort(async () => true);
  await port.ack();
  const wroteAt = performance.now();
  localStorage.setItem("iyagi.test", "1");

  const exited = port.exit();
  await vi.advanceTimersByTimeAsync(749);
  expect(quitAt).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await exited;
  expect(quitAt).toEqual([wroteAt + 750]);
}, BUSY_MACHINE_MS);

it("셸이 저장소를 맞추고 최근에 쓴 것이 없으면 묻지 않고 바로 종료를 요청한다", async () => {
  const asked = storageQuestion(async () => false);
  const { port, quitAt } = await quitPort(async () => true);
  await port.ack();
  await port.exit();
  expect(asked).not.toHaveBeenCalled();
  expect(quitAt).toHaveLength(1);
}, BUSY_MACHINE_MS);

it("셸의 답이 아직 오지 않았으면 그 답을 받고 나서 기다릴지 정한다", async () => {
  storageQuestion(async () => false);
  let answer!: (syncs: boolean) => void;
  const { port, quitAt } = await quitPort(() => new Promise<boolean>(resolve => { answer = resolve; }));
  void port.ack();
  localStorage.setItem("iyagi.test", "1");
  const exited = port.exit();
  await vi.advanceTimersByTimeAsync(100);
  expect(quitAt).toEqual([]);
  answer(true);
  await exited;
  expect(quitAt).toHaveLength(1);
}, BUSY_MACHINE_MS);

it.each([
  ["값을 돌려주지 않으면(옛 셸)", async () => undefined],
  ["맞추지 못한다고 답하면(Windows·Linux)", async () => false],
  ["실패하면", async () => { throw Error("ipc closed"); }],
])("셸이 %s 도착을 묻지 않고 커밋될 시간을 기다린다", async (_case, ack) => {
  const asked = storageQuestion(async () => false);
  const { port, quitAt } = await quitPort(ack);
  await port.ack();
  const wroteAt = performance.now();
  localStorage.setItem("iyagi.test", "1");
  const exited = port.exit();
  await vi.advanceTimersByTimeAsync(749);
  expect(quitAt).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await exited;
  expect(quitAt).toEqual([wroteAt + 750]);
  expect(asked).not.toHaveBeenCalled();
}, BUSY_MACHINE_MS);

it("종료 포트가 직접 쓴 마지막 배치도 커밋될 시간이 지난 뒤에 종료를 요청한다", async () => {
  const { port, quitAt } = await quitPort();
  const storage = await import("../../store/workspaceStorage");
  storage.scheduleWorkspaceSave(layout(["a", "b"], "tab-b"));
  // 첫 저장은 커밋될 시간이 지났고, 그 뒤 1초가 안 된 변경은 저장 간격 안에 남아 있다.
  await vi.advanceTimersByTimeAsync(800);
  storage.scheduleWorkspaceSave(layout(["b", "a"], "tab-a"));
  const saved = () => JSON.parse(localStorage.getItem(storage.projectKey("default"))!) as { tabs: { id: string }[] };
  expect(saved().tabs.map(tab => tab.id)).toEqual(["tab-a", "tab-b"]);

  const exitedAt = performance.now();
  const exited = port.exit();
  expect(saved().tabs.map(tab => tab.id)).toEqual(["tab-b", "tab-a"]);
  await vi.advanceTimersByTimeAsync(749);
  expect(quitAt).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await exited;
  expect(quitAt).toEqual([exitedAt + 750]);
}, BUSY_MACHINE_MS);

it("업로드 응답으로 기록한 리비전이 커밋될 시간이 지난 뒤에 종료를 요청한다", async () => {
  const { port, quitAt } = await quitPort();
  const storage = await import("../../store/workspaceStorage");
  const { TerminalProjects } = await import("../../store/terminalProjects");
  const { mockProject } = await import("../daemon/mockProject");
  let answer: Promise<void> | undefined;
  const projects = new TerminalProjects({ terminalProject: async (request: TerminalProjectRequest) => {
    const reply = mockProject(request);
    // 데몬은 저장을 확정했고 응답은 늦게 온다.
    if (answer && request.action === "write") await answer;
    return reply;
  } } as unknown as DaemonClient);
  storage.saveWorkspace(layout(["a", "b"], "tab-b"));
  const local = storage.readWorkspace()!;
  projects.watch(await projects.prepare(local) ?? local);
  const recorded = () => storage.currentProject().revision;
  const daemon = () => {
    const reply = mockProject({ action: "list" });
    return reply.kind === "list" ? reply.projects.find(project => project.id === "default")?.revision : undefined;
  };
  await vi.waitFor(() => { expect(recorded()).toBeTruthy(); expect(recorded()).toBe(daemon()); }, { timeout: BUSY_MACHINE_MS });
  // 앞선 쓰기는 모두 커밋됐고 저장 간격(1초)도 지났다.
  await vi.advanceTimersByTimeAsync(1_000);

  let release!: () => void;
  answer = new Promise<void>(resolve => { release = resolve; });
  const before = recorded();
  storage.scheduleWorkspaceSave(layout(["b", "a"], "tab-a"));
  const exited = port.exit();
  await vi.advanceTimersByTimeAsync(400);
  expect(quitAt).toEqual([]);
  release();
  // waitFor는 확인할 때마다 시험 시계를 10 ms 돌린다: 리비전은 recordedBy보다 최대 10 ms 앞서 기록됐다.
  await vi.waitFor(() => expect(recorded()).not.toBe(before), { timeout: BUSY_MACHINE_MS, interval: 10 });
  const recordedBy = performance.now();
  expect(recorded()).toBe(daemon());
  // 배치를 쓴 지는 0.75초가 넘었지만 리비전을 기록한 지는 0.75초가 안 됐다.
  await vi.advanceTimersByTimeAsync(730);
  expect(quitAt).toEqual([]);
  await vi.advanceTimersByTimeAsync(20);
  await exited;
  expect(quitAt).toHaveLength(1);
  expect(quitAt[0]).toBeGreaterThanOrEqual(recordedBy + 740);
  projects.dispose();
}, BUSY_MACHINE_MS * 3);
