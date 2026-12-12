import { expect, it } from "vitest";
import { findUrls } from "./linkOpener";

// 우리말은 주소 뒤에 조사를 띄어 쓰지 않는다. 조사까지 주소로 읽으면 "localhost:3000에서"는 링크가 되지 않고,
// "example.com에서"는 없는 도메인으로, "…/repo를"은 404로 열렸다.
it.each([
  ["http://localhost:3000에서 확인하세요", "http://localhost:3000"],
  ["http://localhost:3000번 포트", "http://localhost:3000"],
  ["http://localhost:5173/에서 확인", "http://localhost:5173/"],
  ["http://localhost:5173/로 접속", "http://localhost:5173/"],
  ["http://[::1]:8080으로 접속", "http://[::1]:8080"],
  ["주소는 https://example.com입니다.", "https://example.com"],
  ["https://한글.kr를 여세요", "https://한글.kr"],
  ["https://github.com/foo/bar를 여세요", "https://github.com/foo/bar"],
  ["https://example.com/a.html에서는, 아래처럼", "https://example.com/a.html"],
  ["https://example.com/?id=3은", "https://example.com/?id=3"],
  ["https://example.com/wiki/Foo_(bar)에 있다", "https://example.com/wiki/Foo_(bar)"],
  ["(https://example.com/a라는 주소)", "https://example.com/a"],
])("주소에 이어 쓴 조사는 링크에 넣지 않는다: %s", (text, url) => {
  const [found] = findUrls(text);
  expect(found.url).toBe(new URL(url).toString());
  // 밑줄·클릭 범위도 조사 앞에서 멈춘다.
  expect(text.slice(found.start, found.end)).toBe(url);
});

// 주소 안의 한글은 그대로 둔다. "도로"처럼 조사 글자로만 된 이름도 있다.
it.each([
  "https://ko.wikipedia.org/wiki/서울",
  "https://ko.wikipedia.org/wiki/이",
  "https://ko.wikipedia.org/wiki/도로",
  "https://example.com/도로",
  "https://example.com/2024년",
  "https://example.com/K팝",
  "https://example.com/?q=이",
  "https://example.com/한글/문서.pdf",
  "https://한글.한국",
])("주소에 든 한글은 자르지 않는다: %s", (url) => {
  expect(findUrls(`${url} 참고`)).toEqual([{ start: 0, end: url.length, url: new URL(url).toString() }]);
});
