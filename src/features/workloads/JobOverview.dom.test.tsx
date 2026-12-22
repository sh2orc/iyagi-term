/**
 * 관리 실행 한눈에 보기와 대기 작업 우선순위 변경(JobOverview) — happy-dom(*.dom.test.tsx).
 * 우선순위는 고르기 → SessionController → `workload.reprioritize`까지 진짜 경로로 돌린다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { QueueEntry } from "../../generated/QueueEntry";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { ControllerContext } from "../../app/controllerContext";
import { t, useI18nStore } from "../../i18n";
import { scopedWorkloadKey } from "../bridge/hostKeys";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { MockDaemonClient } from "../daemon/mockClient";
import { SessionController } from "../terminal/sessionController";
import { TerminalRegistry } from "../terminal/registry";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { RememberedWorkload } from "../../store/workloadMemory";
import { jobCounts } from "./JobOverview";
import { QueueDrawer } from "./QueueDrawer";

function job(id: string, state: WorkloadSummary["state"], overrides: Partial<WorkloadSummary> = {}): WorkloadSummary {
  return {
    workload_id: id, session_id: null, title: id, cwd: "/work", program: "make",
    mode: "managed", state, priority: 1, cpu_slots: 1, reservation_bytes: String(1024 ** 3),
    enforcement: "observe", root_exited: false, cancel_requested: false,
    connection: "detached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
    ...overrides,
  };
}

const entry = (workload_id: string, priority: number): QueueEntry => ({
  workload_id, request_id: "req-" + workload_id, priority, effective_priority: priority, queued_at_ms: 0,
  wait_reason: "WAIT_CPU_SLOTS",
});

function controllerFor(client: DaemonClient): SessionController {
  return new SessionController({ client, platform: "darwin", registry: new TerminalRegistry({ createTerminal: vi.fn() }) });
}

let root: Root | null = null;
let container: HTMLElement | null = null;
let previous: ReturnType<typeof useWorkbenchStore.getState> | null = null;
let previousLanguage: ReturnType<typeof useI18nStore.getState>["language"] = null;

function render(controller: SessionController, workloads: WorkloadSummary[], queue: QueueEntry[] = []): void {
  useWorkbenchStore.setState({ queueDrawerOpen: true, workloads, queue, panes: {}, workloadMemory: {}, remoteHostSamples: {} });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<ControllerContext.Provider value={controller}><QueueDrawer /></ControllerContext.Provider>);
  });
}

const prioritySelect = (): HTMLSelectElement => container!.querySelector<HTMLSelectElement>(".queue-entry select")!;

async function choose(value: string): Promise<void> {
  await act(async () => {
    const select = prioritySelect();
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

beforeEach(() => {
  previous = useWorkbenchStore.getState();
  previousLanguage = useI18nStore.getState().language;
  useI18nStore.setState({ language: "ko" });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  useWorkbenchStore.setState(previous!, true);
  useI18nStore.setState({ language: previousLanguage });
});

it("관리 실행만 상태별로 세고, 이어받은 작업은 새 작업으로 센다", () => {
  const workloads = [
    job("q", "QUEUED"), job("s", "STARTING"), job("r", "RUNNING"), job("d", "DRAINING"),
    job("p", "RUNNING", { guard: { kind: "SUSPENDED", reason: "manual" } as WorkloadSummary["guard"] }),
    job("ok", "SUCCEEDED"), job("no", "FAILED"), job("cut", "INTERRUPTED"), job("stop", "CANCELLED"),
    job("old", "INTERRUPTED"),
    job("shell", "RUNNING", { mode: "shell" }), job("shell-end", "FAILED", { mode: "shell" }),
  ];
  const memory = { [scopedWorkloadKey("local", "old")]: { recoveredBy: "r" } as unknown as RememberedWorkload };
  expect(jobCounts(workloads, memory)).toEqual({ total: 9, queued: 1, running: 3, suspended: 1, finished: 4, failed: 2 });
  expect(jobCounts([], {})).toEqual({ total: 0, queued: 0, running: 0, suspended: 0, finished: 0, failed: 0 });
});

it("서랍 맨 위에 상태별 개수와 진행 막대를 보이고, 새 실행 단추는 실행 화면을 연다", () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const controller = controllerFor(client);
  try {
    render(controller, [job("q", "QUEUED"), job("r", "RUNNING"), job("ok", "SUCCEEDED"), job("no", "FAILED")], [entry("q", 1)]);
    const overview = container!.querySelector(".job-overview")!;
    expect(overview.getAttribute("aria-label")).toBe(t("queue.overview.title"));
    expect([...overview.querySelectorAll(".job-overview-counts span")].map((span) => span.textContent)).toEqual([
      `${t("monitor.state.running")} 1`, `${t("monitor.state.queued")} 1`,
      t("queue.overview.failed", { n: 1 }), t("queue.overview.finished", { done: 2, total: 4 }),
    ]);
    const bar = overview.querySelector("progress")!;
    expect([bar.getAttribute("value"), bar.getAttribute("max")]).toEqual(["2", "4"]);
    expect(bar.getAttribute("aria-label")).toBe(t("queue.overview.finished", { done: 2, total: 4 }));
    // 닫기 단추는 머리말의 유일한 단추로 남는다(`.drawer-header button` 선택자).
    expect(container!.querySelectorAll(".drawer-header button")).toHaveLength(1);

    const start = overview.querySelector("button")!;
    expect(start.textContent).toBe(t("palette.managedRun"));
    act(() => start.click());
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "run" });
  } finally {
    controller.dispose();
    client.dispose();
  }
});

it("관리 실행이 없으면 0으로 보이고 진행 막대는 내지 않는다", () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const controller = controllerFor(client);
  try {
    render(controller, [job("shell", "RUNNING", { mode: "shell" })]);
    const overview = container!.querySelector(".job-overview")!;
    expect(overview.querySelector(".job-overview-counts")!.textContent)
      .toBe(`${t("monitor.state.running")} 0${t("monitor.state.queued")} 0`);
    expect(overview.querySelector("progress")).toBeNull();
  } finally {
    controller.dispose();
    client.dispose();
  }
});

it("창 없이 끝난 관리 실행의 실패·중단은 최근 종료 행에 이유를 보인다", () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const controller = controllerFor(client);
  try {
    // 대기하다 시작한 실행은 창이 없다 — 종료 정보는 데몬 요약에만 있다.
    render(controller, [
      job("shell", "FAILED", { mode: "shell", exit_code: 1 }),
      job("ok", "SUCCEEDED", { exit_code: 0 }), job("stop", "CANCELLED", { exit_code: 143 }),
      job("cut", "INTERRUPTED", { last_error_code: "DAEMON_RESTART" }),
      job("spawn", "FAILED", { last_error_code: "SPAWN_FAILED" }), job("exit", "FAILED", { exit_code: 2 }),
    ]);
    const reasons = [...container!.querySelectorAll(".finished-row")].map((row) => row.querySelector(".finished-reason")?.textContent ?? null);
    // 최근 것부터: 종료 코드, 시작 실패(문장 + 코드), 재시작으로 중단. 취소·성공은 상태 문구로 충분하고, 터미널 행은 그대로다.
    const coded = (key: string, code: string) => `${t(key)} — ${t("monitor.exit.detail", { detail: code })}`;
    expect(reasons).toEqual([
      t("monitor.exit.processExit", { code: 2 }), coded("monitor.failure.spawnFailed", "SPAWN_FAILED"),
      coded("monitor.interrupted", "DAEMON_RESTART"), null, null, null,
    ]);
    expect(reasons[1]).toContain("프로그램을 시작하지 못했습니다");
  } finally {
    controller.dispose();
    client.dispose();
  }
});

it("현황의 종료·실패는 최근 종료에 보이는 행까지만 센다", () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const controller = controllerFor(client);
  try {
    // 실패한 관리 실행 뒤로 터미널 10개가 끝나면 그 실행은 최근 종료 목록(10행)에서 밀려난다.
    const shells = Array.from({ length: 10 }, (_, i) => job("shell-" + i, "SUCCEEDED", { mode: "shell" }));
    render(controller, [job("old", "FAILED"), job("r", "RUNNING"), ...shells]);
    expect(container!.querySelectorAll(".finished-row")).toHaveLength(10);
    expect(container!.querySelector(".finished-list")!.textContent).not.toContain("old");
    // 목록에 없는 실패를 경고하지 않는다.
    expect([...container!.querySelectorAll(".job-overview-counts span")].map((span) => span.textContent)).toEqual([
      `${t("monitor.state.running")} 1`, `${t("monitor.state.queued")} 0`, t("queue.overview.finished", { done: 0, total: 1 }),
    ]);
  } finally {
    controller.dispose();
    client.dispose();
  }
});

it("대기 작업의 우선순위를 고르면 workload.reprioritize로 보내고 행은 데몬의 대기열을 따른다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const reprioritize = vi.spyOn(client, "workloadReprioritize")
    .mockImplementation(async ({ workload_id, priority }) => ({ queue: [entry(workload_id, priority)] }));
  const controller = controllerFor(client);
  try {
    render(controller, [job("build", "QUEUED")], [entry("build", 1)]);
    expect(prioritySelect().value).toBe("1");
    expect(prioritySelect().disabled).toBe(false);
    expect(prioritySelect().getAttribute("aria-label"))
      .toBe(t("queue.workloadAction", { title: "build", id: "build", action: t("managed.priority") }));

    await choose("0");
    expect(reprioritize).toHaveBeenCalledOnce();
    expect(reprioritize).toHaveBeenCalledWith({ workload_id: "build", priority: 0 });
    expect(useWorkbenchStore.getState().queue).toMatchObject([entry("build", 0)]);
    expect(prioritySelect().value).toBe("0");
    expect(container!.querySelector(".queue-priority")!.textContent).toBe(t("monitor.priority.high"));
  } finally {
    controller.dispose();
    client.dispose();
  }
});

it("데몬이 거절하면 이유를 알리고 고른 값은 원래 우선순위로 돌아간다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  vi.spyOn(client, "workloadReprioritize").mockRejectedValue(new RpcClientError("INVALID_STATE", "이미 시작했습니다."));
  const controller = controllerFor(client);
  const toast = vi.spyOn(controller, "toast");
  try {
    render(controller, [job("build", "QUEUED")], [entry("build", 2)]);
    await choose("0");
    expect(toast).toHaveBeenCalledOnce();
    expect(useWorkbenchStore.getState().queue).toMatchObject([entry("build", 2)]);
    expect(prioritySelect().value).toBe("2");
  } finally {
    controller.dispose();
    client.dispose();
  }
});

it("취소 요청된 작업과 작업을 모르는 대기 행은 우선순위를 바꿀 수 없다", () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const controller = controllerFor(client);
  try {
    render(controller, [job("stopping", "QUEUED", { cancel_requested: true })], [entry("stopping", 1), entry("unknown", 1)]);
    expect([...container!.querySelectorAll<HTMLSelectElement>(".queue-entry select")].map((select) => select.disabled))
      .toEqual([true, true]);
  } finally {
    controller.dispose();
    client.dispose();
  }
});
