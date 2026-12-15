import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { makeLeaf } from "../features/terminal/splitTree";
import type { WorkloadSummary } from "../generated/WorkloadSummary";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { LayoutEditorPage } from "./LayoutEditorPage";
import * as paths from "./layoutPath";

it("보드 강조가 바뀌어도 미배치 목록은 다시 그리지 않고 실제 목록 변경은 반영한다", () => {
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const workloads = Array.from({ length: 250 }, (_, i): WorkloadSummary => ({
    workload_id: "w" + i, session_id: "s" + i, title: "item " + i, cwd: "/work/" + i,
    mode: "shell", state: "RUNNING", program: "zsh", priority: 0, enforcement: "observe",
    reservation_bytes: "0", cpu_slots: 1, root_exited: false, cancel_requested: false,
    connection: "detached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
  }));
  const tail = vi.spyOn(paths, "tailPath");
  try {
    useWorkbenchStore.setState({
      workloads, tabs: [{ kind: "terminal", id: "tab", title: "Group", root: makeLeaf("a", "v", "s") }],
      panes: { a: { leafId: "a", viewId: "v", sessionId: "s", workloadId: "w", title: "Shell",
        cwd: null, phase: "live", error: null, usage: null, flowBlocked: false } },
    });
    act(() => root.render(<ControllerContext.Provider value={{} as SessionController}>
      <LayoutEditorPage platform="darwin" />
    </ControllerContext.Provider>));
    expect(host.querySelectorAll("[data-layout-roster-session]")).toHaveLength(workloads.length);
    expect(tail).toHaveBeenCalledTimes(workloads.length);
    tail.mockClear();
    const row = host.querySelector<HTMLElement>("[data-layout-roster-leaf]")!;
    for (let i = 0; i < 3; i++) {
      act(() => row.focus());
      expect(host.querySelector(".layout-block.highlighted")).not.toBeNull();
      act(() => row.blur());
      expect(host.querySelector(".layout-block.highlighted")).toBeNull();
    }
    expect(tail).not.toHaveBeenCalled();
    act(() => useWorkbenchStore.setState({ workloads: workloads.slice(1) }));
    expect(host.querySelectorAll("[data-layout-roster-session]")).toHaveLength(workloads.length - 1);
  } finally {
    act(() => root.unmount());
    host.remove();
    tail.mockRestore();
    useWorkbenchStore.setState(previous);
  }
});
