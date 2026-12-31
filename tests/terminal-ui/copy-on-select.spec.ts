import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 설정 › 터미널 › "선택하면 바로 복사"(기본 끔)를 켜면 터미널에서 마우스로 고른 글이 버튼을 떼는 순간 클립보드에
 * 들어간다 — iTerm2와 같다. 터미널 밖에서 떼도 된다. 찾기 강조와 오른쪽 클릭의 단어 선택은 복사하지 않는다.
 * 웹뷰가 쓰기를 거절하면(누른 채 5초가 넘은 끌기 — WebKit·Chromium 모두) 조용히 넘어가지 않고 복사 단축키를 알린다.
 */

type CopiedWindow = Window & { __copied: string[] };

const copied = (page: Page) => page.evaluate(() => (window as unknown as CopiedWindow).__copied);

function setCopyOnSelect(page: Page, on: boolean): Promise<void> {
  return page.evaluate(`import("/src/store/preferences.ts").then((m) => m.usePreferences.getState().setCopyOnSelect(${on}))`);
}

test("켜면 마우스로 고른 글을 뗄 때 복사하고, 찾기·오른쪽 클릭·꺼진 설정은 복사하지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const sessionId: string = await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).find((pane) => pane.sessionId).sessionId)`);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.evaluate(() => {
    (window as unknown as CopiedWindow).__copied = [];
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: async (text: string) => { (window as unknown as CopiedWindow).__copied.push(text); },
    });
  });
  // 화면을 비우고 맨 위 왼쪽에 알려진 글을 쓴다.
  await page.evaluate(({ sessionId }) => {
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(
      sessionId, new TextEncoder().encode("\x1b[2J\x1b[Halpha-word beta gamma\r\n"));
  }, { sessionId });
  const box = (await page.locator(".terminal-view .xterm-screen").first().boundingBox())!;
  const firstCell = { x: box.x + 3, y: box.y + 5 };

  // 꺼져 있으면(기본) 두 번 눌러 골라도 복사하지 않는다.
  await page.mouse.dblclick(firstCell.x, firstCell.y);
  await page.waitForTimeout(200);
  expect(await copied(page)).toEqual([]);

  await setCopyOnSelect(page, true);
  // 두 번 누르기 = 단어. 출력이 화면에 닿을 때까지 다시 누른다(캔버스라 DOM 글자가 없다).
  await expect(async () => {
    await page.mouse.dblclick(firstCell.x, firstCell.y);
    expect(await copied(page)).toContain("alpha-word");
  }).toPass();

  // 출력 오른쪽의 빈 셀만 선택해도 직전에 복사한 단어가 지워지지 않는다.
  const afterWord = await copied(page);
  await page.mouse.move(box.x + box.width * 0.6, firstCell.y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.8, firstCell.y, { steps: 4 });
  await page.mouse.up();
  expect(await copied(page)).toEqual(afterWord);

  // 왼쪽 버튼으로 선택한 채 휠 버튼을 눌렀다 떼도 왼쪽 버튼을 놓을 때만 복사한다.
  await page.mouse.move(firstCell.x, firstCell.y);
  await page.mouse.down();
  await page.mouse.move(box.x + 240, firstCell.y, { steps: 4 });
  await page.mouse.down({ button: "middle" });
  await page.mouse.up({ button: "middle" });
  expect(await copied(page)).toEqual(afterWord);
  await page.mouse.up();
  expect(await copied(page)).toEqual([...afterWord, "alpha-word beta gamma"]);

  // 끌다가 터미널 밖(아래 상태 줄)에서 떼도 복사한다.
  const before = (await copied(page)).length;
  await page.mouse.move(firstCell.x, firstCell.y);
  await page.mouse.down();
  await page.mouse.move(box.x + 160, firstCell.y, { steps: 4 });
  await page.mouse.move(box.x + 160, 695, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await copied(page)).length).toBe(before + 1);
  expect((await copied(page)).at(-1)).toMatch(/^alpha-word beta gamma/);

  // 찾기가 일치 항목을 고르는 것과 오른쪽 클릭의 단어 선택은 복사하지 않는다.
  const count = (await copied(page)).length;
  await page.keyboard.press(darwin ? "Meta+f" : "Control+Shift+f");
  const input = page.locator(".search-dialog .palette-input");
  await input.fill("gamma");
  await input.press("Enter");
  // Linux의 Chromium은 위의 가운데 버튼 클릭으로 고른 글을 붙여넣어 하나 더 있다.
  await expect(page.locator('.search-dialog [role="status"]')).toHaveText(/^(1개 중 1|2개 중 2)번째$/);
  await page.keyboard.press("Escape");
  await page.mouse.click(firstCell.x, firstCell.y, { button: "right" });
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  expect((await copied(page)).length).toBe(count);
});

test("웹뷰가 클립보드 쓰기를 거절하면 토스트로 알리고 지금 복사 단축키를 알려 준다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const sessionId: string = await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).find((pane) => pane.sessionId).sessionId)`);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  // 누른 채 5초가 넘으면 엔진이 내는 거절과 같은 것.
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: () => Promise.reject(new DOMException("The request is not allowed", "NotAllowedError")),
    });
  });
  await setCopyOnSelect(page, true);
  await page.evaluate(({ sessionId }) => {
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(
      sessionId, new TextEncoder().encode("\x1b[2J\x1b[Halpha-word beta gamma\r\n"));
  }, { sessionId });
  const box = (await page.locator(".terminal-view .xterm-screen").first().boundingBox())!;
  const toast = page.locator(".toast");
  await expect(async () => {
    await page.mouse.dblclick(box.x + 3, box.y + 5);
    await expect(toast).toBeVisible({ timeout: 500 });
  }).toPass();
  await expect(toast).toHaveText(`선택한 글을 복사하지 못했습니다(누른 채 5초가 넘으면 웹뷰가 클립보드를 막습니다). 선택은 남아 있으니 ${darwin ? "⌘C" : "Ctrl+Shift+C"}로 복사하세요.`);
});

test("창 높이를 줄여도 키보드로 선택한 한 줄의 텍스트를 그대로 복사한다", async ({ page }) => {
  await prepare(page);
  const input = page.locator('.pane-body[data-phase="live"] .xterm-helper-textarea:not(.terminal-zoom-preview *)');
  await expect(input).toBeFocused();
  await page.evaluate(() => {
    (window as unknown as CopiedWindow).__copied = [];
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: async (text: string) => { (window as unknown as CopiedWindow).__copied.push(text); },
    });
  });
  const darwin = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.type("copytest");
  await page.keyboard.press(darwin ? "Meta+f" : "Control+Shift+f");
  await expect(page.locator(".search-dialog .palette-input")).toBeFocused();
  await page.keyboard.type("copytest");
  await page.keyboard.press("Enter");
  await expect(page.locator('.search-dialog [role="status"]')).toHaveText("1개 중 1번째");
  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();
  const height = () => page.locator(".terminal-pane .xterm-screen:not(.terminal-zoom-preview *)").first().evaluate(el => el.clientHeight);
  const initial = await height();
  await page.setViewportSize({ width: 1200, height: 540 });
  await expect.poll(height).toBeLessThan(initial);
  await expect(input).toBeFocused();
  await page.keyboard.press(darwin ? "Meta+c" : "Control+Shift+c");
  await expect.poll(() => copied(page), { timeout: 2000 }).toEqual(["copytest"]);
});
