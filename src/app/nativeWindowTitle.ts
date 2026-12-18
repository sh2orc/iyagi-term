/**
 * Workbench가 만든 창 제목(document.title — 보고 있는 터미널·에이전트·"● 작업 중/◌ 확인 대기")을 네이티브 창에도
 * 옮긴다. Tauri 2는 document.title을 창에 옮기지 않아(on_document_title_changed를 달지 않았다) 타이틀바·Window
 * 메뉴·Mission Control·Alt+Tab·작업 표시줄에는 늘 "IYAGI Terminal"만 보였다 — 브라우저 미리보기에서만 보이던 신호다.
 *
 * 한 번에 하나만 보내고 그동안 바뀐 제목은 마지막 것만 보낸다 — 빠르게 바뀔 때 늦게 도착한 옛 제목이 남지 않게.
 * 브라우저에서는 document.title이 곧 탭 제목이라 할 일이 없다.
 */

import { isTauri } from "../features/bridge/ipc";

let pending: string | null = null;
let sending = false;

export function syncNativeWindowTitle(title: string): void {
  if (!isTauri()) return;
  pending = title;
  if (sending) return;
  sending = true;
  void (async () => {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      while (pending !== null) {
        const next: string = pending;
        pending = null;
        try {
          await getCurrentWindow().setTitle(next);
        } catch {
          // 문서 제목은 이미 바뀌었으므로 일시적인 IPC 실패 뒤에는 한 번 더 보낸다.
          // 기다리는 새 제목이 있으면 낡은 제목은 재시도하지 않는다.
          if (pending !== null) continue;
          try {
            await getCurrentWindow().setTitle(next);
          } catch {
            continue;
          }
        }
        // 전송 중 원래 화면으로 돌아왔다면 방금 적용한 제목이 이미 최신이다.
        if (pending === next) pending = null;
      }
    } catch {
      // API를 불러오지 못했다(시험 환경 등) — 다음 호출이 다시 시도한다.
    } finally {
      sending = false;
    }
  })();
}
