/**
 * 자동 입력 규칙 유틸: 데몬 검증의 거울(automationSpecError)·표시 문구·pane 배지 요약.
 * 검증 표는 term-contracts `AutomationSpec::validate`의 시험과 같은 경계를 고정한다.
 */
import { describe, expect, it } from "vitest";
import { t, translate } from "../../i18n";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationSpec } from "../../generated/AutomationSpec";
import { RpcClientError } from "../daemon/client";
import {
  aiConnectionError,
  aiHost,
  automationDraftNeedsReview,
  automationReasonText,
  automationSpecError,
  containsIgnoreAsciiCase,
  contextFailureText,
  credentialFailureText,
  credentialStoreFailureOf,
  credentialStoreFailureInMessage,
  endTimeText,
  globalAutomationSummary,
  matchingAiRule,
  matchingRule,
  outgoingFullText,
  outgoingPreview,
  paneAutomationSummary,
  paneReviewTarget,
  reviewTextIssue,
  ruleTitle,
  scheduledQuotaRetryAt,
  splitDuration,
  textPreview,
  triggerSummary,
  type SpecWithFullAccess,
} from "./automationSpec";

function spec(overrides: Partial<AutomationSpec> = {}): AutomationSpec {
  return {
    name: "",
    target: { kind: "sessions", session_ids: ["s-1"] },
    agents: null,
    trigger: { kind: "idle", quiet_ms: 300_000 },
    text: "continue",
    submit: true,
    stop_phrase: null,
    max_fires: null,
    pause_on_user_input: true,
    ...overrides,
  };
}

function rule(overrides: Partial<AutomationRule> = {}): AutomationRule {
  return {
    rule_id: "r-1",
    spec: spec(),
    status: "active",
    created_at_ms: 1,
    updated_at_ms: 1,
    ended_reason: null,
    targets: [{ session_id: "s-1", phase: "watching", fires: 0 }],
    ...overrides,
  };
}

describe("복구한 AI 규칙과 생성 요청 비교", () => {
  const ai = spec({
    target: { kind: "sessions", session_ids: ["a", "b"] }, agents: ["codex", "claude"],
    text: "", writer: { goal: "검토" }, protected: false, max_fires: 20,
  });

  it.each(["active", "paused"] as const)("대상·필터 순서와 생략한 기본값이 달라도 %s 규칙을 찾는다", status => {
    const saved = rule({ status, spec: {
      ...ai, target: { kind: "sessions", session_ids: ["b", "a"] }, agents: ["claude", "codex"],
      trigger: { quiet_ms: 300_000, kind: "idle" }, writer: { continuous: false, goal: "검토" },
      protected: undefined, stall_limit: null, end_at_ms: null, pause_on_user_input: false, resume_after_input_ms: 123,
    } });
    expect(matchingAiRule([saved], ai)).toBe(saved);
    expect(saved.spec.agents).toEqual(["claude", "codex"]);
  });

  it("끝난 규칙과 일반 문구는 건너뛰고 대상·조건·보호·목표가 다르면 새 규칙으로 본다", () => {
    expect(matchingAiRule([rule({ status: "ended", spec: ai })], ai)).toBeUndefined();
    expect(matchingAiRule([rule()], spec())).toBeUndefined();
    const changes: Partial<SpecWithFullAccess>[] = [
      { target: { kind: "all" } }, { target: { kind: "sessions", session_ids: ["b"] } },
      { agents: null }, { agents: [] }, { trigger: { kind: "every", interval_ms: 300_000 } },
      { name: "별도" }, { protected: true }, { full_access: true }, { submit: false }, { writer: { goal: "다른 목표" } },
      { writer: { goal: "검토", continuous: true } }, { max_fires: 1 }, { stop_phrase: "STOP" },
      { stall_limit: 2 }, { end_at_ms: 1_900_000_000_000 },
    ];
    for (const change of changes) {
      expect(matchingAiRule([rule({ spec: ai })], { ...ai, ...change }), JSON.stringify(change)).toBeUndefined();
    }
    expect(matchingAiRule([rule({ spec: { ...ai, agents: null } })], { ...ai, agents: [] })).toBeUndefined();
  });
  it("텍스트 규칙도 생략된 기본값과 대상 순서를 정규화해 중복을 찾고 끝난 규칙은 제외한다", () => {
    const requested = spec({ name: "same", target: { kind: "sessions", session_ids: ["a", "b"] } });
    const saved = rule({ spec: {
      ...requested, target: { kind: "sessions", session_ids: ["b", "a"] },
      protected: false, steps: null, writer: null, stall_limit: null, end_at_ms: null,
    } });
    expect(matchingRule([saved], requested)).toBe(saved);
    expect(matchingRule([rule({ status: "ended", spec: requested })], requested)).toBeUndefined();
    expect(matchingRule([saved], { ...requested, text: "different" })).toBeUndefined();
  });
});

