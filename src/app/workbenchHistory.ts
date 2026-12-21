import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { shallow } from "zustand/shallow";
import { isTauri } from "../features/bridge/ipc";
import { restoreMissionList } from "../features/missions/entryPoints";
import { hasUnsavedMissionInput, markMissionTab, saveMissionReload, takeMissionReload } from "../features/missions/createDraft";
import { useMissionUiStore } from "../features/missions/uiStore";
import { SETTINGS_GROUPS } from "../features/settings/schema";
import { t } from "../i18n";
import { isWorkbenchPage, useWorkbenchStore, type WorkbenchState } from "../store/workbenchStore";
import { currentProject, readProjectPointer } from "../store/workspaceStorage";
import { confirmPageNavigation, prepareAutomationPage, prepareSettingsPage } from "./pageRoutes";
import { nextWorkbenchUrl } from "./settingsGroupUrl";

// 화면을 다시 고르는 데 필요한 식별자만 기록한다.
function selection(s: WorkbenchState, projectId: string) {
  return {
    projectId,
    page: s.page,
    activeTabId: s.activeTabId,
    focusedLeafId: s.focusedLeafId,
    settingsGroup: s.page === "settings" ? s.settingsGroup ?? "general" : null,
    automationLeafId: s.page === "automation" ? s.automationLeafId : null,
  };
}

type Selection = ReturnType<typeof selection>;

function hasKnownPage(entry: Selection | undefined): entry is Selection {
  return !!entry && isWorkbenchPage(entry.page);
}

// 스크롤마다 replaceState를 호출하지 않고 현재 문서의 방문별 위치만 기억한다.
const layoutBoardOffsets = new Map<number, number>();

export function useLayoutBoardScroll() {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const board = ref.current;
    if (!board || isTauri()) return;
    const projectId = currentProject().id;
    const visit = () => {
      const state = window.history.state;
      const entry = state?.iyagiWorkbench;
      if (entry?.page === "layout" && entry.projectId === projectId) return state.iyagiPosition;
    };
    const save = () => {
      const position = visit();
      if (typeof position === "number") layoutBoardOffsets.set(position, board.scrollTop);
    };
    const restore = () => {
      const position = visit();
      if (typeof position === "number") board.scrollTop = layoutBoardOffsets.get(position) ?? 0;
    };
    restore();
    board.addEventListener("scroll", save);
    window.addEventListener("popstate", restore);
    return () => {
      board.removeEventListener("scroll", save);
      window.removeEventListener("popstate", restore);
    };
  }, []);
  return ref;
}

function writeHistory(next: Selection, push: boolean, filter?: string, initialPosition = 0): void {
  try {
    const current = window.history.state;
    // 프로젝트 전환 뒤 늦게 도착한 탭 복원도 다른 프로젝트의 기록을 바꾸지 않는다.
    const owner = current?.iyagiWorkbench?.projectId;
    if (!push && owner !== undefined && owner !== next.projectId) return;
    const state = { ...current, iyagiWorkbench: next, iyagiPosition: (current?.iyagiPosition ?? initialPosition) + (push ? 1 : 0) };
    if (push || next.page !== "layout") delete state.iyagiLayoutFilter;
    else if (filter !== undefined) state.iyagiLayoutFilter = filter;
    // 다음 프레임 전에 뒤로 이동해도 복원할 주소와 화면이 일치하도록 함께 기록한다.
    if (push) window.history.pushState(state, "", nextWorkbenchUrl(next.settingsGroup));
    else window.history.replaceState(state, "");
    // 뒤로 간 뒤 새 화면이나 해시를 열면 이전 앞으로 가기 위치가 재사용된다.
    if (push || !current?.iyagiWorkbench) {
      for (const position of layoutBoardOffsets.keys()) {
        if (position >= state.iyagiPosition) layoutBoardOffsets.delete(position);
      }
    }
  } catch (error) {
    // 브라우저가 잦은 기록 변경을 제한해도 탭 전환 자체는 계속 동작해야 한다.
    if (!(error instanceof DOMException && error.name === "SecurityError")) throw error;
  }
}

/** 목록 필터는 현재 방문에만 남긴다. 입력할 때 뒤로 가기 항목을 추가하지 않는다. */
export function useLayoutRosterFilter() {
  const [projectId] = useState(() => typeof window === "undefined" || isTauri() ? null : currentProject().id);
  const [filter, setFilter] = useState(() => readLayoutFilter(projectId));
  useEffect(() => {
    if (projectId === null) return;
    // 같은 화면의 두 방문 사이에서는 목록이 다시 마운트되지 않는다.
    const restoreFilter = () => setFilter(readLayoutFilter(projectId));
    window.addEventListener("popstate", restoreFilter);
    return () => window.removeEventListener("popstate", restoreFilter);
  }, [projectId]);
  return [filter, (value: string) => {
    setFilter(value);
    if (projectId === null) return;
    const entry = window.history.state?.iyagiWorkbench;
    if (entry?.page === "layout" && entry.projectId === projectId) writeHistory(entry, false, value);
  }] as const;
}

