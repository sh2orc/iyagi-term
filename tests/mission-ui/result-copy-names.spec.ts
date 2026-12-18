import { expect, test } from "@playwright/test";
import { harnessStageForAcceptance, prepare, seedAndOpen } from "./helpers";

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
