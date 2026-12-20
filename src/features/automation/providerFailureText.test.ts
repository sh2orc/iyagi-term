/**
 * 연결 확인·모델 목록 실패 문장(설정 › AI 연결)의 번역 — 데몬 writer.rs `test()`·`models()`가 원문으로 돌려주는 문장.
 */
import { describe, expect, it } from "vitest";
import { providerFailureText } from "./providerFailureText";

describe("providerFailureText", () => {
  it("답 검사와 목록의 고정 문장은 원인을 우리말로, 원문을 괄호에 싣는다", () => {
    const cases = [
      ["the AI returned an empty reply", "AI가 빈 답을 보냈습니다"],
      ["the API answer has no choices[0].message.content", "AI 응답에 답 본문이 없습니다"],
      ["the AI response contains an invalid text field", "AI 응답의 글자 필드가 올바르지 않습니다"],
      ["model list deadline elapsed", "모델 목록을 불러 올 시간을 넘겼습니다"],
      ["no AI connection is saved", "저장된 AI 연결이 없습니다"],
    ] as const;
    for (const [message, ko] of cases) {
      expect(providerFailureText(message, "ko"), message).toEqual({ text: ko, original: message });
      expect(providerFailureText(message, "en")?.original, message).toBe(message);
      expect(providerFailureText(message, "en")?.text, message).not.toMatch(/[가-힣]/);
    }
  });

  it("생각만 하고 답하지 않은 경우는 다음 할 일을 알려 준다", () => {
    expect(providerFailureText("the AI returned only its reasoning and no answer — try again or choose another model", "ko"))
      .toEqual({ text: "AI가 생각만 하고 답을 보내지 않았습니다 — 다시 시도하거나 다른 모델을 고르세요", original: null });
  });

  it("시간 초과·연결 실패는 초·주소·원인을 그대로 싣는다", () => {
    expect(providerFailureText("the API did not answer within 20 s", "ko")).toEqual({ text: "AI가 20초 안에 응답하지 않았습니다", original: null });
    expect(providerFailureText("the API did not answer within 20 s", "en")).toEqual({ text: "The AI did not answer within 20 s", original: null });
    expect(providerFailureText("could not connect to api.example.com: Connection refused (os error 61)", "ko"))
      .toEqual({ text: "api.example.com에 연결하지 못했습니다 (Connection refused (os error 61))", original: null });
    expect(providerFailureText("could not connect to api.example.com: Connection refused (os error 61)", "en")?.text)
      .toBe("Could not connect to api.example.com (Connection refused (os error 61))");
    expect(providerFailureText("the request to api.example.com failed: connection closed before message completed", "ko")?.text)
      .toBe("api.example.com 요청이 실패했습니다 (connection closed before message completed)");
  });

  it("HTTP 오류는 상태 코드의 뜻만 읽고 공급자가 보낸 원문을 함께 남긴다", () => {
    const cases = [
      ["HTTP 401 Unauthorized: Incorrect API key provided", "AI 공급자 인증 정보를 확인하세요"],
      ["HTTP 403 Forbidden: key revoked", "AI 공급자 인증 정보를 확인하세요"],
      ["HTTP 404 Not Found", "요청한 API 주소나 모델을 찾지 못했습니다"],
      ["HTTP 429 Too Many Requests: rate limit exceeded", "AI 공급자 호출 한도에 걸렸습니다"],
      ["HTTP 503 Service Unavailable: try later", "AI 공급자가 일시적으로 응답하지 않습니다"],
      ["HTTP 307 Temporary Redirect: the API address redirects to https://api.example.net/v1 — use that address",
        "API 주소가 다른 주소로 넘어갑니다 — 안내된 주소를 사용하세요"],
    ] as const;
    for (const [message, ko] of cases) {
      expect(providerFailureText(message, "ko"), message).toEqual({ text: ko, original: message });
    }
  });

  it("규칙 실패와 같은 고정 문장은 규칙 실패의 문장을 그대로 쓴다", () => {
    expect(providerFailureText("check the provider credentials", "ko")).toEqual({ text: "AI 공급자 인증 정보를 확인하세요", original: null });
    expect(providerFailureText("provider circuit open", "ko")).toEqual({ text: "AI 공급자 오류가 거듭돼 잠시 쉬고 있습니다", original: null });
    expect(providerFailureText("dispatch proof unavailable", "ko")).toEqual({ text: "AI 요청이 중단되었거나 요청 기록을 남기지 못했습니다", original: null });
  });

  it("뜻을 알 수 없는 문장과 빈 값은 null — 설정 화면이 데몬의 원문을 보인다", () => {
    expect(providerFailureText("model not found", "ko")).toBeNull();
    expect(providerFailureText("HTTP 400 Bad Request: context length exceeded", "ko")).toBeNull();
    expect(providerFailureText("reading the answer failed: connection reset", "ko")).toBeNull();
    expect(providerFailureText(null, "ko")).toBeNull();
    expect(providerFailureText("   ", "ko")).toBeNull();
  });
});
