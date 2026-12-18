import type { AutomationRule } from "../../generated/AutomationRule";

/**
 * The one active rule whose AI drives this terminal. A one-shot launch leaves that rule
 * on the source; only the rule's own quota switch carries it over. Several rules or none
 * leave the choice to the person.
 */
export function drivingRule(rules: readonly AutomationRule[], sessionId: string): AutomationRule | undefined {
  const driving = rules.filter(rule => rule.status === "active" && rule.spec.writer != null
    && rule.spec.trigger?.kind !== "manual_context"
    && rule.targets.some(target => target.session_id === sessionId && target.phase !== "done"));
  return driving.length === 1 ? driving[0] : undefined;
}
