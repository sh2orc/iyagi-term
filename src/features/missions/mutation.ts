/**
 * mutation 공용 흐름(01 §2 CAS · 05-ui §10).
 *
 * 화면이 들고 있는 mission prop은 한 박자 늦을 수 있다. 전송 직전 store의
 * 최신 mission으로 요청을 만들고, REVISION_CONFLICT면 한 번만 다시 동기화한
 * 뒤 최신 revision으로 다시 만든다. attempt는 호출될 때마다 새 request_id를
 * 담아야 한다(같은 id + 다른 expected_revision은 REQUEST_CONFLICT다).
 */

import type { Mission } from "../../generated/Mission";
import { getMissionClient } from "./clientAccess";
import { useMissionStore } from "./store";
import { StaleActionError, isRevisionConflict } from "./errors";

function latestMission(missionId: string): Mission | null {
  return useMissionStore.getState().missions[missionId] ?? null;
}

/**
 * attempt(latest)를 보낸다. attempt가 null을 돌려주면(행동이 더 이상 유효하지
 * 않음) StaleActionError. 충돌이면 동기화가 완료되고 revision이 바뀌었을 때만
 * 1회 재시도하며, 동기화 실패나 재충돌 시 원래 오류를 던진다.
 */
export async function mutateWithResync<T>(
  missionId: string,
  attempt: (mission: Mission) => Promise<T> | null,
): Promise<T> {
  const client = getMissionClient();
  const first = latestMission(missionId);
  const pending = first ? attempt(first) : null;
  if (pending === null) throw new StaleActionError();
  try {
    return await pending;
  } catch (error) {
    if (!isRevisionConflict(error)) throw error;
    // attempt는 처음 선택한 연결을 사용하므로 다른 연결의 revision으로 재전송하지 않는다.
    if (getMissionClient() !== client) throw new StaleActionError();
    await useMissionStore.getState().syncMission(missionId);
    if (getMissionClient() !== client) throw new StaleActionError();
    // syncMission은 오류를 던지는 대신 상태에 기록한다. 다른 연결의 동기화가
    // 진행 중이거나 새 이벤트를 아직 반영하지 못한 경우에도 재시도하면 안 된다.
    const status = useMissionStore.getState().sync[missionId];
    if (status && (status.loading || status.dirty || status.error !== null)) throw error;
    const refreshed = latestMission(missionId);
    if (refreshed && refreshed.revision === first?.revision) throw error;
    const retry = refreshed ? attempt(refreshed) : null;
    if (retry === null) throw new StaleActionError();
    try {
      return await retry;
    } catch (second) {
      if (isRevisionConflict(second)) throw error;
      throw second;
    }
  }
}
