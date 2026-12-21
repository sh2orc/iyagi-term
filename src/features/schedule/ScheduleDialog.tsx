/**
 * 예약 명령 대화상자: 대상 터미널·명령·시각을 받아 데몬에 예약하고
 * 목록(pending 카운트다운 + 최근 기록)을 보여 준다.
 *
 * 진실 원본은 데몬이므로 여기 상태는 폼뿐이다 — 목록은 scheduleStore
 * 캐시를 읽고, 만들기/취소 후 다시 가져온다. 조회에 실패하면 마지막 목록과
 * 최신 상태를 확인할 수 없다는 안내를 함께 보여 준다.
 */

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { useI18n } from "../../i18n";
import { createVisibleTicker } from "../visibleTicker";
import { numberDuplicateLabels } from "../terminal/numberDuplicateLabels";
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

/**
 * 명령의 첫 문제(i18n 키) — 없으면 null.
 * 예약 실행의 PTY 쓰기(inject.rs)는 CR/LF를 제외한 ASCII 제어 문자를 한 바이트도 쓰기 전에
 * 거절한다. 데몬의 schedule.create는 이 검사를 하지 않으므로, 예약만 만들어 두고 실행 시각에
 * 건너뛰는 대신 여기서 막는다(자동 입력의 "한 번(시각)"과 같은 규칙).
 */
function commandIssue(command: string): "schedule.error.command" | "schedule.error.control" | null {
  if (command === "" || command.includes("\0") || utf8ByteLength(command) > COMMAND_MAX_BYTES) {
    return "schedule.error.command";
  }
  for (const char of command) {
    const code = char.charCodeAt(0);
    if ((code < 0x20 && char !== "\r" && char !== "\n") || code === 0x7f) return "schedule.error.control";
  }
  return null;
}

