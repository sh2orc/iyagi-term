/**
 * AI 작업 화면 머리의 제목. 예전에는 한 줄 말줄임(40vw)이라 창이 1200px 아래면 만들 때 붙는 제목(목표 첫 줄
 * 48자)도 잘렸고, 탭 제목도 잘려 이 화면 어디서도 전체 제목을 볼 수 없었다. 두 줄까지 접는지 지킨다
 * (WebKit·Chromium에서 1100·900px 모두 전체가 보이고 짧은 제목의 머리 높이는 그대로인 것을 확인했다).
 */

import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const css = readFileSync(fileURLToPath(new URL("./missions.css", import.meta.url)), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

it("작업 화면 머리의 제목은 한 줄로 자르지 않고 두 줄까지 접는다", () => {
  const rule = /(?:^|\n)\.mission-header-title h2\s*\{([^}]*)\}/.exec(css)?.[1];
  expect(rule).toBeDefined();
  expect(rule).not.toMatch(/white-space:\s*nowrap/);
  expect(/-webkit-line-clamp:\s*(\d+)/.exec(rule!)?.[1]).toBe("2");
  expect(rule).toMatch(/display:\s*-webkit-box/);
  expect(rule).toMatch(/-webkit-box-orient:\s*vertical/);
});
