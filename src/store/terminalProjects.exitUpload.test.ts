import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { base64ToBytes, bytesToBase64 } from "../features/daemon/base64";
import type { DaemonClient } from "../features/daemon/client";
import type { TerminalProjectRequest } from "../generated/TerminalProjectRequest";
import { sameLayout } from "./sameLayout";
import type { SavedWorkspace } from "./workspaceStorage";

// 다른 작업이 CPU를 쓰는 장비에서도 업로드 확인을 기다릴 수 있게 한다.
const BUSY_MACHINE_MS = 20_000;

/** 터미널 탭들과, monitor가 참이면 통합 관제 탭. 관제 탭은 로컬에만 저장하고 데몬에는 올리지 않는다. */
function layout(order: string[], activeTabId: string, monitor = true): SavedWorkspace {
  return {
    tabs: [
      ...order.map((name): SavedWorkspace["tabs"][number] => ({ id: "tab-" + name, kind: "terminal", title: name, root: {
        kind: "leaf", id: "leaf-" + name, session_id: "session-" + name, view_id: "view-" + name,
      } })),
      ...(monitor ? [{ kind: "fleet" as const, id: "fleet", title: "통합 관제", visit: 1 }] : []),
    ],
    activeTabId, focusedLeafId: activeTabId === "fleet" ? null : activeTabId.replace("tab-", "leaf-"),
    panes: Object.fromEntries(order.map(name => ["leaf-" + name, {
      leafId: "leaf-" + name, viewId: "view-" + name, sessionId: "session-" + name, workloadId: "work-" + name,
      // 앱이 터미널을 시작할 때 기록하는 순서 그대로(sessionController): 키 순서가 알파벳순이 아니다.
      title: "zsh", cwd: "/work", environment: { TERM: "xterm-256color", COLORTERM: "truecolor" },
      phase: "live", usage: null, flowBlocked: false, error: null,
    }])),
  };
}
const ids = (state: { tabs: { id: string }[] }) => state.tabs.map(tab => tab.id);

// 실제 데몬은 보관본을 객체 키 순서로 다시 직렬화해 돌려준다(serde_json). 브라우저용 모의 데몬은 받은 순서를 유지한다.
function inDaemonKeyOrder(data_b64: string): string {
  const sorted = (_key: string, value: unknown) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value;
  return bytesToBase64(new TextEncoder().encode(JSON.stringify(JSON.parse(new TextDecoder().decode(base64ToBytes(data_b64))), sorted)));
}

/** 앱을 새로 시작한다: 저장 모듈의 메모리 상태는 버리고 localStorage와 데몬 보관본만 이어진다. */
async function launch(first?: SavedWorkspace) {
  vi.resetModules();
  const storage = await import("./workspaceStorage");
  const { TerminalProjects } = await import("./terminalProjects");
  const { mockProject } = await import("../features/daemon/mockProject");
  const { tauriQuitPort } = await import("../features/app/quit");
  const app: { quitting: boolean; gone: boolean; answer?: Promise<void>; refuse?: boolean } = { quitting: false, gone: false };
  const unanswered = () => new Promise<never>(() => undefined);
  const projects = new TerminalProjects({ terminalProject: async (request: TerminalProjectRequest) => {
    if (app.gone) return unanswered();
    if (app.refuse && request.action === "write") throw Error("daemon unavailable");
    const reply = mockProject(request);
    // 데몬은 저장을 확정했지만 응답이 닿기 전에 앱이 끝났다.
    if (app.quitting && request.action === "write" && request.complete) { app.gone = true; return unanswered(); }
    // 데몬은 저장을 확정했고 응답은 늦게 온다. 그 전에 앱이 끝났으면 받을 곳이 없다.
    if (app.answer && request.action === "write") { await app.answer; if (app.gone) return unanswered(); }
    return reply.kind === "chunk" ? { ...reply, data_b64: inDaemonKeyOrder(reply.data_b64) } : reply;
  } } as unknown as DaemonClient);
  if (first) storage.saveWorkspace(first);
  const local = storage.readWorkspace()!;
  // sessionController의 시작 복원과 같은 선택: 복구본을 받으면 그것을, 아니면 로컬 배치를 화면에 쓴다.
  const shown = await projects.prepare(local) ?? local;
  projects.watch(shown);
  const checkpoint = () => {
    const reply = mockProject({ action: "list" });
    const row = reply.kind === "list" ? reply.projects.find(project => project.id === "default") : undefined;
    if (!row) return null;
    const chunk = mockProject({ action: "read", id: row.id, revision: row.revision, offset: 0 });
    const saved = chunk.kind === "chunk" ? JSON.parse(new TextDecoder().decode(base64ToBytes(chunk.data_b64))) : null;
    return { revision: row.revision, tabs: ids(saved), activeTabId: saved.activeTabId as string | null };
  };
  const key = storage.projectKey("default");
  const recorded = () => storage.currentProject().revision;
  const saved = () => JSON.parse(localStorage.getItem(key)!) as { tabs: { id: string }[]; activeTabId: string | null };
  /** 데몬이 현재 로컬 배치를 확인하고 그 리비전이 로컬에 기록될 때까지 기다린다. */
  const acknowledged = () => vi.waitFor(() => {
    expect(recorded()).toBeTruthy();
    expect(recorded()).toBe(checkpoint()?.revision);
  }, { timeout: BUSY_MACHINE_MS });
  // 실제 종료 포트에 IPC만 가짜다: 네이티브 종료를 요청한 순간의 데몬 보관본과 로컬 기록을 남기고, 그 뒤로 앱은 없다.
  const exits: { daemon: ReturnType<typeof checkpoint>; recorded: string | null }[] = [];
  const port = tauriQuitPort({ invoke: async <T>(command: string): Promise<T> => {
    if (command === "app_quit") { exits.push({ daemon: checkpoint(), recorded: recorded() }); app.gone = true; }
    return undefined as T;
  }, channel: () => ({}) });
  return { storage, projects, app, shown, key, checkpoint, recorded, saved, acknowledged, port, exits };
}

