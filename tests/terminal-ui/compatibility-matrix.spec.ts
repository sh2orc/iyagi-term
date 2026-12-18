import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

async function openMatrix(page: Page) {
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openSettings("compatibility");
  });
  const table = page.getByRole("table", { name: "플랫폼별 자원 적용 범위" });
  await expect(table).toContainText("현재 실행");
  return table;
}

const widths = (table: Locator) => table.locator("thead th").evaluateAll(cells =>
  cells.map(cell => (cell as HTMLElement).offsetWidth));

test("호환성 표의 열 너비를 키보드로 조절하고 새로고침 후 자동 너비로 되돌린다", async ({ page }) => {
  await prepare(page);
  const table = await openMatrix(page);
  const initial = await widths(table);
  const handles = table.getByRole("separator");
  expect(await handles.count()).toBe(initial.length);
  const platform = handles.first();
  const memory = table.getByRole("separator", { name: "메모리 하한 열 너비" });
  await platform.focus();
  await page.keyboard.press("Tab");
  await expect(memory).toBeFocused();
  await expect(memory).toHaveAttribute("aria-orientation", "vertical");
  await expect(memory).toHaveAttribute("aria-valuenow", String(initial[1]));
  await page.keyboard.press("ArrowRight");
  const resized = [...initial];
  resized[1] += 8;
  await expect.poll(() => widths(table)).toEqual(resized);
  await expect(memory).toHaveAttribute("aria-valuenow", String(resized[1]));
  await expect(memory).toBeFocused();

  await page.reload();
  await openMatrix(page);
  expect(await widths(table)).toEqual(resized);
  await memory.press("ArrowLeft");
  await expect.poll(() => widths(table)).toEqual(initial);
  await memory.press("Home");
  await page.keyboard.press("ArrowLeft");
  await expect(memory).toHaveAttribute("aria-valuenow", "48");
  expect((await widths(table))[1]).toBe(48);
  await memory.press("End");
  await page.keyboard.press("ArrowRight");
  await expect(memory).toHaveAttribute("aria-valuenow", "512");
  expect((await widths(table))[1]).toBe(512);
  await expect(memory).toBeInViewport();
  await handles.last().press("End");
  await expect(handles.last()).toBeInViewport();
  await page.getByRole("button", { name: "열 너비 초기화" }).press("Enter");
  await expect(platform).toBeFocused();
  await expect.poll(() => widths(table)).toEqual(initial);
  await page.reload();
  await openMatrix(page);
  expect(await widths(table)).toEqual(initial);
});

test("창이 좁아져도 호환성 표의 초점이 있는 열 조절 손잡이가 보인다", async ({ page }) => {
  await prepare(page);
  const table = await openMatrix(page);
  const last = table.getByRole("separator").last();
  await last.press("ArrowRight");
  const saved = await widths(table);
  await expect(last).toBeInViewport({ ratio: 1 });
  for (const [width, height] of [[375, 667], [320, 568]]) {
    await page.setViewportSize({ width, height });
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport({ ratio: 1 });
    expect(await widths(table)).toEqual(saved);
  }
  await page.keyboard.press("ArrowLeft");
  await expect.poll(async () => (await widths(table)).at(-1)).toBe(saved[saved.length - 1] - 8);
});

test("확대 화면에서 드래그한 너비만 저장하고 Escape로 취소한 변경은 버린다", async ({ page }) => {
  await prepare(page);
  await page.setViewportSize({ width: 810, height: 820 });
  await page.evaluate(() => { document.body.style.zoom = "1.25"; });
  const table = await openMatrix(page);
  const handle = table.getByRole("separator", { name: "플랫폼 열 너비" });
  const initial = await widths(table);
  const drag = async () => {
    const box = (await handle.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 60, y, { steps: 4 });
  };
  await drag();
  await page.mouse.up();
  const saved = await widths(table);
  expect(Math.abs(saved[0] - initial[0] - 48)).toBeLessThanOrEqual(1);
  expect(saved.slice(1)).toEqual(initial.slice(1));
  await drag();
  expect((await widths(table))[0]).toBeGreaterThan(saved[0]);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(() => widths(table)).toEqual(saved);
  await page.reload();
  await openMatrix(page);
  expect(await widths(table)).toEqual(saved);
});

test("잘못된 열 너비는 무시하고 기기 저장에 실패해도 화면에서 계속 조절할 수 있다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const key = "iyagi.compatMatrix.widths.v1";
    localStorage.setItem(key, "[99999,50,50,50,50,50]");
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === key) throw new DOMException("Storage full", "QuotaExceededError");
      original.call(this, name, value);
    };
  });
  const table = await openMatrix(page);
  const start = (await widths(table))[0];
  expect(start).toBeLessThan(512);
  const handle = table.getByRole("separator").first();
  await handle.press("ArrowRight");
  await expect(page.getByText("열 너비를 기기에 저장하지 못했습니다.")).toBeVisible();
  expect((await widths(table))[0]).toBe(start + 8);
  await handle.press("ArrowLeft");
  expect((await widths(table))[0]).toBe(start);
  await page.getByRole("button", { name: "열 너비 초기화" }).click();
  await expect(page.getByText("열 너비를 기기에 저장하지 못했습니다.")).toHaveCount(0);
});

test("열 너비 초기화 저장에 실패하면 자동 너비를 유지하고 같은 버튼으로 재시도할 수 있다", async ({ page }) => {
  await prepare(page);
  const table = await openMatrix(page);
  const initial = await widths(table);
  const handle = table.getByRole("separator").first();
  const reset = page.getByRole("button", { name: "열 너비 초기화" });
  const warning = page.getByText("열 너비를 기기에 저장하지 못했습니다.");
  const key = "iyagi.compatMatrix.widths.v1";
  const saved = () => page.evaluate(name => localStorage.getItem(name), key);
  await handle.press("ArrowRight");
  const resized = [...initial];
  resized[0] += 8;
  await expect.poll(() => widths(table)).toEqual(resized);
  const nav = page.getByRole("navigation", { name: "설정 그룹" });
  await nav.getByRole("button", { name: /^일반/ }).press("Enter");
  await expect(table).toBeHidden();
  await nav.getByRole("button", { name: /^호환성/ }).press("Enter");
  await expect.poll(() => widths(table)).toEqual(resized);
  await page.reload();
  await openMatrix(page);
  expect(await widths(table)).toEqual(resized);

  await page.evaluate(name => {
    const remove = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (item) {
      if (item === name && this === localStorage) {
        Storage.prototype.removeItem = remove;
        throw new DOMException("Storage blocked", "SecurityError");
      }
      remove.call(this, item);
    };
  }, key);
  await reset.press("Enter");
  await expect(warning).toBeVisible();
  await expect.poll(() => widths(table)).toEqual(initial);
  expect(await saved()).toBe(JSON.stringify(resized));
  await expect(reset).toBeEnabled();
  await reset.press("Enter");
  await expect(warning).toHaveCount(0);
  await expect(reset).toBeDisabled();
  await expect(handle).toBeFocused();
  expect(await saved()).toBeNull();
  await page.reload();
  await openMatrix(page);
  expect(await widths(table)).toEqual(initial);
});
