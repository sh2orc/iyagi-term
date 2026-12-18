import type { Mission } from "../../generated/Mission";
import { newRequestId } from "./requestId";

// 기존 순차 기록은 through까지, 병렬 기록은 전 항목이 이미 전송됐을 수 있다.
export const BATCH_KEY = "iyagi.mission-sequence.v1";
type Request = { id: string; revision: string; requestId: string; skippedFailure?: true };
export type Sequence = {
  mode?: "sequential";
  through: number;
  requests: Request[];
};
export type Parallel = { mode: "parallel"; requests: Request[]; through?: never };

export function newBatch(missions: Mission[], mode: "parallel" | "sequential"): Sequence | Parallel {
  const requests = missions.map(({ id, revision }) => ({ id, revision, requestId: newRequestId() }));
  return mode === "parallel" ? { mode, requests } : { through: -1, requests };
}

export function parseBatch(raw: string): Sequence | Parallel | null {
  let value: Sequence | Parallel;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(value?.requests) || value.requests.length < 2) return null;
  if (value.mode === "parallel") {
    if (value.through !== undefined) return null;
  } else if ((value.mode !== undefined && value.mode !== "sequential") ||
      !Number.isInteger(value.through) || value.through < 0 || value.through >= value.requests.length) return null;
  const ids = new Set<string>();
  const keys = new Set<string>();
  for (const [index, row] of value.requests.entries()) {
    if (!row || typeof row.id !== "string" || !row.id.trim() || ids.has(row.id) ||
        (row.skippedFailure !== undefined && (value.mode === "parallel" || row.skippedFailure !== true || index >= value.through)) ||
        typeof row.revision !== "string" || !/^(0|[1-9]\d*)$/.test(row.revision) ||
        typeof row.requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.requestId)
        || keys.has(row.requestId)) return null;
    ids.add(row.id);
    keys.add(row.requestId);
  }
  return value;
}

// 다른 창이 진행하거나 취소한 대기열을 이전 기록으로 덮지 않는다.
export function replaceSequence(expected: string | null, next: string | null): boolean {
  try {
    if (localStorage.getItem(BATCH_KEY) !== expected) return false;
    if (next === null) localStorage.removeItem(BATCH_KEY);
    else localStorage.setItem(BATCH_KEY, next);
    return localStorage.getItem(BATCH_KEY) === next;
  } catch {
    return false;
  }
}
