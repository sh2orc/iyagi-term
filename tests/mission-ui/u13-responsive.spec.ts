/**
 * U13 — 반응형: 1440/1024/700px + 200% zoom에서 요소가 겹치지 않는다
 * (가로 넘침 없음 + 스크린샷 아티팩트).
 */

import { expect, test } from "@playwright/test";
import { prepare, seedAndOpen } from "./helpers";

async function assertNoHorizontalOverflow(page: import("@playwright/test").Page): Promise<void> {
  const overflow = await page.evaluate(() => {
    const doc = document.scrollingElement ?? document.documentElement;
    return { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth };
  });
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
}

test.beforeEach(async ({ page }) => {
  await prepare(page);
});

test("U13: 1440px wide 레이아웃 — 실행 본문과 팀이 나란히 있다", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await seedAndOpen(page, { agents: 3 });
  await expect(page.getByTestId("mission-page")).toHaveAttribute("data-mode", "wide");
  await expect(page.getByTestId("team-list")).toBeVisible();
  await expect(page.getByTestId("team-list")).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: test.info().outputPath("mission-1440.png"), fullPage: false });
});

test("U13: 1024px 중간 폭 — 목록 + 실행 본문", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await seedAndOpen(page, { agents: 3 });
  await expect(page.getByTestId("mission-page")).toHaveAttribute("data-mode", "medium");
  await expect(page.getByTestId("team-list")).toBeVisible();
  await expect(page.getByTestId("team-list")).toBeVisible();
  // 작업 선택은 본문을 바꾸며 별도 팝업을 만들지 않는다.
  await expect(page.getByTestId("side-sheet")).toHaveCount(0);
  await page.getByTestId("team-row").first().click();
  await expect(page.getByTestId("side-sheet")).toHaveCount(0);
  await expect(page.getByTestId("run-detail")).toHaveCount(1);
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: test.info().outputPath("mission-1024.png"), fullPage: false });
});

for (const width of [320, 375]) {
  test(`${width}px에서 visualViewport만 줄고 이동한 뒤 복원돼도 입력창과 전송 버튼이 보인다`, async ({ page, browserName }) => {
    await seedAndOpen(page, { agents: 1 });
    const height = width === 320 ? 568 : 667;
    await page.setViewportSize({ width, height });
    await page.getByTestId("toggle-lead").press("Enter");
    const input = page.getByTestId("lead-composer");
    const send = page.getByTestId("lead-send");
    await input.fill("작성 중");
    const bounds = () => page.getByTestId("mission-page").evaluate(el => el.clientHeight);
    const original = await bounds();
    const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
    for (const [event, visible, top] of [
      ["resize", 320, 0], ["scroll", 320, height - 320], ["scroll", 320, 0], ["resize", height, 0],
    ] as const) {
      await page.evaluate(({ event, visible, top }) => {
        const viewport = window.visualViewport!;
        Object.defineProperties(viewport, {
          height: { configurable: true, value: visible },
          offsetTop: { configurable: true, value: top },
        });
        viewport.dispatchEvent(new Event(event));
      }, { event, visible, top });
      await expect.poll(() => page.locator(".mission-lead .mission-composer-row").evaluate(row => {
        const viewport = window.visualViewport!;
        return [...row.children].every(control => {
          const rect = control.getBoundingClientRect();
          return rect.top >= viewport.offsetTop && rect.bottom <= viewport.offsetTop + viewport.height
            && control.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        });
      }), { timeout: 1500 }).toBe(true);
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("작성 중");
      if (top > 0) {
        await page.keyboard.press(tab);
        await expect(send).toBeFocused();
        await page.keyboard.press(`Shift+${tab}`);
        await expect(input).toBeFocused();
      }
    }
    await expect.poll(bounds).toBe(original);
    await page.keyboard.press(tab);
    await expect(send).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(input).toHaveValue("");
    await expect(input).toBeFocused();
  });

  test(`${width}px에서 높이가 줄어도 작성 중인 입력창과 전송 버튼이 보인다`, async ({ page, browserName }) => {
    await seedAndOpen(page, { agents: 1 });
    await page.setViewportSize({ width, height: width === 320 ? 568 : 667 });
    await page.getByTestId("toggle-lead").press("Enter");
    const input = page.getByTestId("lead-composer");
    const send = page.getByTestId("lead-send");
    await page.getByTestId("lead-add-task").press("Enter");
    await expect(input).toBeFocused();
    await input.fill("진행 상황을 알려 주세요");
    await page.setViewportSize({ width, height: 390 });
    await expect(input).toBeInViewport({ ratio: 1, timeout: 2000 });
    await expect(send).toBeInViewport({ ratio: 1 });
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("진행 상황을 알려 주세요");
    await assertNoHorizontalOverflow(page);
    await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    await expect(send).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(input).toHaveValue("");
    await expect(input).toBeFocused();
  });
}

