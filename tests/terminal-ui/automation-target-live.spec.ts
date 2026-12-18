import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("검색 밖의 AI 대상도 대기·작성·실패·검토·중단·Enter 전송을 초점 이동 없이 알린다", async ({ page }) => {
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(2);
  const probe = await page.evaluateHandle(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    const ids = Object.values(useWorkbenchStore.getState().panes).map(pane => pane.sessionId!);
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const rule = await client.automationCreate({ spec: {
      name: "검증", target: { kind: "sessions", session_ids: ids }, agents: null,
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", writer: { goal: "private" },
      submit: true, pause_on_user_input: true,
    } });
    const calls: string[] = [];
    const [first, second] = rule.targets;
    Object.assign(second, { phase: "watching", reason_code: "writer-queued" });
    Object.assign(client, {
      automationList: async () => structuredClone({ rules: [rule], history: [] }),
      automationUpdate: async ({ action }: { action: string }) => {
        calls.push(action);
        rule.status = "paused";
        first.reason_code = action === "pause" ? "ai-writing" : "ai-review-writing";
        return structuredClone(rule);
      },
    });
    return { calls, update: async (phase: string) => {
      if (phase === "queued") Object.assign(first, { phase: "watching", reason_code: "writer-queued" });
      if (phase === "start") Object.assign(first, {
        phase: "watching", reason_code: "ai-writing", in_flight: true, detail: null, next_fire_at_ms: null,
      });
      if (phase === "unavailable") Object.assign(first, {
        phase: "watching", reason_code: "ai-error", in_flight: false,
        detail: "provider temporarily unavailable", next_fire_at_ms: Date.now() + 60_000,
      });
      if (phase === "failed") Object.assign(first, { phase: "paused", reason_code: "ai-auth", in_flight: false });
      if (phase === "cancelled") Object.assign(first, { reason_code: "ai-cancelled", in_flight: false });
      if (phase === "second") {
        rule.status = "active";
        Object.assign(second, { reason_code: "ai-writing", in_flight: true });
      }
      if (phase === "sent") Object.assign(second, {
        reason_code: null, in_flight: false, fires: 1, last_pty_submitted: true, last_fired_at_ms: Date.now(),
      });
      await useAutomationStore.getState().refresh(client);
    } };
  });
  const update = (phase: string) => probe.evaluate((p, value) => p.update(value), phase);
  await page.locator(".automation-button").press("Enter");
  const targets = page.locator(".automation-target-name");
  await expect(targets).toHaveCount(2);
  const [first, second] = await targets.allTextContents();
  expect(first).not.toEqual(second);
  const search = page.locator('.automation-side input[type="search"]').first();
  await search.fill("unmatched");
  await expect(page.locator(".automation-rule")).toHaveCount(0);
  const live = page.locator(".automation-target-live");
  await expect(live).toHaveRole("status");
  await expect(live).toHaveAttribute("aria-live", "polite");
  await expect(live).toHaveAttribute("aria-atomic", "true");
  const original = await live.elementHandle();
  await expect(live).toContainText(`검증 · ${second} · AI 작성 순서를 기다리는 중`);
  await update("queued");
  const waiting = `검증 · ${first} · AI 작성 순서를 기다리는 중`;
  await expect(live).toContainText(waiting);
  expect(await live.ariaSnapshot()).toContain(waiting);
  await expect(search).toBeFocused();
  await search.fill("");
  const phases = page.locator(".automation-target .automation-phase").filter({ hasText: "AI 작성 순서를 기다리는 중" });
  await expect(phases).toHaveCount(2);
  await expect(phases.and(page.locator("[aria-live]"))).toHaveCount(0);
  await search.fill("unmatched");
  const writing = `검증 · ${first} · AI가 다음 지시를 쓰는 중`;
  const failure = page.locator('.automation-recovery [aria-live="polite"] [aria-atomic="true"]');
  await update("start");
  await expect(live).toContainText(writing);
  expect(await live.ariaSnapshot()).toContain(writing);
  for (const phase of ["unavailable", "failed"]) {
    await update(phase);
    await expect(failure).toContainText(first);
    const announcement = await failure.ariaSnapshot();
    if (phase === "unavailable") {
      expect(announcement).toContain("자동 재시도 대기");
      expect(announcement).toContain("AI 공급자가 일시적으로 응답하지 않습니다");
      expect(announcement).toContain("다음 시도 예상");
    } else {
      expect(announcement).toContain("AI 작성 실패");
      expect(announcement).toContain("API 키를 고치면 다시 시작합니다");
    }
    await expect(live).toBeEmpty();
    await expect(search).toBeFocused();
    await update("start");
    await expect(live).toContainText(writing);
    await expect(failure).toHaveCount(0);
    await expect(search).toBeFocused();
  }

  await page.setViewportSize({ width: 390, height: 844 });
  const bar = page.locator(".automation-run-bar");
  await expect(bar.getByRole("status")).toHaveAttribute("aria-live", "off");
  await page.locator(".automation-return").focus();
  await page.keyboard.press("Tab");
  await expect(bar.getByRole("button", { name: /^초안만 받기/ })).toBeFocused();
  await page.keyboard.press("Space");
  await expect(live).toContainText(`${first} · 자동 입력 꺼짐 · 검토용 초안 작성 중`);
  await expect(page.locator("#automation-title")).toBeFocused();
  await page.locator(".automation-return").focus();
  await page.keyboard.press("Tab");
  await expect(bar.getByRole("button", { name: /^중단/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(live).toContainText(`${first} · AI 작성 취소 중`);
  await update("cancelled");
  await expect(bar).toHaveCount(0);
  await expect(live).toContainText(`${first} · AI 작성 취소됨 · 입력하지 않았습니다`);
  await expect(page.locator("#automation-title")).toBeFocused();
  await search.fill("");
  await expect(page.locator('.automation-target [role="status"]').filter({ hasText: "AI 작성 취소됨" }))
    .toHaveAttribute("aria-live", "off");
  await search.fill("unmatched");
  await update("second");
  await expect(live).toContainText(`${second} · AI가 다음 지시를 쓰는 중`);
  await update("sent");
  await expect(live).toBeEmpty();
  const delivered = page.locator(".automation-delivery [aria-live=polite][aria-relevant=additions]");
  await expect(delivered.locator('[aria-atomic="true"]')).toContainText(second);
  await expect(delivered).toContainText("AI 입력 완료 · Enter 전송됨");
  expect(await delivered.ariaSnapshot()).toContain("AI 입력 완료 · Enter 전송됨");
  await expect(delivered).not.toContainText(first);
  await expect(search).toBeFocused();
  expect(await original.evaluate(node => node.isConnected)).toBe(true);
  expect(await probe.evaluate(p => p.calls)).toEqual(["pause_for_review", "pause"]);
});
