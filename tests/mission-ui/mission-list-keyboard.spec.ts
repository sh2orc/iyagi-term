import { expect, test } from "@playwright/test";
import { prepare } from "./helpers";

test("긴 목록 검색에서 숨긴 작업을 건너뛰고 초기화할 때 기존 행과 순서를 복원한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    for (let i = 0; i < 240; i++) await daemon.seedMission({ title: "검색 작업 " + String(i).padStart(3, "0") });
  });
  await page.getByTestId("mission-list-button").click();
  const dialog = page.getByTestId("mission-list");
  const search = dialog.getByRole("searchbox");
  const buttons = dialog.locator(".mission-list-open");
  await expect(buttons).toHaveCount(240);
  const titles = dialog.locator(".mission-list-title");
  const original = await titles.allTextContents();
  const first = await buttons.first().elementHandle();
  const lastTitle = original[original.length - 1];
  await search.fill("일치하지 않는 검색어");
  await expect(dialog.getByRole("status")).toBeVisible();
  await search.press("ArrowDown");
  await expect(search).toBeFocused();
  await search.fill(lastTitle);
  await search.press("ArrowDown");
  await expect(dialog.locator(".mission-list-open:focus .mission-list-title")).toHaveText(lastTitle);
  await page.keyboard.press("ArrowUp");
  await expect(search).toBeFocused();
  await search.fill("");
  await expect(buttons).toHaveCount(240);
  expect(await titles.allTextContents()).toEqual(original);
  expect(await first.evaluate(node => node.isConnected)).toBe(true);
});

test("긴 목록은 화면 밖 행의 렌더링을 미루고 키보드로 마지막 작업까지 연다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    for (let i = 0; i < 240; i++) {
      await daemon.seedMission({ title: "검토 작업 " + String(i).padStart(3, "0") });
    }
  });
  await page.getByTestId("mission-list-button").click();
  const dialog = page.getByTestId("mission-list");
  const buttons = dialog.locator(".mission-list-open");
  await expect(buttons).toHaveCount(240);
  await expect(buttons.first()).toBeInViewport();
  const last = buttons.last();
  await expect.poll(() => last.evaluate(el => el.checkVisibility({ contentVisibilityAuto: true }))).toBe(false);
  // 화면 밖의 완전한 25행 묶음은 행 자체의 레이아웃도 미룬다.
  const distantRow = dialog.locator(".mission-list-row").nth(200);
  await expect.poll(() => distantRow.evaluate(el => el.checkVisibility({ contentVisibilityAuto: true }))).toBe(false);
  await buttons.nth(199).focus();
  await page.keyboard.press("ArrowDown");
  await expect(buttons.nth(200)).toBeFocused();
  await expect(buttons.nth(200)).toBeInViewport();
  await buttons.nth(238).focus();
  await page.keyboard.press("ArrowDown");
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport();
  const title = await last.locator(".mission-list-title").innerText();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("mission-page").getByRole("heading", { name: title })).toBeVisible();
});

test("AI 작업 목록에서 검색한 작업을 키보드로 찾아 연다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    await daemon.seedMission({ title: "인증 정책" });
    await daemon.seedMission({ title: "배포 준비" });
  });
  await page.getByTestId("mission-list-button").click();
  const dialog = page.getByRole("dialog", { name: "AI 작업 목록" });
  const search = dialog.getByRole("searchbox");
  await expect(search).toBeFocused();
  await search.fill("인증");
  await search.press("ArrowDown");
  const result = dialog.getByRole("button", { name: /인증 정책/ });
  await expect(result).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("mission-page").getByRole("heading", { name: "인증 정책" })).toBeVisible();
});

test("빈 검색 결과에서도 Tab으로 필터를 오가고 검색 초기화 뒤 작업을 연다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    await daemon.seedMission({ title: "검토 대상" });
  });
  await page.getByTestId("mission-list-button").click();
  const dialog = page.getByTestId("mission-list");
  const search = dialog.getByRole("searchbox");
  const result = dialog.locator(".mission-list-open");
  await expect(result).toHaveCount(1);
  await search.fill("없는 작업");
  await expect(dialog.getByRole("status")).toBeVisible();
  await search.press("ArrowDown");
  await expect(search).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByTestId("mission-list-filter-all")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  for (const id of ["all", "decision", "acceptance", "active", "finished", "archived"]) {
    await page.keyboard.press("Tab");
    await expect(dialog.getByTestId("mission-list-filter-" + id)).toBeFocused();
  }
  await page.keyboard.press("Tab");
  await expect(result).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("mission-page").getByRole("heading", { name: "검토 대상" })).toBeVisible();
});

test.describe("좁은 화면의 미션 목록", () => {
  test.use({ hasTouch: true });
  for (const width of [320, 375]) {
    test(`${width}px로 줄여도 검색을 유지하고 터치와 키보드로 작업을 연다`, async ({ page }) => {
      await prepare(page);
      await page.evaluate(async () => {
        const daemon = window.__mockDaemon!;
        daemon.reset();
        for (let i = 0; i < 8; i++) await daemon.seedMission({ title: "검토 " + i + " 긴 제목".repeat(12) });
      });
      await page.getByTestId("mission-list-button").tap();
      const list = page.getByTestId("mission-list");
      const search = list.getByRole("searchbox");
      await search.fill("검토");
      await page.setViewportSize({ width, height: width === 320 ? 568 : 667 });
      await expect(search).toHaveValue("검토");
      const dialog = page.getByRole("dialog", { name: "AI 작업 목록" });
      await expect(list.locator(".mission-list-open")).toHaveCount(8);
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      for (const control of await list.locator("button:enabled, input").all()) {
        await control.scrollIntoViewIfNeeded();
        expect(await control.evaluate(el => {
          const rect = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
        })).toBe(true);
      }
      await list.getByTestId("mission-list-filter-active").tap();
      await list.locator(".mission-list-open").first().tap();
      await expect(page.getByTestId("mission-page")).toBeVisible();
      await page.getByTestId("mission-list-button").tap();
      await search.fill("검토 3");
      await search.press("ArrowDown");
      await expect(list.locator(".mission-list-open")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("mission-page").getByRole("heading", { name: /^검토 3/ })).toBeVisible();
    });
  }

  test("목록을 연 뒤 폭을 320px로 줄여도 새 작업 작성으로 이동한다", async ({ page }) => {
    await prepare(page);
    await page.getByTestId("mission-list-button").tap();
    await page.setViewportSize({ width: 320, height: 568 });
    await page.getByTestId("mission-list-new").tap();
    await expect(page.getByTestId("create-goal")).toBeVisible();
  });
});
