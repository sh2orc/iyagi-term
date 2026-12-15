import { useEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { shallow } from "zustand/shallow";
import { isTauri } from "../features/bridge/ipc";
import { SETTINGS_GROUPS } from "../features/settings/schema";
import { useWorkbenchStore, type WorkbenchState } from "../store/workbenchStore";

// URL은 그대로 두고 화면을 다시 고르는 데 필요한 식별자만 기록한다.
function selection(s: WorkbenchState) {
  return {
    page: s.page,
    activeTabId: s.activeTabId,
    focusedLeafId: s.focusedLeafId,
    settingsGroup: s.page === "settings" ? s.settingsGroup ?? "general" : null,
    automationLeafId: s.page === "automation" ? s.automationLeafId : null,
  };
}

type Selection = ReturnType<typeof selection>;

function writeHistory(next: Selection, push: boolean): void {
  try {
    const state = { ...window.history.state, iyagiWorkbench: next };
    if (push) window.history.pushState(state, "");
    else window.history.replaceState(state, "");
  } catch (error) {
    // 브라우저가 잦은 기록 변경을 제한해도 탭 전환 자체는 계속 동작해야 한다.
    if (!(error instanceof DOMException && error.name === "SecurityError")) throw error;
  }
}

function restore(entry: Selection): void {
  const store = useWorkbenchStore.getState();
  // 닫힌 탭은 열지 않는다. 사라지거나 다른 탭으로 옮긴 pane은 탭 전환 규칙에 맡긴다.
  if (entry.activeTabId) store.setActiveTab(entry.activeTabId, entry.focusedLeafId);
  if (entry.page === "settings") {
    store.openSettings(SETTINGS_GROUPS.find(group => group.id === entry.settingsGroup)?.id ?? "general");
  } else if (entry.page === "automation") {
    const id = entry.automationLeafId;
    store.openAutomation(id && store.panes[id] ? id : null);
  } else {
    store.setPage(entry.page);
  }
}

/** 브라우저에서만 워크벤치 이동을 뒤로·앞으로 가기에 연결한다. */
export function useWorkbenchHistory(): void {
  const enabled = !isTauri();
  const next = useWorkbenchStore(useShallow(s => enabled ? selection(s) : null));
  const lastSelection = useRef<Selection | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const restoreEntry = (entry: Selection | undefined) => {
      if (!entry || !["terminal", "layout", "settings", "automation"].includes(entry.page)) return;
      restore(entry);
      // 복원 결과를 기준으로 삼아 다음 렌더가 앞으로 가기 기록을 지우지 않게 한다.
      const restored = selection(useWorkbenchStore.getState());
      lastSelection.current = restored;
      // 닫힌 탭 등으로 실제 선택이 달라졌다면 현재 기록만 바로잡는다.
      if (!shallow(entry, restored)) writeHistory(restored, false);
    };
    // 다른 문서에서 돌아오면 앱이 마운트되기 전에 popstate가 끝날 수 있다.
    if (!lastSelection.current) restoreEntry(window.history.state?.iyagiWorkbench);
    const onPopState = (event: PopStateEvent) => restoreEntry(event.state?.iyagiWorkbench);
    // 해시만 바꿔 이동하면 브라우저가 화면 선택 정보가 없는 방문 항목을 만든다.
    const onHashChange = () => {
      if (!window.history.state?.iyagiWorkbench) writeHistory(selection(useWorkbenchStore.getState()), false);
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", onHashChange);
    };
  }, [enabled]);

  useEffect(() => {
    // 복원 전에 렌더한 화면을 새 방문으로 기록하면 앞으로 갈 항목이 사라진다.
    if (!next || !shallow(next, selection(useWorkbenchStore.getState()))) return;
    const prev = lastSelection.current;
    if (shallow(prev, next)) return;
    lastSelection.current = next;
    // 한 동작에서 화면과 탭을 함께 바꿔도 렌더 결과를 한 번만 기록한다.
    // 첫 탭 복원·탭 닫기·같은 탭 안의 초점 이동은 현재 항목만 갱신한다.
    const switchedTab = next.page === "terminal" && prev?.activeTabId != null && prev.activeTabId !== next.activeTabId &&
      useWorkbenchStore.getState().tabs.some(tab => tab.id === prev.activeTabId);
    const push = prev && (prev.page !== next.page || prev.settingsGroup !== next.settingsGroup || switchedTab);
    writeHistory(next, !!push);
  }, [next]);
}
