import { expect, test, type Locator } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { expandRuleCard, prepare } from "../mission-ui/helpers";

test.use({ isMobile: true, hasTouch: true });

test("320×667에서 키보드가 열려도 AI 목표와 규칙 이름이 만들기 버튼에 가려지지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" }));
  await page.locator(".automation-button").tap();
  await page.setViewportSize({ width: 320, height: 667 });
  const form = page.locator(".automation-form");
  const submit = form.locator('button[type="submit"]');
  const keyboard = (open: boolean) => page.evaluate(open => {
    const viewport = window.visualViewport!;
    if (open) Object.defineProperty(viewport, "height", { configurable: true, value: 350 });
    else Reflect.deleteProperty(viewport, "height");
    viewport.dispatchEvent(new Event("resize"));
  }, open);
  const check = async (input: Locator) => {
    await expect(input).toBeFocused();
    await expect(input).toBeInViewport({ ratio: 1 });
    await expect.poll(() => input.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      const footer = document.querySelector(".automation-form-actions")!.getBoundingClientRect();
      const body = document.querySelector(".automation-body")!;
      return bounds.top >= body.getBoundingClientRect().top && bounds.bottom <= footer.top
        && footer.bottom <= window.visualViewport!.height && body.scrollWidth === body.clientWidth;
    })).toBe(true);
  };
  await form.locator(".automation-ai-intro button").tap();
  const goal = form.locator("#automation-goal");
  await goal.tap();
  await keyboard(true);
  await page.keyboard.insertText("빌드 결과 검토");
  await check(goal);
  await keyboard(false);
  await form.locator(".automation-advanced > summary").tap();
  const name = form.locator("#automation-name");
  await name.tap();
  await keyboard(true);
  await page.keyboard.insertText("검토 규칙");
  await check(name);
  await keyboard(false);
  await page.setViewportSize({ width: 320, height: 350 });
  await check(name);
  await page.setViewportSize({ width: 320, height: 667 });
  await expect(goal).toHaveValue("빌드 결과 검토");
  await expect(name).toHaveValue("검토 규칙");
  expect(await page.locator(".automation-body").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await keyboard(true);
  await check(name);
  await submit.tap();
  await keyboard(false);
  await expect(page.locator(".automation-rule")).toContainText("검토 규칙");
});

async function checkFormTouchTargets(form: Locator, width: number) {
  const small = await form.locator("input:visible, select:visible, textarea:visible, button:visible, summary:visible")
    .evaluateAll(elements => elements.flatMap(el => {
      const target = el instanceof HTMLInputElement && el.matches('[type="checkbox"], [type="radio"]')
        ? el.labels?.[0] ?? el : el;
      const rect = target.getBoundingClientRect();
      return rect.width < 44 || rect.height < 44
        ? [`${el.id || target.textContent}: ${rect.width}×${rect.height}`] : [];
    }));
  expect.soft(small, `${width}px`).toEqual([]);
  expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
}

test("320px와 375px AI 자동 입력 폼의 터치 영역은 라벨을 포함해 44px 이상이다", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" }));
  await page.locator(".automation-button").tap();
  await page.setViewportSize({ width: 320, height: 568 });
  const form = page.locator(".automation-form");
  await form.locator(".automation-ai-intro button").tap();
  await form.locator("#automation-goal").tap();
  await page.keyboard.insertText("빌드 결과 검토");
  await form.locator(".automation-handoff-details > summary").tap();
  await form.locator(".automation-advanced > summary").tap();
  for (const [width, height] of [[320, 568], [375, 667]]) {
    await page.setViewportSize({ width, height });
    await expect(form.locator("#automation-name")).toBeVisible();
    await checkFormTouchTargets(form, width);
  }
  await form.locator('button[type="submit"]').tap();
  await expect(page.locator(".automation-rule [data-rule-status]")).toHaveCount(1);
});

