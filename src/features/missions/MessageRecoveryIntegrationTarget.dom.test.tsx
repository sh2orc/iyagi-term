import { beforeEach, expect, it } from "vitest";
import { MessageRecovery } from "./MessageRecovery";
import { fakeMessage, fakeMission, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(() => resetAllMissionState());

// 통합이 AI 해결 단계를 지나 자동 단계로 돌아가면 그 할 일은 메시지를 받지 않는다 —
// 보내기는 조용히 멈추므로 다시 보내기 버튼도 내지 않는다.
async function openButton(resolving: boolean) {
  installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { kind: "integrate", role: null, binding_id: null });
  if (resolving) task.integration = { plan_ref: task.contract.objective_ref, step: { resolving: { conflict_run_id: "conflict" } } };
  const message = fakeMessage(mission.id, "user", { delivery: "rejected", target_task_id: task.id });
  seedStore({ missions: [mission], tasks: [task], messages: [message] });
  const ui = renderUi(<MessageRecovery mission={mission} message={message} text="Resolve it." bodyError={false} />);
  await flushAsync(3);
  const button = ui.container.querySelector('[data-testid="message-replace-open"]');
  ui.unmount();
  return button;
}

it("자동 통합 단계의 할 일에는 다시 보내기를 열지 않는다", async () => {
  expect(await openButton(false)).toBeNull();
});

it("AI 해결 중인 통합 할 일에는 여전히 다시 보낼 수 있다", async () => {
  expect(await openButton(true)).not.toBeNull();
});
