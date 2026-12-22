import { expect, test } from "@playwright/test";
import { prepare } from "./helpers";

test.describe("좁은 화면의 미션 생성", () => {
  test.use({ hasTouch: true });
  for (const width of [320, 375]) {
    test(`${width}px에서 실행 설정을 높이 24px 이상인 제목으로 열고 닫는다`, async ({ page }) => {
      await prepare(page);
      await page.getByTestId("new-mission-button").press("Enter");
      await page.setViewportSize({ width, height: 667 });
      const settings = page.getByTestId("create-run-settings");
      const summary = settings.locator("summary");
      await expect(summary).toBeVisible();
      expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(24);
      await summary.tap();
      await expect(settings.getByTestId("create-parallel")).toBeVisible();
      await summary.tap();
      await expect(settings.getByTestId("create-parallel")).toBeHidden();
    });
  }
});

test("실행 설정의 병렬 수와 로컬 명령 제한을 지운 뒤 키보드로 다시 입력한다", async ({ page }) => {
  await prepare(page);
  await page.getByTestId("new-mission-button").press("Enter");
  const settings = page.getByTestId("create-run-settings");
  const summary = settings.locator("summary");
  await summary.press("Enter");
  const parallel = settings.getByTestId("create-parallel");
  const minutes = settings.getByTestId("create-time-limit");
  for (const field of [parallel, minutes]) {
    await field.selectText();
    await field.press("Backspace");
    await expect(field).toHaveValue("");
    await page.keyboard.type("3");
    await expect(field).toHaveValue("3");
    await field.press("Tab");
    await expect(field).toHaveValue("3");
  }
  await expect(summary).toContainText("동시 실행 최대 3개(연결당 2개) · 로컬 명령 3분");
  // 병렬 수는 비우고 나가면 허용 최소값으로 되돌린다.
  await parallel.selectText();
  await parallel.press("Backspace");
  await parallel.press("Tab");
  await expect(parallel).toHaveValue("1");
  // 로컬 명령 제한은 비우고 나가면 마지막으로 확정한 값으로 되돌린다.
  await minutes.selectText();
  await minutes.press("Backspace");
  await minutes.press("Tab");
  await expect(minutes).toHaveValue("3");
});