describe("automationSpecError", () => {
  it("규칙 이름에서 C0와 C1 제어 문자만 경계까지 거절한다", () => {
    for (const code of [0, 31, 127, 128, 159]) {
      expect(automationSpecError(spec({ name: "a" + String.fromCharCode(code) + "b" }))).toBe("automation.error.name");
    }
    expect(automationSpecError(spec({ name: "a ~\u00a0한글🌱" }))).toBeNull();
  });

  it("정상 정의는 통과한다", () => {
    expect(automationSpecError(spec())).toBeNull();
    expect(automationSpecError(spec({ target: { kind: "all" }, agents: [] }))).toBeNull();
    // Enter만 누르기.
    expect(automationSpecError(spec({ text: "" }))).toBeNull();
  });

  it("보낸 텍스트의 에코가 조건·멈춤 문구를 채우는 규칙은 거절한다(ASCII 대소문자 무시)", () => {
    expect(
      automationSpecError(spec({ trigger: { kind: "output", phrase: "Continue" }, text: "please CONTINUE" })),
    ).toBe("automation.error.selfTrigger");
    expect(automationSpecError(spec({ stop_phrase: "done", text: "run until DONE" }))).toBe(
      "automation.error.selfStop",
    );
    expect(automationSpecError(spec({ stop_phrase: "ALL DONE", text: "continue" }))).toBeNull();
  });

  it("간격·무출력 시간의 경계(10초 ~ 7일 / 24시간)", () => {
    expect(automationSpecError(spec({ trigger: { kind: "every", interval_ms: 9_999 } }))).toBe(
      "automation.error.interval",
    );
    expect(automationSpecError(spec({ trigger: { kind: "every", interval_ms: 10_000 } }))).toBeNull();
    expect(
      automationSpecError(spec({ trigger: { kind: "every", interval_ms: 7 * 24 * 3_600_000 + 1 } })),
    ).toBe("automation.error.interval");
    expect(automationSpecError(spec({ trigger: { kind: "idle", quiet_ms: 24 * 3_600_000 + 1 } }))).toBe(
      "automation.error.quiet",
    );
    expect(automationSpecError(spec({ trigger: { kind: "every", interval_ms: Number.NaN } }))).toBe(
      "automation.error.interval",
    );
  });

  it("문구는 보이는 글자 3자 이상(한글도 글자 수로 센다)", () => {
    expect(automationSpecError(spec({ trigger: { kind: "output", phrase: " ok " } }))).toBe(
      "automation.error.phrase",
    );
    expect(automationSpecError(spec({ trigger: { kind: "output", phrase: "완료됨" } }))).toBeNull();
    expect(automationSpecError(spec({ stop_phrase: "a\u0007b c" }))).toBe("automation.error.phrase");
  });

  it("보낼 것이 없거나 대상·횟수·CLI 이름이 틀리면 거절한다", () => {
    expect(automationSpecError(spec({ text: "", submit: false }))).toBe("automation.error.nothing");
    expect(automationSpecError(spec({ target: { kind: "sessions", session_ids: [] } }))).toBe(
      "automation.error.targets",
    );
    expect(automationSpecError(spec({ target: { kind: "sessions", session_ids: ["a", "a"] } }))).toBe(
      "automation.error.targets",
    );
    expect(automationSpecError(spec({ max_fires: 0 }))).toBe("automation.error.maxFires");
    expect(automationSpecError(spec({ max_fires: 10_001 }))).toBe("automation.error.maxFires");
    expect(automationSpecError(spec({ max_fires: 1.5 }))).toBe("automation.error.maxFires");
    expect(automationSpecError(spec({ agents: ["Claude"] }))).toBe("automation.error.agents");
    expect(automationSpecError(spec({ name: "x".repeat(81) }))).toBe("automation.error.name");
    expect(automationSpecError(spec({ text: "a\0b" }))).toBe("automation.error.text");
    expect(automationSpecError(spec({ stall_limit: 3 }))).toBeNull();
    expect(automationSpecError(spec({ stall_limit: 0 }))).toBe("automation.error.stallLimit");
    expect(automationSpecError(spec({ stall_limit: 21 }))).toBe("automation.error.stallLimit");
    expect(automationSpecError(spec({ stall_limit: 1.5 }))).toBe("automation.error.stallLimit");
    // 화면에 없는 옛 설정은 폼이 막지 않는다(저장된 값을 그대로 돌려보낸다 — 데몬이 검증한다).
    expect(automationSpecError(spec({ resume_after_input_ms: 9_999 }))).toBeNull();
    expect(automationSpecError(spec({ end_at_ms: 1_900_000_000_000 }))).toBeNull();
    expect(automationSpecError(spec({ end_at_ms: 0 }))).toBe("automation.error.endAt");
    expect(automationSpecError(spec({ end_at_ms: Number.NaN }))).toBe("automation.error.endAt");
  });

  it("차례대로 보낼 단계: 개수·빈 단계·합계 크기, 그리고 모든 단계에 자기 발동 검사", () => {
    const steps = (list: string[], overrides: Partial<AutomationSpec> = {}) =>
      spec({ text: "", steps: list, ...overrides });
    expect(automationSpecError(steps(["plan", "build"]))).toBeNull();
    // Enter 없이 단계만 쳐 두는 것도 된다(보낼 것이 있다).
    expect(automationSpecError(steps(["plan"], { submit: false }))).toBeNull();
    expect(automationSpecError(steps([]))).toBe("automation.error.steps");
    expect(automationSpecError(steps(Array.from({ length: 51 }, (_, i) => `step ${i}`)))).toBe(
      "automation.error.steps",
    );
    expect(automationSpecError(steps(["plan"], { text: "continue" }))).toBe("automation.error.steps");
    expect(automationSpecError(steps(["plan", "  "]))).toBe("automation.error.stepEmpty");
    expect(automationSpecError(steps(["x".repeat(4_001)]))).toBe("automation.error.text");
    expect(automationSpecError(steps(Array.from({ length: 7 }, () => "x".repeat(4_000))))).toBe(
      "automation.error.stepsTotal",
    );
    expect(
      automationSpecError(steps(["plan", "say ALL DONE when finished"], { stop_phrase: "all done" })),
    ).toBe("automation.error.selfStop");
    expect(
      automationSpecError(
        steps(["plan", "print tests passed"], { trigger: { kind: "output", phrase: "Tests passed" } }),
      ),
    ).toBe("automation.error.selfTrigger");
  });
});

