import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("320px 관제에서 터미널로 이동한 뒤 본문 바로가기와 상단 도구를 키보드로 사용한다", async ({ page, browserName }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByRole("button", { name: "터미널 관제", exact: true }).press("Enter");
  const jump = page.locator(".terminal-overview").getByRole("button", { name: /^터미널로 이동/ });
  await expect(jump).toBeVisible();
  await page.setViewportSize({ width: 320, height: 568 });
  await jump.press("Enter");
  await expect(page.locator(".terminal-overview")).toBeHidden();

  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await page.locator('.tab-bar [role="tab"][aria-selected="true"]').focus();
  await page.keyboard.press("Shift+" + tab);
  const skip = page.getByRole("link", { name: "본문으로 건너뛰기" });
  await expect(skip).toBeFocused();
  await expect(skip).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await expect(page.locator("#workbench-main")).toBeFocused();

  const bar = page.locator(".top-bar");
  expect(await bar.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  const settings = bar.getByRole("button", { name: "설정", exact: true });
  await expect(settings).toBeInViewport({ ratio: 1 });
  await page.getByTestId("new-tab-button").focus();
  for (const tool of await bar.locator(".top-actions :is(button:enabled, select:enabled, summary):visible").all()) {
    await page.keyboard.press(tab);
    await expect(tool).toBeFocused();
    await expect(tool).toBeInViewport({ ratio: 1 });
  }
  await expect(settings).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".settings-page")).toBeVisible();
});
