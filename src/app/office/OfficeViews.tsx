import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { loadedProjectId } from "../../store/workspaceStorage";
import { missionStateLabelKey, missionTitleIds } from "../../features/missions/labels";
import { useMissionGroups, type MissionGroup } from "../../features/missions/groupStorage";
import { useOfficeTool } from "./OfficeTools";
import { newRequestId } from "../../features/missions/requestId";

interface Filters { project: string; team: string; state: string; group: string }
const empty: Filters = { project: "", team: "", state: "", group: "" };
type Saved = Filters & { id: string; name: string };

// A mission snapshots role bindings, not the template name. Match by role, including backup order.
export function teamKey(m: Mission) {
  return JSON.stringify(m.role_bindings.map(b => [b.role, b.primary_binding_id, ...b.fallback_binding_ids])
    .sort((a, b) => a[0].localeCompare(b[0])));
}

export function matchesView(m: Mission, filter: Filters, groups: MissionGroup[]) {
  return (!filter.project || filter.project === m.repository_id) && (!filter.state || filter.state === m.state)
    && (!filter.team || filter.team === teamKey(m))
    && (!filter.group || groups.some(group => group.id === filter.group && group.members.includes(m.id)));
}

function read(key: string) {
  try { return localStorage.getItem(key) ?? "[]"; } catch { return null; }
}
function decode(raw: string | null): Saved[] | null {
  if (!raw) return null;
  try {
    const rows: unknown = JSON.parse(raw);
    return Array.isArray(rows) && rows.every(row => row && typeof row.id === "string" && typeof row.name === "string"
      && Object.keys(empty).every(key => typeof row[key] === "string")) ? rows : null;
  } catch { return null; }
}
function subscribe(refresh: () => void) {
  window.addEventListener("storage", refresh);
  window.addEventListener("iyagi-office-views", refresh);
  return () => {
    window.removeEventListener("storage", refresh);
    window.removeEventListener("iyagi-office-views", refresh);
  };
}

const tabViews = new WeakMap<object, Filters>();

export function useOfficeViews(missions: Mission[], current: string, open: (id: string) => void, tab?: object) {
  const { t } = useI18n();
  const { groups } = useMissionGroups();
  const [key] = useState(() => "iyagi.office.views.v1." + loadedProjectId());
  const raw = useSyncExternalStore(subscribe, () => read(key), () => "[]");
  const saved = decode(raw);
  const [filter, setFilter] = useState<Filters>(() => tab ? tabViews.get(tab) ?? empty : empty);
  const tool = useOfficeTool();
  useLayoutEffect(() => {
    if (tab) tabViews.set(tab, filter);
  }, [tab, filter]);
  const [name, setName] = useState("");
  const [error, setError] = useState(false);
  const matching = missions.filter(m => matchesView(m, filter, groups));
  const visible = new Set(matching.map(m => m.id));
  const excluded = current && !visible.has(current);
  const projects = new Map(missions.map(m => [m.repository_id, m.repository_path]));
  const suffixes = missionTitleIds(missions, "");
  const title = (m: Mission) => suffixes.has(m.id) ? `${m.title} · ${suffixes.get(m.id)}` : m.title;
  const teams = new Map<string, string>();
  for (const mission of missions) {
    const id = teamKey(mission);
    if (!teams.has(id)) teams.set(id, t("missions.office.teamOf", { title: title(mission) }));
  }
  function write(next: Saved[]) {
    try {
      if (read(key) !== raw) throw new Error();
      localStorage.setItem(key, JSON.stringify(next));
      window.dispatchEvent(new Event("iyagi-office-views"));
      setError(false);
      setName("");
    } catch { setError(true); }
  }
  const field = (id: keyof Filters, label: string, choices: Map<string, string>) =>
    <select aria-label={label} value={filter[id]} onChange={e => setFilter({ ...filter, [id]: e.target.value })}>
      <option value="">{label}</option>
      {filter[id] && !choices.has(filter[id]) && <option value={filter[id]} disabled>{t("missions.office.notFound")}</option>}
      {[...choices].map(([value, text]) => <option key={value} value={value}>{text}</option>)}
    </select>;
  const active = Object.values(filter).some(Boolean);
  const trigger = <button {...tool.trigger} title={t("missions.office.views")} data-filtered={active || undefined}>
    {t("missions.office.filter")}{active && ` · ${matching.length}/${missions.length}`}
    {excluded && active ? " · " + t("missions.office.outsideView") : ""}
  </button>;
  const panel = <section {...tool.panel} aria-label={t("missions.office.views")}>
    {tool.open && <><div className="office-controls">
      {field("project", t("missions.office.allProjects"), projects)}
      {field("team", t("missions.office.allTeams"), teams)}
      {field("state", t("missions.office.allStates"), new Map(missions.map(m => [m.state, t(missionStateLabelKey(m.state))])))}
      {field("group", t("missions.office.allGroups"), new Map(groups.map(g => [g.id, g.name])))}
      <button type="button" onClick={() => setFilter(empty)}>{t("missions.list.resetFilters")}</button>
    </div>
    <div className="office-controls">
      <input maxLength={48} aria-label={t("missions.office.viewName")} placeholder={t("missions.office.viewName")}
        value={name} onChange={e => setName(e.target.value)} />
      <button type="button" disabled={!active || !name.trim() || !saved || saved.some(s => s.name === name.trim())}
        onClick={() => saved && write([...saved, { ...filter, name: name.trim(), id: newRequestId() }])}>{t("missions.office.saveView")}</button>
      {saved?.map(item => <span key={item.id} className="office-saved-view">
        <button type="button" onClick={() => setFilter({ project: item.project, team: item.team, state: item.state, group: item.group })}
          aria-pressed={Object.keys(empty).every(k => item[k as keyof Filters] === filter[k as keyof Filters])}>{item.name}</button>
        <button type="button" aria-label={t("missions.office.removeView", { name: item.name })}
          onClick={() => write(saved.filter(s => s.id !== item.id))}>×</button>
      </span>)}
    </div>
    {(error || !saved) && <p role="alert">{t("missions.office.storageError")}</p>}
    <div className="office-view-results">
      {matching.map(m => <button type="button" key={m.id} aria-pressed={m.id === current}
        title={m.repository_path} onClick={() => { open(m.id); tool.close(); }}>{title(m)} · {t(missionStateLabelKey(m.state))}</button>)}
      {!matching.length && <span role="status">{t("missions.office.notFound")}</span>}
    </div>
    </>}
  </section>;
  return { visible, trigger, panel };
}
