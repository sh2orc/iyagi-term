import { useEffect, useRef, useState } from "react";
import type { AutomationQuality } from "../../generated/AutomationQuality";
import type { AutomationQualityPage } from "../../generated/AutomationQualityPage";
import { useI18n } from "../../i18n";
import { auditText, feedbackOptions } from "./auditMask";
import type { DaemonClient } from "../daemon/client";

const pageSize = 20;
type Client = Pick<DaemonClient, "automationQuality">;

function QualityRow({ row, rank, showHistory }: {
  row: AutomationQuality; rank: number; showHistory: (id: string) => void;
}) {
  const { t } = useI18n();
  const reviewed = row.approved + row.rejected;
  const rates = [
    ["approval", row.approval_rate, row.approved, reviewed],
    ["rejection", row.rejection_rate, row.rejected, reviewed],
    ["failure", row.failure_rate, row.failed, row.failed + row.sent],
    ["falsePositive", row.false_positive_rate, row.false_positives, reviewed],
  ] as const;
  const reasons = {
    wrong_context: row.wrong_context, already_done: row.already_done,
    duplicate: row.duplicate_reports, unsafe: row.unsafe_reports,
  };
  const label = auditText(row.name || t("automation.title")) + " · " + row.rule_id.slice(-8);
  return (
    <li className="automation-quality-row">
      <header>
        <strong>{label}</strong>
        <span>{row.score == null ? t("automation.quality.unranked") : t("automation.quality.score", { rank, score: row.score })}</span>
      </header>
      <p>{t("automation.quality.count", { n: row.proposed, reviewed, unresolved: row.unresolved })}</p>
      <dl>
        {rates.map(([key, rate, count, total]) => (
          <div key={key}>
            <dt>{t(`automation.quality.${key}`)}</dt>
            <dd>{rate == null ? t("automation.quality.noData") : <>{rate}% <small>({count}/{total})</small></>}</dd>
          </div>
        ))}
      </dl>
      {!!row.false_positives && (
        <p>{t("automation.quality.reasons")} · {feedbackOptions.flatMap(reason =>
          reasons[reason] ? [t(`automation.feedback.${reason}`) + " " + reasons[reason]] : []).join(" · ")}</p>
      )}
      <p>{t("automation.quality.repeats", { n: row.duplicates, held: row.suppressed })}</p>
      <button type="button" aria-label={t("automation.quality.openRule", { name: label })}
        onClick={() => showHistory(row.rule_id)}>{t("automation.quality.open")}</button>
    </li>
  );
}

export function QualityPanel({ client, revision, showHistory }: {
  client: Client; revision: string; showHistory: (id: string) => void;
}) {
  const { t } = useI18n();
  const summary = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ client: Client; revision: string; offset: number; page?: AutomationQualityPage }>();
  useEffect(() => {
    if (!open || !client.automationQuality) return;
    let ignore = false;
    void client.automationQuality(offset, offset ? revision : undefined).then(page => {
      if (ignore) return;
      if (offset && !page.rows.length) { setOffset(0); return; }
      setResult({ client, revision, offset, page });
    }).catch(() => {
      if (!ignore) setResult({ client, revision, offset });
    });
    return () => { ignore = true; };
  }, [open, client, revision, offset, retry]);
  const active = result?.client === client && result.revision === revision && result.offset === offset ? result : null;
  const page = active?.page;
  const next = page ? offset + page.rows.length : 0;
  return (
    <details className="automation-quality" open={open} onToggle={e => {
      setOpen(e.currentTarget.open);
      if (!e.currentTarget.open) { setResult(undefined); setOffset(0); }
    }}>
      <summary ref={summary}>{t("automation.quality.title")}</summary>
      {open && <>
        <p>{t("automation.quality.scope")}</p>
        <details>
          <summary>{t("automation.quality.explain")}</summary>
          <p>{t("automation.quality.rates")}</p>
          <p>{t("automation.quality.formula")}</p>
          <p>{t("automation.quality.policy")}</p>
        </details>
        <div role="status" aria-atomic="true">{!active ? t("automation.history.archive.loading")
          : !page ? t("automation.quality.error") : !page.total ? t("automation.quality.empty")
          : t("automation.quality.range", { total: page.total, start: offset + 1, end: next })}</div>
        {page?.pending_save && <p role="alert">{t("automation.history.archive.pending")}</p>}
        {active && (!page || page.pending_save) && (
          <button type="button" onClick={() => {
            summary.current?.focus();
            setResult(undefined);
            setOffset(0);
            setRetry(n => n + 1);
          }}>
            {t("automation.quality.reload")}
          </button>
        )}
        {(result?.page?.total ?? 0) > pageSize && <nav aria-label={t("automation.quality.pages")}>
          <button type="button" aria-disabled={!page || !offset} onClick={() => { if (page && offset) setOffset(offset - pageSize); }}>{t("automation.history.prev")}</button>
          <button type="button" aria-disabled={!page || next >= page.total} onClick={() => { if (page && next < page.total) setOffset(next); }}>{t("automation.history.next")}</button>
        </nav>}
        {page && page.total > 0 && <ol role="list" aria-label={t("automation.quality.rank")} start={offset + 1}>
          {page.rows.map((row, index) => <QualityRow key={row.rule_id} row={row} rank={offset + index + 1} showHistory={showHistory} />)}
        </ol>}
      </>}
    </details>
  );
}
