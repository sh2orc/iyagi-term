import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

async function openEditor(page: Page): Promise<void> {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  await page.getByRole("navigation", { name: "설정 그룹" }).getByRole("button", { name: /^단축키/ }).press("Enter");
  await page.getByText("고급 — 조합 재정의", { exact: true }).press("Enter");
}

test("단축키 편집 버튼의 접근성 이름으로 대상을 구분하고 현재 조합을 확인한다", async ({ page }) => {
  await openEditor(page);
  const change = page.getByRole("button", { name: /변경.*좌우 분할/ });
  const pass = page.getByRole("button", { name: /통과.*좌우 분할/ });
  const reset = page.getByRole("button", { name: /기본값으로.*좌우 분할/ });
  await expect(change).toHaveCount(1);
  await expect(page.getByRole("button", { name: /변경.*상하 분할/ })).toHaveCount(1);
  await expect(pass).toBeEnabled();
  await expect(reset).toBeDisabled();
  await expect(change).toHaveAccessibleDescription(/기본.*(⌘D|Ctrl\+Shift\+D)/);

  await change.press("Enter");
  await expect(page.getByRole("button", { name: /새 조합을 누르세요.*좌우 분할/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(change).toBeFocused();
  await expect(reset).toBeDisabled();
  await change.press("Enter");
  await page.keyboard.press("Control+Shift+Y");
  await expect(change).toHaveAccessibleDescription(/⌃⇧Y|Ctrl\+Shift\+Y/);
  await pass.press("Enter");
  await expect(change).toHaveAccessibleDescription(/터미널/);
  await expect(reset).toBeEnabled();
});

test("단축키 기록 중 거절 사유를 현재 조합과 함께 읽고 취소하거나 저장하면 오류 설명을 지운다", async ({ page }) => {
  await openEditor(page);
  const change = page.getByRole("button", { name: /변경.*좌우 분할/ });
  const recording = page.getByRole("button", { name: /새 조합을 누르세요.*좌우 분할/ });
  const error = page.getByRole("alert").filter({ hasText: "이 조합은 쓸 수 없습니다" });
  for (const key of ["Escape", "Control+Shift+Y"]) {
    await change.press("Enter");
    await page.keyboard.press("a");
    await expect(error).toBeVisible();
    await expect(recording).toBeFocused();
    await expect(recording).toHaveAccessibleDescription(/기본.*(⌘D|Ctrl\+Shift\+D).*이 조합은 쓸 수 없습니다/);
    await page.keyboard.press(key);
    await expect(error).toHaveCount(0);
    await expect(change).toBeFocused();
    await expect(change).not.toHaveAccessibleDescription(/이 조합은 쓸 수 없습니다/);
    await expect(change).toHaveAccessibleDescription(key === "Escape" ? /기본.*(⌘D|Ctrl\+Shift\+D)/ : /⌃⇧Y|Ctrl\+Shift\+Y/);
  }
});

test("단축키를 기본값으로 복원하면 같은 동작을 키보드로 계속 편집할 수 있다", async ({ page }) => {
  await openEditor(page);
  const row = page.getByRole("listitem").filter({ hasText: "좌우 분할" });
  const change = row.getByRole("button", { name: /변경/ });
  await row.getByRole("button", { name: /통과/ }).press("Enter");
  const reset = row.getByRole("button", { name: /기본값으로/ });
  await reset.press("Enter");
  await expect(reset).toBeDisabled();
  await expect(change).toBeFocused();
  await expect(change).toHaveAccessibleDescription(/기본.*(⌘D|Ctrl\+Shift\+D)/);
  await page.keyboard.press("Enter");
  await expect(row.getByRole("button", { name: /새 조합을 누르세요.*좌우 분할/ })).toBeFocused();
});
