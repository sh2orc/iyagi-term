import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ hasTouch: true });

test("narrow maximized pane keeps its controls reachable alongside resource usage", async ({ page }) => {
  await prepare(page);
  const panes = page.locator(".terminal-pane");
  await expect(panes).toHaveCount(1);
  await page.locator(".shell-picker > button.primary").first().click();
  await expect(panes).toHaveCount(2);
  await panes.last().locator(".pane-menu").click();
  await page.getByRole("menuitem", { name: "창 최대화" }).click();
  await expect(panes).toHaveCount(1);

  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    const leafId = state.focusedLeafId!;
    useWorkbenchStore.setState({
      panes: { ...state.panes, [leafId]: { ...state.panes[leafId], usage: { cpuCores: 1.2, residentBytes: 1024 ** 3 } } },
    });
  });
  const header = panes.first().locator(".pane-header");
  await header.evaluate((element) => { element.style.width = "240px"; element.style.boxSizing = "border-box"; });
  await expect(header.locator(".pane-usage")).toHaveCount(1);
  const headerBox = await header.boundingBox();
  expect(headerBox).not.toBeNull();
  for (const selector of [".pane-show-all", ".pane-menu", ".pane-close"]) {
    const button = header.locator(selector);
    const box = await button.boundingBox();
    expect(box, selector).not.toBeNull();
    expect(box!.width, selector).toBeGreaterThanOrEqual(24);
    expect(box!.height, selector).toBeGreaterThanOrEqual(24);
    expect(box!.x + box!.width, selector).toBeLessThanOrEqual(headerBox!.x + headerBox!.width);
  }

  await header.locator(".pane-show-all").tap();
  await expect(panes).toHaveCount(2);
});
