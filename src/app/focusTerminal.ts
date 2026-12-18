/**
 * 입력 초점을 보고 있는 탭의 터미널로 돌려준다 — 초점이 아무 데도 없을 때만.
 *
 * xterm은 자기 입력 칸(textarea)이 초점을 가져야 키를 받는다. 분할·탭 전환·pane 닫기·
 * 대화상자나 메뉴 종료 뒤에는 있던 입력 칸이 DOM에서 빠져 초점이 body에 남고, 치는 글이
 * 아무 터미널에도 닿지 않는다(pane을 다시 눌러야 한다).
 *
 * 다른 컨트롤(입력 칸·단추·메뉴 항목)이 초점을 갖고 있으면 건드리지 않는다. 옮기는 경우:
 *   - 초점이 아무 데도 없을 때(body),
 *   - 탭 막대의 항목(탭을 눌렀으면 그 탭에서 작업하려는 뜻이다),
 *   - 다른 pane의 터미널 입력 칸(분할 뒤 다시 붙은 입력 칸이 초점을 지킨 엔진),
 *   - 호출자가 자기 것이라 밝힌 단추(`anchor`) — 그 단추로 방금 터미널을 만들었을 때.
 * 벨·토글 같은 상단 바 단추는 밝히지 않는다: 키보드로 닫은 사람은 그 단추에 머물러 다음
 * 항목으로 가야 한다.
 *
 * 보고 있는 탭이 비어 있으면(Cmd+T·탭 막대 +, 탭이 하나도 없을 때) 같은 규칙으로 그 화면의
 * "새 터미널" 단추에 초점을 준다 — Enter로 바로 셸을 연다. 예전에는 초점이 body에 남아 Cmd+T
 * 뒤에 마우스로 단추를 눌러야 했다.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { SessionController } from "../features/terminal/sessionController";
import { findLeaf } from "../features/terminal/splitTree";
import { useWorkbenchStore, type ModalState, type WorkbenchState } from "../store/workbenchStore";
// 빈 탭에서 주는 초점이 보이도록 그 화면 단추의 초점 링(workbench.css에는 없다).

const usePrePaintEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;
import "./emptyProject.css";

// 한 프레임 안에 모달까지 닫히면 메뉴가 미리 예약한 초점 이동도 무효화해야 한다.
let modalFocusRevision = 0;

export function refocusActiveTerminal(
  controller: Pick<SessionController, "focusPaneTerminal">,
  anchor?: string,
): void {
  // DOM이 갖춰진 뒤(React가 바뀐 탭·pane을 그린 뒤) 본다.
  const revision = modalFocusRevision;
  const origin = document.activeElement;
  requestAnimationFrame(() => {
    if (revision !== modalFocusRevision) return;
    const state = useWorkbenchStore.getState();
    const leafId = state.focusedLeafId;
    // 대화상자·이름 편집이 열려 있으면 그쪽 입력 칸의 것이다.
    if (state.page !== "terminal" || state.modal !== null || state.renamingTabId !== null) return;
    const tab = state.tabs.find((candidate) => candidate.id === state.activeTabId);
    const active = document.activeElement;
    let move: () => void;
    if (tab === undefined || (tab.kind === "terminal" && !tab.root)) {
      const primary = document.querySelector<HTMLElement>(".empty-project .empty-actions .primary");
      if (!primary) return;
      move = () => primary.focus();
    } else {
      // 보고 있는 pane이 활성 탭 것일 때만(AI 작업 탭을 보는 동안은 건드리지 않는다).
      if (tab.kind !== "terminal" || !tab.root || !leafId || !findLeaf(tab.root, leafId)) return;
      // 이미 보고 있는 pane의 입력 칸이다.
      if (active?.closest("[data-leaf-id]")?.getAttribute("data-leaf-id") === leafId) return;
      // 백그라운드에서 끝난 세션으로 돌아오면 입력을 받지 않는 xterm 대신 재시작 단추로 간다.
      if (state.panes[leafId]?.phase === "exited") {
        const action = document.querySelector<HTMLButtonElement>(
          ".terminal-pane.focused .pane-overlay-exited .overlay-actions button",
        );
        if (!action || action.closest("[data-leaf-id]")?.getAttribute("data-leaf-id") !== leafId) return;
        move = () => action.focus();
      } else {
        move = () => controller.focusPaneTerminal(leafId);
      }
    }
    const inTabBar = active?.closest(".tab-bar") != null;
    // 다음 프레임 전에 사용자가 탭 막대 탐색을 시작했으면 그 초점을 유지한다.
    if (inTabBar && active !== origin) return;
    const inTerminal = active?.classList.contains("xterm-helper-textarea") ?? false;
    const onCallerButton = anchor !== undefined && active?.closest(anchor) != null;
    if (active && active !== document.body && !inTabBar && !inTerminal && !onCallerButton) return;
    move();
  });
}

/** 초점이 아무 데도 없는가 — 있던 요소가 DOM에서 빠졌거나(아직 body로 정리되기 전일 수도 있다) 처음부터 없다. */
function focusIsLost(): boolean {
  const active = document.activeElement;
  return !active || active === document.body || !active.isConnected;
}

