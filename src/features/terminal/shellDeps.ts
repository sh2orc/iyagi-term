/**
 * 셸 프로필 deps seam — App이 SystemProbe를 주입하고 Workbench가 소비한다
 * (managedRunDeps와 같은 패턴: 모듈 스코프 1줄 wiring).
 */

import type { SystemProbe } from "../bridge/systemProbe";
import type { Platform } from "./shortcuts";
import { builtinProfiles, resolveProfile, type ShellProfile } from "./shellProfiles";

let probe: SystemProbe | null = null;
let cache = new Map<Platform, ShellProfile[] | Promise<ShellProfile[]>>();
let placementCache = new Map<Platform, Promise<ShellProfile[]>>();
const expiredProbes = new WeakSet<Promise<ShellProfile[]>>();
const FALLBACK_RETRY_MS = 5_000;
const retryAfter = new WeakMap<ShellProfile[], number>();

export function setShellProbe(next: SystemProbe | null): void {
  if (probe !== next) {
    cache = new Map();
    placementCache = new Map();
  }
  probe = next;
}

function fallbackProfiles(platform: Platform): ShellProfile[] {
  const profiles = builtinProfiles(platform, []);
  retryAfter.set(profiles, performance.now() + FALLBACK_RETRY_MS);
  return profiles;
}

async function loadBuiltinProfiles(platform: Platform, source: SystemProbe | null): Promise<ShellProfile[]> {
  if (!source) return fallbackProfiles(platform);
  try {
    const shells = await source.listShells();
    return shells.length ? builtinProfiles(platform, shells) : fallbackProfiles(platform);
  } catch {
    return fallbackProfiles(platform);
  }
}

/** 명시적으로 다시 선택할 때만 실패한 탐지의 대기 시간을 건너뛴다. */
export function clearFallbackShellProfiles(platform: Platform): void {
  const cached = cache.get(platform);
  if (Array.isArray(cached) && retryAfter.has(cached)) cache.delete(platform);
}

/** 시작 화면과 메뉴가 동시에 열려도 같은 플랫폼의 셸은 한 번만 탐지한다. */
export async function detectShellProfiles(platform: Platform): Promise<ShellProfile[]> {
  // 탐지 도중 probe가 바뀌면 이전 결과는 요청이 시작된 캐시에만 기록한다.
  const probeCache = cache;
  const cached = probeCache.get(platform);
  // 시작 직후 겹치는 조회는 기본 목록을 공유하되, 실패한 목록만 다음 조회에서 다시 탐지한다.
  if (cached) {
    const retryAt = Array.isArray(cached) ? retryAfter.get(cached) : undefined;
    if (retryAt === undefined || performance.now() < retryAt) return cached;
  }
  const pending = loadBuiltinProfiles(platform, probe);
  probeCache.set(platform, pending);
  const profiles = await pending;
  if (probeCache.get(platform) === pending && !expiredProbes.has(pending)) {
    probeCache.set(platform, profiles);
  }
  return profiles;
}

/** Bound automatic placement without duplicating an outstanding local probe. */
export function detectPlacementShellProfiles(platform: Platform): Promise<ShellProfile[]> {
  const attempts = placementCache;
  const existing = attempts.get(platform);
  if (existing) return existing;
  const probeCache = cache;
  const raw = detectShellProfiles(platform);
  const pending = probeCache.get(platform);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout>;
  const bounded = new Promise<ShellProfile[]>((resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      if (pending && !Array.isArray(pending)) expiredProbes.add(pending);
      reject(new Error("Local shell discovery timed out"));
    }, 5_000);
    void raw.then(
      (profiles) => {
        clearTimeout(timer);
        if (retryAfter.has(profiles)) {
          // Manual launches may use a fallback; placement requires discovery.
          if (probeCache.get(platform) === profiles) probeCache.delete(platform);
          reject(new Error("Local shell discovery failed"));
          return;
        }
        resolve(profiles);
      },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
  attempts.set(platform, bounded);
  const clear = () => {
    if (attempts.get(platform) === bounded) attempts.delete(platform);
    // Do not use a late result for a future placement; the next attempt must
    // discover again. A replacement probe owns a different cache.
    if (timedOut && probeCache.get(platform) === pending) probeCache.delete(platform);
  };
  void raw.then(clear, clear);
  return bounded;
}

/** 기본 프로필(비동기 탐지 포함) — controller deps.resolveShell용. */
export async function resolveDefaultShell(
  platform: Platform,
  preferredId: string | null,
  custom: ShellProfile[],
): Promise<ShellProfile | null> {
  const builtin = await detectShellProfiles(platform);
  return resolveProfile([...builtin, ...custom], preferredId);
}

/**
 * 마지막으로 탐지해 둔 내장 프로필(동기). 탐지 전이면 플랫폼 관례 기본값.
 * controller의 동기 resolveShell이 즉시 답해야 할 때 쓴다.
 */
export function cachedBuiltinProfiles(platform: Platform): ShellProfile[] {
  const cached = cache.get(platform);
  return Array.isArray(cached) ? cached : builtinProfiles(platform, []);
}
