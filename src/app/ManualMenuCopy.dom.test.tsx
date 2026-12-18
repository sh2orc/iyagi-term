import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { EMPTY_PANE_MENU_VALUES, runPaneMenuAction } from "../features/terminal/paneMenuActions";
import { SessionController } from "../features/terminal/sessionController";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";

it.each([
  ["copy-resume", "resumeCommand", 'tool --resume "한 글"  --flag'],
  ["copy-cwd", "cwd", "/work/첫 폴더"],
  ["copy-link", "link", "https://example.com/a?b=1&c=2"],
] as const)("%s 복사가 거절되면 메뉴에서 선택한 원문을 직접 복사할 수 있다", async (action, key, text) => {
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const writeText = vi.fn().mockRejectedValue(new DOMException("denied", "NotAllowedError"));
  const controller = {
    copyText: SessionController.prototype.copyText, toast: vi.fn(), focusPaneTerminal: vi.fn(),
  } as unknown as SessionController;
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  try {
    act(() => root.render(<ControllerContext.Provider value={controller}>
      <ModalHost platform="darwin" />
    </ControllerContext.Provider>));
    await act(async () => runPaneMenuAction(controller, "pane", action, {
      ...EMPTY_PANE_MENU_VALUES, [key]: text,
    }));
    expect(writeText.mock.calls).toEqual([[text]]);
    expect(host.querySelector("#notice-message")?.textContent).toBe(t("terminal.contextMenu.manualCopy"));
    const field = host.querySelector<HTMLTextAreaElement>('[role="alert"] textarea[readonly]');
    expect(field?.value).toBe(text);
    expect(document.activeElement).toBe(field);
    expect(field?.selectionStart).toBe(0);
    expect(field?.selectionEnd).toBe(text.length);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    useWorkbenchStore.setState(previous);
  }
});
