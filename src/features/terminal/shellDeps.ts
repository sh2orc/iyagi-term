/**
 * 셸 프로필 deps seam — App이 SystemProbe를 주입하고 Workbench가 소비한다
 * (managedRunDeps와 같은 패턴: 모듈 스코프 1줄 wiring).
 */

import type { SystemProbe } from "../bridge/systemProbe";
import type { Platform } from "./shortcuts";
import { builtinProfiles, resolveProfile, type ShellProfile } from "./shellProfiles";

let probe: SystemProbe | null = null;
let cache = new Map<Platform, ShellProfile[] | Promise<ShellProfile[]>>();

export function setShellProbe(next: SystemProbe | null): void {
  if (probe !== next) cache = new Map();
  probe = next;
}

async function loadBuiltinProfiles(platform: Platform, source: SystemProbe | null): Promise<ShellProfile[]> {
  try {
    return builtinProfiles(platform, source ? await source.listShells() : []);
  } catch {
    return builtinProfiles(platform, []);
  }
}

/** 시작 화면과 메뉴가 동시에 열려도 같은 플랫폼의 셸은 한 번만 탐지한다. */
export async function detectShellProfiles(platform: Platform): Promise<ShellProfile[]> {
  // 탐지 도중 probe가 바뀌면 이전 결과는 요청이 시작된 캐시에만 기록한다.
  const probeCache = cache;
  const cached = probeCache.get(platform);
  if (cached) return cached;
  const pending = loadBuiltinProfiles(platform, probe);
  probeCache.set(platform, pending);
  const profiles = await pending;
  probeCache.set(platform, profiles);
  return profiles;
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
