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
  await expect(change).toHaveAccessibleDescription(/기본.*(Cmd\+D|Ctrl\+Shift\+D)/);

  await change.press("Enter");
  await expect(page.getByRole("button", { name: /새 조합을 누르세요.*좌우 분할/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(change).toBeFocused();
  await expect(reset).toBeDisabled();
  await change.press("Enter");
  await page.keyboard.press("Control+Shift+Y");
  await expect(change).toHaveAccessibleDescription(/Ctrl\+Shift\+Y/);
  await pass.press("Enter");
  await expect(change).toHaveAccessibleDescription(/터미널/);
  await expect(reset).toBeEnabled();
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
  await expect(change).toHaveAccessibleDescription(/기본.*(Cmd\+D|Ctrl\+Shift\+D)/);
  await page.keyboard.press("Enter");
  await expect(row.getByRole("button", { name: /새 조합을 누르세요.*좌우 분할/ })).toBeFocused();
});
