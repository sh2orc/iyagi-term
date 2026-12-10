import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 연속 작성 규칙은 사람이 그 터미널에서 보낼 때마다 다음 초안을 알린다. 예전에는 앞 초안들이 같은 이름·"초안 복사"
 * 단추로 알림 센터에 쌓여(사흘에 80개) 낡은 지시를 복사할 수 있었고, 안 읽은 수가 부풀었다. 이제 같은 규칙이 같은
 * 터미널에 낸 새 초안이 앞 초안을 대신한다.
 */

type CopiedWindow = Window & { __copied: string[] };

function firstSession(page: Page): Promise<string> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).find((pane) => pane.sessionId).sessionId)`);
}

function draft(page: Page, sessionId: string, text: string, atMs: number): Promise<void> {
  return page.evaluate(({ sessionId, text, atMs }) => {
    (window.__mockDaemon!.client as unknown as { emit(event: unknown): void }).emit({
      kind: "automation.changed",
      payload: {
        rule_id: "r-writer", change: "paused", session_id: sessionId, reason_code: "cli-draft",
        name: "driver", text, detail: null, at_ms: atMs,
      },
    });
  }, { sessionId, text, atMs });
}

test("같은 규칙이 같은 터미널에 새 초안을 내면 알림 센터에는 새 초안 하나만 남고, 복사하면 새 글이다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const sessionId = await firstSession(page);
  await page.evaluate(() => {
    (window as unknown as CopiedWindow).__copied = [];
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: async (text: string) => { (window as unknown as CopiedWindow).__copied.push(text); },
    });
  });
  const now = Date.now();
  await draft(page, sessionId, "run the tests", now - 120_000);
  await draft(page, sessionId, "fix the failing test", now - 60_000);
  await draft(page, sessionId, "commit the fix", now);

  const bell = page.locator(".notif-bell");
  await expect(bell).toContainText("1");
  await bell.click();
  const panel = page.locator(".notif-panel");
  await expect(panel.locator(".notif-item")).toHaveCount(1);
  const copy = panel.getByRole("button", { name: "초안 복사" });
  await expect(copy).toHaveCount(1);
  await copy.click();
  expect(await page.evaluate(() => (window as unknown as CopiedWindow).__copied)).toEqual(["commit the fix"]);
});
