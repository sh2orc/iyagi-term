import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/** 설정의 사용자 셸 목록에 'Dev'를 하나 만든다. */
async function customShell(page: Page) {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const search = page.locator(".settings-search");
  await search.fill("customShell");
  await search.press("Enter");
  const form = page.locator(".custom-shell-form");
  await form.locator("input").first().fill("Dev");
  await form.locator("input").nth(1).fill("/bin/sh");
  await form.locator("button").click();
  const row = page.locator(".custom-shell-list li", { hasText: "Dev" });
  return {
    settings: page.locator(".settings-page"), form, row,
    remove: row.getByRole("button", { name: "Dev 삭제", exact: true }),
    confirm: row.getByRole("button", { name: "셸 삭제 확인 · Dev" }),
  };
}

test("사용자 셸 삭제 확인 중 Esc는 설정을 닫지 않고 삭제만 취소한다 — 확인이 없으면 Esc는 평소대로 동작한다", async ({ page }) => {
  const { settings, form, row, remove, confirm } = await customShell(page);
  for (const action of ["mouse", "mouse without focus", "keyboard", "from the confirm button"]) {
    if (action === "mouse without focus") {
      // macOS의 WebKit 앱은 클릭한 단추에 초점을 주지 않는다 — mousedown을 막아 초점이 제목에 남게 한다.
      await page.locator("#settings-title").focus();
      await page.evaluate(() => document.addEventListener("mousedown", event => event.preventDefault(), { capture: true, once: true }));
    }
    if (action.startsWith("mouse")) await remove.click();
    else await remove.press("Enter");
    await expect(confirm).toBeVisible();
    if (action === "from the confirm button") await confirm.focus();
    await page.keyboard.press("Escape");
    await expect(settings, action).toBeVisible();
    await expect(confirm, action).toHaveCount(0);
    await expect(remove, action).toBeFocused();
  }
  // 입력란의 Esc는 칸에서 빠져나와 제목으로 가고, 확인이 없을 때의 Esc는 터미널로 돌아간다.
  await form.locator("input").first().focus();
  await page.keyboard.press("Escape");
  await expect(page.locator("#settings-title")).toBeFocused();
  await expect(row).toBeVisible();
  await remove.focus();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
});

test("사용자 셸 삭제 확인이 열려 있으면 목록 밖에서 누른 Esc도 확인만 취소한다 — 초점과 쓰던 글자는 그대로 둔다", async ({ page }) => {
  const { settings, form, row, remove, confirm } = await customShell(page);
  const name = form.locator("input").first();
  const title = page.locator("#settings-title");
  await remove.click();
  await name.fill("Next");
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(settings).toBeVisible();
  await expect(name).toBeFocused();
  await expect(name).toHaveValue("Next");
  // 확인이 닫힌 뒤의 Esc는 평소대로 칸에서 빠져나와 제목으로 간다.
  await page.keyboard.press("Escape");
  await expect(title).toBeFocused();
  await expect(name).toHaveValue("Next");
  // 입력란이 아닌 곳에서도 확인이 열려 있으면 터미널로 돌아가지 않는다.
  for (const target of [title, page.locator(".settings-nav > button").first(), page.locator(".settings-search")]) {
    await remove.click();
    await expect(confirm).toBeVisible();
    await target.focus();
    await page.keyboard.press("Escape");
    await expect(settings).toBeVisible();
    await expect(confirm).toHaveCount(0);
    await expect(target).toBeFocused();
  }
  await expect(row).toBeVisible();
  await title.focus();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
});
