import { expect, test, type Locator } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("키보드로 글꼴 검증 오류를 수정하고 저장 실패 후 입력을 유지해 다시 저장한다", async ({ page }) => {
  await prepare(page);
  const key = "iyagi.terminal-preferences.v1";
  const saved = () => page.evaluate(k => localStorage.getItem(k), key);
  const tabTo = async (target: Locator, reverse = false) => {
    await expect(target).toBeVisible();
    for (let i = 0; i < 30; i++) {
      if (await target.evaluate(node => node === document.activeElement)) break;
      await page.keyboard.press(reverse ? "Shift+Tab" : "Tab");
    }
    await expect(target).toBeFocused();
  };

  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  const heading = page.getByRole("heading", { name: "설정", exact: true });
  await expect(heading).toBeFocused();
  await tabTo(page.getByRole("combobox", { name: "설정 검색" }));
  await page.keyboard.type("family");
  await page.keyboard.press("Enter");
  const font = page.getByRole("textbox", { name: "글꼴 패밀리" });
  await expect(font).toBeFocused();
  const before = await saved();
  await page.keyboard.type("a".repeat(201));
  await page.keyboard.press("Enter");
  await expect(font).toBeFocused();
  await expect(font).toHaveAttribute("aria-invalid", "true");
  await expect(font).toHaveAccessibleDescription(/200자 이내/);
  await expect(page.getByRole("alert").filter({ hasText: "200자 이내" })).toBeVisible();
  expect(await saved()).toBe(before);

  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("monospace");
  await expect(font).not.toHaveAttribute("aria-invalid", "true");
  // 포커스 이동으로 저장이 다시 시도되어도 명시적으로 공간을 확보할 때까지 실패시킨다.
  await page.evaluate(k => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === k) throw new DOMException("full", "QuotaExceededError");
      write.call(this, name, value);
    };
    window.addEventListener("restore-storage", () => { Storage.prototype.setItem = write; }, { once: true });
  }, key);
  await page.keyboard.press("Enter");
  const warning = page.getByRole("alert").filter({ hasText: "저장 공간이 부족" });
  await expect(warning).toBeVisible();
  await expect(font).toHaveValue("monospace");
  await tabTo(warning.getByRole("button", { name: "다시 저장" }), true);
  expect(await saved()).toBe(before);
  await page.evaluate(() => window.dispatchEvent(new Event("restore-storage")));
  await page.keyboard.press("Enter");
  await expect(warning).toBeHidden();
  await expect(heading).toBeFocused();
  await expect(font).toHaveValue("monospace");
  expect(JSON.parse((await saved())!).state.fontFamily).toBe("monospace");
});

test("글꼴 저장 실패 후 Tab으로 이동해도 다시 저장을 누르기 전까지 재시도하지 않는다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  await page.getByRole("navigation", { name: "설정 그룹" }).getByRole("button", { name: /^터미널/ }).press("Enter");
  const font = page.getByRole("textbox", { name: "글꼴 패밀리" });
  const retry = page.getByRole("button", { name: "다시 저장", exact: true });
  const key = "iyagi.terminal-preferences.v1";
  const saved = () => page.evaluate(k => localStorage.getItem(k), key);
  const before = await saved();
  await font.fill("Menlo, monospace");
  await page.evaluate(k => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === k) {
        Storage.prototype.setItem = write;
        throw new DOMException("full", "QuotaExceededError");
      }
      write.call(this, name, value);
    };
  }, key);
  await font.press("Enter");
  await expect(retry).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(font).not.toBeFocused();
  await expect(font).toHaveValue("Menlo, monospace");
  expect(await saved()).toBe(before);
  await retry.press("Enter");
  await expect(retry).toBeHidden();
  expect(JSON.parse((await saved())!).state.fontFamily).toBe("Menlo, monospace");
});
