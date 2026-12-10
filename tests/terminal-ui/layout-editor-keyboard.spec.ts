import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 배치 편집 화면(⇧⌘G)의 터미널 블록과 오른쪽 "배치됨" 항목은 끌거나 두 번 누르는 것으로만 다룰 수
 * 있어, Tab으로는 건너뛰어졌다(키보드로는 이 화면에서 터미널 하나 열 수 없었다). 이제 Tab으로 골라
 * Enter로 그 터미널로 가고, 배치됨 항목을 고르면 보드에서 그 블록을 짚는다.
 */

/** 그 탭 터미널의 leaf id(아직 세션이 없으면 null). */
function tabLeaf(page: Page, index: number): Promise<string | null> {
  return page.evaluate(`Promise.all([import("/src/store/workbenchStore.ts"), import("/src/features/terminal/splitTree.ts")])
    .then(([store, tree]) => {
      const s = store.useWorkbenchStore.getState();
      const leaf = tree.listLeaves(s.tabs[${index}].root).find((leaf) => s.panes[leaf.id]?.sessionId);
      return leaf ? leaf.id : null;
    })`);
}

const focusedLeaf = (page: Page) =>
  page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().focusedLeafId)`);

/** Tab을 눌러 그 요소에 초점이 갈 때까지(최대 limit번) — 닿았는가. */
async function tabTo(page: Page, selector: string, limit = 20): Promise<boolean> {
  for (let i = 0; i < limit; i += 1) {
    await page.keyboard.press("Tab");
    if (await page.evaluate((s) => document.activeElement?.matches(s) ?? false, selector)) return true;
  }
  return false;
}

test("배치 편집의 블록·배치됨 항목을 Tab으로 골라 Enter로 그 터미널로 간다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const layoutKey = darwin ? "Meta+Shift+g" : "Control+Shift+g";
  const tabs = page.getByRole("tab");
  // 두 번째 탭에도 터미널을 연다(새 탭은 비어 있다) — 보고 있는 탭은 두 번째다.
  await page.getByTestId("new-tab-button").click();
  await page.getByRole("button", { name: "새 터미널", exact: true }).click();
  await expect(tabs).toHaveCount(2);
  await expect.poll(async () => Boolean((await tabLeaf(page, 0)) && (await tabLeaf(page, 1)))).toBe(true);
  const [first, second] = [(await tabLeaf(page, 0))!, (await tabLeaf(page, 1))!];
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");

  // 보드: 첫 탭의 블록까지 Tab으로 가서 Enter — 그 탭의 그 터미널로 돌아간다.
  await page.keyboard.press(layoutKey);
  const block = page.locator(`[data-layout-leaf-id="${first}"]`);
  await expect(block).toBeVisible();
  expect(await tabTo(page, `[data-layout-leaf-id="${first}"]`)).toBe(true);
  await expect(block).toHaveAttribute("role", "button");
  // 초점이 보인다(테두리 안쪽 2px 강조색 윤곽선).
  expect(await block.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("solid");
  await page.keyboard.press("Enter");
  await expect(block).toHaveCount(0);
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => focusedLeaf(page)).toBe(first);

  // 목록: 두 번째 탭 터미널의 배치됨 항목을 고르면 보드에서 그 블록을 짚고, Enter로 그리로 간다.
  await page.keyboard.press(layoutKey);
  await expect(page.locator(`[data-layout-leaf-id="${second}"]`)).toBeVisible();
  expect(await tabTo(page, `[data-layout-roster-leaf="${second}"]`)).toBe(true);
  await expect(page.locator(`[data-layout-leaf-id="${second}"]`)).toHaveClass(/\bhighlighted\b/);
  await page.keyboard.press("Enter");
  await expect(page.locator(".layout-editor-page")).toHaveCount(0);
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => focusedLeaf(page)).toBe(second);
});

test("배치 편집 목록에서 실패한 터미널을 상태 라벨로 찾는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const leaf = (await tabLeaf(page, 0))!;
  await page.evaluate(async (leafId) => {
    const store = await import("/src/store/workbenchStore.ts");
    store.useWorkbenchStore.getState().panePhase(leafId, "failed", "injected failure");
  }, leaf);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(darwin ? "Meta+Shift+g" : "Control+Shift+g");
  const item = page.locator(`[data-layout-roster-leaf="${leaf}"]`);
  await expect(item.locator(".layout-roster-state")).toHaveText("실패");
  await page.getByRole("searchbox", { name: "이름, 경로, 그룹 또는 상태로 검색" }).fill("실패");
  await expect(item).toBeVisible();
  await expect(page.locator(".layout-roster-item")).toHaveCount(1);
  await item.press("Enter");
  await expect(page.locator(".layout-editor-page")).toHaveCount(0);
  await expect.poll(() => focusedLeaf(page)).toBe(leaf);
});
