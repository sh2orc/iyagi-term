import type { DialogHTMLAttributes } from "react";

export const MODAL_TAB_STOPS = [
  "button:not(:disabled)",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "a[href]",
  "summary",
  '[contenteditable="true"]',
  "[tabindex]:not([tabindex='-1'])",
].join(",");

const HIDDEN = '[hidden], [inert], [aria-hidden="true"]';

function isTabStop(control: HTMLElement): boolean {
  return !control.closest(HIDDEN) && isFocusable(control);
}

function isFocusable(control: HTMLElement): boolean {
  return control.tabIndex >= 0 && !control.matches(':disabled, input[type="hidden"]') &&
    (control.checkVisibility?.({ visibilityProperty: true }) ?? true);
}

export function modalControls(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(MODAL_TAB_STOPS)).filter(isTabStop);
}

type TabKeyEvent = Pick<globalThis.KeyboardEvent,
  "key" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey" | "defaultPrevented" | "preventDefault">;

/**
 * 모달의 양 끝에서는 Tab이 뒤의 터미널로 빠지지 않고 안의 컨트롤을 순환한다. 초점이 밖(body 포함)이면
 * 마지막으로 누른 컨트롤(`pointed`)의 다음 — Shift면 앞 — 으로 들어오고, 누른 곳이 컨트롤이 아니면 첫·끝으로 온다.
 */
export function keepTabInModal(event: TabKeyEvent, dialog: HTMLElement, pointed: Element | null = null, cycleAll = false): void {
  if (event.key !== "Tab" || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
  // 긴 세션 목록에서도 현재 위치와 이동 방향의 다음 후보까지만 표시 여부를 확인한다.
  const candidates = Array.from(dialog.querySelectorAll<HTMLElement>(MODAL_TAB_STOPS));
  if (event.shiftKey) candidates.reverse();
  const indexOfStop = (element: Element | null) => {
    const index = candidates.indexOf(element as HTMLElement);
    return index >= 0 && isTabStop(candidates[index]) ? index : -1;
  };
  const active = indexOfStop(document.activeElement);
  const from = active < 0 ? indexOfStop(pointed) : active;
  // 필터로 숨긴 목록 안의 버튼마다 조상과 탭 순서를 다시 검사하지 않는다.
  let hidden: Element | null = null;
  const available = (control: HTMLElement) => {
    if (hidden?.contains(control)) return false;
    hidden = control.closest(HIDDEN);
    return !hidden && isFocusable(control);
  };
  const next = candidates.find((control, index) => index > from && available(control));

  // 일반 모달 내부는 브라우저의 Tab 이동을 유지하고, 경계에서만 반대쪽으로 순환한다.
  if (next && active >= 0 && !cycleAll) return;
  event.preventDefault();
  const target = next ?? (from >= 0 ? candidates.find(available) : undefined);
  // WebKit에서도 키보드 초점 링을 보인다. lib.dom(TS 5.9)에는 아직 focusVisible이 없다.
  if (target) target.focus({ focusVisible: true } as FocusOptions);
  else dialog.focus();
}

/** 패널 바깥에 초점이 있는 경우(마우스로 연 알림 등) 터미널 키를 가로채지 않는다. */
export function cyclePanelTab(event: TabKeyEvent & { currentTarget: HTMLElement }): void {
  keepTabInModal(event, event.currentTarget, null, true);
}

/** 확인창에서만 Tab을 직접 순환시킨다. Esc와 운영체제의 취소 요청은 같은 경로를 쓴다. */
export function confirmationKeys(dismiss: () => void): DialogHTMLAttributes<HTMLDialogElement> {
  return {
    "aria-modal": true,
    onCancel(event) {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    },
    onKeyDown(event) {
      event.stopPropagation();
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        // 확인창을 닫은 키를 계속 누르고 있어도 뒤의 검토창까지 닫지 않는다.
        if (!event.repeat) dismiss();
      } else if (!event.ctrlKey && !event.metaKey) {
        cyclePanelTab(event);
      }
    },
  };
}

export function showConfirmation(dialog: HTMLDialogElement): void {
  dialog.showModal();
  dialog.querySelector<HTMLButtonElement>('button[aria-keyshortcuts="Escape"]')?.focus();
}

export function dismissConfirmation(dialog: HTMLDialogElement | null, opener: HTMLElement | null): void {
  if (!dialog?.open) return;
  dialog.close();
  if (opener?.isConnected && !opener.matches(":disabled") && !opener.closest('[hidden], [inert], [aria-hidden="true"]')) {
    opener.focus({ preventScroll: true });
  }
}
