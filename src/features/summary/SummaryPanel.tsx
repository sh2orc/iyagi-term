import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { useI18n } from "../../i18n";
import { useController } from "../../app/controllerContext";
import { HostSelect } from "../hosts/HostSelect";
import type { HostClientManager } from "../bridge/hostClients";
import { normalizeHostId, scopedSessionKey } from "../bridge/hostKeys";
import type { SummaryConfig } from "../../generated/SummaryConfig";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { loadHostSummaries, refreshSummary, sameReviewedSummary, summaryConnectionGeneration, summaryErrorText, summarySendGuard, useSummaryStore } from "./summaryStore";
import { draftSendGuard, useDraftStore } from "./draftStore";
import { SummaryItem } from "./SummaryItem";
import "./summary.css";

type SessionList =
  | { hostId: string; workloads: WorkloadSummary[]; status: "loadingSummaries" | "ready" }
  | { hostId: string; workloads: WorkloadSummary[] | null; status: "error"; message: string; retry?: () => void };

const usePrePaintEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

// 다른 세션의 요약이나 초안이 갱신될 때 목록 전체를 다시 만들지 않는다.
const SummaryRow = memo(function SummaryRow({ recordKey, ...props }: Omit<ComponentProps<typeof SummaryItem>, "record" | "draft" | "origin"> & { recordKey: string }) {
  const record = useSummaryStore(state => state.records[recordKey]);
  const draft = useDraftStore(state => state.drafts[recordKey]);
  const origin = useDraftStore(state => state.origins[recordKey]);
  return <SummaryItem {...props} record={record} draft={draft} origin={origin} />;
});

