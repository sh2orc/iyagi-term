import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare, seedAndOpen } from "./helpers";

test.describe("AI 오피스 터치 카메라", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("320px 화면에서 지도를 따로 스크롤하지 않아도 하단 조작 버튼이 모두 보인다", async ({ page }) => {
    await prepare(page);
    await seedAndOpen(page, { agents: 30 });
    await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).tap();
    const office = page.getByRole("dialog", { name: "AI 오피스" });
    await page.setViewportSize({ width: 320, height: 640 });
    const map = office.locator(".office-map");
    await expect(map.locator(".office-desk")).toHaveCount(30);
    await expect.poll(() => map.evaluate(el => {
      const camera = el.querySelector(".office-camera")!.getBoundingClientRect();
      return camera.bottom - el.getBoundingClientRect().bottom;
    }), { timeout: 2000 }).toBeLessThanOrEqual(0);
    const viewport = map.locator(".office-viewport");
    expect(await viewport.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  });

  test("기기 회전으로 열 수가 바뀌어도 이동해서 보던 좌석과 배율을 유지한다", async ({ page }) => {
    await prepare(page);
    await seedAndOpen(page, { agents: 30 });
    await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).tap();
    const office = page.getByRole("dialog", { name: "AI 오피스" });
    const viewport = office.locator(".office-viewport");
    const columns = () => office.locator(".office-desks").evaluate(el =>
      getComputedStyle(el).gridTemplateColumns.split(" ").length);
    const selected = office.locator('.office-desk[aria-pressed="true"]');
    const inspected = office.locator(".office-desk").nth(15);
    const inFrame = (seat: typeof selected) => seat.evaluate(el => {
      const view = el.closest(".office-viewport")!.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      return x >= view.left && x <= view.right && y >= view.top && y <= view.bottom;
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(columns).toBe(2);
    const title = await selected.locator("strong").innerText();
    await office.getByRole("button", { name: "확대", exact: true }).tap();
    await expect(office.getByTitle("기본 배율로 복원")).toHaveText("120%");
    await viewport.scrollIntoViewIfNeeded();
    await inspected.evaluate(el => el.scrollIntoView({ block: "center", inline: "center" }));
    await expect.poll(() => inFrame(inspected)).toBe(true);
    expect(await inFrame(selected)).toBe(false);

    for (const [width, height, count] of [[844, 390, 4], [390, 844, 2]]) {
      await page.setViewportSize({ width, height });
      await expect.poll(columns).toBe(count);
      await expect.poll(() => inFrame(inspected), { timeout: 2000 }).toBe(true);
      await expect(selected.locator("strong")).toHaveText(title);
      await expect(office.getByTitle("기본 배율로 복원")).toHaveText("120%");
    }
    await office.getByRole("button", { name: /선택 좌석 찾기/ }).tap();
    await expect.poll(() => inFrame(selected)).toBe(true);
  });

  for (const scale of [80, 120]) {
    test(`320px 화면에서 ${scale}% 핀치 배율에 맞춰 좌석 간격이 조절된다`, async ({ page, browserName }) => {
      test.skip(browserName !== "chromium", "CDP로 두 손가락 터치를 보낸다.");
      await prepare(page);
      await seedAndOpen(page, { agents: 30 });
      await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).tap();
      const office = page.getByRole("dialog", { name: "AI 오피스" });
      await page.setViewportSize({ width: 320, height: 640 });
      const viewport = office.locator(".office-viewport");
      await viewport.scrollIntoViewIfNeeded();
      const seat = office.locator(".office-desk").nth(5);
      await seat.evaluate(el => el.scrollIntoView({ block: "center" }));
      const before = (await seat.boundingBox())!;
      const rowSpacing = () => seat.evaluate(el =>
        el.nextElementSibling!.getBoundingClientRect().top - el.getBoundingClientRect().top);
      const initialSpacing = await rowSpacing();
      const x = Math.round(before.x + before.width / 2);
      const y = Math.round(before.y + before.height / 2);
      const session = await page.context().newCDPSession(page);
      try {
        for (const gap of scale === 80 ? [90, 80, 70, 60] : [90, 96, 102, 108]) {
          await session.send("Input.dispatchTouchEvent", {
            type: gap === 90 ? "touchStart" : "touchMove",
            touchPoints: [{ id: 1, x: x - gap, y }, { id: 2, x: x + gap, y }],
          });
        }
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await expect(office.getByTitle("기본 배율로 복원")).toHaveText(`${scale}%`, { timeout: 2000 });
        const after = (await seat.boundingBox())!;
        expect(await rowSpacing()).toBeCloseTo(initialSpacing * scale / 100, 0);
        if (scale === 80) {
          expect(after.width).toBeLessThan(before.width);
          expect(after.height).toBeLessThan(before.height);
        } else {
          expect(after.width).toBeGreaterThan(before.width);
          expect(after.height).toBeGreaterThan(before.height);
        }
        expect(Math.abs(after.y + after.height / 2 - y)).toBeLessThan(2);
      } finally {
        await session.detach();
      }
    });
  }

  test("이동한 지도에서 핀치하면 두 손가락 사이를 중심으로 오피스만 확대·축소한다", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "CDP로 두 손가락 터치를 보낸다.");
    await prepare(page);
    await seedAndOpen(page, { agents: 30 });
    await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).tap();
    const office = page.getByRole("dialog", { name: "AI 오피스" });
    const zoom = office.getByTitle("기본 배율로 복원");
    await expect(zoom).toHaveText("100%");
    await page.setViewportSize({ width: 390, height: 844 });
    const viewport = office.locator(".office-viewport");
    await viewport.scrollIntoViewIfNeeded();
    const selected = office.locator('.office-desk[aria-pressed="true"] strong');
    const title = await selected.innerText();
    // 선택 좌석과 다른 행을 보고 있는 상태에서 시작한다.
    await viewport.evaluate(el => { el.scrollTop = 550; });
    const box = (await viewport.boundingBox())!;
    const x = Math.round(box.x + box.width * 0.4);
    const y = Math.round(box.y + box.height / 2);
    const gridPoint = () => office.locator(".office-desks").evaluate((el, point) => {
      const rect = el.getBoundingClientRect();
      return [(point.x - rect.left) / rect.width, (point.y - rect.top) / rect.height];
    }, { x, y });
    const origin = await gridPoint();
    const session = await page.context().newCDPSession(page);
    try {
      for (const [from, to, expected] of [[60, 84, "140%"], [84, 60, "100%"]] as const) {
        for (let i = 0; i <= 4; i++) {
          const gap = from + (to - from) * i / 4;
          await session.send("Input.dispatchTouchEvent", {
            type: i === 0 ? "touchStart" : "touchMove",
            touchPoints: [{ id: 1, x: x - gap, y }, { id: 2, x: x + gap, y }],
          });
        }
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await expect(zoom).toHaveText(expected, { timeout: 2000 });
        expect(await page.evaluate(() => window.visualViewport?.scale)).toBe(1);
        await expect(selected).toHaveText(title);
        const point = await gridPoint();
        expect(point[0]).toBeCloseTo(origin[0], 2);
        expect(point[1]).toBeCloseTo(origin[1], 2);
      }
      // 핀치가 끝나면 다시 한 손가락으로 지도를 이동할 수 있다.
      const scrollTop = () => viewport.evaluate(el => el.scrollTop);
      const before = await scrollTop();
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (const dy of [18, 36, 54]) {
        await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - dy }] });
      }
      const drag = await viewport.evaluateHandle(el => ({
        done: new Promise<void>(resolve => el.addEventListener("scrollend", () => resolve(), { once: true })),
      }));
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await drag.evaluate(state => state.done);
      await drag.dispose();
      await expect.poll(scrollTop).toBeGreaterThan(before);
      await expect(zoom).toHaveText("100%");
      // 버튼으로 확대·축소해도 드래그해서 보던 행을 유지한다.
      const centerRow = () => viewport.evaluate(el => {
        const grid = el.querySelector(".office-desks")!.getBoundingClientRect();
        return (el.getBoundingClientRect().top + el.clientHeight / 2 - grid.top) / grid.height;
      });
      const dragged = await centerRow();
      for (const [name, expected] of [["확대", "120%"], ["축소", "100%"]]) {
        await office.getByRole("button", { name, exact: true }).tap();
        await expect(zoom).toHaveText(expected);
        expect(await centerRow()).toBeCloseTo(dragged, 2);
        await expect(selected).toHaveText(title);
      }
      await zoom.tap();
      await expect(selected).toBeInViewport();
    } finally {
      await session.detach();
    }
  });

  test("확대·축소 버튼 가장자리를 탭해도 옆의 배율 초기화가 실행되지 않는다", async ({ page }) => {
    await prepare(page);
    await seedAndOpen(page, { agents: 6 });
    await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).tap();
    const office = page.getByRole("dialog", { name: "AI 오피스" });
    const camera = office.locator(".office-camera");
    const reset = camera.getByTitle("기본 배율로 복원");
    await expect(reset).toHaveText("100%");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(camera.locator(".office-jump-detail")).toBeVisible();
    const selected = office.locator('.office-desk[aria-pressed="true"] strong');
    const title = await selected.innerText();
    await camera.getByRole("button", { name: "확대", exact: true }).tap();
    await expect(reset).toHaveText("120%");

    for (const [name, offset, expected] of [["확대", -17, "140%"], ["축소", 17, "120%"]] as const) {
      const control = camera.getByRole("button", { name, exact: true });
      await control.scrollIntoViewIfNeeded();
      const box = (await control.boundingBox())!;
      expect.soft(box.width, name).toBeGreaterThanOrEqual(44);
      expect.soft(box.height, name).toBeGreaterThanOrEqual(44);
      // 배율 초기화 쪽으로 중심에서 17px 벗어난 실제 터치 좌표를 사용한다.
      await page.touchscreen.tap(box.x + box.width / 2 + offset, box.y + box.height / 2);
      await expect(reset).toHaveText(expected);
      await expect(selected).toHaveText(title);
    }
    await reset.tap();
    await expect(reset).toHaveText("100%");
    await expect.poll(() => camera.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  });
});

