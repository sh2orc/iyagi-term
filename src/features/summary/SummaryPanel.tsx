import { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { useController } from "../../app/controllerContext";
import { HostSelect } from "../hosts/HostSelect";
import type { HostClientManager } from "../bridge/hostClients";
import { normalizeHostId, scopedSessionKey } from "../bridge/hostKeys";
import type { SummaryConfig } from "../../generated/SummaryConfig";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { loadHostSummaries, useSummaryStore } from "./summaryStore";
import "./summary.css";

export function SummaryPanel({ manager }: { manager?: HostClientManager }): JSX.Element | null {
  const { t } = useI18n();
  const controller = useController();
  const hostId = useSummaryStore((state) => state.openHostId);
  const close = useSummaryStore((state) => state.close);
  const records = useSummaryStore((state) => state.records);
  const [workloads, setWorkloads] = useState<WorkloadSummary[]>([]);
  const [config, setConfig] = useState<SummaryConfig>({ enabled: false, interval_min: 10, max_calls_per_hour: 12 });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [configSaved, setConfigSaved] = useState(false);

  useEffect(() => {
    if (!hostId || !manager) return;
    let active = true;
    const client = manager.get(hostId);
    const load = async () => {
      try {
        const snapshot = await client.systemSnapshot();
        const current = snapshot.workloads.filter((workload) => workload.session_id);
        if (!active) return;
        setWorkloads(current);
        await loadHostSummaries(client, hostId, current.flatMap((workload) => workload.session_id ? [workload.session_id] : []));
        if (client.summaryConfigGet) setConfig(await client.summaryConfigGet());
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    return () => { active = false; };
  }, [hostId, manager]);

  useEffect(() => {
    if (!hostId || !manager) return;
    return manager.subscribe(() => {
      if (hostId !== "local" && !manager.has(hostId)) close();
    });
  }, [hostId, manager, close]);

  if (!hostId || !manager) return null;
  const client = manager.get(hostId);
  const run = async (key: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    setError(null);
    try { await action(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(null); }
  };
  const insert = (record: SummaryRecord) => run(`draft:${record.session_id}`, async () => {
    if (!record.suggested_input) return;
    const pane = Object.values(useWorkbenchStore.getState().panes).find((pane) =>
      pane.sessionId === record.session_id && normalizeHostId(pane.hostId) === normalizeHostId(hostId));
    if (!pane) throw new Error(t("summary.noPane"));
    if (!await controller.insertDraft(pane.leafId, record.suggested_input)) throw new Error(t("summary.insertFailed"));
  });

  return (
    <aside className="summary-panel" aria-label={t("summary.title")} onKeyDown={(event) => { if (event.key === "Escape") close(); }}>
      <header>
        <div><h2>{t("summary.title")}</h2><p>{t("summary.description")}</p></div>
        <button type="button" aria-label={t("summary.close")} onClick={close}>×</button>
      </header>
      <HostSelect manager={manager} value={hostId} onChange={useSummaryStore.getState().open} />
      {error ? <p role="alert">{error}</p> : null}
      <section className="summary-config">
        <h3>{t("summary.config")}</h3>
        <label><input type="checkbox" checked={config.enabled} onChange={(event) => setConfig({ ...config, enabled: event.target.checked })} />{t("summary.autoEnabled")}</label>
        <label>{t("summary.interval")}<input type="number" min={1} max={1440} value={config.interval_min} onChange={(event) => setConfig({ ...config, interval_min: Number(event.target.value) })} /></label>
        <label>{t("summary.maxCalls")}<input type="number" min={1} max={120} value={config.max_calls_per_hour} onChange={(event) => setConfig({ ...config, max_calls_per_hour: Number(event.target.value) })} /></label>
        <button type="button" disabled={busy !== null} onClick={() => void run("config", async () => {
          if (!client.summaryConfigSet) throw new Error(t("summary.unsupported"));
          setConfig(await client.summaryConfigSet(config));
          setConfigSaved(true);
        })}>{t("summary.saveConfig")}</button>
        {configSaved ? <small role="status">{t("summary.saved")}</small> : null}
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
              {record?.error ? <p role="status" className="summary-error">{record.error}</p> : null}
              <button type="button" disabled={busy !== null || !record?.enabled} onClick={() => void run(`run:${sessionId}`, async () => {
                if (!client.summaryRunNow) throw new Error(t("summary.unsupported"));
                const next = await client.summaryRunNow(sessionId);
                useSummaryStore.getState().upsert(hostId, next);
              })}>{t("summary.runNow")}</button>
              {record?.suggested_input ? (
                <div className="summary-draft">
                  <pre>{record.suggested_input}</pre>
                  {record.stale ? <p role="status">{t("summary.stale")}</p> : null}
                  <button type="button" disabled={busy !== null} onClick={() => void insert(record)}>{t("summary.insertDraft")}</button>
                </div>
              ) : null}
            </article>
          );
        })}
        {workloads.length === 0 ? <p className="muted">{t("summary.noSessions")}</p> : null}
      </div>
    </aside>
  );
}
