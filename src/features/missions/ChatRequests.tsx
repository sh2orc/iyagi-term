import { useMemo, useState } from "react";
import type { Decision } from "../../generated/Decision";
import { useI18n } from "../../i18n";
import { mentionsSignIn } from "./authRecovery";
import { moreRequestsLabel, useReplyDrafts } from "./decisionAnswers";
import { approvalText, fileChangeRequest } from "./FileChangeApproval";
import { nextModelText } from "./labels";
import { assignmentKey, type OfficeBinding } from "./officeAssignment";
import { formatClock, useArtifactText } from "./viewUtils";
import "./chatRequests.css";

// A returned question can outlive its connection. Disabling it keeps the same
// assignment key, so check availability before abbreviating an unchanged model.
export function RequestModels({ cli, authorAssignment, authorProvider, next }: {
  cli?: string; authorAssignment: string | null; authorProvider?: string;
  // Live requests stay with their author. Null means the next model is still unknown.
  next?: OfficeBinding | null;
}) {
  const { t } = useI18n();
  const author = cli && t("missions.fleet.requestedBy", { cli });
  if (next === undefined) return <>{author}</>;
  const model = nextModelText(t, next, authorProvider);
  const same = next && authorAssignment === assignmentKey(next);
  if (next?.enabled === false) return <>
    {!same && author && author + " · "}
    <strong className="reply-connection-off">{t("missions.detail.connectionOff", { model })}</strong>
  </>;
  if (same) return <>{t("missions.fleet.requestedBy", { cli: model })}</>;
  return <>{author && author + " → "}{t("missions.talk.afterReply", { model })}</>;
}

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

export function requestAction(item: Decision, drafts: ReadonlySet<string>) {
  return item.kind === "approval" ? "missions.talk.reviewApproval"
    : drafts.has(item.id) ? "missions.decision.resumeDraft" : "missions.talk.answer";
}

// Requests have already been scoped to the selected task and ordered by taskInputs.
export function ChatRequests(props: Props) {
  const { t } = useI18n();
  const first = props.requests[0];
  const drafts = useReplyDrafts(first?.mission_id);
  if (!first) return null;
  return <>
    <button type="button" className="chat-request-first" key={first.id} onClick={() => props.open(first.id)}>
      {first.blocking && <b>{t("missions.decision.blocking")}</b>}
      {props.requests.length > 1 && <time dateTime={first.created_at}>{formatClock(first.created_at)}</time>}
      <span>{t(requestAction(first, drafts))} ↗</span>
      {props.showOutput && <RequestPreview kind={first.kind} question={first.question_ref} />}
    </button>
    {props.requests.length > 1 && <MoreRequests key={"more-" + first.requesting_run_id} {...props} />}
  </>;
}

export function MoreRequests({ requests, showOutput, open, disabled, name }: Props & { disabled?: boolean; name?: string }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const drafts = useReplyDrafts(requests[0]?.mission_id);
  const rest = requests.slice(1);
  const summary = moreRequestsLabel(t, rest, drafts);
  return <details className="chat-requests" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary aria-label={name ? summary + " · " + name : undefined}>{summary}</summary>
    {expanded && <div>
      {rest.map(item => <button key={item.id} type="button" disabled={disabled} onClick={() => open(item.id)}>
        <time dateTime={item.created_at}>{formatClock(item.created_at)}</time>
        {item.blocking && <b>{t("missions.decision.blocking")}</b>}
        <span>{t(requestAction(item, drafts))} ↗</span>
        {showOutput && <RequestPreview kind={item.kind} question={item.question_ref} />}
      </button>)}
    </div>}
  </details>;
}
