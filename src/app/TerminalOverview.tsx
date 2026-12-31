import { lazy, memo, Suspense, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { paneConnectionText, panePhaseText, type PanePhase } from "../features/monitor/statusStrings";
import { sessionLastOutputAt } from "../features/terminal/activity";
import { agentDisplayName } from "../features/terminal/agentNames";
import { OverviewLaunchStamp, useOverviewLaunchStamp } from "../features/terminal/LaunchStampBadge";
import { layoutRoster, type RosterPlaced, type RosterUnplaced } from "../features/terminal/layoutRoster";
import { numberDuplicateLabels } from "../features/terminal/numberDuplicateLabels";
import { persistedTitle } from "../features/terminal/osc";
import { createVisibleTicker } from "../features/visibleTicker";
import { useI18n } from "../i18n";
import { paneWorkload, useWorkbenchStore, type WorkbenchState } from "../store/workbenchStore";
import { workloadHostId } from "../store/workloadMemory";
import { useController } from "./controllerContext";
import { openWorkspaceOffice } from "../features/missions/entryPoints";
import { confirmPageNavigation } from "./pageRoutes";
import "./terminalOverview.css";

const phases: PanePhase[] = ["live", "starting", "replaying", "detached", "failed", "exited"];
const subscribeOutput = createVisibleTicker(1000);
const AiOffice = lazy(() => import("./office/AiOffice"));
type CardTarget = Pick<RosterPlaced, "leafId" | "tabId"> | Pick<RosterUnplaced, "sessionId" | "workloadId">;

const LastOutput = memo(function LastOutput({ sessionId, hostId }: { sessionId: string | null; hostId?: string }) {
  const { t, language } = useI18n();
  const at = useSyncExternalStore(subscribeOutput, () => sessionId ? sessionLastOutputAt(sessionId, hostId) : null);
  if (at === null) return <span>{t("terminalOverview.none")}</span>;
  const date = new Date(at);
  return <span>{t("terminalOverview.output")} <time dateTime={date.toISOString()}>{date.toLocaleString(language)}</time></span>;
});

type OverviewSource = Pick<WorkbenchState, "panes" | "workloads" | "workloadBySession">;

// 작업 중인 CLI는 맨 앞 스피너(점자·반원)를 초당 한 번 바꾼다. 그 프레임만으로 관제와 AI 오피스 좌석을
// 다시 만들지 않는다. 대기 표시(✳)로 바뀌거나 스피너가 생기고 사라지는 것은 상태 변화라 반영한다.
function sameOverviewTitle(before: string, after: string) {
  const text = persistedTitle(before);
  return before === after || (text !== before && persistedTitle(after) !== after && text === persistedTitle(after));
}

function sameOverviewPanes(before: OverviewSource["panes"], after: OverviewSource["panes"]) {
  if (before === after) return true;
  const keys = Object.keys(after);
  return keys.length === Object.keys(before).length && keys.every(id => {
    const old = before[id], pane = after[id];
    return old === pane || (old && old.sessionId === pane.sessionId && old.workloadId === pane.workloadId &&
      old.hostId === pane.hostId && sameOverviewTitle(old.title, pane.title) && old.cwd === pane.cwd &&
      old.phase === pane.phase && old.agent === pane.agent && old.viewId === pane.viewId &&
      old.readOnly === pane.readOnly && old.ownerViewId === pane.ownerViewId && old.reconnecting === pane.reconnecting &&
      old.mcodeStatus === pane.mcodeStatus && old.mcodeActivity === pane.mcodeActivity &&
      paneConnectionText(old) === paneConnectionText(pane));
  });
}

function sameOverviewWorkloads(before: OverviewSource, after: OverviewSource) {
  // 세션 인덱스는 workloads에서 파생된다. 인덱스만 교체되면 새 값을 사용한다.
  if (before.workloads === after.workloads) return before.workloadBySession === after.workloadBySession;
  return before.workloads.length === after.workloads.length && after.workloads.every((work, i) => {
    const old = before.workloads[i];
    return old === work || (old.workload_id === work.workload_id && old.session_id === work.session_id &&
      workloadHostId(old) === workloadHostId(work) && old.title === work.title && old.cwd === work.cwd &&
      old.state === work.state && old.program === work.program && old.agent === work.agent);
  });
}

// 초당 사용량 표본도 panes와 workloads를 교체한다. 관제에서 읽는 값이 같으면
// 기존 목록과 검색 인덱스를 유지하고, 같은 표본은 한 번만 비교한다.
function createOverviewSelector() {
  let last: OverviewSource | undefined;
  let result: OverviewSource;
  return ({ panes, workloads, workloadBySession }: WorkbenchState) => {
    if (last && last.panes === panes && last.workloads === workloads && last.workloadBySession === workloadBySession) return result;
    const next = { panes, workloads, workloadBySession };
    if (!last || !sameOverviewPanes(last.panes, panes) || !sameOverviewWorkloads(last, next)) result = next;
    last = next;
    return result;
  };
}

export function TerminalOverview({ restoring, onRetryRestore, office }: {
  restoring?: boolean; onRetryRestore?: () => void; office?: { missionId?: string };
}) {
  const { t } = useI18n();
  const controller = useController();
  const tabs = useWorkbenchStore(s => s.tabs);
  const { panes, workloads, workloadBySession: bySession } = useWorkbenchStore(useMemo(createOverviewSelector, []));
  const workloadMemory = useWorkbenchStore(s => s.workloadMemory);
  const roster = useMemo(() => layoutRoster({ tabs, panes, workloads, workloadMemory }),
    [tabs, panes, workloads, workloadMemory]);
  const { query, filter } = useWorkbenchStore(s => s.terminalOverviewFilters);
  const search = useRef<HTMLInputElement>(null);
  const phaseSelect = useRef<HTMLSelectElement>(null);
  const focusedCard = useRef<HTMLButtonElement | null>(null);
  const [failed, setFailed] = useState<{ sessionId: string; attempt: number } | null>(null);

  // 상태 갱신으로 포커스된 카드가 사라지면 필터를 바로 조정할 수 있게 한다.
  useLayoutEffect(() => {
    if (!focusedCard.current || focusedCard.current.isConnected) return;
    focusedCard.current = null;
    if (document.activeElement === document.body) (filter ? phaseSelect : search).current?.focus();
  });

  const open = useCallback((item: CardTarget) => {
    if (!confirmPageNavigation()) return;
    const store = useWorkbenchStore.getState();
    if ("leafId" in item) {
      store.setActiveTab(item.tabId, item.leafId);
    } else if (!controller.attachSessionAt(item.sessionId, item.workloadId, { kind: "new-tab", atIndex: store.tabs.length })) {
      setFailed(previous => ({ sessionId: item.sessionId, attempt: (previous?.attempt ?? 0) + 1 }));
      return;
    }
    store.setPage("terminal");
    // 이미 선택된 창은 탭 전환이 없어 모달을 열었던 버튼으로 초점이 돌아간다.
    if ("leafId" in item && store.activeTabId === item.tabId && store.focusedLeafId === item.leafId) {
      controller.focusPaneTerminal(item.leafId);
    }
  }, [controller]);

  const needle = query.trim().normalize().toLowerCase();
  const { rows, phaseCounts, actionLabels } = useMemo(() => {
    const phaseCounts = new Map<PanePhase, number>();
    const labels = new Map<string, string>();
    const rows = [...roster.placed, ...roster.unplaced].map(item => {
      const pane = "leafId" in item ? panes[item.leafId] : null;
      const workload = "leafId" in item ? paneWorkload(workloads, panes[item.leafId]) : bySession.get(item.sessionId);
      const hostId = pane?.hostId ?? workloadHostId(workload);
      const group = "tabTitle" in item ? item.tabTitle : t("layoutEditor.roster.unplaced");
      const phase: PanePhase = "phase" in item ? item.phase : item.state === "RUNNING" ? "live" : "starting";
      phaseCounts.set(phase, (phaseCounts.get(phase) ?? 0) + 1);
      // A remembered CLI can belong to an earlier process. Only show current detections.
      const agent = pane?.agent?.agent ?? workload?.agent?.agent;
      const cli = agent ? agentDisplayName(agent) : t("terminalOverview.unknown");
      const program = workload?.program;
      const sessionId = "sessionId" in item ? item.sessionId : pane?.sessionId ?? null;
      const id = "leafId" in item ? "pane-" + item.leafId : "session-" + item.sessionId;
      const groupLabel = hostId === "local" ? group : `${hostId} · ${group}`;
      const action = t("leafId" in item ? "terminalOverview.jump" : "layoutEditor.roster.openInNewTab");
      labels.set(id, [action, groupLabel, item.title, cli, item.cwd].filter(Boolean).join(" · "));
      // shortcut: 필터와 상태별 건수는 단계 기준 그대로다(다시 연결 중인 창은 화면 복원 중·실행 중에 든다), 연결 상태로 걸러야 하면 필터 값을 넓힌다.
      const connection = pane ? paneConnectionText(pane) : null;
      return { id, item, group, groupLabel, phase, connection, cli, program, sessionId, hostId };
    });
    // 검색·필터로 다른 카드가 숨겨져도 같은 창의 번호를 유지한다.
    return { rows, phaseCounts, actionLabels: numberDuplicateLabels(labels) };
  }, [roster, panes, workloads, bySession, t]);
  const showCounts = rows.length > 0 || (!restoring && !onRetryRestore);
  const phaseLabels = phases.map(p => showCounts ? `${panePhaseText(p)} (${phaseCounts.get(p) ?? 0})` : panePhaseText(p));
  // 검색 중에만 목록별로 한 번 정규화한다. 필드 경계를 넘는 일치는 허용하지 않는다.
  const searching = !office && !!needle;
  const searchFields = useMemo(() => searching ? rows.map(({ item, groupLabel, cli, program, hostId }) =>
    [groupLabel, item.title, item.cwd, cli, program, hostId].map(value => value?.normalize().toLowerCase())
  ) : null, [rows, searching]);
  const visible = rows.filter(({ phase }, index) =>
    (!filter || phase === filter) && (!searchFields || searchFields[index].some(value => value?.includes(needle))));
  const focusAfterReset = useRef(false);
  useLayoutEffect(() => {
    if (!focusAfterReset.current || query || filter) return;
    focusAfterReset.current = false;
    search.current?.focus();
  }, [query, filter]);

  function reset() {
    focusAfterReset.current = true;
    useWorkbenchStore.setState({ terminalOverviewFilters: { query: "", filter: "" } });
  }

  if (office) return <Suspense fallback={<h2 id="ai-office-title">{t("missions.office.title")}</h2>}>
    <AiOffice initialMission={office.missionId} terminals={rows.map(({ item, group, cli, phase, hostId, sessionId, program }) => ({
      id: "leafId" in item ? "pane-" + item.leafId : "session-" + item.sessionId,
      pane: "leafId" in item ? panes[item.leafId] : undefined,
      title: item.title, cli, group, hostId, phase, program, sessionId, cwd: item.cwd,
      activity: <LastOutput sessionId={sessionId} hostId={hostId} />,
      error: "sessionId" in item && failed?.sessionId === item.sessionId,
      action: t("leafId" in item ? "terminalOverview.jump" : "layoutEditor.roster.openInNewTab"),
      open: () => open(item),
    }))} />
  </Suspense>;

  return (
    <div className="terminal-overview">
      <header>
        <h2 id="terminal-overview-title">{t("terminalOverview.title")}</h2>
        <button type="button" onClick={() => openWorkspaceOffice()}>{t("missions.office.title")}</button>
        <output aria-live="polite" aria-atomic="true">
          {showCounts && <>
            {(needle || filter) && <span className="terminal-overview-phase-summary">
              {query.trim() && `${query.trim()} · `}{filter && `${panePhaseText(filter)} · `}
            </span>}
            {`${visible.length} / ${rows.length}`}
          </>}
        </output>
        <button type="button" onClick={() => useWorkbenchStore.getState().closeModal()}>{t("agentSessions.close")}</button>
      </header>
      <div className="terminal-overview-tools">
        <input ref={search} autoFocus className="palette-input" type="search" aria-label={t("terminalOverview.search")}
          placeholder={t("terminalOverview.search")} value={query}
          onKeyDown={event => {
            // 결과가 없을 때만 검색어를 먼저 지운다. 결과가 보이면 Escape는 전처럼 관제를 닫는다.
            if (event.key !== "Escape" || !query || visible.length || event.defaultPrevented || event.repeat ||
                event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            useWorkbenchStore.setState({ terminalOverviewFilters: { query: "", filter } });
          }}
          onChange={event => useWorkbenchStore.setState({ terminalOverviewFilters: { query: event.target.value, filter } })} />
        <select ref={phaseSelect} aria-label={t("terminalOverview.phase")} value={filter}
          onChange={event => useWorkbenchStore.setState({
            terminalOverviewFilters: { query, filter: phases.find(p => p === event.target.value) ?? "" },
          })}>
          <option value="">{t("terminalOverview.all")}</option>
          {phases.map((p, i) => <option key={p} value={p}>{phaseLabels[i]}</option>)}
        </select>
        <button type="button" disabled={!query && !filter} onClick={reset}>{t("terminalOverview.reset")}</button>
      </div>
      <output className="terminal-overview-phase-summary" aria-label={t("terminalOverview.phase")}
        aria-live="polite" aria-atomic="true">
        {phaseLabels.filter((_, i) => phaseCounts.has(phases[i])).join(", ")}
      </output>
      {onRetryRestore ? (
        <div>
          <p id="terminal-overview-restore-error" role="alert">{t("terminal.session.restoreFailed")}</p>
          <button type="button" aria-describedby="terminal-overview-restore-error" onClick={event => {
            if (document.activeElement === event.currentTarget) search.current?.focus();
            onRetryRestore();
          }}>{t("app.startup.retry")}</button>
        </div>
      ) : restoring ? <p role="status">{t("terminalOverview.restoring")}</p>
        : !rows.length ? (
          <div>
            <p id="terminal-overview-empty" role="status">{t("terminalOverview.empty")}</p>
            <button type="button" aria-describedby="terminal-overview-empty" onClick={() => {
              if (confirmPageNavigation() && controller.newTerminal()) useWorkbenchStore.getState().setPage("terminal");
            }}>{t("app.empty.newTerminal")}</button>
          </div>
        ) : !visible.length && <p role="status">{t("terminalOverview.noMatch")}</p>}
      <div className="terminal-overview-grid" onKeyDown={event => {
        if ((event.key !== "Home" && event.key !== "End") || event.defaultPrevented ||
            event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
            event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        const edge = event.key === "Home" ? "first" : "last";
        const button = event.currentTarget.querySelector<HTMLButtonElement>(`article:${edge}-child > button`);
        if (!button) return;
        event.preventDefault();
        button.focus();
      }}>
        {visible.map(({ id, item, groupLabel, phase, connection, cli, program, sessionId, hostId }) => (
          <OverviewCard key={id} actionLabel={actionLabels.get(id)!}
            {...("leafId" in item ? { leafId: item.leafId, tabId: item.tabId }
              : { sessionId: item.sessionId, workloadId: item.workloadId })}
            title={item.title} cwd={item.cwd} groupLabel={groupLabel} phase={phase} connection={connection}
            cli={cli} program={program} hostId={hostId}
            outputSession={sessionId} failureAttempt={"sessionId" in item && failed?.sessionId === item.sessionId ? failed.attempt : undefined}
            focusedCard={focusedCard} open={open} t={t} />
        ))}
      </div>
    </div>
  );
}

// Keep roster fields separate so a new roster object alone does not redraw a card.
const OverviewCard = memo(function OverviewCard(props: CardTarget & {
  title: string;
  cwd: string | null;
  groupLabel: string;
  actionLabel: string;
  phase: PanePhase;
  /** 단계보다 정확한 연결 상태 문구(다시 연결 중, 연결 상태 확인 실패). 없으면 단계 문구를 쓴다. */
  connection: string | null;
  cli: string;
  program?: string;
  hostId: string;
  outputSession: string | null;
  failureAttempt?: number;
  focusedCard: { current: HTMLButtonElement | null };
  open: (item: CardTarget) => void;
  t: ReturnType<typeof useI18n>["t"];
}) {
  const { groupLabel, phase, cli, program, hostId, title, cwd, t } = props;
  const action = "leafId" in props ? t("terminalOverview.jump") : t("layoutEditor.roster.openInNewTab");
  const stateId = useId();
  // 확인 전("확인 중")은 이동 단추의 설명으로도 읽힌다 — 단추 이름의 CLI 칸은 확정된 CLI만 말한다.
  const stampId = useId();
  const stamped = useOverviewLaunchStamp(props);
  return (
    <article>
      <header>
        <span>{groupLabel}</span>
        {/* 이동 버튼의 설명으로도 읽힌다 — 점(::before)은 빼고 글자만 가리키게 안쪽에 id를 둔다. */}
        <strong data-phase={phase}><span id={stateId}>{props.connection ?? panePhaseText(phase)}</span></strong>
      </header>
      <h3>{title}</h3>
      {cwd && <code>{cwd}</code>}
      <b>{cli}</b>
      <OverviewLaunchStamp id={stampId} agent={stamped} />
      {program && <span>{t("terminalOverview.program")} · {program}</span>}
      <LastOutput sessionId={props.outputSession} hostId={hostId} />
      {props.failureAttempt && <span key={props.failureAttempt} id="terminal-overview-open-error" role="alert">{t("terminalOverview.failed")}</span>}
      <button type="button" aria-label={props.actionLabel}
        aria-describedby={props.failureAttempt ? "terminal-overview-open-error" : stamped ? `${stateId} ${stampId}` : stateId}
        onFocus={event => { props.focusedCard.current = event.currentTarget; }}
        onClick={() => props.open(props)}>{action}</button>
    </article>
  );
});
