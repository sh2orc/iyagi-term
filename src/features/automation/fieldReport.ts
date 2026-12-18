import type { AutomationFieldChoice as Choice } from "../../generated/AutomationFieldChoice";
import type { AutomationFieldReport as Report } from "../../generated/AutomationFieldReport";
import { AUTOMATION_LIMITS } from "./automationSpec";

// RPC에서 오류 없음은 명시적인 null이다. 누락된 값이나 false를 성공으로 해석하지 않는다.
const reportIssues = new Set<Report["issue"]>([
  null, "empty", "format", "length", "sensitive", "trigger", "submit", "policy",
]);

type Mismatch = { kind: "mismatch"; row?: number };

const isU32 = (value: number) => Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
const hasVisibleText = (text: string) => /[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u.test(text);

// fields::check와 같이 원문은 LF를 허용한다. 32줄을 넘으면 원문 전체가 한 필드다.
export function hasInvalidFieldControl(value: string, edited: boolean): boolean {
  return /[\p{Cc}\u2028-\u202e\u2066-\u2069]/u.test(edited ? value : value.replaceAll("\n", ""));
}

// 오류 응답도 편집값을 바꾸거나 화면에 표시하기 전에 검사한다. 복원 원본은 데몬에만 있다.
export function reportError(result: Report, selection?: { lines: string[]; choices: Choice[]; submit: boolean }): Mismatch | undefined {
  const mismatch: Mismatch = { kind: "mismatch" };
  if (!result || !reportIssues.has(result.issue) || !Array.isArray(result.rows) ||
    result.rows.length > 32 || typeof result.submit !== "boolean" ||
    !isU32(result.bytes) ||
    !Number.isSafeInteger(result.limit) || result.limit <= 0 || result.limit > AUTOMATION_LIMITS.TEXT_MAX_BYTES ||
    typeof result.confirmation !== "boolean") return mismatch;
  if (selection && (result.submit !== selection.submit || result.rows.length > selection.choices.length)) return mismatch;
  if (result.issue === "submit" && !result.submit) return mismatch;
  const encoder = new TextEncoder();
  const selected: string[] = [];
  let firstIssue: Report["issue"] = null;
  const count = selection ? selection.choices.length : result.rows.length;
  if (!count) return mismatch;
  for (let i = 0; i < count; i++) {
    const row = result.rows[i];
    // 데몬은 Enter 전송과 실행 정책을 전체 선택에 대해서만 판정한다.
    if (!row || !reportIssues.has(row.issue) || row.issue === "submit" || row.issue === "policy" ||
      !isU32(row.bytes) ||
      (row.issue === "length" && row.bytes <= result.limit) ||
      !Number.isInteger(row.confidence) || row.confidence < 0 || row.confidence > 100 ||
      !isU32(row.accepted) || !isU32(row.misses)) return { ...mismatch, row: i };
    firstIssue ??= row.issue;
    if (!selection) continue;
    const choice = selection.choices[i]!;
    const value = choice.kind === "reject" ? "" : choice.kind === "edit" ? choice.text : selection.lines[i]!;
    if (row.bytes !== encoder.encode(value).length ||
      (choice.kind === "reject" && row.issue !== null) ||
      (choice.kind === "edit" && row.issue === null && !hasVisibleText(value)) ||
      (row.issue === null && hasInvalidFieldControl(value, choice.kind === "edit"))) return { ...mismatch, row: i };
    if (choice.kind !== "reject") selected.push(value);
  }
  // 개별 오류가 있으면 데몬은 첫 오류를 보고한다. 합계 한도 등은 전체 오류만 있을 수 있다.
  if (firstIssue !== null && result.issue !== firstIssue) return mismatch;
  const text = selection ? selected.join("\n") : result.text;
  if (typeof text === "string" && result.bytes !== encoder.encode(text).length) return mismatch;
  // 한도와 같은 바이트 수는 허용된다. 모순된 응답으로 사용자의 입력을 줄이도록 안내하지 않는다.
  if (result.issue === "length" && result.bytes <= result.limit) return mismatch;
  if (result.issue !== null) return result.text === null ? undefined : mismatch;
  if (typeof text !== "string" || !hasVisibleText(text) || result.bytes > result.limit || result.text !== text) return mismatch;
}
