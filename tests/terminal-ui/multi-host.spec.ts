import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("mixed remote panes isolate a disconnected host", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    window.__mockHosts!.add("host-a", "Host A");
    window.__mockHosts!.add("host-b", "Host B");
  });

  const select = page.locator(".shell-picker .host-select");
  const create = page.locator(".shell-picker > button.primary:not(.shell-picker-toggle)");
  await select.selectOption("host-a");
  await expect(create).toContainText("bash");
  await create.click();
  const paneA = page.locator(".terminal-pane").filter({ has: page.locator(".host-badge", { hasText: "Host A" }) });
  await expect(paneA.locator('.pane-body[data-phase="live"]')).toBeVisible();

  await select.selectOption("host-b");
  await expect(create).toContainText("bash");
  await create.click();
  const paneB = page.locator(".terminal-pane").filter({ has: page.locator(".host-badge", { hasText: "Host B" }) });
  await expect(paneB.locator('.pane-body[data-phase="live"]')).toBeVisible();

  await page.evaluate(() => window.__mockHosts!.setConnected("host-a", false));
  await expect(paneA.locator(".pane-owner")).toBeVisible({ timeout: 10000 });
  await expect(paneB.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await expect(paneB.locator(".pane-owner")).toHaveCount(0);
  await paneB.locator(".terminal-view").click();
  await page.keyboard.type("host-b-still-works");
  await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-b"))).toBe("host-b-still-works");
  expect(await page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("");
});