function timeErrorKey(fireAt: number) {
  const now = Date.now();
  if (Number.isNaN(fireAt)) return "schedule.error.invalidTime";
  if (fireAt <= now) return "schedule.error.past";
  if (fireAt - now > MAX_HORIZON_MS) return "schedule.error.tooFar";
  return null;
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
  const commandInput = useRef<HTMLInputElement>(null);
  const commandRevision = useRef(0);
  const [time, setTime] = useState<{ value: string; instant: number | null }>(() => quickTime(DEFAULT_LEAD_MS));
  const timeInput = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const emptyId = useId();
  const empty = client && loaded && !loadError && !pageLoading && items.length === 0;
  const [error, setError] = useState<string | { field: "time" | "command"; message: string } | null>(null);
  const fieldError = typeof error === "object" ? error : null;
  const timeError = fieldError?.field === "time";
  const commandError = fieldError?.field === "command";
  useEffect(() => {
    if (fieldError) (fieldError.field === "time" ? timeInput : commandInput).current?.focus();
  }, [fieldError]);
  const changeTime = (next: typeof time) => {
    setTime(next);
    if (timeError) {
      const issue = timeErrorKey(next.instant ?? fromLocalInputValue(next.value));
      setError(issue ? { field: "time", message: t(issue) } : null);
    }
  };
  const [busy, setBusy] = useState(false);
  const submittingRef = useRef(false);
  const cancelingRef = useRef(new Set<string>());
  const [canceling, setCanceling] = useState<Set<string>>(() => new Set());

  /** sessionId가 있는 pane만 예약 대상이 될 수 있다. */
  const targets = useMemo(
    () => Object.values(panes).filter((pane): pane is PaneMeta & { sessionId: string } => pane.sessionId != null),
    [panes],
  );
  const targetInput = useRef<HTMLSelectElement>(null);
  const [selectedSession, setSelectedSession] = useState(() => {
    const preferred = props.leafId ?? focusedLeafId;
    return (
      targets.find((pane) => pane.leafId === preferred)?.sessionId
      ?? targets[0]?.sessionId
      ?? ""
    );
  });
  const needsTerminal = empty && !pageCursor && targets.length === 0;

  // 처음 열린 터미널만 자동 선택한다. 창이 닫히거나 같은 창의 세션이 교체돼도
  // 작성하던 명령을 다른 세션으로 넘기지 않는다.
  useEffect(() => {
    if (!selectedSession && targets.length) setSelectedSession(targets[0].sessionId);
  }, [targets, selectedSession]);
  const targetSession = useMemo(
    () => targets.some(pane => pane.sessionId === selectedSession) ? selectedSession : "",
    [targets, selectedSession],
  );
  const reselectTarget = !targetSession && targets.length > 0;

  useEffect(() => {
    if (client) void firstPage(client);
  }, [client, firstPage]);

  const submit = useCallback(() => {
    if (busy || submittingRef.current || !client) return;
    if (targetSession === "") {
      if (reselectTarget) targetInput.current?.focus();
      else setError(t("schedule.target.none"));
      return;
    }
    const commandProblem = commandIssue(command);
    if (commandProblem) {
      setError({ field: "command", message: t(commandProblem) });
      return;
    }
    // 퀵칩은 실제 시각을 기억한다. 서머타임 종료 때는 같은 로컬 시각이 두 번
    // 나타나므로 문자열을 다시 파싱하면 1시간 앞선 시각으로 바뀔 수 있다.
    const fireAt = time.instant ?? fromLocalInputValue(time.value);
    const issue = timeErrorKey(fireAt);
    if (issue) {
      setError({ field: "time", message: t(issue) });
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
  }, [busy, client, command, firstPage, reselectTarget, t, targetSession, time]);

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

  const targetTitles = useMemo(() => {
    const titles = new Map<string, string>();
    // 같은 세션을 여러 창에서 볼 때는 기존처럼 첫 번째 창의 이름을 표시한다.
    for (const { sessionId, terminalTitle, title } of targets) {
      if (!titles.has(sessionId)) titles.set(sessionId, terminalTitle ?? title);
    }
    return numberDuplicateLabels(titles);
  }, [targets]);
  const paneTitleFor = useCallback((sessionId: string) =>
    targetTitles.get(sessionId) ?? sessionId.slice(0, 8), [targetTitles]);

  // 명령을 입력할 때마다 대기·완료 목록의 대상 창을 다시 찾지 않는다.
  const pendingRows = useMemo(() => pending.map((item) => (
    <ScheduleRow
      key={item.schedule_id}
      item={item}
      paneTitle={paneTitleFor(item.session_id)}
      onCancel={item.status === "pending" ? cancel : null}
      canceling={canceling.has(item.schedule_id)}
    />
  )), [pending, paneTitleFor, cancel, canceling]);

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
          ref={targetInput}
          value={targetSession}
          onChange={(e) => setSelectedSession(e.target.value)}
          disabled={targets.length === 0}
          aria-label={t("schedule.target")}
        >
          {!targetSession && <option value="" disabled>{t(reselectTarget ? "schedule.target.reselect" : "schedule.target.none")}</option>}
          {[...targetTitles].map(([sessionId, title]) => (
            <option key={sessionId} value={sessionId}>
              {title}
            </option>
          ))}
        </select>
      </label>

      <label className="schedule-field">
        <span>{t("schedule.command")}</span>
        <input
          className="palette-input"
          ref={commandInput}
          autoFocus
          value={command}
          placeholder={t("schedule.command.placeholder")}
          aria-label={t("schedule.command")}
          aria-invalid={commandError || undefined}
          aria-describedby={commandError ? errorId : needsTerminal ? emptyId : undefined}
          onChange={(e) => {
            commandRevision.current += 1;
            setCommand(e.target.value);
            if (commandError && !commandIssue(e.target.value)) setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) submit();
          }}
        />
        <small className="muted">{t("schedule.command.hint")}</small>
      </label>

      <label className="schedule-field">
        <span>{t("schedule.time")}</span>
        <input
          ref={timeInput}
          type="datetime-local"
          step={1}
          value={time.value}
          aria-label={t("schedule.time")}
          aria-invalid={timeError ? true : undefined}
          aria-describedby={timeError ? errorId : undefined}
          onChange={(e) => changeTime({ value: e.target.value, instant: null })}
        />
      </label>
      <div className="schedule-quick" role="group" aria-label={t("schedule.time")}>
        {QUICK_OFFSETS.map(([key, offset]) => (
          <button
            key={key}
            type="button"
            onClick={() => changeTime(quickTime(offset))}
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
      {error ? <p className="muted" role="alert" id={fieldError ? errorId : undefined}>
        {typeof error === "string" ? error : error.message}
      </p> : null}

      <h3>{t("schedule.list.title")}</h3>
      {loaded && !loadError && !paginationSupported ? <p className="muted">{t("schedule.list.limit")}</p> : null}
      {loadError || !client ? (
        <p role="alert">
          {t("schedule.error.list")}{" "}
          {client ? <button type="button" disabled={pageLoading} onClick={() => void retry(client)}>{t("schedule.list.retry")}</button> : null}
        </p>
      ) : null}
      {client && pageLoading ? (
        <p className="muted" role="status">{t("agentSessions.loading")}</p>
      ) : empty ? (
        <p id={emptyId} className="muted" role="status">
          {t(pageCursor ? "schedule.list.emptyPage" : needsTerminal ? "schedule.list.noTarget" : "schedule.list.empty")}
        </p>
      ) : null}
      {pendingRows.length > 0 ? (
        <>
          <h4>{t("schedule.list.pending")}</h4>
          <ul className="schedule-list">{pendingRows}</ul>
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
  const firedAt = item.status === "fired" && item.fired_at_ms != null ? new Date(item.fired_at_ms) : null;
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
      {firedAt ? (
        <span className="schedule-when">
          {firedAt.toLocaleDateString(language)} <br />{firedAt.toLocaleTimeString(language)}
        </span>
      ) : null}
      {props.onCancel ? (
        <button type="button" className="schedule-cancel" onClick={() => props.onCancel?.(item.schedule_id)} disabled={props.canceling}>
          {t(props.canceling ? "schedule.list.canceling" : "schedule.list.cancel")}
        </button>
      ) : null}
    </li>
  );
});