function readLayoutFilter(projectId: string | null): string {
  const state = projectId === null ? null : window.history.state;
  return state?.iyagiWorkbench?.page === "layout" && state.iyagiWorkbench.projectId === projectId
    && typeof state.iyagiLayoutFilter === "string" ? state.iyagiLayoutFilter : "";
}

function restore(entry: Selection, projectId: string): void {
  const store = useWorkbenchStore.getState();
  // 복사한 프로젝트는 탭·창 ID가 원본과 같다. 다른 프로젝트의 기록에서는 화면만 복원한다.
  const sameProject = entry.projectId === undefined || entry.projectId === projectId;
  // 닫힌 탭은 열지 않는다. 사라지거나 다른 탭으로 옮긴 pane은 탭 전환 규칙에 맡긴다.
  if (sameProject && entry.activeTabId) store.setActiveTab(entry.activeTabId, entry.focusedLeafId);
  if (entry.page === "settings") {
    store.openSettings(SETTINGS_GROUPS.find(group => group.id === entry.settingsGroup)?.id ?? "general");
  } else if (entry.page === "automation") {
    const id = entry.automationLeafId;
    store.openAutomation(sameProject && id && store.panes[id] ? id : null);
  } else {
    store.setPage(entry.page);
  }
}

/** 브라우저에서만 워크벤치 이동을 뒤로·앞으로 가기에 연결한다. */
export function useWorkbenchHistory(): void {
  const enabled = !isTauri();
  // 프로젝트 전환은 앱을 다시 로드한다. 다른 창에서 바꾼 저장 포인터를 따라가지 않는다.
  const [projectId] = useState(() => enabled ? currentProject().id : "default");
  const next = useWorkbenchStore(useShallow(s => enabled ? selection(s, projectId) : null));
  const lastSelection = useRef<Selection | null>(null);
  const position = useRef(0);
  // 원본 프로젝트의 방문 기록은 그대로 두고, 전환 후 떠난 터미널의 선택만 기억한다.
  const projectReturn = useRef<{ position: number; selection: Selection } | null>(null);
  const editingProfile = useWorkbenchStore(s => enabled && s.page === "settings" && s.profileDirty);
  // 미저장 팀 배정, 실행 한도와 저장소 경로는 현재 문서의 메모리에만 남는다.
  const editingMission = useMissionUiStore(s => enabled && Object.values(s.perMission).some(
    ui => ui.limitsDraft || ui.repositoryDraft || (ui.teamEdits && Object.keys(ui.teamEdits).length > 0),
  ));
  useEffect(() => {
    if (!editingProfile && !editingMission) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [editingProfile, editingMission]);
  const creating = useWorkbenchStore(s => enabled && !!s.missionCreate);
  useEffect(() => {
    if (!creating) return;
    const unmark = markMissionTab();
    const reloadPath = () => {
      const request = useWorkbenchStore.getState().missionCreate;
      if (!request) return;
      // 프로젝트 전환은 다음 프로젝트를 선택한 뒤 현재 문서를 다시 로드한다.
      try {
        if (readProjectPointer().id !== projectId) return;
      } catch { return null; }
      // 원본 작업이나 목표가 있는 초안은 일반 초안으로 복원할 수 없어 이탈 전에 경고한다.
      if (request.teamFirst || request.goal || request.followUpOf || request.sameGoalOf) return null;
      return request.repositoryPath ?? "";
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      const path = reloadPath();
      if (path === undefined) return;
      const draftId = useWorkbenchStore.getState().missionCreate?.draftId;
      if (path !== null && !hasUnsavedMissionInput(path, draftId) && saveMissionReload(projectId, path, true, draftId)) return;
      event.preventDefault();
      event.returnValue = true;
    };
    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) return;
      const path = reloadPath();
      if (path != null) saveMissionReload(projectId, path, false, useWorkbenchStore.getState().missionCreate?.draftId);
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("pagehide", onPageHide);
      unmark?.();
    };
  }, [creating, projectId]);

  useEffect(() => {
    if (!enabled) return;
    const restoreEntry = (entry: Selection | undefined) => {
      if (!hasKnownPage(entry)) return;
      const saved = projectReturn.current;
      const returning = entry.page === "terminal" && entry.projectId !== projectId &&
        saved?.position === position.current;
      restore(returning ? saved.selection : entry, projectId);
      // 복원 결과를 기준으로 삼아 다음 렌더가 앞으로 가기 기록을 지우지 않게 한다.
      const restored = selection(useWorkbenchStore.getState(), projectId);
      lastSelection.current = restored;
      // 프로젝트 복구 전에는 빈 목록만으로 기록된 탭이 닫혔다고 판단할 수 없다.
      if (entry.activeTabId && !useWorkbenchStore.getState().tabs.length) return;
      // 닫힌 탭 등으로 실제 선택이 달라져도 다른 프로젝트의 기록은 덮어쓰지 않는다.
      if (entry.projectId === projectId && !shallow(entry, restored)) writeHistory(restored, false);
    };
    // 새 방문에서만 제목 링크를 해석한다. 새로고침은 기록된 화면과 설정 그룹을 우선한다.
    const onHashChange = () => {
      if (hasKnownPage(window.history.state?.iyagiWorkbench)) return;
      const store = useWorkbenchStore.getState();
      if (window.location.hash === "#settings-title" && store.page !== "settings") {
        store.openSettings("general");
      }
      // 새 해시 링크는 브라우저가 이미 방문을 추가했다. 이탈 취소 시 돌아올 위치만 기록한다.
      if (lastSelection.current) position.current += 1;
      lastSelection.current = selection(useWorkbenchStore.getState(), projectId);
      writeHistory(lastSelection.current, false, undefined, position.current);
    };
    // 다른 문서에서 돌아오면 앱이 마운트되기 전에 popstate가 끝날 수 있다.
    if (!lastSelection.current) {
      const entry = window.history.state?.iyagiWorkbench;
      if (hasKnownPage(entry)) restoreEntry(entry);
      else onHashChange();
      const store = useWorkbenchStore.getState();
      const path = takeMissionReload(projectId, () => store.setToast(t("missions.create.restoreFailed")));
      if (path !== null && !store.missionCreate && !store.modal) {
        // 설정 등에서 새로고침해도 현재 화면을 바꾸지 않고 뒤에 열린 작성 패널을 복원한다.
        useWorkbenchStore.setState({ missionCreate: { kind: "mission-create", repositoryPath: path || null } });
      }
      // 글꼴을 기다리는 동안 복원할 화면의 코드도 받는다.
      const page = useWorkbenchStore.getState().page;
      if (page === "settings") prepareSettingsPage();
      if (page === "automation") prepareAutomationPage();
    }
    position.current = window.history.state?.iyagiPosition ?? 0;
    const onPopState = (event: PopStateEvent) => {
      const entry = event.state?.iyagiWorkbench;
      if (!entry) return; // 새 해시 방문은 뒤따르는 hashchange에서 처리한다.
      const store = useWorkbenchStore.getState();
      const leavingProfile = store.page === "settings" && entry.page !== "settings" && store.profileDirty;
      const leavingMission = store.page === "terminal" && entry.page !== "terminal" && store.missionCreate;
      if ((leavingProfile && !window.confirm(t("profile.leaveUnsaved"))) ||
          (leavingMission && !confirmPageNavigation())) {
        // popstate 시점에는 이미 이동했다. 새 방문을 만들면 앞으로 가기가 사라진다.
        const delta = position.current - (event.state.iyagiPosition ?? 0);
        if (delta) window.history.go(delta);
        else writeHistory(selection(store, projectId), false);
        return;
      }
      const previousPosition = position.current;
      position.current = event.state?.iyagiPosition ?? 0;
      restoreEntry(entry);
      if (entry?.projectId === projectId && previousPosition === position.current + 1 && store.page === "terminal") {
        restoreMissionList(store, position.current);
      }
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", onHashChange);
    };
  }, [enabled, projectId]);

  useEffect(() => {
    // 복원 전에 렌더한 화면을 새 방문으로 기록하면 앞으로 갈 항목이 사라진다.
    if (!next || !shallow(next, selection(useWorkbenchStore.getState(), projectId))) return;
    const prev = lastSelection.current;
    if (shallow(prev, next)) return;
    if (prev?.activeTabId === null && next.activeTabId && prev.page === next.page) {
      const entry = window.history.state?.iyagiWorkbench;
      if (entry?.projectId === projectId && entry.page === next.page && entry.activeTabId) {
        useWorkbenchStore.getState().setActiveTab(entry.activeTabId, entry.focusedLeafId);
        lastSelection.current = selection(useWorkbenchStore.getState(), projectId);
        if (!shallow(entry, lastSelection.current)) writeHistory(lastSelection.current, false);
        return;
      }
    }
    lastSelection.current = next;
    // 한 동작에서 화면과 탭을 함께 바꿔도 렌더 결과를 한 번만 기록한다.
    // 첫 탭 복원·탭 닫기·같은 탭 안의 초점 이동은 현재 항목만 갱신한다.
    const switchedTab = next.page === "terminal" && prev?.activeTabId != null && prev.activeTabId !== next.activeTabId &&
      useWorkbenchStore.getState().tabs.some(tab => tab.id === prev.activeTabId);
    const push = prev && (prev.page !== next.page || prev.settingsGroup !== next.settingsGroup || switchedTab);
    if (push && prev.page === "terminal") {
      const owner = window.history.state?.iyagiWorkbench?.projectId;
      if (owner !== undefined && owner !== projectId) {
        projectReturn.current = { position: position.current, selection: prev };
      }
    }
    writeHistory(next, !!push);
    position.current = window.history.state?.iyagiPosition ?? 0;
  }, [next, projectId]);
}
