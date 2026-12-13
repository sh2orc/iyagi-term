import { t } from "../../i18n";
import { validHandoffModel } from "../../store/preferences";
import type { HandoffRule } from "../daemon/client";
import { syncHandoffs } from "../terminal/autoHandoff";
import { handoffCandidates, type HandoffCandidate, type HandoffSource, type HandoffTarget } from "../terminal/handoff";
import type { SessionController } from "../terminal/sessionController";
import { formatLaunchError } from "../workloads/managedRunErrors";

export type HandoffController = Pick<SessionController, "handoffRules" | "reserveHandoff">;
type Choice = "auto" | HandoffTarget;
interface PlannedSwitch {
  source: HandoffSource;
  target: HandoffCandidate;
}

export function chooseHandoff(candidates: HandoffCandidate[], source: HandoffSource, choice: Choice) {
  const available = candidates.filter(target => target.kind !== source.agent && (choice === "auto" || target.kind === choice)
    && target.quota === "available" && validHandoffModel(target.provider, target.selection));
  // The verified OpenCode route uses the Codex account. Prefer a separate
  // allowance when either CLI is the source of an automatic switch.
  if (choice === "auto" && (source.agent === "codex" || source.agent === "opencode")) {
    return available.find(target => target.kind !== "opencode" && target.kind !== "codex") ?? available[0];
  }
  return available[0];
}

export function handoffAvailability(sources: readonly HandoffSource[], rows: readonly HandoffRule[], ruleId?: string | null) {
  const bySource = new Map(rows.map(row => [row.source_id, row]));
  const conflict = sources.find(source => {
    const row = bySource.get(source.sessionId);
    return row !== undefined && (!ruleId || row.automation_rule_id !== ruleId);
  });
  return { conflict, pending: sources.filter(source => !bySource.has(source.sessionId)) };
}

async function planHandoffSwitches(controller: HandoffController, sources: HandoffSource[], choice: Choice, labelFor: (id: string) => string, ruleId?: string) {
  if (!sources.length) return { switches: [], unavailable: [] };
  const rows = await syncHandoffs(() => controller.handoffRules({ action: "list" }));
  const { conflict, pending } = handoffAvailability(sources, rows, ruleId);
  if (conflict) throw new Error(t("automation.handoff.conflict", { terminal: labelFor(conflict.sessionId) }));
  // Every terminal already has this rule's reservation: nothing to add.
  if (!pending.length) return { switches: [], unavailable: [] };
  const candidates = await handoffCandidates(null);
  const switches: PlannedSwitch[] = [];
  const unavailable: HandoffSource[] = [];
  for (const source of pending) {
    const target = chooseHandoff(candidates, source, choice);
    if (target) switches.push({ source, target });
    else unavailable.push(source);
  }
  return { switches, unavailable };
}

/** Discover installations and read subscriptions once for the whole selection. */
export async function planHandoffs(controller: HandoffController, sources: HandoffSource[], choice: Choice, labelFor: (id: string) => string, ruleId?: string) {
  if (!sources.length) throw new Error(t("automation.handoff.noSources"));
  const { switches, unavailable } = await planHandoffSwitches(controller, sources, choice, labelFor, ruleId);
  const missing = unavailable[0];
  if (missing) throw new Error(t("automation.handoff.noChoice", { terminal: labelFor(missing.sessionId) }));
  return switches;
}

/** Automatic mode keeps an otherwise valid rule usable when no target currently has quota. */
export function planAutomaticHandoffs(controller: HandoffController, sources: HandoffSource[], labelFor: (id: string) => string, ruleId?: string) {
  return planHandoffSwitches(controller, sources, "auto", labelFor, ruleId);
}

/** Each daemon reservation is independent. Keep successes when another terminal closes. */
export async function armHandoffs(controller: HandoffController, plan: PlannedSwitch[], ruleId: string, labelFor: (id: string) => string) {
  const failed: string[] = [];
  for (const { source, target } of plan) {
    const requestId = crypto.randomUUID();
    try {
      await syncHandoffs(() => controller.reserveHandoff(source, target, requestId, false, ruleId));
    } catch (err) {
      // A lost response can still have committed the reservation.
      const rows = await syncHandoffs(() => controller.handoffRules({ action: "list" })).catch(() => []);
      if (rows.some(row => row.request_id === requestId && row.source_id === source.sessionId
        && row.automation_rule_id === ruleId && row.status !== "failed" && row.status !== "interrupted")) continue;
      failed.push(`${labelFor(source.sessionId)} · ${formatLaunchError(err)}`);
    }
  }
  if (failed.length) {
    throw new Error(t("automation.handoff.partial", { count: plan.length - failed.length, errors: failed.join("\n") }));
  }
  return t("automation.handoff.scheduled", { count: plan.length });
}
