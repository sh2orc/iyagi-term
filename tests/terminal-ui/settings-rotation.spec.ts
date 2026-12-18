import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ isMobile: true, hasTouch: true });

test("좁은 설정 화면에서 검색어와 화살표로 선택한 결과가 함께 보인다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const nav = page.locator(".settings-nav");
  const search = nav.getByRole("combobox");
  for (const [width, height] of [[320, 480], [360, 400], [375, 480]]) {
    await page.setViewportSize({ width, height });
    await search.fill("a");
    for (const key of ["", "ArrowDown", "ArrowUp"]) {
      if (key) await search.press(key);
      const selected = nav.getByRole("option", { selected: true });
      await expect(search).toBeInViewport({ ratio: 1 });
      await expect(selected).toBeInViewport({ ratio: 1 });
      const box = await search.boundingBox();
      expect((await selected.boundingBox())!.y).toBeGreaterThanOrEqual(box!.y + box!.height - 1);
    }
    await search.clear();
  }
});

test("설정을 가로로 돌린 뒤에도 검색창이 그룹 이름과 설명을 가리지 않고 탭할 수 있다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openSettings("general");
  });
  const nav = page.locator(".settings-nav");
  const group = nav.getByRole("button", { name: /^자원 관리/ });
  await expect(group).toBeVisible();
  for (const [width, height] of [[320, 568], [568, 320], [480, 320], [460, 320], [320, 400], [600, 375], [320, 568]]) {
    await page.setViewportSize({ width, height });
    await group.evaluate(el => el.scrollIntoView({ block: "center" }));
    const layout = await group.evaluate(el => {
      const nav = el.closest("nav")!;
      const search = nav.querySelector("input")!.getBoundingClientRect();
      const row = el.getBoundingClientRect();
      const content = document.querySelector(".settings-content")!;
      return {
        above: row.top - Math.max(search.bottom, nav.getBoundingClientRect().top),
        below: nav.getBoundingClientRect().bottom - row.bottom,
        overflow: content.scrollWidth - content.clientWidth,
      };
    });
    expect(layout.above, `${width}px 검색창과 그룹 겹침`).toBeGreaterThanOrEqual(-1);
    expect(layout.below, `${width}px 그룹 하단 잘림`).toBeGreaterThanOrEqual(-1);
    expect(layout.overflow, `${width}px 본문 가로 넘침`).toBeLessThanOrEqual(1);
    await group.locator("span").tap();
    await expect(group).toHaveAttribute("aria-current", "page");
  }
});
