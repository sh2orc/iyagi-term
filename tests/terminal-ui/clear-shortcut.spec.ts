import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * Cmd+Shift+K(Windows/Linux Ctrl+Shift+K)로 초점 창의 화면과 스크롤백을 지운다. 조합은 셸에 가지 않고, 지운 뒤의 출력은 그대로 쌓인다.
 * 지우기 전에 찾아 본 뒤 곧바로 다시 찾아도 지운 줄은 나오지 않는다(검색 addon의 15초 줄 캐시를 버린다).
 */

type TypedWindow = Window & { __typed: string[] };

function firstSession(page: Page): Promise<string | null> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const s = m.useWorkbenchStore.getState();
    return Object.values(s.panes).find((pane) => pane.sessionId)?.sessionId ?? null;
  })`);
}

async function emit(page: Page, sessionId: string, text: string): Promise<void> {
  await page.evaluate(({ sessionId, text }) => {
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(sessionId, new TextEncoder().encode(text));
  }, { sessionId, text });
}

test("화면을 지우면 이전 출력의 전체 선택이 해제되고 복사가 비활성화된다", async ({ page }) => {
  await prepare(page);
  const pane = page.locator('.pane-body[data-phase="live"]');
  await expect(pane).toBeVisible();
  await emit(page, (await firstSession(page))!, "old output\r\nprompt> ");
  // 우클릭의 단어 선택이 검사 대상인 기존 선택을 바꾸지 않게 한다.
  const openMenu = () => page.locator(".pane-header .pane-title").click({ button: "right" });
  const menu = page.getByRole("menu");
  const copy = menu.locator('[data-id="copy"]');
  await openMenu();
  await menu.locator('[data-id="select-all"]').click();
  await openMenu();
  await expect(copy).toBeEnabled();
  await menu.locator('[data-id="clear"]').click();
  await openMenu();
  await expect(copy).toBeDisabled();
});

test("Cmd+Shift+K는 초점 창의 스크롤백을 지우고 셸에는 아무것도 보내지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const sessionId = (await firstSession(page))!;
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as {
      sessionInput: (params: { data_b64: string }) => Promise<unknown>;
    };
    const original = client.sessionInput.bind(client);
    (window as unknown as TypedWindow).__typed = [];
    client.sessionInput = async (params) => {
      (window as unknown as TypedWindow).__typed.push(atob(params.data_b64));
      return original(params);
    };
  });
  await emit(page, sessionId, Array.from({ length: 80 }, (_, i) => `build step ${i}: alpha ok\r\n`).join(""));

  const find = darwin ? "Meta+f" : "Control+Shift+f";
  const input = page.locator(".search-dialog .palette-input");
  const status = page.locator('.search-dialog [role="status"]');
  /** Cmd+F로 "alpha"를 찾고 상태 문구가 기대와 맞을 때까지 다시 찾은 뒤 닫는다. */
  const searchAlpha = async (expected: RegExp | string) => {
    await page.locator(".terminal-view").first().click();
    await page.keyboard.press(find);
    await input.fill("alpha");
    await expect(async () => {
      await input.press("Enter");
      await expect(status).toHaveText(expected, { timeout: 500 });
    }).toPass();
    await page.keyboard.press("Escape");
    await expect(input).toHaveCount(0);
  };
  await searchAlpha(/^80개 중 \d+번째$/);

  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+Shift+k" : "Control+Shift+k");
  await searchAlpha("일치 항목이 없습니다.");
  expect(await page.evaluate(() => (window as unknown as TypedWindow).__typed)).toEqual([]);

  // 지운 뒤의 출력은 그대로 쌓인다.
  await emit(page, sessionId, "after clear: alpha\r\n");
  await searchAlpha("1개 중 1번째");
});
