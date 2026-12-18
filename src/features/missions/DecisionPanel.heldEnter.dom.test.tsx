import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DecisionPanel } from "./DecisionPanel";
import {
  dispatch, fakeDecision, fakeMission, flushAsync, installMockClient, renderUi,
  resetAllMissionState, seedStore, setValue, uploadMockText,
} from "./testSupport";

beforeEach(resetAllMissionState);
afterEach(() => vi.restoreAllMocks());

it.each(["ctrlKey", "metaKey"] as const)("%s+Enter를 누른 채 답변 전송에 실패해도 다시 누를 때만 재시도한다", async modifier => {
  const client = installMockClient();
  const mission = fakeMission();
  const decision = fakeDecision(mission.id, {
    kind: "product", question_ref: await uploadMockText(client, "배포 대상 환경은?"), options: [],
  });
  seedStore({ missions: [mission], decisions: [decision] });
  const upload = vi.spyOn(client, "artifactBegin").mockResolvedValue({ upload_id: "upload-1", chunk_bytes: 4096 });
  vi.spyOn(client, "artifactWrite").mockResolvedValue({ next_offset: "7" });
  vi.spyOn(client, "artifactCommit").mockResolvedValue({ id: "artifact-answer", sha256: "0".repeat(64), bytes: "7", media_type: "text/plain; charset=utf-8" });
  const answer = vi.spyOn(client, "missionDecisionAnswer")
    .mockRejectedValueOnce(new Error("socket closed"))
    .mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
  const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
  try {
    await flushAsync();
    const field = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
    const enter = async (repeat: boolean) => {
      const event = new KeyboardEvent("keydown", { key: "Enter", [modifier]: true, repeat, bubbles: true, cancelable: true });
      dispatch(field, event);
      expect(event.defaultPrevented).toBe(true);
      await flushAsync();
    };
    field.focus();
    setValue(field, "staging");
    await enter(false);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector("[role=alert]")).not.toBeNull();
    await enter(true);
    expect([upload.mock.calls.length, answer.mock.calls.length]).toEqual([1, 1]);
    expect(field.value).toBe("staging");
    expect(document.activeElement).toBe(field);

    setValue(field, "testing");
    await enter(false);
    expect(answer).toHaveBeenCalledTimes(2);
    expect(field.value).toBe("");
  } finally {
    ui.unmount();
  }
});
