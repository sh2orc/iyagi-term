/**
 * MissionErrorNotice — missionError() 결과 한 건을 보여 준다.
 *
 * - role="alert"는 이 컨테이너 한 곳에만 둔다(중첩 낭독 금지).
 * - 원인 문장 → 행동 버튼(있을 때) → `자세히`(원문 code: message).
 * - login은 외부 동작이 없어도 버튼이 로그인 방법 안내를 펼친다.
 */

import { useState, type Ref } from "react";
import type { Binding } from "../../generated/Binding";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { authRecoveryHint } from "./authRecovery";
import type { MissionErrorAction, MissionUiError } from "./errors";
import "./decisions.css";

const ACTION_LABEL: Record<MissionErrorAction, string> = {
  resync: "missions.error.action.resync",
  open_settings: "missions.error.action.openSettings",
  open_daemon_settings: "missions.error.action.openDaemonSettings",
  retry: "missions.error.action.retry",
  login: "missions.error.action.login",
  change_model: "missions.error.action.changeModel",
  open_list: "missions.error.action.openList",
};

export function MissionErrorNotice(props: {
  error: MissionUiError;
  heading?: string;
  headingId?: string;
  messageId?: string;
  messageRef?: Ref<HTMLParagraphElement>;
  actionContext?: string;
  actionText?: string;
  loginBinding?: Binding | null;
  onAction?: (action: MissionErrorAction) => void;
  onRetry?: () => void;
  retryLabel?: string;
  showLoginRetry?: boolean;
  retryDisabled?: boolean;
}): JSX.Element {
  const { t, language } = useI18n();
  const { error } = props;
  const [loginOpen, setLoginOpen] = useState(false);
  const action = error.action;
  const retryLabel = action === "retry" ? props.retryLabel : undefined;
  const actionLabel = (kind: MissionErrorAction) =>
    props.actionContext ? `${t(ACTION_LABEL[kind])} · ${props.actionContext}` : undefined;
  const handled = action === "login" || action === "open_daemon_settings"
    || (action === "retry" && (props.onRetry !== undefined || props.onAction !== undefined))
    || (action !== null && action !== "retry" && props.onAction !== undefined);

  const run = () => {
    if (action === null) return;
    if (action === "open_daemon_settings") {
      useWorkbenchStore.getState().openSettings("general");
      return;
    }
    if (action === "login") {
      setLoginOpen((open) => !open);
      props.onAction?.("login");
      return;
    }
    if (action === "retry" && props.onRetry) {
      props.onRetry();
      return;
    }
    props.onAction?.(action);
  };

  return (
    <div className="mission-error-notice" role="alert" data-testid="mission-error">
      {props.heading && <strong id={props.headingId}>{props.heading}</strong>}
      <p id={props.messageId} ref={props.messageRef} tabIndex={props.messageRef ? -1 : undefined}
        className="mission-error-message" data-testid="mission-error-message">{error.message}</p>
      {action === "open_daemon_settings" && <p>{t("missions.error.daemonRestartHelp")}</p>}
      {action !== null && handled ? (
        <div className="mission-error-actions">
          <button
            type="button"
            onClick={run}
            disabled={action === "retry" && props.retryDisabled}
            aria-label={retryLabel ?? props.actionText ?? actionLabel(action)}
            aria-expanded={action === "login" ? loginOpen : undefined}
            data-testid="mission-error-action"
            data-action={action}
          >
            {retryLabel ?? props.actionText ?? t(ACTION_LABEL[action])}
          </button>
          {action === "login" && (props.showLoginRetry ?? !!props.onAction) && props.onRetry ? (
            <button type="button" data-action="retry" disabled={props.retryDisabled} aria-label={actionLabel("retry")} onClick={() => props.onRetry?.()}>
              {t(ACTION_LABEL.retry)}
            </button>
          ) : null}
        </div>
      ) : null}
      {action === "login" && loginOpen ? (
        <p className="mission-error-login" data-testid="mission-error-login">
          {props.loginBinding ? authRecoveryHint(props.loginBinding, language) : t("missions.error.loginHelp")}
        </p>
      ) : null}
      {error.detail ? (
        <details className="mission-error-detail">
          <summary aria-label={props.actionContext ? `${t("missions.common.details")} · ${props.actionContext}` : undefined}>
            {t("missions.common.details")}
          </summary>
          <pre>{error.detail}</pre>
        </details>
      ) : null}
    </div>
  );
}
