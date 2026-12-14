import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("터미널 상단에 실행 상태와 전체 제어를 표시하고 관리 화면에서도 멈춘다", async ({ page }) => {
  await prepare(page);
  const open = page.locator(".automation-button");
  await open.click();
  await page.getByRole("button", { name: "continue", exact: true }).click();
  await page.locator('.automation-form button[type="submit"]').click();
  await expect(page.locator(".automation-rule")).toHaveCount(1);
  await page.locator(".automation-return").click();

  await expect(open).toHaveAccessibleDescription("규칙 1개 실행 중");
  await expect(page.locator(".top-actions .automation-controls button")).toHaveCount(2);
  await expect(page.locator(".automation-global-badge")).toHaveText("실행 1");
  await expect(page.getByTestId("pause-all-automation")).toHaveCount(0);

  await open.click();
  await page.getByTestId("pause-all-automation").press("Enter");
  await expect(page.locator(".automation-rule")).toContainText("멈춤");
  await expect(page.locator(".automation-rule").getByRole("button", { name: "재개" })).toBeVisible();
  await expect(page.locator('.automation-side input[type="search"]')).toBeFocused();
  await page.locator(".automation-return").click();
  await expect(open).toHaveAccessibleDescription("규칙 1개 멈춤");
  await expect(page.locator(".automation-global-badge")).toHaveText("멈춤 1");
  await expect(page.getByTestId("resume-all-automation")).toHaveCount(0);
});

test("관리 화면에서 키보드 Enter로 모든 자동 입력을 멈췄다가 재개한다", async ({ page }) => {
  await prepare(page);
  await page.locator(".automation-button").click();
  await page.getByRole("button", { name: "continue", exact: true }).click();
  await page.locator('.automation-form button[type="submit"]').click();
  await expect(page.locator(".automation-rule")).toHaveCount(1);
  const pause = page.getByTestId("pause-all-automation");
  const resume = page.getByTestId("resume-all-automation");
  await pause.press("Enter");
  await expect(resume).toBeEnabled();
  await expect(pause).toHaveCount(0);
  await resume.press("Enter");
  await expect(pause).toBeEnabled();
  await expect(resume).toHaveCount(0);
  await expect(page.locator('.automation-side input[type="search"]')).toBeFocused();
  await page.locator(".automation-return").click();
  await expect(page.locator(".automation-button")).toHaveAccessibleDescription("규칙 1개 실행 중");
  await expect(page.locator(".automation-global-badge")).toHaveText("실행 1");
});

test("최소 창 폭에서도 자동 입력 아이콘과 기존 도구가 화면 안에 남는다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 600 });
  await prepare(page);
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  await page.getByRole("button", { name: "continue", exact: true }).click();
  await page.locator('.automation-form button[type="submit"]').click();
  await expect(page.locator(".automation-rule")).toHaveCount(1);
  await page.locator(".automation-return").click();

  await expect(page.locator(".automation-button")).toBeInViewport();
  await expect(page.locator(".automation-controls button")).toHaveCount(2);
  await expect(page.locator(".automation-global-badge")).toHaveText("실행 1");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(640);
  expect(await page.locator(".top-actions").evaluate((el) => {
    const top = el.closest(".top-bar")!.getBoundingClientRect();
    return Array.from(el.querySelectorAll("button, select, summary")).every((control) => {
      const rect = control.getBoundingClientRect();
      return rect.left >= top.left && rect.right <= top.right && rect.top >= top.top && rect.bottom <= top.bottom;
    });
  })).toBe(true);
  expect(await page.locator("nav.tab-bar").evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThan(100);
});


test("명령 팔레트에서 모든 자동 입력을 멈추고 터미널 입력으로 돌아간다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  await page.getByRole("button", { name: "continue", exact: true }).click();
  await page.locator('.automation-form button[type="submit"]').click();
  await expect(page.locator(".automation-rule")).toHaveCount(1);
  await page.locator(".automation-return").click();

  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(darwin ? "Meta+Shift+p" : "Control+Shift+p");
  const input = page.getByRole("combobox", { name: "명령 팔레트" });
  await expect(input).toBeFocused();
  await input.fill("모든 자동 입력 멈춤");
  await input.press("Enter");
  await expect(page.locator(".toast")).toHaveText("규칙 1개를 멈췄습니다.");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByTestId("pause-all-automation")).toHaveCount(0);
  await expect(page.locator(".xterm-helper-textarea").first()).toBeFocused();
});