/** 데몬이 저장은 확정하되 응답을 늦춘다. 돌려받은 함수를 부르면 밀린 응답이 온다. */
function holdAnswers(session: Awaited<ReturnType<typeof launch>>) {
  let release!: () => void;
  session.app.answer = new Promise<void>(resolve => { release = resolve; });
  return release;
}

/** 이 창의 마지막 저장은 데몬에 닿지 못했고, 그 사이 다른 창이 탭 하나만 남긴 배치를 저장했다. 그다음 실행을 돌려준다. */
async function startAfterAnotherWindowSaved() {
  const first = await launch(layout(["a", "b"], "tab-b"));
  await first.acknowledged();
  first.app.gone = true;
  first.storage.saveWorkspace(layout(["b", "a"], "tab-a"));
  const { mockProject } = await import("../features/daemon/mockProject");
  mockProject({ action: "write", id: "default", name: "Default", revision: first.recorded(), upload: crypto.randomUUID(), offset: 0, complete: true,
    data_b64: bytesToBase64(new TextEncoder().encode(first.storage.encodeWorkspace(layout(["a"], "tab-a", false)))) });
  return launch();
}

/** 저장 간격 안의 마지막 변경을 종료 직전에 쓰고(앱의 종료 포트가 하는 일), 데몬이 확정한 직후 앱이 끝난다. */
async function quitDuringUpload(session: Awaited<ReturnType<typeof launch>>, changed: SavedWorkspace) {
  const before = session.recorded();
  session.app.quitting = true;
  session.storage.scheduleWorkspaceSave(changed);
  session.storage.flushWorkspaceSave();
  await vi.waitFor(() => expect(session.checkpoint()?.revision).not.toBe(before), { timeout: BUSY_MACHINE_MS });
  // 데몬 보관본은 새 리비전인데 로컬 기록은 이전 리비전에 머문다.
  expect(session.recorded()).toBe(before);
}

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, raw: string) => { store.set(key, raw); },
    removeItem: (key: string) => { store.delete(key); },
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("객체 키 순서만 다른 배치는 같은 배치로, 탭 순서나 값이 다른 배치는 다른 배치로 본다", () => {
  const saved = '{"tabs":[{"id":"a"},{"id":"b"}],"panes":{"x":{"environment":{"TERM":"xterm","COLORTERM":"truecolor"}}}}';
  expect(sameLayout(saved, '{"panes":{"x":{"environment":{"COLORTERM":"truecolor","TERM":"xterm"}}},"tabs":[{"id":"a"},{"id":"b"}]}')).toBe(true);
  expect(sameLayout(saved, '{"panes":{"x":{"environment":{"COLORTERM":"truecolor","TERM":"xterm"}}},"tabs":[{"id":"b"},{"id":"a"}]}')).toBe(false);
  expect(sameLayout(saved, '{"panes":{"x":{"environment":{"COLORTERM":"24bit","TERM":"xterm"}}},"tabs":[{"id":"a"},{"id":"b"}]}')).toBe(false);
});

