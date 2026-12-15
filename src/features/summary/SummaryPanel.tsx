import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { useController } from "../../app/controllerContext";
import { HostSelect } from "../hosts/HostSelect";
import type { HostClientManager } from "../bridge/hostClients";
import { normalizeHostId, scopedSessionKey } from "../bridge/hostKeys";
import type { SummaryConfig } from "../../generated/SummaryConfig";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { loadHostSummaries, refreshSummary, summaryErrorText, summaryFor, summarySendGuard, useSummaryStore } from "./summaryStore";
import { draftStorageMessage, useDraftStore } from "./draftStore";
import "./summary.css";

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
  const [snapshot, setSnapshot] = useState<{ hostId: string; workloads: WorkloadSummary[] | null } | null>(null);
  const [configResult, setConfigResult] = useState<{ hostId: string; value: SummaryConfig | null; error?: string } | null>(null);
  const [configDrafts, setConfigDrafts] = useState<Record<string, SummaryConfig>>({});
  const [configAttempt, setConfigAttempt] = useState(0);
  const [snapshotAttempt, setSnapshotAttempt] = useState(0);
  const contextVersion = useRef(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [configSaved, setConfigSaved] = useState(false);

  useEffect(() => {
    if (!hostId || !manager) return;
    let active = true;
    const client = manager.get(hostId);
    const load = async () => {
      let snapshotLoaded = false;
      try {
        const snapshot = await client.systemSnapshot();
        const current = snapshot.workloads.filter((workload) => workload.session_id);
        if (!active) return;
        snapshotLoaded = true;
        setSnapshot({ hostId, workloads: current });
        await loadHostSummaries(client, hostId, current.flatMap((workload) => workload.session_id ? [workload.session_id] : []));
      } catch (cause) {
        if (active) {
          if (!snapshotLoaded) setSnapshot({ hostId, workloads: null });
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      }
    };
    void load();
    return () => { active = false; };
  }, [hostId, manager, snapshotAttempt]);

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

  if (!hostId || !manager) return null;
  const client = manager.get(hostId);
  const selectedSnapshot = snapshot?.hostId === hostId ? snapshot : null;
  const workloads = selectedSnapshot?.workloads ?? [];
  const selectedConfig = configResult?.hostId === hostId ? configResult : null;
  const config = selectedConfig?.value ? configDrafts[hostId] ?? selectedConfig.value : null;
  const updateConfig = (change: Partial<SummaryConfig>) => {
    if (!config) return;
    setConfigSaved(false);
    setConfigDrafts((drafts) => ({ ...drafts, [hostId]: { ...(drafts[hostId] ?? config), ...change } }));
  };
  const run = async (key: string, action: (isCurrent: () => boolean) => Promise<void>) => {
    if (busy) return;
    const version = contextVersion.current;
    const isCurrent = () => contextVersion.current === version && useSummaryStore.getState().openHostId === hostId;
    setBusy(key);
    setError(null);
    try { await action(isCurrent); } catch (cause) { if (isCurrent()) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (isCurrent()) setBusy(null); }
  };
  const insert = (record: SummaryRecord) => run(`draft:${record.session_id}`, async (isCurrent) => {
    if (!record.suggested_input) return;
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
    setEditingSession(record.session_id);
  });

  return (
    <aside className="summary-panel" aria-label={t("summary.title")} onKeyDown={(event) => { if (event.key === "Escape") close(); }}>
      <header>
        <div><h2>{t("summary.title")}</h2><p>{t("summary.description")}</p></div>
        <button type="button" aria-label={t("summary.close")} onClick={close}>×</button>
      </header>
      <HostSelect manager={manager} value={hostId} onChange={useSummaryStore.getState().open} />
      {error ? <>
        <p role="alert">{error}</p>
        {selectedSnapshot?.workloads === null ? <button type="button" onClick={() => {
          setSnapshot(null);
          setError(null);
          setSnapshotAttempt((attempt) => attempt + 1);
        }}>{t("terminal.overlay.retry")}</button> : null}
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
        {workloads.map((workload) => {
          const sessionId = workload.session_id!;
          const record = records[scopedSessionKey(hostId, sessionId)];
          return (
            <article className="summary-item" key={`${hostId}:${sessionId}`} data-session-id={sessionId}>
              <header><strong>{workload.title}</strong><span>{t(`summary.status.${record?.status ?? "idle"}`)}</span></header>
              <label><input
                type="checkbox"
                checked={record?.enabled ?? false}
                disabled={busy !== null}
                onChange={(event) => void run(`set:${sessionId}`, async () => {
                  if (!client.summarySet) throw new Error(t("summary.unsupported"));
                  const next = await client.summarySet(sessionId, event.target.checked);
                  useSummaryStore.getState().upsert(hostId, next);
                })}
              />{t("summary.enableTerminal")}</label>
              {record?.summary ? <p className="summary-text">{record.summary}</p> : <p className="muted">{t("summary.empty")}</p>}
              {record?.error ? <p role="status" className="summary-error">{summaryErrorText(record.error)}</p> : null}
              <button type="button" disabled={busy !== null || !record?.enabled} onClick={() => void run(`run:${sessionId}`, async () => {
                if (!client.summaryRunNow) throw new Error(t("summary.unsupported"));
                const next = await client.summaryRunNow(sessionId);
                useSummaryStore.getState().upsert(hostId, next);
              })}>{t("summary.runNow")}</button>
              {record?.suggested_input ? (
                <div className="summary-draft">
                  <pre>{record.suggested_input}</pre>
                  {record.stale ? <p role="status">{t("summary.stale")}</p> : null}
                  <button type="button" disabled={busy !== null || storage === "loading"} onClick={() => void insert(record)}>{t("summary.insertDraft")}</button>
                </div>
              ) : null}
              {editingSession !== sessionId && drafts[scopedSessionKey(hostId, sessionId)] ? (
                <button type="button" onClick={() => setEditingSession(sessionId)}>{t("summary.editDraft")}</button>
              ) : null}
              {editingSession === sessionId ? (
                <form className="summary-draft" onSubmit={(event) => {
                  event.preventDefault();
                  const text = useDraftStore.getState().drafts[scopedSessionKey(hostId, sessionId)] ?? "";
                  void run(`send:${sessionId}`, async (isCurrent) => {
                    const before = summaryFor(hostId, sessionId);
                    const latest = await refreshSummary(client, hostId, sessionId);
                    if (!isCurrent()) return;
                    if (latest.stale && !before?.stale) throw new Error(t("summary.stale"));
                    if (before && (latest.updated_at_ms !== before.updated_at_ms || latest.source_seq !== before.source_seq)) {
                      throw new Error(t("summary.changed"));
                    }
                    const pane = Object.values(useWorkbenchStore.getState().panes).find((item) =>
                      item.sessionId === sessionId && normalizeHostId(item.hostId) === normalizeHostId(hostId));
                    if (!pane) throw new Error(t("summary.noPane"));
                    const guard = summarySendGuard(hostId, sessionId);
                    // The draft was written for the screen at its origin seq; the daemon
                    // refuses it if anything was printed after that.
                    const origin = useDraftStore.getState().origins[scopedSessionKey(hostId, sessionId)];
                    await controller.sendDraft(pane.leafId, text, guard, origin?.sourceSeq ?? latest.source_seq);
                    useDraftStore.getState().clearIfUnchanged(hostId, sessionId, text);
                    if (!isCurrent()) return;
                    setEditingSession(null);
                  });
                }}>
                  {record && origins[scopedSessionKey(hostId, sessionId)] &&
                    (record.stale || origins[scopedSessionKey(hostId, sessionId)].sourceSeq !== record.source_seq || origins[scopedSessionKey(hostId, sessionId)].updatedAtMs !== record.updated_at_ms)
                    ? <p role="status">{t("summary.stale")}</p> : null}
                  <small role="status">{t(draftStorageMessage({ storage, lost }))}</small>
                  <textarea aria-label={t("summary.draftInput")} value={drafts[scopedSessionKey(hostId, sessionId)] ?? ""}
                    onChange={(event) => useDraftStore.getState().set(hostId, sessionId, event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        event.currentTarget.form?.requestSubmit();
                      }
                    }} />
                  <button type="submit" disabled={busy !== null}>{t("summary.sendDraft")}</button>
                </form>
              ) : null}
            </article>
          );
        })}
        {!selectedSnapshot ? <p className="muted" role="status">{t("summary.loadingSessions")}</p>
          : selectedSnapshot.workloads !== null && workloads.length === 0 ? <p className="muted">{t("summary.noSessions")}</p> : null}
      </div>
    </aside>
  );
}
