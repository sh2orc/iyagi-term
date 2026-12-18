import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare, seedAndOpen } from "./helpers";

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
