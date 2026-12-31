/**
 * QueueDrawer (04-ui.md §1·§7): 우측 drawer, 기본 닫힘.
 * - 맨 위: 관리 실행 현황·새 실행(JobOverview).
 * - 대기열: wait_reason 문구(§7 그대로), effective priority, 순서, 우선순위·자원 변경(QueuedPrioritySelect·QueuedPolicyEditor).
 * - 관리 작업 목록: 상태, usage(cpu_cores, resident/accounted/committed을
 *   서로 다른 라벨로), root_exited badge, cancel(workload.cancel).
 * - "터미널 연결": 살아 있는 PTY는 attach, 종료된 Codex·Claude는 기록으로 재개.
 */

import { isFinishedWorkload, isStartingRecoveryPending } from "../../store/workloadState";
import { indexWorkloadPanes, spokenTitle, workloadListAgent } from "./workloadTitle";
import { syncHandoffs, useHandoffRules } from "../terminal/autoHandoff";
import { AgentIcon } from "../terminal/AgentIcon";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { rememberedWorkload, workloadHostId } from "../../store/workloadMemory";
import { useController } from "../../app/controllerContext";
import { keepTabStops } from "../../app/plainTabStops";
import { buildHostLabels } from "../hosts/HostSelect";
import { useI18n } from "../../i18n";
import {
  detachedRunningText,
  interruptedText,
  observeOnlyText,
  priorityText,
  exitReasonText,
  queueWaitText,
  workloadFailureText,
  workloadStateText,
} from "../monitor/statusStrings";
import { displayMetric, formatCores, formatGiB, parseU64 } from "../monitor/format";
import { queueRows } from "../monitor/queueContext";
import { createQuietPanesSelector } from "../automation/quietPanes";
import { LivePaneTitle } from "./LivePaneTitle";
import { persistedTitle, withoutStatusGlyph } from "../terminal/osc";
import { QueuedPolicyEditor } from "./QueuedPolicyEditor";
import { JobOverview, QueuedPrioritySelect } from "./JobOverview";
import { AiRunList } from "./AiRunList";
import { useLedgerUsage } from "../missions/hostWait";
import { useLiveExecRuns } from "../missions/liveExecs";

const ATTACH_ALL_CONCURRENCY = 3;
const usePrePaintEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

