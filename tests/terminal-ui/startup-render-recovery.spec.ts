import { expect, test, type Page, type Route } from "@playwright/test";

/** 첫 요청만 `handle`로 보낸다. `times: 1`은 다른 요청이 오가는 중에 가로채기를 꺼서 화면 이동이 끝나지 않기도 한다. */
async function routeOnce(page: Page, url: RegExp, handle: (route: Route) => Promise<void>) {
  let used = false;
  await page.route(url, route => {
    if (used) return route.continue();
    used = true;
    return handle(route);
  });
}

test("첫 화면 모듈 응답이 지연되면 기다리거나 새로고침으로 복구할 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 });
  await page.clock.install();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await routeOnce(page, /\/mobile\/MobileApp\.tsx(?:\?|$)/, async route => {
    await pending;
    await route.continue();
  });
  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const fallback = page.locator("main.app-startup");
    await expect(fallback).toBeVisible();
    await expect(fallback.getByRole("button")).toHaveCount(0);
    await page.clock.fastForward(5000);
    const reload = fallback.getByRole("button", { name: /새로고침|Reload/ });
    await expect(reload).toHaveAccessibleDescription(/화면 로딩이 지연|Loading the screen is taking longer/);
    await reload.press("Enter");
    await expect(page.locator("main.mobile-app")).toBeVisible();
    await expect(fallback).toHaveCount(0);
  } finally {
    release();
  }
});

test("화면 모듈 로딩 실패 시 새로고침에 초점을 두고 Enter로 화면을 복구한다", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 });
  const moduleUrl = /\/mobile\/MobileApp\.tsx(?:\?|$)/;
  await page.route(moduleUrl, route => route.abort());
  await page.goto("/");

  const fallback = page.locator("main.app-startup");
  await expect(fallback.getByRole("alert")).toBeVisible();
  await expect(fallback.getByRole("button")).toBeFocused();
  await page.unroute(moduleUrl);
  await page.keyboard.press("Enter");
  await expect(page.locator("main.mobile-app")).toBeVisible();
  await expect(fallback).toHaveCount(0);
});

test("React 진입 모듈이 응답하지 않으면 로딩 안내에서 새로고침으로 복구한다", async ({ page }) => {
  const now = new Date("2026-01-01T00:00:00Z");
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await routeOnce(page, /\/src\/main\.tsx(?:\?|$)/, async route => {
    await pending;
    await route.continue();
  });
  try {
    await page.goto("/", { waitUntil: "commit" });
    const fallback = page.locator("#startup-error");
    await expect(fallback).toBeVisible();
    await expect(fallback.getByRole("status")).toContainText("앱을 불러오는 중");
    await expect(fallback.getByRole("button")).toHaveCount(0);
    // 안내가 보인 직후에는 5초 타이머를 거는 스크립트가 아직 실행되지 않았을 수 있다.
    await page.waitForFunction(() => "showStartupRecovery" in window);
    await page.clock.fastForward(5000);
    const reload = fallback.getByRole("button", { name: "새로고침" });
    await expect(reload).toHaveAccessibleDescription(/로딩이 지연/, { timeout: 1500 });
    await reload.press("Enter");
    await expect(page.getByRole("banner")).toBeVisible();
    await expect(fallback).toHaveCount(0);
  } finally {
    release();
  }
});

for (const failure of ["요청", "실행"]) {
  test(`React 진입 모듈 ${failure} 실패 시 빈 화면 대신 새로고침으로 복구할 수 있다`, async ({ page }) => {
    await routeOnce(page, /\/src\/main\.tsx(?:\?|$)/, route => failure === "요청"
      ? route.abort()
      : route.fulfill({ contentType: "text/javascript", body: 'throw new Error("startup failed");' }));
    await page.goto("/");
    await expect(page.getByRole("alert")).toContainText("앱 화면을 표시할 수 없습니다");
    await expect(page.getByRole("button", { name: "새로고침" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("banner")).toBeVisible();
    await expect(page.locator("#startup-error")).toHaveCount(0);
  });
}
