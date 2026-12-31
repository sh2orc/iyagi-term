/**
 * mission 화면의 브리지·데몬 연결 상태(05 §10).
 *
 * 동기화 실패를 모두 "연결 끊김"으로 보이지 않도록 전송 계층 상태를 따로 본다.
 * 따로 폴링하지 않는다: 터미널 세션 제어기(sessionController.checkTransport)가
 * 주기적으로 읽은 `transportStatus()` 결과를 공유 소식(daemon/transportFeed)으로
 * 받는다 — 같은 브리지 상태를 두 타이머가 읽지 않고, 창이 숨은 동안 제어기가
 * 점검을 늦추면(10초) 여기도 함께 느려진다. 화면이 처음 붙을 때 아직 관찰이
 * 없으면 한 번만 직접 읽는다. 재연결 자체는 세션 제어기와 RPC 재시도가 맡고
 * 여기서는 관찰만 한다 — 끊김→연결, 또는 연결 세대(generation)가 바뀌면
 * `reconnects`를 올려 화면이 snapshot을 다시 뽑게 한다.
 *
 * `transportStatus`가 없는 client(개발 mock·시험)는 상태를 모른다("unknown")
 * — 모르는 상태를 끊김으로 표시하지 않는다.
 */

import { useEffect } from "react";
import { create } from "zustand";
import { RpcClientError } from "../daemon/client";
import { isDaemonUnresponsive } from "../daemon/daemonResponse";
import { lastTransportStatus, subscribeTransportStatus, type TransportObservation } from "../daemon/transportFeed";
import { invalidatePendingArtifactReads } from "./bodyCache";
import { getMissionClient, getMissionClientVersion } from "./clientAccess";

export type MissionConnectionStatus = "unknown" | "connected" | "disconnected";

export interface MissionConnectionState {
  status: MissionConnectionStatus;
  /** 마지막으로 본 연결 세대(realClient transportGeneration). */
  generation: number | null;
  /** 관찰한 재연결 횟수 — 값이 바뀌면 화면이 다시 동기화한다. */
  reconnects: number;
}

/** 직접 확인(checkMissionConnection)을 몰아 부르지 않는 최소 간격 — 화면이 쓴다. */
export const CONNECTION_POLL_MS = 3000;

export const useMissionConnectionStore = create<MissionConnectionState>(() => ({
  status: "unknown",
  generation: null,
  reconnects: 0,
}));

// 같은 클라이언트가 재연결돼도 이전 연결의 타이머와 지연 응답을 이어받지 않는다.
export function missionReadGuard(client: ReturnType<typeof getMissionClient>) {
  const version = getMissionClientVersion();
  const { reconnects } = useMissionConnectionStore.getState();
  return () => {
    const state = useMissionConnectionStore.getState();
    return client !== null && state.status !== "disconnected" && state.reconnects === reconnects &&
      getMissionClientVersion() === version && getMissionClient() === client;
  };
}

let users = 0;
let unsubscribe: (() => void) | null = null;
let checkingClient: ReturnType<typeof getMissionClient> = null;
let checkSequence = 0;
let observationRevision = 0;
let lastAppliedFeed: TransportObservation | null = null;

function applyFeed(observation: TransportObservation): void {
  lastAppliedFeed = observation;
  applyConnection(observation.connected ? "connected" : "disconnected", observation.generation);
}

/** 연결 상태를 한 번 읽는다(동기화 오류가 연결 문제처럼 보일 때도 즉시 부른다). */
export async function checkMissionConnection(): Promise<void> {
  const client = getMissionClient();
  const statusFn = client?.transportStatus;
  if (!client || !statusFn || checkingClient === client) return;
  checkingClient = client;
  const sequence = ++checkSequence;
  const revisionAtStart = observationRevision;
  const applyIfCurrent = (status: MissionConnectionStatus, generation: number | null) => {
    if (sequence === checkSequence && observationRevision === revisionAtStart && getMissionClient() === client) {
      applyConnection(status, generation);
    }
  };
  try {
    const status = await statusFn.call(client);
    applyIfCurrent(status.controlAlive && status.dataAlive && !isDaemonUnresponsive() ? "connected" : "disconnected", status.generation);
  } catch {
    applyIfCurrent("disconnected", null);
  } finally {
    if (sequence === checkSequence) checkingClient = null;
  }
}

