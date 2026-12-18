/**
 * Dock(macOS)·런처(Linux) 아이콘 배지: 나를 기다리는 터미널 수.
 *
 * 권한 요청·질문·응답 종료 같은 개입 알림은 탭 배지와 벨로만 보였고, 창이 뒤에 있으면 잠깐 뜨는 데스크톱
 * 알림을 놓치는 순간 몇 개의 터미널이 기다리는지 알 길이 없었다. 배지는 두 가지를 센다(같은 터미널은 한 번):
 *  - 탭에 "확인 필요" 배지가 붙은 요청(awaitingVisit) — 그 탭에 가면 꺼진다. 탭 배지·"확인이 필요한 다음
 *    터미널로 이동"과 같은 기준이다.
 *  - 창을 떠나 있는 동안(다른 앱을 보거나 창이 가려짐) 온 요청 — 보고 있던 탭에 온 요청은 탭 배지가 곧바로
 *    꺼지므로 따로 기억했다가 창으로 돌아오면 지운다.
 * 닫힌 터미널의 요청은 세지 않는다. Windows는 Tauri가 배지 숫자를 지원하지 않아(오버레이 아이콘 전용) 조용히 넘어간다.
 */

import { isTauri } from "../features/bridge/ipc";
import { useNotificationStore, type NotificationItem } from "../features/notifications/notificationStore";
import { useWorkbenchStore } from "../store/workbenchStore";

/** 배지 숫자 — 기다리는 열린 터미널 수. */
export function waitingTerminalCount(
  items: readonly NotificationItem[],
  openSessions: ReadonlySet<string>,
  arrivedWhileAway: ReadonlySet<string>,
): number {
  const waiting = new Set<string>();
  for (const { kind, sessionId, awaitingVisit } of items) {
    if (kind !== "intervention" || sessionId === null || !openSessions.has(sessionId)) continue;
    if (awaitingVisit || arrivedWhileAway.has(sessionId)) waiting.add(sessionId);
  }
  return waiting.size;
}

/** 배지를 그리는 쪽: 숫자, 또는 undefined(배지 지우기). */
export type BadgeSetter = (count: number | undefined) => Promise<void> | void;

/** Tauri 창이면 앱 배지, 브라우저면 표준 Badging API. 둘 다 없으면 null. */
export function platformBadgeSetter(): BadgeSetter | null {
  if (isTauri()) {
    return async (count) => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().setBadgeCount(count);
    };
  }
  if (typeof navigator !== "undefined" && typeof navigator.setAppBadge === "function") {
    return (count) => (count === undefined ? navigator.clearAppBadge() : navigator.setAppBadge(count));
  }
  return null;
}

/**
 * 바뀐 뒤 이만큼 조용하면 배지를 맞춘다 — 보고 있는 탭에 온 요청은 탭 배지가 다음 화면 갱신에 꺼지므로,
 * 곧바로 그리면 Dock 배지가 "1"로 깜빡였다가 사라진다.
 */
export const BADGE_SETTLE_MS = 300;

/** 사용자가 창을 떠나 있는가 — 다른 앱이 앞에 있거나 창이 가려졌다. */
function awayFromWindow(): boolean {
  return typeof document !== "undefined" && (document.hidden || !document.hasFocus());
}

/** 알림·터미널이 바뀔 때마다 배지를 맞춘다. 반환값은 해제 함수(배지도 지운다). */
export function startDockBadgeSync(setBadge: BadgeSetter, isAway: () => boolean = awayFromWindow): () => void {
  const arrivedWhileAway = new Set<string>();
  let known = new Set(useNotificationStore.getState().items.map((item) => item.id));
  let shown = 0;
  let retryPending = false;
  let stopped = false;
  let badgeWrite: Promise<void> = Promise.resolve();
  const show = (count: number): void => {
    const retry = retryPending && count === shown;
    if (count === shown && !retry) return;
    retryPending = false;
    shown = count;
    // 비동기 OS 호출이 역순으로 끝나 이전 숫자가 지우기를 덮지 않게 한다.
    // 권한이 없거나 창이 사라져도 다음 갱신은 계속 시도한다.
    const write: Promise<void> = badgeWrite
      .then(() => setBadge(count > 0 ? count : undefined))
      .catch(() => {
        // 마지막 요청만 한 번 재시도한다. 대기 중 새 요청이 오면 최신 개수를 다시 계산한다.
        if (stopped || retry || badgeWrite !== write) return;
        retryPending = true;
        schedule(false);
      });
    badgeWrite = write;
  };
  const render = (): void => {
    const openSessions = new Set<string>();
    for (const pane of Object.values(useWorkbenchStore.getState().panes)) {
      if (typeof pane.sessionId === "string") openSessions.add(pane.sessionId);
    }
    show(waitingTerminalCount(useNotificationStore.getState().items, openSessions, arrivedWhileAway));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  // 터미널 쪽 변화는 이미 잡힌 맞춤을 미루지 않는다 — 일하는 AI pane마다 제목 스피너가 약 1초에 한 번 바뀌어,
  // 여럿이면 300 ms보다 자주 와 배지가 영영 그려지지 않았다. 알림 변화는 그대로 미룬다(깜빡임 방지).
  const schedule = (restart = true): void => {
    if (timer !== undefined && !restart) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      render();
    }, BADGE_SETTLE_MS);
  };
  const stopItems = useNotificationStore.subscribe((state, previous) => {
    if (state.items !== previous.items) {
      const away = isAway();
      for (const item of state.items) {
        if (!known.has(item.id) && away && item.kind === "intervention" && item.sessionId !== null) {
          arrivedWhileAway.add(item.sessionId);
        }
      }
      known = new Set(state.items.map((item) => item.id));
    }
    schedule();
  });
  const stopPanes = useWorkbenchStore.subscribe((state, previous) => {
    if (state.panes !== previous.panes) schedule(false);
  });
  const back = (): void => {
    if (isAway() || arrivedWhileAway.size === 0) return;
    arrivedWhileAway.clear();
    schedule();
  };
  window.addEventListener("focus", back);
  document.addEventListener("visibilitychange", back);
  render();
  return () => {
    stopped = true;
    clearTimeout(timer);
    stopItems();
    stopPanes();
    window.removeEventListener("focus", back);
    document.removeEventListener("visibilitychange", back);
    show(0);
  };
}
