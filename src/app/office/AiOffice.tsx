import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ControllerContext } from "../controllerContext";
import { flushSync } from "react-dom";
import { canWrite, ChatStatus, createFleetTalkSession, fleetRecipientKey, FleetTalk, PreviousChats, type DirectRecipient, type FleetTalkSession } from "../../features/missions/FleetTalk";
import { agentActivityFromStatus, paneAgentLabel } from "../../features/terminal/agentNames";
import { getMissionClient, subscribeMissionClient } from "../../features/missions/clientAccess";
import { useBindingCatalog } from "../../features/missions/usePendingBinding";
import { isDeterministicIntegration, taskStage } from "../../features/missions/executionKind";
import { activeOfficeTab, fleetOfficeReturn, fleetReturnsToSpaces, openMissionFleet, rememberOfficeChat, useMissionEntryState } from "../../features/missions/entryPoints";
import { fleetChatPosition, newerNote, pendingNotes, rememberNote, selectFleetInboxes, type NoteCursor, type NoteVisit, type NoteStamp } from "../../features/missions/fleetInbox";
import { ChangedFleetChat, FleetChatReturn, FleetNotePreview, type FleetRecipient, type VisibleNoteSender } from "../../features/missions/FleetAgentChat";
import { compactBlockedReason, failureAttemptLabel, instructionTimingKey, roleLabel, runModelText, runStateLabel, runtimeNames, taskDisplayNames, taskStatusDisplay } from "../../features/missions/labels";
import type { Task } from "../../generated/Task";
import type { Decision } from "../../generated/Decision";
import { DecisionPanel } from "../../features/missions/DecisionPanel";
import { useReplyDrafts } from "../../features/missions/decisionAnswers";
import { MoreRequests } from "../../features/missions/ChatRequests";
import { useMissionConnection } from "../../features/missions/missionConnection";
import { liveRecipient, messageTargetAcceptsInput, useMessageDraftRecipients } from "../../features/missions/messageSubmission";
import { isFinishedMissionState } from "../../features/missions/missionStatus";
import { useResultSaveStates } from "../../features/missions/lastOutput";
import { officeAssignment, officeExecution, replyBindingId, teamAssignment, teamBindingId } from "../../features/missions/officeAssignment";
import { automaticWaitKey, laneFor, modelChoiceTarget, canOpenModelChoice, sameModelHold, type ModelChoiceTarget } from "../../features/missions/orchestrationLanes";
import { automaticWaitText } from "../../features/missions/RateLimitNotice";
import { repairDisplay, useRepairLinks } from "../../features/missions/useRepairLinks";
import { useEditWaits } from "../../features/missions/useEditWaits";
import { AttemptRecord, RunDetail } from "../../features/missions/RunDetail";
import { LIVE_RUN_STATES, matchesTaskInput, runReportLabelKey, selectAutoSelectTaskId, selectOpenDecisions,
  runInputs, selectPrimaryRun, selectTaskList, selectTaskRuns, taskDecisions } from "../../features/missions/selectors";
import { syncMissionFromHint, useMissionStore } from "../../features/missions/store";
import { officeDetailTab, useMissionUiStore, type DetailTab } from "../../features/missions/uiStore";
import { panePhaseText, type PanePhase } from "../../features/monitor/statusStrings";
import { useShallow } from "zustand/react/shallow";
import { numberDuplicateLabels } from "../../features/terminal/numberDuplicateLabels";
import { sessionLastOutputAt } from "../../features/terminal/activity";
import { createVisibleTicker } from "../../features/visibleTicker";
import { Floor } from "./Floor";
import { useOfficeViews } from "./OfficeViews";
import { OfficeHealth } from "./OfficeHealth";
import { officeRecovery } from "./officeAttention";
import { OfficeBatch } from "./OfficeBatch";
import { OfficeGraph } from "./OfficeGraph";
import { OfficeRequestResult, type SeatReview } from "./OfficeRequestResult";
import { MissionBrief, useOfficeNavigation, type StageActivity } from "./MissionBrief";
import { initialOfficeSelection, OfficeConversation, seatInstruction, type OfficeSelection } from "./OfficeConversation";
import { useI18n } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { seatTitle, type Seat } from "./Desk";
import "../../features/missions/missions.css";
import "../../features/missions/missionPage.css";
import "../../features/missions/fleetAgents.css";
import { OfficeTools } from "./OfficeTools";
import "./office.css";

