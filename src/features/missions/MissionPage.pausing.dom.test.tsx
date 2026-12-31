import { beforeEach, expect, it, vi } from "vitest";
import type { MissionState } from "../../generated/MissionState";
import { RpcClientError } from "../daemon/client";
import { MissionPage } from "./MissionPage";
import { startMissionSync } from "./store";
import {
  click, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore,
} from "./testSupport";
import { t } from "../../i18n";

beforeEach(resetAllMissionState);

/** 실행 하나가 끝나기를 기다리는 작업. 데몬은 pausing에서도 재개와 중단을 받는다(term-core `apply_control`). */
function settling(state: "paused" | "pausing" | "stopping") {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ state, revision: "5" });
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, state === "paused" ? "succeeded" : "running");
  const snapshot = (value: typeof mission) => ({
    mission_id: value.id, snapshot_id: value.revision, at_seq: value.revision, revision: value.revision,
    expires_at: value.created_at, next_cursor: null, entities: [
      { kind: "mission" as const, value }, { kind: "task" as const, value: task }, { kind: "run" as const, value: run },
    ],
  });
  const read = vi.spyOn(client, "missionSnapshot").mockResolvedValue(snapshot(mission));
  const control = vi.spyOn(client, "missionControl").mockImplementation(async ({ action }) => {
    read.mockResolvedValue(snapshot({ ...mission, state: action === "resume" ? "running" : "stopping", revision: "6" }));
    return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
  });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const stop = startMissionSync(client);
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  return {
    control, mission,
    /** 다른 창이 바꾼 데몬 상태. 화면은 다음 동기화에서야 안다. */
    elsewhere(next: MissionState, revision: string) { read.mockResolvedValue(snapshot({ ...mission, state: next, revision })); },
    sent: () => control.mock.calls.map(([params]) => [params.action, params.expected_revision]),
    find: (id: string) => ui.container.querySelector(`[data-testid=${id}]`),
    status: () => ui.container.querySelector(".mission-header .mission-state")?.textContent,
    close() { ui.unmount(); stop(); client.dispose(); },
  };
}

it.each(["머리글", "메뉴"])("일시정지를 기다리는 동안 %s에서 재개해 일시정지를 거둔다", async from => {
  const page = settling("pausing");
  try {
    await flushAsync(3);
    expect(page.find("mission-quick-toggle")?.textContent).toBe(t("missions.control.resume"));
    if (from === "메뉴") {
      click(page.find("mission-control"));
      expect(page.find("control-waiting")?.textContent).toBe(t("missions.control.waitingRuns", { count: 1 }));
      expect(page.find("control-open-first-run")).not.toBeNull();
    }
    click(page.find(from === "메뉴" ? "mission-resume" : "mission-quick-toggle"));
    await flushAsync(3);
    expect(page.control).toHaveBeenCalledTimes(1);
    expect(page.control.mock.calls[0][0]).toMatchObject({
      mission_id: page.mission.id, expected_revision: "5", action: "resume",
    });
    expect(page.status()).toBe(t("missions.missionState.running"));
    expect(page.find("mission-quick-toggle")?.textContent).toBe(t("missions.control.pause"));
  } finally {
    page.close();
  }
});

it.each([["머리글", "mission-quick-stop"], ["메뉴", "mission-cancel"]])(
  "일시정지를 기다리는 동안 %s에서 확인한 뒤 작업을 중단한다", async (from, button) => {
    const page = settling("pausing");
    try {
      await flushAsync(3);
      if (from === "메뉴") click(page.find("mission-control"));
      click(page.find(button));
      expect(page.control).not.toHaveBeenCalled();
      click(page.find("mission-cancel-ok"));
      await flushAsync(3);
      expect(page.control.mock.calls.map(([params]) => params.action)).toEqual(["cancel"]);
      expect(page.status()).toBe(t("missions.missionState.stopping"));
    } finally {
      page.close();
    }
  });

it("중단을 기다리는 동안에는 되돌리거나 다시 중단할 수 없다", async () => {
  const page = settling("stopping");
  try {
    await flushAsync(3);
    click(page.find("mission-control"));
    expect(page.find("control-waiting")).not.toBeNull();
    for (const id of ["mission-quick-toggle", "mission-quick-stop", "mission-pause", "mission-resume", "mission-cancel"]) {
      expect(page.find(id), id).toBeNull();
    }
  } finally {
    page.close();
  }
});

it.each([
  ["paused", "pausing"], ["paused", "paused"], ["pausing", "pausing"], ["pausing", "paused"],
] as const)(
  "재개를 보내는 사이 다른 창에서 재개했다 다시 멈추면(%s → %s) 이전 재개로 되돌리지 않고, 다시 누르면 보낸다", async (state, again) => {
    const page = settling(state);
    page.control.mockImplementationOnce(async () => {
      page.elsewhere(again, "7");
      throw new RpcClientError("REVISION_CONFLICT", "changed");
    });
    try {
      await flushAsync(3);
      click(page.find("mission-quick-toggle"));
      await flushAsync();
      expect(page.sent()).toEqual([["resume", "5"]]);
      expect(page.status()).toBe(t(`missions.missionState.${again}`));
      expect(page.find("mission-control-error")?.textContent).toContain(t("missions.error.stale"));
      click(page.find("mission-quick-toggle"));
      await flushAsync();
      expect(page.sent()).toEqual([["resume", "5"], ["resume", "7"]]);
      expect(page.find("mission-control-error")).toBeNull();
    } finally {
      page.close();
    }
  });
