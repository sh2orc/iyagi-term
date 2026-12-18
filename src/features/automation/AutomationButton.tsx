/** 실행·멈춤 수는 상시 보이고, 검토·보류·미확인 상태는 읽기 도구에도 알린다. */
import { useContext, useEffect, useId, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ControllerContext } from "../../app/controllerContext";
import { automationPageEvents, confirmPageNavigation } from "../../app/pageRoutes";
import { useI18n } from "../../i18n";
import { flashToast, useWorkbenchStore } from "../../store/workbenchStore";
import { RpcClientError } from "../daemon/client";
import { automationFailureCauseText, automationLoopStatus } from "./automationLoopStatus";
import { globalAutomationSummary } from "./automationSpec";
import { useAutomationStore, confirmProviderPause, readInitialProviders } from "./automationStore";
import "./automationBadge.css";

/** 루프 상태(AI 오류·자동 재시도·남은 호출) 문구 — 규칙 화면을 열지 않고 상단 바에서 읽는다. */
const loopLabels = {
  ko: {
    failure: (n: number) => `AI 오류 ${n}건`,
    retryAt: (time: string) => `약 ${time}에 다시 시도`,
    budget: (remaining: number, limit: number) => `AI 호출 ${remaining}/${limit} 남음`,
    errorShort: (n: number) => `오류 ${n}`,
    low: "곧 멈춤",
  },
  en: {
    failure: (n: number) => `${n} AI ${n === 1 ? "error" : "errors"}`,
    retryAt: (time: string) => `retries around ${time}`,
    budget: (remaining: number, limit: number) => `${remaining}/${limit} AI calls left`,
    errorShort: (n: number) => `${n} ${n === 1 ? "error" : "errors"}`,
    low: "pauses soon",
  },
};

export function AutomationButton(): JSX.Element {
  const { t, language } = useI18n();
  const copy = loopLabels[language];
  const countId = useId();
  const client = useContext(ControllerContext)?.hostManager?.local;
  const latestClient = useRef(client);
  latestClient.current = client;
  const providerRequest = useRef(false);
  const providerGeneration = useRef(0);
  const [providerBusy, setProviderBusy] = useState(false);
  useEffect(() => {
    if (!client?.automationProviders) return;
    const generation = ++providerGeneration.current;
    void readInitialProviders(client).then(report => {
      if (providerGeneration.current === generation && latestClient.current === client) {
        confirmProviderPause(report);
      }
    }).catch(() => {});
    return () => { providerGeneration.current += 1; };
  }, [client]);
  const summary = useAutomationStore(s => globalAutomationSummary(s.rules, s.pauseFailures.size));
  const running = summary.running;
  const providerPaused = useAutomationStore(s => s.providerPaused);
  // AI 오류가 났는지, 규칙이 스스로 다시 시도하는지, AI 호출 예산이 얼마나 남았는지.
  const loop = useAutomationStore(useShallow(s => automationLoopStatus(s.rules, Date.now())));
  // 규칙 상세의 호출 잔량 표시와 같은 기준으로 10% 이하에서 경고한다.
  const lowBudget = loop.budgetLimit !== null && loop.budgetRemaining !== null
    && loop.budgetRemaining * 10 <= loop.budgetLimit;
  const attention = summary.kind === "review" || summary.kind === "held" || summary.kind === "unconfirmed" || lowBudget;
  const hasStatus = providerPaused || summary.kind !== "none";
  const badgeKind = providerPaused && !attention ? "paused" : summary.kind;
  const description = [
    providerPaused ? t("automation.provider.paused") : null,
    running > 0 ? t("automation.runningCount", { n: running }) : null,
    summary.paused > 0 ? t("automation.pausedCount", { n: summary.paused }) : null,
    summary.attention > 0 ? t("automation.attentionCount", { n: summary.attention }) : null,
    summary.unconfirmed > 0 ? t("automation.list.pauseUnconfirmed", { n: summary.unconfirmed }) : null,
    loop.failures > 0 ? copy.failure(loop.failures) : null,
    loop.failures > 0 ? automationFailureCauseText(loop.cause, language) : null,
    loop.retryAtMs !== null ? copy.retryAt(new Date(loop.retryAtMs).toLocaleTimeString(language)) : null,
    loop.budgetRemaining !== null && loop.budgetLimit !== null ? copy.budget(loop.budgetRemaining, loop.budgetLimit) : null,
  ].filter(Boolean).join(" · ");
  const loopBadge = [loop.failures > 0 ? copy.errorShort(loop.failures) : "", lowBudget ? copy.low : ""].filter(Boolean).join(" · ");
  const toggleProviders = async () => {
    if (!client?.automationProviders || providerRequest.current) return;
    const action = providerPaused ? "resume" : "pause";
    const providers = client.automationProviders.bind(client);
    providerRequest.current = true;
    providerGeneration.current += 1;
    setProviderBusy(true);
    try {
      const current = await providers({ action: "read" });
      if (latestClient.current !== client) return;
      confirmProviderPause(current);
      // 다른 창에서 이미 같은 조작을 마쳤다면 표시만 갱신한다.
      if (current.paused !== providerPaused) return;
      const updated = await providers({ action, revision: current.revision });
      if (latestClient.current === client) confirmProviderPause(updated);
    } catch (cause) {
      const conflict = cause instanceof RpcClientError && cause.details?.reason_code === "provider_conflict";
      if (latestClient.current === client) flashToast(t(conflict ? "automation.provider.conflict" : "automation.provider.error"));
    } finally {
      providerRequest.current = false;
      setProviderBusy(false);
    }
  };

  return (
    <div className="automation-controls">
      <button
        type="button"
        aria-describedby={hasStatus ? countId : undefined}
        className={`automation-button icon-button${attention ? " attention" : ""}`}
        {...automationPageEvents}
        aria-label={t(attention ? "automation.openAttention" : "automation.open")}
        title={[t(attention ? "automation.openAttention" : "automation.openHint"), description].filter(Boolean).join("\n")}
        onClick={() => { if (confirmPageNavigation()) useWorkbenchStore.getState().openAutomation(); }}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="17 1 21 5 17 9" />
          <path d="M3 11V9a4 4 0 0 1 4-4h14" />
          <polyline points="7 23 3 19 7 15" />
          <path d="M21 13v2a4 4 0 0 1-4 4H3" />
        </svg>
      </button>
      {client?.automationProviders && (
        <button type="button" className="automation-global-toggle icon-button"
          aria-label={t(providerPaused ? "automation.provider.resume" : "automation.provider.pause")}
          title={`${t(providerPaused ? "automation.provider.resume" : "automation.provider.pause")}\n${t(providerPaused ? "automation.provider.resumeHint" : "automation.provider.hint")}`}
          aria-busy={providerBusy} disabled={providerBusy} onClick={() => void toggleProviders()}>
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            {providerPaused
              ? <path d="M8 5v14l11-7z" />
              : <><path d="M6 5h4v14H6z" /><path d="M14 5h4v14h-4z" /></>}
          </svg>
        </button>
      )}
      {hasStatus ? <span id={countId} hidden>{description}</span> : null}
      {hasStatus ? (
        <span
          className={`automation-global-badge state-${badgeKind}`}
          role={attention ? "status" : undefined}
          aria-live={attention ? "polite" : undefined}
          aria-atomic={attention ? "true" : undefined}
          title={description}
        >
          {providerPaused && !attention ? t("automation.provider.paused") : t(`automation.global.${summary.kind}`, { n: summary.n })}{loopBadge ? ` · ${loopBadge}` : ""}
        </span>
      ) : null}
    </div>
  );
}
