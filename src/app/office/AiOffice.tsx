import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { getMissionClient, subscribeMissionClient } from "../../features/missions/clientAccess";
import { fleetReturnsToSpaces, openMissionFleet, useMissionEntryState } from "../../features/missions/entryPoints";
import { blockedReasonLabel, roleLabel, runtimeNames, taskStatusDisplay } from "../../features/missions/labels";
import { useMissionConnection } from "../../features/missions/missionConnection";
import { isFinishedMissionState } from "../../features/missions/missionStatus";
import { officeAssignment, officeExecution, type OfficeBinding } from "../../features/missions/officeAssignment";
import { laneFor } from "../../features/missions/orchestrationLanes";
import { RunDetail } from "../../features/missions/RunDetail";
import { selectAutoSelectTaskId, selectOpenDecisions, selectPrimaryRun, selectTaskList } from "../../features/missions/selectors";
import { syncMissionFromHint, useMissionStore } from "../../features/missions/store";
import type { DetailTab } from "../../features/missions/uiStore";
import { panePhaseText, type PanePhase } from "../../features/monitor/statusStrings";
import { useShallow } from "zustand/react/shallow";
import { numberDuplicateLabels } from "../../features/terminal/numberDuplicateLabels";
import { sessionLastOutputAt } from "../../features/terminal/activity";
import { createVisibleTicker } from "../../features/visibleTicker";
import { Floor } from "./Floor";
import { MissionBrief } from "./MissionBrief";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { Seat } from "./Desk";
import "../../features/missions/missions.css";
import "../../features/missions/missionPage.css";
import "./office.css";

interface Terminal {
  id: string;
  title: string;
  cli: string;
  group: string;
  hostId?: string;
  phase: PanePhase;
  program?: string;
  cwd: string | null;
  sessionId?: string | null;
  activity: ReactNode;
  error: boolean;
  action: string;
  open: () => void;
}

export default function AiOffice({ initialMission, terminals }: { initialMission?: string; terminals: Terminal[] }) {
  const { t } = useI18n();
  const entry = useMissionEntryState();
  const backToSpaces = useWorkbenchStore(fleetReturnsToSpaces);
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient);
  const { status, reconnects } = useMissionConnection();
  const [missionId, setMissionId] = useState(initialMission ?? "");
  const missions = useMissionStore(s => s.missions);
  const [refresh, setRefresh] = useState(0);
  const [list, setList] = useState<"loading" | "ready" | "error">("loading");
  const available = entry.enabled && !!client && status !== "disconnected";
  useEffect(() => {
    if (!available) return;
    let current = true;
    setList("loading");
    void useMissionStore.getState().refreshSummaries().then(ok => {
      if (current) setList(ok ? "ready" : "error");
    });
    return () => { current = false; };
  }, [available, client, reconnects, refresh]);

  const labelCounts = new Map<string, number>();
  const options = Object.values(missions).filter(m => !m.archived_at || m.id === missionId).map(m => {
    const label = `${m.title} · ${m.repository_path}`;
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    return { id: m.id, label };
  });
  const { openModal, closeModal } = useWorkbenchStore.getState();
  const previousConnection = useRef(reconnects);
  const [ready, setReady] = useState<{ id: string; client: typeof client; reconnects: number } | null>(null);
  useEffect(() => {
    const reconnected = previousConnection.current !== reconnects;
    previousConnection.current = reconnects;
    if (!missionId || !available) {
      setReady(null);
      return;
    }
    let current = true;
    // A pre-reconnect request can still resolve after the new transport is ready.
    void useMissionStore.getState().syncMission(missionId, reconnected ? "reconnect" : undefined).then(() => {
      if (current) setReady({ id: missionId, client, reconnects });
    });
    return () => { current = false; };
  }, [available, missionId, client, reconnects, refresh]);
  const synced = ready?.id === missionId && ready.client === client && ready.reconnects === reconnects;

  return <div className="ai-office">
    <header className="office-tools">
      <h2 id="ai-office-title">{t("missions.office.title")}</h2>
      {available && <span className="office-connection" data-connected={status === "connected" || undefined}>
        {t(status === "connected" ? "missions.office.connected" : "missions.office.unconfirmed")}
      </span>}
      <select autoFocus aria-label={t("missions.office.select")} value={missionId}
        onChange={e => setMissionId(e.target.value)}>
        <option value="">{t("missions.office.terminals")} ({terminals.length})</option>
        {missionId && !missions[missionId] && <option value={missionId}>{missionId}</option>}
        {options.map(({ id, label }) => <option key={id} value={id}>
          {labelCounts.get(label) === 1 ? label : `${label} · ID ${id}`}
        </option>)}
      </select>
      {available && <button type="button" onClick={() => setRefresh(n => n + 1)}>{t("missions.result.refresh")}</button>}
      {entry.enabled && <button type="button" onClick={openMissionFleet}>
        {backToSpaces ? <>← {t("missions.fleet.backToSpaces")}</> : t("missions.fleet.title")}
      </button>}
      <button type="button" onClick={() => openModal({ kind: "terminal-overview" })}>{t("terminalOverview.title")}</button>
      <button type="button" onClick={closeModal}>{t("agentSessions.close")}</button>
    </header>
    {status === "disconnected" ? <p role="alert">{t("missions.fleet.disconnected")}</p>
      : entry.reasonKey ? (!entry.hidden || !!missionId) && <p role="status">{t(entry.reasonKey)}</p>
      : !client ? <p role="status">{t("missions.sync.noClient")}</p>
      : list === "error" ? <p role="alert">{t("missions.fleet.staleList")}</p>
      : !missionId && !options.length && <p role="status">{t(list === "loading" ? "missions.fleet.loading" : "missions.office.noMissions")}</p>}
    {!missionId ? <TerminalRoom terminals={terminals} /> : available && (
      synced ? <MissionRoom key={missionId} missionId={missionId} refresh={refresh} /> : <p role="status">{t("missions.fleet.loading")}</p>
    )}
  </div>;
}