describe("표시 문구", () => {
  it("조건 요약", () => {
    expect(triggerSummary({ kind: "every", interval_ms: 300_000 }, t)).toContain("5");
    expect(triggerSummary({ kind: "output", phrase: "Tests passed" }, t)).toContain("Tests passed");
    expect(triggerSummary({ kind: "agent_done" }, t)).toBe(t("automation.trigger.agent_done"));
  });

  it("텍스트 미리보기: 첫 줄 40자, 빈 텍스트는 Enter만", () => {
    expect(textPreview("continue", t)).toBe("continue");
    expect(textPreview("", t)).toBe(t("automation.list.enterOnly"));
    expect(textPreview("first\nsecond", t)).toBe("first ⏎…");
    expect(textPreview("x".repeat(50), t)).toBe(`${"x".repeat(40)}…`);
  });

  it.each([
    ["ko", /^오전\s7:05$/, /^12월 4일 오전\s7:00$/, /^오후\s7:30$/, /^2027년 1월 2일 오전\s7:00$/],
    ["en", /^7:05\sAM$/, /^Dec 4, 7:00\sAM$/, /^7:30\sPM$/, /^Jan 2, 2027, 7:00\sAM$/],
  ] as const)("끝 시각: 오늘이면 시각만, 올해면 월·일까지, 다른 해면 연도까지 앱 언어로 (%s)", (language, today, tomorrow, evening, nextYear) => {
    // 한국어·영어 모두 "12/4 07:00"으로 나왔고, 12월에 고른 1월 2일은 연도 없이 "1/2"였다.
    const now = new Date(2026, 11, 3, 1, 0).getTime();
    expect(endTimeText(new Date(2026, 11, 3, 7, 5).getTime(), now, language)).toMatch(today);
    expect(endTimeText(new Date(2026, 11, 4, 7, 0).getTime(), now, language)).toMatch(tomorrow);
    expect(endTimeText(new Date(2026, 11, 3, 19, 30).getTime(), now, language)).toMatch(evening);
    expect(endTimeText(new Date(2027, 0, 2, 7, 0).getTime(), now, language)).toMatch(nextYear);
    // 같은 달·같은 날이어도 해가 다르면 오늘이 아니다.
    expect(endTimeText(new Date(2027, 11, 3, 7, 5).getTime(), now, language)).toContain("2027");
  });

  it("AI 작성기: 텍스트·단계와 함께 쓰지 않고, 목표가 있어야 하며, Enter를 꺼도 보낼 것이 있다", () => {
    const writer = { goal: "Ship the importer" };
    expect(automationSpecError(spec({ text: "", writer }))).toBeNull();
    expect(automationSpecError(spec({ text: "", writer, submit: false }))).toBeNull();
    expect(automationSpecError(spec({ text: "continue", writer }))).toBe("automation.error.writerMixed");
    expect(automationSpecError(spec({ text: "", steps: ["a"], writer }))).toBe("automation.error.writerMixed");
    expect(automationSpecError(spec({ text: "", writer: { goal: " \n " } }))).toBe("automation.error.goal");
    expect(automationSpecError(spec({ text: "", writer: { goal: "가".repeat(1_334) } }))).toBe("automation.error.goal");
    expect(automationSpecError(spec({ text: "", writer: { goal: "a\0b" } }))).toBe("automation.error.goal");
    // 목록에는 목표 첫 줄(40자)을 보인다.
    expect(outgoingPreview(spec({ text: "", writer: { goal: "\nShip the importer\nthen docs" } }), t)).toBe(
      t("automation.list.aiGoal", { goal: "Ship the importer" }),
    );
  });

  it("AI 연결 값: 데몬과 같은 규칙으로 먼저 짚는다", () => {
    const ok = { base_url: " https://api.openai.com/v1 ", model: " gpt-4o-mini ", api_key: null };
    expect(aiConnectionError(ok)).toBeNull();
    expect(aiConnectionError({ ...ok, base_url: "http://localhost:11434/v1" })).toBeNull();
    expect(aiConnectionError({ ...ok, base_url: "http://127.0.0.1:8000/v1" })).toBeNull();
    expect(aiConnectionError({ ...ok, base_url: "http://[::1]:8000/v1" })).toBeNull();
    // 평문 http는 이 컴퓨터의 주소만 — 다른 서버로는 키와 화면 내용이 그대로 보인다.
    expect(aiConnectionError({ ...ok, base_url: "http://api.example.com/v1" })).toBe("automation.ai.error.url");
    expect(aiConnectionError({ ...ok, base_url: "http://127.0.0.1@api.example.com/v1" })).toBe("automation.ai.error.url");
    expect(aiConnectionError({ ...ok, base_url: "api.openai.com/v1" })).toBe("automation.ai.error.url");
    expect(aiConnectionError({ ...ok, base_url: "https://" })).toBe("automation.ai.error.url");
    expect(aiConnectionError({ ...ok, base_url: "https://api.openai.com /v1" })).toBe("automation.ai.error.url");
    expect(aiConnectionError({ ...ok, base_url: `https://${"a".repeat(512)}` })).toBe("automation.ai.error.url");
    expect(aiConnectionError({ ...ok, model: "  " })).toBe("automation.ai.error.model");
    expect(aiConnectionError({ ...ok, model: "m\u0007" })).toBe("automation.ai.error.model");
    expect(aiConnectionError({ ...ok, api_key: "sk-\nleak" })).toBe("automation.ai.error.key");
    expect(aiConnectionError({ ...ok, api_key: "" })).toBeNull();
    expect(aiHost("https://api.openai.com/v1")).toBe("api.openai.com");
    expect(aiHost("http://localhost:11434/v1")).toBe("localhost:11434");
    expect(aiHost("not a url")).toBe("not a url");
  });

  it("이름이 없으면 조건 → 텍스트로 부른다", () => {
    expect(ruleTitle(spec({ name: "  nudge  " }), t)).toBe("nudge");
    expect(ruleTitle(spec(), t)).toContain("continue");
    // 차례대로면 첫 단계와 남은 단계 수.
    expect(outgoingPreview(spec({ text: "", steps: ["plan", "build", "review"] }), t)).toBe(
      t("automation.list.steps", { first: "plan", n: 2 }),
    );
    expect(outgoingPreview(spec({ text: "", steps: ["only"] }), t)).toBe("only");
    expect(ruleTitle(spec({ text: "", steps: ["plan", "build"] }), t)).toContain("plan");
  });

  it.each(["한".normalize("NFD"), "👩🏽‍💻"])("자동 입력 미리보기의 40번째 글자 %s를 분리하지 않는다", last => {
    const visible = "가".repeat(39) + last;
    for (const suffix of ["", "끝"]) {
      const goal = visible + suffix;
      const preview = suffix ? visible + "…" : visible;
      const ai = spec({ text: "", writer: { goal } });
      expect(outgoingPreview(ai, t)).toBe(t("automation.list.aiGoal", { goal: preview }));
      expect(outgoingFullText(ai)).toBe(suffix ? goal : null);
      const plain = spec({ text: goal });
      expect(outgoingPreview(plain, t)).toBe(preview);
      expect(outgoingFullText(plain)).toBe(suffix ? goal : null);
    }
  });

  it("전체 보기 글: 미리보기에 다 보이면 없고, 가려진 것이 있으면 전체를 준다", () => {
    // 다 보이는 짧은 텍스트·Enter만 — 되풀이하지 않는다.
    expect(outgoingFullText(spec({ text: "continue" }))).toBeNull();
    expect(outgoingFullText(spec({ text: "" }))).toBeNull();
    // 첫 줄 40자를 넘거나 줄이 더 있으면 전체.
    expect(outgoingFullText(spec({ text: "가".repeat(41) }))).toBe("가".repeat(41));
    expect(outgoingFullText(spec({ text: "first\nsecond" }))).toBe("first\nsecond");
    expect(outgoingFullText(spec({ text: "first\n" }))).toBe("first\n"); // 미리보기는 "first ⏎…"
    // 단계가 하나면 텍스트와 같고, 여럿이면 번호를 붙여 전부.
    expect(outgoingFullText(spec({ text: "", steps: ["only"] }))).toBeNull();
    // 빈 단계 목록은 텍스트 규칙과 같다 — 죽지 않는다(데몬이나 옛 규칙이 보낼 수 있는 모양).
    expect(outgoingFullText(spec({ text: "continue", steps: [] }))).toBeNull();
    expect(outgoingFullText(spec({ text: "가".repeat(41), steps: [] }))).toBe("가".repeat(41));
    expect(outgoingFullText(spec({ text: "", steps: ["plan", "build", "review"] }))).toBe("1. plan\n2. build\n3. review");
    // AI 목표도 첫 줄 40자·여러 줄로 가른다.
    expect(outgoingFullText(spec({ text: "", writer: { goal: "ship it" } }))).toBeNull();
    expect(outgoingFullText(spec({ text: "", writer: { goal: "\nShip the importer\nthen docs" } }))).toBe(
      "Ship the importer\nthen docs",
    );
    expect(outgoingFullText(spec({ text: "", writer: { goal: "b".repeat(41) } }))).toBe("b".repeat(41));
    expect(outgoingFullText(spec({ text: "", writer: { goal: " \n " } }))).toBeNull();
  });

  it("이유 문구: 아는 코드는 번역, 모르는 코드는 원문", () => {
    expect(automationReasonText("approval-pending", t)).toBe(t("automation.reason.approval-pending"));
    for (const code of [
      "agent-waiting",
      "agent-busy",
      "no-turn-signal",
      "usage-limit",
      "handoff-quota",
      "cli-quota",
      "retry-wait",
      "steps-done",
      "no-progress",
      "end-time",
      "cli-not-reading",
      "writer-queued",
      "ai-writing",
      "ai-error",
      "ai-hold",
      "ai-done",
      "ai-no-step",
      "ai-not-configured",
      "ai-rate-limited",
      "ai-auth",
      "ai-rejected",
      "ai-max-tokens",
      "ai-reconnected",
    ]) {
      expect(automationReasonText(code, t)).toBe(t(`automation.reason.${code}`));
      expect(t(`automation.reason.${code}`)).not.toBe(`automation.reason.${code}`);
    }
    expect(automationReasonText("brand-new-reason", t)).toBe("brand-new-reason");
    // 초안만 알리는 지금은 생기지 않는 옛 이유(직접 입력 멈춤·빠른 응답 쉬기)는 문구를 두지 않는다.
    expect(automationReasonText("user-input", t)).toBe("user-input");
    expect(automationReasonText("backoff", t)).toBe("backoff");
    expect(automationReasonText(null, t)).toBeNull();
  });

  it("취소된 AI 작성과 검토용 초안 작성도 원문 코드 대신 문장으로 알린다", () => {
    // 데몬은 멈춘 규칙의 AI 차례가 취소되면 `ai-cancelled`(mod.rs), 검토 전용으로 초안을 쓰는 중이면
    // `ai-review-writing`을 대상의 reason_code로 보낸다. 대상 행은 입력 권한이 바뀐 경우에도 사유 문구를
    // 함께 보여 주므로(AutomationPage `targetReason`), 문구가 없으면 코드 원문이 화면에 남는다.
    expect(automationReasonText("ai-cancelled", t)).toBe(t("automation.target.cancelled"));
    expect(automationReasonText("ai-review-writing", t)).toBe(t("automation.target.reviewWriting"));
    expect(translate("ko", "automation.target.cancelled")).not.toBe("automation.target.cancelled");
    expect(translate("en", "automation.target.reviewWriting")).not.toBe("automation.target.reviewWriting");
  });

  it("제어 문자가 든 입력 거절은 원문 코드 대신 한국어·영어 문장으로 알린다", () => {
    // 데몬(inject.rs `checked_text_bytes`)은 탭·Ctrl 조합 같은 터미널 제어 문자가 든 텍스트를
    // 한 바이트도 치지 않고 `invalid-control-character`로 거절한다. 문구가 없으면 화면에
    // 코드 원문이 그대로 보이고, 사용자는 무엇을 고쳐야 하는지 알 수 없다.
    const key = "automation.reason.invalid-control-character";
    expect(automationReasonText("invalid-control-character", t)).toBe(t(key));
    const ko = translate("ko", key);
    const en = translate("en", key);
    expect(ko).not.toBe(key);
    expect(en).not.toBe(key);
    expect(ko).not.toBe(en);
    expect(ko).toContain("제어 문자");
    expect(en).toContain("control character");
  });

  it("입력 줄이 바뀌어 보내지 않은 경우도 원문 코드 대신 한국어·영어 문장으로 알린다", () => {
    // 데몬(write_job·inject.rs `classify`)은 AI가 쓴 뒤 입력 줄이 바뀌었으면 한 바이트도 쓰지 않고
    // `prompt-changed`로 거절하며, 그 코드가 기록의 reason_code로 실린다. 문구가 없으면 기록 행과
    // 토스트에 코드 원문만 보이고, 사용자는 왜 보내지 않았는지 알 수 없다.
    const key = "automation.reason.prompt-changed";
    expect(automationReasonText("prompt-changed", t)).toBe(t(key));
    const ko = translate("ko", key);
    const en = translate("en", key);
    expect(ko).not.toBe(key);
    expect(en).not.toBe(key);
    expect(ko).not.toBe(en);
    expect(ko).toContain("입력 줄");
    expect(en).toContain("input line");
  });

  it("FULL ACCESS 자동 응답과 우선순위 변경 기록도 원문 코드 대신 한국어·영어 문장으로 알린다", () => {
    // 데몬은 FULL ACCESS가 터미널의 승인 메뉴에 대신 답하면 `full-access-approve`(mod.rs), 같은
    // 터미널을 쓰는 다른 규칙의 우선순위가 바뀌어 대기하던 실행을 다시 준비하면 `priority-changed`를
    // `updated` 기록의 reason_code로 남긴다. 기록 행은 이 코드를 `automationReasonText`로 풀어 쓰므로,
    // 문구가 없으면 코드 원문이 그대로 화면에 보인다.
    for (const code of ["full-access-approve", "priority-changed"]) {
      const key = `automation.reason.${code}`;
      expect(automationReasonText(code, t)).toBe(t(key));
      const ko = translate("ko", key);
      const en = translate("en", key);
      expect(ko).not.toBe(key);
      expect(en).not.toBe(key);
      expect(ko).not.toBe(en);
    }
    expect(translate("ko", "automation.reason.full-access-approve")).toContain("승인");
    expect(translate("en", "automation.reason.full-access-approve")).toContain("approval");
    expect(translate("ko", "automation.reason.priority-changed")).toContain("우선순위");
    expect(translate("en", "automation.reason.priority-changed")).toContain("priority");
  });

  it("일반 요청 거절과 max_tokens 거절을 구분하고, 예산 소진은 직접 재개만 한국어·영어로 알린다", () => {
    const ko = {
      rejected: translate("ko", "automation.reason.ai-rejected"),
      maxTokens: translate("ko", "automation.reason.ai-max-tokens"),
      context: translate("ko", "context.rejected"),
      contextMaxTokens: translate("ko", "context.maxTokens"),
      budget: translate("ko", "automation.reason.ai-budget"),
    };
    const en = {
      rejected: translate("en", "automation.reason.ai-rejected"),
      maxTokens: translate("en", "automation.reason.ai-max-tokens"),
      context: translate("en", "context.rejected"),
      contextMaxTokens: translate("en", "context.maxTokens"),
      budget: translate("en", "automation.reason.ai-budget"),
    };
    for (const text of [ko.rejected, ko.context, en.rejected, en.context]) {
      expect(text).not.toContain("max_tokens");
    }
    for (const text of [ko.maxTokens, ko.contextMaxTokens, en.maxTokens, en.contextMaxTokens]) {
      expect(text).toContain("max_tokens");
    }
    expect(ko.rejected).toMatch(/FULL ACCESS.*자동으로 다시 시도/);
    expect(ko.context).toMatch(/다시 보내지/);
    expect(en.rejected).toMatch(/FULL ACCESS retries automatically/);
    expect(en.context).toMatch(/resend/);
    expect(contextFailureText("ai-max-tokens", t)).toBe(t("context.maxTokens"));
    expect(ko.rejected).not.toBe(en.rejected);
    expect(ko.context).not.toBe(en.context);
    expect(ko.maxTokens).not.toBe(en.maxTokens);
    expect(ko.contextMaxTokens).not.toBe(en.contextMaxTokens);
    // 예산은 직접 재개할 때만 갱신된다.
    expect(ko.budget).toContain("재개");
    expect(en.budget).toContain("Resume");
    expect(ko.budget).not.toBe(en.budget);
  });

  it("ASCII만 접어 비교한다", () => {
    expect(containsIgnoreAsciiCase("Run CONTINUE now", "continue")).toBe(true);
    expect(containsIgnoreAsciiCase("anything", "")).toBe(false);
  });

  it("ms → 값·단위", () => {
    expect(splitDuration(7_200_000)).toEqual({ value: 2, unit: "h" });
    expect(splitDuration(300_000)).toEqual({ value: 5, unit: "m" });
    expect(splitDuration(45_000)).toEqual({ value: 45, unit: "s" });
  });
});

