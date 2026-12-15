import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 자원 그래프(표시줄을 누르면 열리는 서랍)의 세로축: 예전에는 모든 선이 지난 5분의 최고값을 위끝으로 그려,
 * 12코어 중 2코어만 쓰는 CPU도 늘 맨 위에 붙어 꽉 찬 것처럼 보였다. CPU·RAM·디스크 여유는 전체 용량을
 * 위끝으로 그려 선 높이가 곧 사용 비율이고, 요약 줄에 그 전체를 적는다. 망 속도는 전체가 없어 최고값 기준이다.
 */

type Chart = { caption: string; summary: string; top: number; bottom: number };

/** 그래프마다 그려진 선이 차트 상자의 어디에 있는지(0 = 위끝, 1 = 아래끝). */
function charts(page: Page): Promise<Chart[]> {
  return page.evaluate(() => Array.from(document.querySelectorAll(".graph-cell")).map((cell) => {
    const svg = cell.querySelector("svg.sparkline")!.getBoundingClientRect();
    const line = cell.querySelector("svg.sparkline path")!.getBoundingClientRect();
    return {
      caption: cell.querySelector("figcaption")!.firstChild!.textContent!,
      summary: cell.querySelector("small")!.textContent!,
      top: (line.top - svg.top) / svg.height,
      bottom: (line.bottom - svg.top) / svg.height,
    };
  }));
}

test("CPU·RAM·디스크 선은 전체 용량 기준 높이에 있고 요약에 전체를 적으며, 망 속도는 최고값 기준이다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 700 });
  await prepare(page);
  // 목업 호스트: 12코어에서 1.8~3.0코어, 32 GiB 중 60~72% 사용, 디스크 512 GiB 중 180 GiB 남짓 여유.
  await expect(page.locator(".strip-segment").first()).not.toContainText("CPU —");
  await page.locator(".strip-metrics").click();
  // 값이 하나도 없는 그래프는 선 대신 "—"이다(CPU 첫 표본은 비어 있다) — 다섯 선이 모두 그려질 때까지.
  await expect(page.locator(".graph-cell path")).toHaveCount(5);

  const [cpu, ram, rx, tx, disk] = await charts(page);
  // 2~3코어/12코어는 아래 1/4 언저리다 — 예전(최고값 기준)에는 늘 위쪽 절반 안이었다.
  expect(cpu.top).toBeGreaterThan(0.6);
  expect(cpu.summary).toContain("전체 12코어");
  // 60~72% 사용: 위에서 28~40%.
  expect(ram.top).toBeGreaterThan(0.2);
  expect(ram.bottom).toBeLessThan(0.5);
  expect(ram.summary).toContain("전체 32 GiB");
  expect(disk.summary).toMatch(/전체 \d/);
  expect(disk.top).toBeGreaterThan(0.4);
  // 망 속도는 최고값이 위끝이다 — 선이 위끝에 닿고, 전체는 적지 않는다.
  for (const net of [rx, tx]) {
    expect(net.top).toBeLessThan(0.05);
    expect(net.summary).not.toContain("전체");
  }
});

test("작은 창에서 키보드로 자원 그래프를 끝까지 스크롤할 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepare(page);
  await page.locator(".strip-metrics").press("Enter");
  const grid = page.locator(".graph-grid");
  await expect(grid.locator("path")).toHaveCount(5);
  expect(await grid.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);

  await page.locator(".graph-drawer .drawer-header button").focus();
  await page.keyboard.press("Tab");
  await expect(grid).toBeFocused();
  await page.keyboard.press("End");
  await expect(grid.locator(".graph-cell").last()).toBeInViewport({ ratio: 0.99 });
});
