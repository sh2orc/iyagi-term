import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const [bytes, value, extra] of [
  [3999, "한".repeat(1333), "ab"],
  [4000, "🙂".repeat(999) + "한a", "b"],
] as const) {
  test(`AI 목표 4001바이트는 원문을 보존하고 제출을 막으며 ${bytes}바이트로 줄이면 한 번만 전송한다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const requests = await page.evaluateHandle(async () => {
      const client = window.__mockDaemon!.client;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      const create = client.automationCreate.bind(client);
      const goals: (string | undefined)[] = [];
      client.automationCreate = async params => {
        goals.push(params.spec.writer?.goal);
        return create(params);
      };
      return goals;
    });
    await page.locator(".automation-button").click();
    await page.locator(".automation-ai-intro button").click();
    const goal = page.locator("#automation-goal");
    const counter = page.locator("#automation-content-bytes");
    const submit = page.locator('.automation-form button[type="submit"]');
    await goal.fill(value + extra);
    await expect(counter).toHaveText("4001/4000바이트");
    await submit.click();
    await expect(goal).toBeFocused();
    await expect(goal).toHaveAccessibleDescription(/4001바이트/);
    await expect(goal).toHaveValue(value + extra);
    expect(await requests.jsonValue()).toEqual([]);

    for (const _ of extra) await goal.press("Backspace");
    await expect(goal).toHaveValue(value);
    await expect(counter).toHaveText(`${bytes}/4000바이트`);
    await expect(goal).not.toHaveAttribute("aria-invalid", "true");
    await submit.click();
    await expect(page.locator(".automation-rule [data-rule-status]")).toHaveCount(1);
    expect(await requests.jsonValue()).toEqual([value]);
  });
}

test("AI 목표에 한글과 이모지를 붙여넣으면 4000바이트까지 허용하고 초과 원문은 보존한다", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium의 클립보드와 CDP 붙여넣기 명령을 사용한다.");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const requests = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const create = client.automationCreate.bind(client);
    const goals: (string | undefined)[] = [];
    client.automationCreate = async params => {
      goals.push(params.spec.writer?.goal);
      return create(params);
    };
    return goals;
  });
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  const goal = page.locator("#automation-goal");
  const counter = page.locator("#automation-content-bytes");
  const submit = page.locator('.automation-form button[type="submit"]');
  const cdp = await context.newCDPSession(page);
  async function paste(text: string) {
    await goal.focus();
    await page.evaluate(value => navigator.clipboard.writeText(value), text);
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", commands: ["Paste"] });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV" });
  }

  const prefix = "한".repeat(1332);
  await paste(prefix);
  await expect(counter).toHaveText("3996/4000바이트");
  await paste("🙂");
  await expect(counter).toHaveText("4000/4000바이트");
  await expect(goal).toHaveValue(prefix + "🙂");
  await expect(goal).not.toHaveAttribute("aria-invalid", "true");

  await paste("글");
  await expect(counter).toHaveText("4003/4000바이트");
  await submit.click();
  await expect(goal).toHaveAccessibleDescription(/4003바이트/);
  await expect(goal).toHaveValue(prefix + "🙂글");
  expect(await requests.jsonValue()).toEqual([]);

  await goal.press("Backspace");
  await expect(counter).toHaveText("4000/4000바이트");
  await submit.click();
  await expect(page.locator(".automation-rule [data-rule-status]")).toHaveCount(1);
  expect(await requests.jsonValue()).toEqual([prefix + "🙂"]);
});
