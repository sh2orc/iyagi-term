import type { Run } from "../../generated/Run";
import { useI18n } from "../../i18n";
import { isReconciledDecision, selectOpenDecisions } from "./selectors";
import { useMissionStore } from "./store";
import { StatusNotice } from "./StatusNotice";

export function RecoveryNotice({ run, onOpenDecision }: { run: Run | null; onOpenDecision?: (id: string) => void }): JSX.Element | null {
  const { t } = useI18n();
  const decision = useMissionStore((s) => run ? selectOpenDecisions(s, run.mission_id)
    .find((d) => isReconciledDecision(d) && d.requesting_run_id === run.id) : undefined);
  if (!run || !["unknown", "interrupted"].includes(run.state)) return null;
  const ended = run.reconciliation_ref !== null;
  return (
    <>
      <StatusNotice
        testId="recovery-notice"
        line={t(ended ? "missions.recovery.summary" : "missions.notice.recoveryUnconfirmed")}
        details={<p>{t(ended ? "missions.recovery.ended" : "missions.recovery.unconfirmed")}</p>}
        actions={decision && onOpenDecision && (
          <button type="button" className="primary" onClick={() => onOpenDecision(decision.id)}>{t("missions.board.recoveryOptions")}</button>
        )}
      />
      <RecoveryCoverageNotice run={run} />
    </>
  );
}

export function RecoveryCoverageNotice({ run }: { run: Run | null }): JSX.Element | null {
  const { t } = useI18n();
  const exec = useMissionStore((s) => run?.exec_id ? s.execs[run.exec_id] : undefined);
  if (!run?.reconciliation_ref || exec?.run_id !== run.id || exec.mission_id !== run.mission_id || exec.group_kind !== "observed_tree") return null;
  return (
    <StatusNotice
      testId="recovery-coverage-notice"
      line={t("missions.notice.recoveryCoverage")}
      details={<p>{t("missions.recovery.observedCoverage")}</p>}
    />
  );
}
