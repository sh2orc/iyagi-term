import { useContext, useEffect } from "react";
import { ControllerContext } from "../../app/controllerContext";
import { refocusActiveTerminal } from "../../app/focusTerminal";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { MissionCreate } from "./MissionCreate";

/** A sibling of the terminal area: opening this never replaces or blocks it. */
export function MissionCreateSidebar(): JSX.Element | null {
  const request = useWorkbenchStore((s) => s.missionCreate);
  const close = useWorkbenchStore((s) => s.closeMissionCreate);
  const controller = useContext(ControllerContext);
  const { t } = useI18n();
  const open = request !== null;
  // 닫으면(Esc·취소·×) 안의 입력 칸이 빠져 초점이 body로 떨어진다 — 대화상자(modal)가 아니라 Workbench의 되돌리기가
  // 돌지 않아 터미널을 다시 눌러야 했다. 초점이 비었을 때만 보고 있는 터미널로 돌려준다(새 AI 작업 탭으로 갔으면 그대로).
  useEffect(() => {
    if (!open || !controller) return;
    return () => refocusActiveTerminal(controller);
  }, [open, controller]);
  if (!request) return null;
  return (
    <aside className="mission-create-sidebar" aria-label={t("missions.create.title")} data-testid="mission-create-sidebar">
      <MissionCreate
        key={JSON.stringify([request.repositoryPath, request.goal, request.followUpOf, request.sameGoalOf])}
        initialRepositoryPath={request.repositoryPath ?? null}
        initialGoal={request.goal ?? null}
        followUpOf={request.followUpOf ?? null}
        sameGoalOf={request.sameGoalOf ?? null}
        onClose={() => {
          // A previous asynchronous submission must not dismiss a newer draft.
          const current = useWorkbenchStore.getState().missionCreate;
          if (current === request) close();
        }}
      />
    </aside>
  );
}
