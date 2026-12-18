import { expect, test } from "@playwright/test";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

test("하단 탐색에서 일반 Tab과 Shift+Tab으로 그래프·AI 잔여량·작업 대기열을 오가며 초점 표시를 유지한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const strip = page.getByRole("contentinfo");
  const graph = strip.getByRole("button", { name: /자원 그래프 열기/ });
  const usage = strip.getByRole("button", { name: /AI 잔여량/ });
  const queue = strip.getByRole("button", { name: "작업 대기열 열기" });
  await graph.focus();
  for (const [key, target] of [
    ["Tab", usage], ["Tab", queue], ["Shift+Tab", usage], ["Shift+Tab", graph],
  ] as const) {
    await page.keyboard.press(key);
    await expect(target).toBeFocused({ timeout: 1000 });
    await expect(target).toBeInViewport({ ratio: 1 });
    expect(await target.evaluate(el => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none")).toBe(true);
  }
});

for (const [name, button, panel] of [
  ["그래프", ".strip-metrics", ".graph-drawer"],
  ["대기열", ".strip-managed", ".queue-drawer"],
]) {
  test(`하단 ${name} 버튼에서 Enter를 길게 눌러도 패널이 열리고 Escape로 초점이 돌아온다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const trigger = page.locator(button);
    const drawer = page.locator(panel);
    await trigger.focus();
    await page.keyboard.down("Enter");
    await expect(drawer).toBeVisible();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await expect(trigger).toHaveAttribute("aria-expanded", "true", { timeout: 1000 });
    await expect(trigger).toBeFocused();
    await drawer.locator(".drawer-header button").first().press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Space");
    await expect(drawer).toBeVisible();
  });
}

test("좁은 화면에서도 하단 그래프와 대기열 버튼으로 패널을 전환한다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 2 });
  await page.setViewportSize({ width: 320, height: 568 });
  await page.evaluate(async () => {
    const language = "/src/i18n/index.ts";
    (await import(language)).useI18nStore.setState({ language: "en" });
  });
  const graph = page.locator(".strip-metrics");
  const queue = page.locator(".strip-managed");
  await expect(graph.locator(".strip-segment").first()).not.toContainText("CPU —");
  // 브라우저 미리보기에는 데스크톱 구독 정보가 없어 실제와 같은 게이지를 채운다.
  await page.locator(".strip-subscription-button").evaluate(button => {
    button.innerHTML = ["Claude", "Codex", "MiniMax"].map(name =>
      `<span class="strip-quota"><span class="strip-label">${name}</span><span class="strip-quota-value">100%</span></span>`
    ).join("");
  });
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path);
    useWorkbenchStore.setState({ workloads: [{
      ...useWorkbenchStore.getState().workloads[0], mode: "managed", state: "RUNNING",
    }] });
  });
  await expect(queue).toContainText("running");
  for (const button of [graph, page.locator(".strip-subscription-button"), queue]) {
    expect(await button.evaluate(el => el.clientWidth)).toBeGreaterThanOrEqual(24);
    await expect(button).toBeInViewport({ ratio: 1 });
  }
  await expect(graph.locator(".strip-label").first()).toBeInViewport({ ratio: 1 });
  await graph.click();
  await expect(page.locator(".graph-drawer")).toBeVisible();
  await queue.click();
  await expect(page.locator(".queue-drawer")).toBeVisible();
  await queue.click();
  await expect(page.locator(".queue-drawer")).toHaveCount(0);
});
