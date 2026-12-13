import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const conflict of [false, true]) {
  test(`터미널에서 작성 중인 규칙만 초안으로 전환한다 (${conflict ? "버전 충돌" : "성공"})`, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 500 });
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
    const run = await page.evaluateHandle(async conflict => {
      const storePath = "/src/store/workbenchStore.ts";
      const automationPath = "/src/features/automation/automationStore.ts";
      const { panes, focusedLeafId } = (await import(storePath)).useWorkbenchStore.getState();
      const session_id = panes[focusedLeafId].sessionId;
      const store = (await import(automationPath)).useAutomationStore;
      const target = { session_id, phase: "watching", fires: 0, in_flight: false, reason_code: "" };
      const rule = {
        rule_id: "build", rule_revision: "revision-1", status: "active", created_at_ms: 1, updated_at_ms: 1,
        spec: { name: "Build check", trigger: { kind: "idle", quiet_ms: 300_000 }, text: "",
          target: { kind: "sessions", session_ids: [session_id] }, writer: { goal: "verify" }, submit: true, pause_on_user_input: true },
        targets: [target],
      };
      const calls: unknown[] = [];
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const client = window.__mockDaemon!.client;
      Object.assign(client, {
        automationList: async () => structuredClone({ rules: [rule], history: [] }),
        automationUpdate: async (params: unknown) => {
          calls.push(params);
          await pending;
          if (conflict) {
            rule.rule_revision = "revision-2";
            throw new Error("REVISION_CONFLICT");
          }
          rule.status = "paused";
          target.reason_code = "ai-review-writing";
          return structuredClone(rule);
        },
      });
      const refresh = () => store.getState().refresh(client);
      await refresh();
      Object.assign(target, { in_flight: true, reason_code: "ai-writing" });
      return { calls, release, finish() {
        Object.assign(target, { phase: "paused", reason_code: "cli-draft", in_flight: false });
        return refresh();
      } };
    }, conflict);

    const pane = page.locator(".pane-header").first();
    const badge = pane.locator(".pane-automation");
    const review = pane.getByRole("button", { name: /^초안만 받기 · Build check/ });
    await expect(badge).toContainText("자동");
    // 접수 신호만으로 상태를 추측하지 않고 다음 틱 뒤 데몬 목록을 한 번 더 읽는다.
    const source = conflict ? page : await page.context().newPage();
    if (source !== page) await source.goto("/");
    await source.evaluate(async () => {
      const path = "/src/features/automation/fireRecovery.ts";
      const { beginFire, acknowledgeFire } = await import(path);
      beginFire("build", "request");
      acknowledgeFire("build", "request");
    });
    if (source !== page) await source.close();
    await expect(badge).toContainText("AI 작성 중 ↵", { timeout: 2500 });
    await expect(pane.locator(".pane-close")).toBeInViewport({ ratio: 1 });
    await expect(review).toBeInViewport({ ratio: 1 });
    await review.press("Enter");
    await expect(review).toBeDisabled();
    await expect(badge).toBeFocused();
    await run.evaluate(r => r.release());
    if (conflict) {
      await expect(page.getByText(/초안 전환을 확인하지 못했습니다/).first()).toBeVisible();
      await expect(review).toBeEnabled();
      await expect(badge).toContainText("AI 작성 중");
    } else {
      await expect(review).toHaveCount(0);
      await expect(badge).toContainText("초안 작성 중");
      await run.evaluate(r => r.finish());
      await expect(badge).toContainText("초안 준비됨");
    }
    expect(await run.evaluate(r => r.calls)).toEqual([{
      action: "pause_for_review", rule_id: "build", expected_rule_revision: "revision-1",
    }]);
    await expect(page.locator(".automation-page")).toHaveCount(0);
  });
}
