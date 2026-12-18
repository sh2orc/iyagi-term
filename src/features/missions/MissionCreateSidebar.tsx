import { useContext, useEffect, useLayoutEffect, useRef } from "react";
import { ControllerContext } from "../../app/controllerContext";
import { refocusActiveTerminal } from "../../app/focusTerminal";
import { keepTabStops } from "../../app/plainTabStops";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { MissionCreate } from "./MissionCreate";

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
  // 같은 초안으로 다시 진입하면 폼이 유지되어 autoFocus가 다시 실행되지 않는다.
  useLayoutEffect(() => {
    const panel = sidebar.current;
    if (panel && !panel.contains(document.activeElement)) {
      panel.querySelector<HTMLTextAreaElement>('[data-testid="create-goal"]')?.focus();
    }
  }, [request]);
  // 닫으면(Esc·취소·×) 안의 입력 칸이 빠져 초점이 body로 떨어진다 — 대화상자(modal)가 아니라 Workbench의 되돌리기가
  // 돌지 않아 터미널을 다시 눌러야 했다. 초점이 비었을 때만 보고 있는 터미널로 돌려준다(새 AI 작업 탭으로 갔으면 그대로).
  useEffect(() => {
    if (!open || !controller) return;
    return () => refocusActiveTerminal(controller);
  }, [open, controller]);
  if (!request) return null;
  return (
    <section ref={sidebar} className="mission-create-sidebar" aria-label={t("missions.create.title")} data-testid="mission-create-sidebar">
      <MissionCreate
        key={JSON.stringify([request.repositoryPath, request.goal, request.followUpOf, request.sameGoalOf])}
        initialRepositoryPath={request.repositoryPath ?? null}
        initialGoal={request.goal ?? null}
        initialGroupId={request.groupId}
        initialTemplateId={request.templateId}
        followUpOf={request.followUpOf ?? null}
        sameGoalOf={request.sameGoalOf ?? null}
        onClose={() => {
          // A previous asynchronous submission must not dismiss a newer draft.
          const current = useWorkbenchStore.getState().missionCreate;
          if (current === request) close();
        }}
      />
    </section>
  );
}
