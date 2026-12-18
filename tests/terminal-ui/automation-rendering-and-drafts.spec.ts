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

test("키보드로 모델 조회 진행과 실패를 확인하고 재시도하면 모델 선택으로 이동한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    let first = true;
    Object.assign(window.__mockDaemon!.client, {
      automationAiGet: async () => ({ config: null, supports_continuous: true }),
      automationAiModels: async () => {
        if (!first) return { ok: true, models: ["local"] };
        first = false;
        await new Promise<void>(resolve => window.addEventListener("finish-models", () => resolve(), { once: true }));
        return { ok: false, models: [], message: "HTTP 503" };
      },
    });
  });
  await page.getByRole("button", { name: "자동 입력", exact: true }).press("Enter");
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).press("Enter");
  const panel = page.locator(".automation-ai");
  await panel.getByRole("button", { name: "Ollama", exact: true }).press("Enter");
  const status = panel.locator(".automation-ai-model-head").getByRole("status");
  await expect(status).toHaveText("모델 목록을 불러오는 중…");
  await page.evaluate(() => window.dispatchEvent(new Event("finish-models")));
  await expect(panel.getByRole("alert")).toContainText("HTTP 503");
  const load = panel.getByRole("button", { name: "모델 불러오기" });
  await expect(load).toHaveAccessibleDescription(/HTTP 503/);
  await load.focus();
  await page.keyboard.press("Tab");
  const model = panel.getByRole("textbox", { name: "모델", exact: true });
  await expect(model).toBeFocused();
  await expect(model).toHaveAccessibleDescription(/HTTP 503/);
  await page.keyboard.press("Shift+Tab");
  await expect(load).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(status).toHaveText("모델 1개");
  await expect(load).not.toHaveAttribute("aria-describedby");
  await page.keyboard.press("Tab");
  await expect(model).toBeFocused();
  await expect(model).not.toHaveAttribute("aria-describedby");
  await page.keyboard.press("Tab");
  await expect(panel.getByRole("button", { name: "목록에서 고르기" })).toBeFocused();
  await page.keyboard.press("Enter");
  const list = panel.getByRole("combobox", { name: "모델", exact: true });
  await expect(list).toBeFocused();
  await page.keyboard.press("l");
  await expect(list).toHaveValue("local");
  await expect(list).not.toHaveAttribute("aria-describedby");
});

test("모델 재조회가 빈 목록을 반환하면 같은 버튼에서 Enter로 재시도하고 기존 선택을 유지한다", async ({ page }) => {
  await prepare(page);
  const calls = await page.evaluateHandle(() => {
    let count = 0;
    Object.assign(window.__mockDaemon!.client, {
      automationAiGet: async () => ({ config: null, supports_continuous: true }),
      automationAiModels: async () => {
        if (++count === 1) return { ok: true, models: ["local", "review"] };
        if (count === 2) {
          await new Promise<void>(resolve => window.addEventListener("empty-models", () => resolve(), { once: true }));
          return { ok: true, models: [] };
        }
        return { ok: true, models: ["updated"] };
      },
    });
    return () => count;
  });
  await page.locator(".automation-button").press("Enter");
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).press("Enter");
  const panel = page.locator(".automation-ai");
  await panel.getByRole("button", { name: "Ollama", exact: true }).press("Enter");
  const model = panel.locator("select#automation-ai-model");
  await model.selectOption("review");
  const load = panel.locator(".automation-ai-model-head button");
  await load.press("Enter");
  await expect(load).toBeDisabled();
  await expect(load).toBeFocused();
  await page.keyboard.press("Enter");
  expect(await calls.evaluate(read => read())).toBe(2);
  await page.evaluate(() => window.dispatchEvent(new Event("empty-models")));
  await expect(panel.getByRole("alert")).toContainText("선택할 수 있는 모델을 받지 못했습니다");
  await expect(model).toHaveValue("review");
  await expect(load).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Enter");
  await expect(model.locator('option[value="updated"]')).toHaveCount(1);
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(model).toHaveValue("review");
  expect(await calls.evaluate(read => read())).toBe(3);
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
  await page.getByRole("button", { name: "변경", exact: true }).press("Enter");
  const url = page.locator("#automation-ai-url");
  await expect(url).toBeFocused();
  await url.fill("http://localhost:9000/v1");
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
