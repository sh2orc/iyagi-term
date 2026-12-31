import { expect, test } from "@playwright/test";
import { prepare } from "./helpers";

test("통합 관제에서 키보드로 팀 작업을 열면 그 작업의 탭에서 탐색을 이어간다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    window.__mockDaemon!.reset();
    await window.__mockDaemon!.seedMission({ title: "검색 개선", agents: 2 });
  });
  const tab = page.getByRole("tab", { name: "검색 개선" });
  const board = page.locator(".fleet-inspector").getByRole("button", { name: "팀 관제" });
  await page.getByTestId("mission-fleet-button").press("Enter");
  await page.locator("[data-space-id]").press("Enter");
  // 처음에는 작업 화면을 불러오는 동안 관제가 숨은 채 남고, 다시 열 때는 바로 바뀐다.
  for (const visit of ["처음", "다시"]) {
    await board.press("Enter");
    await expect(page.getByTestId("mission-page")).toBeVisible();
    await expect(tab, visit).toBeFocused();
    await expect(tab, visit).toHaveAttribute("aria-selected", "true");
    if (visit === "처음") await page.getByTestId("mission-fleet-button").press("Enter");
  }
});