describe("paneAutomationSummary", () => {
  // 검토·오류는 배지가 자동 입력 화면을 열지 않고 보여 주는 값이다 — 아무 것도 없을 때의 기본값.
  const idle = {
    count: 0, heldReason: null, connectionReason: null,
    reviewText: null, reviewStale: false, reviewPartial: false, reviewRule: null,
    failureReason: null, failureDetail: null,
  };

  it("실행 중인 규칙 가운데 끝나지 않은 대상만 센다", () => {
    const rules = [
      rule(),
      rule({ rule_id: "r-2", status: "paused" }),
      rule({ rule_id: "r-3", targets: [{ session_id: "s-1", phase: "done", fires: 3, reason_code: "max-fires" }] }),
      rule({ rule_id: "r-4", targets: [{ session_id: "s-2", phase: "watching", fires: 0 }] }),
    ];
    expect(paneAutomationSummary(rules, "s-1")).toEqual({ ...idle, count: 1 });
    expect(paneAutomationSummary(rules, null)).toEqual(idle);
  });

  it("사람이 봐야 하는 보류만 경고로 올린다", () => {
    const held = rule({
      targets: [{ session_id: "s-1", phase: "held", fires: 1, reason_code: "approval-pending" }],
    });
    const typing = rule({
      rule_id: "r-2",
      targets: [{ session_id: "s-1", phase: "held", fires: 1, reason_code: "user-typing" }],
    });
    expect(paneAutomationSummary([typing], "s-1")).toEqual({ ...idle, count: 1 });
    expect(paneAutomationSummary([typing, held], "s-1")).toEqual({ ...idle, count: 2, heldReason: "approval-pending" });
    // AI CLI가 확인을 기다리면 사람이 봐야 하고, 작업 중이면 기다리면 된다.
    const waiting = rule({
      rule_id: "r-3",
      targets: [{ session_id: "s-2", phase: "held", fires: 0, reason_code: "agent-waiting" }],
    });
    const busy = rule({
      rule_id: "r-4",
      targets: [{ session_id: "s-3", phase: "held", fires: 0, reason_code: "agent-busy" }],
    });
    expect(paneAutomationSummary([waiting], "s-2").heldReason).toBe("agent-waiting");
    expect(paneAutomationSummary([busy], "s-3").heldReason).toBeNull();
    const quota = rule({
      targets: [{ session_id: "s-1", phase: "held", fires: 0, reason_code: "cli-quota" }],
    });
    expect(paneAutomationSummary([quota], "s-1").heldReason).toBe("cli-quota");
  });

  it("직접 보내기를 기다리는 대상만 초안 경고로 표시한다", () => {
    const draft = rule({ targets: [{ session_id: "s-1", phase: "paused", fires: 1, reason_code: "cli-draft" }] });
    expect(paneAutomationSummary([draft], "s-1")).toEqual({ ...idle, count: 1, heldReason: "cli-draft" });
    expect(paneAutomationSummary([{ ...draft, status: "paused" }], "s-1").count).toBe(0);
    expect(paneAutomationSummary([{ ...draft, targets: [{ session_id: "s-1", phase: "watching", fires: 1 }] }], "s-1").heldReason).toBeNull();
  });

  it("승인 대기 중인 AI 입력은 규칙이 멈춰 있어도 올린다", () => {
    const waiting = rule({
      spec: spec({ name: "build", text: "", writer: { goal: "verify" } }),
      targets: [{ session_id: "s-1", phase: "paused", fires: 0, reason_code: "ai-approval",
        review_status: "pending", pending_text: "rm -rf build\nmake", draft_stale: true }],
    });
    expect(paneAutomationSummary([waiting], "s-1")).toEqual({
      ...idle, count: 1, heldReason: "ai-approval",
      reviewText: "rm -rf build\nmake", reviewStale: true, reviewPartial: false, reviewRule: "build",
    });
    // 멈춘 규칙은 실행 수에 넣지 않지만, 사람에게 남은 검토는 사라지지 않는다.
    expect(paneAutomationSummary([{ ...waiting, status: "paused" }], "s-1")).toEqual({
      ...idle,
      reviewText: "rm -rf build\nmake", reviewStale: true, reviewPartial: false, reviewRule: "build",
    });
    // 이름이 없는 규칙은 규칙 이름 없이 올린다.
    const unnamed = { ...waiting, spec: spec({ text: "", writer: { goal: "verify" } }) };
    expect(paneAutomationSummary([unnamed], "s-1").reviewRule).toBeNull();
  });

  it("일부만 입력된 입력은 복구 대상으로 올리고, 작성 중인 요청은 검토로 보지 않는다", () => {
    const partial = rule({
      targets: [{ session_id: "s-1", phase: "paused", fires: 1, reason_code: "left-unsent",
        review_status: "partial", pending_text: "make test" }],
    });
    expect(paneAutomationSummary([partial], "s-1")).toMatchObject({
      heldReason: "left-unsent", reviewText: "make test", reviewPartial: true, reviewStale: false,
    });
    // 새 AI 요청이 도는 동안의 이전 제안은 지금 검토할 것이 아니다.
    const writing = rule({
      targets: [{ session_id: "s-1", phase: "paused", fires: 0, in_flight: true, reason_code: "ai-approval",
        review_status: "pending", pending_text: "make" }],
    });
    expect(paneAutomationSummary([writing], "s-1").reviewText).toBeNull();
  });

  it("데몬이 설명을 남긴 AI 실패만 오류로 올린다", () => {
    const failed = rule({
      targets: [{ session_id: "s-1", phase: "paused", fires: 0, reason_code: "ai-policy-blocked", detail: "policy refused" }],
    });
    expect(paneAutomationSummary([failed], "s-1")).toMatchObject({
      failureReason: "ai-policy-blocked", failureDetail: "policy refused",
    });
    // 연결을 고쳐야 하는 실패는 기존 분류를 유지한 채 설명만 더한다.
    const auth = rule({
      targets: [{ session_id: "s-1", phase: "paused", fires: 0, reason_code: "ai-auth", detail: "HTTP 401" }],
    });
    expect(paneAutomationSummary([auth], "s-1")).toMatchObject({
      connectionReason: "ai-auth", failureReason: "ai-auth", failureDetail: "HTTP 401",
    });
    // 끝난 대상의 완료 요약과 설명 없는 상태는 오류가 아니다.
    const done = rule({
      targets: [{ session_id: "s-1", phase: "done", fires: 3, reason_code: "ai-done", detail: "all tests pass" }],
    });
    expect(paneAutomationSummary([done], "s-1")).toEqual(idle);
    expect(paneAutomationSummary([rule()], "s-1")).toEqual({ ...idle, count: 1 });
  });

  it("pane 검토 창은 승인을 기다리는 검토본만 연다", () => {
    const waiting = rule({
      targets: [{ session_id: "s-1", phase: "paused", fires: 0, reason_code: "ai-approval",
        review_status: "pending", review_id: "review-1", pending_text: "make" }],
    });
    expect(paneReviewTarget([waiting], "s-1")).toEqual({ rule: waiting, target: waiting.targets[0] });
    expect(paneReviewTarget([waiting], "s-2")).toBeNull();
    expect(paneReviewTarget([{ ...waiting, status: "ended" }], "s-1")).toBeNull();
    // 일부만 입력된 복구 대상은 승인 대상이 아니다 — 자동 입력 화면에서 되돌린다.
    const partial = rule({
      targets: [{ session_id: "s-1", phase: "paused", fires: 1, reason_code: "left-unsent",
        review_status: "partial", pending_text: "make" }],
    });
    expect(paneReviewTarget([partial], "s-1")).toBeNull();
  });

  it("본문이 목록 응답에 실리지 않은 검토는 열 수 없고 사유로 알린다", () => {
    // 데몬(fit_review_text)은 한 프레임에 들지 않는 검토 본문·초안을 응답 사본에서만 빼고
    // 사유를 `ai-body-not-listed`로 바꾼다. 그대로 `ai-approval`로 두면 화면이 열 수 없는
    // 검토를 "검토 대기"로 세고, 저장 응답은 "검토 대기인데 검토가 없다"는 모순 때문에 통째로 버린다.
    const unlisted = rule({
      targets: [{ session_id: "s-1", phase: "paused", fires: 0, reason_code: "ai-body-not-listed" }],
    });
    expect(paneReviewTarget([unlisted], "s-1")).toBeNull();
    expect(paneAutomationSummary([unlisted], "s-1")).toEqual({ ...idle, count: 1, heldReason: "ai-body-not-listed" });
    // 열 수 없는 검토를 "검토 대기"로 세지 않는다 — 사람에게 남은 일(주의)로는 센다.
    expect(globalAutomationSummary([unlisted])).toMatchObject({ kind: "held", review: 0, attention: 1 });
    const key = "automation.reason.ai-body-not-listed";
    expect(automationReasonText("ai-body-not-listed", t)).toBe(t(key));
    expect(translate("ko", key)).not.toBe(key);
    expect(translate("en", key)).not.toBe(key);
  });

  it("민감·정책 차단으로 멈춘 대상은 확인이 필요한 일로 센다", () => {
    for (const reason of ["ai-sensitive", "ai-policy-blocked"]) {
      const blocked = rule({
        targets: [{ session_id: "s-1", phase: "paused", fires: 0, reason_code: reason }],
      });
      expect(paneAutomationSummary([blocked], "s-1")).toMatchObject({ heldReason: reason });
      expect(globalAutomationSummary([blocked])).toMatchObject({ kind: "held", attention: 1 });
      const key = `automation.reason.${reason}`;
      expect(automationReasonText(reason, t)).toBe(t(key));
      expect(translate("ko", key)).not.toBe(key);
      expect(translate("en", key)).not.toBe(key);
    }
  });

  it("초안 적용 사유도 문구로 보인다", () => {
    for (const reason of ["ai-draft-applying", "ai-draft-applied", "ai-draft-undo-sent", "ai-draft-discarded", "ai-draft-unknown"]) {
      const key = `automation.reason.${reason}`;
      expect(automationReasonText(reason, t)).toBe(t(key));
      expect(translate("ko", key)).not.toBe(key);
      expect(translate("en", key)).not.toBe(key);
    }
  });

  it("검토 본문은 규칙 텍스트 상한이 아니라 검토 전송 상한으로 본다", () => {
    // 4,002바이트는 규칙 텍스트 상한을 넘지만 데몬은 정상 저장한다 — 응답을 버리면 안 된다.
    expect(reviewTextIssue("가".repeat(1334))).toBeNull();
    // 32,771 와이어 바이트(32KiB 초과)는 데몬과 같은 기준으로 거절한다.
    expect(reviewTextIssue("가".repeat(10923))).toBe("tooLong");
    expect(reviewTextIssue("빌드\0확인")).toBe("hasNul");
  });
});

