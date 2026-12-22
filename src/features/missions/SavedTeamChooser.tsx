import { useMemo, useState } from "react";
import { searchText, usePickerSearch } from "./usePickerSearch";
import type { Binding } from "../../generated/Binding";
import type { Role } from "../../generated/Role";
import type { TeamTemplate } from "../../generated/TeamTemplate";
import { useI18n } from "../../i18n";
import { checkTeamRoles, missionRoleBindings, REVIEWED_TEAM_ROLES, teamRequiresReview } from "./configuration";
import { distinctBindingNames, explicitEffort, matchesModelTerm, roleLabel } from "./labels";
import { teamChoiceLabels } from "./teamChoiceLabels";
import { MissionIcon } from "./MissionIcon";
import "./savedTeamChooser.css";

type Props = {
  mode: "select" | "copy";
  teams: readonly TeamTemplate[];
  bindings: Binding[] | null;
  review: boolean | null;
  currentId?: string;
  disabled: boolean;
  choose: (team: TeamTemplate) => void;
};

const roleNames: Partial<Record<Role, string>> = {
  lead: "missions.flow.planning", builder: "missions.flow.implementing",
  reviewer: "missions.flow.reviewing", integrator: "missions.flow.integrating",
};

/** The comparison uses the same catalog and review override as the editor. Opening it performs no RPCs. */
export function SavedTeamChooser({ mode, teams, bindings, review, currentId, disabled, choose }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { id, trigger, input, results, query, changeQuery, terms, close, onKeyDown } = usePickerSearch(open, setOpen);
  const copy = mode === "copy";
  const cards = useMemo(() => {
    if (!open || !bindings) return [];
    const catalog = new Map(bindings.map(binding => [binding.id, binding]));
    const displayName = distinctBindingNames(bindings);
    const choices = teamChoiceLabels(t, teams, bindings, review);
    const current = teams.find(team => team.id === currentId);
    const ordered = current ? [current, ...teams.filter(team => team !== current)] : teams;
    return ordered.map(team => {
      const includeReview = review ?? teamRequiresReview(team);
      const active = missionRoleBindings(team.role_bindings, includeReview);
      const groups = new Map<string, Role[]>();
      for (const { primary_binding_id: key, role } of active) {
        if (copy && !REVIEWED_TEAM_ROLES.includes(role)) continue;
        const roles = groups.get(key) ?? [];
        roles.push(role);
        groups.set(key, roles);
      }
      const assigned: Binding[] = [];
      const models = Array.from(groups, ([key, roles]) => {
        const binding = catalog.get(key);
        if (binding) assigned.push(binding);
        const tasks = roles.map(role => {
          const key = roleNames[role];
          return key ? t(key) : roleLabel(t, role);
        }).join(" · ");
        const level = binding && (binding.effort || t("missions.settings.effortDefault"));
        const label = binding ? displayName(binding) + (binding.effort ? "" : " · Effort " + level)
          : t("missions.team.unavailable");
        const search = searchText([label, tasks, ...roles.map(role => roleLabel(t, role))].join(" "));
        return { key, roles, tasks, runtime: binding?.runtime, label, search, level: level && searchText(level) };
      });
      const { missing, experimental } = checkTeamRoles(team, assigned, includeReview);
      const suffix = choices.get(team.id)?.suffix;
      const name = suffix ? team.label + " · " + suffix : team.label;
      const search = searchText(name);
      // A team without a reviewer can seed a reviewed draft. Leave that required slot empty.
      const needsReviewer = copy && missing.length === 1 && missing[0] === "reviewer" &&
        !active.some(entry => entry.role === "reviewer");
      const blocked = copy && !!missing.length && !needsReviewer;
      return { team, name, models, search, includeReview, missing, experimental, blocked, needsReviewer };
    });
  }, [open, teams, bindings, currentId, review, copy, t]);
  const requestedLevel = explicitEffort(terms, term => term === searchText(t("missions.settings.effortDefault")) ||
    cards.some(card => card.models.some(model => model.level === term)));
  const requestedRoles = requestedLevel ? REVIEWED_TEAM_ROLES.filter(role => {
    const key = roleNames[role];
    return terms.includes(role) || (key && terms.includes(searchText(t(key))));
  }) : [];
  // For an explicit effort query, the role and level must belong to the same
  // assignment. Ordinary text can still describe several members of a team.
  const matches = cards.filter(card => requestedLevel
    ? card.models.some(model => model.level === requestedLevel && requestedRoles.every(role => model.roles.includes(role)) &&
      terms.every(term => matchesModelTerm(card.search, term) || matchesModelTerm(model.search, term)))
    : terms.every(term => matchesModelTerm(card.search, term) ||
      card.models.some(model => matchesModelTerm(model.search, term))));
  const pick = (card: typeof cards[number]) => {
    if (disabled || card.blocked) return;
    close();
    choose(card.team);
  };
  return <div className="saved-team-chooser" data-mode={mode} onKeyDown={onKeyDown}>
    <div className="saved-team-heading">
      {!copy && <strong>{t("missions.create.team")}</strong>}
      <button type="button" ref={trigger} data-testid="browse-saved-teams" disabled={disabled || (!open && !bindings)}
        aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => open ? close() : setOpen(true)}>
        <MissionIcon name="team" />
        {t(copy ? "missions.savedTeams.copy" : "missions.savedTeams.compare", { count: teams.length })}
      </button>
    </div>
    {open && <div className="saved-team-panel" id={id}>
      {copy && <p className="muted">{t("missions.savedTeams.copyHint")}</p>}
      {(teams.length > 3 || query !== "") && <input ref={input} type="search" aria-label={t("missions.savedTeams.search")}
        placeholder={t("missions.savedTeams.search")} value={query} disabled={disabled}
        onChange={event => changeQuery(event.currentTarget.value)} />}
      <div className="saved-team-results" ref={results}>
        {matches.map(card => {
          const current = currentId === card.team.id;
          return <button type="button" className="saved-team-card" key={card.team.id}
            aria-pressed={copy ? undefined : current} disabled={disabled || card.blocked} onClick={() => pick(card)}>
            <span className="saved-team-card-head">
              <bdi>{card.name}</bdi>
              {current && <span><MissionIcon name="check" />{t("missions.savedTeams.current")}</span>}
              {!copy && <span data-skipped={!card.includeReview || undefined}>
                {t(card.includeReview ? "missions.create.reviewOn" : "missions.create.reviewOff")}
              </span>}
            </span>
            {card.models.map(model => <span key={model.key} className="saved-team-model" data-cli={model.runtime}>
              <span>{model.tasks}</span>
              <bdi>{model.label}</bdi>
            </span>)}
            {!!card.missing.length && <span className="saved-team-warning">
              {card.needsReviewer ? t("missions.savedTeams.needReviewer") : t("missions.savedTeams.missing", {
                roles: card.missing.map(role => roleLabel(t, role)).join(", "),
              })}
            </span>}
            {card.experimental && <span className="saved-team-warning">{t("missions.trust.experimental")}</span>}
          </button>;
        })}
        {!matches.length && <p role="status">{t(bindings ? "missions.savedTeams.noMatch" : "missions.create.loadingModels")}</p>}
      </div>
    </div>}
  </div>;
}
