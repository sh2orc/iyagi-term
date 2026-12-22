import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { getMissionClient } from "./clientAccess";
import { missionReadGuard } from "./missionConnection";
import { FleetBatchButton } from "./FleetBatchButton";
import { foldMissionSearch } from "./viewUtils";
import { isEmptyTaskExtension, messageExcessBytes, messageTargetAcceptsInput } from "./messageSubmission";
import { createInstructionLog, RoomInstructionReport, type InstructionLog } from "./RoomInstructionReport";

export type InstructionDrafts = Map<string, { text: string; current: () => boolean }>;
type Props = {
  label: string;
  rooms: Mission[];
  roster?: Mission[];
  missions?: Mission[];
  locate?: (id: string) => void;
  disabled: boolean;
  scopeCurrent?: () => boolean;
  current: (mission: Mission) => boolean;
  close: () => void;
  draftKey?: string;
  drafts?: InstructionDrafts;
  log?: InstructionLog;
};

// Typing a long instruction or receiving a progress update shouldn't rebuild an expanded zone.
const TeamChecklist = memo(function TeamChecklist({ shown, checked, onCheck }: {
  shown: Mission[];
  checked: ReadonlySet<string>;
  onCheck: (id: string, value: boolean) => void;
}) {
  const { t } = useI18n();
  return <div className="fleet-recipients">
    {!shown.length && <span role="status">{t("missions.space.noTeam")}</span>}
    {shown.map(m => {
      const allowed = messageTargetAcceptsInput(m, null);
      return <label key={m.id}>
        <input type="checkbox" checked={checked.has(m.id)} disabled={!allowed}
          onChange={event => onCheck(m.id, event.target.checked)} />
        <span><bdi>{m.title || t("missions.tabTitle")}</bdi> · <bdi>{m.repository_path}</bdi> · {m.id}</span>
        {!allowed && <small>{t("missions.space.unavailable")}</small>}
      </label>;
    })}
  </div>;
});

