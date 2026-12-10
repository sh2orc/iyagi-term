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
