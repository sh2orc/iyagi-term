import { shallow } from "zustand/shallow";
import type { Binding } from "../../generated/Binding";
import type { Task } from "../../generated/Task";
import { canAssignTask } from "./bindingSupport";
import { sameAuthSettings } from "./usePendingBinding";

// Compare the launch target, ignoring the connection ID, display name and usage statistics.
function sameModelRoute(a: Binding, b: Binding) {
  return a.model_id.trim() === b.model_id.trim() && sameAuthSettings(a, b) === true;
}

export function sameModelVersion(a: Binding, b: Binding) {
  return sameModelRoute(a, b) && a.runtime_version === b.runtime_version &&
    (a.experimental_version ?? null) === (b.experimental_version ?? null);
}

export function sameLaunchSettings(a: Binding, b: Binding) {
  return sameModelRoute(a, b) && a.effort === b.effort;
}

export function sameCostAndResources(a: Binding, b: Binding) {
  return a.estimated_run_cost_usd_micros === b.estimated_run_cost_usd_micros &&
    shallow(a.resource_policy, b.resource_policy);
}

// Offer a shortcut only when changing effort cannot also change the account, cost or execution limits.
export function effortVariants(selected: Binding, candidates: readonly Binding[], task: Task, namedChoice?: Binding) {
  if (!selected.model_id.trim()) return [];
  const matches = candidates.filter(item => sameModelVersion(selected, item) && sameCostAndResources(selected, item) &&
    canAssignTask(item, task.kind));
  if (matches.length < 2 || !matches.includes(selected)) return [];
  // Keep the exact connection the user picked. Only ambiguous destinations
  // require a named choice from the main list, regardless of the search filter.
  const counts = new Map<string, number>();
  for (const item of matches) {
    const level = item.effort ?? "";
    counts.set(level, (counts.get(level) ?? 0) + 1);
  }
  return matches.filter(item => item === selected || counts.get(item.effort ?? "") === 1 ||
    (item === namedChoice && (item.effort ?? "") !== (selected.effort ?? "")));
}

export function isFailureAlternative(binding: Binding, assignedId: Task["binding_id"], failed: Binding | null) {
  if (binding.id !== assignedId && binding.id !== failed?.id) {
    // 이름과 ID만 다른 복사본은 모델 변경이 아니다. CLI 기본 모델은 동일하다고 추정하지 않는다.
    return !failed || !binding.model_id.trim() || !sameLaunchSettings(binding, failed) ||
      !sameCostAndResources(binding, failed) || binding.runtime_version !== failed.runtime_version ||
      (binding.experimental_version ?? null) !== (failed.experimental_version ?? null);
  }
  return failed?.id === binding.id && !!binding.model_id.trim() && !sameLaunchSettings(binding, failed);
}
