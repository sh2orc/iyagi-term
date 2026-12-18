import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { missionStateLabelKey, phaseLabelKey, primaryCliNames } from "./labels";
import { fleetAttention, isFinishedMissionState, repositoryName } from "./missionStatus";
import { type MissionGroup, useMissionGroups } from "./groupStorage";
import { openMissionFleet } from "./entryPoints";
import { useMissionStore } from "./store";
import "./missionGroups.css";

type Groups = ReturnType<typeof useMissionGroups>;

function tone(mission: Mission) {
  const attention = fleetAttention(mission);
  if (attention) return attention;
  if (isFinishedMissionState(mission.state)) return "ended";
  return mission.state === "running" ? "running" : "waiting";
}

function GroupEditor({ store, group, missions, onDone }: {
  store: Groups;
  group?: MissionGroup;
  missions?: Mission[];
  onDone: (id?: string) => void;
}) {
  const { t } = useI18n();
  // Do not overwrite a membership change made in another window during this edit.
  const [original] = useState(store.groups);
  const stale = original !== store.groups;
  const [name, setName] = useState(group?.name ?? "");
  const [selected, setSelected] = useState(() => new Set(group?.members));
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const owners = useMemo(() => new Map(store.groups.flatMap(item =>
    item.members.map(id => [id, item.name] as const))), [store.groups]);
  const duplicate = store.groups.some(item => item.id !== group?.id && item.name.toLowerCase() === name.trim().toLowerCase());
  const save = () => {
    if (stale || duplicate || !name.trim()) return;
    const id = store.save(group?.id ?? null, name, [...selected]);
    if (id) onDone(id);
    else setFailed(true);
  };
  return <div className="mission-group-editor" role="group" aria-label={t("missions.groups.name")}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === "Escape" || (event.key === "Enter" && event.target instanceof HTMLInputElement && event.target.type === "text")) {
        event.stopPropagation();
        event.preventDefault();
        if (!event.repeat) event.key === "Escape" ? onDone() : save();
      }
    }}>
    <input type="text" autoFocus maxLength={48} value={name} aria-label={t("missions.groups.name")}
      placeholder={t("missions.groups.placeholder")} onChange={e => setName(e.target.value)} />
    {missions && missions.length > 0 && <>
      <p>{t("missions.groups.move")}</p>
      <div className="mission-group-choices">
        {missions.map(m => <label key={m.id} title={m.repository_path}>
          <input type="checkbox" checked={selected.has(m.id)} onChange={e => {
            const next = new Set(selected);
            if (e.target.checked) next.add(m.id);
            else next.delete(m.id);
            setSelected(next);
          }} />
          <span>{m.title || t("missions.tabTitle")}</span>
          <small>{owners.get(m.id) ?? repositoryName(m.repository_path)}</small>
        </label>)}
      </div>
    </>}
    {stale && <span role="alert">{t("missions.groups.stale")}</span>}
    {duplicate && <span role="alert">{t("missions.groups.duplicate")}</span>}
    {failed && <span role="alert">{t("missions.groups.failed")}</span>}
    {confirm && <span role="status">{t("missions.groups.keep")}</span>}
    <div className="mission-group-buttons">
      {group && <button type="button" disabled={stale} className="link" onClick={() => {
        if (!confirm) setConfirm(true);
        else if (store.remove(group.id)) onDone();
        else setFailed(true);
      }}>{t(confirm ? "missions.groups.confirmRemove" : "missions.groups.remove")}</button>}
      <button type="button" onClick={() => onDone()}>{t("missions.groups.cancel")}</button>
      <button type="button" className="primary" disabled={stale || !name.trim() || duplicate} onClick={save}>
        {t(group ? "missions.groups.save" : "missions.groups.create")}
      </button>
    </div>
  </div>;
}

