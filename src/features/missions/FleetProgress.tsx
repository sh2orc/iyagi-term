import { type KeyboardEvent, useCallback, useId, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import type { MissionProgress } from "../daemon/client";
import { createVisibleTicker } from "../visibleTicker";
import { activePhaseLabelKey, missionStateLabelKey, primaryCliNames, type LabelTranslate } from "./labels";
import { ambiguousRepositoryNames, fleetAttention, repositoryName } from "./missionStatus";
import { useFleetProgress } from "./useFleetProgress";

export const subscribeFleetMinute = createVisibleTicker(60000);
const quietAfterMs = 15 * 60000;

const repositories = new WeakMap<Mission, { path: string; repository: string }>();
function repositoryInfo(mission: Mission) {
  let item = repositories.get(mission);
  if (!item) {
    const path = mission.repository_path;
    item = { path, repository: repositoryName(path) };
    repositories.set(mission, item);
  }
  return item;
}

export function useFleetStatus(t: LabelTranslate, visible: Mission[], refreshKey: string,
  cliByBinding: ReadonlyMap<string, string> | null) {
  const updates = useFleetProgress(visible, refreshKey);
  const { disconnected, failed, retrying, recovered, retry } = updates;
  const ambiguous = useMemo(() => ambiguousRepositoryNames(visible.map(repositoryInfo)), [visible]);
  const deadlines = useMemo(() => {
    const result = new Map<Mission, number>();
    if (disconnected) return result;
    for (const m of visible) {
      if (m.state === "running" && !fleetAttention(m)) result.set(m, Date.parse(m.updated_at) + quietAfterMs);
    }
    return result;
  }, [visible, disconnected]);
  // 매분 전체 카드를 다시 그리지 않고 새로 15분을 넘긴 작업이 있을 때만 갱신한다.
  const quietThrough = useSyncExternalStore(subscribeFleetMinute, () => {
    const now = Date.now();
    let latest = -Infinity;
    for (const deadline of deadlines.values()) {
      if (deadline <= now && deadline > latest) latest = deadline;
    }
    return latest;
  }, () => -Infinity);

  const status = useCallback((m: Mission) => {
    const attention = fleetAttention(m);
    const row = updates.progress(m);
    // 연결이 끊기면 마지막 완료 수만 남기고 실행 작업·CLI·자동 재시도는 새 응답을 기다린다.
    const liveRow = disconnected ? undefined : row;
    const check = updates.retryState(m);
    const awaitingOnly = m.state === "running" && liveRow?.running === 0 && (liveRow.awaiting_input ?? 0) > 0;
    const waiting = !attention && !awaitingOnly && m.state === "running" ? liveRow?.automatic_wait ?? 0 : 0;
    const stateLabel = attention === "decision" ? t("missions.team.decisionCount", { count: m.open_decision_count })
      : attention === "acceptance" ? t("missions.map.review")
      : awaitingOnly ? t("missions.taskStatus.awaitingInput") : t(missionStateLabelKey(m.state));
    const state = disconnected ? t("missions.fleet.lastKnownState", { state: stateLabel }) : stateLabel;
    const phaseKey = !disconnected && !awaitingOnly && attention !== "acceptance" ? activePhaseLabelKey(m) : null;
    const phase = phaseKey ? t(phaseKey) : null;
    const note = check === "unavailable" || (check === "retrying" && disconnected) ? t("missions.fleet.progressMissing")
      : check === "retrying" ? t("missions.fleet.progressRetrying")
      : liveRow?.repair_pending ? t("missions.requiredRepair.applyPending")
      : awaitingOnly ? ""
      : waiting ? t("missions.fleet.recovering", { count: waiting })
      : liveRow?.repair_cycle ? t("missions.flow.replanning", { count: liveRow.repair_cycle })
      : (deadlines.get(m) ?? Infinity) <= quietThrough ? t("missions.fleet.quiet") : "";
    const fraction = row?.total ? t("missions.fleet.fraction", { done: row.done, total: row.total }) : "";
    const cli = fleetCliLabel(t, m, liveRow, cliByBinding);
    const activity = m.state === "running" ? fleetActivity(t, liveRow) : null;
    const { repository, path } = repositoryInfo(m);
    const repoLabel = ambiguous.has(repository) ? path : repository;
    return { attention, state, phase, awaitingOnly, row, liveRow, check, note, auto: waiting > 0 || (check === "retrying" && !disconnected), fraction, cli, activity, path, repoLabel };
  }, [updates, t, disconnected, deadlines, quietThrough, cliByBinding, ambiguous]);
  return { failed, retrying, recovered, retry, status, disconnected };
}

function retryTarget(root: Element) {
  return root.querySelector<HTMLButtonElement>("[data-progress-unavailable][tabindex='0']")
    ?? root.querySelector<HTMLButtonElement>("[data-progress-unavailable]");
}

function missionId(button: HTMLButtonElement | null | undefined) {
  return button?.dataset.cardId ?? button?.dataset.spaceId;
}

export const progressKeys = "Alt+ArrowUp Alt+ArrowDown";

// 그룹별로 모인 3D 방도 화면에 표시된 순서로 탐색한다.
function nextUnavailable(root: Element, cursor?: string, previous = false) {
  const items = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-card-id], [data-space-id]"));
  if (previous) items.reverse();
  const start = items.findIndex(item => missionId(item) === cursor);
  for (let step = 1; step <= items.length; step++) {
    const item = items[(start + step) % items.length];
    if (item.hasAttribute("data-progress-unavailable")) return item;
  }
}

