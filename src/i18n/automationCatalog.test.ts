import { expect, it } from "vitest";
import { automationCatalog } from "./automationCatalog";
import { automationPageCatalog } from "./automationPageCatalog";

it("목록과 검토 화면 전용 문구는 나중에 불러오고 터미널에서 쓰는 문구는 처음부터 제공한다", () => {
  const shared = [
    "automation.list.aiGoal", "automation.list.enterOnly", "automation.list.steps",
    "automation.list.targetsCount", "automation.list.pauseForReview", "automation.list.pauseUnconfirmed",
    "automation.list.pauseAllFailed", "automation.list.pausedAll", "automation.review.sessionEnded",
    "automation.review.stale", "automation.review.unavailable",
  ];
  const page = ["automation.list.search", "automation.list.filterLabel", "automation.review.jumpHint", "automation.review.approve"];
  expect(automationCatalog.keys).toEqual(expect.arrayContaining(shared));
  expect(automationPageCatalog.keys).toEqual(expect.arrayContaining(page));
  expect(automationCatalog.keys.filter(key => page.includes(key))).toEqual([]);
});

it("줄별 검토와 진단 문구는 전용 화면에서 불러오되 배지와 모바일 문구는 남긴다", () => {
  const shared = ["automation.ops.loading", ...[
    "empty", "format", "length", "sensitive", "trigger", "submit", "policy", "diff", "before", "after",
  ].map(key => "automation.fields." + key)];
  const page = ["automation.ops.title", "automation.ops.trace", "automation.fields.selectHint", "automation.fields.history"];
  expect(automationCatalog.keys).toEqual(expect.arrayContaining(shared));
  expect(automationPageCatalog.keys).toEqual(expect.arrayContaining(page));
  expect(automationCatalog.keys.filter(key => page.includes(key))).toEqual([]);
});
