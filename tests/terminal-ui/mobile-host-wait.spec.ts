import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";

// The phone has no AI mission screen, so the host card says why mission work is
// waiting for the host (host.info `mission_wait_v1`), in the desktop team list's words.
test("phone: a host card names why AI work is waiting for the host", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
    localStorage.setItem("iyagi.shellprofiles.v1", JSON.stringify({ state: { custom: [], defaultProfileId: "powershell" }, version: 0 }));
  });
  await page.goto("/");
  const card = page.locator(".mobile-host-card").first();
  await expect(card.locator("button.primary")).toBeVisible();
  const wait = card.getByTestId("mobile-host-wait");
  await expect(wait).toHaveCount(0);

  // Two running agents fill the mock host; a third task is ready and held.
  const active = await page.evaluate(async () => {
    const api = window.__mockDaemon!;
    const missionId = await api.seedMission({ agents: 2 });
    await api.addAgents(missionId, 1, "ready");
    const info = await (api.client as MockDaemonClient).hostInfo() as { mission_wait_v1?: { active: number } };
    // The home screen reloads its hosts when the app returns to the foreground.
    document.dispatchEvent(new Event("visibilitychange"));
    return info.mission_wait_v1?.active ?? 0;
  });
  expect(active).toBeGreaterThanOrEqual(2);
  await expect(wait).toHaveText(`AI 작업 · 대기: 관리 작업 ${active}개가 실행 중입니다.`);

  // The line stays inside the card at phone width.
  const boxes = await page.evaluate(() => {
    const card = document.querySelector(".mobile-host-card")!.getBoundingClientRect();
    const line = document.querySelector("[data-testid='mobile-host-wait']")!.getBoundingClientRect();
    return { cardLeft: card.left, cardRight: card.right, lineLeft: line.left, lineRight: line.right, scroll: document.documentElement.scrollWidth, width: document.documentElement.clientWidth };
  });
  expect(boxes.lineLeft).toBeGreaterThanOrEqual(boxes.cardLeft);
  expect(boxes.lineRight).toBeLessThanOrEqual(boxes.cardRight);
  expect(boxes.scroll).toBeLessThanOrEqual(boxes.width);
});
