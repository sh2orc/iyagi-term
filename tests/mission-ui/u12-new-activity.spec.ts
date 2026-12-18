/**
 * U12 — 사용자가 위를 읽는 동안 tail-follow를 끊고 `새 활동 N개`만 보여 준다.
 */

import { expect, test } from "@playwright/test";
import { harnessAddMessage, prepare, seedAndOpen } from "./helpers";

test.beforeEach(async ({ page }) => {
  await prepare(page);
});

test("U12: 스크롤을 올린 채 새 메시지가 오면 새 활동 버튼만 뜬다", async ({ page }) => {
  // 스크롤이 생길 만큼 낮은 높이 + 충분한 보고.
  await page.setViewportSize({ width: 1440, height: 480 });
  const missionId = await seedAndOpen(page, { agents: 1 });

  await page.getByTestId("toggle-lead").click();
  for (let i = 0; i < 10; i += 1) {
    await harnessAddMessage(page, missionId, { role: "agent", text: `진행 보고 ${i + 1}` });
  }
  await expect(page.getByTestId("lead-scroll")).toContainText("진행 보고 10", { timeout: 10_000 });
  await expect
    .poll(
      async () =>
        page.getByTestId("lead-scroll").evaluate((el) => (el as HTMLElement).scrollHeight - (el as HTMLElement).clientHeight),
      { timeout: 10_000 },
    )
    .toBeGreaterThan(48);

  await page.getByTestId("lead-scroll").evaluate((el) => {
    (el as HTMLElement).scrollTop = 0;
    (el as HTMLElement).dispatchEvent(new Event("scroll"));
  });

  await harnessAddMessage(page, missionId, { role: "agent", text: "위로 벗어난 사이 새 보고" });

  const button = page.getByTestId("new-activity");
  await expect(button).toBeVisible({ timeout: 10_000 });
  await expect(button).toContainText("새 활동 1개");

  // 버튼을 누르면 끝으로 돌아가 follow가 재개된다.
  await button.click();
  await expect(page.getByTestId("new-activity")).toHaveCount(0);
  await expect(page.getByTestId("lead-scroll")).toContainText("위로 벗어난 사이 새 보고");
});

test("U12: 대화 높이가 줄어도 최신 메시지를 따라가고, 위를 읽을 때는 위치를 유지한다", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const missionId = await seedAndOpen(page, { agents: 1 });
  await page.getByTestId("toggle-lead").click();
  const scroll = page.getByTestId("lead-scroll");
  const bottomGap = () => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  for (let i = 1; i <= 40; i++) {
    await harnessAddMessage(page, missionId, { role: "agent", text: `진행 보고 ${i}` });
  }
  await expect(scroll).toContainText("진행 보고 40");
  await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(350);
  await expect.poll(bottomGap).toBeLessThan(1);
  const height = await scroll.evaluate(el => el.clientHeight);
  await page.setViewportSize({ width: 1440, height: 550 });
  await expect.poll(() => scroll.evaluate(el => el.clientHeight)).toBeLessThan(height - 100);
  await expect.poll(bottomGap).toBeLessThan(1);

  await page.getByTestId("plan-toggle").press("Home");
  await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBe(0);
  await page.setViewportSize({ width: 1440, height: 480 });
  await harnessAddMessage(page, missionId, { role: "agent", text: "읽던 위치 확인" });
  await expect(page.getByTestId("new-activity")).toContainText("새 활동 1개");
  expect(await scroll.evaluate(el => el.scrollTop)).toBe(0);
});

test("U12: 키보드로 새 활동으로 이동한 뒤 PageUp으로 긴 보고를 계속 읽는다", async ({ page, browserName }) => {
  const missionId = await seedAndOpen(page, { agents: 1 });
  await page.getByTestId("toggle-lead").click();
  const scroll = page.getByTestId("lead-scroll");
  const bottomGap = () => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  await harnessAddMessage(page, missionId, { role: "agent", text: "진행 상황\n".repeat(70) });
  await expect(scroll).toContainText("진행 상황");
  await page.getByTestId("plan-toggle").press("Home");
  await expect.poll(bottomGap).toBeGreaterThan(48);

  const id = await harnessAddMessage(page, missionId, { role: "agent", text: "새 보고\n".repeat(70) });
  const latest = scroll.locator(`[id="mission-message-${id}"]`);
  await expect(latest).toContainText("새 보고");
  const button = page.getByTestId("new-activity");
  await expect(button).toBeVisible();
  for (let i = 0; i < 10 && !(await button.evaluate(el => el === document.activeElement)); i++) {
    await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  }
  await expect(button).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(button).toHaveCount(0);
  await expect(latest).toBeFocused();
  await expect.poll(bottomGap).toBeLessThan(1);
  await page.keyboard.press("PageUp");
  await expect.poll(bottomGap).toBeGreaterThan(48);
});
