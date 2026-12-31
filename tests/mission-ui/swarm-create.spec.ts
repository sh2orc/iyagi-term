import { expect, test, type Page } from "@playwright/test";
import { harnessMissions, prepare } from "./helpers";

/** 새 AI 작업은 준비된 CLI가 모두 켜진 스웜으로 열린다. */
async function openSwarm(page: Page) {
  await prepare(page);
  await page.evaluate(() => localStorage.removeItem("iyagi.missionCrew.v1"));
  await page.evaluate(async path => (await import(/* @vite-ignore */ path)).openMissionCreate("/home"), "/src/features/missions/entry.ts");
  await expect(page.getByTestId("swarm-picker")).toHaveAttribute("aria-busy", "false");
}

test("키보드만으로 CLI를 고르고 동의해 스웜을 시작한다", async ({ page }) => {
  await openSwarm(page);
  await page.getByTestId("create-goal").fill("로그인 오류 수정");
  const glm = page.getByTestId("swarm-claude:zai-coding-plan");
  for (let i = 0; i < 20 && !await glm.evaluate(el => el === document.activeElement); i++) await page.keyboard.press("Tab");
  await expect(glm).toBeFocused();
  await page.keyboard.press("Space");
  await expect(page.getByTestId("create-submit")).toBeDisabled();
  const consent = page.getByTestId("swarm-consent");
  for (let i = 0; i < 6 && !await consent.evaluate(el => el === document.activeElement); i++) await page.keyboard.press("Tab");
  await expect(consent).toBeFocused();
  await page.keyboard.press("Space");
  await expect(page.getByTestId("create-submit")).toHaveText("CLI 3개로 시작");
  await expect(page.getByTestId("create-submit")).toBeEnabled();
  await page.getByTestId("create-submit").press("Enter");
  await expect(page.getByTestId("mission-create")).toBeHidden();
  expect(await harnessMissions(page)).toHaveLength(1);
});

for (const [width, height] of [[320, 568], [390, 844], [768, 1024], [1440, 900]]) {
  test(`${width}×${height}에서 카드와 흐름이 넘치지 않고 누를 자리가 충분하다`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height }, hasTouch: width < 800 });
    const page = await context.newPage();
    try {
      await openSwarm(page);
      await page.setViewportSize({ width, height });
      const layout = await page.getByTestId("swarm-picker").evaluate(root => {
        const inside = root.getBoundingClientRect();
        const out = [...root.querySelectorAll<HTMLElement>("label, select, dd, small, p")].filter(el => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && (box.left < inside.left - 1 || box.right > inside.right + 1);
        }).map(el => el.textContent?.slice(0, 40));
        const targets = [...root.querySelectorAll<HTMLElement>(".swarm-cli-name, select")].map(el => Math.round(el.getBoundingClientRect().height));
        return { out, smallest: Math.min(...targets) };
      });
      expect(layout.out).toEqual([]);
      expect(layout.smallest).toBeGreaterThanOrEqual(width < 800 ? 44 : 24);
      // 마지막 카드까지 스크롤해도 고정된 시작 버튼이 가리지 않는다.
      const last = page.locator(".swarm-cli input").last();
      await last.scrollIntoViewIfNeeded();
      await last.click();
      await expect(last).toBeChecked();
    } finally { await context.close(); }
  });
}
