import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 대상 터미널 선택(새 AI 규칙 폼)의 접근 가능한 이름과 키보드 초점 — 실제 엔진.
 *
 * "모두 해제"와 "선택만 보기"에서 마지막 항목을 끄는 일은 선택을 비운다. 그때 "선택만 보기" 토글과 "모두 해제"
 * 단추는 둘 다 비활성화라 초점을 받지 못한다. 였던 처리기는 초점을 그 토글로 옮겼고, 브라우저는 비활성화된
 * 초점 요소의 초점을 body로 떨어뜨려서(Chromium·WebKit 둘 다) 키보드 사용자는 자리를 잃었다. 이제 초점은
 * 다시 그린 목록의 첫 터미널로, 목록이 비었으면 검색 칸으로 간다.
 */

/** 창 둘을 열고 자동 입력 화면에서 새 AI 규칙 폼을 연다 — 화면을 연 창(두 번째)이 미리 선택돼 있다. */
async function openRuleForm(page: Page): Promise<{ boxes: Locator; first: Locator; second: Locator }> {
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(2);
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  const boxes = page.locator(".automation-picker-item input");
  await expect(boxes).toHaveCount(2);
  await expect(boxes.last()).toBeChecked();
  return { boxes, first: boxes.nth(0), second: boxes.nth(1) };
}

const SEARCH_NAME = "탭, 터미널 이름, AI 또는 경로 검색";
const selectedOnly = (page: Page): Locator => page.getByRole("button", { name: "선택만 보기" });
const clearAll = (page: Page): Locator => page.getByRole("button", { name: "모두 해제", exact: true });

/** 프레임 두 장 — 브라우저가 비활성화된 요소의 초점을 치우는까지를 포함한다. */
const afterFrames = (page: Page): Promise<void> => page.evaluate(() => new Promise<void>((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)));
}));

const focusIsNowhere = (page: Page): Promise<boolean> => page.evaluate(() => document.activeElement === document.body);

