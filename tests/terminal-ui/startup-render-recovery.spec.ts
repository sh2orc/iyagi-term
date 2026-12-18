import { expect, test } from "@playwright/test";

test("첫 화면 모듈 응답이 지연되면 기다리거나 새로고침으로 복구할 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 });
  await page.clock.install();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/mobile\/MobileApp\.tsx(?:\?|$)/, async route => {
    await pending;
    await route.continue();
  }, { times: 1 });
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
  await page.route(/\/src\/main\.tsx(?:\?|$)/, async route => {
    await pending;
    await route.continue();
  }, { times: 1 });
  try {
    await page.goto("/", { waitUntil: "commit" });
    const fallback = page.locator("#startup-error");
    await expect(fallback).toBeVisible();
    await expect(fallback.getByRole("status")).toContainText("앱을 불러오는 중");
    await expect(fallback.getByRole("button")).toHaveCount(0);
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
    await page.route(/\/src\/main\.tsx(?:\?|$)/, route => failure === "요청"
      ? route.abort()
      : route.fulfill({ contentType: "text/javascript", body: 'throw new Error("startup failed");' }),
    { times: 1 });
    await page.goto("/");
    await expect(page.getByRole("alert")).toContainText("앱 화면을 표시할 수 없습니다");
    await expect(page.getByRole("button", { name: "새로고침" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("banner")).toBeVisible();
    await expect(page.locator("#startup-error")).toHaveCount(0);
  });
}
