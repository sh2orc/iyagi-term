import { expect, test } from "@playwright/test";
import { prepare } from "./helpers";

test.beforeEach(async ({ page }) => {
  const shell = page.getByRole("dialog").filter({ hasText: "시작 터미널 선택" });
  await page.addLocatorHandler(shell, () => shell.getByRole("button", { name: "취소" }).click());
});

test("두 작업의 상태 변경이 실패하면 재시도 버튼 이름으로 대상을 구별하고 같은 행으로 복귀한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    for (const title of ["인증 정책", "배포 준비"]) {
      await daemon.stageForAcceptance(await daemon.seedMission({ title }));
    }
    const path = "/src/features/daemon/client.ts";
    const { RpcClientError } = await import(path);
    daemon.client.missionControl = async () => { throw new RpcClientError("STORAGE_UNAVAILABLE", "retry"); };
  });
  await page.getByTestId("mission-list-button").click();
  const list = page.getByTestId("mission-list");
  for (const title of ["인증 정책", "배포 준비"]) {
    const row = list.getByTestId("mission-list-row").filter({ hasText: title });
    await row.getByTestId("mission-list-toggle").press("Enter");
    await expect(row.locator('[data-action="retry"]')).toBeVisible();
  }
  await expect(list.locator('[data-action="retry"]')).toHaveCount(2);
  for (const title of ["인증 정책", "배포 준비"]) {
    const retry = list.getByRole("button", { name: new RegExp(`다시 시도.*${title}`) });
    await expect(retry).toHaveCount(1);
    await retry.press("Enter");
    await expect(list.locator(".mission-list-open").filter({ hasText: title })).toBeFocused();
  }
});

test("긴 목록 검색에서 숨긴 작업을 건너뛰고 초기화할 때 기존 행과 순서를 복원한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    for (let i = 0; i < 240; i++) await daemon.seedMission({ title: "검색 작업 " + String(i).padStart(3, "0") });
  });
  await page.getByTestId("mission-list-button").click();
  const dialog = page.getByTestId("mission-list");
  const search = dialog.getByRole("searchbox");
  const buttons = dialog.locator(".mission-list-open");
  await expect(buttons).toHaveCount(240);
  const titles = dialog.locator(".mission-list-title");
  const original = await titles.allTextContents();
  const first = await buttons.first().elementHandle();
  const lastTitle = original[original.length - 1];
  await search.fill("일치하지 않는 검색어");
  await expect(dialog.getByRole("status")).toBeVisible();
  await search.press("ArrowDown");
  await expect(search).toBeFocused();
  await search.fill(lastTitle);
  await search.press("ArrowDown");
  await expect(dialog.locator(".mission-list-open:focus .mission-list-title")).toHaveText(lastTitle);
  await page.keyboard.press("ArrowUp");
  await expect(search).toBeFocused();
  await search.fill("");
  await expect(buttons).toHaveCount(240);
  expect(await titles.allTextContents()).toEqual(original);
  expect(await first.evaluate(node => node.isConnected)).toBe(true);
});

test("320×667에서 검색·필터 후 다음 조회 페이지로 이동해도 초점이 보인다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    await daemon.seedMission({ agents: 1 });
    const { client } = daemon;
    const [sample] = (await client.missionList({ archived: false, cursor: null, limit: 1 })).items;
    const items = Array.from({ length: 137 }, (_, i) => ({
      ...sample, id: String(i), title: (i % 5 === 3 ? "로그인 " : "결제 ") + i,
      repository_path: "/work/app", updated_at: new Date(1750000000000 - i * 60000).toISOString(),
      ...(i % 7 === 3 ? { state: "completed" as const, phase: "done" as const } : {}),
    }));
    client.missionList = async ({ cursor, limit }) => {
      const start = Number(cursor);
      const end = start + limit;
      return { items: items.slice(start, end), next_cursor: end < items.length ? String(end) : null };
    };
  });
  await page.getByTestId("mission-list-button").press("Enter");
  await page.setViewportSize({ width: 320, height: 667 });
  const list = page.getByTestId("mission-list");
  await expect(list.locator(".mission-list-row")).toHaveCount(137);
  const search = list.getByRole("searchbox");
  await search.focus();
  await page.keyboard.insertText("결제");
  const active = list.getByTestId("mission-list-filter-active");
  await active.press("Enter");
  await expect(list.getByRole("status")).toContainText("검색 결과 94개");
  await search.press("ArrowDown");
  const modal = page.getByRole("dialog", { name: "AI 작업 목록" });
  const scrollPage = async (key: "PageDown" | "PageUp") => {
    const before = await modal.evaluate(el => el.scrollTop);
    // 바쁜 기계의 Chromium은 키보드 스크롤을 움직이지 않은 채 끝내기도 한다. 그때는 다시 누른다.
    await expect(async () => {
      await page.keyboard.press(key);
      await expect.poll(() => modal.evaluate(el => el.scrollTop), { timeout: 1000 }).not.toBe(before);
    }).toPass();
    // WebKit은 키보드 스크롤 애니메이션 도중에도 scrollend를 여러 번 보낸다.
    return modal.evaluate((el, start) => new Promise<number>(resolve => {
      let last = start, stable = 0;
      function frame() {
        stable = el.scrollTop !== start && el.scrollTop === last ? stable + 1 : 0;
        last = el.scrollTop;
        if (stable >= 3) resolve(last);
        else requestAnimationFrame(frame);
      }
      frame();
    }), before);
  };
  const start = await modal.evaluate(el => el.scrollTop);
  const down = await scrollPage("PageDown");
  expect(down).toBeGreaterThan(start);
  expect(await scrollPage("PageUp")).toBeLessThan(down);
  await page.keyboard.press("Home");
  const focused = list.locator(".mission-list-open:focus");
  for (let i = 1; i <= 50; i++) {
    if (i % 5 === 3 || i % 7 === 3) continue;
    await page.keyboard.press("ArrowDown");
    if (i >= 49) {
      await expect(focused.locator(".mission-list-title")).toHaveText("결제 " + i);
      // 화면 밖 행의 임시 높이가 실제 높이로 바뀌기 전에 통과하지 않도록 한다.
      await page.evaluate(() => new Promise<void>(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(focused).toBeInViewport({ ratio: 0.99 });
    }
  }
  await expect(search).toHaveValue("결제");
  await expect(active).toHaveAttribute("aria-pressed", "true");
});

