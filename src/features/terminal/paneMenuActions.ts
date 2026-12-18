/**
 * 터미널 컨텍스트 메뉴에서 고른 동작을 controller로 보낸다.
 *
 * 메뉴는 오른쪽 클릭한 pane을 가리킨다. 단축키 경로(분할·확대·붙여넣기·
 * 찾기)는 초점 pane을 대상으로 하므로 먼저 초점을 그 pane에 맞춘다. 동작이
 * 끝나면 입력 초점을 터미널로 돌려준다 — 새 pane·대화상자가 초점을 가져가는
 * 동작(분할·찾기·닫기·분리·이동·새 AI 작업)은 예외다.
 */

import { resolveTheme, systemPrefersLight } from "../../app/theme";
import { t } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { openMissionCreate } from "../missions/entry";
import { openExternal } from "../security/linkOpener";
import type { HandoffSource } from "./handoff";
import type { PaneMenuAction } from "./paneContextMenu";
import { paneBackgroundColor } from "./paneBackground";
import { terminalTheme } from "./terminalPalette";
import type { SessionController } from "./sessionController";

export type PaneMenuController = Pick<
  SessionController,
  | "copySelection"
  | "pasteFromClipboard"
  | "selectAllInPane"
  | "dispatchShortcut"
  | "clearPaneScrollback"
  | "toggleBroadcast"
  | "copyText"
  | "retryPane"
  | "requestClosePanes"
  | "focusPaneTerminal"
  | "detachPaneToNewTab"
  | "paneRelief"
  | "setPaneBackgroundColor"
>;

/**
 * 수동 압력 완화(08-pressure-relief §2)의 메뉴 항목 id. 오른쪽 클릭 메뉴
 * 모델(paneContextMenu)이 아니라 pane 헤더 ⋯ 메뉴가 쓰므로 PaneMenuAction과
 * 따로 둔다 — 배분은 여기 한 곳이다.
 */
export type PaneReliefMenuAction = "reliefYield" | "reliefRestore" | "reliefProtect" | "reliefUnprotect";

/** 메뉴 id → 계약의 `session.relief` 액션. */
const RELIEF_ACTIONS: Record<PaneReliefMenuAction, "yield" | "restore" | "protect" | "unprotect"> = {
  reliefYield: "yield",
  reliefRestore: "restore",
  reliefProtect: "protect",
  reliefUnprotect: "unprotect",
};

/** 값이 필요 없는 동작(완화 메뉴 등)이 쓰는 빈 값 묶음. */
export const EMPTY_PANE_MENU_VALUES: PaneMenuValues = {
  link: null,
  cwd: null,
  repository: null,
  resumeCommand: null,
  handoffSource: null,
  backgroundColor: null,
};

/** 메뉴를 연 순간의 값 — 동작 시점에 다시 읽지 않는다(메뉴가 보여 준 그대로). */
export interface PaneMenuValues {
  link: string | null;
  cwd: string | null;
  /** 새 AI 작업에 채울 저장소 경로(git 최상위 → cwd). */
  repository: string | null;
  resumeCommand: string | null;
  handoffSource: HandoffSource | null;
  /** 이 pane에 사용자가 지정한 배경색(색 고르기의 초기값). */
  backgroundColor: string | null;
}

let latestMenuRequest = 0;

async function offerManualCopyOnFailure(
  leafId: string, text: string, result: Promise<boolean>,
  message: "terminal.contextMenu.manualCopy" | "terminal.contextMenu.openLinkFailed",
): Promise<void> {
  const request = ++latestMenuRequest;
  if (await result) return;
  const state = useWorkbenchStore.getState();
  if (request !== latestMenuRequest || state.focusedLeafId !== leafId || state.page !== "terminal" ||
      state.modal || state.missionCreate || state.renamingTabId !== null) return;
  state.openModal({ kind: "notice", message: t(message), detail: text });
}

function copyMenuText(controller: PaneMenuController, leafId: string, text: string): Promise<void> {
  return offerManualCopyOnFailure(leafId, text, controller.copyText(text), "terminal.contextMenu.manualCopy");
}

