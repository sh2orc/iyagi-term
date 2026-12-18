import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("좁은 화면에서 지원 사유의 마지막 열까지 이동해도 플랫폼 이름을 함께 읽는다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openSettings("compatibility");
  });
  const table = page.getByRole("table", { name: "플랫폼별 자원 적용 범위" });
  await expect(table).toContainText("현재 실행");
  await page.setViewportSize({ width: 320, height: 568 });
  const toggle = page.getByRole("button", { name: "지원 사유와 출처" });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const row = table.locator("tbody tr").first();
  const last = row.locator("td").last();
  await row.evaluate(el => el.scrollIntoView({ block: "center" }));
  const reason = last.locator(".muted");
  await expect(reason).toBeVisible();
  expect(await reason.evaluate(el => el.clientWidth / parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(8);
  await table.locator("..").evaluate(el => { el.scrollLeft = el.scrollWidth; });
  await expect(row.getByRole("rowheader")).toBeInViewport({ ratio: 1, timeout: 1000 });
  await expect(last).toBeInViewport({ ratio: 1 });
  expect(await row.evaluate(el => el.firstElementChild!.getBoundingClientRect().right <=
    el.lastElementChild!.getBoundingClientRect().left)).toBe(true);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});