export function RoomInstructions({ label, rooms: visible, roster, missions, locate, disabled, scopeCurrent, current, close,
  draftKey, drafts, log: sharedLog }: Props) {
  const { t, language } = useI18n();
  const [connected] = useState(() => missionReadGuard(getMissionClient()));
  const [text, setText] = useState(() => {
    const saved = draftKey ? drafts?.get(draftKey) : undefined;
    return saved?.current() ? saved.text : "";
  });
  const [expanded, setExpanded] = useState(false);
  const [review, setReview] = useState(false);
  const rooms = expanded && roster ? roster : visible;
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const [checked, setChecked] = useState(new Set<string>());
  const onCheck = useCallback((id: string, value: boolean) => {
    const next = new Set(checked);
    if (value) next.add(id);
    else next.delete(id);
    if (!next.size) setReview(false);
    setChecked(next);
  }, [checked]);
  const [log] = useState(() => sharedLog ?? createInstructionLog());
  const busy = useSyncExternalStore(log.subscribe, log.busy, log.busy);
  const [started, setStarted] = useState(false);
  const [changed, setChanged] = useState(false);
  const lock = useRef(false);
  useLayoutEffect(() => () => { if (lock.current) log.stop(); }, [log]);
  const check = useRef<((targets: readonly Mission[]) => boolean) | null>(null);
  useLayoutEffect(() => {
    // Read the saved group layout once for preflight and again at each send boundary.
    check.current = batch => !disabled && connected() && (!scopeCurrent || scopeCurrent()) && batch.every(current);
    return () => { check.current = null; };
  }, [current, scopeCurrent, disabled, connected]);
  const targets = useMemo(() => rooms.filter(m => checked.has(m.id)), [rooms, checked]);
  const needle = foldMissionSearch(query.trim());
  const matches = useMemo(() => needle ? rooms.filter(m => [m.title, m.repository_path, m.id]
    .some(field => foldMissionSearch(field).includes(needle))) : rooms, [rooms, needle]);
  const reviewing = review && targets.length > 0;
  const shown = reviewing ? targets : matches;
  const eligible = useMemo(() => shown.filter(m => messageTargetAcceptsInput(m, null)), [shown]);
  const all = useMemo(() => eligible.length > 0 && eligible.every(m => checked.has(m.id)), [eligible, checked]);
  const hidden = useMemo(() => checked.size - shown.filter(m => checked.has(m.id)).length, [shown, checked]);
  const excess = messageExcessBytes(text);
  const empty = isEmptyTaskExtension(text);
  const canSend = !disabled && !busy && !started && !hidden && targets.length > 0 && !!text.trim() && !empty && !excess;
  function send() {
    if (!canSend || lock.current || log.busy()) return;
    if (!check.current?.(targets)) {
      setChanged(true);
      return;
    }
    lock.current = true;
    if (draftKey) drafts?.delete(draftKey);
    setStarted(true);
    setChanged(false);
    void log.send(label, targets, text.trim(), mission => !!check.current?.([mission]));
  }
  return <div className="fleet-instructions" role="group" aria-label={t("missions.space.instruct")}
    onKeyDown={event => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      if (event.repeat || busy) return;
      if (reviewing && !started) setReview(false);
      else if (query && event.target === search.current) setQuery("");
      else close();
    }}>
    <strong>{t("missions.space.instruct")} · <bdi>{label}</bdi></strong>
    {!started && <span>{t("missions.space.recipients")}</span>}
    {!started && !reviewing && roster && roster.length > visible.length && <div className="fleet-roster">
      <span role="status">{t("missions.space.rosterCount", { count: rooms.length, total: roster.length })}</span>
      {!expanded && <button type="button" onClick={() => { setExpanded(true); search.current?.focus(); }}>
        {t("missions.space.expandRoster", { count: roster.length - visible.length })}
      </button>}
    </div>}
    {!started && <div className="fleet-recipient-tools">
      {!reviewing && <input type="search" ref={search} value={query} placeholder={t("missions.space.searchTeams")}
        aria-label={t("missions.space.searchTeams")} onChange={event => setQuery(event.target.value)} />}
      {!reviewing && <FleetBatchButton targets={eligible} actionKey={all ? "clear" : "select"} disabled={!eligible.length}
        onTargetsChanged={() => setChanged(true)} onClick={() => {
          const next = new Set(checked);
          for (const m of eligible) {
            if (all) next.delete(m.id);
            else next.add(m.id);
          }
          setChecked(next);
        }}>
        {t(all ? "missions.groups.unselectShown" : "missions.fleet.selectVisible", { count: eligible.length })}
      </FleetBatchButton>}
      {targets.length > 0 && <button type="button" aria-pressed={reviewing} className="fleet-review-teams"
        onClick={() => setReview(!reviewing)}>
        {reviewing ? t("missions.space.resumeSelection") : t("missions.space.reviewTeams", { count: targets.length })}
      </button>}
      {!reviewing && query && <button type="button" onClick={() => { setQuery(""); search.current?.focus(); }}>
        {t("missions.groups.clearSearch")}
      </button>}
      {hidden > 0 && <span role="status">{t("missions.space.hiddenTeams", { count: hidden })}</span>}
    </div>}
    {started ? <RoomInstructionReport log={log} expanded missions={missions} locate={locate} />
      : <TeamChecklist key={reviewing ? "review" : "choose"} shown={shown} checked={checked} onCheck={onCheck} />}
    <textarea rows={3} autoFocus readOnly={started} aria-label={t("missions.space.instruct")}
      value={text} placeholder={t("missions.lead.composerPlaceholder")} onChange={event => {
        const value = event.target.value;
        setText(value);
        if (!drafts || !draftKey) return;
        drafts.delete(draftKey);
        if (value) drafts.set(draftKey, { text: value, current: connected });
      }} />
    {excess > 0 && <span role="alert">{t("missions.space.tooLong", { excess: excess.toLocaleString(language) })}</span>}
    {empty && <span role="alert">{t("missions.space.empty")}</span>}
    {changed && <span role="alert">{t("missions.space.changed")}</span>}
    <div>
      {!started && <FleetBatchButton className="primary" disabled={!canSend} orderedDrafts={targets}
        actionKey={text} onTargetsChanged={() => setChanged(true)} onClick={send}>
        {t("missions.space.send", { count: targets.length })}
      </FleetBatchButton>}
      <button type="button" disabled={busy} onClick={close}>{t("missions.space.close")}</button>
    </div>
  </div>;
}
