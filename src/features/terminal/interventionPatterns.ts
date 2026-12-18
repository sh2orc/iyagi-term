/**
 * 저신뢰 텍스트 패턴 감지(W3-5, SOTA_GAP_REVIEW §2.1 fallback).
 *
 * 계약:
 * - **opt-in 배지 전용**이다. 데스크톱 알림·사운드와 결금 금지(토론 조건).
 * - hooks(1차 신호)가 없는 세션의 **live 출력에서만** 본다 — 저널 재생
 *   재발화 방지는 호출자(pipeline live 콜백 + 쿨다운)가 담당한다.
 * - 문구 의존 휴리스틱이라 거짓 양성이 있다. 영어·한글 프롬프트 형태만
 *   보고, 확정 상태로 표시하지 않는다("확인 필요" 라벨).
 */

export type InterventionPattern = "permission" | "question";

const PERMISSION_PATTERNS: readonly RegExp[] = [
  /do you want to (proceed|allow|continue)/i,
  /\b(y\/n|yes\/no)\b/i,
  /waiting for (your )?(approval|permission)/i,
  /\byour (permission|approval)\b/i,
];

const PERMISSION_WORD = /\b(?:permission|approve|allow)\b|승인|허용/i;

function hasPermissionQuestion(text: string): boolean {
  if (!text.includes("?") || !PERMISSION_WORD.test(text)) return false;
  // 승인 단어마다 줄 끝까지 재탐색하지 않도록 각 줄의 마지막 물음표 앞만 검사한다.
  for (const line of text.split(/[\r\n\u2028\u2029]/)) {
    const end = line.lastIndexOf("?");
    if (end > 0 && PERMISSION_WORD.test(line.slice(0, end))) return true;
  }
  return false;
}

const QUESTION_PATTERNS: readonly RegExp[] = [
  /waiting for (your )?(input|response|reply)/i,
  /\bselect an option\b/i,
  /답변을 기다/i,
];

/** 한 검사 구간과 세션별 출력 문맥의 최대 길이. */
export const INTERVENTION_CONTEXT_LENGTH = 8192;
const PATTERN_WINDOW_OVERLAP = 256;

/** 이 출력 조각에서 개입 문구를 찾는다. 여러 개면 permission 우선. */
export function detectInterventionPattern(raw: string): InterventionPattern | null {
  // 글자색·강조(SGR)만 걷어 내고 줄바꿈과 커서 이동은 문구의 경계로 남긴다.
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/\x1b\[[0-9;:]*m/g, "");
  let foundQuestion = false;
  for (let start = 0; start < text.length; start += INTERVENTION_CONTEXT_LENGTH - PATTERN_WINDOW_OVERLAP) {
    const end = Math.min(start + INTERVENTION_CONTEXT_LENGTH, text.length);
    // Preserve word-boundary behavior at artificial window edges.
    const prefix = start > 0 ? (/\w/.test(text[start - 1]) ? "x" : " ") : "";
    const suffix = end < text.length ? (/\w/.test(text[end]) ? "x" : " ") : "";
    const window = prefix + text.slice(start, end) + suffix;
    if (PERMISSION_PATTERNS.some((pattern) => pattern.test(window))) return "permission";
    if (hasPermissionQuestion(window)) return "permission";
    if (!foundQuestion && QUESTION_PATTERNS.some((pattern) => pattern.test(window))) {
      foundQuestion = true;
    }
    if (end === text.length) break;
  }
  return foundQuestion ? "question" : null;
}

/** 같은 패턴 재발화 억제 창(밀리초) — 배지 스팸 방지. */
export const PATTERN_COOLDOWN_MS = 30_000;

/** 세션별 최근 감지 기록(쿨다운 판정). */
export class PatternCooldown {
  private readonly lastSeen = new Map<string, number>();

  /** 새로 알려야 하면 true. window는 시험 주입용. */
  shouldReport(sessionId: string, pattern: InterventionPattern, now: number): boolean {
    const key = `${sessionId}:${pattern}`;
    const last = this.lastSeen.get(key);
    if (last !== undefined && now - last < PATTERN_COOLDOWN_MS) return false;
    this.lastSeen.set(key, now);
    return true;
  }

  /** 세션 종료 등의 정리. */
  clear(sessionId: string): void {
    for (const key of this.lastSeen.keys()) {
      if (key.startsWith(`${sessionId}:`)) this.lastSeen.delete(key);
    }
  }
}