/** 관찰 결과 반영 — 끊김→연결 또는 세대 변경이면 재연결로 센다. */
export function applyConnection(status: MissionConnectionStatus, generation: number | null): void {
  // 같은 상태를 다시 확인한 경우에도 그보다 먼저 시작한 조회의 응답은 낡았다.
  observationRevision += 1;
  const previous = useMissionConnectionStore.getState();
  const nextGeneration = generation ?? previous.generation;
  const recovered = previous.status === "disconnected" && status === "connected";
  const generationChanged =
    status === "connected" && generation !== null && previous.generation !== null && generation !== previous.generation;
  const reconnects = previous.reconnects + (recovered || generationChanged ? 1 : 0);
  if (previous.status === status && previous.generation === nextGeneration && previous.reconnects === reconnects) return;
  // 구독자가 새 요청을 시작하기 전에 이전 연결의 진행 중인 조회만 분리한다.
  if (status === "disconnected" || reconnects !== previous.reconnects) {
    const client = getMissionClient();
    if (client) invalidatePendingArtifactReads(client);
  }
  useMissionConnectionStore.setState({ status, generation: nextGeneration, reconnects });
}

// 관제 창을 열기 전 시작하는 묶음 복구도 화면과 같은 전송 상태 구독을 공유한다.
export function observeMissionConnection(): () => void {
  users += 1;
  if (users === 1) {
    const last = lastTransportStatus();
    // 이미 반영한 관찰을 재생하면 그 뒤 직접 확인한 연결 상태를 덮어쓴다.
    if (!last) void checkMissionConnection();
    else if (last !== lastAppliedFeed) applyFeed(last);
    unsubscribe = subscribeTransportStatus(applyFeed);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    users -= 1;
    if (users === 0 && unsubscribe !== null) {
      unsubscribe();
      unsubscribe = null;
    }
  };
}

export function useMissionConnection(): { status: MissionConnectionStatus; reconnects: number } {
  useEffect(observeMissionConnection, []);
  const status = useMissionConnectionStore((s) => s.status);
  const reconnects = useMissionConnectionStore((s) => s.reconnects);
  return { status, reconnects };
}

/** dirty인 채 동기화가 실패했을 때 다시 뽑기까지의 첫 대기. */
export const SYNC_RETRY_BASE_MS = 1000;
/** 다시 뽑기 대기의 상한. */
export const SYNC_RETRY_MAX_MS = 30_000;

/**
 * 연속 실패 횟수(이미 다시 시도한 수) → 다음 재동기화까지의 대기: 1s → 2s → 4s … 최대 30s.
 * 성공하면 호출자가 횟수를 0으로 되돌린다.
 */
export function syncRetryDelayMs(failures: number): number {
  const exponent = Math.min(Math.max(0, Math.floor(failures)), 16);
  return Math.min(SYNC_RETRY_MAX_MS, SYNC_RETRY_BASE_MS * 2 ** exponent);
}

/** 동기화 오류 분류 — store는 `CODE: message` 문자열만 남긴다. */
export type SyncProblem = "none" | "not_found" | "transient" | "failed";

const TRANSIENT_SYNC_CODES = new Set(["BUSY", "SNAPSHOT_EXPIRED", "CURSOR_EXPIRED", "DAEMON_UNAVAILABLE"]);

export function parseSyncError(error: string): { code: string | null; message: string } {
  const match = /^([A-Z][A-Z0-9_]+): ([\s\S]*)$/.exec(error);
  return match ? { code: match[1], message: match[2] } : { code: null, message: error };
}

export function classifySyncError(error: string | null): SyncProblem {
  if (error === null) return "none";
  const { code, message } = parseSyncError(error);
  if (code === "NOT_FOUND") return "not_found";
  if ((code !== null && TRANSIENT_SYNC_CODES.has(code)) || /\btime(d)?\s?out\b|\btimeout\b/i.test(message)) {
    return "transient";
  }
  return "failed";
}

/** 동기화 오류 문자열 → missionError가 읽는 원인 객체. */
export function syncErrorCause(error: string): unknown {
  const { code, message } = parseSyncError(error);
  return code !== null ? new RpcClientError(code as RpcClientError["code"], message) : new Error(message);
}

/** 시험 전용 초기화. */
export function resetMissionConnectionForTests(): void {
  lastAppliedFeed = null;
  useMissionConnectionStore.setState({ status: "unknown", generation: null, reconnects: 0 });
}