test("3,000건 첫 화면에서 빠르게 스크롤한 위치를 유지하고 마지막 작업까지 탐색한다", async ({ page }) => {
  await prepare(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    await daemon.seedMission({ agents: 1 });
    const { client } = daemon;
    const [sample] = (await client.missionList({ archived: false, cursor: null, limit: 1 })).items;
    const items = Array.from({ length: 3000 }, (_, i) => ({
      ...sample, id: String(i).padStart(4, "0"), title: "작업 " + (2999 - i),
    }));
    client.missionList = async ({ cursor, limit }) => {
      const start = Number(cursor);
      const end = start + limit;
      return { items: items.slice(start, end), next_cursor: end < items.length ? String(end) : null };
    };
  });

  // 첫 화면과 전체 목록 사이에서 스크롤하도록 다음 프레임을 제어한다.
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  await page.getByTestId("mission-list-button").evaluate((button: HTMLElement) => button.click());
  const dialog = page.getByTestId("mission-list");
  const rows = dialog.locator(".mission-list-open");
  await expect(dialog.locator("[data-preview]")).toHaveCount(1);
  const group = dialog.getByRole("list", { name: "진행 중 3000" });
  const status = dialog.getByRole("status");
  await expect(group).toHaveAttribute("aria-busy", "true");
  await expect(status).toHaveText("검색 결과 3000개 중 14개 표시. 나머지 작업을 불러오는 중…");
  const modal = page.getByRole("dialog", { name: "AI 작업 목록" });
  const box = (await modal.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  for (let i = 0; i < 3; i++) await page.mouse.wheel(0, 1400);
  await expect.poll(() => modal.evaluate(el => el.scrollTop)).toBeGreaterThan(4000);
  // 전체 목록을 붙이기 전에도 이동한 위치에서 작업을 열 수 있어야 한다.
  await page.clock.runFor(16);
  await expect.poll(() => page.evaluate(({ x, y }) =>
    [y, y + 10].some(top => document.elementFromPoint(x, top)?.closest(".mission-list-open")),
  { x, y })).toBe(true);
  await expect(dialog.locator("[data-preview]")).toHaveCount(1);
  expect(await rows.count()).toBeLessThan(3000);
  await expect(status).toHaveText("검색 결과 3000개 중 250개 표시. 나머지 작업을 불러오는 중…");
  await expect(group.getByRole("listitem")).toHaveCount(250);
  // 이미 표시한 행 사이의 이동은 다음 프레임의 렌더링을 앞당기지 않는다.
  await rows.nth(90).focus();
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(91)).toBeFocused();
  expect(await rows.count()).toBe(250);
  // 스크롤 위치의 버튼은 조작할 수 있지만 화면 밖 행의 내부 배치는 미룰 수 있어야 한다.
  expect(await group.getByRole("listitem").last().evaluate(row => getComputedStyle(row).contentVisibility)).toBe("auto");
  await page.clock.resume();
  await expect(rows).toHaveCount(3000);
  await expect(dialog.getByRole("list")).toHaveCount(1);
  await expect(group).toHaveAttribute("aria-busy", "false");
  await expect(status).toHaveText("검색 결과 3000개");
  await expect.poll(() => modal.evaluate(el => el.scrollTop)).toBeGreaterThan(4000);
  await expect.poll(() => page.evaluate(({ x, y }) =>
    [y, y + 10].some(top => document.elementFromPoint(x, top)?.closest(".mission-list-row")),
  { x, y })).toBe(true);
  // selectOption은 화면 밖의 컨트롤로 스크롤하므로 현재 위치에서 change만 보낸다.
  const offset = await modal.evaluate(el => el.scrollTop);
  const sort = dialog.getByRole("combobox", { name: "그룹 내 정렬" });
  for (const order of ["title", "updated"]) {
    await sort.evaluate((el: HTMLSelectElement, value) => {
      el.value = value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }, order);
    const items = group.getByRole("listitem");
    await expect(items).toHaveCount(3000);
    const ids = await items.evaluateAll(nodes => nodes.map(node => Number(node.getAttribute("data-mission-id"))));
    expect(ids).toEqual(Array.from({ length: 3000 }, (_, i) => order === "title" ? 2999 - i : i));
    expect(await modal.evaluate(el => el.scrollTop)).toBe(offset);
  }
  // Chromium에서 수천 개의 네이티브 목록 항목을 재배치하면 스타일 재계산 비용이 급증한다.
  expect(await group.locator("li").count()).toBe(0);
  const search = dialog.getByRole("searchbox");
  await search.fill("작업 2999");
  await expect(dialog.getByRole("listitem")).toHaveCount(1);
  await search.press("Escape");
  await expect(search).toBeFocused();
  await expect(status).toHaveText("검색 결과 3000개");
  await expect(group.getByRole("listitem")).toHaveCount(3000);
  await search.press("ArrowDown");
  await expect(rows.first()).toBeFocused();
  await page.mouse.wheel(0, 200000);
  await expect(rows.last()).toBeInViewport();
  await dialog.getByRole("searchbox").focus();
  await page.keyboard.press("ArrowDown");
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(rows.last()).toBeFocused();
  await expect(rows.last()).toBeInViewport();
  await page.keyboard.press("ArrowUp");
  await expect(rows.nth(2998)).toBeFocused();
  await page.keyboard.press("Home");
  await expect(rows.first()).toBeFocused();
  await expect(rows.first()).toBeInViewport();
});

