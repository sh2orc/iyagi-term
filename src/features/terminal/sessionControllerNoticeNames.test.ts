/**
 * 터미널이 내는 알림(질문·승인 대기, 응답 종료, 벨, 자원 일시정지)의 터미널 이름.
 *
 * 예전에는 제목만 적어, 같은 탭에 같은 제목의 터미널이 둘이면 두 알림이 똑같이 읽혔다 — 자동 입력 알림은 같은
 * 터미널을 "탭 · 제목 #n"으로 부르는데도. 지금은 같은 이름으로 부르고, 알림 센터가 나중 이름으로 고쳐 보일 수 있게
 * 제목에 든 터미널을 기억한다. 탭에서 뺀(창만 닫은) 터미널의 작업을 뒤늦게 알릴 때는 빠지기 직전의 이름에 닫힘
 * 표시를 붙인다.
 *
 * 작업 종료 알림은 작업을 실행할 때의 제목만 적었고, CLI 훅 알림(제목이 CLI·데몬의 글이다)은 터미널을 적지 않았다 —
 * 둘 다 터미널을 탭에서 뺀 뒤에는 어느 터미널의 일이었는지 남지 않았다. 지금은 작업 종료 알림도 같은 이름으로
 * 부르고, 훅 알림은 이어진 터미널을 실어 알림 센터가 이름을 제목 앞에 붙인다.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InterventionNotice } from "../../generated/InterventionNotice";
import type { Snapshot } from "../../generated/Snapshot";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { DaemonClient, DaemonEvent, DaemonEventListener } from "../daemon/client";
import { MockDaemonClient } from "../daemon/mockClient";
import { resetTransportFeedForTests } from "../daemon/transportFeed";
import { workloadStateText } from "../monitor/statusStrings";
import { useNotificationStore } from "../notifications/notificationStore";
import { noticeTitle, resetTerminalNamesForTests, terminalNames } from "../notifications/terminalNames";
import { agentDisplayName } from "./agentNames";
import { TerminalRegistry, type TerminalLike } from "./registry";
import { SessionController } from "./sessionController";
import { makeLeaf } from "./splitTree";

function fakeTerminal(): TerminalLike {
  return {
    open: () => undefined, write: () => undefined, resize: () => undefined, dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }), hasSelection: () => false, getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined, loadAddon: () => undefined, element: null, options: { fontSize: 13 },
  } satisfies TerminalLike;
}

type Agent = WorkloadSummary["agent"];
const claude = (status: string): Agent => ({ agent: "claude", pid: 42, detected_at_ms: 1, session_status: status });
const suspended: WorkloadSummary["guard"] = { kind: "SUSPENDED", since_ms: "100", reason: "host_memory_pressure", manual: false, partial: false };

function workload(n: number, overrides: Partial<WorkloadSummary> = {}): WorkloadSummary {
  return {
    workload_id: `w${n}`, session_id: `s${n}`, mode: "shell", state: "RUNNING", priority: 1, title: "zsh", cwd: "/work",
    program: "/bin/zsh", reservation_bytes: "0", cpu_slots: 1, enforcement: "observe", root_exited: false,
    cancel_requested: false, connection: "attached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, guard_warning: null,
    protected: false, agent: claude("busy"), ...overrides,
  };
}

function pane(n: number): PaneMeta {
  return {
    leafId: `leaf-${n}`, viewId: `view-${n}`, sessionId: `s${n}`, workloadId: `w${n}`, title: "zsh", terminalTitle: "build",
    cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false, relief: { kind: "NONE" }, protected: false,
  };
}

let baseSnapshot: Snapshot;
let active: SessionController | null = null;
beforeEach(async () => {
  baseSnapshot = await new MockDaemonClient({ resourceIntervalMs: 0 }).systemSnapshot();
});
afterEach(() => {
  active?.dispose();
  active = null;
  vi.unstubAllGlobals();
  resetTransportFeedForTests();
  useNotificationStore.getState().clear();
  useWorkbenchStore.setState({
    tabs: [], activeTabId: null, focusedLeafId: null, panes: {}, workloads: [], workloadById: new Map(),
    workloadBySession: new Map(), queue: [], host: null, revision: 0, toast: null, page: "terminal",
  });
  resetTerminalNamesForTests();
});

/**
 * 탭 "work"에 제목이 같은("build") 두 터미널 leaf-1(s1)·leaf-2(s2)가 나란히 있고, 둘 다 Claude가 돈다. 지금 보는
 * 탭은 다른 탭이다.
 */
