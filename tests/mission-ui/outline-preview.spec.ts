import { expect, test, type Page } from "@playwright/test";
import { keepCreateExtrasOpen, prepare } from "./helpers";

test.beforeEach(({ page }) => keepCreateExtrasOpen(page));

test.use({ hasTouch: true });

for (const outcome of ["성공", "실패"] as const) {
  test(`설정으로 이동한 뒤 도착한 초안 ${outcome} 응답은 작성 내용과 오류를 바꾸지 않는다`, async ({ page }) => {
    await prepare(page);
    const request = await page.evaluateHandle(() => {
      const { client } = window.__mockDaemon!;
      client.automationAiGet = async () => ({
        config: { model: "mock", base_url: "http://localhost/v1", has_key: false },
      });
      let signal: AbortSignal | undefined;
      let finish!: (fail: boolean) => void;
      client.missionOutline = (_, current) => new Promise((resolve, reject) => {
        signal = current;
        // 취소 신호와 무관하게 늦은 제공자 응답을 전달한다.
        finish = fail => fail ? reject(new Error("503")) : resolve({
          goal: "늦은 목표", steps: [{ text: "분석", after: [] }], requirements: ["검토"],
        });
      });
      return { aborted: () => signal?.aborted, finish: (fail: boolean) => finish(fail) };
    });
    await page.getByTestId("new-mission-button").click();
    const goal = page.getByTestId("create-goal");
    const instruction = page.getByTestId("outline-instruction");
    await goal.fill("기존 목표");
    await page.getByTestId("outline-open").click();
    await instruction.fill("입력 유지");
    await page.getByTestId("outline-generate").click();
    await expect(page.getByTestId("outline-cancel")).toBeVisible();
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "설정", exact: true }).click();
    const back = page.getByRole("button", { name: "터미널로 이동", exact: true });
    await expect(back).toBeVisible();
    await request.evaluate((r, fail) => r.finish(fail), outcome === "실패");
    await back.click();
    await expect(goal).toHaveValue("기존 목표");
    await expect(instruction).toHaveValue("입력 유지");
    await expect(page.getByTestId("outline-preview")).toHaveCount(0);
    await expect(page.getByTestId("mission-outline").getByRole("alert")).toHaveCount(0);
    await expect(page.getByTestId("outline-generate")).toBeEnabled();
    expect(await request.evaluate(r => r.aborted())).toBe(true);
  });
}

