import { type ReactNode, useRef, useState } from "react";
import type { Role } from "../../generated/Role";
import { useI18n } from "../../i18n";
import { explicitEffort, matchesModelTerm, roleLabel } from "./labels";
import { MissionIcon } from "./MissionIcon";
import type { TeamOption } from "./QuickSetup";
import { searchText, usePickerSearch } from "./usePickerSearch";
import "./teamModelField.css";

interface Props {
  id?: string;
  role?: Role;
  groupLabel?: string;
  options: TeamOption[];
  label: (option: TeamOption, role?: Role) => string;
  effortOf: (option: TeamOption, role?: Role) => string | null;
  value: string;
  disabled: boolean;
  invalid?: boolean;
  describedBy?: string;
  open: boolean;
  setOpen: (open: boolean) => void;
  pick: (id: string, effort?: string) => void;
  children: ReactNode;
}

/** Native selection and search use exactly the same role-compatible options and launch settings. */
export function TeamModelField({ id: selectId, role, groupLabel, options, label, effortOf, value, disabled, invalid, describedBy, open, setOpen, pick, children }: Props) {
  const { t } = useI18n();
  const select = useRef<HTMLSelectElement>(null);
  const scope = groupLabel ? "recovery" : role ?? "team";
  const name = groupLabel ?? (role ? roleLabel(t, role) : t("missions.teamPicker.shared"));
  const canSearch = options.length >= 4;
  // A catalog refresh may shrink the list while the user is typing.
  const expanded = open;
  const { id, trigger, input, results, alternatives, query, changeQuery, terms, close, onKeyDown } =
    usePickerSearch(expanded, setOpen, canSearch ? undefined : select);
  const [source, setSource] = useState<"all" | "saved" | "detected">("all");
  // Keep each model's setting (undefined), clear it ("") or pick a named level.
  const [effort, setEffort] = useState<string>();
  const defaultValue = id + "-default";
  const levels = expanded ? [...new Set(options.flatMap(option => option.levels).filter(Boolean))] : [];
  const showEffort = expanded && (levels.length > 0 || effort !== undefined ||
    options.some(option => effortOf(option, role) !== ""));
  const levelTerms = new Set(levels.map(searchText));
  const defaultLevel = searchText(t("missions.settings.effortDefault"));
  levelTerms.add(defaultLevel);
  const requestedLevel = explicitEffort(terms, term => levelTerms.has(term));
  const detected = options.filter(option => "route" in option.source);
  const saved = options.filter(option => "saved" in option.source);
  // Never silently replace a saved-only search with a detected model on Enter.
  const showFilters = source !== "all" || (!!detected.length && !!saved.length);
  const optionNode = (option: TeamOption) => <option key={option.id} value={option.id}>{label(option, role)}</option>;
  // Count the results of relaxing each condition without changing the draft.
  let withoutSource = 0, withoutEffort = 0, withoutFilters = 0, withoutQuery = 0;
  const matches = expanded ? options.flatMap(option => {
    const connection = option.source;
    const kind = "saved" in connection ? "saved" : "detected";
    const sourceMatches = source === "all" || kind === source;
    const effortMatches = !effort || option.levels.includes(effort);
    if (sourceMatches && effortMatches) withoutQuery++;
    const origin = t(kind === "saved" ? "missions.settings.savedConnections" : "missions.modelFinder.detected");
    const experimental = "saved" in connection ? !!connection.saved.experimental_version : !!connection.consent;
    const login = "route" in connection && !connection.route.keyStore && connection.route.detected.login === "not_found";
    const title = label(option, role);
    const current = effortOf(option, role);
    const currentLevel = current === null ? null : searchText(current) || defaultLevel;
    const text = searchText([title, option.runtime, origin, currentLevel === defaultLevel
      ? "Effort " + defaultLevel : option.levels.length ? "Effort" : ""].join(" "));
    // Text finds supported levels as well as the current setting. Only the
    // explicit Effort control changes the assignment when a result is picked.
    const supported = option.levels.filter(level => terms.includes(searchText(level)));
    if (requestedLevel && currentLevel !== requestedLevel && !supported.some(level => searchText(level) === requestedLevel)) return [];
    // Match level names as whole words so "high" doesn't also select "xhigh".
    if (!terms.every(term => levelTerms.has(term)
      ? supported.some(level => searchText(level) === term) || text.split(/[\s·,()/-]+/).includes(term)
      : matchesModelTerm(text, term))) return [];
    withoutFilters++;
    if (effortMatches) withoutSource++;
    if (sourceMatches) withoutEffort++;
    if (!sourceMatches || !effortMatches) return [];
    const override = effort !== current ? effort : undefined;
    const hint = override !== undefined ? t("missions.modelFinder.applyEffort", { effort: override || t("missions.settings.effortDefault") })
      : effort === undefined && supported.length && !supported.includes(current ?? "")
        ? t("missions.modelFinder.supportsEffort", { effort: supported.join(", ") }) : null;
    return [{ option, title, origin, experimental, login, override, hint }];
  }) : [];
  const relax = (condition: "source" | "effort" | "filters" | "query" | "all") => {
    if (condition === "source" || condition === "filters" || condition === "all") setSource("all");
    if (condition === "effort" || condition === "filters" || condition === "all") setEffort(undefined);
    changeQuery(condition === "query" || condition === "all" ? "" : query);
    input.current?.focus();
  };
  const choose = (next: string, level?: string) => {
    if (disabled) return;
    if (expanded) {
      setOpen(false);
      select.current?.focus();
    }
    if (next !== value || level !== undefined) pick(next, level);
  };
  const searchLabel = name + " · " + t("missions.modelFinder.search");
  return <div className="mission-model-field" data-field={scope} onKeyDown={onKeyDown}>
    <select ref={select} id={selectId} required={!!role && role !== "integrator"} aria-label={name}
      data-testid={groupLabel ? "assign-recovery-model" : role ? `assign-${role}` : "assign-team-model"} disabled={disabled}
      aria-invalid={invalid || undefined} aria-describedby={describedBy}
      value={value} onChange={event => choose(event.currentTarget.value)}>
      {children}
      {detected.map(optionNode)}
      {!!saved.length && <optgroup label={t("missions.settings.savedConnections")}>{saved.map(optionNode)}</optgroup>}
    </select>
    {(canSearch || expanded) && <button type="button" ref={trigger} disabled={disabled} className="mission-model-find"
      aria-expanded={expanded} aria-controls={expanded ? id : undefined} aria-label={searchLabel} title={searchLabel}
      onClick={() => {
        if (expanded) return close();
        setSource("all");
        setEffort(undefined);
        setOpen(true);
      }}>
      <MissionIcon name="search" />{t("missions.activity.search")}
    </button>}
    {expanded && <div className="mission-model-finder" id={id}>
      <input ref={input} type="search" value={query} aria-label={searchLabel} disabled={disabled}
        placeholder={t("missions.modelFinder.placeholder")} onChange={event => changeQuery(event.currentTarget.value)} />
      <div className="mission-model-filters">
        {showFilters && (["all", "detected", "saved"] as const).map(kind =>
          <button key={kind} type="button" disabled={disabled} aria-pressed={kind === source}
            onClick={() => {
              setSource(kind);
              if (results.current) results.current.scrollTop = 0;
            }}>
            {t(kind === "all" ? "missions.team.filter.all" : kind === "saved"
              ? "missions.settings.savedConnections" : "missions.modelFinder.detected")}
          </button>)}
        {showEffort && <label className="mission-model-level">
          Effort
          <select value={effort === "" ? defaultValue : effort ?? ""} disabled={disabled} aria-label={name + " · " + t("missions.teamPicker.effort")}
            onChange={event => {
              const value = event.currentTarget.value;
              setEffort(value === defaultValue ? "" : value || undefined);
              if (results.current) results.current.scrollTop = 0;
            }}>
            <option value="">{t("missions.modelFinder.keepEffort")}</option>
            <option value={defaultValue}>{t("missions.settings.retryDefaultEffort")}</option>
            {levels.map(level => <option value={level} key={level}>{level}</option>)}
            {effort && !levels.includes(effort) && <option value={effort} disabled>{effort}</option>}
          </select>
        </label>}
        <small role="status">{t("missions.modelFinder.count", { count: matches.length })}</small>
      </div>
      <div className="mission-model-matches" ref={results}>
        {matches.map(({ option, title, origin, experimental, login, override, hint }) =>
          <button key={option.id} type="button" data-cli={option.runtime} disabled={disabled}
            aria-pressed={value === option.id && override === undefined} onClick={() => choose(option.id, override)}>
            <bdi>{title}</bdi>
            <span>{origin}
              {hint && <b className="mission-model-effort-hint">{hint}</b>}
              {experimental && <strong>{t("missions.trust.experimental")}</strong>}
              {login && <strong>{t("missions.modelFinder.login")}</strong>}
            </span>
            {value === option.id && override === undefined && <MissionIcon name="check" />}
          </button>)}
      </div>
      {!matches.length && <div className="mission-model-empty" ref={alternatives}>
        <span className="muted">{t("missions.modelFinder.empty")}</span>
        {withoutSource > 0 && <button type="button" disabled={disabled} onClick={() => relax("source")}>
          {t("missions.modelFinder.allSources", { count: withoutSource })}</button>}
        {withoutEffort > 0 && <button type="button" disabled={disabled} onClick={() => relax("effort")}>
          {t("missions.detail.clearEffortFilter", { count: withoutEffort })}</button>}
        {!withoutSource && !withoutEffort && withoutFilters > 0 && query.trim() &&
          <button type="button" disabled={disabled} onClick={() => relax("filters")}>
            {t("missions.modelFinder.keepQuery", { count: withoutFilters })}</button>}
        {!withoutFilters && withoutQuery > 0 && (source !== "all" || effort !== undefined) &&
          <button type="button" disabled={disabled} onClick={() => relax("query")}>
            {t("missions.modelFinder.keepFilters", { count: withoutQuery })}</button>}
        <button type="button" className="link" disabled={disabled} onClick={() => relax("all")}>
          {t("missions.modelFinder.reset")}</button>
      </div>}
    </div>}
  </div>;
}
