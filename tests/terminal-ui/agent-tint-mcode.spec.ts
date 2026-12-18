import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// 감지된 에이전트마다 pane 배경에 제 색조가 입혀진다(설정 → 터미널 → 에이전트별 배경색, 기본 켜짐).
// MiniMax Code(mcode)는 상태 표시·대기 알림이 들어왔지만 색조 표에는 빠져 있어, 여러 에이전트를
// 나란히 둔 탭에서 mcode 창만 테마 기본 배경으로 남았다.

/** tintedSurface(어두운 테마 배경 #1e1f24, DEFAULT_AGENT_TINTS.mcode #89d723) = #101608 */
const MCODE_SURFACE = "#101608";

async function setTheme(page: Page, theme: "dark" | "light"): Promise<void> {
  await page.evaluate(`import("/src/store/preferences.ts").then((m) => m.usePreferences.getState().setTheme("${theme}"))`);
}

/** 지금 적용된 테마("auto"는 시스템 설정까지 계산). */
function activeTheme(page: Page): Promise<"dark" | "light"> {
  return page.evaluate(`Promise.all([import("/src/store/preferences.ts"), import("/src/app/theme.ts")])
    .then(([{ usePreferences }, { resolveTheme, systemPrefersLight }]) =>
      resolveTheme(usePreferences.getState().theme, systemPrefersLight()))`);
}

/**
 * pane의 실제 배경 — Workbench가 쓰는 컨트롤러의 registry가 그 터미널에 적용한 xterm 테마 배경색.
 * 캔버스가 직접 칠하므로 .xterm-* 요소의 계산된 스타일로는 읽을 수 없다.
 */
function background(page: Page, leafId: string): Promise<string | null> {
  return page.locator(`.terminal-pane[data-leaf-id="${leafId}"]`).evaluate(async (element, id) => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const viewId = useWorkbenchStore.getState().panes[id].viewId;
    type Registry = { get(viewId: string): { terminal: { options: { theme: { background?: string } } } } | null };
    type Fiber = { return?: Fiber; memoizedProps?: { value?: { registry?: Registry } } };
    const fiberKey = Object.keys(element).find((name) => name.startsWith("__reactFiber$"));
    let fiber = (fiberKey ? (element as unknown as Record<string, unknown>)[fiberKey] : undefined) as Fiber | undefined;
    for (; fiber; fiber = fiber.return) {
      const registry = fiber.memoizedProps?.value?.registry;
      if (registry) return registry.get(viewId)?.terminal.options.theme.background ?? null;
    }
    return null;
  }, leafId);
}

test("Gemini CLI를 감지하면 배경색을 적용하고 종료하면 테마 배경으로 돌아온다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const leafId = (await page.locator(".terminal-pane").getAttribute("data-leaf-id"))!;
  const base = await background(page, leafId);
  expect(base).toBeTruthy();
  const report = (running: boolean) => page.evaluate(async ({ leafId, running }) => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { workloadId } = useWorkbenchStore.getState().panes[leafId];
    window.__mockDaemon!.client.reportAgent(workloadId!, running ? {
      agent: "gemini", pid: 4242, detected_at_ms: 1,
      session_id: null, session_name: null, model: null, effort: null,
    } : null);
  }, { leafId, running });
  await report(true);
  await expect.poll(() => background(page, leafId)).toBe("#130816");
  await report(false);
  await expect.poll(() => background(page, leafId)).toBe(base);
});

test("MiniMax Code pane도 자기 색조를 받는다 — 에이전트 없는 창은 테마 배경, 설정을 끄면 돌아온다", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".xterm-helper-textarea").first().focus();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
  const ids: string[] = await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => Object.keys(m.useWorkbenchStore.getState().panes))`);
  expect(ids).toHaveLength(2);
  const [mcode, plain] = ids;
  const base = await background(page, plain);
  expect(base).toBeTruthy();
  expect(await background(page, mcode)).toBe(base);

  // 셸 작업이 데몬에 등록된 뒤 데몬의 감지 보고를 흉내 낸다.
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    window.__mockDaemon.client.reportAgent(m.useWorkbenchStore.getState().panes[${JSON.stringify(mcode)}].workloadId, {
      agent: "mcode", pid: 4242, detected_at_ms: 1,
    });
  })`);
  await expect.poll(() => background(page, mcode)).toBe(MCODE_SURFACE);
  expect(await background(page, plain)).toBe(base);

  // 테마를 바꿔도 색조 면은 같은 어두운 색이고, 에이전트 없는 창은 테마를 따라간다.
  await setTheme(page, (await activeTheme(page)) === "dark" ? "light" : "dark");
  await expect.poll(() => background(page, plain)).not.toBe(base);
  expect(await background(page, mcode)).toBe(MCODE_SURFACE);

  // "에이전트별 배경색"을 끄면 두 창이 같은 테마 배경이다.
  await page.evaluate(`import("/src/store/preferences.ts").then((m) => m.usePreferences.getState().setAgentBackgrounds(false))`);
  await expect.poll(() => background(page, mcode)).toBe(await background(page, plain));
  expect(await background(page, mcode)).not.toBe(MCODE_SURFACE);
});