export function MissionGroupPicker({ store, value, change, disabled, onOpen }: {
  onOpen: (mission: Mission) => void;
  store: Groups; value: string; change: (id: string) => void; disabled: boolean;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const select = useRef<HTMLSelectElement>(null);
  return <fieldset className="mission-group-picker" disabled={disabled}>
    <label>{t("missions.groups.title")}
      <select ref={select} data-testid="create-group" value={value} onChange={e => change(e.target.value)}>
        <option value="">{t("missions.groups.default")}</option>
        {store.groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
      </select>
    </label>
    <button type="button" onClick={openMissionFleet}>{t("missions.groups.browse")}</button>
    {!editing && <button type="button" disabled={!store.available} onClick={() => setEditing(true)}>＋ {t("missions.groups.new")}</button>}
    {!editing && <LiveGroups groups={store.groups} onOpen={onOpen} />}
    {editing && <GroupEditor store={store} onDone={id => {
      if (id) change(id);
      setEditing(false);
      select.current?.focus();
    }} />}
  </fieldset>;
}

export function MissionGroupBoard({ missions, cliByBinding, onOpen, onCreate, filtered }: {
  missions: Mission[];
  cliByBinding: ReadonlyMap<string, string> | null;
  onOpen: (mission: Mission) => void;
  onCreate: (group?: string, repository?: string) => void;
  filtered: boolean;
}) {
  const { t } = useI18n();
  const store = useMissionGroups();
  const [editing, edit] = useState<MissionGroup | "new" | null>(null);
  const [recent, setRecent] = useState<string>();
  const add = useRef<HTMLButtonElement>(null);
  const clusters = useMemo(() => groupMissions(missions, store.groups, filtered, recent),
    [missions, store.groups, filtered, recent]);
  const board = useRef<HTMLDivElement>(null);
  const focusGroup = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (editing || !focusGroup.current) return;
    const target = Array.from(board.current?.querySelectorAll<HTMLButtonElement>("[data-add-group]") ?? [])
      .find(button => button.dataset.addGroup === focusGroup.current);
    (target ?? add.current)?.focus();
    focusGroup.current = null;
  }, [editing]);
  return <div ref={board}>
    <div className="mission-group-tools">
      <span>{t("missions.groups.intro")}</span>
      <button type="button" className="primary" ref={add} disabled={!store.available} onClick={() => edit("new")}>＋ {t("missions.groups.new")}</button>
    </div>
    {!store.available && <p role="alert">{t("missions.groups.failed")}</p>}
    {editing && <GroupEditor key={editing === "new" ? "new" : editing.id} store={store}
      group={editing === "new" ? undefined : editing} missions={missions}
      onDone={id => {
        if (id) setRecent(id);
        focusGroup.current = id ?? (editing === "new" ? null : editing.id);
        edit(null);
        if (!focusGroup.current) add.current?.focus();
      }} />}
    <MissionClusters clusters={clusters} cliByBinding={cliByBinding} onOpen={onOpen}
      edit={edit} onCreate={onCreate} />
  </div>;
}

// The store replaces changed summaries. Reuse the derived values across pages and filters.
function groupItem(mission: Mission) {
  const path = mission.repository_path;
  const state = tone(mission);
  const attention = state === "failed" || state === "decision" || state === "acceptance";
  return { mission, path, repository: repositoryName(path), state, attention };
}
type GroupItem = ReturnType<typeof groupItem>;
const itemsByMission = new WeakMap<Mission, GroupItem>();

