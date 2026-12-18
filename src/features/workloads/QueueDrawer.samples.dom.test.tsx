import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { HostSample } from "../../generated/HostSample";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { SessionController } from "../terminal/sessionController";
import { QueueDrawer } from "./QueueDrawer";

it("최근 종료 10건을 채우면 작업 갱신마다 더 오래된 작업의 ID를 조회하지 않는다", () => {
  const previous = useWorkbenchStore.getState();
  const host = document.createElement("div");
  const root = createRoot(host);
  const live: WorkloadSummary = {
    workload_id: "live", session_id: null, title: "build", cwd: "/work", program: "build",
    mode: "managed", state: "RUNNING", priority: 1, cpu_slots: 1, reservation_bytes: "1024",
    enforcement: "observe", root_exited: false, cancel_requested: false,
    connection: "attached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
  };
  let olderReads = 0;
  const history = Array.from({ length: 64 }, (_, i): WorkloadSummary => ({
    ...live, state: "SUCCEEDED", title: "job " + i,
    get workload_id() { if (i < 53) olderReads++; return "job-" + i; },
  }));
  try {
    useWorkbenchStore.setState({
      queueDrawerOpen: true, workloads: [...history, live], queue: [], panes: {},
      workloadMemory: { "job-63": { title: null, agent: null, recoveredBy: "live" } },
    });
    act(() => root.render(
      <ControllerContext.Provider value={{} as SessionController}><QueueDrawer /></ControllerContext.Provider>,
    ));
    olderReads = 0;
    for (let i = 0; i < 10; i++) {
      act(() => useWorkbenchStore.setState({ workloads: [...history, { ...live, title: "build " + i }] }));
    }
    expect(host.querySelector(".workload-row .workload-title")?.textContent).toBe("build 9");
    expect(Array.from(host.querySelectorAll(".finished-row .workload-title"), el => el.textContent))
      .toEqual(Array.from({ length: 10 }, (_, i) => "job " + (62 - i)));
    expect(olderReads).toBe(0);
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.setState(previous, true);
  }
});

it("작업 256개의 호스트 이름을 한 번에 구분하고 자원 표본만 바뀌면 재사용한다", () => {
  const previous = useWorkbenchStore.getState();
  const host = document.createElement("div");
  const root = createRoot(host);
  let reads = 0;
  let hosts = Array.from({ length: 32 }, (_, i) => ({
    host_id: "node-" + i, direct_addr: "server:" + i,
    get name() { reads++; return "Worker"; },
  }));
  const hostManager = { hosts: () => hosts, subscribe: () => () => {} };
  const workloads = Array.from({ length: 256 }, (_, i) => ({
    hostId: hosts[i % hosts.length].host_id, workload_id: "job-" + i, session_id: null,
    title: "build " + i, cwd: "/work", program: "build", mode: "managed" as const,
    state: "QUEUED" as const, priority: 1, cpu_slots: 1, reservation_bytes: "1024",
    enforcement: "observe" as const, root_exited: false, cancel_requested: false,
    connection: "attached" as const, relief: { kind: "NONE" as const }, guard: { kind: "NONE" as const }, protected: false,
  }));
  const queue = workloads.map(({ workload_id }) => ({
    workload_id, request_id: workload_id, priority: 1, effective_priority: 1, queued_at_ms: 0, wait_reason: "WAIT_MEMORY_HEADROOM" as const,
  }));
  try {
    useWorkbenchStore.setState({ queueDrawerOpen: true, workloads, queue, panes: {}, workloadMemory: {} });
    act(() => root.render(
      <ControllerContext.Provider value={{ hostManager } as unknown as SessionController}>
        <QueueDrawer />
      </ControllerContext.Provider>,
    ));
    const initial = reads;
    expect(host.querySelectorAll(".queue-entry")).toHaveLength(256);
    expect(host.querySelector(".queue-entry .workload-meta")?.textContent).toBe("Worker — server:0");
    const sample = { physical_available_bytes: { value: "2048" }, physical_total_bytes: { value: "4096" } } as HostSample;
    act(() => previous.setRemoteHostSample("node-0", sample));
    expect(initial).toBeLessThanOrEqual(4 * hosts.length);
    expect(reads - initial).toBe(0);
    hosts = hosts.slice(0, 1);
    act(() => previous.setRemoteHostSample("node-0", sample));
    expect(host.querySelector(".queue-entry .workload-meta")?.textContent).toBe("Worker");
    expect(host.querySelector(".workload-row .workload-meta span")?.textContent).toBe("Worker");
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.setState(previous, true);
  }
});

it("대기 항목이 없으면 자원 샘플마다 목록을 다시 그리지 않고 대기 중에는 가용 메모리를 갱신한다", () => {
  const previous = useWorkbenchStore.getState();
  const host = document.createElement("div");
  const root = createRoot(host);
  const commit = vi.fn();
  const gib = 1024 ** 3;
  const sample = (available: number) => ({
    physical_total_bytes: { value: String(8 * gib) },
    physical_available_bytes: { value: String(available * gib) },
  } as HostSample);
  const workloads = Array.from({ length: 24 }, (_, i): WorkloadSummary => ({
    workload_id: `job-${i}`, session_id: `session-${i}`, title: `job ${i}`, cwd: "/work", program: "build",
    mode: "managed", state: "RUNNING", priority: 1, cpu_slots: 1, reservation_bytes: String(gib),
    enforcement: "observe", root_exited: false, cancel_requested: false,
    connection: "attached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
  }));
  try {
    useWorkbenchStore.setState({ queueDrawerOpen: true, workloads, queue: [], panes: {}, workloadMemory: {} });
    act(() => root.render(
      <ControllerContext.Provider value={{} as SessionController}>
        <Profiler id="queue" onRender={commit}><QueueDrawer /></Profiler>
      </ControllerContext.Provider>,
    ));
    expect(host.querySelectorAll(".workload-row")).toHaveLength(24);
    commit.mockClear();
    for (let i = 0; i < 10; i++) {
      act(() => previous.setHostSample(sample(3)));
      act(() => previous.setRemoteHostSample("remote", sample(4)));
    }
    expect.soft(commit).toHaveBeenCalledTimes(0);

    act(() => useWorkbenchStore.setState({
      workloads: [{ ...workloads[0], state: "QUEUED" }, ...workloads.slice(1)],
      queue: [{ workload_id: "job-0", request_id: "req", priority: 1, effective_priority: 1,
        queued_at_ms: 0, wait_reason: "WAIT_MEMORY_HEADROOM" }],
    }));
    const wait = () => host.querySelector(".queue-wait")!.textContent;
    const before = wait();
    act(() => previous.setHostSample(sample(5)));
    expect(wait()).not.toBe(before);

    const memoryQueue = useWorkbenchStore.getState().queue;
    act(() => useWorkbenchStore.setState({
      queue: memoryQueue.map(entry => ({ ...entry, wait_reason: "WAIT_CPU_SLOTS" as const })),
    }));
    const cpuWait = wait();
    expect(cpuWait).not.toBe(before);
    commit.mockClear();
    for (let i = 0; i < 5; i++) {
      act(() => previous.setHostSample(sample(i + 1)));
      act(() => previous.setRemoteHostSample("remote", sample(i + 1)));
    }
    expect(commit).toHaveBeenCalledTimes(0);
    expect(wait()).toBe(cpuWait);
    act(() => useWorkbenchStore.setState({ queue: memoryQueue }));
    expect(wait()).not.toBe(cpuWait);
    act(() => previous.setHostSample(sample(3)));
    expect(wait()).toBe(before);
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.setState(previous, true);
  }
});
