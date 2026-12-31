/**
 * 실행의 마지막 출력 뒤 지난 시간 한 토막. 실행 상세(RunLiveness)와 대기열 서랍(AiRunList)이 같이 쓴다.
 * 문구는 `missions.process.*`에 둔다 — 작업 화면 사전을 읽지 않은 서랍에서도 번역된다.
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import type { ExecRecord } from "../../generated/ExecRecord";
import type { Run } from "../../generated/Run";
import { createVisibleTicker } from "../visibleTicker";
import { ownedExec } from "./runReconciliation";
import { useMissionConnectionStore } from "./missionConnection";
import { useMissionStore } from "./store";

const subscribeLivenessClock = createVisibleTicker(5_000);
const idleClock = () => () => {};

/** 프로세스는 끝났는데 실행이 아직 "실행 중"인 구간이 이만큼 넘으면 결과 저장이 걸린 것으로 본다(정상은 1~2초). */
export const STALLED_MS = 60_000;
/** 그 구간에 있는 실행의 프로세스 종료 시각(ms). 해당하지 않거나 시각을 모르면 NaN. */
export function closedProcessAt(run: Pick<Run, "state">, exec: Pick<ExecRecord, "state" | "ended_at"> | undefined): number {
  return exec?.state === "exited" && run.state === "running" && exec.ended_at ? Date.parse(exec.ended_at) : Number.NaN;
}

/** 5초마다(화면이 보이는 동안만) 갱신되는 현재 시각. `active`가 아니면 구독하지 않는다. */
export function useLivenessNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    // 구독하지 않던 동안 멈춰 있던 시각을 먼저 맞춘다: 뒤늦게 나타난 실행이 "0초 전"으로 보이지 않게.
    setNow(Date.now());
    return subscribeLivenessClock(() => setNow(Date.now()));
  }, [active]);
  return now;
}

/** `noOutput`: 기록이 비어 있는 화면에서는 시작 시각이 "마지막 출력"으로 읽히지 않게 한다. */
export function lastOutputText(
  t: (key: string, params?: Record<string, string | number>) => string,
  run: Pick<Run, "last_activity_at">, now: number, noOutput = false,
): string {
  const last = run.last_activity_at ? Date.parse(run.last_activity_at) : Number.NaN;
  if (noOutput || Number.isNaN(last)) return t("missions.process.noOutputYet");
  const seconds = Math.max(0, Math.floor((now - last) / 1000));
  const minutes = Math.floor(seconds / 60);
  // 멈춘 실행은 몇 시간씩 조용하다 — "135분 전"보다 "2시간 15분 전"이 읽힌다.
  return seconds < 60 ? t("missions.process.lastOutputSeconds", { n: seconds })
    : minutes < 60 ? t("missions.process.lastOutputMinutes", { n: minutes })
    : t("missions.process.lastOutputHours", { h: Math.floor(minutes / 60), m: minutes % 60 });
}

export type ResultSaveStatus = "missions.process.savingResult" | "missions.process.resultStalled";

// Only the owned process can establish exit. Missing timestamps still establish
// exit, but cannot start the delay warning. This is not a terminal task state.
export function resultSaveStatus(at: number | null, now: number): ResultSaveStatus | undefined {
  if (at === null) return undefined;
  return now - at >= STALLED_MS ? "missions.process.resultStalled" : "missions.process.savingResult";
}

export function useResultSaveStates(runs: readonly (Run | null | undefined)[]) {
  const offline = useMissionConnectionStore(s => s.status === "disconnected");
  const exits = useMissionStore(useShallow(s => runs.map(run => {
    if (offline || run?.state !== "running") return null;
    const exec = ownedExec(s.execs, run);
    return exec?.state === "exited" ? closedProcessAt(run, exec) : null;
  })));
  // 좌석 전체를 5초마다 다시 그리지 않고 저장 지연 기준을 넘을 때만 갱신한다.
  const delayed = useSyncExternalStore(
    exits.some(at => at !== null && Number.isFinite(at)) ? subscribeLivenessClock : idleClock,
    () => {
      const now = Date.now();
      return exits.filter(at => resultSaveStatus(at, now) === "missions.process.resultStalled").length;
    },
  );
  return useMemo(() => {
    const now = Date.now();
    return exits.map(at => resultSaveStatus(at, now));
  }, [exits, delayed]);
}

export function useResultSaveStatus(run: Run | null | undefined) {
  return useResultSaveStates([run])[0];
}

export function useRunStalled(run: Run | null | undefined): boolean {
  return useResultSaveStatus(run) === "missions.process.resultStalled";
}
