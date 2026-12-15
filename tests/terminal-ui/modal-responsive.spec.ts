import { expect, test } from "@playwright/test";

for (const kind of ["search", "close-panes"] as const) {
  test(`320px 화면에서 ${kind} 대화상자가 뷰포트 안에 들어온다`, async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.addInitScript(() => {
      localStorage.setItem("iyagi.shellprofiles.v1", JSON.stringify({ state: { custom: [], defaultProfileId: "powershell" }, version: 0 }));
      localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
    });
    await page.goto("/");
    await expect(page.getByTestId("new-tab-button")).toBeVisible({ timeout: 20_000 });
    await page.evaluate(async () => {
      const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
      useWorkbenchStore.getState().setPage("automation");
    });
    await expect(page.locator(".automation-page")).toBeVisible({ timeout: 20_000 });
    await page.setViewportSize({ width: 320, height: 568 });
    await page.evaluate((kind) => {
      const modal = kind === "search" ? { kind: "search" as const } : { kind: "close-panes" as const, leafIds: ["pane"] };
      import("/src/store/workbenchStore.ts").then(({ useWorkbenchStore }) => {
        useWorkbenchStore.getState().openModal(modal);
      });
    }, kind);
    const dialog = page.locator('[role="dialog"]');
    await expect(dialog).toBeVisible();
    const bounds = await dialog.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  });
}
