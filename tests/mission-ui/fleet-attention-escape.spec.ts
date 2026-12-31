import { expect, test } from "@playwright/test";
import { prepare } from "./helpers";

// WebKit(macOS 앱)은 마우스로 누른 버튼에 초점을 주지 않는다. Chromium에서는 이 문제가 드러나지 않는다.
test.use({ browserName: "webkit" });

for (const { name, saved, inside } of [
  { name: "조치 목록을 열면" },
  { name: "조치 목록에서 미확인만을 누르면", inside: ".fleet-unreviewed-only" },
  { name: "조치 목록에서 조치 유형을 고르면", inside: '[data-reason="decision"]' },
  { name: "관심 방 조치를 열면", saved: true },
]) {
  test(`마우스로 ${name} Esc가 목록을 닫고 연 버튼에 초점을 돌린다`, async ({ page }) => {
    await prepare(page);
    await page.evaluate(async () => {
      const projects = "/src/store/workspaceStorage.ts";
      const daemon = window.__mockDaemon!;
      daemon.reset();
      await daemon.seedMission({ title: "결정할 작업" });
      const { items } = await daemon.client.missionList({ archived: false, cursor: null, limit: 50 });
      const rows = items.map(m => ({ ...m, open_decision_count: 1 }));
      daemon.client.missionList = async query => ({ items: query.archived ? [] : rows, next_cursor: null });
      localStorage.setItem("iyagi.fleet.roomViews.v1." + (await import(projects)).loadedProjectId(),
        JSON.stringify([{ id: "view", name: "관심", rooms: rows.map(m => m.id), zoom: 100, side: 1 }]));
    });
    await page.getByTestId("mission-fleet-button").click();
    const toggle = page.locator(saved ? ".fleet-saved-attention" : ".fleet-attention-toggle:not(.fleet-saved-attention)");
    const list = page.locator(".fleet-attention-list");
    await toggle.click();
    await expect(list).toBeVisible();
    if (inside) await list.locator(inside).click();
    await page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(toggle).toBeFocused();
    await expect(page.locator("[data-space-id]")).toHaveCount(1);
  });
}
