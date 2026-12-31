import { expect, test } from "@playwright/test";
import { prepare } from "./helpers";

// 가로로 넓고 키가 낮은 창(가로 휴대폰·작은 창)에서 상세를 위아래로 쌓으면 상세(최소 265px)가
// 대화상자를 채워 목록이 위로 밀려났다(844×390에서 선택한 방 8%·카드와 칸 0%만 보임). 상세 옆에 두어야 한다.
const views = [
  { name: "3D 공간", item: "[data-space-id]", selected: '[aria-expanded="true"]' },
  { name: "작업별", item: ".fleet-card", selected: '[aria-expanded="true"]' },
  { name: "그룹별", item: "[data-group-mission]", selected: '[aria-current="true"]', other: true },
  { name: "상태별", item: "[data-map-id]", selected: '[aria-current="true"]', other: true },
  { name: "저장소별", item: "[data-map-id]", selected: '[aria-current="true"]', other: true },
];
for (const view of views) for (const size of [{ width: 844, height: 390 }, { width: 740, height: 360 }]) {
  test(`${size.width}×${size.height} ${view.name}에서 상세를 열어도 선택한 항목과 상세가 함께 보인다`, async ({ page }) => {
    // 상세가 미끄러져 들어오는 동안 단추를 누르면 Playwright가 페이지를 강제로 가운데로 옮겨 선택한 항목이 밀려난다.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await prepare(page);
    await page.evaluate(async () => {
      const daemon = window.__mockDaemon!;
      daemon.reset();
      for (let i = 1; i <= 7; i++) await daemon.seedMission({ title: `방 ${i}`, agents: 2 });
    });
    const list = page.getByTestId("mission-list");
    await page.getByTestId("mission-list-button").press("Enter");
    const fleet = page.getByTestId("toggle-fleet");
    if (await fleet.getAttribute("aria-pressed") !== "true") await fleet.press("Enter");
    if (view.other) await list.locator(".fleet-other-views > summary").click();
    const switcher = list.getByRole("button", { name: view.name, exact: true });
    if (await switcher.getAttribute("aria-pressed") !== "true") await switcher.click();
    // 데스크톱 크기에서 준비한 뒤 줄인다. 600px 이하에서 대화상자가 없으면 모바일 홈이 열린다.
    await page.setViewportSize(size);
    const items = list.locator(view.item);
    await items.nth(4).focus();
    await page.keyboard.press("Enter");
    const inspector = list.locator(".fleet-inspector");
    const selected = list.locator(view.item + view.selected);
    await expect(inspector).toBeFocused();
    await expect(selected).toBeInViewport({ ratio: 0.95 });
    await expect(inspector).toBeInViewport({ ratio: 0.9 });

    const before = await selected.evaluate(el => el.outerHTML);
    await inspector.getByRole("button", { name: "다음 작업", exact: true }).click();
    await expect.poll(() => selected.evaluate(el => el.outerHTML)).not.toBe(before);
    await expect(selected).toBeInViewport({ ratio: 0.95 });
  });
}
