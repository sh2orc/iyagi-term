/**
 * 실행 기록 아래의 한 줄: 기록이 조용할 때도 실행이 정말 돌고 있는지 보인다.
 * 데몬이 감독하는 프로세스 상태·PID(CLI 프로세스 목록과 같은 표시)와 마지막 출력 뒤 지난 시간.
 * 프로세스가 끝난 지 1분이 넘도록 실행이 닫히지 않으면 결과 저장이 걸린 것이므로 할 수 있는 일을 알린다.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { RunSaveStatus } from "../daemon/client";
import { getMissionClient, getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { ProcessStatus } from "./CliProcesses";
import { closedProcessAt, lastOutputText, resultSaveStatus, useLivenessNow, useRunStalled } from "./lastOutput";
import { useMissionConnectionStore } from "./missionConnection";
import { ownedExec } from "./runReconciliation";
import { LIVE_RUN_STATES } from "./selectors";
import { useMissionStore } from "./store";

// An app update can leave the old daemon running. Check once on entering
// the stalled state, without polling or interrupting any open terminals.
function StalledDaemonNotice() {
  const { t } = useI18n();
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient);
  const [outdated, setOutdated] = useState<typeof client>(null);
  useEffect(() => {
    let active = true;
    setOutdated(null);
    if (client?.restartDaemon && client.transportStatus) {
      void client.transportStatus().then(status => {
        if (active && status.controlAlive && status.daemonOutdated) setOutdated(client);
      }).catch(() => { /* A failed handshake cannot establish a version mismatch. */ });
    }
    return () => { active = false; };
  }, [client]);
  if (!client || client !== outdated) return null;
  return <>
    <span>{t("missions.detail.saveDaemonOutdated")}</span>
    <button type="button" onClick={() => useWorkbenchStore.getState().openSettings("general")}>
      {t("missions.error.action.openDaemonSettings")}
    </button>
  </>;
}

function saveProbeFailure(error: unknown): "unsupported" | "temporary" {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  // The daemon's dispatcher rejects a method it does not know as INVALID_ARGUMENT.
  return code === "METHOD_NOT_FOUND" || code === "PROTOCOL_MISMATCH" ||
    (code === "INVALID_ARGUMENT" && message?.startsWith("unknown method ")) ? "unsupported" : "temporary";
}

