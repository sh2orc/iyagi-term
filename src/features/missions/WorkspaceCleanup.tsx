/**
 * 작업 공간 정리(계약 D) 화면 조각 — AI 작업 목록 행, 확정 뒤 결과 화면, 보관 토스트가 함께 쓴다.
 *
 * - useWorkspaceUsage: `workspace.usage` 조회. 실패는 조용히 숨긴다(오류 배너 없음).
 * - WorkspaceCleanup: 정리 버튼 → 확인창(지우는 것·남는 것·원래 저장소 불변) →
 *   `workspace.cleanup` → 제거 수·확보 용량·남긴 항목과 이유. 정리 실패는 MissionErrorNotice.
 *   mission revision과 무관한 요청이라 mutateWithResync를 쓰지 않는다.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cyclePanelTab } from "../../app/dialogFocus";
import type { WorkspaceCleanupResult } from "../../generated/WorkspaceCleanupResult";
import type { WorkspaceUsageEntry } from "../../generated/WorkspaceUsageEntry";
import type { WorkspaceUsageResult } from "../../generated/WorkspaceUsageResult";
import { useI18n } from "../../i18n";
import { getMissionClient } from "./clientAccess";
import { MissionErrorNotice, missionError, withSupportedActions, type MissionUiError } from "./errors";
import { newRequestId } from "./viewUtils";
import {
  formatStorageSize,
  workspaceBlockedReasonKey,
  workspaceCleanable,
  workspaceCleanupBlocked,
  workspaceKeptReasonKey,
} from "./workspaceUsage";
import "./integration.css";

export interface WorkspaceUsageState {
  /** null = 아직 모르거나 조회 실패(화면은 숨긴다). */
  usage: WorkspaceUsageResult | null;
  refresh: () => void;
}

/**
 * 작업 공간 사용량. missionId null이면 전체. enabled가 false면 조회하지 않는다.
 * 데몬이 아직 이 RPC를 모르거나 실패하면 null로 남긴다.
 */
export function useWorkspaceUsage(missionId: string | null, enabled = true): WorkspaceUsageState {
  const [usage, setUsage] = useState<WorkspaceUsageResult | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const client = getMissionClient();
    if (!client) {
      setUsage(null);
      return;
    }
    let alive = true;
    let pending: Promise<WorkspaceUsageResult>;
    try {
      pending = client.workspaceUsage({ mission_id: missionId });
    } catch {
      setUsage(null);
      return;
    }
    Promise.resolve(pending).then(
      (result) => {
        if (alive) setUsage(result);
      },
      () => {
        if (alive) setUsage(null);
      },
    );
    return () => {
      alive = false;
    };
  }, [missionId, enabled, tick]);
  const refresh = useCallback(() => setTick((value) => value + 1), []);
  return { usage, refresh };
}

export interface WorkspaceCleanupProps {
  missionId: string;
  missionLabel?: string;
  entry: WorkspaceUsageEntry | null;
  /** row: 목록 행(막힌 이유도 보인다) · suggest: 확정 뒤 제안(정리 가능할 때만). */
  variant: "row" | "suggest";
  /** 정리 후·동기화 요청 시 사용량을 다시 읽는다. */
  onRefresh?: () => void;
}

export function WorkspaceCleanup(props: WorkspaceCleanupProps): JSX.Element | null {
  return <WorkspaceCleanupForMission key={props.missionId} {...props} />;
}

// 목록과 결과 화면에서 같은 작업을 정리할 수 있다. 화면을 옮겨도 진행 중인 요청은 유지한다.
type CleanupEvent = { kind: "start" } | { kind: "done"; result: WorkspaceCleanupResult } | { kind: "failed"; cause: unknown };
const cleaning = new Set<string>();
const cleanupListeners = new Map<string, Set<(event: CleanupEvent) => void>>();

function publishCleanup(id: string, event: CleanupEvent) {
  if (event.kind === "start") cleaning.add(id);
  else cleaning.delete(id);
  cleanupListeners.get(id)?.forEach(listener => listener(event));
}

