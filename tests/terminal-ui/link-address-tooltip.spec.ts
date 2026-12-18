import { expect, test, type Page } from "@playwright/test";
import type { Terminal } from "@xterm/xterm";

/**
 * 링크에 마우스를 올리면 실제로 열릴 주소가 툴팁(`.xterm`의 title)으로 보인다. OSC 8 링크는 보이는 글("PR #12")과
 * 주소가 달라도 누르면 바로 열리는데, 예전에는 누르기 전에 갈 곳을 볼 방법이 없었다.
 */

const osc8 = (url: string, text: string) => `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;

/** 40×10 터미널에 글을 찍는다 — 칸 위로 마우스를 옮기는 함수와 툴팁을 다는 요소를 돌려준다. */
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
    await new Promise<void>(resolve => term.write(text, resolve));
    const bounds = host.querySelector(".xterm-screen")!.getBoundingClientRect();
    return { left: bounds.left, top: bounds.top, width: bounds.width / term.cols, height: bounds.height / term.rows };
  }, text);
  return {
    hoverCell: (x: number, y: number) =>
      page.mouse.move(grid.left + (x - 0.5) * grid.width, grid.top + (y - 0.5) * grid.height),
    tooltip: page.locator("#link-test-terminal .xterm"),
  };
}

test("OSC 8 링크는 보이는 글 대신 열릴 주소를 보이고, 링크를 벗어나면 지운다", async ({ page }) => {
  const { hoverCell, tooltip } = await printed(page, [
    `see ${osc8("https://github.com/foo/bar/pull/12", "PR #12")} here`, // "PR #12"는 5–10번째 칸
    `docs https://example.org/docs end`, // 글로 찍힌 URL은 6–29번째 칸
    `${osc8("file:///etc/hosts", "hosts")} file`, // 열지 않는 주소
  ].join("\r\n"));

  await hoverCell(6, 1);
  await expect(tooltip).toHaveAttribute("title", "https://github.com/foo/bar/pull/12");
  await hoverCell(13, 1); // 링크 뒤의 "here"
  await expect(tooltip).not.toHaveAttribute("title");
  // 글로 찍힌 URL도 같은 툴팁이다 — 링크에서 링크로 바로 옮겨도 새 주소로 바뀐다.
  await hoverCell(6, 1);
  await expect(tooltip).toHaveAttribute("title", "https://github.com/foo/bar/pull/12");
  await hoverCell(10, 2);
  await expect(tooltip).toHaveAttribute("title", "https://example.org/docs");
  // 열지 않는 file:// 링크에는 툴팁이 없다.
  await hoverCell(2, 3);
  await expect(tooltip).not.toHaveAttribute("title");
});

test("툴팁은 여는 쪽과 같은 주소다 — 닮은 글자 도메인은 punycode로 보이고, 터미널 밖으로 나가면 지운다", async ({ page }) => {
  // 첫 글자가 키릴 문자 а(U+0430)인 가짜 apple.com을 "apple.com"이라는 글로 보인다.
  const { hoverCell, tooltip } = await printed(page, `${osc8("https://аpple.com/login", "apple.com")} sign in`);
  await hoverCell(3, 1);
  await expect(tooltip).toHaveAttribute("title", "https://xn--pple-43d.com/login");
  await page.mouse.move(1190, 790); // 터미널 아래 빈 곳
  await expect(tooltip).not.toHaveAttribute("title");
});
