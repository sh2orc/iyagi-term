/**
 * 브라우저 미리보기(mock 데몬)도 호스트 용량 대기 사유를 실제 데몬과 같은 모양으로 알린다 —
 * 팀 목록의 실행 대기 줄이 두 환경에서 같은 문구를 쓴다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Entity } from "../../generated/Entity";
import type { Mission } from "../../generated/Mission";
import { t } from "../../i18n";
import { hostWaitOf, hostWaitText } from "./hostWait";
import { TeamList } from "./TeamList";
import { fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
});
afterEach(() => vi.unstubAllGlobals());

/** mock에 작업 하나를 만들고 살아 있는 Run `live`개와 ready 할 일 하나를 심는다. */
async function seedWaiting(state: Mission["state"], live: number) {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const template = fakeMission();
  await client.missionCreate({ request_id: crypto.randomUUID(), title: template.title, repository_path: template.repository_path,
    expected_base_oid: template.base_oid, goal_ref: template.goal_ref, requirements: template.requirements,
    policy: template.policy, role_bindings: template.role_bindings });
  const mission: Mission = { ...client.missions[0], state };
  const ready = fakeTask(mission.id, "ready", { title: "대기 중" });
  const running = Array.from({ length: live }, () => fakeTask(mission.id, "running"));
  const runs = running.map((task) => fakeRun(mission.id, task, "running"));
  const entities: Entity[] = [
    { kind: "mission", value: mission },
    { kind: "task", value: ready },
    ...running.map((value): Entity => ({ kind: "task", value })),
    ...runs.map((value): Entity => ({ kind: "run", value })),
  ];
  client.seedMissionEntities(mission.id, entities);
  seedStore({ missions: [client.missions[0]], tasks: [ready, ...running], runs });
  return { client, missionId: mission.id, runs };
}

it("mock 데몬은 살아 있는 실행이 동시 실행 한도를 채웠을 때만 대기 사유를 알린다", async () => {
  const full = await seedWaiting("running", 2);
  const info = await full.client.hostInfo();
  expect(info).toMatchObject({ mission_wait_v1: { reason: "WAIT_CONCURRENCY", active: 2, need_bytes: "536870912" } });
  // 화면이 읽는 모양 그대로다.
  expect(hostWaitText(hostWaitOf(info), null)).toBe(t("monitor.queue.concurrency", { count: 2 }));

  // 실행 하나가 끝나면 자리가 난다 — 사유를 싣지 않는다(일반 문구로 돌아간다).
  full.client.seedMissionEntities(full.missionId, [{ kind: "run", value: { ...full.runs[0], state: "succeeded" } }]);
  expect(await full.client.hostInfo()).not.toHaveProperty("mission_wait_v1");
  full.client.dispose();

  resetAllMissionState();
  const paused = await seedWaiting("paused", 2);
  expect(await paused.client.hostInfo()).not.toHaveProperty("mission_wait_v1");
  paused.client.dispose();
});

it("미리보기의 팀 목록도 실행 대기 줄에 그 사유를 보여 준다", async () => {
  const { client, missionId } = await seedWaiting("running", 2);
  const ui = renderUi(
    <TeamList
      missionId={missionId}
      selectedTaskId={null}
      filter="all"
      search=""
      onSelectTask={() => undefined}
      onFilterChange={() => undefined}
      onSearchChange={() => undefined}
    />,
  );
  try {
    await flushAsync(2);
    expect(ui.container.querySelector("[data-testid='ready-reason']")?.textContent).toBe(t("monitor.queue.concurrency", { count: 2 }));
  } finally {
    ui.unmount();
    client.dispose();
  }
});
