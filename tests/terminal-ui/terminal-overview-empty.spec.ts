import { expect, test } from "@playwright/test";

test.use({ locale: "ko-KR" });

test("빈 관제에서 첫 터미널을 열고 검색 결과가 없을 때는 필터를 초기화한다", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("dialog", { name: "시작 터미널 선택" }).getByRole("button", { name: "취소" }).click();
  const open = page.getByRole("button", { name: "터미널 관제", exact: true });
  await open.press("Enter");
  const overview = page.locator(".terminal-overview");
  const empty = "열려 있거나 다시 연결할 터미널이 없습니다.";
  const start = overview.getByRole("button", { name: "새 터미널", exact: true });
  await expect(overview.getByText(empty, { exact: true })).toBeVisible();
  await expect(start).toBeVisible();
  await expect(start).toHaveAccessibleDescription(empty);
  await start.press("Enter");
  await expect(overview).toBeHidden();
  await expect(page.locator('.pane-body[data-phase="live"]').getByRole("textbox")).toBeFocused();

  await open.press("Enter");
  await overview.getByRole("searchbox").fill("no-match");
  await expect(overview.getByText("조건에 맞는 터미널이 없습니다.")).toBeVisible();
  await expect(start).toHaveCount(0);
  await overview.getByRole("button", { name: "검색·필터 초기화" }).press("Enter");
  await expect(overview.getByRole("article")).toHaveCount(1);
  await expect(overview.getByRole("searchbox")).toBeFocused();
});
