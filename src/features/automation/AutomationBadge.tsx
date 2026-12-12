/**
 * pane 헤더의 자동 입력 배지: 실행 중인 규칙이 이 터미널을 보고 있으면 "⟳ 자동"을 띄운다 —
 * 무엇이 내 터미널에 대신 입력할 수 있는지 늘 보이게. 사람이 봐야 하는 보류(승인 메뉴·비밀번호
 * 칸·치다 만 입력)나 직접 보내야 할 초안이면 경고색으로 바뀐다. 누르면 자동 입력 화면을 이 pane 기준으로 연다.
 */
import { useShallow } from "zustand/react/shallow";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { normalizeHostId } from "../bridge/hostKeys";
import { automationReasonText, paneAutomationSummary } from "./automationSpec";
import { useAutomationStore } from "./automationStore";
import "./automation.css";

export function AutomationBadge({ leafId, sessionId }: { leafId: string; sessionId: string }): JSX.Element | null {
  const { t } = useI18n();
  const hostId = useWorkbenchStore((s) => s.panes[leafId]?.hostId);
  const { count, heldReason, connectionReason } = useAutomationStore(
    // This store is synchronized with the local daemon; IDs from another host
    // do not identify the same session, even if the strings happen to match.
    useShallow((s) => paneAutomationSummary(s.rules, normalizeHostId(hostId) === "local" ? sessionId : null)),
  );
  if (count === 0) return null;
  const label = t(connectionReason ? "automation.badge.aiConnection" : "automation.badge");
  const hint = connectionReason ? t(`automation.reason.${connectionReason}`)
    : heldReason ? t("automation.badge.held", { reason: automationReasonText(heldReason, t) ?? heldReason })
    : t("automation.badge.title", { n: count });
  return (
    <button
      type="button"
      className={`pane-automation${heldReason || connectionReason ? " held" : ""}`}
      title={hint}
      aria-label={`${label} · ${hint}`}
      // 터미널 초점을 빼앗지 않는다 — 화면이 열리면 그 화면이 초점을 가져간다.
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.stopPropagation();
        useWorkbenchStore.getState().openAutomation(leafId);
      }}
    >
      <span aria-hidden="true">⟳</span> {label}
    </button>
  );
}
