import { useContext, useEffect, useLayoutEffect, useRef } from "react";
import { ControllerContext } from "../../app/controllerContext";
import { refocusActiveTerminal } from "../../app/focusTerminal";
import { keepTabStops } from "../../app/plainTabStops";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { MissionCreate } from "./MissionCreate";
import { MissionTeamCreate } from "./MissionTeamCreate";
import { missionFleetOrigin, rememberMissionList, returnToMissionFleet } from "./entryPoints";

/** Full workbench composer. Keep the underlying terminal mounted at its current size. */
export function MissionCreateSidebar(): JSX.Element | null {
  const request = useWorkbenchStore((s) => s.missionCreate);
  const close = useWorkbenchStore((s) => s.closeMissionCreate);
  const controller = useContext(ControllerContext);
  const { t } = useI18n();
  const open = request !== null;
  const sidebar = useRef<HTMLElement>(null);
  // WebKit의 기본 Tab 이동에 동적으로 추가되는 작성 단추와 체크박스도 포함한다.
  useLayoutEffect(() => keepTabStops(sidebar.current), [open]);
  useEffect(() => {
    const panel = sidebar.current;
    if (!open || !panel) return;
    const viewport = window.visualViewport;
    const revealField = () => {
      if (viewport && viewport.scale !== 1) return;
      panel.style.maxHeight = "";
      panel.style.translate = "";
      if (window.innerWidth > 620) return;
      // 키보드가 레이아웃 크기는 유지하고 보이는 영역만 줄이거나 이동할 수 있다.
      if (viewport && viewport.height < window.innerHeight) {
        const top = panel.getBoundingClientRect().top;
        const shift = Math.max(0, viewport.offsetTop - top);
        panel.style.translate = `0 ${shift}px`;
        panel.style.maxHeight = `${viewport.offsetTop + viewport.height - top - shift}px`;
      }
      const field = document.activeElement;
      if (field?.matches("input, textarea, select") && panel.contains(field)) {
        field.scrollIntoView?.({ block: "nearest" });
      }
    };
    revealField();
    window.addEventListener("resize", revealField);
    viewport?.addEventListener("resize", revealField);
    viewport?.addEventListener("scroll", revealField);
    return () => {
      window.removeEventListener("resize", revealField);
      viewport?.removeEventListener("resize", revealField);
      viewport?.removeEventListener("scroll", revealField);
    };
  }, [open]);
  // Tab 이동은 스크롤 여백(scroll-padding)을 적용하지 않는다 — 고정된 하단 버튼에 가리거나
  // 스크롤 영역 밖으로 잘린 초점 요소를 직접 드러낸다(MissionCreate의 onFocus가 놓치는 조건).
  useEffect(() => {
    const panel = sidebar.current;
    if (!open || !panel) return;
    // 포인터·터치로 누른 뒤의 초점 이동에 스크롤하면 click이 다른 요소에 떨어진다.
    let keyboard = false;
    const trackKeyboard = () => { keyboard = true; };
    const trackPointer = () => { keyboard = false; };
    const revealFocused = (event: FocusEvent) => {
      if (!keyboard) return;
      const field = event.target;
      if (!(field instanceof HTMLElement) || !panel.contains(field)) return;
      const scroller = field.closest<HTMLElement>(".mission-create");
      if (!scroller || !panel.contains(scroller)) return;
      // 체크박스는 연결된 설명(label)까지 보여야 실제로 읽을 수 있다.
      const control = field.matches('input[type="checkbox"]') ? field.closest("label") ?? field : field;
      const view = scroller.getBoundingClientRect();
      const heading = scroller.querySelector<HTMLElement>(".mission-create-heading");
      const top = heading && !heading.contains(control) && getComputedStyle(heading).position === "sticky"
        ? Math.max(view.top, heading.getBoundingClientRect().bottom) : view.top;
      const actions = panel.querySelector<HTMLElement>(".mission-create-actions");
      const limit = actions && getComputedStyle(actions).position === "sticky"
        ? Math.min(actions.getBoundingClientRect().top, view.bottom) : view.bottom;
      const rect = control.getBoundingClientRect();
      if (rect.bottom > limit) scroller.scrollTop += rect.bottom - limit;
      else if (rect.top < top) scroller.scrollTop -= top - rect.top;
    };
    window.addEventListener("keydown", trackKeyboard, true);
    window.addEventListener("pointerdown", trackPointer, true);
    window.addEventListener("mousedown", trackPointer, true);
    window.addEventListener("touchstart", trackPointer, true);
    panel.addEventListener("focusin", revealFocused);
    return () => {
      window.removeEventListener("keydown", trackKeyboard, true);
      window.removeEventListener("pointerdown", trackPointer, true);
      window.removeEventListener("mousedown", trackPointer, true);
      window.removeEventListener("touchstart", trackPointer, true);
      panel.removeEventListener("focusin", revealFocused);
    };
  }, [open]);
  // 같은 초안으로 다시 진입하면 폼이 유지되어 autoFocus가 다시 실행되지 않는다.
  useLayoutEffect(() => {
    const panel = sidebar.current;
    if (panel && !panel.contains(document.activeElement)) {
      panel.querySelector<HTMLElement>(
        '[data-testid="create-goal"]:not(:disabled), [data-testid="start-error"], [data-testid="create-retry-start"]:not(:disabled)',
      )?.focus();
    }
  }, [request]);
  // 닫으면(Esc·취소·×) 안의 입력 칸이 빠져 초점이 body로 떨어진다 — 대화상자(modal)가 아니라 Workbench의 되돌리기가
  // 돌지 않아 터미널을 다시 눌러야 했다. 초점이 비었을 때만 보고 있는 터미널로 돌려준다(새 AI 작업 탭으로 갔으면 그대로).
  useEffect(() => {
    if (!open || !controller) return;
    return () => refocusActiveTerminal(controller);
  }, [open, controller]);
  if (!request) return null;
  const origin = missionFleetOrigin(request);
  return (
    <section ref={sidebar} className="mission-create-sidebar"
      aria-label={t(request.teamFirst ? "missions.fleet.createTeam" : "missions.create.title")} data-testid="mission-create-sidebar">
      {request.teamFirst ? <MissionTeamCreate request={request} /> : <MissionCreate
        key={JSON.stringify([request.repositoryPath, request.goal, request.followUpOf, request.sameGoalOf, request.draftId])}
        draftId={request.draftId}
        openRequest={request}
        initialRepositoryPath={request.repositoryPath ?? null}
        initialGoal={request.goal ?? null}
        initialGroupId={request.groupId}
        initialTemplateId={request.templateId}
        selectTemplate={request.selectTemplate}
        followUpOf={request.followUpOf ?? null}
        sameGoalOf={request.sameGoalOf ?? null}
        onBackToFleet={origin ? () => returnToMissionFleet(request) : undefined}
        onCreatedTab={origin ? tabId => rememberMissionList(tabId, origin) : undefined}
        onClose={() => {
          // A previous asynchronous submission must not dismiss a newer draft.
          const current = useWorkbenchStore.getState().missionCreate;
          if (current === request) close();
        }}
      />}
    </section>
  );
}
