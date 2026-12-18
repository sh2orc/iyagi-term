import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 나눈 탭에서 키보드가 가는 창은 머리 위쪽 강조색 띠로, 다른 창은 흐린 머리 글자로 보인다 — 예전에는 1px 테두리가
 * 조금 밝아질 뿐이라 여러 에이전트를 나란히 둔 탭에서 엉뚱한 창에 치기 쉬웠다. 창이 하나인 탭·최대화한 창에는 없다.
 */

interface HeaderLook {
  shadow: string;
  color: string;
  /** 띠 색과 머리 배경의 대비(WCAG) — 띠가 없으면 0. */
  barContrast: number;
}

function look(header: Locator): Promise<HeaderLook> {
  return header.evaluate((element) => {
    const style = getComputedStyle(element);
    const rgb = (value: string) => (value.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map(Number);
    const luminance = ([r, g, b]: number[]) => {
      const f = (c: number) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const bar = style.boxShadow === "none" ? null : rgb(style.boxShadow);
    const [hi, lo] = bar ? [luminance(bar), luminance(rgb(style.backgroundColor))].sort((a, b) => b - a) : [0, 0];
    return { shadow: style.boxShadow, color: style.color, barContrast: bar ? (hi + 0.05) / (lo + 0.05) : 0 };
  });
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.evaluate(`import("/src/store/preferences.ts").then((m) => m.usePreferences.getState().setTheme("${theme}"))`);
}

test("나눈 탭의 초점 창 머리에 강조 띠가 붙고 초점을 옮기면 따라간다 — 창 하나·최대화에는 없다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 640 });
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const mod = darwin ? "Meta" : "Control";
  const panes = page.locator(".terminal-pane");
  const header = (index: number) => panes.nth(index).locator(":scope > .pane-header");
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  expect((await look(header(0))).shadow).toBe("none");

  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(2);
  await expect(panes.nth(1)).toHaveClass(/focused/);
  for (const theme of ["dark", "light"] as const) {
    await setTheme(page, theme);
    const [left, right] = [await look(header(0)), await look(header(1))];
    expect(left.shadow).toBe("none");
    expect(right.barContrast, `${theme} 띠 대비`).toBeGreaterThanOrEqual(3);
    // 흐린 쪽 글자는 또렷한 쪽과 다르다(--fg-muted).
    expect(left.color).not.toBe(right.color);
  }

  // 초점을 왼쪽으로 옮기면 띠도 옮겨 간다.
  await page.keyboard.press(darwin ? "Meta+ArrowLeft" : "Control+Shift+ArrowLeft");
  await expect(panes.nth(0)).toHaveClass(/focused/);
  expect((await look(header(0))).barContrast).toBeGreaterThanOrEqual(3);
  expect((await look(header(1))).shadow).toBe("none");

  // 최대화한 창은 혼자 보이므로 띠가 없다.
  await page.keyboard.press(`${mod}+Shift+Enter`);
  await expect(panes).toHaveCount(1);
  expect((await look(header(0))).shadow).toBe("none");
});

/** 머리 요소의 불투명도와, 그만큼 머리 배경에 섞여 보이는 글자색이 배경과 이루는 대비(WCAG). */
function headerContrast(locator: Locator): Promise<{ opacity: number; contrast: number }> {
  return locator.evaluate((element) => {
    const rgb = (value: string) => (value.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map(Number);
    const luminance = ([r, g, b]: number[]) => {
      const f = (c: number) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const opacity = Number(getComputedStyle(element).opacity);
    const background = rgb(getComputedStyle(element.closest(".pane-header")!).backgroundColor);
    const seen = rgb(getComputedStyle(element).color).map((c, i) => c * opacity + background[i] * (1 - opacity));
    const [hi, lo] = [luminance(seen), luminance(background)].sort((a, b) => b - a);
    return { opacity, contrast: (hi + 0.05) / (lo + 0.05) };
  });
}

test("나눈 탭의 흐린 창에서도 제목과 잡기 표시, ⋯ 단추의 대비를 유지한다", async ({ page }) => {
  // 흐린 머리 글자(--fg-muted)에 ⋯의 평소 흐림(0.45)이 겹쳐 대비가 다크 2.3, 라이트 2.0까지 떨어졌었다.
  await page.setViewportSize({ width: 1100, height: 640 });
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const panes = page.locator(".terminal-pane");
  const menu = (index: number) => panes.nth(index).locator(":scope > .pane-header .pane-menu");
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(2);
  await expect(panes.nth(1)).toHaveClass(/focused/);
  for (const theme of ["dark", "light"] as const) {
    await setTheme(page, theme);
    await page.mouse.move(825, 400);
    const title = await headerContrast(panes.first().locator(".pane-title"));
    const grip = panes.first().locator(".pane-grip");
    await expect(grip).toBeVisible();
    const handle = await headerContrast(grip);
    expect(title.contrast, `${theme} 제목 대비`).toBeGreaterThanOrEqual(4.5);
    expect.soft(handle.contrast, `${theme} 잡기 표시 대비`).toBeGreaterThanOrEqual(3);
    const resting = await headerContrast(menu(0));
    expect(resting.contrast, `${theme} 흐린 창 ⋯ 대비`).toBeGreaterThanOrEqual(3);
    // 보고 있는 창의 ⋯는 그대로다.
    expect((await headerContrast(menu(1))).opacity).toBe(0.8);
    await panes.nth(0).locator(".pane-title").hover();
    expect((await headerContrast(menu(0))).opacity, `${theme} 머리 hover`).toBeGreaterThan(resting.opacity);
  }
});

test("분할선의 접근성 범위가 키보드로 도달하는 최소·최대 크기와 일치한다", async ({ page }) => {
  await prepare(page);
  const darwin = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  const divider = page.locator(".divider-row");
  await divider.focus();
  for (const [key, bound] of [["ArrowLeft", "min"], ["ArrowRight", "max"]]) {
    await page.keyboard.press("Enter");
    for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+" + key);
    await expect(divider).toBeFocused();
    const value = Number(await divider.getAttribute("aria-valuenow"));
    expect(value).toBeGreaterThan(0);
    expect(value).toBeLessThan(100);
    expect(bound === "min" ? value : 100 - value).toBeLessThan(50);
    await expect(divider).toHaveAttribute("aria-value" + bound, String(value));
  }
});
