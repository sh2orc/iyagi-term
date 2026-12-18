import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { missionStateLabelKey, phaseLabelKey, primaryCliNames } from "./labels";
import { fleetAttention, isFinishedMissionState, repositoryName } from "./missionStatus";
import { MissionGroupBoard } from "./MissionGroups";

const lanes = ["action", "working", "waiting", "review", "ended"] as const;
type Lane = (typeof lanes)[number];
const symbols = { action: "!", working: "▶", waiting: "Ⅱ", review: "◇", ended: "✓" };

function lane(mission: Mission): Lane {
  const attention = fleetAttention(mission);
  if (attention === "acceptance") return "review";
  if (attention) return "action";
  if (isFinishedMissionState(mission.state)) return "ended";
  return mission.state === "running" ? "working" : "waiting";
}

// Use the filtered summaries across every page. Only the detailed cards subscribe to logs.
interface MapProps {
  missions: Mission[];
  cliByBinding: ReadonlyMap<string, string> | null;
  onOpen: (mission: Mission) => void;
  onCreate?: (group?: string, repository?: string) => void;
  filtered?: boolean;
}

export const MissionMap = memo(function MissionMap(props: MapProps) {
  const { t } = useI18n();
  const [view, setView] = useState<"groups" | "status" | "repository">("groups");
  const mode = !props.onCreate && view === "groups" ? "status" : view;
  if (!props.missions.length && !props.onCreate) return null;
  return <section className="mission-map" aria-label={t("missions.map.title")}>
    <header>
      <strong>{t("missions.map.title")} <b>{props.missions.length}</b></strong>
      <div>
        {(["groups", "status", "repository"] as const).map(key => key === "groups" && !props.onCreate ? null :
          <button key={key} type="button" aria-pressed={mode === key} onClick={() => setView(key)}>
            {t(`missions.map.${key}`)}
          </button>)}
      </div>
    </header>
    {mode === "groups" && props.onCreate
      ? <MissionGroupBoard {...props} onCreate={props.onCreate} filtered={!!props.filtered} />
      : <MissionLanes {...props} byRepo={mode === "repository"} />}
  </section>;
});

function MissionLanes({ missions, cliByBinding, onOpen, byRepo }: MapProps & { byRepo: boolean }) {
  const { t } = useI18n();
  const [selected, select] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLButtonElement | null>(null);
  const { clusters, ordered } = useMemo(() => {
    const groups = new Map<string, Mission[]>();
    const paths = new Map<string, string>();
    const duplicates = new Set<string>();
    if (!byRepo) for (const key of lanes) groups.set(key, []);
    for (const mission of missions) {
      const key = byRepo ? mission.repository_path : lane(mission);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(mission);
      if (byRepo) {
        const name = repositoryName(key);
        if (paths.has(name) && paths.get(name) !== key) duplicates.add(name);
        paths.set(name, key);
      }
    }
    const clusters = [...groups].filter(([, items]) => items.length).map(([key, items]) => {
      const name = repositoryName(key);
      return { key, items, label: duplicates.has(name) ? key : name };
    });
    return { clusters, ordered: clusters.flatMap(group => group.items) };
  }, [missions, byRepo]);
  const current = ordered.find(m => m.id === selected) ?? ordered[0];
  const preview = hover ? ordered.find(m => m.id === hover) ?? current : current;
  useLayoutEffect(() => {
    // A live state change can move the focused button into another group.
    if (focused.current && !focused.current.isConnected && document.activeElement === document.body) {
      root.current?.querySelector<HTMLButtonElement>('button[tabindex="0"]')?.focus();
    }
    if (!focused.current?.isConnected) focused.current = null;
  }, [clusters]);
  const describe = useCallback((m: Mission) => [
    t(missionStateLabelKey(m.state)), !isFinishedMissionState(m.state) && t(phaseLabelKey(m.phase)),
    !isFinishedMissionState(m.state) && m.open_decision_count > 0 && t("missions.team.decisionCount", { count: m.open_decision_count }),
    primaryCliNames(m, cliByBinding),
  ].filter(Boolean).join(" · "), [t, cliByBinding]);
  // Pointer movement only updates the preview, even for a large history.
  const nodes = useMemo(() => clusters.map(({ key, items, label }) => {
    const heading = byRepo ? label : t(`missions.map.${key}`);
    return <div key={key} role="group" aria-label={heading} className="mission-map-group" data-lane={byRepo ? "repo" : key}>
      <div className="mission-map-label"><strong title={heading}>{heading}</strong><b>{items.length}</b></div>
      <div className="mission-map-nodes">
        {items.map(m => {
          const state = lane(m);
          const name = m.title || t("missions.tabTitle");
          const hint = [name, m.repository_path, describe(m), m.id].join(" · ");
          return <button key={m.id} type="button" data-lane={state} data-map-id={m.id}
            title={hint} aria-label={hint} tabIndex={current?.id === m.id ? 0 : -1}
            onMouseEnter={() => setHover(m.id)} onMouseLeave={() => setHover(null)}
            onFocus={e => { focused.current = e.currentTarget; select(m.id); setHover(null); }}
            onBlur={() => { focused.current = null; }}
            onKeyDown={e => { if (e.key === "Enter" && e.repeat) e.preventDefault(); }}
            onClick={() => onOpen(m)}>
            <i aria-hidden="true">{m.state === "cancelled" ? "×" : symbols[state]}</i>
            <span dir="auto">{name}</span>
          </button>;
        })}
      </div>
    </div>;
  }), [clusters, current, byRepo, t, describe, onOpen]);
  if (!preview) return null;
  return <>
    <div className="mission-map-clusters" ref={root} data-dense={ordered.length > 18 || undefined}
      onKeyDown={event => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
        const at = ordered.indexOf(current);
        const next = event.key === "Home" ? 0 : event.key === "End" ? ordered.length - 1
          : ["ArrowDown", "ArrowRight"].includes(event.key) ? at + 1
          : ["ArrowUp", "ArrowLeft"].includes(event.key) ? at - 1 : null;
        if (next === null) return;
        event.preventDefault();
        setHover(null);
        event.currentTarget.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
      }}>
      {nodes}
    </div>
    <div className="mission-map-preview">
      <strong dir="auto">{preview.title || t("missions.tabTitle")}</strong>
      <span title={preview.repository_path}>{repositoryName(preview.repository_path)} · {describe(preview)}</span>
    </div>
  </>;
}
