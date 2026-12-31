/**
 * mission 화면 공용 소형 도구(O16) — artifact 본문 비동기 훅과 시각 포맷.
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import { RpcClientError } from "../daemon/client";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { cachedArtifactText, readArtifactText } from "./bodyCache";
import { useMissionConnectionStore } from "./missionConnection";

export { isInternalIntegration, isDeterministicIntegration } from "./executionKind";
export { newRequestId } from "./requestId";

// macOS가 만든 한글 폴더 이름은 자모가 풀린 NFD로 오기도 한다 — 입력기 검색어(NFC)와 같은 글자인데 찾지 못했다.
// 부분 검색어 끝의 Σ는 ς로, 제목 중간의 Σ는 σ로 소문자화되므로 같은 문자로 비교한다.
// 제목과 저장소 이름에서 화면에 한 칸으로 표시되는 공백은 검색어에서도 한 칸으로 비교한다.
export const foldMissionSearch = (text: string): string =>
  text.normalize("NFC").toLowerCase().replace(/ς/g, "σ").replace(/[ \t\r\n]+/g, " ");

// 카드 번호는 전체 터미널 배치 기준이다. 제목이나 중복 탭 이름의 "#2"와 구분한다.
export function fleetSearchFilter(needle: string) {
  const words = needle.split(" ").map(word => /^#\d+$/.test(word) ? Number(word.slice(1)) : word);
  return ({ slot, searchText }: { slot?: string; searchText: string }) => words.every(word =>
    typeof word === "number" ? word === Number(slot) : searchText.includes(word));
}

export interface ArtifactTextState {
  /** null = 아직 로드 중이거나 실패. 빈 문자열 = 실제 빈 본문. */
  text: string | null;
  error: boolean;
  /** 보관 기간이 지나 지워진 본문. error와 함께 켜지며 다시 읽어도 돌아오지 않는다. */
  expired?: boolean;
}

/**
 * artifact 본문을 화면 수명 캐시(bodyCache)로 읽는다. 같은 본문을 읽다가
 * 실패하면 호출부에서 retryKey를 바꿔 다시 요청할 수 있다.
 */
export function useArtifactText(ref: ArtifactRef | null, retryKey = 0, active = true): ArtifactTextState {
  const artifactId = ref?.id ?? null;
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient, getMissionClient);
  const connection = useMissionConnectionStore(s => artifactId === null ? null : s);
  const offline = connection?.status === "disconnected";
  const reconnects = connection?.reconnects ?? 0;
  // 대화를 다시 열면 캐시된 본문은 로딩 상태를 거치지 않고 첫 렌더에서 표시한다.
  const cached = useMemo(
    () => client && artifactId !== null ? cachedArtifactText(client, artifactId, "peek") : undefined,
    [client, artifactId, retryKey],
  );
  const [result, setResult] = useState<{
    id: string; client: NonNullable<typeof client>; retryKey: number; reconnects: number; value: ArtifactTextState;
  } | null>(null);
  const current = result && result.id === artifactId && result.client === client && result.retryKey === retryKey
    && (!result.value.error || result.reconnects === reconnects) ? result.value : null;
  const loaded = current !== null && !current.error;

  // 탭을 숨겨도 진행 중인 조회는 유지한다. 재연결 시 완료된 본문은 보존하고 이전 요청만 분리한다.
  const request = useRef<symbol | null>(null);
  useEffect(() => {
    setResult(null);
  }, [artifactId, client, retryKey]);
  useEffect(() => () => { request.current = null; }, [artifactId, client, retryKey, reconnects]);

  useEffect(() => {
    if (!active || offline || loaded || artifactId === null || !client || request.current) return;
    if (cached !== undefined) {
      cachedArtifactText(client, artifactId, "touch");
      return;
    }
    const byteLength = Number(ref?.bytes ?? 0);
    const token = Symbol();
    request.current = token;
    readArtifactText(client, artifactId, byteLength)
      .then((text) => {
        if (request.current === token) setResult({ id: artifactId, client, retryKey, reconnects, value: { text, error: false } });
      })
      .catch((cause: unknown) => {
        const expired = cause instanceof RpcClientError && cause.code === "CONTENT_EXPIRED";
        if (request.current === token) setResult({ id: artifactId, client, retryKey, reconnects, value: { text: null, error: true, expired } });
      });
    // bytes는 같은 artifact에서 변하지 않는다. 다른 client의 같은 ID는 별도 본문이다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifactId, client, retryKey, reconnects, cached, active, offline, loaded]);

  if (cached !== undefined) return { text: cached, error: false };
  if (current) return current;
  return { text: artifactId === null ? "" : null, error: artifactId !== null && client === null };
}

/** ISO 시각 → 현지 HH:MM(보고 링크의 시간 표기). */
export function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** Persisted elapsed milliseconds, without wall-clock extrapolation or Number rounding. */
export function formatElapsedTime(milliseconds: string): string {
  const seconds = BigInt(milliseconds) / 1000n;
  return `${seconds / 3600n}:${String(seconds / 60n % 60n).padStart(2, "0")}:${String(seconds % 60n).padStart(2, "0")}`;
}

/** 마지막 활동로부터 경과 분(내림, 최소 1). */
export function minutesSince(iso: string | null): number {
  if (!iso) return 0;
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return 0;
  return Math.max(1, Math.floor((Date.now() - then) / 60000));
}

/**
 * 사용자에게 보여줄 오류 문장(RpcClientError는 code: message 형태로).
 *
 * @deprecated 원문 `code: message`를 그대로 노출한다. 새 코드는 `errors.ts`의
 * `missionError(t, cause)` + `MissionErrorNotice`를 쓴다(원문은 `detail`로만).
 * 기존 호출부 호환을 위해 동작은 바꾸지 않는다.
 */
export function errorText(error: unknown): string {
  if (error instanceof Error && error.message) {
    const code = (error as { code?: unknown }).code;
    const prefix = typeof code === "string" ? `${code}: ` : "";
    return `${prefix}${error.message}`;
  }
  return String(error);
}

/** U64 wire string을 숫자로(토큰 합계 표기용 — 정밀도 손실은 표기에 무해). */
export function u64ToNumber(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
