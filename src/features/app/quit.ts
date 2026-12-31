/**
 * 앱 종료 포트(Tauri ↔ 프론트).
 *
 * 데몬은 앱과 분리돼 있어 앱을 끝내도 터미널은 살아남는다. 그래서 종료는
 * "터미널을 두고 창만 끝낼지, 터미널도 함께 끝낼지"를 먼저 묻는 흐름이다
 * (src-tauri/src/quit.rs와 짝):
 *
 *  Rust `ExitRequested`(트레이 종료·마지막 창 파괴) ─emit→ `iyagi://quit-requested`
 *    → 프론트 `ack()`(워치독 해제) → 대화상자 → `exit()` 또는 `cancel()`.
 *  macOS 앱 메뉴 Quit(Cmd+Q)와 팔레트는 프론트에서 바로 같은 대화상자를
 *  띄운다(nativeMenu.ts가 메뉴 막대를 만들 때 Quit을 시스템 항목 대신 앱 항목으로 둔다).
 *  macOS가 앱을 끝낼 때(Dock의 종료, 로그아웃)는 묻지 않는다: 셸이 끝내기 전에 보내는
 *  `iyagi://terminate-requested`에 터미널을 남기는 종료와 같은 저장으로 답한다
 *  (src-tauri/src/quit/terminate.rs). 그 저장은 `saveBeforeSystemQuit`으로 등록한 쪽이 하고,
 *  없으면 `exit()`의 저장만 한다.
 *
 * 브라우저 미리보기·node 시험에는 Tauri가 없으므로 포트는 주입식이다.
 */

import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { IpcAdapter } from "../bridge/ipc";
import { tauriIpcAdapter } from "../bridge/ipc";
import { TerminalProjects } from "../../store/terminalProjects";
import { flushWorkspaceSave } from "../../store/workspaceStorage";
import { storageCommitted, watchStorageWrites } from "./storageCommit";

/** src-tauri/src/quit.rs `QUIT_REQUESTED_EVENT`와 동일. */
export const QUIT_REQUESTED_EVENT = "iyagi://quit-requested";
/** src-tauri/src/quit/terminate.rs `TERMINATE_REQUESTED_EVENT`와 동일. */
export const TERMINATE_REQUESTED_EVENT = "iyagi://terminate-requested";
// 페이지 하나에 한 번만 듣는다(개발 모드는 포트를 두 번 만든다).
let terminateWatched = false;
// app_quit_ack의 답: 셸이 종료 직전에 웹뷰 저장소를 디스크에 맞춘다(src-tauri/src/quit/storage_sync.rs, 현재 macOS).
// 답을 주지 않는 옛 셸이나 맞추지 못하는 플랫폼은 false다. 셸의 답이라 포트들이 함께 쓴다: macOS가 끝낼 때는
// 묻는 단계(ack) 없이 컨트롤러의 포트가 `exit()`을 하고, 그 포트는 요청을 듣는 포트와 다를 수 있다.
let shellSyncsStorage: Promise<boolean> = Promise.resolve(false);
// 이 페이지가 `exit()`을 부른 횟수: 등록된 저장이 `exit()`까지 갔는지 본다.
let exits = 0;
let systemQuitSave: (() => Promise<unknown>) | null = null;

/**
 * macOS가 앱을 끝내기 직전에 창 배치 말고도 저장할 것이 있는 쪽이 등록한다(화면 스냅샷, 보내지 않은 초안).
 * `save`는 종료 포트의 `exit()`으로 끝나야 한다: `controller.confirmQuit(false)`. 돌려준 함수가 등록을 푼다.
 */
export function saveBeforeSystemQuit(save: () => Promise<unknown>): () => void {
  systemQuitSave = save;
  return () => {
    if (systemQuitSave === save) systemQuitSave = null;
  };
}

/** 셸은 macOS의 종료를 미뤄 두고 답(app_quit)을 기다린다. 상한이 있다: 넘으면 답 없이 끝낸다. */
async function answerSystemQuit(port: QuitPort): Promise<void> {
  // 창 배치는 먼저 쓴다: 아래 저장이 길어져 셸이 먼저 끝내도 남는다.
  flushWorkspaceSave();
  const before = exits;
  try {
    await systemQuitSave?.();
  } catch {
    // 저장에 실패해도 종료는 이어 간다.
  }
  // 등록된 저장이 없거나 exit()에 닿지 못했으면 직접 답한다.
  if (exits === before) await port.exit();
}

