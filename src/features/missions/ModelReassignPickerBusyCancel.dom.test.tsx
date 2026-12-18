/**
 * 모델 재배정 선택기: 모델을 골라 요청이 가는 동안에는 "취소"를 막는다.
 * 예전에는 취소가 선택기만 닫고 이미 보낸 요청은 그대로 반영돼, 취소한 줄 알았던
 * 모델 변경(과 재시도)이 일어났다.
 */

import { beforeEach, expect, it, vi } from "vitest";
import type { MutationResult } from "../../generated/MutationResult";
import { t } from "../../i18n";
import { ModelReassignPicker } from "./ModelReassignPicker";
import { click, compatibleBinding, fakeMission, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

it("요청이 가는 동안 취소는 눌리지 않는다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const binding = { ...compatibleBinding(), label: "Verified" };
  mission.policy.allowed_binding_ids = [binding.id];
  const task = fakeTask(mission.id, "blocked", { blocked_code: "capability_scoped_write", active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
  let finish: (value: MutationResult) => void = () => {};
  vi.spyOn(client, "missionTaskControl").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const onClose = vi.fn();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="reassign" onClose={onClose} />);
  await flushAsync();
  const button = (label: string) => [...ui.container.querySelectorAll<HTMLButtonElement>("[data-testid=reassign-picker] button")]
    .find((candidate) => candidate.textContent?.startsWith(label))!;

  click(button("Verified"));
  await flushAsync();
  expect(button(t("missions.common.cancel")).disabled).toBe(true);
  ui.container.querySelector("[data-testid=reassign-picker]")!.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  );
  click(button(t("missions.common.cancel")));
  expect(onClose).not.toHaveBeenCalled();

  finish({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [task.id] });
  await flushAsync();
  expect(onClose).toHaveBeenCalledTimes(1);
  ui.unmount();
});
