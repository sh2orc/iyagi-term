/**
 * "이어서 열기"의 실행 요청을 보내고 응답을 받기 전에 앱을 새로고침한 경우.
 *
 * 그 자리는 세션을 받기 전이라 대화 기록만 저장된다. 실행은 데몬에 남아 있다 — 떴으면 대화 ID가 찍혀 있고(데몬이
 * 실행 인수에서 읽는다: 그 CLI를 확인하기 전에는 `launch_stamp`, 확인한 뒤에는 `agent`), 아직 뜨는 중이면 어느
 * 대화인지 스냅샷으로는 알 수 없다. 새로고침한 화면의 복원은 그 실행을
 * 알아봐야 한다: 뜬 실행은 같은 자리에 붙이고(새 탭으로 빼고 원래 자리를 끝난 창으로 남기지 않는다), 뜨는 중이면 같은
 * 대화를 또 띄우지 않는다(버튼으로 남긴다).
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentStatus } from "../../generated/AgentStatus";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { MockDaemonClient } from "../daemon/mockClient";
import { usePreferences } from "../../store/preferences";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { decodeWorkspace, encodeWorkspace } from "../../store/workspaceStorage";
import type { AgentResumeInfo } from "../agentSessions/types";
import { t } from "../../i18n";
import { makeLeaf } from "./splitTree";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type TerminalLike } from "./registry";

const CONVERSATION = "agent-session-0001";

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

const registry = () => new TerminalRegistry({
  createTerminal: () => fakeTerminal(),
  createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
});

const resume = (agentSessionId = CONVERSATION): AgentResumeInfo => ({
  recordId: "rec-1", agent: "claude", agentSessionId, cwd: "/work/iyagi", title: "iyagi", program: "C:/tools/claude.exe",
});

/** 끝난 대화를 가리키는 저장된 자리(세션 없음) — 복원이 그 자리에서 이어서 연다. */
const endedPane = (leafId: string, info = resume()): PaneMeta => ({
  leafId, viewId: `view-${leafId}`, sessionId: null, workloadId: null, title: "Claude", cwd: "/work/iyagi",
  phase: "exited", error: null, usage: null, flowBlocked: false, resume: info,
});

function resetWorkspace(): void {
  useWorkbenchStore.setState({
    tabs: [], panes: {}, activeTabId: null, focusedLeafId: null, workloads: [], queue: [], revision: 0, modal: null, toast: null,
  });
}

function seedWorkspace(...panes: PaneMeta[]): void {
  const leaves = panes.map((pane) => makeLeaf(pane.leafId, pane.viewId, pane.sessionId));
  useWorkbenchStore.setState({
    tabs: [{
      kind: "terminal", id: "tab-1", title: "탭 1",
      root: leaves.slice(1).reduce((first, second) => ({ kind: "split" as const, id: `split-${second.id}`, axis: "row" as const, ratio: 0.5, first, second }), leaves[0] as ReturnType<typeof makeLeaf>),
    }],
    panes: Object.fromEntries(panes.map((pane) => [pane.leafId, pane])),
    activeTabId: "tab-1",
    focusedLeafId: panes[0].leafId,
  });
}

/** 저장된 배치는 실행 파일 경로를 싣지 않는다 — 새로고침한 화면은 CLI를 다시 찾는다. */
const page = (daemon: MockDaemonClient) => new SessionController({
  client: daemon, registry: registry(), platform: "darwin",
  resolveAgentCommand: async (kind) => ({ program: `/tools/${kind}`, argv: [] }),
});

const stamp = (sessionId = CONVERSATION): AgentStatus =>
  ({ agent: "claude", pid: 4242, detected_at_ms: 1, session_id: sessionId, session_source: "launch" }) as AgentStatus;

/**
 * 화면 1이 저장된 자리를 이어서 열고, 실행 요청이 나간 뒤(응답 전) 새로고침한다. 화면 2가 같은 데몬에서 복원한다.
 * `reaches`가 false면 그 요청은 데몬에 닿지 않았다. `seen`은 화면 2의 스냅샷에서 그 실행이 어떻게 보이는지다.
 */
