import { beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { MessageComposer } from "./MessageComposer";
import { uploadTextArtifact } from "./artifactUpload";
import { getMessageJournal, messageScope } from "./messageJournal";
import { fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState } from "./testSupport";

beforeEach(resetAllMissionState);

it("대화 재진입 시 읽지 못했던 본문만 다시 읽고 미확인 요청은 전송하지 않는다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const text = "기존 지시를 확인해 주세요";
  const params = {
    request_id: crypto.randomUUID(), mission_id: mission.id, expected_revision: mission.revision,
    target_task_id: null, body_ref: await uploadTextArtifact(client, text),
  };
  const journal = getMessageJournal();
  await journal.save(params);
  const read = vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new Error("offline"));
  const send = vi.spyOn(client, "missionMessage");
  const open = () => renderUi(<MessageComposer mission={mission} recipient="Lead" placeholder="Instruction" />);
  const first = open();
  await flushAsync(8);
  expect(first.container.textContent).toContain(t("missions.composer.bodyUnavailable"));
  first.unmount();

  const next = open();
  try {
    await flushAsync(8);
    expect(read).toHaveBeenCalledTimes(2);
    expect(next.container.querySelector("textarea")?.value).toBe(text);
    expect(next.container.querySelector("textarea")?.disabled).toBe(true);
    expect(next.container.querySelector('[role="alert"]')).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(await journal.load(messageScope(mission.id, null))).toEqual(params);
  } finally { next.unmount(); }
});
