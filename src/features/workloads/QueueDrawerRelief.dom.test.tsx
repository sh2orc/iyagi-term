/**
 * 자동 양보 토글(08-pressure-relief §2)의 상호작용 — happy-dom(*.dom.test.tsx).
 *
 * 체크박스를 누르면 `relief.set_policy`가 나가고, 스토어에는 요청값이 아니라
 * 데몬이 돌려준 값이 남는다. 되돌릴 수 있는 양보를 지원하지 않는 플랫폼에서는
 * 꺼진 채 잠기고 사유가 보인다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { ControllerContext } from "../../app/controllerContext";
import { t, useI18nStore } from "../../i18n";
import { useHandoffRules } from "../terminal/autoHandoff";
import { MockDaemonClient } from "../daemon/mockClient";
import { SessionController } from "../terminal/sessionController";
import { TerminalRegistry } from "../terminal/registry";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { QueueDrawer } from "./QueueDrawer";

let root: Root | null = null;
let container: HTMLElement | null = null;
let client: MockDaemonClient | null = null;

/** 컨트롤러의 정책 경로만 흉내 낸다(데몬 호출 → 응답값을 스토어로). */
function controllerFor(daemon: MockDaemonClient): SessionController {
  return {
    handoffRules: daemon.handoffRules.bind(daemon),
    setAutoYield: async (autoYield: boolean) => {
      const policy = await daemon.reliefSetPolicy({ auto_yield: autoYield });
      useWorkbenchStore.getState().setReliefPolicy(policy);
    },
  } as unknown as SessionController;
}

function render(controller = controllerFor(client as MockDaemonClient)): HTMLInputElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <ControllerContext.Provider value={controller}>
        <QueueDrawer />
      </ControllerContext.Provider>,
    );
  });
  const input = container.querySelector<HTMLInputElement>(".relief-policy input");
  if (!input) throw new Error("relief toggle not rendered");
  return input;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  client = new MockDaemonClient({ resourceIntervalMs: 0 });
  useWorkbenchStore.setState({
    queueDrawerOpen: true,
    queue: [],
    workloads: [],
    panes: {},
    reliefPolicy: { auto_yield: true },
    schedulingYield: { support: "supported", reason: null },
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  useHandoffRules.setState({ rules: {} });
  client?.dispose();
  client = null;
  useWorkbenchStore.setState({
    queueDrawerOpen: false,
    workloads: [],
    reliefPolicy: { auto_yield: true },
    schedulingYield: null,
  });
  vi.unstubAllGlobals();
});

it("닫힌 동안 갱신된 작업 목록은 열 때 처음 분류하고 최신 제목을 표시한다", () => {
  render();
  act(() => useWorkbenchStore.getState().toggleQueueDrawer(false));
  const readState = vi.fn(() => "RUNNING" as const);
  const workload: WorkloadSummary = {
    workload_id: "build", session_id: "session", title: "build project", cwd: "/work", program: "make",
    mode: "managed", get state() { return readState(); }, priority: 1, cpu_slots: 1,
    reservation_bytes: "0", enforcement: "observe", root_exited: false, cancel_requested: false,
    connection: "attached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
  };
  act(() => useWorkbenchStore.setState({ workloads: [workload] }));
  expect(readState).not.toHaveBeenCalled();

  act(() => useWorkbenchStore.getState().toggleQueueDrawer(true));
  expect(readState).toHaveBeenCalled();
  expect(container?.querySelector(".workload-title")?.textContent).toBe("build project");
});

it("does not use local memory for a remote queued workload", () => {
  const queued = {
    workload_id: "remote-wait", hostId: "remote", session_id: null, title: "remote build", cwd: "/tmp", program: "make",
    mode: "managed", state: "QUEUED", priority: 1, cpu_slots: 1, reservation_bytes: String(2 * 1024 ** 3),
    enforcement: "observe", root_exited: false, cancel_requested: false, connection: "detached",
    relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
  } as unknown as WorkloadSummary;
  const metric = (value: string) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const host = { physical_total_bytes: metric(String(8 * 1024 ** 3)), physical_available_bytes: metric(String(3 * 1024 ** 3)) };
  useWorkbenchStore.setState({
    workloads: [queued],
    queue: [{ workload_id: "remote-wait", request_id: "req", priority: 1, effective_priority: 1, queued_at_ms: 0, wait_reason: "WAIT_MEMORY_HEADROOM" }],
    host: host as unknown as ReturnType<typeof useWorkbenchStore.getState>["host"],
  });
  try {
    render();
    expect(container?.querySelector(".queue-wait")?.textContent).toBe(
      t("monitor.queue.memoryHeadroom", { need: "2 GiB", safe: "—" }),
    );
    act(() => useWorkbenchStore.setState({ remoteHostSamples: {
      remote: { ...host, physical_available_bytes: metric(String(6 * 1024 ** 3)) } as unknown as NonNullable<ReturnType<typeof useWorkbenchStore.getState>["host"]>,
    } }));
    expect(container?.querySelector(".queue-wait")?.textContent).toBe(
      t("monitor.queue.memoryHeadroom", { need: "2 GiB", safe: "4 GiB" }),
    );
  } finally {
    act(() => useWorkbenchStore.setState({ host: null, remoteHostSamples: {} }));
  }
});