function noticeTarget(root: Element, button: HTMLButtonElement, cursor?: string) {
  if (button.hasAttribute("data-progress-previous")) return nextUnavailable(root, cursor, true);
  if (button.hasAttribute("data-progress-jump")) return nextUnavailable(root, cursor);
  return retryTarget(root);
}

export function navigateProgress(event: KeyboardEvent<HTMLElement>, cursor?: string) {
  if (event.defaultPrevented || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
    event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
    (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
  const root = event.currentTarget.closest(".mission-map-content");
  const target = root && nextUnavailable(root, cursor, event.key === "ArrowUp");
  if (!target) return;
  event.preventDefault();
  target.focus();
}

export function ProgressNotice({ failed, retrying, recovered, retry, cursor }: {
  failed: number; retrying: number; recovered: number; retry?: () => void; cursor?: string;
}) {
  const { t } = useI18n();
  const status = useId();
  const hint = failed > 1 ? status + "-keys" : undefined;
  const description = hint ? `${status} ${hint}` : status;
  const focused = useRef<{ root: Element; button: HTMLButtonElement; id: string | undefined } | null>(null);
  // 고정·검색 결과가 바뀌면 오류 수가 같아도 대상이 달라진다. 버튼에 초점이 있을 때만 다시 찾는다.
  useLayoutEffect(() => {
    const previous = focused.current;
    if (!previous) return;
    const { root, button, id } = previous;
    if (button.isConnected) {
      if (document.activeElement !== button) focused.current = null;
      else previous.id = missionId(noticeTarget(root, button, cursor)) ?? id;
      return;
    }
    // 실시간 갱신으로 버튼이 사라져도 오류가 표시됐던 작업에서 탐색을 이어간다.
    focused.current = null;
    if (!root.isConnected || document.activeElement !== document.body) return;
    // 한 건만 남으면 이전 버튼 대신 남은 작업으로 이동하는 버튼을 사용한다.
    if (failed) {
      root.querySelector<HTMLButtonElement>("[data-progress-jump]")?.focus();
      return;
    }
    const items = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-card-id], [data-space-id]"));
    (items.find(item => missionId(item) === id)
      ?? items.find(item => item.tabIndex === 0)
      ?? root.closest(".mission-list-dialog")?.querySelector<HTMLInputElement>(".mission-list-search"))?.focus();
  });
  if (!failed && !retrying && !recovered) return null;
  function focusTarget(button: HTMLButtonElement) {
    const root = button.closest(".mission-map-content");
    if (root) noticeTarget(root, button, cursor)?.focus();
  }
  // 재확인이 모두 끝나면 배너를 접고 같은 라이브 영역에서 완료를 알린다.
  const className = failed ? "fleet-progress-notice" : retrying ? "fleet-progress-retrying muted" : "mission-sr-only";
  return <div className={className} onKeyDown={event => navigateProgress(event, cursor)}
    onFocus={event => {
      const root = event.currentTarget.closest(".mission-map-content");
      const button = event.target;
      if (!root || !(button instanceof HTMLButtonElement)) return;
      focused.current = { root, button, id: missionId(noticeTarget(root, button, cursor)) };
    }}
    onBlur={event => { if (event.relatedTarget) focused.current = null; }}>
    <span id={status} role="status" aria-atomic="true">
      {[
        recovered && t("missions.fleet.progressRecovered", { count: recovered }),
        failed && t("missions.fleet.progressUnavailable", { count: failed }),
        retrying && t("missions.fleet.progressRetryCount", { count: retrying }),
      ].filter(Boolean).join(" · ")}
    </span>
    {hint && <small id={hint} className="muted">{t("missions.fleet.progressKeys")}</small>}
    {failed > 0 && <button type="button" aria-describedby={status} aria-disabled={!retry} aria-keyshortcuts={progressKeys}
      title={!retry ? t("missions.fleet.disconnected") : undefined}
      onClick={event => {
        if (!retry) return;
        focusTarget(event.currentTarget);
        retry();
      }}>{t("missions.fleet.retryProgress")}</button>}
    {failed > 1 && <button type="button" data-progress-previous aria-describedby={description}
      aria-keyshortcuts={progressKeys} onClick={event => focusTarget(event.currentTarget)}>
      {t("missions.fleet.previousMissingProgress")}
    </button>}
    {failed > 0 && <button type="button" data-progress-jump aria-describedby={description}
      aria-keyshortcuts={progressKeys} onClick={event => focusTarget(event.currentTarget)}>
      {t(failed > 1 ? "missions.fleet.nextMissingProgress" : "missions.fleet.showMissingProgress")}
    </button>}
  </div>;
}

// The progress response names only the first running task. Keep the total
// outside its truncated title and use the same text for the button hint.
export function fleetActivity(t: LabelTranslate, row: MissionProgress | undefined) {
  if (!row) return null;
  const waiting = row.awaiting_input ?? 0;
  if (row.running <= 0 && !waiting) return null;
  const task = row.running > 0 ? row.current_task?.trim() : undefined;
  const count = waiting ? (row.running > 0 ? t("missions.flow.runningTasks", { count: row.running }) : "")
    : row.running > 1 || !task ? t("missions.fleet.runningTasks", { count: row.running }) : "";
  const input = waiting ? t("missions.flow.waitingTasks", { count: waiting }) : "";
  return {
    label: [count, input, task].filter(Boolean).join(" · "),
    content: <span className="fleet-now">
      {count && <b>{count}</b>}
      {input && <b data-waiting>{input}</b>}
      {task && <bdi>{task}</bdi>}
    </span>,
  };
}

export function FleetMeter({ row }: { row?: MissionProgress }) {
  if (!row?.total) return null;
  return <span className="fleet-fraction" aria-hidden="true">
    <span><i style={{ width: (100 * row.done / row.total) + "%" }} /></span>{row.done} / {row.total}
  </span>;
}

export function fleetCliLabel(t: LabelTranslate, mission: Mission, row: MissionProgress | undefined,
  cliByBinding: ReadonlyMap<string, string> | null) {
  if (mission.state !== "running" || !row || row.running <= 0) {
    const names = primaryCliNames(mission, cliByBinding);
    return names ? t("missions.list.primaryCli", { names }) : "";
  }
  // A fallback may be running even when its binding is missing from the local list.
  const active = new Set<string>();
  let unknown = false;
  for (const id of row.running_binding_ids ?? []) {
    const name = cliByBinding?.get(id);
    if (name) active.add(name);
    else unknown = true;
  }
  if (unknown || !active.size) active.add(t("missions.fleet.cliUnknown"));
  return t("missions.fleet.activeCli", { names: [...active].join(", ") });
}