for (const count of [6, 30]) {
  test(`AI 오피스 · ${count}개 좌석의 병목, 키보드 탐색, 화면 크기 변경`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await prepare(page);
    const id = await seedAndOpen(page, { agents: count });
    const title = "결제 화면에서 로그인 세션 갱신 후 재시도 · RefreshSessionBeforePaymentWithoutLosingTheCart";
    await page.evaluate(async ({ id, title, count }) => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      // Tasks and runs share the page limit. Read the complete, pinned snapshot.
      let snapshot = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
      const entities = [...snapshot.entities];
      while (snapshot.next_cursor !== null) {
        snapshot = await client.missionSnapshot({
          mission_id: id, snapshot_id: snapshot.snapshot_id, cursor: snapshot.next_cursor,
        });
        entities.push(...snapshot.entities);
      }
      const tasks = entities.flatMap(e => e.kind === "task" ? [e.value] : []).sort((a, b) => a.ordinal - b.ordinal);
      const [first, second] = tasks;
      const last = tasks[tasks.length - 1];
      if (last.ordinal !== count - 1) throw new Error("Incomplete office fixture");
      client.seedMissionEntities(id, [
        { kind: "task", value: { ...first, state: "succeeded", active_run_id: null } },
        { kind: "task", value: { ...second, state: "blocked", active_run_id: null, blocked_code: "cost_limit" } },
        { kind: "task", value: { ...last, title, state: "planned", active_run_id: null, depends_on: [first.id, second.id] } },
      ]);
    }, { id, title, count });
    await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).press("Enter");
    const office = page.getByRole("dialog", { name: "AI 오피스" });
    const selected = office.locator('.office-desk[aria-pressed="true"]');
    await expect(office.locator(".office-desk")).toHaveCount(count);
    const running = office.locator(".office-running-seat");
    await expect(running).toContainText("작업 3");
    await expect(running).toContainText("GLM-5.3");
    await expect(running).toContainText("요청 모델");
    await expect(office.getByTestId("activity-empty")).toHaveText("아직 활동이 없습니다.");
    await expect(office).toBeInViewport({ ratio: 0.99 });
    await expect(office.locator(".office-desk").nth(count === 6 ? 5 : 7)).toBeInViewport({ ratio: 0.99 });
    await page.screenshot({ path: testInfo.outputPath("desktop.png") });
    await office.getByRole("button", { name: "다음 실행 중인 작업" }).press("Enter");
    await expect(selected.locator("strong")).toHaveText("작업 4");
    await expect(office.locator(".mission-detail-title")).toHaveText("작업 4");
    await expect(office.locator(".office-attention")).toContainText("비용 한도 초과");
    await expect(office.locator(".office-attention")).toContainText("후속 작업 1건 대기");
    await office.getByRole("button", { name: /선택 좌석 찾기/ }).press("Enter");
    await expect(selected).toBeFocused();
    for (const theme of ["light", "dark"]) {
      const contrast = await selected.evaluate((seat, theme) => {
        document.documentElement.dataset.theme = theme;
        const ctx = document.createElement("canvas").getContext("2d")!;
        function luminance(color: string) {
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, channel => {
            const c = channel / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        }
        function ratio(fg: string, bg: string) {
          const a = luminance(fg), b = luminance(bg);
          return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        }
        const map = seat.closest(".office-map")!;
        const labels = map.querySelectorAll(".office-name > *, .office-state, .office-summary button, .office-running-seat > *, .office-finder input");
        const text = Array.from(labels, label => {
          const bg = label.closest(".office-name, .office-running-seat") ?? label;
          return ratio(getComputedStyle(label).color, getComputedStyle(bg).backgroundColor);
        });
        const outline = getComputedStyle(seat);
        return {
          text: Math.min(...text),
          focus: outline.outlineStyle === "none" ? 0 : ratio(outline.outlineColor, getComputedStyle(map).backgroundColor),
        };
      }, theme);
      expect.soft(contrast.text, theme).toBeGreaterThanOrEqual(4.5);
      expect.soft(contrast.focus, theme).toBeGreaterThanOrEqual(3);
    }
    await page.keyboard.press("End");
    await expect(selected).toContainText(title);
    await expect(office.locator(".mission-detail-title")).toHaveText(title);
    await expect(office.locator(".office-wires > path[data-waiting]")).toHaveCount(1);
    await expect(office.locator(".office-wires > path").first()).toHaveCSS("animation-name", "none");
    await office.getByRole("button", { name: "확대", exact: true }).press("Enter");
    await expect(selected).toBeInViewport();
    await page.setViewportSize({ width: 390, height: 844 });
    await office.getByRole("button", { name: "목록 보기" }).press("Enter");
    await expect(selected).toBeInViewport();
    await expect(selected.locator("strong")).toHaveCSS("white-space", "normal");
    await expect.poll(() => office.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect(office).toBeInViewport({ ratio: 0.99 });
    await page.screenshot({ path: testInfo.outputPath("mobile.png") });
    await office.getByRole("button", { name: /선택 상세 보기/ }).press("Enter");
    await expect(office.locator(".mission-detail-title")).toBeFocused();
    await office.getByRole("button", { name: /선택 좌석으로 돌아가기/ }).press("Enter");
    await expect(selected).toBeFocused();
    await expect(selected).toContainText(title);
    const search = office.getByRole("searchbox");
    await search.fill("비용 한도");
    await search.press("Enter");
    await expect(selected).toContainText("작업 2");
    await search.press("Escape");
    await expect(search).toHaveValue("");
    await search.press("Escape");
    await expect(office).toBeHidden();
  });
}

