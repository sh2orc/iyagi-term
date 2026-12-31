import { expect, it } from "vitest";
import { automationCatalog } from "../../i18n/automationCatalog";
import { automationSection } from "../../i18n/sections/automation";
import { auditText } from "./auditMask";
import { defaultForm } from "./automationForm";
import { isUnsavedAiDraft } from "./reviewReload";

const ai = (patch: object) => ({ ...defaultForm(null, 0), textMode: "ai" as const, ...patch });

it("비밀처럼 보이는 낱말 때문에 저장하지 않는 AI 초안만 가려낸다", () => {
  expect(isUnsavedAiDraft(ai({ goal: "Run the basic tests and fix what fails" }))).toBe(true);
  expect(isUnsavedAiDraft(ai({ goal: "토큰 갱신 흐름을 검토한다" }))).toBe(true);
  expect(isUnsavedAiDraft(ai({ goal: "로그인 흐름 점검", name: "password reset 점검" }))).toBe(true);
  // 저장되는 초안, 복원 대상이 아닌 초안, 초안 없음은 묻지 않는다.
  expect(isUnsavedAiDraft(ai({ goal: "기본 테스트를 돌리고 실패를 고친다" }))).toBe(false);
  expect(isUnsavedAiDraft(ai({ stopPhrase: "token done" }))).toBe(false);
  expect(isUnsavedAiDraft({ ...defaultForm(null, 0), text: "echo password ok" })).toBe(false);
  expect(isUnsavedAiDraft(null)).toBe(false);
});

it("그 이유를 알리는 문구는 가림 규칙에 걸리지 않는다", () => {
  for (const language of ["ko", "en"] as const) for (const key of ["automation.form.reloadNotStored", "automation.leave.notStored"]) {
    const message = automationSection[language][key];
    expect(message).toBeTruthy();
    expect(auditText(message)).toBe(message);
  }
});

it("프로젝트 창이 쓰는 경고 문구는 자동 입력 화면을 열지 않아도 읽을 수 있는 사전에 있다", () => {
  expect(automationCatalog.keys).toContain("automation.leave.notStored");
});