it.each([
  ["관제 탭 없이 터미널 탭", "tab-a", false],
  ["관제 탭을 열어 둔 채 터미널 탭", "tab-a", true],
  ["통합 관제 탭", "fleet", true],
])("%s을 보던 중 종료가 저장 확인을 끊어도 다음 실행은 내 업로드를 충돌로 알리지 않고 로컬 배치와 자동 저장을 유지한다", async (_viewing, active, monitor) => {
  const kept = monitor ? ["tab-b", "tab-a", "fleet"] : ["tab-b", "tab-a"];
  const first = await launch(layout(["a", "b"], "tab-b", monitor));
  await first.acknowledged();
  await quitDuringUpload(first, layout(["b", "a"], active, monitor));

  const second = await launch();
  expect(second.projects.failed()).toBe(false);
  expect(ids(second.shown)).toEqual(kept);
  expect(second.shown.activeTabId).toBe(active);
  expect(ids(second.saved())).toEqual(kept);
  expect(second.recorded()).toBe(second.checkpoint()?.revision);
  // 자동 저장이 막히지 않았다: 다음 변경이 데몬 보관본에 올라간다.
  second.storage.saveWorkspace(layout(["a", "b"], "tab-a", monitor));
  await vi.waitFor(() => expect(second.checkpoint()).toMatchObject({ tabs: ["tab-a", "tab-b"], activeTabId: "tab-a" }), { timeout: BUSY_MACHINE_MS });
  await second.acknowledged();
  expect(second.projects.failed()).toBe(false);
}, BUSY_MACHINE_MS * 3);

it("저장 확인이 끊긴 뒤 탭을 원래대로 되돌려도 다음 실행이 데몬 사본으로 덮어쓰지 않는다", async () => {
  const original = layout(["a", "b"], "tab-b");
  const first = await launch(original);
  await first.acknowledged();
  await quitDuringUpload(first, layout(["b", "a"], "tab-a"));

  // 다음 실행에서 순서와 선택을 되돌리고, 그 저장이 데몬에 닿기 전에 다시 종료한다.
  const second = await launch();
  second.app.gone = true;
  second.storage.saveWorkspace(original);

  const third = await launch();
  expect(third.projects.failed()).toBe(false);
  expect(ids(third.shown)).toEqual(["tab-a", "tab-b", "fleet"]);
  expect(third.shown.activeTabId).toBe("tab-b");
  expect(ids(third.saved())).toEqual(["tab-a", "tab-b", "fleet"]);
  await vi.waitFor(() => expect(third.checkpoint()).toMatchObject({ tabs: ["tab-a", "tab-b"], activeTabId: "tab-b" }), { timeout: BUSY_MACHINE_MS });
  await third.acknowledged();
}, BUSY_MACHINE_MS * 3);

it("종료 직전의 로컬 저장이 디스크에 닿지 못했어도 데몬에 올라간 마지막 배치를 받고 열려 있던 관제 탭을 남긴다", async () => {
  const first = await launch(layout(["a", "b"], "tab-b"));
  await first.acknowledged();
  const onDisk = localStorage.getItem(first.key)!;
  await quitDuringUpload(first, layout(["b", "a"], "tab-a"));
  // 웹뷰가 종료 직전의 localStorage 쓰기를 디스크로 옮기지 못했다: 확인된 이전 배치가 남는다.
  localStorage.setItem(first.key, onDisk);

  const second = await launch();
  expect(second.projects.failed()).toBe(false);
  expect(ids(second.shown)).toEqual(["tab-b", "tab-a", "fleet"]);
  expect(second.shown.activeTabId).toBe("tab-a");
  expect(ids(second.saved())).toEqual(["tab-b", "tab-a", "fleet"]);
  await second.acknowledged();
}, BUSY_MACHINE_MS * 3);

it("모두 종료해 비운 배치의 로컬 저장이 디스크에 닿지 못했어도 닫힌 관제 탭을 되살리지 않는다", async () => {
  const first = await launch(layout(["a", "b"], "tab-b"));
  await first.acknowledged();
  const onDisk = localStorage.getItem(first.key)!;
  await quitDuringUpload(first, { tabs: [], panes: {}, activeTabId: null, focusedLeafId: null });
  localStorage.setItem(first.key, onDisk);

  const second = await launch();
  expect(second.projects.failed()).toBe(false);
  expect(second.shown.tabs).toEqual([]);
  expect(second.saved().tabs).toEqual([]);
}, BUSY_MACHINE_MS * 3);

it("다른 창이 다른 배치를 저장했으면 관제 탭이 열려 있어도 충돌로 알리고 어느 쪽도 덮어쓰지 않는다", async () => {
  const second = await startAfterAnotherWindowSaved();
  expect(second.projects.failed()).toBe(true);
  expect(ids(second.shown)).toEqual(["tab-b", "tab-a", "fleet"]);
  expect(ids(second.saved())).toEqual(["tab-b", "tab-a", "fleet"]);
  expect(second.checkpoint()).toMatchObject({ tabs: ["tab-a"], activeTabId: "tab-a" });
  expect(second.recorded()).not.toBe(second.checkpoint()?.revision);
}, BUSY_MACHINE_MS * 3);

// 종료 포트(quit.ts): 마지막 배치를 쓴 뒤 그 업로드와 리비전 기록을 기다렸다가 네이티브 종료를 요청한다.

