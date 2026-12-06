/**
 * 상단 바 "자동 입력" 버튼: 화면의 눈에 보이는 진입점. 실행 중인 규칙 수를 작은 숫자로 얹고,
 * 사람이 봐야 하는 보류(승인 메뉴·비밀번호 칸·치다 만 입력)가 있으면 경고색으로 바꾼다.
 */
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { aiConnectionPauseReason, holdNeedsAttention } from "./automationSpec";
import { useAutomationStore } from "./automationStore";
import "./automation.css";

export function AutomationButton(): JSX.Element {
  const { t } = useI18n();
  const running = useAutomationStore((s) => s.rules.filter((rule) => rule.status === "active").length);
  const attention = useAutomationStore((s) =>
    s.rules.some(
      (rule) =>
        rule.status === "active"
        && rule.targets.some((target) => aiConnectionPauseReason(target) !== null
          || (target.phase === "held" && holdNeedsAttention(target.reason_code))),
    ),
  );
  return (
    <button
      type="button"
      className={`automation-button icon-button${attention ? " attention" : ""}`}
      aria-label={t(attention ? "automation.openAttention" : "automation.open")}
      title={t(attention ? "automation.openAttention" : "automation.openHint")}
      onClick={() => useWorkbenchStore.getState().openAutomation()}
    >
      {/* 되도는 화살표 — 반복해서 대신 입력한다. */}
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <polyline points="17 1 21 5 17 9" />
        <path d="M3 11V9a4 4 0 0 1 4-4h14" />
        <polyline points="7 23 3 19 7 15" />
        <path d="M21 13v2a4 4 0 0 1-4 4H3" />
      </svg>
      {running > 0 ? <span className="automation-button-count">{running}</span> : null}
    </button>
  );
}
