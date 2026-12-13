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

export function modalControls(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(MODAL_TAB_STOPS)).filter(control =>
    control.tabIndex >= 0 && !control.matches(':disabled, input[type="hidden"]') &&
    !control.closest('[hidden], [inert], [aria-hidden="true"]') &&
    (control.checkVisibility?.({ visibilityProperty: true }) ?? true));
}

type TabKeyEvent = Pick<globalThis.KeyboardEvent, "key" | "shiftKey" | "defaultPrevented" | "preventDefault">;

/**
 * 모달의 양 끝에서는 Tab이 뒤의 터미널로 빠지지 않고 안의 컨트롤을 순환한다. 초점이 밖(body 포함)이면
 * 마지막으로 누른 컨트롤(`pointed`)의 다음 — Shift면 앞 — 으로 들어오고, 누른 곳이 컨트롤이 아니면 첫·끝으로 온다.
 */
export function keepTabInModal(event: TabKeyEvent, dialog: HTMLElement, pointed: Element | null = null, cycleAll = false): void {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  const controls = modalControls(dialog);
  if (controls.length === 0) {
    event.preventDefault();
    dialog.focus();
    return;
  }
  const count = controls.length;
  const first = controls[0];
  const last = controls[count - 1];
  const active = document.activeElement;
  // Tab을 대신하는 이동이라 링을 보인다 — WebKit은 그냥 focus()면 직전 마우스 조작을 따라 링을 감췄다.
  // lib.dom(TS 5.9)에는 아직 focusVisible이 없다.
  const asKeyboard = { focusVisible: true } as FocusOptions;
  const index = controls.indexOf(active as HTMLElement);
  if (index < 0 || cycleAll) {
    // WebKit은 기본 탭 이동에서 버튼을 건너뛸 수 있어 작은 패널은 두 방향을 직접 순환한다.
    const at = index < 0 ? controls.indexOf(pointed as HTMLElement) : index;
    event.preventDefault();
    controls[at < 0 ? (event.shiftKey ? count - 1 : 0) : (at + (event.shiftKey ? count - 1 : 1)) % count].focus(asKeyboard);
  } else if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus(asKeyboard);
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus(asKeyboard);
  }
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
