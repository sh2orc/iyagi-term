import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const key of ["Enter", "Space"]) {
  test(`보관 토스트에서 Tab으로 닫기로 이동해 ${key}로 닫으면 진입 전 초점이 복원된다`, async ({ page, browserName }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const origin = page.getByTestId("new-tab-button");
    await origin.focus();
    await page.evaluate(async () => {
      const path = "/src/features/missions/ArchiveUndoToast.tsx";
      (await import(path)).showArchiveUndoToast({ missionId: "archived", title: "보관한 작업" });
    });
    const toast = page.getByTestId("archive-undo-toast");
    await expect(toast).toBeVisible();
    await expect(origin).toBeFocused();
    await page.getByTestId("archive-undo").focus();
    await page.keyboard.press(browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab");
    await expect(toast.getByRole("button", { name: "닫기" })).toBeFocused({ timeout: 1500 });
    await page.keyboard.press(key);
    await expect(toast).toHaveCount(0);
    await expect(origin).toBeFocused({ timeout: 1500 });
  });
}
