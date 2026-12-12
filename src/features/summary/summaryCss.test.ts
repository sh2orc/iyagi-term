/**
 * 요약 패널·창 머리 요약 배지의 색 변수는 테마(workbench.css)에 있는 것이어야 한다. 없는 변수(--muted, --warning)를
 * 대체값 없이 쓰면 규칙이 무효가 되어 부제·상태가 본문 색으로, 배지가 경고색 대신 평범한 글자색으로 보였다.
 */

import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

it("summary.css가 대체값 없이 쓰는 변수는 모두 테마에 정의돼 있다", () => {
  const defined = new Set([...read("../../app/workbench.css").matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
  const used = [...read("./summary.css").matchAll(/var\(\s*(--[\w-]+)\s*\)/g)].map((m) => m[1]);
  expect(used.length).toBeGreaterThan(0);
  expect(used.filter((name) => !defined.has(name))).toEqual([]);
});
