import { expect, test, type Page } from "@playwright/test";

async function reportCwd(page: Page, cwd: string) {
  await page.evaluate(async (path) => {
    const load = (module: string) => import(module);
    const { useWorkbenchStore } = await load("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    state.paneCwd(state.focusedLeafId, path);
  }, cwd);
}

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
