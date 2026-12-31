import { create } from "zustand";
import type { Task } from "../../generated/Task";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import "./cliUseI18n";
import { checkCodexSession, usesCodexLogin } from "./codexSession";
import { StaleActionError } from "./errors";
import { modelText } from "./labels";
import { missionReadGuard, useMissionConnectionStore } from "./missionConnection";
import { mutateWithResync } from "./mutation";
import type { OfficeBinding } from "./officeAssignment";
import { newRequestId } from "./requestId";
import { runHoldsTask, selectPrimaryRun, selectTaskActionGuard, taskActionGuardHolds } from "./selectors";
import { syncMissionFromHint, useMissionStore } from "./store";
import { matchesReviewedBinding } from "./usePendingBinding";
import { claimTaskControls } from "./usePendingTaskControl";

interface TaskSwitch {
  target: OfficeBinding;
  attempt: number;
  /** 있으면 다시 시작하지 못한 이유. 할 일을 여는 화면이 보여 주고 지운다. */
  error?: unknown;
}

/** 멈추는 중인 할 일과 이어서 쓸 연결. 실행 상세를 떠나도 이어지므로 화면 밖에 둔다. */
export const useTaskSwitches = create<Record<string, TaskSwitch>>(() => ({}));

export function dropTaskSwitch(taskId: string): void {
  useTaskSwitches.setState(all => {
    const rest = { ...all };
    delete rest[taskId];
    return rest;
  }, true);
}

/**
 * 실행이 끝나면 고른 연결로 같은 할 일을 다시 시작한다. 중단 요청은 부른 쪽이 보내고, 실패하면 dropTaskSwitch로 거둔다.
 * 그 요청이 할 일을 잡고 있는 동안 실행이 먼저 끝날 수 있으므로, 놓은 뒤에 돌려준 함수를 불러야 지켜보기 시작한다.
 */
export function restartWhenStopped(task: Task, target: OfficeBinding): () => void {
  const client = getMissionClient();
  if (!client) return () => {};
  const connected = missionReadGuard(client);
  const entry: TaskSwitch = { target, attempt: task.attempt_count };
  const fail = (error: unknown) => {
    useTaskSwitches.setState({ [task.id]: { ...entry, error } });
    useWorkbenchStore.getState().setToast(t(connected() ? "missions.cliSwitch.failed" : "missions.cliSwitch.lost",
      { task: task.title, model: modelText(target) }));
  };
  const restart = async (stopped: Task) => {
    const release = claimTaskControls([task.id], "retry");
    // 그사이 다른 화면에서 직접 다시 시작했다면 그 요청을 따른다.
    if (!release) return dropTaskSwitch(task.id);
    const guard = selectTaskActionGuard(useMissionStore.getState(), stopped);
    try {
      const result = await mutateWithResync(task.mission_id, async mission => {
        const binding = (await client.bindingList()).bindings.find(item => item.id === target.id);
        if (!binding || !matchesReviewedBinding(target, binding, task.kind)) throw new StaleActionError();
        if (usesCodexLogin(binding)) await checkCodexSession(client, binding, [task.kind], mission.policy);
        if (!connected() || !taskActionGuardHolds(useMissionStore.getState(), guard)) throw new StaleActionError();
        return client.missionTaskControl({
          request_id: newRequestId(), mission_id: mission.id, expected_revision: mission.revision, task_id: task.id,
          action: "retry", binding_id: binding.id, expected_binding_revision: binding.revision,
        });
      }, connected);
      dropTaskSwitch(task.id);
      if (connected()) await syncMissionFromHint(task.mission_id, result.event_seq);
    } catch (error) {
      fail(error);
    } finally {
      release();
    }
  };
  let stops: (() => void)[] = [];
  const check = () => {
    const state = useMissionStore.getState();
    const latest = state.tasks[task.id];
    const mission = state.missions[task.mission_id];
    let next: () => unknown;
    if (useTaskSwitches.getState()[task.id] !== entry) next = () => {};
    else if (!connected()) next = () => fail(new StaleActionError());
    // 중단하기 전에 끝났거나 작업 전체가 멈췄으면 다시 시작할 것이 없다.
    else if (!latest || !mission || latest.attempt_count !== entry.attempt || !["running", "paused", "pausing"].includes(mission.state) ||
      ["succeeded", "failed", "superseded"].includes(latest.state)) next = () => dropTaskSwitch(task.id);
    else if (latest.state === "cancelled" && !latest.active_run_id && !runHoldsTask(selectPrimaryRun(state, latest))) next = () => restart(latest);
    else return;
    for (const stop of stops) stop();
    next();
  };
  useTaskSwitches.setState({ [task.id]: entry });
  return () => {
    stops = [useTaskSwitches.subscribe(check), useMissionStore.subscribe(check),
      useMissionConnectionStore.subscribe(check), subscribeMissionClient(check)];
    check();
  };
}
