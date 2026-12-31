import { useCallback, useMemo, useRef, useState } from "react";
import type { AutomationRolloutPlan as Plan } from "../../generated/AutomationRolloutPlan";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationVersions as Book } from "../../generated/AutomationVersions";
import { useI18n } from "../../i18n";
import { DecisionReport, PolicyFields } from "./AutomaticRollout";
import { defaultPolicy, validPolicy } from "./rolloutPolicy";
import { policySummary } from "./executionSafety";
import { auditText } from "./auditMask";

export function RolloutEditor({ targets, rule, labelFor, busy, start }: {
  targets: string[]; rule?: AutomationRule; labelFor: (id: string) => string; busy: boolean; start: (plan: Plan) => void;
}) {
  const { t } = useI18n();
  const [plan, setPlan] = useState<Plan>({ sessions: [], observe_seconds: 300, max_errors: 1, max_rejections: 1 });
  const [savedPolicy, setSavedPolicy] = useState(defaultPolicy);
  const [confirmed, confirm] = useState(false);
  const change = useCallback((patch: Partial<Plan>) => {
    setPlan(current => ({ ...current, ...patch }));
    confirm(false);
  }, []);
  const limit = Math.min(3, targets.length - 1);
  const { sessions } = plan;
  const targetRows = useMemo(() => targets.map(id => <label key={id}>
      <input type="checkbox" checked={sessions.includes(id)}
        disabled={sessions.length >= limit && !sessions.includes(id)}
        onChange={e => change({ sessions: e.target.checked ? [...sessions, id] : sessions.filter(s => s !== id) })} />
      {auditText(labelFor(id))} · {auditText(id).slice(-8)}
    </label>), [targets, sessions, limit, change, labelFor]);
  const cap = rule?.spec.writer?.continuous ? null : rule?.spec.max_fires;
  const remaining = (candidate: boolean) => rule?.targets.reduce((total, target) =>
    target.phase !== "done" && plan.sessions.includes(target.session_id) === candidate
      ? total + Math.max(0, (cap ?? 0) - target.fires) : total, 0) ?? 0;
  const bounds = { observe_seconds: 86400, max_errors: 20, max_rejections: 20 };
  const keys = Object.keys(bounds) as (keyof typeof bounds)[];
  const inRange = (key: keyof typeof bounds) => Number.isInteger(plan[key]) && plan[key] >= 1 && plan[key] <= bounds[key];
  const valid = (!plan.auto || validPolicy(plan.auto)) && plan.sessions.length > 0 && plan.sessions.length <= limit && plan.sessions.every(id => targets.includes(id)) &&
    keys.every(inRange);
  return <fieldset disabled={busy}>
    <legend>{t("automation.roll.plan")}</legend>
    <p>{t("automation.roll.scope", { n: limit })}</p>
    {targetRows}
    {keys.map(key => <label key={key}>{t(`automation.roll.${key}`)}
      <input type="number" min={1} max={bounds[key]} step={1} value={plan[key] || ""}
        aria-describedby="automation-rollout-limits" aria-invalid={!inRange(key) || undefined}
        onChange={e => change({ [key]: Number(e.target.value) })} />
    </label>)}
    <p id="automation-rollout-limits">{t("automation.roll.limits")}</p>
    <label><input type="checkbox" checked={!!plan.auto}
      onChange={event => {
        if (plan.auto) setSavedPolicy(plan.auto);
        change({ auto: event.target.checked ? savedPolicy : undefined });
      }} />
      {t("automation.auto.enable")}</label>
    {plan.auto && <PolicyFields policy={plan.auto} change={auto => change({auto})} />}
    {plan.auto && cap != null && plan.sessions.length > 0 &&
      Math.min(remaining(true), remaining(false)) < plan.auto.min_samples &&
      <p aria-live="polite">{t("automation.auto.capacity", { candidate: remaining(true), control: remaining(false) })}</p>}
    <label><input type="checkbox" disabled={!valid} checked={confirmed && valid}
      onChange={e => confirm(e.target.checked)} />{t(plan.auto ? "automation.auto.confirm" : "automation.roll.confirm")}</label>
    <button type="button" className="primary" disabled={!valid || !confirmed}
      onClick={() => { confirm(false); start(plan); }}>{t("automation.roll.start")}</button>
  </fieldset>;
}

