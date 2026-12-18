/**
 * 터미널 메모리 진단(W1-11 매트릭스의 프론트 측 데이터 소스).
 *
 * pane별 살아 있는 터미널 수·저널 사용량·scrollback 설정값을 모아
 * "32세션 × scrollback × 재생" 매트릭스의 실측 근거로 쓴다.
 * 측정은 JS 힙(useMemoryInfo) — webview에서만 유효하고 node 시험은
 * 구조만 검증한다.
 */

import type { WorkbenchState } from "../../store/workbenchStore";
import type { PreferenceValues } from "../../store/preferences";
import { SCROLLBACK_ASSUMED_COLS, SCROLLBACK_BYTES_PER_CELL } from "../settings/scrollbackEstimate";

export interface PaneMemoryEntry {
  leafId: string;
  sessionId: string | null;
  phase: string;
  /** 표시용 제목. */
  title: string;
}

export interface MemoryDiagnostics {
  liveTerminals: number;
  totalPanes: number;
  scrollbackLines: number;
  /** 전체 pane의 추정 상한: 실제 버퍼 생성 여부·사용량과는 다르다. */
  scrollbackBudgetBytes: number;
  panes: PaneMemoryEntry[];
  /** performance.memory — Chromium webview에서만 존재. */
  jsHeap: { usedBytes: number; totalBytes: number; limitBytes: number } | null;
}

interface MemoryInfoLike {
  usedJSHeapSize: number;
  totalJSHeapSize: number;
  jsHeapSizeLimit: number;
}

function readJsHeap(): MemoryDiagnostics["jsHeap"] {
  try {
    const memory = (globalThis as { performance?: { memory?: MemoryInfoLike } }).performance?.memory;
    if (!memory) return null;
    const usedBytes = memory.usedJSHeapSize;
    const totalBytes = memory.totalJSHeapSize;
    const limitBytes = memory.jsHeapSizeLimit;
    if (![usedBytes, totalBytes, limitBytes].every((value) =>
      typeof value === "number" && Number.isFinite(value) && value >= 0)) return null;
    return { usedBytes, totalBytes, limitBytes };
  } catch {
    // Optional WebView memory APIs can be inaccessible; pane diagnostics remain useful.
    return null;
  }
}

export function collectMemoryDiagnostics(
  state: Pick<WorkbenchState, "panes">,
  prefs: Pick<PreferenceValues, "scrollbackLines">,
): MemoryDiagnostics {
  const panes = Object.values(state.panes);
  const live = panes.filter((p) => p.phase === "live" || p.phase === "replaying");
  const scrollbackLines = prefs.scrollbackLines;
  // 설정 → 터미널의 스크롤백 안내와 같은 어림(셀당 12바이트 × 200열)을 쓴다 — 예전의 줄당 120바이트는
  // xterm 버퍼(셀당 12바이트)를 열 배 넘게 낮춰 잡아 두 화면의 숫자가 달랐다. 실측은 jsHeap으로 보강한다.
  const avgLineBytes = SCROLLBACK_ASSUMED_COLS * SCROLLBACK_BYTES_PER_CELL;
  return {
    liveTerminals: live.length,
    totalPanes: panes.length,
    scrollbackLines,
    // 종료된 pane과 숨은 탭의 터미널도 기존 스크롤백을 보유할 수 있다.
    scrollbackBudgetBytes: panes.length * scrollbackLines * avgLineBytes,
    panes: panes.map((p) => ({
      leafId: p.leafId,
      sessionId: p.sessionId,
      phase: p.phase,
      title: p.title,
    })),
    jsHeap: readJsHeap(),
  };
}

/** 진단을 클립보드용 텍스트로 직렬화 — 사용자가 이슈에 붙일 수 있게. */
export function formatMemoryDiagnostics(d: MemoryDiagnostics): string {
  const lines = [
    `iyagi memory diagnostics`,
    `  live terminals: ${d.liveTerminals} / ${d.totalPanes} panes`,
    `  scrollback: ${d.scrollbackLines} lines/pane`,
    `  scrollback budget (est, all panes): ${(d.scrollbackBudgetBytes / 1024 / 1024).toFixed(1)} MiB`,
    d.jsHeap
      ? `  JS heap: ${(d.jsHeap.usedBytes / 1024 / 1024).toFixed(1)} / ${(d.jsHeap.totalBytes / 1024 / 1024).toFixed(1)} MiB (limit ${(d.jsHeap.limitBytes / 1024 / 1024).toFixed(0)} MiB)`
      : `  JS heap: not available`,
    `  panes:`,
  ];
  const prefixCounts = new Map<string, number>();
  for (const { leafId } of d.panes) {
    const prefix = leafId.slice(0, 8);
    prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
  }
  for (const p of d.panes) {
    // User-supplied titles can contain line separators; keep one row per pane.
    const title = p.title.replace(/[\r\n\u2028\u2029]+/g, " ");
    const prefix = p.leafId.slice(0, 8);
    const id = prefixCounts.get(prefix) === 1 ? prefix : p.leafId;
    lines.push(`    ${id} [${p.phase}] ${title}`);
  }
  return lines.join("\n");
}
