import { expect, test } from "@playwright/test";

test.use({ locale: "en-US" });

test.beforeEach(async ({ page }) => {
  // Skip the first-run shell picker while leaving the language preference untouched.
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.shellprofiles.v1", JSON.stringify({
      state: { custom: [], defaultProfileId: "powershell" },
      version: 0,
    }));
  });
  await page.goto("/");
});

// The toolbar globe has no text, so its name says what it does: it offers the other language.
test("the document identifies the automatically detected UI language", async ({ page }) => {
  await expect(page.getByRole("button", { name: "Switch to Korean" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
});

test("the document follows the toolbar choice, a reload and a reset to automatic", async ({ page }) => {
  await page.getByRole("button", { name: "Switch to Korean" }).click();
  const koreanToggle = page.getByRole("button", { name: "영어로 전환" });
  const html = page.locator("html");
  await expect(koreanToggle).toBeVisible();
  await expect(html).toHaveAttribute("lang", "ko");

  await page.reload();
  await expect(koreanToggle).toBeVisible();
  await expect(html).toHaveAttribute("lang", "ko");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("button", { name: /^일반 / }).click();
  await page.getByRole("combobox", { name: "언어", exact: true }).selectOption("auto");
  await expect(page.getByRole("combobox", { name: "Language", exact: true })).toHaveValue("auto");
  await expect(html).toHaveAttribute("lang", "en");
});