interface Terminal {
  id: string;
  pane?: PaneMeta;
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

const officeVisits = new WeakMap<NonNullable<ReturnType<typeof activeOfficeTab>>, {
  missionId: string; selection: OfficeSelection; terminalId: string;
}>();

type OfficeProps = { initialMission?: string; terminals: Terminal[] };

export default function AiOffice(props: OfficeProps) {
  return <OfficeTools><OfficeContent {...props} /></OfficeTools>;
}

function OfficeContent({ initialMission, terminals }: OfficeProps) {
  const { t } = useI18n();
  const [chat] = useState(createFleetTalkSession);
  const entry = useMissionEntryState();
  const backToSpaces = useWorkbenchStore(fleetReturnsToSpaces);
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient);
  const { status, reconnects } = useMissionConnection();
  const [office] = useState(() => activeOfficeTab(useWorkbenchStore.getState()));
  const [visit] = useState(() => office && officeVisits.get(office));
  const [missionId, setMissionId] = useState(visit?.missionId ?? initialMission ?? "");
  const [selection, setSelection] = useState(() => visit ? visit.selection : initialOfficeSelection(initialMission));
  const [terminalId, setTerminalId] = useState(visit?.terminalId ?? "");
  useLayoutEffect(() => {
    if (office) officeVisits.set(office, { missionId, selection, terminalId });
  }, [office, missionId, selection, terminalId]);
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
  const openRoom = (id: string) => {
    if (id === missionId) return;
    setSelection(initialOfficeSelection(id));
    setMissionId(id);
  };
  const rooms = Object.values(missions).filter(m => !m.archived_at || m.id === missionId);
  const views = useOfficeViews(rooms, missionId, openRoom, office);
  const options = rooms.filter(m => views.visible.has(m.id) || m.id === missionId).map(m => {
    const label = `${m.title} · ${m.repository_path}`;
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    return { id: m.id, label };
  });
  const { openModal } = useWorkbenchStore.getState();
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
        onChange={e => openRoom(e.target.value)}>
        <option value="">{t("missions.office.terminals")} ({terminals.length})</option>
        {missionId && !missions[missionId] && <option value={missionId}>{missionId}</option>}
        {options.map(({ id, label }) => <option key={id} value={id}>
          {labelCounts.get(label) === 1 ? label : `${label} · ID ${id}`}
        </option>)}
      </select>
      {available && rooms.length > 0 && views.trigger}
      {available && <button type="button" onClick={() => setRefresh(n => n + 1)}>{t("missions.result.refresh")}</button>}
      {entry.enabled && <button type="button" onClick={openMissionFleet}>
        {backToSpaces ? <>← {t("missions.fleet.backToSpaces")}</> : t("missions.fleet.title")}
      </button>}
      <button type="button" onClick={() => openModal({ kind: "terminal-overview" })}>{t("terminalOverview.title")}</button>
    </header>
    {available && rooms.length > 0 && views.panel}
    {status === "disconnected" ? <p role="alert">{t("missions.fleet.disconnected")}</p>
      : entry.reasonKey ? (!entry.hidden || !!missionId) && <p role="status">{t(entry.reasonKey)}</p>
      : !client ? <p role="status">{t("missions.sync.noClient")}</p>
      : list === "error" ? <p role="alert">{t("missions.fleet.staleList")}</p>
      : !missionId && !rooms.length && <p role="status">{t(list === "loading" ? "missions.fleet.loading" : "missions.office.noMissions")}</p>}
    {!missionId ? <TerminalRoom terminals={terminals} chat={chat} id={terminalId} setId={setTerminalId} /> : available && (
      synced ? <MissionRoom key={missionId} missionId={missionId} refresh={refresh}
        selection={selection} select={(next, visit) => {
          setSelection(next);
          const position = next?.kind === "chat" ? fleetChatPosition(next.taskId, next) : undefined;
          rememberOfficeChat(missionId, position, visit);
          if (office?.fromBoard && office.missionId === missionId) {
            const ui = useMissionUiStore.getState();
            const source = ui.getUi(missionId).officeReturn?.source;
            ui.patchUi(missionId, {
              officeReturn: next?.kind === "seat" ? { taskId: next.taskId, recordId: next.recordId, source }
                : next?.kind === "chat" ? { taskId: next.taskId, chat: position, source } : undefined,
            });
          }
        }} /> : <p role="status">{t("missions.fleet.loading")}</p>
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
  }}>↑ {t("missions.office.locateSelectedSeat")}</button>;
}

function terminalActivity(row: Terminal) {
  const pane = row.pane;
  if (row.phase !== "live" || pane?.reconnecting || !pane?.agent) return null;
  return agentActivityFromStatus(pane.agent.session_status) ?? pane.mcodeActivity ?? null;
}

function TerminalInspector({ current, title, chat, children }: {
  current: Terminal; title: string; chat: FleetTalkSession; children: ReactNode;
}) {
  const { t } = useI18n();
  const controller = useContext(ControllerContext);
  const [direct, setDirect] = useState<DirectRecipient>();
  const pane = current.pane;
  const key = pane && fleetRecipientKey(pane);
  const channel = key ? chat.peek(key) : undefined;
  const label = [title, current.hostId, current.group, pane?.agent ? paneAgentLabel(pane) : current.cli].filter(Boolean).join(" · ");
  const open = () => {
    if (pane) {
      const live = useWorkbenchStore.getState().panes[pane.leafId];
      if (!live || fleetRecipientKey(live) !== key) return;
    }
    current.open();
  };
  const conversation = direct && channel && pane && direct.key === key;
  return <section className="office-terminal">
    <h3 tabIndex={-1}>{title}</h3>
    {pane && controller && key && (canWrite(pane) || conversation) &&
      <button type="button" className="office-chat-toggle" aria-expanded={!!conversation}
        onClick={() => {
          if (conversation) { setDirect(undefined); return; }
          if (!canWrite(pane)) return;
          chat.forAgent(key, label);
          setDirect({ key, guard: controller.draftInputGuard(pane.viewId) });
        }}>
        {t(conversation ? "missions.office.showDetail" : "missions.talk.direct")}
        {!conversation && channel && <ChatStatus channel={channel} inline />}
      </button>}
    {conversation && channel && pane ? <FleetTalk prefix="office-" session={channel} direct={direct}
      members={[{ pane, label, open, activity: terminalActivity(current) }]} /> : <>
      <p>{current.group}{current.hostId && ` · ${current.hostId}`}</p>
      <p>{pane?.agent ? paneAgentLabel(pane) : current.cli} · {panePhaseText(current.phase)}</p>
      {current.program && <p>{t("terminalOverview.program")} · {current.program}</p>}
      <p>{current.cwd}</p>
      <p>{current.activity}</p>
      {current.error && <p role="alert">{t("terminalOverview.failed")}</p>}
      <button type="button" onClick={open}>{current.action}</button>
      {children}
    </>}
  </section>;
}

function TerminalRoom({ terminals, chat, id, setId }: {
  terminals: Terminal[]; chat: FleetTalkSession; id: string; setId: (id: string) => void;
}) {
  const { t } = useI18n();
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
  const previous = <PreviousChats session={chat} panes={terminals.map(row => row.pane)} />;
  if (!current) return <><p role="status">{t("terminalOverview.empty")}</p>{previous}</>;
  return <div className="office-room">
    <Floor current={current.id} select={setId} seats={terminals.map((row, i): Seat => {
      const activity = terminalActivity(row);
      return {
        id: row.id, title: labels.get(row.id)!, subtitle: row.pane?.agent ? paneAgentLabel(row.pane) ?? row.cli : row.cli,
        output: recent[i] === "1", typing: activity === "working",
        context: [row.group, row.hostId, row.cwd, row.program].filter(Boolean).join(" · "),
        status: activity ? t(`missions.agents.${activity}`)
          : recent[i] === "1" ? t("missions.office.output") : panePhaseText(row.phase),
        tone: row.phase === "failed" || activity === "waiting" ? "attention" : row.phase === "live" ? "live"
          : row.phase === "starting" || row.phase === "replaying" ? "waiting" : "offline",
      };
    })} />
    <TerminalInspector key={current.pane ? fleetRecipientKey(current.pane) : current.id}
      current={current} title={labels.get(current.id)!} chat={chat}>{previous}</TerminalInspector>
    <BackToSeat />
  </div>;
}

