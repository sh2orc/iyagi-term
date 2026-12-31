/**
 * 데몬이 실제로 답하는지 확인한다.
 *
 * 데몬이 멈춰도(교착·일시 정지) 소켓은 열려 있어, 연결이 닫혔는지만 보는 브리지 상태
 * (`bridge_connection_status`)는 계속 연결됨이다. 그래서 메모리만 읽는 가벼운 RPC에 답이
 * 오는지 따로 본다. 표시만 바꾼다 — 연결을 끊거나 다시 붙지 않으므로 터미널은 그대로고,
 * 데몬이 깨어나 답하면 표시도 돌아온다.
 */

import { isTauri, tauriIpcAdapter } from "../bridge/ipc";

const ASK_EVERY_MS = 10_000;

let unresponsive = false;
let asking = false;
/** 다음에 물을 때. 첫 연결은 hello가 방금 답을 확인했으므로 한 간격 뒤부터 묻는다. */
let askAt: number | null = null;

/** 브리지의 제한 시간(5초)을 넘긴 경우만 무응답이다 — 거절이나 닫힌 연결도 답으로 친다. */
async function answered(): Promise<boolean> {
  try {
    await tauriIpcAdapter.invoke("bridge_rpc", { id: crypto.randomUUID(), method: "gateway.status", params: {} });
    return true;
  } catch (error) {
    return (error as { details?: { reason_code?: string } } | null)?.details?.reason_code !== "rpc_deadline";
  }
}

export function isDaemonUnresponsive(): boolean {
  return unresponsive;
}

/** 연결됐다고 관찰될 때마다 부른다. 바쁜 순간을 멈춤으로 보지 않도록 두 번 이어서 답이 없어야 무응답이다. */
export function checkDaemonResponse(): void {
  askAt ??= Date.now() + ASK_EVERY_MS;
  if (!isTauri() || asking || Date.now() < askAt) return;
  asking = true;
  void (async () => {
    unresponsive = !(await answered()) && !(await answered());
    askAt = Date.now() + (unresponsive ? 0 : ASK_EVERY_MS);
    asking = false;
  })();
}

export function resetDaemonResponseForTests(): void {
  unresponsive = asking = false;
  askAt = null;
}
