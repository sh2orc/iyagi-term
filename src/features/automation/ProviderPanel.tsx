import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createStore, type StoreApi } from "zustand";
import { shallow } from "zustand/shallow";
import type { AutomationProviderMetrics as Metrics } from "../../generated/AutomationProviderMetrics";
import type { AutomationProviderOutcome as Outcome } from "../../generated/AutomationProviderOutcome";
import type { AutomationProviderReport as Report } from "../../generated/AutomationProviderReport";
import type { AutomationProviderRequest as Request } from "../../generated/AutomationProviderRequest";
import { useI18n } from "../../i18n";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { auditText } from "./auditMask";
import { automationConnectionGuard, type AutomationListClient } from "./automationStore";

const outcomes: Outcome[] = ["started", "success", "timeout", "unavailable", "rate_limit", "authentication",
  "rejected", "invalid_response", "circuit_open", "cancelled", "paused", "resumed"];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const providerId = (id: string | null) => id && /^[a-f0-9]{16}$/.test(id) ? id : "—";
const number = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const outcomeKey = (value: Outcome | null) =>
  "automation.provider." + (value && outcomes.includes(value) ? value : "unknown");

function Provider({ row }: { row: Metrics }) {
  const { t, language } = useI18n();
  const until = number(row.open_until_ms ?? 0);
  const open = until > Date.now();
  const label = typeof row.label === "string" && !/[@?#\r\n]/.test(row.label) ? auditText(row.label) : "[redacted]";
  const state = open ? "circuit_open" : row.in_flight ? "busy" : until ? "probe" : row.last_outcome;
  const noData = t("automation.quality.noData");
  const count = number(row.requests);
  const values = {
    requests: count, errors: number(row.errors),
    latency: count ? Math.round(number(row.elapsed_ms) / count) + " ms" : noData,
    tokens: row.token_samples ? number(row.input_tokens) + " / " + number(row.output_tokens) : noData,
    cost: row.cost_samples ? "$" + (number(row.cost_microusd) / 1e6).toFixed(6) : noData,
  };
  return <article>
    <h4>{label} · <code>{providerId(row.provider_id)}</code></h4>
    <p className={open ? "ops-warning" : undefined}>
      <strong>{t(state === "probe" || state === "busy" ? "automation.provider." + state : outcomeKey(state))}</strong>
      {open && " · " + t("automation.provider.until", { time: new Date(until).toLocaleString(language) })}
    </p>
    {row.last_outcome && row.last_outcome !== "success" && !open &&
      <p>{t("automation.ops.action." + (["authentication", "rate_limit"].includes(row.last_outcome) ? row.last_outcome : "provider"))}</p>}
    <dl>{Object.entries(values).map(([key, value]) => <div key={key}>
      <dt>{t("automation.provider." + key)}</dt><dd>{value}</dd>
    </div>)}</dl>
    <p>{t("automation.provider.samples", { tokens: number(row.token_samples), cost: number(row.cost_samples) })}</p>
  </article>;
}

// 화면을 닫은 뒤 실패한 일시정지·재개는 연결별로 마지막 하나만 메모리에 둔다.
// 이미 다시 열린 패널이든 다음에 여는 패널이든, 열려 있는 패널이 넘겨받아 알린다.
type MissedFailure = { client: object; action: "pause" | "resume"; conflict: boolean };
const missedFailures = new WeakMap<object, StoreApi<MissedFailure | null>>();
function missedFailureFor(client: object) {
  let store = missedFailures.get(client);
  if (!store) missedFailures.set(client, store = createStore<MissedFailure | null>(() => null));
  return store;
}

export function ProviderPanel({ client, onPause, trace }: { trace?: (id: string) => void; client: Pick<DaemonClient, "automationProviders">; onPause: (paused: boolean, revision: number) => void }) {
  const { t, language } = useI18n();
  const [view, setView] = useState<{ client: typeof client; report?: Report; error?: boolean; conflict?: boolean }>();
  const [missed, setMissed] = useState<MissedFailure>();
  useEffect(() => {
    const store = missedFailureFor(client);
    const take = () => {
      const failure = store.getState();
      if (!failure) return;
      store.setState(null, true);
      setMissed(failure);
    };
    take();
    return store.subscribe(take);
  }, [client]);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const sequence = useRef(0);
  const pending = useRef(false);
  const load = useCallback(async (request: Request) => {
    if (pending.current || !client.automationProviders) return;
    const id = ++sequence.current;
    const sameConnection = automationConnectionGuard(client as AutomationListClient);
    if (request.action !== "read") setMissed(undefined);
    pending.current = true;
    setBusy(true);
    try {
      const report = await client.automationProviders(request);
      if (sequence.current === id) {
        setView(previous => {
          // 폴링 응답의 통계만 바뀌면 펼쳐 둔 요청 기록은 그대로 사용한다.
          const recent = previous?.client === client ? previous.report?.recent : undefined;
          if (recent && recent.length === report.recent.length &&
              recent.every((event, index) => shallow(event, report.recent[index]))) {
            return { client, report: { ...report, recent } };
          }
          return { client, report };
        });
        onPause(report.paused, report.revision);
      } else if (request.action !== "read" && sameConnection()) {
        // 응답 전에 화면을 닫아도 데몬이 받아들인 일시정지·재개는 상단 막대의 전체 상태에 남긴다.
        onPause(report.paused, report.revision);
      }
    } catch (cause) {
      const conflict = cause instanceof RpcClientError && cause.details?.reason_code === "provider_conflict";
      if (sequence.current === id) setView(previous => ({
        client, error: true, conflict,
        report: request.action === "read" && previous?.client === client ? previous.report : undefined,
      }));
      else if (request.action !== "read" && sameConnection()) {
        missedFailureFor(client).setState({ client, action: request.action, conflict }, true);
      }
    } finally {
      if (sequence.current === id) {
        pending.current = false;
        setBusy(false);
      }
    }
  }, [client, onPause]);
  useEffect(() => {
    void load({ action: "read" });
    const timer = window.setInterval(() => {
      if (!document.hidden) void load({ action: "read" });
    }, 10000);
    return () => {
      sequence.current++;
      pending.current = false;
      window.clearInterval(timer);
    };
  }, [load, onPause]);
  const current = view?.client === client ? view : undefined;
  // 조회 실패 시 요청 기록은 유지하되 이전 상태로 일시정지·재개하지 않는다.
  const report = current?.error ? undefined : current?.report;
  const recent = current?.report?.recent;
  const canTrace = Boolean(trace);
  const traceRef = useRef(trace);
  useLayoutEffect(() => { traceRef.current = trace; }, [trace]);
  const history = useMemo(() => open && recent && (
    <ol role="list" tabIndex={recent.length ? 0 : -1} aria-label={t("automation.provider.history")}>
      {recent.slice(0, 100).map((event, i) => <li key={i}>
        <strong>{t(outcomeKey(event.outcome))}</strong> · {new Date(number(event.at_ms)).toLocaleString(language)}
        {event.provider_id && <>
          <div>{t(event.fallback ? "automation.provider.secondary" : "automation.provider.primary")}
            {" · "}{providerId(event.provider_id)} · #{number(event.attempt)} · {number(event.elapsed_ms)} ms</div>
          {uuid.test(event.request_id) && <div>{t("automation.provider.id")} <code>{event.request_id}</code></div>}
        </>}
        {uuid.test(event.correlation_id) && <div>{t("automation.ops.id")} <code>{event.correlation_id}</code></div>}
        {canTrace && event.provider_id && uuid.test(event.correlation_id) && <button type="button"
          aria-label={t("automation.ops.trace") + " · " + event.correlation_id}
          onClick={() => traceRef.current?.(event.correlation_id)}>{t("automation.ops.trace")}</button>}
      </li>)}
    </ol>
  ), [open, recent, language, t, canTrace]);
  return <section className="automation-providers" aria-label={t("automation.provider.title")}>
    <div className="provider-controls">
      <span aria-live="polite" aria-atomic="true" aria-busy={busy}>
        {report ? <>
          {t(report.paused ? "automation.provider.paused" : "automation.provider.running")}
          {busy && <> · {t("automation.provider.busy")}</>}
        </> : !current?.error && t("automation.ops.loading")}
      </span>
      <button type="button" onKeyDown={e => { if (e.repeat && e.key === "Enter") e.preventDefault(); }}
        aria-disabled={busy || !report} aria-busy={busy} aria-describedby="provider-control-hint"
        onClick={() => report && void load({ action: report.paused ? "resume" : "pause", revision: report.revision })}>
        {t(report?.paused ? "automation.provider.resume" : "automation.provider.pause")}
      </button>
    </div>
    <p id="provider-control-hint">{t(report?.paused ? "automation.provider.resumeHint" : "automation.provider.hint")}</p>
    {current?.error && <p id="provider-status-error" role="alert">{t(current.conflict ? "automation.provider.conflict" : "automation.provider.error")}</p>}
    {missed?.client === client && <p id="provider-missed-error" role="alert">
      {t("automation.provider." + missed.action)} · {t(missed.conflict ? "automation.provider.conflict" : "automation.provider.error")}
    </p>}
    <button type="button" aria-disabled={busy}
      aria-describedby={[current?.error && "provider-status-error", missed?.client === client && "provider-missed-error"].filter(Boolean).join(" ") || undefined}
      onClick={() => void load({ action: "read" })}>
      {t("automation.provider.refresh")}
    </button>
    <details open={open} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>{t("automation.provider.title")}</summary>
      {open && report && <>
        <p>{t("automation.provider.policy")}</p>
        {!report.providers.length && <p>{t("automation.provider.empty")}</p>}
        {report.providers.map(row => <Provider key={row.provider_id} row={row} />)}
      </>}
      {open && recent && <>
        <h3>{t("automation.provider.history")}</h3>
        {history}
      </>}
    </details>
  </section>;
}