test("320×667에서 200% 확대해도 시간 단위와 규칙 상태가 보이고 제안을 적용할 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    client.mockNextInstruction = "빌드 검토\n테스트 확인";
  });
  await page.locator(".automation-button").tap();
  const body = page.locator(".automation-body");
  await expect(body).toBeVisible();
  await page.setViewportSize({ width: 320, height: 667 });
  await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
  const checkWidth = async (area: Locator) => {
    expect(await area.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  };
  await checkWidth(body);
  const unit = page.locator("#automation-idle-unit");
  await unit.scrollIntoViewIfNeeded();
  await expect(unit).toBeInViewport({ ratio: 1 });
  await page.locator(".automation-ai-intro button").tap();
  await page.keyboard.insertText("빌드 결과 검토");
  await page.locator("#automation-protected").check();
  await page.locator('.automation-form button[type="submit"]').tap();
  const rule = page.locator(".automation-rule");
  const phase = rule.locator(".automation-target .automation-phase");
  await expect(rule).toBeVisible();
  await checkWidth(body);
  await checkWidth(rule);
  await phase.scrollIntoViewIfNeeded();
  await expect(phase).toBeInViewport({ ratio: 1 });
  await checkWidth(phase);
  await rule.getByRole("button", { name: /^지금 작성/ }).tap();
  await rule.getByRole("button", { name: "줄별 검토 및 수정" }).tap();
  await rule.getByLabel("2번 입력 처리").selectOption("reject");
  await rule.getByRole("button", { name: "선택 검증" }).tap();
  await expect(rule.locator(".automation-fields pre")).toHaveText("빌드 검토");
  await rule.getByRole("button", { name: /^선택 적용 · / }).tap();
  await expect(rule.locator(".automation-review-text")).toHaveText("빌드 검토");
  await checkWidth(rule);
  await checkWidth(body);
});

