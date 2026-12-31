/**
 * 새 터미널의 실행 요청을 보내고 응답을 받기 전에 앱을 새로고침한 경우.
 *
 * 그 자리는 세션을 받기 전이라 저장되지 않는다(저장된 배치는 세션이 있는 자리만 싣는다). 실행은 데몬에 남아 있다.
 * 새로고침한 화면이 뜰 때 이미 떴으면 복원이 자리 없는 세션으로 새 탭에 붙인다. 아직 뜨는 중이면(스냅샷에
 * QUEUED·STARTING) 그때는 붙일 수 없다 — 데몬은 준비되지 않은 세션의 연결을 INVALID_ARGUMENT로 거절한다
 * (`session_recovery::load`). 복원은 그 셸에 "시작 중" 자리를 새 탭으로 먼저 주고, 떴다는 통지에 붙인다: 창 없이 남기지
 * 않고, 다시 띄우지 않으며, 빈 화면으로 보이지 않아 앱이 첫 터미널을 하나 더 열지도 않는다(Workbench는 복원 뒤 탭이
 * 없을 때만 첫 터미널을 연다).
 *
 * 여기의 데몬은 모의 데몬이다. 준비되지 않은 세션의 연결 거절은 데몬 코드를 읽어 옮긴 것이다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentStatus } from "../../generated/AgentStatus";
import type { AttachParams } from "../../generated/AttachParams";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { RpcClientError, type CancelParams, type DaemonEvent } from "../daemon/client";
import { MockDaemonClient } from "../daemon/mockClient";
import { usePreferences } from "../../store/preferences";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { decodeWorkspace, encodeWorkspace } from "../../store/workspaceStorage";
import type { AgentResumeInfo } from "../agentSessions/types";
import { makeLeaf } from "./splitTree";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type TerminalLike } from "./registry";

function fakeTerminal(): TerminalLike {
  return {
    open: () => undefined,
    write: () => undefined,
    resize: () => undefined,
    dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false,
    getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined,
    element: null,
    options: { fontSize: 13 },
  } satisfies TerminalLike;
}

const page = (daemon: MockDaemonClient) => new SessionController({
  client: daemon,
  registry: new TerminalRegistry({
    createTerminal: () => fakeTerminal(),
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
  }),
  platform: "darwin",
  resolveAgentCommand: async (kind) => ({ program: `/tools/${kind}`, argv: [] }),
});

function resetWorkspace(): void {
  useWorkbenchStore.setState({
    tabs: [], panes: {}, activeTabId: null, focusedLeafId: null, workloads: [], queue: [], revision: 0, modal: null, toast: null,
  });
}

const settle = (ms = 30) => new Promise((done) => setTimeout(done, ms));
const panes = () => Object.values(useWorkbenchStore.getState().panes);

const CONVERSATION = "agent-session-0001";
const resume: AgentResumeInfo = {
  recordId: "rec-1", agent: "claude", agentSessionId: CONVERSATION, cwd: "/work/iyagi", title: "iyagi", program: "C:/tools/claude.exe",
};
const stamp = { agent: "claude", pid: 4242, detected_at_ms: 1, session_id: CONVERSATION, session_source: "launch" } as AgentStatus;

/**
 * 화면 1이 터미널 하나를 띄워 둔 채(`alone`이면 없이) `open`으로 하나를 더 연다. 그 실행 요청이 데몬에 닿은 뒤(응답 전)
 * 새로고침하고, 화면 2가 같은 데몬에서 복원한다. `seen`은 화면 2의 첫 스냅샷에 그 실행이 어떻게 보이는지다(null이면
 * 아직 없다). `arrive`는 그 뒤의 데몬 통지다 — 기본은 "떴다"이고, 그때부터 데몬은 그 세션의 연결을 받는다.
 */
