import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("320px로 좁힌 관제에서 검색을 초기화하고 선택한 터미널로 이동한다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.terminal-pane:visible:has(.pane-body[data-phase="live"])');
  await expect(live).toHaveCount(1);
  const first = await live.getAttribute("data-leaf-id");
  await page.getByTestId("new-tab-button").click();
  await page.locator(".empty-actions button").first().click();
  await expect(live).not.toHaveAttribute("data-leaf-id", first!);
  await page.getByRole("button", { name: "터미널 관제", exact: true }).click();
  const dialog = page.locator('.modal[data-kind="terminal-overview"]');
  await expect(dialog.getByRole("article")).toHaveCount(2);
  await page.setViewportSize({ width: 320, height: 568 });
  await expect(dialog.getByRole("searchbox")).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => [el, document.documentElement].map(node => node.scrollWidth - node.clientWidth)))
    .toEqual([0, 0]);
  await dialog.getByRole("searchbox").fill("no-match");
  await dialog.getByRole("combobox").selectOption("live");
  await dialog.getByRole("button", { name: "검색·필터 초기화" }).click();
  await dialog.getByRole("article").first().getByRole("button").click();
  await expect(dialog).toBeHidden();
  await expect(live).toHaveAttribute("data-leaf-id", first!);
  await expect(live.getByRole("textbox", { name: "터미널 입력" })).toBeFocused();
  // 두 크기 변경이 한 프레임의 resize로 합쳐지지 않도록 넓은 화면의 처리를 기다린다.
  const resized = await page.evaluateHandle(() => ({
    done: new Promise<void>(resolve => window.addEventListener("resize", () => resolve(), { once: true })),
  }));
  await page.setViewportSize({ width: 1024, height: 768 });
  await resized.evaluate(event => event.done);
  await page.setViewportSize({ width: 320, height: 568 });
  await expect(page.locator(".mobile-home-header")).toBeVisible();
});
