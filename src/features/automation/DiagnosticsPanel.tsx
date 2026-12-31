import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AutomationDiagnostics } from "../../generated/AutomationDiagnostics";
import type { AutomationIncident } from "../../generated/AutomationIncident";
import type { AutomationFault } from "../../generated/AutomationFault";
import type { DaemonClient } from "../daemon/client";
import { useI18n } from "../../i18n";

type Trace = { trace?: (id: string) => void };
type Client = Pick<DaemonClient, "automationDiagnostics">;
const faults = ["request", "conflict", "storage", "authentication", "provider", "rate_limit",
  "timeout", "partial", "terminal", "internal"] as const satisfies readonly AutomationFault[];
const operations = ["writer", "delivery", "input", "history", "restore", "rule", "prune"];
const conditions = ["starting", "ready", "restore_failed", "stalled", "audit_blocked", "stopping"];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// Never render arbitrary strings supplied by a remote daemon, including errors.
function Incident({ entry, trace }: Trace & { entry: AutomationIncident }) {
  const { t, language } = useI18n();
  const fault = faults.includes(entry.fault) ? entry.fault : "internal";
  const operation = operations.includes(entry.operation) ? entry.operation : "rpc";
  const date = new Date(entry.at_ms);
  return (
    <li>
      <strong>{t(`automation.ops.fault.${fault}`)}</strong>
      <div>{t(`automation.ops.operation.${operation}`)}
        {Number.isFinite(date.getTime()) && <> · <time dateTime={date.toISOString()}>{date.toLocaleString(language)}</time></>}
        {Number.isFinite(entry.elapsed_ms) && <> · {entry.elapsed_ms} ms</>}
      </div>
      <p>{t(`automation.ops.action.${fault}`)}</p>
      {uuid.test(entry.correlation_id) && <>
        <div>{t("automation.ops.id")} <code>{entry.correlation_id}</code></div>
        {trace && ["delivery", "writer", "input"].includes(operation) && (
          <button type="button" onClick={() => trace(entry.correlation_id)}
            aria-label={t("automation.ops.trace") + " · " + entry.correlation_id}>
            {t("automation.ops.trace")}
          </button>
        )}
      </>}
    </li>
  );
}

const Report = memo(function Report({ report, trace }: Trace & { report: AutomationDiagnostics }) {
  const { t } = useI18n();
  const { metrics, health } = report;
  const ms = (value: number | null) => Number.isFinite(value) ? value + " ms" : t("automation.quality.noData");
  const condition = conditions.includes(health.condition) ? health.condition : "unknown";
  const counts = ["attempts", "in_flight", "sent", "held", "rejected", "failed",
    "rpc_calls", "rpc_rejected", "rpc_failed", "job_p95_ms", "rpc_p95_ms"] as const;
  return <>
    <p role="status" aria-atomic="true" className={health.ready ? undefined : "ops-warning"}>
      <strong>{t(health.live ? "automation.ops.live" : "automation.ops.inactive")} · {t(health.ready ? "automation.ops.ready" : "automation.ops.unready")}</strong>
      {" "}{t(`automation.ops.condition.${condition}`)}
    </p>
    <p>{t("automation.ops.tick", { age: ms(health.last_tick_age_ms), n: Math.floor(report.uptime_ms / 1000) })}</p>
    <dl>
      {counts.map(key => <div key={key}>
        <dt>{t(`automation.ops.metric.${key}`)}</dt>
        <dd>{key.endsWith("_ms") ? ms(metrics[key]) : Number.isFinite(metrics[key]) ? metrics[key] : "—"}</dd>
      </div>)}
    </dl>
    <p>{t("automation.ops.window")}</p>
    <h3>{t("automation.ops.recent")}</h3>
    <p>{t("automation.ops.privacy")}</p>
    {report.recent.length ? <ol role="list" aria-label={t("automation.ops.recent")}>
      {report.recent.slice(0, 20).map((entry, i) =>
        <Incident key={entry.correlation_id + i} entry={entry} trace={trace} />)}
    </ol> : <p>{t("automation.ops.empty")}</p>}
  </>;
});

export function DiagnosticsPanel({ client, trace }: Trace & { client: Client }) {
  const { t } = useI18n();
  // 상위 폼의 입력마다 추적 함수가 바뀌어도 같은 보고서를 다시 그리지 않는다.
  const traceRef = useRef(trace);
  useLayoutEffect(() => { traceRef.current = trace; }, [trace]);
  const openTrace = useCallback((id: string) => traceRef.current?.(id), []);
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<{ client: Client; report?: AutomationDiagnostics }>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const generation = useRef(0);
  const refresh = useCallback(async (mode: "manual" | "background") => {
    if (!client.automationDiagnostics || pending.current) return;
    pending.current = true;
    const id = ++generation.current;
    if (mode === "manual") setResult(undefined);
    setBusy(true);
    try {
      const report = await client.automationDiagnostics();
      if (generation.current === id) setResult({ client, report });
    } catch {
      if (generation.current === id) setResult({ client });
    } finally {
      if (generation.current === id) {
        pending.current = false;
        setBusy(false);
      }
    }
  }, [client]);
  useEffect(() => {
    if (!open) return;
    void refresh("background");
    const poll = window.setInterval(() => {
      if (!document.hidden) void refresh("background");
    }, 10000);
    return () => {
      generation.current++;
      pending.current = false;
      window.clearInterval(poll);
    };
  }, [open, refresh]);
  const active = result?.client === client ? result : undefined;
  return (
    <details className="automation-diagnostics" open={open}>
      <summary onClick={event => {
        // Browsers coalesce toggle events on rapid close/reopen. Commit each
        // activation so the old request is invalidated before refreshing.
        event.preventDefault();
        if (open) setResult(undefined);
        setOpen(!open);
      }}>{t("automation.ops.title")}</summary>
      {open && <>
        <button type="button" onClick={() => void refresh("manual")} aria-disabled={busy}>
          {t("automation.ops.refresh")}
        </button>
        {/* 실패한 뒤의 주기 재조회는 오류 안내를 그대로 둔다. 조회 중 문구로 바꾸면 10초마다 깜박이고 다시 낭독된다. */}
        {!active ? <p role="status">{t("automation.ops.loading")}</p>
          : active.report ? <Report report={active.report} trace={trace ? openTrace : undefined} />
          : <p role="alert">{t("automation.ops.error")}</p>}
      </>}
    </details>
  );
}
