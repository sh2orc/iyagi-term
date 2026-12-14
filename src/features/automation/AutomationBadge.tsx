import { useContext, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ControllerContext } from "../../app/controllerContext";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import { useI18n } from "../../i18n";
import { flashToast, useWorkbenchStore } from "../../store/workbenchStore";
import { normalizeHostId } from "../bridge/hostKeys";
import { automationReasonText, paneAutomationSummary, specFullAccess } from "./automationSpec";
import { useAutomationStore } from "./automationStore";
import { watchFireReceipts } from "./fireRecovery";
import "./automation.css";
import "./automationBadge.css";

const labels = {
  ko: { writing: "AI 작성 중", draft: "초안 작성 중", ready: "초안 준비됨", review: "초안만 받기",
    pending: "전환 중", check: "초안 전환을 확인하지 못했습니다. 자동 입력 규칙과 터미널 입력줄을 확인하세요." },
  en: { writing: "AI writing", draft: "Drafting", ready: "Draft ready", review: "Draft only",
    pending: "Switching", check: "Could not confirm the switch to draft only. Check the rule and terminal input." },
};

function paneWriter(rules: readonly AutomationRuleSnapshot[], sessionId: string) {
  let draft;
  for (const rule of rules) {
    const { spec } = rule;
    if (!spec.writer || rule.status === "ended") continue;
    const target = rule.targets.find(item => item.session_id === sessionId);
    if (!target || target.phase === "done") continue;
    const name = spec.name;
    if (target.in_flight && target.reason_code === "ai-writing" && rule.status === "active") {
      const fullAccess = specFullAccess(spec);
      const protectedDraft = !fullAccess && "protected" in spec && spec.protected === true
        && !("policy" in spec.writer && spec.writer.policy != null);
      // pause_for_review pauses the entire rule. Never change other panes from this shortcut.
      const single = spec.target.kind === "sessions" && spec.target.session_ids.length === 1
        && spec.target.session_ids[0] === sessionId;
      return { name, phase: protectedDraft ? "draft" : "writing", enter: fullAccess || (!protectedDraft && spec.submit),
        id: rule.rule_id, revision: single && !protectedDraft && !fullAccess ? rule.rule_revision : undefined } as const;
    }
    if (target.in_flight && target.reason_code === "ai-review-writing") {
      draft = { name, phase: "draft" } as const;
    } else if (!draft && target.phase === "paused" && target.reason_code === "cli-draft" && rule.status === "paused") {
      draft = { name, phase: "ready" } as const;
    }
  }
  return draft;
}

export function AutomationBadge({ leafId, sessionId }: { leafId: string; sessionId: string }): JSX.Element | null {
  const { language, t } = useI18n();
  const copy = labels[language];
  const client = useContext(ControllerContext)?.hostManager?.local;
  const hostId = useWorkbenchStore((s) => s.panes[leafId]?.hostId);
  const local = normalizeHostId(hostId) === "local";
  const { count, heldReason, connectionReason } = useAutomationStore(
    useShallow(s => paneAutomationSummary(s.rules, local ? sessionId : null)),
  );
  const writer = useAutomationStore(useShallow(s => local && !s.error ? paneWriter(s.rules, sessionId) : undefined));
  // 전체 목록 조회는 분할 pane 수와 무관하게 한 창에 한 번만 한다.
  const focused = useWorkbenchStore(s => s.focusedLeafId === leafId);
  useEffect(() => {
    if (!focused || !client) return;
    let timer: number | undefined;
    const stop = watchFireReceipts(id => {
      if (!useAutomationStore.getState().rules.some(rule => rule.rule_id === id && rule.spec.writer)) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { void useAutomationStore.getState().refresh(client); }, 600);
    });
    return () => { stop(); window.clearTimeout(timer); };
  }, [client, focused]);

  const manage = useRef<HTMLButtonElement>(null);
  const request = useRef(false);
  const [pending, setPending] = useState(false);
  if (!writer && count === 0) return null;

  const label = writer ? copy[writer.phase]
    : t(connectionReason ? "automation.badge.aiConnection" : "automation.badge");
  const hint = connectionReason ? t(`automation.reason.${connectionReason}`)
    : heldReason ? t("automation.badge.held", { reason: automationReasonText(heldReason, t) ?? heldReason })
    : !writer ? t("automation.badge.title", { n: count }) : "";
  const status = writer ? [writer.name, label, writer.phase === "writing" && writer.enter ? t("automation.form.submit") : ""]
    .filter(Boolean).join(" · ") : "";
  const title = [status, hint].filter(Boolean).join(" · ");
  const action = writer?.phase === "writing" && writer.revision ? writer : null;

  async function review() {
    if (!client || !action || request.current) return;
    request.current = true;
    setPending(true);
    try {
      const updated = await client.automationUpdate({
        rule_id: action.id, action: "pause_for_review", expected_rule_revision: action.revision,
      });
      // 응답 직전에 이미 입력됐을 수 있다. 단순히 규칙이 멈춘 것만으로 전환을 확정하지 않는다.
      if (!updated.targets.some(target => target.session_id === sessionId
        && (target.reason_code === "ai-review-writing" || target.reason_code === "cli-draft"))) {
        flashToast(copy.check);
      }
    } catch {
      flashToast(copy.check);
    } finally {
      if (manage.current) await useAutomationStore.getState().refresh(client);
      request.current = false;
      setPending(false);
    }
  }

  return (
    <>
      <span className="pane-detached-announcement" role="status" aria-atomic="true">{status}</span>
      <button
        ref={manage}
        type="button"
        className={`pane-automation${heldReason || connectionReason || writer?.phase === "ready" ? " held" : ""}`}
        title={title}
        aria-label={writer ? title : `${label} · ${hint}`}
        onMouseDown={event => event.preventDefault()}
        onClick={event => {
          event.stopPropagation();
          useWorkbenchStore.getState().openAutomation(leafId);
        }}
      >
        <span aria-hidden="true">⟳</span> {label}{writer?.phase === "writing" && writer.enter ? " ↵" : ""}
      </button>
      {client && action && (
        <button
          type="button"
          className="pane-review-only"
          title={t("automation.list.pauseForReview")}
          aria-label={[copy.review, action.name, t("automation.list.pauseForReview")].filter(Boolean).join(" · ")}
          disabled={pending}
          onMouseDown={event => event.preventDefault()}
          onClick={event => {
            event.stopPropagation();
            if (event.currentTarget === document.activeElement) manage.current?.focus({ preventScroll: true });
            void review();
          }}
        >
          {pending ? copy.pending : copy.review}
        </button>
      )}
    </>
  );
}
