import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "./helpers";

// 호스트 용량 대기 사유(02-engine §3): 미리보기의 mock 데몬도 host.info로 사유를 알리고,
// 팀 목록의 실행 대기 줄이 그것을 보여 준다. 사유는 이벤트 없이 바뀌므로 화면이 다시 묻는다.
test("실행 대기 줄이 호스트 자리 대기 사유를 말하고, 자리가 나면 일반 문구로 돌아온다", async ({ page }) => {
  await prepare(page);
  // 실행 중인 에이전트 둘이 mock 호스트의 자리를 채우고, 세 번째 할 일은 ready로 남는다.
  const { id, active } = await page.evaluate(async () => {
    const api = window.__mockDaemon!;
    api.reset();
    const id = await api.seedMission({ agents: 2 });
    await api.addAgents(id, 1, "ready");
    const info = await (api.client as MockDaemonClient).hostInfo() as { mission_wait_v1?: { active: number } };
    api.openMissionTab(id);
    return { id, active: info.mission_wait_v1?.active ?? 0 };
  });
  await expect(page.getByTestId("mission-page")).toBeVisible();
  expect(active).toBeGreaterThanOrEqual(2);
  const reason = page.getByTestId("ready-reason");
  await expect(reason).toHaveText(`대기: 관리 작업 ${active}개가 실행 중입니다.`);

  // 실행이 끝난다 — 할 일 상태는 그대로 두어 화면이 다음 조회로만 알 수 있게 한다.
  await page.evaluate(async missionId => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const snapshot = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    for (const entity of snapshot.entities) {
      if (entity.kind === "run") client.seedMissionEntity(missionId, { kind: "run", value: { ...entity.value, state: "succeeded" } });
    }
  }, id);
  await expect(reason).toHaveText("실행 대기 · 자원 할당을 기다립니다");
});
