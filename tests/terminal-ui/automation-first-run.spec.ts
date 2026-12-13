import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("첫 연결 실패 뒤 설정을 다시 쓰지 않고 좁은 화면에서 첫 지시를 검토하고 승인한다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 680, height: 540 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const test = client.automationAiTest.bind(client);
    const save = client.automationAiSet.bind(client);
    let checks = 0;
    let saves = 0;
    Object.assign(client, {
      automationAiSet: (params: Parameters<typeof save>[0]) => {
        if (++saves > 1) throw new Error("duplicate save");
        return save(params);
      },
      automationAiTest: () => {
        if (++checks > 1) return test();
        return new Promise(resolve => {
          window.addEventListener("finish-check", () =>
            resolve({ ok: false, message: "service unavailable", elapsed_ms: 50 }), { once: true });
        });
      },
    });
  });
  await page.getByRole("button", { name: "자동 입력", exact: true }).press("Enter");
  const search = page.locator(".automation-side input[type=search]");
  await search.fill("숨겨진 목록");
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).press("Enter");
  const goal = page.locator("#automation-goal");
  await expect(goal).toBeFocused();
  const header = page.locator(".automation-header");
  await expect(header).toBeInViewport({ ratio: 1 });
  await goal.fill("테스트 결과를 검토해 줘");
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await page.keyboard.press(tab);
  const protect = page.getByRole("checkbox", { name: "보호 모드", exact: true });
  await expect(protect).toBeFocused();
  await page.keyboard.press("Space");
  const create = page.locator('.automation-form button[type="submit"]');
  await expect(create).toBeDisabled();
  await page.getByRole("button", { name: "AI 연결로 이동" }).press("Enter");
  await expect(page.locator("#automation-ai-url")).toBeFocused();
  await page.getByRole("button", { name: "Ollama", exact: true }).press("Enter");
  const model = page.getByRole("combobox", { name: "모델", exact: true });
  await model.selectOption("gpt-4o-mini");
  await page.getByRole("button", { name: "저장하고 확인" }).press("Enter");
  await expect(create).toHaveAccessibleDescription(/연결 확인 중/);
  await expect(create).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("finish-check")));
  await expect(page.locator(".automation-ai [role=alert]")).toContainText("service unavailable");
  await expect(create).toBeDisabled();
  await expect(create).toHaveAccessibleDescription(/저장됐지만 연결에 실패/);
  const retry = page.getByRole("button", { name: "연결 확인", exact: true });
  await expect(retry).toBeFocused();
  await expect(header).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await expect(page.locator(".automation-ai [role=status]")).toContainText("연결됨");
  await expect(create).toHaveAccessibleDescription(/승인해야 입력/);
  await expect(goal).toHaveValue("테스트 결과를 검토해 줘");
  await expect(protect).toBeChecked();
  await create.press("Enter");

  await expect(search).toHaveValue("");
  const rule = page.locator(".automation-rule");
  const status = rule.locator("[data-rule-status]");
  await expect(status).toBeFocused();
  await expect(status).toHaveAccessibleDescription(/지금 작성/);
  await expect(status).toBeInViewport({ ratio: 1 });
  await page.keyboard.press(tab);
  await expect(rule.getByRole("button", { name: /^지금 작성/ })).toBeFocused();
  await page.keyboard.press("Enter");
  const draft = rule.locator(".automation-review-text");
  await expect(draft).toBeFocused();
  await expect(draft).toBeInViewport({ ratio: 1 });
  await expect(header).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await expect(rule).toContainText("0회");
  await expect(draft).toBeFocused();
  await page.keyboard.press(tab);
  await expect(rule.getByRole("button", { name: /^승인하고 전송/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(rule).toContainText("승인됨");
  await expect(rule).toContainText("1회");
});

test("연결 확인 도중 터미널로 나갔다 돌아와도 실패한 설정으로 규칙을 만들지 않는다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    Object.assign(client, {
      automationAiTest: () => new Promise((_, reject) => {
        window.addEventListener("offline", () => reject(new Error("offline")), { once: true });
      }),
    });
  });
  const open = page.locator(".automation-button");
  await open.click();
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).click();
  await page.locator("#automation-goal").fill("검토");
  await page.getByRole("button", { name: "연결 확인", exact: true }).click();
  await page.locator(".automation-return").click();
  await open.click();
  const create = page.locator('.automation-form button[type="submit"]');
  await expect(create).toHaveAccessibleDescription(/연결 확인 중/);
  await expect(create).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(page.locator(".automation-ai [role=alert]")).toContainText("offline");
  await expect(create).toBeDisabled();
  await expect(page.locator("#automation-goal")).toHaveValue("검토");
  await page.getByRole("button", { name: "변경", exact: true }).press("Enter");
  await expect(page.locator(".automation-ai")).toContainText("모든 AI 규칙");
  await page.locator(".automation-ai").getByRole("button", { name: "취소" }).press("Enter");
  await expect(create).toBeDisabled();
  await expect(page.locator(".automation-ai [role=alert]")).toContainText("offline");
});
