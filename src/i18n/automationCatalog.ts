import type { SectionMessages } from "./core";
import { automationSection } from "./sections/automation";

const section: SectionMessages = automationSection;
const keys = [...new Set([...Object.keys(section.ko), ...Object.keys(section.en)])];

// 전용 화면에서만 쓰는 그룹만 늦게 읽는다. 배지·전송·모바일 등에서 공유하는 문구와 새 그룹은 즉시 제공한다.
const pageGroups = new Set([
  "auto", "budget", "commit", "editReview", "feedback", "fields", "history", "interruption", "once", "ops",
  "list", "phase", "plan", "progress", "protection", "quality", "recovered", "review", "roll", "safe", "status", "ver",
]);

// 목록·검토 화면을 열기 전에도 배지, 전송 상태, 일괄 정지 안내에서 쓰는 문구.
const sharedKeys = new Set([
  // 모바일 로딩, 터미널 배지의 검증 결과와 초안 비교는 전용 화면보다 먼저 표시될 수 있다.
  "automation.ops.loading", "automation.fields.empty", "automation.fields.format", "automation.fields.length",
  "automation.fields.sensitive", "automation.fields.trigger", "automation.fields.submit", "automation.fields.policy",
  "automation.fields.diff", "automation.fields.before", "automation.fields.after",
  "automation.list.aiGoal", "automation.list.enterOnly", "automation.list.steps",
  "automation.list.targetsCount", "automation.list.pauseForReview", "automation.list.pauseUnconfirmed",
  "automation.list.pauseAllFailed", "automation.list.pausedAll", "automation.review.sessionEnded",
  "automation.review.stale", "automation.review.unavailable",
  // 설정의 모델 연결이 버전 화면 없이 쓰는 문구.
  "automation.ver.stage.editing", "automation.ver.reset",
]);

function isPageMessage(key: string) {
  // 터미널 배지와 automationSpec에서 화면을 열기 전에도 쓰는 문구는 남긴다.
  if (key.startsWith("automation.form.")) {
    return key !== "automation.form.submit" && key !== "automation.form.trigger.manual_context";
  }
  if (key.startsWith("automation.ai.")) {
    return !key.startsWith("automation.ai.error.") && !key.startsWith("automation.ai.storeError.");
  }
  return pageGroups.has(key.split(".")[1]) && !sharedKeys.has(key);
}

export function packAutomationCatalog(scope: "shared" | "page") {
  const selected = keys.filter(key => isPageMessage(key) === (scope === "page"));
  return {
    keys: selected,
    ko: selected.map(key => section.ko[key]),
    en: selected.map(key => section.en[key]),
  };
}

export const automationCatalog = packAutomationCatalog("shared");
