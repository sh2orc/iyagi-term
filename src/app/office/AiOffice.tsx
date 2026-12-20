import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ControllerContext } from "../controllerContext";
import { canWrite, ChatStatus, createFleetTalkSession, fleetRecipientKey, FleetTalk, PreviousChats, type DirectRecipient, type FleetTalkSession } from "../../features/missions/FleetTalk";
import { agentActivityFromStatus, paneAgentLabel } from "../../features/terminal/agentNames";
import { getMissionClient, subscribeMissionClient } from "../../features/missions/clientAccess";
import { taskStage } from "../../features/missions/executionKind";
import { fleetOfficeReturn, fleetReturnsToSpaces, openMissionFleet, rememberOfficeChat, useMissionEntryState } from "../../features/missions/entryPoints";
import { fleetChatPosition, newerNote, pendingNotes, rememberNote, selectFleetInboxes, type NoteCursor, type NoteVisit, type NoteStamp } from "../../features/missions/fleetInbox";
import { FleetChatReturn, FleetNotePreview, type FleetRecipient, type VisibleNoteSender } from "../../features/missions/FleetAgentChat";
import { blockedReasonLabel, roleLabel, runtimeNames, taskStatusDisplay } from "../../features/missions/labels";
import { useMissionConnection } from "../../features/missions/missionConnection";
import { liveRecipient, messageTargetAcceptsInput } from "../../features/missions/messageSubmission";
import { isFinishedMissionState } from "../../features/missions/missionStatus";
import { officeAssignment, officeExecution, type OfficeBinding } from "../../features/missions/officeAssignment";
import { laneFor } from "../../features/missions/orchestrationLanes";
import { RunDetail } from "../../features/missions/RunDetail";
import { LIVE_RUN_STATES, matchesTaskInput, selectAutoSelectTaskId, selectOpenDecisions, selectPrimaryRun, selectTaskList, taskDecisions } from "../../features/missions/selectors";
import { syncMissionFromHint, useMissionStore } from "../../features/missions/store";
import { useMissionUiStore, type DetailTab } from "../../features/missions/uiStore";
import { panePhaseText, type PanePhase } from "../../features/monitor/statusStrings";
import { useShallow } from "zustand/react/shallow";
import { numberDuplicateLabels } from "../../features/terminal/numberDuplicateLabels";
import { sessionLastOutputAt } from "../../features/terminal/activity";
import { createVisibleTicker } from "../../features/visibleTicker";
import { Floor } from "./Floor";
import { MissionBrief, useOfficeNavigation, type StageActivity } from "./MissionBrief";
import { initialOfficeSelection, OfficeConversation, seatInstruction, type OfficeSelection } from "./OfficeConversation";
import { useI18n } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { Seat } from "./Desk";
import "../../features/missions/missions.css";
import "../../features/missions/missionPage.css";
import "../../features/missions/fleetAgents.css";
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