function groupMissions(missions: Mission[], groups: MissionGroup[], filtered: boolean, recent?: string) {
  const members = new Map<string, GroupItem[]>();
  const byId = new Map<string, GroupItem[]>();
  const repos = new Map<string, GroupItem[]>();
  for (const group of groups) {
    const bucket: GroupItem[] = [];
    members.set(group.id, bucket);
    for (const id of group.members) byId.set(id, bucket);
  }
  for (const mission of missions) {
    let item = itemsByMission.get(mission);
    if (!item) {
      item = groupItem(mission);
      itemsByMission.set(mission, item);
    }
    const bucket = byId.get(mission.id);
    if (bucket) bucket.push(item);
    else {
      if (!repos.has(item.path)) repos.set(item.path, []);
      repos.get(item.path)!.push(item);
    }
  }
  const custom = groups.map(group => ({
    key: group.id, name: group.name, group, items: members.get(group.id)!,
  })).filter(cluster => !filtered || cluster.items.length || cluster.key === recent);
  const names = new Set(groups.map(group => group.name));
  const duplicates = new Set<string>();
  for (const path of repos.keys()) {
    const name = repositoryName(path);
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  const automatic = [...repos].map(([path, items]) => ({
    key: "repo:" + path, name: duplicates.has(repositoryName(path)) ? path : repositoryName(path), group: undefined, items,
  }));
  // Keep active groups before history-only repositories, preserving the list order within a group.
  const clusters = [...custom, ...automatic];
  const live = clusters.filter(cluster => !cluster.items.length ||
    cluster.items.some(item => item.state !== "ended"));
  const priority = new Set(live);
  return [...live, ...clusters.filter(cluster => !priority.has(cluster))];
}

// The composer uses the existing summaries without starting more log subscriptions.
function LiveGroups({ groups, onOpen }: { groups: MissionGroup[]; onOpen: (mission: Mission) => void }) {
  const missions = useMissionStore(state => state.missions);
  const clusters = useMemo(() => {
    const active = Object.values(missions).filter(m =>
      !m.archived_at && !isFinishedMissionState(m.state) && m.state !== "draft");
    return groupMissions(active, groups, true).slice(0, 3);
  }, [groups, missions]);
  if (!clusters.length) return null;
  return <MissionClusters clusters={clusters} cliByBinding={null} onOpen={onOpen} />;
}

function MissionClusters({ clusters, cliByBinding, onOpen, edit, onCreate }: {
  clusters: ReturnType<typeof groupMissions>;
  cliByBinding: ReadonlyMap<string, string> | null;
  onOpen: (mission: Mission) => void;
  edit?: (group: MissionGroup) => void;
  onCreate?: (group?: string, repository?: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="mission-group-clusters">
      {clusters.map(({ key, name, group, items }) => {
        const paths = new Set(items.map(item => item.path));
        const path = paths.size === 1 ? items[0].path : undefined;
        const active = items.filter(item => item.state === "running").length;
        const attention = items.filter(item => item.attention).length;
        return <section key={key} className="mission-group-cluster" aria-label={name} data-attention={attention > 0 || undefined}>
          <div className="mission-group-head">
            <span className="mission-group-ring" aria-hidden="true" style={{
              background: `conic-gradient(var(--warn) ${attention / (items.length || 1)}turn, var(--accent) 0 ${(attention + active) / (items.length || 1)}turn, var(--border) 0)`,
            }}><b>{items.length}</b></span>
            <div><strong title={path || name}>{name}</strong>
              <small>{t("missions.groups.counts", { active, attention })}</small></div>
            {group && edit && <button type="button" onClick={() => edit(group)}
              aria-label={t("missions.groups.editNamed", { name })}>{t("missions.groups.edit")}</button>}
          </div>
          <div className="mission-group-tree">
            {(onCreate ? items : items.slice(0, 2)).map(({ mission: m, state, path, repository }) => {
              const summary = state === "decision" ? t("missions.team.decisionCount", { count: m.open_decision_count })
                : state === "running" || state === "acceptance" ? t(phaseLabelKey(m.phase)) : t(missionStateLabelKey(m.state));
              const cli = primaryCliNames(m, cliByBinding);
              const hint = [m.title || t("missions.tabTitle"), path, cli, summary].filter(Boolean).join(" · ");
              return <button key={m.id} type="button" data-group-mission={m.id} data-state={state}
                title={hint + " · " + m.id} aria-label={hint}
                onKeyDown={event => {
                  if (event.key === "Enter" && event.repeat) event.preventDefault();
                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
                  const node = event.currentTarget;
                  const next = event.key === "Home" ? node.parentElement?.firstElementChild
                    : event.key === "End" ? node.parentElement?.lastElementChild
                    : event.key === "ArrowUp" ? node.previousElementSibling
                    : event.key === "ArrowDown" ? node.nextElementSibling : null;
                  if (next instanceof HTMLButtonElement) {
                    event.preventDefault();
                    next.focus();
                  }
                }}
                onClick={() => onOpen(m)}>
                <span><strong dir="auto">{m.title || t("missions.tabTitle")}</strong>
                  <small>{[group && repository, cli].filter(Boolean).join(" · ")}</small></span>
                <b>{summary}</b><span aria-hidden="true">›</span>
              </button>;
            })}
          </div>
          {onCreate && <button type="button" data-add-group={group?.id} className="mission-group-add" onClick={() => onCreate(group?.id, group ? undefined : path)}
            aria-label={t("missions.groups.addNamed", { name })}>＋ {t("missions.newMission")}</button>}
        </section>;
      })}
    </div>
  );
}
