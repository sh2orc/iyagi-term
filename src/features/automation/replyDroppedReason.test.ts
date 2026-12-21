/**
 * FULL ACCESS가 받은 답을 버리고 기다리는 대상(`reply-dropped`) — 원문 코드나 "잠시 뒤"가 아니라
 * 버린 까닭을 그 언어로 보인다. 남은 시간은 대상 행의 카운트다운(`next_fire_at_ms`)이 함께 보인다.
 */
import { describe, expect, it } from "vitest";
import { translate } from "../../i18n";
import { automationReasonText } from "./automationSpec";

describe("버린 답 뒤의 대기 사유", () => {
  it.each([
    ["ko", "답을 버렸습니다"],
    ["en", "reply was discarded"],
  ] as const)("%s 문구로 까닭을 보인다", (lang, phrase) => {
    const text = automationReasonText("reply-dropped", (key, params) => translate(lang, key, params));
    expect(text).toBe(translate(lang, "automation.reason.reply-dropped"));
    expect(text).toContain(phrase);
    expect(text).not.toBe(translate(lang, "automation.reason.retry-wait"));
  });
});
