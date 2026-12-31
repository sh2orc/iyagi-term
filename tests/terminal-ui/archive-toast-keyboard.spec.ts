import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const key of ["Enter", "Space"]) {
  test(`보관 토스트에서 Tab으로 닫기로 이동해 ${key}로 닫으면 진입 전 초점이 복원된다`, async ({ page, browserName }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const origin = page.getByTestId("new-tab-button");
    await origin.focus();
    await page.evaluate(async () => {
      const path = "/src/features/missions/ArchiveUndoToast.tsx";
      (await import(path)).showArchiveUndoToast({ missionId: "archived", title: "보관한 작업" });
    });
    const toast = page.getByTestId("archive-undo-toast");
    await expect(toast).toBeVisible();
    await expect(origin).toBeFocused();
    await page.getByTestId("archive-undo").focus();
    await page.keyboard.press(browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab");
    await expect(toast.getByRole("button", { name: "닫기" })).toBeFocused({ timeout: 1500 });
    await page.keyboard.press(key);
    await expect(toast).toHaveCount(0);
    await expect(origin).toBeFocused({ timeout: 1500 });
  });
}

test("연달아 보관한 묶음의 알림은 겹치지 않고, 하나를 더블클릭으로 닫아도 그 자리에 내려온 알림은 남는다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const path = "/src/features/missions/ArchiveUndoToast.tsx";
    const { showBatchArchiveUndoToast } = await import(path);
    for (const title of ["먼저 보관", "나중 보관"]) showBatchArchiveUndoToast([{ id: title, title }]);
  });
  const [first, second] = ["먼저 보관", "나중 보관"].map(name => page.getByRole("group", { name }));
  await expect(second).toBeVisible();
  // 창을 벗어난 동안에는 시간을 세지 않는다. 느린 기계에서 확인하는 도중에 만료되지 않게 한다.
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  const [above, below] = [(await first.boundingBox())!, (await second.boundingBox())!];
  expect(above.y + above.height).toBeLessThanOrEqual(below.y);

  const close = (await second.getByRole("button", { name: "닫기" }).boundingBox())!;
  const [x, y] = [close.x + close.width / 2, close.y + close.height / 2];
  await page.mouse.click(x, y);
  await expect(second).toHaveCount(0);
  const left = first.getByRole("button", { name: "닫기" });
  expect(await left.evaluate((button, [x, y]) => document.elementFromPoint(x, y) === button, [x, y])).toBe(true);
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  // 닫은 알림은 다음 타이머에 지워진다. 지워지기 전에 확인해 통과하지 않게 한다.
  await page.evaluate(() => new Promise(done => setTimeout(done)));
  await expect(first).toBeVisible();
  await page.mouse.click(x, y);
  await expect(first).toHaveCount(0);
});
