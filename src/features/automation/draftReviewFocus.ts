import { useLayoutEffect, type RefObject } from "react";

// A background refresh can disable the focused action without a key event.
// Recover before the next key, without moving a user who is still editing.
export function useDraftFocusRecovery(
  dialog: RefObject<HTMLDialogElement>, stale: boolean, current: boolean, canRenew: boolean,
) {
  useLayoutEffect(() => {
    const root = dialog.current;
    if (!stale || !root?.open) return;
    const { activeElement, body } = root.ownerDocument;
    if (activeElement === body || activeElement === root ||
        (root.contains(activeElement) && activeElement?.matches(":disabled"))) {
      const status = root.querySelector<HTMLElement>('[role="status"]');
      if (status) {
        status.tabIndex = -1;
        status.focus();
      }
    }
  }, [dialog, stale, current, canRenew]);
}
