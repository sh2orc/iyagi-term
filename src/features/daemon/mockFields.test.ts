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
  expect(preview([accept, reject])).toMatchObject({ text: "first", bytes: 5, issue: null });
  expect(preview([reject, edit("한글")])).toMatchObject({ text: "한글", bytes: 6 });
  expect(preview([reject, reject])).toMatchObject({ text: null, issue: "empty" });
  expect(preview([accept, accept], true)).toMatchObject({ text: null, issue: "submit" });
  expect(preview([accept, edit("repeat")])).toMatchObject({ text: null, issue: "trigger" });
  expect(preview([edit("한".repeat(1333)), accept])).toMatchObject({ text: null, issue: "length" });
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
