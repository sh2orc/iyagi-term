import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// 종료 확인은 "취소"(autoFocus)에 초점을 두고 열린다. 기본 모양은 한국어 449px·영어 509px 높이라
// 낮은 창에서 넘치면 맨 아래 "취소"로 스크롤돼 실행 개수·제목이 잘리고, WebKit은 때로 스크롤하지
// 않아 초점 간 "취소"가 잘렸다. 낮은 창에서는 스크롤 없이 모두 들어가야 한다.

async function openQuit(page: Page, language: "ko" | "en"): Promise<Locator> {
  await prepare(page);
  if (language === "en") await page.evaluate(`import("/src/i18n/index.ts").then((m) => m.useI18nStore.setState({ language: "en" }))`);
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 3 }))`);
  const modal = page.locator(".modal.quit-modal");
  await expect(modal).toBeVisible();
  return modal;
}

/** 대화상자 테두리 안에 잘리지 않고 다 보이는지(현재 스크롤 위치 기준). */
async function insideModal(modal: Locator, part: Locator): Promise<boolean> {
  const [outer, inner] = await Promise.all([modal.boundingBox(), part.boundingBox()]);
  if (!outer || !inner) return false;
  return inner.y >= outer.y - 0.5 && inner.y + inner.height <= outer.y + outer.height + 0.5;
}

for (const language of ["ko", "en"] as const) {
  test(`종료 확인 중 창을 640×260으로 줄여도 취소와 두 선택지가 보인다 (${language})`, async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 400 });
    const modal = await openQuit(page, language);
    const cancel = modal.locator(".quit-cancel");
    await expect(cancel).toBeFocused();
    await page.setViewportSize({ width: 640, height: 260 });
    expect(await insideModal(modal, cancel)).toBe(true);
    for (const part of await modal.locator(".quit-count, #quit-title, .quit-choice, .quit-remember").all()) {
      await expect(part).toBeInViewport({ ratio: 1 });
    }
    expect(await modal.evaluate(m => m.scrollWidth - m.clientWidth)).toBe(0);
    expect(await modal.evaluate(m => m.scrollHeight - m.clientHeight)).toBe(0);
    await expect(cancel).toBeFocused();
  });

  for (const height of [320, 400, 480]) {
    test(`낮은 창(640×${height}, ${language}): 종료 확인이 스크롤 없이 실행 개수·제목·두 선택지·취소를 함께 보인다`, async ({ page }) => {
      await page.setViewportSize({ width: 640, height });
      const modal = await openQuit(page, language);
      const cancel = modal.locator(".quit-cancel");
      await expect(cancel).toBeFocused();
      expect(await modal.evaluate((m) => ({ overflow: m.scrollHeight - m.clientHeight, scrollTop: m.scrollTop }))).toEqual({ overflow: 0, scrollTop: 0 });
      const parts = [
        modal.locator(".quit-count"),
        modal.locator("#quit-title"),
        modal.locator(".quit-choice").first(),
        modal.locator(".quit-choice").last(),
        modal.locator(".quit-remember"),
        cancel,
      ];
      for (const part of parts) expect(await insideModal(modal, part)).toBe(true);
    });
  }
}

test("넉넉한 창(1280×800): 종료 확인의 기본 모양(아이콘·여백)은 그대로다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const modal = await openQuit(page, "ko");
  await expect(modal.locator(".quit-cancel")).toBeFocused();
  await expect(modal.locator(".quit-icon")).toBeVisible();
  expect(await modal.locator(".quit-dialog").evaluate((d) => getComputedStyle(d).paddingTop)).toBe("28px");
  expect(await modal.evaluate((m) => m.scrollHeight - m.clientHeight)).toBe(0);
});
