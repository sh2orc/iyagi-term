import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("좁은 창에서 긴 작업 제목이 요약 상태와 실행 버튼을 패널 밖으로 밀지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepare(page);
  // The preview may offer only Bash instead of the shared fixture's PowerShell.
  const live = page.locator('.pane-body[data-phase="live"]');
  const bash = page.locator(".shell-select-item").filter({ hasText: "bash" });
  await expect(live.or(bash).first()).toBeVisible();
  if (await bash.isVisible()) await bash.click();
  await expect(live).toBeVisible();
  const title = "build-" + "a".repeat(64);
  await page.evaluate(async title => {
    const client = window.__mockDaemon!.client;
    const snapshot = client.systemSnapshot.bind(client);
    client.systemSnapshot = async () => {
      const data = await snapshot();
      return { ...data, workloads: data.workloads.map(workload => ({ ...workload, title })) };
    };
    const path = "/src/features/summary/summaryStore.ts";
    const { useSummaryStore } = await import(path);
    useSummaryStore.getState().open("local");
  }, title);

  const panel = page.locator(".summary-panel");
  const item = panel.locator(".summary-item").first();
  await expect(item.locator("header strong")).toHaveText(title);
  await item.scrollIntoViewIfNeeded();
  expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await expect(item.locator("header span")).toBeInViewport({ ratio: 1 });
  await expect(item.locator(":scope > button").first()).toBeInViewport({ ratio: 1 });
  await item.getByRole("checkbox").check();
  await item.getByRole("button", { name: "지금 요약" }).click();
  await expect(item.locator(".summary-text")).toContainText("브라우저 미리보기");
});
