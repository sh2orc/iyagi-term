import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import type { Finding } from "../../generated/Finding";
import type { Mission } from "../../generated/Mission";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { MissionFindingResolveParams } from "../../generated/MissionFindingResolveParams";
import { useI18n } from "./resultI18n";
import { getMissionClient } from "./clientAccess";
import { isRevisionConflict } from "./errors";
import { MISSION_TEXT_MAX_BYTES, uploadTextArtifact } from "./artifactUpload";
import { errorText, newRequestId, useArtifactText } from "./viewUtils";
import { severityLabel } from "./labels";

type Props = { mission: Mission; finding: Finding; disabled: boolean; onRefresh: () => void };
type Attempt = { text: string; uploadId: string; reference?: ArtifactRef; params?: MissionFindingResolveParams };
type ReasonDraft = { text: string; status?: "saving" | "saved"; attempt?: Attempt; error?: string };

// 결과 화면을 벗어나도 미전송 사유와 재시도 정보를 지적별로 메모리에만 보관한다.
const useReasonDrafts = create<Record<string, ReasonDraft>>(() => ({}));

function clearDraft(key: string) {
  useReasonDrafts.setState(drafts => {
    if (!drafts[key]) return drafts;
    const next = { ...drafts };
    delete next[key];
    return next;
  }, true);
}

