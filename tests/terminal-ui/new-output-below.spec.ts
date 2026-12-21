import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 위로 스크롤해 지난 출력을 읽는 동안 새 출력이 오면 pane 오른쪽 아래에 "새 출력 ↓"가 뜨고, 누르면 맨 아래로
 * 가며 키보드가 터미널로 돌아온다. 예전에는 위로 올라가 있으면 AI가 계속 써도 화면에 아무 변화가 없었다.
 */

function firstSession(page: Page): Promise<string | null> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const s = m.useWorkbenchStore.getState();
    return Object.values(s.panes).find((pane) => pane.sessionId)?.sessionId ?? null;
  })`);
}

async function emit(page: Page, sessionId: string, text: string): Promise<void> {
  await page.evaluate(({ sessionId, text }) => {
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(sessionId, new TextEncoder().encode(text));
  }, { sessionId, text });
}

const lines = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => `build step ${from + i}: compiling module\r\n`).join("");

test("위로 올라가 있는 동안 온 출력을 알리고, 누르면 맨 아래로 가 키보드를 돌려준다", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 640 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await expect.poll(() => firstSession(page)).not.toBeNull();
  const sessionId = (await firstSession(page))!;
  const terminal = page.locator(".terminal-view").first();
  const button = page.getByRole("button", { name: "새 출력 ↓" });
  const announcement = page.locator(".new-output-sr-only");
  await expect(announcement).toHaveText("");

  // 맨 아래에서 흐르는 출력에는 뜨지 않는다.
  await emit(page, sessionId, lines(1, 150));
  await page.waitForTimeout(400);
  await expect(button).toHaveCount(0);

  // 위로 굴려 읽는 중에 출력이 온다(스크롤백이 쌓일 때까지 다시 해 본다).
  const box = (await terminal.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  let next = 151;
  await expect(async () => {
    await page.mouse.wheel(0, -800);
    await emit(page, sessionId, lines(next++, 1));
    await expect(button).toBeVisible({ timeout: 500 });
  }).toPass();
  await expect(announcement).toHaveText("새 출력 ↓");
  // 오른쪽 아래, pane 안에 놓인다.
  const pill = (await button.boundingBox())!;
  expect(pill.x + pill.width).toBeLessThanOrEqual(box.x + box.width);
  expect(pill.y + pill.height).toBeLessThanOrEqual(box.y + box.height);
  expect(pill.x).toBeGreaterThan(box.x + box.width / 2);

  // 다른 탭을 보는 동안 출력이 멈춰도 아직 읽지 않은 마지막 출력으로 이동할 수 있다.
  await page.getByTestId("new-tab-button").click();
  await expect(page.locator(".empty-project")).toBeVisible();
  await page.locator('.tab-bar [role="tab"]').first().click();
  await expect(terminal).toBeVisible();
  await expect(button).toBeVisible();

  await button.click();
  await expect(button).toHaveCount(0);
  await expect(announcement).toHaveText("");
  await expect.poll(() => page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea") ?? false)).toBe(true);

  // 올라가기만 하고 출력이 없으면 뜨지 않는다. 손으로 맨 아래까지 굴려 돌아와도 사라진다 — 버튼 위에서
  // 굴려도 터미널이 스크롤된다(버튼을 누른 뒤 포인터는 그 자리에 있다).
  await page.mouse.wheel(0, -800);
  await page.waitForTimeout(400);
  await expect(button).toHaveCount(0);
  await emit(page, sessionId, lines(next++, 1));
  await expect(button).toBeVisible();
  await expect(announcement).toHaveText("새 출력 ↓");
  await expect(async () => {
    await page.mouse.wheel(0, 2000);
    await expect(button).toHaveCount(0, { timeout: 300 });
  }).toPass();
  await expect(announcement).toHaveText("");
});
