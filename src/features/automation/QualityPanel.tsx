import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AutomationQuality } from "../../generated/AutomationQuality";
import type { AutomationQualityPage } from "../../generated/AutomationQualityPage";
import { useI18n } from "../../i18n";
import { auditText, feedbackOptions } from "./auditMask";
import { useAutomationFocusRecovery } from "./useAutomationFocusRecovery";
import type { DaemonClient } from "../daemon/client";

const pageSize = 20;
type Client = Pick<DaemonClient, "automationQuality">;

const QualityRow = memo(function QualityRow({ row, rank, showHistory }: {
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
});

export function QualityPanel({ client, revision, showHistory, goToForm }: {
  client: Client; revision: string; showHistory: (id: string) => void;
  goToForm: () => void;
}) {
  const { t } = useI18n();
  const summary = useRef<HTMLElement>(null);
  // 검색 입력마다 부모의 기록 열기 함수가 바뀌어도 순위 행은 유지하고 클릭 시 최신 함수를 쓴다.
  const historyRef = useRef(showHistory);
  useLayoutEffect(() => { historyRef.current = showHistory; }, [showHistory]);
  const openHistory = useCallback((id: string) => historyRef.current(id), []);
  const reload = useRef<HTMLButtonElement>(null);
  const paginationFocus = useAutomationFocusRecovery(reload);
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState<{ client: Client; revision: string; pageRevision: string; offset: number }>();
  const offset = cursor?.offset ?? 0;
  // 순위가 상위 목록보다 먼저 갱신될 수 있다. 같은 연결과 목록에서 이동할 때는 표시한 순위의 버전을 이어 쓴다.
  const expected = cursor?.client === client && cursor.revision === revision ? cursor.pageRevision : revision;
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ client: Client; revision: string; offset: number; page?: AutomationQualityPage }>();
  useEffect(() => {
    if (!open || !client.automationQuality) return;
    let ignore = false;
    void client.automationQuality(offset, offset ? expected : undefined).then(page => {
      if (ignore) return;
      if (offset && !page.rows.length) { setCursor(undefined); return; }
      setResult({ client, revision, offset, page });
    }).catch(() => {
      if (!ignore) setResult({ client, revision, offset });
    });
    return () => { ignore = true; };
  }, [open, client, revision, offset, expected, retry]);
  // 새 기록이 생겨 순위를 다시 읽는 동안에도 보던 목록을 남긴다. 비우면 그 안의 키보드 초점과 읽던 위치를 잃는다.
  const active = result?.client === client && result.offset === offset ? result : null;
  // 다시 읽는 중에는 표시한 순위의 버전이 이미 지나 데몬이 다음 페이지를 거절한다.
  const current = active?.revision === revision;
  const page = active?.page;
  const next = page ? offset + page.rows.length : 0;
  const goTo = (target: number) => {
    if (!page || !current || target < 0 || target >= page.total) return;
    setCursor(target === 0 ? undefined : { client, revision, pageRevision: page.revision, offset: target });
  };
  const changeOpen = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) { setResult(undefined); setCursor(undefined); }
  };
  return (
    <details className="automation-quality" open={open} onToggle={e => changeOpen(e.currentTarget.open)}>
      <summary ref={summary} onClick={event => {
        // 빠르게 닫고 다시 열면 브라우저가 toggle을 합치므로 닫을 때 바로 이전 조회를 무효화한다.
        event.preventDefault();
        changeOpen(!open);
      }}>{t("automation.quality.title")}</summary>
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
        {page?.total === 0 && (
          <button type="button" onClick={goToForm}>{t("automation.list.goToForm")}</button>
        )}
        {page?.pending_save && <p role="alert">{t("automation.history.archive.pending")}</p>}
        {active && (!page || page.pending_save) && (
          <button ref={reload} type="button" onClick={() => {
            summary.current?.focus();
            setResult(undefined);
            setCursor(undefined);
            setRetry(n => n + 1);
          }}>
            {t("automation.quality.reload")}
          </button>
        )}
        {(result?.page?.total ?? 0) > pageSize && <nav {...paginationFocus} aria-label={t("automation.quality.pages")}>
          <button type="button" aria-disabled={!page || !current || !offset} onClick={() => goTo(offset - pageSize)}>{t("automation.history.prev")}</button>
          <button type="button" aria-disabled={!page || !current || next >= page.total} onClick={() => goTo(next)}>{t("automation.history.next")}</button>
        </nav>}
        {page && page.total > 0 && <ol role="list" aria-label={t("automation.quality.rank")} start={offset + 1}>
          {page.rows.map((row, index) => <QualityRow key={row.rule_id} row={row} rank={offset + index + 1} showHistory={openHistory} />)}
        </ol>}
      </>}
    </details>
  );
}