// 키 저장·읽기가 키체인에서 거절된 이유. 2026-12-07: 저장이 "자격 증명 저장소를 사용할 수 없음"
// 한 문구로만 실패해 사용자가 원인을 알 수 없었다. 데몬은 분류 이름과 OS 상태 코드만 보내고
//(OS 진단 문구는 데몬 로그에만 남는다) 화면이 언어별 원인과 할 일을 붙인다.
describe("키체인 저장소 실패의 분류", () => {
  const unavailable = "the OS credential store is unavailable, so the API key cannot be saved or read";
  const refused = (reasonCode?: string, osStatus?: number) =>
    new RpcClientError("CAPABILITY_UNAVAILABLE", unavailable, false,
      reasonCode === undefined ? undefined : { reason_code: reasonCode, os_status: osStatus });

  it("키 저장·지우기 RPC 오류: details의 credential_* 분류와 OS 상태 코드를 읽는다", () => {
    expect(credentialStoreFailureOf(refused("credential_denied", -25244))).toEqual({ reason: "denied", osStatus: -25244 });
    // OS 상태 코드가 없으면(다른 플랫폼·keyring 자체의 실패) null — 0으로 꾸미지 않는다.
    expect(credentialStoreFailureOf(refused("credential_locked"))).toEqual({ reason: "locked", osStatus: null });
  });

  it("저장소 실패가 아닌 오류는 null — 분류가 없으면(옛 데몬) 짐작하지 않는다", () => {
    expect(credentialStoreFailureOf(refused())).toBeNull();
    expect(credentialStoreFailureOf(refused("unsupported_capability"))).toBeNull();
    expect(credentialStoreFailureOf(new Error(unavailable))).toBeNull();
    expect(credentialStoreFailureOf(null)).toBeNull();
  });

  it("모르는 분류 이름은 실패로 본다 — 거절이라고 짐작하지 않는다", () => {
    expect(credentialStoreFailureOf(refused("credential_rotated", 1))).toEqual({ reason: "failed", osStatus: 1 });
  });

  it("연결 확인·모델 목록의 결과 문구 끝 꼬리표에서 읽는다", () => {
    const read = "the saved API key could not be read from the OS credential store";
    expect(credentialStoreFailureInMessage(`${read} (credential_denied -25244)`)).toEqual({ reason: "denied", osStatus: -25244 });
    expect(credentialStoreFailureInMessage(`${read} (credential_locked)`)).toEqual({ reason: "locked", osStatus: null });
    expect(credentialStoreFailureInMessage(`${unavailable} (credential_unavailable)`)).toEqual({ reason: "unavailable", osStatus: null });
    // 꼬리표가 없거나 글자가 다르면 저장소 실패가 아니다.
    expect(credentialStoreFailureInMessage(read)).toBeNull();
    expect(credentialStoreFailureInMessage("HTTP 401 Unauthorized (credential expired)")).toBeNull();
    expect(credentialStoreFailureInMessage("(credential_denied -1) no prefix")).toBeNull();
    expect(credentialStoreFailureInMessage(null)).toBeNull();
    expect(credentialStoreFailureInMessage(undefined)).toBeNull();
  });

  it("문구: 무엇을 하다 못 했는지 + 원인과 할 일 + OS 상태 코드(있을 때만)", () => {
    const denied = { reason: "denied" as const, osStatus: -25244 };
    expect(credentialFailureText("save", denied, t)).toBe(
      `${t("automation.ai.storeError.save")} ${t("automation.ai.storeError.cause.denied")} ${t("automation.ai.storeError.status", { status: -25244 })}`,
    );
    expect(credentialFailureText("clear", { reason: "failed", osStatus: null }, t)).toBe(
      `${t("automation.ai.storeError.clear")} ${t("automation.ai.storeError.cause.failed")}`,
    );
  });

  it("모든 분류·동작의 문구가 사전에 있다", () => {
    for (const reason of ["unavailable", "locked", "denied", "failed", "missing"] as const) {
      for (const action of ["save", "clear", "read"] as const) {
        const text = credentialFailureText(action, { reason, osStatus: null }, t);
        expect(text, `${action}.${reason}`).not.toContain(`automation.ai.storeError`);
        expect(text, `${action}.${reason}`).toContain(t(`automation.ai.storeError.cause.${reason}`));
      }
    }
  });
});