test("오피스에서 같은 작업을 다시 선택하면 상세 탭을 유지하고 다른 작업은 활동 탭으로 돌아간다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
  await seedAndOpen(page, { agents: 2 });
  await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).press("Enter");
  const office = page.getByRole("dialog", { name: "AI 오피스" });
  const desks = office.locator(".office-desk");
  const activity = office.getByTestId("detail-tab-activity");
  const changes = office.getByTestId("detail-tab-changes");
  await expect(desks).toHaveCount(2);
  // 좌석을 고르면 활동 탭부터 연다.
  await desks.nth(1).click();
  await expect(desks.nth(1)).toHaveAttribute("aria-pressed", "true");
  await expect(activity).toHaveAttribute("aria-selected", "true");
  await changes.click();
  await expect(changes).toHaveAttribute("aria-selected", "true");
  // 같은 작업을 다시 고르면 보고 있던 탭을 유지한다.
  await desks.nth(1).click();
  await expect(desks.nth(1)).toHaveAttribute("aria-pressed", "true");
  await expect(changes).toHaveAttribute("aria-selected", "true");
  // 다른 작업을 고르면 다시 활동 탭부터 연다.
  await desks.nth(0).click();
  await expect(desks.nth(0)).toHaveAttribute("aria-pressed", "true");
  await expect(activity).toHaveAttribute("aria-selected", "true");
});
