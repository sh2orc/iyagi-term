import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

async function reportCwd(page: Page, cwd: string) {
  await page.evaluate(async (path) => {
    const load = (module: string) => import(module);
    const { useWorkbenchStore } = await load("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    state.paneCwd(state.focusedLeafId, path);
  }, cwd);
}

test("키보드로 연 다시 묶기 미리보기를 취소하면 원래 탭으로 초점이 돌아온다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  await reportCwd(page, "/projects/api");
  await page.getByTestId("new-tab-button").click();
  await page.locator(".empty-actions .primary").click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await reportCwd(page, "/projects/api");
  const source = page.getByRole("tab").nth(1);
  const dialog = page.locator('[role="dialog"][data-kind="regroup"]');
  await source.focus();
  for (const method of ["Escape", "button"]) {
    await page.keyboard.press("Shift+F10");
    await expect(page.getByRole("menuitem", { name: "이름 바꾸기" })).toBeFocused();
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name: /프로젝트별로 다시 묶기/ })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("button", { name: "다시 묶기" })).toBeFocused();
    if (method === "button") {
      await page.keyboard.press("Tab");
      await expect(dialog.getByRole("button", { name: "취소" })).toBeFocused();
      await page.keyboard.press("Enter");
    } else {
      await page.keyboard.press("Escape");
    }
    await expect(dialog).toHaveCount(0);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(source).toBeFocused({ timeout: 1500 });
  }
});

test("a project change during regroup requires a fresh preview before applying", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("dialog").getByRole("button", { name: /^zsh/ }).click();
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await reportCwd(page, "/projects/api");
  await page.getByRole("button", { name: /^(Layout|배치 편집)$/ }).click();
  const preview = page.getByRole("button", { name: /^(Group by project|프로젝트별로 정리)/ });
  const dialog = page.getByRole("dialog");
  const apply = dialog.getByRole("button", { name: /^(Regroup|다시 묶기)$/ });
  await preview.click();
  await expect(dialog).toHaveAccessibleName(/^(Regroup tabs by project|프로젝트별로 탭 다시 묶기)$/);
  await expect(dialog).toHaveAccessibleDescription(/^(Gathers terminal panes|터미널 창을 현재 작업 폴더)/);
  await expect(dialog.getByText("api", { exact: true })).toBeVisible();

  await reportCwd(page, "/projects/docs");
  await apply.click();
  await expect(page.getByRole("status").filter({ hasText: /layout changed|배치가 바뀌어/ })).toBeVisible();
  await preview.click();
  await expect(dialog.getByText("docs", { exact: true })).toBeVisible();
  await apply.click();
  await expect(page.locator(".layout-group-title")).toHaveText("docs");
});

test("미리보기를 연 Enter를 누른 채로 두어도 다시 묶지 않고, 새로 누른 Enter가 다시 묶는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  await reportCwd(page, "/projects/api");
  await page.getByTestId("new-tab-button").click();
  await page.locator(".empty-actions .primary").click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await reportCwd(page, "/projects/api");
  const dialog = page.locator('[role="dialog"][data-kind="regroup"]');
  const apply = dialog.getByRole("button", { name: "다시 묶기" });
  await page.getByRole("tab").nth(1).focus();
  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: "이름 바꾸기" })).toBeFocused();
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: /프로젝트별로 다시 묶기/ })).toBeFocused();

  // 누른 채로 두면 자판이 같은 키를 되풀이해 보낸다 — 떼지 않고 다시 내리는 down이 그 반복이다.
  await page.keyboard.down("Enter");
  await expect(apply).toBeFocused();
  for (let i = 0; i < 3; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(apply).toBeFocused();
  await expect(page.getByRole("tab")).toHaveCount(2);

  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(1);
});
