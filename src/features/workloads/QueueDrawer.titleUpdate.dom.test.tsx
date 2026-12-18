import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { SessionController } from "../terminal/sessionController";
import { QueueDrawer } from "./QueueDrawer";

it("터미널 제목이 바뀌면 해당 작업만 다시 그리고 이후 작업 상태 변경도 표시한다", () => {
  const previous = useWorkbenchStore.getState();
  const rendered = new Set<number>();
  const workloads = Array.from({ length: 24 }, (_, i): WorkloadSummary => ({
    workload_id: `job-${i}`, session_id: `session-${i}`, title: `shell ${i}`, cwd: "/work",
    // program은 행을 그릴 때 제목 툴팁에서만 읽는다.
    get program() { rendered.add(i); return "zsh"; },
    mode: "shell", state: "RUNNING", priority: 1, cpu_slots: 1, reservation_bytes: "0",
    enforcement: "observe", root_exited: false, cancel_requested: false,
    connection: "attached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
  }));
  let scans = 0;
  const panes = new Proxy<Record<string, PaneMeta>>({}, {
    ownKeys(target) {
      scans++;
      return Reflect.ownKeys(target);
    },
  });
  for (const [i, workload] of workloads.entries()) {
    const leafId = `pane-${i}`;
    panes[leafId] = {
      leafId, viewId: `view-${i}`, workloadId: workload.workload_id, sessionId: workload.session_id ?? null,
      title: workload.title, cwd: workload.cwd, phase: "live", error: null, usage: null, flowBlocked: false,
    };
  }

  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    useWorkbenchStore.setState({ queueDrawerOpen: true, workloads, panes, queue: [], workloadMemory: {} });
    scans = 0;
    act(() => root.render(
      <ControllerContext.Provider value={{} as SessionController}>
        <QueueDrawer />
      </ControllerContext.Provider>,
    ));
    expect(rendered.size).toBe(workloads.length);
    rendered.clear();
    const initialScans = scans;
    scans = 0;
    act(() => useWorkbenchStore.getState().setGraphDrawer(!previous.graphDrawerOpen));
    expect({ initialScans, unrelatedScans: scans }).toEqual({ initialScans: 1, unrelatedScans: 0 });
    expect(rendered.size).toBe(0);

    act(() => useWorkbenchStore.getState().paneTerminalTitle("pane-7", "build 42%"));
    const rows = host.querySelectorAll(".workload-row");
    expect(rows[7].querySelector(".workload-title")?.textContent).toBe("build 42%");
    expect(rows[7].querySelector("button")?.getAttribute("aria-label")).toContain("build 42%");
    expect([...rendered]).toEqual([7]);

    act(() => useWorkbenchStore.getState().upsertWorkload({ ...workloads[3], root_exited: true }));
    expect(rows[3].querySelector(".badge-root-exited")).not.toBeNull();
    expect(rows[7].querySelector(".workload-title")?.textContent).toBe("build 42%");
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.setState(previous, true);
  }
});
