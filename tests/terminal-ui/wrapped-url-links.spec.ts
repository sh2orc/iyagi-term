import { expect, test, type Page } from "@playwright/test";
import type { Terminal } from "@xterm/xterm";

/**
 * 터미널 폭을 넘어 자동 줄바꿈된 긴 URL(`codex login`·OAuth 인증 주소 등)은 이어진 줄 전체가 한 링크다. 예전에는
 * 화면 한 줄만 봐서 첫 줄을 누르면 잘린 주소가 열렸고, 이어진 줄은 링크가 아니었다.
 */

/** 40×10 터미널에 글을 찍는다 — 칸을 누르는 함수와, 지금까지 열린 주소를 확인하는 함수를 돌려준다. */
async function printed(page: Page, text: string) {
  await page.goto("/");
  const grid = await page.evaluate(async (text) => {
    const load = (path: string) => import(path);
    const { createDefaultTerminalFactory } = await load("/src/features/terminal/xtermSetup.ts");
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    const create = createDefaultTerminalFactory();
    await create.prepare();
    const term: Terminal = create();
    term.open(host);
    term.resize(40, 10);
    host.id = "link-test-terminal";
    host.dataset.opened = "[]";
    const opened: string[] = [];
    window.open = (url) => {
      opened.push(String(url));
      host.dataset.opened = JSON.stringify(opened);
      return null;
    };
    await new Promise<void>(resolve => term.write(text, resolve));
    (window as unknown as { __linkTerm: Terminal }).__linkTerm = term;
    const bounds = host.querySelector(".xterm-screen")!.getBoundingClientRect();
    return { left: bounds.left, top: bounds.top, width: bounds.width / term.cols, height: bounds.height / term.rows };
  }, text);
  return {
    clickCell: (x: number, y: number) =>
      page.mouse.click(grid.left + (x - 0.5) * grid.width, grid.top + (y - 0.5) * grid.height),
    opened: (...urls: string[]) => expect(page.locator("#link-test-terminal"))
      .toHaveAttribute("data-opened", JSON.stringify(urls.map(url => new URL(url).href))),
    /** 폭을 바꾼다 — xterm이 줄을 다시 나눈다(칸 크기·왼쪽 위는 그대로). */
    resize: (cols: number) => page.evaluate((cols) => (window as unknown as { __linkTerm: Terminal }).__linkTerm.resize(cols, 10), cols),
  };
}

test("자동 줄바꿈된 긴 URL은 어느 줄을 눌러도 전체 주소로 열린다", async ({ page }) => {
  const long = "https://auth.example.test/oauth/authorize?client_id=app_123&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fcb&state=END";
  const next = "https://example.test/next";
  // "열기: "는 6칸(넓은 글자 둘) — URL은 7번째 칸에서 시작해 40칸 폭에서 네 줄에 걸친다. 다음 URL은 새 줄이다.
  const { clickCell, opened } = await printed(page, `열기: ${long}\r\n${next} 끝`);
  const lastCell = (6 + long.length) - 3 * 40; // URL 마지막 글자의 칸(넷째 줄)

  await clickCell(10, 1); // 첫 줄
  await opened(long);
  await clickCell(20, 2); // 이어진 줄
  await clickCell(lastCell, 4); // 마지막 줄의 끝 글자
  await opened(long, long, long);
  // URL 앞(넓은 글자)·URL 뒤의 빈 칸은 링크가 아니고, 새 줄의 URL은 따로다.
  await clickCell(3, 1);
  await clickCell(lastCell + 2, 4);
  await clickCell(5, 5);
  await opened(long, long, long, next);
});

test("줄 끝 한 칸에 들어가지 못해 넘어간 넓은 글자가 남긴 빈 칸은 URL을 끊지 않고, 진짜 공백은 끊는다", async ({ page }) => {
  // 모두 "열기: "(6칸) 뒤에서 시작한다. 40칸 폭.
  // A: ASCII 33자 → 39번째 칸까지. "한"(2칸)은 40번째 한 칸에 못 들어가 다음 줄로 — 40번째 칸은 빈 칸으로 남는다.
  const spilled = "https://ko.example.test/wiki/abcd한글문서?x=1";
  // B: ASCII 32자 → "한"이 39–40번째 칸에 꼭 맞고, "글"부터 다음 줄이다.
  const fitted = "https://ko.example.test/wiki/abc한글문서?x=2";
  // C: URL이 39번째 칸에서 끝나고 40번째 칸에 진짜 공백 — 이어진 다음 줄의 글은 URL이 아니다.
  const spaced = "https://plain.example.test/x/abcd";
  const { clickCell, opened } = await printed(page, `열기: ${spilled}\r\n열기: ${fitted}\r\n열기: ${spaced} tail-text`);

  await clickCell(10, 1); // A 첫 줄
  await clickCell(1, 2); // A 다음 줄 맨 앞의 "한"
  await clickCell(10, 2); // A의 "?x=1"
  await opened(spilled, spilled, spilled);
  await clickCell(10, 3); // B 첫 줄
  await clickCell(39, 3); // B의 줄 끝 "한"
  await clickCell(1, 4); // B 다음 줄 맨 앞의 "글"
  await opened(spilled, spilled, spilled, fitted, fitted, fitted);
  await clickCell(10, 5); // C
  await clickCell(3, 6); // C 다음 줄의 "tail-text"는 링크가 아니다
  await opened(spilled, spilled, spilled, fitted, fitted, fitted, spaced);
});

test("폭을 바꿔 다시 나눈 줄에서 넘어간 넓은 글자가 남긴 빈 칸도 URL을 끊지 않는다", async ({ page }) => {
  // 40칸에서는 "한"이 39–40번째 칸에 꼭 맞는다. 39칸으로 줄이면 "한"이 마지막(39번째) 한 칸에서 시작해 다음 줄로 넘어간다.
  // 커서는 다음 줄(프롬프트)에 둔다 — xterm은 커서가 있는 줄은 다시 나누지 않는다.
  const url = "https://ko.example.test/wiki/abc한글문서?x=3";
  const { clickCell, opened, resize } = await printed(page, `열기: ${url}\r\n$ `);
  await resize(39);
  await clickCell(10, 1);
  await clickCell(1, 2); // 다음 줄 맨 앞의 "한"
  await opened(url, url);
});
