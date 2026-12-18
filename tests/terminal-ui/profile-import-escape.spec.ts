import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("프로필 가져오기에서 Esc는 설정을 닫지 않고 미리보기만 취소한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    useWorkbenchStore.getState().openSettings("profiles");
  });
  const panel = page.locator(".profiles-panel");
  const opener = panel.getByRole("button", { name: "JSON 가져오기" });
  const preview = panel.getByRole("group", { name: "JSON 가져오기" });
  const replace = preview.getByRole("button", { name: "프로필 목록 교체" });
  await expect(opener).toBeVisible();
  const rows = panel.getByRole("listitem");
  const original = await rows.allTextContents();
  expect(original.length).toBeGreaterThan(0);
  for (const target of [replace, opener]) {
    const picker = page.waitForEvent("filechooser");
    await opener.press("Enter");
    await (await picker).setFiles({
      name: "empty.json", mimeType: "application/json", buffer: Buffer.from('{"version":1,"profiles":[]}'),
    });
    await expect(preview).toBeVisible();
    await target.press("Escape");
    await expect(opener).toBeFocused();
    await expect(preview).toHaveCount(0);
    expect(await rows.allTextContents()).toEqual(original);
  }
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
});