async function reloadWhileOpening(options: {
  seen: (launched: WorkloadSummary) => WorkloadSummary | null;
  /** 화면 1이 새 터미널 대신 하는 일(기본은 새 터미널). */
  open?: (first: SessionController) => void;
  /** 다른 터미널이 없다 — 새로고침한 화면에는 저장된 탭이 없고, 입양한 탭이 곧 보이는 탭이다(바로 붙인다). */
  alone?: boolean;
  /** 떴다는 통지가 복원 도중(스냅샷을 적용한 뒤, 자리 없는 세션을 살피기 전)에 온다. */
  arrivesDuringRestore?: boolean;
}) {
  const daemon = new MockDaemonClient({ resourceIntervalMs: 0 });
  const deliver = daemon.workloadLaunch.bind(daemon);
  const requests: LaunchRequest[] = [];
  let hold = false;
  vi.spyOn(daemon, "workloadLaunch").mockImplementation((request: LaunchRequest) => {
    requests.push(request);
    // 붙잡은 실행은 데몬에는 닿지만 응답이 어느 화면에도 오지 않는다(화면 1은 새로고침으로 사라진다).
    if (hold) { void deliver(request); return new Promise(() => undefined); }
    return deliver(request);
  });
  const first = page(daemon);
  if (!options.alone) {
    first.newTerminal();
    // 이 시험의 가짜 터미널은 쓰기 완료를 알리지 않는다 — 붙은 창은 "replaying"에 머문다.
    await vi.waitFor(() => expect(panes().map((pane) => Boolean(pane.sessionId))).toEqual([true]));
  }
  const kept = panes().at(0);
  hold = true;
  if (options.open) options.open(first); else first.newTerminal();
  await vi.waitFor(() => expect(requests).toHaveLength(kept ? 2 : 1));
  expect(panes().filter((pane) => pane.phase === "starting")).toHaveLength(1);

  // 새로고침: 떠나기 직전의 배치가 저장되고 화면은 사라진다.
  const saved = decodeWorkspace(encodeWorkspace(useWorkbenchStore.getState()))!;
  first.dispose();
  await settle();
  resetWorkspace();
  useWorkbenchStore.setState(saved);
  hold = false;
  const before = requests.length;

  const read = daemon.systemSnapshot.bind(daemon);
  const launched = (await read()).workloads.find((w) => w.session_id !== kept?.sessionId)!;
  let ready = false;
  vi.spyOn(daemon, "systemSnapshot").mockImplementation(async () => {
    const snapshot = await read();
    if (ready) return snapshot;
    return { ...snapshot, workloads: snapshot.workloads.flatMap((w) => (w.workload_id === launched.workload_id ? options.seen(w) ?? [] : w)) };
  });
  const attach = daemon.sessionAttach.bind(daemon);
  vi.spyOn(daemon, "sessionAttach").mockImplementation(async (params: AttachParams) => {
    if (!ready && params.session_id === launched.session_id) throw new RpcClientError("INVALID_ARGUMENT", "session journal is unavailable");
    return attach(params);
  });
  ready = options.seen(launched)?.state === "RUNNING";

  const cancelled: string[] = [];
  const cancel = daemon.workloadCancel.bind(daemon);
  vi.spyOn(daemon, "workloadCancel").mockImplementation((params: CancelParams) => {
    cancelled.push(params.workload_id);
    return cancel(params);
  });
  if (options.arrivesDuringRestore) {
    let listener: ((event: DaemonEvent) => void) | undefined;
    const subscribe = daemon.events.subscribe.bind(daemon.events);
    vi.spyOn(daemon.events, "subscribe").mockImplementation((next) => { listener = next; return subscribe(next); });
    // 복원은 스냅샷을 적용한 직후 지난 알림을 읽는다 — 그 호출에 맞춰 통지를 넣는다.
    const list = daemon.interventionList.bind(daemon);
    vi.spyOn(daemon, "interventionList").mockImplementationOnce(() => {
      ready = true;
      listener!({ kind: "workload.changed", payload: launched } as DaemonEvent);
      return list();
    });
  }
  const second = page(daemon);
  second.start();
  await second.restoreWorkspace();
  // 앱은 복원이 끝난 이 시점에 탭이 없으면 첫 터미널을 연다.
  const tabsAfterRestore = useWorkbenchStore.getState().tabs.length;
  await settle(250);
  const emit = (event: DaemonEvent) => {
    const events = daemon as unknown as { emit(event: DaemonEvent): void; scheduleFlush(): void };
    events.emit(event);
    events.scheduleFlush();
  };
  return {
    second, kept, launched, tabsAfterRestore, cancelled,
    /** 복원이 그 실행에 내준 "시작 중" 자리. */
    starting: () => panes().filter((pane) => pane.phase === "starting" && !pane.sessionId),
    /** 데몬이 그 실행의 새 상태를 알린다. */
    async arrive(change: Partial<WorkloadSummary> = {}) {
      const next = { ...launched, ...change };
      ready = next.state === "RUNNING";
      emit({ kind: "workload.changed", payload: next } as DaemonEvent);
      await settle(250);
    },
    /** 그 실행의 세션을 쥔 자리. */
    place: () => panes().filter((pane) => pane.sessionId === launched.session_id),
    /** 화면 2가 보낸 실행 요청. */
    relaunched: () => requests.slice(before),
    daemonWorkloads: async () => (await read()).workloads.length,
    close() { second.stop(); second.dispose(); daemon.dispose(); },
  };
}