/** 대량 attach·저널 재생이 동시에 몰리지 않게 하면서, 한 항목의 실패도 뒤의 항목도 모두 처리한다. */
async function settleWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: "fulfilled", value: await run(items[index]) };
      } catch (error) {
        results[index] = { status: "rejected", reason: error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export const QueueDrawer = memo(function QueueDrawer(): JSX.Element | null {
  const open = useWorkbenchStore((s) => s.queueDrawerOpen);
  return open ? <QueueDrawerContent /> : null;
});

function QueueCancelButton({ hostId, workloadId, title }: {
  hostId: string | null; workloadId: string; title: string;
}): JSX.Element {
  const controller = useController();
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  const action = t(pending ? "queue.cancelPending" : "queue.cancel");
  const cancelButton = useRef<HTMLButtonElement>(null);
  usePrePaintEffect(() => {
    const row = cancelButton.current?.closest(".queue-entry");
    return () => {
      // 취소 응답과 행 제거 순서가 달라도 초점이 사라지는 행 안에 있을 때만 목록으로 돌린다.
      if (row?.contains(document.activeElement)) row.closest<HTMLElement>(".queue-list")?.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const button = cancelButton.current;
    if (!pending && button && button.closest(".queue-entry") === document.activeElement) button.focus();
  }, [pending]);
  return (
    <button ref={cancelButton} type="button" disabled={!hostId || pending}
      title={!hostId ? t("queue.hostUnknown") : undefined}
      aria-label={t("queue.workloadAction", { title, id: workloadId, action })}
      onClick={event => {
        if (!hostId || pending) return;
        // 요청 중에는 행에, 실패해 행이 남으면 같은 버튼에 초점을 둔다.
        if (document.activeElement === event.currentTarget) {
          event.currentTarget.closest<HTMLElement>(".queue-entry")?.focus({ preventScroll: true });
        }
        setPending(true);
        void controller.cancelWorkload(workloadId, hostId).finally(() => setPending(false));
      }}>
      {action}
    </button>
  );
}

function QueueDrawerContent(): JSX.Element {
  const { t } = useI18n();
  const drawer = useRef<HTMLElement>(null);
  usePrePaintEffect(() => keepTabStops(drawer.current), []);
  const toggle = useWorkbenchStore((s) => s.toggleQueueDrawer);
  const reservations = useHandoffRules(s => s.rules);
  const recoverable = Object.values(reservations).filter(r =>
    r.status === "review" || r.status === "interrupted" || r.status === "armed" || r.status === "completed");
  const queue = useWorkbenchStore((s) => s.queue);
  const allWorkloads = useWorkbenchStore((s) => s.workloads);
  const workloads = allWorkloads.filter(w => !isFinishedWorkload(w.state));
  // 창을 닫은 터미널도 마지막 제목·마지막 에이전트로 부른다(workloadMemory).
  const workloadMemory = useWorkbenchStore((s) => s.workloadMemory);
  // 세션 요약 최소본(W4-3): 최근 종료 작업의 상태·종료 사유. 복구·재실행으로 새 작업이
  // 이어받은 작업은 관리 작업으로 옮겨 간 것이므로 여기서 뺀다.
  const finished: WorkloadSummary[] = [];
  for (let i = allWorkloads.length - 1; i >= 0 && finished.length < 10; i--) {
    const w = allWorkloads[i];
    if (isFinishedWorkload(w.state) && !rememberedWorkload(workloadMemory, w.workload_id, workloadHostId(w))?.recoveredBy) {
      finished.push(w);
    }
  }
  // 스피너 프레임·사용량 표본만 바뀐 터미널 목록에는 깨지 않는다 — 작업 중인 터미널마다 초당 한 번 오는 프레임에 서랍 전체를
  // 다시 그렸다. 이름은 스피너를 떼고 보이고(displayTitle), 사용량은 작업 요약에서 읽는다. 스피너까지 보이는 인계 예약
  // 행만 원본 터미널의 제목을 따로 구독한다(LivePaneTitle).
  const panes = useWorkbenchStore(useMemo(createQuietPanesSelector, []));
  const paneIndex = useMemo(() => indexWorkloadPanes(panes), [panes]);
  // 가용 메모리만 표본에 의존한다. 사유가 생략되면 작업의 queue_reason을 사용할 수 있다.
  const needsSamples = useMemo(() => queue.some(entry =>
    entry.wait_reason == null || entry.wait_reason === "WAIT_MEMORY_HEADROOM"), [queue]);
  const host = useWorkbenchStore((s) => needsSamples ? s.host : null);
  const remoteHosts = useWorkbenchStore((s) => needsSamples ? s.remoteHostSamples : null);
  const controller = useController();
  const manager = controller.hostManager;
  const readHosts = () => manager?.hosts();
  const hosts = useSyncExternalStore(
    listener => manager?.subscribe(listener) ?? (() => undefined), readHosts, readHosts,
  ) ?? [];

  // AI 작업 실행은 관리 작업이 아니지만 같은 동시 실행 자리를 쓴다 — 현황·대기 문장에 함께 센다.
  const aiRuns = useLiveExecRuns(true);
  // 데몬 장부가 센 자리 수: 목록에 없는 데몬 AI 호출까지 포함한다. 현황에는 목록 수와 따로 보이고,
  // 대기 문장은 이 수를 쓴다(둘은 같은 응답이다). 응답이 없거나 오래되면 위 목록으로 센다.
  const ledger = useLedgerUsage(true);
  const rows = queueRows(queue, allWorkloads, host, remoteHosts ?? {}, aiRuns.length, ledger?.active ?? null);
  const queueHosts = rows.map(({ workload }) => workload && !isFinishedWorkload(workload.state) ? workload : undefined);
  const seenQueueKeys = new Set<string>();
  // 순번은 호스트별로 매겨진다. 취소 요청에 쓰는 호스트를 그대로 표시하고, 모호한 행은 추정하지 않는다.
  const showHosts = hosts.length > 0 || workloads.some(w => workloadHostId(w) !== "local");
  const localLabel = t("hosts.local");
  const hostLabels = useMemo(() => buildHostLabels(hosts, [localLabel]), [hosts, localLabel]);
  const queueHostLabel = (id: string) => id === "local" ? localLabel : hostLabels.get(id) ?? id;
  const queuePositions: number[] | null = queueHosts.every((workload) => workload !== undefined) &&
    new Set(queue.map((entry, index) => JSON.stringify([workloadHostId(queueHosts[index]), entry.workload_id]))).size === queue.length
    ? (() => {
        const counts = new Map<string, number>();
        return queueHosts.map((workload) => {
          const hostId = workloadHostId(workload);
          const position = (counts.get(hostId) ?? 0) + 1;
          counts.set(hostId, position);
          return position;
        });
      })()
    : null;
  // "모두 재개" 대상: 마지막으로 에이전트를 실행한 끝난 터미널. 기록이 없는
  // 일반 셸은 넣지 않는다 — 한 번에 새 셸을 여러 개 띄우지 않기 위해서다.
  const resumable = finished.filter((w) => workloadListAgent(w, workloadMemory) !== null);
  // "모두 연결" 대상: 개별 연결 버튼과 같은 조건(살아 있고 세션이 있으며 다른
  // 창이 붙지 않은 터미널). 앱 재시작 뒤 창 없는 실행을 한 번에 되돌린다.
  const attachable = workloads.filter(
    (w) =>
      (w.state === "RUNNING" || w.state === "STARTING") &&
      hasSession(w) &&
      !paneIndex.isAttached(w),
  );
  const [attachAllBusy, setAttachAllBusy] = useState(false);
  const attachAll = async (): Promise<void> => {
    if (attachAllBusy || attachable.length === 0) return;
    setAttachAllBusy(true);
    try {
      const results = await settleWithConcurrency(
        attachable,
        ATTACH_ALL_CONCURRENCY,
        (workload) => controller.attachWorkloadTerminal(workload.workload_id, { expectedHostId: workloadHostId(workload) }),
      );
      const failed = results.filter((result) => result.status === "rejected" || !result.value).length;
      controller.toast(t(failed > 0 ? "queue.attachAll.partial" : "queue.attachAll.done", {
        n: results.length - failed,
        failed,
      }));
    } finally {
      setAttachAllBusy(false);
    }
  };
  // 일시정지 모두 재개(08 §5)의 대상 — 단축키(⇧⌘R / Ctrl+Shift+R)와 같은 동작.
  const suspended = workloads.filter((w) => w.guard?.kind === "SUSPENDED");

  return (
    <aside ref={drawer} className="queue-drawer" aria-label={t("queue.aria.drawer")}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || event.repeat ||
            event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
            event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        toggle(false);
      }}>
      <header className="drawer-header">
        <span>{t("queue.title")}</span>
        <button type="button" aria-label={t("queue.close")} aria-keyshortcuts="Escape" onClick={() => toggle(false)}>
          ×
        </button>
      </header>
      {/* 종료 쪽은 아래 "최근 종료"에 보이는 행만 센다 — 목록에 없는 실패를 경고하지 않는다. */}
      <JobOverview workloads={[...workloads, ...finished]} memory={workloadMemory} aiRunning={aiRuns.length} slots={ledger} />
      <ReliefPolicyToggle />
      {recoverable.length > 0 && <section aria-label={t("handoff.reservations")}>
        <h3>{t("handoff.reservations")}</h3>
        {recoverable.map(row => {
          const hasTarget = row.status === "completed" || row.status === "interrupted";
          const change = (action: "resume" | "cancel" | "ack") => syncHandoffs(() =>
            controller.handoffRules({ action, request_id: row.request_id, source_id: row.source_id }))
            .catch(() => controller.toast(t("handoff.changed")));
          // 원본 이름은 스피너까지 그대로 보인다 — 이 행만 그 터미널의 프레임을 따라 다시 그린다.
          return <LivePaneTitle key={row.request_id} leafId={paneIndex.handoffSource(row.source_id)?.leafId}>{liveTitle => {
            const withId = (name: string) => name === row.source_id ? name : `${name} (${row.source_id})`;
            const source = withId(liveTitle || row.cwd || row.source_id);
            // 단추 이름에는 스피너 프레임을 넣지 않는다 — 화면 낭독기가 읽는 이름이 프레임마다 바뀌지 않게(보이는 이름은 그대로 돈다).
            // 제목이 스피너 같은 글리프뿐이면 떼고 남는 이름이 없다 — 세션 ID만 남기지 않고 창이 닫힌 때처럼 폴더로 부른다.
            const spoken = withId(liveTitle && withoutStatusGlyph(liveTitle).trim() ? persistedTitle(liveTitle) : row.cwd || row.source_id);
            const actionLabel = (key: string) => t("handoff.reservationAction", { action: t(key), source: spoken });
            return <div className="queue-entry">
              <span title={row.cwd ?? row.source_id}>{source} → {row.provider}</span>
              {row.status === "review" && <p>{t("handoff.review")}</p>}
              {row.status === "interrupted" && <p>{t("handoff.interrupted")}</p>}
              {row.status === "completed" && <p>{t("handoff.targetReady")}</p>}
              <div className="queue-entry-actions">
                {hasTarget && row.session_id && row.workload_id && <button aria-label={actionLabel("handoff.viewTarget")} onClick={() => {
                  if (!controller.focusSessionPane(row.session_id!)) {
                    controller.attachSessionAt(row.session_id!, row.workload_id!, { kind: "new-tab", atIndex: useWorkbenchStore.getState().tabs.length });
                  }
                }}>{t("handoff.viewTarget")}</button>}
                {row.status === "review" && <button aria-label={actionLabel("handoff.resumeCheckpoint")} onClick={() => void change("resume")}>{t("handoff.resumeCheckpoint")}</button>}
                {hasTarget ? <button aria-label={actionLabel("handoff.dismiss")} onClick={() => void change("ack")}>{t("handoff.dismiss")}</button>
                  : <button aria-label={actionLabel("handoff.disarm")} onClick={() => void change("cancel")}>{t("handoff.disarm")}</button>}
              </div>
            </div>;
          }}</LivePaneTitle>;
        })}
      </section>}
      <section className="queue-list" tabIndex={-1} aria-label={t("queue.aria.list")}>
        <h3>{t("queue.count", { n: queue.length })}</h3>
        <div role="status">
          {queue.length === 0 ? <p className="muted">{t("queue.empty")}</p> : null}
        </div>
        <ol>
          {queue.map((entry, index) => {
            const workload = queueHosts[index];
            const title = workload ? paneIndex.titleFor(workload, workloadMemory) : entry.workload_id.slice(0, 8);
            const hostId = workload ? workloadHostId(workload) : null;
            // 앞 작업이 빠져도 같은 요청의 초점을 유지한다. 중복 행만 위치로 구분한다.
            const requestKey = JSON.stringify([hostId, entry.workload_id, entry.request_id]);
            const rowKey = seenQueueKeys.has(requestKey) ? `${requestKey}:${index}` : requestKey;
            seenQueueKeys.add(requestKey);
            const hostLabel = showHosts && hostId ? queueHostLabel(hostId) : null;
            const wait = queueWaitText(entry.wait_reason ?? workload?.queue_reason ?? null, rows[index].context);
            return (
              <li key={rowKey} className="queue-entry" tabIndex={-1}>
                <div className="queue-entry-head">
                  {queuePositions ? <span className="queue-order">#{queuePositions[index]}</span> : null}
                  <span className="queue-title">{title}</span>
                  <span className="queue-priority" title={t("queue.requestedPriority", { level: priorityText(entry.priority) })}>
                    {priorityText(entry.effective_priority)}
                  </span>
                </div>
                {hostLabel ? <div className="workload-meta" style={{ overflowWrap: "anywhere" }}>{hostLabel}</div> : null}
                {wait ? <div className="queue-wait">{wait}</div> : <div className="queue-wait muted">{t("queue.pendingEval")}</div>}
                <div className="queue-entry-actions">
                  <QueueCancelButton hostId={hostId} workloadId={entry.workload_id}
                    title={hostLabel ? `${hostLabel} · ${title}` : title} />
                  <QueuedPrioritySelect entry={entry} workload={workload} title={hostLabel ? `${hostLabel} · ${title}` : title} />
                  <QueuedPolicyEditor workload={workload} title={title} hostLabel={hostLabel} />
                </div>
              </li>
            );
          })}
        </ol>
      </section>
      <section className="workload-list" aria-label={t("queue.aria.workloads")}>
        <div className="workload-list-head">
          <h3>{t("queue.workloadCount", { n: workloads.length })}</h3>
          <button
            type="button"
            title={t("queue.resumeAllSuspended.title")}
            disabled={suspended.length === 0}
            onClick={() => void controller.resumeAllSuspended()}
          >
            {t("queue.resumeAllSuspended", { n: suspended.length })}
          </button>
          <button
            type="button"
            title={t("queue.attachAll.title")}
            disabled={attachable.length === 0 || attachAllBusy}
            onClick={() => void attachAll()}
          >
            {t("queue.attachAll", { n: attachable.length })}
          </button>
        </div>
        <ul>
          {workloads.map((w) => (
            <WorkloadRow
              key={JSON.stringify([workloadHostId(w), w.workload_id])}
              workload={w}
              title={paneIndex.titleFor(w, workloadMemory)}
              alreadyAttached={paneIndex.isAttached(w)}
              hostLabel={showHosts ? queueHostLabel(workloadHostId(w)) : null}
            />
          ))}
        </ul>
        {workloads.length === 0 ? <p className="muted">{t("queue.noWorkloads")}</p> : null}
      </section>
      <AiRunList runs={aiRuns} />
      {finished.length > 0 ? (
        <section className="finished-list" aria-label={t("queue.finished.section")}>
          <div className="workload-list-head">
            <h3>{t("queue.finished.section")}</h3>
            <button
              type="button"
              title={t("queue.resumeAll.title")}
              disabled={resumable.length === 0}
              onClick={() =>
                useWorkbenchStore.getState().openModal({
                  kind: "resume-agents",
                  workloadIds: resumable.map((w) => w.workload_id),
                })
              }
            >
              {t("queue.resumeAll", { n: resumable.length })}
            </button>
          </div>
          <p className="muted" id="queue-finished-hint">{t("queue.finished.hint")}</p>
          <ul>
            {finished.map((workload) => {
              const pane = paneIndex.paneFor(workload);
              const title = paneIndex.titleFor(workload, workloadMemory);
              const state = workloadStateText(workload.state);
              // 창이 없는 관리 실행(대기하다 시작했거나 창을 닫은 실행)의 실패·중단은 데몬 요약으로 이유를 댄다.
              const reason = pane?.exit ? exitReasonText(pane.exit) : workload.mode === "managed" ? workloadFailureText(workload) : null;
              // 마지막으로 실행한 에이전트가 있으면 이름 앞에 그 표시를 붙인다.
              const agent = workloadListAgent(workload, workloadMemory);
              return (
                <li key={JSON.stringify([workloadHostId(workload), workload.workload_id])} className="finished-row">
                  <span className="workload-title" title={`${workload.program} · ${workload.cwd}`}>
                    {agent ? <AgentIcon agent={agent} /> : null}
                    {title}
                  </span>
                  <span className={`workload-state state-${workload.state.toLowerCase()}`}>
                    {state}
                  </span>
                  {reason ? <span className="finished-reason">{reason}</span> : null}
                  <button
                    type="button"
                    aria-describedby="queue-finished-hint"
                    aria-label={t("queue.workloadAction", {
                      title: `${title} · ${state}`, id: workload.workload_id, action: t("queue.attach"),
                    })}
                    onClick={() => void controller.attachWorkloadTerminal(workload.workload_id, { expectedHostId: workloadHostId(workload) })}
                  >
                    {t("queue.attach")}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </aside>
  );
}

/**
 * 자동 양보 정책 토글(08-pressure-relief §2). 끄면 새 양보만 멈춘다 — 이미
 * 양보된 세션은 압력이 풀리거나 사용자가 직접 해제할 때 돌아온다. 플랫폼이
 * 되돌릴 수 있는 양보를 지원하지 않으면(08 §0-4) 끄고 잠근 채 사유를 보여
 * 준다. 표시값은 데몬이 돌려준 정책이다(요청값이 아니다). 바꾼 값은 컨트롤러가
 * 사용자 설정으로도 저장해(설정 → 자원 관리와 같은 값) 데몬이 다시 시작해도
 * 붙을 때 다시 적용된다.
 */
function ReliefPolicyToggle(): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const autoYield = useWorkbenchStore((s) => s.reliefPolicy.auto_yield);
  const support = useWorkbenchStore((s) => s.schedulingYield?.support ?? null);
  const reason = useWorkbenchStore((s) => s.schedulingYield?.reason ?? null);
  const supported = support === "supported";
  const title = supported ? t("queue.relief.autoYieldDetail") : reason ?? t("queue.relief.unsupported");
  return (
    <section className="relief-policy" aria-label={t("queue.relief.section")}>
      <label title={title}>
        <input
          type="checkbox"
          checked={supported && autoYield}
          disabled={!supported}
          onChange={(event) => void controller.setAutoYield(event.currentTarget.checked)}
        />
        {t("queue.relief.autoYield")}
      </label>
      {supported ? null : <p className="muted">{reason ?? t("queue.relief.unsupported")}</p>}
    </section>
  );
}

const TERMINATE_CONFIRM_MS = 4_000;

const WorkloadRow = memo(function WorkloadRow(props: {
  workload: WorkloadSummary;
  hostLabel: string | null;
  title: string;
  alreadyAttached: boolean;
}): JSX.Element {
  const { workload, hostLabel, title, alreadyAttached } = props;
  const { t } = useI18n();
  const controller = useController();
  const daemonPlatform = useWorkbenchStore((s) => s.daemonPlatform);
  const observeNotice = observeOnlyText(daemonPlatform ?? "", workload.enforcement);
  const detachedNotice = detachedRunningText(workload.connection, workload.state);
  const interrupted = interruptedText(workload.state);
  const recovering = isStartingRecoveryPending(workload);
  // 08 §5: 자원 가드 상태 — 일시정지 중이면 사유와 함께 재개 버튼을 낸다.
  const guard = workload.guard;
  const isSuspended = guard?.kind === "SUSPENDED";
  const suspendedNotice = isSuspended ? t(`queue.guard.reason.${(guard as { reason: string }).reason}`) : null;
  // 한 번 누르면 실행 중인 터미널(AI 세션 포함)이 바로 끝났다 — 바로 옆이 "일시정지"다.
  // 한 번 더 눌러야 끝내고, 잠시 두면 원래대로 돌아간다.
  const [termination, setTermination] = useState<"idle" | "confirm" | "pending">("idle");
  // 누른 수단은 pointerdown에서 읽는다 — WebKit은 두드림의 클릭을 mouse로 알린다.
  const pointer = useRef("");
  const tappedAt = useRef(-Infinity);
  const terminateLabel = t(termination === "pending" ? "queue.terminatePending"
    : termination === "confirm" ? "queue.terminateConfirm" : "queue.terminate");
  useEffect(() => {
    if (termination !== "confirm") return;
    const timer = setTimeout(() => setTermination("idle"), TERMINATE_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [termination]);

  const sessionAttach = () => {
    // 살아 있는 세션만 pane으로 연결할 수 있다(queued는 session이 없다 — U14).
    void controller.attachWorkloadTerminal(workload.workload_id, { expectedHostId: workloadHostId(workload) });
  };
  // 단추 이름은 제목이 스피너뿐이어도 프레임마다 바뀌지 않는다(spokenTitle) — 보이는 제목은 아래에서 그대로 돈다.
  const spoken = spokenTitle(title, workload);
  const actionLabel = (action: string) => t("queue.workloadAction", {
    title: hostLabel ? `${hostLabel} · ${spoken}` : spoken, id: workload.workload_id, action,
  });

  return (
    <li className={`workload-row state-${workload.state.toLowerCase()}`}>
      <div className="workload-head">
        <span className="workload-title" title={`${workload.program} · ${workload.cwd}`}>
          {title}
        </span>
        <span className="workload-state">{recovering ? t("queue.startRecovery") : workloadStateText(workload.state)}</span>
        {workload.root_exited ? (
          <span className="badge badge-root-exited">{t("queue.rootExited")}</span>
        ) : null}
        {workload.cancel_requested ? <span className="badge">{t("queue.cancelRequested")}</span> : null}
      </div>
      <div className="workload-meta">
        {hostLabel && <span style={{ overflowWrap: "anywhere" }}>{hostLabel}</span>}
        <span>{t("queue.priority", { level: priorityText(workload.priority) })}</span>
        <span>{t("queue.reservation", { size: formatGiB(parseU64(workload.reservation_bytes) ?? null) })}</span>
        <span>{t("queue.cpuSlots", { n: workload.cpu_slots })}</span>
        <span title={t(`policy.enforcement.${workload.enforcement}.hint`)}>
          {t("queue.enforcement", { mode: t(`policy.enforcement.${workload.enforcement}.label`) })}
        </span>
      </div>
      {workload.usage ? <UsageLabels workload={workload} /> : null}
      {recovering ? <div className="workload-notice notice-warn">{t("queue.startRecoveryDetail")}</div> : null}
      {observeNotice ? <div className="workload-notice">{observeNotice}</div> : null}
      {detachedNotice ? <div className="workload-notice">{detachedNotice}</div> : null}
      {interrupted ? <div className="workload-notice notice-warn">{interrupted}</div> : null}
      {suspendedNotice ? <div className="workload-notice notice-warn">{suspendedNotice}</div> : null}
      <div className="workload-actions">
        {isSuspended ? (
          <button type="button" aria-label={actionLabel(t("queue.guard.resume"))} onClick={() => void controller.resumeWorkload(workload.workload_id, workloadHostId(workload))}>
            {t("queue.guard.resume")}
          </button>
        ) : null}
        {workload.state === "RUNNING" || workload.state === "STARTING" ? (
          <>
            <button type="button" aria-label={actionLabel(t("queue.attach"))} onClick={sessionAttach} disabled={!hasSession(workload) || alreadyAttached}>
              {t("queue.attach")}
            </button>
            {isSuspended ? null : (
              <button type="button" aria-label={actionLabel(t("queue.guard.suspend"))} onClick={() => void controller.suspendWorkload(workload.workload_id, workloadHostId(workload))}>
                {t("queue.guard.suspend")}
              </button>
            )}
            <button
              type="button"
              aria-label={actionLabel(terminateLabel)}
              disabled={termination === "pending"}
              // 확인은 새로 누른 것만 받는다 — 더블클릭의 둘째 클릭과 길게 누른 Enter의 반복은 첫 누름에 이어진 동작이다.
              onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
              onPointerDown={event => { pointer.current = event.pointerType; }}
              onClick={event => {
                if (event.detail > 1) return;
                if (termination === "idle") {
                  // 키보드로 누르면(누름 횟수 0) pointerdown이 없어 앞선 누름의 수단이 남아 있다.
                  tappedAt.current = event.detail > 0 && pointer.current === "touch" ? event.timeStamp : -Infinity;
                  setTermination("confirm");
                  return;
                }
                // WebKit은 두 번 두드리기의 둘째 두드림도 누름 횟수 1로 알려 위에서 걸리지 않는다.
                // shortcut: 터치로 확인을 띄운 뒤 0.5초 안에는 새로 두드린 것도 받지 않는다, WebKit이 둘째 두드림을 횟수 2로 알리면 뺀다.
                if (event.timeStamp - tappedAt.current < 500) return;
                setTermination("pending");
                void controller.cancelWorkload(workload.workload_id, workloadHostId(workload), workload.state)
                  .finally(() => setTermination("idle"));
              }}
            >
              {terminateLabel}
            </button>
          </>
        ) : null}
      </div>
    </li>
  );
});

function hasSession(workload: WorkloadSummary): boolean {
  return workload.connection === "attached" || workload.connection === "detached";
}

function UsageLabels(props: { workload: WorkloadSummary }): JSX.Element {
  const { usage } = props.workload;
  const { t } = useI18n();
  if (!usage) return <></>;
  const cpu = displayMetric(usage.cpu_cores, (v) => formatCores(v));
  const resident = displayMetric(usage.resident_bytes, (v) => formatGiB(parseU64(v) ?? null));
  const accounted = displayMetric(usage.accounted_bytes, (v) => formatGiB(parseU64(v) ?? null));
  const committed = displayMetric(usage.committed_bytes, (v) => formatGiB(parseU64(v) ?? null));
  const procs = displayMetric(usage.process_count, (v) => t("queue.processCount", { n: v }));
  return (
    <div className="workload-usage">
      <span title={cpu.unavailableReason ?? t(`queue.quality.${cpu.quality}`)}>CPU {cpu.text}</span>
      <span title={resident.unavailableReason ?? t("queue.titleResident")}>{t("queue.memRss")} {resident.text}</span>
      {/* cgroup 계상은 Linux, commit은 Windows에만 있다 — 값이 없으면 칸을 내지 않는다(macOS에서는 늘 "—"였다). */}
      {accounted.unavailableReason === null ? (
        <span title={t("queue.titleAccounted")}>
          {t("queue.cgroupAccounted")} {accounted.text}
        </span>
      ) : null}
      {committed.unavailableReason === null ? (
        <span title={t("queue.titleCommit")}>
          {t("queue.commit")} {committed.text}
        </span>
      ) : null}
      <span title={procs.unavailableReason ?? t(`queue.coverage.${usage.coverage}`)}>{t("queue.processes")} {procs.text}</span>
      {usage.coverage === "partial" ? <span title={t("queue.coverage.partial")}>{t("queue.coveragePartial")}</span> : null}
    </div>
  );
}
