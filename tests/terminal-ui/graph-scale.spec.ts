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

test("좁은 창에서 긴 디스크 경로가 그래프 출처와 수치를 가리지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 610, height: 400 });
  await prepare(page);
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().setGraphDrawer(true);
  });
  const disk = page.locator(".graph-cell").last();
  await expect(disk.locator("path")).toBeAttached();
  const mount = await page.evaluate(async () => {
    const { resourceHistory } = await import("/src/features/monitor/graphRing.ts");
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const sample = useWorkbenchStore.getState().host!;
    const disk = sample.disks[0];
    const mount = "/Volumes/" + "ProjectArchive".repeat(4);
    resourceHistory.push({ ...sample, disks: [{ ...disk, mount,
      free_bytes: { ...disk.free_bytes, value: String(25 * 1024 ** 3), source: "disk.probe" },
      capacity_bytes: { ...disk.capacity_bytes, value: String(100 * 1024 ** 3) },
    }] });
    document.querySelector<HTMLInputElement>(".graph-drawer input")!.click();
    return mount;
  });
  await expect(disk.locator("figcaption")).toContainText(mount);
  await expect(disk.locator("small")).toContainText("현재 25 GiB · 최저 25 GiB · 전체 100 GiB");
  const source = disk.locator(".graph-source");
  await expect(source).toHaveAttribute("title", "disk.probe");
  expect(await disk.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await expect(source).toBeVisible();
  expect(await source.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
});

test.describe("좁은 터치 화면의 자원 그래프", () => {
  test.use({ hasTouch: true });

  test("호버 없이 디스크 측정 실패 사유를 끝까지 읽을 수 있다", async ({ page }) => {
    await prepare(page);
    await page.setViewportSize({ width: 820, height: 540 });
    await page.locator(".strip-metrics").tap();
    const grid = page.locator(".graph-grid");
    await expect(grid.locator(".graph-cell").last().locator("path")).toBeAttached();
    const reason = "디스크 여유 공간을 측정할 수 없습니다. 연결된 외장 디스크의 접근 권한을 확인하세요.";
    await page.evaluate(async reason => {
      const { resourceHistory } = await import("/src/features/monitor/graphRing.ts");
      const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
      const sample = useWorkbenchStore.getState().host!;
      resourceHistory.push({ ...sample, disks: [{ ...sample.disks[0],
        free_bytes: { value: null, source: "host", quality: "unavailable", reason },
      }] });
      document.querySelector<HTMLInputElement>(".graph-drawer input")!.click();
    }, reason);
    const source = grid.locator(".graph-source").last();
    await expect(source).toContainText(reason);
    await grid.focus();
    await page.keyboard.press("End");
    await expect(source).toBeInViewport({ ratio: 1 });
    expect(await source.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  });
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

test("좁은 창에서 Tab으로 그래프와 실시간 갱신을 오가고 Escape로 돌아온다", async ({ page }) => {
  await page.setViewportSize({ width: 610, height: 400 });
  await prepare(page);
  const trigger = page.locator(".strip-metrics");
  await trigger.press("Enter");
  const drawer = page.locator(".graph-drawer");
  const grid = drawer.locator(".graph-grid");
  await expect(grid).toBeVisible();
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(grid).toBeFocused();
  await expect(grid).toHaveRole("group");
  await expect(grid).toHaveAccessibleName("자원 그래프 스크롤 영역");
  await page.keyboard.press("Tab");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(drawer.getByRole("button")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  const live = drawer.getByRole("checkbox");
  await expect(live).toBeFocused();
  const checked = await live.isChecked();
  await page.keyboard.press("Space");
  await expect(live).toBeChecked({ checked: !checked });
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
});
