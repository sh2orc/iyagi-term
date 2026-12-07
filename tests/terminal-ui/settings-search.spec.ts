import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("keyboard users can edit a setting directly from search results", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const search = page.getByRole("searchbox");
  await search.fill("fontFamily");
  await search.press("Enter");
  const field = page.locator('[data-setting-id="fontFamily"] input');
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport();
  await page.keyboard.type("Menlo");
  await expect(field).toHaveValue("Menlo");

  await search.fill("missionGuide");
  await search.press("Enter");
  const guide = page.locator('details[data-setting-id="missionGuide"]');
  await expect(guide.locator(":scope > summary")).toBeFocused();
  await expect(guide).toHaveJSProperty("open", false);
  await page.keyboard.press("Enter");
  await expect(guide).toHaveJSProperty("open", true);
});
