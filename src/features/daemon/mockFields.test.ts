import { expect, it } from "vitest";
import type { AutomationFieldRequest } from "../../generated/AutomationFieldRequest";
import type { AutomationSpec } from "../../generated/AutomationSpec";
import { mockFieldReport } from "./mockFields";

const spec: AutomationSpec = {
  name: "review", target: { kind: "all" }, trigger: { kind: "output", phrase: "Repeat" },
  text: "", submit: false, protected: true, pause_on_user_input: true,
};
const target = { session_id: "sid", phase: "paused" as const, fires: 0, pending_text: "first\nsecond" };
const preview = (choices: AutomationFieldRequest["choices"], submit = false) =>
  mockFieldReport(spec, target, {
    rule_id: "rule", session_id: "sid", review_id: "one", action: "preview", choices, submit,
  }, []).report;

it("validates the combined selection and never reflects an invalid edit", () => {
  const accept = { kind: "accept" } as const;
  const reject = { kind: "reject" } as const;
  const edit = (text: string) => ({ kind: "edit" as const, text });
  // bytes는 전송 크기(JSON 인코딩)다 — 따옴표 2개가 붙는다.
  expect(preview([accept, reject])).toMatchObject({ text: "first", bytes: 7, issue: null });
  expect(preview([reject, edit("한글")])).toMatchObject({ text: "한글", bytes: 8 });
  expect(preview([reject, reject])).toMatchObject({ text: null, issue: "empty" });
  expect(preview([accept, accept], true)).toMatchObject({ text: null, issue: "submit" });
  expect(preview([accept, edit("repeat")])).toMatchObject({ text: null, issue: "trigger" });
  // 검토 전송 상한 안의 긴 줄은 그대로 통과한다.
  const long = "한".repeat(1333);
  expect(preview([edit(long), accept])).toMatchObject({ text: long + "\nsecond", issue: null, limit: 32 * 1024 });
  // 상한을 넘는 글만 길이 오류로 거절하고 화면에 되비추지 않는다.
  const huge = "한".repeat(11_000);
  const tooLong = preview([edit(huge), accept]);
  expect(tooLong).toMatchObject({ text: null, issue: "length", limit: 32 * 1024 });
  expect(tooLong.rows[0]?.issue).toBe("length");
  expect(JSON.stringify(tooLong)).not.toContain(huge);
  // 원문 바이트 수로는 상한 안이지만 전송 크기로는 넘는 글 — 따옴표는 2바이트가 된다.
  const quoted = preview([edit("\"".repeat(16_384)), accept]);
  expect(quoted).toMatchObject({ text: null, issue: "length" });
  expect(quoted.rows[0]?.bytes).toBe(32_770);
  // 바로 앞 한 글자는 상한 안이다(따옴표 2개 포함 32,768바이트) — 둘째 줄은 빼고 잰다.
  expect(preview([edit("\"".repeat(16_383)), reject])).toMatchObject({ issue: null, bytes: 32_768 });
  const secret = preview([accept, edit("token=private-value")]);
  expect(secret).toMatchObject({ text: null, issue: "sensitive" });
  expect(JSON.stringify(secret)).not.toContain("private-value");
  expect(() => preview([accept])).toThrow();
});

it.each(["\u0085", "\u2028", "\u2029", "\u202e", "\u2066"])(
  "flags invisible separators and direction controls in edited and accepted draft rows (%j)",
  separator => {
    const report = preview([{ kind: "reject" }, { kind: "edit", text: `앞${separator}뒤` }]);
    expect(report.rows[1]?.issue).toBe("format");
    expect(report).toMatchObject({ issue: "format", text: null });
    const original = mockFieldReport(spec, { ...target, pending_text: `앞${separator}뒤` }, {
      rule_id: "rule", session_id: "sid", review_id: "one", action: "apply",
      choices: [{ kind: "accept" }], submit: false,
    }, []).report;
    expect(original).toMatchObject({ rows: [{ issue: "format" }], issue: "format", text: null });
  },
);
