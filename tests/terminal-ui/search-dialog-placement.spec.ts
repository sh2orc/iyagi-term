import { expect, test, type Locator, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 터미널 검색 대화상자는 화면 위쪽 가운데에 뜬다. 찾은 일치가 이미 화면 안에 있으면 터미널은 스크롤하지 않아, 일치가
 * 대화상자 밑에 깔리면 "1개 중 1번째"만 보이고 정작 일치는 가려졌다. 이제 지금 일치를 덮으면 화면 반대쪽(위↔아래)으로
 * 비켜 선다.
 */

function firstSession(page: Page): Promise<string | null> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).find((pane) => pane.sessionId)?.sessionId ?? null)`);
}

/** 지금 일치(진한 테두리)의 칸 — 일치가 하나뿐이면 강조 칸도 그것 하나다. */
async function overlaps(match: Locator, dialog: Locator): Promise<boolean> {
  const [a, b] = [(await match.boundingBox())!, (await dialog.boundingBox())!];
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

test("지금 일치가 검색 대화상자 밑에 깔리면 대화상자가 화면 반대쪽으로 비켜 선다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect.poll(() => firstSession(page)).not.toBeNull();
  const sessionId = (await firstSession(page))!;
  // 대화상자가 뜨는 가운데 열, 위쪽(6번째 줄)과 아래쪽(26번째 줄)에 찾을 글을 하나씩 둔다.
  await page.evaluate(({ sessionId }) => {
    const pad = " ".repeat(48);
    const lines = Array.from({ length: 40 }, (_, i) =>
      i === 5 ? `${pad}error: target_alpha failed` : i === 25 ? `${pad}error: target_beta failed` : `line ${i} ok`);
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(sessionId, new TextEncoder().encode(`\x1b[2J\x1b[H${lines.join("\r\n")}`));
  }, { sessionId });
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+f" : "Control+Shift+f");
  const input = page.locator(".search-dialog .palette-input");
  const status = page.locator('.search-dialog [role="status"]');
  const dialog = page.locator('.modal[data-kind="search"]');
  const match = page.locator(".xterm-find-result-decoration").first();
  const find = async (query: string) => {
    await input.fill(query);
    // 출력이 화면에 닿을 때까지 다시 찾는다(캔버스로 그려 DOM 글자가 없다).
    await expect(async () => {
      await input.press("Enter");
      await expect(status).toHaveText("1개 중 1번째", { timeout: 500 });
    }).toPass();
  };

  // 위쪽 일치: 처음 자리(위쪽 가운데)라면 덮는다 — 아래로 비켜 선다.
  await find("target_alpha");
  await expect.poll(() => overlaps(match, dialog)).toBe(false);
  expect((await dialog.boundingBox())!.y).toBeGreaterThan((await match.boundingBox())!.y);
  await expect(input).toBeFocused();

  // 아래쪽 일치: 아래 자리라면 덮는다 — 다시 위로. 같은 일치를 또 찾아도 자리는 그대로다.
  await find("target_beta");
  await expect.poll(() => overlaps(match, dialog)).toBe(false);
  const top = (await dialog.boundingBox())!.y;
  expect(top).toBeLessThan((await match.boundingBox())!.y);
  await input.press("Enter");
  await expect(status).toHaveText("1개 중 1번째");
  expect((await dialog.boundingBox())!.y).toBe(top);
});
