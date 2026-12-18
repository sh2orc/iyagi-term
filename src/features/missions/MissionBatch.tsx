import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { missionError } from "./errors";
import { missionStateLabelKey, phaseLabelKey, primaryCliNames } from "./labels";
import { discardSequence, restoreMissionBatch, startMissionBatch, useMissionBatch, type BatchMode } from "./missionBatchStore";
import { useMissionStore } from "./store";

export function MissionBatch({ drafts, cliByBinding, onOpen, focusSearch }: {
  drafts: Mission[];
  cliByBinding: ReadonlyMap<string, string> | null;
  onOpen: (mission: Mission) => void;
  focusSearch: () => void;
}) {
  const { t } = useI18n();
  const batch = useMissionBatch(s => s.batch);
  const recovery = useMissionBatch(s => s.recovery);
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient);
  const missions = useMissionStore(s => s.missions);
  const [expanded, setExpanded] = useState(false);
  const [mode, setMode] = useState<BatchMode>("sequential");
  const [selected, setSelected] = useState<string[]>([]);
  const noticeId = useId();
  const restoreFocus = useRef(false);
  const progress = useRef<HTMLElement>(null);
  const recoveryButton = useRef<HTMLButtonElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!restoreFocus.current || recovery?.reason === "checking") return;
    restoreFocus.current = false;
    if (document.activeElement !== document.body) return;
    const target = progress.current ?? recoveryButton.current ?? toggle.current;
    if (target) target.focus();
    else focusSearch();
  }, [batch, recovery, focusSearch]);
  const title = (mission: Mission) => mission.title || t("missions.tabTitle");
  if (recovery) {
    const checking = recovery.reason === "checking";
    const canDiscard = !checking && recovery.raw !== null;
    const affected = recovery.id && missions[recovery.id];
    const checked = recovery.checkedMission;
    return <section className="mission-batch" aria-label={t("missions.batch.title")}>
      <p id={noticeId} role={checking ? "status" : "alert"} aria-atomic="true">
        {t(`missions.batch.restore.${recovery.reason}`)}
        {!checked && recovery.id && <> · {affected ? title(affected) : recovery.id}</>}
        {checked && <> · <button type="button" className="link" onClick={() => onOpen(checked)}>
          {title(checked)} · {checked.repository_path}
        </button> · {t("missions.batch.restore.lastState", { state: t(missionStateLabelKey(checked.state)) })}</>}
        {canDiscard && <span className="muted"> {t(recovery.parallel ? "missions.batch.restore.parallelDiscardHint" : "missions.batch.restore.discardHint")}</span>}
      </p>
      {recovery.rows && <ol>{recovery.rows.map(({ id, mission, confirmed }) => {
        const current = confirmed ? missions[id] ?? mission : mission;
        return <li key={id}>
          {current ? <button type="button" className="link" onClick={() => onOpen(current)}>{title(current)}</button> : id}
          {current && <> · {t(missionStateLabelKey(current.state))}</>}
          {!confirmed && <strong> · {t("missions.batch.restore.unconfirmed")}</strong>}
        </li>;
      })}</ol>}
      <button ref={recoveryButton} type="button" disabled={!client} aria-disabled={checking || !client} aria-describedby={noticeId}
        onClick={event => {
          if (checking) return;
          restoreFocus.current = document.activeElement === event.currentTarget;
          void restoreMissionBatch();
        }}>{t(recovery.parallel ? "missions.batch.restore.parallelCheck" :
          recovery.reason === "invalid" ? "missions.batch.restore.reread" : "missions.batch.restore.check")}</button>
      {canDiscard && <button type="button" aria-describedby={noticeId}
        onClick={event => {
          restoreFocus.current = document.activeElement === event.currentTarget;
          discardSequence(recovery);
        }}>{t("missions.batch.restore.discard")}</button>}
    </section>;
  }
  if (batch) {
    const titleCounts = new Map<string, number>();
    for (const { mission } of batch.entries) {
      const name = title(missions[mission.id] ?? mission);
      titleCounts.set(name, (titleCounts.get(name) ?? 0) + 1);
    }
    const resultLabel = (mission: Mission) => {
      const current = missions[mission.id] ?? mission;
      const name = title(current);
      return titleCounts.get(name) === 1 ? name : `${name} · ${current.repository_path}`;
    };
    const waiting = batch.entries.some(entry => entry.status === "waiting");
    const sending = batch.entries.some(entry => entry.status === "sending");
    // 병렬 실행에서는 다른 요청의 목록 갱신이 개별 시작 응답보다 먼저 도착할 수 있다.
    const showServerState = (entry: typeof batch.entries[number]) =>
      entry.status === "sent" || (batch.mode === "parallel" && entry.status === "sending");
    const done = batch.entries.filter(entry => showServerState(entry) && missions[entry.mission.id]?.state === "completed").length;
    return <section className="mission-batch" aria-label={t("missions.batch.title")}>
      <strong ref={progress} tabIndex={-1} role="status">{t(`missions.batch.${batch.mode}`)} · {t("missions.batch.progress", { done, total: batch.entries.length })}</strong>
      <ol>{batch.entries.map(entry => {
        const current = missions[entry.mission.id] ?? entry.mission;
        const state = showServerState(entry) && current.state !== "draft"
          ? `${t(missionStateLabelKey(current.state))} · ${t(phaseLabelKey(current.phase))}`
          : t(`missions.batch.${entry.status}`);
        return <li key={current.id}>
          <button type="button" className="link" onClick={() => onOpen(current)}>{resultLabel(current)}</button>
          {" · "}{state}
          {current.open_decision_count > 0 && <strong> · {t("missions.team.decisionCount", { count: current.open_decision_count })}</strong>}
          {entry.status === "error" && <div role="alert">{missionError(t, entry.error).message}</div>}
        </li>;
      })}</ol>
      {batch.failure && <>
        <p role="alert" id={noticeId}>{t("missions.batch.failed", { title: resultLabel(batch.failure.mission) })}</p>
        <button type="button" aria-describedby={noticeId} onClick={batch.failure.resume}>
          {t("missions.batch.skipFailed")}
        </button>
      </>}
      {waiting ? <button type="button" onClick={batch.stopWaiting}>{t("missions.batch.stopWaiting")}</button>
        : <button type="button" disabled={sending} onClick={batch.dismiss}>{t("missions.batch.dismiss")}</button>}
    </section>;
  }
  if (drafts.length < 2) return null;
  const byId = new Map(drafts.map(m => [m.id, m]));
  const chosen = selected.flatMap(id => byId.get(id) ?? []);
  return <section className="mission-batch">
    <button ref={toggle} type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{t("missions.batch.title")}</button>
    {expanded && <>
      <p className="muted">{t("missions.batch.hint")}</p>
      <ol>{drafts.map(mission => {
        const index = chosen.indexOf(mission);
        const names = primaryCliNames(mission, cliByBinding);
        return <li key={mission.id}><label>
          <input type="checkbox" checked={index >= 0} onChange={e => setSelected(e.target.checked
            ? [...selected, mission.id] : selected.filter(id => id !== mission.id))} />
          {index >= 0 && <b>{index + 1}. </b>}{title(mission)} · {mission.repository_path}
          {names && <> · {t("missions.list.primaryCli", { names })}</>}
        </label></li>;
      })}</ol>
      <select aria-label={t("missions.batch.mode")} value={mode} onChange={e => setMode(e.target.value as BatchMode)}>
        <option value="sequential">{t("missions.batch.sequential")}</option>
        <option value="parallel">{t("missions.batch.parallel")}</option>
      </select>
      {!client && <span role="alert">{t("missions.sync.noClient")}</span>}
      <button type="button" className="primary" disabled={!client || chosen.length < 2} onClick={event => {
        restoreFocus.current = document.activeElement === event.currentTarget;
        startMissionBatch(chosen, mode);
        setSelected([]);
        setExpanded(false);
      }}>{t("missions.batch.start", { count: chosen.length })}</button>
    </>}
  </section>;
}