const subscribeOfficeTick = createVisibleTicker(3000);
const skipOfficeTick = () => () => {};

function BackToSeat() {
  const { t } = useI18n();
  return <button type="button" className="office-back" onClick={event => {
    const seat = event.currentTarget.closest(".office-room")
      ?.querySelector<HTMLElement>('.office-desk[aria-pressed="true"]');
    seat?.focus({ preventScroll: true });
    seat?.scrollIntoView?.({ block: "center", inline: "center" });
  }}>↑ {t("missions.office.backToSeat")}</button>;
}

function TerminalRoom({ terminals }: { terminals: Terminal[] }) {
  const { t } = useI18n();
  const [id, setId] = useState("");
  // Only live sessions can change their output indicator between terminal updates.
  const watchOutput = terminals.some(row => row.phase === "live" && row.sessionId);
  const recent = useSyncExternalStore(watchOutput ? subscribeOfficeTick : skipOfficeTick, () => {
    if (!watchOutput) return "";
    const cutoff = Date.now() - 30000;
    return terminals.map(row => row.phase === "live" && row.sessionId &&
      (sessionLastOutputAt(row.sessionId, row.hostId) ?? 0) >= cutoff ? "1" : "0").join("");
  });
  const labels = numberDuplicateLabels(new Map(terminals.map(row => [row.id, row.title])));
  const current = terminals.find(row => row.id === id) ?? terminals[0];
  if (!current) return <p role="status">{t("terminalOverview.empty")}</p>;
  return <div className="office-room">
    <Floor current={current.id} select={setId} seats={terminals.map((row, i) => ({
      id: row.id, title: labels.get(row.id)!, subtitle: row.cli, output: recent[i] === "1",
      context: [row.group, row.hostId, row.cwd, row.program].filter(Boolean).join(" · "),
      status: recent[i] === "1" ? t("missions.office.output") : panePhaseText(row.phase),
      tone: row.phase === "failed" ? "attention" : row.phase === "live" ? "live"
        : row.phase === "starting" || row.phase === "replaying" ? "waiting" : "offline",
    }))} />
    <section className="office-terminal">
      <h3 tabIndex={-1}>{labels.get(current.id)}</h3>
      <p>{current.group}{current.hostId && ` · ${current.hostId}`}</p>
      <p>{current.cli} · {panePhaseText(current.phase)}</p>
      {current.program && <p>{t("terminalOverview.program")} · {current.program}</p>}
      <p>{current.cwd}</p>
      <p>{current.activity}</p>
      {current.error && <p role="alert">{t("terminalOverview.failed")}</p>}
      <button type="button" onClick={current.open}>{current.action}</button>
    </section>
    <BackToSeat />
  </div>;
}

