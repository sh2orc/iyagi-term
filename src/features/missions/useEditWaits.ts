import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { editWaits, type EditWait } from "./orchestrationLanes";
import { runHoldsTask, selectMissionRuns, selectOpenDecisions, taskDecisions } from "./selectors";
import { useMissionStore } from "./store";
import type { useRepairLinks } from "./useRepairLinks";

const empty: ReadonlyMap<string, EditWait> = new Map();

function useHeldTaskIds(mission?: Mission) {
  return useMissionStore(useShallow(s => mission
    ? selectMissionRuns(s, mission.id).filter(runHoldsTask).map(run => run.task_id) : []));
}

// The detail pane also opens independently of a list. Subscribe only to its
// current writers and prerequisites, not the entire backlog.
export function useTaskEditWait(mission: Mission, task: Task, enabled: boolean) {
  const active = enabled && !task.active_run_id && mission.state === "running" && !mission.archived_at
    && task.mission_id === mission.id ? mission : undefined;
  const held = useHeldTaskIds(active);
  const peers = useMissionStore(useShallow(s => held.length ? [...held, ...task.depends_on]
    .map(id => s.tasks[id]).filter(item => item?.mission_id === mission.id) : []));
  const decisions = useMissionStore(useShallow(s => held.length ? selectOpenDecisions(s, mission.id) : []));
  return useMemo(() => {
    if (!active || !held.length) return;
    const tasks = new Map(peers.map(item => [item.id, item]));
    tasks.set(task.id, task);
    if (taskDecisions(tasks, decisions).has(task.id)) return;
    return editWaits(active, tasks, held, task).get(task.id);
  }, [active, held, peers, decisions, task]);
}

// Resolve against the whole team before filtering or paging either view.
export function useEditWaits(
  mission: Mission | undefined,
  tasks: ReadonlyMap<string, Task>,
  pending: ReadonlyMap<string, Decision>,
  repairs: ReturnType<typeof useRepairLinks>,
): ReadonlyMap<string, EditWait> {
  const active = mission?.state === "running" && !mission.archived_at ? mission : undefined;
  const held = useHeldTaskIds(active);
  return useMemo(() => {
    if (!active || !held.length) return empty;
    const waits = editWaits(active, tasks, held);
    for (const id of waits.keys()) {
      if (pending.has(id) || repairs.waitingForPlan.has(id) || repairs.sources.has(id)) waits.delete(id);
    }
    return waits.size ? waits : empty;
  }, [active, tasks, held, pending, repairs]);
}
