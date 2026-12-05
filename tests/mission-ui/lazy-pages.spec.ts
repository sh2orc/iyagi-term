import { expect, test } from "@playwright/test";
import { prepare, seedAndOpen } from "./helpers";

test("on-demand screens open and return to the workbench", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));
  await prepare(page);
  expect(requests).not.toContain("/src/app/SettingsPage.tsx");
  expect(requests).not.toContain("/src/features/missions/MissionCreateSidebar.tsx");

  await page.getByRole("button", { name: "설정", exact: true }).click();
  await expect(page.locator(".settings-page")).toBeVisible();
  expect(requests).toContain("/src/app/SettingsPage.tsx");
  await page.getByRole("button", { name: "터미널로 이동", exact: true }).click();
  await expect(page.getByTestId("new-tab-button")).toBeVisible();

  await page.getByRole("button", { name: "배치 편집", exact: true }).click();
  await expect(page.locator(".layout-editor-page")).toBeVisible();
  await page.locator(".layout-editor-return").click();
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  await expect(page.locator(".automation-page")).toBeVisible();
  await page.locator(".automation-return").click();

  await page.getByTestId("new-mission-button").click();
  await expect(page.getByTestId("mission-create-sidebar")).toBeVisible();
  expect(requests).toContain("/src/features/missions/MissionCreateSidebar.tsx");
  await expect(page.getByTestId("new-tab-button")).toBeVisible();
  await seedAndOpen(page);
  await expect(page.getByTestId("mission-page")).toBeVisible();
});
