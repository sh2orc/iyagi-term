import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("설정에서 선택한 라이트 테마가 새 창의 글꼴 로딩 화면부터 적용된다", async ({ page, context }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("combobox", { name: "테마", exact: true }).selectOption("light");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
  const url = page.url();
  await page.close();

  const reopened = await context.newPage();
  await reopened.emulateMedia({ colorScheme: "dark" });
  let release!: () => void;
  const fonts = new Promise<void>(resolve => { release = resolve; });
  await reopened.route("**/fonts/NanumGothicCoding-*.woff", async route => {
    await fonts;
    await route.continue();
  });
  try {
    await reopened.goto(url, { waitUntil: "domcontentloaded" });
    const startup = reopened.locator(".app-startup");
    await expect(startup).toBeVisible();
    expect.soft(await startup.evaluate(el => getComputedStyle(el).colorScheme)).toBe("light");
  } finally {
    release();
  }
  await expect(reopened.getByRole("combobox", { name: "테마", exact: true })).toHaveValue("light");
  await expect(reopened.locator("html")).toHaveCSS("color-scheme", "light");
});

for (const choice of ["light", "dark", "system"] as const) {
  test(`테마 ${choice} 선택 후 기본 화면과 좁은 화면을 새로고침해도 선택이 유지된다`, async ({ page }) => {
    const system = choice === "light" ? "dark" : "light";
    const resolved = choice === "system" ? system : choice;
    await page.emulateMedia({ colorScheme: system });
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.getByRole("button", { name: "설정", exact: true }).click();
    const theme = page.getByRole("combobox", { name: "테마", exact: true });
    if (choice === "system") await theme.selectOption("dark");
    await theme.selectOption(choice);
    const html = page.locator("html");
    await expect(html).toHaveAttribute("data-theme", resolved);
    await page.reload();
    await expect(theme).toHaveValue(choice);
    await expect(html).toHaveAttribute("data-theme", resolved);

    await page.getByRole("button", { name: "터미널로 이동", exact: true }).click();
    await expect(page.getByTestId("new-tab-button")).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    const home = page.locator(".mobile-app");
    await expect(home).toBeVisible();
    await expect(html).toHaveAttribute("data-theme", resolved);
    await page.reload();
    await expect(home).toBeVisible();
    await expect(html).toHaveAttribute("data-theme", resolved);
    await page.emulateMedia({ colorScheme: system === "light" ? "dark" : "light" });
    await expect(html).toHaveAttribute("data-theme", choice === "system" ? "dark" : choice);
  });
}
