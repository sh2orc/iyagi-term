import { expect, test } from "@playwright/test";

test("모바일 홈은 창을 넓힌 뒤에만 Workbench를 로드하고 첫 셸과 새 탭을 열 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 667 });
  const desktop = new Set<string>();
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path === "/src/app/Workbench.tsx" || path === "/src/features/terminal/sessionController.ts") desktop.add(path);
  });
  await page.goto("/");
  await expect(page.locator(".mobile-host-card button.primary").first()).toBeVisible();
  expect(desktop.size).toBe(0);
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(page.getByTestId("new-tab-button")).toBeVisible();
  expect(desktop.size).toBe(2);
  await expect(page.locator(".mobile-app")).toHaveCount(0);

  const picker = page.locator('[data-kind="shell-select"]');
  await expect(picker.getByRole("group").getByRole("button").first()).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(picker).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"] .xterm-helper-textarea:focus')).toHaveCount(1);

  const tabs = page.getByRole("tablist").getByRole("tab");
  await expect(tabs).toHaveCount(1);
  await page.getByTestId("new-tab-button").press("Enter");
  await expect(tabs).toHaveCount(2);
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
});

test("모바일 홈은 터미널 글꼴 없이 열고 첫 터미널은 두 글꼴을 기다린다", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 667 });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const fonts: string[] = [];
  await page.route("**/fonts/NanumGothicCoding-*.woff", async route => {
    fonts.push(new URL(route.request().url()).pathname);
    await pending;
    await route.continue();
  });
  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const launch = page.locator(".mobile-host-card button.primary").first();
    await expect(launch).toBeVisible({ timeout: 5000 });
    expect(fonts).toEqual([]);
    await launch.click();
    await expect.poll(() => [...fonts].sort()).toEqual([
      "/fonts/NanumGothicCoding-Bold.woff", "/fonts/NanumGothicCoding-Regular.woff",
    ]);
    await expect(page.locator(".mobile-terminal")).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.locator(".mobile-input textarea")).toBeEnabled();
});
