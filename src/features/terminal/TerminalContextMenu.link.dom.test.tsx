import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { ModalHost } from "../../app/Modals";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import * as links from "../security/linkOpener";
import type { SessionController } from "./sessionController";
import { TerminalContextMenu } from "./TerminalContextMenu";

it.each([["Enter", "Enter"], ["Space", " "]])("%s로 링크 열기에 실패하면 주소가 선택되어 직접 복사할 수 있다", async (_, key) => {
  const previous = useWorkbenchStore.getState();
  const pane: PaneMeta = {
    leafId: "leaf", viewId: "view", hostId: "local", sessionId: "session", workloadId: null,
    title: "shell", cwd: "/", project: null, phase: "live", error: null, usage: null, flowBlocked: false,
  };
  const controller = {
    paneHasSelection: () => false, paneFontSize: () => 13, focusPaneTerminal: vi.fn(),
  } as unknown as SessionController;
  const link = "https://example.com/a?b=1&c=2";
  const open = vi.spyOn(links, "openExternal").mockResolvedValue(false);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  function Menu() {
    const [visible, setVisible] = useState(true);
    return visible ? <TerminalContextMenu leafId="leaf" onClose={() => setVisible(false)}
      anchor={{ x: 10, y: 10, link, cwd: "/", handoff: null }} /> : null;
  }
  try {
    useWorkbenchStore.setState({ panes: { leaf: pane }, page: "terminal", modal: null });
    act(() => root.render(<ControllerContext.Provider value={controller}>
      <Menu />
      <ModalHost platform="darwin" />
    </ControllerContext.Provider>));
    expect(document.activeElement?.getAttribute("data-id")).toBe("open-link");
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
    expect(open.mock.calls).toEqual([[link]]);
    expect(document.querySelector('[data-id="open-link"]')).toBeNull();
    expect(host.querySelector("#notice-message")?.textContent).toBe(t("terminal.contextMenu.openLinkFailed"));
    const field = host.querySelector<HTMLTextAreaElement>('[role="alert"] textarea[readonly]');
    expect(field?.value).toBe(link);
    expect(document.activeElement).toBe(field);
    expect(field?.selectionStart).toBe(0);
    expect(field?.selectionEnd).toBe(link.length);
  } finally {
    act(() => root.unmount());
    host.remove();
    open.mockRestore();
    useWorkbenchStore.setState(previous);
  }
});
