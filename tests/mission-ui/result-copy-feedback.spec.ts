import { expect, test } from "@playwright/test";
import { harnessStageForAcceptance, prepare, seedAndOpen } from "./helpers";

test("확대된 결과 상세 하단에서 명령을 복사해도 완료 안내 전체가 보인다", async ({ page }) => {
  await prepare(page);
  const missionId = await seedAndOpen(page, { agents: 1 });
  await harnessStageForAcceptance(page, missionId);
  const row = page.getByTestId("import-command-branch");
  const button = row.getByTestId("copy-branch");
  await expect(button).toBeVisible();
  const writes = await page.evaluateHandle(() => {
    const calls: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => { calls.push(text); } },
    });
    return calls;
  });
  await page.setViewportSize({ width: 640, height: 1440 });
  await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
  await expect.poll(() => page.getByTestId("result-details").evaluate(el => el.clientWidth)).toBe(320);
  await button.focus();
  await button.evaluate(el => el.scrollIntoView({ block: "end" }));
  await page.keyboard.press("Enter");
  const status = row.getByRole("status");
  await expect(status).toHaveText("복사했습니다");
  await expect(status).toBeInViewport({ ratio: 0.99, timeout: 1500 });
  await expect(button).toBeFocused();
  expect(await writes.jsonValue()).toEqual([await row.locator("code").textContent()]);
});
