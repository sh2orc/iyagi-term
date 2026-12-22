/**
 * 대기열 서랍·자원 표시줄의 AI 작업 실행 — happy-dom(*.dom.test.tsx).
 * 원본은 미션 store의 runs/execs다: 따로 넣는 상태 없이 store만 채워 화면·개수·관리 동작을 본다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ExecRecord } from "../../generated/ExecRecord";
import type { Mission } from "../../generated/Mission";
import type { QueueEntry } from "../../generated/QueueEntry";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { ControllerContext } from "../../app/controllerContext";
import { t, useI18nStore } from "../../i18n";
import type { DaemonClient } from "../daemon/client";
import { MockDaemonClient } from "../daemon/mockClient";
import { setMissionClient } from "../missions/clientAccess";
import { HOST_WAIT_POLL_MS, LEDGER_STALE_MS } from "../missions/hostWait";
import { selectLiveExecRuns } from "../missions/runReconciliation";
import { resetMissionStoreForTests, useMissionStore } from "../missions/store";
import { resetMissionUiStoreForTests, useMissionUiStore } from "../missions/uiStore";
import { ResourceStrip } from "../monitor/ResourceStrip";
import { SessionController } from "../terminal/sessionController";
import { TerminalRegistry } from "../terminal/registry";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { QueueDrawer } from "./QueueDrawer";

const mission = (id: string, state: Mission["state"]): Mission => ({
  id, title: "결제 리팩터링 " + id, state, phase: "implementation", revision: "1", archived_at: null,
} as unknown as Mission);
const task = (id: string, mission_id: string): Task => ({ id, mission_id, title: "API 구현 " + id, role: "implementer" } as unknown as Task);
const run = (id: string, state: Run["state"], overrides: Partial<Run> = {}): Run => ({
  id, mission_id: "m1", task_id: "t1", attempt: 1, state, exec_id: "x-" + id, reconciliation_ref: null,
  binding_snapshot: { runtime: "claude", model_id: "claude-sonnet" }, ...overrides,
} as unknown as Run);
const exec = (runId: string, state: ExecRecord["state"], overrides: Partial<ExecRecord> = {}): ExecRecord => ({
  id: "x-" + runId, mission_id: "m1", run_id: runId, state, identity: { pid: 4242 }, exit_code: null, ...overrides,
} as unknown as ExecRecord);
const byId = <T extends { id: string }>(...items: T[]): Record<string, T> => Object.fromEntries(items.map(item => [item.id, item]));

function job(id: string, state: WorkloadSummary["state"]): WorkloadSummary {
  return {
    workload_id: id, session_id: null, title: id, cwd: "/work", program: "make",
    mode: "managed", state, priority: 1, cpu_slots: 1, reservation_bytes: String(1024 ** 3),
    enforcement: "observe", root_exited: false, cancel_requested: false,
    connection: "detached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
  };
}
const waiting: QueueEntry = {
  workload_id: "queued", request_id: "req", priority: 1, effective_priority: 1, queued_at_ms: 0, wait_reason: "WAIT_CONCURRENCY",
};

let root: Root | null = null;
let container: HTMLElement | null = null;
let previous: ReturnType<typeof useWorkbenchStore.getState> | null = null;
let previousLanguage: ReturnType<typeof useI18nStore.getState>["language"] = null;

function render(node: JSX.Element): void {
  const controller = new SessionController({
    client: new MockDaemonClient(), platform: "darwin", registry: new TerminalRegistry({ createTerminal: vi.fn() }),
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<ControllerContext.Provider value={controller}>{node}</ControllerContext.Provider>));
}

/** 실행 중 1(프로세스 실행 중) + 끝난 실행 1 — 자리를 잡은 것은 하나다. */
function seedMission(): void {
  useMissionStore.setState({
    missions: byId(mission("m1", "running")),
    tasks: byId(task("t1", "m1")),
    runs: byId(run("live", "running"), run("done", "succeeded")),
    execs: byId(exec("live", "spawned"), exec("done", "exited", { exit_code: 0 })),
    sync: { m1: { atSeq: "1", revision: "1", loading: false, error: null, dirty: false, hintSeq: null } },
  });
}