export function SummaryPanel({ manager }: { manager?: HostClientManager }): JSX.Element | null {
  const { t } = useI18n();
  const controller = useController();
  const hostId = useSummaryStore((state) => state.openHostId);
  const close = useSummaryStore((state) => state.close);
  const storage = useDraftStore((state) => state.storage);
  const lost = useDraftStore((state) => state.lost);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const editVersion = useRef(0);
  const editorTrigger = useRef<HTMLButtonElement | null>(null);
  const editDraft = useCallback((sessionId: string, trigger: HTMLButtonElement | null) => {
    const key = scopedSessionKey(hostId, sessionId);
    if (trigger) {
      editorTrigger.current = trigger;
      editVersion.current += 1;
      setEditingKey(key);
    } else {
      // 전송을 기다리는 동안 다른 초안을 열었다면 그 편집창은 그대로 둔다.
      setEditingKey(current => current === key ? null : current);
    }
  }, [hostId]);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [snapshot, setSnapshot] = useState<SessionList | null>(null);
  const [configResult, setConfigResult] = useState<{ hostId: string; value: SummaryConfig | null; error?: string } | null>(null);
  const [configDrafts, setConfigDrafts] = useState<Record<string, SummaryConfig>>({});
  const [configAttempt, setConfigAttempt] = useState(0);
  const [snapshotAttempt, setSnapshotAttempt] = useState(0);
  const contextVersion = useRef(0);
  const registrationVersion = useRef(0);
  const actionPending = useRef<{ controller?: AbortController } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [configSaved, setConfigSaved] = useState(false);
  const configId = useId();
  const configSection = useRef<HTMLElement>(null);
  const summaryList = useRef<HTMLDivElement>(null);
  usePrePaintEffect(() => {
    const trigger = editorTrigger.current;
    if (!trigger) return;
    editorTrigger.current = null;
    // 제안 확인 중 다른 입력 칸으로 옮긴 초점은 그대로 둔다.
    const field = editor.current;
    if (field && (document.activeElement === trigger || document.activeElement === document.body)) {
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
    }
  }, [editingKey, busy]);
  const selectedSnapshot = snapshot?.hostId === hostId ? snapshot : null;

  useEffect(() => {
    setSnapshot(null);
    if (!hostId || !manager) return;
    let active = true;
    const client = manager.get(hostId);
    const registration = registrationVersion.current;
    const isCurrent = () => active && registration === registrationVersion.current;
    // 임시 행을 모두 그리기 전에 조회한다. 재시도할 때도 기존 세션 목록을 유지한다.
    const loadSummaries = (workloads: WorkloadSummary[]) => {
      if (!isCurrent()) return;
      setSnapshot({ hostId, workloads, status: "loadingSummaries" });
      const ids = workloads.map(workload => workload.session_id!);
      void loadHostSummaries(client, hostId, ids, isCurrent).then(
        () => { if (isCurrent()) setSnapshot({ hostId, workloads, status: "ready" }); },
        cause => {
          if (!isCurrent()) return;
          const message = cause instanceof Error ? cause.message : String(cause);
          const unsupported = !client.summaryList || cause?.code === "METHOD_NOT_FOUND" ||
            (cause?.code === "INVALID_ARGUMENT" && message.startsWith("unknown method "));
          setSnapshot({
            hostId, workloads, status: "error", message,
            retry: unsupported ? undefined : () => loadSummaries(workloads),
          });
        },
      );
    };
    const load = async () => {
      try {
        const snapshot = await client.systemSnapshot();
        if (!isCurrent()) return;
        const workloads = snapshot.workloads.filter((workload) => workload.session_id);
        if (workloads.length) loadSummaries(workloads);
        else setSnapshot({ hostId, workloads, status: "ready" });
      } catch (cause) {
        if (isCurrent()) setSnapshot({ hostId, workloads: null, status: "error", message: cause instanceof Error ? cause.message : String(cause) });
      }
    };
    void load();
    return () => { active = false; };
  }, [hostId, manager, snapshotAttempt]);

  const pending = selectedSnapshot?.status === "loadingSummaries";

  useEffect(() => {
    const resetPanel = () => {
      contextVersion.current += 1;
      actionPending.current?.controller?.abort();
      actionPending.current = null;
      setBusy(null);
      setError(null);
      setConfigSaved(false);
    };
    resetPanel();
    // 같은 렌더 사이에 닫고 다시 열면 hostId가 같아도 이전 클릭은 무효다.
    const unsubscribe = useSummaryStore.subscribe((next, previous) => {
      if (previous.openHostId === hostId && next.openHostId !== hostId) resetPanel();
    });
    return () => {
      unsubscribe();
      contextVersion.current += 1;
      actionPending.current?.controller?.abort();
    };
  }, [hostId, manager]);

  useEffect(() => {
    if (!hostId || !manager) return;
    let active = true;
    setConfigResult(null);
    const client = manager.get(hostId);
    void (async () => {
      try {
        if (!client.summaryConfigGet) throw new Error(t("summary.unsupported"));
        const value = await client.summaryConfigGet();
        if (active) setConfigResult({ hostId, value });
      } catch (cause) {
        if (active) setConfigResult({ hostId, value: null, error: cause instanceof Error ? cause.message : String(cause) });
      }
    })();
    return () => { active = false; };
  }, [hostId, manager, configAttempt]);

  useEffect(() => {
    if (!hostId || !manager) return;
    return manager.subscribe(registeredId => {
      // 같은 클라이언트를 재사용해도 재등록 이전에 시작한 요청은 무효다.
      if (registeredId === hostId) {
        registrationVersion.current += 1;
        // 이전 연결의 요약이 늦게 끝나도 새 요청의 로딩 상태를 해제하지 않는다.
        if (actionPending.current?.controller) {
          contextVersion.current += 1;
          actionPending.current.controller.abort();
          actionPending.current = null;
          setBusy(null);
        }
        setSnapshot(null);
        setSnapshotAttempt(attempt => attempt + 1);
      }
      if (hostId !== "local" && !manager.has(hostId)) close();
    });
  }, [hostId, manager, close]);

  const client = hostId && manager ? manager.get(hostId) : null;
  const closeButton = useRef<HTMLButtonElement>(null);
  const visible = !!client;
  usePrePaintEffect(() => {
    const opener = document.activeElement;
    const button = closeButton.current;
    if (!visible || !button || !(opener instanceof HTMLElement) || !opener.matches(".pane-menu, .summary-badge")) return;
    const panel = button.closest("aside");
    button.focus();
    return () => {
      if (opener.isConnected && (panel?.contains(document.activeElement) || document.activeElement === document.body)) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [visible]);
  const workloads = selectedSnapshot?.workloads ?? [];
  const selectedConfig = configResult?.hostId === hostId ? configResult : null;
  const config = selectedConfig?.value && hostId ? configDrafts[hostId] ?? selectedConfig.value : null;
  const updateConfig = (change: Partial<SummaryConfig>) => {
    if (!config || !hostId) return;
    setConfigSaved(false);
    setConfigDrafts((drafts) => ({ ...drafts, [hostId]: { ...(drafts[hostId] ?? config), ...change } }));
  };
  const run = useCallback(async (key: string, action: (isCurrent: () => boolean, signal?: AbortSignal) => Promise<void>) => {
    // A second submit can arrive before React commits the disabled controls.
    if (busy || actionPending.current) return;
    const cancellation = key.startsWith("run:") ? new AbortController() : undefined;
    actionPending.current = { controller: cancellation };
    const version = contextVersion.current;
    const registration = registrationVersion.current;
    const editorVersion = editVersion.current;
    const samePanel = () => contextVersion.current === version && useSummaryStore.getState().openHostId === hostId;
    const isCurrent = () => samePanel() && registrationVersion.current === registration && !!hostId && !!manager &&
      (hostId === "local" || manager.has(hostId)) && manager.get(hostId) === client;
    // 편집기 전환은 대기 중인 전송만 막는다. 이미 보낸 요청의 결과 미확인 경고는 유지한다.
    const canProceed = key.startsWith("send:") ? () => editorVersion === editVersion.current && isCurrent() : isCurrent;
    setBusy(key);
    setError(null);
    try { await action(canProceed, cancellation?.signal); } catch (cause) {
      if (isCurrent()) setError(summaryErrorText(cause instanceof Error ? cause.message : String(cause)));
    }
    finally {
      if (samePanel()) {
        actionPending.current = null;
        setBusy(null);
      }
    }
  }, [busy, client, controller, hostId, manager]);
  const insert = useCallback((record: SummaryRecord, trigger: HTMLButtonElement) => run(`draft:${record.session_id}`, async (isCurrent) => {
    if (!hostId || !client || !record.suggested_input) return;
    const version = editVersion.current;
    const key = scopedSessionKey(hostId, record.session_id);
    const { drafts, origins } = useDraftStore.getState();
    const sameDraft = draftSendGuard(hostId, record.session_id, drafts[key] ?? "", origins[key]);
    const sameScreen = summarySendGuard(hostId, record.session_id);
    const generation = client.transportStatus ? await summaryConnectionGeneration(client) : null;
    if (!isCurrent()) return;
    const latest = await refreshSummary(client, hostId, record.session_id, isCurrent, generation);
    if (!isCurrent()) return;
    if (!sameDraft()) throw new Error(t("summary.insertDraftChanged"));
    if (latest.stale && !record.stale) throw new Error(t("summary.stale"));
    if (!sameReviewedSummary(record, latest)) {
      throw new Error(t("summary.changed"));
    }
    if (!sameScreen()) throw new Error(t("summary.stale"));
    const pane = Object.values(useWorkbenchStore.getState().panes).find((pane) =>
      pane.sessionId === record.session_id && normalizeHostId(pane.hostId) === normalizeHostId(hostId));
    if (!pane) throw new Error(t("summary.noPane"));
    if (!await controller.insertDraft(pane.leafId, record.suggested_input, { sourceSeq: record.source_seq, updatedAtMs: record.updated_at_ms })) throw new Error(t("summary.draftExists"));
    // 삽입한 초안은 보관하되 사용자가 새로 선택한 편집창을 바꾸지 않는다.
    if (!isCurrent() || version !== editVersion.current) return;
    editorTrigger.current = trigger;
    setEditingKey(key);
  }), [run, client, controller, hostId, t]);

  // 설정 입력만 바뀌면 세션별 키와 목록 요소를 다시 만들지 않는다.
  const rows = useMemo(() => {
    if (!hostId || !manager || !client) return null;
    return selectedSnapshot?.workloads?.map((workload) => {
      const sessionId = workload.session_id!;
      const key = scopedSessionKey(hostId, sessionId);
      return <SummaryRow
        key={`${hostId}:${sessionId}`}
        hostId={hostId}
        manager={manager}
        client={client}
        controller={controller}
        workload={workload}
        recordKey={key}
        ready={selectedSnapshot?.status === "ready"}
        busy={busy}
        storage={storage}
        lost={lost}
        editing={editingKey === key}
        editor={editor}
        run={run}
        insert={insert}
        onEdit={editDraft}
      />;
    });
  }, [hostId, manager, client, selectedSnapshot, controller, busy, storage, lost,
    editingKey, run, insert, editDraft]);

  if (!hostId || !manager || !client) return null;
  const numberField = (key: "interval_min" | "max_calls_per_hour", label: string, max: number) => {
    if (!config) return null;
    const value = config[key];
    const invalid = !Number.isInteger(value) || value < 1 || value > max;
    const errorId = `${configId}-${key}`;
    return <>
      <label>{label}<input type="number" min={1} max={max} disabled={busy === "config"} value={value}
        aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined}
        onChange={event => updateConfig({ [key]: Number(event.target.value) })} /></label>
      {invalid && <small id={errorId} role="alert">{t("summary.invalidRange", { label, max })}</small>}
    </>;
  };
  return (
    <aside className="summary-panel" aria-label={t("summary.title")} onKeyDown={(event) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat ||
          event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      close();
    }}>
      <header>
        <div><h2>{t("summary.title")}</h2><p>{t("summary.description")}</p></div>
        <button ref={closeButton} type="button" aria-label={t("summary.close")} onClick={close}>×</button>
      </header>
      <HostSelect manager={manager} value={hostId} onChange={useSummaryStore.getState().open} />
      {error ? <p role="alert">{error}</p> : null}
      {selectedSnapshot?.status === "error" && selectedSnapshot.workloads === null ? <>
        <p role="alert" id={`${configId}-sessions-error`}>{selectedSnapshot.message.trim() || t("summary.loadSessionsFailed")}</p>
        <button type="button" aria-describedby={`${configId}-sessions-error`} onClick={event => {
          if (event.currentTarget === document.activeElement) closeButton.current?.focus();
          setSnapshotAttempt(attempt => attempt + 1);
        }}>{t("terminal.overlay.retry")}</button>
      </> : null}
      <section ref={configSection} className="summary-config" tabIndex={-1}>
        <h3>{t("summary.config")}</h3>
        {!selectedConfig ? <p role="status">{t("summary.loadingConfig")}</p> : selectedConfig.error !== undefined ? <>
          <p role="alert" id={`${configId}-config-error`}>{selectedConfig.error.trim() || t("summary.loadConfigFailed")}</p>
          <button type="button" aria-describedby={`${configId}-config-error`} onClick={event => {
            if (event.currentTarget === document.activeElement) configSection.current?.focus({ preventScroll: true });
            setConfigAttempt(attempt => attempt + 1);
          }}>{t("summary.retryConfig")}</button>
        </> : config ? <>
          <label><input type="checkbox" disabled={busy === "config"} checked={config.enabled} onChange={(event) => updateConfig({ enabled: event.target.checked })} />{t("summary.autoEnabled")}</label>
          {numberField("interval_min", t("summary.interval"), 1440)}
          {numberField("max_calls_per_hour", t("summary.maxCalls"), 120)}
          <button type="button" disabled={busy !== null} onClick={() => {
            const invalid = configSection.current?.querySelector<HTMLInputElement>('input[aria-invalid="true"]');
            if (invalid) return invalid.focus();
            void run("config", async (isCurrent) => {
              if (!client.summaryConfigSet) throw new Error(t("summary.unsupported"));
              const value = await client.summaryConfigSet(config);
              if (!isCurrent()) return;
              setConfigResult({ hostId, value });
              setConfigDrafts((drafts) => { const next = { ...drafts }; delete next[hostId]; return next; });
              setConfigSaved(true);
            });
          }}>{t("summary.saveConfig")}</button>
        </> : null}
        {configSaved && config ? <small role="status">{t("summary.saved")}</small> : null}
      </section>
      <div className="summary-list" ref={summaryList} tabIndex={-1}>
        {pending ? <p className="muted" role="status">{t("summary.loadingSummaries")}</p> : null}
        {selectedSnapshot?.status === "error" && selectedSnapshot.workloads !== null ? <>
          <p role="alert" id={`${configId}-list-error`} className="summary-error">
            {selectedSnapshot.retry ? t("summary.loadFailed", { reason: selectedSnapshot.message }) : t("summary.unsupported")}
          </p>
          {selectedSnapshot.retry ? <button type="button" aria-describedby={`${configId}-list-error`} onClick={event => {
            if (event.currentTarget === document.activeElement) summaryList.current?.focus({ preventScroll: true });
            selectedSnapshot.retry?.();
          }}>
            {t("summary.retrySummaries")}
          </button> : null}
        </> : null}
        {rows}
        {!selectedSnapshot ? <p className="muted" role="status">{t("summary.loadingSessions")}</p>
          : selectedSnapshot.workloads !== null && workloads.length === 0 ? <p className="muted">{t("summary.noSessions")}</p> : null}
      </div>
    </aside>
  );
}
