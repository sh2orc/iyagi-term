import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 창 최대화: 분할한 탭에서 Cmd+Shift+Enter(Windows/Linux Ctrl+Shift+Enter)나 창 ⋯ 메뉴로 초점 창 하나가 탭을
 * 채운다 — 그 PTY도 커지고 숨은 창의 PTY는 그대로다. 머리의 "창 N개 모두 보기"나 같은 조합으로 돌아오고,
 * 분할처럼 초점이 다른 창으로 가면 풀린다. 예전에는 한 창을 잠시 크게 볼 방법이 없었다.
 */

type RecordWindow = Window & { __typed: Array<[string, string]>; __resized: Array<[string, number]> };

/** 세션별로 받은 입력과 크기 변경을 기록한다. */
async function record(page: Page): Promise<void> {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as {
      sessionInput: (params: { session_id: string; data_b64: string }) => Promise<unknown>;
      sessionResize: (params: { session_id: string; cols: number; rows: number }) => Promise<unknown>;
    };
    const w = window as unknown as RecordWindow;
    w.__typed = [];
    w.__resized = [];
    const input = client.sessionInput.bind(client);
    const resize = client.sessionResize.bind(client);
    client.sessionInput = async (params) => {
      const bytes = Uint8Array.from(atob(params.data_b64), (char) => char.charCodeAt(0));
      w.__typed.push([params.session_id, new TextDecoder().decode(bytes)]);
      return input(params);
    };
    client.sessionResize = async (params) => {
      w.__resized.push([params.session_id, params.cols]);
      return resize(params);
    };
  });
}

const typedInto = (page: Page): Promise<Array<[string, string]>> => page.evaluate(() => (window as unknown as RecordWindow).__typed);
const lastCols = (page: Page, sessionId: string): Promise<number | null> =>
  page.evaluate((id) => (window as unknown as RecordWindow).__resized.filter(([session]) => session === id).at(-1)?.[1] ?? null, sessionId);

/** 키보드가 그 창의 터미널 입력 칸에 있다(다시 그린 뒤 한 프레임 안에 돌아온다). */
const focusedLeaf = (page: Page): Promise<string | null> =>
  page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea")
    ? document.activeElement.closest("[data-leaf-id]")?.getAttribute("data-leaf-id") ?? null
    : null);

function sessionOf(page: Page, leafId: string): Promise<string | null> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().panes[${JSON.stringify(leafId)}]?.sessionId ?? null)`);
}

test("분할한 탭의 창 하나를 최대화했다가 모든 창으로 돌아온다 — 초점·PTY 크기가 따라간다", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 720 });
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const mod = darwin ? "Meta" : "Control";
  const live = page.locator('.terminal-pane:has(.pane-body[data-phase="live"])');
  await expect(live).toHaveCount(1);
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(live).toHaveCount(2);
  await record(page);
  const panes = page.locator(".terminal-pane");
  const [left, right] = await Promise.all([0, 1].map((i) => panes.nth(i).getAttribute("data-leaf-id")));
  const [leftSession, rightSession] = await Promise.all([sessionOf(page, left!), sessionOf(page, right!)]);
  const halfWidth = (await panes.nth(1).boundingBox())!.width;
  const showAll = page.getByRole("button", { name: "창 2개 모두 보기" });

  // 분할로 새로 생긴 오른쪽 창이 초점이다 — 그 창이 탭을 채운다. 조합은 터미널에 가지 않는다.
  await page.keyboard.press(`${mod}+Shift+Enter`);
  await expect(panes).toHaveCount(1);
  await expect(panes.first()).toHaveAttribute("data-leaf-id", right!);
  expect((await panes.first().boundingBox())!.width).toBeGreaterThan(halfWidth * 1.8);
  await expect(showAll).toBeVisible();
  await expect.poll(() => lastCols(page, rightSession!)).toBeGreaterThan(0);
  const fullCols = (await lastCols(page, rightSession!))!;
  expect(await lastCols(page, leftSession!)).toBeNull();
  await expect.poll(() => focusedLeaf(page)).toBe(right);
  await page.keyboard.type("a");
  await expect.poll(() => typedInto(page)).toEqual([[rightSession, "a"]]);

  // 머리의 단추로 돌아오면 두 창이 다시 보이고 키보드는 그 창에 남는다.
  await showAll.click();
  await expect(panes).toHaveCount(2);
  await expect.poll(async () => (await lastCols(page, rightSession!))!).toBeLessThan(fullCols);
  await expect.poll(() => focusedLeaf(page)).toBe(right);
  await page.keyboard.type("b");
  await expect.poll(() => typedInto(page)).toEqual([[rightSession, "a"], [rightSession, "b"]]);

  // 창 ⋯ 메뉴로 왼쪽 창을 최대화하고, 같은 조합으로 돌아온다.
  await panes.nth(0).locator(".pane-menu").click();
  await page.getByRole("menuitem", { name: "창 최대화" }).click();
  await expect(panes).toHaveCount(1);
  await expect(panes.first()).toHaveAttribute("data-leaf-id", left!);
  await expect.poll(() => focusedLeaf(page)).toBe(left);
  await page.keyboard.type("c");
  await expect.poll(async () => (await typedInto(page)).at(-1)).toEqual([leftSession, "c"]);
  await page.keyboard.press(`${mod}+Shift+Enter`);
  await expect(panes).toHaveCount(2);
  await expect(showAll).toHaveCount(0);

  // 최대화한 채 분할하면 새 창이 초점이 되며 풀린다.
  await page.keyboard.press(`${mod}+Shift+Enter`);
  await expect(panes).toHaveCount(1);
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(3);
  await expect(page.locator(".pane-show-all")).toHaveCount(0);
});

test("최대화한 창에서 빈 탭을 열었다 돌아오면 분할 창이 모두 보인다", async ({ page }) => {
  await prepare(page);
  const darwin = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const live = page.locator('.terminal-pane:has(.pane-body[data-phase="live"])');
  await expect(live).toHaveCount(1);
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(live).toHaveCount(2);
  const original = await live.evaluateAll(panes => panes.map(pane => pane.getAttribute("data-leaf-id")));
  await page.keyboard.press(darwin ? "Meta+Shift+Enter" : "Control+Shift+Enter");
  await expect(page.locator(".pane-show-all")).toBeVisible();

  await page.keyboard.press(darwin ? "Meta+t" : "Control+Shift+t");
  await expect(page.locator(".empty-project")).toBeVisible();
  await page.locator('.tab-bar [role="tab"]').first().click();
  await expect(live).toHaveCount(2);
  expect(await live.evaluateAll(panes => panes.map(pane => pane.getAttribute("data-leaf-id")))).toEqual(original);
});

test("창이 하나뿐인 탭에서는 최대화 조합이 아무 일도 하지 않고 터미널에도 가지 않는다", async ({ page }) => {
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.locator(".terminal-view").first().click();
  await record(page);
  await page.keyboard.press(`${darwin ? "Meta" : "Control"}+Shift+Enter`);
  await page.waitForTimeout(300);
  await expect(page.locator(".pane-show-all")).toHaveCount(0);
  await page.locator(".terminal-pane .pane-menu").click();
  await expect(page.getByRole("menuitem", { name: "창 최대화" })).toBeDisabled();
  await page.keyboard.press("Escape");
  expect(await typedInto(page)).toEqual([]);
});
