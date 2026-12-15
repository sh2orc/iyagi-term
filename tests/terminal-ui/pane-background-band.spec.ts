import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// 색조·사용자 지정 색이 입혀진 pane의 배경은 맨 아래 가장자리까지 그 색이어야 한다. xterm은
// 줄×셀 높이만큼만 칠하고 그 아래 남는 띠는 .xterm-viewport가 칠하는데, 그 색이 테마 패널색으로
// 남아 창마다 아래쪽에 다른 색 줄이 생겼다(밝은 테마에서는 어두운 창 밑에 밝은 띠).

/** tintedSurface(어두운 테마 배경 #1e1f24, DEFAULT_AGENT_TINTS.kimi #d9aa26) = #161208 */
const KIMI_SURFACE = "rgb(22, 18, 8)";

/** xterm이 칠하지 않는 마지막 줄 아래 띠의 색 — .xterm-viewport의 배경. */
function band(page: Page, leafId: string): Promise<string> {
  return page.locator(`.terminal-pane[data-leaf-id="${leafId}"] .xterm-viewport`)
    .evaluate((element) => getComputedStyle(element).backgroundColor);
}

async function setTheme(page: Page, theme: "dark" | "light"): Promise<void> {
  await page.evaluate(`import("/src/store/preferences.ts").then((m) => m.usePreferences.getState().setTheme("${theme}"))`);
}

/** 지금 적용된 테마("auto"는 시스템 설정까지 계산). */
function activeTheme(page: Page): Promise<"dark" | "light"> {
  return page.evaluate(`Promise.all([import("/src/store/preferences.ts"), import("/src/app/theme.ts")])
    .then(([{ usePreferences }, { resolveTheme, systemPrefersLight }]) =>
      resolveTheme(usePreferences.getState().theme, systemPrefersLight()))`);
}

/** 오른쪽 클릭 → 배경색 지정이 부르는 것과 같은 컨트롤러 경로(null이면 지정 해제). */
function setPaneColor(page: Page, leafId: string, color: string | null): Promise<void> {
  return page.locator(".terminal-view").first().evaluate(async (element, { id, value }) => {
    type Fiber = { return?: Fiber; memoizedProps?: { value?: { setPaneBackgroundColor(leafId: string, color: string | null): void } } };
    const fiberKey = Object.keys(element).find((name) => name.startsWith("__reactFiber$"));
    let fiber = (fiberKey ? (element as unknown as Record<string, unknown>)[fiberKey] : undefined) as Fiber | undefined;
    for (; fiber; fiber = fiber.return) {
      const controller = fiber.memoizedProps?.value;
      if (controller?.setPaneBackgroundColor) return controller.setPaneBackgroundColor(id, value);
    }
    throw new Error("controller not found");
  }, { id: leafId, value: color });
}

test("색조·지정 색 창의 맨 아래 띠도 pane 배경색을 따라간다 — 덮어쓰기가 없으면 테마 패널색", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".xterm-helper-textarea").first().focus();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
  const ids: string[] = await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => Object.keys(m.useWorkbenchStore.getState().panes))`);
  expect(ids).toHaveLength(2);
  const [tinted, plain] = ids;
  const panel = await band(page, plain);
  expect(panel).toBeTruthy();
  expect(await band(page, tinted)).toBe(panel);

  // 셸 작업이 데몬에 등록된 뒤 데몬의 감지 보고를 흉내 낸다.
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    window.__mockDaemon.client.reportAgent(m.useWorkbenchStore.getState().panes[${JSON.stringify(tinted)}].workloadId, {
      agent: "kimi", pid: 4242, detected_at_ms: 1,
    });
  })`);
  await expect.poll(() => band(page, tinted)).toBe(KIMI_SURFACE);
  expect(await band(page, plain)).toBe(panel);

  // 테마를 바꿔도 색조 창의 띠는 같은 색이고, 덮어쓰기 없는 창은 테마 패널색을 따라간다.
  await setTheme(page, (await activeTheme(page)) === "dark" ? "light" : "dark");
  await expect.poll(() => band(page, plain)).not.toBe(panel);
  const nextPanel = await band(page, plain);
  expect(await band(page, tinted)).toBe(KIMI_SURFACE);

  // "에이전트별 배경색"을 끄면 색조 창의 띠도 테마 패널색으로 돌아온다.
  await page.evaluate(`import("/src/store/preferences.ts").then((m) => m.usePreferences.getState().setAgentBackgrounds(false))`);
  await expect.poll(() => band(page, tinted)).toBe(nextPanel);

  // 사용자가 창마다 고른 색도 같다 — 해제하면 테마 패널색.
  await setPaneColor(page, plain, "#000000");
  await expect.poll(() => band(page, plain)).toBe("rgb(0, 0, 0)");
  await setPaneColor(page, plain, null);
  await expect.poll(() => band(page, plain)).toBe(nextPanel);
});
