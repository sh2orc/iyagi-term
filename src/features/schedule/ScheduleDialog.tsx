/**
 * 예약 명령 대화상자: 대상 터미널·명령·시각을 받아 데몬에 예약하고
 * 목록(pending 카운트다운 + 최근 기록)을 보여 준다.
 *
 * 진실 원본은 데몬이므로 여기 상태는 폼뿐이다 — 목록은 scheduleStore
 * 캐시를 읽고, 만들기/취소 후 다시 가져온다. 조회에 실패하면 마지막 목록과
 * 최신 상태를 확인할 수 없다는 안내를 함께 보여 준다.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { useI18n } from "../../i18n";
import { createVisibleTicker } from "../visibleTicker";
import { getManagedRunDeps } from "../workloads/managedRunDeps";
import type { DaemonClient } from "../daemon/client";
import { useScheduleStore } from "./scheduleStore";
import {
  COMMAND_MAX_BYTES,
  MAX_HORIZON_MS,
  countdownText,
  fromLocalInputValue,
  scheduleReasonText,
  scheduleStatusKey,
  toLocalInputValue,
  utf8ByteLength,
} from "./scheduleText";
import type { ScheduledCommand } from "../../generated/ScheduledCommand";
import type { PaneMeta } from "../../store/workbenchStore";

/** 표시 중인 카운트다운끼리만 1초 타이머를 공유한다. */
const subscribeSecond = createVisibleTicker(1_000);
/** 처음 열 때 시각 입력의 기본값: 5분 뒤. */
const DEFAULT_LEAD_MS = 5 * 60 * 1_000;
/** 퀵칩: [키, 오프셋 밀리초]. */
const QUICK_OFFSETS: ReadonlyArray<readonly [string, number]> = [
  ["schedule.quick.1m", 60 * 1_000],
  ["schedule.quick.5m", 5 * 60 * 1_000],
  ["schedule.quick.30m", 30 * 60 * 1_000],
  ["schedule.quick.1h", 60 * 60 * 1_000],
];
/** 빠른 선택은 로컬 시각 문자열과 실제 시각을 함께 보존한다(서머타임 중복 시각 포함). */
function quickTime(offset: number): { value: string; instant: number } {
  const instant = Math.ceil((Date.now() + offset) / 1000) * 1000;
  return { value: toLocalInputValue(instant), instant };
}

export interface ScheduleDialogProps {
  /** 트리거가 된 pane(패널 메뉴) — 기본 대상. 없으면 활성 pane. */
  leafId?: string;
  /** 없으면 모듈 seam(managedRunDeps)의 클라이언트를 쓴다(시험 주입). */
  client?: ScheduleDialogClient | null;
}

/** 만들기·목록·취소에 필요한 최소 클라이언트(시험 주입 seam). */
export type ScheduleDialogClient = Pick<DaemonClient, "scheduleCreate" | "scheduleList" | "scheduleListPage" | "scheduleCancel">;

