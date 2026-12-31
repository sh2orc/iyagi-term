import { useEffect, useState } from "react";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";

// 응답 전 새로고침에도 남도록 전송 전에 기록한다. 입력·목표·터미널 정보는 저장하지 않는다.
const prefix = "iyagi.automation.unconfirmed.";
const changed = "iyagi-automation-recovery";
const fallback = new Map<string, string>();

function unresolvedFire(ruleId: string): string | null {
  try {
    return fallback.get(ruleId) ?? localStorage.getItem(prefix + ruleId)?.replace(/^pending:/, "") ?? null;
  } catch {
    return fallback.get(ruleId) ?? null;
  }
}

function storeFire(ruleId: string, requestId: string, pending: boolean): void {
  try {
    localStorage.setItem(prefix + ruleId, pending ? "pending:" + requestId : requestId);
    // 저장이 복구되면 다른 탭에서 확인한 결과를 메모리의 이전 기록이 가리지 않도록 한다.
    fallback.delete(ruleId);
  } catch {
    fallback.set(ruleId, requestId);
  }
}

// 응답을 기다리는 동안에는 기존 탭 간 잠금 안내를 유지한다. 창이 사라져
// 응답을 받을 수 없는 경우에는 복원이나 다음 실행 시 이 ID부터 확인한다.
export function beginFire(ruleId: string, requestId: string): boolean {
  if (unresolvedFire(ruleId)) {
    window.dispatchEvent(new Event(changed));
    return false;
  }
  storeFire(ruleId, requestId, true);
  return true;
}

export function recoverFire(ruleId: string, requestId: string): void {
  if (unresolvedFire(ruleId) !== requestId) return;
  storeFire(ruleId, requestId, false);
  window.dispatchEvent(new Event(changed));
}

export function acknowledgeFire(ruleId: string, requestId: string): void {
  if (unresolvedFire(ruleId) !== requestId) return;
  fallback.delete(ruleId);
  try {
    localStorage.removeItem(prefix + ruleId);
  } catch {
    // 저장소를 사용할 수 없는 창에서도 메모리의 확인 상태는 갱신한다.
  }
  window.dispatchEvent(new CustomEvent(changed, { detail: ruleId }));
}

// fire_now 예약에는 automation.changed가 없다. 같은 창과 다른 탭에서 접수 응답을
// 본 뒤 다음 엔진 틱(500ms)을 한 번 기다린다. 실행 여부는 데몬 목록으로만 확인한다.
export function watchFireReceipts(refresh: (ruleId: string) => void): () => void {
  const local = (event: Event) => {
    if (event instanceof CustomEvent && typeof event.detail === "string") refresh(event.detail);
  };
  const remote = (event: StorageEvent) => {
    if (event.key?.startsWith(prefix) && event.oldValue?.startsWith("pending:") && !event.newValue) {
      refresh(event.key.slice(prefix.length));
    }
  };
  window.addEventListener(changed, local);
  window.addEventListener("storage", remote);
  return () => {
    window.removeEventListener(changed, local);
    window.removeEventListener("storage", remote);
  };
}

function readRecoveries() {
  const requests = new Map(fallback);
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue;
      const rule = key.slice(prefix.length);
      const id = unresolvedFire(rule);
      if (id) requests.set(rule, id);
    }
  } catch {
    // 저장소 접근이 차단된 환경에서는 현재 창에서만 복구한다.
  }
  return requests;
}

export function useFireRecoveries() {
  const [requests, setRequests] = useState(readRecoveries);
  useEffect(() => {
    const refresh = () => setRequests(readRecoveries());
    const sync = (event: StorageEvent) => {
      if (event.newValue?.startsWith("pending:")) return;
      if (event.key === null || event.key.startsWith(prefix)) refresh();
    };
    window.addEventListener("storage", sync);
    window.addEventListener(changed, refresh);
    refresh();
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(changed, refresh);
    };
  }, []);
  return requests;
}

// 최근 기록, 누적 횟수, 다른 요청의 성공은 이 요청이 끝났다는 증거가 아니다.
export function fireOutcome(targets: readonly AutomationTargetState[], requestId: string) {
  const receipts = targets.flatMap(t => t.manual_fire?.request_id === requestId ? [t.manual_fire] : []);
  if (receipts.some(r => r.status === "pending")) return "pending";
  if (!receipts.length || receipts.some(r => r.target_count !== receipts.length)) return "unconfirmed";
  // 일부만 취소됐거나 다른 요청의 대상이면 미입력을 단정하지 않는다.
  // 쓰기를 시작하기 전에 대상이 끝났다 — 터미널에 닿은 것이 없으니 결과 미확인이 아니다.
  if (receipts.every(r => r.status === "not_run")) return "not_run";
  // 그런 터미널이 섞였으면 나머지 터미널의 결과로 읽는다 — 결과를 모르는 터미널이 없는데 미확인이라 하지 않는다.
  const ran = receipts.filter(r => r.status !== "not_run");
  if (ran.every(r => r.status === "cancelled")) return "cancelled";
  if (ran.every(r => r.status === "completed")) return ran.length === receipts.length ? "completed" : "partly_not_run";
  if (ran.every(r => r.status === "failed")) return "failed";
  return "unconfirmed";
}