async function openPreview(page: Page, goal = "변경 목표", viewport = { width: 320, height: 667 }, keyboard = false) {
  await prepare(page);
  await page.evaluate(goal => {
    const { client } = window.__mockDaemon!;
    client.automationAiGet = async () => ({
      config: { model: "model-" + "x".repeat(80), base_url: "http://localhost/v1", has_key: false },
    });
    client.missionOutline = async () => ({
      goal, steps: [{ text: "src/" + "a".repeat(100), after: [] }], requirements: ["테스트"],
    });
  }, goal);
  const activate = (id: string) => keyboard ? page.getByTestId(id).press("Enter") : page.getByTestId(id).tap();
  await activate("new-mission-button");
  await page.setViewportSize(viewport);
  await page.getByTestId("create-goal").fill("기존 목표");
  await activate("outline-open");
  await activate("outline-generate");
  const preview = page.getByTestId("outline-preview");
  await expect(preview).toBeVisible();
  for (const id of ["mission-create-sidebar", "mission-create", "mission-outline", "outline-preview"]) {
    expect(await page.getByTestId(id).evaluate(el => el.scrollWidth - el.clientWidth), id).toBeLessThanOrEqual(0);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
  return preview;
}

test("AI 변경안 버튼은 선택에 따른 적용 범위와 버리기 후 원본 보존을 설명한다", async ({ page }) => {
  const preview = await openPreview(page);
  await expect(preview).toHaveAccessibleName(/^변경안 · model-/);
  const apply = preview.getByRole("button", { name: "적용", exact: true });
  const discard = preview.getByRole("button", { name: "버리기", exact: true });
  await expect(apply).toHaveAccessibleDescription("선택한 변경안을 미션 초안에 반영합니다. 목표 · 세부 작업 · 완료 조건");
  await preview.getByRole("checkbox", { name: "목표 · 원본 유지" }).press("Space");
  await expect(apply).toHaveAccessibleDescription("선택한 변경안을 미션 초안에 반영합니다. 세부 작업 · 완료 조건");
  await expect(discard).toHaveAccessibleDescription("변경안만 버리고 미션 초안의 입력값은 유지합니다.");
});

for (const action of ["적용", "버리기"]) {
  test(`320×568에서 AI 제안 ${action} 후 추가 요청과 목표 입력란을 하단 버튼이 가리지 않는다`, async ({ page }) => {
    const preview = await openPreview(page, "변경 목표", { width: 320, height: 568 }, true);
    await expect(preview).toBeFocused();
    const form = page.getByTestId("mission-create");
    const goal = form.getByTestId("create-goal");
    const prompt = form.getByTestId("outline-instruction");
    const button = preview.getByRole("button", { name: action, exact: true });
    const moveTo = async (target: typeof goal, key: "Tab" | "Shift+Tab") => {
      for (let i = 0; i < 15 && !await target.evaluate(el => el === document.activeElement); i++) {
        await page.keyboard.press(key);
      }
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport({ ratio: 1 });
      const box = (await target.boundingBox())!;
      expect.soft(box.y + box.height).toBeLessThanOrEqual((await form.locator(".mission-create-actions").boundingBox())!.y);
    };
    await moveTo(button, "Tab");
    await page.keyboard.press("Enter");
    await expect(preview).toHaveCount(0);
    await expect(action === "적용" ? goal : prompt).toBeFocused();
    await moveTo(prompt, "Tab");
    await moveTo(goal, "Shift+Tab");
    await expect(goal).toHaveValue(action === "적용" ? "변경 목표" : "기존 목표");
  });
}

test("320px에서 AI 제안 검토 중 양방향으로 돌아온 목표 입력란을 하단 버튼이 가리지 않는다", async ({ page }) => {
  const preview = await openPreview(page, "변경 목표", { width: 320, height: 667 }, true);
  await expect(preview).toBeFocused();
  const form = page.getByTestId("mission-create");
  const goal = form.getByTestId("create-goal");
  const close = form.getByRole("button", { name: "닫기", exact: true });
  for (let i = 0; i < 12 && !await goal.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Shift+Tab");
  }
  const checkGoal = async () => {
    await expect(goal).toBeFocused();
    await expect(goal).toBeInViewport({ ratio: 1 });
    const box = (await goal.boundingBox())!;
    expect.soft(box.y + box.height).toBeLessThanOrEqual((await form.locator(".mission-create-actions").boundingBox())!.y);
  };
  await checkGoal();
  await page.keyboard.press("Shift+Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Tab");
  await checkGoal();
  await expect(goal).toHaveValue("기존 목표");
});

test("키보드로 제안 목표를 되돌리고 변경안을 버리면 편집할 입력란에 초점이 보인다", async ({ page }) => {
  const preview = await openPreview(page, "변경 목표", { width: 320, height: 667 }, true);
  await expect(preview).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(preview.getByText("현재 내용 보기", { exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(preview.getByRole("checkbox", { name: "목표 · 원본 유지" })).toBeFocused();
  await page.keyboard.press("Tab");
  const goal = preview.getByRole("textbox", { name: "AI 제안 목표" });
  await expect(goal).toBeFocused();
  await page.keyboard.insertText("수정");
  await page.keyboard.press("Tab");
  await expect(preview.getByRole("button", { name: "제안 목표로 되돌리기" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(goal).toHaveValue("변경 목표");
  await expect(goal).toBeFocused();
  await expect(goal).toBeInViewport({ ratio: 1 });
  const apply = preview.getByTestId("outline-apply");
  for (let i = 0; i < 8 && !await apply.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(apply).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(preview.getByRole("button", { name: "버리기" })).toBeFocused();
  await page.keyboard.press("Enter");
  const prompt = page.getByTestId("outline-instruction");
  await expect(prompt).toBeFocused();
  await expect(prompt).toBeInViewport({ ratio: 1 });
  const box = (await prompt.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual((await page.locator(".mission-create-actions").boundingBox())!.y);
  await expect(page.getByTestId("create-goal")).toHaveValue("기존 목표");
});

test("667×320에서 공백 없는 최대 길이 목표를 줄바꿈하고 폼 안에서 스크롤한다", async ({ page }) => {
  const goal = "W".repeat(16384);
  const preview = await openPreview(page, goal, { width: 667, height: 320 });
  const text = preview.getByRole("textbox", { name: "AI 제안 목표", exact: true });
  await expect(text).toHaveValue(goal);
  expect(await text.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  // 기기 속도에 따라 달라지는 시간 대신 Chromium에서 긴 줄의 레이아웃을 지연시킨 커닝을 확인한다.
  expect(await text.evaluate(el => getComputedStyle(el).fontKerning)).toBe("none");
  const form = page.getByTestId("mission-create");
  await text.hover();
  await page.mouse.wheel(0, 300);
  await expect.poll(() => text.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  // 목표 끝에서 계속 스크롤하면 바깥 작성 폼으로 이어져야 한다.
  await text.evaluate(el => { el.scrollTop = el.scrollHeight; });
  const top = await form.evaluate(el => el.scrollTop);
  await page.mouse.wheel(0, 300);
  await expect.poll(() => form.evaluate(el => el.scrollTop)).toBeGreaterThan(top);
  await preview.getByTestId("outline-apply").tap();
  await expect(page.getByTestId("create-goal")).toHaveValue(goal);
});

for (const name of ["적용", "버리기", "취소", "닫기"]) {
  test(`320×667에서 AI 미리보기의 ${name} 버튼은 44×44px 이상이며 가장자리를 터치할 수 있다`, async ({ page }) => {
    const preview = await openPreview(page);
    const form = page.getByTestId("mission-create");
    const button = form.getByRole("button", { name, exact: true });
    await button.scrollIntoViewIfNeeded();
    await expect(button).toBeInViewport({ ratio: 1 });
    const box = (await button.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(await button.evaluate(el => {
      const { left, top, right, bottom } = el.getBoundingClientRect();
      return [left + 4, right - 4].every(x =>
        [top + 4, bottom - 4].every(y => el.contains(document.elementFromPoint(x, y))));
    })).toBe(true);
    await page.touchscreen.tap(box.x + 4, box.y + 4);
    await expect(preview).toHaveCount(0);
    if (name === "취소" || name === "닫기") {
      await expect(form).toHaveCount(0);
    } else {
      await expect(page.getByTestId("create-goal")).toHaveValue(name === "적용" ? "변경 목표" : "기존 목표");
    }
  });
}

test("320×667에서 AI 초안 검토와 적용·버리기 조작이 화면 폭 안에 있고 터치 영역이 24px 이상이다", async ({ page }) => {
  const preview = await openPreview(page);
  const original = preview.locator("summary", { hasText: "현재 내용 보기" });
  const result = preview.locator("summary", { hasText: "적용 결과 미리보기" });
  const apply = preview.getByRole("button", { name: "적용", exact: true });
  const discard = preview.getByRole("button", { name: "버리기" });
  const keep = preview.locator(".outline-review-title label");
  await expect(keep).toHaveCount(3);
  for (const target of [original, ...await keep.all(), result, apply, discard]) {
    await target.scrollIntoViewIfNeeded();
    await expect(target).toBeInViewport({ ratio: 1 });
    const box = (await target.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(24);
    expect(box.height).toBeGreaterThanOrEqual(24);
  }
  await original.tap();
  await expect(original.locator("..")).toHaveAttribute("open", "");
  await keep.first().tap();
  await expect(preview.getByRole("checkbox", { name: "목표 · 원본 유지" })).toBeChecked();
  await discard.tap();
  await expect(page.getByTestId("create-goal")).toHaveValue("기존 목표");

  await page.getByTestId("outline-generate").press("Enter");
  await expect(preview).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(original).toBeFocused();
  const condition = preview.getByTestId("outline-select-condition-0");
  await condition.press("Space");
  await expect(condition).not.toBeChecked();
  await page.keyboard.press("Tab");
  await expect(preview.getByRole("button", { name: "제안 전체 선택" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(condition).toBeChecked();
  await expect(preview.getByRole("status")).toBeFocused();
  await expect(preview.getByRole("status")).toHaveText("세부 작업 1 · 완료 조건 1");
  await page.keyboard.press("Tab");
  await expect(result).toBeFocused();
  await page.keyboard.press("Space");
  await expect(result.locator("..")).toHaveAttribute("open", "");
  await page.keyboard.press("Tab");
  await expect(apply).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("create-goal")).toHaveValue("변경 목표");
});

test("추가 요청이 8,192바이트를 넘으면 입력을 유지하고 수정한 뒤에만 초안을 요청한다", async ({ page }) => {
  await prepare(page);
  const shell = page.getByRole("dialog").filter({ hasText: "시작 터미널 선택" });
  await page.addLocatorHandler(shell, () => shell.getByRole("button", { name: "취소" }).click());
  const calls = await page.evaluateHandle(() => {
    const { client } = window.__mockDaemon!;
    const instructions: string[] = [];
    client.automationAiGet = async () => ({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    client.missionOutline = async ({ instruction }) => {
      instructions.push(instruction);
      if (new TextEncoder().encode(instruction).length > 8192) throw new Error("outline_input");
      return { goal: "제안", steps: [{ text: "분석", after: [] }], requirements: ["확인"] };
    };
    return instructions;
  });
  await page.getByTestId("new-mission-button").click();
  const goal = page.getByTestId("create-goal");
  const requirement = page.getByTestId("create-req-0");
  await goal.fill("원래 목표");
  await page.getByTestId("create-requirements").locator("summary").click();
  await requirement.fill("원래 조건");
  await page.getByTestId("outline-open").click();
  const input = page.getByTestId("outline-instruction");
  const generate = page.getByTestId("outline-generate");
  const error = page.getByTestId("mission-outline").getByRole("alert");
  const limit = "가".repeat(2730) + "ab";
  await input.fill(limit + "c");
  await generate.click();
  await expect(error).toHaveText(/추가 요청.*8,192바이트.*1바이트/);
  await expect(input).toHaveAccessibleDescription(await error.innerText());
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(limit + "c");
  await expect(goal).toHaveValue("원래 목표");
  await expect(requirement).toHaveValue("원래 조건");
  expect(await calls.jsonValue()).toEqual([]);

  await page.keyboard.press("Backspace");
  await expect(input).toHaveValue(limit);
  await expect(error).toHaveCount(0);
  await expect(input).not.toHaveAttribute("aria-invalid", "true");
  await generate.press("Enter");
  await expect(page.getByTestId("outline-preview")).toBeVisible();
  expect(await calls.jsonValue()).toEqual([limit]);
  await expect(goal).toHaveValue("원래 목표");
  await expect(requirement).toHaveValue("원래 조건");
});

async function checkEmptyGoalFocus(page: Page, outcome: "취소" | "실패") {
  await prepare(page);
  const request = await page.evaluateHandle(() => {
    const { client } = window.__mockDaemon!;
    client.automationAiGet = async () => ({
      config: { model: "mock", base_url: "https://mock.invalid", has_key: false },
    });
    let fail!: () => void;
    client.missionOutline = (_, signal) => new Promise((_, reject) => {
      fail = () => reject(new Error("outline_timeout"));
      signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    });
    return { fail: () => fail() };
  });
  await page.getByTestId("new-mission-button").press("Enter");
  const goal = page.getByTestId("create-goal");
  const open = page.getByTestId("outline-open");
  const generate = page.getByTestId("outline-generate");
  const cancel = page.getByTestId("outline-cancel");
  await goal.fill("기존 목표");
  await open.press("Enter");
  await expect(generate).toBeEnabled();
  await generate.press("Enter");
  await expect(cancel).toBeFocused();
  await expect(open).toBeDisabled();
  const instruction = page.getByTestId("outline-instruction");
  await page.keyboard.press("Shift+Tab");
  await expect(instruction).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(goal).toBeFocused();
  await goal.fill("");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(instruction).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  await expect(cancel).toHaveCSS("outline-style", "solid");
  if (outcome === "취소") await page.keyboard.press("Space");
  else await request.evaluate(r => r.fail());
  await expect(generate).toBeDisabled();
  await expect(goal).toBeFocused({ timeout: 1500 });
  await expect(goal).toBeInViewport();
  await page.keyboard.press("Tab");
  await expect(open).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(goal).toBeFocused();
}

test("생성 중 목표를 지우고 키보드로 취소하면 비활성 작성 버튼 대신 목표로 돌아간다", async ({ page }) => {
  await checkEmptyGoalFocus(page, "취소");
});

test("생성 중 목표를 지우고 취소 버튼에 초점을 둔 채 요청이 실패하면 목표로 돌아간다", async ({ page }) => {
  await checkEmptyGoalFocus(page, "실패");
});

test("초안 요청 실패 후 생성 버튼에 초점을 유지하고 Space로 한 번만 재시도한다", async ({ page }) => {
  await prepare(page);
  const calls = await page.evaluateHandle(() => {
    const { client } = window.__mockDaemon!;
    client.automationAiGet = async () => ({
      config: { model: "mock", base_url: "https://mock.invalid", has_key: false },
    });
    const requests: string[] = [];
    client.missionOutline = async ({ instruction }) => {
      requests.push(instruction);
      if (requests.length === 1) throw new Error("503");
      return { goal: "재시도 제안", steps: [{ text: "분석", after: [] }], requirements: ["검토"] };
    };
    return requests;
  });
  await page.getByTestId("new-mission-button").press("Enter");
  const goal = page.getByTestId("create-goal");
  await goal.fill("기존 목표");
  await page.getByTestId("outline-open").press("Enter");
  await page.getByTestId("outline-instruction").fill("검증 추가");
  const generate = page.getByTestId("outline-generate");
  const alert = page.getByTestId("mission-outline").getByRole("alert");
  await expect(generate).toBeEnabled();
  await generate.press("Enter");
  await expect(alert).toContainText("다시 시도");
  await expect(generate).toBeFocused();
  await page.keyboard.press("Space");
  await expect(page.getByTestId("outline-preview")).toContainText("재시도 제안");
  await expect(page.getByTestId("outline-preview")).toBeFocused();
  await expect(alert).toHaveCount(0);
  expect(await calls.jsonValue()).toEqual(["검증 추가", "검증 추가"]);
  await expect(goal).toHaveValue("기존 목표");
});

test("320×667에서 초안 요청 실패·취소 후 재시도하면 변경안 제목부터 보인다", async ({ page }) => {
  await prepare(page);
  const requests = await page.evaluateHandle(() => {
    const { client } = window.__mockDaemon!;
    client.automationAiGet = async () => ({
      config: { model: "mock", base_url: "https://mock.invalid", has_key: false },
    });
    const pending: { signal?: AbortSignal; finish: (goal?: string) => void }[] = [];
    client.missionOutline = (_, signal) => new Promise((resolve, reject) => {
      pending.push({ signal, finish: goal => goal
        ? resolve({ goal, steps: [{ text: "분석", after: [] }], requirements: ["검토"] })
        : reject(new Error("503")) });
    });
    return pending;
  });
  await page.getByTestId("new-mission-button").tap();
  await page.setViewportSize({ width: 320, height: 667 });
  const goal = page.getByTestId("create-goal");
  const instruction = page.getByTestId("outline-instruction");
  const generate = page.getByTestId("outline-generate");
  const cancel = page.getByTestId("outline-cancel");
  const outline = page.getByTestId("mission-outline");
  await goal.fill("기존 목표");
  await page.getByTestId("outline-open").tap();
  await instruction.fill("추가 요청");
  await generate.press("Enter");
  await expect(cancel).toBeFocused();
  await expect(outline.getByRole("status")).toContainText("정리하고 있습니다");
  await requests.evaluate(q => q[0].finish());
  await expect(outline.getByRole("alert")).toContainText("다시 시도");
  await expect(instruction).toHaveValue("추가 요청");
  await expect(generate).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(outline.getByRole("alert")).toHaveCount(0);
  await cancel.tap();
  expect(await requests.evaluate(q => q[1].signal?.aborted)).toBe(true);
  await expect(instruction).toHaveValue("추가 요청");
  // 취소와 같은 위치를 곧바로 탭하면 Chromium이 더블클릭으로 묶어 재전송을 막는다.
  await page.waitForTimeout(550);
  await generate.tap();
  await expect(cancel).toBeVisible();
  expect(await requests.evaluate(q => q.length)).toBe(3);
  await requests.evaluate(q => q[2].finish("최신 제안"));
  const preview = page.getByTestId("outline-preview");
  await expect(preview).toBeFocused();
  await requests.evaluate(q => q[1].finish("취소한 제안"));
  await expect(preview).toContainText("최신 제안");
  await expect(goal).toHaveValue("기존 목표");
  await expect(preview.getByText("변경안 · mock", { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(preview).toHaveAccessibleName("변경안 · mock");
  await page.keyboard.press("Tab");
  await expect(preview.getByText("현재 내용 보기", { exact: true })).toBeFocused();
  const footer = page.locator(".mission-create-actions");
  for (const section of ["목표", "세부 작업", "완료 조건"]) {
    const keep = preview.getByRole("checkbox", { name: section + " · 원본 유지" });
    await page.keyboard.press("Tab");
    await expect(keep).toBeFocused();
    const box = (await keep.boundingBox())!;
    expect(box.y + box.height, section).toBeLessThanOrEqual((await footer.boundingBox())!.y);
    if (section === "목표") {
      await page.keyboard.press("Tab");
      await expect(preview.getByRole("textbox", { name: "AI 제안 목표" })).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Space");
      await expect(keep).toBeChecked();
    }
    if (section === "세부 작업") await page.keyboard.press("Tab"); // 제안한 작업 한 건
  }
  const apply = preview.getByTestId("outline-apply");
  for (let i = 0; i < 5 && !await apply.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(apply).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(goal).toBeFocused();
  await expect(goal).toHaveValue("기존 목표");
  await expect(outline.getByTestId("outline-step-0")).toHaveValue("분석");
  await expect(outline.getByRole("status")).toContainText("변경안을 적용했습니다");
});

test("템플릿 저장 실패 후 입력과 초점을 유지해 Enter로 다시 저장한다", async ({ page }) => {
  await prepare(page);
  await page.getByTestId("new-mission-button").press("Enter");
  const goal = page.getByTestId("create-goal");
  await goal.fill("배포 검증");
  await page.getByTestId("outline-open").press("Enter");
  const panel = page.getByTestId("mission-outline");
  await panel.locator("summary").filter({ hasText: "내 템플릿" }).press("Enter");
  const name = panel.getByRole("textbox", { name: "템플릿 이름" });
  await name.fill("배포");
  const save = panel.getByRole("button", { name: "저장", exact: true });
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "iyagi.mission.outlines.v1") {
        Storage.prototype.setItem = write;
        throw new DOMException("full", "QuotaExceededError");
      }
      write.call(this, key, value);
    };
  });
  await save.press("Enter");
  await expect(panel.getByRole("alert")).toContainText("저장 공간");
  await expect(goal).toHaveValue("배포 검증");
  await expect(name).toHaveValue("배포");
  await expect(save).toBeEnabled();
  await expect(save).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Enter");
  const saved = panel.getByRole("button", { name: "배포", exact: true });
  await expect(saved).toBeVisible();
  await expect(saved).toBeFocused({ timeout: 1500 });
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(name).toHaveValue("");
  await expect(goal).toHaveValue("배포 검증");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("outline-preview")).toHaveAccessibleName("변경안 · 배포");
});

test("템플릿 복원 실패 후 입력과 초점을 유지해 Enter로 다시 복원한다", async ({ page }) => {
  await prepare(page);
  await page.getByTestId("new-mission-button").press("Enter");
  const goal = page.getByTestId("create-goal");
  await goal.fill("원본 목표");
  await page.getByTestId("outline-open").press("Enter");
  const panel = page.getByTestId("mission-outline");
  await panel.locator("summary").filter({ hasText: "내 템플릿" }).press("Enter");
  const name = panel.getByRole("textbox", { name: "템플릿 이름" });
  const button = (label: string) => panel.getByRole("button", { name: label, exact: true });
  const key = "iyagi.mission.outlines.v1";
  const saved = () => page.evaluate(key => localStorage.getItem(key), key);
  await name.fill("배포");
  await button("저장").press("Enter");
  await expect(button("배포")).toBeVisible();
  const original = await saved();
  await goal.fill("작성 중인 목표");
  await name.fill("새 템플릿");
  await button("삭제").press("Enter");
  await button("삭제 확인").press("Enter");
  const undo = button("삭제 실행 취소");
  await expect(undo).toBeEnabled();
  await page.evaluate(key => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, value) {
      if (k === key) {
        Storage.prototype.setItem = write;
        throw new DOMException("full", "QuotaExceededError");
      }
      write.call(this, k, value);
    };
  }, key);
  await undo.press("Enter");
  await expect(panel.getByRole("alert")).toContainText("복원하지 못했습니다");
  expect(await saved()).toBe("[]");
  await expect(goal).toHaveValue("작성 중인 목표");
  await expect(name).toHaveValue("새 템플릿");
  await expect(undo).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Enter");
  await expect(button("배포")).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(panel.getByRole("status").filter({ hasText: "템플릿을 복원했습니다" })).toBeVisible();
  await expect(goal).toHaveValue("작성 중인 목표");
  await expect(name).toHaveValue("새 템플릿");
  expect(await saved()).toBe(original);
});

for (const viewport of [{ width: 375, height: 667 }, { width: 667, height: 320 }]) {
  test(`${viewport.width}×${viewport.height} AI 제안 편집기에서 키보드로 목표를 수정하고 터치로 적용한다`, async ({ page }) => {
    const preview = await openPreview(page, "변경 목표", viewport, true);
    const goal = preview.getByRole("textbox");
    const apply = preview.getByTestId("outline-apply");
    const prompt = page.getByTestId("outline-instruction");
    await expect(preview).toBeFocused();
    const checkFocus = async () => {
      const target = await page.locator(":focus").evaluate(el => {
        const control = el.matches('input[type="checkbox"]') ? el.closest("label")! : el;
        const { left, right, top, bottom, width, height } = control.getBoundingClientRect();
        return {
          name: control.getAttribute("data-testid") || control.textContent,
          width, height, overflow: control.scrollWidth - control.clientWidth,
          visible: [left + 4, right - 4].every(x => [top + 4, bottom - 4].every(y =>
            control.contains(document.elementFromPoint(x, y)))),
        };
      });
      expect.soft(target.visible, target.name ?? "").toBe(true);
      expect.soft(target.overflow).toBeLessThanOrEqual(1);
      expect.soft(Math.min(target.width, target.height), target.name ?? "").toBeGreaterThanOrEqual(24);
    };
    for (let i = 0; i < 16; i++) {
      await page.keyboard.press("Tab");
      await checkFocus();
      if (await goal.evaluate(el => el === document.activeElement)) await page.keyboard.insertText("수정");
      if (await prompt.evaluate(el => el === document.activeElement)) break;
    }
    await expect(prompt).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await checkFocus();
    await page.keyboard.press("Shift+Tab");
    await expect(apply).toBeFocused();
    await checkFocus();
    await apply.tap();
    await expect(page.getByTestId("create-goal")).toHaveValue(/수정/);
  });
}
