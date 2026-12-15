import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { useI18n, type Language } from "../../i18n";
import { ControllerContext } from "../../app/controllerContext";
import { cyclePanelTab } from "../../app/dialogFocus";
import { useSurfaceFocus } from "../../app/focusTerminal";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { isTauri } from "../bridge/ipc";
import { formatDuration } from "../schedule/scheduleText";
import { useNow } from "../terminal/lastOutput";
import { refreshSubscriptionUsage, SUBSCRIPTION_REFRESH_EVENT } from "./client";
import type { ProviderUsage, UsageWindow } from "./types";
import { quotaGauges, type QuotaGauge } from "./quotaGauges";
import { autoRefreshAllowed, SUBSCRIPTION_MIN_GAP_MS, SUBSCRIPTION_POLL_MS } from "./autoRefresh";

/** 남은 비율이 이 값 이하이면 게이지를 빨갛게 — 상태 바 CPU/RAM/Disk의 80% 사용 기준과 같은 선. */
const LOW_REMAINING_PERCENT = 20;

/** 공급자 이름과 잔여율을 한 막대 위에 겹쳐 표시한다. */
export function QuotaGauges({ gauges }: { gauges: QuotaGauge[] }): JSX.Element {
  return (
    <>
      {gauges.map((gauge) => (
        <span key={`${gauge.provider}:${gauge.name}`} className={`strip-quota${gauge.remaining <= LOW_REMAINING_PERCENT ? " strip-quota-low" : ""}`}>
          <span className="strip-label">{gauge.name}</span>
          <span className="strip-quota-bar" aria-hidden="true">
            <span className="strip-quota-fill" style={{ width: `${gauge.remaining}%` }} />
          </span>
          <span className="strip-quota-value">{gauge.remaining}%</span>
        </span>
      ))}
    </>
  );
}

