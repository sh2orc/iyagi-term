import { useMemo } from "react";
import type { Run } from "../../generated/Run";
import { useI18n } from "./resultI18n";
import { microsToDollars, summarizeUsage } from "./costs";

export function UsageSummary({runs}: {runs: readonly Run[]}): JSX.Element {
  const { t, language } = useI18n();
  const total = useMemo(() => summarizeUsage(runs), [runs]);
  // 시스템 지역이 아니라 앱 언어로 묶는다 — 독일 지역의 영어 화면이 1.234.567로 보이지 않게(다른 숫자·날짜와 같다).
  const count = (n: bigint) => n.toLocaleString(language);
  const tokens = (known: bigint, unknown: number) => unknown
    ? t("missions.cost.partial", { known: count(known), count: unknown }) : count(known);
  return <div data-testid="usage-summary">
    <p>{t("missions.result.runCount", { count: runs.length })} · {t("missions.result.usage", {
      input: tokens(total.input, total.unknownInput), output: tokens(total.output, total.unknownOutput),
      cost: total.reportedRuns ? t("missions.cost.reported", {amount: `$${microsToDollars(total.observed)}`}) : t("missions.cost.notReported"),
    })}</p>
    <p>{t("missions.cost.estimates", { amount: `$${microsToDollars(total.estimated)}`, count: total.unknownCost })}</p>
    <p className="muted">{t("missions.cost.admissionNote")}</p>
  </div>;
}