test("대상 체크박스·탭 선택·선택 보기 단추는 저마다 이름을 갖고 상태를 알린다", async ({ page }) => {
  const { boxes } = await openRuleForm(page);
  const names = await boxes.evaluateAll((elements) => elements.map((element) => element.getAttribute("aria-label")));
  // 제목이 같은 터미널 둘 — 탭 이름과 차례로 구분한다.
  expect(names).toHaveLength(2);
  expect(new Set(names).size).toBe(2);
  expect(names[0]).toMatch(/ · zsh #1$/);
  expect(names[1]).toMatch(/ · zsh #2$/);
  await expect(page.locator(".automation-picker-head button")).toHaveAccessibleName(/^이 탭 모두 · /);
  await expect(page.getByRole("searchbox", { name: SEARCH_NAME })).toBeVisible();
  await expect(selectedOnly(page)).toHaveAttribute("aria-pressed", "false");
  await selectedOnly(page).click();
  await expect(selectedOnly(page)).toHaveAttribute("aria-pressed", "true");
});

test("대상 검색에서 아래 화살표로 첫 결과에 이동하고 Space로 선택한다", async ({ page }) => {
  const { first, second } = await openRuleForm(page);
  const search = page.getByRole("searchbox", { name: SEARCH_NAME });
  await search.fill("zsh");
  await search.press("ArrowDown");
  await expect(first).toBeFocused();
  await expect(first).not.toBeChecked();
  await expect(second).toBeChecked();
  await page.keyboard.press("Space");
  await expect(first).toBeChecked();
  await expect(second).toBeChecked();
  await expect(search).toHaveValue("zsh");
});

test("모두 해제를 키보드로 누르면 초점은 목록의 첫 터미널로 간다 — body로 떨어지지 않는다", async ({ page }) => {
  const { boxes, first, second } = await openRuleForm(page);
  await first.check();
  await expect(boxes.nth(1)).toBeChecked();
  await clearAll(page).focus();
  await page.keyboard.press("Enter");
  await expect(boxes.nth(0)).not.toBeChecked();
  await expect(boxes.nth(1)).not.toBeChecked();
  await expect(first).toBeFocused();
  await afterFrames(page);
  expect(await focusIsNowhere(page)).toBe(false);
  await expect(first).toBeFocused();
  // 단추 둘은 비활성화 — 초점을 받을 수 없는 자리다.
  await expect(clearAll(page)).toBeDisabled();
  await expect(selectedOnly(page)).toBeDisabled();
  // 이어서 Tab은 옆 터미널로 간다.
  await page.keyboard.press("Tab");
  await expect(second).toBeFocused();
});

test("선택만 보기에서 마지막 선택을 끄면 초점은 목록의 첫 터미널로 간다", async ({ page }) => {
  const { boxes, first } = await openRuleForm(page);
  await selectedOnly(page).click();
  await expect(selectedOnly(page)).toHaveAttribute("aria-pressed", "true");
  // 미리 선택된 창 하나만 보인다.
  await expect(boxes).toHaveCount(1);
  await boxes.first().focus();
  await page.keyboard.press("Space");
  // 전체 목록으로 돌아오고 초점은 그 첫 터미널에 있다.
  await expect(boxes).toHaveCount(2);
  await expect(first).toBeFocused();
  await afterFrames(page);
  expect(await focusIsNowhere(page)).toBe(false);
  await expect(first).toBeFocused();
  await expect(selectedOnly(page)).toHaveAttribute("aria-pressed", "false");
  await expect(selectedOnly(page)).toBeDisabled();
});

test("검색 결과가 비어 있으면 모두 해제 뒤 초점은 검색 칸으로 간다", async ({ page }) => {
  const { boxes } = await openRuleForm(page);
  const search = page.getByRole("searchbox", { name: SEARCH_NAME });
  await search.fill("zzz-no-match");
  await expect(boxes).toHaveCount(0);
  await clearAll(page).focus();
  await page.keyboard.press("Enter");
  await expect(search).toBeFocused();
  await afterFrames(page);
  await expect(search).toBeFocused();
  // 검색어는 그대로다 — 고치면 목록이 돌아온다.
  await expect(search).toHaveValue("zzz-no-match");
});

test("선택만 보기에서 선택이 남아 있으면 초점은 선택만 보기 단추에 머문다", async ({ page }) => {
  const { boxes, first } = await openRuleForm(page);
  await first.check();
  await selectedOnly(page).click();
  await expect(boxes).toHaveCount(2);
  await first.focus();
  await page.keyboard.press("Space");
  // 하나를 끄면 그 줄이 사라지고 하나 남는다 — 단추는 여전히 켜져 있다.
  await expect(boxes).toHaveCount(1);
  await expect(selectedOnly(page)).toBeFocused();
  await expect(selectedOnly(page)).toBeEnabled();
});

test("일반 목록에서 마지막 선택을 꺼도 그 체크박스의 초점은 그대로다", async ({ page }) => {
  const { second } = await openRuleForm(page);
  await second.focus();
  await page.keyboard.press("Space");
  await expect(second).not.toBeChecked();
  await expect(second).toBeFocused();
});

test.describe("모바일 터미널 선택기", () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 844, height: 390 } });

  for (const width of [320, 375]) {
    test(`${width}px에서 검색과 선택 조작이 넘치지 않고 터치 높이를 확보한다`, async ({ page }) => {
      const { boxes, first, second } = await openRuleForm(page);
      await page.setViewportSize({ width, height: 568 });
      const search = page.getByRole("searchbox", { name: SEARCH_NAME });
      await search.tap();
      await search.fill("zsh");
      await expect(boxes).toHaveCount(2);
      const clear = page.getByRole("button", { name: "검색 지우기", exact: true });
      const select = page.locator(".automation-picker-head button");
      const item = page.locator(".automation-picker-item").first();
      for (const control of [search, clear, select, item]) {
        await expect(control).toBeVisible();
        const rect = await control.boundingBox();
        expect.soft(rect!.x).toBeGreaterThanOrEqual(0);
        expect.soft(rect!.x + rect!.width).toBeLessThanOrEqual(width);
        expect.soft(rect!.height, control.toString()).toBeGreaterThanOrEqual(44);
      }
      for (const selector of [".automation-form", ".automation-form .automation-search", ".automation-picker"]) {
        expect.soft(await page.locator(selector).evaluate(el => el.scrollWidth - el.clientWidth), selector).toBeLessThanOrEqual(1);
      }
      await select.tap({ timeout: 3000 });
      await expect(first).toBeChecked();
      await clear.tap({ timeout: 3000 });
      await expect(search).toHaveValue("");
      await item.tap({ timeout: 3000 });
      await expect(first).not.toBeChecked();
      await expect(second).toBeChecked();
    });
  }
});
