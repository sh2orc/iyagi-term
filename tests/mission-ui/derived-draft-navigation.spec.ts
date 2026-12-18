import { expect, test, type Page } from "@playwright/test";
import { prepare } from "./helpers";

const editedGoal = "정렬 개선과 회귀 검사 추가";

async function editGoal(page: Page, source: "sameGoalOf" | "followUpOf") {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  await page.evaluate(async source => {
    const path = "/src/features/missions/entry.ts";
    const { openMissionCreate }: typeof import("../../src/features/missions/entry") = await import(path);
    openMissionCreate("/repo", { goal: "정렬 개선", [source]: "previous" });
  }, source);
  const goal = page.getByTestId("create-goal");
  await expect(goal).toHaveValue("정렬 개선");
  await goal.click();
  await goal.fill(editedGoal);
  await expect(goal).toHaveValue(editedGoal);
  return goal;
}

for (const [source, label] of [["sameGoalOf", "같은 목표"], ["followUpOf", "후속 작업"]] as const) {
  test(`${label}에서 수정한 목표는 설정으로 이동한 뒤 돌아와도 유지된다`, async ({ page }) => {
    const goal = await editGoal(page, source);
    await page.getByRole("button", { name: "설정", exact: true }).click();
    await expect(page.locator(".settings-nav")).toBeVisible();
    await page.goBack();
    await expect(goal).toHaveValue(editedGoal);
  });

  test(`${label}에서 수정한 목표를 새로고침 전에 경고하고 취소하면 유지한다`, async ({ page }) => {
    const goal = await editGoal(page, source);
    const warning = page.waitForEvent("dialog", { timeout: 3000 });
    const reload = page.evaluate(() => location.reload());
    const dialog = await warning;
    await dialog.dismiss();
    await reload;
    expect(dialog.type()).toBe("beforeunload");
    await expect(goal).toHaveValue(editedGoal);
  });
}
