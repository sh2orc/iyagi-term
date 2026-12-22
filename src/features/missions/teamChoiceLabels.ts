import type { Binding } from "../../generated/Binding";
import type { TeamTemplate } from "../../generated/TeamTemplate";
import { metadataText } from "../../store/metadata";
import { missionRoleBindings, REVIEWED_TEAM_ROLES, teamRequiresReview } from "./configuration";
import type { MissionTeamDraft } from "./createDraft";
import { missionTitleIds, repeatedMissionTitles, runtimeNames, type LabelTranslate } from "./labels";

export function effortCaption(t: LabelTranslate, levels: readonly string[]) {
  if (!levels.length) return "";
  if (levels.some(level => level !== levels[0])) return t("missions.teamPicker.mixedEffort");
  return "Effort " + (levels[0] || t("missions.settings.effortDefault"));
}

/** Never substitute the saved effort for an explicit reset to the model default. */
export function editedEffort(t: LabelTranslate, draft: MissionTeamDraft, review: boolean, bindings: Binding[] | null) {
  const levels: string[] = [];
  for (const role of REVIEWED_TEAM_ROLES) {
    if (!review && role === "reviewer") continue;
    const pick = draft.picks[role];
    if (!pick) continue;
    const override = draft.roleEfforts?.[role] ?? draft.efforts[pick];
    if (override !== undefined) levels.push(override);
    else {
      const saved = bindings?.find(binding => binding.id === pick);
      if (!saved) return "";
      levels.push(saved.effort ?? "");
    }
  }
  return effortCaption(t, levels);
}

const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ");

/** Only expand ambiguous choices. Compare active primary assignments, never backup models. */
export function teamChoiceLabels(t: LabelTranslate, teams: readonly TeamTemplate[], bindings: Binding[] | null,
  reviewChoice: boolean | null) {
  const catalog = new Map(bindings?.filter(binding => binding.enabled).map(binding => [binding.id, binding]));
  const choices = teams.map(team => {
    const review = reviewChoice ?? teamRequiresReview(team);
    const roles = missionRoleBindings(team.role_bindings, review);
    const active = roles.flatMap(role => {
      const binding = catalog.get(role.primary_binding_id);
      return binding ? [binding] : [];
    });
    const cli = [...new Set(active.map(binding => runtimeNames[binding.runtime]))].join(", ");
    const complete = active.length === roles.length;
    const models = complete ? [...new Set(active.map(binding => binding.model_id))].filter(Boolean).join(" / ") : "";
    const effort = complete && active.some(binding => binding.runtime === "codex" || binding.effort)
      ? effortCaption(t, active.map(binding => binding.effort ?? "")) : "";
    return { id: team.id, revision: team.revision, review, label: team.label, cli, models, effort,
      title: join(team.label, cli) };
  });
  const names = missionTitleIds(choices.map(item => ({ id: item.id, title: item.label })), "");
  const repeated = repeatedMissionTitles(choices, "");
  const options = choices.map(item => {
    const hint = repeated.has(item.title) ? join(item.cli, item.models, item.effort) : item.cli;
    return { ...item, hint, title: join(item.label, hint) };
  });
  const suffixes = missionTitleIds(options, "");
  return new Map(options.map(item => {
    const suffix = suffixes.get(item.id);
    const saved = join(item.title, suffix);
    const hint = names.has(item.id) ? metadataText(item.hint) : "";
    return [item.id, {
      revision: item.revision, review: item.review, saved, suffix,
      name: names.has(item.id) ? saved : item.label,
      compact: names.has(item.id) ? join(item.label, item.models || item.cli, suffix) : item.label,
      // An edit can replace both the CLI and the effort. Keep the source team unambiguous.
      editName: join(item.label, names.get(item.id)),
      preview: hint === "[redacted]" ? "" : hint,
      summary: join(item.label, item.cli, item.models, item.effort, suffix),
      effort: item.effort,
    }];
  }));
}
