/**
 * 좁은 창(폭 600px 이하)에서 Workbench는 붙잡을 이유가 있는 동안만 보이고 그 밖에는 모바일 홈이 뜬다(App.tsx의
 * keepWorkbench). 붙잡힌 터미널 화면 — 새 작업 작성 화면, AI 작업 탭, 관제에서 고른 탭 — 에서 다른 탭으로 옮기면
 * 그 이유가 함께 사라져, 고른 탭이나 새로 연 탭 대신 모바일 홈이 떴다(0.1.44에서 탭 이동이 작성 화면을 닫기
 * 시작한 뒤로는 작성 화면에서도). 옮겨 간 탭을 관제에서 고른 탭과 같은 표시(overviewTargetTabId)로 붙잡는다.
 * 넓은 창에서는 App이 이 표시를 곧바로 지우므로 달라지는 것이 없다.
 */
import type { WorkbenchState } from "./workbenchStore";

/** tabId로 옮긴 뒤의 overviewTargetTabId. 붙잡힌 화면에서 옮겼으면 옮겨 간 탭, 아니면 그대로다. */
export function keptTabAfterNavigation(
  s: Pick<WorkbenchState, "page" | "missionCreate" | "tabs" | "activeTabId" | "overviewTargetTabId">,
  tabId: string,
): string | null | undefined {
  const kept = s.page === "terminal" && (s.missionCreate !== null ||
    (s.activeTabId !== null && s.overviewTargetTabId === s.activeTabId) ||
    s.tabs.some(tab => tab.id === s.activeTabId && tab.kind !== "terminal"));
  return kept ? tabId : s.overviewTargetTabId;
}
