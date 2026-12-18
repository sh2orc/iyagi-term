import { expect, test } from "@playwright/test";

test("설정 직접 진입은 글꼴 대기 중 화면 코드를 한 번만 요청하고 로딩 문구의 위치를 유지한다", async ({ page }) => {
  let release!: () => void;
  const fonts = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/fonts/NanumGothicCoding-*.woff", async route => {
    await fonts;
    await route.continue();
  });
  let releaseSettings!: () => void;
  const moduleReady = new Promise<void>(resolve => { releaseSettings = resolve; });
  let requests = 0;
  await page.route(url => url.pathname === "/src/app/SettingsPage.tsx", async route => {
    requests++;
    await moduleReady;
    await route.continue();
  });
  const settings = page.locator(".settings-page");
  const loading = page.locator(".app-startup").getByRole("status");
  const position = () => loading.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const { x, y } = range.getBoundingClientRect();
    return { x, y };
  });
  try {
    await page.goto("/#settings-title", { waitUntil: "domcontentloaded" });
    await expect(page.locator(".app-startup")).toBeVisible();
    await expect.poll(() => requests, { timeout: 3000 }).toBe(1);
    await expect(settings).toHaveCount(0);
    const initial = await position();
    release();
    await expect(page.locator(".workbench")).toBeAttached();
    await expect(loading).toHaveCount(1);
    expect(await position()).toEqual(initial);
  } finally {
    release();
    releaseSettings();
  }
  await expect(settings).toBeVisible();
  await expect(loading).toHaveCount(0);
  expect(requests).toBe(1);
});

test("설정 직접 진입 중 화면 로딩이 멈추면 새로고침으로 설정을 다시 연다", async ({ page }) => {
  await page.clock.install();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === "/src/app/SettingsPage.tsx", async route => {
    await pending;
    await route.continue();
  }, { times: 1 });
  try {
    await page.goto("/#settings-title", { waitUntil: "domcontentloaded" });
    await expect(page.locator(".workbench")).toBeAttached();
    await expect(page.locator(".app-startup")).toBeVisible();
    await page.clock.fastForward(5000);
    const reload = page.locator(".app-startup").getByRole("button", { name: /새로고침|Reload/ });
    await expect(reload).toHaveAccessibleDescription(/화면 로딩이 지연|Loading the screen is taking longer/, { timeout: 1500 });
    await reload.press("Enter");
    await expect(page.locator(".settings-page")).toBeVisible();
  } finally {
    release();
  }
});