test("U13: 700px 좁은 폭 — 한 영역만 표시 + 탐색", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 800 });
  await seedAndOpen(page, { agents: 2 });
  await expect(page.getByTestId("mission-page")).toHaveAttribute("data-mode", "narrow");
  await expect(page.getByTestId("toggle-lead")).toBeVisible();
  await expect(page.getByTestId("toggle-detail")).toBeVisible();
  await expect(page.getByTestId("toggle-result")).toBeVisible();
  // 기본 영역은 팀 목록이며 선택하면 본문으로 이동한다.
  await expect(page.getByTestId("team-list")).toBeVisible();
  await page.getByTestId("team-row").first().click();
  await expect(page.getByTestId("run-detail")).toBeVisible();
  await expect(page.getByTestId("team-list")).toHaveCount(0);
  await page.getByTestId("toggle-detail").click();
  await expect(page.getByTestId("team-list")).toBeVisible();
  await expect(page.getByTestId("lead-composer")).toHaveCount(0);
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: test.info().outputPath("mission-700.png"), fullPage: false });
});

test.describe("좁은 화면의 실행 제어 오류", () => {
  test.use({ hasTouch: true });
  for (const width of [320, 375]) {
    test(`${width}px에서 긴 오류 원문을 펼쳐도 닫기와 재시도를 사용할 수 있다`, async ({ page }) => {
      await seedAndOpen(page, { agents: 1 });
      await page.setViewportSize({ width, height: width === 320 ? 568 : 667 });
      await page.evaluate(async () => {
        const path = "/src/features/daemon/client.ts";
        const { RpcClientError } = await import(path);
        const client = window.__mockDaemon!.client;
        const control = client.missionControl.bind(client);
        client.missionControl = async () => {
          client.missionControl = control;
          throw new RpcClientError("STORAGE_UNAVAILABLE", "nested-folder/".repeat(100));
        };
      });
      await page.getByTestId("mission-quick-toggle").tap();
      const error = page.getByTestId("mission-control-error");
      await error.locator("summary").tap();
      await assertNoHorizontalOverflow(page);
      await expect(error.getByRole("button", { name: "닫기" })).toBeInViewport({ ratio: 0.99 });
      const detail = error.locator("pre");
      expect(await detail.evaluate(el => {
        el.scrollTop = el.scrollHeight;
        return el.scrollTop > 0 && el.scrollWidth <= el.clientWidth + 1;
      })).toBe(true);
      const retry = error.getByRole("button", { name: "다시 시도" });
      await expect(retry).toBeInViewport({ ratio: 0.99 });
      await retry.tap();
      await expect(error).toHaveCount(0);
      await expect(page.locator(".mission-header .mission-state")).toHaveText("일시정지됨");
      await page.getByTestId("toggle-lead").tap();
      await expect(page.getByTestId("lead-composer")).toBeInViewport();
    });
  }
});

test("U13: 작은 창에서 200% 확대해도 마지막 할 일을 선택할 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 480 });
  await seedAndOpen(page, { agents: 3, title: "웹사이트 새 버전 통합 검증과 배포 준비" });
  await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
  await expect(page.getByTestId("mission-page")).toHaveAttribute("data-mode", "narrow");
  const last = page.getByTestId("team-row").last();
  await last.click({ timeout: 3000 });
  const detail = page.getByTestId("run-detail");
  await expect(detail).toBeVisible();
  // 마지막 행을 클릭할 때 자동으로 스크롤될 수 있어 상단에서 다시 시작한다.
  const workspace = page.getByTestId("mission-page");
  const content = detail.getByTestId("activity-empty");
  await expect(content).toBeVisible();
  await workspace.evaluate(el => { el.scrollTop = 0; });
  await expect(content).not.toBeInViewport();
  await workspace.hover({ position: { x: 20, y: 20 } });
  await page.mouse.wheel(0, 600);
  await expect.poll(() => workspace.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await expect(content).toBeInViewport({ ratio: 1 });
  await assertNoHorizontalOverflow(page);
});

test("U13: 200% zoom — 가로 넘침/겹침 없음", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await seedAndOpen(page, { agents: 3 });
  await page.evaluate(() => {
    document.documentElement.style.zoom = "2";
  });
  await page.waitForTimeout(300);
  // zoom 200%는 실효 폭이 절반(≈720px) — 좁은 폭 레이아웃으로 전환해 한
  // 영역만 표시한다(겹침 원천 차단). 탐색으로 영역을 바꿔도 넘치지 않는다.
  await expect(page.getByTestId("mission-page")).toHaveAttribute("data-mode", "narrow", { timeout: 10_000 });
  await expect(page.getByTestId("team-list")).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await page.getByTestId("toggle-detail").click();
  await expect(page.getByTestId("team-row").first()).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: test.info().outputPath("mission-1440-zoom200.png"), fullPage: false });
});

test.describe("모바일 작업공간 탐색", () => {
  test.use({ hasTouch: true });

  test("팀 목록에서 같은 작업을 다시 열면 상세 탭을 유지하고 다른 작업은 활동부터 연다", async ({ page }) => {
    await seedAndOpen(page, { agents: 2 });
    await page.setViewportSize({ width: 390, height: 844 });
    const rows = page.locator(".mode-narrow").getByTestId("team-row");
    const back = page.getByRole("button", { name: "팀 목록으로", exact: true });
    const changes = page.getByTestId("detail-tab-changes");
    await rows.first().tap();
    await changes.tap();
    await expect(changes).toHaveAttribute("aria-selected", "true");
    await back.tap();
    await rows.first().tap();
    await expect(changes).toHaveAttribute("aria-selected", "true", { timeout: 2000 });
    await back.tap();
    await rows.nth(1).tap();
    await expect(page.getByTestId("detail-tab-activity")).toHaveAttribute("aria-selected", "true");
    await assertNoHorizontalOverflow(page);
  });
});