async function reloadWhileResuming(options: {
  panes: PaneMeta[];
  reaches?: boolean;
  /** 대기열에서 차례를 기다리는 관리 실행이 하나 있다(재개와 무관하다). */
  queuedJob?: boolean;
  seen?: (launched: WorkloadSummary) => WorkloadSummary;
}) {
  const daemon = new MockDaemonClient({ resourceIntervalMs: 0 });
  const deliver = daemon.workloadLaunch.bind(daemon);
  const requests: LaunchRequest[] = [];
  let reaches = options.reaches ?? true;
  // 응답은 어느 화면에도 닿지 않는다(화면 1은 새로고침으로 사라지고, 화면 2의 요청은 세기만 한다).
  vi.spyOn(daemon, "workloadLaunch").mockImplementation((request: LaunchRequest) => {
    requests.push(request);
    if (reaches) void deliver(request);
    return new Promise(() => undefined);
  });
  if (options.queuedJob) {
    void deliver({
      request_id: "job-request", profile_id: "build", cwd: "/work/iyagi", program: "/usr/bin/make", argv: [], env_overrides: {},
      mode: "managed", executor: { kind: "local" }, cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "0", cpu_slots: 1, enforcement: "advisory" },
    } as unknown as LaunchRequest);
  }
  seedWorkspace(...options.panes);
  const first = page(daemon);
  await first.restoreWorkspace();
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(useWorkbenchStore.getState().panes[options.panes[0].leafId].phase).toBe("starting");

  // 새로고침: 떠나기 직전의 배치가 저장되고(세션 없는 자리는 대화 기록만), 화면은 사라진다.
  const saved = decodeWorkspace(encodeWorkspace(useWorkbenchStore.getState()))!;
  first.dispose();
  resetWorkspace();
  useWorkbenchStore.setState(saved);
  reaches = false;
  const before = requests.length;
  const read = daemon.systemSnapshot.bind(daemon);
  const launched = (await read()).workloads[0] as WorkloadSummary | undefined;
  vi.spyOn(daemon, "systemSnapshot").mockImplementation(async () => {
    const snapshot = await read();
    return { ...snapshot, workloads: snapshot.workloads.map((w) => options.seen?.(w) ?? w) };
  });
  const second = page(daemon);
  await second.restoreWorkspace();
  // 복원 뒤의 자동 재개는 곧바로 나간다(기준 시험이 같은 대기로 요청을 본다).
  await new Promise((done) => setTimeout(done, 250));
  const state = useWorkbenchStore.getState();
  return {
    second, launched,
    /** 화면 2가 보낸 실행 요청의 명령행. */
    relaunched: requests.slice(before).map((request) => [request.program, ...request.argv].join(" ")),
    tabs: state.tabs.length,
    panes: state.panes,
  };
}

beforeEach(() => {
  resetWorkspace();
  usePreferences.setState({ claudeFullAutonomy: true, codexFullAutonomy: true });
});
afterEach(() => vi.restoreAllMocks());

it.each([
  ["", false],
  [" — 대기열에서 기다리는 관리 실행이 있어도", true],
] as const)("요청이 데몬에 닿지 않았으면 새로고침한 화면이 그 자리에서 한 번 이어서 연다(기준)%s", async (_name, queuedJob) => {
  const after = await reloadWhileResuming({ panes: [endedPane("leaf-1")], reaches: false, queuedJob });
  try {
    expect(after.launched?.state).toBe(queuedJob ? "QUEUED" : undefined);
    expect(after.relaunched).toHaveLength(1);
    expect(after.relaunched[0]).toContain(CONVERSATION);
    expect(after.panes["leaf-1"].phase).toBe("starting");
  } finally { after.second.dispose(); }
});

/** 데몬이 그 대화를 알리는 두 칸: 확정된 AI 터미널(`agent`)과 확인 전의 임시 식별(`launch_stamp`). */
const HELD = [["확정된 AI 터미널", "agent"], ["확인 전의 임시 식별", "launch_stamp"]] as const;

