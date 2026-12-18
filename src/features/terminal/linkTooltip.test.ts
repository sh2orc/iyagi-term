import { describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { hoveredLink } from "./linkHover";
import { showHoveredLink } from "./xtermSetup";

/** xterm의 `.xterm` 요소 대신 — 속성만 기억한다. */
function fakeTerminal() {
  const attributes = new Map<string, string>();
  return {
    attributes,
    element: {
      setAttribute: (name: string, value: string) => void attributes.set(name, value),
      removeAttribute: (name: string) => void attributes.delete(name),
    },
  };
}

describe("링크에 마우스를 올리면 실제로 열릴 주소를 툴팁으로 보인다", () => {
  it("마우스를 움직이지 않고 과거 출력으로 스크롤하면 화면 밖 링크를 메뉴와 툴팁에서 지운다", async () => {
    const terminal = new Terminal({ cols: 80, rows: 5, scrollback: 100, allowProposedApi: true });
    const term = { ...fakeTerminal(), buffer: terminal.buffer, onScroll: terminal.onScroll };
    const olderUrl = "https://example.com/older";
    const url = "https://example.com/docs";
    const write = (text: string) => new Promise<void>(resolve => terminal.write(text, resolve));
    try {
      await write(olderUrl + "\r\n" + "line\r\n".repeat(12) + url);
      showHoveredLink(term, url);
      expect(hoveredLink(term)).toBe(url);
      expect(terminal.buffer.active.viewportY).toBeGreaterThan(5);
      terminal.scrollToTop();
      expect(terminal.buffer.active.viewportY).toBe(0);
      expect(hoveredLink(term)).toBeNull();
      expect(term.attributes.has("title")).toBe(false);

      showHoveredLink(term, olderUrl);
      await write("\r\nmore output");
      expect(terminal.buffer.active.viewportY).toBe(0);
      expect(hoveredLink(term)).toBe(olderUrl);
      expect(term.attributes.get("title")).toBe(olderUrl);
      terminal.scrollToBottom();
      expect(hoveredLink(term)).toBeNull();
      expect(term.attributes.has("title")).toBe(false);
    } finally {
      terminal.dispose();
    }
  });

  it("OSC 8 링크는 보이는 글('PR #12')이 아니라 열릴 주소를 보이고, 오른쪽 클릭 메뉴용 링크도 기억한다", () => {
    const term = fakeTerminal();
    showHoveredLink(term, "https://github.com/foo/bar/pull/12");
    expect(term.attributes.get("title")).toBe("https://github.com/foo/bar/pull/12");
    expect(hoveredLink(term)).toBe("https://github.com/foo/bar/pull/12");
  });

  it("툴팁은 여는 쪽과 같은 정규화 결과다 — 닮은 글자 도메인은 punycode로, 한글 경로는 퍼센트 인코딩으로", () => {
    const term = fakeTerminal();
    // 첫 글자가 키릴 문자 а(U+0430)인 가짜 apple.com.
    showHoveredLink(term, "https://аpple.com/login");
    expect(term.attributes.get("title")).toBe("https://xn--pple-43d.com/login");
    showHoveredLink(term, "https://ko.wikipedia.org/wiki/한글");
    expect(term.attributes.get("title")).toBe("https://ko.wikipedia.org/wiki/%ED%95%9C%EA%B8%80");
  });

  it("링크를 벗어나면 툴팁과 기억한 링크를 함께 지운다", () => {
    const term = fakeTerminal();
    showHoveredLink(term, "https://example.com/docs");
    showHoveredLink(term, null);
    expect(term.attributes.has("title")).toBe(false);
    expect(hoveredLink(term)).toBeNull();
  });

  it("열지 않는 주소(http/https 밖)에는 툴팁을 달지 않는다", () => {
    const term = fakeTerminal();
    showHoveredLink(term, "https://example.com/a");
    showHoveredLink(term, "javascript:alert(1)");
    expect(term.attributes.has("title")).toBe(false);
  });

  it("요소가 아직 없는(열기 전) 터미널에서도 던지지 않는다", () => {
    expect(() => showHoveredLink({}, "https://example.com/")).not.toThrow();
    expect(() => showHoveredLink({}, null)).not.toThrow();
  });
});
