/**
 * 연결 확인·모델 목록(설정 › AI 연결)의 실패 문장 → 사용자 언어.
 *
 * 두 호출은 데몬 writer.rs의 `test()`·`models()`가 `probe`·`list_models`의 문장을 원문 그대로 돌려주므로
 * 규칙 실패와 다른 문장이 온다: 답 검사(reply_content)의 고정 문장, 전송 오류(초·주소·원인 포함),
 * HTTP 상태 코드와 공급자가 보낸 오류 본문. 규칙 실패와 같은 고정 문장은 `automationFailureText`가 먼저 읽는다.
 */
import { automationFailureText } from "./automationLoopStatus";

export type ProviderFailureText = {
  text: string;
  /** 번역이 원인의 뜻만 말했을 때 함께 보일 데몬 원문. 주소·초·원인을 이미 싣은 문장은 null. */
  original: string | null;
};

type Language = "ko" | "en";

const FIXED: Readonly<Record<string, { ko: string; en: string }>> = {
  "the AI returned an empty reply": { ko: "AI가 빈 답을 보냈습니다", en: "The AI returned an empty reply" },
  "the API answer has no choices[0].message.content": { ko: "AI 응답에 답 본문이 없습니다", en: "The AI answer has no message content" },
  "the AI response contains an invalid text field": { ko: "AI 응답의 글자 필드가 올바르지 않습니다", en: "The AI response has an invalid text field" },
  "model list deadline elapsed": { ko: "모델 목록을 불러 올 시간을 넘겼습니다", en: "The model list missed its deadline" },
  "no AI connection is saved": { ko: "저장된 AI 연결이 없습니다", en: "No AI connection is saved" },
};

/** 끝이 초·주소·원인·상태 코드에 따라 달라지는 문장. `nameOnly`는 원문을 괄호에 함께 보일 문장이다. */
const PATTERNS: ReadonlyArray<{ pattern: RegExp; text: { ko: string; en: string }; nameOnly?: boolean }> = [
  {
    pattern: /^the AI returned only its reasoning and no answer/,
    text: {
      ko: "AI가 생각만 하고 답을 보내지 않았습니다 — 다시 시도하거나 다른 모델을 고르세요",
      en: "The AI returned only its reasoning and no answer — try again or choose another model",
    },
  },
  {
    pattern: /^the API did not answer within (?<seconds>[\d.]+) s$/,
    text: { ko: "AI가 {seconds}초 안에 응답하지 않았습니다", en: "The AI did not answer within {seconds} s" },
  },
  {
    pattern: /^could not connect to (?<host>.+?): (?<reason>.+)$/,
    text: { ko: "{host}에 연결하지 못했습니다 ({reason})", en: "Could not connect to {host} ({reason})" },
  },
  {
    pattern: /^the request to (?<host>.+?) failed: (?<reason>.+)$/,
    text: { ko: "{host} 요청이 실패했습니다 ({reason})", en: "The request to {host} failed ({reason})" },
  },
  // HTTP 오류는 상태 코드의 뜻만 읽는다 — 공급자가 보낸 본문은 원문으로 함께 보인다.
  { pattern: /^HTTP \d+[^:]*: .*the API address redirects/, nameOnly: true,
    text: { ko: "API 주소가 다른 주소로 넘어갑니다 — 안내된 주소를 사용하세요", en: "The API address redirects — use the address it points to" } },
  { pattern: /^HTTP 40[13]\b/, nameOnly: true,
    text: { ko: "AI 공급자 인증 정보를 확인하세요", en: "Check the AI provider credentials" } },
  { pattern: /^HTTP 404\b/, nameOnly: true,
    text: { ko: "요청한 API 주소나 모델을 찾지 못했습니다", en: "The API address or model was not found" } },
  { pattern: /^HTTP (?:402|429)\b/, nameOnly: true,
    text: { ko: "AI 공급자 호출 한도에 걸렸습니다", en: "The AI provider rate limit was reached" } },
  { pattern: /^HTTP (?:408|5\d\d)\b/, nameOnly: true,
    text: { ko: "AI 공급자가 일시적으로 응답하지 않습니다", en: "The AI provider is temporarily unavailable" } },
];

/** 모르는 문장은 null — 설정 화면이 데몬의 원문을 그대로 보인다. */
export function providerFailureText(message: string | null | undefined, language: Language): ProviderFailureText | null {
  if (!message?.trim()) return null;
  const sentence = message.trim();
  const shared = automationFailureText(sentence, language);
  if (shared) return { text: shared, original: null };
  const fixed = FIXED[sentence];
  if (fixed) return { text: fixed[language], original: sentence };
  for (const { pattern, text, nameOnly } of PATTERNS) {
    const match = pattern.exec(sentence);
    if (!match) continue;
    // 조각에 `$`가 들어 있어도 치환 문자로 읽지 않게 함수로 넘긴다.
    const filled = text[language].replace(/\{(\w+)\}/g, (_placeholder, name: string) => match.groups?.[name] ?? "");
    return { text: filled, original: nameOnly ? sentence : null };
  }
  return null;
}
