import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const [field, next, outcome] of [
  ["url", "http://localhost:1234/v1", "성공"],
  ["url", "http://localhost:1234/v1", "실패"],
  ["key", "mock-key", "성공"],
] as const) {
  test(`모델 조회 중 ${field} 입력을 직접 교체하면 이전 ${outcome} 응답을 버리고 새 값으로 조회한다`, async ({ page }) => {
    await prepare(page);
    await page.locator(".automation-button").click();
    await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).click();
    const mock = await page.evaluateHandle(field => {
      const requests: (string | null | undefined)[] = [];
      let finish!: (ok: boolean) => void;
      window.__mockDaemon!.client.automationAiModels = async ({ base_url, api_key }) => {
        requests.push(field === "url" ? base_url : api_key);
        if (requests.length > 1) return { ok: true, models: ["new-model"] };
        const ok = await new Promise<boolean>(resolve => { finish = resolve; });
        if (!ok) throw new Error("old-server-error");
        return { ok: true, models: ["old-model"] };
      };
      return { requests, complete: (ok: boolean) => finish(ok) };
    }, field);
    await page.getByRole("button", { name: "Ollama", exact: true }).click();
    const load = page.locator(".automation-ai-model-head button");
    await expect(load).toBeDisabled();
    const input = page.locator(`#automation-ai-${field}`);
    await input.focus();
    await input.evaluate((el: HTMLInputElement, value) => el.setRangeText(value, 0, el.value.length, "end"), next);
    await mock.evaluate((state, ok) => state.complete(ok), outcome === "성공");
    await expect(load).toBeEnabled();
    expect(await input.inputValue()).toBe(next);
    await expect(input).toBeFocused();
    await expect(page.locator("#automation-ai-model")).toHaveValue("");
    await expect(page.locator(".automation-ai-models-fail")).toHaveCount(0);
    expect(await mock.evaluate(state => state.requests.length)).toBe(1);
    await input.press("Tab");
    await expect(page.locator("#automation-ai-model")).toHaveValue("new-model");
    expect(await mock.evaluate(state => state.requests.slice(1))).toEqual([next]);
  });
}

test("모델 목록이 도착한 뒤에도 같은 커서에서 직접 입력을 이어 간다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).click();
  await page.evaluate(() => {
    window.__mockDaemon!.client.automationAiModels = () => new Promise(resolve => {
      window.addEventListener("complete-model-list", () => resolve({ ok: true, models: ["available-model"] }), { once: true });
    });
  });
  await page.getByRole("button", { name: "Ollama", exact: true }).click();
  const field = page.getByRole("textbox", { name: "모델", exact: true });
  await field.fill("my-del");
  await field.evaluate((el: HTMLInputElement) => el.setSelectionRange(3, 3));
  await page.evaluate(() => window.dispatchEvent(new Event("complete-model-list")));
  await expect(page.getByText("모델 1개", { exact: true })).toBeVisible();
  await expect(field).toBeFocused();
  await page.keyboard.type("mo");
  await expect(field).toHaveValue("my-model");

  await page.getByRole("button", { name: "목록에서 고르기" }).press("Enter");
  const list = page.getByRole("combobox", { name: "모델", exact: true });
  await expect(list).toBeFocused();
  await expect(list).toHaveValue("my-model");
  await list.selectOption({ label: "직접 입력…" });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("my-model");
});