function SaveRecovery({ missionId, runId, now, minutes, normalExit }: {
  missionId: string; runId: string; now: number; minutes: number; normalExit: boolean;
}) {
  const { t } = useI18n();
  const client = getMissionClient();
  const loading = useMissionStore(s => s.sync[missionId]?.loading);
  const [pending, setPending] = useState<RunSaveStatus["pending"]>(null);
  const [sending, setSending] = useState(false);
  const [unavailable, setUnavailable] = useState<ReturnType<typeof saveProbeFailure> | null>(null);
  const unsupported = unavailable === "unsupported";
  const [refresh, setRefresh] = useState(0);
  const probe = useRef<symbol | null>(null);
  const hadRetry = useRef(false);
  useEffect(() => () => { probe.current = null; }, []);

  // Use the existing visible-window clock. A daemon without this RPC
  // retains the snapshot refresh action and receives no repeated probes.
  useEffect(() => {
    if (!client?.missionRunSaveStatus || unsupported || sending || probe.current) return;
    const request = Symbol();
    probe.current = request;
    void client.missionRunSaveStatus({ mission_id: missionId, run_id: runId }).then(status => {
      if (probe.current !== request) return;
      setUnavailable(null);
      setPending(status.pending);
      if (hadRetry.current && !status.pending) void useMissionStore.getState().syncMission(missionId);
      hadRetry.current = !!status.pending;
    }).catch(error => {
      if (probe.current === request) {
        setPending(null);
        setUnavailable(saveProbeFailure(error));
      }
    }).finally(() => {
      if (probe.current === request) probe.current = null;
    });
  }, [client, missionId, runId, now, unsupported, sending, refresh]);

  const retry = async () => {
    if (!pending || !client?.missionRunRetrySave || sending) return;
    probe.current = null;
    setSending(true);
    try {
      const status = await client.missionRunRetrySave({
        mission_id: missionId, run_id: runId, ticket: pending.ticket,
      });
      if (client === getMissionClient()) {
        setPending(status.pending);
        if (!status.pending) {
          hadRetry.current = false;
          void useMissionStore.getState().syncMission(missionId);
        }
      }
    } catch (error) {
      setPending(null);
      setUnavailable(saveProbeFailure(error));
    } finally {
      setSending(false);
    }
  };

  return <div className="run-save-delay">
    <span role="status" data-testid="run-result-stuck">
      {pending ? <>
        <strong>{t(pending.reason === "revision_conflict" ? "missions.detail.saveConflict" : "missions.detail.saveStorage",
          { n: pending.failures })}</strong>{" "}
        {pending.journaled && <>{t(pending.stage === "file_receipt"
          ? "missions.detail.saveFileReceipt" : "missions.detail.saveRetained")} </>}
        {t(pending.requested ? "missions.detail.saveRequested"
          : pending.reserved_retry ? "missions.detail.saveReserved"
          : pending.stage === "local_upload" ? "missions.detail.saveLocalUpload"
          : pending.stage === "receipt" ? "missions.detail.saveReceipt"
          : "missions.detail.saveAutomatic")}{" "}
        {t("missions.detail.saveStopWarning")}
      </> : <>
        {normalExit && <>{t("missions.detail.processOk")} </>}
        {minutes < 60 ? t("missions.detail.resultStuck", { n: minutes })
          : t("missions.detail.resultStuckHours", { h: Math.floor(minutes / 60), m: minutes % 60 })}
      </>}
    </span>
    {unavailable && <span role="status">{t(unavailable === "unsupported"
      ? "missions.detail.saveUnsupported" : "missions.detail.saveUnavailable")}</span>}
    {pending && client?.missionRunRetrySave &&
      <button type="button" className="primary" data-testid="run-retry-save"
        disabled={sending || pending.requested || pending.retry_after_ms === 0}
        onClick={() => void retry()}>{t("missions.detail.retrySave")}</button>}
    <button type="button" disabled={loading || sending} data-testid="run-refresh-result"
      onClick={() => {
        probe.current = null;
        setUnavailable(null);
        setRefresh(n => n + 1);
        void useMissionStore.getState().syncMission(missionId);
      }}>
      {t(loading ? "missions.sync.loading" : "missions.detail.refreshResult")}
    </button>
    <StalledDaemonNotice />
  </div>;
}

export function RunLiveness({ runId, noOutput }: { runId: string | null; noOutput?: boolean }): JSX.Element | null {
  const { t } = useI18n();
  const version = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion);
  const run = useMissionStore(s => runId ? s.runs[runId] : undefined);
  const disconnected = useMissionConnectionStore(s => s.status === "disconnected");
  const exec = useMissionStore(s => run ? ownedExec(s.execs, run) : undefined);
  const live = !!run && LIVE_RUN_STATES.includes(run.state);
  const now = useLivenessNow(live && !disconnected);
  if (!run || !live) return null;
  const ended = closedProcessAt(run, exec);
  const stalled = !disconnected && resultSaveStatus(ended, now) === "missions.process.resultStalled";
  const stuckMinutes = Math.floor((now - ended) / 60_000);
  return (<>
    <p className="muted run-liveness" data-testid="run-liveness">
      <ProcessStatus run={run} disconnected={disconnected} />
      {" · "}
      {lastOutputText(t, run, now, noOutput)}
    </p>
    {stalled && <SaveRecovery key={run.id + "/" + version} missionId={run.mission_id}
      runId={run.id} now={now} minutes={stuckMinutes} normalExit={exec?.exit_code === 0} />}
  </>);
}

/** 목록의 "실행 중" 뒤에 붙이는 표시 — 프로세스가 끝난 채 결과 저장이 걸린 실행에만 나온다(연결이 끊긴 동안은 말하지 않는다). */
export function StalledMark({ runId }: { runId: string }): JSX.Element | null {
  const { t } = useI18n();
  const stalled = useRunStalled(useMissionStore(s => s.runs[runId]));
  const disconnected = useMissionConnectionStore(s => s.status === "disconnected");
  return stalled && !disconnected ? <> · {t("missions.process.resultStalled")}</> : null;
}
