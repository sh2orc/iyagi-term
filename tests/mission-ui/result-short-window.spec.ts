import { expect, test } from "@playwright/test";
import { harnessStageForAcceptance, prepare, seedAndOpen } from "./helpers";

test("낮은 창에서도 결과 요약의 수정 요청 버튼과 상세 영역이 잘리지 않는다", async ({ page }) => {
  await prepare(page);
  const missionId = await seedAndOpen(page, { agents: 1 });
  await harnessStageForAcceptance(page, missionId);
  const request = page.getByTestId("result-summary").getByTestId("request-changes");
  await expect(request).toBeVisible();
  await page.setViewportSize({ width: 768, height: 260 });
  await request.focus();
  await expect(request).toBeInViewport({ ratio: 0.99, timeout: 3000 });
  await expect(page.getByTestId("result-details")).toBeInViewport({ ratio: 0.99 });
});
