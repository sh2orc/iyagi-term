/**
 * 앱을 업데이트한 뒤에도 백그라운드 데몬은 옛 프로세스로 계속 돈다 — 새 앱은 그 데몬에
 * 다시 붙을 뿐이라 고친 코드는 데몬을 재시작해야 적용된다(02-runner §1). 재시작을 권하는
 * 판정(`daemon_outdated`: 재시작하면 디스크의 다른 빌드로 바뀐다는 뜻)은 지금까지 설정 ›
 * 일반의 재시작 행과 자동 입력 화면만 보였다. 터미널 화면에 있으면 옛 데몬에 붙은 채 새
 * 기능의 오류를 받기 쉽다(0.1.28 앱이 0.1.27 데몬에게 `invalid handoff action`).
 *
 * 제어기가 연결됐다고 관찰할 때마다(transportFeed) 상태를 읽어, 답을 얻는 처음에 옛
 * 데몬이면 안내를 한 번 띄운다. 안내일 뿐 재시작하지 않는다 — 열린 터미널이 모두
 * 끝나는 일은 사용자가 때를 고른다.
 */

import { tauriIpcAdapter, isTauri } from "../bridge/ipc";
import { t } from "../../i18n";
import { flashToast } from "../../store/workbenchStore";

/**
 * 자동 입력 화면의 같은 안내에 재시작 위치를 덧붙인다 — 토스트는 단추가 없어서다.
 * 새 문구를 사전에 더하지 않는다: 등록된 모든 문구가 섹션 파일과 일치해야 한다는
 * 계약(src/i18n/i18n.test.ts)이 있고, 이 두 문구는 시작 사전에 이미 있다.
 */
export function outdatedDaemonNoticeText(): string {
  return `${t("automation.daemonOutdated")} (${t("automation.openDaemonSettings")})`;
}

export interface OutdatedDaemonStatus {
  controlAlive: boolean;
  daemonOutdated: boolean;
}

/**
 * 답을 얻는 처음에 한 번만 판정한다. 연결이 아니거나 읽기가 실패하면 아직 모르는
 * 것이므로 다음 관찰에서 다시 읽는다.
 */
export function createOutdatedDaemonNotice(deps: {
  read(): Promise<OutdatedDaemonStatus | null>;
  notify(): void;
}): { check(): Promise<void>; isSettled(): boolean } {
  let settled = false;
  let reading: Promise<void> | null = null;
  return {
    check: () => {
      if (settled) return Promise.resolve();
      if (reading) return reading;
      reading = (async () => {
        const status = await deps.read().catch(() => null);
        if (!status?.controlAlive) return;
        settled = true;
        if (status.daemonOutdated) deps.notify();
      })()
        .catch(() => undefined)
        .finally(() => {
          reading = null;
        });
      return reading;
    },
    isSettled: () => settled,
  };
}

function createLive() {
  return createOutdatedDaemonNotice({
    read: () =>
      tauriIpcAdapter
        .invoke<{ control_alive?: boolean; daemon_outdated?: boolean }>("bridge_connection_status")
        .then((status) => ({
          controlAlive: status?.control_alive === true,
          daemonOutdated: status?.daemon_outdated === true,
        })),
    notify: () => flashToast(outdatedDaemonNoticeText()),
  });
}

let live = createLive();

/** 연결됐다고 관찰될 때마다 부른다 — 답을 한 번 얻으면 더 읽지 않는다. */
export function noticeOutdatedDaemon(): void {
  // 브라우저 미리 보기와 node 시험에는 Tauri IPC가 없다.
  if (!isTauri()) return;
  void live.check();
}

export function resetOutdatedDaemonNoticeForTests(): void {
  live = createLive();
}
