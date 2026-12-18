import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ hasTouch: true });

test("320px에서 CLI 권한 라벨을 터치하면 해당 CLI만 변경되고 다시 열어도 유지된다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openSettings("integrations");
  });
  const claude = page.getByRole("checkbox", { name: "Claude 완전 자율 권한" });
  const codex = page.getByRole("checkbox", { name: "Codex 완전 자율 권한" });
  await expect(claude).toBeChecked();
  await expect(codex).toBeChecked();
  await page.setViewportSize({ width: 320, height: 568 });
  const label = page.locator("label").filter({ has: codex });
  await label.scrollIntoViewIfNeeded();
  const box = (await label.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  await page.touchscreen.tap(box.x + 12, box.y + 2);
  await expect(codex).not.toBeChecked();
  await expect(claude).toBeChecked();
  await page.reload();
  await expect(codex).toBeVisible();
  await expect(codex).not.toBeChecked();
  await expect(claude).toBeChecked();
  await label.tap();
  await expect(codex).toBeChecked();
});