export function ScheduleDialog(props: ScheduleDialogProps): JSX.Element {
  const { t } = useI18n();
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  const panes = useWorkbenchStore((s) => s.panes);
  const focusedLeafId = useWorkbenchStore((s) => s.focusedLeafId);
  const items = useScheduleStore((s) => s.items);
  const loaded = useScheduleStore((s) => s.loaded);
  const loadError = useScheduleStore((s) => s.loadError);
  const paginationSupported = useScheduleStore((s) => s.paginationSupported);
  const pageCursor = useScheduleStore((s) => s.pageCursor);
  const nextCursor = useScheduleStore((s) => s.nextCursor);
  const previousCursors = useScheduleStore((s) => s.previousCursors);
  const pageLoading = useScheduleStore((s) => s.pageLoading);
  const refresh = useScheduleStore((s) => s.refresh);
  const retry = useScheduleStore((s) => s.retry);
  const firstPage = useScheduleStore((s) => s.firstPage);
  const nextPage = useScheduleStore((s) => s.nextPage);
  const previousPage = useScheduleStore((s) => s.previousPage);
  const client = props.client !== undefined ? props.client : (getManagedRunDeps()?.client ?? null);

  const [command, setCommand] = useState("");
  const commandRevision = useRef(0);
  const [time, setTime] = useState<{ value: string; instant: number | null }>(() => quickTime(DEFAULT_LEAD_MS));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submittingRef = useRef(false);
  const cancelingRef = useRef(new Set<string>());
  const [canceling, setCanceling] = useState<Set<string>>(() => new Set());

  /** sessionId가 있는 pane만 예약 대상이 될 수 있다. */
  const targets = useMemo(
    () => Object.values(panes).filter((pane): pane is PaneMeta & { sessionId: string } => pane.sessionId != null),
    [panes],
  );
  const [targetSession, setTargetSession] = useState(() => {
    const preferred = props.leafId ?? focusedLeafId;
    return (
      targets.find((pane) => pane.leafId === preferred)?.sessionId
      ?? targets[0]?.sessionId
      ?? ""
    );
  });

  // 열려 있는 동안 대상 목록이 바뀌면(pane 닫힘·분할) 선택을 살아 있는 것으로 맞춘다.
  useEffect(() => {
    if (targets.length === 0) {
      if (targetSession !== "") setTargetSession("");
      return;
    }
    if (!targets.some((pane) => pane.sessionId === targetSession)) {
      setTargetSession(targets[0].sessionId);
    }
  }, [targets, targetSession]);

  useEffect(() => {
    if (client) void firstPage(client);
  }, [client, firstPage]);

  const submit = useCallback(() => {
    if (busy || submittingRef.current || !client) return;
    if (targetSession === "") {
      setError(t("schedule.target.none"));
      return;
    }
    if (command === "" || command.includes("\0") || utf8ByteLength(command) > COMMAND_MAX_BYTES) {
      setError(t("schedule.error.command"));
      return;
    }
    // 퀵칩은 실제 시각을 기억한다. 서머타임 종료 때는 같은 로컬 시각이 두 번
    // 나타나므로 문자열을 다시 파싱하면 1시간 앞선 시각으로 바뀔 수 있다.
    const fireAt = time.instant ?? fromLocalInputValue(time.value);
    const now = Date.now();
    if (Number.isNaN(fireAt)) {
      setError(t("schedule.error.invalidTime"));
      return;
    }
    if (fireAt <= now) {
      setError(t("schedule.error.past"));
      return;
    }
    if (fireAt - now > MAX_HORIZON_MS) {
      setError(t("schedule.error.tooFar"));
      return;
    }
    submittingRef.current = true;
    const submittedRevision = commandRevision.current;
    setBusy(true);
    setError(null);
    void (async () => {
      try {
        await client.scheduleCreate({ session_id: targetSession, command, fire_at_ms: fireAt });
        await firstPage(client);
        if (commandRevision.current === submittedRevision) setCommand("");
      } catch (err) {
        setError(t("schedule.error.create", { message: err instanceof Error ? err.message : String(err) }));
        // 응답이 끊겼을 때는 생성 자체는 성공했을 수도 있다. 목록을 다시 읽고
        // 사용자가 결과를 확인하도록 한다(같은 명령을 자동으로 재전송하지 않는다).
        await firstPage(client);
      } finally {
        submittingRef.current = false;
        setBusy(false);
      }
    })();
  }, [busy, client, command, firstPage, t, targetSession, time]);

  const cancel = useCallback(
    (scheduleId: string) => {
      if (!client || cancelingRef.current.has(scheduleId)) return;
      cancelingRef.current.add(scheduleId);
      setCanceling(new Set(cancelingRef.current));
      setError(null);
      void (async () => {
        try {
          const result = await client.scheduleCancel({ schedule_id: scheduleId });
          if (!result.cancelled) setError(t("schedule.error.cancelTooLate"));
        } catch (err) {
          setError(t("schedule.error.cancel", { message: err instanceof Error ? err.message : String(err) }));
        } finally {
          await refresh(client);
          cancelingRef.current.delete(scheduleId);
          setCanceling(new Set(cancelingRef.current));
        }
      })();
    },
    [client, refresh, t],
  );

  const pending = useMemo(
    () =>
      items
        .filter((item) => item.status === "pending" || item.status === "firing")
        .sort((a, b) => a.fire_at_ms - b.fire_at_ms),
    [items],
  );

  const paneTitleFor = useCallback(
    (sessionId: string): string => {
      const pane = targets.find((candidate) => candidate.sessionId === sessionId);
      if (!pane) return sessionId.slice(0, 8);
      return pane.terminalTitle ?? pane.title;
    },
    [targets],
  );

  // 명령을 입력할 때마다 완료 기록의 대상 창을 다시 찾지 않는다.
  const history = useMemo(() => items
    .filter((item) => item.status !== "pending" && item.status !== "firing")
    .map((item) => (
      <ScheduleRow
        key={item.schedule_id}
        item={item}
        paneTitle={paneTitleFor(item.session_id)}
        onCancel={null}
        canceling={false}
      />
    )), [items, paneTitleFor]);

  return (
    <div
      className="schedule-dialog"
      onKeyDown={(e) => {
        if (e.key === "Escape") closeModal();
      }}
    >
      <h2>{t("schedule.title")}</h2>
      <p className="muted">{t("schedule.hint")}</p>

      <label className="schedule-field">
        <span>{t("schedule.target")}</span>
        <select
          value={targetSession}
          onChange={(e) => setTargetSession(e.target.value)}
          disabled={targets.length === 0}
          aria-label={t("schedule.target")}
        >
          {targets.length === 0 ? <option value="">{t("schedule.target.none")}</option> : null}
          {targets.map((pane) => (
            <option key={pane.sessionId} value={pane.sessionId}>
              {pane.terminalTitle ?? pane.title}
            </option>
          ))}
        </select>
      </label>

      <label className="schedule-field">
        <span>{t("schedule.command")}</span>
        <input
          className="palette-input"
          autoFocus
          value={command}
          placeholder={t("schedule.command.placeholder")}
          aria-label={t("schedule.command")}
          onChange={(e) => {
            commandRevision.current += 1;
            setCommand(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
        />
        <small className="muted">{t("schedule.command.hint")}</small>
      </label>

      <label className="schedule-field">
        <span>{t("schedule.time")}</span>
        <input
          type="datetime-local"
          step={1}
          value={time.value}
          aria-label={t("schedule.time")}
          onChange={(e) => setTime({ value: e.target.value, instant: null })}
        />
      </label>
      <div className="schedule-quick" role="group" aria-label={t("schedule.time")}>
        {QUICK_OFFSETS.map(([key, offset]) => (
          <button
            key={key}
            type="button"
            onClick={() => setTime(quickTime(offset))}
          >
            {t(key)}
          </button>
        ))}
      </div>

      <div className="modal-actions">
        <button type="button" onClick={closeModal}>
          {t("schedule.close")}
        </button>
        <button type="button" disabled={busy || !client || targetSession === ""} onClick={submit}>
          {t("schedule.submit")}
        </button>
      </div>
      {error ? <p className="muted" role="alert">{error}</p> : null}

      <h3>{t("schedule.list.title")}</h3>
      {loaded && !loadError && !paginationSupported ? <p className="muted">{t("schedule.list.limit")}</p> : null}
      {loadError || !client ? (
        <p role="alert">
          {t("schedule.error.list")}{" "}
          {client ? <button type="button" disabled={pageLoading} onClick={() => void retry(client)}>{t("schedule.list.retry")}</button> : null}
        </p>
      ) : null}
      {loaded && !loadError && client && pending.length === 0 && history.length === 0 ? (
        <p className="muted">{t(pageCursor ? "schedule.list.emptyPage" : "schedule.list.empty")}</p>
      ) : null}
      {pending.length > 0 ? (
        <>
          <h4>{t("schedule.list.pending")}</h4>
          <ul className="schedule-list">
            {pending.map((item) => (
              <ScheduleRow
                key={item.schedule_id}
                item={item}
                paneTitle={paneTitleFor(item.session_id)}
                onCancel={item.status === "pending" ? cancel : null}
                canceling={canceling.has(item.schedule_id)}
              />
            ))}
          </ul>
        </>
      ) : null}
      {history.length > 0 ? (
        <>
          <h4>{t("schedule.list.history")}</h4>
          <ul className="schedule-list">{history}</ul>
        </>
      ) : null}
      {client && paginationSupported && (previousCursors.length > 0 || nextCursor !== null) ? (
        <nav className="schedule-pagination" aria-label={t("schedule.list.pages")}>
          {previousCursors.length > 1 ? (
            <button type="button" disabled={pageLoading} onClick={() => void firstPage(client)}>
              {t("schedule.list.first")}
            </button>
          ) : null}
          <button type="button" disabled={pageLoading || previousCursors.length === 0} onClick={() => void previousPage(client)}>
            {t("schedule.list.previous")}
          </button>
          <span aria-live="polite">{t("schedule.list.page", { n: previousCursors.length + 1 })}</span>
          <button type="button" disabled={pageLoading || nextCursor === null} onClick={() => void nextPage(client)}>
            {t("schedule.list.next")}
          </button>
        </nav>
      ) : null}
    </div>
  );
}

function ScheduleCountdown({ fireAtMs }: { fireAtMs: number }): JSX.Element {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => subscribeSecond(() => setNow(Date.now())), []);
  return <span className="schedule-when">{countdownText(fireAtMs, now, t)}</span>;
}

const ScheduleRow = memo(function ScheduleRow(props: {
  item: ScheduledCommand;
  paneTitle: string;
  onCancel: ((scheduleId: string) => void) | null;
  canceling: boolean;
}): JSX.Element {
  const { t, language } = useI18n();
  const item = props.item;
  const pending = item.status === "pending" || item.status === "firing";
  return (
    <li className={`schedule-row schedule-${item.status}`}>
      <span className="schedule-status" data-status={item.status}>{t(scheduleStatusKey(item.status, item.reason_code))}</span>
      <span className="schedule-command" title={item.command}>{item.command}</span>
      <span className="schedule-target" title={props.paneTitle}>{props.paneTitle}</span>
      {pending ? (
        <ScheduleCountdown fireAtMs={item.fire_at_ms} />
      ) : item.status === "fired" ? null : (
        <span className="schedule-when">{scheduleReasonText(item.reason_code, t) ?? ""}</span>
      )}
      {item.status === "fired" && item.fired_at_ms != null ? (
        <span className="schedule-when">{new Date(item.fired_at_ms).toLocaleTimeString(language)}</span>
      ) : null}
      {props.onCancel ? (
        <button type="button" className="schedule-cancel" onClick={() => props.onCancel?.(item.schedule_id)} disabled={props.canceling}>
          {t(props.canceling ? "schedule.list.canceling" : "schedule.list.cancel")}
        </button>
      ) : null}
    </li>
  );
});
