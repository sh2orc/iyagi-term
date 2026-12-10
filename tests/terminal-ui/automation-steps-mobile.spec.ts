import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.describe("휴대폰에서 단계 편집", () => {
  test.use({ isMobile: true, hasTouch: true });

  for (const width of [320, 390]) {
    test(`${width}px에서 단계 텍스트와 터치 버튼을 가로 스크롤 없이 사용한다`, async ({ page }) => {
      await page.setViewportSize({ width, height: 640 });
      await prepare(page);
      await page.getByRole("button", { name: "자동 입력", exact: true }).tap();
      await page.getByText("차례대로 알리기", { exact: true }).tap();
      const editor = page.locator(".automation-steps");
      const first = editor.getByRole("textbox", { name: "1단계", exact: true });
      await first.fill("첫 지시를 검토하고 다음에 수행할 작업을 정리해 주세요.");
      const buttons = editor.getByRole("button");
      for (const button of await buttons.all()) {
        const bounds = await button.boundingBox();
        expect(bounds?.width).toBeGreaterThanOrEqual(44);
        expect(bounds?.height).toBeGreaterThanOrEqual(44);
      }
      const row = editor.locator(".automation-step").first();
      const fieldBounds = (await first.boundingBox())!;
      expect(fieldBounds.width).toBeGreaterThanOrEqual((await row.boundingBox())!.width * 0.8);
      expect(await page.locator(".automation-body").evaluate(body => body.scrollWidth <= body.clientWidth)).toBe(true);
      await editor.getByRole("button", { name: "+ 단계 더하기", exact: true }).tap();
      await expect(editor.getByRole("textbox", { name: "3단계", exact: true })).toBeFocused();
      await editor.getByRole("button", { name: "1단계를 아래로", exact: true }).tap();
      await expect(editor.getByRole("textbox", { name: "2단계", exact: true })).toHaveValue(/첫 지시/);
      await editor.getByRole("button", { name: "3단계 빼기", exact: true }).tap();
      await expect(editor.getByRole("textbox")).toHaveCount(2);
    });
  }
});
