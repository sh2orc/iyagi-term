import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 좁은 창에서 탭이 늘어 탭 막대가 가로로 말리면 끝의 새 탭 `+`가 막대 밖으로 밀려 보이지 않았다.
 * `+`는 막대 오른쪽에 붙어 늘 보이고, 활성 탭(특히 막 연 마지막 탭)은 그 밑에 숨지 않는다.
 */

/** 활성 탭의 닫기 단추 한가운데를 실제로 누르면 그 단추가 맞는가 — `+`가 덮고 있지 않은가. */
function activeCloseIsReachable(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const close = document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"] .tab-close');
    if (!close) return false;
    const r = close.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === close;
  });
}

test("탭이 막대를 넘쳐도 새 탭 +는 늘 보이고 활성 탭을 가리지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 600 });
  await prepare(page);
  const add = page.getByTestId("new-tab-button");
  const tabs = page.getByRole("tab");
  const bar = page.locator("nav.tab-bar");
  // WebKit은 막대 끝에서 소수점 픽셀(0.07px 남짓)을 잘라 비율이 0.997쯤 나온다 — 눈에 띄지 않는 반올림이다.
  const whole = { ratio: 0.99 };

  for (let count = 2; count <= 6; count += 1) {
    await add.click();
    await expect(tabs).toHaveCount(count);
    await expect(tabs.nth(count - 1)).toHaveAttribute("aria-selected", "true");
    await expect(add).toBeInViewport(whole);
    await expect.poll(() => activeCloseIsReachable(page)).toBe(true);
  }
  // 정말로 막대가 넘친 상황을 시험했는가.
  expect(await bar.evaluate((el) => el.scrollWidth > el.clientWidth + 40)).toBe(true);

  // 맨 앞 탭으로 돌아가 막대가 왼쪽으로 말려도 +는 오른쪽 끝에 남아 바로 누를 수 있다.
  await tabs.first().scrollIntoViewIfNeeded();
  await tabs.first().click();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => bar.evaluate((el) => el.scrollLeft)).toBe(0);
  await expect(add).toBeInViewport(whole);
  await add.click();
  await expect(tabs).toHaveCount(7);
  await expect.poll(() => activeCloseIsReachable(page)).toBe(true);
});

test("막대가 좁아져도 활성 탭은 가려지지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await prepare(page);
  await page.evaluate(() => window.__mockHosts!.add("host-a", "Mac mini"));
  const tabs = page.getByRole("tab");
  const barWidth = () => page.locator("nav.tab-bar").evaluate((el) => el.clientWidth);
  for (let count = 2; count <= 6; count += 1) {
    await page.getByTestId("new-tab-button").click();
    await expect(tabs).toHaveCount(count);
  }

  // 창을 줄이면 마지막 탭이 통째로 막대 밖에 남았다.
  await page.setViewportSize({ width: 640, height: 600 });
  await expect.poll(barWidth).toBeLessThan(300);
  await expect.poll(() => activeCloseIsReachable(page)).toBe(true);

  // 좁은 창의 호스트 칸은 원격 호스트를 고르면 이름만큼 넓어지고 막대는 그만큼 좁아진다.
  await page.locator(".top-actions .host-select").selectOption("host-a");
  await expect.poll(barWidth).toBeLessThan(200);
  await expect.poll(() => activeCloseIsReachable(page)).toBe(true);
});
