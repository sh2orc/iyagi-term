import { expect, it } from "vitest";
import { findUrls } from "./linkOpener";

// AI CLI가 문장 끝이나 마크다운 코드 안에 쓴 주소: 구두점·백틱까지 열면 404가 난다.
it.each([
  ["See https://github.com/sh2orc/iyagi-term.", "https://github.com/sh2orc/iyagi-term"],
  ["Docs: https://example.com/a, then", "https://example.com/a"],
  ["Done! https://example.com/z!", "https://example.com/z"],
  ["Is it https://example.com/q?", "https://example.com/q"],
  ["詳細は https://example.com/docs。", "https://example.com/docs"],
  ["打开 https://example.com/文档！", "https://example.com/文档"],
  ["確認 https://example.com/search?q=文書？", "https://example.com/search?q=文書"],
  ["Open `https://example.com/x` now", "https://example.com/x"],
])("문장 끝 구두점과 백틱은 링크에 넣지 않는다: %s", (text, url) => {
  const [found] = findUrls(text);
  expect(found.url).toBe(new URL(url).toString());
  // 밑줄·클릭 범위도 주소 끝에서 멈춘다.
  expect(text.slice(found.start, found.end)).toBe(url);
});

it.each([
  ["“https://example.com/docs”에서 확인", "https://example.com/docs"],
  ["‘http://localhost:5173’로 접속", "http://localhost:5173"],
  ["‘https://example.com/it’s’에서 확인", "https://example.com/it’s"],
  ["「https://example.com/서울」을 참고", "https://example.com/서울"],
  ["『https://example.com/a_(b)』", "https://example.com/a_(b)"],
])("인용된 주소의 클릭 범위와 열리는 주소는 닫는 따옴표 앞에서 끝난다: %s", (text, url) => {
  expect(findUrls(text)).toEqual([{ start: 1, end: 1 + url.length, url: new URL(url).toString() }]);
});

it("붙어 있는 두 인용 링크를 구분하고 경로 안의 아포스트로피는 보존한다", () => {
  const text = "“https://example.com/it’s”“https://example.org/next”";
  expect(findUrls(text).map(({ start, end }) => text.slice(start, end))).toEqual([
    "https://example.com/it’s",
    "https://example.org/next",
  ]);
});

it.each([",", ";", "|", "，", "、", "；"])("공백 없이 %s로 나열한 서버 주소를 각각 열 수 있다", separator => {
  const urls = ["http://localhost:3000", "HTTP://[::1]:8080/api", "https://example.com/문서?q=1"];
  const text = `서버: ${urls.join(separator)}.`;
  expect(findUrls(text)).toEqual(urls.map(raw => ({
    start: text.indexOf(raw),
    end: text.indexOf(raw) + raw.length,
    url: new URL(raw).toString(),
  })));
});

it.each([
  "https://example.com/a,b;c",
  "https://example.com/?urls=https://one.test,https://two.test",
  "https://example.com/#refs=a;https://two.test",
  "https://example.com/compare(a,https://two.test)",
  "https://example.com/[a,https://two.test]",
])("주소 내부의 구분자는 클릭 범위를 나누지 않는다: %s", raw => {
  expect(findUrls(raw)).toEqual([{ start: 0, end: raw.length, url: new URL(raw).toString() }]);
});

it("주소 안의 구두점·질의는 그대로 둔다", () => {
  const text = "https://example.com/a.b/c?b=1&c=2 http://localhost:5173/ https://example.com/v1.2:3";
  expect(findUrls(text).map(({ start, end }) => text.slice(start, end))).toEqual([
    "https://example.com/a.b/c?b=1&c=2",
    "http://localhost:5173/",
    "https://example.com/v1.2:3",
  ]);
});

it("URL 안의 짝이 맞는 괄호는 보존하고 바깥 닫는 괄호는 제외한다", () => {
  const text = "문서 (https://example.com/a_(b(c))). 다음 https://example.com/x)https://example.com/y";
  const matches = findUrls(text);
  expect(matches.map(({ start, end }) => text.slice(start, end))).toEqual([
    "https://example.com/a_(b(c))",
    "https://example.com/x",
    "https://example.com/y",
  ]);
  expect(matches[0].url).toBe("https://example.com/a_(b(c))");
});

it("마크다운 강조의 끝 기호는 주소와 클릭 범위에서 제외한다", () => {
  for (const [text, url] of [
    ["**https://example.com/docs**", "https://example.com/docs"],
    ["__https://example.com/docs__", "https://example.com/docs"],
    ["*https://example.com/docs*", "https://example.com/docs"],
    ["**https://example.com/docs**에서 확인", "https://example.com/docs"],
    ["**https://example.com/docs**.", "https://example.com/docs"],
  ]) {
    const [found] = findUrls(text);
    expect(found.url).toBe(new URL(url).toString());
    expect(text.slice(found.start, found.end)).toBe(url);
  }
  // 강조 표시가 아닌 주소 끝의 같은 글자는 보존한다.
  expect(findUrls("https://example.com/a*")[0].url).toBe("https://example.com/a*");
});

it("마크다운 링크와 주소 뒤 구두점은 주소에서 제외한다", () => {
  const text = "[설명](https://example.com/wiki/Foo_(bar)), (https://example.com/next).";
  expect(findUrls(text).map(({ start, end }) => text.slice(start, end))).toEqual([
    "https://example.com/wiki/Foo_(bar)",
    "https://example.com/next",
  ]);
});
