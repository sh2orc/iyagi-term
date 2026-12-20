import { readdirSync, readFileSync } from "node:fs";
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

it("설정의 모델 연결이 버전 화면 없이 쓰는 문구도 처음부터 제공한다", () => {
  expect(automationCatalog.keys).toEqual(expect.arrayContaining(["automation.ver.stage.editing", "automation.ver.reset"]));
});

it("모바일 홈과 기기 화면이 쓰는 자동 입력 문구는 프로덕션 모바일 사전에 모두 있다", () => {
  // 프로덕션 빌드는 모바일 홈에 vite.config.ts의 목록만 내보낸다. 개발 서버는 공유 사전 전체를 등록해 놓쳐진다.
  const packed = /const keys = \[([^\]]*)\]/.exec(readFileSync(new URL("../../vite.config.ts", import.meta.url), "utf8"))?.[1] ?? "";
  const mobile = new Set([...packed.matchAll(/"([^"]+)"/g)].map(match => match[1]));
  const features = new URL("../features/", import.meta.url);
  const used = ["mobile", "hosts"].flatMap(feature => readdirSync(new URL(`${feature}/`, features))
    .filter(file => /\.tsx?$/.test(file) && !/\.test\./.test(file))
    .flatMap(file => [...readFileSync(new URL(`${feature}/${file}`, features), "utf8").matchAll(/"(automation\.[\w.]+)"/g)].map(match => match[1])));
  expect(used.length).toBeGreaterThan(0);
  for (const key of used) expect(mobile, key).toContain(key);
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
