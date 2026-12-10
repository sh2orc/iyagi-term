import { expect, it } from "vitest";
import { findUrls } from "./linkOpener";

// AI CLI가 문장 끝이나 마크다운 코드 안에 쓴 주소: 구두점·백틱까지 열면 404가 난다.
it.each([
  ["See https://github.com/sh2orc/iyagi-term.", "https://github.com/sh2orc/iyagi-term"],
  ["Docs: https://example.com/a, then", "https://example.com/a"],
  ["Done! https://example.com/z!", "https://example.com/z"],
  ["Is it https://example.com/q?", "https://example.com/q"],
  ["Open `https://example.com/x` now", "https://example.com/x"],
])("문장 끝 구두점과 백틱은 링크에 넣지 않는다: %s", (text, url) => {
  const [found] = findUrls(text);
  expect(found.url).toBe(new URL(url).toString());
  // 밑줄·클릭 범위도 주소 끝에서 멈춘다.
  expect(text.slice(found.start, found.end)).toBe(url);
});

it("주소 안의 구두점·질의는 그대로 둔다", () => {
  const text = "https://example.com/a.b/c?b=1&c=2 http://localhost:5173/ https://example.com/v1.2:3";
  expect(findUrls(text).map(({ start, end }) => text.slice(start, end))).toEqual([
    "https://example.com/a.b/c?b=1&c=2",
    "http://localhost:5173/",
    "https://example.com/v1.2:3",
  ]);
});
