import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 창 제목(보고 있는 터미널·에이전트·작업 표시)이 네이티브 창에도 간다. Tauri 2는 document.title을 창에 옮기지 않아
 * 타이틀바·Window 메뉴·Alt+Tab에는 늘 "IYAGI Terminal"만 보였다. 앱이 뜬 뒤 Tauri 내부 객체를 흉내 내, 실제
 * @tauri-apps/api가 만드는 IPC 호출(plugin:window|set_title — capabilities의 core:window:allow-set-title)을 본다.
 */

type FakeTauriWindow = Window & { __titles: Array<{ label: string; value: string }> };

const titles = (page: Page) => page.evaluate(() => (window as unknown as FakeTauriWindow).__titles);

test("포커스한 터미널의 제목이 바뀌면 네이티브 창 제목도 같은 값으로 바뀐다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const sessionId: string = await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).find((pane) => pane.sessionId).sessionId)`);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.evaluate(() => {
    const w = window as unknown as FakeTauriWindow & { __TAURI_INTERNALS__: unknown };
    w.__titles = [];
    w.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
      invoke: (cmd: string, args: { label: string; value: string }) => {
        if (cmd === "plugin:window|set_title") w.__titles.push(args);
        return Promise.resolve(null);
      },
    };
  });

  // 프로그램이 OSC 0으로 제목을 바꾼다.
  await page.evaluate(({ sessionId }) => {
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(sessionId, new TextEncoder().encode("\x1b]0;build-watch\x07"));
  }, { sessionId });
  await expect(page).toHaveTitle(/^build-watch — IYAGI Terminal$/);
  await expect.poll(async () => (await titles(page)).at(-1)).toEqual({ label: "main", value: "build-watch — IYAGI Terminal" });

  // 창을 나눠 초점이 새 터미널로 가면 창 제목도 따라간다 — 마지막으로 보낸 값이 지금 제목이다.
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator(".terminal-pane")).toHaveCount(2);
  await expect(page).not.toHaveTitle(/build-watch/);
  const now = await page.title();
  await expect.poll(async () => (await titles(page)).at(-1)?.value).toBe(now);
});
