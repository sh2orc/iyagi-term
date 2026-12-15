import type { SectionMessages } from "./core";
import { automationSection } from "./sections/automation";

const section: SectionMessages = automationSection;
const keys = [...new Set([...Object.keys(section.ko), ...Object.keys(section.en)])];

// 전용 화면에서만 쓰는 그룹만 늦게 읽는다. 배지·전송·모바일 등에서 공유하는 문구와 새 그룹은 즉시 제공한다.
const pageGroups = new Set([
  "auto", "budget", "commit", "editReview", "feedback", "history", "interruption", "once",
  "phase", "plan", "progress", "protection", "quality", "recovered", "roll", "safe", "status", "ver",
]);

function isPageMessage(key: string) {
  // 터미널 배지와 automationSpec에서 화면을 열기 전에도 쓰는 문구는 남긴다.
  if (key.startsWith("automation.form.")) {
    return key !== "automation.form.submit" && key !== "automation.form.trigger.manual_context";
  }
  if (key.startsWith("automation.ai.")) {
    return !key.startsWith("automation.ai.error.") && !key.startsWith("automation.ai.storeError.");
  }
  return pageGroups.has(key.split(".")[1]);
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
