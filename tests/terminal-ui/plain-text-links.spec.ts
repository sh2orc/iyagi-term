import { expect, test } from "@playwright/test";
import type { Terminal } from "@xterm/xterm";

test("clicking a printed URL opens the address under that terminal cell", async ({ page }) => {
  const first = "https://example.test/한글";
  const second = "https://example.test/b";
  const third = "http://example.test/c";
  await page.goto("/");
  const local = "http://localhost:5173";
  const nested = "https://example.test/문서（개정）";
  const grid = await page.evaluate(async ({ first, second, third, local, nested }) => {
    const load = (path: string) => import(path);
    const { createDefaultTerminalFactory } = await load("/src/features/terminal/xtermSetup.ts");
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    const create = createDefaultTerminalFactory();
    await create.prepare();
    const term: Terminal = create();
    term.open(host);
    const opened: string[] = [];
    host.id = "link-test-terminal";
    host.dataset.opened = "[]";
    window.open = (url) => {
      opened.push(String(url));
      host.dataset.opened = JSON.stringify(opened);
      return null;
    };
    const text = `문서 ${first}\r\ne\u0301 ${second}  ${third}\r\n（${local}）（${nested}）\r\n〈${second}〉《${third}》`;
    await new Promise<void>(resolve => term.write(text, resolve));
    const bounds = host.querySelector(".xterm-screen")!.getBoundingClientRect();
    return { left: bounds.left, top: bounds.top, width: bounds.width / term.cols, height: bounds.height / term.rows };
  }, { first, second, third, local, nested });

  const clickCell = (x: number, y: number) =>
    page.mouse.click(grid.left + (x - 0.5) * grid.width, grid.top + (y - 0.5) * grid.height);
  const expectOpened = (...urls: string[]) => expect(page.locator("#link-test-terminal"))
    .toHaveAttribute("data-opened", JSON.stringify(urls.map(url => new URL(url).href)));
  const firstEnd = 5 + "https://example.test/".length + 4; // 문서 and 한글 each occupy four cells.
  await clickCell(10, 1);
  await expectOpened(first);
  await clickCell(5, 1);
  await clickCell(firstEnd + 1, 1);
  await expectOpened(first);
  await clickCell(firstEnd, 1);
  await clickCell(3, 2); // e + combining accent occupy one cell, followed by a space.
  await clickCell(2 + second.length + 2 + 1, 2);
  await expectOpened(first, first, second, third);
  await clickCell(2 + local.length, 3); // 전각 여는 괄호 두 칸 뒤 주소의 마지막 숫자
  await expectOpened(first, first, second, third, local);
  await clickCell(3 + local.length, 3); // 닫는 괄호
  await expectOpened(first, first, second, third, local);
  await clickCell(7 + local.length, 3); // 바로 이어지는 주소 안의 괄호는 보존한다.
  await expectOpened(first, first, second, third, local, nested);
  await clickCell(2 + second.length, 4);
  await clickCell(3 + second.length, 4); // 닫는 꺾쇠는 클릭 범위 밖이다.
  await clickCell(7 + second.length, 4);
  await expectOpened(first, first, second, third, local, nested, second, third);
});
