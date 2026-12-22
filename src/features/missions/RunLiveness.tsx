/**
 * 실행 기록 아래의 한 줄: 기록이 조용할 때도 실행이 정말 돌고 있는지 보인다.
 * 데몬이 감독하는 프로세스 상태·PID(CLI 프로세스 목록과 같은 표시)와 마지막 출력 뒤 지난 시간.
 * 프로세스가 끝난 지 1분이 넘도록 실행이 닫히지 않으면 결과 저장이 걸린 것이므로 할 수 있는 일을 알린다.
 */

import { useI18n } from "../../i18n";
import { ProcessStatus } from "./CliProcesses";
import { closedProcessAt, lastOutputText, useLivenessNow, useRunStalled } from "./lastOutput";
import { useMissionConnectionStore } from "./missionConnection";
import { ownedExec } from "./runReconciliation";
import { LIVE_RUN_STATES } from "./selectors";
import { useMissionStore } from "./store";

export function RunLiveness({ runId, noOutput }: { runId: string | null; noOutput?: boolean }): JSX.Element | null {
  const { t } = useI18n();
  const run = useMissionStore(s => runId ? s.runs[runId] : undefined);
  const disconnected = useMissionConnectionStore(s => s.status === "disconnected");
  const exec = useMissionStore(s => run ? ownedExec(s.execs, run) : undefined);
  const live = !!run && LIVE_RUN_STATES.includes(run.state);
  const now = useLivenessNow(live);
  if (!run || !live) return null;
  // 정상이면 프로세스 종료 뒤 1~2초 안에 실행이 닫힌다.
  const ended = closedProcessAt(run, exec);
  const stuckMinutes = Math.floor((now - ended) / 60_000);
  return (<>
    <p className="muted run-liveness" data-testid="run-liveness">
      <ProcessStatus run={run} disconnected={disconnected} />
      {" · "}
      {lastOutputText(t, run, now, noOutput)}
    </p>
    {stuckMinutes >= 1 && <p className="mission-create-warning" role="status" data-testid="run-result-stuck">
      {stuckMinutes < 60 ? t("missions.detail.resultStuck", { n: stuckMinutes, action: t("missions.detail.actionCancel") })
        : t("missions.detail.resultStuckHours", { h: Math.floor(stuckMinutes / 60), m: stuckMinutes % 60, action: t("missions.detail.actionCancel") })}
    </p>}
  </>);
}

/** 목록의 "실행 중" 뒤에 붙이는 표시 — 프로세스가 끝난 채 결과 저장이 걸린 실행에만 나온다(연결이 끊긴 동안은 말하지 않는다). */
export function StalledMark({ runId }: { runId: string }): JSX.Element | null {
  const { t } = useI18n();
  const stalled = useRunStalled(useMissionStore(s => s.runs[runId]));
  const disconnected = useMissionConnectionStore(s => s.status === "disconnected");
  return stalled && !disconnected ? <> · {t("missions.process.resultStalled")}</> : null;
}
