/**
 * 멈춘 실행 사용자 확인 정리(계약 C `mission.run.attest_exited`).
 *
 * 종료 증거가 없어 실행 자리를 계속 잡는 불확실(unknown/interrupted) 실행에 한 줄 안내 +
 * "프로세스 종료를 직접 확인했습니다"를 둔다. 누르면 확인 방법(알려진 PID·프로세스 그룹, macOS/Linux `ps -p`·
 * 활동 모니터, Windows 작업 관리자)과 체크박스, "제공자 결과와 외부 영향은 확인되지 않은
 * 상태로 남습니다" 고지를 펼친다. 체크해야 전송할 수 있다.
 *
 * - 전송은 mutateWithResync(최신 revision, 충돌 시 1회 재동기화). 최신 store에서 실행이
 *   이미 정리됐으면 보내지 않는다(StaleActionError).
 * - 거절(`attestation_not_applicable` 등)은 missionError + MissionErrorNotice.
 * - 사용자 확인으로 정리된 실행은 RunAttestedNotice/RunAttestedLabel이 "직접 확인으로
 *   정리됨 · 외부 영향 미확인"으로 구분한다. 낭독 영역은 만들지 않는다.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import { useI18n } from "../../i18n";
import { getMissionClient } from "./clientAccess";
import { MissionErrorNotice, missionError, withSupportedActions, type MissionUiError } from "./errors";
import { mutateWithResync } from "./mutation";
import { runtimeNames } from "./labels";
import { PROCESS_ABSENT_ATTESTATION, execHasRecoverableGroup, runAwaitsExitAttestation, runUserAttested } from "./runReconciliation";
import { StatusNotice } from "./StatusNotice";
import { useMissionStore } from "./store";
import { newRequestId } from "./viewUtils";
import "./integration.css";

export function RunExitAttestation(props: { mission: Mission; run: Run | null }): JSX.Element | null {
  const { t, language } = useI18n();
  const run = props.run;
  const runId = run?.id ?? null;
  const exec = useMissionStore((s) => (run?.exec_id ? s.execs[run.exec_id] ?? null : null));
  const [open, setOpen] = useState(false);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MissionUiError | null>(null);
  const activeRunId = useRef(runId);
  const pendingRuns = useRef(new Set<string>());

  // 여러 실행이 같은 상세 화면을 쓴다. 이미 제출한 실행으로 돌아왔을 때만 대기 상태를 복원한다.
  useLayoutEffect(() => {
    activeRunId.current = runId;
    const pending = runId !== null && pendingRuns.current.has(runId);
    setOpen(pending);
    setChecked(pending);
    setBusy(pending);
    setError(null);
  }, [runId]);
  // 여는 단추·취소는 누르면 사라진다 — 열면 체크 상자(autoFocus)로, 취소하면 여는 단추로 초점을 옮긴다.
  const openButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (open || !returnFocus.current) return;
    returnFocus.current = false;
    openButton.current?.focus();
  }, [open]);

  if (!run || !runAwaitsExitAttestation(run)) return null;

  // 같은 실행의 기록만 쓴다(다른 실행의 exec를 가리키면 PID를 보이지 않는다).
  const ownExec = exec !== null && exec.run_id === run.id && exec.mission_id === run.mission_id ? exec : null;
  const pid = ownExec?.identity?.pid ?? null;
  const group = ownExec?.group_reference ?? null;
  // 안내문이 시작 시각과 명령을 함께 보라고 하므로 기록된 시작 시각과 CLI를 보인다. ps의 lstart와 견주는 값이라 초까지 쓴다.
  const startedAt = ownExec?.started_at ?? null;
  const startedDate = startedAt === null ? null : new Date(startedAt);
  const started = startedAt !== null && startedDate && !Number.isNaN(startedDate.getTime())
    ? { iso: startedAt, text: startedDate.toLocaleString(language) } : null;
  const cli = run.binding_snapshot ? runtimeNames[run.binding_snapshot.runtime] : null;
  // 라벨은 한 문장으로 번역하고 {time} 자리에만 <time>을 넣는다 — 문장 순서는 번역이 정한다.
  const [startedLabel, startedSuffix = ""] = t("app.time.startedAt").split("{time}");
  const titleId = `run-attest-title-${run.id}`;

  // 데몬이 프로세스 그룹을 되찾아 감시할 수 있는 실행은 직접 확인 정리 대상이 아니다(데몬이 거절).
  if (execHasRecoverableGroup(ownExec)) {
    return (
      <div className="mission-attest" data-testid="run-attest">
        <StatusNotice
          testId="run-attest-supervised"
          line={t("missions.attest.supervisedLine")}
          details={<p>{t("missions.attest.supervisedDetail")}</p>}
        />
      </div>
    );
  }

  const submit = async () => {
    if (!checked || pendingRuns.current.has(run.id)) return;
    const client = getMissionClient();
    if (!client) {
      setError(missionError(t, new Error(t("missions.sync.noClient"))));
      return;
    }
    const targetRunId = run.id;
    pendingRuns.current.add(targetRunId);
    setBusy(true);
    setError(null);
    try {
      await mutateWithResync(props.mission.id, (latest) => {
        const state = useMissionStore.getState();
        const current = state.runs[targetRunId];
        if (!current || current.mission_id !== latest.id || !runAwaitsExitAttestation(current)) return null;
        const latestExec = current.exec_id ? state.execs[current.exec_id] ?? null : null;
        if (latestExec && latestExec.run_id === current.id && execHasRecoverableGroup(latestExec)) return null;
        return client.missionRunAttestExited({
          request_id: newRequestId(),
          mission_id: latest.id,
          expected_revision: latest.revision,
          run_id: targetRunId,
          attestation: PROCESS_ABSENT_ATTESTATION,
        });
      });
      if (activeRunId.current !== targetRunId) return;
      setOpen(false);
      setChecked(false);
    } catch (cause) {
      if (activeRunId.current === targetRunId) setError(missionError(t, cause));
    } finally {
      pendingRuns.current.delete(targetRunId);
      if (activeRunId.current === targetRunId) setBusy(false);
    }
  };

  return (
    <div className="mission-attest" data-testid="run-attest">
      <StatusNotice
        testId="run-attest-notice"
        line={t("missions.attest.line")}
        actions={
          open ? null : (
            <button
              ref={openButton}
              type="button"
              onClick={() => {
                setError(null);
                setOpen(true);
              }}
              data-testid="run-attest-open"
            >
              {t("missions.attest.open")}
            </button>
          )
        }
      />
      {open ? (
        <div className="mission-attest-panel" role="group" aria-labelledby={titleId} data-testid="run-attest-panel">
          <h4 id={titleId}>{t("missions.attest.title")}</h4>
          <p>{t("missions.attest.howTo")}</p>
          {pid !== null ? (
            <p className="mission-attest-process" data-testid="run-attest-pid">{t("missions.attest.pid", { pid })}</p>
          ) : (
            <p className="muted" data-testid="run-attest-no-pid">{t("missions.attest.noPid")}</p>
          )}
          {started ? (
            <p className="mission-attest-process" data-testid="run-attest-started">
              {cli ? <><bdi>{cli}</bdi> · </> : null}
              {startedLabel}<time dateTime={started.iso}>{started.text}</time>{startedSuffix}
            </p>
          ) : null}
          {group ? (
            <p className="mission-attest-process" data-testid="run-attest-group">{t("missions.attest.group", { group })}</p>
          ) : null}
          <ul className="mission-attest-hints">
            <li data-testid="run-attest-unix">
              {pid !== null ? t("missions.attest.unixHint") : t("missions.attest.unixHintNoPid")}
              {pid !== null ? (
                <code className="mission-attest-command" data-testid="run-attest-command">{`ps -p ${pid} -o pid,lstart,command`}</code>
              ) : null}
            </li>
            <li data-testid="run-attest-windows">{t("missions.attest.windowsHint")}</li>
          </ul>
          <label className="mission-attest-check">
            <input
              type="checkbox"
              autoFocus
              checked={checked}
              disabled={busy}
              onChange={(event) => setChecked(event.target.checked)}
              data-testid="run-attest-check"
            />{" "}
            {t("missions.attest.check")}
          </label>
          <p className="mission-attest-unverified" data-testid="run-attest-unverified">{t("missions.attest.unverified")}</p>
          <div className="mission-attest-actions">
            <button
              type="button"
              className="primary"
              disabled={!checked || busy}
              onClick={() => void submit()}
              data-testid="run-attest-submit"
            >
              {busy ? t("missions.attest.submitting") : t("missions.attest.submit")}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                returnFocus.current = true;
                setOpen(false);
                setChecked(false);
                // Without the check its retry would do nothing, so the failure leaves with the panel.
                setError(null);
              }}
              data-testid="run-attest-cancel"
            >
              {t("missions.common.cancel")}
            </button>
          </div>
        </div>
      ) : null}
      {error ? (
        <MissionErrorNotice
          error={withSupportedActions(error, checked ? ["resync", "retry"] : ["resync"])}
          onRetry={() => void submit()}
          onAction={(action) => {
            if (action === "resync") void useMissionStore.getState().syncMission(props.mission.id);
          }}
        />
      ) : null}
    </div>
  );
}

/** RunDetail 헤더: 사용자 확인으로 정리된 실행 안내(데몬 관측 종료 안내 대신). */
export function RunAttestedNotice(): JSX.Element {
  const { t } = useI18n();
  return (
    <StatusNotice
      testId="run-attested-notice"
      line={t("missions.attest.label")}
      details={<p>{t("missions.attest.attestedDetail")}</p>}
    />
  );
}

/** 목록용 짧은 라벨 — 사용자 확인으로 정리된 실행에만 보인다. */
export function RunAttestedLabel(props: { run: Run | null }): JSX.Element | null {
  const { t } = useI18n();
  if (!runUserAttested(props.run)) return null;
  return (
    <span className="mission-attested-label" data-testid="run-attested-label">
      {t("missions.attest.label")}
    </span>
  );
}
