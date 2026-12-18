import { t } from "../../i18n";
import { validHandoffModel } from "../../store/preferences";
import { RpcClientError, type HandoffRule } from "../daemon/client";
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

/**
 * 데몬이 한도 전환 예약을 거절할 때 남기는 문장 → 할 일이 적힌 기존 문구와, 그 문구가 터미널
 * 이름을 이미 들고 있는지. 예약 거절에는 reason code가 없어 문장으로 맞춘다(AI 실패 원인을
 * 가리는 automationLoopStatus의 CAUSES와 같은 방식). 예전에는 "실행 등록 실패(INVALID_STATE):
 * source already has a handoff"로 보였다 — 일어나지 않은 실행 등록이고 데몬의 영어 문장이라
 * 다음에 할 일이 없었다.
 */
type ReserveRefusal = readonly [sentence: (terminal: string) => string, namesTerminal: boolean];

const RESERVE_REFUSALS: ReadonlyMap<string, ReserveRefusal> = new Map<string, ReserveRefusal>([
  ["source already has a handoff", [terminal => t("automation.handoff.conflict", { terminal }), true]],
  ["AI automation rule is no longer active", [() => t("automation.handoff.needsActive"), false]],
  ["AI automation target changed", [() => t("automation.error.rejected.automation_target_missing"), false]],
]);

/** 알려진 예약 거절 한 줄. 모르는 거절이면 null — 호출자가 터미널 이름과 원문을 보인다. */
function reserveRefusalLine(error: unknown, terminal: string): string | null {
  if (!(error instanceof RpcClientError) || error.code !== "INVALID_STATE") return null;
  const refusal = RESERVE_REFUSALS.get(error.message.trim());
  if (!refusal) return null;
  const [sentence, namesTerminal] = refusal;
  const text = sentence(terminal);
  // 규칙 쪽 사정의 거절은 어느 터미널이 빠졌는지 이름 없이는 알 수 없다.
  return namesTerminal ? text : `${terminal} · ${text}`;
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
      const terminal = labelFor(source.sessionId);
      failed.push(reserveRefusalLine(err, terminal) ?? `${terminal} · ${formatLaunchError(err)}`);
    }
  }
  if (failed.length) {
    throw new Error(t("automation.handoff.partial", { count: plan.length - failed.length, errors: failed.join("\n") }));
  }
  return t("automation.handoff.scheduled", { count: plan.length });
}
