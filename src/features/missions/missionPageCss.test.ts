/**
 * AI 작업 화면(.mission-page)의 비활성 단추. 예전에는 확인 항목을 체크하기 전의 "이 결과 확정"(주 단추),
 * 실행 중의 "모델 변경 후 재시도"가 활성 단추와 똑같이(불투명도 1, 손가락 커서) 보여 눌러도 반응이 없는
 * 것처럼 보였다. 화면 값은 브라우저에서 확인했고, 여기서는 규칙의 약속을 지킨다.
 */

import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const css = readFileSync(fileURLToPath(new URL("./missionPage.css", import.meta.url)), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

it("AI 작업 화면의 비활성 단추는 흐리게, 누를 수 없는 커서로 보인다", () => {
  const rule = /(?:^|\n)\.mission-page button:disabled\s*\{([^}]*)\}/.exec(css)?.[1];
  expect(rule).toBeDefined();
  expect(Number(/opacity:\s*([\d.]+)/.exec(rule!)?.[1])).toBeLessThan(0.7);
  expect(/cursor:\s*([^;]+);/.exec(rule!)?.[1].trim()).toBe("not-allowed");
});
