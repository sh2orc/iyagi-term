import { expect, test } from "@playwright/test";

test("keeps unsent mobile text when the window crosses the layout boundary", async ({ page }) => {
  await page.setViewportSize({ width: 550, height: 800 });
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
    localStorage.setItem("iyagi.shellprofiles.v1", JSON.stringify({ state: { custom: [], defaultProfileId: "powershell" }, version: 0 }));
  });
  await page.goto("/");
  const host = page.locator(".mobile-host-card").first();
  await expect(host).toBeVisible();
  await host.locator("button.primary").click();
  const editor = page.locator(".mobile-input textarea");
  await expect(editor).toBeEnabled();
  await editor.fill("unsent Korean text 한글");

  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(page.locator(".terminal-pane").first()).toBeVisible();
  await page.setViewportSize({ width: 550, height: 800 });
  await page.locator(".mobile-session-open").first().click();
  await expect(page.locator(".mobile-input textarea")).toHaveValue("unsent Korean text 한글");
});
