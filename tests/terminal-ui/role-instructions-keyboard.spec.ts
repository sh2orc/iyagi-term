import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

test("낮은 창에서 역할 지침을 역방향으로 탐색해도 초점이 헤더에 가리지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 320 });
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 1 });
  await page.evaluate(async id => {
    const { uploadTextArtifact } = await import("/src/features/missions/artifactUpload.ts");
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const artifact = await uploadTextArtifact(client, "Review changes.\n".repeat(60), { mediaType: "text/markdown" });
    const entry = { role: "lead" as const, source_path: ".iyagi/roles/lead.md", blob_oid: "1".repeat(40), artifact };
    // 데몬에 심어야 다음 조회가 덮어쓰지 않는다.
    const snapshot = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    client.seedMissionEntities(id, snapshot.entities.flatMap(e => e.kind === "mission"
      ? [{ ...e, value: { ...e.value, role_instructions: [entry] } }] : []));
  }, id);
  const trigger = page.getByTestId("role-instructions");
  await trigger.press("Enter");
  const dialog = page.locator("dialog.mission-instructions");
  const close = dialog.locator("header button");
  const select = dialog.locator("select");
  const body = dialog.locator("pre");
  await expect(close).toBeFocused();
  await expect(body).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(select).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(body).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(select).toBeFocused();
  const header = await dialog.locator("header").boundingBox();
  expect((await select.boundingBox())!.y).toBeGreaterThanOrEqual(header!.y + header!.height - 1);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});
