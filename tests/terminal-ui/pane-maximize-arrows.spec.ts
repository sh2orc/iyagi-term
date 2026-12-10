import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 창 최대화 중의 창 사이 이동(Cmd+화살표 / Ctrl+Shift+화살표): 예전에는 다른 창이 화면에서 빠져 있어 아무 일도
 * 하지 않았다 — 옆 창으로 가려면 "모두 보기"를 누르고 다시 화살표를 눌러야 했다. 이제 원래 배치의 이웃으로 가며
 * 최대화를 푼다. 그 방향에 창이 없으면 최대화를 그대로 둔다.
 */

type RecordWindow = Window & { __typed: Array<[string, string]> };

async function record(page: Page): Promise<void> {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as {
      sessionInput: (params: { session_id: string; data_b64: string }) => Promise<unknown>;
    };
    const w = window as unknown as RecordWindow;
    w.__typed = [];
    const input = client.sessionInput.bind(client);
    client.sessionInput = async (params) => {
      const bytes = Uint8Array.from(atob(params.data_b64), (char) => char.charCodeAt(0));
      w.__typed.push([params.session_id, new TextDecoder().decode(bytes)]);
      return input(params);
    };
  });
}

const typedInto = (page: Page): Promise<Array<[string, string]>> => page.evaluate(() => (window as unknown as RecordWindow).__typed);
const focusedLeaf = (page: Page): Promise<string | null> =>
  page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea")
    ? document.activeElement.closest("[data-leaf-id]")?.getAttribute("data-leaf-id") ?? null
    : null);
const sessionOf = (page: Page, leafId: string): Promise<string | null> =>
  page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().panes[${JSON.stringify(leafId)}]?.sessionId ?? null)`);

test("최대화한 창에서 창 이동 조합을 누르면 원래 배치의 이웃 창으로 가며 최대화가 풀린다", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 720 });
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const mod = darwin ? "Meta" : "Control";
  const arrow = (key: "ArrowLeft" | "ArrowRight") => page.keyboard.press(darwin ? `Meta+${key}` : `Control+Shift+${key}`);
  const live = page.locator('.terminal-pane:has(.pane-body[data-phase="live"])');
  await expect(live).toHaveCount(1);
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(live).toHaveCount(2);
  const panes = page.locator(".terminal-pane");
  const [left, right] = await Promise.all([0, 1].map((i) => panes.nth(i).getAttribute("data-leaf-id")));
  const leftSession = await sessionOf(page, left!);
  await record(page);

  // 분할로 생긴 오른쪽 창(초점)을 최대화한다.
  await page.keyboard.press(`${mod}+Shift+Enter`);
  await expect(panes).toHaveCount(1);
  await expect.poll(() => focusedLeaf(page)).toBe(right);

  // 오른쪽에는 창이 없다 — 최대화도 초점도 그대로.
  await arrow("ArrowRight");
  await page.waitForTimeout(200);
  await expect(panes).toHaveCount(1);
  await expect(panes.first()).toHaveAttribute("data-leaf-id", right!);

  // 왼쪽 창으로 가며 최대화가 풀리고, 키보드는 그 창의 터미널로 간다. 조합은 터미널에 가지 않는다.
  await arrow("ArrowLeft");
  await expect(panes).toHaveCount(2);
  await expect(page.locator(".pane-show-all")).toHaveCount(0);
  await expect.poll(() => focusedLeaf(page)).toBe(left);
  await page.keyboard.type("x");
  await expect.poll(() => typedInto(page)).toEqual([[leftSession, "x"]]);
});
