import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// 개발 서버와 vitest는 모든 문구를 함께 읽으므로, 프로덕션 전용 분할의 등록은 소스로 확인한다.
it("미션 관제는 작업 화면 전용 문구를 스스로 등록한다", () => {
  expect(readFileSync("src/features/missions/MissionFleet.tsx", "utf8")).toMatch(/^import "\.\/resultI18n";$/m);
});

// 새 AI 작업·미션 설정·빠른 설정은 모두 이 안내를 정적으로 가져온다(빠른 설정은 두 화면 안에서만 쓰인다).
it("미션 설정 화면들은 작업 화면 전용 문구를 안내 컴포넌트와 함께 등록한다", () => {
  expect(readFileSync("src/features/missions/MissionGuide.tsx", "utf8")).toMatch(/^import "\.\/resultI18n";$/m);
  for (const screen of ["MissionCreate", "MissionSettings"]) {
    expect(readFileSync(`src/features/missions/${screen}.tsx`, "utf8")).toMatch(/from "\.\/MissionGuide";$/m);
  }
});
