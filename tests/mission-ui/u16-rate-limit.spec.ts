import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare, seedAndOpen } from "./helpers";

async function openRateLimitDetail(page: Page, layout: "700" | "zoom200", height = 900) {
  await page.setViewportSize({ width: layout === "700" ? 700 : 1440, height });
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 1 });
  await page.evaluate(async missionId => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const snapshot = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    const task = snapshot.entities.flatMap(e => e.kind === "task" ? [e.value] : [])[0];
    const run = snapshot.entities.flatMap(e => e.kind === "run" ? [e.value] : [])[0];
    client.seedMissionEntities(missionId, [
      { kind: "task", value: { ...task, state: "blocked", active_run_id: null, blocked_code: "provider_rate_limited", dispatch_after_unix_ms: String(Date.UTC(2026, 8, 16, 10, 30)) } },
      { kind: "run", value: { ...run, state: "succeeded", ended_at: new Date().toISOString() } },
    ]);
  }, id);
  if (layout === "zoom200") await page.evaluate(() => { document.body.style.zoom = "2"; });
  await page.getByTestId("toggle-detail").click();
  await expect(page.getByTestId("team-row-extra").getByText(/^한도 대기 · .+ 해제 예정$/)).toBeVisible();
  await page.getByTestId("team-row").first().click();
  const notice = page.getByTestId("rate-limit-notice");
  await expect(notice).toContainText("알려진 해제 시각");
  return notice;
}

test("대기 안내의 모델 변경 버튼에 키보드로 돌아오면 한도와 해제 시각을 함께 안내한다", async ({ page }) => {
  const notice = await openRateLimitDetail(page, "700");
  const change = notice.getByRole("button", { name: "모델 변경", exact: true });
  await notice.locator("summary").focus();
  await page.keyboard.press("Shift+Tab");
  await expect(change).toBeFocused();
  await expect(change).toHaveAccessibleDescription(await notice.getByTestId("rate-limit-notice-line").innerText());
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("reassign-picker")).toBeVisible();
});

test("200% 확대에서 키보드로 자세히를 펼치면 초점과 설명이 함께 보이고 다시 접을 수 있다", async ({ page }) => {
  const notice = await openRateLimitDetail(page, "zoom200", 720);
  const details = notice.locator("details");
  const summary = details.locator("summary");
  const body = details.locator(".mission-status-notice-body");
  await notice.getByTestId("rate-limit-change-model").focus();
  await page.keyboard.press("Tab");
  await expect(summary).toBeFocused();
  await expect(body).toBeHidden();

  await page.keyboard.press("Enter");
  await expect(details).toHaveJSProperty("open", true);
  await expect(body).toBeInViewport({ ratio: 0.99 });
  await expect(summary).toBeInViewport({ ratio: 0.99 });
  await expect(summary).toBeFocused();

  await page.keyboard.press("Space");
  await expect(details).toHaveJSProperty("open", false);
  await expect(body).toBeHidden();
  await expect(summary).toBeFocused();
  await expect(summary).toBeInViewport({ ratio: 0.99 });
});

for (const layout of ["700", "zoom200"] as const) {
  test(`제공자 제한 대기와 모델 변경을 ${layout} 화면에서 확인한다`, async ({ page }, testInfo) => {
    const notice = await openRateLimitDetail(page, layout);
    await notice.scrollIntoViewIfNeeded();
    await expect(notice).toBeInViewport({ ratio: 0.99 });
    await expect(page.getByTestId("task-retry")).toHaveCount(0);
    const reassign = notice.getByTestId("rate-limit-change-model");
    await expect(reassign).toBeEnabled();
    await reassign.scrollIntoViewIfNeeded();
    await expect(reassign).toBeInViewport({ ratio: 0.99 });
    const bounds = await page.evaluate(() => {
      const pageRect = document.querySelector('[data-testid="mission-page"]')!.getBoundingClientRect();
      const sheetRect = document.querySelector(".mission-workspace-content")!.getBoundingClientRect();
      return { pageTop: pageRect.top, pageBottom: pageRect.bottom, sheetTop: sheetRect.top, sheetBottom: sheetRect.bottom };
    });
    expect(bounds.sheetTop).toBeGreaterThanOrEqual(bounds.pageTop - 1);
    expect(bounds.sheetBottom).toBeLessThanOrEqual(bounds.pageBottom + 1);
    const size = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
    expect(size.scroll).toBeLessThanOrEqual(size.width + 1);
    await page.screenshot({ path: testInfo.outputPath(`quota-${layout}.png`) });
    await page.keyboard.press("Escape");
    await expect(page.locator(".mission-workspace-content")).toHaveCount(0);
    await expect(page.getByTestId("team-row").first()).toBeFocused();
  });
}