beforeEach(() => {
  resetWorkspace();
  usePreferences.setState({ claudeFullAutonomy: true, codexFullAutonomy: true });
});
afterEach(() => vi.restoreAllMocks());

it("이미 뜬 실행은 복원이 새 탭에 붙인다(기준)", async () => {
  const after = await reloadWhileOpening({ seen: (w) => w });
  try {
    expect(after.place()).toHaveLength(1);
    expect(["replaying", "live"]).toContain(after.place()[0].phase);
    expect(useWorkbenchStore.getState().tabs).toHaveLength(2);
    expect(after.relaunched()).toEqual([]);
  } finally { after.close(); }
});

const NOT_STARTED = [["QUEUED", false], ["STARTING", false], ["QUEUED", true], ["STARTING", true]] as const;
const named = (alone: boolean) => (alone ? "다른 터미널 없이" : "다른 터미널이 있을 때");
const CASES = NOT_STARTED.map(([state, alone]) => [state, named(alone), alone] as const);

it.each(CASES)("스냅샷에 %s로 보인 실행은 \"시작 중\" 자리를 받고, 뜨면 그 자리에 붙는다(%s) — 다시 띄우지 않고, 보던 탭과 입력 대상은 그대로다", async (state, _name, alone) => {
  const after = await reloadWhileOpening({ seen: (w) => ({ ...w, state }), alone });
  try {
    // 뜨기 전: 붙일 수 없는 세션에 붙으려다 실패한 창을 만들지 않는다. 자리는 이미 있다(빈 화면이 아니다).
    expect(panes().filter((pane) => pane.phase === "failed")).toEqual([]);
    expect(after.starting()).toHaveLength(1);
    expect(after.tabsAfterRestore).toBe(after.kept ? 2 : 1);
    const place = after.starting()[0].leafId;
    const selected = { tab: useWorkbenchStore.getState().activeTabId, leaf: useWorkbenchStore.getState().focusedLeafId };
    // 보던 탭이 없었으면 그 탭이 보이는 탭이다.
    expect(selected.leaf).toBe(after.kept ? after.kept.leafId : place);

    await after.arrive();

    expect(after.place().map((pane) => pane.leafId)).toEqual([place]);
    expect(after.place()[0]).toMatchObject({ workloadId: after.launched.workload_id, error: null });
    expect(["replaying", "live"]).toContain(after.place()[0].phase);
    const now = useWorkbenchStore.getState();
    expect(now.tabs).toHaveLength(after.kept ? 2 : 1);
    expect({ tab: now.activeTabId, leaf: now.focusedLeafId }).toEqual(selected);
    // 같은 통지가 또 와도 창이 늘지 않는다.
    await after.arrive();
    expect(panes()).toHaveLength(after.kept ? 2 : 1);
    expect(after.relaunched()).toEqual([]);
    expect(after.cancelled).toEqual([]);
    expect(await after.daemonWorkloads()).toBe(after.kept ? 2 : 1);
  } finally { after.close(); }
});

it.each(CASES)("스냅샷에 %s로 보인 실행이 뜨지 못하고 끝나면 그 자리가 실패로 남는다(%s) — 다시 띄우지 않는다", async (state, _name, alone) => {
  const after = await reloadWhileOpening({ seen: (w) => ({ ...w, state }), alone });
  try {
    const place = after.starting()[0].leafId;
    await after.arrive({ state: "FAILED", last_error_code: "SPAWN_FAILED" });
    // 끝난 뒤의 늦은 통지는 아무것도 바꾸지 않는다.
    await after.arrive({ state: "FAILED", last_error_code: "SPAWN_FAILED" });
    const pane = useWorkbenchStore.getState().panes[place];
    expect(pane).toMatchObject({ phase: "failed", sessionId: null, workloadId: null });
    expect(pane.error).toBeTruthy();
    expect(panes()).toHaveLength(after.kept ? 2 : 1);
    expect(after.relaunched()).toEqual([]);
  } finally { after.close(); }
});

it("복원이 자리를 내주기 전에 떴다는 통지가 먼저 와도 그 자리에 붙는다", async () => {
  const after = await reloadWhileOpening({ seen: (w) => ({ ...w, state: "STARTING" }), arrivesDuringRestore: true });
  try {
    expect(after.starting()).toEqual([]);
    expect(after.place()).toHaveLength(1);
    expect(["replaying", "live"]).toContain(after.place()[0].phase);
    expect(panes()).toHaveLength(2);
    expect(after.relaunched()).toEqual([]);
  } finally { after.close(); }
});

