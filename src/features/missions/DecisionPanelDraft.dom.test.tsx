/**
 * 결정 답변 칸에 친 글은 패널이 닫혔다 다시 열려도(배너 접기·앱 탭 전환) 남고, 보낸 뒤에는 비워진다.
 * 예전에는 패널이 다시 그려질 때마다 친 글이 사라졌다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DecisionPanel } from "./DecisionPanel";
import { fakeDecision, fakeMission, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, seedStore, setValue, uploadMockText } from "./testSupport";

beforeEach(resetAllMissionState);
afterEach(() => vi.restoreAllMocks());

it("결정 답변 칸에 친 글은 패널을 다시 열어도 남고, 보낸 뒤에는 비워진다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const decision = fakeDecision(mission.id, { kind: "product", question_ref: await uploadMockText(client, "배포 대상 환경은?"), options: [] });
  seedStore({ missions: [mission], decisions: [decision] });
  client.artifactBegin = vi.fn(async () => ({ upload_id: "upload-1", chunk_bytes: 4096 }));
  client.artifactWrite = vi.fn(async () => ({ next_offset: "12" }));
  client.artifactCommit = vi.fn(async () => ({ id: "artifact-answer", sha256: "0".repeat(64), bytes: "12", media_type: "text/plain; charset=utf-8" }));
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
  const open = async () => {
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    await flushAsync();
    return { ui, field: ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")! };
  };

  let { ui, field } = await open();
  setValue(field, "staging에 먼저 올려 주세요");
  ui.unmount();

  ({ ui, field } = await open());
  expect(field.value).toBe("staging에 먼저 올려 주세요");
  pressKey(field, "Enter", { ctrlKey: true });
  await flushAsync();
  expect(answer).toHaveBeenCalledTimes(1);
  ui.unmount();

  ({ ui, field } = await open());
  expect(field.value).toBe("");
  ui.unmount();
});
