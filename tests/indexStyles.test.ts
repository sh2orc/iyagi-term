/**
 * 배포 앱의 CSP. index.html에 인라인 스타일 블록이 있으면 Tauri가 style-src에 nonce를 넣고, 그러면 'unsafe-inline'이
 * 무시되어 xterm이 실행 중에 만드는 스타일(스크롤 막대 색 등)이 막힌다. 개발 서버와 브라우저 시험에서는 드러나지 않는다.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const read = (path: string) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");
const html = read("index.html").replace(/<!--[\s\S]*?-->/g, "");

it("index.html은 인라인 스타일 블록 없이 내장 글꼴을 별도 파일에서 불러온다", () => {
  expect(html).not.toMatch(/<style\b/i);
  const href = /<link rel="stylesheet" href="\/(fonts\/[^"]+\.css)"/.exec(html)?.[1];
  expect(href).toBeDefined();
  const css = read(`public/${href}`);
  expect([...css.matchAll(/font-weight:\s*(\d+)/g)].map(match => match[1])).toEqual(["400", "700"]);
  expect(css).not.toMatch(/@media/);
});