function SeatHistory({ task, currentId, recordId, open }: {
  task: Task; currentId?: string; recordId?: string; open: (id: string) => void;
}) {
  const { t } = useI18n();
  const attempts = useMissionStore(useShallow(s => selectTaskRuns(s, task.id)
    .filter(run => run.mission_id === task.mission_id && run.id !== currentId).reverse()));
  const decisions = useMissionStore(s => attempts.length ? s.decisions : null);
  if (!attempts.length || (recordId && attempts.length === 1 && attempts[0].id === recordId)) return null;
  const label = (run: typeof attempts[number]) => {
    const report = decisions && runReportLabelKey(decisions, task, run);
    return [t("missions.team.attempt", { n: run.attempt }), runModelText(run),
      report ? t(report) : runStateLabel(t, run.state)].filter(Boolean).join(" · ");
  };
  if (attempts.length === 1) {
    const previous = attempts[0];
    return <button type="button" className="link office-attempts" onClick={() => open(previous.id)}>
      {t("missions.team.attemptHistory")} · {label(previous)} ↗
    </button>;
  }
  return <select className="office-attempts" aria-label={t("missions.team.attemptHistory")}
    value={recordId && attempts.some(run => run.id === recordId) ? recordId : ""}
    onChange={event => open(event.currentTarget.value)}>
    <option value="" disabled>{t("missions.team.attemptHistory")} · {attempts.length}</option>
    {attempts.map(run => <option key={run.id} value={run.id}>{label(run)}</option>)}
  </select>;
}

type OfficeDraft = { task: Task } & (
  | { kind: "reply"; request: Decision }
  | { kind: "chat"; runId: string }
  | { kind: "instruction"; readOnly: boolean }
);

