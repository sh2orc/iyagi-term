import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * Cmd+T(Windows/Linux Ctrl+Shift+T)로 연 빈 탭은 "새 터미널" 단추가 초점을 받는다 — Enter 한 번이면 그 탭에서
 * 셸이 열리고, 치는 글은 새 셸로 간다. 예전에는 초점이 body에 남아 Enter가 아무 일도 하지 않았고 마우스로 단추를
 * 눌러야 했다. 탭 막대 +로 열어도 같다.
 */

type TypedWindow = Window & { __typed: Array<[string, string]> };

function sessions(page: Page): Promise<string[]> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).map((pane) => pane.sessionId).filter(Boolean))`);
}

test("Cmd+T 뒤 Enter로 새 탭에 셸이 열리고 치는 글이 그 셸로 간다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as {
      sessionInput: (params: { session_id: string; data_b64: string }) => Promise<unknown>;
    };
    const original = client.sessionInput.bind(client);
    (window as unknown as TypedWindow).__typed = [];
    client.sessionInput = async (params) => {
      (window as unknown as TypedWindow).__typed.push([params.session_id, atob(params.data_b64)]);
      return original(params);
    };
  });
  const [first] = await sessions(page);
  const newTerminal = page.locator(".empty-project .empty-actions .primary");

  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+t" : "Control+Shift+t");
  await expect(newTerminal).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await expect.poll(async () => (await sessions(page)).length).toBe(2);
  const second = (await sessions(page)).find((id) => id !== first)!;
  // 새 pane의 입력 칸이 초점을 받은 뒤 친다(한 프레임 뒤에 옮겨 간다).
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await page.keyboard.type("ls");
  await expect.poll(() => page.evaluate(() => (window as unknown as TypedWindow).__typed)).toEqual([[second, "l"], [second, "s"]]);

  // 탭 막대 +로 연 빈 탭도 같다.
  await page.getByTestId("new-tab-button").click();
  await expect(newTerminal).toBeFocused();
});
