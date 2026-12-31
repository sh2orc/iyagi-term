import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("터미널 우클릭 메뉴는 첫 요청에만 불러오고 대기 중 Escape로 닫으면 뒤늦게 열리지 않는다", async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let loads = 0;
  await page.route("**/TerminalContextMenu.tsx*", async route => {
    loads++;
    await gate;
    await route.continue();
  });
  await prepare(page);
  const pane = page.locator('.pane-body[data-phase="live"]').first();
  await expect(pane).toBeVisible();
  expect(loads).toBe(0);
  const open = () => pane.click({ button: "right", position: { x: 12, y: 40 } });
  await open();
  await expect.poll(() => loads).toBe(1);
  await page.keyboard.press("Escape");
  const loaded = page.waitForResponse("**/TerminalContextMenu.tsx*");
  release();
  await loaded;
  await page.evaluate(async () => { await import("/src/features/terminal/TerminalContextMenu.tsx"); });
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(pane.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
  await open();
  await expect(page.getByRole("menu")).toBeVisible();
  expect(loads).toBe(1);
});

test("우클릭 메뉴 로드 실패 후 터미널 초점을 유지하고 다음 우클릭으로 다시 연다", async ({ page }) => {
  await prepare(page);
  const pane = page.locator('.pane-body[data-phase="live"]').first();
  await page.route("**/TerminalContextMenu.tsx*", route => route.abort("failed"), { times: 1 });
  const open = () => pane.click({ button: "right", position: { x: 12, y: 40 } });
  await open();
  await expect(page.locator(".toast")).toContainText("화면을 불러오지 못했습니다");
  await expect(pane.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
  await open();
  await expect(page.getByRole("menu")).toBeVisible();
});

test("터미널 메뉴에서 Enter와 Space는 초점을 받은 사용 가능한 항목만 실행한다", async ({ page, browserName }) => {
  await prepare(page);
  const pane = page.locator('.pane-body[data-phase="live"]').first();
  await pane.click({ button: "right", position: { x: 12, y: 40 } });
  const menu = page.getByRole("menu");
  const selectAll = menu.getByRole("menuitem", { name: "모두 선택" });
  const copy = menu.locator('[data-id="copy"]');
  await selectAll.hover();
  await expect(selectAll).toBeFocused();
  await expect(copy).toHaveAttribute("aria-disabled", "true");

  // Chromium에서는 비활성 버튼을 눌러도 초점이 옮겨진다. WebKit에서는 직접 초점을 옮긴다.
  if (browserName === "chromium") await copy.click({ force: true });
  else await copy.focus();
  await expect(copy).toBeFocused();
  for (const key of ["Enter", "Space"]) {
    await page.keyboard.press(key);
    await expect(copy).toBeFocused();
  }

  const find = menu.getByRole("menuitem", { name: /^찾기/ });
  await find.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(page.locator(".search-dialog .palette-input")).toBeFocused();
});

test("비활성 복사 항목에 초점이 가도 Home으로 첫 사용 가능 항목에 돌아온다", async ({ page, browserName }) => {
  await prepare(page);
  await page.locator('.pane-body[data-phase="live"]').first().click({ button: "right", position: { x: 12, y: 40 } });
  const menu = page.getByRole("menu");
  const first = menu.locator('button[data-id]:not([aria-disabled="true"])').first();
  const copy = menu.locator('[data-id="copy"]');
  await expect(copy).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Home");
  await expect(first).toBeFocused();
  if (browserName === "chromium") await copy.click({ force: true });
  else await copy.focus();
  await expect(copy).toBeFocused();
  await page.keyboard.press("Home");
  await expect(first).toBeFocused({ timeout: 1500 });
});

test("a long terminal menu stays inside a short window and scrolls to keyboard and wheel targets", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("dialog").getByRole("button", { name: /^zsh/ }).click();
  await page.setViewportSize({ width: 800, height: 300 });
  const pane = page.locator('.pane-body[data-phase="live"]').first();
  await pane.click({ button: "right", position: { x: 12, y: 40 } });
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await expect.poll(async () => {
    const bounds = await menu.boundingBox();
    return bounds !== null && bounds.y >= 8 && bounds.y + bounds.height <= 292;
  }).toBe(true);
  expect(await menu.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);

  const last = menu.locator('[data-id="close"]');
  await menu.hover();
  await page.keyboard.press("End");
  await expect(last).toBeFocused();
  // 목록이 스크롤돼 멈춰 있는 포인터 밑에 다른 항목이 와도 키보드로 고른 항목을 유지한다.
  await page.waitForTimeout(300);
  await expect(last).toBeFocused();
  await expect.poll(() => last.evaluate(el => {
    const item = el.getBoundingClientRect();
    const bounds = el.closest('[role="menu"]')!.getBoundingClientRect();
    const pixel = 1 / window.devicePixelRatio;
    return item.top >= bounds.top - pixel && item.bottom <= bounds.bottom + pixel;
  })).toBe(true);
  expect(await menu.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await menu.hover({ position: { x: 8, y: 8 } });
  await page.mouse.wheel(0, -1000);
  await expect.poll(() => menu.evaluate(el => el.scrollTop)).toBe(0);
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
});
