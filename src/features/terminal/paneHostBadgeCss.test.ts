/**
 * pane 머리글의 로컬 호스트 칩 규칙(paneHostBadge.css) 짝맞춤 — 브라우저 시험
 * (tests/terminal-ui/pane-host-badge-narrow.spec.ts)이 보는 모양을 여기서는 규칙의 조건으로 막는다.
 *
 *   ① `.pane-header:has(> .host-badge)`                                  머리글을 컨테이너로 둔다(규칙이 머리글 너비를 잰다)
 *   ② `.terminal-pane[data-local-host] … .host-badge`      `flex-shrink: 0` — 넓으면 통째로 보인다
 *   ③ 같은 선택자, `@container (max-width: 520px)`                        `display: none` — 좁으면 보이지 않는다
 * ①이 없으면 ③은 절대 맞지 않아 좁은 머리글에 56px짜리 칩이 통째로 남고, ②가 없으면 넓은 머리글에서 다시 잘린다.
 * 로컬 판정은 `data-local-host`를 사용하며 읽기 전용 여부와 독립적이다.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const css = read("./paneHostBadge.css");
const terminalPane = read("./TerminalPane.tsx");
const activity = read("./activity.ts");
const hostsCss = read("../hosts/hosts.css");

const LOCAL_CHIP = ".terminal-pane[data-local-host] .pane-header > .host-badge";
const CONTAINER = ".pane-header:has(> .host-badge)";

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 줄에서(@container 블록 안의 들여쓰기까지) 그대로 시작하는 `selector { … }` 전부 — 선택자 위치와 선언 본문. */
function rules(sheet: string, selector: string): Array<{ index: number; body: string }> {
  return [...sheet.matchAll(new RegExp(`^([ \\t]*)${escapeRegExp(selector)} \\{([^}]*)\\}`, "gm"))]
    .map((match) => ({ index: match.index + match[1].length, body: match[2] }));
}

/** 그 위치를 싸는 `@container (max-width: Npx)`의 N. 컨테이너 밖이면 null. */
function enclosingMaxWidth(sheet: string, index: number): number | null {
  const heads = [...sheet.slice(0, index).matchAll(/@container \(max-width: (\d+(?:\.\d+)?)px\) \{/g)];
  const last = heads[heads.length - 1];
  if (!last) return null;
  let depth = 1;
  for (const char of sheet.slice(last.index! + last[0].length, index)) {
    if (char === "{") depth += 1;
    else if (char === "}" && (depth -= 1) === 0) return null;
  }
  return Number(last[1]);
}

/** 시트의 규칙 가운데 `.host-badge`를 겨눈 선택자 전부(주석 줄은 제외). */
function chipSelectors(sheet: string): string[] {
  return [...sheet.matchAll(/^([ \t]*)([^\n{}]*\.host-badge)\s*\{/gm)].map((match) => match[2].trim());
}

describe("paneHostBadge.css — 로컬 호스트 칩은 통째로 보이거나 보이지 않는다", () => {
  it("넓은 머리글에서는 칩이 줄어들지 않는다 — 긴 제목 옆에서도 잘리지 않는다", () => {
    const [wide] = rules(css, LOCAL_CHIP);
    expect(wide, "컨테이너 밖의 로컬 칩 규칙이 없다").toBeTypeOf("object");
    expect(enclosingMaxWidth(css, wide.index)).toBeNull();
    expect(wide.body).toMatch(/flex-shrink:\s*0/);
  });

  it("머리글이 520px 이하면 칩을 숨긴다 — 기준은 머리글 자체의 너비다", () => {
    const [, narrow] = rules(css, LOCAL_CHIP);
    expect(narrow, "@container 안의 로컬 칩 규칙이 없다").toBeTypeOf("object");
    expect(enclosingMaxWidth(css, narrow.index)).toBe(520);
    expect(narrow.body).toMatch(/display:\s*none/);
    // 위 기준은 머리글이 컨테이너로 선언된 곳에서만 맞는다.
    expect(rules(css, CONTAINER)[0]?.body).toMatch(/container-type:\s*inline-size/);
  });

  it("숨거나 멈추는 것은 로컬 칩만이다 — 칩을 건드리는 선택자는 두 규칙뿐이고 둘 다 로컬 판정을 거친다", () => {
    expect(chipSelectors(css).filter((selector) => selector !== CONTAINER)).toEqual([LOCAL_CHIP, LOCAL_CHIP]);
    // 로컬 여부는 읽기 전용 여부와 독립적으로 표시한다.
    expect(terminalPane).toMatch(/data-local-host=\{normalizeHostId\(pane\.hostId\) === "local" \|\| undefined\}/);
    // 숨김은 기본 칩 규칙(hosts.css)보다 우선순위가 높다 — 파일이 읽히는 순서와 무관하게.
    expect(hostsCss).toMatch(/^\.host-badge \{/m);
    const weight = (selector: string): number => (selector.match(/\.[\w-]+|\[[^\]]+\]/g) ?? []).length;
    expect(weight(LOCAL_CHIP)).toBeGreaterThan(weight(".host-badge"));
  });

  it("칩이 그려지는 곳마다 시트가 따라온다 — activity.ts가 읽고 TerminalPane이 activity를 읽는다", () => {
    expect(activity).toMatch(/^import "\.\/paneHostBadge\.css";/m);
    expect(terminalPane).toMatch(/from "\.\/activity"/);
  });
});
