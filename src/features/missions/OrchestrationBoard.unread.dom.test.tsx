import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { MissionPage } from "./MissionPage";
import { applyConnection } from "./missionConnection";
import { startMissionSync, upsertMissionSummaries, useMissionStore } from "./store";
import { fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState } from "./testSupport";
import { useMissionUiStore } from "./uiStore";

beforeEach(resetAllMissionState);

// 목록 요약만 있고 상세를 한 번도 읽지 못한 보드. 할 일이 없는 것과 아직 모르는 것은 다르다.
it.each([
  ["조회 중 연결 교체", "missions.sync.loading"],
  ["조회 중 연결 끊김", "missions.sync.failed"],
  ["연결 없이 열기", "missions.sync.failed"],
] as const)("읽지 못한 보드는 비었다고 하지 않고 읽은 뒤에만 빈 안내를 표시한다 · %s", async (scenario, message) => {
  const empty = t("missions.detail.noTasks", { lead: t("missions.workspace.lead") });
  const mission = fakeMission({ state: "running" });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const snapshot = vi.spyOn(client, "missionSnapshot").mockImplementation(() => new Promise(() => {}));
  upsertMissionSummaries([mission]);
  useMissionUiStore.getState().chooseRightPane(mission.id, "board");
  let stop = startMissionSync(client);
  if (scenario === "연결 없이 열기") stop();
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    await flushAsync(2);
    if (scenario !== "연결 없이 열기") await act(async () => stop());
    if (scenario === "조회 중 연결 끊김") act(() => applyConnection("disconnected", null));
    // 연결 표시가 먼저 돌아와도 읽지 못한 이유가 남아 있으면 가져오는 중이 아니다.
    if (scenario === "연결 없이 열기") act(() => applyConnection("connected", null));
    const board = () => ui.container.querySelector(".orchestration-board")!;
    expect(board().querySelector('[role="status"]')?.textContent).toBe(t(message));
    expect(board().textContent).not.toContain(empty);
    expect(board().querySelector(".board-counts")).toBeNull();

    snapshot.mockResolvedValue({
      mission_id: mission.id, snapshot_id: "fresh", at_seq: "5", revision: mission.revision,
      expires_at: mission.created_at, next_cursor: null, entities: [{ kind: "mission", value: mission }],
    });
    stop = startMissionSync(client);
    await act(async () => useMissionStore.getState().syncMission(mission.id));
    expect(board().textContent).toContain(empty);
    expect(board().textContent).not.toContain(t(message));
  } finally { ui.unmount(); stop(); client.dispose(); }
});