it.each(HELD)("실행이 이미 떴으면(%s) 다시 띄우지 않고 그 실행을 같은 자리에 붙인다", async (_name, field) => {
  const after = await reloadWhileResuming({
    panes: [endedPane("leaf-1")], seen: (w) => ({ ...w, agent: null, [field]: stamp() }),
  });
  try {
    expect(after.relaunched).toEqual([]);
    // 새 탭으로 빠지지 않고, 원래 자리가 끝난 창으로 남지 않는다.
    expect(after.tabs).toBe(1);
    expect(Object.keys(after.panes)).toEqual(["leaf-1"]);
    expect(after.panes["leaf-1"]).toMatchObject({ sessionId: after.launched!.session_id, workloadId: after.launched!.workload_id });
    expect(["replaying", "live"]).toContain(after.panes["leaf-1"].phase);
    expect(after.panes["leaf-1"].resume?.agentSessionId).toBe(CONVERSATION);
  } finally { after.second.dispose(); }
});

it.each(["QUEUED", "STARTING"] as const)("실행이 아직 뜨는 중(%s)이면 같은 대화를 또 띄우지 않고 버튼으로 남긴다", async (state) => {
  const after = await reloadWhileResuming({ panes: [endedPane("leaf-1")], seen: (w) => ({ ...w, state, agent: null }) });
  try {
    expect(after.relaunched).toEqual([]);
    expect(after.panes["leaf-1"]).toMatchObject({ phase: "exited", sessionId: null });
    expect(after.panes["leaf-1"].resume?.agentSessionId).toBe(CONVERSATION);
  } finally { after.second.dispose(); }
});

it.each(HELD)("떠 있는 실행이 다른 대화면(%s) 이 자리에 붙이지 않고 저장된 대화를 이어서 연다", async (_name, field) => {
  const after = await reloadWhileResuming({
    panes: [endedPane("leaf-1")], seen: (w) => ({ ...w, agent: null, [field]: stamp("another-conversation") }),
  });
  try {
    expect(after.relaunched).toHaveLength(1);
    expect(after.relaunched[0]).toContain(CONVERSATION);
    expect(after.panes["leaf-1"]).toMatchObject({ phase: "starting", sessionId: null });
    // 창이 없는 그 실행은 지금처럼 새 탭으로 온다.
    expect(after.tabs).toBe(2);
  } finally { after.second.dispose(); }
});

it("같은 대화를 가리키는 자리가 둘이면 하나만 그 실행을 받고 나머지는 버튼으로 남는다", async () => {
  const after = await reloadWhileResuming({
    panes: [endedPane("leaf-1"), endedPane("leaf-2")], seen: (w) => ({ ...w, agent: stamp() }),
  });
  try {
    expect(after.relaunched).toEqual([]);
    expect(after.tabs).toBe(1);
    expect(Object.values(after.panes).map((pane) => pane.sessionId).sort()).toEqual([null, after.launched!.session_id].sort());
    const waiting = Object.values(after.panes).find((pane) => pane.sessionId === null)!;
    expect(waiting).toMatchObject({ phase: "exited" });
    expect(waiting.resume?.agentSessionId).toBe(CONVERSATION);
  } finally { after.second.dispose(); }
});

it.each(HELD)("다른 창이 띄운 같은 대화(%s)는 또 띄우지 않고 그 터미널로 간다", async (_name, field) => {
  const daemon = new MockDaemonClient({ resourceIntervalMs: 0 });
  const launch = vi.spyOn(daemon, "workloadLaunch");
  seedWorkspace(endedPane("leaf-1"), {
    leafId: "leaf-live", viewId: "view-live", sessionId: "s-live", workloadId: "w-live", title: "zsh", cwd: "/work/iyagi",
    phase: "live", error: null, usage: null, flowBlocked: false,
  });
  useWorkbenchStore.setState({
    workloads: [{ workload_id: "w-live", session_id: "s-live", state: "RUNNING", mode: "shell", [field]: stamp() } as unknown as WorkloadSummary],
  });
  const controller = page(daemon);
  try {
    await controller.resumeAgentSession(resume(), { leafId: "leaf-1" });
    expect(launch).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("leaf-live");
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.resume.alreadyRunning"));
  } finally { controller.dispose(); }
});
