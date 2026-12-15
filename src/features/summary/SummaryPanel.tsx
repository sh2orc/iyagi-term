import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { useController } from "../../app/controllerContext";
import { HostSelect } from "../hosts/HostSelect";
import type { HostClientManager } from "../bridge/hostClients";
import { normalizeHostId, scopedSessionKey } from "../bridge/hostKeys";
import type { SummaryConfig } from "../../generated/SummaryConfig";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { loadHostSummaries, refreshSummary, useSummaryStore } from "./summaryStore";
import { useDraftStore } from "./draftStore";
import { SummaryItem } from "./SummaryItem";
import "./summary.css";

type SessionList =
  | { hostId: string; workloads: WorkloadSummary[]; status: "loadingSummaries" | "ready" }
  | { hostId: string; workloads: WorkloadSummary[] | null; status: "error"; message: string };

const usePrePaintEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

export function SummaryPanel({ manager }: { manager?: HostClientManager }): JSX.Element | null {
  const { t } = useI18n();
  const controller = useController();
  const hostId = useSummaryStore((state) => state.openHostId);
  const close = useSummaryStore((state) => state.close);
  const records = useSummaryStore((state) => state.records);
  const drafts = useDraftStore((state) => state.drafts);
  const origins = useDraftStore((state) => state.origins);
  const storage = useDraftStore((state) => state.storage);
  const lost = useDraftStore((state) => state.lost);
  const [editingSession, setEditingSession] = useState<string | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const insertTrigger = useRef<HTMLButtonElement | null>(null);
  const [snapshot, setSnapshot] = useState<SessionList | null>(null);
  const [configResult, setConfigResult] = useState<{ hostId: string; value: SummaryConfig | null; error?: string } | null>(null);
  const [configDrafts, setConfigDrafts] = useState<Record<string, SummaryConfig>>({});
  const [configAttempt, setConfigAttempt] = useState(0);
  const [snapshotAttempt, setSnapshotAttempt] = useState(0);
  const contextVersion = useRef(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [configSaved, setConfigSaved] = useState(false);
  usePrePaintEffect(() => {
    const trigger = insertTrigger.current;
    if (!trigger) return;
    insertTrigger.current = null;
    // 제안 확인 중 다른 입력 칸으로 옮긴 초점은 그대로 둔다.
    const field = editor.current;
    if (field && (document.activeElement === trigger || document.activeElement === document.body)) {
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
    }
  }, [editingSession, busy]);
  const selectedSnapshot = snapshot?.hostId === hostId ? snapshot : null;

  useEffect(() => {
    setSnapshot(null);
    if (!hostId || !manager) return;
    let active = true;
    const client = manager.get(hostId);
    const load = async () => {
      try {
        const snapshot = await client.systemSnapshot();
        if (!active) return;
        const workloads = snapshot.workloads.filter((workload) => workload.session_id);
        setSnapshot({ hostId, workloads, status: workloads.length ? "loadingSummaries" : "ready" });
      } catch (cause) {
        if (active) setSnapshot({ hostId, workloads: null, status: "error", message: cause instanceof Error ? cause.message : String(cause) });
      }
    };
    void load();
    return () => { active = false; };
  }, [hostId, manager, snapshotAttempt]);

  // 세션 목록이 있으면 요약만 다시 읽는다. 실패해도 기존 행과 저장된 요약은 유지한다.
  const pending = selectedSnapshot?.status === "loadingSummaries" ? selectedSnapshot : null;
  useEffect(() => {
    if (!pending || !manager) return;
    let active = true;
    const client = manager.get(pending.hostId);
    const ids = pending.workloads.map(workload => workload.session_id!);
    void loadHostSummaries(client, pending.hostId, ids).then(
      () => { if (active) setSnapshot({ ...pending, status: "ready" }); },
      cause => {
        if (active) setSnapshot({ ...pending, status: "error", message: cause instanceof Error ? cause.message : String(cause) });
      },
    );
    return () => { active = false; };
  }, [manager, pending]);

  useEffect(() => {
    contextVersion.current += 1;
    setBusy(null);
    setError(null);
    setConfigSaved(false);
    return () => { contextVersion.current += 1; };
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
    return manager.subscribe(() => {
      if (hostId !== "local" && !manager.has(hostId)) close();
    });
  }, [hostId, manager, close]);

  const client = hostId && manager ? manager.get(hostId) : null;
  const workloads = selectedSnapshot?.workloads ?? [];
  const selectedConfig = configResult?.hostId === hostId ? configResult : null;
  const config = selectedConfig?.value && hostId ? configDrafts[hostId] ?? selectedConfig.value : null;
  const updateConfig = (change: Partial<SummaryConfig>) => {
    if (!config || !hostId) return;
    setConfigSaved(false);
    setConfigDrafts((drafts) => ({ ...drafts, [hostId]: { ...(drafts[hostId] ?? config), ...change } }));
  };
  const run = useCallback(async (key: string, action: (isCurrent: () => boolean) => Promise<void>) => {
    if (busy) return;
    const version = contextVersion.current;
    const isCurrent = () => contextVersion.current === version && useSummaryStore.getState().openHostId === hostId;
    setBusy(key);
    setError(null);
    try { await action(isCurrent); } catch (cause) { if (isCurrent()) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (isCurrent()) setBusy(null); }
  }, [busy, client, controller, hostId]);
  const insert = useCallback((record: SummaryRecord, trigger: HTMLButtonElement) => run(`draft:${record.session_id}`, async (isCurrent) => {
    if (!hostId || !client || !record.suggested_input) return;
    const latest = await refreshSummary(client, hostId, record.session_id);
    if (!isCurrent()) return;
    if (latest.stale && !record.stale) throw new Error(t("summary.stale"));
    if (latest.updated_at_ms !== record.updated_at_ms || latest.source_seq !== record.source_seq) {
      throw new Error(t("summary.changed"));
    }
    const pane = Object.values(useWorkbenchStore.getState().panes).find((pane) =>
      pane.sessionId === record.session_id && normalizeHostId(pane.hostId) === normalizeHostId(hostId));
    if (!pane) throw new Error(t("summary.noPane"));
    if (!await controller.insertDraft(pane.leafId, record.suggested_input, { sourceSeq: record.source_seq, updatedAtMs: record.updated_at_ms })) throw new Error(t("summary.draftExists"));
    if (!isCurrent()) return;
    insertTrigger.current = trigger;
    setEditingSession(record.session_id);
  }), [run, client, controller, hostId, t]);

  if (!hostId || !manager || !client) return null;
  return (
    <aside className="summary-panel" aria-label={t("summary.title")} onKeyDown={(event) => { if (event.key === "Escape") close(); }}>
      <header>
        <div><h2>{t("summary.title")}</h2><p>{t("summary.description")}</p></div>
        <button type="button" aria-label={t("summary.close")} onClick={close}>×</button>
      </header>
      <HostSelect manager={manager} value={hostId} onChange={useSummaryStore.getState().open} />
      {error ? <p role="alert">{error}</p> : null}
      {selectedSnapshot?.status === "error" && selectedSnapshot.workloads === null ? <>
        <p role="alert">{selectedSnapshot.message}</p>
        <button type="button" onClick={() => setSnapshotAttempt(attempt => attempt + 1)}>{t("terminal.overlay.retry")}</button>
      </> : null}
      <section className="summary-config">
        <h3>{t("summary.config")}</h3>
        {!selectedConfig ? <p role="status">{t("summary.loadingConfig")}</p> : selectedConfig.error ? <>
          <p role="alert">{selectedConfig.error}</p>
          <button type="button" onClick={() => setConfigAttempt((attempt) => attempt + 1)}>{t("summary.retryConfig")}</button>
        </> : config ? <>
          <label><input type="checkbox" disabled={busy === "config"} checked={config.enabled} onChange={(event) => updateConfig({ enabled: event.target.checked })} />{t("summary.autoEnabled")}</label>
          <label>{t("summary.interval")}<input type="number" min={1} max={1440} disabled={busy === "config"} value={config.interval_min} onChange={(event) => updateConfig({ interval_min: Number(event.target.value) })} /></label>
          <label>{t("summary.maxCalls")}<input type="number" min={1} max={120} disabled={busy === "config"} value={config.max_calls_per_hour} onChange={(event) => updateConfig({ max_calls_per_hour: Number(event.target.value) })} /></label>
          <button type="button" disabled={busy !== null} onClick={() => void run("config", async (isCurrent) => {
            if (!client.summaryConfigSet) throw new Error(t("summary.unsupported"));
            const value = await client.summaryConfigSet(config);
            if (!isCurrent()) return;
            setConfigResult({ hostId, value });
            setConfigDrafts((drafts) => { const next = { ...drafts }; delete next[hostId]; return next; });
            setConfigSaved(true);
          })}>{t("summary.saveConfig")}</button>
        </> : null}
        {configSaved && config ? <small role="status">{t("summary.saved")}</small> : null}
      </section>
      <div className="summary-list">
        {pending ? <p className="muted" role="status">{t("summary.loadingSummaries")}</p> : null}
        {selectedSnapshot?.status === "error" && selectedSnapshot.workloads !== null ? <>
          <p role="alert" className="summary-error">
            {client.summaryList ? t("summary.loadFailed", { reason: selectedSnapshot.message }) : t("summary.unsupported")}
          </p>
          {client.summaryList ? <button type="button" onClick={() => setSnapshot({ hostId, workloads, status: "loadingSummaries" })}>
            {t("summary.retrySummaries")}
          </button> : null}
        </> : null}
        {workloads.map((workload) => {
          const sessionId = workload.session_id!;
          return <SummaryItem
            key={`${hostId}:${sessionId}`}
            hostId={hostId}
            client={client}
            controller={controller}
            workload={workload}
            record={records[scopedSessionKey(hostId, sessionId)]}
            ready={selectedSnapshot?.status === "ready"}
            busy={busy}
            storage={storage}
            lost={lost}
            draft={drafts[scopedSessionKey(hostId, sessionId)]}
            origin={origins[scopedSessionKey(hostId, sessionId)]}
            editing={editingSession === sessionId}
            editor={editor}
            run={run}
            insert={insert}
            onEdit={setEditingSession}
          />;
        })}
        {!selectedSnapshot ? <p className="muted" role="status">{t("summary.loadingSessions")}</p>
          : selectedSnapshot.workloads !== null && workloads.length === 0 ? <p className="muted">{t("summary.noSessions")}</p> : null}
      </div>
    </aside>
  );
}