it("does not attribute or cancel a queued ID that is missing or shared by multiple hosts", async () => {
  const controller = controllerFor(client!);
  controller.cancelWorkload = vi.fn(async () => {});
  const workload = (id: string, hostId: string, title: string) => ({
    workload_id: id, hostId, session_id: null, title, cwd: "/work", program: "make",
    mode: "managed", state: "QUEUED", priority: 1, cpu_slots: 1, reservation_bytes: "0", enforcement: "observe",
    root_exited: false, cancel_requested: false, connection: "detached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
  }) as unknown as WorkloadSummary;
  const entry = (id: string, request: string) => ({ workload_id: id, request_id: request, priority: 1 as const, effective_priority: 1 as const, queued_at_ms: 0 });
  useWorkbenchStore.setState({
    workloads: [workload("shared-id", "local", "local-secret"), workload("shared-id", "remote", "remote-secret"), workload("unique-id", "remote", "unique job")],
    queue: [entry("shared-id", "a"), entry("shared-id", "b"), entry("unknown-id", "c"), entry("unique-id", "d")],
  });
  render(controller);
  const rows = [...container!.querySelectorAll<HTMLLIElement>(".queue-list > ol > li")];
  expect(rows).toHaveLength(4);
  expect(rows[0].querySelector(".queue-title")?.textContent).toBe("shared-i");
  expect(rows[1].querySelector(".queue-title")?.textContent).toBe("shared-i");
  expect(rows[2].querySelector(".queue-title")?.textContent).toBe("unknown-");
  expect(rows[3].querySelector(".queue-title")?.textContent).toBe("unique job");
  for (const row of rows.slice(0, 3)) expect(row.textContent).not.toContain(t("hosts.local"));
  const buttons = rows.map((row) => row.querySelector<HTMLButtonElement>("button")!);
  expect(buttons.map((button) => button.disabled)).toEqual([true, true, true, false]);
  await act(async () => { for (const button of buttons) button.click(); });
  expect(controller.cancelWorkload).toHaveBeenCalledTimes(1);
  expect(controller.cancelWorkload).toHaveBeenCalledWith("unique-id", "remote");
});

it("does not cancel a local workload for a remote queue entry with the same ID", async () => {
  const controller = controllerFor(client!);
  controller.cancelWorkload = vi.fn(async () => {});
  const local = { workload_id: "same-id", hostId: "local", title: "local job", state: "QUEUED", mode: "managed", priority: 1, cpu_slots: 1, reservation_bytes: "0", connection: "detached", relief: { kind: "NONE" }, guard: { kind: "NONE" } } as unknown as WorkloadSummary;
  const remoteEntry = { workload_id: "same-id", hostId: "remote", request_id: "req", priority: 1 as const, effective_priority: 1 as const, queued_at_ms: 0 };
  useWorkbenchStore.setState({ workloads: [local], queue: [remoteEntry] });
  render(controller);
  const row = container!.querySelector<HTMLLIElement>(".queue-list > ol > li")!;
  expect(row.querySelector(".queue-title")?.textContent).not.toBe("local job");
  const button = row.querySelector<HTMLButtonElement>("button")!;
  expect(button.disabled).toBe(true);
  await act(async () => button.click());
  expect(controller.cancelWorkload).not.toHaveBeenCalled();
});

it("passes the selected host when attaching a running workload with the same ID on another host", async () => {
  const controller = controllerFor(client!);
  controller.attachWorkloadTerminal = vi.fn(async () => true);
  const workload = (hostId: string) => ({
    workload_id: "shared", hostId, session_id: `session-${hostId}`, title: `${hostId} job`, state: "RUNNING", mode: "shell",
    program: "sh", cwd: "/work", priority: 1, cpu_slots: 1, reservation_bytes: "0", enforcement: "observe",
    root_exited: false, cancel_requested: false, connection: "attached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
  }) as unknown as WorkloadSummary;
  useWorkbenchStore.setState({ workloads: [workload("local"), workload("remote")] });
  render(controller);
  const remote = [...container!.querySelectorAll<HTMLLIElement>(".workload-row")]
    .find(row => row.querySelector(".workload-title")?.textContent === "remote job")!;
  await act(async () => { remote.querySelector<HTMLButtonElement>(".workload-actions button")!.click(); });
  expect(controller.attachWorkloadTerminal).toHaveBeenCalledWith("shared", { expectedHostId: "remote" });
});

