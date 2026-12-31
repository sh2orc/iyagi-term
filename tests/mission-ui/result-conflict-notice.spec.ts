import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { harnessStageForAcceptance, prepare, seedAndOpen } from "./helpers";

test("충돌 해결 안내는 결과 요약의 이웃과 6px 떨어지고 글자 크기는 12px이다", async ({ page }) => {
  await prepare(page);
  const missionId = await seedAndOpen(page, { agents: 1 });
  await harnessStageForAcceptance(page, missionId);
  // 충돌을 해결한 결과: 통합 할 일의 실행이 후보의 출처에 들어 있다.
  await page.evaluate(async id => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { entities } = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    const candidate = entities.flatMap(e => e.kind === "candidate" ? [e.value] : [])[0];
    const run = entities.flatMap(e => e.kind === "run" ? [e.value] : [])[0];
    const task = entities.flatMap(e => e.kind === "task" && e.value.id === run.task_id ? [e.value] : [])[0];
    client.seedMissionEntities(id, [
      { kind: "task", value: { ...task, kind: "integrate", integration: { plan_ref: task.contract.objective_ref, step: "automatic" } } },
      { kind: "candidate", value: { ...candidate, source_run_ids: [run.id] } },
    ]);
  }, missionId);

  const notice = page.getByTestId("result-conflict-resolved");
  // 640×400은 앱 창의 최소 크기다(src-tauri/tauri.conf.json).
  for (const viewport of [{ width: 1440, height: 900 }, { width: 640, height: 400 }]) {
    await page.setViewportSize(viewport);
    await expect(notice).toBeVisible();
    await expect(notice).toHaveCSS("font-size", "12px");
    await expect.poll(() => notice.evaluate(el => {
      const { top, bottom } = el.getBoundingClientRect();
      return [top - el.previousElementSibling!.getBoundingClientRect().bottom,
        el.nextElementSibling!.getBoundingClientRect().top - bottom].map(Math.round);
    })).toEqual([6, 6]);
  }
});
