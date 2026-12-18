import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { SessionController } from "../terminal/sessionController";
import { QueueDrawer } from "./QueueDrawer";

it("대기열 갱신보다 작업 시작이 먼저 오면 대기 취소를 비활성화한다", () => {
  const previous = useWorkbenchStore.getState();
  const job: WorkloadSummary = {
    workload_id: "job", title: "build", cwd: "/work", program: "make",
    mode: "managed", state: "QUEUED", priority: 1, cpu_slots: 1, reservation_bytes: "0",
    enforcement: "observe", root_exited: false, cancel_requested: false,
    connection: "detached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
  };
  const cancelWorkload = vi.fn();
  const host = document.createElement("div");
  const root = createRoot(host);
  const cancel = () => host.querySelector<HTMLButtonElement>(".queue-list button")!;
  try {
    useWorkbenchStore.setState({
      queueDrawerOpen: true, workloads: [job],
      queue: [{ workload_id: "job", request_id: "req", priority: 1, effective_priority: 1, queued_at_ms: 1 }],
    });
    act(() => root.render(
      <ControllerContext.Provider value={{ cancelWorkload } as unknown as SessionController}>
        <QueueDrawer />
      </ControllerContext.Provider>,
    ));
    expect(cancel().disabled).toBe(false);
    act(() => useWorkbenchStore.getState().upsertWorkload({ ...job, state: "STARTING" }));
    expect(cancel().disabled).toBe(true);
    cancel().click();
    expect(cancelWorkload).not.toHaveBeenCalled();
    act(() => useWorkbenchStore.getState().setQueue([]));
    expect(cancel()).toBeNull();
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.setState(previous, true);
  }
});
