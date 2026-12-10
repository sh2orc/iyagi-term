/**
 * "배경색 지정…"의 색 고르기 시작 값. 예전에는 지정한 색이 없으면 #000000(검정)에서 시작해,
 * 지금 배경을 조금만 바꾸려 해도 색을 처음부터 다시 찾아야 했다. 지금 보이는 배경에서 시작한다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentStatus } from "../../generated/AgentStatus";
import { DEFAULT_PREFERENCES, usePreferences } from "../../store/preferences";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { paneBackgroundColor } from "./paneBackground";
import { runPaneMenuAction, type PaneMenuController } from "./paneMenuActions";
import { LIGHT_THEME } from "./terminalPalette";

const controller = {
  setPaneBackgroundColor: vi.fn(),
  focusPaneTerminal: vi.fn(),
} as unknown as PaneMenuController;
const values = { link: null, cwd: null, repository: null, resumeCommand: null };
const previousPanes = useWorkbenchStore.getState().panes;

function pickerStart(backgroundColor: string | null, agent: AgentStatus | null = null): string {
  useWorkbenchStore.setState({ panes: { "leaf-1": { leafId: "leaf-1", agent } as never } });
  runPaneMenuAction(controller, "leaf-1", "bg-color", { ...values, backgroundColor });
  return document.querySelector<HTMLInputElement>('input[type="color"]')!.value;
}

beforeEach(() => usePreferences.setState({ theme: "light", agentBackgrounds: true }));

afterEach(() => {
  document.querySelectorAll('input[type="color"]').forEach((input) => input.remove());
  useWorkbenchStore.setState({ panes: previousPanes, focusedLeafId: null });
  usePreferences.setState({ theme: DEFAULT_PREFERENCES.theme, agentBackgrounds: DEFAULT_PREFERENCES.agentBackgrounds });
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