function MissionRoom({ missionId, refresh, selection, select: changeSelection }: {
  missionId: string; refresh: number; selection: OfficeSelection; select: (next: OfficeSelection, visit?: NoteVisit) => void;
}) {
  const i18n = useI18n();
  const { t } = i18n;
  const [tab, setTab] = useState<DetailTab>(() => selection?.kind === "seat" && selection.detailTab &&
    useMissionStore.getState().tasks[selection.taskId]?.mission_id === missionId ? selection.detailTab : "activity");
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
  const labels = useMemo(() => taskDisplayNames(tasks), [tasks]);
  const drafts = useMessageDraftRecipients(missionId, tasks);
  const replyDrafts = useReplyDrafts(missionId);
  const byId = useMemo(() => new Map(tasks.map(item => [item.id, item])), [tasks]);
  const active = useMissionStore(s => selectAutoSelectTaskId(s, missionId));
  const decisions = useMissionStore(useShallow(s => selectOpenDecisions(s, missionId)));
  const pending = useMemo(() => taskDecisions(byId, decisions), [byId, decisions]);
  const repairs = useRepairLinks(missionId, pending);
  const editing = useEditWaits(mission, byId, pending, repairs);
  const inboxes = useMissionStore(s => selectFleetInboxes(s, missionId));
  // 같은 관제에서 연 방만 이어간다. 다른 작업이나 같은 할 일의 새 실행은 별도 메모함이다.
  const [visit] = useState(() => {
    const origin = fleetOfficeReturn(useWorkbenchStore.getState());
    const inspector = origin?.dashboardPosition?.inspector;
    if (origin?.inspectedId === missionId && inspector?.missionId === missionId) return inspector.notes;
  });
  const [bookmarks, setBookmarks] = useState<NoteVisit["bookmarks"]>(() => {
    const saved = visit?.bookmarks ?? new Map();
    if (selection?.kind !== "chat" || !selection.noteCursor) return saved;
    return rememberNote(saved, selection.runId, selection.noteCursor, useMissionStore.getState().messages[selection.noteCursor.latest]);
  });
  const [initialNotes, setInitialNotes] = useState(visit?.initial);
  useEffect(() => {
    if (initialNotes || !sync?.hasSnapshot || sync.error) return;
    const latest = new Map<string, NoteStamp>();
    for (const item of tasks) {
      const first = inboxes.get(item.id)?.peers[0];
      if (item.active_run_id && first) latest.set(item.active_run_id, { id: first.id, created_at: first.created_at });
    }
    setInitialNotes(latest);
  }, [initialNotes, sync?.hasSnapshot, sync?.error, tasks, inboxes]);
  // 미리보기에서 이동한 메모 위치만 관제에 반영한다. 기존 대화와 로그 선택은 그대로 둔다.
  useEffect(() => {
    if (!initialNotes) return;
    const origin = fleetOfficeReturn(useWorkbenchStore.getState());
    if (origin?.inspectedId !== missionId) return;
    const inspector = origin.dashboardPosition?.inspector;
    if (inspector?.missionId === missionId && inspector.notes?.bookmarks === bookmarks) return;
    rememberOfficeChat(missionId, inspector?.missionId === missionId ? inspector.chat : undefined,
      { initial: initialNotes, bookmarks });
  }, [missionId, initialNotes, bookmarks]);
  const noteJump = useRef(0);
  const [noteSender, setNoteSender] = useState<VisibleNoteSender | null>(null);
  const room = useRef<HTMLDivElement>(null);
  const [quickHost, setQuickHost] = useState<HTMLDivElement | null>(null);
  const [composerTask, setComposerTask] = useState<string | null>(null);
  const [visibleInstruction, setVisibleInstruction] = useState<string | null>(null);
  useEffect(() => {
    if (!composerTask) return;
    const group = room.current?.querySelector<HTMLElement>(".office-inspector .mission-task-composer");
    if (selection?.kind === "seat" && selection.taskId === composerTask && group) {
      (group.querySelector<HTMLTextAreaElement>("textarea:not(:disabled)") ?? group).focus({ preventScroll: true });
      group.scrollIntoView?.({ block: "nearest" });
    }
    setComposerTask(null);
  }, [composerTask, selection]);
  const [modelChoice, setModelChoice] = useState<ModelChoiceTarget | null>(null);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [review, setReview] = useState<(SeatReview & { resumeDraft?: boolean }) | null>(null);
  const dismissModelChoice = useCallback(() => setModelChoice(null), []);
  const showOutput = useMissionUiStore(s => s.showFleetOutput);
  const [preview, setPreview] = useState<(FleetRecipient & { arrival: NoteCursor }) | null>(null);
  const [previewSender, setPreviewSender] = useState<VisibleNoteSender | null>(null);
  const select = (next: OfficeSelection) => {
    setRecoveryKey(null);
    // Reading a note can update the same chat's cursor when the inspector remounts.
    if (next?.kind !== "chat" || selection?.kind !== "chat" || next.runId !== selection.runId) {
      setReview(null);
      setPreview(null);
    }
    if (next?.kind !== "seat" || next.taskId !== modelChoice?.id) setModelChoice(null);
    let updated = bookmarks;
    if (next?.kind === "chat") {
      const cursor = next.noteCursor;
      if (cursor) {
        const returning = selection?.kind === "chat" && selection.returnNote?.runId === next.runId;
        const runId = next.runId;
        const message = useMissionStore.getState().messages[cursor.latest];
        updated = rememberNote(bookmarks, runId, cursor, message, returning);
        // 메모 미리보기와 대화가 한 번에 갱신되면 양쪽의 읽던 위치를 합친다.
        setBookmarks(previous => previous === bookmarks ? updated : rememberNote(previous, runId, cursor, message, returning));
      }
      const saved = updated.get(next.runId);
      if (saved) next = { ...next, noteCursor: saved.cursor };
    }
    changeSelection(next, initialNotes && { initial: initialNotes, bookmarks: updated });
  };
  const runs = useMissionStore(useShallow(s => tasks.map(item => selectPrimaryRun(s, item))));
  const saving = useResultSaveStates(runs);
  // One desk can answer only its own run. Shared decisions stay on the team board.
  const seatRequests = useMemo(() => {
    const groups = new Map<string, Decision[]>();
    if (!mission || mission.archived_at || mission.state === "stopping" || isFinishedMissionState(mission.state)) return groups;
    for (const request of decisions) {
      if (request.affected_task_ids.length !== 1 || request.plan_revision !== mission.plan_revision ||
        (request.candidate_id && request.candidate_id !== mission.candidate_id) ||
        (request.kind !== "product" && request.kind !== "approval")) continue;
      const id = request.affected_task_ids[0];
      const group = groups.get(id) ?? [];
      group.push(request);
      groups.set(id, group);
    }
    const matched = new Map<string, Decision[]>();
    if (groups.size) tasks.forEach((item, index) => {
      const requests = groups.get(item.id);
      if (!requests) return;
      const inputs = runInputs(item, runs[index], requests);
      if (inputs.length) matched.set(item.id, inputs);
    });
    return matched;
  }, [mission, tasks, runs, decisions]);
  // The assignment can change while the number of pending tasks stays the same.
  const { models, failed: catalogFailure, retry: retryCatalog } = useBindingCatalog(tasks.flatMap((item, i) => {
    const id = teamBindingId(item, mission?.role_bindings ?? []);
    return id && (replyBindingId(item, runs[i]) || !officeAssignment(item, runs[i]).run) ? [id] : [];
  }), refresh, tasks);
  // 로그 출처는 실행 ID로만 찾는다. 대화는 같은 할 일이어도 재시도한 실행으로 넘기지 않는다.
  const source = useMissionStore(s => {
    if (selection?.kind !== "source") return;
    const run = s.runs[selection.runId];
    return run?.mission_id === missionId && run.id === selection.runId ? run : undefined;
  });
  const pinned = selection?.kind === "source" ? source && byId.get(source.task_id)
    : selection ? byId.get(selection.taskId) : undefined;
  const selectedRun = pinned && runs[tasks.indexOf(pinned)];
  // A retry can claim the same desk. A pinned log must still show its original run.
  const trackedRunId = selection?.kind === "seat" ? selection.trackedRunId : source?.id;
  const recordId = selection?.kind === "seat" && pinned && selection.recordId ? selection.recordId
    : trackedRunId && pinned && (pinned.active_run_id !== trackedRunId || !selectedRun || selectedRun.id !== trackedRunId ||
      !LIVE_RUN_STATES.includes(selectedRun.state)) ? trackedRunId : undefined;
  const activeChat = mission && selection?.kind === "chat" && pinned && selectedRun?.id === selection.runId &&
    liveRecipient(mission, pinned, selectedRun) ? selection : undefined;
  const savedCursor = activeChat && !activeChat.noteCursor && bookmarks.get(activeChat.runId)?.cursor;
  const chat = activeChat && savedCursor ? { ...activeChat, noteCursor: savedCursor } : activeChat;
  const navigation = useOfficeNavigation(mission, pinned && {
    taskId: pinned.id, recordId, trackedRunId: recordId ? undefined : trackedRunId,
    detailTab: officeDetailTab(tab),
  }, chat);
  const canPick = (id: string) => {
    const item = byId.get(id);
    return !!mission && !!item && canOpenModelChoice(mission, {
      task: item, decision: pending.get(id), repairOwner: repairs.waitingForPlan.get(id),
    });
  };
  const choosing = modelChoice && sameModelHold(modelChoice, pinned) && canPick(modelChoice.id) ? modelChoice : null;
  const reviewing = review && !review.closed && pinned?.id === review.taskId && !recordId && !choosing
    ? seatRequests.get(pinned.id)?.find(d => d.id === review.id && d.kind === review.kind && d.requesting_run_id === review.requesting_run_id)
    : undefined;
  const reviewId = reviewing?.id;
  useLayoutEffect(() => {
    if (!review || review.closed) return;
    if (!reviewId) {
      // A new attempt or another user's answer must never replace the form under the cursor.
      setReview({ ...review, closed: true });
      return;
    }
    const draft = review.resumeDraft && room.current?.querySelector<HTMLTextAreaElement>('.office-request textarea[id^="decision-text-"]');
    const question = draft || room.current?.querySelector<HTMLElement>(".office-request .mission-decision-situation");
    question?.focus({ preventScroll: true });
    question?.scrollIntoView?.({ block: "nearest" });
  }, [review, reviewId]);
  useLayoutEffect(() => {
    if (!modelChoice) return;
    const panel = room.current?.querySelector<HTMLElement>(".mission-reassign-picker");
    if (!choosing || !panel) {
      setModelChoice(null);
      if (document.activeElement === document.body) room.current?.querySelector<HTMLElement>(".mission-detail-title")?.focus();
      return;
    }
    panel.focus({ preventScroll: true });
    panel.scrollIntoView?.({ block: "nearest" });
  }, [choosing, modelChoice]);
  if (sync?.error || (sync?.dirty && !sync.loading)) return <p role="alert">{t("missions.fleet.error")}</p>;
  if (!mission || !sync?.hasSnapshot) return <p role="status">{t("missions.fleet.loading")}</p>;

  const blocking = new Set(decisions.filter(d => d.blocking).flatMap(d => d.affected_task_ids));
  const taskSuffix = (item: Task) => labels.get(item.id)?.slice(item.title.length + " · ".length);
  const awaitingAnswer = selection?.kind === "chat" && pinned?.state === "awaiting_input" && !pinned.active_run_id &&
    selectedRun?.id === selection.runId && selectedRun.state === "succeeded" && selectedRun.attempt === pinned.attempt_count &&
    decisions.some(d => d.requesting_run_id === selectedRun.id && matchesTaskInput(pinned, d));
  const activity: StageActivity = new Map();
  const recoveries = new Map<string, NonNullable<ReturnType<typeof officeRecovery>>>();
  const officeDrafts: OfficeDraft[] = [];
  const completed = new Set(tasks.filter(item => item.state === "succeeded" && !repairs.applying.has(item.id)).map(item => item.id));
  const seats = tasks.map((item, i): Seat => {
    const id = teamBindingId(item, mission.role_bindings);
    const { run, binding, model, labelKey } = teamAssignment(item, runs[i], id ? models?.get(id) : undefined);
    const execution = officeExecution(mission.state, item, run, saving[i]);
    const request = pending.get(item.id);
    const owner = repairs.waitingForPlan.get(item.id);
    const applying = repairs.applying.has(item.id);
    const approval = request?.kind === "approval";
    const needsInput = request && matchesTaskInput(item, request);
    const inbox = inboxes.get(item.id);
    const canChat = run && liveRecipient(mission, item, run);
    // An answer belongs to one request. Instructions are a separate draft even at the same desk.
    const answers = seatRequests.get(item.id)?.filter(d => d.kind === "product" && replyDrafts.has(d.id));
    for (const input of answers ?? []) officeDrafts.push({ task: item, kind: "reply", request: input });
    if (drafts.has(item.id) && !isDeterministicIntegration(item)) {
      const readOnly = !messageTargetAcceptsInput(mission, item);
      if (canChat) officeDrafts.push({ task: item, kind: "chat", runId: run.id });
      else if (!item.active_run_id || readOnly) officeDrafts.push({ task: item, kind: "instruction", readOnly });
    }
    const showInstruction = inbox && (item.active_run_id
      ? canChat
      : inbox.queued > 0 && messageTargetAcceptsInput(mission, item));
    let notes: Seat["notes"];
    if (canChat && inbox?.peers.length) {
      const count = inbox.peers.length;
      const pending = initialNotes ? pendingNotes(inbox.peers, bookmarks.get(run.id), initialNotes.get(run.id)) : 0;
      const label = t("missions.talk.received", { count }) +
        (pending ? " · " + t("missions.talk.newPeers", { count: pending }) : "");
      notes = { runId: run.id, count, pending, label };
    }
    const running = execution?.lane === "running" && !blocking.has(item.id) && !needsInput;
    const waiting = needsInput || item.state === "awaiting_input" || execution?.labelKey === "missions.taskStatus.awaitingInput";
    const scheduled = !request && !owner && !applying && automaticWaitKey(item);
    if (item.state !== "superseded") {
      const stage = taskStage(item);
      const counts = activity.get(stage) ?? { running: 0, waiting: 0, scheduled: 0, done: 0, total: 0, failed: 0, repair: 0 };
      if (stage === "planning") counts.repair = Math.max(counts.repair, item.repair_cycle);
      counts.total++;
      if (completed.has(item.id)) counts.done++;
      if (item.required && item.state === "failed" && !owner) counts.failed++;
      if (waiting) counts.waiting++;
      else if (scheduled) counts.scheduled++;
      else if (running) counts.running++;
      activity.set(stage, counts);
    }
    const tone = running ? "running" : request ? "attention" : owner || applying ? "waiting" : execution?.lane ?? laneFor(item, false);
    if (tone === "attention" && !owner && !applying && !seatRequests.has(item.id)) {
      const recovery = officeRecovery(mission, item, runs[i], request);
      if (recovery) recoveries.set(item.id, recovery);
    }
    const role = roleLabel(t, item.role);
    const cli = binding ? runtimeNames[binding.runtime] : "";
    const timing = running && canChat && instructionTimingKey(mission, run);
    const context = [cli, model && t(labelKey), binding?.effort && "Effort " + binding.effort, timing && t(timing)]
      .filter(Boolean).join(" · ");
    const modelText = model ?? (id || item.active_run_id ? t("missions.office.modelUnknown") : "");
    const waitingFor = item.state === "planned" || item.state === "blocked"
      ? item.depends_on.filter(id => labels.has(id) && !completed.has(id)) : [];
    const editWait = editing.get(item.id);
    const status = owner || applying ? t(repairDisplay(item).labelKey)
      : editWait ? t("missions.team.editWait")
      : scheduled ? automaticWaitText(item, i18n)
      : item.state === "blocked" ? compactBlockedReason(t, item.blocked_code)
      : t(execution?.labelKey ?? taskStatusDisplay(item.state, run?.state ?? null).labelKey);
    return {
      id: item.id, task: { ordinal: item.ordinal, title: item.title, paths: item.contract.allowed_paths },
      title: labels.get(item.id)!, parents: item.depends_on, waitingFor, editWait,
      draftLabel: answers?.length
        ? t(drafts.has(item.id) ? "missions.decision.bothDrafts" : "missions.decision.replyDraft")
        : drafts.has(item.id) ? t("missions.talk.draft") : undefined,
      repairPlan: item.state === "failed" ? owner?.id : undefined,
      subtitle: modelText ? modelText + " · " + role : role, context, role: item.role ?? undefined,
      identity: binding?.id ?? item.binding_id ?? item.id,
      instruction: showInstruction ? seatInstruction(t, inbox) : undefined, notes,
      status: applying && request?.kind === "plan" ? t("missions.requiredRepair.review")
        : approval ? t("missions.banner.kind.approval") : request && !running ? t("missions.decision.title") : status,
      reason: needsInput ? t("missions.taskStatus.awaitingInput") : request ? (running ? t("missions.office.nonBlocking") : status) : undefined,
      tone, done: completed.has(item.id),
      typing: running,
    };
  });
  const addressPeer = (sender: FleetRecipient) => {
    setPreview(null);
    setTab("activity");
    select({ kind: "chat", ...fleetChatPosition(sender.task.id, sender) });
  };
  const openRecord = (taskId: string, runId: string) => {
    if (taskId === pinned?.id && runId === recordId) {
      room.current?.querySelector<HTMLElement>("[data-testid=attempt-record] .mission-detail-title")?.focus();
      return;
    }
    if (taskId !== pinned?.id) setTab("activity");
    select({ kind: "seat", taskId, recordId: runId });
  };
  const openRecovery = (id: string) => {
    const recovery = recoveries.get(id);
    if (!recovery) return;
    flushSync(() => {
      select({ kind: "seat", taskId: id });
      setModelChoice(null);
      setTab("activity");
      setRecoveryKey(recovery.key);
    });
    const heading = room.current?.querySelector<HTMLElement>(".office-inspector :is(.mission-detail-title, .mission-decision-situation)");
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView?.({ block: "nearest" });
  };
  const showDetail = (id: string) => {
    flushSync(() => {
      select({ kind: "seat", taskId: id });
      setModelChoice(null);
      setTab("activity");
      const fix = recoveries.get(id);
      if (fix) setRecoveryKey("details:" + fix.key);
    });
    room.current?.querySelector<HTMLElement>(".mission-detail-title")?.focus();
  };
  const renderBrief = (tools?: ReactNode, health?: ReactNode) => <>
    <MissionBrief mission={mission} decisions={decisions} labels={labels} navigation={navigation} byId={byId} activity={activity}
      seatRequests={seatRequests} models={models} reviewingId={reviewing?.id}
      recoverAtSeat={d => {
        const id = d.affected_task_ids[0];
        const target = recoveries.get(id);
        return target && target.kind !== "exit" && target.decision?.id === d.id ? () => openRecovery(id) : undefined;
      }}
      openAtSeat={recordId || choosing ? undefined : input => openRequest(input)}
      openRecord={openRecord} health={health}>{tools}</MissionBrief>
    {selection?.kind === "chat" && !chat && (awaitingAnswer
      ? <p role="status">{t("missions.fleet.returnedQuestion")}</p>
      : <ChangedFleetChat mission={mission} previous={selection} onReply={addressPeer} />)}
    {selection?.kind === "chat" && !chat && selection.returnChat &&
      <FleetChatReturn missionId={missionId} origin={selection.returnChat} onReply={addressPeer} />}
    {selection?.kind === "source" && !pinned && <p role="status">{t("missions.office.sourceEnded")}</p>}
    {selection?.kind === "seat" && !pinned && tasks.length > 0 &&
      <p role="status">{t("missions.office.seatUnavailable")}</p>}
  </>;
  if (!tasks.length) return <>{renderBrief()}<p role="status">{t("missions.team.empty")}</p></>;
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
  const followId = running.find(s => s.id === active)?.id ?? running[0]?.id ?? attention[0]?.id ?? active
    ?? tasks.find(item => repairs.sources.has(item.id))?.id;
  const task = pinned ?? tasks.find(item => item.id === followId) ?? tasks[0];
  const run = runs[tasks.indexOf(task)];
  const target = recoveries.get(task.id);
  // The first view of a failed desk must offer the retry itself. An explicit
  // request for logs belongs to this attempt only.
  const initialRetry = target?.kind === "retry" && recoveryKey !== "details:" + target.key &&
    selection?.kind !== "chat" && !(selection?.kind === "seat" && selection.detailTab) &&
    composerTask !== task.id && !review?.closed;
  const recovery = target && (initialRetry || (pinned && target.key === recoveryKey)) &&
    !reviewing && !recordId && !choosing ? target : undefined;
  const requests = seatRequests.get(task.id) ?? [];
  const request = reviewing ?? requests[0];
  const requestLabel = (d: Decision) => t(d.kind === "approval" ? "missions.talk.reviewApproval"
    : replyDrafts.has(d.id) ? "missions.decision.resumeDraft" : "missions.office.answerHere");
  const assigned = models?.get(teamBindingId(task, mission.role_bindings) ?? "");
  const pin = () => select({ kind: "seat", taskId: task.id });
  const prepareInstruction = !recordId && !choosing && !task.active_run_id && mission.state !== "draft" &&
    (!selection || pinned) && messageTargetAcceptsInput(mission, task) ? () => {
      pin();
      setComposerTask(task.id);
    } : undefined;
  const history = !chat && !choosing && <SeatHistory task={task} recordId={recordId}
    currentId={officeAssignment(task, run, assigned).run?.id}
    open={id => select({ kind: "seat", taskId: task.id, recordId: id })} />;
  const selectTask = (id: string) => {
    if (id === task.id && chat) {
      setReview(null);
      return;
    }
    select(id ? { kind: "seat", taskId: id } : null);
    // 같은 좌석을 다시 고르면 보고 있던 상세 탭을 유지한다.
    if (id !== task.id) setTab("activity");
  };
  const chooseModel = (id: string) => {
    const item = byId.get(id);
    if (!item || !canPick(id)) return;
    selectTask(id);
    setModelChoice(modelChoiceTarget(item));
  };
  const openRequest = (item: Decision, resumeDraft = false) => {
    const id = item.affected_task_ids[0];
    const live = useMissionStore.getState();
    const current = live.decisions[item.id];
    const recipient = live.tasks[id];
    if (!recipient || recipient.mission_id !== missionId || !current || current.kind !== item.kind ||
      current.requesting_run_id !== item.requesting_run_id ||
      current.affected_task_ids.length !== 1 || !runInputs(recipient, selectPrimaryRun(live, recipient), [current]).length) return;
    if (!chat || chat.taskId !== id) selectTask(id);
    setReview({ id: current.id, requesting_run_id: current.requesting_run_id, taskId: id, kind: current.kind, closed: false, resumeDraft });
  };
  const writing = officeDrafts.findIndex(draft => {
    if (draft.task.id !== task.id || recordId || choosing) return false;
    if (reviewing) return draft.kind === "reply" && draft.request.id === reviewing.id;
    if (draft.kind === "chat") return draft.runId === chat?.runId;
    return draft.kind === "instruction" && visibleInstruction === draft.task.id;
  });
  const nextDraft = writing < 0
    ? officeDrafts.find(draft => draft.task.id === task.id) ?? officeDrafts[0]
    : officeDrafts.length > 1 ? officeDrafts[(writing + 1) % officeDrafts.length] : undefined;
  const openDraft = (draft: OfficeDraft) => {
    if (draft.kind === "reply") return openRequest(draft.request, true);
    const state = useMissionStore.getState();
    const item = state.tasks[draft.task.id];
    const current = state.missions[missionId];
    if (!item || !current || item.mission_id !== missionId || item.attempt_count !== draft.task.attempt_count) return;
    if (draft.kind === "chat") {
      const source = state.runs[draft.runId];
      if (!source || !liveRecipient(current, item, source)) return;
      setReview(null);
      select(chat?.runId === draft.runId ? { ...chat, restored: false, focusNotes: undefined }
        : { kind: "chat", taskId: item.id, runId: source.id });
    } else {
      const readOnly = !messageTargetAcceptsInput(current, item);
      if (item.active_run_id !== draft.task.active_run_id || draft.readOnly !== readOnly) return;
      select({ kind: "seat", taskId: item.id });
      setComposerTask(item.id);
    }
    if (item.id !== task.id) setTab("activity");
  };
  const closeRequest = () => {
    flushSync(() => setReview(null));
    room.current?.querySelector<HTMLElement>(".office-seat-request")?.focus();
  };
  const openSeatRequest = (id: string) => {
    const input = requests.find(d => d.id === id);
    if (input) openRequest(input);
    else navigation.openMission(id);
  };
  const noteRecipient = (taskId: string, runId: string, noteId?: string) => {
    const state = useMissionStore.getState();
    const live = state.missions[missionId], recipient = state.tasks[taskId], source = state.runs[runId];
    if (!live || !recipient || !source || !liveRecipient(live, recipient, source)) return;
    const peers = selectFleetInboxes(state, missionId).get(taskId)?.peers;
    if (peers?.length && (!noteId || peers.some(note => note.id === noteId))) return recipient;
  };
  const openNotes = (taskId: string, runId: string) => {
    if (!noteRecipient(taskId, runId)) return;
    setPreview(null);
    if (taskId !== task.id) setTab("activity");
    select({ kind: "chat", taskId, runId, focusNotes: ++noteJump.current,
      returnNote: chat?.runId === runId ? chat.returnNote : undefined,
      returnChat: chat?.runId === runId ? chat.returnChat : undefined });
  };
  // 현재 대화는 자체 메모 탐색을 사용한다. 지도에서는 나머지 좌석의 새 메모만 도착 순으로 연다.
  let count = 0;
  let first: { taskId: string; runId: string; name: string; note: NoteStamp } | undefined;
  for (const seat of seats) {
    const notes = seat.notes;
    if (!notes?.pending || notes.runId === chat?.runId) continue;
    const note = inboxes.get(seat.id)?.peers[notes.pending - 1];
    if (!note) continue;
    count += notes.pending;
    if (!first || newerNote(first.note, note)) first = { taskId: seat.id, runId: notes.runId, name: seat.title, note };
  }
  const next = first;
  const nextNote = next && {
    id: next.note.id, name: next.name, count,
    open: () => {
      const recipient = noteRecipient(next.taskId, next.runId, next.note.id);
      if (!recipient) return;
      setPreview({ task: recipient, runId: next.runId, label: taskSuffix(recipient),
        arrival: { id: next.note.id, latest: next.note.id } });
    },
  };
  const notePreview = preview && <FleetNotePreview key={preview.runId} mission={mission} showOutput={showOutput}
    target={{ ...preview, noteCursor: bookmarks.get(preview.runId)?.cursor }} currentChat={chat}
    lastSeen={bookmarks.get(preview.runId)?.lastSeen} arrival={preview.arrival} onNoteSender={setPreviewSender}
    onCursor={cursor => {
      const message = useMissionStore.getState().messages[cursor.latest];
      setBookmarks(previous => rememberNote(previous, preview.runId, cursor, message));
    }}
    onReply={addressPeer}
    close={() => {
      const floor = room.current;
      (floor?.querySelector<HTMLButtonElement>(".office-next-note") ??
        floor?.querySelector<HTMLButtonElement>('.office-desk[aria-pressed="true"]'))?.focus();
      setPreview(null);
    }} />;
  const conversation = run && liveRecipient(mission, task, run) ? <OfficeConversation key={run.id}
    lastSeen={bookmarks.get(run.id)?.lastSeen}
    inbox={inboxes.get(task.id)} onDecision={openSeatRequest} onNoteSender={setNoteSender}
    mission={mission} task={task} run={run} chat={chat} label={"#" + (task.ordinal + 1)}
    select={next => {
      if (next?.kind === "chat" && next.taskId !== task.id) setTab("activity");
      select(next);
    }} /> : undefined;
  const tools = <>
    <OfficeBatch mission={mission} tasks={tasks} pending={pending} />
    <OfficeGraph seats={seats} current={task.id} impact={dependants} select={selectTask} />
  </>;
  const health = !mission.archived_at && ["running", "pausing", "paused"].includes(mission.state) &&
    <OfficeHealth tasks={tasks} runs={runs} missionId={missionId} inspect={showDetail}
      listed={new Set(attention.map(seat => seat.id))} />;
  return <>{renderBrief(tools, health)}
    {catalogFailure && <div className="office-catalog-error" role="alert">
      {t("missions.office.catalogError")}
      <button type="button" onClick={event => {
        // The retry button vanishes while loading. Keep keyboard focus inside this dialog.
        event.currentTarget.closest(".ai-office")?.querySelector<HTMLElement>('.office-desk[aria-pressed="true"]')?.focus();
        retryCatalog();
      }}>{t("missions.common.retry")}</button>
    </div>}
    <div ref={room} className="office-room mode-narrow">
      <Floor mission seats={seats} current={task.id} following={!pinned} select={selectTask} openNotes={openNotes}
        quickHost={setQuickHost}
        request={!recordId && !choosing && request ? {
          id: request.id, label: reviewing ? t("missions.office.closeRequest") : requestLabel(request),
          expanded: !!reviewing, open: reviewing ? closeRequest : () => openRequest(request),
        } : undefined}
        prepareInstruction={request ? undefined : prepareInstruction}
        nextDraft={nextDraft && {
          count: officeDrafts.length,
          name: "#" + (nextDraft.task.ordinal + 1) + " · " + nextDraft.task.title,
          label: t(nextDraft.kind === "reply" ? "missions.office.answerDraft"
            : nextDraft.kind === "instruction" && nextDraft.readOnly ? "missions.talk.readOnly" : "missions.office.instructionDraft"),
          open: () => openDraft(nextDraft),
        }}
        chooseModel={!reviewing && canPick(task.id) ? () => chooseModel(task.id) : undefined}
        nextNote={nextNote} notePreview={notePreview} previewRecipient={preview?.task.id}
        noteSender={preview ? previewSender : chat ? noteSender : null}
        conversation={!reviewing && conversation && run ? {
          runId: run.id, active: !!chat, fromRecord: !!recordId,
          open: () => select({ kind: "chat", taskId: task.id, runId: run.id }),
        } : undefined} />
      {attention.length > 0 && <section className="office-attention" aria-label={t("missions.board.attention")}>
        <h3>{t("missions.board.attention")} · {attention.length}</h3>
        <div>
          {attention.map(s => {
            const input = s.id === task.id && reviewing ? reviewing : seatRequests.get(s.id)?.[0];
            const fix = recoveries.get(s.id);
            const decision = pending.get(s.id);
            const retryParents = !decision && !fix && !input
              ? s.waitingFor?.filter(id => recoveries.get(id)?.kind === "retry") : undefined;
            const parent = retryParents?.length === 1 ? byId.get(retryParents[0]) : undefined;
            const reason = fix?.kind === "retry" ? failureAttemptLabel(t, fix.run)
              : fix?.kind === "exit" ? t("missions.office.checkExit")
              : fix?.kind === "review" ? t("missions.office.checkEffects")
              : fix?.kind === "instruction" ? t("missions.blocked.providerBlocked")
              : decision ? t(`missions.banner.kind.${decision.kind}`) : s.status;
            const action = input ? requestLabel(input) : fix ? t(fix.kind === "retry" || fix.kind === "instruction" ? "missions.office.retryOptions"
              : fix.kind === "exit" ? "missions.office.verifyExit" : "missions.office.reviewImpact")
              : parent ? t("missions.office.fixParent", { n: parent.ordinal + 1 })
              : decision ? t("missions.office.openDecision") : canPick(s.id) ? t("missions.board.chooseModel") : t("missions.office.seeDetails");
            return <button type="button" key={s.id} aria-pressed={s.id === task.id}
              data-retry={fix?.kind === "retry" || undefined}
              onClick={() => input ? openRequest(input) : fix ? openRecovery(s.id)
                : parent ? openRecovery(parent.id)
                : decision ? navigation.openMission(decision.id) : canPick(s.id) ? chooseModel(s.id) : showDetail(s.id)}>
              <strong>{seatTitle(s)}</strong>
              <span>{reason}{dependants.has(s.id) && " · " + t("missions.office.impact", { count: dependants.get(s.id)! })}</span>
              <b>{fix?.kind === "retry" && "↻ "}{action} →</b>
            </button>;
          })}
        </div>
      </section>}
      <div className="office-inspector" onFocusCapture={() => { if (!pinned) pin(); }}
        onPointerDownCapture={() => { if (!pinned) pin(); }}>
        {review?.closed && pinned?.id === review.taskId && !recordId && !choosing &&
          <OfficeRequestResult review={review} task={pinned} requests={seatRequests} tasks={byId} open={openRequest} openRecord={openRecord}
            dismiss={() => {
              setReview(null);
              room.current?.querySelector<HTMLElement>(".mission-detail-title")?.focus();
            }} />}
        {recovery?.kind === "review" || recovery?.kind === "instruction" ? <div key={recovery.key} className="office-request office-recovery">
          <button type="button" onClick={() => showDetail(task.id)}>← {t("missions.office.seeDetails")}</button>
          <DecisionPanel office mission={mission} decision={recovery.decision} currentDecisionId={null}
            onOpenAttempt={previous => openRecord(task.id, previous.id)} onJumpToCurrent={closeRequest} />
        </div> : reviewing ? <div key={reviewing.id} className="office-request">
          <div className="office-record-tools">
            <button type="button" onClick={closeRequest}>← {t("missions.office.backToSeat")}</button>
            {requests.length > 1 && <MoreRequests requests={[reviewing, ...requests.filter(d => d.id !== reviewing.id)]}
              showOutput={showOutput} open={openSeatRequest} />}
            <button type="button" className="office-request-board" onClick={() => navigation.openMission(reviewing.id)}>
              {t("missions.workspace.board")} →
            </button>
          </div>
          <DecisionPanel office mission={mission} decision={reviewing} currentDecisionId={null} onJumpToCurrent={closeRequest} />
        </div> : recordId ? <AttemptRecord task={task} runId={recordId} title={labels.get(task.id)}
          focusOnOpen={selection?.kind === "seat" && !!selection.recordId}>
          <div className="office-record-tools">
            <span className="muted">{t("missions.team.recordOnly")}</span>
            <button type="button" onClick={() => {
              flushSync(pin);
              room.current?.querySelector<HTMLElement>(".mission-detail-title")?.focus();
            }}>{t("missions.team.currentTask")}</button>
            {history}
          </div>
        </AttemptRecord> : <RunDetail key={task.id} office officeAssignment={assigned}
          officeQuickHost={!choosing && !request && !recovery ? quickHost : null}
          officeRecovery={recovery && {
            kind: recovery.kind, showDetail: () => showDetail(task.id),
            openDecision: recovery.kind === "retry" && recovery.decision
              ? () => navigation.openMission(recovery.decision?.id) : undefined,
          }}
          officeHistory={history}
          revealComposer={composerTask === task.id && (!!prepareInstruction || drafts.has(task.id))}
          onInstructionVisibility={setVisibleInstruction}
          officeTitle={recovery?.kind === "retry" ? `#${task.ordinal + 1} · ${task.title}` : labels.get(task.id)}
          closeOfficeModelChoice={choosing ? dismissModelChoice : undefined}
          onSelectRelatedTask={related => {
            flushSync(() => selectTask(related.id));
            room.current?.querySelector<HTMLElement>(".mission-detail-title")?.focus();
          }}
          officeConversation={conversation}
          mission={mission} task={task} detailTab={tab} onDetailTabChange={setTab}
          onOpenQuestion={chat ? undefined : openSeatRequest} />}
      </div>
      <BackToSeat />
    </div>
  </>;
}
