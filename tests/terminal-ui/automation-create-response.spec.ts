import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const mode of ["success", "reopen", "failure"]) {
  test(`이전 AI 규칙 생성 응답이 최신 목표와 대상 선택을 덮어쓰지 않는다 (${mode})`, async ({ page }) => {
    await prepare(page);
    const panes = page.locator('.pane-body[data-phase="live"]');
    await expect(panes).toHaveCount(1);
    const darwin = await page.evaluate(async () =>
      (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
    await page.locator(".terminal-view").first().click();
    await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
    await expect(panes).toHaveCount(2);
    const probe = await page.evaluateHandle(async fail => {
      const client = window.__mockDaemon!.client;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      const create = client.automationCreate.bind(client);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const requests: string[] = [];
      client.automationCreate = async params => {
        requests.push(params.spec.writer!.goal);
        if (requests.length === 1) {
          // 성공 경로는 데몬이 규칙을 저장한 뒤 응답만 늦게 도착한다.
          const saved = fail ? null : await create(params);
          await gate;
          if (!saved) throw new Error("offline");
          return saved;
        }
        return create(params);
      };
      return { requests, release, async saved() {
        const { rules } = await client.automationList();
        return rules.map(rule => [rule.spec.writer?.goal, rule.targets.length]);
      } };
    }, mode === "failure");

    const open = page.locator(".automation-button");
    const goal = page.locator("#automation-goal");
    const boxes = page.locator(".automation-picker-item input");
    const submit = page.locator('.automation-form button[type="submit"]');
    await open.click();
    await page.locator(".automation-ai-intro button").click();
    await boxes.first().check();
    await expect(boxes.last()).toBeChecked();
    await goal.fill("처음 요청");
    await submit.click();
    await expect.poll(() => probe.evaluate(p => p.requests)).toEqual(["처음 요청"]);
    if (mode === "reopen") {
      await page.locator(".automation-return").click();
      await open.click();
    }
    await boxes.last().uncheck();
    await goal.fill("수정한 목표");
    await probe.evaluate(p => p.release());
    const toast = page.locator('.toast[role="status"]');
    await expect(toast).toContainText(mode === "failure" ? /offline/ : /이전에 제출한 목표.*터미널 2개.*반영되지 않았습니다/);
    await expect(toast).not.toContainText(/처음 요청|수정한 목표/);
    await expect(goal).toBeFocused();
    await expect(goal).toHaveValue("수정한 목표");
    await expect(boxes.first()).toBeChecked();
    await expect(boxes.last()).not.toBeChecked();
    await expect(page.locator("#automation-form-error")).toHaveCount(0);
    await expect(submit).toBeEnabled();
    const earlier = mode === "failure" ? [] : [["처음 요청", 2]];
    expect(await probe.evaluate(p => p.saved())).toEqual(earlier);
    expect(await probe.evaluate(p => p.requests)).toEqual(["처음 요청"]);

    await submit.click();
    await expect(goal).toHaveCount(0);
    expect(await probe.evaluate(p => p.requests)).toEqual(["처음 요청", "수정한 목표"]);
    expect(await probe.evaluate(p => p.saved())).toEqual([...earlier, ["수정한 목표", 1]]);
  });
}


test("완전히 같은 텍스트 규칙은 다시 만들지 않고 기존 규칙을 보여 준다", async ({ page }) => {
  await prepare(page);
  await page.locator(".automation-button").click();
  const text = page.locator("#automation-text");
  const submit = page.locator('.automation-form button[type="submit"]');
  await text.fill("continue");
  await submit.click();
  await expect(page.locator(".automation-rule")).toHaveCount(1);

  await text.fill("continue");
  await expect(submit).toHaveAccessibleName("기존 규칙 보기");
  await expect(submit).toHaveAccessibleDescription(/같은 규칙이 이미 실행 중/);
  await submit.click();
  await expect(page.locator(".automation-status")).toBeFocused();
  await expect(page.locator(".automation-rule")).toHaveCount(1);
  expect(await page.evaluate(async () =>
    (await window.__mockDaemon!.client.automationList()).rules.length,
  )).toBe(1);
});

test("좁은 화면에서 텍스트 규칙을 만들면 새 규칙의 실행 상태를 바로 보여 준다", async ({ page }) => {
  await prepare(page);
  await page.locator(".automation-button").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#automation-text").fill("테스트를 실행하고 실패 원인을 고쳐 주세요");
  await page.locator('.automation-form button[type="submit"]').press("Enter");

  const card = page.locator(".automation-rule");
  await expect(card).toHaveCount(1);
  await expect(card).toContainText("테스트를 실행하고 실패 원인을 고쳐 주세요");
  await expect(card.locator("[data-rule-status]")).toBeFocused();
  await expect(card.locator("[data-rule-status]")).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#automation-text")).toHaveValue("");
});
