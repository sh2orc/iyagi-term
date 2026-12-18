import { useEffect, useRef } from "react";
import { useI18n } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { settingsPageEvents, confirmPageNavigation } from "./pageRoutes";

/** 상단 도구 모음의 설정 버튼. */
export function SettingsButton(): JSX.Element {
  const { t } = useI18n();
  const page = useWorkbenchStore(s => s.page);
  const button = useRef<HTMLButtonElement>(null);
  const origin = useRef<string | null>(null);
  useEffect(() => {
    if (page === "settings") return;
    const tabId = origin.current;
    origin.current = null;
    const state = useWorkbenchStore.getState();
    if (tabId && page === "terminal" && state.activeTabId === tabId && !state.modal &&
        !state.renamingTabId && document.activeElement === document.body) button.current?.focus();
  }, [page]);
  return (
    <button ref={button} type="button" tabIndex={0} className="icon-button" aria-label={t("settings.title")} title={t("settings.title")}
      {...settingsPageEvents}
      onClick={event => {
        if (!confirmPageNavigation()) return;
        const state = useWorkbenchStore.getState();
        origin.current = event.detail === 0 && state.tabs.some(tab => tab.id === state.activeTabId && tab.kind === "mission")
          ? state.activeTabId : null;
        state.openSettings("general");
      }}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
      </svg>
    </button>
  );
}
