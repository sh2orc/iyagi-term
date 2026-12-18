import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const field of ["이름", "목표"]) {
  test(`AI 규칙 ${field}의 한글 조합 중 Enter는 입력을 유지하고 확정 후 만들기만 한 번 제출한다`, async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "Chromium CDP의 IME 조합 상태를 사용한다.");
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const probe = await page.evaluateHandle(async () => {
      const client = window.__mockDaemon!.client;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      const create = client.automationCreate.bind(client);
      const requests: { name: string; goal?: string }[] = [];
      client.automationCreate = async params => {
        requests.push({ name: params.spec.name, goal: params.spec.writer?.goal });
        return create(params);
      };
      // 생성 전 목록 조회가 끝나기 전에도 암시적 제출을 감지한다.
      let submits = 0;
      document.addEventListener("submit", event => {
        if (event.target instanceof HTMLFormElement && event.target.matches(".automation-form")) submits++;
      }, true);
      return () => ({ submits, requests });
    });
    await page.locator(".automation-button").click();
    await page.locator(".automation-ai-intro button").click();
    const goal = page.locator("#automation-goal");
    const name = page.locator("#automation-name");
    await goal.fill("첫 줄\n검토");
    await page.locator(".automation-advanced summary").click();
    await name.fill("작업");
    const input = field === "이름" ? name : goal;
    await input.press("End");
    const prefix = await input.inputValue();
    const events = await input.evaluateHandle(el => {
      const state = { composingEnter: false, committed: "" };
      // 폼의 조합 보호 핸들러가 전파를 멈추기 전에 관찰한다.
      document.addEventListener("keydown", event => {
        if (event.target === el && event.key === "Enter") state.composingEnter = event.isComposing;
      }, true);
      el.addEventListener("compositionend", event => {
        if (event instanceof CompositionEvent) state.committed = event.data;
      });
      return state;
    });
    const cdp = await page.context().newCDPSession(page);
    for (const text of ["ㅎ", "하", "한"]) {
      await cdp.send("Input.imeSetComposition", { text, selectionStart: 1, selectionEnd: 1 });
      await expect(input).toHaveValue(prefix + text);
    }
    await page.keyboard.press("Enter");
    expect(await events.evaluate(state => state.composingEnter)).toBe(true);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(prefix + "한");
    expect(await probe.evaluate(read => read())).toEqual({ submits: 0, requests: [] });

    // CDP에는 OS 입력기가 없으므로 아직 조합 중이면 직접 확정한다.
    if (!await events.evaluate(state => state.committed)) await cdp.send("Input.insertText", { text: "한" });
    expect(await events.evaluate(state => state.committed)).toBe("한");
    await expect(input).toHaveValue(prefix + "한");
    expect(await probe.evaluate(read => read())).toEqual({ submits: 0, requests: [] });
    await page.locator('.automation-form button[type="submit"]').click();
    await expect(page.locator(".automation-rule [data-rule-status]")).toHaveCount(1);
    expect(await probe.evaluate(read => read())).toEqual({
      submits: 1,
      requests: [{ name: field === "이름" ? "작업한" : "작업", goal: field === "목표" ? "첫 줄\n검토한" : "첫 줄\n검토" }],
    });
  });
}
