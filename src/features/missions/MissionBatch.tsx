import { useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Ref } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { getMissionClient, getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { missionError, MissionErrorNotice, missionFailureSummary } from "./errors";
import { FleetBatchButton } from "./FleetBatchButton";
import { missionStateLabelKey, phaseLabelKey, primaryCliNames } from "./labels";
import {
  batchExecutionState, discardSequence, matchesQueuedDraft, removableRecoveryDrafts, removeRecoveryDrafts,
  restoreMissionBatch, startMissionBatch, useMissionBatch, type BatchMode, type RecoveryDraft,
} from "./missionBatchStore";
import { useMissionConnectionStore } from "./missionConnection";
import { fleetAttention, isFinishedMissionState } from "./missionStatus";
import { useMissionStore } from "./store";

type PickerSelection = {
  scope: string;
  mode: BatchMode;
  expanded: boolean;
  selectedOnly: boolean;
  selection: Pick<Mission, "id" | "revision">[];
  reduced: boolean;
};

// 상세 탭과 뒤로 가기가 같은 선택을 공유한다. 어느 경로로든 한 번 복원하면 비운다.
export type BatchPickerReturn = { current: PickerSelection | null };

// 전체 활성 목록을 받은 경우에만 호출한다. 검색 결과와 부분 요약으로 선택을 줄이지 않는다.
function missingBatchDrafts(ids: readonly string[], items: readonly Mission[]) {
  const missing = new Set(ids);
  if (!missing.size) return missing;
  for (const mission of items) {
    if (mission.state !== "draft" || mission.archived_at !== null) continue;
    if (missing.delete(mission.id) && !missing.size) break;
  }
  return missing;
}

// 같은 버전으로 복귀한 초안도 한 번 빠졌으면 다시 고른다. 실행 순서는 기존 선택을 따른다.
export function retainBatchSelection<T extends PickerSelection>(saved: T, items: readonly Mission[]): T {
  const missing = missingBatchDrafts(saved.selection.map(m => m.id), items);
  if (!missing.size) return saved;
  return { ...saved, selection: saved.selection.filter(m => !missing.has(m.id)), reduced: true };
}

export type BatchPosition = {
  scope: string;
  recordKey: string;
  missionId?: string;
  rowCount: number;
  scrollTop: number;
};

// 응답 순서와 무관하게 범례와 상태 막대를 같은 순서로 유지한다.
const batchStateOrder = ["completed", "running", "pausing", "paused", "stopping", "sending", "sent",
  "waiting", "unconfirmed", "error", "failed", "cancelled", "skipped"];

function focusBatchRow(panel: Element, origin: HTMLButtonElement | null, previous: boolean, state?: string) {
  const links = state
    ? [...panel.querySelectorAll<HTMLButtonElement>("[data-batch-mission]")].filter(link => link.dataset.batchRowState === state)
    : [...panel.querySelectorAll<HTMLButtonElement>("[data-batch-attention]")];
  if (previous) links.reverse();
  // 방금 살펴본 행의 경고가 해소됐더라도 그 행을 기준으로 이어서 탐색한다.
  const direction = previous ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
  const next = origin && panel.contains(origin) && links.find(link => origin.compareDocumentPosition(link) & direction);
  (next || links[0])?.focus();
}

export function MissionBatch({ drafts, filteredMissions, incompleteResultsId, listReady, listBlockId, isListCurrent, targetsCurrent, cliByBinding,
  pickerScope, readPicker, checkDrafts, savedPicker, resultPosition, readResultPosition, onOpen, focusSearch }: {
  drafts: Mission[];
  pickerScope: string;
  readPicker: Ref<() => BatchPickerReturn | undefined>;
  checkDrafts: Ref<(items: readonly Mission[]) => void>;
  savedPicker?: BatchPickerReturn;
  resultPosition?: BatchPosition;
  readResultPosition: Ref<(originId?: string) => BatchPosition | undefined>;
  filteredMissions?: Mission[];
  incompleteResultsId?: string;
  listReady: boolean;
  listBlockId?: string;
  isListCurrent: () => boolean;
  targetsCurrent: (targets: readonly Mission[]) => boolean;
  cliByBinding: ReadonlyMap<string, string> | null;
  onOpen: (mission: Mission) => void;
  focusSearch: () => void;
}) {
  const { t } = useI18n();
  const batch = useMissionBatch(s => s.batch);
  const recovery = useMissionBatch(s => s.recovery);
  const clientVersion = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion);
  const reconnects = useMissionConnectionStore(s => s.reconnects);
  const disconnected = useMissionConnectionStore(s => s.status === "disconnected");
  const client = getMissionClient();
  const missions = useMissionStore(s => s.missions);
  const [expanded, setExpanded] = useState(false);
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [mode, setMode] = useState<BatchMode>("parallel");
  const [selected, setSelected] = useState<string[]>([]);
  const [selectionReduced, setSelectionReduced] = useState(false);
  const [selectionChanged, setSelectionChanged] = useState(false);
  // 선택을 하나씩 해제할 때마다 전체 초안의 색인을 다시 만들지 않는다.
  const hasSelection = selected.length > 0;
  const draftsById = useMemo(() => hasSelection ? new Map(drafts.map(m => [m.id, m])) : null, [drafts, hasSelection]);
  const chosen = useMemo(() => selected.flatMap(id => draftsById?.get(id) ?? []), [draftsById, selected]);
  // 여러 목록이 한 번에 렌더링돼도 중간에 빠진 초안은 다시 선택하지 않는다.
  // 다음 렌더 전의 시작·이동과 화면 전환에도 같은 제외 내역을 적용한다.
  const pendingPicker = useRef<(PickerSelection & { waitForRecovery?: boolean }) | null>(null);
  const removed = useRef<Set<string> | null>(null);
  useLayoutEffect(() => { removed.current = null; }, [selected]);
  useImperativeHandle(checkDrafts, () => (items: readonly Mission[]) => {
    if (pendingPicker.current) pendingPicker.current = retainBatchSelection(pendingPicker.current, items);
    if (!selected.length) return;
    const missing = missingBatchDrafts(selected, items);
    if (!missing.size) return;
    removed.current = removed.current ? new Set([...removed.current, ...missing]) : missing;
    setSelected(before => before.filter(id => !missing.has(id)));
    setSelectionReduced(true);
  }, [selected]);
  const capturePicker = (): PickerSelection => {
    const excluded = removed.current;
    const retained = excluded ? chosen.filter(m => !excluded.has(m.id)) : chosen;
    return {
      scope: pickerScope, mode, expanded, selectedOnly, reduced: selectionReduced || !!excluded,
      selection: retained.map(({ id, revision }) => ({ id, revision })),
    };
  };
  useImperativeHandle(readPicker, () => () => {
    if (batch || recovery) return;
    // 복귀 목록이 도착하기 전에 다시 화면을 바꿔도 원래 선택과 버전으로 검토한다.
    const pending = pendingPicker.current;
    if (pending && pending.scope === pickerScope && !pending.waitForRecovery) return { current: pending };
    if (listReady && chosen.length) return { current: capturePicker() };
  });
  useLayoutEffect(() => {
    if (savedPicker?.current) {
      pendingPicker.current = savedPicker.current;
      savedPicker.current = null;
    }
    const saved = pendingPicker.current;
    if (!saved) return;
    if (batch || saved.scope !== pickerScope || (recovery && !saved.waitForRecovery)) {
      pendingPicker.current = null;
      return;
    }
    // 첫 목록이 비어 있는 로딩 중에는 선택을 버리지 않는다. 자리를 비운 사이 수정한 초안은 다시 고른다.
    if (recovery || !listReady) return;
    pendingPicker.current = null;
    const revisions = new Map(drafts.map(m => [m.id, m.revision]));
    const retained = saved.selection.filter(m => revisions.get(m.id) === m.revision);
    setMode(saved.mode);
    setExpanded(saved.expanded);
    setSelectedOnly(saved.selectedOnly && retained.length > 0);
    setSelected(retained.map(m => m.id));
    setSelectionReduced(saved.reduced || retained.length !== saved.selection.length);
  }, [savedPicker, batch, recovery, pickerScope, listReady, drafts]);
  // 검색과 상태 필터는 묶음의 순서를 바꾸지 않는다. 페이지 밖이라도 결과에 포함되면 유지한다.
  const outside = useMemo(() => {
    if (!expanded || !filteredMissions || !chosen.length) return null;
    const ids = new Set(chosen.map(m => m.id));
    for (const mission of filteredMissions) {
      if (ids.delete(mission.id) && !ids.size) return null;
    }
    return ids;
  }, [expanded, filteredMissions, chosen]);
  const draftLabels = useMemo(() => {
    if (!expanded || batch || recovery) return null;
    const labels = new Map<string, string>();
    const firstByLabel = new Map<string, string>();
    for (const mission of drafts) {
      const names = primaryCliNames(mission, cliByBinding);
      const label = [mission.title || t("missions.tabTitle"), mission.repository_path,
        names && t("missions.list.primaryCli", { names })].filter(Boolean).join(" · ");
      // 선택한 초안만 볼 때도 전체 목록의 동명 작업과 구분한다.
      const first = firstByLabel.get(label);
      if (first === undefined) {
        firstByLabel.set(label, mission.id);
        labels.set(mission.id, label);
      } else {
        labels.set(first, `${label} · ${first}`);
        labels.set(mission.id, `${label} · ${mission.id}`);
      }
    }
    return labels;
  }, [expanded, batch, recovery, drafts, cliByBinding, t]);
  const reviewing = selectedOnly && chosen.length > 0;
  const ordering = reviewing && mode === "sequential" && chosen.length > 1;
  const moveNotice = useRef<HTMLSpanElement>(null);
  const moved = useRef<{ control: HTMLElement; message: string } | null>(null);
  useLayoutEffect(() => {
    const move = moved.current;
    moved.current = null;
    if (moveNotice.current) moveNotice.current.textContent = move?.message ?? "";
    if (!move?.control.isConnected) return;
    // 행이 DOM에서 다시 삽입되더라도 같은 초안에서 연속으로 순서를 바꿀 수 있게 한다.
    if (document.activeElement === document.body) move.control.focus({ preventScroll: true });
    move.control.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected]);
  useLayoutEffect(() => {
    if (selectedOnly && !chosen.length) setSelectedOnly(false);
    // 검색·정렬과 달리 초안 목록에서 제외된 작업은 다시 나타나도 자동 선택하지 않는다.
    if (chosen.length === selected.length) return;
    setSelected(chosen.map(m => m.id));
    setSelectionReduced(true);
  }, [chosen, selected.length, selectedOnly]);
  const noticeId = useId();
  const restoreFocus = useRef(false);
  const focusedBatchElement = useRef<HTMLElement | null>(null);
  const lastBatchRow = useRef<HTMLButtonElement | null>(null);
  const resultList = useRef<HTMLOListElement>(null);
  // 같은 미션들이라도 다른 창이 교체한 복구 기록과 실제 실행 목록은 서로 다른 위치다.
  const recordKey = batch?.runId ?? recovery?.raw;
  useImperativeHandle(readResultPosition, () => (originId?: string) => {
    const list = resultList.current;
    if (!recordKey) return;
    const missionId = originId ?? lastBatchRow.current?.dataset.batchMission;
    const scrollTop = list?.scrollTop ?? 0;
    if (missionId || scrollTop) return { scope: pickerScope, recordKey, missionId, rowCount: list?.children.length ?? 0, scrollTop };
  }, [pickerScope, recordKey]);
  useLayoutEffect(() => {
    // 묶음 내부의 탐색 위치만 복원한다. 검색창·카드·상세의 초점은 목록에서 관리한다.
    const list = resultList.current;
    lastBatchRow.current = null;
    if (!list || !resultPosition || resultPosition.recordKey !== recordKey || resultPosition.scope !== pickerScope) return;
    if (resultPosition.missionId) {
      // 순차 복구의 상세 링크는 대기 목록 위 안내문에 있다.
      const panel = list.closest(".mission-batch") ?? list;
      lastBatchRow.current = [...panel.querySelectorAll<HTMLButtonElement>("[data-batch-mission]")]
        .find(link => link.dataset.batchMission === resultPosition.missionId) ?? null;
      if (!lastBatchRow.current) return;
    }
    // 실행 중에는 대기 제외로만 행 구성이 바뀐다. 줄어든 목록에 이전 높이를 적용하지 않는다.
    if (list.children.length === resultPosition.rowCount) list.scrollTop = resultPosition.scrollTop;
  }, [resultPosition, pickerScope, recordKey]);
  const focusedPicker = useRef<HTMLElement | null>(null);
  const progress = useRef<HTMLElement>(null);
  const recoveryButton = useRef<HTMLButtonElement>(null);
  const recoveryNotice = useRef<HTMLParagraphElement>(null);
  const previousRecord = useRef(recovery?.raw);
  const toggle = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const control = focusedPicker.current;
    if (!control || (control.isConnected && !control.matches(":disabled"))) return;
    focusedPicker.current = null;
    if (batch || recovery || (document.activeElement !== document.body && document.activeElement !== control)) return;
    const picker = toggle.current?.closest(".mission-batch");
    // 시작 버튼이 비활성화되면 추가로 선택할 수 있는 초안을 먼저 찾는다.
    const retained = control.hasAttribute("data-deselect-outside")
      ? picker?.querySelector<HTMLInputElement>("input:checked") : null;
    const available = control instanceof HTMLButtonElement
      ? picker?.querySelector<HTMLInputElement>("input[type=checkbox]:not(:checked)") : null;
    const boxes = picker?.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
    const nearby = boxes?.[Math.min(Number(control.dataset.draftIndex ?? 0), boxes.length - 1)];
    const showAll = reviewing && control instanceof HTMLButtonElement && !control.hasAttribute("data-batch-move")
      ? picker?.querySelector<HTMLButtonElement>("[data-batch-selected-only]") : null;
    const target = retained ?? available ?? showAll ?? nearby ?? toggle.current;
    if (target) target.focus();
    else focusSearch();
  }, [batch, recovery, drafts, chosen, reviewing, ordering, client, listReady, listBlockId, focusSearch, outside, incompleteResultsId]);
  useLayoutEffect(() => {
    const replaced = previousRecord.current != null && previousRecord.current !== recovery?.raw;
    previousRecord.current = recovery?.raw;
    // 대기 제외나 자동 시작으로 버튼이 사라지면 다른 취소 버튼 대신 진행 상황에서 이어간다.
    if (!lastBatchRow.current?.isConnected) lastBatchRow.current = null;
    let lostRemoval = false;
    if (focusedBatchElement.current && !focusedBatchElement.current.isConnected) {
      lostRemoval = focusedBatchElement.current.matches("[data-remove-recovery], [data-remove-changed-recovery]");
      focusedBatchElement.current = null;
      restoreFocus.current = true;
    }
    if (!restoreFocus.current || recovery?.reason === "checking") return;
    restoreFocus.current = false;
    if (document.activeElement !== document.body) return;
    // 다른 창이 교체한 기록에는 기존 확인·삭제 버튼의 키 입력을 이어서 적용하지 않는다.
    const target = (replaced || lostRemoval ? recoveryNotice.current : null) ?? progress.current
      ?? (recoveryButton.current?.disabled ? null : recoveryButton.current) ?? toggle.current;
    if (target) target.focus();
    else focusSearch();
  }, [batch, recovery, focusSearch, missions, clientVersion, reconnects, disconnected]);
  const title = (mission: Mission) => mission.title || t("missions.tabTitle");
  const identity = (mission: Mission) => [title(mission), mission.repository_path, mission.id].join(" · ");
  if (recovery) {
    const checking = recovery.reason === "checking";
    const reconnecting = recovery.reason === "reconnecting" || (recovery.reason === "nextList" && disconnected);
    const canDiscard = !checking && recovery.raw !== null;
    const lastCheck = recovery.lastCheck?.clientVersion === clientVersion && recovery.lastCheck.reconnects === reconnects
      ? recovery.lastCheck : undefined;
    const reason = recovery.reason === "ready" && (!lastCheck || disconnected) ? "unavailable" : recovery.reason;
    const isStatus = checking || reconnecting || reason === "nextList" || reason === "removed" || reason === "ready";
    const checked = lastCheck?.mission;
    const rows = lastCheck?.rows;
    const confirmed = rows?.filter(row => row.confirmed).length ?? 0;
    const waitingForList = recovery.parallel && !recovery.reviewQueue && lastCheck && !disconnected;
    const previousResults = rows && (checking || recovery.reason === "unavailable") ? t("missions.batch.restore.previous") : undefined;
    const reviewQueue = rows ? undefined : recovery.reviewQueue;
    const waiting = lastCheck?.waiting;
    const queueLabel = waiting?.length ? t("missions.board.queue", { count: waiting.length }) : undefined;
    const removable = removableRecoveryDrafts(recovery);
    const removeDrafts = (button: HTMLButtonElement, ids: string[]) => {
      restoreFocus.current = document.activeElement === button;
      removeRecoveryDrafts(recovery, ids);
    };
    const draftWarning = (row: RecoveryDraft) => {
      const { id, mission, position } = row;
      const warningId = `${noticeId}-draft-${position}`;
      const reason = !mission ? t("missions.batch.restore.missingDraft")
        : mission.archived_at ? t("missions.list.group.archived")
        : mission.state !== "draft" ? t(missionStateLabelKey(mission.state)) : t("missions.batch.restore.editedDraft");
      return <><strong id={warningId} className="mission-list-decisions">{reason}</strong>
        {removable.length > 0 && <> <button type="button" data-remove-recovery={id}
          aria-describedby={warningId} aria-label={t("missions.board.removeQueuedMission", {
            title: mission ? title(mission) : id, position,
          })}
          onClick={event => removeDrafts(event.currentTarget, [id])}>{t("missions.board.removeQueued")}</button></>}
      </>;
    };
    const details = !reviewQueue && queueLabel ? noticeId + "-queue" : undefined;
    const description = reviewQueue ? `${noticeId} ${noticeId}-queue` : noticeId;
    const reloadOnly = recovery.reason === "invalid" || (recovery.reason === "storage" && !recovery.reviewQueue);
    const offline = disconnected && !reloadOnly;
    return <section key={recovery.raw} className="mission-batch" aria-label={t("missions.batch.title")}
      onFocus={event => {
        // 자동 복구로 링크나 확인 버튼이 사라지면 새 진행 상황에서 이어간다.
        focusedBatchElement.current = event.target instanceof HTMLElement ? event.target : null;
      }}
      onBlur={event => { if (event.relatedTarget) focusedBatchElement.current = null; }}
      onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}>
      <p ref={recoveryNotice} tabIndex={-1} id={noticeId}
        role={isStatus ? "status" : "alert"} aria-atomic="true">
        {t(reconnecting ? "missions.batch.recheckParallel" : `missions.batch.restore.${reason}`)}
        {reason === "unavailable" && <> {t(waitingForList ? "missions.batch.restore.nextList" : "missions.batch.restore.retry")}</>}
        {reviewQueue && <> · {t(recovery.parallel ? "missions.batch.parallel" : "missions.batch.sequential")}</>}
        {reviewQueue && !recovery.parallel && !checking &&
          <> {t("missions.batch.restore.reviewSaved")}</>}
        {queueLabel && <> · {queueLabel}</>}
        {previousResults && <> · {previousResults}</>}
        {rows && <> · {t("missions.batch.restore.counts", { confirmed, unconfirmed: rows.length - confirmed })}</>}
        {!checked && lastCheck?.id && <> · {lastCheck.id}</>}
        {checked && <> · <button key={checked.id} type="button" className="link" data-batch-mission={checked.id} onClick={() => onOpen(checked)}>
          {identity(checked)}
        </button> · {t("missions.batch.restore.lastState", { state: t(missionStateLabelKey(checked.state)) })}</>}
        {canDiscard && <span className="muted"> {t(recovery.parallel ? "missions.batch.restore.parallelDiscardHint" : "missions.batch.restore.discardHint")}</span>}
      </p>
      {reviewQueue && <ol ref={resultList} id={noticeId + "-queue"} tabIndex={0}>
        {reviewQueue.requests.map(({ id }, index) => {
          const through = reviewQueue.through;
          const pending = through !== undefined && index > through;
          const verified = lastCheck?.verifiedStarts?.[index];
          const draft = pending ? waiting?.[index - through - 1] : undefined;
          const mission = draft ? draft.mission : lastCheck?.id === id ? checked : verified ?? missions[id];
          return <li key={id} className={lastCheck?.id === id ? "mission-list-decisions" : undefined}>
            {mission ? identity(mission) : id}
            {" · "}{verified ? t("missions.batch.restore.lastState", { state: t(missionStateLabelKey(verified.state)) })
              : draft?.changed ? draftWarning(draft) : t(pending ? "missions.batch.waiting" : "missions.batch.restore.unconfirmed")}
          </li>;
        })}
      </ol>}
      {details && waiting && <ol ref={resultList} id={details} aria-label={queueLabel} tabIndex={0}>
        {waiting.map(row => <li key={row.id} value={row.position}
          className={lastCheck?.id === row.id ? "mission-list-decisions" : undefined}>
          {row.mission ? identity(row.mission) : row.id}
          {row.changed && <> · {draftWarning(row)}</>}
        </li>)}
      </ol>}
      {waiting && removable.length > 1 && removable.length < waiting.length &&
        <button key={JSON.stringify(removable.map(row => row.id))} type="button" data-remove-changed-recovery aria-controls={noticeId + "-queue"}
          aria-describedby={noticeId} aria-details={noticeId + "-queue"}
          onClick={event => removeDrafts(event.currentTarget, removable.map(row => row.id))}>
          {t("missions.batch.restore.removeChanged", { count: removable.length })}
        </button>}
      {rows && <ol ref={resultList} aria-label={previousResults}>{rows.map(({ id, mission, confirmed }) => {
        // 시작이 확인된 작업은 재조회 중에도 더 최근에 받은 완료 알림 등을 유지한다.
        const current = confirmed && !lastCheck?.mismatch ? missions[id] ?? mission : mission;
        const state = current && t(missionStateLabelKey(current.state));
        return <li key={id}>
          {current ? <button type="button" className="link" data-batch-mission={current.id}
            onClick={() => onOpen(current)}>{identity(current)}</button> : id}
          {state && <> · {confirmed ? state : t("missions.batch.restore.lastState", { state })}</>}
          {!confirmed && <strong> · {t("missions.batch.restore.unconfirmed")}</strong>}
        </li>;
      })}</ol>}
      <button ref={recoveryButton} type="button" disabled={!client} aria-disabled={checking || !client || offline} aria-details={details}
        aria-describedby={offline && listBlockId ? `${description} ${listBlockId}` : description}
        onClick={event => {
          if (checking || offline) return;
          restoreFocus.current = document.activeElement === event.currentTarget;
          void restoreMissionBatch(recovery);
        }}>{t(reloadOnly ? "missions.batch.restore.reread" : recovery.parallel ?
          "missions.batch.restore.parallelCheck" : "missions.batch.restore.check")}</button>
      {canDiscard && <button type="button" aria-describedby={description} aria-details={details}
        onClick={event => {
          restoreFocus.current = document.activeElement === event.currentTarget;
          discardSequence(recovery);
        }}>{t("missions.batch.restore.discard")}</button>}
    </section>;
  }
  if (batch) {
    const titleCounts = new Map<string, number>();
    const counts = new Map<string, { key: string; count: number }>();
    let waiting = false;
    let dismissBlocked = false;
    let attentionCount = 0;
    const rows = batch.entries.map(entry => {
      const latest = missions[entry.mission.id];
      const current = latest ?? entry.mission;
      const name = title(current);
      titleCounts.set(name, (titleCounts.get(name) ?? 0) + 1);
      if (entry.status === "waiting") waiting = true;
      // 연결이 끊긴 뒤 이전 목록이 늦게 도착해도 새 연결에서 확인할 때까지 기록을 유지한다.
      const needsRecheck = batch.mode === "parallel" && entry.status === "unconfirmed";
      const execution = needsRecheck ? null : batchExecutionState(entry, current);
      if (needsRecheck || (entry.status === "sending" && (batch.mode === "sequential" || !execution))) dismissBlocked = true;
      const queued = batch.mode === "sequential" && entry.status === "waiting";
      const changed = queued && !matchesQueuedDraft(entry.mission, latest, entry.missing);
      // 같은 작업의 요청 오류와 실행 실패를 중복 집계하지 않는다.
      const attention = execution ? fleetAttention(current) : changed ? "changed" : entry.status === "error" ? "error" : null;
      if (attention) attentionCount++;
      const key = execution ? missionStateLabelKey(execution)
        : entry.status === "unconfirmed" ? "missions.batch.restore.unconfirmed" : `missions.batch.${entry.status}`;
      // 다른 곳에서 완료된 대기 초안이나 확인 전인 요청은 묶음의 완료로 세지 않는다.
      const state = execution ?? entry.status;
      const group = counts.get(state);
      if (group) group.count++;
      else counts.set(state, { key, count: 1 });
      return { entry, current, execution, key, state, queued, attention };
    });
    const next = batch.failure && rows.find(row => row.queued);
    const blockedNext = next?.attention === "changed";
    const done = counts.get("completed")?.count ?? 0;
    const states = [...counts].sort(([a], [b]) => batchStateOrder.indexOf(a) - batchStateOrder.indexOf(b))
      .map(([state, { key, count }]) => ({ state, count, label: t("missions.batch.stateCount", { state: t(key), count }) }));
    const resultLabel = (mission: Mission) => {
      const current = missions[mission.id] ?? mission;
      const name = title(current);
      return titleCounts.get(name) === 1 ? name : identity(current);
    };
    const attentionKeys = attentionCount ? "Alt+ArrowUp Alt+ArrowDown" : undefined;
    return <section className="mission-batch" aria-label={t("missions.batch.title")}
      onFocus={event => {
        const target = event.target instanceof HTMLElement ? event.target : null;
        focusedBatchElement.current = target;
        // 오류 안내, 자세히, 대기 제외 버튼도 해당 작업을 읽고 있는 위치다.
        const row = target?.closest("li")?.querySelector<HTMLButtonElement>("[data-batch-mission]");
        if (row) lastBatchRow.current = row;
      }}
      onKeyDown={event => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Enter" && event.repeat) event.preventDefault();
        if (attentionCount && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
            (event.key === "ArrowUp" || event.key === "ArrowDown")) {
          event.preventDefault();
          if (!event.repeat) focusBatchRow(event.currentTarget, lastBatchRow.current, event.key === "ArrowUp");
          return;
        }
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
            !(event.target instanceof HTMLButtonElement) || !event.target.hasAttribute("data-batch-mission") ||
            !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const links = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-batch-mission]")];
        const index = links.indexOf(event.target);
        const target = event.key === "Home" ? 0 : event.key === "End" ? links.length - 1
          : index + (event.key === "ArrowDown" ? 1 : -1);
        links[target]?.focus();
      }}
      onBlur={event => { if (event.relatedTarget) focusedBatchElement.current = null; }}>
      <strong ref={progress} tabIndex={-1} role="status" aria-atomic="true" aria-keyshortcuts={attentionKeys}>
        {t(`missions.batch.${batch.mode}`)} · {t("missions.batch.progress", { done, total: rows.length })}
        <span className="mission-sr-only">
          {states.map(({ state, label }) => state !== "completed" && <span key={state}> · {label}</span>)}
          {attentionCount > 0 && <> · {t("missions.batch.attentionCount", { count: attentionCount })}</>}
        </span>
        {disconnected && waiting && batch.mode === "sequential" && <> · {t("missions.batch.waitingForConnection")}</>}
        {disconnected && dismissBlocked && batch.mode === "parallel" && <> · {t("missions.batch.recheckParallel")}</>}
      </strong>
      <div className="mission-batch-distribution" aria-hidden="true">
        {states.map(({ state, count }) => <span key={state} data-batch-state={state} style={{ flexGrow: count }} />)}
      </div>
      <div className="mission-batch-states">
        {states.map(({ state, label }) => {
          const action = t("missions.batch.jumpState", { label });
          return <button key={state} type="button" data-batch-state={state} aria-controls={noticeId + "-rows"}
            aria-label={action} title={action}
            onClick={event => focusBatchRow(event.currentTarget.closest(".mission-batch")!, lastBatchRow.current, false, state)}>
            {label}
          </button>;
        })}
      </div>
      {attentionCount > 0 && <div className="mission-batch-attention-nav">
        <strong className="mission-list-decisions">{t("missions.batch.attentionCount", { count: attentionCount })}</strong>
        {attentionCount > 1 && <button type="button" data-batch-prev-attention aria-controls={noticeId + "-rows"}
          aria-keyshortcuts="Alt+ArrowUp" aria-label={t("missions.batch.previousAttention", { count: attentionCount })}
          onClick={event => focusBatchRow(event.currentTarget.closest(".mission-batch")!, lastBatchRow.current, true)}>
          {t("missions.batch.previousItem")} <kbd aria-hidden="true">Alt+↑</kbd>
        </button>}
        <button type="button" data-batch-next-attention aria-controls={noticeId + "-rows"}
          aria-keyshortcuts="Alt+ArrowDown" aria-label={t("missions.batch.nextAttention", { count: attentionCount })}
          onClick={event => focusBatchRow(event.currentTarget.closest(".mission-batch")!, lastBatchRow.current, false)}>
          {t("missions.batch.nextItem")} <kbd aria-hidden="true">Alt+↓</kbd>
        </button>
      </div>}
      <ol ref={resultList} id={noticeId + "-rows"}>{rows.map(({ entry, current, execution, key, state, queued, attention }, index) => {
        const label = resultLabel(current);
        const warningId = attention === "changed" ? `${noticeId}-queued-${index}` : undefined;
        const phase = (execution || warningId) && current.state !== "draft" && !isFinishedMissionState(current.state)
          ? ` · ${t(phaseLabelKey(current.phase))}` : "";
        const error = entry.status === "error" ? missionError(t, entry.error) : null;
        const stateId = `${noticeId}-state-${index}`;
        const errorId = error && !execution ? `${noticeId}-error-${index}` : undefined;
        return <li key={current.id}>
          <button type="button" className="link" data-batch-mission={current.id} data-batch-row-state={state}
            data-batch-attention={attention ?? undefined}
            aria-keyshortcuts={attentionKeys ? `ArrowUp ArrowDown Home End ${attentionKeys}` : "ArrowUp ArrowDown Home End"}
            aria-describedby={[stateId, warningId, errorId].filter(Boolean).join(" ")}
            onClick={() => onOpen(current)}>{label}</button>
          {" · "}<span id={stateId} className={attention ? "mission-list-decisions" : undefined}>{t(key)}{execution && phase}
            {warningId && current.state !== "draft" && <> · {t("missions.batch.restore.lastState", {
              state: t(missionStateLabelKey(current.state)) + phase,
            })}</>}
            {execution === "failed" && current.failure_code && <strong> · {missionFailureSummary(t, current.failure_code).message}</strong>}
            {attention === "decision" && <strong> · {t("missions.team.decisionCount", { count: current.open_decision_count })}</strong>}
          </span>
          {queued && <>
            {" "}<button type="button" data-remove-queued={current.id} aria-describedby={warningId}
              aria-label={t("missions.board.removeQueuedMission", { title: label, position: index + 1 })}
              onClick={() => batch.removeWaiting(current.id)}>{t("missions.board.removeQueued")}</button>
            {warningId && <div role="alert" id={warningId}>{t("missions.batch.queueChanged", { title: label })}</div>}
          </>}
          {error && <MissionErrorNotice heading={label} actionContext={label} messageId={errorId}
            error={execution ? { ...error, action: null, message: t("missions.batch.confirmedAfterError") } : error} />}
        </li>;
      })}</ol>
      {batch.failure && next && <>
        <p role="alert" id={noticeId}>
          {t(blockedNext ? "missions.batch.failedBlocked" : "missions.batch.failed", { title: resultLabel(batch.failure.mission) })}
          {" · "}{t("missions.batch.nextDraft", { title: resultLabel(next.current) })}
        </p>
        {blockedNext ? <button key="review" type="button" aria-describedby={noticeId} aria-controls={noticeId + "-rows"}
          onClick={() => resultList.current?.querySelector<HTMLButtonElement>('[data-batch-row-state="waiting"]')?.focus()}>
          {t("missions.batch.reviewNext")}
        </button> : <button key={`resume-${batch.runId}-${next.current.id}`} type="button" aria-describedby={noticeId}
          onClick={() => batch.failure?.resume(next.current.id)}>
          {t("missions.batch.skipFailed")}
        </button>}
      </>}
      {waiting ? <button key="stop" type="button" onClick={batch.stopWaiting}>{t("missions.batch.stopWaiting")}</button>
        : <button key="dismiss" type="button" disabled={dismissBlocked} onClick={batch.dismiss}>{t("missions.batch.dismiss")}</button>}
    </section>;
  }
  if (drafts.length < 2) return null;
  // 갱신 중에도 선택과 순서는 보존하되 이전 목록으로 일괄 변경하거나 시작하지 않는다.
  const blocked = !client || !listReady || !!listBlockId;
  const draftGuard = { orderedDrafts: chosen, onTargetsChanged: () => setSelectionChanged(true) };
  const checkSelection = () => {
    if (blocked || !isListCurrent()) return false;
    const current = !removed.current && targetsCurrent(chosen);
    setSelectionChanged(!current);
    return current;
  };
  const changedId = selectionChanged ? noticeId + "-changed" : undefined;
  const cliNoticeId = incompleteResultsId === listBlockId ? undefined : incompleteResultsId;
  const pickerHint = !reviewing ? "missions.batch.hint" : chosen.length === 1 ? "missions.batch.singleHint"
    : ordering ? "missions.batch.orderHint" : "missions.batch.reviewHint";
  const positions = new Map(chosen.map((m, index) => [m.id, index + 1]));
  const moveDraft = (index: number, delta: -1 | 1, control: HTMLElement) => {
    const next = index + delta;
    if (!ordering || !chosen[next] || !checkSelection()) return;
    const ids = chosen.map(m => m.id);
    [ids[index], ids[next]] = [ids[next], ids[index]];
    moved.current = { control, message: t("missions.batch.moved", {
      title: draftLabels?.get(ids[next]) ?? title(chosen[index]), position: next + 1, total: ids.length,
    }) };
    setSelected(ids);
  };
  return <section className="mission-batch"
    onKeyDown={event => {
      if (event.key === "Enter" && event.repeat && event.target instanceof HTMLButtonElement) event.preventDefault();
    }}
    onFocus={event => { focusedPicker.current = event.target instanceof HTMLElement ? event.target : null; }}
    onBlur={event => { if (event.relatedTarget) focusedPicker.current = null; }}>
    <div className="mission-batch-picker-actions">
      <button ref={toggle} type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {t("missions.batch.title")}{chosen.length > 0 && ` · ${t("missions.batch.selectedCount", { count: chosen.length })}`}
      </button>
      {expanded && <button type="button" data-batch-selected-only aria-pressed={reviewing} disabled={!chosen.length}
        onClick={() => setSelectedOnly(!reviewing)}>{t("missions.batch.selectedOnly")}</button>}
    </div>
    {expanded && <>
      <p className="muted">{t(pickerHint)}</p>
      {ordering && <span ref={moveNotice} className="mission-sr-only" aria-live="polite" aria-atomic="true" />}
      <ol key={reviewing ? "selected" : "all"}>{(reviewing ? chosen : drafts).map((mission, index) => {
        const position = positions.get(mission.id);
        const label = draftLabels?.get(mission.id) ?? title(mission);
        return <li key={mission.id} className={ordering ? "mission-batch-order" : undefined}
          onKeyDown={ordering ? event => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
              !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
              !(event.target instanceof HTMLElement) || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
            event.preventDefault();
            if (!event.repeat) moveDraft(index, event.key === "ArrowUp" ? -1 : 1, event.target);
          } : undefined}>
          <label>
            <input type="checkbox" data-draft-index={index} checked={position !== undefined} onChange={e => {
              setSelectionChanged(false);
              setSelectionReduced(false);
              const checked = e.target.checked;
              setSelected(before => checked ? [...before, mission.id] : before.filter(id => id !== mission.id));
            }} />
            {position !== undefined && <b>{position}. </b>}{label}
            {outside?.has(mission.id) && <strong> · {t("missions.batch.outsideLabel")}</strong>}
          </label>
          {ordering && ([-1, 1] as const).map(delta => {
            const up = delta === -1;
            const action = t(up ? "missions.batch.moveUp" : "missions.batch.moveDown", { title: label });
            return <FleetBatchButton key={delta} {...draftGuard} actionKey={pickerScope}
              data-batch-move={up ? "up" : "down"} data-draft-index={index}
              aria-label={action} title={action} aria-keyshortcuts={up ? "Alt+ArrowUp" : "Alt+ArrowDown"}
              aria-disabled={blocked || !chosen[index + delta]} aria-describedby={listBlockId ?? changedId}
              onClick={event => { if (event.detail <= 1) moveDraft(index, delta, event.currentTarget); }}>
              {up ? "↑" : "↓"}
            </FleetBatchButton>;
          })}
        </li>;
      })}</ol>
      <select aria-label={t("missions.batch.mode")} value={mode} onChange={e => setMode(e.target.value as BatchMode)}>
        <option value="parallel">{t("missions.batch.parallel")}</option>
        <option value="sequential">{t("missions.batch.sequential")}</option>
      </select>
      {selectionChanged && <p id={changedId} role="status">{t("missions.batch.selectionChanged")}</p>}
      {selectionReduced && <p id={noticeId} role="status">{t("missions.batch.selectionReduced", { count: chosen.length })}</p>}
      {outside && <>
        <p id={noticeId + "-outside"} role="status" aria-atomic="true">
          {t("missions.batch.outsideResults", { count: outside.size })}
        </p>
        <FleetBatchButton {...draftGuard} targets={outside} actionKey={pickerScope}
          data-deselect-outside disabled={blocked || !!incompleteResultsId}
          aria-describedby={[noticeId + "-outside", changedId, listBlockId, cliNoticeId].filter(Boolean).join(" ")}
          onClick={event => {
            if (event.detail > 1 || incompleteResultsId || !checkSelection()) return;
            setSelected(selected.filter(id => !outside.has(id)));
            setSelectionReduced(false);
          }}>{t("missions.batch.deselectOutside")}</FleetBatchButton>
      </>}
      {!client && <span role="alert">{t("missions.sync.noClient")}</span>}
      <FleetBatchButton {...draftGuard} actionKey={`${pickerScope}:${mode}`}
        className="primary" disabled={blocked || chosen.length < 2}
        aria-describedby={[listBlockId, changedId, selectionReduced && noticeId, outside && noticeId + "-outside"].filter(Boolean).join(" ") || undefined}
        onClick={event => {
          if (event.detail > 1 || chosen.length < 2 || !checkSelection()) return;
          restoreFocus.current = document.activeElement === event.currentTarget;
          startMissionBatch(chosen, mode);
          // 첫 저장이 막혀 요청을 보내지 못했다면 복구 후 같은 초안을 다시 선택할 수 있게 한다.
          if (useMissionBatch.getState().recovery) {
            pendingPicker.current = { ...capturePicker(), waitForRecovery: true };
          }
          setSelected([]);
          setSelectionReduced(false);
          setExpanded(false);
        }}>{t("missions.batch.start", { count: chosen.length })}</FleetBatchButton>
    </>}
  </section>;
}
