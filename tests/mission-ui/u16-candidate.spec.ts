/**
 * U16 — 결과 확정: 직접 확인을 모두 체크해야 확정 버튼이 열리고, 후보가 바뀌면
 * disable + 갱신 요구, 갱신 후에는 새 후보 기준으로 다시 확인한다.
 */

import { expect, test, type Locator } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import {
  harnessReplaceCandidate,
  harnessStageForAcceptance,
  prepare,
  seedAndOpen,
} from "./helpers";

test.beforeEach(async ({ page }) => {
  await prepare(page);
});

async function checkAll(section: Locator): Promise<void> {
  for (const box of await section.getByRole("checkbox").all()) {
    if (!(await box.isDisabled()) && !(await box.isChecked())) await box.check();
  }
}

test("결과 검토에서 키보드로 첫 20개 밖의 삭제 파일을 찾고 새 후보의 전체 목록으로 돌아간다", async ({ page, browserName }) => {
  const missionId = await seedAndOpen(page, { agents: 1 });
  const { candidateId } = await harnessStageForAcceptance(page, missionId);
  await page.evaluate(async ({ missionId, candidateId }) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const snapshot = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    const candidate = snapshot.entities.find(entity => entity.kind === "candidate" && entity.value.id === candidateId);
    if (candidate?.kind !== "candidate") throw new Error("Missing candidate fixture");
    const entries = Array.from({ length: 20 }, (_, i) => ({ path: `src/file-${i}.ts`, change: "modified" }));
    entries.push({ path: "docs/retired.md", change: "deleted" });
    const modulePath = "/src/features/missions/artifactUpload.ts";
    const { uploadTextArtifact }: typeof import("../../src/features/missions/artifactUpload") = await import(modulePath);
    const manifest = await uploadTextArtifact(client, JSON.stringify({ entries }), { missionId });
    client.seedMissionEntities(missionId, [{ kind: "candidate", value: { ...candidate.value, manifest_ref: manifest } }]);
  }, { missionId, candidateId });

  const filter = page.getByRole("group", { name: "변경 유형" });
  const deleted = filter.getByRole("button", { name: "삭제 (1)" });
  const files = page.getByTestId("result-file");
  await expect(filter).toBeVisible();
  await expect(files).toHaveCount(20);
  await filter.getByRole("button", { name: "수정 (20)" }).press(browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab");
  await expect(deleted).toBeFocused();
  await page.keyboard.press("Space");
  await expect(deleted).toHaveAttribute("aria-pressed", "true");
  await expect(deleted).toBeFocused();
  await expect(files).toHaveCount(1);
  await expect(files).toContainText("docs/retired.md");

  await harnessReplaceCandidate(page, missionId);
  await expect(filter).toHaveCount(0);
  await expect(files).toHaveText(/src\/login\.ts/);
});

test("U16: 직접 확인 후 확정 가능, 검토 중 후보가 교체되면 disable되고 갱신 후 다시 확인한다", async ({ page }) => {
  const missionId = await seedAndOpen(page, { agents: 2 });
  await harnessStageForAcceptance(page, missionId);

  // 확정 대기 → 오른쪽 아래가 결과 화면으로 바뀐다.
  const review = page.getByTestId("result-review");
  await expect(review).toBeVisible({ timeout: 10_000 });
  const accept = page.getByTestId("accept-button");
  await expect(page.getByTestId("result-status")).toContainText("확정 대기");
  await expect(accept).toBeDisabled();
  await expect(page.getByTestId("accept-blocked-reason")).toBeVisible();
  await expect(page.getByTestId("result-file")).toHaveCount(2);

  const confirmations = page.getByTestId("human-confirmations");
  await checkAll(confirmations);
  await expect(accept).toBeEnabled();

  // daemon 쪽에서 후보가 교체되었다(05 §9).
  await harnessReplaceCandidate(page, missionId);
  await expect(accept).toBeDisabled({ timeout: 10_000 });
  await expect(page.getByTestId("candidate-changed")).toContainText("결과가 바뀌었습니다");

  // 갱신하면 새 후보로 다시 binding되고, 확인 체크는 새 후보 기준으로 다시 받는다.
  await page.getByTestId("candidate-changed").locator("button").click();
  await expect(page.getByTestId("candidate-changed")).toHaveCount(0);
  await expect(accept).toBeDisabled();
  await checkAll(confirmations);
  await expect(accept).toBeEnabled({ timeout: 10_000 });
});