type ModalOrigin = Pick<WorkbenchState, "page" | "activeTabId" | "focusedLeafId" | "missionCreate"> & {
  element: HTMLElement;
  preserveOpener: boolean;
};

/** 지연 로딩이나 autoFocus 이전에 호출 위치를 기억한다. 팔레트에서 도움말로 이어져도 최초 호출 위치를 유지한다. */
export function useModalFocusReturn(modal: ModalState | null) {
  const origin = useRef<ModalOrigin | null>(null);
  const restored = useRef<HTMLElement | null>(null);
  usePrePaintEffect(() => useWorkbenchStore.subscribe((next, prev) => {
    if (prev.modal || !next.modal) return;
    const element = document.activeElement;
    if (!(element instanceof HTMLElement) || element.closest(".modal-backdrop")) return;
    const { page, activeTabId, focusedLeafId, missionCreate } = prev;
    origin.current = element === document.body || element.closest(".xterm") ? null
      : { element, page, activeTabId, focusedLeafId, missionCreate, preserveOpener: false };
  }), []);
  usePrePaintEffect(() => {
    restored.current = null;
    if (modal) {
      // 탭 메뉴에서 합치기·다시 묶기를 열거나 팔레트에서 다른 모달로 이어 가도 최초 호출 위치를 유지한다.
      if (origin.current) {
        origin.current.preserveOpener ||= modal.kind === "about" || modal.kind === "shortcut-help" || modal.kind === "palette" ||
          modal.kind === "memory-diagnostics" || modal.kind === "mission-list" || modal.kind === "quit" ||
          modal.kind === "search" || modal.kind === "agent-sessions" || modal.kind === "move-pane" ||
          modal.kind === "merge-tab" || modal.kind === "regroup" || modal.kind === "terminal-overview" || modal.kind === "ai-office";
      }
      return;
    }
    const target = origin.current;
    origin.current = null;
    if (!target || !focusIsLost()) return;
    const { element, page, activeTabId, focusedLeafId, missionCreate } = target;
    const state = useWorkbenchStore.getState();
    // 같은 작성 패널이 계속 열려 있으면 호출 위치로 복귀한다. 새 작성 요청의 초점은 가로채지 않는다.
    if (state.page !== page || state.activeTabId !== activeTabId || state.focusedLeafId !== focusedLeafId ||
      state.missionCreate !== missionCreate || state.renamingTabId || !element.isConnected || element.matches(":disabled") ||
      element.closest('[hidden], [inert], [aria-hidden="true"]')) return;
    element.focus({ preventScroll: true });
    // 복원한 초점을 다음 프레임의 터미널 이동에서 보호한다. 일반 탭 닫기 취소는 활성 터미널로 돌아간다.
    if (target.preserveOpener && document.activeElement === element) {
      modalFocusRevision++;
      restored.current = element;
    }
  }, [modal]);
  return restored;
}

function firstFocusable(surface: HTMLElement): HTMLElement | null {
  return surface.querySelector<HTMLElement>(
    "button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex='-1'])",
  );
}

/**
 * 표면(패널·팝오버·메뉴)의 초점 규칙 — 트리거 단추는 마우스로 눌러도 초점을 가져가지
 * 않는다(onMouseDown 기본 동작 막기). 그렇게 둔 채:
 *  - 팝오버·메뉴(`surface`를 준 것)를 마우스로 열면 초점이 안의 첫 단추로 간다(pane ⋯
 *    메뉴와 같은 규칙). 초점이 터미널에 남으면 xterm이 Esc를 자기 것으로 가져가 닫는
 *    키가 닿지 않고, Tab도 셸로 가 버린다.
 *  - 패널(`surface` 없음)은 초점을 건드리지 않는다 — 켜 둔 채 터미널에서 계속 일한다.
 *  - 닫힐 때 초점이 사라졌으면(안의 "×"나 항목을 눌러 닫음) 키보드로 연 표면은 연 단추로,
 *    마우스로 연 표면은 보고 있는 터미널로 돌려준다(refocusActiveTerminal). 터미널로
 *    보내면 Tab·Shift+Tab이 모두 셸로 가서 키보드만 쓰는 사람이 빠져나올 수 없다.
 * 초점이 다른 곳에 살아 있으면(바깥을 눌러 닫는 등) 건드리지 않는다.
 * 키보드로 여는 길(Tab·Enter)은 그대로다: 단추가 초점을 지키고, Tab으로 안으로 들어간다.
 */
export function useSurfaceFocus(
  open: boolean,
  controller: Pick<SessionController, "focusPaneTerminal"> | null,
  trigger: RefObject<HTMLElement>,
  surface?: RefObject<HTMLElement>,
): void {
  const fromKeyboardRef = useRef(false);
  const wasOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (open) {
      const button = trigger.current;
      const fromKeyboard = button !== null && document.activeElement === button;
      fromKeyboardRef.current = fromKeyboard;
      const popup = surface?.current;
      if (popup && !fromKeyboard) firstFocusable(popup)?.focus();
      return;
    }
    if (!wasOpen || !focusIsLost()) return;
    if (fromKeyboardRef.current && trigger.current?.isConnected) {
      trigger.current.focus();
      return;
    }
    if (controller) refocusActiveTerminal(controller);
  }, [open, controller, trigger, surface]);
}