export interface QuitPort {
  /** 종료 요청을 받았다(대화상자를 띄우거나 바로 결정한다) — Rust 워치독 해제. */
  ack(): Promise<void>;
  /** 최종 종료. 터미널 종료 여부는 호출 전에 데몬에 반영돼 있어야 한다. */
  exit(): Promise<void>;
  /** 사용자가 취소했다. */
  cancel(): Promise<void>;
  /**
   * 대화상자를 띄우기 전에 창을 보이게 한다(트레이에 숨어 있던 경우).
   * 묻지 않고 바로 끝나는 경로에서는 부르지 않아 창이 깜빡이지 않는다.
   */
  reveal(): Promise<void>;
}

export function tauriQuitPort(
  ipc: IpcAdapter = tauriIpcAdapter,
  listenImpl: QuitListener = (event, cb) => listen(event, () => cb()),
): QuitPort {
  watchStorageWrites();
  const call = (command: string): Promise<void> =>
    ipc.invoke<void>(command).catch(() => undefined);
  const askShell = (args?: Record<string, unknown>): Promise<void> => {
    shellSyncsStorage = ipc.invoke<boolean>("app_quit_ack", args).then((syncs) => syncs === true, () => false);
    return shellSyncsStorage.then(() => undefined);
  };
  const port: QuitPort = {
    ack: () => askShell(),
    exit: async () => {
      exits += 1;
      // 네이티브 종료는 pagehide 없이 페이지를 끝낸다: 1초 간격으로 모아 쓰는 배치 저장의 마지막 변경을 먼저 쓴다.
      flushWorkspaceSave();
      // 그 배치가 데몬에 올라가 리비전이 기록될 때까지 최대 1초 기다린다: 업로드 도중에 끝나면 데몬에는 이전 배치가 남아
      // 다음 실행이 로컬의 최신 배치와 충돌한다고 알린다.
      await TerminalProjects.uploadsSettled(1_000);
      // 방금 쓴 값(마지막 배치, 리비전 기록, 종료 선택)은 웹뷰가 아직 디스크에 커밋하지 않았을 수 있다:
      // 셸이 app_quit에서 맞춰 주면 쓰기가 저장소 프로세스에 도착한 것만 확인하고, 아니면 커밋될 시간을 준다.
      await storageCommitted(await shellSyncsStorage);
      return ipc.invoke<void>("app_quit");
    },
    cancel: () => call("app_quit_cancel"),
    reveal: async () => {
      try {
        // theme.ts와 같은 이유로 동적 import — node 시험에서 창 모듈을 싣지 않는다.
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const window = getCurrentWindow();
        // 트레이의 ‘열기’와 같은 순서로 복원한다. 복원에 실패해도 숨긴 창은 표시한다.
        await window.unminimize().catch(() => undefined);
        await window.show();
        await window.setFocus();
      } catch {
        // 창이 없으면(브라우저) 대화상자만으로 충분하다.
      }
    },
  };
  // 듣기 시작한 뒤에 알린다: 셸은 듣지 않는 페이지를 기다리지 않는다. Tauri가 없으면(브라우저, node 시험)
  // 듣지 못하고 알리지도 않는다.
  if (!terminateWatched) {
    terminateWatched = true;
    void listenImpl(TERMINATE_REQUESTED_EVENT, () => void answerSystemQuit(port).catch(() => undefined))
      .then(() => askShell({ terminateSaves: true }))
      .catch(() => undefined);
  }
  return port;
}

export type QuitListener = (event: string, handler: () => void) => Promise<UnlistenFn>;

/**
 * Rust가 보낸 종료 요청을 받는다. 반환 해제 함수는 언마운트에서 부른다
 * (StrictMode의 즉시 재마운트에서도 리스너가 두 번 남지 않게).
 */
export function listenQuitRequested(
  handler: () => void,
  listenImpl: QuitListener = (event, cb) => listen(event, () => cb()),
): Promise<UnlistenFn> {
  return listenImpl(QUIT_REQUESTED_EVENT, handler);
}
