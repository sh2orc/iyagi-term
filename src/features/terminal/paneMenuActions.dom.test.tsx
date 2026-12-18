/**
 * "배경색 지정…"의 색 고르기 시작 값. 예전에는 지정한 색이 없으면 #000000(검정)에서 시작해,
 * 지금 배경을 조금만 바꾸려 해도 색을 처음부터 다시 찾아야 했다. 지금 보이는 배경에서 시작한다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentStatus } from "../../generated/AgentStatus";
import { usePreferences } from "../../store/preferences";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { paneBackgroundColor } from "./paneBackground";
import { EMPTY_PANE_MENU_VALUES, runPaneMenuAction, type PaneMenuController } from "./paneMenuActions";
import { LIGHT_THEME } from "./terminalPalette";

const controller = {
  setPaneBackgroundColor: vi.fn(),
  focusPaneTerminal: vi.fn(),
} as unknown as PaneMenuController;
let previousWorkbench: Pick<ReturnType<typeof useWorkbenchStore.getState>, "panes" | "focusedLeafId" | "page" | "modal">;
let previousPreferences: Pick<ReturnType<typeof usePreferences.getState>, "theme" | "agentBackgrounds">;

function pickerStart(backgroundColor: string | null, agent: AgentStatus | null = null): string {
  useWorkbenchStore.setState({ panes: { "leaf-1": { leafId: "leaf-1", agent } as never } });
  runPaneMenuAction(controller, "leaf-1", "bg-color", { ...EMPTY_PANE_MENU_VALUES, backgroundColor });
  return document.querySelector<HTMLInputElement>('input[type="color"]')!.value;
}

beforeEach(() => {
  vi.clearAllMocks();
  const { panes, focusedLeafId, page, modal } = useWorkbenchStore.getState();
  previousWorkbench = { panes, focusedLeafId, page, modal };
  const { theme, agentBackgrounds } = usePreferences.getState();
  previousPreferences = { theme, agentBackgrounds };
  usePreferences.setState({ theme: "light", agentBackgrounds: true });
  useWorkbenchStore.setState({ page: "terminal", modal: null });
});

afterEach(() => {
  document.querySelectorAll('input[type="color"]').forEach((input) => input.remove());
  document.querySelectorAll("[data-test-other-input]").forEach((input) => input.remove());
  useWorkbenchStore.setState(previousWorkbench);
  usePreferences.setState(previousPreferences);
});

it("지정한 색이 없으면 테마 배경에서 시작한다(검정 아님)", () => {
  expect(pickerStart(null)).toBe(LIGHT_THEME.background);
});

it("에이전트 색조가 칠해진 창은 그 색조에서 시작한다", () => {
  const agent = { agent: "claude", model: null, pid: 1, detected_at_ms: 0 } as unknown as AgentStatus;
  const tinted = paneBackgroundColor(usePreferences.getState(), { custom: null, agent }, LIGHT_THEME.background);
  expect(tinted).not.toBeNull();
  expect(pickerStart(null, agent)).toBe(tinted);
});

it("직접 지정한 색이 있으면 그 색에서 시작한다", () => {
  expect(pickerStart("#123456")).toBe("#123456");
});

it("색을 고르는 동안은 초점을 옮기지 않고 선택 후 원래 pane으로 돌려준다", () => {
  pickerStart(null);
  const input = document.querySelector<HTMLInputElement>('input[type="color"]')!;
  expect(controller.focusPaneTerminal).not.toHaveBeenCalled();
  input.value = "#123456";
  input.dispatchEvent(new Event("change"));
  expect(controller.setPaneBackgroundColor).toHaveBeenCalledWith("leaf-1", "#123456");
  expect(controller.focusPaneTerminal).toHaveBeenCalledWith("leaf-1");
  expect(input.isConnected).toBe(false);
});

it("취소하면 배경색을 바꾸지 않고 원래 pane으로 돌려준다", () => {
  pickerStart(null);
  const input = document.querySelector<HTMLInputElement>('input[type="color"]')!;
  input.dispatchEvent(new Event("cancel"));
  expect(controller.setPaneBackgroundColor).not.toHaveBeenCalled();
  expect(controller.focusPaneTerminal).toHaveBeenCalledWith("leaf-1");
  expect(input.isConnected).toBe(false);
});

it("취소할 때 다른 입력란으로 옮긴 초점을 빼앗지 않는다", () => {
  pickerStart(null);
  const input = document.querySelector<HTMLInputElement>('input[type="color"]')!;
  const other = document.createElement("input");
  other.setAttribute("data-test-other-input", "");
  document.body.appendChild(other);
  other.focus();
  input.dispatchEvent(new Event("cancel"));
  expect(controller.setPaneBackgroundColor).not.toHaveBeenCalled();
  expect(controller.focusPaneTerminal).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(other);
  expect(input.isConnected).toBe(false);
  other.remove();
});

it.each(["cancel", "change"])("탭 이름 편집 중 색 선택기에서 %s 발생 시 터미널로 초점을 옮기지 않는다", (event) => {
  const { renamingTabId } = useWorkbenchStore.getState();
  try {
    pickerStart(null);
    const input = document.querySelector<HTMLInputElement>('input[type="color"]')!;
    input.focus();
    // 이름 편집 요청이 먼저 반영되고 편집 입력란이 아직 마운트되지 않은 시점.
    useWorkbenchStore.setState({ renamingTabId: "tab-1" });
    input.dispatchEvent(new Event(event));
    expect(input.isConnected).toBe(false);
    expect(controller.setPaneBackgroundColor).toHaveBeenCalledTimes(event === "change" ? 1 : 0);
    expect(controller.focusPaneTerminal).not.toHaveBeenCalled();
  } finally {
    useWorkbenchStore.setState({ renamingTabId });
  }
});

it("색 선택 중 다른 pane으로 옮겼으면 새 pane을 방해하지 않는다", () => {
  pickerStart(null);
  const input = document.querySelector<HTMLInputElement>('input[type="color"]')!;
  useWorkbenchStore.setState({ focusedLeafId: "leaf-2" });
  input.dispatchEvent(new Event("cancel"));
  expect(controller.focusPaneTerminal).not.toHaveBeenCalled();
  expect(input.isConnected).toBe(false);
});
