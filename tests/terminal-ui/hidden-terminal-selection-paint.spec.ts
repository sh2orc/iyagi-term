import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 숨은 탭의 터미널은 출력이 와도 보이지 않는 행을 다시 그리지 않는다. xterm은 스크롤할 때마다 선택 영역을 갱신하고
 * DOM 렌더러는 그때 모든 행을 새로 만든다 — 그리기를 멈춘 숨은 터미널에서도. 숨은 터미널 여럿이 한꺼번에 출력하면
 * 그 일이 쓰기마다 약 2 ms씩 보이는 터미널의 출력을 늦췄다. 돌아오면 최신 출력과, 글을 따라 올라간 선택 영역을 그린다.
 */

type ProbeWindow = Window & { __hiddenRows: { rows: HTMLElement; mutations: number } };

function emit(page: Page, sessionId: string, text: string): Promise<void> {
  return page.evaluate(({ sessionId, text }) => {
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(sessionId, new TextEncoder().encode(text));
  }, { sessionId, text });
}

const frames = (page: Page) => page.evaluate(() => new Promise<void>(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

test("숨은 탭의 터미널은 출력이 와도 행을 다시 그리지 않고, 돌아오면 최신 출력과 선택 영역을 그린다", async ({ page }) => {
  // DOM 렌더러: GPU 가속을 껐거나 WebGL 렌더러를 내준(5분 넘게 숨은 탭·컨텍스트 상한 밖) 터미널이 쓴다.
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { gpuRenderer: false }, version: 0 }));
  });
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const sessionId: string = await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).find((pane) => pane.sessionId).sessionId)`);

  // 화면을 넘치게 채워, 마지막 줄 뒤의 줄바꿈마다 한 줄씩 밀리게 한다.
  await emit(page, sessionId, "\x1b[2J\x1b[H" + Array.from({ length: 80 }, (_, i) => `row ${i}\r\n`).join("") + "pick-me tail");
  const rows = page.locator(".terminal-view .xterm-rows");
  const picked = rows.locator("> div", { hasText: "pick-me" });
  await expect(picked).toHaveCount(1);
  const selection = page.locator(".terminal-view .xterm-selection > div");
  await expect(async () => {
    const box = (await picked.boundingBox())!;
    await page.mouse.dblclick(box.x + 12, box.y + box.height / 2);
    await expect(selection.first()).toBeAttached({ timeout: 500 });
  }).toPass();
  const pieces = await selection.count();
  const top = () => selection.first().evaluate(node => parseFloat((node as HTMLElement).style.top));
  const rowHeight = (await picked.boundingBox())!.height;
  const topBefore = await top();

  // 숨긴 뒤에도 행을 볼 수 있게 붙잡아 두고, 그 안의 DOM 변경을 센다.
  await page.evaluate(() => {
    const probe = { rows: document.querySelector<HTMLElement>(".terminal-view .xterm-rows")!, mutations: 0 };
    new MutationObserver(records => { probe.mutations += records.length; })
      .observe(probe.rows, { childList: true, subtree: true, characterData: true });
    (window as unknown as ProbeWindow).__hiddenRows = probe;
  });
  await page.getByTestId("new-tab-button").click();
  await page.getByRole("tabpanel").getByRole("button", { name: "새 터미널", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as ProbeWindow).__hiddenRows.rows.isConnected)).toBe(false);
  // 숨김을 xterm이 알아차리고(교차 관찰) 초점을 잃으며 그린 것까지 끝난 뒤부터 센다. 입력·초점 변화 뒤 1.5초 안의
  // 출력은 새 출력으로 세지 않으므로(screenOutput.ts SETTLE_MS) 그만큼 지난 뒤에 보낸다.
  await frames(page);
  await page.waitForTimeout(1600);
  await page.evaluate(() => { (window as unknown as ProbeWindow).__hiddenRows.mutations = 0; });

  await emit(page, sessionId, Array.from({ length: 5 }, (_, i) => `\r\nhidden line ${i + 1}`).join(""));
  // 숨은 터미널의 쓰기가 끝나면 탭에 새 출력 표시가 켜진다. 선택 영역 갱신은 그다음 프레임에 온다.
  await expect(page.getByRole("tab").first().locator(".tab-unread-output")).toBeVisible();
  await frames(page);
  expect(await page.evaluate(() => (window as unknown as ProbeWindow).__hiddenRows.mutations)).toBe(0);

  await page.getByRole("tab").first().click();
  await expect(rows).toContainText("hidden line 5");
  await expect(rows).toContainText("pick-me tail");
  // 다섯 줄이 밀렸다 — 선택 영역도 고른 글을 따라 다섯 줄 위에 그려진다.
  await expect(selection).toHaveCount(pieces);
  await expect.poll(top).toBeCloseTo(topBefore - 5 * rowHeight, 0);
});
