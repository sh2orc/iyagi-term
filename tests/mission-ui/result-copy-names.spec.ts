import { expect, test } from "@playwright/test";
import { harnessStageForAcceptance, prepare, seedAndOpen } from "./helpers";

test("완료된 미션에서 가져오기 상세로 이동하면 제목부터 커밋 복사까지 키보드로 이어진다", async ({ page }) => {
  await prepare(page);
  const missionId = await seedAndOpen(page, { agents: 1 });
  await page.evaluate(id => window.__mockDaemon!.stageForAcceptance(id, { allPassed: true }), missionId);
  const review = page.getByTestId("result-review");
  const checks = review.getByTestId("human-confirmations").getByRole("checkbox");
  await expect(checks.first()).toBeVisible();
  for (const box of await checks.all()) await box.check();
  await review.getByTestId("accept-button").click();
  await review.getByTestId("accept-confirm-ok").click();
  await expect(review.getByTestId("accepted-notice")).toBeVisible();
  await review.getByTestId("import-show-details").press("Enter");
  const title = review.getByTestId("result-details").getByRole("heading", { name: "결과 가져오기" });
  await expect(title).toBeFocused({ timeout: 2000 });
  await expect(title).toBeInViewport();
  await page.keyboard.press("Tab");
  await expect(review.getByTestId("copy-commit")).toBeFocused();
});

test("결과 가져오기에서 복사 버튼의 접근 가능한 이름으로 대상을 구분한다", async ({ page }) => {
  await prepare(page);
  const missionId = await seedAndOpen(page, { agents: 1 });
  await harnessStageForAcceptance(page, missionId);
  const review = page.getByTestId("result-review");
  await expect(review.getByTestId("import-summary").getByRole("button", { name: /복사/ }))
    .toHaveAccessibleName(/복사.*결과 가져오기.*(현재 브랜치에 병합|새 브랜치로 가져오기)/);
  for (const [key, target] of Object.entries({
    commit: "커밋",
    base: "시작 커밋(base)",
    ref: "참조",
    merge: "현재 브랜치에 병합(ff-only)",
    branch: "새 브랜치로 가져오기",
    diff: "변경 보기",
  })) {
    await expect(review.getByTestId(`copy-${key}`)).toHaveAccessibleName(`복사 · ${target}`);
  }
});
