import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentResult } from "../../generated/AgentResult";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { Candidate } from "../../generated/Candidate";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import type { ReviewEvidence } from "./acceptanceChecklist";
import { useArtifactExcerpt } from "./artifactExcerpt";
import { cachedArtifactText, discardArtifactText, readArtifactText } from "./bodyCache";
import { getMissionClient, getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { useMissionConnectionStore } from "./missionConnection";
import { RpcClientError } from "../daemon/client";
import { useI18n } from "./resultI18n";
import "./reviewEvidence.css";

const REVIEW_RESULT_MAX_BYTES = 256 * 1024;
type Match = ReviewEvidence & { report: ArtifactRef };
type ReviewRead = { key: string; match: Match | null; failed: boolean; expired?: boolean };

function reviewSize(ref: ArtifactRef) {
  const bytes = Number(ref.bytes);
  return Number.isSafeInteger(bytes) && bytes > 0 && bytes <= REVIEW_RESULT_MAX_BYTES ? bytes : null;
}

function parseReview(text: string) {
  try {
    const value = JSON.parse(text) as Partial<Extract<AgentResult, { kind: "review" }>> | null;
    const report = value?.report_ref;
    if (value?.kind !== "review" || typeof value.candidate_id !== "string" || !value.candidate_id ||
        !Array.isArray(value.findings) || typeof report?.id !== "string" || !report.id ||
        typeof report.bytes !== "string" || typeof report.sha256 !== "string" || typeof report.media_type !== "string") return null;
    return { candidateId: value.candidate_id, report };
  } catch {
    return null;
  }
}

export function useReviewEvidence(mission: Mission, candidate: Candidate | null | undefined,
  tasks: readonly Task[], runs: readonly Run[] | null) {
  const version = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion, getMissionClientVersion);
  const reconnects = useMissionConnectionStore(s => s.reconnects);
  const offline = useMissionConnectionStore(s => s.status === "disconnected");
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<ReviewRead | null>(null);
  const candidateId = candidate?.id;
  const targets = useMemo(() => {
    if (!runs || !mission.policy.require_independent_review || !candidate ||
        candidate.id !== mission.candidate_id || candidate.mission_id !== mission.id) return [];
    const reviews = new Set(tasks.filter(task => task.mission_id === mission.id &&
      task.kind === "review" && task.state === "succeeded").map(task => task.id));
    const sources = new Set(candidate.source_run_ids);
    // selectMissionRuns is chronological. Read one result at a time, newest first.
    return runs.flatMap(run => run.mission_id === mission.id && reviews.has(run.task_id) && run.state === "succeeded"
      && !sources.has(run.id) && run.result_ref ? [{ runId: run.id, ref: run.result_ref }] : []).reverse();
  }, [mission.id, mission.candidate_id, mission.policy.require_independent_review, candidate, tasks, runs]);
  const client = getMissionClient();
  const key = useMemo(() => JSON.stringify([version, reconnects, attempt, mission.id, candidateId, targets]),
    [version, reconnects, attempt, mission.id, candidateId, targets]);
  // Switching between the board and the result should not briefly undo a verified review.
  const cached = useMemo(() => {
    const newest = targets[0];
    if (!client || !newest || reviewSize(newest.ref) === null) return null;
    const text = cachedArtifactText(client, newest.ref.id, "peek");
    const parsed = text && parseReview(text);
    return parsed && parsed.candidateId === candidateId
      ? { ...parsed, runId: newest.runId, resultId: newest.ref.id } : null;
  }, [client, targets, candidateId]);
  useEffect(() => {
    if (!client || offline || !targets.length || cached) return;
    let active = true;
    const load = async () => {
      let failed = false;
      let expired = false;
      for (const { runId, ref } of targets) {
        const bytes = reviewSize(ref);
        if (bytes === null) {
          failed = true;
          continue;
        }
        try {
          const text = await readArtifactText(client, ref.id, bytes);
          if (!active) return;
          const parsed = parseReview(text);
          if (!parsed) {
            discardArtifactText(client, ref.id, text);
            failed = true;
          } else if (parsed.candidateId === candidateId) {
            setRead({ key, match: { ...parsed, runId, resultId: ref.id }, failed: false });
            return;
          }
        } catch (cause) {
          if (!active) return;
          if (cause instanceof RpcClientError && cause.code === "CONTENT_EXPIRED") expired = true;
          else failed = true;
        }
      }
      if (active) setRead({ key, match: null, failed: failed || expired, expired: expired && !failed });
    };
    void load();
    return () => { active = false; };
    // Snapshot refreshes can replace every object. Only a change to the keyed inputs invalidates a read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, offline, client, cached]);
  const resolved = read?.key === key ? read : null;
  const match = cached ?? resolved?.match ?? null;
  const status = !targets.length ? "none" : match ? "matched" : offline || !client || resolved?.failed
    ? "failed" : resolved ? "other" : "loading";
  // 만료된 기록은 다시 읽어도 나오지 않는다. 다른 기록이 일시 오류로 실패했으면 재시도가 쓸모 있다.
  const expired = status === "failed" && !offline && !!client && !!resolved?.expired;
  return { match, status, expired, revision: candidate?.revision, retry: () => setAttempt(n => n + 1) } as const;
}

export function ReviewReport({ review }: { review: ReturnType<typeof useReviewEvidence> }) {
  const { t } = useI18n();
  const [opened, setOpened] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLParagraphElement>(null);
  if (review.status === "none") return null;
  if (!review.match) return <p className="mission-review-notice" role="status" ref={title} tabIndex={-1}>
    {t(review.expired ? "missions.error.code.contentExpired" : `missions.flow.reviewEvidence.${review.status}`)}{" "}
    {review.status === "failed" && !review.expired && <button type="button" className="link" onClick={() => {
      title.current?.focus({ preventScroll: true });
      review.retry();
    }}>{t("missions.common.retry")}</button>}
  </p>;
  const { report, resultId } = review.match;
  const expanded = opened === resultId;
  return <div className="mission-review-report">
    {review.revision !== undefined && <strong>{t("missions.flow.reviewedRevision", { revision: review.revision })}</strong>}{" "}
    <button type="button" ref={trigger} aria-expanded={expanded} onClick={() => setOpened(expanded ? null : resultId)}>
      {t(expanded ? "missions.flow.hideReport" : "missions.flow.viewReport")}
    </button>
    {expanded && <ReportBody key={attempt} report={report} retry={() => {
      trigger.current?.focus({ preventScroll: true });
      setAttempt(n => n + 1);
    }} />}
  </div>;
}

function ReportBody({ report, retry }: { report: ArtifactRef; retry: () => void }) {
  const { t } = useI18n();
  const { excerpt, error, expired } = useArtifactExcerpt(report);
  if (expired) return <p role="status">{t("missions.error.code.contentExpired")}</p>;
  if (error) return <p role="alert">{t("missions.flow.reportFailed")}{" "}
    <button type="button" onClick={retry}>{t("missions.common.retry")}</button>
  </p>;
  if (!excerpt) return <p role="status">{t("missions.flow.reportLoading")}</p>;
  return <pre tabIndex={0} dir="auto">{excerpt.head || t("missions.flow.reportEmpty")}
    {excerpt.tail !== null ? `\n${t("missions.flow.reportOmitted")}\n${excerpt.tail}` : ""}
  </pre>;
}