export default function AiOffice({ initialMission, terminals }: { initialMission?: string; terminals: Terminal[] }) {
  const { t } = useI18n();
  const [chat] = useState(createFleetTalkSession);
  const entry = useMissionEntryState();
  const backToSpaces = useWorkbenchStore(fleetReturnsToSpaces);
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient);
  const { status, reconnects } = useMissionConnection();
  const [missionId, setMissionId] = useState(initialMission ?? "");
  const [selection, setSelection] = useState(() => initialOfficeSelection(initialMission));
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
        onChange={e => {
          setSelection(initialOfficeSelection(e.target.value));
          setMissionId(e.target.value);
        }}>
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
    {!missionId ? <TerminalRoom terminals={terminals} chat={chat} /> : available && (
      synced ? <MissionRoom key={missionId} missionId={missionId} refresh={refresh}
        selection={selection} select={(next, visit) => {
          setSelection(next);
          const position = next?.kind === "chat" ? fleetChatPosition(next.taskId, next) : undefined;
          rememberOfficeChat(missionId, position, visit);
          const modal = useWorkbenchStore.getState().modal;
          if (modal?.kind === "ai-office" && modal.fromBoard && modal.missionId === missionId) {
            const ui = useMissionUiStore.getState();
            const source = ui.getUi(missionId).officeReturn?.source;
            ui.patchUi(missionId, {
              officeReturn: next && next.kind !== "source" ? { taskId: next.taskId, chat: position, source } : undefined,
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

function TerminalRoom({ terminals, chat }: { terminals: Terminal[]; chat: FleetTalkSession }) {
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

function MissionRoom({ missionId, refresh, selection, select: changeSelection }: {
  missionId: string; refresh: number; selection: OfficeSelection; select: (next: OfficeSelection, visit?: NoteVisit) => void;
}) {
  const { t } = useI18n();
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
  const byId = useMemo(() => new Map(tasks.map(item => [item.id, item])), [tasks]);
  const active = useMissionStore(s => selectAutoSelectTaskId(s, missionId));
  const decisions = useMissionStore(useShallow(s => selectOpenDecisions(s, missionId)));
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
  const showOutput = useMissionUiStore(s => s.showFleetOutput);
  const [preview, setPreview] = useState<(FleetRecipient & { arrival: NoteCursor }) | null>(null);
  const [previewSender, setPreviewSender] = useState<VisibleNoteSender | null>(null);
  const select = (next: OfficeSelection) => {
    if (next?.kind !== "chat" || selection?.kind !== "chat" || next.runId !== selection.runId) setPreview(null);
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
  // 로그 출처는 실행 ID로만 찾는다. 대화는 같은 할 일이어도 재시도한 실행으로 넘기지 않는다.
  const pinned = selection?.kind === "source" ? tasks.find((item, i) => {
    const run = runs[i];
    return item.active_run_id === selection.runId && run?.id === selection.runId && run.task_id === item.id &&
      run.mission_id === missionId && LIVE_RUN_STATES.includes(run.state);
  }) : tasks.find(item => item.id === selection?.taskId);
  const selectedRun = pinned && runs[tasks.indexOf(pinned)];
  const activeChat = mission && selection?.kind === "chat" && pinned && selectedRun?.id === selection.runId &&
    liveRecipient(mission, pinned, selectedRun) ? selection : undefined;
  const savedCursor = activeChat && !activeChat.noteCursor && bookmarks.get(activeChat.runId)?.cursor;
  const chat = activeChat && savedCursor ? { ...activeChat, noteCursor: savedCursor } : activeChat;
  const navigation = useOfficeNavigation(mission, pinned?.id, chat);
  if (sync?.error || (sync?.dirty && !sync.loading)) return <p role="alert">{t("missions.fleet.error")}</p>;
  if (!mission || !sync?.hasSnapshot) return <p role="status">{t("missions.fleet.loading")}</p>;

  const pending = taskDecisions(byId, decisions);
  const blocking = new Set(decisions.filter(d => d.blocking).flatMap(d => d.affected_task_ids));
  const labels = numberDuplicateLabels(new Map(tasks.map(item => [item.id, item.title])));
  const awaitingAnswer = selection?.kind === "chat" && pinned?.state === "awaiting_input" && !pinned.active_run_id &&
    selectedRun?.id === selection.runId && selectedRun.state === "succeeded" && selectedRun.attempt === pinned.attempt_count &&
    decisions.some(d => d.requesting_run_id === selectedRun.id && matchesTaskInput(pinned, d));
  const activity: StageActivity = new Map();
  const completed = new Set(tasks.filter(item => item.state === "succeeded").map(item => item.id));
  const seats = tasks.map((item, i): Seat => {
    const { run, binding, model, labelKey } = officeAssignment(item, runs[i], item.binding_id ? models?.get(item.binding_id) : undefined);
    const execution = officeExecution(mission.state, item, run);
    const request = pending.get(item.id);
    const approval = request?.kind === "approval";
    const needsInput = request && matchesTaskInput(item, request);
    const inbox = inboxes.get(item.id);
    const canChat = run && liveRecipient(mission, item, run);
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
    if ((running || waiting) && item.state !== "superseded") {
      const stage = taskStage(item);
      const counts = activity.get(stage) ?? { running: 0, waiting: 0 };
      if (waiting) counts.waiting++;
      else counts.running++;
      activity.set(stage, counts);
    }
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
      instruction: showInstruction ? seatInstruction(t, inbox) : undefined, notes,
      status: approval ? t("missions.banner.kind.approval") : request && !running ? t("missions.decision.title") : status,
      reason: needsInput ? t("missions.taskStatus.awaitingInput") : request ? (running ? t("missions.office.nonBlocking") : status) : undefined,
      tone, done: item.state === "succeeded",
      typing: running,
    };
  });
  const addressPeer = (sender: FleetRecipient) => {
    setPreview(null);
    setTab("activity");
    select({ kind: "chat", ...fleetChatPosition(sender.task.id, sender) });
  };
  const brief = <>
    <MissionBrief mission={mission} decisions={decisions} labels={labels} navigation={navigation} byId={byId} activity={activity} />
    {selection?.kind === "chat" && !chat && <p role="status">
      {t(awaitingAnswer ? "missions.fleet.returnedQuestion" : "missions.fleet.previousChatEnded")}
    </p>}
    {selection?.kind === "chat" && !chat && selection.returnChat &&
      <FleetChatReturn missionId={missionId} origin={selection.returnChat} onReply={addressPeer} />}
    {selection?.kind === "source" && !pinned && <p role="status">{t("missions.office.sourceEnded")}</p>}
  </>;
  if (!tasks.length) return <>{brief}<p role="status">{t("missions.team.empty")}</p></>;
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
  const run = runs[tasks.indexOf(task)];
  const pin = () => select({ kind: "seat", taskId: task.id });
  const selectTask = (id: string) => {
    if (id === task.id && chat) return;
    select(id ? { kind: "seat", taskId: id } : null);
    // 같은 좌석을 다시 고르면 보고 있던 상세 탭을 유지한다.
    if (id !== task.id) setTab("activity");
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
      setPreview({ task: recipient, runId: next.runId, label: next.name.slice(recipient.title.length).trim(),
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
    inbox={inboxes.get(task.id)} onDecision={navigation.openMission} onNoteSender={setNoteSender}
    mission={mission} task={task} run={run} chat={chat} label={labels.get(task.id)?.slice(task.title.length).trim()}
    select={next => {
      if (next?.kind === "chat" && next.taskId !== task.id) setTab("activity");
      select(next);
    }} /> : undefined;
  return <>{brief}
    {catalogFailure === catalogKey && <div className="office-catalog-error" role="alert">
      {t("missions.office.catalogError")}
      <button type="button" onClick={event => {
        // The retry button vanishes while loading. Keep keyboard focus inside this dialog.
        event.currentTarget.closest(".ai-office")?.querySelector<HTMLElement>('.office-desk[aria-pressed="true"]')?.focus();
        setRetryCatalog(n => n + 1);
      }}>{t("missions.common.retry")}</button>
    </div>}
    <div ref={room} className="office-room mode-narrow">
      <Floor mission seats={seats} current={task.id} following={!pinned} select={selectTask} openNotes={openNotes}
        nextNote={nextNote} notePreview={notePreview} previewRecipient={preview?.task.id}
        noteSender={preview ? previewSender : chat ? noteSender : null}
        conversation={conversation && run ? {
          runId: run.id, active: !!chat, open: () => select({ kind: "chat", taskId: task.id, runId: run.id }),
        } : undefined} />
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
      <div className="office-inspector" onFocusCapture={() => { if (!pinned) pin(); }}
        onPointerDownCapture={() => { if (!pinned) pin(); }}>
        <RunDetail key={task.id} office officeAssignment={task.binding_id ? models?.get(task.binding_id) : undefined}
          officeConversation={conversation}
          mission={mission} task={task} detailTab={tab} onDetailTabChange={setTab}
          onOpenQuestion={chat ? undefined : navigation.openMission} />
      </div>
      <BackToSeat />
    </div>
  </>;
}
