import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { expectDecisionAnswered, prepare, seedAndOpen } from "./helpers";

for (const layout of ["700", "zoom200"] as const) {
  test(`파일 승인에서 경로와 변경 내용을 ${layout} 화면으로 검토한다`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: layout === "700" ? 700 : 1440, height: 900 });
    await prepare(page);
    const id = await seedAndOpen(page, { agents: 1 });
    const paths = [
      "/workspace/한국어/아주-긴-경로/" + "file-".repeat(18) + ".txt",
      "/workspace/release notes.md",
      "/workspace/release  notes.md",
    ];
    await page.evaluate(async ({ missionId, paths }) => {
      const api = window.__mockDaemon!;
      const client = api.client as MockDaemonClient;
      const decisionId = await api.openDecision(missionId, { blocking: true,
        question: JSON.stringify({ provider_request_id: "private-wire-id", question: JSON.stringify({
          type: "file_change", reason: "요청한 파일을 추가합니다.", grant_root: null, details_available: true,
          changes: paths.map((path, index) => ({
            path, kind: { type: "add" },
            diff: index === 0 ? "+<script>window.untrusted = true</script>\n+" + "긴 변경 내용 ".repeat(45) : "변경 기록",
          })),
        }) }), options: [{ id: "accept", label: "승인" }, { id: "decline", label: "거절" }],
      });
      const snapshot = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
      const decision = snapshot.entities.flatMap(e => e.kind === "decision" && e.value.id === decisionId ? [e.value] : [])[0];
      client.seedMissionEntities(missionId, [{ kind: "decision", value: { ...decision, kind: "approval" } }]);
    }, { missionId: id, paths });
    if (layout === "zoom200") await page.evaluate(() => { document.body.style.zoom = "2"; });
    await expect(page.getByTestId("decision-banner-text")).toContainText("다음 파일 변경을 허용할까요?");
    await expect(page.getByTestId("decision-banner-text")).not.toContainText("private-wire-id");
    await page.getByTestId("decision-banner-open").click();
    const panel = page.getByTestId("decision-panel");
    const changes = panel.getByTestId("file-change-approval");
    await expect(page.getByRole("region", { name: "다음 파일 변경을 허용할까요?", exact: true })).toHaveCount(1);
    await expect(changes).toHaveAccessibleName("파일 변경 상세 내용");
    await expect(changes).toContainText("요청한 파일을 추가합니다.");
    // textContent에는 남아 있어도 화면에서는 공백이 합쳐질 수 있다.
    expect(await changes.locator("strong code").allInnerTexts()).toEqual(paths);
    await expect(changes).toContainText("<script>window.untrusted = true</script>");
    await expect(changes.locator("script")).toHaveCount(0);
    await expect(panel).not.toContainText("private-wire-id");
    const accept = panel.getByRole("button", { name: "허용", exact: true });
    await accept.scrollIntoViewIfNeeded();
    await expect(accept).toBeEnabled();
    await expect(accept).toBeInViewport({ ratio: 0.99 });
    const width = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
    expect(width.scroll).toBeLessThanOrEqual(width.width + 1);
    await page.screenshot({ path: testInfo.outputPath(`file-approval-${layout}.png`) });
    await accept.click();
    await expectDecisionAnswered(page, id, "accept");
  });
}