it("대기 작업 취소 중 중복 요청을 막고 실패하면 다시 취소할 수 있다", async () => {
  const controller = new SessionController({
    client: client!, platform: "darwin", registry: new TerminalRegistry({ createTerminal: vi.fn() }),
  });
  const toast = vi.spyOn(controller, "toast").mockImplementation(() => {});
  let fail!: () => void;
  const cancel = vi.spyOn(client!, "workloadCancelQueued")
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("cancel failed")); }))
    .mockResolvedValue({ state: "CANCELLED" });
  useWorkbenchStore.setState({
    queue: [{ workload_id: "build", request_id: "req-build", priority: 1, effective_priority: 1, queued_at_ms: 0 }],
    workloads: [{
      workload_id: "build", title: "build", cwd: "/work", program: "make", state: "QUEUED", mode: "managed",
      priority: 1, cpu_slots: 1, reservation_bytes: "0", enforcement: "observe", root_exited: false,
      cancel_requested: false, connection: "detached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
    }],
  });
  render(controller);
  const button = container!.querySelector<HTMLButtonElement>(".queue-list button")!;
  const list = container!.querySelector(".queue-list")!;
  const status = list.querySelector('[role="status"]');
  button.focus();
  act(() => button.click());
  await act(async () => button.click());
  expect(cancel).toHaveBeenCalledOnce();
  expect(button.disabled).toBe(true);
  expect(button.textContent).toBe(t("queue.cancelPending"));
  expect(button.getAttribute("aria-label")).toContain(t("queue.cancelPending"));
  await act(async () => fail());
  expect(toast).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(button);
  expect(button.disabled).toBe(false);
  expect(button.textContent).toBe(t("queue.cancel"));
  await act(async () => button.click());
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(button.disabled).toBe(false);
  act(() => useWorkbenchStore.setState({ queue: [], workloads: [] }));
  expect(document.activeElement).toBe(list);
  expect(status?.textContent).toBe(t("queue.empty"));
  expect(list.querySelector('[role="status"]')).toBe(status);
});

it("앞 작업이 대기열에서 빠져도 다음 작업의 취소 버튼에 초점이 남는다", async () => {
  const controller = controllerFor(client!);
  controller.cancelWorkload = vi.fn(async () => {});
  const queue = ["first", "second"].map(workload_id => ({
    workload_id, request_id: "req-" + workload_id, priority: 1 as const, effective_priority: 1 as const, queued_at_ms: 0,
  }));
  const workloads = queue.map(({ workload_id }): WorkloadSummary => ({
    workload_id, title: workload_id, cwd: "/work", program: "make", state: "QUEUED", mode: "managed",
    priority: 1, cpu_slots: 1, reservation_bytes: "0", enforcement: "observe", root_exited: false,
    cancel_requested: false, connection: "detached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
  }));
  useWorkbenchStore.setState({ workloads, queue });
  render(controller);
  // 행의 단추는 취소 하나가 아니다(관측만 작업에는 자원 변경이 뒤따른다) — 취소 단추만 센다.
  const second = [...container!.querySelectorAll<HTMLButtonElement>(".queue-list button")]
    .filter((button) => button.textContent === t("queue.cancel"))[1];
  second.focus();
  expect(document.activeElement).toBe(second);
  act(() => useWorkbenchStore.setState({ queue: queue.slice(1), workloads: workloads.slice(1) }));
  expect(container!.querySelector(".queue-order")?.textContent).toBe("#1");
  expect(document.activeElement === second).toBe(true);
  expect(controller.cancelWorkload).not.toHaveBeenCalled();
  await act(async () => second.click());
  expect(controller.cancelWorkload).toHaveBeenCalledWith("second", "local");
});

it("identifies and cancels colliding queued IDs using their recorded hosts", async () => {
  const controller = controllerFor(client!);
  controller.cancelWorkload = vi.fn(async () => {});
  const workload = (hostId: string, title: string) => ({ workload_id: "same-id", hostId, title, state: "QUEUED", mode: "managed", priority: 1, cpu_slots: 1, reservation_bytes: "0", connection: "detached", relief: { kind: "NONE" }, guard: { kind: "NONE" } }) as unknown as WorkloadSummary;
  const entry = (hostId: string) => ({ workload_id: "same-id", hostId, request_id: `req-${hostId}`, priority: 1 as const, effective_priority: 1 as const, queued_at_ms: 0 });
  useWorkbenchStore.setState({ workloads: [workload("local", "local job"), workload("remote", "remote job")], queue: [entry("local"), entry("remote")] });
  render(controller);
  const rows = [...container!.querySelectorAll<HTMLLIElement>(".queue-list > ol > li")];
  expect(rows.map((row) => row.querySelector(".queue-title")?.textContent)).toEqual(["local job", "remote job"]);
  expect(rows.map((row) => row.querySelector(".queue-order")?.textContent)).toEqual(["#1", "#1"]);
  // 호스트 목록을 아직 받지 못했다면 원격 이름 대신 ID를 표시한다.
  const buttons = rows.map(row => row.querySelector<HTMLButtonElement>("button")!);
  const cancelLabel = (title: string) => t("queue.workloadAction", { title, id: "same-id", action: t("queue.cancel") });
  expect(buttons[0].getAttribute("aria-label")).toBe(cancelLabel(`${t("hosts.local")} · local job`));
  const remote = buttons.find(button => button.getAttribute("aria-label") === cancelLabel("remote · remote job"));
  expect(remote).toBeDefined();
  await act(async () => { remote!.click(); });
  expect(controller.cancelWorkload).toHaveBeenCalledOnce();
  expect(controller.cancelWorkload).toHaveBeenCalledWith("same-id", "remote");
});

