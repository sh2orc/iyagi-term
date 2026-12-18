import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { SessionController } from "../features/terminal/sessionController";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";

it("읽기 전용 입력란에서 붙여넣기를 눌러도 터미널로 전달하지 않는다", async () => {
  const previous = useWorkbenchStore.getState();
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const restore = vi.spyOn(SessionController.prototype, "restoreWorkspace").mockResolvedValue(undefined);
  const dispatch = vi.spyOn(SessionController.prototype, "dispatchShortcut").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const controls = document.body.appendChild(document.createElement("div"));
  controls.innerHTML = "<textarea readonly></textarea><input readonly><button>Paste</button>";
  try {
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    act(() => useWorkbenchStore.setState({ focusedLeafId: "pane", modal: null }));
    for (const field of controls.querySelectorAll<HTMLElement>("textarea, input, button")) {
      field.focus();
      const event = new KeyboardEvent("keydown", {
        key: "v", code: "KeyV", metaKey: true, bubbles: true, cancelable: true,
      });
      act(() => { field.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(field.matches("button"));
    }
    expect(dispatch.mock.calls).toEqual([["paste"]]);
  } finally {
    act(() => root.unmount());
    controls.remove();
    host.remove();
    restore.mockRestore();
    dispatch.mockRestore();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});
