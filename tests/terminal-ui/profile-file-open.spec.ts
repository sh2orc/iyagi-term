import { expect, test, type Locator } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("긴 JSON 파일을 열면 파일명과 교체 안내가 미리보기와 완료 영역 안에 표시된다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    useWorkbenchStore.getState().openSettings("profiles");
  });
  const panel = page.locator(".profiles-panel");
  const picker = page.waitForEvent("filechooser");
  await panel.getByRole("button", { name: "JSON 가져오기" }).click();
  const name = "W".repeat(180) + ".json";
  await (await picker).setFiles({
    name, mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ version: 1, profiles: [] })),
  });
  const checkNotice = async (notice: Locator) => {
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(name);
    expect(await notice.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  };
  const preview = panel.getByRole("group", { name: "JSON 가져오기" });
  await checkNotice(preview.getByRole("status"));
  await preview.getByRole("button", { name: "프로필 목록 교체" }).click();
  await checkNotice(panel.getByTestId("profile-import-applied"));
});