describe("자동 입력 초안의 위험 행동 검토", () => {
  it.each([
    "rm -rf build",
    "sudo rm /var/tmp/old-release",
    "printf updated > settings.json",
    "cat notes.txt >> ~/.config/app.conf",
    "npm run deploy",
    "terraform apply",
    "git push --force-with-lease",
    "git clean -df",
    "git clean -fd",
    "git clean -fdx",
    "git clean -d -f",
    "git clean --force",
    "kubectl apply -f release.yaml",
    "Remove-Item -Recurse .\\build",
  ])("파괴적 행동은 복사 전 검토가 필요하다: %s", (text) => {
    expect(automationDraftNeedsReview(text)).toBe(true);
  });

  it.each([
    "continue",
    "run the tests",
    "npm run build",
    "git clean -nd",
    "git clean --dry-run",
    "git clean -d -- -f",
    "check the release status",
    "Explain why the deployment failed",
    null,
    undefined,
    "",
  ])("일반 초안과 빈 초안은 기존 복사 흐름을 유지한다: %s", (text) => {
    expect(automationDraftNeedsReview(text)).toBe(false);
  });
});



describe("전역 자동 입력 상태", () => {
  it("실행·승인·보류·멈춤·미확인의 우선순위와 수를 구분한다", () => {
    expect(globalAutomationSummary([])).toMatchObject({ kind: "none", n: 0 });
    expect(globalAutomationSummary([rule()])).toMatchObject({ kind: "running", n: 1, running: 1 });

    const pending = rule({
      targets: [{ session_id: "s-1", phase: "paused", fires: 0, reason_code: "ai-approval", review_status: "pending" }],
    });
    expect(globalAutomationSummary([pending])).toMatchObject({ kind: "review", n: 1, review: 1, attention: 1 });
    expect(globalAutomationSummary([{ ...pending, status: "paused" }])).toMatchObject({ kind: "paused", n: 1 });

    const held = rule({
      targets: [{ session_id: "s-1", phase: "held", fires: 0, reason_code: "secret-prompt" }],
    });
    expect(globalAutomationSummary([held])).toMatchObject({ kind: "held", n: 1, attention: 1 });
    expect(globalAutomationSummary([pending, held], 2)).toMatchObject({ kind: "unconfirmed", n: 2, unconfirmed: 2 });
  });

  it("종료된 규칙과 완료된 대상은 전역 배지에서 제외한다", () => {
    const ended = rule({ status: "ended" });
    const completedReview = rule({
      targets: [{
        session_id: "s-1", phase: "done", fires: 1, reason_code: "ai-approval", review_status: "pending",
      }],
    });
    expect(globalAutomationSummary([ended, completedReview])).toEqual({
      kind: "none", n: 0, running: 0, paused: 0, review: 0, attention: 0, unconfirmed: 0,
    });
  });
});

