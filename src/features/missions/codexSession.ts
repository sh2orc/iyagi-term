import type { Binding } from "../../generated/Binding";
import type { Policy } from "../../generated/Policy";
import type { RoleBinding } from "../../generated/RoleBinding";
import type { Run } from "../../generated/Run";
import type { TaskKind } from "../../generated/TaskKind";
import type { DaemonClient } from "../daemon/client";
import { canAssignRole, roleTaskKind, sameBindingSelection, writesWorkspace } from "./bindingSupport";
import { missionError, StaleActionError, type MissionTranslate, type MissionUiError } from "./errors";
import { roleLabel } from "./labels";

export function usesCodexLogin(binding: Binding) {
  return binding.runtime === "codex" && binding.auth_route === "subscription" && binding.provider_id === "openai";
}

// The same model may be assigned to several roles with different workspace access.
export function sessionTargets(roles: readonly RoleBinding[], bindings: readonly Binding[]) {
  const targets = new Map<string, { binding: Binding; roles: RoleBinding["role"][] }>();
  for (const { primary_binding_id: id, role } of roles) {
    const binding = bindings.find(item => item.id === id);
    if (!binding || !usesCodexLogin(binding)) continue;
    const target = targets.get(id) ?? { binding, roles: [] as RoleBinding["role"][] };
    target.roles.push(role);
    targets.set(id, target);
  }
  return [...targets.values()].map(target => ({ ...target, kinds: target.roles.map(roleTaskKind) }));
}

type SessionTarget = Pick<ReturnType<typeof sessionTargets>[number], "binding" | "roles">;

function sessionSelection({ binding, roles }: SessionTarget) {
  return { id: binding.id, model: binding.model_id, effort: binding.effort, roles: [...roles] };
}

export function sessionLabel(t: MissionTranslate, { roles, model, effort }: ReturnType<typeof sessionSelection>) {
  const who = roles.map(role => roleLabel(t, role)).join(", ");
  return [who, model, effort && "Effort " + effort].filter(Boolean).join(" · ");
}

// Progress belongs to the open diagnostic only. Do not store the binding,
// credential references or an authorization result in the form.
export type TeamCheckProgress = {
  sessions: (ReturnType<typeof sessionSelection> & { revision: string })[];
  index: number;
};

export function sessionSelections(targets: readonly SessionTarget[]) {
  return targets.map(target => ({ ...sessionSelection(target), revision: target.binding.revision }));
}

export function canRecheckSession(issue: MissionUiError | undefined | null) {
  return issue?.action === "retry" || issue?.reasonCode === "codex_connection";
}

export function stoppedSummary(t: MissionTranslate, stopped?: TeamCheckProgress) {
  if (!stopped || stopped.sessions.length < 2) return undefined;
  const { sessions, index } = stopped;
  const roles = (items: typeof sessions) => items.flatMap(item => item.roles.map(role => roleLabel(t, role))).join(", ");
  return [
    t("missions.codexSession.stopped", { index: index + 1, total: sessions.length }),
    index > 0 && t("missions.codexSession.passed", { roles: roles(sessions.slice(0, index)) }),
    index + 1 < sessions.length && t("missions.codexSession.pending", { roles: roles(sessions.slice(index + 1)) }),
  ].filter(Boolean).join(" · ");
}

// null is a known CLI default. Missing evidence must not be treated as a rejected default.
export function withSessionEffort(t: MissionTranslate, error: MissionUiError, effort?: Binding["effort"]) {
  return error.reasonCode === "codex_effort" && effort === null
    ? { ...error, message: t("missions.codexSession.defaultEffortRejected") } : error;
}

// Keep the failing selection alongside the RPC error, without retaining credentials.
export class TeamSessionError extends Error {
  readonly selection;
  constructor(target: SessionTarget, readonly failure: unknown, readonly stopped?: TeamCheckProgress) {
    super("Team session check failed");
    this.selection = sessionSelection(target);
  }

  describe(t: MissionTranslate) {
    const { model, effort, roles } = this.selection;
    const error = withSessionEffort(t, missionError(t, this.failure), effort);
    const message = [sessionLabel(t, this.selection), error.message].filter(Boolean).join(" · ");
    // A resolved effort variant can have a different ID from the picker option.
    // Preserve the exact group that was checked, including per-role overrides.
    const rejectedEffort = error.reasonCode === "codex_effort" && effort ? { model, effort, roles } : undefined;
    return { ...error, message, session: { ...this.selection, role: roles[0] }, rejectedEffort };
  }
}

export type FailedSession = ReturnType<TeamSessionError["describe"]>["session"];
export type RejectedEffort = NonNullable<ReturnType<TeamSessionError["describe"]>["rejectedEffort"]>;

// A failed connection can be replaced without leaving the form. Keep access
// decisions, stale revisions and unsupported effort on their specific paths.
export function canSwitchSessionModel(reason: string | null) {
  return reason === "codex_connection" || reason === "codex_timeout" || reason === "codex_rate_limit" ||
    reason === "codex_auth" || reason === "codex_catalog" || reason === "codex_initialize" || reason === "codex_rejected";
}

