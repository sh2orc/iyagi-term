import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { MissionPage } from "./MissionPage";
import { applyConnection } from "./missionConnection";
import { startMissionSync, upsertMissionSummaries, useMissionStore } from "./store";
import { fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState } from "./testSupport";

beforeEach(resetAllMissionState);

// 목록 요약만 있고 상세를 한 번도 읽지 못한 팀 목록. 할 일이 없는 것과 아직 모르는 것은 다르다.
it.each([
  ["조회 중 연결 교체", "missions.sync.loading"],
  ["조회 중 연결 끊김", "missions.sync.failed"],
  ["연결 없이 열기", "missions.sync.failed"],
] as const)("읽지 못한 팀 목록은 비었다고 하지 않고 읽은 뒤에만 빈 안내와 집계를 표시한다 · %s", async (scenario, message) => {
  const mission = fakeMission({ state: "running" });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const snapshot = vi.spyOn(client, "missionSnapshot").mockImplementation(() => new Promise(() => {}));
  upsertMissionSummaries([mission]);
  let stop = startMissionSync(client);
  if (scenario === "연결 없이 열기") stop();
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    await flushAsync(2);
    if (scenario !== "연결 없이 열기") await act(async () => stop());
    if (scenario === "조회 중 연결 끊김") act(() => applyConnection("disconnected", null));
    // 연결 표시가 먼저 돌아와도 읽지 못한 이유가 남아 있으면 가져오는 중이 아니다.
    if (scenario === "연결 없이 열기") act(() => applyConnection("connected", null));
    const notice = () => ui.container.querySelector(".mission-team-empty")?.textContent;
    const detail = () => ui.container.querySelector(".mission-detail-empty")?.textContent;
    const counters = () => ui.container.querySelector('[data-testid="team-counters"]');
    expect(notice()).toBe(t(message));
    // 바로 옆 상세 영역이 할 일이 없다고 하면 같은 화면에서 말이 어긋난다.
    expect(detail()).toBe(t(message));
    expect(counters()).toBeNull();

    snapshot.mockResolvedValue({
      mission_id: mission.id, snapshot_id: "fresh", at_seq: "5", revision: mission.revision,
      expires_at: mission.created_at, next_cursor: null, entities: [{ kind: "mission", value: mission }],
    });
    stop = startMissionSync(client);
    await act(async () => useMissionStore.getState().syncMission(mission.id));
    expect(notice()).toBe(t("missions.team.empty"));
    expect(detail()).toBe(t("missions.detail.noTasks", { lead: t("missions.workspace.lead") }));
    expect(counters()).not.toBeNull();
    // 한 번 읽은 빈 목록은 연결이 끊겨도 빈 목록이다.
    act(() => applyConnection("disconnected", null));
    expect(notice()).toBe(t("missions.team.empty"));
  } finally { ui.unmount(); stop(); client.dispose(); }
});
