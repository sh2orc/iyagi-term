import { expect, test, type Page } from "@playwright/test";

test.use({ locale: "en-US" });

test.beforeEach(async ({ page }) => {
  // Skip the first-run shell picker while leaving the language preference untouched.
  await page.addInitScript(() => {
    const platform = `${navigator.userAgent} ${navigator.platform}`;
    localStorage.setItem("iyagi.shellprofiles.v1", JSON.stringify({
      state: { custom: [], defaultProfileId: /\bwin/i.test(platform) ? "powershell" : /mac|darwin/i.test(platform) ? "zsh" : "bash" },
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

async function failNextLanguageSave(page: Page) {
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
}

test("도구 모음 언어 저장 실패를 알리고 설정에서 다시 저장하면 새로고침 후에도 유지한다", async ({ page }) => {
  const toggle = page.getByRole("button", { name: "Switch to Korean" });
  await expect(toggle).toBeVisible();
  await failNextLanguageSave(page);
  await toggle.click();
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  expect(await page.evaluate(() => localStorage.getItem("iyagi.language.v1"))).toBeNull();
  await expect(page.locator(".toast")).toContainText("설정에서 ‘다시 저장’", { timeout: 2000 });
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const header = page.locator(".settings-header");
  await header.getByRole("button", { name: "다시 저장" }).click();
  await expect(header.getByRole("alert")).toHaveCount(0);
  await expect(page.locator(".toast")).toHaveCount(0, { timeout: 1000 });
  await page.reload();
  await expect(page.getByRole("combobox", { name: "언어", exact: true })).toHaveValue("ko");
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
});

test("언어 저장 실패 후 설정을 나가도 새로고침 전 경고하고 재저장하면 경고를 해제한다", async ({ page }) => {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await failNextLanguageSave(page);
  await page.getByRole("combobox", { name: "Language", exact: true }).selectOption("ko");
  await expect(page.locator(".settings-header").getByRole("alert")).toBeVisible();
  await page.locator(".settings-return").click();
  const settings = page.getByRole("button", { name: "설정", exact: true });
  await expect(settings).toBeVisible();

  const prompts: string[] = [];
  page.on("dialog", async dialog => {
    prompts.push(dialog.type());
    await dialog.dismiss();
  });
  await page.evaluate(() => location.reload());
  await expect.poll(() => prompts, { timeout: 2000 }).toEqual(["beforeunload"]);
  await settings.click();
  const language = page.getByRole("combobox", { name: "언어", exact: true });
  await expect(language).toHaveValue("ko");
  await page.getByRole("button", { name: "다시 저장", exact: true }).click();
  await expect(page.locator(".settings-header").getByRole("alert")).toHaveCount(0);
  await page.reload();
  await expect(language).toHaveValue("ko");
  expect(prompts).toEqual(["beforeunload"]);
});

test("언어 저장 실패는 테마 저장과 별도로 재시도하고 새로고침 후 두 선택을 복원한다", async ({ page }) => {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await failNextLanguageSave(page);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.getByRole("combobox", { name: "Language", exact: true }).selectOption("ko");
  const header = page.locator(".settings-header");
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  await expect(header.getByRole("alert")).toContainText("설정 저장 공간이 부족합니다. 공간을 확보한 뒤 다시 저장하세요.");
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

test("언어 전환 직후와 새 창에서 터미널 입력란 이름이 저장된 언어를 따른다", async ({ page, context }) => {
  const input = page.locator(".pane-body[data-phase=live]").getByRole("textbox");
  await expect(input).toHaveAccessibleName("Terminal input");
  await page.getByRole("button", { name: "Switch to Korean" }).click();
  await expect(input).toHaveAccessibleName("터미널 입력", { timeout: 2000 });
  await expect(page.getByRole("button", { name: "설정", exact: true })).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("iyagi.language.v1")!).state.language)).toBe("ko");

  await page.close();
  const reopened = await context.newPage();
  await reopened.goto("/");
  await expect(reopened.locator("html")).toHaveAttribute("lang", "ko");
  // 새 창의 모의 데몬은 이전 창의 세션을 보존하지 않는다.
  await reopened.getByRole("button", { name: "새 탭", exact: true }).click();
  await reopened.getByRole("button", { name: "새 터미널", exact: true }).click();
  const restored = reopened.locator(".pane-body[data-phase=live]").getByRole("textbox");
  await expect(restored).toHaveAccessibleName("터미널 입력");
  await reopened.getByRole("button", { name: "영어로 전환" }).click();
  await expect(restored).toHaveAccessibleName("Terminal input");
});
