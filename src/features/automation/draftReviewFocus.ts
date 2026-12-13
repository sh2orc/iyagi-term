import { useLayoutEffect, type KeyboardEvent, type RefObject } from "react";

// Chromium can move focus to browser chrome at either end of a native dialog.
// Re-read the controls on each Tab: edits, invalidation and completion change the list.
export function containDraftTab(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Tab" || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey
    || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
  const dialog = event.currentTarget;
  const stops = dialog.querySelectorAll<HTMLElement>("textarea:not(:disabled), button:not(:disabled)");
  const first = stops[0];
  const last = stops[stops.length - 1];
  const active = dialog.ownerDocument.activeElement;
  if (first && active !== dialog && active !== (event.shiftKey ? first : last)
    && !active?.matches('[role="status"]')) return;
  event.preventDefault();
  (event.shiftKey ? last : first)?.focus();
}

// A background refresh can disable the focused action without a key event.
// Recover before the next key, without moving a user who is still editing.
export function useDraftFocusRecovery(
  dialog: RefObject<HTMLDialogElement>, stale: boolean, current: boolean,
) {
  useLayoutEffect(() => {
    const root = dialog.current;
    if (!stale || !root?.open) return;
    const { activeElement, body } = root.ownerDocument;
    if (activeElement === body || (root.contains(activeElement) && activeElement?.matches(":disabled"))) {
      const status = root.querySelector<HTMLElement>('[role="status"]');
      if (status) {
        status.tabIndex = -1;
        status.focus();
      }
    }
  }, [dialog, stale, current]);
}