it("passes the selected host and displayed state when terminating colliding running workloads", async () => {
  const controller = controllerFor(client!);
  controller.cancelWorkload = vi.fn(async () => {});
  const workload = (hostId: string, title: string) => ({ workload_id: "same-id", hostId, title, cwd: "/work", program: "make", state: "RUNNING", mode: "managed", priority: 1, cpu_slots: 1, reservation_bytes: "0", enforcement: "observe", connection: "detached", relief: { kind: "NONE" }, guard: { kind: "NONE" } }) as unknown as WorkloadSummary;
  useWorkbenchStore.setState({ workloads: [workload("local", "build"), workload("remote", "build")] });
  render(controller);
  const rows = [...container!.querySelectorAll<HTMLElement>(".workload-row")];
  expect(rows).toHaveLength(2);
  const label = (host: string, action: string) =>
    t("queue.workloadAction", { title: `${host} · build`, id: "same-id", action: t(action) });
  for (const [index, host] of [t("hosts.local"), "remote"].entries()) {
    expect(rows[index].querySelector(".workload-meta")?.textContent).toContain(host);
    const names = [...rows[index].querySelectorAll("button")].map(button => button.getAttribute("aria-label"));
    expect(names).toContain(label(host, "queue.terminate"));
    expect(names).toContain(label(host, "queue.guard.suspend"));
  }
  const terminate = [...container!.querySelectorAll<HTMLButtonElement>(".workload-actions button")]
    .find(button => button.getAttribute("aria-label") === label("remote", "queue.terminate"))!;
  await act(async () => terminate.click());
  expect(terminate.getAttribute("aria-label")).toBe(label("remote", "queue.terminateConfirm"));
  expect(controller.cancelWorkload).not.toHaveBeenCalled();
  await act(async () => terminate.click());
  expect(controller.cancelWorkload).toHaveBeenCalledWith("same-id", "remote", "RUNNING");
  expect(controller.cancelWorkload).toHaveBeenCalledOnce();
});

it.each([
  ["review", "handoff.resumeCheckpoint", "resume"],
  ["review", "handoff.disarm", "cancel"],
  ["interrupted", "handoff.dismiss", "ack"],
  ["completed", "handoff.dismiss", "ack"],
] as const)("handles %s with %s for the recorded request", async (status, label, action) => {
  const rpc = vi.spyOn(client!, "handoffRules").mockResolvedValue([]);
  useHandoffRules.setState({ rules: { original: { source_id: "original", request_id: "saved", provider: "kimi", status } } });
  render();
  const button = [...container!.querySelectorAll("button")].find(el => el.textContent === t(label));
  expect(button).toBeDefined();
  await act(async () => { button!.click(); });
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(rpc).toHaveBeenCalledWith({ action, source_id: "original", request_id: "saved" });
  expect(useHandoffRules.getState().rules).toEqual({});
});

it("인계 예약 100건의 원본 이름을 표시할 때 터미널 목록을 한 번만 순회한다", () => {
  const panes: Record<string, PaneMeta> = {};
  const rules: ReturnType<typeof useHandoffRules.getState>["rules"] = {};
  for (let i = 0; i < 100; i++) {
    const sessionId = `session-${i}`;
    panes[sessionId] = {
      leafId: sessionId, viewId: `view-${i}`, sessionId, workloadId: null, title: `shell ${i}`,
      cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false,
    };
    rules[sessionId] = { source_id: sessionId, request_id: `req-${i}`, provider: "kimi", status: "review" };
  }
  let scans = 0;
  useWorkbenchStore.setState({ panes: new Proxy(panes, {
    ownKeys(target) { scans++; return Reflect.ownKeys(target); },
  }) });
  useHandoffRules.setState({ rules });
  render();
  const entries = container!.querySelectorAll(".queue-entry");
  expect(entries).toHaveLength(100);
  expect(entries[99].textContent).toContain("shell 99 (session-99)");
  expect(scans).toBe(1);
});