for (const [width, height] of [[320, 667], [768, 1024]]) {
  test(`${width}px에서 긴 생성 오류를 끝까지 읽고 목표를 고쳐 다시 제출할 수 있다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const release = await page.evaluateHandle(async () => {
      const client = window.__mockDaemon!.client;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      const create = client.automationCreate.bind(client);
      let finish!: () => void;
      client.automationCreate = async params => {
        client.automationCreate = create;
        await new Promise<void>(resolve => { finish = resolve; });
        throw new Error("HTTP 503 " + "ServiceUnavailable".repeat(100) + " 다시 시도하세요.");
      };
      return () => finish();
    });
    await page.locator(".automation-button").tap();
    await page.setViewportSize({ width, height });
    await page.locator(".automation-ai-intro button").tap();
    const goal = page.locator("#automation-goal");
    const submit = page.locator('.automation-form button[type="submit"]');
    await goal.fill("빌드 검토");
    await submit.tap();
    const notice = page.locator("#automation-submit-notice");
    await expect(notice).toContainText("만드는 중");
    for (const control of [notice, submit]) {
      await expect(control).toBeVisible();
      await expect(control).toBeInViewport({ ratio: 1 });
      expect(await control.evaluate(el =>
        el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight
      )).toBe(true);
    }
    await release.evaluate(finish => finish());
    const error = page.locator("#automation-form-error");
    await expect(error).toContainText("다시 시도하세요.");
    await expect(error).toBeInViewport({ ratio: 1 });
    await expect(submit).toBeInViewport({ ratio: 1 });
    expect(await page.locator(".automation-body").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(await error.evaluate(el => {
      el.scrollTop = el.scrollHeight;
      return el.scrollWidth <= el.clientWidth && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    })).toBe(true);
    await goal.evaluate(el => el.scrollIntoView({ block: "center" }));
    expect(await goal.evaluate(el => {
      const { left, width, top, bottom } = el.getBoundingClientRect();
      return [top + 3, bottom - 3].every(y => el.contains(document.elementFromPoint(left + width / 2, y)));
    })).toBe(true);
    await goal.tap();
    await page.keyboard.insertText(" 수정");
    await expect(goal).toHaveValue(/수정/);
    await submit.tap();
    await expect(page.locator(".automation-rule [data-rule-status]")).toHaveCount(1);
  });
}

for (const [width, height] of [[320, 568], [375, 667]]) {
  test(`${width}px에서 200% 확대해도 AI 목표와 만들기 버튼이 가려지지 않고 안내를 끝까지 읽는다`, async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const release = await page.evaluateHandle(async () => {
      const client = window.__mockDaemon!.client;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      client.automationCreate = async () => {
        await pending;
        throw new Error("HTTP 503 " + "ServiceUnavailable".repeat(20) + " 다시 시도하세요.");
      };
      return finish;
    });
    await page.locator(".automation-button").tap();
    await page.setViewportSize({ width, height });
    await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
    await page.locator(".automation-ai-intro button").tap();
    const goal = page.locator("#automation-goal");
    await expect(goal).toBeFocused();
    await page.keyboard.insertText("빌드 검토");
    await expect(goal).toBeInViewport({ ratio: 1 });
    await expect(page.locator("#automation-content-bytes")).toBeInViewport({ ratio: 1 });
    const submit = page.locator('.automation-form button[type="submit"]');
    await submit.press("Enter");
    const notice = page.locator("#automation-submit-notice");
    await expect(notice).toContainText("만드는 중");
    await expect(submit).toBeInViewport({ ratio: 1 });
    await notice.evaluate(el => el.scrollIntoView({ block: "center" }));
    await expect(notice).toBeInViewport({ ratio: 1 });
    await release.evaluate(finish => finish());
    const error = page.locator("#automation-form-error");
    await expect(error).toContainText("다시 시도하세요.");
    await expect(submit).toBeInViewport({ ratio: 1 });
    await expect(goal).toHaveValue("빌드 검토");
    expect(await page.locator(".automation-body").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    for (const edge of ["start", "end"] as const) {
      expect(await error.evaluate((el, block) => {
        el.scrollIntoView({ block });
        const rect = el.getBoundingClientRect();
        const y = block === "start" ? rect.top + 2 : rect.bottom - 2;
        return el.scrollWidth <= el.clientWidth && el.contains(document.elementFromPoint(rect.left + 5, y));
      }, edge)).toBe(true);
    }
  });

  test(`${width}px에서 AI 규칙 재시도에 Tab으로 이동하면 긴 오류와 복구 안내가 함께 보인다`, async ({ page, browserName }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const message = "HTTP 503 " + "ServiceUnavailable".repeat(20) + " 연결을 확인하세요.";
    const goals = await page.evaluateHandle(async error => {
      const client = window.__mockDaemon!.client;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      const create = client.automationCreate.bind(client);
      const requests: (string | undefined)[] = [];
      client.automationCreate = async params => {
        requests.push(params.spec.writer?.goal);
        if (requests.length === 1) throw new Error(error);
        return create(params);
      };
      return requests;
    }, message);
    await page.locator(".automation-button").press("Enter");
    await page.setViewportSize({ width, height });
    await page.locator(".automation-ai-intro button").press("Enter");
    const goal = page.locator("#automation-goal");
    await expect(goal).toBeFocused();
    await page.keyboard.insertText("빌드 결과 검토");
    async function tabTo(target: Locator) {
      for (let i = 0; i < 55 && !await target.evaluate(el => el === document.activeElement); i++) {
        await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
      }
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport({ ratio: 1 });
    }
    await tabTo(page.locator('.automation-form button[type="submit"]'));
    await page.keyboard.press("Enter");
    await expect(page.locator("#automation-form-error")).toContainText(message);
    await expect(goal).toHaveValue("빌드 결과 검토");
    const card = page.locator(".automation-creation-failure");
    await tabTo(card.getByRole("button"));
    await expect(card.locator(".automation-error")).toBeInViewport({ ratio: 1 });
    await expect(card.locator(".automation-hint")).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Space");
    await expect(page.locator(".automation-rule [data-rule-status]")).toHaveCount(1);
    expect(await goals.jsonValue()).toEqual(["빌드 결과 검토", "빌드 결과 검토"]);
  });
}

test("좁은 화면에서 실패 기록을 펼치면 긴 규칙 이름과 상세 사유를 끝까지 읽을 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const name = "release-verification-production-ap-southeast-nightly-backend";
  await page.evaluate(name => {
    const history = [{
      rule_id: "old", name, event_id: "event-1", at_ms: 1700000000000, change: "failed",
      reason_code: "submit-timeout", detail: "timeout-" + "x".repeat(80),
    }];
    Object.assign(window.__mockDaemon!.client, {
      automationList: async () => ({ rules: [], history }),
      automationHistoryPage: async () => ({ history, pending_save: false }),
    });
  }, name);
  await page.locator(".automation-button").tap();
  await page.setViewportSize({ width: 320, height: 568 });
  await page.locator(".automation-history-disclosure > summary").tap();
  const row = page.locator(".automation-history-row");
  await row.locator(".automation-history-text summary").tap();
  await expect(row.locator(".automation-history-rule")).toHaveText(name);
  await expect(row.locator(".automation-history-copy-detail")).toBeVisible();
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 568 });
    for (const selector of [".automation-history-row", ".automation-history-rule", ".automation-history-copy-detail", ".automation-history-text dl"]) {
      const overflow = await page.locator(selector).evaluate(el => el.scrollWidth - el.clientWidth);
      expect.soft(overflow, `${width}px ${selector}`).toBeLessThanOrEqual(1);
    }
    const copy = row.locator(".automation-history-copy button");
    await copy.scrollIntoViewIfNeeded();
    await expect(copy).toBeInViewport({ ratio: 1 });
  }
  await row.locator(".automation-history-text summary").tap();
  await expect(row.locator(".automation-history-copy-detail")).toHaveCount(0);
});

test("320px에서 Tab과 방향키로 자동 입력 대상을 고를 때 초점 라벨이 화면에 남는다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await page.locator(".automation-button").tap();
  await page.setViewportSize({ width: 320, height: 568 });
  await page.locator(".automation-jump").first().tap();
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await page.keyboard.press(tab);
  await expect(page.locator(".automation-ai-intro button")).toBeFocused();
  for (const [key, value] of [[tab, "sessions"], ["ArrowRight", "all"]]) {
    await page.keyboard.press(key);
    const radio = page.locator(`input[name="automation-target"][value="${value}"]`);
    await expect(radio).toBeFocused();
    await expect(radio).toBeChecked();
    await expect(page.locator("label").filter({ has: radio })).toBeInViewport({ ratio: 1 });
  }
});

test("320px 규칙 편집에서 저장 전 실행 조건을 끝까지 읽고 해당 항목으로 이동한다", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await page.evaluate(() => window.__mockDaemon!.client.automationCreate({ spec: {
    name: "배포 확인", target: { kind: "all" }, agents: null, trigger: { kind: "idle", quiet_ms: 12 * 60 * 60 * 1000 },
    text: "echo ready", protected: true, submit: true, max_fires: 3, pause_on_user_input: true,
  } }));
  await page.locator(".automation-button").tap();
  await page.setViewportSize({ width: 320, height: 568 });
  await expandRuleCard(page);
  await page.locator(".automation-rule").getByRole("button", { name: /^편집/ }).tap();
  const form = page.locator(".automation-form");
  await expect(form.locator("#automation-form-title")).toContainText("편집");
  const trigger = form.locator(".automation-plan button").filter({ hasText: "출력이 12시간 없으면" });
  const label = trigger.locator("b");
  await expect(label).toBeVisible();
  expect(await label.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await trigger.tap();
  await expect(form.locator('[name="automation-trigger"]:checked')).toBeFocused();
});

test("320px 영어 텍스트 규칙 편집에서 Enter 전송 여부를 끝까지 읽고 변경해 저장한다", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await page.locator(".lang-toggle").tap();
  await page.evaluate(() => window.__mockDaemon!.client.automationCreate({ spec: {
    name: "Review", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
    text: "Review the draft", submit: true, pause_on_user_input: true,
  } }));
  await page.locator(".automation-button").tap();
  await page.setViewportSize({ width: 320, height: 568 });
  await expandRuleCard(page);
  await page.locator(".automation-rule").getByRole("button", { name: /^Edit · Review/ }).tap();
  const form = page.locator(".automation-form");
  const text = form.locator("#automation-text");
  await expect(text).toHaveValue("Review the draft");
  await text.fill("Review the revised draft");
  const delivery = form.getByRole("button", { name: "Delivery · Type and press Enter" });
  const label = delivery.locator("b");
  await expect(label).toBeVisible();
  expect(await label.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await delivery.tap();
  const enter = form.locator("#automation-submit-enter");
  await expect(enter).toBeInViewport();
  await checkFormTouchTargets(form, 320);
  await enter.uncheck();
  await expect(form.locator(".automation-plan")).toContainText("Type only");
  await form.locator('button[type="submit"]').tap();
  await expect.poll(() => page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).rules[0].spec))
    .toMatchObject({ text: "Review the revised draft", submit: false });
});

test("320px에서 재시도 버튼이 있는 접힌 규칙도 이름으로 구분할 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const rule = await client.automationCreate({ spec: {
      name: "배포 검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "변경 검토" }, submit: true, pause_on_user_input: true,
    } });
    rule.targets[0].reason_code = "ai-error";
    client.seedAutomationRules([rule]);
  });
  await page.locator(".automation-button").tap();
  await page.setViewportSize({ width: 320, height: 568 });
  const card = page.locator(".automation-rule");
  const toggle = card.locator(".automation-rule-toggle");
  if (await toggle.getAttribute("aria-expanded") === "true") await toggle.tap();
  await expect(card.locator(".automation-rule-retry")).toBeVisible();
  const title = card.locator(".automation-rule-title");
  await expect(title).toHaveText("배포 검토");
  expect(await title.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await card.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test("세로로 돌려도 자동 입력 생성·규칙 목록·실행 기록을 유지하고 나가면 모바일 홈으로 돌아간다", async ({ page }) => {
  const landscape = { width: 844, height: 390 };
  const portrait = { width: 390, height: 844 };
  await page.setViewportSize(landscape);
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
    base_url: "http://localhost:11434/v1", model: "local",
  }));
  await page.locator(".automation-button").tap();
  await page.locator(".automation-ai-intro button").tap();
  const goal = page.locator("#automation-goal");
  await goal.fill("변경 검토");
  await page.setViewportSize(portrait);
  await expect(goal).toBeFocused();
  await expect(goal).toHaveValue("변경 검토");
  await goal.fill("변경 검토 후 결과 정리");
  await page.locator('.automation-form button[type="submit"]').tap();

  const card = page.locator(".automation-rule");
  await expect(card).toHaveCount(1);
  await card.getByRole("button", { name: /^지금 보내기/ }).tap();
  const history = page.locator(".automation-history-disclosure");
  await history.locator(":scope > summary").tap();
  const result = history.locator(".automation-history-row").first();
  await expect(result).toContainText("보냄");
  await page.setViewportSize(landscape);
  await expect(result).toBeVisible();
  await page.setViewportSize(portrait);
  await expect(result).toBeVisible();
  await expect(page.locator(".automation-return")).toBeInViewport({ ratio: 1 });
  // 본문에서 넘침을 가려도 접힌 행의 상세 근거와 펼치기 단추가 잘리면 안 된다.
  for (const change of ["created", "fired"]) {
    const row = history.locator(`.automation-history-row.change-${change}.collapsed`);
    await expect(row).toBeVisible();
    const expand = row.getByRole("button", { name: /^펼치기 · / });
    await expect(expand).toHaveAttribute("aria-expanded", "false");
    for (const control of [row.locator(".automation-history-text:not([open]) > summary"), expand]) {
      await expect(control).toBeVisible();
      const box = (await control.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(portrait.width);
    }
    const overflow = await row.evaluate(el => el.scrollWidth - el.clientWidth);
    expect(overflow, `접힌 ${change} 기록 행의 가로 넘침(px)`).toBeLessThanOrEqual(1);
  }
  expect(await page.locator(".automation-body").evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect(await page.evaluate(async () => {
    const { rules } = await window.__mockDaemon!.client.automationList();
    return rules.map(rule => [rule.spec.writer?.goal, rule.targets[0].fires]);
  })).toEqual([["변경 검토 후 결과 정리", 1]]);

  await page.locator(".automation-return").tap();
  await expect(page.locator(".mobile-home-header")).toBeVisible();
  await expect(page.locator(".automation-page")).toHaveCount(0);
});

for (const width of [320, 375]) {
  test(`${width}px에서 긴 AI 모델명이 폼을 가로로 밀지 않고 연결 추가 취소 후 목표를 제출한다`, async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
    await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
      base_url: "http://localhost:11434/v1", model: "openai/gpt-oss-120b:free",
    }));
    await page.locator(".automation-button").tap();
    await page.setViewportSize({ width, height: 568 });
    await page.locator(".automation-ai-intro button").tap();
    const goal = page.locator("#automation-goal");
    await goal.fill("배포 전 테스트 확인");
    const form = page.locator(".automation-form");
    const add = form.locator(".automation-ai-picker button");
    await expect(add).toBeVisible();
    expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await add.tap();
    await form.locator(".automation-ai").getByRole("button", { name: "취소", exact: true }).tap();
    await expect(goal).toHaveValue("배포 전 테스트 확인");
    await form.locator('button[type="submit"]').tap();
    await expect(page.locator(".automation-rule")).toHaveCount(1);
  });
}

test("320px에서 Tab으로 이동한 종료 시각 입력란이 고정 제출 영역에 가려지지 않는다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const mac = await page.evaluate(async () => {
    await window.__mockDaemon!.client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const path = "/src/features/terminal/shortcuts.ts";
    return (await import(path)).currentPlatform() === "darwin";
  });
  await page.keyboard.press(mac ? "Meta+k" : "Control+k");
  await expect(page.getByRole("dialog").getByRole("combobox")).toBeFocused();
  await page.keyboard.insertText("자동 입력");
  await expect(page.getByText("자동 입력…", { exact: true })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.locator("#automation-title")).toBeFocused();
  await page.setViewportSize({ width: 320, height: 568 });
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await page.keyboard.press(tab);
  await expect(page.locator(".automation-jump").first()).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press(tab);
  await expect(page.locator(".automation-ai-intro button")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#automation-goal")).toBeFocused();
  await page.keyboard.insertText("배포 결과 확인");
  const end = page.locator("#automation-end");
  for (let i = 0; i < 35 && !await end.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press(tab);
    if (await page.locator(".automation-advanced > summary").evaluate(el => el === document.activeElement)) {
      await page.keyboard.press("Enter");
    }
  }
  await expect(end).toBeFocused();
  const field = await end.boundingBox();
  const footer = await page.locator(".automation-form-actions").boundingBox();
  expect(field!.y + field!.height).toBeLessThanOrEqual(footer!.y);
});
