/**
 * pane 머리글 CPU·RAM 칸 규칙의 짝맞춤 — 브라우저 시험(tests/terminal-ui/pane-usage-automation-narrow.spec.ts)이
 * 보는 것을 여기서 먼저 막는다. 규칙 셋이 한 칸을 두고 얽혀 있다.
 *   ① automationBadge.css  `.pane-automation ~ .pane-usage`                          좁으면 줄인다(검토·⋯·×를 머리글 안에 남기려고)
 *   ② paneAgentBadge.css  `@container (max-width: Npx)` `.pane-agent-badge ~ .pane-usage`   좁으면 두 줄로 꺾는다
 *   ③ automationBadge.css  `@container (max-width: Npx)` `.pane-header > .pane-automation ~ .pane-usage`  둘이 겹치면 비운다
 * ③이 ①·②에 지면(우선순위) ①·②가 그대로 이기고, ③의 기준 폭이 ②와 다르면 그 사이 폭에서 ①·②만 겹친다 —
 * 어느 쪽이든 칸은 13ch 아래로 눌려 세·네 줄로 꺾인 글자 조각으로 머리글에 걸린다.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const automationBadge = read("./automationBadge.css");
const paneAgentBadge = read("../terminal/paneAgentBadge.css");

const NARROW_RULE = ".pane-header > .pane-automation ~ .pane-usage";
const SHRINK_RULE = ".pane-automation ~ .pane-usage";
const TWO_LINE_RULE = ".pane-agent-badge ~ .pane-usage";

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 줄에서(@container 블록 안의 들여쓰기까지) 그대로 시작하는 `selector { … }` — 선택자 위치와 선언 본문. 없으면 null. */
function ruleAt(css: string, selector: string): { index: number; body: string } | null {
  const match = new RegExp(`^([ \\t]*)${escapeRegExp(selector)} \\{`, "m").exec(css);
  if (!match) return null;
  const index = match.index + match[1].length;
  const open = index + selector.length + 1;
  return { index, body: css.slice(open, css.indexOf("}", open)) };
}

/** 그 규칙을 싸는 `@container (max-width: Npx)`의 N. 컨테이너 밖이면 null. */
function enclosingMaxWidth(css: string, selector: string): number | null {
  const rule = ruleAt(css, selector);
  if (!rule) return null;
  const heads = [...css.slice(0, rule.index).matchAll(/@container \(max-width: (\d+(?:\.\d+)?)px\) \{/g)];
  const last = heads[heads.length - 1];
  if (!last) return null;
  // 그 컨테이너가 규칙 앞에서 닫혔으면(여는 것보다 닫는 중괄호가 많으면) 규칙은 밖에 있다.
  let depth = 1;
  for (const char of css.slice(last.index! + last[0].length, rule.index)) {
    if (char === "{") depth += 1;
    else if (char === "}" && (depth -= 1) === 0) return null;
  }
  return Number(last[1]);
}

/** 선택자 우선순위 [id, class, type]. */
function specificity(selector: string): [number, number, number] {
  return [
    selector.split("#").length - 1,
    selector.split(".").length - 1,
    (selector.match(/(^|[\s>+~(])[a-z][\w-]*/gi) ?? []).length,
  ];
}

/** 같은 요소를 겨눈 두 규칙 중 `a`가 `b`를 이기는가 — 나중에 읽혀서가 아니라 우선순위로. */
function outranks(a: string, b: string): boolean {
  const left = specificity(a);
  const right = specificity(b);
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i];
  }
  return false;
}

describe("automationBadge.css — 좁은 머리글의 CPU·RAM 칸", () => {
  it("자동 입력 배지 옆에서 머리글이 좁으면 칸을 비우고 오른쪽 정렬만 맡긴다", () => {
    const narrow = ruleAt(automationBadge, NARROW_RULE)?.body;
    expect(narrow, "비움 규칙이 없다").toBeTypeOf("string");
    expect(narrow).toMatch(/visibility:\s*hidden/);
    // 자리를 차지하지 않되(기준 0) 남는 폭을 받아 ⋯·×를 오른쪽 끝에 둔다.
    expect(narrow).toMatch(/flex:\s*1 1 0/);
    expect(narrow).toMatch(/white-space:\s*nowrap/);
  });

  it("비움 규칙의 기준 폭은 두 줄 규칙과 같다 — 그 사이 폭에서는 축소·두 줄 규칙만 겹치면 안 된다", () => {
    const narrow = enclosingMaxWidth(automationBadge, NARROW_RULE);
    const twoLine = enclosingMaxWidth(paneAgentBadge, TWO_LINE_RULE);
    expect(narrow, "비움 규칙이 @container 안에 없다").not.toBeNull();
    expect(twoLine, "paneAgentBadge.css에서 두 줄 규칙의 기준 폭을 찾지 못했다 — 두 파일의 기준을 맞춘다").not.toBeNull();
    expect(narrow).toBe(twoLine);
    expect(ruleAt(paneAgentBadge, TWO_LINE_RULE)?.body).toMatch(/white-space:\s*normal/);
  });

  it("비움 규칙은 축소·두 줄 규칙보다 우선순위가 높다 — CSS 파일이 읽히는 순서와 무관하게", () => {
    expect(ruleAt(automationBadge, SHRINK_RULE)?.body).toMatch(/flex-shrink:\s*1/);
    expect(outranks(NARROW_RULE, SHRINK_RULE), `${NARROW_RULE}이 ${SHRINK_RULE}에 진다`).toBe(true);
    expect(outranks(NARROW_RULE, TWO_LINE_RULE), `${NARROW_RULE}이 ${TWO_LINE_RULE}에 진다`).toBe(true);
  });
});
