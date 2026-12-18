import { expect, test } from "@playwright/test";
import type { Terminal } from "@xterm/xterm";

/**
 * 우리말은 주소 뒤에 조사를 띄어 쓰지 않는다("http://localhost:3000에서 확인하세요"). 예전에는 조사까지 주소로 읽어서, 포트 뒤에
 * 붙으면 링크가 되지 않았고 경로 뒤에 붙으면 없는 페이지가 열렸다. 이제 조사 앞까지만 링크다. 주소에 든 한글은 그대로 열린다.
 */
test("조사를 붙여 쓴 주소는 조사 앞까지만 링크가 된다", async ({ page }) => {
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
    host.id = "link-test-terminal";
    host.dataset.opened = "[]";
    const opened: string[] = [];
    window.open = (url) => {
      opened.push(String(url));
      host.dataset.opened = JSON.stringify(opened);
      return null;
    };
    await new Promise<void>((resolve) => term.write(text, resolve));
    const bounds = host.querySelector(".xterm-screen")!.getBoundingClientRect();
    return { left: bounds.left, top: bounds.top, width: bounds.width / term.cols, height: bounds.height / term.rows };
  }, [
    "http://localhost:3000에서 확인하세요", // 주소는 1–21번째 칸, "에"는 22–23번째 칸
    "https://example.test/repo를 여세요", // 주소는 1–25번째 칸, "를"은 26–27번째 칸
    "https://example.test/wiki/서울 문서", // "서울"은 27–30번째 칸
  ].join("\r\n"));

  const at = (x: number, y: number) => [grid.left + (x - 0.5) * grid.width, grid.top + (y - 0.5) * grid.height] as const;
  const opened = (...urls: string[]) => expect(page.locator("#link-test-terminal")).toHaveAttribute("data-opened", JSON.stringify(urls));
  const tooltip = page.locator("#link-test-terminal .xterm");

  // 주소의 마지막 글자까지 눌린다. 툴팁도 조사 없는 주소다.
  await page.mouse.move(...at(21, 1));
  await expect(tooltip).toHaveAttribute("title", "http://localhost:3000/");
  await page.mouse.click(...at(21, 1));
  await opened("http://localhost:3000/");
  await page.mouse.click(...at(25, 2));
  await opened("http://localhost:3000/", "https://example.test/repo");

  // 조사는 링크가 아니다.
  await page.mouse.move(...at(22, 1));
  await expect(tooltip).not.toHaveAttribute("title");
  await page.mouse.click(...at(22, 1));
  await page.mouse.click(...at(26, 2));

  // 경로에 든 한글은 끝 글자까지 주소다.
  await page.mouse.click(...at(30, 3));
  await opened("http://localhost:3000/", "https://example.test/repo", new URL("https://example.test/wiki/서울").href);
});