function FindingBody({ source, retryLabel, focusItem }: {
  source: ArtifactRef;
  retryLabel: string;
  focusItem: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const { text, error, expired } = useArtifactText(source, attempt);
  return <>
    <pre className="mission-finding-body" tabIndex={text ? 0 : undefined}
      aria-busy={!error && text === null} role={text === null ? "status" : undefined}>
      {expired ? t("missions.error.code.contentExpired") : error ? t("missions.finding.bodyError") : text ?? t("missions.result.candidateLoading")}
    </pre>
    {error && !expired ? <button type="button" onClick={() => {
      focusItem();
      setAttempt(current => current + 1);
    }}>{retryLabel}</button> : null}
  </>;
}

export function FindingReview(props: Props): JSX.Element {
  const { t } = useI18n();
  const { mission, finding } = props;
  const key = JSON.stringify([mission.id, finding.candidate_id, finding.id]);
  const draft = useReasonDrafts(drafts => drafts[key]);
  const reason = draft?.text ?? "";
  const busy = draft?.status === "saving";
  const saved = draft?.status === "saved";
  const error = draft?.error;
  const setReason = (text: string) => {
    if (!text) return clearDraft(key);
    const attempt = draft?.attempt?.text === text.trim() ? draft.attempt : undefined;
    useReasonDrafts.setState({ [key]: { text, attempt } });
  };
  useEffect(() => {
    if (finding.resolution !== "open") clearDraft(key);
  }, [key, finding.resolution]);
  // 저장 중 비활성이 된 단추에서 브라우저가 초점을 뺀다 — 끝나면 단추(실패, 다시 누를 수 있게)나 지적 항목(성공)으로 돌려준다.
  const item = useRef<HTMLLIElement>(null);
  const focusItem = () => item.current?.focus({ preventScroll: true });
  const dismissButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (busy || !returnFocus.current) return;
    returnFocus.current = false;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    (saved ? item.current : dismissButton.current)?.focus();
  }, [busy, saved]);
  const current = useRef(props);
  current.current = props;
  const actionable = !props.disabled && ["running", "paused"].includes(mission.state)
    && finding.mission_id === mission.id && finding.candidate_id === mission.candidate_id
    && finding.resolution === "open";
  const tooLarge = new TextEncoder().encode(reason.trim()).byteLength > MISSION_TEXT_MAX_BYTES;

  const dismiss = async () => {
    const text = reason.trim();
    if (!actionable || !draft || !text || tooLarge || busy || saved || useReasonDrafts.getState()[key] !== draft) return;
    const client = getMissionClient();
    if (!client) {
      useReasonDrafts.setState({ [key]: { ...draft, error: t("missions.sync.noClient") } });
      return;
    }
    const attempt: Attempt = draft.attempt ? { ...draft.attempt } : { text, uploadId: newRequestId() };
    const sending: ReasonDraft = { text: reason, status: "saving" };
    const isCurrent = () => useReasonDrafts.getState()[key] === sending;
    useReasonDrafts.setState({ [key]: sending });
    try {
      attempt.reference ??= await uploadTextArtifact(client, text, { missionId: mission.id, requestId: attempt.uploadId });
      if (!isCurrent()) return;
      const latest = current.current;
      if (latest.disabled || latest.finding.id !== finding.id || latest.mission.id !== mission.id
        || latest.mission.candidate_id !== finding.candidate_id
        || !["running", "paused"].includes(latest.mission.state) || latest.finding.resolution !== "open") {
        throw new Error(t("missions.finding.changed"));
      }
      // An uncertain receipt retries the exact same request. A confirmed CAS
      // rejection can use the refreshed revision on the next explicit click.
      attempt.params ??= { request_id: newRequestId(), mission_id: mission.id, expected_revision: latest.mission.revision,
        finding_id: finding.id, resolution: "dismissed", reason_ref: attempt.reference };
      await client.missionFindingResolve(attempt.params);
    } catch (cause) {
      if (!isCurrent()) return;
      const conflict = isRevisionConflict(cause);
      if (conflict) attempt.params = undefined;
      const detail = cause instanceof Error ? cause.message : cause;
      const message = typeof detail === "string" && detail.trim()
        ? t("missions.finding.saveError", { message: errorText(cause) })
        : t("missions.finding.saveUnconfirmed", { action: t("missions.finding.dismiss") });
      useReasonDrafts.setState({ [key]: { text: reason, attempt, error: message } });
      if (conflict) props.onRefresh();
      return;
    }
    // 새 결과가 도착하기 전까지 다시 해제하지 못하도록 완료 상태만 남긴다.
    if (isCurrent()) useReasonDrafts.setState({ [key]: { text: "", status: "saved" } });
    props.onRefresh();
  };

  return <li ref={item} className={`finding-${finding.resolution}`} data-testid="finding-review" data-anchor={`finding:${finding.id}`} tabIndex={-1}>
    <span className={`finding-severity severity-${finding.severity}`} data-testid="finding-severity">{severityLabel(t, finding.severity)}</span>
    {finding.path ? <span className="muted"> · {finding.path}{finding.line !== null ? `:${finding.line}` : ""}</span> : null}
    <FindingBody source={finding.evidence_ref} retryLabel={t("missions.finding.retryEvidence")} focusItem={focusItem} />
    {finding.resolution_ref ? <>
      <strong>{t("missions.finding.reasonSaved")}</strong>
      <FindingBody source={finding.resolution_ref} retryLabel={t("missions.finding.retryReason")} focusItem={focusItem} />
    </> : null}
    {actionable && !saved ? <div className="mission-finding-form">
      <label htmlFor={`finding-reason-${finding.id}`}>{t("missions.finding.reason")}</label>
      {/* 작성 안내와 크기 오류를 칸에 잇는다 — 낭독기는 이름만 읽어 무엇을 써야 하는지·왜 막혔는지 몰랐다(메시지 입력란과 같은 방식). */}
      <textarea id={`finding-reason-${finding.id}`} rows={3} value={reason} disabled={busy}
        aria-invalid={tooLarge || undefined}
        aria-describedby={`${tooLarge ? `finding-reason-error-${finding.id} ` : ""}finding-reason-help-${finding.id}`}
        onChange={event => setReason(event.target.value)} data-testid="finding-reason" />
      <p id={`finding-reason-help-${finding.id}`} className="muted">{t("missions.finding.reasonHelp")}</p>
      {tooLarge ? <p id={`finding-reason-error-${finding.id}`} role="alert">{t("missions.finding.tooLarge")}</p> : null}
      <button ref={dismissButton} type="button" disabled={busy || !reason.trim() || tooLarge}
        onClick={() => { returnFocus.current = true; void dismiss(); }} data-testid="finding-dismiss">
        {t("missions.finding.dismiss")}
      </button>
      {busy ? <p role="status">{t("missions.common.saving")}</p> : null}
    </div> : null}
    {saved ? <p role="status" data-testid="finding-saved">{t("missions.finding.saved")}</p> : null}
    {error ? <p className="mission-area-error" role="alert">{error}</p> : null}
  </li>;
}
