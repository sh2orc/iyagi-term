import { expect, test } from "@playwright/test";
import { harnessMissions, prepare } from "./helpers";

test("팀이 없는 첫 실행에서 작성 화면의 빠른 설정으로 팀을 만들고 첫 작업을 시작한다", async ({ page }) => {
  await prepare(page);
  await page.getByTestId("new-mission-button").press("Enter");
  const form = page.getByTestId("mission-create");
  const goal = form.getByTestId("create-goal");
  const submit = form.getByTestId("create-submit");
  await goal.fill("첫 작업으로 검색 결과를 정렬해 주세요.");
  await expect(form.getByTestId("create-submit-reason")).toHaveText("먼저 팀을 만드세요.");
  await expect(submit).toBeDisabled();
  const location = form.getByTestId("create-location");
  if (!await location.evaluate(el => (el as HTMLDetailsElement).open)) await location.locator("summary").press("Enter");
  await form.getByTestId("create-repo").fill("/repo");
  await page.keyboard.press("Tab");
  await expect(form.getByTestId("create-repo-status")).toContainText("/repo");

  const quick = form.getByTestId("create-quick-setup");
  const create = quick.locator("[data-runtime=codex]").getByRole("button", { name: "이 모델로 팀 만들기" });
  await expect(create).toBeEnabled();
  await create.press("Enter");
  await expect(quick).toHaveCount(0);
  const team = form.getByTestId("create-team");
  await expect(team.locator("option:checked")).toHaveText("Codex · gpt-5.6-luna");
  await expect(team).toBeFocused({ timeout: 1500 });
  await expect(goal).toHaveValue("첫 작업으로 검색 결과를 정렬해 주세요.");
  await expect(submit).toBeEnabled();
  await submit.press("Enter");
  await expect(page.getByTestId("mission-page")).toBeVisible();
  await expect.poll(async () => (await harnessMissions(page)).map(m => m.state)).toEqual(["running"]);
});
