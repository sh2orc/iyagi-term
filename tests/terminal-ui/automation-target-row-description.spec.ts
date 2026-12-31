import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 대상 터미널 선택(새 AI 규칙 폼)의 체크칸은 줄에 보이는 AI CLI와 폴더를 접근 가능한 설명으로 전한다 — 실제 엔진.
 *
 * 체크칸의 이름은 "탭 · 제목 #n"뿐이고, 폴더는 목록이 두 열 이상이면 숨어(display: none) 줄의 마우스 툴팁에만 남는다.
 * Tab으로 고르는 사람에게는 같은 제목의 터미널이 어느 폴더에서 어느 AI CLI를 돌리는지 전해지지 않았다.
 */
test("대상 체크칸은 AI CLI와 숨은 폴더를 설명으로 전하고 이름은 그대로다", async ({ page }) => {
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  const darwin: boolean = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(2);
  // 첫 창에서 Claude Code가 돈다. 초점은 새로 연 맨 셸(둘째 창)에 있다.
  const cwd: string = await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    const first = Object.values(state.panes).find((pane) => pane.leafId !== state.focusedLeafId)!;
    (window.__mockDaemon!.client as MockDaemonClient).reportAgent(first.workloadId!, { agent: "claude", pid: 4242, detected_at_ms: 1 });
    state.paneCwd(first.leafId, "/work/app");
    return useWorkbenchStore.getState().panes[first.leafId].cwd!;
  });
  expect(cwd).toBe("/work/app");
  await expect(page.locator(".pane-title-agent, .agent-icon").first()).toBeVisible();
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();

  const row = page.locator(".automation-picker-item").filter({ has: page.locator(".automation-picker-agent") });
  await expect(row).toHaveCount(1);
  const box = row.locator("input");
  // 이 폭에서는 목록이 두 열이라 폴더가 숨는다 — 보이는 것은 이름과 AI CLI 표시뿐이다.
  await expect(row.locator(".automation-picker-cwd")).toBeHidden();
  await expect(row.locator(".automation-picker-agent")).toHaveText("Claude Code");
  await expect(box).toHaveAccessibleName(/ · zsh #1$/);
  await expect(box).toHaveAccessibleDescription("Claude Code /work/app");
});