function MissionRoom({ missionId, refresh }: { missionId: string; refresh: number }) {
  const { t } = useI18n();
  const [selected, setSelected] = useState("");
  const [tab, setTab] = useState<DetailTab>("activity");
  const mission = useMissionStore(s => s.missions[missionId]);
  const sync = useMissionStore(s => s.sync[missionId]);
  // A lost final hint leaves a clean snapshot with no retry scheduled. Only
  // check the event watermark after a quiet interval in the visible office.
  const watch = mission && sync?.hasSnapshot && !sync.error &&
    (!isFinishedMissionState(mission.state) || mission.revision !== sync.revision);
  useEffect(() => {
    const client = getMissionClient();
    if (!watch || !client) return;
    let active = true;
    let pending = false;
    const unsubscribe = subscribeOfficeTick(() => {
      const current = useMissionStore.getState().sync[missionId];
      if (pending || !current || current.loading || current.atSeq !== sync.atSeq) return;
      pending = true;
      void client.missionEvents({ mission_id: missionId, after_seq: current.atSeq, limit: 1 })
        .then(({ high_watermark }) => {
          if (active && client === getMissionClient() && BigInt(high_watermark) > BigInt(current.atSeq)) {
            return syncMissionFromHint(missionId, high_watermark);
          }
        })
        .catch(() => { /* A failed check leaves the snapshot intact. Retry on the next tick. */ })
        .finally(() => { pending = false; });
    });
    return () => { active = false; unsubscribe(); };
  }, [missionId, watch, sync?.atSeq]);
  const tasks = useMissionStore(s => selectTaskList(s, missionId));
  const active = useMissionStore(s => selectAutoSelectTaskId(s, missionId));
  const decisions = useMissionStore(useShallow(s => selectOpenDecisions(s, missionId)));
  const runs = useMissionStore(useShallow(s => tasks.map(item => selectPrimaryRun(s, item))));
  // The assignment can change while the number of pending tasks stays the same.
  const catalogKey = JSON.stringify([...new Set(tasks.flatMap((item, i) =>
    item.binding_id && !officeAssignment(item, runs[i]).run ? [item.binding_id] : []))].sort());
  const [catalog, setCatalog] = useState<{ key: string; refresh: number; bindings: Map<string, OfficeBinding> }>();
  const [retryCatalog, setRetryCatalog] = useState(0);
  const [catalogFailure, setCatalogFailure] = useState<string | null>(null);
  const models = catalog?.key === catalogKey && catalog.refresh === refresh ? catalog.bindings : undefined;
  useEffect(() => {
    setCatalog(undefined);
    setCatalogFailure(null);
    if (catalogKey === "[]") return;
    const client = getMissionClient();
    let current = true;
    void client?.bindingList().then(({ bindings }) => {
      if (current && client === getMissionClient()) setCatalog({
        key: catalogKey, refresh,
        bindings: new Map(bindings.map(({ id, runtime, model_id }) => [id, { id, runtime, model_id }])),
      });
    }, () => {
      if (current && client === getMissionClient()) setCatalogFailure(catalogKey);
    });
    return () => { current = false; };
  }, [catalogKey, refresh, retryCatalog]);
  const pinned = tasks.find(item => item.id === selected);
  useEffect(() => {
    if (selected && !pinned) setSelected("");
  }, [selected, pinned]);
  if (sync?.error || (sync?.dirty && !sync.loading)) return <p role="alert">{t("missions.fleet.error")}</p>;
  if (!mission || !sync?.hasSnapshot) return <p role="status">{t("missions.fleet.loading")}</p>;

  const pending = new Set(decisions.flatMap(d => d.affected_task_ids));
  const blocking = new Set(decisions.filter(d => d.blocking).flatMap(d => d.affected_task_ids));
  const labels = numberDuplicateLabels(new Map(tasks.map(item => [item.id, item.title])));
  const brief = <MissionBrief mission={mission} decisions={decisions} labels={labels} />;
  if (!tasks.length) return <>{brief}<p role="status">{t("missions.team.empty")}</p></>;
  const completed = new Set(tasks.filter(item => item.state === "succeeded").map(item => item.id));
  const seats = tasks.map((item, i): Seat => {
    const { run, binding, model, labelKey } = officeAssignment(item, runs[i], item.binding_id ? models?.get(item.binding_id) : undefined);
    const execution = officeExecution(mission.state, item, run);
    const running = execution?.lane === "running" && !blocking.has(item.id);
    const request = pending.has(item.id);
    const tone = running ? "running" : request ? "attention" : execution?.lane ?? laneFor(item, false);
    const role = roleLabel(t, item.role);
    const cli = binding ? runtimeNames[binding.runtime] : "";
    const context = [cli, model && t(labelKey)].filter(Boolean).join(" · ");
    const modelText = model ?? (item.binding_id || item.active_run_id ? t("missions.office.modelUnknown") : "");
    const waitingFor = item.state === "planned" || item.state === "blocked"
      ? item.depends_on.filter(id => labels.has(id) && !completed.has(id)) : [];
    const status = item.state === "blocked" ? blockedReasonLabel(t, item.blocked_code)
      : t(execution?.labelKey ?? taskStatusDisplay(item.state, run?.state ?? null).labelKey);
    return {
      id: item.id, title: labels.get(item.id)!, parents: item.depends_on, waitingFor,
      subtitle: modelText ? modelText + " · " + role : role, context, role: item.role ?? undefined,
      identity: binding?.id ?? item.binding_id ?? item.id,
      status: request && !running ? t("missions.decision.title") : status,
      reason: request ? (running ? t("missions.office.nonBlocking") : status) : undefined,
      tone, done: item.state === "succeeded",
      typing: running,
    };
  });
  // Count immediate dependants once. Long chains may have multiple blockers, so
  // the direct count should not be presented as an estimate of total impact.
  const dependants = new Map<string, number>();
  for (const seat of seats) {
    for (const id of seat.waitingFor ?? []) dependants.set(id, (dependants.get(id) ?? 0) + 1);
  }
  const attention = seats.filter(s => s.tone === "attention").sort((a, b) =>
    Number(blocking.has(b.id)) - Number(blocking.has(a.id)) ||
    (dependants.get(b.id) ?? 0) - (dependants.get(a.id) ?? 0));
  const running = seats.filter(s => s.tone === "running");
  const followId = running.find(s => s.id === active)?.id ?? running[0]?.id ?? attention[0]?.id ?? active;
  const task = pinned ?? tasks.find(item => item.id === followId) ?? tasks[0];
  const selectTask = (id: string) => {
    setSelected(id);
    // 같은 좌석을 다시 고르면 보고 있던 상세 탭을 유지한다.
    if (id !== task.id) setTab("activity");
  };
  return <>{brief}
    {catalogFailure === catalogKey && <div className="office-catalog-error" role="alert">
      {t("missions.office.catalogError")}
      <button type="button" onClick={event => {
        // The retry button vanishes while loading. Keep keyboard focus inside this dialog.
        event.currentTarget.closest(".ai-office")?.querySelector<HTMLElement>('.office-desk[aria-pressed="true"]')?.focus();
        setRetryCatalog(n => n + 1);
      }}>{t("missions.common.retry")}</button>
    </div>}
    <div className="office-room mode-narrow">
      <Floor mission seats={seats} current={task.id} following={!pinned} select={selectTask} />
      {attention.length > 0 && <section className="office-attention" aria-label={t("missions.board.attention")}>
        <h3>{t("missions.board.attention")} · {attention.length}</h3>
        <div>
          {attention.map(s => <button type="button" key={s.id} aria-pressed={s.id === task.id}
            onClick={() => selectTask(s.id)}>
            <strong>{s.title}</strong>
            <span>{[blocking.has(s.id) ? t("missions.decision.blocking") : s.status, s.reason, dependants.has(s.id) &&
              t("missions.office.impact", { count: dependants.get(s.id)! })].filter(Boolean).join(" · ")}</span>
          </button>)}
        </div>
      </section>}
      <div className="office-inspector" onFocusCapture={() => { if (!pinned) setSelected(task.id); }}
        onPointerDownCapture={() => { if (!pinned) setSelected(task.id); }}>
        <RunDetail key={task.id} office officeAssignment={task.binding_id ? models?.get(task.binding_id) : undefined}
          mission={mission} task={task} detailTab={tab} onDetailTabChange={setTab} />
      </div>
      <BackToSeat />
    </div>
  </>;
}
