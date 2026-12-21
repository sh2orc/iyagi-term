/**
 * 예약 명령 표시 문자열 유틸(비-React — 호출 시점 t()).
 * 상태·이유 키는 데몬의 ScheduledCommandStatus/reason_code와 1:1이다.
 */
import type { ScheduledCommandStatus } from "../../generated/ScheduledCommandStatus";
import type { MessageParams } from "../../i18n/core";

/** 코어 t()/useI18n().t와 같은 계약(테스트에서도 문구 주입이 가능하다). */
export type TFunc = (key: string, params?: MessageParams) => string;

/** 상태 배지 문구 키 — 전송 확인 불가는 실패와 구분하고, 알 수 없는 상태는 원문을 믿는다. */
export function scheduleStatusKey(status: ScheduledCommandStatus, reason?: string | null): string {
  if (reason === "delivery-unconfirmed") return "schedule.status.unconfirmed";
  return `schedule.status.${status}`;
}

/** 이유 문구. 모르는 코드는 원문 그대로 보여 준다(데몬이 새 코드를 보내도 거짓말하지 않는다). */
export function scheduleReasonText(
  reason: string | null | undefined,
  t: TFunc,
): string | null {
  if (reason == null || reason === "") return null;
  switch (reason) {
    case "session-gone":
    case "guard-suspended":
    case "session-exited":
    case "write-failed":
    case "delivery-unconfirmed":
    case "daemon-restart":
    case "program-running":
    case "invalid-control-character":
      return t(`schedule.reason.${reason}`);
    // 자동 입력과 같은 안전장치로 건너뛴 예약(승인 메뉴·AI CLI의 확인 대기·비밀번호 칸·치다 만 입력).
    case "initializing":
    case "approval-pending":
    case "agent-waiting":
    case "secret-prompt":
    case "unsent-input":
    // 명령은 입력했지만 Enter를 보내지 못했다(그새 직접 입력했거나 쓰기가 막혔다).
    case "left-unsent":
    // 명령은 썼지만 2초 동안 화면 응답을 확인하지 못해 Enter를 보내지 않았다.
    case "submit-timeout":
      return t(`automation.reason.${reason}`);
    default:
      return reason;
  }
}

/** 카운트다운은 초로 올리고, 설정값은 밀리초까지 보인다. */
export function formatDuration(ms: number, t: TFunc, precision: "seconds" | "milliseconds" = "seconds"): string {
  const duration = Math.max(0, precision === "milliseconds" ? ms : Math.ceil(ms / 1000) * 1000);
  const days = Math.floor(duration / 86_400_000);
  const hours = Math.floor((duration % 86_400_000) / 3_600_000);
  const minutes = Math.floor((duration % 3_600_000) / 60_000);
  const seconds = (duration % 60_000) / 1000;
  const parts: string[] = [];
  // 하루가 넘으면 일로 센다 — 주간 한도 배지가 "131시간"으로 보였다. 문구는 구독 한도 표시의 일 단위를 같이 쓴다.
  if (days > 0) parts.push(t("monitor.quota.durationDays", { days }));
  if (hours > 0) parts.push(t("schedule.duration.h", { n: hours }));
  if (minutes > 0) parts.push(t("schedule.duration.m", { n: minutes }));
  // 값이 0이면 가장 작은 단위 하나만 남긴다("0초").
  if (seconds > 0 || parts.length === 0) parts.push(t("schedule.duration.s", { n: seconds }));
  return parts.join(" ");
}

/** 카운트다운 문구 — 1초 미만이면 "곧 실행". */
export function countdownText(fireAtMs: number, nowMs: number, t: TFunc): string {
  const remaining = fireAtMs - nowMs;
  if (remaining < 1_000) return t("schedule.countdown.now");
  return t("schedule.countdown", { time: formatDuration(remaining, t) });
}

/** `datetime-local` 입력값(로컬 시각, 초 단위)으로 변환. */
export function toLocalInputValue(ms: number): string {
  // 퀵칩의 "+1분"이 분 단위 버림 때문에 실제로는 1초 뒤가 되지 않게 한다.
  // 입력은 초까지 지원하므로 1초 미만만 올린다.
  const date = new Date(Math.ceil(ms / 1000) * 1000);
  const pad = (n: number): string => `${n}`.padStart(2, "0");
  const minute = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return date.getSeconds() === 0 ? minute : `${minute}:${pad(date.getSeconds())}`;
}

/** `datetime-local` 입력값(로컬 시각)을 epoch ms로. 못 쓴 값은 NaN. */
export function fromLocalInputValue(value: string): number {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!parts) return NaN;
  const date = new Date(value);
  // Date는 서머타임 시작으로 사라진 시각과 잘못된 날짜를 조용히 보정한다.
  // 입력한 시간과 달리 실행하지 않도록 로컬 필드를 다시 비교한다.
  if (date.getFullYear() !== Number(parts[1]) || date.getMonth() + 1 !== Number(parts[2]) ||
      date.getDate() !== Number(parts[3]) || date.getHours() !== Number(parts[4]) ||
      date.getMinutes() !== Number(parts[5]) || date.getSeconds() !== Number(parts[6] ?? 0)) return NaN;
  return date.getTime();
}

/** UTF-8 바이트 길이(명령 상한 검증용 — 데몬 규칙과 같은 단위). */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * 명령 원문 상한(term-contracts schedule::limits::COMMAND_MAX_BYTES의
 * 거울 — ts-rs는 상수를 내보내지 않으므로 여기서 유지한다).
 */
export const COMMAND_MAX_BYTES = 4_000;

/** term-contracts의 예약 가능 기간(365일). */
export const MAX_HORIZON_MS = 365 * 24 * 60 * 60 * 1_000;