export function SubscriptionUsageIndicator(): JSX.Element {
  const { language, t } = useI18n();
  const [providers, setProviders] = useState<ProviderUsage[]>([]);
  const [gaugeNow, setGaugeNow] = useState(Date.now);
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLElement>(null);
  // 마우스로 열면 초점이 팝오버 안으로(Esc로 바로 닫고 Tab으로 오가게 — pane ⋯ 메뉴와 같다),
  // 닫혀 초점이 사라지면 키보드로 연 경우 이 단추로, 아니면 보고 있는 터미널로 돌려간다.
  // macOS WebKit에서도 Tab으로 오가도록 트리거와 새로고침 버튼에 tabIndex를 명시한다.
  const controller = useContext(ControllerContext);
  useSurfaceFocus(open, controller, button, popover);
  const refreshSequence = useRef(0);
  /** 마지막 갱신(수동·자동) 시작 시각 — 자동 갱신의 최소 간격 판단에 쓴다. */
  const lastRefreshAt = useRef<number | null>(null);

  /** `force`: 사용자가 명시적으로 요청한 갱신 — 브리지의 결과 캐시를 건너뛴다. */
  const refresh = useCallback(async (force = false) => {
    if (!isTauri()) return;
    lastRefreshAt.current = Date.now();
    const sequence = ++refreshSequence.current;
    setLoading(true);
    try {
      const result = await refreshSubscriptionUsage({ force });
      if (sequence !== refreshSequence.current) return;
      setProviders(result);
      setGaugeNow(Date.now());
      setFailed(false);
    } catch {
      if (sequence !== refreshSequence.current) return;
      setFailed(true);
    } finally {
      if (sequence === refreshSequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    // 자동 갱신(첫 갱신·5분 주기·창 복귀)은 autoRefreshAllowed를 거친다: 트레이에
    // 숨어 있거나 메모리 압력이 높으면 CLI를 띄우지 않고, 마지막 갱신 뒤 1분이
    // 지나지 않았으면 건너뛴다. 압력을 아직 모르면(첫 샘플 전) 막지 않는다.
    const auto = (minGapMs: number) => {
      const allowed = autoRefreshAllowed({
        now: Date.now(),
        lastRefreshAt: lastRefreshAt.current,
        hidden: typeof document !== "undefined" && document.hidden,
        pressure: useWorkbenchStore.getState().host?.pressure ?? null,
        minGapMs,
      });
      if (allowed) void refresh();
    };
    auto(0);
    const timer = window.setInterval(() => auto(SUBSCRIPTION_MIN_GAP_MS), SUBSCRIPTION_POLL_MS);
    // 다시 보이면 갱신하되, 잠깐 다른 앱을 봤다 돌아온 것이면(1분 미만) 그대로 둔다.
    const onVisibility = () => auto(SUBSCRIPTION_MIN_GAP_MS);
    // 설정 변경 등 명시적 요청은 조건 없이, 캐시도 건너뛰고 곧바로 갱신한다
    // (팝오버 버튼과 같다).
    const onRefresh = () => void refresh(true);
    window.addEventListener(SUBSCRIPTION_REFRESH_EVENT, onRefresh);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener(SUBSCRIPTION_REFRESH_EVENT, onRefresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        useWorkbenchStore.getState().modal) return;
      if (event.target !== document && event.target !== document.body && !root.current?.contains(event.target as Node)) return;
      event.preventDefault();
      setOpen(false);
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // 다른 한도의 소진 때문에 0%로 표시된 잔여율은 초기화 시각에 다시 계산한다.
  // 공급자를 재조회하지 않고 가장 가까운 초기화에만 타이머 하나를 둔다.
  useEffect(() => {
    let nextReset = Infinity;
    for (const provider of providers) {
      if (provider.status !== "ready") continue;
      for (const limit of provider.windows) {
        if (limit.remainingPercent > 0 || limit.resetsAt === null) continue;
        const reset = limit.resetsAt * 1000;
        if (reset > gaugeNow) nextReset = Math.min(nextReset, reset);
      }
    }
    if (!Number.isFinite(nextReset)) return;
    const delay = Math.min(2_147_483_647, Math.max(0, Math.ceil(nextReset - Date.now())));
    const timer = window.setTimeout(() => setGaugeNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [providers, gaugeNow]);
  const gauges = useMemo(() => quotaGauges(providers, gaugeNow), [providers, gaugeNow]);
  const unavailable = providers.filter((provider) => !gauges.some((gauge) => gauge.provider === provider.provider));
  const unavailableLabel = (provider: ProviderUsage) => t(
    provider.status === "notConfigured" || provider.reasonCode === "not_configured"
      ? "monitor.quota.needsSetup"
      : provider.status === "error" ? "monitor.quota.queryFailed" : "monitor.quota.noQuota",
  );
  const summary = failed ? t("monitor.quota.refreshFailed") : [
    ...gauges.map((gauge) => `${gauge.name} ${gauge.remaining}%`),
    ...unavailable.map((provider) => `${provider.displayName} ${unavailableLabel(provider)}`),
  ].join(" · ");

  return (
    <div className="strip-subscriptions" ref={root} onKeyDown={open ? cyclePanelTab : undefined}>
      <button
        ref={button}
        type="button"
        tabIndex={0}
        className="strip-subscription-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={summary || undefined}
        title={summary || undefined}
        onClick={() => setOpen((value) => !value)}
        // 마우스로 눌러도 초점을 가져가지 않는다(표시줄의 다른 단추·벨과 같은 규칙).
        onMouseDown={(event) => event.preventDefault()}
      >
        {failed ? t("monitor.quota.queryFailed") : providers.length > 0 ? (
          <>
            <QuotaGauges gauges={gauges} />
            {unavailable.map((provider) => (
              <span key={provider.provider} className="strip-quota strip-quota-unavailable"
                title={`${provider.displayName} · ${unavailableLabel(provider)}\n${reasonText(provider.reasonCode ?? "no_data", t)}`}>
                <span className="strip-label">{provider.displayName}</span>
                <span>{provider.status === "error" ? "!" : "—"}</span>
              </span>
            ))}
          </>
        ) : t(loading ? "monitor.quota.loading" : "monitor.quota.empty")}
      </button>
      {open ? (
        <section ref={popover} id={panelId} className="subscription-popover" role="dialog" aria-labelledby={panelId + "-title"} aria-keyshortcuts="Escape">
          <header>
            <strong id={panelId + "-title"}>{t("monitor.quota.title")}</strong>
            {/* aria-disabled, not disabled: opened by mouse mid-refresh, a disabled first button leaves focus in the terminal (Esc goes to xterm). */}
            <button type="button" tabIndex={0} aria-disabled={loading || undefined} onClick={() => { if (!loading) void refresh(true); }}>
              {loading ? t("monitor.quota.loading") : t("monitor.quota.refresh")}
            </button>
          </header>
          {failed ? <p className="setting-error">{t("monitor.quota.refreshFailed")}</p> : null}
          {providers.length === 0 && !failed ? (
            <p className="muted">{t(!isTauri() ? "monitor.quota.desktopOnly" : loading ? "monitor.quota.loading" : "monitor.quota.reason.no_data")}</p>
          ) : null}
          {providers.map((provider) => (
            <article className="subscription-provider" key={provider.provider}>
              <div className="subscription-provider-title">
                <strong>{provider.displayName}</strong>
                {provider.plan ? <span>{provider.plan}</span> : null}
              </div>
              {provider.status === "ready" ? provider.windows.map((window) => (
                <QuotaWindow key={window.id} provider={provider.displayName} window={window} />
              )) : null}
              {provider.status !== "ready" || provider.reasonCode === "kimi_login_stale" ? (
                <p className="muted">{reasonText(provider.reasonCode, t)}</p>
              ) : null}
              {provider.observedAt ? (
                <small>{t("monitor.quota.updated", { time: formatTime(provider.observedAt, language) })}</small>
              ) : null}
            </article>
          ))}
        </section>
      ) : null}
    </div>
  );
}

function QuotaWindow({ provider, window }: { provider: string; window: UsageWindow }): JSX.Element {
  const { language, t } = useI18n();
  return (
    <div className="subscription-window">
      <div>
        <span>{window.label}</span>
        <strong>{t("monitor.quota.usedRemaining", {
          used: Math.round(window.usedPercent),
          remaining: Math.round(window.remainingPercent),
        })}</strong>
      </div>
      <progress max={100} value={window.remainingPercent} aria-label={t("monitor.quota.remainingAria", { provider, window: window.label })} />
      {window.used !== null && window.limit !== null ? (
        <small>{t("monitor.quota.count", { used: formatCount(window.used), limit: formatCount(window.limit) })}</small>
      ) : null}
      {window.resetsAt ? (
        <small>
          <time dateTime={new Date(window.resetsAt * 1000).toISOString()}>
            {t("monitor.quota.resets", { time: formatTime(ceilMinute(window.resetsAt), language) })}
          </time>
          {" · "}<ResetCountdown resetsAt={window.resetsAt} />
        </small>
      ) : null}
    </div>
  );
}

function ResetCountdown({ resetsAt }: { resetsAt: number }): JSX.Element {
  const { t } = useI18n();
  const now = useNow();
  const minutes = Math.ceil((resetsAt * 1000 - now) / 60_000);
  if (minutes <= 0) return <>{t("monitor.quota.resetDue")}</>;

  const minutesPerDay = 24 * 60;
  const days = Math.floor(minutes / minutesPerDay);
  const rest = minutes % minutesPerDay;
  const duration = [
    days > 0 ? t("monitor.quota.durationDays", { days }) : "",
    rest > 0 ? formatDuration(rest * 60_000, t) : "",
  ].filter(Boolean).join(" ");
  return <>{t("monitor.quota.timeRemaining", { duration })}</>;
}

/** 마감 시각은 분 단위로 올린다 — 공급자의 resets_at은 16:59:59.99처럼 분
 * 끝에서 돌아가고 claude.ai·Codex 대시보드는 17:00으로 올려 보여준다. 이미
 * 분 경계면 그대로다. 관측 시각(observedAt)에는 쓰지 않는다. */
export function ceilMinute(epochSeconds: number): number {
  return Math.ceil(epochSeconds / 60) * 60;
}

function formatTime(epochSeconds: number, language: Language): string {
  return new Intl.DateTimeFormat(language, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
    .format(new Date(epochSeconds * 1000));
}

function formatCount(value: number): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value);
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

function reasonText(reason: string | null, t: Translate): string {
  const known = new Set([
    "cli_not_found", "subscription_login_required", "integration_required", "not_configured",
    "auth_failed", "no_data", "network_error", "timeout", "credential_store_error",
    "api_key_invalid", "provider_error", "response_invalid", "client_error", "cli_start_failed", "protocol_error",
    "kimi_login_stale", "kimi_key_rejected",
  ]);
  return t(`monitor.quota.reason.${known.has(reason ?? "") ? reason : "unavailable"}`);
}
