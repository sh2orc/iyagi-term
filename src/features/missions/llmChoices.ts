import { runtimeNames } from "./labels";
import type { SetupRoute, TeamOption } from "./QuickSetup";

/**
 * A model is what an AI coding CLI runs. Claude Code also launches GLM and MiniMax, and to the
 * person choosing a model those are LLMs of their own, not Claude.
 */
const OTHER_LLMS: Record<string, string> = { "zai-coding-plan": "GLM", "minimax-m-plan": "MiniMax" };

function launchOf(option: TeamOption) {
  const source = option.source;
  return "saved" in source
    ? { program: source.saved.program, provider: source.saved.provider_id, model: source.saved.model_id }
    : { program: source.route.detected.program, provider: source.route.provider, model: source.model };
}

const modelKey = (option: TeamOption) => {
  const { program, provider, model } = launchOf(option);
  return JSON.stringify([option.runtime, program, provider, model]);
};

/** The LLM a choice belongs to: the unit people pick by. */
export function llmOf(option: TeamOption): { key: string; name: string } {
  const { provider } = launchOf(option);
  return OTHER_LLMS[provider] ? { key: provider, name: OTHER_LLMS[provider] }
    : { key: option.runtime, name: runtimeNames[option.runtime] };
}

/** "GLM · glm-5.3" instead of "Claude Code · Z.ai Coding Plan · glm-5.3". */
export function modelLabel(route: SetupRoute, model: string): string {
  return `${OTHER_LLMS[route.provider] ?? route.label} · ${model}`;
}

/**
 * One row per CLI model. Starting a task saves the connection it ran on, one per effort, under the
 * model's own name. That record is not another model: picking the model finds it again, so it is
 * listed only while the team uses it (a copied team points at it), in place of the model's row.
 * Connections the user named or made on a key stay listed.
 */
export function menuOptions(options: TeamOption[], inUse: string[]): TeamOption[] {
  const rows = new Map<string, SetupRoute>();
  for (const option of options) if ("route" in option.source) rows.set(modelKey(option), option.source.route);
  const record = (option: TeamOption) => {
    if (!("saved" in option.source)) return false;
    const saved = option.source.saved, route = rows.get(modelKey(option));
    return !!route && saved.label === `${route.label} · ${saved.model_id}` && saved.auth_route === "subscription"
      && saved.credential_ref === null && saved.endpoint_ref === null && saved.enabled;
  };
  const standIns = new Set(options.filter(option => record(option) && inUse.includes(option.id)).map(modelKey));
  // A plan run as `glm-5.3[1m]` is written to Claude Code's transcript as `glm-5.3`, and detection
  // reads models from there: that plain id is the suffixed model again, not another one.
  const plain = (option: TeamOption) => {
    const { program, provider, model } = launchOf(option);
    return JSON.stringify([program, provider, model.replace(/\[[^\]]*\]$/, "")]);
  };
  const suffixed = new Set(options.filter(option => "route" in option.source && launchOf(option).model.endsWith("]")).map(plain));
  const echo = (option: TeamOption) => "route" in option.source && !!OTHER_LLMS[launchOf(option).provider]
    && !launchOf(option).model.endsWith("]") && suffixed.has(plain(option));
  // A row a role holds always stays, or that role's menu would show no choice for it.
  return options.filter(option => inUse.includes(option.id)
    || !(record(option) || echo(option) || "route" in option.source && standIns.has(modelKey(option))));
}

/** One shortcut per LLM that can start now: its first model. */
export function llmShortcuts(options: TeamOption[]): TeamOption[] {
  const first = new Map<string, TeamOption>();
  for (const option of options) {
    if (!("route" in option.source)) continue;
    const { keyStore, detected } = option.source.route;
    if (!keyStore && detected.login === "not_found") continue;
    const { key } = llmOf(option);
    if (!first.has(key)) first.set(key, option);
  }
  return [...first.values()];
}

/** How many roles each LLM holds, in the order the roles are listed. */
export function llmMix(picked: (TeamOption | undefined)[]) {
  const mix = new Map<string, { name: string; runtime: TeamOption["runtime"]; count: number }>();
  for (const option of picked) {
    if (!option) continue;
    const { key, name } = llmOf(option);
    const entry = mix.get(key) ?? { name, runtime: option.runtime, count: 0 };
    entry.count += 1;
    mix.set(key, entry);
  }
  return [...mix].map(([key, entry]) => ({ key, ...entry }));
}
