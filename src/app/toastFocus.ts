import { usePreferences } from "../store/preferences";
import { useWorkbenchStore } from "../store/workbenchStore";

// xterm이 기능 키를 셸에 보내기 전에 토스트 이동 조합만 처리한다.
function focusToast(event: KeyboardEvent): void {
  if (event.code !== "F8" || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey ||
      event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return;
  if (!(event.target instanceof HTMLTextAreaElement) || !event.target.matches(".workbench .xterm-helper-textarea")) return;
  const { page, toast, modal, renamingTabId } = useWorkbenchStore.getState();
  if (!toast || page !== "terminal" || modal || renamingTabId) return;
  const overrides = usePreferences.getState().shortcutOverrides;
  if (Object.values(overrides).some(key => key && key !== "pass" && key.code === event.code &&
      key.ctrl && key.shift && !key.meta)) return;

  const dismiss = document.querySelector<HTMLButtonElement>(".toast .toast-dismiss");
  if (!dismiss) return;
  dismiss.focus({ preventScroll: true });
  if (document.activeElement !== dismiss) return;
  event.preventDefault();
  event.stopPropagation();
}

if (typeof document !== "undefined") {
  document.addEventListener("keydown", focusToast, true);
  import.meta.hot?.dispose(() => document.removeEventListener("keydown", focusToast, true));
}