export type TeamCheckPlan = { assigned: readonly RoleBinding[]; bindings: readonly Binding[] };
export type SessionPolicy = Pick<Policy, "full_access" | "allow_network">;

export class TeamBindingsChangedError extends StaleActionError {
  constructor(readonly bindings: Binding[], readonly roles: RoleBinding["role"][]) {
    super();
  }
}

// Saving without opening a session still needs a consistent set of role
// assignments, including those prepared before a slower CLI finished.
export async function ensureTeamBindings(client: Pick<DaemonClient, "bindingList">,
  plan: TeamCheckPlan, current: () => boolean) {
  if (!current()) throw new StaleActionError();
  const { bindings } = await client.bindingList();
  if (!current()) throw new StaleActionError();
  const changed = plan.assigned.filter(({ role, primary_binding_id: id }) => {
    const before = plan.bindings.find(item => item.id === id);
    const after = bindings.find(item => item.id === id);
    return !before || !after || !sameBindingSelection(before, after) || !canAssignRole(after, role);
  });
  if (changed.length) throw new TeamBindingsChangedError(bindings, changed.map(entry => entry.role));
}

// Session checks may span several CLIs. Re-read the complete group after the
// last response so an edit to the first connection cannot pass unnoticed.
export async function checkTeamSessions(client: Pick<DaemonClient, "bindingProbe" | "bindingList">,
  plan: TeamCheckPlan, policy: SessionPolicy, current: () => boolean,
  diagnostic?: { resume?: TeamCheckProgress; progress: (value: TeamCheckProgress) => void }) {
  const targets = sessionTargets(plan.assigned, plan.bindings);
  const sessions = sessionSelections(targets);
  const resume = diagnostic?.resume;
  if (resume) {
    // Never skip a different group, even if two roles use the same model.
    // Verify the live catalog before probing, including the completed prefix.
    if (!sessions[resume.index] || JSON.stringify(sessions) !== JSON.stringify(resume.sessions))
      throw new StaleActionError();
    await ensureTeamBindings(client, plan, current);
  }
  for (const [index, target] of targets.entries()) {
    if (resume && index < resume.index) continue;
    if (!current()) throw new StaleActionError();
    const step = { index, sessions };
    diagnostic?.progress(step);
    try {
      await checkCodexSession(client, target.binding, target.kinds, policy);
    } catch (cause) {
      if (!current() || cause instanceof StaleActionError) throw new StaleActionError();
      throw new TeamSessionError(target, cause, step);
    }
  }
  await ensureTeamBindings(client, plan, current);
  return targets;
}

export async function checkCodexSession(client: Pick<DaemonClient, "bindingProbe">, binding: Binding,
  kinds: readonly TaskKind[], policy: Pick<Policy, "full_access" | "allow_network">) {
  const result = await client.bindingProbe({
    binding_id: binding.id,
    session_check: {
      expected_revision: binding.revision, full_access: !!policy.full_access, allow_network: policy.allow_network,
      read_only: kinds.some(kind => !writesWorkspace(kind)), writable: kinds.some(writesWorkspace),
    },
  });
  if (result.installation !== "verified" || result.binding.revision !== binding.revision ||
      !sameBindingSelection(binding, result.binding)) throw new StaleActionError();
}

// Historical daemons saved only the stage. Recognize only exact daemon messages,
// never render untrusted CLI output as an instruction or change retry eligibility.
export function sessionResult(run: Run | null) {
  const ref = run?.result_ref;
  return run?.state === "failed" && run.binding_snapshot?.runtime === "codex" &&
    ref?.media_type.split(";")[0] === "text/plain" && Number(ref.bytes) <= 384 ? ref : null;
}

export function sessionFailure(t: MissionTranslate, text: string | null, effort?: Binding["effort"]) {
  return sessionDiagnosis(t, text, effort)?.message ?? null;
}

export function sessionDiagnosis(t: MissionTranslate, text: string | null, effort?: Binding["effort"]) {
  if (!text) return null;
  if (text === "thread/start was rejected") return { message: t("missions.codexSession.legacy"), reasonCode: null };
  if (text === "turn/start was rejected") return { message: t("missions.codexSession.turn"), reasonCode: null };
  if (text === "initialize was rejected") return { message: t("missions.codexSession.initialize"), reasonCode: null };
  const match = /^Codex (initialize|thread\/start|turn\/start|model\/list) rejected \[(auth|model|policy|rate_limit|experimental|permissions|effort|config|parameters|rejected|catalog)\](?: \(RPC (?:-?\d+|unknown)\))?$/.exec(text);
  if (!match) return null;
  const [, stage, reason] = match;
  if (reason === "catalog") return { message: t("missions.codexSession.catalog"), reasonCode: "codex_catalog" };
  const where = stage === "thread/start" ? "thread" : stage === "turn/start" ? "turn" : stage === "initialize" ? "initialize" : "list";
  const advice = reason === "effort" && effort === null ? "defaultEffortRejected" : reason;
  const message = [t("missions.codexSession." + where), t("missions.codexSession." + advice)].join(" ");
  return { message, reasonCode: "codex_" + reason };
}
