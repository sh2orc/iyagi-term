import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ hasTouch: true });

test("320px에서 작업 공간 정리를 취소한 뒤 다시 열어 확인한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    const id = await daemon.seedMission({ agents: 1 });
    const { client } = daemon;
    const [mission] = (await client.missionList({ archived: false, cursor: null, limit: 1 })).items;
    client.missionList = async () => ({ items: [{ ...mission, state: "completed" }], next_cursor: null });
    client.workspaceUsage = async () => ({
      missions: [{ mission_id: id, workspaces: 1, bytes: "1024", cleanable: true, blocked_reason: null }],
      total_bytes: "1024",
    });
    client.workspaceCleanup = async () => ({ removed: 1, freed_bytes: "1024", kept: [] });
  });
  await page.getByTestId("mission-list-button").tap();
  await page.setViewportSize({ width: 320, height: 568 });
  const trigger = page.getByTestId("workspace-cleanup-button");
  await trigger.tap();
  const confirm = page.getByTestId("workspace-cleanup-confirm");
  const cancel = page.getByTestId("workspace-cleanup-cancel");
  const ok = page.getByTestId("workspace-cleanup-ok");
  await expect(confirm).toBeVisible();
  for (const button of [trigger, cancel, ok]) {
    await expect(button).toBeInViewport({ ratio: 1 });
    const box = (await button.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
  }
  await cancel.tap();
  await expect(confirm).toBeHidden();
  await expect(page.getByTestId("workspace-cleanup-result")).toHaveCount(0);
  await expect(trigger).toBeVisible();
  await trigger.tap();
  await ok.tap();
  await expect(page.getByTestId("workspace-cleanup-result")).toContainText("1 KB");
});
