/**
 * 자동 입력 규칙의 검증·표시 유틸(비-React — 호출 시점 t()).
 *
 * 검증의 진실 원본은 데몬(term-contracts `AutomationSpec::validate`)이다 — 여기는
 * 같은 규칙을 폼에서 먼저 짚어 고칠 곳을 바로 알려 줄 뿐이다. 상한은 ts-rs가
 * 상수를 내보내지 않으므로 `automation::limits`의 거울로 유지한다.
 */
import type { AutomationAiSetParams } from "../../generated/AutomationAiSetParams";
import type { AutomationChange } from "../../generated/AutomationChange";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationSpec } from "../../generated/AutomationSpec";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import type { AutomationTrigger } from "../../generated/AutomationTrigger";
import { RpcClientError } from "../daemon/client";
import { wireBytes } from "./fieldReport";
import { formatDuration, utf8ByteLength, type TFunc } from "../schedule/scheduleText";

/** term-contracts `automation::limits`의 거울. */
export const AUTOMATION_LIMITS = {
  TEXT_MAX_BYTES: 4_000,
  MAX_STEPS: 50,
  STEPS_TOTAL_MAX_BYTES: 24_000,
  NAME_MAX_BYTES: 80,
  PHRASE_MIN_CHARS: 3,
  PHRASE_MAX_BYTES: 200,
  MIN_INTERVAL_MS: 10_000,
  MAX_INTERVAL_MS: 7 * 24 * 60 * 60 * 1_000,
  MIN_QUIET_MS: 10_000,
  MAX_QUIET_MS: 24 * 60 * 60 * 1_000,
  MAX_FIRES: 10_000,
  MAX_STALL_LIMIT: 20,
  /** 옛 설정 "다시 시작까지"의 기본값 — 새 규칙에 그대로 적는다(데몬은 쓰지 않는다). */
  DEFAULT_RESUME_AFTER_INPUT_MS: 2 * 60 * 1_000,
  MAX_TARGETS: 64,
  MAX_LIVE_RULES: 32,
  MAX_AGENTS: 8,
  GOAL_MAX_BYTES: 4_000,
  /** 검토 경로로 보낼 수 있는 본문 상한 — 목록·검토 응답 한 프레임에 실려야 한다.
   *  단위는 JSON으로 인코딩한 바이트(`"`·`\`·`\n`은 2바이트). */
  REVIEW_TEXT_MAX_BYTES: 32 * 1024,
  AI_URL_MAX_BYTES: 512,
  AI_LABEL_MAX_BYTES: 120,
  AI_MODEL_MAX_BYTES: 200,
  AI_KEY_MAX_BYTES: 4_096,
} as const;

/** 서명 테이블(iyagi-termd agent_watch)이 아는 AI CLI — 필터 선택지. */
export const AUTOMATION_AGENTS = ["claude", "codex", "opencode", "kimi", "mcode"] as const;

/** 한도 전환(handoff) 목표가 될 수 있는 CLI — `HandoffTarget`과 같은 집합. */
export const HANDOFF_TARGET_AGENTS = ["claude", "codex", "opencode", "kimi"] as const;

/** Rust `char::is_control`(Cc: U+0000–U+001F, U+007F–U+009F). */
const CONTROL = /\p{Cc}/u;

