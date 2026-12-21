import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Binding } from "../../generated/Binding";
import type { Role } from "../../generated/Role";
import type { TeamTemplate } from "../../generated/TeamTemplate";
import { useI18n } from "../../i18n";
import { checkTeamRoles, missionRoleBindings, REVIEWED_TEAM_ROLES, teamRequiresReview } from "./configuration";
import { distinctBindingNames, missionTitleIds, roleLabel } from "./labels";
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

const normalize = (value: string) => value.normalize("NFC").toLowerCase();

/** The comparison uses the same catalog and review override as the editor. Opening it performs no RPCs. */
export function SavedTeamChooser({ mode, teams, bindings, review, currentId, disabled, choose }: Props) {
  const { t } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const copy = mode === "copy";
  useLayoutEffect(() => {
    if (!open) return;
    // Show the list above the fixed action bar without opening a touch keyboard.
    if (!window.matchMedia?.("(any-pointer: coarse)")?.matches) searchInput.current?.focus({ preventScroll: true });
    results.current?.parentElement?.scrollIntoView?.({ block: "nearest" });
  }, [open]);
  const cards = useMemo(() => {
    if (!open || !bindings) return [];
    const catalog = new Map(bindings.map(binding => [binding.id, binding]));
    const displayName = distinctBindingNames(bindings);
    const suffixes = missionTitleIds(teams.map(team => ({ id: team.id, title: team.label })), "");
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
        return {
          key, roles, tasks, runtime: binding?.runtime,
          label: binding ? displayName(binding) : t("missions.team.unavailable"),
        };
      });
      const { missing, experimental } = checkTeamRoles(team, assigned, includeReview);
      const suffix = suffixes.get(team.id);
      const name = suffix ? team.label + " · " + suffix : team.label;
      const search = normalize([name, ...models.flatMap(model =>
        [model.label, model.tasks, ...model.roles.map(role => roleLabel(t, role))])].join(" "));
      // A team without a reviewer can seed a reviewed draft. Leave that required slot empty.
      const needsReviewer = copy && missing.length === 1 && missing[0] === "reviewer" &&
        !active.some(entry => entry.role === "reviewer");
      const blocked = copy && !!missing.length && !needsReviewer;
      return { team, name, models, search, includeReview, missing, experimental, blocked, needsReviewer };
    });
  }, [open, teams, bindings, currentId, review, copy, t]);
  const terms = normalize(query).trim().split(/\s+/);
  const matches = cards.filter(card => terms.every(term => card.search.includes(term)));
  const close = () => {
    setOpen(false);
    setQuery("");
    trigger.current?.focus();
  };
  const pick = (card: typeof cards[number]) => {
    if (disabled || card.blocked) return;
    close();
    choose(card.team);
  };
  return <div className="saved-team-chooser" data-mode={mode} onKeyDown={event => {
    if (!open || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) close();
    }
  }}>
    <div className="saved-team-heading">
      {!copy && <strong>{t("missions.create.team")}</strong>}
      <button type="button" ref={trigger} data-testid="browse-saved-teams" disabled={disabled || (!open && !bindings)}
        aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => open ? close() : setOpen(true)}
        onKeyDown={event => {
          if (!open || event.key !== "ArrowDown") return;
          event.preventDefault();
          (searchInput.current ?? results.current?.querySelector<HTMLButtonElement>("button:not(:disabled)"))?.focus();
        }}>
        <MissionIcon name="team" />
        {t(copy ? "missions.savedTeams.copy" : "missions.savedTeams.compare", { count: teams.length })}
      </button>
    </div>
    {open && <div className="saved-team-panel" id={id}>
      {copy && <p className="muted">{t("missions.savedTeams.copyHint")}</p>}
      {teams.length > 3 && <input ref={searchInput} type="search" aria-label={t("missions.savedTeams.search")}
        placeholder={t("missions.savedTeams.search")} value={query} disabled={disabled}
        onChange={event => {
          setQuery(event.currentTarget.value);
          if (results.current) results.current.scrollTop = 0;
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "ArrowDown") {
            event.preventDefault();
            results.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
          } else if (event.key === "Enter") {
            event.preventDefault();
            if (!event.repeat && matches.length === 1) pick(matches[0]);
          }
        }} />}
      <div className="saved-team-results" ref={results} onKeyDown={event => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const choices = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        const index = choices.findIndex(button => button === event.target);
        if (index < 0) return;
        event.preventDefault();
        if (event.key === "ArrowUp" && index === 0) (searchInput.current ?? trigger.current)?.focus();
        else choices[index + (event.key === "ArrowUp" ? -1 : 1)]?.focus();
      }}>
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