export function runPaneMenuAction(
  controller: PaneMenuController,
  leafId: string,
  action: PaneMenuAction | PaneReliefMenuAction,
  values: PaneMenuValues,
  open: (url: string) => Promise<boolean> = openExternal,
): void {
  useWorkbenchStore.getState().focusPane(leafId);
  switch (action) {
    // 수동 완화(08 §2): 데몬에 보내고 응답을 pane에 반영하는 일은 컨트롤러가
    // 한다 — 실패도 거기서 toast로 알린다. 초점은 터미널로 돌아간다.
    case "reliefYield":
    case "reliefRestore":
    case "reliefProtect":
    case "reliefUnprotect":
      void controller.paneRelief(leafId, RELIEF_ACTIONS[action]);
      break;
    case "open-link":
      if (values.link) {
        void offerManualCopyOnFailure(leafId, values.link, open(values.link), "terminal.contextMenu.openLinkFailed");
      }
      break;
    case "copy-link":
      if (values.link) void copyMenuText(controller, leafId, values.link);
      break;
    case "copy":
      void controller.copySelection();
      break;
    case "paste":
      void controller.pasteFromClipboard();
      break;
    case "select-all":
      controller.selectAllInPane(leafId);
      break;
    case "find":
      // 검색 대화상자가 입력 초점을 가져간다.
      controller.dispatchShortcut("search");
      return;
    case "clear":
      controller.clearPaneScrollback(leafId);
      break;
    case "bg-color": {
      // OS 색 고르기: 화면에 보이지 않는 color input을 한 번 클릭해
      // 네이티브 피커를 연다(메뉴 안에 폼을 두지 않아도 되게). 취소도 정리한다.
      if (typeof document === "undefined") break;
      const input = document.createElement("input");
      input.type = "color";
      // 지정한 색이 없으면 지금 보이는 배경(에이전트 색조 또는 테마)에서 시작한다 — 예전에는 검정에서 시작해 살짝만 바꾸기 어려웠다.
      const prefs = usePreferences.getState();
      const theme = terminalTheme(resolveTheme(prefs.theme, systemPrefersLight())).background;
      const agent = useWorkbenchStore.getState().panes[leafId]?.agent ?? null;
      input.value = values.backgroundColor ?? paneBackgroundColor(prefs, { custom: null, agent }, theme) ?? theme;
      input.style.position = "fixed";
      input.style.opacity = "0";
      input.style.pointerEvents = "none";
      document.body.appendChild(input);
      const cleanup = (): void => {
        const active = document.activeElement;
        input.remove();
        const state = useWorkbenchStore.getState();
        // 고르는 동안 다른 창·입력란으로 옮겼다면 그쪽 초점을 지킨다.
        if (state.page === "terminal" && state.modal === null && state.renamingTabId === null &&
            state.focusedLeafId === leafId &&
            (!active || active === document.body || active === input)) {
          controller.focusPaneTerminal(leafId);
        }
      };
      input.addEventListener("change", () => {
        controller.setPaneBackgroundColor(leafId, input.value);
        cleanup();
      });
      input.addEventListener("cancel", cleanup);
      input.click();
      return;
    }
    case "bg-reset":
      controller.setPaneBackgroundColor(leafId, null);
      break;
    case "zoom-out":
    case "zoom-reset":
    case "zoom-in":
      controller.dispatchShortcut(action);
      break;
    case "split-row":
    case "split-column":
      // 새 pane이 초점을 가져간다.
      controller.dispatchShortcut(action);
      return;
    case "broadcast":
      controller.toggleBroadcast();
      break;
    case "detach": {
      controller.detachPaneToNewTab(leafId);
      // pane이 새 탭에서 다시 그려지므로 지금 초점을 주면 옛 DOM 자리를 잡는다
      // — 다음 애니메이션 프레임에 그 터미널로 돌려준다(테스트 환경엔 rAF가 없다).
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => controller.focusPaneTerminal(leafId));
      } else {
        controller.focusPaneTerminal(leafId);
      }
      return;
    }
    case "move-to":
      // 대화상자가 입력 초점을 가져간다.
      useWorkbenchStore.getState().openModal({ kind: "move-pane", leafId });
      return;
    case "copy-cwd":
      if (values.cwd) void copyMenuText(controller, leafId, values.cwd);
      break;
    case "copy-resume":
      if (values.resumeCommand) void copyMenuText(controller, leafId, values.resumeCommand);
      break;
    case "handoff":
      if (!values.handoffSource) break;
      useWorkbenchStore.getState().openModal({ kind: "handoff", source: values.handoffSource });
      return;
    case "automation":
      // 자동 입력 화면이 열린다(새 규칙의 대상으로 이 pane을 미리 고른다).
      useWorkbenchStore.getState().openAutomation(leafId);
      return;
    case "new-mission-here":
      if (!values.repository) break;
      // 대화상자가 입력 초점을 가져간다.
      openMissionCreate(values.repository);
      return;
    case "restart":
      controller.retryPane(leafId);
      break;
    case "close":
      // 확인 대화상자·다음 pane이 초점을 정한다.
      controller.requestClosePanes([leafId]);
      return;
  }
  controller.focusPaneTerminal(leafId);
}
