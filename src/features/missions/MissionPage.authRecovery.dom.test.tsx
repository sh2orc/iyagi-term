import { beforeEach, expect, it, vi } from "vitest";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { RpcClientError } from "../daemon/client";
import { MissionPage } from "./MissionPage";
import { startMissionSync, useMissionStore } from "./store";
import { click, fakeDecision, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore, setValue, uploadMockText } from "./testSupport";

beforeEach(resetAllMissionState);

it("미션 조회 중 인증 만료 후 로그인 안내를 열고 같은 탭에서 직접 다시 조회한다", async () => {
  const mission = fakeMission();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const snapshot = vi.spyOn(client, "missionSnapshot")
    .mockRejectedValueOnce(new RpcClientError("AUTH_REQUIRED", "session expired"))
    .mockResolvedValueOnce({
      mission_id: mission.id, snapshot_id: "fresh", at_seq: "5", revision: mission.revision,
      expires_at: mission.created_at, next_cursor: null, entities: [{ kind: "mission", value: mission }],
    });
  useWorkbenchStore.setState({
    tabs: [{ kind: "mission", id: "active", title: mission.title, missionId: mission.id }],
    activeTabId: "active", modal: null,
  });
  const stop = startMissionSync(client);
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    await flushAsync();
    const error = ui.container.querySelector("[data-testid=sync-error]")!;
    click(error.querySelector("[data-action=login]")!);
    await flushAsync();
    expect(error.querySelector("[data-testid=mission-error-login]")).not.toBeNull();
    expect(snapshot).toHaveBeenCalledTimes(1);
    const retry = error.querySelector("[data-action=retry]");
    expect(retry).not.toBeNull();
    click(retry!);
    await flushAsync();
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(snapshot).toHaveBeenLastCalledWith({ mission_id: mission.id, snapshot_id: null, cursor: null });
    expect(ui.container.querySelector("[data-testid=sync-error]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=mission-page] h2")?.textContent).toBe(mission.title);
    expect(useWorkbenchStore.getState().activeTabId).toBe("active");
  } finally {
    ui.unmount();
    stop();
    client.dispose();
  }
});

it("답변 인증 만료 후 로그인 안내를 보고 미션 탭으로 복귀하면 같은 결정과 초안에서 재시도한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const decision = fakeDecision(mission.id, {
    kind: "product", options: [], question_ref: await uploadMockText(client, "배포 대상은?"),
  });
  seedStore({ missions: [mission], decisions: [decision] });
  const syncMission = useMissionStore.getState().syncMission;
  useMissionStore.setState({ syncMission: async () => {} });
  const ref = await uploadMockText(client, "staging");
  client.artifactBegin = vi.fn(async () => ({ upload_id: "upload-1", chunk_bytes: 4096 }));
  client.artifactWrite = vi.fn(async () => ({ next_offset: ref.bytes }));
  client.artifactCommit = vi.fn(async () => ref);
  const answer = vi.spyOn(client, "missionDecisionAnswer")
    .mockRejectedValueOnce(new RpcClientError("AUTH_REQUIRED", "session expired"))
    .mockResolvedValueOnce({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
  const open = () => renderUi(<MissionPage missionId={mission.id} />);
  let ui = open();
  const field = () => ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]");
  try {
    click(ui.container.querySelector("[data-testid=decision-banner-open]")!);
    await flushAsync();
    setValue(field()!, "staging");
    click(ui.container.querySelector("[data-testid=decision-text-send]")!);
    await flushAsync();
    click(ui.container.querySelector("[data-action=login]")!);
    expect(ui.container.querySelector("[data-testid=mission-error-login]")).not.toBeNull();

    ui.unmount();
    ui = open();
    await flushAsync();
    expect(field()?.value).toBe("staging");
    expect(answer).toHaveBeenCalledTimes(1);
    click(ui.container.querySelector("[data-testid=mission-error] [data-action=retry]")!);
    await flushAsync();
    expect(answer).toHaveBeenCalledTimes(2);
    expect(answer.mock.calls[1][0]).toMatchObject({ decision_id: decision.id, answer_ref: ref });
    expect(field()?.value).toBe("");
    expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();

    click(ui.container.querySelector("[data-testid=decision-banner-open]")!);
    ui.unmount();
    ui = open();
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=decision-panel]")).toBeNull();
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});
