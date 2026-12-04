/**
 * pane 헤더의 자동 입력 배지: 실행 중인 규칙이 이 터미널을 보고 있으면 "⟳ 자동"을 띄운다 —
 * 무엇이 내 터미널에 대신 입력할 수 있는지 늘 보이게. 사람이 봐야 하는 보류(승인 메뉴·비밀번호
 * 칸·치다 만 입력)면 경고색으로 바뀐다. 누르면 자동 입력 화면을 이 pane 기준으로 연다.
 */
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { automationReasonText, paneAutomationSummary } from "./automationSpec";
import { useAutomationStore } from "./automationStore";
import "./automation.css";

export function AutomationBadge({ leafId, sessionId }: { leafId: string; sessionId: string }): JSX.Element | null {
  const { t } = useI18n();
  // 원시값 둘로 고른다 — 객체를 돌려주는 셀렉터는 스토어가 바뀔 때마다 다시 그린다.
  const count = useAutomationStore((s) => paneAutomationSummary(s.rules, sessionId).count);
  const heldReason = useAutomationStore((s) => paneAutomationSummary(s.rules, sessionId).heldReason);
  if (count === 0) return null;
  const reason = heldReason ? automationReasonText(heldReason, t) : null;
  return (
    <button
      type="button"
      className={`pane-automation${reason ? " held" : ""}`}
      title={reason ? t("automation.badge.held", { reason }) : t("automation.badge.title", { n: count })}
      // 터미널 초점을 빼앗지 않는다 — 화면이 열리면 그 화면이 초점을 가져간다.
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.stopPropagation();
        useWorkbenchStore.getState().openAutomation(leafId);
      }}
    >
      <span aria-hidden="true">⟳</span> {t("automation.badge")}
    </button>
  );
}
