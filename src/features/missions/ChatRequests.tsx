import { useMemo, useState } from "react";
import type { Decision } from "../../generated/Decision";
import { useI18n } from "../../i18n";
import { mentionsSignIn } from "./authRecovery";
import { approvalText, fileChangeRequest } from "./FileChangeApproval";
import { formatClock, useArtifactText } from "./viewUtils";
import "./chatRequests.css";

// 질문은 원문에서, 도구 승인은 요청 요약에서 읽는다. 파일 차이와 승인 조작은 결정 패널에서만 보여준다.
export function RequestPreview({ kind, question, fallback, priorAuth }: {
  kind: Decision["kind"]; question: Decision["question_ref"]; fallback?: string; priorAuth?: string;
}) {
  const { t } = useI18n();
  const { text } = useArtifactText(Number(question.bytes) <= 64 * 1024 ? question : null);
  const preview = useMemo(() => {
    if (!text) return "";
    let line = text;
    if (kind === "approval") {
      const summary = approvalText(text);
      const change = fileChangeRequest(summary);
      if (change) {
        const paths = change.changes?.slice(0, 2).map(c => c.path).join(", ");
        line = [t("missions.decision.fileChange"), paths].filter(Boolean).join(" ") +
          ((change.changes?.length ?? 0) > 2 ? " …" : "");
      } else {
        if (!summary || summary.trimStart().startsWith("{")) return "";
        line = summary;
      }
    }
    const chars = Array.from(line.replace(/\s+/g, " ").trim());
    return chars.length > 150 ? chars.slice(0, 149).join("") + "…" : chars.join("");
  }, [kind, text, t]);
  // Wording alone never establishes a login failure. The caller supplies the CLI
  // only for a recorded failure on a different runtime in this task's history.
  return preview || fallback ? <>
    {priorAuth && kind === "product" && text && mentionsSignIn(text) &&
      <small className="fleet-question-history">{t("missions.talk.authHistory", { runtime: priorAuth })}</small>}
    <small dir="auto" className="fleet-question-preview">{preview || fallback}</small>
  </> : null;
}

type Props = {
  requests: readonly Decision[];
  showOutput: boolean;
  open: (id: string) => void;
};

function action(item: Decision) {
  return item.kind === "approval" ? "missions.talk.reviewApproval" : "missions.talk.answer";
}

// Requests have already been scoped to the selected task and ordered by taskInputs.
export function ChatRequests(props: Props) {
  const { t } = useI18n();
  const first = props.requests[0];
  if (!first) return null;
  return <>
    <button type="button" className="chat-request-first" key={first.id} onClick={() => props.open(first.id)}>
      {first.blocking && <b>{t("missions.decision.blocking")}</b>}
      {props.requests.length > 1 && <time dateTime={first.created_at}>{formatClock(first.created_at)}</time>}
      <span>{t(action(first))} ↗</span>
      {props.showOutput && <RequestPreview kind={first.kind} question={first.question_ref} />}
    </button>
    {props.requests.length > 1 && <MoreRequests key={"more-" + first.requesting_run_id} {...props} />}
  </>;
}

export function MoreRequests({ requests, showOutput, open, disabled, name }: Props & { disabled?: boolean; name?: string }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const summary = t("missions.office.moreRequests", { count: requests.length - 1 });
  return <details className="chat-requests" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary aria-label={name ? summary + " · " + name : undefined}>{summary}</summary>
    {expanded && <div>
      {requests.slice(1).map(item => <button key={item.id} type="button" disabled={disabled} onClick={() => open(item.id)}>
        <time dateTime={item.created_at}>{formatClock(item.created_at)}</time>
        {item.blocking && <b>{t("missions.decision.blocking")}</b>}
        <span>{t(action(item))} ↗</span>
        {showOutput && <RequestPreview kind={item.kind} question={item.question_ref} />}
      </button>)}
    </div>}
  </details>;
}
