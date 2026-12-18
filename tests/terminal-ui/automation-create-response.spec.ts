import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("AI 규칙을 저장하면 제목과 미리보기에서 목표의 연속 공백을 구분할 수 있다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
    base_url: "http://localhost:11434/v1", model: "local",
  }));
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  const goal = '파일 "a   b.txt" 확인';
  await page.locator("#automation-goal").fill(goal);
  await page.locator('.automation-form button[type="submit"]').click();
  const card = page.locator(".automation-rule");
  await expect(card).toBeVisible();
  expect(await page.evaluate(async () =>
    (await window.__mockDaemon!.client.automationList()).rules[0].spec.writer?.goal)).toBe(goal);
  const toggle = card.locator(".automation-rule-toggle");
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  const preview = card.locator(".automation-rule-text code");
  await expect(preview).toBeVisible();
  // 화면에 표시되는 공백을 비교한다. toHaveText는 연속 공백을 한 칸으로 정규화한다.
  expect(await preview.innerText()).toContain(goal);
  expect(await card.locator(".automation-rule-title").innerText()).toContain(goal);
});

test("AI 규칙의 미완성 숫자를 빈 한도로 저장하지 않고 수정 후 제출한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const requests = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const create = client.automationCreate.bind(client);
    const limits: (number | null | undefined)[] = [];
    client.automationCreate = async params => {
      limits.push(params.spec.stall_limit);
      return create(params);
    };
    return limits;
  });
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  const goal = page.locator("#automation-goal");
  await goal.fill("빌드 결과 확인");
  await page.locator(".automation-advanced summary").click();
  const limit = page.locator("#automation-stall");
  await limit.fill("");
  await limit.press("-");
  expect(await limit.evaluate((input: HTMLInputElement) => input.validity.badInput)).toBe(true);
  const submit = page.locator('.automation-form button[type="submit"]');
  await submit.click();
  await expect(limit).toBeFocused();
  await expect(limit).toHaveAccessibleDescription(/변경 없는 차례 한도는 1에서 20/);
  await expect(goal).toHaveValue("빌드 결과 확인");
  expect(await requests.jsonValue()).toEqual([]);
  await limit.fill("3");
  await submit.click();
  await expect.poll(() => requests.jsonValue()).toEqual([3]);
});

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

test("AI 생성 성공으로 폼이 초기화돼도 더블클릭의 두 번째 클릭은 기본 규칙을 만들지 않는다", async ({ page }) => {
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
  await page.locator("#automation-goal").fill("작업 현황 확인");
  const submit = page.locator('.automation-form button[type="submit"]');
  await submit.click();
  const rules = page.locator(".automation-rule [data-rule-status]");
  await expect(rules).toHaveCount(1);
  await expect(submit).toBeEnabled();
  // 첫 응답이 두 클릭 사이에 도착하는 순서를 타이머 없이 고정한다.
  const canceled = await submit.evaluate(button => !button.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
  ));
  expect(canceled).toBe(true);
  expect(await requests.jsonValue()).toEqual(["작업 현황 확인"]);
  await expect(rules).toHaveCount(1);
});

for (const action of ["더블클릭", "렌더 전 연속 클릭"]) {
  test(`AI 규칙 생성이 즉시 실패해도 ${action} 재시도는 한 번만 제출하고 새 Enter로 재시도한다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const requests = await page.evaluateHandle(async () => {
      const client = window.__mockDaemon!.client;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      const create = client.automationCreate.bind(client);
      const goals: (string | undefined)[] = [];
      client.automationCreate = async params => {
        goals.push(params.spec.writer?.goal);
        if (goals.length <= 2) throw new Error("offline");
        return create(params);
      };
      return goals;
    });
    await page.locator(".automation-button").click();
    await page.locator(".automation-ai-intro button").click();
    const goal = page.locator("#automation-goal");
    const submit = page.locator('.automation-form button[type="submit"]');
    await goal.fill("작업 현황 확인");
    await submit.dblclick();
    expect(await requests.jsonValue()).toEqual(["작업 현황 확인"]);
    const alert = page.locator("#automation-form-error[role=alert]");
    await expect(alert).toContainText(/요청이 처리됐는지 확인할 수 없습니다.*offline/);
    await expect(goal).toHaveValue("작업 현황 확인");
    const retry = page.locator(".automation-creation-failure button");
    if (action === "더블클릭") {
      await retry.dblclick();
    } else {
      await retry.evaluate((button: HTMLButtonElement) => {
        button.click();
        button.click();
      });
    }
    expect(await requests.jsonValue()).toEqual(["작업 현황 확인", "작업 현황 확인"]);
    await expect(retry).toHaveAccessibleDescription(/offline.*같은 규칙이 이미 저장됐는지 확인/);
    await expect(goal).toHaveValue("작업 현황 확인");
    const keyboardTarget = action === "더블클릭" ? submit : retry;
    await keyboardTarget.press("Enter");
    await expect(page.locator(".automation-rule [data-rule-status]")).toHaveCount(1);
    await expect(alert).toHaveCount(0);
    await expect(retry).toHaveCount(0);
    expect(await requests.jsonValue()).toEqual(Array(3).fill("작업 현황 확인"));
  });
}

test("AI 목표의 Enter는 줄을 바꾸고 이름란의 반복 Enter는 실패한 생성을 재시도하지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const probe = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const create = client.automationCreate.bind(client);
    const goals: (string | undefined)[] = [];
    let submits = 0;
    document.addEventListener("submit", event => {
      if (event.target instanceof HTMLFormElement && event.target.matches(".automation-form")) submits++;
    }, true);
    client.automationCreate = async params => {
      goals.push(params.spec.writer?.goal);
      if (goals.length === 1) throw new Error("offline");
      return create(params);
    };
    return () => ({ submits, goals });
  });
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  const goal = page.locator("#automation-goal");
  await goal.fill("첫 줄");
  await goal.press("Enter");
  await page.keyboard.insertText("둘째 줄");
  const text = "첫 줄\n둘째 줄";
  await expect(goal).toHaveValue(text);
  expect(await probe.evaluate(read => read())).toEqual({ submits: 0, goals: [] });
  await page.locator(".automation-advanced summary").click();
  const name = page.locator("#automation-name");
  await name.fill("검토");
  await page.keyboard.down("Enter");
  await expect(page.locator("#automation-form-error")).toContainText("offline");
  await expect(name).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await probe.evaluate(read => read())).toEqual({ submits: 1, goals: [text] });
  await expect(name).toHaveValue("검토");
  await expect(goal).toHaveValue(text);
  await page.keyboard.press("Enter");
  await expect(page.locator(".automation-rule [data-rule-status]")).toHaveCount(1);
  expect(await probe.evaluate(read => read())).toEqual({ submits: 2, goals: [text, text] });
});

test("좁은 화면에서 대기 시간 입력란의 Enter로 생성해도 새 규칙의 상태로 이동한다", async ({ page }) => {
  await prepare(page);
  await page.locator(".automation-button").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#automation-text").fill("작업 결과 확인");
  const idle = page.locator("#automation-idle");
  await idle.fill("3");
  await idle.press("Enter");
  const status = page.locator(".automation-rule [data-rule-status]");
  await expect(status).toHaveCount(1);
  await expect(status).toBeFocused({ timeout: 1500 });
  await expect(status).toBeInViewport({ ratio: 1 });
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
