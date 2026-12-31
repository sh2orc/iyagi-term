/**
 * 여러 좌석 관리의 일괄 취소는 요청을 하나씩 보낸다. 데몬은 중단된 실행이 끝나 자리가 비는 대로 순번이 가장 앞선
 * 준비된 할 일을 시작하므로(`dispatch_tick`), 실행 중인 것부터 취소하면 같이 취소하려던 대기 할 일이 그 자리에서
 * 시작하고 일괄 취소는 "변경됨"으로 멈춘다. 시작 전인 할 일부터 보내야 한다.
 *
 * 남는 한계: 데몬의 취소는 할 일 하나가 한 트랜잭션이고(`mission.task.control`), 여러 할 일을 함께 취소하거나
 * 할 일 하나의 시작만 보류하는 요청은 없다. 그래서 도중에 다른 실행이 스스로 끝나면 고른 대기 할 일이 시작될 수 있다.
 * 새 시작을 보류하는 길은 작업 전체 일시정지뿐이다(`commit_dispatch`는 running인 작업만 시작한다).
 */
import { beforeEach, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { t } from "../../i18n";
import { useMissionStore } from "../../features/missions/store";
import { click, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore,
  setValue } from "../../features/missions/testSupport";
import { OfficeBatch } from "./OfficeBatch";
import { OfficeTools } from "./OfficeTools";

beforeEach(resetAllMissionState);

/**
 * 좌석 셋이 차 있다: 고를 수 없는 검증 하나와 실행 중인 할 일 둘(순번이 앞선다). 자리를 기다리는 둘까지 넷을 모두 골라
 * 취소를 확정한다. 데몬 대역은 실제 데몬처럼, 작업이 running인 동안 자리가 비면 준비된 다음 할 일을 시작한다.
 * `selfEnding`: 첫 요청을 처리하는 사이에 검증 실행이 스스로 끝난다.
 */
async function cancelAll({ refuse = () => false, state = "running", selfEnding = false }: {
  refuse?: (task: Task) => boolean; state?: Mission["state"]; selfEnding?: boolean;
} = {}) {
  const mission = fakeMission({ state });
  const verifying = fakeTask(mission.id, "running", { kind: "verify" });
  const running = [fakeTask(mission.id, "running"), fakeTask(mission.id, "running")];
  const runs = [verifying, ...running].map(task => fakeRun(mission.id, task, "running"));
  const waiting = [fakeTask(mission.id, "ready"), fakeTask(mission.id, "ready")];
  const tasks = [verifying, ...running, ...waiting];
  const now = (list: Task[]) => list.map(task => useMissionStore.getState().tasks[task.id]);
  const client = installMockClient({ resourceIntervalMs: 0 });
  seedStore({ missions: [mission], tasks, runs });
  useMissionStore.setState({ sync: { [mission.id]: { hasSnapshot: true, atSeq: "5", revision: mission.revision,
    loading: false, dirty: false, hintSeq: null, error: null } } });
  let requests = 0;
  const send = vi.spyOn(client, "missionTaskControl").mockImplementation(async ({ task_id }) => {
    const task = useMissionStore.getState().tasks[task_id];
    if (refuse(task)) throw new Error("refused");
    seedStore({ tasks: [{ ...task, state: "cancelled" }] });
    if (selfEnding && ++requests === 1) seedStore({ tasks: [{ ...now([verifying])[0], state: "succeeded" }] });
    for (let next; mission.state === "running" && now(tasks).filter(seat => seat.state === "running").length < runs.length &&
        (next = now(tasks).find(seat => seat.state === "ready"));) {
      seedStore({ tasks: [{ ...next, state: "running", active_run_id: `refill-${next.id}` }] });
    }
    return { mission_id: mission.id, event_seq: "5", revision: mission.revision, entity_ids: [task_id] };
  });
  const ui = renderUi(<OfficeTools><OfficeBatch mission={mission} tasks={tasks} pending={new Map()} /></OfficeTools>);
  const button = (label: string) => [...ui.container.querySelectorAll("button")].find(b => b.textContent === label)!;
  click(button(t("missions.office.batch")));
  await flushAsync();
  setValue(ui.container.querySelector("select")!, "cancel");
  click(button(t("missions.office.allEligible", { count: 4 })));
  click(button(t("missions.office.reviewBatch", { count: 4 })));
  click(button(t("missions.office.confirmCancel", { count: 4 })));
  await flushAsync(16);
  return {
    ui, running, waiting, now,
    sent: send.mock.calls.map(([params]) => params.task_id),
    // 목록은 순번 순이다(실행 중 둘, 기다리던 둘).
    checked: () => [...ui.container.querySelectorAll<HTMLInputElement>(".office-batch-list input")].map(box => box.checked),
    close: () => { ui.unmount(); client.dispose(); },
  };
}

it("일괄 취소는 시작 전인 할 일부터 보내, 중단으로 빈 자리에 취소하려던 할 일이 시작되지 않게 한다", async () => {
  const { ui, running, waiting, sent, now, close } = await cancelAll();
  try {
    expect(sent).toEqual([...waiting, ...running].map(task => task.id));
    expect(now([...running, ...waiting]).map(task => task.state)).toEqual(["cancelled", "cancelled", "cancelled", "cancelled"]);
    // 기다리던 할 일은 실행을 얻지 않았다.
    expect(now(waiting).map(task => task.active_run_id)).toEqual([null, null]);
    expect(ui.container.querySelector("[role=alert]")).toBeNull();
  } finally { close(); }
});

it("도중에 거절되면 아직 보내지 못한 할 일만 선택에 남는다", async () => {
  // 실행 중인 첫 할 일의 취소가 거절된다: 기다리던 둘은 이미 취소됐고, 실행 중인 둘이 남는다.
  const { ui, running, waiting, sent, checked, close } = await cancelAll({ refuse: task => task.state === "running" });
  try {
    expect(sent).toEqual([...waiting, running[0]].map(task => task.id));
    expect(ui.container.querySelector("[role=alert]")).not.toBeNull();
    expect(checked()).toEqual([true, true, false, false]);
  } finally { close(); }
});

it("남는 한계: 다른 실행이 스스로 끝나 자리가 비면 고른 대기 할 일이 시작될 수 있고, 그 할 일에는 요청을 보내지 않고 멈춘다", async () => {
  const { ui, running, waiting, sent, now, checked, close } = await cancelAll({ selfEnding: true });
  try {
    // 첫 취소가 처리되는 사이에 둘째 대기 할 일이 시작됐다: 바뀐 할 일을 다시 확인받지 않고 중단시키지 않는다.
    expect(sent).toEqual([waiting[0].id]);
    expect(now(waiting).map(task => task.state)).toEqual(["cancelled", "running"]);
    expect(now(running).map(task => task.state)).toEqual(["running", "running"]);
    expect(ui.container.querySelector("[role=alert]")).not.toBeNull();
    // 보내지 못한 셋이 선택에 남아, 다시 검토해 이어서 취소할 수 있다.
    expect(checked()).toEqual([true, true, false, true]);
  } finally { close(); }
});

it("일시정지한 작업에서는 데몬이 새 시작을 보류하므로, 같은 경우에도 고른 할 일이 모두 취소된다", async () => {
  const { ui, running, waiting, sent, now, close } = await cancelAll({ state: "pausing", selfEnding: true });
  try {
    expect(sent).toEqual([...waiting, ...running].map(task => task.id));
    expect(now([...running, ...waiting]).map(task => task.state)).toEqual(["cancelled", "cancelled", "cancelled", "cancelled"]);
    expect(now(waiting).map(task => task.active_run_id)).toEqual([null, null]);
    expect(ui.container.querySelector("[role=alert]")).toBeNull();
  } finally { close(); }
});