export function RolloutStatus({ book, labelFor, busy, run, paused }: {
  book: Book; paused: boolean; labelFor: (id: string) => string; busy: boolean; run: (action: "stop" | "promote" | "revert") => void;
}) {
  const { t, language } = useI18n();
  const [confirm, setConfirm] = useState<"promote" | "revert">();
  const origin = useRef<HTMLButtonElement | null>(null);
  const ask = (action: "promote" | "revert", button: HTMLButtonElement) => {
    origin.current = button;
    setConfirm(action);
  };
  const cancel = () => {
    setConfirm(undefined);
    origin.current?.focus();
  };
  const pilot = book.rollout!;
  const { phase, plan, stop_reason: reason } = pilot;
  const observing = phase === "observing";
  const decision = book.history.find(item => item.version === pilot.candidate)?.decision;
  const stopReason = reason && ["manual", "restart", "errors", "rejections"].includes(reason)
    ? t(`automation.roll.${reason}`) : "";
  // 서머타임 종료로 현지 시각이 반복될 수 있어 각 시점의 UTC 오프셋을 함께 표시한다.
  const formatTime = (ms: number) => new Date(ms).toLocaleString(language, { timeZoneName: "longOffset" });
  const deadline = pilot.started_at_ms + plan.observe_seconds * 1000;
  // 누르고 있는 Enter의 반복은 받지 않는다: 확인을 연 Enter가 초점을 받은 취소를 누르고, 초점이 돌아온 단추가 확인을 다시 열었다.
  return <section className="automation-rollout" aria-label={t("automation.roll.title")}
    onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}>
    <h3>{t("automation.roll.title")} · v{pilot.stable} → v{pilot.candidate}</h3>
    <p aria-live="polite" aria-atomic="true">
      <strong>{t(`automation.roll.${phase}`)}</strong> {stopReason}
      {observing && paused && t("automation.roll.paused")}
      {observing && !plan.auto && (pilot.ready ? t("automation.roll.ready") : t("automation.roll.wait", { time: formatTime(deadline) }))}
    </p>
    {book.candidate_policy && <p>v{pilot.candidate} · {auditText(book.candidate_policy.model)}
      {" · "}{/[@?#]/.test(book.candidate_policy.base_url) ? "[redacted]" : auditText(book.candidate_policy.base_url)}
      {" · "}{t(`automation.ver.value.${book.candidate_policy.threshold}`)}</p>}
    {book.candidate_policy?.safety && <p>{policySummary(book.candidate_policy.safety, t)}</p>}
    <p>{t("automation.roll.cohort")} · {plan.sessions.map(id => auditText(labelFor(id)) + " · " + auditText(id).slice(-8)).join(", ")}</p>
    <p>{t("automation.roll.changed", { time: formatTime(pilot.changed_at_ms) })}</p>
    <p>{t("automation.roll.guard", { errors: plan.max_errors, rejects: plan.max_rejections, seconds: plan.observe_seconds })}</p>
    {observing && <button type="button" disabled={busy} onClick={() => run("stop")}>{t("automation.roll.stop")}</button>}
    {decision && <DecisionReport live={observing} decision={decision} />}
    {phase !== "rolled_back" && !book.draft && <>
      <p>{t("automation.roll.recovery", { n: pilot.stable })}</p>
      {observing && !plan.auto && <button type="button" disabled={busy || !pilot.ready} onClick={event => ask("promote", event.currentTarget)}>
        {t("automation.roll.promote")}</button>}
      <button type="button" disabled={busy} onClick={event => ask("revert", event.currentTarget)}>
        {t("automation.roll.revert", { n: pilot.stable })}</button>
      {confirm && <div role="group" aria-label={t("automation.roll.confirmChange")} onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) cancel();
      }}>
        <button autoFocus type="button" aria-keyshortcuts="Escape" onClick={cancel}>{t("automation.roll.cancel")}</button>
        <button type="button" disabled={busy || (confirm === "promote" && !pilot.ready)}
          onClick={() => { setConfirm(undefined); run(confirm); }}>{t(`automation.roll.accept_${confirm}`)}</button>
      </div>}
    </>}
  </section>;
}

export function VersionMetrics({ book }: { book: Book }) {
  const { t, language } = useI18n();
  if (!book.metrics?.length) return null;
  const percent = new Intl.NumberFormat(language, { style: "percent", maximumFractionDigits: 1 });
  return <>
    <table className="version-metrics">
      <caption>{t("automation.roll.compare")}</caption>
      <thead><tr>{["number", "executed", "failed", "approval"].map(key =>
        <th key={key} scope="col">{t(`automation.roll.${key}`)}</th>)}</tr></thead>
      <tbody>{book.metrics.map(m => {
        const decisions = m.approved + m.rejected;
        return <tr key={m.version}>
          <th scope="row">v{m.version}</th>
          <td>{m.executed}</td><td>{m.errors}</td>
          <td>{decisions ? percent.format(m.approved / decisions) : "—"} ({m.approved}/{decisions})</td>
        </tr>;
      })}</tbody>
    </table>
    <p>{t("automation.roll.metricHint")}</p>
  </>;
}
