import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("최근 기록은 100건씩 더 펼치고 다시 열면 최신 100건으로 돌아온다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const history = Array.from({ length: 250 }, (_, index) => ({
      rule_id: "r-history", change: "fired", session_id: null, name: "driver", text: `step ${index}`, at_ms: 10_000 - index,
    }));
    const rule = {
      rule_id: "r-history", status: "active", ended_reason: null, created_at_ms: 1, updated_at_ms: 1,
      spec: {
        name: "driver", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "continue", submit: true, stop_phrase: null, max_fires: null, pause_on_user_input: true,
      },
      targets: [],
    };
    Object.assign(window.__mockDaemon!.client, { automationList: async () => ({ rules: [rule], history }) });
  });
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  const disclosure = page.locator(".automation-history-disclosure");
  await disclosure.locator("summary").click();
  await expect(disclosure.locator(".automation-history-row")).toHaveCount(100);
  await disclosure.getByRole("button", { name: "이전 기록 100건 더 보기" }).click();
  await expect(disclosure.locator(".automation-history-row")).toHaveCount(200);
  await disclosure.getByRole("button", { name: "이전 기록 50건 더 보기" }).click();
  await expect(disclosure.locator(".automation-history-row")).toHaveCount(250);

  await disclosure.locator(":scope > summary").click();
  await disclosure.locator(":scope > summary").click();
  await expect(disclosure.locator(".automation-history-row")).toHaveCount(100);
});

test("반복·Enter 설정만 바꿔도 자동 입력 화면을 나갔다 돌아오면 보존한다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  await page.getByRole("radio", { name: "반복", exact: true }).press("Space");
  await page.getByRole("spinbutton", { name: "간격", exact: true }).fill("3");
  await page.getByRole("checkbox", { name: "입력 후 Enter 누르기" }).press("Space");
  await page.getByRole("button", { name: /터미널로/ }).click();
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();

  await expect(page.getByRole("radio", { name: "반복", exact: true })).toBeChecked();
  await expect(page.getByRole("spinbutton", { name: "간격", exact: true })).toHaveValue("3");
  await expect(page.getByRole("checkbox", { name: "입력 후 Enter 누르기" })).not.toBeChecked();
});

test("AI 연결 저장이 끝나기까지 연결 필드와 프리셋은 비활성화된다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const browser = window as unknown as { __releaseAiSave?: () => void };
    Object.assign(window.__mockDaemon!.client, {
      automationAiGet: async () => ({
        config: { base_url: "http://localhost:8000/v1", model: "local", has_key: true }, supports_continuous: true,
      }),
      automationAiModels: async () => ({ ok: true, models: ["local"], message: null }),
      automationAiTest: async () => ({ ok: true, message: "OK", elapsed_ms: 1 }),
      automationAiSet: (params: { base_url: string; model: string }) => new Promise((resolve) => {
        browser.__releaseAiSave = () => resolve({
          config: { base_url: params.base_url, model: params.model, has_key: true }, supports_continuous: true,
        });
      }),
    });
  });
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).click();
  await page.getByRole("button", { name: "변경", exact: true }).click();
  await page.locator("#automation-ai-url").fill("http://localhost:9000/v1");
  await page.getByRole("button", { name: "저장하고 확인", exact: true }).click();
  await expect.poll(() => page.evaluate(() => typeof (window as unknown as { __releaseAiSave?: () => void }).__releaseAiSave)).toBe("function");

  const panel = page.locator(".automation-ai");
  await expect(panel).toHaveAttribute("aria-busy", "true");
  await expect(page.locator("#automation-ai-url")).toBeDisabled();
  await expect(page.locator("#automation-ai-key")).toBeDisabled();
  await expect(page.locator("#automation-ai-model")).toBeDisabled();
  await expect(panel.getByRole("button", { name: "Ollama", exact: true })).toBeDisabled();
  await page.evaluate(() => (window as unknown as { __releaseAiSave?: () => void }).__releaseAiSave?.());
  await expect(panel).toHaveAttribute("aria-busy", "false");
  await expect(panel.locator(".automation-ai-summary")).toContainText("localhost:9000");
});