async function setup(history: InterventionNotice[] = []) {
  const listeners = new Set<DaemonEventListener>();
  const client = {
    events: { subscribe: (listener: DaemonEventListener) => { listeners.add(listener); return { dispose: () => void listeners.delete(listener) }; } },
    systemSnapshot: async () => ({ ...baseSnapshot, workloads: [workload(1), workload(2)], queue: [] }),
    interventionList: async () => history,
    agentSessionList: async () => [],
    sessionFocus: async () => ({ focused_session_ids: [] }),
    gatewaySetPolicy: async () => ({ enabled: false, blocked: false, pool_strategy: "round_robin" }),
    sessionAttach: async () => { throw new Error("no transport in this test"); },
  } as unknown as DaemonClient;
  const controller = new SessionController({
    client, registry: new TerminalRegistry({ createTerminal: fakeTerminal, createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) }),
    platform: "darwin",
  });
  active = controller;
  controller.start();
  useWorkbenchStore.setState({
    tabs: [
      { kind: "terminal", id: "t1", title: "work", root: { kind: "split", id: "split-1", axis: "row", ratio: 0.5, first: makeLeaf("leaf-1", "view-1", "s1"), second: makeLeaf("leaf-2", "view-2", "s2") } },
      { kind: "terminal", id: "t2", title: "other", root: makeLeaf("leaf-3", "view-3", "s3") },
    ],
    activeTabId: "t2",
    page: "terminal",
    panes: { "leaf-1": pane(1), "leaf-2": pane(2) },
  });
  await controller.restoreWorkspace();
  const emit = (event: DaemonEvent) => { for (const listener of Array.from(listeners)) listener(event); };
  return {
    controller,
    emit,
    change: (n: number, overrides: Partial<WorkloadSummary>) => emit({ kind: "workload.changed", payload: workload(n, overrides) }),
  };
}

const items = () => useNotificationStore.getState().items;
const agent = agentDisplayName("claude");

it("질문·승인 대기 알림은 같은 제목의 터미널을 탭과 순번으로 가려 부른다", async () => {
  const { change } = await setup();
  change(2, { agent: claude("waiting") });
  change(1, { agent: claude("waiting") });
  expect(items().map((item) => [item.interventionKind, item.sessionId, item.title, item.terminal])).toEqual([
    ["question", "s1", `${agent} · work · build #1`, { key: "s1", name: "work · build #1" }],
    ["question", "s2", `${agent} · work · build #2`, { key: "s2", name: "work · build #2" }],
  ]);
});

it("응답 종료 알림도 같은 이름으로 부른다", async () => {
  const { change } = await setup();
  change(2, { agent: claude("idle") });
  expect(items()).toEqual([expect.objectContaining({
    interventionKind: "stop", sessionId: "s2", title: `${agent} · work · build #2`, terminal: { key: "s2", name: "work · build #2" },
  })]);
});

it("벨 알림도 같은 이름으로 부른다", async () => {
  const { controller } = await setup();
  (controller as unknown as { noticeTerminalAttention(leafId: string, sessionId: string, message: string | null): void })
    .noticeTerminalAttention("leaf-2", "s2", null);
  expect(items()).toEqual([expect.objectContaining({
    interventionKind: "notification", sessionId: "s2", title: "work · build #2", detail: t("terminal.bell.detail"),
    terminal: { key: "s2", name: "work · build #2" },
  })]);
});

it("자원 일시정지 알림도 같은 이름으로 부르고, 탭에서 뺀 터미널의 작업은 빠지기 직전의 이름에 닫힘 표시를 붙인다", async () => {
  const { change } = await setup();
  change(2, { guard: suspended });
  expect(items()).toEqual([expect.objectContaining({
    kind: "resource", sessionId: "s2", workloadId: "w2", title: t("notifications.resource.suspended", { title: "work · build #2" }),
    terminal: { key: "s2", name: "work · build #2" },
  })]);

  // leaf-1을 탭에서 뺀다(창만 닫는다 — 작업은 데몬에서 계속 돈다). 그 작업이 뒤늦게 정지되어도 어느 터미널이었는지 안다.
  useWorkbenchStore.getState().applyClose("leaf-1");
  change(1, { guard: suspended });
  const [late] = items();
  expect(late.title).toBe(t("notifications.resource.suspended", { title: t("terminal.closedName", { name: "work · build #1" }) }));
  expect(late.title).toContain("work · build #1 (");
  // 닫힌 터미널의 이름은 더 바뀌지 않는다 — 고쳐 보일 것이 없다.
  expect(late.terminal).toBeUndefined();
});

it("탭에 놓이지 않은 pane은 제목으로 부른다", async () => {
  const { change } = await setup();
  useWorkbenchStore.setState({ tabs: [] });
  change(2, { agent: claude("waiting") });
  expect(items().map((item) => [item.title, item.terminal])).toEqual([[`${agent} · build`, undefined]]);
});

