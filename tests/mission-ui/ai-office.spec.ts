import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare, seedAndOpen } from "./helpers";

// AI 오피스는 대화상자가 아니라 작업 영역의 탭으로 열린다. 탭 패널은 탭 이름("AI 오피스")으로 불리고,
// 화면이 넘치면 대화상자(.modal) 대신 오피스 화면(.ai-office)이 스크롤된다.

test.describe("AI 오피스 터치 카메라", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("320px 화면에서 지도를 따로 스크롤하지 않아도 하단 조작 버튼이 모두 보인다", async ({ page }) => {
    await prepare(page);
    await seedAndOpen(page, { agents: 30 });
    await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).tap();
    const office = page.getByRole("tabpanel", { name: "AI 오피스" });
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
    const office = page.getByRole("tabpanel", { name: "AI 오피스" });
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
      const office = page.getByRole("tabpanel", { name: "AI 오피스" });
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
    const office = page.getByRole("tabpanel", { name: "AI 오피스" });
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

  // 지도가 넘칠 때만 가장자리에서 오피스 화면으로 스크롤을 넘기지 않는다. 스크롤할 것이 없는 지도는 스와이프를 삼키지 않는다.
  for (const { agents, pannable } of [{ agents: 2, pannable: false }, { agents: 30, pannable: true }]) {
    test(`좌석 ${agents}개 지도 위 스와이프는 ${pannable ? "지도 끝에서 오피스 화면을 움직이지 않는다" : "오피스 화면을 스크롤한다"}`, async ({ page, browserName }) => {
      test.skip(browserName !== "chromium", "CDP로 터치 스와이프를 보낸다.");
      await prepare(page);
      await seedAndOpen(page, { agents });
      await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).tap();
      const map = page.getByRole("tabpanel", { name: "AI 오피스" }).locator(".office-viewport");
      await page.setViewportSize({ width: 390, height: 844 });
      await map.scrollIntoViewIfNeeded();
      const officeTop = () => map.evaluate(el => el.closest<HTMLElement>(".ai-office")!.scrollTop);
      await map.evaluate(el => {
        el.scrollTop = el.scrollHeight;
        el.closest<HTMLElement>(".ai-office")!.scrollTop = 0;
      });
      expect(await map.evaluate(el => el.closest<HTMLElement>(".ai-office")!.scrollHeight - el.closest<HTMLElement>(".ai-office")!.clientHeight))
        .toBeGreaterThan(100);
      if (pannable) await expect(map).toHaveAttribute("data-pannable", "true");
      else {
        await expect(map).not.toHaveAttribute("data-pannable");
        expect(await map.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
      }
      let mapTop = await map.evaluate(el => el.scrollTop);
      const box = (await map.boundingBox())!;
      const x = Math.round(box.x + box.width / 2);
      const y = Math.round(box.y + Math.min(box.height, 844 - box.y) / 2);
      const session = await page.context().newCDPSession(page);
      const swipe = async () => {
        await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        for (let i = 1; i <= 6; i++) {
          await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - 20 * i }] });
        }
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      };
      try {
        if (pannable) {
          // 지도 높이가 소수(예: 239.14px)면 스크립트로 맞춘 끝 위치가 실제 끝보다 조금 크다. 첫 스와이프는 그 차이를 지도가
          // 받아 가서, 넘김을 막지 않아도 오피스 화면이 움직이지 않는다. 한 번 밀어 실제 끝에 놓은 뒤의 스와이프를 본다.
          await swipe();
          await page.waitForTimeout(600);
          mapTop = await map.evaluate(el => el.scrollTop);
        }
        await swipe();
      } finally {
        await session.detach();
      }
      if (pannable) {
        // 움직이지 않음을 보는 시험이라 관성 스크롤이 끝날 시간을 둔다.
        await page.waitForTimeout(600);
        expect(await officeTop()).toBe(0);
        expect(await map.evaluate(el => el.scrollTop)).toBe(mapTop);
      } else {
        await expect.poll(officeTop).toBeGreaterThan(0);
      }
    });
  }

  test("확대·축소 버튼 가장자리를 탭해도 옆의 배율 초기화가 실행되지 않는다", async ({ page }) => {
    await prepare(page);
    await seedAndOpen(page, { agents: 6 });
    await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).tap();
    const office = page.getByRole("tabpanel", { name: "AI 오피스" });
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
    const office = page.getByRole("tabpanel", { name: "AI 오피스" });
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
    await expect(selected.locator("strong")).toHaveText("#4 · 작업 4");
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
    // 빈 검색칸의 Escape는 탭을 닫지 않는다. 오피스는 탭의 닫기 버튼으로 닫는다.
    await search.press("Escape");
    await expect(page.getByRole("tab", { name: "AI 오피스", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(office).toBeVisible();
    await page.getByRole("button", { name: "탭 닫기 · AI 오피스" }).press("Enter");
    await expect(office).toBeHidden();
  });
}

test("오피스에서 같은 작업을 다시 선택하면 상세 탭을 유지하고 다른 작업은 활동 탭으로 돌아간다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
  await seedAndOpen(page, { agents: 2 });
  await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).press("Enter");
  const office = page.getByRole("tabpanel", { name: "AI 오피스" });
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

test("터미널 좌석은 스피너 프레임과 제목 변경으로는 알리지 않고 새 출력이 오면 따라가는 좌석의 상태를 알린다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const session = await page.evaluate(async () => {
    const { workloads } = await window.__mockDaemon!.client.systemSnapshot();
    return workloads.find(workload => workload.session_id)!.session_id!;
  });
  // 실제 OSC 제목 경로로 보낸다. Claude Code는 작업 중 맨 앞 반원(◐ \u25d0, ◑ \u25d1)을 바꾸고 대기 중엔 ✳(\u2733)을 붙인다.
  const emit = (text: string) => page.evaluate(({ session, text }) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.emitProgramOutput(session, new TextEncoder().encode(text));
  }, { session, text });
  const setTitle = (title: string) => emit(`\x1b]0;${title}\x07`);
  const paneTitle = page.locator(".pane-title-text").first();
  // 오피스 탭이 열린 동안에는 터미널 머리글이 화면에 없다. 머리글이 읽는 창 제목(저장소)으로 제목이 닿았는지 본다.
  const paneTitles = () => page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    return Object.values(useWorkbenchStore.getState().panes).map(pane => pane.title);
  });
  await setTitle("\u25d0 Review");
  await expect(paneTitle).toHaveText("\u25d0 Review");
  await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).press("Enter");
  const office = page.getByRole("tabpanel", { name: "AI 오피스" });
  const seat = office.locator('.office-desk[aria-pressed="true"]');
  const notice = office.getByRole("status").and(office.locator(".office-state-notice"));
  await expect(seat.locator(".office-seat-title")).toHaveText("\u25d0 Review");
  await expect(seat.locator(".office-state")).toContainText("실행 중");
  await expect(notice).toHaveText("");
  // 스피너 프레임: 터미널의 창 제목에 닿은 뒤에도 알림은 비어 있다.
  for (const frame of ["\u25d1", "\u25d0", "\u25d1"]) {
    await setTitle(`${frame} Review`);
    await expect.poll(paneTitles).toContain(`${frame} Review`);
  }
  await expect(notice).toHaveText("");
  // 대기 표시로 바뀐 제목은 좌석에 보이지만 상태 변경이 아니라 알리지 않는다.
  await setTitle("\u2733 Review");
  await expect(seat.locator(".office-seat-title")).toHaveText("\u2733 Review");
  await expect(notice).toHaveText("");
  // 화면에 글자가 찍히면(3초 주기 갱신) 따라가는 좌석의 상태를 맨 앞 글리프 없이 한 번 알린다.
  // 오피스를 연 직후의 크기 변경 1.5초 안 출력은 세지 않으므로(screenOutput.ts) 좌석이 바뀔 때까지 한 줄씩 보낸다.
  let line = 0;
  await expect.poll(async () => {
    await emit(`build step ${++line}\r\n`);
    return seat.locator(".office-state").textContent();
  }, { intervals: [500], timeout: 15_000 }).toContain("30초 내 출력");
  await expect(notice).toHaveText("Review · 30초 내 출력");
});