it("같은 폴더와 AI의 예약도 원본 터미널별로 구분하고 동작 이름에 표시한다", async () => {
  const rpc = vi.spyOn(client!, "handoffRules").mockResolvedValue([]);
  const pane = (leafId: string, sessionId: string) => ({
    leafId, viewId: `view-${leafId}`, sessionId, workloadId: null, title: "Claude", terminalTitle: "Claude",
    cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false,
  } as PaneMeta);
  useWorkbenchStore.setState({ panes: { a: pane("a", "session-a"), b: pane("b", "session-b") } });
  useHandoffRules.setState({ rules: {
    "session-a": { source_id: "session-a", request_id: "req-a", provider: "kimi", status: "review", cwd: "/work" },
    "session-b": { source_id: "session-b", request_id: "req-b", provider: "kimi", status: "review", cwd: "/work" },
  } });
  render();
  const entries = [...container!.querySelectorAll(`section[aria-label="${t("handoff.reservations")}"] .queue-entry`)];
  expect(entries).toHaveLength(2);
  for (const [index, session] of ["session-a", "session-b"].entries()) {
    const source = `Claude (${session})`;
    expect(entries[index].textContent).toContain(`${source} → kimi`);
    const resume = [...entries[index].querySelectorAll("button")].find(button => button.textContent === t("handoff.resumeCheckpoint"))!;
    const cancel = [...entries[index].querySelectorAll("button")].find(button => button.textContent === t("handoff.disarm"))!;
    expect(resume.getAttribute("aria-label")).toBe(t("handoff.reservationAction", { source, action: t("handoff.resumeCheckpoint") }));
    expect(cancel.getAttribute("aria-label")).toBe(t("handoff.reservationAction", { source, action: t("handoff.disarm") }));
  }
  // 원본 창이 닫혀도 폴더와 세션 식별자가 남는다.
  act(() => useWorkbenchStore.setState({ panes: {} }));
  expect(entries[0].textContent).toContain("/work (session-a) → kimi");
  const cancel = [...entries[0].querySelectorAll("button")].find(button => button.textContent === t("handoff.disarm"))!;
  await act(async () => { cancel.click(); });
  expect(rpc).toHaveBeenCalledWith({ action: "cancel", source_id: "session-a", request_id: "req-a" });
});

it.each([true, false])("opens the completed handoff from the queue (existing tab: %s)", async existing => {
  const controller = controllerFor(client!);
  controller.focusSessionPane = vi.fn(() => existing);
  controller.attachSessionAt = vi.fn(() => true);
  useHandoffRules.setState({ rules: {
    original: { source_id: "original", request_id: "saved", status: "completed", provider: "kimi",
      session_id: "target", workload_id: "work" },
  } });
  render(controller);
  expect(container?.textContent).toContain(t("handoff.targetReady"));
  const button = [...container!.querySelectorAll("button")].find(el => el.textContent === t("handoff.viewTarget"));
  await act(async () => { button!.click(); });
  expect(controller.focusSessionPane).toHaveBeenCalledWith("target");
  if (existing) expect(controller.attachSessionAt).not.toHaveBeenCalled();
  else expect(controller.attachSessionAt).toHaveBeenCalledWith("target", "work", expect.objectContaining({ kind: "new-tab" }));
});

it.each(["ko", "en"] as const)("이름이 같은 관리 작업의 제어와 종료 확인을 작업별로 읽는다 (%s)", async (language) => {
  useI18nStore.setState({ language });
  const controller = controllerFor(client!);
  controller.suspendWorkload = vi.fn(async () => {});
  controller.resumeWorkload = vi.fn(async () => {});
  controller.cancelWorkload = vi.fn(async () => {});
  const workload = (id: string, suspended: boolean): WorkloadSummary => ({
    workload_id: id, session_id: `session-${id}`, title: "build", cwd: "/work", program: "make",
    mode: "managed", state: "RUNNING", priority: 1, cpu_slots: 1, reservation_bytes: "0", enforcement: "observe",
    root_exited: false, cancel_requested: false, connection: "detached", relief: { kind: "NONE" }, protected: false,
    guard: suspended ? { kind: "SUSPENDED", since_ms: "1", reason: "manual", manual: true, partial: false } : { kind: "NONE" },
  });
  useWorkbenchStore.setState({ workloads: [workload("a", false), workload("b", true)] });
  render(controller);
  const [first, second] = [...container!.querySelectorAll<HTMLElement>(".workload-row")];
  const button = (row: HTMLElement, key: string) => [...row.querySelectorAll(".workload-actions button")]
    .find(item => item.textContent === t(key)) as HTMLButtonElement;
  const label = (id: string, key: string) => t("queue.workloadAction", { title: "build", id, action: t(key) });
  expect(button(first, "queue.attach").getAttribute("aria-label")).toBe(label("a", "queue.attach"));
  expect(button(first, "queue.guard.suspend").getAttribute("aria-label")).toBe(label("a", "queue.guard.suspend"));
  expect(button(second, "queue.guard.resume").getAttribute("aria-label")).toBe(label("b", "queue.guard.resume"));
  expect(button(second, "queue.terminate").getAttribute("aria-label")).toBe(label("b", "queue.terminate"));

  await act(async () => { button(first, "queue.guard.suspend").click(); button(second, "queue.guard.resume").click(); });
  expect(controller.suspendWorkload).toHaveBeenCalledWith("a", "local");
  expect(controller.resumeWorkload).toHaveBeenCalledWith("b", "local");
  const terminate = button(first, "queue.terminate");
  terminate.focus();
  await act(async () => { terminate.click(); });
  expect(document.activeElement).toBe(terminate);
  expect(terminate.getAttribute("aria-label")).toBe(label("a", "queue.terminateConfirm"));
  expect(controller.cancelWorkload).not.toHaveBeenCalled();
  await act(async () => { terminate.click(); });
  expect(controller.cancelWorkload).toHaveBeenCalledWith("a", "local", "RUNNING");
  expect(terminate.getAttribute("aria-label")).toBe(label("a", "queue.terminate"));
});

