import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const key of ["Enter", "Space"]) {
  test(`관제에서 320px로 좁아지는 순간 ${key}로 연 터미널에 초점이 남는다`, async ({ page }) => {
    await prepare(page);
    const pane = page.locator('.terminal-pane:has(.pane-body[data-phase="live"])');
    await expect(pane).toBeVisible();
    await page.getByRole("button", { name: "터미널 관제", exact: true }).press("Enter");
    const overview = page.locator(".terminal-overview");
    await expect(overview.getByRole("searchbox")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(overview.getByRole("combobox")).toBeFocused();
    await page.keyboard.press("Tab");
    const action = overview.getByRole("article").getByRole("button");
    await expect(action).toHaveAccessibleName(/^터미널로 이동 · .+/);
    await expect(action).toBeFocused();

    // 뷰포트 폭이 먼저 바뀌고 resize가 키 입력 뒤에 전달되는 순서를 재현한다.
    const release = await page.evaluateHandle(() => {
      const pause = (event: Event) => event.stopImmediatePropagation();
      window.addEventListener("resize", pause, true);
      return () => {
        window.removeEventListener("resize", pause, true);
        window.dispatchEvent(new Event("resize"));
      };
    });
    await page.setViewportSize({ width: 320, height: 568 });
    await page.keyboard.press(key);
    await expect(overview).toBeHidden();
    await release.evaluate(resume => resume());
    await expect(pane.getByRole("textbox", { name: "터미널 입력" })).toBeFocused();
  });
}
