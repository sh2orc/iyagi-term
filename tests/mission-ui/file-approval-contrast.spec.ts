import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare, seedAndOpen } from "./helpers";

test("파일 승인에서 삭제 줄은 두 테마 모두 결정 패널과 4.5:1 이상 대비된다", async ({ page }) => {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 1 });
  await page.evaluate(async missionId => {
    const api = window.__mockDaemon!;
    const client = api.client as MockDaemonClient;
    const decisionId = await api.openDecision(missionId, {
      question: JSON.stringify({
        type: "file_change", reason: null, grant_root: null, details_available: true,
        changes: [{ path: "/workspace/notes.md", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-이전 내용\n+새 내용" }],
      }),
      options: [{ id: "accept", label: "승인" }, { id: "decline", label: "거절" }],
    });
    const snapshot = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    const decision = snapshot.entities.flatMap(e => e.kind === "decision" && e.value.id === decisionId ? [e.value] : [])[0];
    client.seedMissionEntities(missionId, [{ kind: "decision", value: { ...decision, kind: "approval" } }]);
  }, id);
  await page.getByTestId("decision-banner-open").click();
  const removed = page.getByTestId("file-change-approval").locator(".diff-del");
  await expect(removed).toBeVisible();
  for (const theme of ["dark", "light"]) {
    const ratio = await removed.evaluate((line, value) => {
      document.documentElement.dataset.theme = value;
      // color-mix 배경까지 실제 sRGB 채널로 변환한다.
      const ctx = document.createElement("canvas").getContext("2d")!;
      function luminance() {
        const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, channel => {
          const v = channel / 255;
          return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      const layers = [];
      for (let node: Element | null = line; node; node = node.parentElement) {
        layers.unshift(getComputedStyle(node).backgroundColor);
      }
      for (const color of layers) {
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
      }
      const bg = luminance();
      ctx.fillStyle = getComputedStyle(line).color;
      ctx.fillRect(0, 0, 1, 1);
      const fg = luminance();
      return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
    }, theme);
    expect.soft(ratio, theme).toBeGreaterThanOrEqual(4.5);
  }
});