test("키 입력 후 Tab으로 모델 불러오기에 이동하면 자동 조회 실패 뒤 같은 버튼에서 재시도한다", async ({ page, browserName }) => {
  await prepare(page);
  await page.locator(".automation-button").press("Enter");
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).press("Enter");
  const mock = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const original = client.automationAiModels.bind(client);
    let calls = 0;
    let fail!: () => void;
    client.automationAiModels = async params => {
      if (++calls !== 2) return original(params);
      return new Promise(resolve => {
        fail = () => resolve({ ok: false, message: "HTTP 503", models: [] });
      });
    };
    return { fail: () => fail(), count: () => calls };
  });
  await page.getByRole("button", { name: "Ollama", exact: true }).press("Enter");
  const list = page.locator("select#automation-ai-model");
  await list.selectOption("gpt-4o-mini");
  const key = page.locator("#automation-ai-key");
  await key.fill("mock-key");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  const load = page.locator(".automation-ai-model-head button");
  await expect(load).toBeDisabled();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(load).toBeFocused();
  await page.keyboard.press("Enter");
  expect(await mock.evaluate(m => m.count())).toBe(2);
  await mock.evaluate(m => m.fail());
  await expect(load).toHaveAccessibleDescription(/HTTP 503/);
  await expect(load).toBeFocused();
  await expect(page.locator("#automation-ai-model")).toHaveValue("gpt-4o-mini");
  await page.keyboard.press("Enter");
  await expect(page.getByText("모델 3개", { exact: true })).toBeVisible();
  await expect(page.locator(".automation-ai-models-fail")).toHaveCount(0);
  await expect(list).toHaveValue("gpt-4o-mini");
  await expect(key).toHaveValue("mock-key");
  expect(await mock.evaluate(m => m.count())).toBe(3);
});

for (const [field, param, limit] of [
  ["label", "label", 120], ["url", "base_url", 512], ["key", "api_key", 4096],
] as const) {
  test(`AI 연결 ${field}의 ${limit}바이트 초과 입력을 자르지 않고 수정 후에만 저장한다`, async ({ page }) => {
    await prepare(page);
    await page.locator(".automation-button").press("Enter");
    await page.locator(".automation-ai-intro button").click();
    const requests = await page.evaluateHandle(param => {
      const client = window.__mockDaemon!.client;
      const save = client.automationAiSet.bind(client);
      const calls = { saved: [] as number[], lookups: 0 };
      client.automationAiModels = async () => {
        calls.lookups++;
        return { ok: true, models: [] };
      };
      client.automationAiSet = request => {
        calls.saved.push(new TextEncoder().encode(request[param] ?? "").length);
        return save(request);
      };
      return calls;
    }, param);
    const base = "http://localhost:11434/";
    await page.locator("#automation-ai-url").fill(base);
    await page.locator("#automation-ai-model").fill("local");
    const input = page.locator(`#automation-ai-${field}`);
    await input.fill("");
    const prefix = field === "url" ? base : "";
    const valid = prefix.padEnd(limit, "a");
    await page.keyboard.insertText(valid + "b");
    const save = page.getByRole("button", { name: "저장하고 확인", exact: true });
    const before = await requests.jsonValue();
    await save.click();
    expect(await requests.jsonValue()).toEqual(before);
    await expect(input).toHaveValue(valid + "b");
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute("aria-invalid", "true");
    // 글자 수가 한도보다 작아도 UTF-8로 한 바이트 넘으면 같은 검증을 거친다.
    await input.fill(valid.slice(0, -2) + "한");
    await save.click();
    await expect(input).toHaveAttribute("aria-invalid", "true");
    expect(await requests.jsonValue()).toEqual(before);
    await input.fill(valid);
    await save.click();
    await expect.poll(() => requests.evaluate(calls => calls.saved)).toEqual([limit]);
  });
}

test("직접 입력한 모델 ID가 200바이트를 넘으면 자르지 않고 수정한 값만 저장한다", async ({ page }) => {
  await prepare(page);
  await page.locator(".automation-button").press("Enter");
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).press("Enter");
  const requests = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    client.automationAiModels = async () => ({ ok: true, models: [] });
    const save = client.automationAiSet.bind(client);
    const models: string[] = [];
    client.automationAiSet = request => {
      models.push(request.model);
      return save(request);
    };
    return models;
  });
  await page.getByRole("button", { name: "Ollama", exact: true }).click();
  const field = page.getByRole("textbox", { name: "모델", exact: true });
  const save = page.getByRole("button", { name: "저장하고 확인", exact: true });
  const valid = "model-" + "a".repeat(194);
  await field.fill("");
  await field.focus();
  await page.keyboard.insertText(valid + "b");
  await save.click();
  expect(await requests.jsonValue()).toEqual([]);
  await expect(field).toHaveValue(valid + "b");
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(field).toHaveAccessibleDescription(/200바이트/);
  await field.fill(valid);
  await save.click();
  await expect.poll(() => requests.jsonValue()).toEqual([valid]);
});
