import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// 600px 이하 창은 휴대폰 화면(자동 입력 없음)이다 — 터치 화면의 가장 작은 창(640px)과, 폼이 가장 좁은
// 두 칸 배치(901px)에서 본다.
test.describe("터치 화면에서 단계 편집", () => {
  test.use({ isMobile: true, hasTouch: true });

  for (const width of [640, 901]) {
    test(`${width}px 창에서 단계 텍스트와 터치 버튼을 가로 스크롤 없이 사용한다`, async ({ page }) => {
      await page.setViewportSize({ width, height: 640 });
      await prepare(page);
      await page.getByRole("button", { name: "자동 입력", exact: true }).tap();
      await page.getByText("차례대로 보내기", { exact: true }).tap();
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
      // 단추는 칸 옆에 선다(폼 안쪽이 460px 이하일 때만 아래로 내려간다) — 칸이 줄의 절반 이상을 쓴다.
      expect(fieldBounds.width).toBeGreaterThanOrEqual((await row.boundingBox())!.width * 0.5);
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
