import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";

it.each(["mission", "agent-view"] as const)("활성 %s 탭을 키보드로 닫으면 선택된 이웃 탭에서 탐색을 이어간다", async kind => {
  const previous = useWorkbenchStore.getState();
  const historyState = window.history.state;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  try {
    window.history.replaceState(null, "");
    previous.addTab("left", "왼쪽");
    previous.openMissionTab("other", "오른쪽");
    const [left, right] = useWorkbenchStore.getState().tabs;
    const task = { kind, id: "task", missionId: "m", taskId: "t", title: "작업" };
    useWorkbenchStore.setState({ tabs: [left, task, right], activeTabId: task.id });
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    await act(async () => { await vi.dynamicImportSettled(); });
    const tabs = host.querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]');
    const close = tabs[1].querySelector<HTMLButtonElement>(".tab-close")!;
    tabs[1].focus();
    expect(close.tabIndex).toBe(0);
    close.focus();
    await act(async () => close.click());
    expect(tabs[1].isConnected).toBe(false);
    expect(tabs[2].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement === tabs[2]).toBe(true);
    act(() => { tabs[2].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
    expect(document.activeElement === tabs[0]).toBe(true);
  } finally {
    act(() => root.unmount());
    client.dispose();
    host.remove();
    window.history.replaceState(historyState, "");
    useWorkbenchStore.setState(previous, true);
  }
});