it("차례를 기다리는 관리 실행에는 자리를 만들지 않는다(대기열이 다룬다)", async () => {
  const daemon = new MockDaemonClient({ resourceIntervalMs: 0 });
  await daemon.workloadLaunch({
    request_id: "job-request", profile_id: "build", cwd: "/work/iyagi", program: "/usr/bin/make", argv: [], env_overrides: {},
    mode: "managed", executor: { kind: "local" }, cols: 80, rows: 24, priority: 1,
    policy: { reservation_bytes: "0", cpu_slots: 1, enforcement: "advisory" },
  } as unknown as LaunchRequest);
  expect((await daemon.systemSnapshot()).workloads.map((w) => w.state)).toEqual(["QUEUED"]);
  const second = page(daemon);
  try {
    second.start();
    await second.restoreWorkspace();
    await settle(100);
    expect(panes()).toEqual([]);
    expect(useWorkbenchStore.getState().tabs).toEqual([]);
  } finally { second.stop(); second.dispose(); daemon.dispose(); }
});

it("뜨는 동안 그 자리를 닫으면 뜬 세션도 끝낸다(닫힌 터미널의 작업을 남기지 않는다)", async () => {
  const after = await reloadWhileOpening({ seen: (w) => ({ ...w, state: "STARTING" }) });
  try {
    await after.second.closePane(after.starting()[0].leafId);
    expect(after.cancelled).toEqual([]);
    await after.arrive();
    expect(after.place()).toEqual([]);
    expect(after.cancelled).toEqual([after.launched.workload_id]);
    expect(panes().map((pane) => pane.leafId)).toEqual([after.kept!.leafId]);
  } finally { after.close(); }
});

it("뜨는 동안 그 자리를 창만 닫으면 뜬 세션은 남는다", async () => {
  const after = await reloadWhileOpening({ seen: (w) => ({ ...w, state: "STARTING" }) });
  try {
    await after.second.closePane(after.starting()[0].leafId, false);
    await after.arrive();
    expect(after.place()).toEqual([]);
    expect(after.cancelled).toEqual([]);
    expect(await after.daemonWorkloads()).toBe(2);
  } finally { after.close(); }
});

it("스냅샷에 없던 실행은 떠도 입양하지 않는다 — 이 화면이 방금 연 터미널과 구별할 근거가 없다(기존 규칙)", async () => {
  const after = await reloadWhileOpening({ seen: () => null });
  try {
    await after.arrive();
    expect(after.place()).toEqual([]);
    expect(useWorkbenchStore.getState().tabs).toHaveLength(1);
    expect(after.relaunched()).toEqual([]);
  } finally { after.close(); }
});

it("뜨는 중이던 실행이 저장된 자리의 \"이어서 열기\"였어도 다시 띄우지 않는다 — 뜬 실행은 한 자리에만 붙고, 저장된 자리는 버튼으로 남는다", async () => {
  const after = await reloadWhileOpening({
    seen: (w) => ({ ...w, state: "STARTING" }),
    // 화면 1: 끝난 대화가 든 자리를 옆에 두고 그 자리에서 이어서 연다.
    open: (first) => {
      const ended: PaneMeta = {
        leafId: "leaf-ended", viewId: "view-ended", sessionId: null, workloadId: null, title: "Claude", cwd: "/work/iyagi",
        phase: "exited", error: null, usage: null, flowBlocked: false, resume,
      };
      useWorkbenchStore.setState((s) => ({
        tabs: [...s.tabs, { kind: "terminal" as const, id: "tab-ended", title: "대화", root: makeLeaf(ended.leafId, ended.viewId, null) }],
        panes: { ...s.panes, [ended.leafId]: ended },
      }));
      first.retryPane(ended.leafId);
    },
  });
  try {
    expect(after.relaunched()).toEqual([]);
    // 데몬은 셸 실행에 대화 ID를 곧바로 찍지 않는다(감시 루프가 CLI의 세션 파일에서 나중에 읽는다) — 떴다는 통지에는 없다.
    await after.arrive();
    expect(after.place()).toHaveLength(1);
    expect(after.place()[0].leafId).not.toBe("leaf-ended");
    expect(useWorkbenchStore.getState().panes["leaf-ended"]).toMatchObject({ sessionId: null, phase: "exited" });
    expect(useWorkbenchStore.getState().panes["leaf-ended"].resume?.agentSessionId).toBe(CONVERSATION);
    // 대화 ID가 찍힌 뒤에도 같은 대화를 또 띄우지 않는다.
    await after.arrive({ agent: stamp });
    expect(after.relaunched()).toEqual([]);
    expect(after.place()).toHaveLength(1);
  } finally { after.close(); }
});
