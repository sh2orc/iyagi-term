/**
 * 좁은 창 표시줄의 한 줄 상자(resourceStrip.css). 둘째 줄로 넘긴 항목을 감추려 상자 높이를 줄 높이에 묶었는데,
 * 15px로 고정했을 때 줄 높이가 큰 글꼴(한글 대체 글꼴은 1.45em까지)에서 글자 위아래가 상자 밖으로 나갔다.
 * 화면 확인은 tests/terminal-ui/resource-strip-narrow.spec.ts가 하고, 여기서는 값의 약속을 지킨다.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RESOURCE_STRIP_PX } from "../terminal/splitTree";

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

/** 선택자 블록 하나의 선언(주석은 뺀다). */
function block(css: string, selector: string): Record<string, string> {
  const body = new RegExp(`(?:^|\\n)${selector.replace(/[.]/g, "\\.")}\\s*\\{([^}]*)\\}`).exec(css.replace(/\/\*[\s\S]*?\*\//g, ""))?.[1];
  expect(body, selector).toBeDefined();
  return Object.fromEntries(
    body!.split(";").map((d) => d.split(":").map((part) => part.trim())).filter(([name, value]) => name && value),
  );
}

describe("표시줄 한 줄 상자", () => {
  const box = block(read("./resourceStrip.css"), ".resource-strip .strip-metrics");
  const fontPx = Number.parseFloat(block(read("../../app/workbench.css"), ".resource-strip")["font-size"]);

  it("상자 높이가 줄 높이와 같다 — 넘친 항목의 둘째 줄은 정확히 상자 밖에서 시작한다", () => {
    expect(box["height"]).toBe(box["line-height"]);
  });

  it("줄 높이는 글자 크기에 비례하고, 줄 높이가 큰 글꼴(1.45em)보다 넉넉하다", () => {
    const match = /^([\d.]+)em$/.exec(box["line-height"]);
    expect(match, box["line-height"]).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThanOrEqual(1.6);
  });

  it("표시줄 안쪽 높이(위 테두리 1px을 뺀 값) 안에 든다", () => {
    expect(fontPx).toBe(12);
    const value = Number.parseFloat(box["line-height"]);
    expect(box["line-height"].endsWith("em") ? value * fontPx : value).toBeLessThanOrEqual(RESOURCE_STRIP_PX - 1);
  });
});