it("앞선 업로드의 응답을 기다리던 중에 종료해도 마지막 배치까지 올리고 리비전을 기록한 뒤에 종료를 요청한다", async () => {
  const first = await launch(layout(["a", "b"], "tab-b"));
  await first.acknowledged();
  // 탭을 옮긴 배치는 바로 쓰여 업로드 응답을 기다리고, 이어서 고른 탭은 1초 저장 간격 안에 남아 있다.
  const answer = holdAnswers(first);
  first.storage.scheduleWorkspaceSave(layout(["b", "a"], "tab-b"));
  await vi.waitFor(() => expect(first.checkpoint()).toMatchObject({ tabs: ["tab-b", "tab-a"], activeTabId: "tab-b" }), { timeout: BUSY_MACHINE_MS });
  first.storage.scheduleWorkspaceSave(layout(["b", "a"], "tab-a"));

  const exited = first.port.exit();
  await new Promise(resolve => setTimeout(resolve, 20));
  // 종료 포트가 마지막 배치를 로컬에 썼고, 데몬의 응답 전에는 네이티브 종료를 요청하지 않는다.
  expect(first.saved().activeTabId).toBe("tab-a");
  expect(first.exits).toEqual([]);
  answer();
  await exited;
  expect(first.exits).toHaveLength(1);
  expect(first.exits[0].daemon).toMatchObject({ tabs: ["tab-b", "tab-a"], activeTabId: "tab-a" });
  expect(first.exits[0].recorded).toBe(first.exits[0].daemon?.revision);

  const second = await launch();
  expect(second.projects.failed()).toBe(false);
  expect(ids(second.shown)).toEqual(["tab-b", "tab-a", "fleet"]);
  expect(second.shown.activeTabId).toBe("tab-a");
}, BUSY_MACHINE_MS * 3);

it("데몬이 응답하지 않으면 1초까지만 기다렸다가 종료를 요청하고, 다음 실행은 끊긴 내 업로드를 충돌로 알리지 않는다", async () => {
  const first = await launch(layout(["a", "b"], "tab-b"));
  await first.acknowledged();
  first.app.answer = new Promise(() => undefined);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  first.storage.scheduleWorkspaceSave(layout(["b", "a"], "tab-a"));

  const exited = first.port.exit();
  await vi.advanceTimersByTimeAsync(999);
  expect(first.exits).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await exited;
  expect(first.exits).toHaveLength(1);
  vi.useRealTimers();

  const second = await launch();
  expect(second.projects.failed()).toBe(false);
  expect(ids(second.shown)).toEqual(["tab-b", "tab-a", "fleet"]);
  expect(second.recorded()).toBe(second.checkpoint()?.revision);
}, BUSY_MACHINE_MS * 3);

it("다른 창과 충돌해 자동 저장이 멈춘 동안에는 기다리지 않고 종료를 요청하며 마지막 배치는 로컬에 남긴다", async () => {
  const second = await startAfterAnotherWindowSaved();
  expect(second.projects.failed()).toBe(true);
  // 가짜 시계를 돌리지 않는다: 한도까지 기다리는 종료는 끝나지 않는다.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  second.storage.scheduleWorkspaceSave(layout(["a", "b"], "tab-a"));

  await second.port.exit();
  expect(second.exits).toHaveLength(1);
  expect(ids(second.saved())).toEqual(["tab-a", "tab-b", "fleet"]);
  expect(second.exits[0].daemon).toMatchObject({ tabs: ["tab-a"] });
}, BUSY_MACHINE_MS * 3);

it("정리된(dispose) 연결의 끝나지 않은 업로드는 종료를 붙잡지 않는다", async () => {
  const first = await launch(layout(["a", "b"], "tab-b"));
  await first.acknowledged();
  first.app.answer = new Promise(() => undefined);
  first.storage.scheduleWorkspaceSave(layout(["b", "a"], "tab-a"));
  first.projects.dispose();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  await first.port.exit();
  expect(first.exits).toHaveLength(1);
}, BUSY_MACHINE_MS * 3);

it("종료 중에 업로드가 실패해도 한도까지 기다리지 않고 종료 요청을 그대로 보낸다", async () => {
  const first = await launch(layout(["a", "b"], "tab-b"));
  await first.acknowledged();
  first.app.refuse = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  first.storage.scheduleWorkspaceSave(layout(["b", "a"], "tab-a"));

  await first.port.exit();
  expect(first.exits).toHaveLength(1);
  expect(ids(first.saved())).toEqual(["tab-b", "tab-a", "fleet"]);
  vi.useRealTimers();
  await vi.waitFor(() => expect(first.projects.failed()).toBe(true), { timeout: BUSY_MACHINE_MS });
}, BUSY_MACHINE_MS * 3);
