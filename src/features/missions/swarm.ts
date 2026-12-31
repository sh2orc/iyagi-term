import type { Binding } from "../../generated/Binding";
import type { Role } from "../../generated/Role";
import type { RoleBinding } from "../../generated/RoleBinding";
import { safeSwarm } from "./createDraft";
import { otherLlm } from "./llmNames";
import { runtimeNames } from "./labels";
import { defaultModel, effortLevels, isUnverifiedGrade, routeBinding, routeGrade, routeModelChoices, routeRoles, type KeyStore, type SetupRoute } from "./QuickSetup";

/** What still stands between an installed CLI and its first task. */
export type SwarmStatus = "ready" | "consent" | "login" | "key" | "install" | "manual";
/** One CLI that takes part, with the model it runs. */
export interface SwarmPick { key: string; model: string; effort: string }
/** `picks` stays undefined until the person changes the suggested crew. */
export interface SwarmDraft { picks?: SwarmPick[]; lead?: string }
export interface SwarmCli {
  key: string;
  name: string;
  route: SetupRoute;
  models: string[];
  roles: readonly Role[];
  status: SwarmStatus;
  /** Signed in and allowed to run without another question: joins the first swarm by itself. */
  joins: boolean;
  start: SwarmPick;
}

/** `glm-5.3` in Claude Code's transcript is `glm-5.3[1m]` again, not another model. */
function distinctModels(route: SetupRoute): string[] {
  const models = routeModelChoices(route);
  if (!route.keyStore) return models;
  const suffixed = new Set(models.filter(model => model.endsWith("]")).map(model => model.replace(/\[[^\]]*\]$/, "")));
  return models.filter(model => !suffixed.has(model));
}

/** An unverified version needs one consent per connection. A saved one keeps counting. */
export function priorConsent(cli: Pick<SwarmCli, "route">, pick: SwarmPick, saved: Binding[]): Binding | undefined {
  const binding = routeBinding(saved, cli.route, pick.model, pick.effort || null);
  return binding?.experimental_version ? binding : undefined;
}

export function swarmClis(routes: SetupRoute[], keys: Record<KeyStore, boolean | null>, saved: Binding[]): SwarmCli[] {
  return routes.map(route => {
    const { detected, key } = route, grade = routeGrade(route);
    const models = distinctModels(route), roles = routeRoles(route), unverified = isUnverifiedGrade(grade);
    const status: SwarmStatus = detected.installation !== "verified" || !detected.program || grade === "not_installed" ? "install"
      : route.keyStore ? keys[route.keyStore] === false ? "key" : "consent"
      : detected.login === "not_found" ? "login"
      : unverified ? "consent" : "ready";
    const usable = detected.runtime !== "opencode" && roles.includes("builder") && models.length > 0 && (!unverified || !!detected.version);
    const preferred: SwarmPick = { key, model: defaultModel(route), effort: "" };
    // Start on a connection that was already accepted rather than ask again for its neighbour.
    const accepted = status !== "consent" || priorConsent({ route }, preferred, saved) ? undefined
      : saved.find(binding => binding.experimental_version && models.includes(binding.model_id)
        && routeBinding(saved, route, binding.model_id, binding.effort ?? null)?.id === binding.id);
    const start = accepted ? { key, model: accepted.model_id, effort: accepted.effort ?? "" } : preferred;
    return {
      key, name: otherLlm(detected.runtime, route.provider) ?? runtimeNames[detected.runtime], route, models, roles, start,
      status: (status === "ready" || status === "consent") && !usable ? "manual" : status,
      joins: usable && (status === "ready" ? detected.login === "found"
        : status === "consent" && (route.keyStore ? keys[route.keyStore] === true : detected.login === "found")
          && !!priorConsent({ route }, start, saved)),
    };
  });
}

export const canJoin = (cli: SwarmCli) => cli.status === "ready" || cli.status === "consent";

/** The crew on screen: the person's choice, else the last one started, else every CLI that joins by itself. */
export function swarmPicks(clis: SwarmCli[], draft: SwarmDraft, last: SwarmDraft | null): { cli: SwarmCli; pick: SwarmPick }[] {
  const usable = (picks: SwarmPick[] | undefined) => clis.flatMap(cli => {
    const pick = canJoin(cli) && picks?.find(item => item.key === cli.key);
    if (!pick) return [];
    const model = cli.models.includes(pick.model) ? pick.model : cli.start.model;
    const effort = effortLevels(cli.route, model).includes(pick.effort) ? pick.effort : "";
    return [{ cli, pick: { key: cli.key, model, effort } }];
  });
  if (draft.picks) return usable(draft.picks);
  const again = usable(last?.picks);
  return again.length ? again : clis.filter(cli => cli.joins).map(cli => ({ cli, pick: cli.start }));
}

export interface SwarmCrew { lead: SwarmCli; backups: SwarmCli[]; builders: SwarmCli[]; reviewer?: SwarmCli; integrator?: SwarmCli }

/** Everyone builds. One plans and merges, the others can plan when it fails, and a different LLM reviews when there is one. */
export function swarmCrew(members: SwarmCli[], lead: string | undefined, review: boolean): SwarmCrew | null {
  const can = (role: Role) => members.filter(cli => cli.roles.includes(role));
  const leads = can("lead"), builders = can("builder"), reviewers = can("reviewer"), integrators = can("integrator");
  const head = leads.find(cli => cli.key === lead) ?? leads[0];
  const reviewer = reviewers.find(cli => cli !== head) ?? reviewers[0];
  if (!head || !builders.length || (review && !reviewer)) return null;
  return { lead: head, backups: leads.filter(cli => cli !== head), builders, reviewer: review ? reviewer : undefined, integrator: integrators.find(cli => cli === head) ?? integrators[0] };
}

export function crewBindings(crew: SwarmCrew, id: (cli: SwarmCli) => string): RoleBinding[] {
  const entry = (role: Role, cli: SwarmCli): RoleBinding => ({ role, primary_binding_id: id(cli), fallback_binding_ids: [] });
  const [first, ...rest] = crew.builders;
  return [
    { ...entry("lead", crew.lead), fallback_binding_ids: crew.backups.map(id) },
    { ...entry("builder", first), ...(rest.length && { pool_binding_ids: rest.map(id) }) },
    ...(crew.reviewer ? [entry("reviewer", crew.reviewer)] : []),
    ...(crew.integrator ? [entry("integrator", crew.integrator)] : []),
  ];
}

/** `templateId: null` is a team put together by hand for one task. */
export type LastCrew = { swarm: SwarmDraft } | { templateId: string | null };
const LAST_CREW = "iyagi.missionCrew.v1";

export function lastCrew(): LastCrew | null {
  try {
    const value = JSON.parse(localStorage.getItem(LAST_CREW) ?? "null");
    if (value?.templateId === null || typeof value?.templateId === "string") return { templateId: value.templateId };
    const swarm = safeSwarm(value?.swarm);
    return swarm?.picks?.length ? { swarm } : null;
  } catch { return null; }
}

export function rememberCrew(crew: LastCrew): void {
  try { localStorage.setItem(LAST_CREW, JSON.stringify(crew)); } catch { /* The next dialog suggests a crew again. */ }
}