beforeEach(() => {
  previous = useWorkbenchStore.getState();
  previousLanguage = useI18nStore.getState().language;
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({
    queueDrawerOpen: true, workloads: [job("queued", "QUEUED"), job("busy", "RUNNING")], queue: [waiting],
    panes: {}, workloadMemory: {}, remoteHostSamples: {},
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  useWorkbenchStore.setState(previous!, true);
  useI18nStore.setState({ language: previousLanguage });
  resetMissionStoreForTests();
  resetMissionUiStoreForTests();
  setMissionClient(null);
});

/** host.info가 장부의 실행 수를 이렇게 답하는 데몬. 응답이 화면에 반영될 때까지 기다린다. */
async function renderWithLedger(node: JSX.Element, active: unknown, concurrency: unknown = 2): Promise<ReturnType<typeof vi.fn>> {
  const hostInfo = vi.fn(async () => ({ reservation_placement_v1: { active, concurrency } }));
  setMissionClient({ hostInfo } as unknown as DaemonClient);
  await act(async () => render(node));
  return hostInfo;
}

it("서랍이 열린 뒤에 나타난 실행도 마지막 출력 뒤 지난 시간을 바로 맞게 보인다", () => {
  vi.useFakeTimers({ now: Date.parse("2026-12-21T14:30:00.000Z") });
  try {
    render(<QueueDrawer />);
    expect(container!.querySelector("[data-ai-run]")).toBeNull();
    // 실행이 없는 동안에는 시계를 구독하지 않는다. 10분 뒤 8분째 조용한 실행이 나타난다.
    vi.setSystemTime(Date.parse("2026-12-21T14:40:00.000Z"));
    act(() => {
      seedMission();
      useMissionStore.setState(s => ({ runs: { ...s.runs, live: run("live", "running", { last_activity_at: "2026-12-21T14:31:23.840Z" }) } }));
    });
    expect(container!.querySelector("[data-ai-run=live]")!.textContent).toContain("마지막 출력 8분 전");
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(container!.querySelector("[data-ai-run=live]")!.textContent).toContain("마지막 출력 9분 전");
  } finally {
    vi.useRealTimers();
  }
});

it("종료를 기록하기 전의 프로세스가 붙은 실행만 자리를 잡은 실행으로 센다", () => {
  const runs = byId(
    run("prepared", "starting"), run("spawned", "running"), run("stopping", "stopping"), run("lost", "unknown"),
    run("exited", "succeeded"), run("none", "prepared", { exec_id: null }),
    // 다른 실행의 기록을 가리키거나 사용자가 종료를 확인한 실행은 프로세스 기록을 쓰지 않는다.
    run("borrowed", "running", { exec_id: "x-spawned" }),
    run("attested", "unknown", { reconciliation_ref: { sha256: "a" }, reconciliation_kind: "user_attested" } as unknown as Partial<Run>),
  );
  const execs = byId(
    exec("prepared", "prepared"), exec("spawned", "spawned"), exec("stopping", "stopping"), exec("lost", "unknown"),
    exec("exited", "exited"), exec("attested", "unknown"),
  );
  expect(selectLiveExecRuns({ runs, execs }).map(r => r.id)).toEqual(["prepared", "spawned", "stopping", "lost"]);
});

it("서랍은 AI 작업 실행을 목록·현황·대기 문장의 동시 실행 수에 함께 보인다", () => {
  seedMission();
  render(<QueueDrawer />);
  const rows = [...container!.querySelectorAll<HTMLElement>("[data-ai-run]")];
  expect(rows.map(row => row.dataset.aiRun)).toEqual(["live"]);
  const text = rows[0].textContent!;
  for (const part of ["API 구현 t1", "결제 리팩터링 m1", "Claude Code · claude-sonnet", t("missions.runState.running"),
    t("missions.process.spawned"), "PID 4242", t("missions.process.noOutputYet")]) expect(text).toContain(part);
  expect(container!.querySelector(".ai-run-list h3")!.textContent).toBe("AI 작업 실행 (1)");
  // 관리 실행 1 + AI 실행 1: 데몬의 동시 실행 상한이 세는 수와 같다.
  expect(container!.querySelector(".queue-wait")!.textContent).toBe(t("monitor.queue.concurrency", { count: 2 }));
  expect([...container!.querySelectorAll(".job-overview-counts span")].map(span => span.textContent)).toEqual([
    `${t("monitor.state.running")} 2`, `${t("monitor.state.queued")} 1`, t("queue.overview.finished", { done: 0, total: 3 }),
  ]);
});

it("AI 작업 실행이 없으면 목록을 그리지 않고 수도 그대로다", () => {
  render(<QueueDrawer />);
  expect(container!.querySelector(".ai-run-list")).toBeNull();
  expect(container!.querySelector(".queue-wait")!.textContent).toBe(t("monitor.queue.concurrency", { count: 1 }));
});

it("프로세스가 끝나면 store 갱신만으로 행과 수에서 빠진다", () => {
  seedMission();
  render(<QueueDrawer />);
  act(() => useMissionStore.setState(s => ({
    runs: { ...s.runs, live: run("live", "succeeded") }, execs: { ...s.execs, "x-live": exec("live", "exited", { exit_code: 0 }) },
  })));
  expect(container!.querySelector("[data-ai-run]")).toBeNull();
  expect(container!.querySelector(".queue-wait")!.textContent).toBe(t("monitor.queue.concurrency", { count: 1 }));
});

it("실행 관리는 그 작업 탭을 열어 해당 할 일의 보드로 간다", () => {
  seedMission();
  render(<QueueDrawer />);
  const button = container!.querySelector<HTMLButtonElement>("[data-ai-run] button")!;
  expect(button.textContent).toBe(t("missions.board.manage"));
  expect(button.getAttribute("aria-label")).toBe(`${t("missions.board.manage")} · API 구현 t1 · 결제 리팩터링 m1`);
  act(() => button.click());
  const store = useWorkbenchStore.getState();
  expect(store.tabs.find(tab => tab.id === store.activeTabId)).toMatchObject({ kind: "mission", missionId: "m1" });
  expect(useMissionUiStore.getState().getUi("m1")).toMatchObject({ rightPane: "board", boardOrigin: { taskId: "t1" } });
});

it("아직 읽지 않은 진행 중 작업만 한 번 읽어 온다", () => {
  const syncMission = vi.fn(async () => undefined);
  useMissionStore.setState({
    syncMission,
    missions: byId(mission("m1", "running"), mission("m2", "running"), mission("m3", "paused"), mission("m4", "completed"),
      mission("m5", "draft"), { ...mission("m6", "running"), archived_at: "2026-12-01T00:00:00Z" }),
    sync: { m1: { atSeq: "1", revision: "1", loading: false, error: null, dirty: false, hintSeq: null } },
  });
  render(<QueueDrawer />);
  act(() => useMissionStore.setState(s => ({ tasks: { ...s.tasks } })));
  expect(syncMission.mock.calls).toEqual([["m2"], ["m3"]]);
});

it("자원 표시줄의 대기 문장도 AI 작업 실행을 센다", () => {
  seedMission();
  render(<ResourceStrip />);
  expect(container!.textContent).toContain(t("monitor.queue.concurrency", { count: 2 }));
});

it("표시줄은 수만 말한다 — 열지 않은 작업을 읽어 오지 않는다", () => {
  const syncMission = vi.fn(async () => undefined);
  useMissionStore.setState({ syncMission, missions: byId(mission("m2", "running")) });
  render(<ResourceStrip />);
  expect(syncMission).not.toHaveBeenCalled();
});

it.each([["서랍", <QueueDrawer />], ["표시줄", <ResourceStrip />]])(
  "%s의 대기 문장은 데몬 장부가 센 실행 수를 먼저 쓴다", async (_name, node) => {
    seedMission();
    // 목록으로는 2(관리 1 + AI 1)지만 장부는 목록에 없는 데몬 AI 호출까지 3을 센다.
    const hostInfo = await renderWithLedger(node, 3);
    expect(hostInfo).toHaveBeenCalledTimes(1);
    expect(container!.textContent).toContain(t("monitor.queue.concurrency", { count: 3 }));
    expect(container!.textContent).not.toContain(t("monitor.queue.concurrency", { count: 2 }));
  });

it.each([undefined, "3", -1, 1.5])("장부가 수를 주지 않으면(%s) 목록으로 센 수를 쓴다", async active => {
  seedMission();
  await renderWithLedger(<QueueDrawer />, active);
  expect(container!.querySelector(".queue-wait")!.textContent).toBe(t("monitor.queue.concurrency", { count: 2 }));
});

it("표시줄은 동시 실행 대기가 없으면 장부를 묻지 않는다", async () => {
  useWorkbenchStore.setState({ queue: [{ ...waiting, wait_reason: "WAIT_CPU_SLOTS" }] });
  expect(await renderWithLedger(<ResourceStrip />, 3)).not.toHaveBeenCalled();
});

const overviewCounts = (): (string | null)[] =>
  [...container!.querySelectorAll(".job-overview-counts span")].map(span => span.textContent!.trim());
const slots = (): string | undefined => container!.querySelector(".job-overview-slots")?.textContent?.trim();

it("현황은 장부가 센 자리를 목록 수와 따로 적고, 목록에 없는 자리 때문에 실행 행을 만들지 않는다", async () => {
  seedMission();
  await renderWithLedger(<QueueDrawer />, 3);
  // 목록: 관리 실행 1 + AI 실행 행 1. 장부: 3자리(상한 2) — 대기 문장은 장부와 같은 수를 말한다.
  expect(overviewCounts()).toEqual([
    `${t("monitor.state.running")} 2`, `${t("monitor.state.queued")} 1`, t("queue.overview.finished", { done: 0, total: 3 }),
    "동시 실행 자리 3/2",
  ]);
  expect(container!.querySelector(".job-overview-slots")!.getAttribute("title")).toBe(t("queue.overview.slots.hint"));
  expect(container!.querySelector(".queue-wait")!.textContent).toBe(t("monitor.queue.concurrency", { count: 3 }));
  expect(container!.querySelector(".ai-run-list h3")!.textContent).toBe("AI 작업 실행 (1)");
  expect(container!.querySelectorAll("[data-ai-run]")).toHaveLength(1);
  expect(container!.querySelectorAll(".workload-list:not(.ai-run-list) .workload-row")).toHaveLength(2);
});

it("장부가 목록보다 적게 세도 목록의 행과 수는 그대로 둔다", async () => {
  seedMission();
  await renderWithLedger(<QueueDrawer />, 0);
  expect(slots()).toBe("동시 실행 자리 0/2");
  expect(overviewCounts()[0]).toBe(`${t("monitor.state.running")} 2`);
  expect(container!.querySelectorAll("[data-ai-run]")).toHaveLength(1);
  expect(container!.querySelector(".queue-wait")!.textContent).toBe(t("monitor.queue.concurrency", { count: 0 }));
});

it.each([null, 0, "2"])("상한을 모르면(%s) 쓰는 자리만 적는다", async concurrency => {
  await renderWithLedger(<QueueDrawer />, 3, concurrency);
  expect(slots()).toBe("동시 실행 자리 3");
});

it("대기 작업이 없어도 서랍은 장부의 자리를 보이고, 장부가 없으면 그 칸을 그리지 않는다", async () => {
  useWorkbenchStore.setState({ queue: [], workloads: [job("busy", "RUNNING")] });
  await renderWithLedger(<QueueDrawer />, 1);
  expect(slots()).toBe("동시 실행 자리 1/2");
  act(() => root?.unmount());
  await renderWithLedger(<QueueDrawer />, undefined);
  expect(slots()).toBeUndefined();
});

it.each([["서랍", <QueueDrawer />], ["표시줄", <ResourceStrip />]])(
  "%s: 장부 응답이 오래되면 목록으로 센 수로 돌아가고, 새 응답이 오면 다시 장부를 쓴다", async (_name, node) => {
    vi.useFakeTimers();
    try {
      seedMission();
      let answers = true;
      const hostInfo = vi.fn(() => answers
        ? Promise.resolve({ reservation_placement_v1: { active: 3, concurrency: 2 } }) : new Promise<never>(() => undefined));
      setMissionClient({ hostInfo } as unknown as DaemonClient);
      await act(async () => render(node));
      const ledger = t("monitor.queue.concurrency", { count: 3 }), listed = t("monitor.queue.concurrency", { count: 2 });
      expect(container!.textContent).toContain(ledger);
      // 조회는 계속 나가지만 답이 오지 않는다.
      answers = false;
      await act(async () => { await vi.advanceTimersByTimeAsync(LEDGER_STALE_MS - 1); });
      expect(container!.textContent).toContain(ledger);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(hostInfo.mock.calls.length).toBeGreaterThan(1);
      expect(container!.textContent).toContain(listed);
      expect(container!.querySelector(".job-overview-slots")).toBeNull();
      answers = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(HOST_WAIT_POLL_MS); });
      expect(container!.textContent).toContain(ledger);
    } finally {
      vi.useRealTimers();
    }
  });