/** 목표 검증과 규칙 미리보기에서 보이지 않는 문자만 있는 줄은 빈 줄로 본다. */
export function hasGoalText(value: string): boolean {
  // 데몬의 trim()과 동일하게 U+0085(NEXT LINE)도 공백으로 취급한다.
  return /[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u.test(value);
}

/** ASCII만 소문자로 접는다 — 데몬의 `eq_ignore_ascii_case`와 같은 규칙(한글은 그대로). */
function foldAscii(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** ASCII 대소문자를 무시한 부분 문자열 검사(빈 needle은 찾지 않는다). */
export function containsIgnoreAsciiCase(haystack: string, needle: string): boolean {
  return needle !== "" && foldAscii(haystack).includes(foldAscii(needle));
}

/** 승인·복사 전에 사람이 전체 내용을 검토할 파괴적 행동의 신호다. 셸 실행 차단 장치는 아니다. */
export function automationDraftNeedsReview(text: string | null | undefined): boolean {
  if (!text) return false;
  return [
    /(?:^|[\s;&|(])["'`]?(?:sudo\s+|command\s+)?rm(?:\s|$)/i,
    /(?:^|[\s;&|(])["'`]?(?:Remove-Item|ri)(?:\s|$)/i,
    /(?:^|\s)>>?\s*(?:\/|\.{1,2}[\\/]|~[\\/]|["']?[A-Za-z0-9_.-])/,
    /\b(?:sed\s+[^;\n]*-i|perl\s+[^;\n]*-pi)\b/i,
    /\b(?:git\s+(?:push|reset\s+--hard)|docker\s+push)\b/i,
    /\bgit\s+clean[ \t]+(?:-[a-z]+[ \t]+)*(?:-[a-z]*f[a-z]*|--force)\b/i,
    /\b(?:(?:npm|pnpm|yarn)\s+run\s+deploy|(?:netlify|flyctl|fly|serverless|sls)\s+deploy)\b/i,
    /\b(?:vercel\s+(?:--prod|deploy)|kubectl\s+(?:apply|delete|replace))\b/i,
    /\b(?:terraform\s+(?:apply|destroy)|pulumi\s+up|helm\s+(?:upgrade|install))\b/i,
    /\b(?:drop\s+table|truncate\s+table|delete\s+from)\b/i,
  ].some((pattern) => pattern.test(text));
}

export function phraseError(phrase: string): string | null {
  if ([...phrase.trim()].length < AUTOMATION_LIMITS.PHRASE_MIN_CHARS) return "automation.error.phrase";
  if (utf8ByteLength(phrase) > AUTOMATION_LIMITS.PHRASE_MAX_BYTES) return "automation.error.phrase";
  if (CONTROL.test(phrase)) return "automation.error.phrase";
  return null;
}

export function automationTextIssue(
  text: string, bytes = utf8ByteLength(text), limit: number = AUTOMATION_LIMITS.TEXT_MAX_BYTES,
): "tooLong" | "hasNul" | null {
  if (bytes > limit) return "tooLong";
  return text.includes("\0") ? "hasNul" : null;
}

/**
 * 검토 본문의 전송 크기 문제 — 데몬 `fields::check`와 같은 단위(JSON 인코딩 바이트, 32KiB)다.
 * 규칙 텍스트 상한(4,000바이트)을 그대로 쓰면 데몬이 정상 저장한 4,001~32KiB 검토 본문에서
 * 저장 응답을 통째로 버린다.
 */
export function reviewTextIssue(text: string): "tooLong" | "hasNul" | null {
  if (wireBytes(text) > AUTOMATION_LIMITS.REVIEW_TEXT_MAX_BYTES) return "tooLong";
  return text.includes("\0") ? "hasNul" : null;
}

/** 규칙 정의의 첫 문제(i18n 키). 문제가 없으면 null. 데몬 검증과 같은 순서다. */
export function automationSpecError(spec: AutomationSpec): string | null {
  if (utf8ByteLength(spec.name) > AUTOMATION_LIMITS.NAME_MAX_BYTES || CONTROL.test(spec.name)) {
    return "automation.error.name";
  }
  if (spec.target.kind === "sessions") {
    const ids = spec.target.session_ids;
    if (ids.length === 0) return "automation.error.targets";
    if (ids.length > AUTOMATION_LIMITS.MAX_TARGETS) return "automation.error.targetsMany";
    if (new Set(ids).size !== ids.length) return "automation.error.targets";
  }
  if (spec.agents != null) {
    if (spec.agents.length > AUTOMATION_LIMITS.MAX_AGENTS) return "automation.error.agents";
    if (spec.agents.some((agent) => !/^[a-z0-9_-]{1,32}$/.test(agent))) return "automation.error.agents";
  }
  const steps = spec.steps ?? null;
  if (steps !== null) {
    if (steps.length === 0 || steps.length > AUTOMATION_LIMITS.MAX_STEPS) return "automation.error.steps";
    if (spec.text !== "") return "automation.error.steps";
    let total = 0;
    for (const step of steps) {
      if (step.trim() === "") return "automation.error.stepEmpty";
      const bytes = utf8ByteLength(step);
      if (automationTextIssue(step, bytes)) return "automation.error.text";
      total += bytes;
    }
    if (total > AUTOMATION_LIMITS.STEPS_TOTAL_MAX_BYTES) return "automation.error.stepsTotal";
  }
  const writer = spec.writer ?? null;
  if (spec.trigger.kind === "manual_context" && (!writer || !spec.protected)) return "automation.error.writerMixed";
  if (writer !== null) {
    if (spec.text !== "" || steps !== null) return "automation.error.writerMixed";
    if (!hasGoalText(writer.goal)) return "automation.error.goal";
    if (automationTextIssue(writer.goal, utf8ByteLength(writer.goal), AUTOMATION_LIMITS.GOAL_MAX_BYTES)) {
      return "automation.error.goal";
    }
  }
  const outgoing = steps ?? [spec.text];
  const trigger = spec.trigger;
  if (trigger.kind === "every") {
    if (
      !Number.isFinite(trigger.interval_ms)
      || trigger.interval_ms < AUTOMATION_LIMITS.MIN_INTERVAL_MS
      || trigger.interval_ms > AUTOMATION_LIMITS.MAX_INTERVAL_MS
    ) {
      return "automation.error.interval";
    }
  } else if (trigger.kind === "idle") {
    if (
      !Number.isFinite(trigger.quiet_ms)
      || trigger.quiet_ms < AUTOMATION_LIMITS.MIN_QUIET_MS
      || trigger.quiet_ms > AUTOMATION_LIMITS.MAX_QUIET_MS
    ) {
      return "automation.error.quiet";
    }
  } else if (trigger.kind === "output") {
    const error = phraseError(trigger.phrase);
    if (error) return error;
    if (outgoing.some((text) => containsIgnoreAsciiCase(text, trigger.phrase))) return "automation.error.selfTrigger";
  }
  if (automationTextIssue(spec.text)) {
    return "automation.error.text";
  }
  if (spec.text === "" && steps === null && writer === null && !spec.submit) return "automation.error.nothing";
  if (spec.stop_phrase != null) {
    const error = phraseError(spec.stop_phrase);
    if (error) return error;
    const stop = spec.stop_phrase;
    if (outgoing.some((text) => containsIgnoreAsciiCase(text, stop))) return "automation.error.selfStop";
  }
  if (spec.max_fires != null) {
    if (
      !Number.isInteger(spec.max_fires)
      || spec.max_fires < 1
      || spec.max_fires > AUTOMATION_LIMITS.MAX_FIRES
    ) {
      return "automation.error.maxFires";
    }
  }
  if (spec.stall_limit != null) {
    if (
      !Number.isInteger(spec.stall_limit)
      || spec.stall_limit < 1
      || spec.stall_limit > AUTOMATION_LIMITS.MAX_STALL_LIMIT
    ) {
      return "automation.error.stallLimit";
    }
  }
  if (spec.end_at_ms != null && (!Number.isInteger(spec.end_at_ms) || spec.end_at_ms <= 0)) {
    return "automation.error.endAt";
  }
  return null;
}

/** Rust `char::is_whitespace`에 가까운 공백(주소에 섞이면 안 된다). */
const WHITESPACE = /\s/;

/** 데몬의 normalize_base_url과 같은 주소로 비교한다. 같은 서버의 다른 경로는 별개다. */
export function aiBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\/+chat\/completions$/, "");
}

/** `http://`는 데몬과 같이 이 컴퓨터의 주소만 받는다 — 다른 서버로는 키와 화면 내용이 평문으로 간다. */
function plainHttpStaysLocal(url: URL): boolean {
  return url.protocol !== "http:" || url.hostname === "localhost" || url.hostname === "[::1]"
    || /^127(\.\d{1,3}){3}$/.test(url.hostname);
}

/** 조회와 저장 모두 데몬이 실제로 사용하는 기본 주소를 검사한다. */
export function validAiBaseUrl(raw: string): boolean {
  const url = raw.trim();
  if (utf8ByteLength(url) > AUTOMATION_LIMITS.AI_URL_MAX_BYTES || !/^https?:\/\/[^/\\]/i.test(url)
    || CONTROL.test(url) || WHITESPACE.test(url) || /[?#]/.test(url)) return false;
  try {
    const parsed = new URL(aiBaseUrl(url));
    return !!parsed.hostname && !parsed.username && !parsed.password && plainHttpStaysLocal(parsed);
  } catch {
    return false;
  }
}

export function validAiModelId(model: unknown): model is string {
  return typeof model === "string" && model !== "" && model === model.trim()
    && utf8ByteLength(model) <= AUTOMATION_LIMITS.AI_MODEL_MAX_BYTES && !CONTROL.test(model);
}

/** AI 연결 값의 첫 문제(i18n 키) — 데몬 `AutomationAiSetParams::validate`와 같은 순서다. */
export function aiConnectionError(params: AutomationAiSetParams): string | null {
  if (!validAiBaseUrl(params.base_url)) return "automation.ai.error.url";
  if (!validAiModelId(params.model.trim())) return "automation.ai.error.model";
  if (params.label && (utf8ByteLength(params.label.trim()) > AUTOMATION_LIMITS.AI_LABEL_MAX_BYTES || CONTROL.test(params.label))) {
    return "automation.ai.error.label";
  }
  const key = params.api_key ?? null;
  if (key !== null && (utf8ByteLength(key) > AUTOMATION_LIMITS.AI_KEY_MAX_BYTES || CONTROL.test(key))) {
    return "automation.ai.error.key";
  }
  return null;
}

/** 주소에서 사람이 알아볼 부분(호스트) — 목록에 "gpt-4o-mini · api.openai.com"으로 보인다. */
export function aiHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host || baseUrl;
  } catch {
    return baseUrl;
  }
}

/**
 * 끝 시각 표시(로컬 시각, 앱 언어) — 미션 목록의 갱신 시각과 같은 규칙: 오늘이면 "오전 7:00"·"7:00 AM",
 * 올해면 "12월 4일 오전 7:00"·"Dec 4, 7:00 AM", 다른 해면 "2027년 1월 2일 오전 7:00"·"Jan 2, 2027, 7:00 AM".
 */
export function endTimeText(endMs: number, nowMs: number, language: string): string {
  const end = new Date(endMs);
  const now = new Date(nowMs);
  const sameYear = end.getFullYear() === now.getFullYear();
  const sameDay = sameYear && end.getMonth() === now.getMonth() && end.getDate() === now.getDate();
  return end.toLocaleString(language, {
    ...(sameYear ? {} : { year: "numeric" }),
    ...(sameDay ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}

/** "5분마다"·"출력이 10분 없으면"·"“Tests passed” 출력되면"·"응답이 끝나면". */
export function triggerSummary(trigger: AutomationTrigger, t: TFunc): string {
  switch (trigger.kind) {
    case "every":
      return t("automation.trigger.every", { time: formatDuration(trigger.interval_ms, t, "milliseconds") });
    case "idle":
      return t("automation.trigger.idle", { time: formatDuration(trigger.quiet_ms, t, "milliseconds") });
    case "output":
      return t("automation.trigger.output", { phrase: trigger.phrase });
    case "manual_context":
      return t("automation.form.trigger.manual_context");
    case "agent_done":
      return t("automation.trigger.agent_done");
  }
}

const PREVIEW_LIMIT = 40;
const previewSegmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

/** 미리보기와 전체 보기에서 같은 글자 경계를 사용한다. 구형 WebView는 코드 포인트 단위로 센다. */
function previewEnd(line: string): number {
  if (line.length <= PREVIEW_LIMIT) return line.length;
  let count = 0;
  let end = 0;
  for (const part of previewSegmenter?.segment(line) ?? line) {
    if (count === PREVIEW_LIMIT) break;
    end += typeof part === "string" ? part.length : part.segment.length;
    count++;
  }
  return end;
}

function previewLine(line: string): string {
  const end = previewEnd(line);
  return end < line.length ? line.slice(0, end) + "…" : line;
}

/** 보낼 텍스트 한 줄 미리보기(첫 줄, 40자). 비어 있으면 "(Enter만)". */
export function textPreview(text: string, t: TFunc): string {
  const firstLine = text.split(/\r\n|\r|\n/).find((line) => line.trim() !== "") ?? "";
  if (firstLine === "") return t("automation.list.enterOnly");
  const clipped = previewLine(firstLine.trim());
  return /[\r\n]/.test(text) ? `${clipped} ⏎…` : clipped;
}

/** 보낼 것 미리보기 — 텍스트 하나, 차례대로면 첫 단계와 남은 단계 수, AI가 쓰면 그 목표. */
export function outgoingPreview(spec: AutomationSpec, t: TFunc): string {
  if (spec.writer != null) {
    const goal = spec.writer.goal.split(/\r\n|\r|\n/).find(hasGoalText)?.trim() ?? "";
    return t("automation.list.aiGoal", { goal: previewLine(goal) });
  }
  const steps = spec.steps ?? null;
  if (steps === null || steps.length === 0) return textPreview(spec.text, t);
  if (steps.length === 1) return textPreview(steps[0], t);
  return t("automation.list.steps", { first: textPreview(steps[0], t), n: steps.length - 1 });
}

/**
 * 카드 미리보기(첫 줄 40자)에 다 안 보이는 나머지가 있을 때, 전체를 보여 주는 글.
 * 편집을 열지 않고 규칙이 보낼 내용을 검토하게 한다 — 편집을 열면 폼에 있던
 * 초안이 그 규칙으로 바뀐다. 미리보기에 다 보이면 null(보이는 글을 되풀이하지 않는다).
 */
export function outgoingFullText(spec: AutomationSpec): string | null {
  if (spec.writer != null) {
    const goal = spec.writer.goal.trim();
    const lines = goal.split(/\r\n|\r|\n/);
    const first = lines.findIndex(hasGoalText);
    const line = lines[first]?.trim() ?? "";
    const hidden = previewEnd(line) < line.length || lines.some((other, index) => index !== first && hasGoalText(other));
    return hidden ? goal : null;
  }
  const steps = spec.steps ?? null;
  // 차례대로 보내기는 미리보기에 첫 단계와 개수만 보인다 — 번호를 붙여 전부 보인다.
  if (steps != null && steps.length > 1) return steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
  // 빈 단계 목록은 텍스트 규칙과 같다(미리보기·폼도 그렇게 읽는다) — `steps[0]`을 그대로
  // 읽으면 undefined.split으로 화면이 죽는다.
  const text = steps != null && steps.length > 0 ? steps[0] : spec.text;
  const firstLine = text.trim();
  // 미리보기(textPreview)와 같은 판정: 첫 줄이 40자를 넘거나 줄이 더 있다(⏎…).
  return /[\r\n]/.test(text) || previewEnd(firstLine) < firstLine.length ? text : null;
}

/** 규칙 이름 — 사용자가 붙인 이름, 없으면 "조건 → 텍스트". */
export function ruleTitle(spec: AutomationSpec, t: TFunc): string {
  const name = spec.name.trim();
  if (name !== "") return name;
  return `${triggerSummary(spec.trigger, t)} → ${outgoingPreview(spec, t)}`;
}

/**
 * 데몬의 fire_now 대상 판정. 이전 데몬도 AI가 작성 중이면 이유 코드로 알려 준다. 앞선 "지금 보내기"의
 * 접수가 아직 처리 전(영수증 pending)인 터미널은 데몬이 이미 예약했으므로 새 요청에서 뺀다 — 데몬은
 * 그 터미널을 뺀 목록만 받고, 섞여 오면 "전송 대상이 바뀌었다"고 거절한다.
 */
export function canFireTargetNow(target: AutomationTargetState): boolean {
  const inFlight = target.in_flight ?? (target.reason_code === "ai-writing");
  return target.phase !== "done" && target.phase !== "paused" && !inFlight
    && target.manual_fire?.status !== "pending";
}

/** A manual context grant is single-use. Never promise an automatic retry or echo provider text. */
export function contextFailureText(reason: string | null | undefined, t: TFunc): string | null {
  switch (reason) {
    case "ai-rate-limited": return t("context.rateLimited");
    case "ai-auth": return t("context.authFailed");
    case "ai-quota": return t("context.quotaExhausted");
    case "ai-budget": return t("automation.reason.ai-budget");
    case "ai-rejected": return t("context.rejected");
    case "ai-max-tokens": return t("context.maxTokens");
    case "ai-empty-reply": return t("context.emptyReply");
    case "ai-error": return t("context.failed");
    default: return null;
  }
}

/** 이유 문구. 모르는 코드는 원문 그대로(데몬이 새 코드를 보내도 거짓말하지 않는다). */
export function automationReasonText(reason: string | null | undefined, t: TFunc): string | null {
  if (reason == null || reason === "") return null;
  switch (reason) {
    // 대상 행이 따로 그리는 상태(취소·검토용 초안 작성)도 입력 권한이 바뀐 행에는 사유 문구로 함께 보인다.
    case "ai-cancelled":
      return t("automation.target.cancelled");
    case "ai-review-writing":
      return t("automation.target.reviewWriting");
    case "ai-request-superseded":
      return t("automation.error.rejected.automation_request_superseded");
    case "delivery-unconfirmed":
      return t("schedule.reason.delivery-unconfirmed");
    case "approval-pending":
    case "agent-waiting":
    case "secret-prompt":
    case "unsent-input":
    case "agent-busy":
    case "no-turn-signal":
    case "usage-limit":
    case "handoff-quota":
    case "cli-quota":
    case "retry-wait":
    case "reply-dropped":
    case "steps-done":
    case "no-progress":
    case "end-time":
    case "user-typing":
    case "agent-missing":
    case "guard-suspended":
    case "cooldown":
    case "stop-phrase":
    case "max-fires":
    case "ai-owner-changed":
    case "ai-shell-changed":
    case "ai-input-cancelled":
    case "ai-input-changed":
    case "ai-focus-changed":
    case "ai-turn-cancelled":
    case "ai-session-ended":
    case "session-exited":
    case "fire-session-exited":
    case "fire-target-excluded":
    case "fire-target-done":
    case "session-gone":
    case "completed":
    case "sessions-exited":
    case "daemon-restart":
    case "write-failed":
    case "input-blocked":
    case "left-unsent":
    case "cli-not-reading":
    case "cli-draft":
    case "draft-pending":
    case "edit-review":
    case "edit-cancelled":
    case "writer-queued":
    case "ai-writing":
    case "ai-error":
    case "ai-empty-reply":
    case "ai-hold":
    case "ai-done":
    case "ai-not-configured":
    case "ai-rate-limited":
    case "ai-quota":
    case "ai-budget":
    case "ai-transferred":
    case "ai-auth":
    case "ai-rejected":
    case "ai-max-tokens":
    case "ai-reply-too-long":
    case "ai-body-not-listed":
    case "ai-reconnected":
    case "ai-approval":
    case "rollout-started":
    case "rollout-stopped":
    case "rollout-promoted":
    case "rollout-reverted":
    case "version-published":
    case "full-access-approve":
    case "priority-changed":
    case "ai-sensitive":
    case "ai-policy-blocked":
    case "auto-authorized":
    case "ai-duplicate":
    case "ai-no-step":
    case "audit-unavailable":
    case "approval-interrupted":
    case "multiline-unprotected":
    case "submit-timeout":
    case "invalid-control-character":
    case "prompt-changed":
    case "fields-applied":
    case "fields-undone":
    case "approved":
    case "rejected":
    case "undone":
    case "released":
    case "ai-draft-applying":
    case "ai-draft-applied":
    case "ai-draft-undo-sent":
    case "ai-draft-discarded":
    case "ai-draft-unknown":
    case "initializing":
      return t(`automation.reason.${reason}`);
    default:
      return reason;
  }
}

/** 사람이 화면을 봐야 풀리는 보류인가(데몬 `hold_needs_attention`과 같은 목록). */
export function holdNeedsAttention(reason: string | null | undefined): boolean {
  return (
    reason === "approval-pending"
    || reason === "agent-waiting"
    || reason === "secret-prompt"
    || reason === "ai-request-superseded"
    || reason === "unsent-input"
    || reason === "cli-quota"
  );
}

export function changeKey(change: AutomationChange | "not_run"): string {
  return `automation.change.${change}`;
}

/** 연결을 고쳐야 다시 실행되는 대상. 자동 재시도 대기와 직접 입력에 따른 멈춤은 제외한다. */
export function aiConnectionPauseReason(target: AutomationTargetState): "ai-auth" | "ai-rejected" | "ai-max-tokens" | "ai-quota" | null {
  const reason = target.reason_code;
  return target.phase === "paused" && (reason === "ai-auth" || reason === "ai-rejected" || reason === "ai-max-tokens" || reason === "ai-quota") ? reason : null;
}

/** 할당량 복구 또는 FULL ACCESS 연결 재시도 시각. */
export function scheduledQuotaRetryAt(target: AutomationTargetState): number | null {
  const waiting = target.review_status !== "pending" && target.review_status !== "partial"
    && ((target.phase === "paused" && target.reason_code === "ai-quota")
      || (target.phase === "watching" && ["ai-quota", "ai-auth", "ai-rejected", "ai-max-tokens"].includes(target.reason_code ?? ""))
      || (target.phase === "held" && target.reason_code === "cli-quota"));
  return waiting ? target.next_fire_at_ms ?? null : null;
}

/** 사용자가 직접 확인해야 하는 대상인지(일시적인 자동 대기는 제외). */
export function targetNeedsAttention(target: AutomationTargetState): boolean {
  return aiConnectionPauseReason(target) !== null
    || (target.phase === "held" && holdNeedsAttention(target.reason_code))
    || (target.phase === "paused" && (target.reason_code === "cli-draft" || target.reason_code === "ai-approval"
      || target.reason_code === "ai-budget" || target.reason_code === "ai-reply-too-long"
      || target.reason_code === "ai-body-not-listed"
      // 민감·정책 차단으로 멈춘 대상은 다시 시도해도 같은 결과다 — 사람이 규칙을 고쳐야 한다.
      || target.reason_code === "ai-sensitive" || target.reason_code === "ai-policy-blocked"
      || target.review_status === "partial"));
}

/**
 * 입력 권한·셸이 바뀌어 AI 작성이 취소된 채 멈춘 대상인가. 데몬은 결정 토큰 없이 멈춰 두고 스스로 다시 시도하지
 * 않는다 — 사람이 확인해 재개해야 하므로 자동 입력 화면(카드·필터)과 상단 단추가 같이 ‘확인 필요’로 센다.
 */
export function targetLostInput(target: AutomationTargetState): boolean {
  return target.phase === "paused" && (target.reason_code === "ai-owner-changed" || target.reason_code === "ai-shell-changed");
}

/**
 * 작성이 취소된 채 사람의 재개·취소를 기다리는 대상의 결정 토큰 — 터미널 전환·직접 입력·터미널에서의 취소로 멈출 때
 * 데몬이 함께 준다. 대상 행의 단추가 이 토큰으로 답하고, 카드·필터와 상단 단추는 토큰이 있는 대상을 ‘확인 필요’로 센다.
 * 작성이 아직 끝나지 않았거나 검토 상태가 따로 있으면 없다.
 */
export function interruptionToken(state: AutomationTargetState) {
  return state.phase === "paused" && !state.in_flight && !state.review_status &&
    (state.reason_code === "ai-focus-changed" || state.reason_code === "ai-input-changed" ||
      state.reason_code === "ai-input-cancelled") ? state.review_id : undefined;
}

/**
 * OS 자격 증명 저장소(키체인)가 키 저장·읽기·지우기를 거절한 방식. 데몬이 분류 이름과 OS 상태
 * 코드만 보낸다(iyagi-termd `connections.rs`의 `CredentialFailure`) — OS 진단 문구는 데몬
 * 로그에만 남는다. 예전에는 어떤 실패든 "사용할 수 없음" 한 문구였다.
 */
export interface CredentialStoreFailure {
  /** `unavailable` 저장소 없음 · `locked` 잠김·승인 불가 · `denied` 접근 거절 · `failed` 그 밖 · `missing` 키 없음. */
  reason: "unavailable" | "locked" | "denied" | "failed" | "missing";
  /** OS 상태 코드(macOS Security의 것). 없으면 null. */
  osStatus: number | null;
}

const CREDENTIAL_REASONS: ReadonlyArray<CredentialStoreFailure["reason"]> = ["unavailable", "locked", "denied", "failed", "missing"];
const CREDENTIAL_PREFIX = "credential_";

/** 모르는 분류 이름은 실패로 본다 — 짐작하여 거절이라고 하지 않는다. */
function credentialFailure(reason: string, osStatus: number | null): CredentialStoreFailure {
  return {
    reason: CREDENTIAL_REASONS.find((known) => known === reason) ?? "failed",
    osStatus,
  };
}

/** 키 저장·지우기 RPC 오류의 `details`에 실린 저장소 실패(`reason_code: credential_*`) — 없으면 null. */
export function credentialStoreFailureOf(error: unknown): CredentialStoreFailure | null {
  if (!(error instanceof RpcClientError)) return null;
  const reason = error.details?.reason_code;
  if (reason === undefined || !reason.startsWith(CREDENTIAL_PREFIX)) return null;
  return credentialFailure(reason.slice(CREDENTIAL_PREFIX.length), error.details?.os_status ?? null);
}

const CREDENTIAL_TAG = /\(credential_([a-z]+)(?: (-?\d+))?\)$/;

/**
 * 연결 확인·모델 목록의 실패 문구 끝에 붙은 저장소 실패 꼬리표(`(credential_locked -25308)`) —
 * 없으면 null. 결과 문자열이라 RPC 오류의 `details`를 쓸 수 없어 데몬이 꼬리표로 싣는다.
 */
export function credentialStoreFailureInMessage(message: string | null | undefined): CredentialStoreFailure | null {
  const match = message ? CREDENTIAL_TAG.exec(message) : null;
  if (!match) return null;
  return credentialFailure(match[1], match[2] === undefined ? null : Number(match[2]));
}

/** 저장소 실패의 화면 문구 — 무엇을 하다 못 했는지, 원인과 할 일, OS 상태 코드. */
export function credentialFailureText(
  action: "save" | "clear" | "read",
  failure: CredentialStoreFailure,
  t: TFunc,
): string {
  const parts = [
    t(`automation.ai.storeError.${action}`),
    t(`automation.ai.storeError.cause.${failure.reason}`),
  ];
  if (failure.osStatus !== null) parts.push(t("automation.ai.storeError.status", { status: failure.osStatus }));
  return parts.join(" ");
}

/** 살아 있는 규칙(active·paused) — 끝난 규칙은 목록 아래에 기록으로만 남는다. */
export function isLiveRule(rule: AutomationRule): boolean {
  return rule.status !== "ended";
}

/**
 * 계약의 `AutomationSpec.full_access`를 안전하게 읽고 쓰는 좁은 확장. 생성 타입이 아직 이 필드를
 * 모르는 동안에도 같은 코드가 컴파일되게 하고, 재생성 뒤에도 그대로 쓴다.
 */
export type SpecWithFullAccess = AutomationSpec & { full_access?: boolean | null };

/**
 * 사람의 승인 없이 끝까지 진행하는 규칙인가(FULL ACCESS). 없으면 false다 —
 * 이 기능이 없던 데몬이 저장한 규칙은 보호 모드 쪽으로 남는다.
 */
export function specFullAccess(spec: AutomationSpec): boolean {
  return (spec as SpecWithFullAccess).full_access === true;
}

/** Match AutomationSpec::commits_enabled, including older FULL ACCESS rules. */
export function specCommitsEnabled(spec: AutomationSpec): boolean {
  const full = specFullAccess(spec);
  return !!spec.writer && (spec.submit || full) && spec.trigger.kind !== "manual_context"
    && (spec.writer.suggest_commits ?? full);
}

/** Keep the approval bit for older daemons. Only disabling Git itself opts out. */
export function commitOptions(full: boolean, enabled: boolean) {
  return {
    suggest_commits: full ? enabled : enabled || undefined,
    delegate_commits: full && enabled ? true : undefined,
  };
}

/** `full_access`를 실은 정의. */
export function withFullAccess(spec: AutomationSpec, fullAccess: boolean): AutomationSpec {
  return { ...spec, full_access: fullAccess } as SpecWithFullAccess;
}

/** 데몬이 생략한 기본값과 대상·필터의 순서가 달라도 같은 규칙으로 본다.
 * pause_on_user_input과 resume_after_input_ms는 실행에 쓰이지 않는 구버전 필드다. */
export function ruleCreationKey(spec: AutomationSpec): string {
  const trigger = spec.trigger;
  return JSON.stringify([
    spec.name,
    spec.priority ?? 0,
    spec.target.kind === "all" ? "all" : [...spec.target.session_ids].sort(),
    spec.agents == null ? null : [...spec.agents].sort(),
    trigger.kind,
    trigger.kind === "every" ? trigger.interval_ms : trigger.kind === "idle" ? trigger.quiet_ms
      : trigger.kind === "output" ? trigger.phrase : null,
    spec.text, spec.steps,
    spec.writer?.goal ?? null, spec.writer?.continuous ?? false, specCommitsEnabled(spec),
    spec.protected ?? false, specFullAccess(spec), spec.submit || specFullAccess(spec),
    spec.stop_phrase, spec.max_fires, spec.stall_limit, spec.end_at_ms,
  ]);
}

export function matchingRule(rules: readonly AutomationRule[], spec: AutomationSpec): AutomationRule | undefined {
  const key = ruleCreationKey(spec);
  return rules.find(rule => isLiveRule(rule) && ruleCreationKey(rule.spec) === key);
}

export function matchingAiRule(rules: readonly AutomationRule[], spec: AutomationSpec): AutomationRule | undefined {
  return spec.writer ? matchingRule(rules, spec) : undefined;
}

/**
 * 이 대상이 지금 사람의 검토를 기다리는가 — 자동 입력 화면의 검토·복구 조건과 같은 정의다.
 * `pending`은 아직 터미널에 쓰이지 않은 AI 입력, `partial`은 일부만 입력된 입력이다.
 * 화면을 열지 않고도 터미널에서 먼저 알게 하려고 따로 둔다.
 */
export function targetAwaitsReview(target: AutomationTargetState): "pending" | "partial" | null {
  if (target.phase !== "paused" || target.in_flight || target.pending_text == null) return null;
  if (target.reason_code === "ai-approval" && target.review_status === "pending") return "pending";
  if (target.reason_code === "left-unsent" && target.review_status === "partial") return "partial";
  return null;
}

/**
 * 데몬이 한 줄 설명을 남긴 AI 실패인가. `detail`은 데몬이 AI 이유에만 싣는다 — 끝난 대상의
 * 완료 요약(`ai-done`)은 실패가 아니고, 새 AI 요청이 도는 동안의 이전 실패는 지금의 상태가 아니다.
 */
export function targetFailure(target: AutomationTargetState): { reason: string | null; detail: string } | null {
  const detail = target.detail;
  if (target.phase === "done" || target.in_flight || detail == null || detail === "") return null;
  return { reason: target.reason_code ?? null, detail };
}

/** 한 터미널에 대한 규칙들의 요약 — pane 헤더 배지가 쓴다. */
export interface PaneAutomationSummary {
  /** 이 터미널을 겨누는 실행 중인 규칙 수(끝난 대상 제외). */
  count: number;
  /** 사람이 봐야 하는 보류·초안 이유(있으면 첫 번째). */
  heldReason: string | null;
  connectionReason: ReturnType<typeof aiConnectionPauseReason>;
  /** 승인을 기다리는 AI 입력(아직 터미널에 쓰이지 않았다). 없으면 null. */
  reviewText: string | null;
  /** 그 입력을 만든 뒤 터미널이 바뀌어 그대로 적용할 수 없는가. */
  reviewStale: boolean;
  /** 일부만 입력돼 복구를 기다리는가(승인 대기보다 먼저 보인다). */
  reviewPartial: boolean;
  /** 검토 대기 중인 입력을 쓴 규칙 이름(빈 이름이면 null). */
  reviewRule: string | null;
  /** 데몬이 설명을 남긴 AI 실패의 이유 코드(없으면 null). */
  failureReason: string | null;
  /** 그 실패를 풀어 쓴 한 줄(없으면 null). */
  failureDetail: string | null;
}

export function paneAutomationSummary(
  rules: readonly AutomationRule[],
  sessionId: string | null,
): PaneAutomationSummary {
  const summary: PaneAutomationSummary = {
    count: 0, heldReason: null, connectionReason: null,
    reviewText: null, reviewStale: false, reviewPartial: false, reviewRule: null,
    failureReason: null, failureDetail: null,
  };
  if (sessionId == null) return summary;
  for (const rule of rules) {
    if (rule.status === "ended") continue;
    const target: AutomationTargetState | undefined = rule.targets.find(
      (candidate) => candidate.session_id === sessionId,
    );
    if (!target || target.phase === "done") continue;
    // 검토와 오류는 멈춘 규칙에서도 봐야 한다 — 사람에게 남은 일은 규칙 상태와 무관하다.
    // (실행 수·보류·연결 분류는 아래에서처럼 실행 중인 규칙만 센다 — 화면 밖에서 쓰는 값이다.)
    const awaiting = targetAwaitsReview(target);
    if (awaiting !== null && summary.reviewText === null) {
      summary.reviewText = target.pending_text ?? null;
      summary.reviewStale = target.draft_stale === true;
      summary.reviewPartial = awaiting === "partial";
      const name = rule.spec.name.trim();
      summary.reviewRule = name === "" ? null : name;
    }
    const failure = targetFailure(target);
    if (failure !== null && summary.failureDetail === null) {
      summary.failureReason = failure.reason;
      summary.failureDetail = failure.detail;
    }
    if (rule.status !== "active") continue;
    summary.count += 1;
    summary.connectionReason ??= aiConnectionPauseReason(target);
    if (summary.heldReason === null && targetNeedsAttention(target) && aiConnectionPauseReason(target) === null) {
      summary.heldReason = target.reason_code ?? null;
    }
  }
  return summary;
}

/**
 * 이 터미널에서 승인을 기다리는 AI 입력(검토본) — pane 검토 창이 쓴다. 없으면 null.
 * 일부만 입력된 복구 대상은 승인 대상이 아니므로 열지 않는다(자동 입력 화면에서 되돌린다).
 */
export function paneReviewTarget(
  rules: readonly AutomationRule[],
  sessionId: string,
): { rule: AutomationRule; target: AutomationTargetState } | null {
  for (const rule of rules) {
    if (rule.status === "ended") continue;
    const target = rule.targets.find((candidate) => candidate.session_id === sessionId);
    if (target && targetAwaitsReview(target) === "pending") return { rule, target };
  }
  return null;
}

export type GlobalAutomationKind = "none" | "running" | "paused" | "review" | "held" | "unconfirmed";

export interface GlobalAutomationSummary {
  kind: GlobalAutomationKind;
  n: number;
  running: number;
  paused: number;
  review: number;
  attention: number;
  unconfirmed: number;
}

export function globalAutomationSummary(
  rules: readonly AutomationRule[],
  unconfirmed = 0,
): GlobalAutomationSummary {
  let running = 0;
  let paused = 0;
  let review = 0;
  let attention = 0;
  for (const rule of rules) {
    for (const target of rule.targets) {
      if (target.progress?.commit) review++;
    }
    if (rule.status === "ended") continue;
    if (rule.status === "active" && (rule.targets.length === 0 || rule.targets.some(target => target.phase !== "done"))) {
      running += 1;
    }
    if (rule.status === "paused") paused += 1;
    for (const target of rule.targets) {
      if (target.phase === "done") continue;
      if (target.review_status === "pending" || target.reason_code === "ai-approval") review += 1;
      if (targetNeedsAttention(target) || targetLostInput(target) || interruptionToken(target)) attention += 1;
    }
  }
  const kind: GlobalAutomationKind = unconfirmed > 0 ? "unconfirmed"
    : running === 0 && paused > 0 ? "paused"
      : review > 0 ? "review"
        : attention > 0 ? "held"
          : running > 0 ? "running"
            : paused > 0 ? "paused" : "none";
  const n = kind === "running" ? running
    : kind === "paused" ? paused
      : kind === "review" ? review
        : kind === "held" || kind === "unconfirmed" ? (kind === "held" ? attention : unconfirmed) : 0;
  return { kind, n, running, paused, review, attention, unconfirmed };
}

/** 간격 입력(값 + 단위)을 ms로. */
export type DurationUnit = "s" | "m" | "h";
export const UNIT_MS: Record<DurationUnit, number> = { s: 1_000, m: 60_000, h: 3_600_000 };

/** ms를 사람이 고르기 쉬운 (값, 단위)로 — 편집 폼을 채울 때. */
export function splitDuration(ms: number): { value: number; unit: DurationUnit } {
  if (ms % UNIT_MS.h === 0) return { value: ms / UNIT_MS.h, unit: "h" };
  if (ms % UNIT_MS.m === 0) return { value: ms / UNIT_MS.m, unit: "m" };
  return { value: ms / UNIT_MS.s, unit: "s" };
}