function WorkspaceCleanupForMission(props: WorkspaceCleanupProps): JSX.Element | null {
  const { t } = useI18n();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(() => cleaning.has(props.missionId));
  const [error, setError] = useState<MissionUiError | null>(null);
  const [result, setResult] = useState<WorkspaceCleanupResult | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);
  const { missionId, onRefresh } = props;
  useLayoutEffect(() => {
    const listeners = cleanupListeners.get(missionId) ?? new Set<(event: CleanupEvent) => void>();
    const receive = (event: CleanupEvent) => {
      setBusy(event.kind === "start");
      setConfirmOpen(false);
      setError(event.kind === "failed" ? missionError(t, event.cause) : null);
      if (event.kind === "done") {
        setResult(event.result);
        onRefresh?.();
      }
    };
    listeners.add(receive);
    cleanupListeners.set(missionId, listeners);
    setBusy(cleaning.has(missionId));
    return () => {
      listeners.delete(receive);
      if (!listeners.size) cleanupListeners.delete(missionId);
    };
  }, [missionId, onRefresh, t]);
  useLayoutEffect(() => {
    if (busy || !restoreFocus.current) return;
    restoreFocus.current = false;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    (trigger.current ?? resultRef.current)?.focus();
  }, [busy, error]);
  // 작업 취소 확인창(RunDetail)처럼 취소는 초점을 정리 단추로 돌려준다 — 누른 단추가 사라져 문서 맨 앞으로 빠졌다.
  const dismiss = () => {
    setConfirmOpen(false);
    trigger.current?.focus();
  };
  const titleId = `workspace-cleanup-title-${props.missionId}`;
  const descriptionId = `workspace-cleanup-description-${props.missionId}`;

  const cleanup = async () => {
    if (cleaning.has(missionId)) return;
    restoreFocus.current = true;
    setConfirmOpen(false);
    const client = getMissionClient();
    if (!client) {
      setError(missionError(t, new Error(t("missions.sync.noClient"))));
      return;
    }
    publishCleanup(missionId, { kind: "start" });
    let result: WorkspaceCleanupResult;
    try {
      result = await client.workspaceCleanup({ request_id: newRequestId(), mission_id: missionId });
    } catch (cause) {
      publishCleanup(missionId, { kind: "failed", cause });
      return;
    }
    publishCleanup(missionId, { kind: "done", result });
  };

  const errorNotice = error ? (
    <MissionErrorNotice
      error={withSupportedActions(error, ["resync", "retry"])}
      actionContext={props.missionLabel}
      // 지우는 동작이라 다시 시도도 확인창부터 다시 받는다.
      onRetry={() => {
        setError(null);
        setConfirmOpen(true);
      }}
      onAction={(action) => {
        if (action === "resync") {
          setError(null);
          props.onRefresh?.();
        }
      }}
    />
  ) : null;

  const summary = useMemo(() => result ? (
    <div ref={resultRef} tabIndex={-1} data-testid="workspace-cleanup-result">
      {/* 결과 버리기의 완료 문구처럼 알린다 — 확인창이 닫힌 뒤 화면 낭독기에는 아무 소식이 없었다. */}
      <p className="mission-workspace-cleanup-done" role="status">
        {t("missions.workspaceCleanup.done", { removed: result.removed, size: formatStorageSize(result.freed_bytes) })}
      </p>
      {result.kept.length > 0 ? (
        <div className="mission-workspace-kept" data-testid="workspace-cleanup-kept">
          <p className="muted">{t("missions.workspaceCleanup.keptTitle", { count: result.kept.length })}</p>
          <ul>
            {result.kept.map((kept) => (
              <li key={kept.path} data-testid="workspace-kept-item">
                <code className="mission-workspace-kept-path">{kept.path}</code>
                <span className="muted"> · {t(workspaceKeptReasonKey(kept.reason))}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  ) : null, [result, t]);

  const entry = props.entry;
  const cleanable = workspaceCleanable(entry);
  // 사용량 갱신으로 정리할 수 없게 된 작업은 다시 가능해져도 확인창을 자동으로 열지 않는다.
  useLayoutEffect(() => {
    if (confirmOpen && !cleanable) setConfirmOpen(false);
  }, [confirmOpen, cleanable]);
  if (entry !== null && cleanable && (!result || result.kept.length > 0)) {
    const actionLabel = result
      ? t("missions.workspaceCleanup.retryRemaining")
      : t(props.variant === "suggest" ? "missions.workspaceCleanup.suggest" : "missions.workspaceCleanup.action", {
          size: formatStorageSize(entry.bytes),
        });
    const buttonLabel = busy ? t("missions.workspaceCleanup.running") : actionLabel;
    const labelFor = (label: string) => props.missionLabel ? `${label} · ${props.missionLabel}` : undefined;
    return (
      <div className="mission-workspace-cleanup" data-testid="workspace-cleanup">
        {summary}
        <button
          ref={trigger}
          type="button"
          className="mission-workspace-cleanup-button"
          aria-label={labelFor(buttonLabel)}
          disabled={busy}
          onClick={() => {
            setError(null);
            setConfirmOpen(true);
          }}
          data-testid="workspace-cleanup-button"
        >
          {buttonLabel}
        </button>
        {confirmOpen ? (
          <div
            className="mission-inline-confirm mission-cleanup-confirm"
            role="alertdialog"
            aria-labelledby={titleId}
            aria-describedby={descriptionId}
            data-testid="workspace-cleanup-confirm"
            onKeyDown={(event) => {
              if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === "Tab") return cyclePanelTab(event);
              if (event.key !== "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) dismiss();
            }}
          >
            <h4 id={titleId}>
              {t("missions.workspaceCleanup.confirmTitle")}
              {props.missionLabel && <span className="mission-sr-only"> · {props.missionLabel}</span>}
            </h4>
            <p id={descriptionId}>{t("missions.workspaceCleanup.confirmBody")}</p>
            <div className="mission-cleanup-confirm-actions">
              <button type="button" className="danger" aria-label={labelFor(t("missions.workspaceCleanup.confirmOk"))}
                onClick={() => void cleanup()} data-testid="workspace-cleanup-ok">
                {t("missions.workspaceCleanup.confirmOk")}
              </button>
              {/* 지우는 동작이라 열리면 안전한 쪽(취소)에 초점을 둔다. */}
              <button type="button" autoFocus aria-keyshortcuts="Escape" onClick={dismiss} data-testid="workspace-cleanup-cancel">
                {t("missions.common.cancel")}
              </button>
            </div>
          </div>
        ) : null}
        {errorNotice}
      </div>
    );
  }

  if (props.variant === "row" && entry !== null && workspaceCleanupBlocked(entry)) {
    return (
      <div className="mission-workspace-cleanup" data-testid="workspace-cleanup">
        {summary}
        <span className="muted mission-workspace-blocked" data-testid="workspace-cleanup-blocked">
          {t(workspaceBlockedReasonKey(entry.blocked_reason))} · {formatStorageSize(entry.bytes)}
        </span>
        {errorNotice}
      </div>
    );
  }

  return summary || errorNotice ? <div className="mission-workspace-cleanup">{summary}{errorNotice}</div> : null;
}