test("긴 목록은 화면 밖 행의 렌더링을 미루고 키보드로 마지막 작업까지 연다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    for (let i = 0; i < 240; i++) {
      await daemon.seedMission({ title: "검토 작업 " + String(i).padStart(3, "0") });
    }
  });
  await page.getByTestId("mission-list-button").click();
  const dialog = page.getByTestId("mission-list");
  const buttons = dialog.locator(".mission-list-open");
  await expect(buttons).toHaveCount(240);
  await expect(buttons.first()).toBeInViewport();
  const blocks = dialog.locator(".mission-list-rows");
  expect(await blocks.evaluateAll(([first, second]) =>
    second.getBoundingClientRect().top - first.getBoundingClientRect().bottom)).toBe(4);
  await expect(blocks.first()).toHaveCSS("content-visibility", "visible");
  await expect(blocks.nth(1)).toHaveCSS("content-visibility", "visible");
  await expect(blocks.nth(2)).toHaveCSS("content-visibility", "auto");
  const last = buttons.last();
  await expect.poll(() => last.evaluate(el => el.checkVisibility({ contentVisibilityAuto: true }))).toBe(false);
  // 화면 밖의 완전한 25행 묶음은 행 자체의 레이아웃도 미룬다.
  const distantRow = dialog.locator(".mission-list-row").nth(200);
  await expect.poll(() => distantRow.evaluate(el => el.checkVisibility({ contentVisibilityAuto: true }))).toBe(false);
  await buttons.nth(199).focus();
  await page.keyboard.press("ArrowDown");
  await expect(buttons.nth(200)).toBeFocused();
  await expect(buttons.nth(200)).toBeInViewport();
  await buttons.nth(238).focus();
  await page.keyboard.press("ArrowDown");
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport();
  const title = await last.locator(".mission-list-title").innerText();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("mission-page").getByRole("heading", { name: title })).toBeVisible();
});

test("Home과 End는 검색창의 기본 동작을 유지하고 결과에서는 일치하는 첫 작업과 마지막 작업으로 이동한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    for (let i = 0; i < 160; i++) {
      await daemon.seedMission({ title: (i >= 30 && i < 130 ? "검토 대상 " : "기타 ") + i });
    }
  });
  await page.getByTestId("mission-list-button").click();
  const dialog = page.getByTestId("mission-list");
  const search = dialog.getByRole("searchbox");
  await search.fill("검토 대상");
  const matches = dialog.getByRole("button", { name: /^검토 대상/ });
  await expect(matches).toHaveCount(100);
  // 검색창의 기본 키 동작은 운영체제마다 다르다.
  for (const key of ["Home", "End"]) {
    expect(await search.evaluate((input, key) =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })), key)).toBe(true);
  }
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(matches.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(matches.last()).toBeFocused();
  await expect(matches.last()).toBeInViewport();
  await page.keyboard.press("Home");
  await expect(matches.first()).toBeFocused();
  await expect(matches.first()).toBeInViewport();
});

test("AI 작업 목록에서 검색한 작업을 키보드로 찾아 연다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    await daemon.seedMission({ title: "인증 정책" });
    await daemon.seedMission({ title: "배포 준비" });
  });
  await page.getByTestId("mission-list-button").click();
  const dialog = page.getByRole("dialog", { name: "AI 작업 목록" });
  const search = dialog.getByRole("searchbox");
  await expect(search).toBeFocused();
  await search.fill("인증");
  await search.press("ArrowDown");
  const result = dialog.getByRole("button", { name: /^인증 정책/ });
  await expect(result).toBeFocused();
  // content-visibility가 적용된 행은 안쪽 경계 밖의 초점 링을 잘라낸다.
  const ring = await result.evaluate(button => {
    const row = button.closest<HTMLElement>(".mission-list-row")!;
    const bounds = row.getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    const style = getComputedStyle(button);
    const width = parseFloat(style.outlineWidth);
    const extent = width + parseFloat(style.outlineOffset);
    const space = Math.min(rect.left - bounds.left - row.clientLeft, rect.top - bounds.top - row.clientTop,
      bounds.left + row.clientLeft + row.clientWidth - rect.right,
      bounds.top + row.clientTop + row.clientHeight - rect.bottom);
    return { width, clipped: getComputedStyle(row).contentVisibility === "auto" && extent > space + 0.5 };
  });
  expect(ring.width).toBeGreaterThan(0);
  expect(ring.clipped).toBe(false);
  await page.keyboard.press("ArrowUp");
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("mission-page").getByRole("heading", { name: "인증 정책" })).toBeVisible();
});