it("passes each row's host to guard actions when workload IDs collide", async () => {
  const controller = controllerFor(client!);
  controller.suspendWorkload = vi.fn(async () => {});
  controller.resumeWorkload = vi.fn(async () => {});
  const base = {
    workload_id: "shared", session_id: null, title: "build", cwd: "/work", program: "make",
    mode: "managed", state: "RUNNING", priority: 1, cpu_slots: 1, reservation_bytes: "0", enforcement: "observe",
    root_exited: false, cancel_requested: false, connection: "detached", relief: { kind: "NONE" }, protected: false,
  };
  useWorkbenchStore.setState({ workloads: [
    { ...base, hostId: "local", guard: { kind: "NONE" } },
    { ...base, hostId: "remote", guard: { kind: "SUSPENDED", since_ms: "1", reason: "manual", manual: true, partial: false } },
  ] as unknown as WorkloadSummary[] });
  render(controller);
  const [local, remote] = [...container!.querySelectorAll<HTMLElement>(".workload-row")];
  const button = (row: HTMLElement, label: string) => [...row.querySelectorAll("button")].find((item) => item.textContent === t(label))!;
  await act(async () => { button(local, "queue.guard.suspend").click(); button(remote, "queue.guard.resume").click(); });
  expect(controller.suspendWorkload).toHaveBeenCalledWith("shared", "local");
  expect(controller.resumeWorkload).toHaveBeenCalledWith("shared", "remote");
});

it.each(["성공", "실패"])("작업 종료 요청은 중복을 막고 %s 응답 후 대기 상태를 해제한다", async outcome => {
  // 예전에는 "일시정지" 옆 "작업 종료 후 닫기"를 한 번 누르면 실행 중인 터미널이 바로 끝났다.
  vi.useFakeTimers();
  try {
    const controller = new SessionController({
      client: client!, platform: "darwin", registry: new TerminalRegistry({ createTerminal: vi.fn() }),
    });
    const toast = vi.spyOn(controller, "toast").mockImplementation(() => {});
    vi.spyOn(controller, "cancelWorkload");
    let finish!: () => void;
    const cancel = vi.spyOn(client!, "workloadCancel").mockImplementation(() => new Promise((resolve, reject) => {
      finish = () => outcome === "성공" ? resolve({ state: "STOPPING" }) : reject(new Error("cancel failed"));
    }));
    useWorkbenchStore.setState({ workloads: [{
      workload_id: "build", session_id: "session", title: "build project", cwd: "/work", program: "make",
      mode: "managed", state: "RUNNING", priority: 1, cpu_slots: 1,
      reservation_bytes: "0", enforcement: "observe", root_exited: false, cancel_requested: false,
      connection: "attached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
    }] });
    render(controller);
    const terminate = () => [...container!.querySelectorAll(".workload-actions button")].at(-1) as HTMLButtonElement;
    expect(terminate().textContent).toBe(t("queue.terminate"));

    await act(async () => { terminate().click(); });
    expect(controller.cancelWorkload).not.toHaveBeenCalled();
    expect(terminate().textContent).toBe(t("queue.terminateConfirm"));

    act(() => { vi.advanceTimersByTime(4_000); });
    expect(terminate().textContent).toBe(t("queue.terminate"));

    await act(async () => { terminate().click(); });
    await act(async () => { terminate().click(); });
    expect(controller.cancelWorkload).toHaveBeenCalledTimes(1);
    expect(controller.cancelWorkload).toHaveBeenCalledWith("build", "local", "RUNNING");
    await act(async () => { terminate().click(); });
    await act(async () => { terminate().click(); });
    expect(controller.cancelWorkload).toHaveBeenCalledTimes(1);
    expect(terminate().disabled).toBe(true);
    expect(terminate().textContent).toBe(t("queue.terminatePending"));
    expect(terminate().getAttribute("aria-label")).toContain(t("queue.terminatePending"));
    expect(cancel).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
    expect(toast).toHaveBeenCalledTimes(outcome === "실패" ? 1 : 0);
    expect(terminate().disabled).toBe(false);
    expect(terminate().textContent).toBe(t("queue.terminate"));
    expect(terminate().getAttribute("aria-label")).toContain(t("queue.terminate"));
  } finally {
    vi.useRealTimers();
  }
});

