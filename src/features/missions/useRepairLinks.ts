import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { Task } from "../../generated/Task";
import type { TaskStatusDisplay } from "./labels";
import { selectOpenDecisions, selectRepairOwners, selectTaskList, taskDecisions } from "./selectors";
import { useMissionStore } from "./store";

export function repairDisplay(task: Task): TaskStatusDisplay {
  if (task.state === "succeeded") return { glyph: "◷", labelKey: "missions.requiredRepair.applyPending" };
  return task.state === "blocked"
    ? { glyph: "◷", labelKey: "missions.blocked.awaitingDependency" }
    : { glyph: "↗", labelKey: "missions.requiredRepair.assigned" };
}

const empty = {
  waitingForPlan: new Map<string, Task>(),
  sources: new Map<string, Task[]>(),
  applying: new Set<string>(),
};

// Keep the real failed attempts intact. Only the view groups them and their
// dependent work under the latest Lead plan, while explicit requests win.
export function useRepairLinks(missionId: string | null, pending?: ReadonlyMap<string, Decision>) {
  const owners = useMissionStore(useShallow(s => {
    if (!missionId) return null;
    const mission = s.missions[missionId];
    if (!mission || mission.archived_at || !["running", "paused", "pausing"].includes(mission.state)) return null;
    const plans = selectRepairOwners(s, missionId);
    return plans.size ? plans : null;
  }));
  const tasks = useMissionStore(s => owners && missionId ? selectTaskList(s, missionId) : null);
  const decisions = useMissionStore(useShallow(s => owners && missionId && !pending ? selectOpenDecisions(s, missionId) : null));
  return useMemo(() => {
    if (!owners || !tasks) return empty;
    const byId = new Map(tasks.map(task => [task.id, task]));
    const requests = pending ?? taskDecisions(byId, decisions ?? []);
    return repairLinks(byId, owners, requests);
  }, [owners, tasks, pending, decisions]);
}

// The fleet inspector reads its own paginated snapshot. It must never mix it
// with tasks or runs from a previously opened mission tab.
export function repairLinks(byId: ReadonlyMap<string, Task>, owners: ReadonlyMap<string, Task>,
  requests: ReadonlyMap<string, Decision>) {
  if (!owners.size) return empty;
  const sources = new Map<string, Task[]>();
  const waitingForPlan = new Map<string, Task>();
  const applying = new Set<string>();
  owners.forEach((plan, id) => {
    const source = byId.get(id);
    if (!source || requests.has(id)) return;
    waitingForPlan.set(id, plan);
    const group = sources.get(plan.id) ?? [];
    group.push(source);
    sources.set(plan.id, group);
    if (plan.state === "succeeded") applying.add(plan.id);
  });
  const children = new Map<string, Task[]>();
  for (const task of byId.values()) {
    if (task.state !== "blocked" || task.blocked_code !== "dependency_failed" ||
        task.active_run_id || requests.has(task.id)) continue;
    for (const parent of task.depends_on) {
      const group = children.get(parent) ?? [];
      group.push(task);
      children.set(parent, group);
    }
  }
  // Map iteration visits newly added descendants, regardless of task order.
  for (const [id, plan] of waitingForPlan) {
    for (const child of children.get(id) ?? []) {
      if (!waitingForPlan.has(child.id) && child.depends_on.every(parent =>
        byId.get(parent)?.state === "succeeded" || waitingForPlan.get(parent) === plan)) {
        waitingForPlan.set(child.id, plan);
      }
    }
  }
  return { waitingForPlan, sources, applying };
}
