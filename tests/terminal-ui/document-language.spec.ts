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

test("언어 저장 실패는 테마 저장과 별도로 재시도하고 새로고침 후 두 선택을 복원한다", async ({ page }) => {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.evaluate(() => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "iyagi.language.v1") {
        Storage.prototype.setItem = save;
        throw new DOMException("Storage full", "QuotaExceededError");
      }
      save.call(this, key, value);
    };
  });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.getByRole("combobox", { name: "Language", exact: true }).selectOption("ko");
  const header = page.locator(".settings-header");
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  await expect(header.getByRole("alert")).toContainText("저장하지 못했습니다");
  await page.getByRole("combobox", { name: "테마", exact: true }).selectOption("dark");
  await expect(header.getByRole("alert")).toBeVisible();
  await header.getByRole("button", { name: "다시 저장" }).click();
  await expect(header.getByRole("alert")).toHaveCount(0);
  expect(errors).toEqual([]);
  await page.reload();
  await expect(page.getByRole("combobox", { name: "언어", exact: true })).toHaveValue("ko");
  await expect(page.getByRole("combobox", { name: "테마", exact: true })).toHaveValue("dark");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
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
