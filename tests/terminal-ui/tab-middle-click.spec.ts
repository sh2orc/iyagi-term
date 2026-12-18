import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("가운데 탭을 닫고 만든 새 탭은 남은 탭과 이름과 닫기 버튼이 구분된다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const add = page.getByTestId("new-tab-button");
  const tabs = page.getByRole("tablist").getByRole("tab");
  await add.click();
  await add.click();
  await expect(tabs).toHaveCount(3);
  const kept = await tabs.last().locator(".tab-title").innerText();
  await tabs.nth(1).click({ button: "middle" });
  await expect(tabs).toHaveCount(2);
  await add.click();
  await expect(tabs).toHaveCount(3);
  const added = await tabs.last().locator(".tab-title").innerText();
  expect(added).not.toBe(kept);
  const previous = page.getByRole("tab", { name: kept, exact: true });
  await previous.click();
  await expect(previous).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: `탭 닫기 · ${added}`, exact: true }).click();
  await expect(tabs).toHaveCount(2);
  await expect(previous).toHaveAttribute("aria-selected", "true");
});

/**
 * 탭을 가운데 버튼으로 누르면 ×를 누른 것과 같다 — 브라우저·VS Code·iTerm2·Windows Terminal처럼. 빈 탭은 바로 닫히고,
 * 셸이 도는 탭은 ×와 같은 닫기 확인을 연다. 가운데 버튼은 탭을 고르지 않는다.
 */

test("가운데 버튼으로 빈 탭은 바로 닫고, 셸이 도는 탭은 ×와 같은 확인을 연다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const tabs = page.locator('.tab-bar [role="tab"]');
  await expect(tabs).toHaveCount(1);

  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+t" : "Control+Shift+t");
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");

  // 셸이 도는 첫 탭: 고르지 않고 ×와 같은 닫기 확인을 연다.
  await tabs.nth(0).click({ button: "middle" });
  const confirm = page.getByRole("dialog");
  await expect(confirm).toBeVisible();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await expect(confirm).toBeHidden();
  await expect(tabs).toHaveCount(2);
  // 오른쪽 버튼도 auxclick을 보내지만 닫지 않고 탭 메뉴만 연다.
  await tabs.nth(0).click({ button: "right" });
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(confirm).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(tabs).toHaveCount(2);

  // 빈 탭은 바로 닫힌다.
  await tabs.nth(1).click({ button: "middle" });
  await expect(tabs).toHaveCount(1);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
});
