import { DISK_HEADROOM_FLOOR_BYTES } from "./journalDisk";

/**
 * 디스크 여유 공간 급감 판정 — 하한에 닿기 전에 알릴 때가 됐는가.
 *
 * 표시줄과 데몬의 `disk_low`는 여유가 하한(`DISK_HEADROOM_FLOOR_BYTES`, 2 GiB) 아래로
 * 떨어져야 켜진다. 그 선은 데몬이 비상 정리를 시작하는 기준이지 사람이 반응할 시간을
 * 준 기준이 아니다 — 빌드 하나가 분당 수백 MiB를 쓰면 첫 경고 뒤 몇 분 만에 저널
 * 쓰기가 실패한다. 그래서 "지금 속도면 하한까지 얼마나 남았나"로 먼저 알린다.
 *
 * 시각은 표본의 `monotonic_ms`다(벽시계 보정·거꾸로 가는 시계에 흔들리지 않는다).
 */

/** 기준 표본의 나이 범위: 최소 1분(앱을 켠 직후·표본이 끊긴 뒤), 최대 10분. */
export const DRAIN_BASE_MIN_AGE_MS = 60_000;
export const DRAIN_BASE_MAX_AGE_MS = 10 * 60_000;
/** 이만큼은 순하게 줄어야 급감이다 — 그 아래는 로그·캐시의 평소 자라남이다. */
export const DRAIN_MIN_BYTES = 0.5 * 1024 ** 3;
/** 이 시간 안에 하한에 닿는 속도면 알린다 — 원인을 찾고 공간을 비우는 데 그만큼 걸린다. */
export const DRAIN_HORIZON_MS = 30 * 60_000;
/** 조건이 이만큼 계속돼야 알린다 — 임시 파일이 잠깐만 커지는 것은 건너뛴다. */
export const DRAIN_CONFIRM_MS = 60_000;

interface FreePoint {
  at: number;
  free: number;
}

export interface DiskDrain {
  /** 기준 표본 이후 순감소량(바이트). */
  dropped: number;
  /** 기준 표본부터 걸린 시간(ms). */
  span: number;
  /** 지금 여유(바이트). */
  free: number;
  /** 지금 속도로 하한까지 남은 시간(ms). 늘지 않는 속도면 Infinity. */
  untilFloorMs: number;
}

export type DiskDrainEvent = { kind: "started"; drain: DiskDrain } | { kind: "ended" };

const ENDED: DiskDrainEvent = { kind: "ended" };

function measure(base: FreePoint, now: FreePoint): DiskDrain {
  const dropped = base.free - now.free;
  const rate = dropped / (now.at - base.at);
  return { dropped, span: now.at - base.at, free: now.free, untilFloorMs: rate > 0 ? (now.free - DISK_HEADROOM_FLOOR_BYTES) / rate : Infinity };
}

/** 하한 아래는 데몬 자신의 `disk_low`가 맡는다 — 급감 알림은 그 위에서만 시작한다. */
const isDue = (drain: DiskDrain): boolean =>
  drain.dropped >= DRAIN_MIN_BYTES && drain.untilFloorMs <= DRAIN_HORIZON_MS && drain.free > DISK_HEADROOM_FLOOR_BYTES;

/** 한번 시작한 급감은 하한이 두 배 멀어지거나 감소가 반쯤 사라져야 끝난다(경계에서 깜빡이지 않는다). */
const isHeld = (drain: DiskDrain): boolean =>
  drain.dropped >= DRAIN_MIN_BYTES / 2 && drain.untilFloorMs <= 2 * DRAIN_HORIZON_MS;

export interface DiskDrainTracker {
  /** 표본을 먼다. 알릴 때는 시작한 급감의 숫자와 함께, 급감이 끝났을 때는 "ended", 아니면 null. */
  push(at: number, free: number): DiskDrainEvent | null;
  /** 감시하는 디스크가 바뀌었다 — 기준을 다시 잡고 진행 중이던 급감만 끝낸다. */
  reset(): DiskDrainEvent | null;
}

/** 급감 판정기. 표본은 1분에 하나만 남기고(그 분의 첫 표본), 최근 10분만 기억한다. */
export function createDiskDrainTracker(): DiskDrainTracker {
  let points: FreePoint[] = [];
  let candidateSince: number | null = null;
  let active = false;

  const finish = (): DiskDrainEvent => {
    active = false;
    candidateSince = null;
    return ENDED;
  };

  return {
    push(at, free) {
      if (!Number.isFinite(at) || !Number.isFinite(free)) return null;
      const last = points[points.length - 1];
      // 시계가 거꾸로 갔다 — 데몬이 다시 시작돼 monotonic 시계가 처음부터 돈다.
      if (last && at < last.at) points = [];
      if (!points.length || at - points[points.length - 1].at >= DRAIN_BASE_MIN_AGE_MS) points.push({ at, free });
      points = points.filter((point) => at - point.at <= DRAIN_BASE_MAX_AGE_MS);
      const drain = points.length > 1 ? measure(points[0], { at, free }) : null;
      if (active) {
        if (drain && isHeld(drain)) return null;
        // 회복 전 표본이 다음 급감을 가리거나 같은 급감을 다시 알리지 않도록 한다.
        points = [{ at, free }];
        return finish();
      }
      if (!drain || !isDue(drain)) {
        candidateSince = null;
        return null;
      }
      candidateSince ??= at;
      if (at - candidateSince < DRAIN_CONFIRM_MS) return null;
      active = true;
      candidateSince = null;
      return { kind: "started", drain };
    },
    reset: () => {
      points = [];
      candidateSince = null;
      return active ? finish() : null;
    },
  };
}
