/**
 * 호환성 표(CompatibilityMatrix)의 상태색. 예전에는 dark 전용 파스텔(#7ee2a8 등)을 박아 둬서
 * 라이트 테마 배경에서 대비가 1.1–1.6으로 "지원/미지원/조건부"가 거의 안 읽혔다.
 * 테마마다 대비를 맞춘 색 토큰(workbench.css의 --ok/--danger/--warn)을 쓰는지 지킨다.
 */

import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const css = readFileSync(fileURLToPath(new URL("./profiles.css", import.meta.url)), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

it.each([
  ["compat-supported", "var(--ok)"],
  ["compat-unsupported", "var(--danger)"],
  ["compat-conditional", "var(--warn)"],
  ["compat-permission_required", "var(--warn)"],
])("%s 글자색은 테마 토큰 %s를 쓴다", (support, token) => {
  const rule = new RegExp(`\\.compat-cell\\.${support}[^{]*\\{([^}]*)\\}`).exec(css)?.[1];
  expect(rule, support).toBeDefined();
  expect(/color:\s*([^;]+);/.exec(rule!)?.[1].trim()).toBe(token);
});

it("표는 카드면(--bg-panel) 위에 그린다 — 라이트 설정 화면 바탕에서 --warn이 AA에 못 미치지 않게", () => {
  const rule = /\.compat-matrix table\s*\{([^}]*)\}/.exec(css)?.[1];
  expect(/background:\s*([^;]+);/.exec(rule ?? "")?.[1].trim()).toBe("var(--bg-panel)");
});