it("종료 확인은 새로 누른 것만 받는다 — 더블클릭의 둘째 클릭과 길게 누른 Enter의 반복은 종료하지 않는다", async () => {
  const controller = controllerFor(client!);
  controller.cancelWorkload = vi.fn(async () => {});
  useWorkbenchStore.setState({ workloads: [{
    workload_id: "build", session_id: "session", title: "build project", cwd: "/work", program: "make",
    mode: "managed", state: "RUNNING", priority: 1, cpu_slots: 1,
    reservation_bytes: "0", enforcement: "observe", root_exited: false, cancel_requested: false,
    connection: "attached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
  }] });
  render(controller);
  const terminate = () => [...container!.querySelectorAll(".workload-actions button")].at(-1) as HTMLButtonElement;
  // 브라우저처럼: 더블클릭의 둘째 클릭은 detail 2로 오고, 막히지 않은 Enter keydown은 클릭이 된다.
  const click = (detail: number) => terminate().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
  const keydown = (init: KeyboardEventInit) => terminate().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));

  await act(async () => { click(1); });
  await act(async () => { click(2); });
  await act(async () => { click(3); });
  expect(controller.cancelWorkload).not.toHaveBeenCalled();
  expect(terminate().textContent).toBe(t("queue.terminateConfirm"));

  await act(async () => { if (keydown({ key: "Enter", repeat: true })) terminate().click(); });
  expect(controller.cancelWorkload).not.toHaveBeenCalled();
  // 막는 것은 단추를 누르는 키의 반복뿐이다 — 방향키로 서랍을 스크롤하는 반복은 그대로 둔다.
  expect(keydown({ key: "ArrowDown", repeat: true })).toBe(true);

  await act(async () => { if (keydown({ key: "Enter" })) terminate().click(); });
  expect(controller.cancelWorkload).toHaveBeenCalledTimes(1);
  expect(controller.cancelWorkload).toHaveBeenCalledWith("build", "local", "RUNNING");
});

it("터치: 두 번 두드리기의 둘째 두드림은 누름 횟수가 1로 와도 종료하지 않는다 — 0.5초 뒤의 새 두드림과 마우스·키보드의 새 누름은 종료한다", async () => {
  const controller = controllerFor(client!);
  controller.cancelWorkload = vi.fn(async () => {});
  useWorkbenchStore.setState({ workloads: [{
    workload_id: "build", session_id: "session", title: "build project", cwd: "/work", program: "make",
    mode: "managed", state: "RUNNING", priority: 1, cpu_slots: 1,
    reservation_bytes: "0", enforcement: "observe", root_exited: false, cancel_requested: false,
    connection: "attached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
  }] });
  render(controller);
  const terminate = () => [...container!.querySelectorAll(".workload-actions button")].at(-1) as HTMLButtonElement;
  // WebKit의 두드림처럼: 터치인 것은 pointerdown만 알리고, 클릭은 두 번 두드려도 누름 횟수 1로 온다.
  const press = async (pointerType: "touch" | "mouse", at: number) => {
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 });
    Object.defineProperty(click, "timeStamp", { value: at });
    await act(async () => {
      terminate().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType }));
      terminate().dispatchEvent(click);
    });
  };

  await press("touch", 1000);
  expect(terminate().textContent).toBe(t("queue.terminateConfirm"));
  await press("touch", 1499);
  expect(controller.cancelWorkload).not.toHaveBeenCalled();
  expect(terminate().textContent).toBe(t("queue.terminateConfirm"));
  await press("touch", 1500);
  expect(controller.cancelWorkload).toHaveBeenCalledTimes(1);

  // 터치한 적이 있는 단추도 키보드로 누르면(누름 횟수 0) 기다리지 않는다.
  await act(async () => { terminate().click(); });
  await act(async () => { terminate().click(); });
  expect(controller.cancelWorkload).toHaveBeenCalledTimes(2);

  // 마우스의 새 누름(누름 횟수 1)도 바로 뒤에 듣는다 — 시간으로 가리는 것은 터치로 확인을 띄웠을 때뿐이다.
  await press("mouse", 3000);
  await press("mouse", 3001);
  expect(controller.cancelWorkload).toHaveBeenCalledTimes(3);
});

it("모두 연결은 일부가 열리지 않아도 성공·실패 수를 알린다", async () => {
  const controller = controllerFor(client!);
  controller.attachWorkloadTerminal = vi.fn(async (workloadId: string) => workloadId === "w-live");
  controller.toast = vi.fn();
  useWorkbenchStore.setState({ workloads: ["w-live", "w-missing"].map((workload_id) => ({
    workload_id,
    session_id: `session-${workload_id}`,
    title: workload_id,
    cwd: "/work",
    program: "zsh",
    mode: "shell",
    state: "RUNNING",
    priority: 1,
    cpu_slots: 1,
    reservation_bytes: "0",
    enforcement: "observe",
    root_exited: false,
    cancel_requested: false,
    connection: "detached",
    relief: { kind: "NONE" },
    guard: { kind: "NONE" },
    protected: false,
  })) });
  render(controller);
  const attachAll = [...container!.querySelectorAll("button")].find((button) => button.textContent === t("queue.attachAll", { n: 2 }));
  expect(attachAll).toBeDefined();
  await act(async () => { attachAll!.click(); });

  expect(controller.attachWorkloadTerminal).toHaveBeenCalledTimes(2);
  expect(controller.toast).toHaveBeenCalledWith(t("queue.attachAll.partial", { n: 1, failed: 1 }));
});