describe("한도 복구 시각", () => {
  it("실제 예약만 반환하고 다른 멈춤이나 시각 없는 한도는 제외한다", () => {
    expect(scheduledQuotaRetryAt({
      session_id: "s-1", phase: "paused", fires: 0, reason_code: "ai-quota", next_fire_at_ms: 1234,
    })).toBe(1234);
    expect(scheduledQuotaRetryAt({
      session_id: "s-1", phase: "held", fires: 0, reason_code: "cli-quota", next_fire_at_ms: 5678,
    })).toBe(5678);
    for (const reason_code of ["ai-quota", "ai-auth", "ai-rejected", "ai-max-tokens"]) {
      expect(scheduledQuotaRetryAt({
        session_id: "s-1", phase: "watching", fires: 0, reason_code, next_fire_at_ms: 5678,
      })).toBe(5678);
    }
    for (const target of [
      { phase: "paused", reason_code: "ai-quota" },
      // 예산 소진은 자동 재연결 약속이 아니다 — 직접 재개할 때만 새 예산으로 이어간다.
      { phase: "paused", reason_code: "ai-budget", next_fire_at_ms: 1234 },
      { phase: "paused", reason_code: "ai-approval", next_fire_at_ms: 1234 },
      { phase: "paused", reason_code: "ai-quota", next_fire_at_ms: 1234, review_status: "pending" },
      { phase: "watching", reason_code: "ai-error", next_fire_at_ms: 1234 },
    ] as const) {
      expect(scheduledQuotaRetryAt({ session_id: "s-1", fires: 0, ...target })).toBeNull();
    }
  });
});
