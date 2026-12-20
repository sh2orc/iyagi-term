/**
 * mission 화면의 mutation client 접근 seam(05-ui O16).
 *
 * missionStore의 동기화 client(syncClient)는 읽기 최소 표면만 필요하지만,
 * 화면의 제어·생성·메시지 흐름은 Rpc 전체 표면(artifact/template/control)
 * 을 쓴다. Workbench가 마운트에서 한 번 연결한 client를 여기에 두고
 * 컴포넌트는 getter로만 꺼낸다 — 컴포넌트가 client를 props로 들고 다니면
 * 시험이 매 화면에 fake를 물려줘야 한다.
 */

import type { DaemonClient } from "../daemon/client";

let actionClient: DaemonClient | null = null;
let clientVersion = 0;
const listeners = new Set<() => void>();

/** Workbench 마운트에서 호출(동기화 구독과 같은 시점). 해제는 null 전달. */
export function setMissionClient(client: DaemonClient | null): void {
  if (actionClient === client) return;
  actionClient = client;
  clientVersion++;
  for (const listener of listeners) listener();
}

/** mutation용 client — 없으면 null(호출부는 오류를 영역에 표시한다). */
export function getMissionClient(): DaemonClient | null {
  return actionClient;
}

/** 같은 객체를 해제 후 다시 등록한 경우도 이전 연결과 구분한다. */
export function getMissionClientVersion(): number {
  return clientVersion;
}

/** 화면이 현재 client의 교체를 관찰할 수 있게 한다. */
export function subscribeMissionClient(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 시험 정리용. */
export function resetMissionClientForTests(): void {
  setMissionClient(null);
}