for (const moveToFilter of [false, true]) {
  test(`실시간 갱신으로 마지막 진행 중 행이 사라지면 ${moveToFilter ? "필터 초점을 유지한다" : "검색창으로 돌아간다"}`, async ({ page }) => {
    await prepare(page);
    const id = await page.evaluate(async () => {
      const daemon = window.__mockDaemon!;
      daemon.reset();
      return daemon.seedMission({ title: "결제 검토" });
    });
    await page.getByTestId("mission-list-button").click();
    const list = page.getByTestId("mission-list");
    const search = list.getByRole("searchbox");
    const active = list.getByTestId("mission-list-filter-active");
    await active.press("Enter");
    await search.fill("결제");
    const row = list.getByTestId("mission-list-row");
    await expect(row).toBeVisible();
    await search.press("ArrowDown");
    await expect(row.locator(".mission-list-open")).toBeFocused();
    if (moveToFilter) {
      await page.keyboard.press("Shift+Tab");
      await expect(list.getByTestId("mission-list-filter-archived")).toBeFocused();
    }

    await page.evaluate(id => window.__mockDaemon!.stageForAcceptance(id), id);
    await expect(row).toHaveCount(0);
    await expect(search).toHaveValue("결제");
    await expect(active).toHaveAttribute("aria-pressed", "true");
    await expect(search).toHaveAccessibleDescription(/진행 중 · 결제 · 조건에 맞는 AI 작업이 없습니다/);
    await expect(moveToFilter ? list.getByTestId("mission-list-filter-archived") : search).toBeFocused();
  });
}

test("검색한 작업이 다른 상태 그룹으로 이동해도 같은 행에서 키보드 탐색을 이어간다", async ({ page }) => {
  await prepare(page);
  const id = await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    return daemon.seedMission({ title: "결제 검토" });
  });
  await page.getByTestId("mission-list-button").click();
  const list = page.getByTestId("mission-list");
  const search = list.getByRole("searchbox");
  await search.fill("결제");
  const action = list.locator(".mission-list-open");
  await expect(action).toHaveCount(1);
  await search.press("ArrowDown");
  await expect(action).toBeFocused();
  await page.evaluate(id => window.__mockDaemon!.stageForAcceptance(id), id);
  await expect(list.getByTestId("mission-list-group-acceptance")).toContainText("결제 검토");
  await expect(action).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("ArrowUp");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("결제");
});

test("빈 검색 결과에서도 Tab으로 필터를 오가고 검색 초기화 뒤 작업을 연다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    await daemon.seedMission({ title: "검토 대상" });
  });
  await page.getByTestId("mission-list-button").click();
  const dialog = page.getByTestId("mission-list");
  const search = dialog.getByRole("searchbox");
  const result = dialog.locator(".mission-list-open");
  await expect(result).toHaveCount(1);
  await search.fill("없는 작업");
  await expect(dialog.getByRole("status")).toBeVisible();
  await search.press("ArrowDown");
  await expect(search).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByTestId("mission-list-filter-all")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  for (const id of ["all", "decision", "acceptance", "active", "finished", "archived"]) {
    await page.keyboard.press("Tab");
    await expect(dialog.getByTestId("mission-list-filter-" + id)).toBeFocused();
  }
  await page.keyboard.press("Tab");
  await expect(result).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("mission-page").getByRole("heading", { name: "검토 대상" })).toBeVisible();
});

test("320×667에서 목록을 역방향으로 탐색해도 상태 필터의 초점 링이 잘리지 않는다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    for (let i = 0; i < 5; i++) {
      await daemon.stageForAcceptance(await daemon.seedMission({ title: "작업 " + i }));
    }
  });
  await page.getByTestId("mission-list-button").click();
  const list = page.getByTestId("mission-list");
  await expect(list.locator(".mission-list-toggle")).toHaveCount(5);
  await page.setViewportSize({ width: 320, height: 667 });
  const search = list.getByRole("searchbox");
  await expect(search).toBeFocused();
  const filters = await list.locator(".mission-list-filter").all();
  const order = [
    ...filters,
    ...(await list.locator(".mission-list-open, .mission-list-toggle").all()),
    list.locator(".modal-actions button"), list.getByTestId("toggle-fleet"),
    list.getByTestId("mission-list-new"),
    list.getByRole("combobox"),
  ];
  for (const key of ["Tab", "Shift+Tab"]) {
    const sequence = key === "Tab" ? order : [...order].reverse();
    for (const target of [...sequence, search]) {
      await page.keyboard.press(key);
      await expect(target).toBeFocused();
      if (!filters.includes(target)) continue;
      const gap = await target.evaluate(el => {
        const modal = el.closest<HTMLElement>(".modal")!;
        const top = modal.getBoundingClientRect().top + modal.clientTop;
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (!el.matches(":focus-visible") || style.outlineStyle === "none") return -Infinity;
        const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
        return Math.min(rect.top - top, top + modal.clientHeight - rect.bottom) - ring;
      });
      expect(gap).toBeGreaterThanOrEqual(-0.5);
    }
  }
});

test("통합 관제 카드 경계와 상태별 수치는 두 테마에서 패널과 구분된다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    await daemon.seedMission({ title: "실행 현황" });
  });
  await page.getByTestId("mission-list-button").press("Enter");
  await page.getByTestId("toggle-fleet").press("Enter");
  const card = page.locator(".mission-fleet-grid .mission-list-open");
  await expect(card.locator(".mission-fleet-lanes > span")).toHaveCount(4);
  for (const theme of ["dark", "light"]) {
    const ratios = await card.evaluate((button, theme) => {
      document.documentElement.dataset.theme = theme;
      const ctx = document.createElement("canvas").getContext("2d")!;
      const panel = getComputedStyle(button.closest(".mission-fleet-page")!).backgroundColor;
      function luminance(color: string) {
        for (const layer of [panel, color]) {
          ctx.fillStyle = layer;
          ctx.fillRect(0, 0, 1, 1);
        }
        const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, channel => {
          const v = channel / 255;
          return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      const bg = luminance(panel);
      function contrast(color: string) {
        const fg = luminance(color);
        return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      }
      const text = button.querySelectorAll(".mission-fleet-lanes span, .mission-fleet-lanes b, [data-execution-status] strong");
      return {
        edge: contrast(getComputedStyle(button).borderTopColor),
        text: Math.min(...Array.from(text, el => contrast(getComputedStyle(el).color))),
      };
    }, theme);
    expect.soft(ratios.edge, theme).toBeGreaterThanOrEqual(3);
    expect.soft(ratios.text, theme).toBeGreaterThanOrEqual(4.5);
  }
});

