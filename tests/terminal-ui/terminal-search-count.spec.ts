import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 터미널 검색(Cmd+F / Ctrl+Shift+F)은 다음·이전으로 옮길 때 몇 개 중 몇 번째인지 알리고, 스크롤백의 모든 일치 항목을
 * 강조한다. 예전에는 "일치 항목으로 이동했습니다"만 말해, 몇 번 더 눌러야 끝인지도 화면 어디에 또 있는지도 알 수
 * 없었다. 검색어를 바꾸거나 대화상자를 닫으면 강조는 사라진다.
 */

/** 첫 탭 터미널의 세션 id(아직 없으면 null). */
function firstSession(page: Page): Promise<string | null> {
  return page.evaluate(`Promise.all([import("/src/store/workbenchStore.ts"), import("/src/features/terminal/splitTree.ts")])
    .then(([store, tree]) => {
      const s = store.useWorkbenchStore.getState();
      if (!s.tabs[0]) return null; // The project may still be loading.
      const leaf = tree.listLeaves(s.tabs[0].root).find((leaf) => s.panes[leaf.id]?.sessionId);
      return leaf ? s.panes[leaf.id].sessionId : null;
    })`);
}

test("강조 상한을 전체 결과 수로 안내하지 않고 이전·다음 일치로 이동한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const sessionId = (await firstSession(page))!;
  const darwin = await page.evaluate(async id => {
    const text = "build marker\r\n".repeat(1200) + "output-ready\r\n";
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(id, new TextEncoder().encode(text));
    return (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin";
  }, sessionId);
  await page.keyboard.press(darwin ? "Meta+f" : "Control+Shift+f");
  const input = page.locator(".search-dialog .palette-input");
  const status = page.locator('.search-dialog [role="status"]');
  await expect(async () => {
    await input.fill("output-ready");
    await input.press("Enter");
    await expect(status).toHaveText("1개 중 1번째", { timeout: 500 });
  }).toPass();
  await input.fill("marker");
  await expect(status).toHaveText("일치 항목으로 이동했습니다.");
  // 현재 일치에는 일반 강조와 선택 강조가 한 줄에 겹친다.
  const selectedTop = () => page.locator(".xterm-find-result-decoration").evaluateAll(elements => {
    const tops = elements.map(el => el.getBoundingClientRect().top);
    return tops.find((top, i) => tops.indexOf(top) !== i);
  });
  await expect.poll(selectedTop).toBeDefined();
  const first = await selectedTop();
  await input.press("Enter");
  await expect.poll(selectedTop).toBeGreaterThan(first!);
  await expect(status).toHaveText("일치 항목으로 이동했습니다.");
  await input.press("Shift+Enter");
  await expect.poll(selectedTop).toBe(first);
  await expect(status).toHaveText("일치 항목으로 이동했습니다.");
});

test("검색이 몇 개 중 몇 번째인지 알리고 모든 일치를 강조하며, 닫으면 강조를 지운다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect.poll(() => firstSession(page)).not.toBeNull();
  const sessionId = (await firstSession(page))!;
  // 프로그램 출력처럼 여섯 줄을 흘린다 — "alpha"가 줄마다 하나.
  await page.evaluate(({ sessionId }) => {
    const text = Array.from({ length: 6 }, (_, i) => `build step ${i + 1}: alpha ok\r\n`).join("");
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(sessionId, new TextEncoder().encode(text));
  }, { sessionId });

  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+f" : "Control+Shift+f");
  const input = page.locator(".search-dialog .palette-input");
  const status = page.locator('.search-dialog [role="status"]');
  const highlights = page.locator(".xterm-find-result-decoration");
  // 강조 칸마다 [줄 위치, 테두리 색]. 지금 일치는 다른 테두리 색의 칸이 하나 더 겹친다 — addon 0.16은
  // 지금 일치용 클래스(xterm-find-active-result-decoration)를 붙이지 않아 색으로 가린다.
  const marks = () => highlights.evaluateAll((els) => els.map((el) => [Math.round(el.getBoundingClientRect().top), getComputedStyle(el).outlineColor] as const));
  await input.fill("alpha");
  // 출력이 화면에 닿을 때까지 다시 찾는다(캔버스로 그려 DOM 글자가 없다).
  await expect(async () => {
    await input.press("Enter");
    await expect(status).toHaveText(/^6개 중 \d번째$/, { timeout: 500 });
  }).toPass();
  // 처음에는 맨 아래(가장 최근) 일치에서 위로 올라간다 — 위치 문구는 그 순서를 그대로 센다.
  await expect(status).toHaveText(/^6개 중 \d번째$/);
  const first = Number(/중 (\d)번째/.exec((await status.textContent())!)![1]);
  await input.press("Enter");
  await expect(status).toHaveText(`6개 중 ${first === 6 ? 1 : first + 1}번째`);
  await input.press("Shift+Enter");
  await expect(status).toHaveText(`6개 중 ${first}번째`);
  // 결과 단추를 클릭한 뒤 검색창을 다시 누르지 않고 방향키로 되돌아간다.
  for (const [button, key, index] of [
    ["다음 결과", "ArrowUp", first === 6 ? 1 : first + 1],
    ["이전 결과", "ArrowDown", first === 1 ? 6 : first - 1],
  ] as const) {
    await page.getByRole("button", { name: button, exact: true }).click();
    await expect(status).toHaveText(`6개 중 ${index}번째`);
    await page.keyboard.press(key);
    await expect(status).toHaveText(`6개 중 ${first}번째`, { timeout: 1000 });
    await expect(input).toBeFocused();
  }
  // 여섯 줄 모두 강조되고, 그중 하나(지금 일치)만 다른 색 테두리가 겹친다.
  await expect.poll(async () => {
    const all = await marks();
    const byColor = new Map<string, number>();
    for (const [, color] of all) byColor.set(color, (byColor.get(color) ?? 0) + 1);
    return { rows: new Set(all.map(([top]) => top)).size, counts: [...byColor.values()].sort((a, b) => a - b) };
  }).toEqual({ rows: 6, counts: [1, 6] });

  // 없는 검색어는 없다고 하고, 지난 검색어의 강조는 남지 않는다.
  await input.fill("zzz-none");
  await expect(highlights).toHaveCount(0);
  await input.press("Enter");
  await expect(status).toHaveText("일치 항목이 없습니다.");

  await input.fill("alpha");
  await input.press("Enter");
  await expect(highlights).toHaveCount(7);
  await page.keyboard.press("Escape");
  await expect(page.locator(".search-dialog")).toHaveCount(0);
  await expect(highlights).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]').getByRole("textbox", { name: "터미널 입력" })).toBeFocused();
});