it("모두 연결이 진행 중이면 다시 눌러 중복 실행하지 않는다", async () => {
  const controller = controllerFor(client!);
  let release!: (connected: boolean) => void;
  controller.attachWorkloadTerminal = vi.fn(() => new Promise<boolean>((resolve) => { release = resolve; }));
  controller.toast = vi.fn();
  useWorkbenchStore.setState({ workloads: [{
    workload_id: "w-live",
    session_id: "session-live",
    title: "live",
    cwd: "/work",
    program: "zsh",
    mode: "shell",
    state: "RUNNING",
    priority: 1,
    cpu_slots: 1,
    reservation_bytes: "0",
    enforcement: "observe",
    root_exited: false,
    cancel_requested: false,
    connection: "detached",
    relief: { kind: "NONE" },
    guard: { kind: "NONE" },
    protected: false,
  }] });
  render(controller);
  const attachAll = [...container!.querySelectorAll("button")].find((button) => button.textContent === t("queue.attachAll", { n: 1 }))!;
  await act(async () => { attachAll.click(); });
  expect(attachAll.disabled).toBe(true);
  await act(async () => { attachAll.click(); });
  expect(controller.attachWorkloadTerminal).toHaveBeenCalledTimes(1);

  await act(async () => { release(true); });
  expect(controller.attachWorkloadTerminal).toHaveBeenCalledTimes(1);
  expect(attachAll.disabled).toBe(false);
  expect(controller.toast).toHaveBeenCalledWith(t("queue.attachAll.done", { n: 1, failed: 0 }));
});

it("모두 연결은 진행 중인 attach를 제한하면서 전체 대상과 실패를 보존한다", async () => {
  const controller = controllerFor(client!);
  let active = 0;
  let maximum = 0;
  const pending = new Map<string, (connected: boolean) => void>();
  controller.attachWorkloadTerminal = vi.fn((workloadId: string) => {
    active += 1;
    maximum = Math.max(maximum, active);
    return new Promise<boolean>((resolve, reject) => {
      pending.set(workloadId, (connected) => {
        active -= 1;
        if (connected) resolve(true);
        else reject(new Error("attach failed"));
      });
    });
  });
  controller.toast = vi.fn();
  useWorkbenchStore.setState({ workloads: Array.from({ length: 8 }, (_, index) => ({
    workload_id: `w-${index}`,
    session_id: `session-${index}`,
    title: `terminal-${index}`,
    cwd: "/work",
    program: "zsh",
    mode: "shell",
    state: "RUNNING",
    priority: 1,
    cpu_slots: 1,
    reservation_bytes: "0",
    enforcement: "observe",
    root_exited: false,
    cancel_requested: false,
    connection: "detached",
    relief: { kind: "NONE" },
    guard: { kind: "NONE" },
    protected: false,
  })) });
  render(controller);
  const attachAll = [...container!.querySelectorAll("button")].find((button) => button.textContent === t("queue.attachAll", { n: 8 }))!;
  await act(async () => { attachAll.click(); });
  expect(maximum).toBe(3);

  for (let index = 0; index < 8; index += 1) {
    await act(async () => { pending.get(`w-${index}`)?.(index !== 4); });
  }
  expect(controller.attachWorkloadTerminal).toHaveBeenCalledTimes(8);
  expect(maximum).toBe(3);
  expect(controller.toast).toHaveBeenCalledWith(t("queue.attachAll.partial", { n: 7, failed: 1 }));
});

describe("QueueDrawer auto-yield toggle", () => {
  it("끄면 relief.set_policy를 보내고 데몬이 돌려준 값을 반영한다", async () => {
    const setPolicy = vi.spyOn(client as MockDaemonClient, "reliefSetPolicy");
    const input = render();
    expect(input.checked).toBe(true);
    expect(input.disabled).toBe(false);

    await act(async () => {
      input.click();
    });

    expect(setPolicy).toHaveBeenCalledWith({ auto_yield: false });
    expect(useWorkbenchStore.getState().reliefPolicy).toEqual({ auto_yield: false });
    expect(input.checked).toBe(false);

    // 다시 켜면 반대 방향으로도 같은 경로를 탄다.
    await act(async () => {
      input.click();
    });
    expect(setPolicy).toHaveBeenLastCalledWith({ auto_yield: true });
    expect(useWorkbenchStore.getState().reliefPolicy).toEqual({ auto_yield: true });
  });

  it("양보를 지원하지 않는 플랫폼에서는 꺼진 채 잠그고 사유를 보여 준다", () => {
    const reason = "위임 cgroup이 없어 되돌릴 수 없습니다";
    useWorkbenchStore.setState({ schedulingYield: { support: "unsupported", reason } });
    const setPolicy = vi.spyOn(client as MockDaemonClient, "reliefSetPolicy");
    const input = render();

    expect(input.disabled).toBe(true);
    // 데몬 정책이 켜져 있어도 적용할 수 없으면 켜진 것처럼 보이지 않는다.
    expect(input.checked).toBe(false);
    expect(container?.textContent).toContain(reason);
    expect(setPolicy).not.toHaveBeenCalled();
  });

  it("사유가 없는 미지원 데몬에도 설명을 남긴다", () => {
    useWorkbenchStore.setState({ schedulingYield: { support: "permission_required", reason: null } });
    render();
    expect(container?.textContent).toContain(t("queue.relief.unsupported"));
  });
});