for (const viewport of [{ width: 320, height: 667 }, { width: 768, height: 1024 }, { width: 1024, height: 768 }]) {
  test(`${viewport.width}px 통합 관제에서 긴 카드 제목을 구분하고 키보드로 다음 페이지의 작업을 연다`, async ({ page }) => {
    await prepare(page);
    await page.evaluate(async () => {
      const daemon = window.__mockDaemon!;
      daemon.reset();
      for (let i = 0; i < 7; i++) {
        const id = await daemon.seedMission({ title: "ReleaseCandidate".repeat(6) + i });
        await daemon.stageForAcceptance(id);
      }
    });
    await page.getByTestId("mission-list-button").press("Enter");
    await page.setViewportSize(viewport);
    const list = page.getByTestId("mission-list");
    await list.getByTestId("toggle-fleet").press("Enter");
    const cards = list.locator(".mission-fleet-grid .mission-list-open");
    await expect(cards).toHaveCount(6);
    const clipped = await cards.locator(".mission-list-title").evaluateAll(titles =>
      titles.filter(el => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1).length);
    expect(clipped).toBe(0);
    const next = list.locator(".mission-fleet-pages button").last();
    await next.scrollIntoViewIfNeeded();
    await expect(next).toBeInViewport({ ratio: 1 });
    await next.click({ trial: true });
    await next.press("Enter");
    await expect(cards).toHaveCount(1);
    await expect(cards).toBeFocused();
    const title = cards.locator(".mission-list-title");
    await expect(title).toBeInViewport({ ratio: 1 });
    expect(await title.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(await list.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    const link = cards.locator(".mission-fleet-link");
    await link.scrollIntoViewIfNeeded();
    await expect(link).toBeInViewport({ ratio: 1 });
    await cards.click({ trial: true });
    await page.keyboard.press("Enter");
    await expect(list).toBeHidden();
  });
}

const listViewports = [[320, 667], [375, 667], [667, 320]];

for (const [width, height] of listViewports) {
  test(`${width}×${height}에서 키보드로 긴 제목의 끝을 구분하고 상태와 실행 버튼을 확인한다`, async ({ page }) => {
    await prepare(page);
    await page.evaluate(async () => {
      const daemon = window.__mockDaemon!;
      daemon.reset();
      for (const suffix of ["A", "B"]) {
        const id = await daemon.seedMission({ title: "ReleaseCandidate".repeat(6) + suffix });
        await daemon.stageForAcceptance(id);
      }
    });
    await page.getByTestId("mission-list-button").press("Enter");
    const list = page.getByTestId("mission-list");
    const rows = list.getByTestId("mission-list-row");
    await expect(rows).toHaveCount(2);
    await page.setViewportSize({ width, height });
    for (const row of await rows.all()) {
      await page.keyboard.press("ArrowDown");
      const open = row.locator(".mission-list-open");
      const toggle = row.getByTestId("mission-list-toggle");
      await expect(open).toBeFocused();
      await expect(row.locator(".mission-list-status")).toContainText("확정 대기");
      for (const item of [row.locator(".mission-list-title"), row.locator(".mission-list-status"), toggle]) {
        await expect(item).toBeInViewport({ ratio: 1 });
        expect(await item.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      }
      const box = (await open.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual((await toggle.boundingBox())!.x);
      await page.keyboard.press("Tab");
      await expect(toggle).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(open).toBeFocused();
    }
    // 일시정지하면 최근 갱신순 목록에서 행 위치가 바뀐다.
    const id = await rows.last().getAttribute("data-mission-id");
    const selected = list.locator(`[data-mission-id="${id}"]`);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(selected.getByTestId("mission-list-toggle")).toHaveText("계속 실행");
    await expect(selected.locator(".mission-list-open")).toBeFocused();
    expect(await list.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  });
}

test.describe("좁은 화면의 미션 목록", () => {
  test.use({ hasTouch: true });
  test("영어 목록에서 검색과 필터를 초기화할 때 세로·가로 화면 모두 버튼 높이가 24px 이상이고 가로로 넘치지 않는다", async ({ page }) => {
    await prepare(page);
    await page.evaluate(async () => {
      const daemon = window.__mockDaemon!;
      daemon.reset();
      await daemon.seedMission({ title: "Checkout" + "Invoice".repeat(12) });
      await daemon.seedMission({ title: "Other" });
    });
    await page.getByTestId("mission-list-button").tap();
    const list = page.getByTestId("mission-list");
    const search = list.getByRole("searchbox");
    const rows = list.locator(".mission-list-open:visible");
    await expect(rows).toHaveCount(2);
    await page.evaluate(async () => {
      const path = "/src/i18n/index.ts";
      (await import(path)).useI18nStore.setState({ language: "en" });
    });
    await page.setViewportSize({ width: 320, height: 568 });
    await search.tap();
    await page.keyboard.insertText("Checkout");
    await expect(rows).toHaveCount(1);
    await list.getByTestId("mission-list-filter-finished").tap();
    const reset = list.locator(".mission-list-reset");
    await expect(reset).toBeVisible();
    await expect(rows).toHaveCount(0);
    const checkWidth = async () => {
      for (const area of [page.locator("html"), list, list.locator(".mission-list-filters")]) {
        expect(await area.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      }
    };
    for (const [width, height] of [[320, 568], [667, 320]]) {
      await page.setViewportSize({ width, height });
      for (const button of await list.getByRole("button").all()) {
        expect.soft((await button.boundingBox())!.height, `${width}×${height} ${await button.innerText()}`).toBeGreaterThanOrEqual(24);
      }
      await checkWidth();
    }
    await page.setViewportSize({ width: 320, height: 568 });
    await reset.tap();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("");
    await expect(list.getByTestId("mission-list-filter-all")).toHaveAttribute("aria-pressed", "true");
    await expect(rows).toHaveCount(2);
    await checkWidth();
    await search.press("ArrowDown");
    await expect(rows.first()).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("mission-page")).toBeVisible();
  });

  test("320px에서 행 오류의 상세와 재시도는 작업별로 구분되고 24px 이상으로 터치할 수 있다", async ({ page }) => {
    await prepare(page);
    const titles = ["인증 정책", "배포 준비"];
    await page.evaluate(async names => {
      const daemon = window.__mockDaemon!;
      daemon.reset();
      for (const title of names) await daemon.stageForAcceptance(await daemon.seedMission({ title }));
      const path = "/src/features/daemon/client.ts";
      const { RpcClientError } = await import(path);
      daemon.client.missionControl = async () => { throw new RpcClientError("STORAGE_UNAVAILABLE", "retry"); };
    }, titles);
    await page.getByTestId("mission-list-button").tap();
    await page.setViewportSize({ width: 320, height: 667 });
    const list = page.getByTestId("mission-list");
    for (const title of titles) {
      await list.getByTestId("mission-list-row").filter({ hasText: title }).getByTestId("mission-list-toggle").tap();
    }
    await expect(list.locator("[data-action=retry]")).toHaveCount(2);
    for (const title of titles) {
      const row = list.getByTestId("mission-list-row").filter({ hasText: title });
      const summary = row.locator("summary");
      const retry = row.getByRole("button", { name: new RegExp(`다시 시도.*${title}`) });
      for (const control of [summary, retry]) {
        const box = (await control.boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(24);
        expect(box.height).toBeGreaterThanOrEqual(24);
      }
      await expect(summary).toHaveAccessibleName(new RegExp(`자세히.*${title}`));
      await summary.tap();
      await expect(row.locator("details pre")).toBeVisible();
      await retry.tap();
      await expect(row.locator(".mission-list-open")).toBeFocused();
    }
  });

  test("터치 화면에서 끝부분만 다른 실행 중 작업의 제목을 구별하고 연다", async ({ page }) => {
    await prepare(page);
    const prefix = "release-production-verification-integration-regression-2026-".repeat(2);
    const names = [prefix + "frontend", prefix + "backend"];
    await page.evaluate(async titles => {
      const daemon = window.__mockDaemon!;
      daemon.reset();
      for (const title of titles) await daemon.stageForAcceptance(await daemon.seedMission({ title }));
    }, names);
    await page.getByTestId("mission-list-button").tap();
    const list = page.getByTestId("mission-list");
    const titles = list.locator(".mission-list-title");
    await expect(titles).toHaveCount(2);
    for (const [width, height] of listViewports) {
      await page.setViewportSize({ width, height });
      for (const title of await titles.all()) {
        await title.scrollIntoViewIfNeeded();
        expect.soft(await title.evaluate(el => el.scrollWidth - el.clientWidth), `${width}px`).toBeLessThanOrEqual(1);
      }
      expect(await list.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    await titles.filter({ hasText: names[1] }).tap();
    await expect(page.getByTestId("mission-page").getByRole("heading", { name: names[1] })).toBeVisible();
  });

  test("320×667에서 상태 필터의 터치 영역과 키보드 선택 상태를 유지한다", async ({ page }) => {
    await prepare(page);
    await page.evaluate(async () => {
      const daemon = window.__mockDaemon!;
      daemon.reset();
      await daemon.seedMission({ title: "필터 테스트" });
    });
    await page.getByTestId("mission-list-button").tap();
    const list = page.getByTestId("mission-list");
    await expect(list.locator(".mission-list-open")).toHaveCount(1);
    await page.setViewportSize({ width: 320, height: 667 });
    const group = list.getByRole("group", { name: "상태로 거르기" });
    const buttons = group.getByRole("button");
    const names = ["전체", "결정 필요", "확정 대기", "진행 중", "끝남", "보관됨"];
    const counts = [1, 0, 0, 1, 0, null];
    await expect(buttons).toHaveCount(names.length);
    await expect(group.getByRole("button", { pressed: true })).toHaveAccessibleName(names[0]);
    await list.getByRole("searchbox").focus();
    for (const [index, name] of names.entries()) {
      const button = buttons.nth(index);
      await expect(button).toHaveAccessibleName(name);
      const count = counts[index];
      await expect(button).toHaveAccessibleDescription(count === null ? "" : `검색 결과 ${count}개`);
      await expect(button).toBeInViewport({ ratio: 1 });
      const box = (await button.boundingBox())!;
      expect(box.width, name).toBeGreaterThanOrEqual(24);
      expect(box.height, name).toBeGreaterThanOrEqual(24);
      await page.keyboard.press("Tab");
      await expect(button).toBeFocused();
      await page.keyboard.press(index % 2 ? "Enter" : "Space");
      await expect(button).toBeFocused();
      await expect(button).toHaveAttribute("aria-pressed", "true");
      await expect(group.getByRole("button", { pressed: true })).toHaveCount(1);
    }
    await expect(buttons.last()).toHaveAccessibleName("보관됨");
    await expect(buttons.last()).toHaveAccessibleDescription("검색 결과 0개");
    for (const button of (await buttons.all()).reverse()) {
      await button.tap();
      await expect(button).toHaveAttribute("aria-pressed", "true");
    }
  });

  for (const [width, height] of [[320, 568], [375, 667], [667, 320]]) {
    test(`${width}×${height} 화면에서 검색을 유지하고 터치와 키보드로 작업을 연다`, async ({ page }) => {
      await prepare(page);
      await page.evaluate(async () => {
        const daemon = window.__mockDaemon!;
        daemon.reset();
        for (let i = 0; i < 8; i++) await daemon.seedMission({ title: "검토 " + i + " 긴 제목".repeat(12) });
      });
      await page.getByTestId("mission-list-button").tap();
      const list = page.getByTestId("mission-list");
      const search = list.getByRole("searchbox");
      await search.fill("검토");
      await page.setViewportSize({ width, height });
      await expect(search).toHaveValue("검토");
      for (const filter of await list.locator(".mission-list-filter").all()) {
        expect((await filter.boundingBox())!.height).toBeGreaterThanOrEqual(24);
      }
      const dialog = page.getByRole("dialog", { name: "AI 작업 목록" });
      await expect(list.locator(".mission-list-open")).toHaveCount(8);
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      for (const control of await list.locator("button:enabled, input").all()) {
        // WebKit의 scrollIntoViewIfNeeded는 content-visibility가 적용된 화면 밖 행을 건너뛴다.
        await control.evaluate(el => el.scrollIntoView({ block: "nearest" }));
        await expect.poll(() => control.evaluate(el => {
          const rect = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
        })).toBe(true);
      }
      await list.getByTestId("mission-list-filter-active").tap();
      await list.locator(".mission-list-open").first().tap();
      await expect(page.getByTestId("mission-page")).toBeVisible();
      await page.getByTestId("mission-list-button").tap();
      await search.fill("검토 3");
      await search.press("ArrowDown");
      await expect(list.locator(".mission-list-open")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("mission-page").getByRole("heading", { name: /^검토 3/ })).toBeVisible();
    });
  }

  for (const [width, height] of listViewports) {
    test(`${width}×${height}에서 보관 해제 버튼이 행 안에 온전히 보이고 터치로 동작한다`, async ({ page }) => {
      await prepare(page);
      await page.evaluate(async () => {
        const daemon = window.__mockDaemon!;
        daemon.reset();
        const id = await daemon.seedMission({ title: "보관된 작업" });
        for (const action of ["cancel", "archive"] as const) {
          const [mission] = (await daemon.client.missionList({ archived: false, cursor: null, limit: 1 })).items;
          await daemon.client.missionControl({
            request_id: crypto.randomUUID(), mission_id: id, expected_revision: mission.revision, action,
          });
        }
      });
      await page.getByTestId("mission-list-button").tap();
      await page.setViewportSize({ width, height });
      const list = page.getByTestId("mission-list");
      await list.getByTestId("mission-list-filter-archived").tap();
      const row = list.getByTestId("mission-list-row");
      const button = row.getByTestId("mission-list-unarchive");
      if (height === 320) await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport({ ratio: 1 });
      expect(await row.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      const box = (await button.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      await button.tap();
      await expect(row).toHaveCount(0);
      await list.getByTestId("mission-list-filter-all").tap();
      await expect(row).toContainText("보관된 작업");
    });
  }

  for (const viewport of [{ width: 320, height: 667 }, { width: 375, height: 667 }, { width: 667, height: 320 }]) {
    test(`${viewport.width}×${viewport.height}에서 긴 제목과 저장소명이 일시정지·계속 실행 버튼을 밀어내지 않는다`, async ({ page }) => {
      await prepare(page);
      await page.evaluate(async () => {
        const daemon = window.__mockDaemon!;
        daemon.reset();
        const id = await daemon.seedMission({ title: "WWW-Release-2026".repeat(16) });
        await daemon.stageForAcceptance(id);
        const list = daemon.client.missionList.bind(daemon.client);
        daemon.client.missionList = async params => {
          const result = await list(params);
          for (const item of result.items) item.repository_path = "/project/" + "Repository".repeat(5);
          return result;
        };
      });
      await page.getByTestId("mission-list-button").tap();
      const row = page.getByTestId("mission-list-row");
      await expect(row).toBeVisible();
      await page.setViewportSize(viewport);
      const toggle = row.getByTestId("mission-list-toggle");
      const open = row.locator(".mission-list-open");
      await toggle.scrollIntoViewIfNeeded();
      const initial = (await toggle.boundingBox())!;
      const height = (await row.boundingBox())!.height;
      for (const label of ["새 실행 일시정지", "계속 실행"]) {
        await expect(toggle).toBeEnabled();
        await expect(toggle).toHaveText(label);
        await expect(toggle).toBeInViewport({ ratio: 1 });
        expect(await page.getByTestId("mission-list").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        expect(await row.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
        await expect(row.locator(".mission-list-status")).toContainText("확정 대기");
        expect(await open.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
        expect(await toggle.evaluate(button => {
          const range = document.createRange();
          range.selectNodeContents(button);
          return range.getClientRects().length;
        })).toBeLessThanOrEqual(2);
        const box = (await toggle.boundingBox())!;
        // 상태 문구가 한 줄 늘어나는지는 글꼴마다 다르다. 같은 좌표가 계속 이 버튼 위에 있으면 된다.
        expect([box.x, box.width]).toEqual([initial.x, initial.width]);
        expect(Math.abs(box.y - initial.y)).toBeLessThan(initial.height / 2);
        expect.soft(box.width, label).toBeGreaterThanOrEqual(44);
        expect.soft(box.height, label).toBeGreaterThanOrEqual(44);
        // 버튼 왼쪽을 같은 좌표에서 다시 눌러도 상세 화면이 열리지 않아야 한다.
        await page.touchscreen.tap(initial.x + initial.width / 4, initial.y + initial.height / 2);
      }
      await expect(toggle).toHaveText("새 실행 일시정지");
      expect((await row.boundingBox())!.height).toBe(height);
      expect(await toggle.boundingBox()).toEqual(initial);
      await open.tap();
      await expect(page.getByTestId("mission-page")).toBeVisible();
    });
  }

  test("목록을 연 뒤 폭을 320px로 줄여도 새 작업 작성으로 이동한다", async ({ page }) => {
    await prepare(page);
    await page.getByTestId("mission-list-button").tap();
    await page.setViewportSize({ width: 320, height: 568 });
    await page.getByTestId("mission-list-new").tap();
    await expect(page.getByTestId("create-goal")).toBeVisible();
  });
});

test("정렬 메뉴에서 Escape는 선택과 초점을 유지하고 다음 Escape가 목록을 닫는다", async ({ page }) => {
  await prepare(page);
  const trigger = page.getByTestId("mission-list-button");
  await trigger.click();
  const list = page.getByTestId("mission-list");
  const sort = list.getByRole("combobox", { name: "그룹 내 정렬" });
  await list.getByRole("searchbox").press("Shift+Tab");
  await expect(sort).toBeFocused();
  await page.keyboard.press("Space");
  await expect.poll(() => sort.evaluate(el => el.matches(":open"))).toBe(true);
  // 고르던 항목을 Escape가 되돌리는지는 운영체제마다 다르므로 다른 항목으로 옮기지 않는다.
  await page.keyboard.press("Escape");
  await expect(list).toBeVisible();
  await expect(sort).toBeFocused();
  await expect(sort).toHaveValue("updated");
  await expect.poll(() => sort.evaluate(el => el.matches(":open"))).toBe(false);
  await page.keyboard.press("Escape");
  await expect(list).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("그룹 내 정렬은 키보드로 선택하고 검색·필터·보관함에서도 유지한다", async ({ page, browserName }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    await daemon.seedMission({ agents: 1 });
    const client = daemon.client;
    const [sample] = (await client.missionList({ archived: false, cursor: null, limit: 1 })).items;
    const day = (n: number) => `2026-09-0${n}T00:00:00.000Z`;
    client.missionList = async ({ archived }) => {
      const rows = [[3, 1, 3], [1, 2, 2], [2, 3, 4]].map(([id, created, updated]) => ({
        ...sample, id: String(id) + (archived ? "-old" : ""), title: "작업 " + id,
        created_at: day(created), updated_at: day(updated), archived_at: archived ? day(5) : null,
      }));
      if (!archived) rows.push({ ...sample, id: "other", title: "결정", open_decision_count: 1 });
      return { items: rows, next_cursor: null };
    };
  });
  await page.getByTestId("mission-list-button").click();
  const list = page.getByTestId("mission-list");
  const search = list.getByRole("searchbox");
  const sort = list.getByRole("combobox", { name: "그룹 내 정렬" });
  const titles = list.locator(".mission-list-title:visible");
  await expect(titles).toHaveText(["결정", "작업 2", "작업 3", "작업 1"]);
  await expect(sort.locator("option")).toHaveText(["최근 갱신순", "생성 최신순", "생성 오래된순", "제목 오름차순"]);
  await search.press("Shift+Tab");
  await expect(sort).toBeFocused();
  await page.setViewportSize({ width: 320, height: 667 });
  await expect(sort).toBeInViewport({ ratio: 1 });
  expect(await list.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  if (browserName === "chromium") {
    const session = await page.context().newCDPSession(page);
    await session.send("Input.dispatchKeyEvent", { type: "keyDown", key: "제", text: "제" });
    await session.send("Input.dispatchKeyEvent", { type: "keyUp", key: "제" });
    await session.detach();
  } else {
    // CDP 없이 실제 키 입력으로 Title을 선택한 뒤 한국어 화면으로 돌아간다.
    const setLanguage = (language: "en" | "ko") => page.evaluate(async language => {
      const path = "/src/i18n/index.ts";
      (await import(path)).useI18nStore.setState({ language });
    }, language);
    await setLanguage("en");
    await expect(list.getByRole("combobox", { name: "Sort within groups" })).toBeFocused();
    await page.keyboard.press("t");
    await expect(list.getByRole("combobox")).toHaveValue("title");
    await setLanguage("ko");
  }
  await expect(sort).toHaveValue("title", { timeout: 1500 });
  for (const [value, order] of [
    ["newest", [2, 1, 3]], ["oldest", [3, 1, 2]], ["title", [1, 2, 3]], ["updated", [2, 3, 1]],
  ] as const) {
    await sort.selectOption(value);
    await expect(sort).toHaveValue(value);
    const expected = order.map(id => "작업 " + id);
    await expect(titles).toHaveText(["결정", ...expected]);
    await search.fill("작업");
    for (const filter of ["active", "archived", "all"]) {
      await list.getByTestId("mission-list-filter-" + filter).press("Enter");
      await expect(titles).toHaveText(expected);
      await expect(sort).toHaveValue(value, { timeout: 1500 });
    }
    await search.press("ArrowDown");
    await expect(list.locator(".mission-list-open:focus .mission-list-title")).toHaveText(expected[0]);
    await search.press("Escape");
    await expect(titles).toHaveText(["결정", ...expected]);
  }
});