/** 알림 센터가 보여 주는 제목(터미널의 지금 이름으로). */
const shown = () => {
  const { tabs, panes } = useWorkbenchStore.getState();
  return items().map((item) => noticeTitle(item, terminalNames(tabs, panes)));
};
const hook = (n: number, overrides: Partial<InterventionNotice> = {}): InterventionNotice => ({
  reported_at: "2026-12-24T00:00:00Z", report_id: `report-${n}`, kind: "notification", title: "Codex needs your approval",
  detail: "/work", pty_session_id: `s${n}`, ...overrides,
} as InterventionNotice);

it("작업 종료 알림은 같은 제목의 터미널을 탭과 순번으로 가려 부르고, 터미널을 탭에서 빼면 빠지기 직전의 이름으로 남는다", async () => {
  const { change } = await setup();
  const done = workloadStateText("SUCCEEDED");
  change(2, { mode: "managed", state: "SUCCEEDED" });
  change(1, { mode: "managed", state: "SUCCEEDED" });
  // 작업을 실행할 때의 제목("zsh")이 아니라 화면에서 그 터미널을 찾는 이름이다.
  expect(items().map((item) => [item.kind, item.sessionId, item.title, item.terminal])).toEqual([
    ["workload-finished", "s1", `work · build #1 — ${done}`, { key: "s1", name: "work · build #1" }],
    ["workload-finished", "s2", `work · build #2 — ${done}`, { key: "s2", name: "work · build #2" }],
  ]);

  // 끝난 터미널 하나를 닫는다 — 남은 터미널은 지금 이름으로, 닫은 터미널은 닫힘 표시로 읽힌다.
  useWorkbenchStore.getState().applyClose("leaf-1");
  expect(shown()).toEqual([`${t("terminal.closedName", { name: "work · build #1" })} — ${done}`, `build — ${done}`]);
});

it("CLI 훅 알림은 CLI의 글을 그대로 두고 이어진 터미널을 싣는다 — 알림 센터가 그 터미널의 이름을 앞에 붙인다", async () => {
  const { emit } = await setup();
  emit({ kind: "intervention.reported", payload: hook(2) });
  emit({ kind: "intervention.reported", payload: hook(1) });
  // 터미널에 이어지지 않는 알림(디스크 부족 등)은 실어 둘 터미널이 없다.
  const { pty_session_id: _unlinked, ...diskLow } = hook(9, { notification_type: "disk_low", detail: "1.5 GiB" });
  emit({ kind: "intervention.reported", payload: diskLow as InterventionNotice });
  expect(items().map((item) => [item.sessionId, item.title, item.terminal])).toEqual([
    [null, t("notifications.diskLow.title"), undefined],
    ["s1", "Codex needs your approval", { key: "s1", name: null }],
    ["s2", "Codex needs your approval", { key: "s2", name: null }],
  ]);
  expect(shown()).toEqual([t("notifications.diskLow.title"), "work · build #1 · Codex needs your approval", "work · build #2 · Codex needs your approval"]);

  // leaf-1을 탭에서 뺀다 — 먼저 온 알림도, 그 터미널에서 뒤늦게 온 알림(작업은 데몬에서 계속 돈다)도 같은 이름이다.
  useWorkbenchStore.getState().applyClose("leaf-1");
  emit({ kind: "intervention.reported", payload: hook(1, { report_id: "report-late", title: "Codex finished" }) });
  const gone = t("terminal.closedName", { name: "work · build #1" });
  expect(shown()).toEqual([
    `${gone} · Codex finished`, t("notifications.diskLow.title"), `${gone} · Codex needs your approval`, "build · Codex needs your approval",
  ]);
});

it("다른 호스트에서 온 훅 알림은 그 호스트의 터미널로 싣는다 — 이 컴퓨터의 같은 세션 id와 섞이지 않는다", async () => {
  const { controller } = await setup();
  controller.handleEvent({ kind: "intervention.reported", payload: hook(2) }, "h-2");
  expect(items().map((item) => [item.hostId, item.sessionId, item.terminal])).toEqual([["h-2", "s2", { key: "h-2:s2", name: null }]]);
  // 이 컴퓨터의 s2(work · build #2)의 이름을 붙이지 않는다.
  expect(shown()).toEqual(["Codex needs your approval"]);
});

it("다시 켠 뒤 되살린 훅 알림도 이어진 터미널을 싣는다", async () => {
  await setup([hook(2), hook(7, { pty_session_id: "gone" })]);
  await vi.waitFor(() => expect(items()).toHaveLength(2));
  expect(items().map((item) => [item.restored, item.sessionId, item.terminal])).toEqual([
    [true, null, undefined],
    [true, "s2", { key: "s2", name: null }],
  ]);
  expect(shown()).toEqual(["Codex needs your approval", "work · build #2 · Codex needs your approval"]);
});
