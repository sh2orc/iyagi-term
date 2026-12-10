import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 셸이 0이 아닌 코드로 끝나면 초점이 끝난 터미널의 입력 칸에 남았다 — 타자는 조용히 버려지고, Tab도 터미널이
 * 삼켜 "새 세션으로 다시 시작"·"닫기"에 키보드로 갈 수 없었다. 이제 초점이 다시 시작 단추로 가서 Enter 한 번으로
 * 새 셸이 뜨고, 초점은 그 새 터미널로 돌아와 바로 입력된다. 초점이 없는 창이 끝나면 초점을 빼앗지 않는다.
 */

type Recorded = { session: string; data: string };

async function recordInput(page: Page): Promise<void> {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as {
      sessionInput: (params: { session_id: string; data_b64: string }) => Promise<unknown>;
    };
    const original = client.sessionInput.bind(client);
    const log: Recorded[] = [];
    (window as unknown as { __received: Recorded[] }).__received = log;
    client.sessionInput = async (params) => {
      log.push({ session: params.session_id, data: atob(params.data_b64) });
      return original(params);
    };
  });
}

const panes = (page: Page) => page.evaluate(() => import("/src/store/workbenchStore.ts").then((m) => {
  const state = m.useWorkbenchStore.getState();
  return { focused: state.focusedLeafId!, sessions: Object.fromEntries(Object.values(state.panes).map((pane) => [pane.leafId, pane.sessionId!])) };
}));

const kill = (page: Page, sessionId: string) =>
  page.evaluate((id) => (window.__mockDaemon!.client as unknown as { killSession(id: string, code: number): void }).killSession(id, 1), sessionId);

test("초점 터미널의 셸이 끝나면 Enter 한 번으로 다시 시작해 바로 입력하고, 다른 창이 끝나도 초점을 빼앗지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await recordInput(page);
  const before = await panes(page);
  await page.locator(".xterm-helper-textarea").first().focus();

  await kill(page, before.sessions[before.focused]);
  const restart = page.getByRole("button", { name: "새 세션으로 다시 시작" });
  await expect(restart).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const after = await panes(page);
  expect(after.sessions[after.focused]).not.toBe(before.sessions[before.focused]);
  await expect(page.locator(".xterm-helper-textarea").first()).toBeFocused();
  await page.keyboard.type("pwd");
  await expect.poll(() => page.evaluate((id) => (window as unknown as { __received: Recorded[] }).__received
    .filter((entry) => entry.session === id).map((entry) => entry.data).join(""), after.sessions[after.focused])).toBe("pwd");

  // 옆 창을 열고(초점은 새 창) 초점이 없는 원래 창이 끝나도 초점은 새 창에 남는다.
  const darwin = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
  const split = await panes(page);
  const other = Object.keys(split.sessions).find((leafId) => leafId !== split.focused)!;
  const focusedTerminal = page.locator(`[data-leaf-id="${split.focused}"] .xterm-helper-textarea`);
  await expect(focusedTerminal).toBeFocused();
  await kill(page, split.sessions[other]);
  await expect(page.locator('.pane-body[data-phase="exited"]')).toHaveCount(1);
  await expect(focusedTerminal).toBeFocused();
});
