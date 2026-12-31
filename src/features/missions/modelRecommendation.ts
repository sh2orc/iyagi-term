import type { Binding } from "../../generated/Binding";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import type { ProviderUsage } from "../subscriptions/types";
import { handoffQuota, quotaWindows } from "../subscriptions/quotaWindows";
import { canAssignTask, sameLaunchTarget } from "./bindingSupport";
import { sameAuthSettings } from "./usePendingBinding";

function subscription(binding: Binding) {
  if (binding.auth_route !== "subscription" || binding.credential_ref || binding.endpoint_ref) return;
  if (binding.runtime === "codex" && binding.provider_id === "openai") return "codex";
  if (binding.runtime === "claude" && binding.provider_id === "anthropic") return "claude";
  if (binding.runtime === "kimi" && binding.provider_id === "kimi") return "kimi-code";
}

// Keep the declared list order on ties. This hint never changes the selected model.
export function recommendModel(task: Task, options: Binding[], runs: Run[], usage: ProviderUsage[], now: number) {
  const limited: Binding[] = [];
  const successes = new Map<string, Run[]>();
  for (const run of runs) {
    const source = run.binding_snapshot;
    if (!source) continue;
    if (run.rate_limit && Number(run.rate_limit.resets_at_unix_ms) > now) limited.push(source);
    if (run.state !== "succeeded" || !run.ended_at || run.mission_id !== task.mission_id) continue;
    const records = successes.get(source.id) ?? [];
    records.push(run);
    successes.set(source.id, records);
  }
  let best: { binding: Binding; remaining?: number; recent: number; successes: number } | undefined;
  for (const binding of options) {
    if (!binding.enabled || !binding.model_id.trim() || !canAssignTask(binding, task.kind) ||
        binding.id === task.binding_id || limited.some(source => sameAuthSettings(source, binding))) continue;
    const source = subscription(binding);
    const sample = source ? usage.find(item => item.provider === source) : undefined;
    const quota = handoffQuota(sample, now, binding.model_id);
    if (quota === "blocked" || quota === "login") continue;
    const available = sample && quota === "available"
      ? Math.min(...quotaWindows(sample, binding.model_id).windows.map(w => w.remainingPercent)) : undefined;
    const remaining = available !== undefined && available > 0 && available <= 100 ? available : undefined;
    const recent = (successes.get(binding.id) ?? []).reduce((last, run) => {
      const at = Date.parse(run.ended_at!);
      return at > last && at <= now && sameLaunchTarget(run.binding_snapshot!, binding) ? at : last;
    }, 0);
    const evidence = binding.local_evidence;
    const count = evidence && evidence.model_id === binding.model_id && evidence.version === binding.runtime_version
      ? evidence.runs.succeeded_read_only + evidence.runs.succeeded_write : 0;
    if (!recent && !count && remaining === undefined) continue;
    const score = remaining ?? -1;
    const previous = best?.remaining ?? -1;
    if (!best || score > previous || (score === previous && (recent > best.recent ||
        (recent === best.recent && count > best.successes)))) {
      best = { binding, remaining, recent, successes: count };
    }
  }
  return best;
}
