import { beginComposition } from "../compose";
import { expect, test, type Page } from "@playwright/test";
import { keepCreateExtrasOpen, prepare } from "./helpers";

test.beforeEach(({ page }) => keepCreateExtrasOpen(page));

test.beforeEach(async ({ page }) => {
  await prepare(page);
  await page.getByTestId("new-mission-button").click();
});

test("작성 사이드바의 닫기와 단계 칩, 목표를 Tab과 Shift+Tab으로 순서대로 이동한다", async ({ page }) => {
  const panel = page.getByTestId("mission-create-sidebar");
  const goal = panel.getByTestId("create-goal");
  const close = panel.getByRole("button", { name: "닫기", exact: true });
  const chip = (name: string) => panel.locator(`.mission-jump [data-jump="${name}"]`);
  const chips = ["mission", "folder", "team", "access"].map(chip);
  await expect(goal).toBeFocused();
  for (const control of [...chips].reverse().concat(close)) {
    await page.keyboard.press("Shift+Tab");
    await expect(control).toBeFocused({ timeout: 1500 });
  }
  for (const control of [...chips, goal]) {
    await page.keyboard.press("Tab");
    await expect(control).toBeFocused({ timeout: 1500 });
  }
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
});

test("320px에서 Shift+Tab으로 이동한 닫기 버튼 하단을 단계 칩이 가리지 않는다", async ({ page }) => {
  const panel = page.getByTestId("mission-create-sidebar");
  await expect(panel.getByTestId("create-goal")).toBeFocused();
  await page.setViewportSize({ width: 320, height: 667 });
  // 목표 앞에는 단계 칩 넷이 있다.
  for (let step = 0; step < 5; step++) await page.keyboard.press("Shift+Tab");
  const close = panel.getByRole("button", { name: "닫기", exact: true });
  await expect(close).toBeFocused();
  await expect(close).toBeInViewport({ ratio: 1 });
  const box = (await close.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 2);
  await expect(panel).toBeHidden({ timeout: 1500 });
});

test("미션 작성 중 닫기와 취소 사이에서 Shift+Tab과 Tab으로 초점이 순환한다", async ({ page }) => {
  const panel = page.getByTestId("mission-create-sidebar");
  const close = panel.getByRole("button", { name: "닫기", exact: true });
  const cancel = panel.getByRole("button", { name: "취소", exact: true });
  await expect(panel.getByTestId("create-goal")).toBeFocused();
  await close.focus();
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  expect.soft(await panel.evaluate(el => el.contains(document.activeElement))).toBe(true);
  await expect.soft(cancel).toBeFocused({ timeout: 1500 });
  await cancel.press("Tab");
  expect.soft(await panel.evaluate(el => el.contains(document.activeElement))).toBe(true);
  await expect(close).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
});

test("작성 사이드바에서 키보드로 완료 조건을 추가하면 새 입력 칸에서 바로 작성한다", async ({ page }) => {
  const panel = page.getByTestId("mission-create-sidebar");
  await panel.getByTestId("create-requirements").locator("summary").press("Enter");
  const first = panel.getByTestId("create-req-0");
  await first.fill("기존 조건");
  const add = panel.getByTestId("create-add-req");
  await add.press("Enter");
  const next = panel.getByTestId("create-req-1");
  await expect(next).toBeVisible();
  await expect(next).toBeFocused({ timeout: 1500 });
  await page.keyboard.insertText("추가 조건");
  await expect(next).toHaveValue("추가 조건");
  await expect(first).toHaveValue("기존 조건");
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
});

test("키보드로 완료 조건을 삭제하면 이웃 입력란에서 수정과 오류 확인을 이어간다", async ({ page }) => {
  const section = page.getByTestId("create-requirements");
  await section.locator("summary").press("Enter");
  const first = section.getByTestId("create-req-0");
  const second = section.getByTestId("create-req-1");
  const add = section.getByTestId("create-add-req");
  await first.fill("유지할 조건");
  await add.press("Enter");
  await second.fill("삭제할 조건");
  await add.press("Enter");
  const long = "가".repeat(683);
  await section.getByTestId("create-req-2").fill(long);
  const remove = section.getByRole("button", { name: "완료 조건 2 삭제" });
  await remove.press("Enter");
  await expect(second).toBeFocused({ timeout: 1500 });
  await expect(second).toHaveValue(long);
  await expect(second).toHaveAccessibleDescription(/완료 조건 2번.*바이트/);
  await second.fill("수정한 조건");
  await expect(second).not.toHaveAttribute("aria-invalid", "true");
  await remove.press("Space");
  await expect(first).toBeFocused({ timeout: 1500 });
  await expect(first).toHaveValue("유지할 조건");
});

test("작성 패널을 닫았다가 다시 열어도 입력과 실행 설정을 복원한다", async ({ page }) => {
  let panel = page.getByTestId("mission-create-sidebar");
  await panel.getByTestId("create-goal").fill("검색 결과 정렬을 개선해 주세요.");
  await panel.getByTestId("create-requirements").locator("summary").click();
  await panel.getByTestId("create-req-0").fill("같은 점수의 기존 순서를 유지한다");
  await panel.getByTestId("create-run-settings").locator("summary").click();
  await panel.getByTestId("create-parallel").fill("2");
  await panel.getByTestId("create-cost-cap").fill("3.25");
  await panel.getByRole("button", { name: "닫기", exact: true }).click();
  await expect(panel).toBeHidden();

  await page.getByTestId("new-mission-button").click();
  panel = page.getByTestId("mission-create-sidebar");
  await expect(panel.getByTestId("create-goal")).toHaveValue("검색 결과 정렬을 개선해 주세요.");
  await expect(panel.getByTestId("create-req-0")).toHaveValue("같은 점수의 기존 순서를 유지한다");
  await expect(panel.getByTestId("create-parallel")).toHaveValue("2");
  await expect(panel.getByTestId("create-cost-cap")).toHaveValue("3.25");
});

test("목표 입력기의 Esc와 이미 처리된 Esc는 작성 중인 패널을 닫지 않는다", async ({ page }) => {
  const panel = page.getByTestId("mission-create-sidebar");
  const goal = panel.getByTestId("create-goal");
  await goal.fill("검색 결과의 정렬 순서를 유지해 주세요.");

  const imeHandledByPanel = await goal.evaluate(field => {
    const key = new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true, cancelable: true });
    field.dispatchEvent(key);
    return key.defaultPrevented;
  });
  expect(imeHandledByPanel).toBe(false);
  await expect(goal).toBeFocused();
  await goal.evaluate(field => {
    const key = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    key.preventDefault();
    field.dispatchEvent(key);
  });
  await expect(goal).toHaveValue("검색 결과의 정렬 순서를 유지해 주세요.");
  await goal.press("Escape");
  await expect(panel).toBeHidden();
});

test("완료 조건 입력 중 조합 취소와 키 반복은 초안을 보존하고 다음 Esc로 닫힌다", async ({ page }) => {
  const panel = page.getByTestId("mission-create-sidebar");
  const goal = panel.getByTestId("create-goal");
  await goal.fill("정렬 수정");
  await panel.getByTestId("create-requirements").locator("summary").click();
  const requirement = panel.getByTestId("create-req-0");
  await requirement.fill("같은 점수의 순서를 유지한다");
  await requirement.dispatchEvent("compositionstart", { data: "한" });
  await requirement.press("Escape");
  await expect(requirement).toBeFocused();
  await requirement.dispatchEvent("compositionend", { data: "" });
  await requirement.dispatchEvent("keydown", { key: "Escape", repeat: true });
  await expect(requirement).toHaveValue("같은 점수의 순서를 유지한다");
  await expect(goal).toHaveValue("정렬 수정");
  await requirement.press("Escape");
  await expect(panel).toBeHidden();
});

test("AI 초안 작성 직후 Enter를 연타해도 요청을 취소하거나 다시 보내지 않는다", async ({ page }) => {
  const state = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    client.automationAiGet = async () => ({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    let calls = 0;
    let cancelled = 0;
    client.missionOutline = (_, signal) => new Promise(() => {
      calls++;
      signal?.addEventListener("abort", () => cancelled++);
    });
    return () => ({ calls, cancelled });
  });
  await page.getByTestId("create-goal").fill("원래 목표");
  await page.getByTestId("outline-open").click();
  const write = page.getByTestId("outline-generate");
  await expect(write).toBeEnabled();
  await write.focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press("Enter");
  expect(await state.evaluate(read => read())).toEqual({ calls: 1, cancelled: 0 });
  await expect(page.getByTestId("outline-cancel")).toBeFocused();
  await page.keyboard.press("Space");
  await write.click();
  for (let i = 0; i < 4; i++) await page.keyboard.press("Enter");
  expect(await state.evaluate(read => read())).toEqual({ calls: 2, cancelled: 1 });
  await page.getByTestId("outline-cancel").click();
  await expect(write).toBeEnabled();

  // 같은 버튼에 초점을 둔 채 연타 방지 구간(250ms)이 지난 뒤 Enter를 다시 누르면 취소한다.
  await write.press("Enter");
  const cancel = page.getByRole("button", { name: "요청 취소", exact: true });
  await expect(cancel).toBeFocused();
  await page.waitForTimeout(300);
  expect(await state.evaluate(read => read())).toEqual({ calls: 3, cancelled: 2 });
  await page.keyboard.press("Enter");
  expect(await state.evaluate(read => read())).toEqual({ calls: 3, cancelled: 3 });
  await expect(write).toBeEnabled();
  await expect(page.getByTestId("create-goal")).toBeFocused();
});

async function checkRevisionRepeat(page: Page, key: string) {
  const state = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    client.automationAiGet = async () => ({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    let calls = 0;
    let cancelled = 0;
    client.missionOutline = async (_, signal) => {
      if (++calls === 1) return { goal: "첫 제안", steps: [{ text: "분석", after: [] }], requirements: ["확인"] };
      signal?.addEventListener("abort", () => cancelled++);
      return new Promise<never>(() => {});
    };
    return () => ({ calls, cancelled });
  });
  await page.getByTestId("create-goal").fill("원래 목표");
  await page.getByTestId("outline-open").click();
  const generate = page.getByTestId("outline-generate");
  await generate.click();
  await expect(page.getByTestId("outline-preview")).toBeVisible();
  await page.getByTestId("outline-instruction").fill("검증 단계 보강");
  await generate.focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press(key);
  expect(await state.evaluate(read => read())).toEqual({ calls: 2, cancelled: 0 });
  await expect(page.getByTestId("outline-cancel")).toBeFocused();
  const progress = page.getByRole("status").filter({ hasText: "AI가 작업을 정리하고 있습니다" });
  await expect(progress).toBeVisible();
  await page.waitForTimeout(300);
  await page.keyboard.press(key);
  await page.keyboard.press(key);
  expect(await state.evaluate(read => read())).toEqual({ calls: 2, cancelled: 1 });
  await expect(progress).toHaveCount(0);
  await expect(page.getByTestId("outline-instruction")).toHaveValue("검증 단계 보강");
  await expect(generate).toBeEnabled();
  await page.waitForTimeout(300);
  await page.keyboard.press(key);
  await expect(progress).toBeVisible();
  expect(await state.evaluate(read => read())).toEqual({ calls: 3, cancelled: 1 });
}

for (const key of ["Space", "Enter"]) {
  test(`AI 재작성과 취소 직후 ${key} 연타로 요청을 취소하거나 다시 보내지 않는다`, async ({ page }) => {
    await checkRevisionRepeat(page, key);
  });
}

test("AI 초안 요청이 바로 실패해도 더블클릭으로 재시도하지 않는다", async ({ page }) => {
  const count = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    client.automationAiGet = async () => ({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    let calls = 0;
    client.missionOutline = async () => {
      calls++;
      throw new Error("offline");
    };
    return () => calls;
  });
  await page.getByTestId("create-goal").fill("원래 목표");
  await page.getByTestId("outline-open").click();
  const write = page.getByTestId("outline-generate");
  await write.dblclick();
  await expect(page.getByTestId("mission-outline").getByRole("alert")).toContainText("초안을 받지 못했습니다");
  expect(await count.evaluate(read => read())).toBe(1);
  await write.press("Enter");
  expect(await count.evaluate(read => read())).toBe(2);
});

test("AI 초안 실패 뒤 연결 조회 오류를 구분하고 재시도를 취소하면 늦은 응답을 무시한다", async ({ page }) => {
  const requests = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    let reads = 0;
    client.automationAiGet = async () => {
      if (++reads === 2) throw new Error("offline");
      return { config: { model: "fixture", base_url: "http://localhost/v1", has_key: false } };
    };
    const calls: string[] = [];
    let finish: () => void;
    let cancelled = false;
    client.missionOutline = async (params, signal) => {
      calls.push(params.instruction);
      if (calls.length === 1) throw new Error("offline");
      signal?.addEventListener("abort", () => { cancelled = true; });
      return new Promise(resolve => {
        finish = () => resolve({ goal: "늦은 응답", steps: [{ text: "분석", after: [] }], requirements: ["확인"] });
      });
    };
    return () => { finish(); return { calls, cancelled }; };
  });
  const goal = page.getByTestId("create-goal");
  await goal.fill("원래 목표");
  await page.getByTestId("outline-open").click();
  const panel = page.getByTestId("mission-outline");
  const instruction = panel.getByTestId("outline-instruction");
  const write = panel.getByTestId("outline-generate");
  const refresh = panel.getByRole("button", { name: "연결 다시 읽기" });
  await instruction.fill("검증 단계 추가");
  await write.click();
  await expect(panel.getByRole("alert")).toContainText("초안을 받지 못했습니다");
  await refresh.click();
  await expect(write).toBeDisabled();
  await expect(panel).not.toContainText("자동입력에 모델을 연결해 주세요.");
  await expect(panel.getByRole("alert")).toContainText("모델 연결 정보를 불러오지 못했습니다");
  await refresh.click();
  await expect(write).toBeEnabled();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(instruction).toHaveValue("검증 단계 추가");
  await write.click();
  await panel.getByTestId("outline-cancel").click();
  await instruction.fill("취소 후 수정");
  expect(await requests.evaluate(finish => finish())).toEqual({ calls: ["검증 단계 추가", "검증 단계 추가"], cancelled: true });
  await expect(instruction).toHaveValue("취소 후 수정");
  await expect(goal).toHaveValue("원래 목표");
  await expect(panel.getByTestId("outline-preview")).toHaveCount(0);
  await expect(write).toBeEnabled();
});

test("AI 초안 작성 중 취소와 실패 후 재시도에 초점이 남고 성공하면 이름 있는 변경안으로 이동한다", async ({ page }) => {
  const respond = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    client.automationAiGet = async () => ({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    let finish: (success: boolean) => void;
    client.missionOutline = () => new Promise((resolve, reject) => {
      finish = success => success
        ? resolve({ goal: "새 목표", steps: [{ text: "분석", after: [] }], requirements: ["확인"] })
        : reject(new Error("offline"));
    });
    return (success: boolean) => finish(success);
  });
  await page.getByTestId("create-goal").fill("원래 목표");
  await page.getByTestId("outline-open").click();
  const outline = page.getByTestId("mission-outline");
  const write = outline.getByRole("button", { name: "초안 작성" });
  await expect(write).toBeEnabled();
  await write.focus();
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(outline.getByRole("status")).toHaveText("AI가 작업을 정리하고 있습니다…");
  await expect(outline.getByRole("button", { name: "요청 취소" })).toBeFocused();
  await respond.evaluate(finish => finish(false));
  await expect(outline.getByRole("alert")).toContainText("초안을 받지 못했습니다");
  await expect(write).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(outline.getByTestId("outline-cancel")).toBeFocused();
  await respond.evaluate(finish => finish(true));
  await expect(outline.getByRole("region", { name: "변경안 · fixture" })).toBeFocused();
  await expect(outline.getByRole("alert")).toHaveCount(0);
});

test("브라우저의 한글 조합 중에도 목표를 계속 작성할 수 있다", async ({ page, browserName }) => {
  const panel = page.getByTestId("mission-create-sidebar");
  const goal = panel.getByTestId("create-goal");
  await goal.fill("기존 목표 ");
  await goal.press("End");
  const commit = await beginComposition(page, browserName, "추가");
  await page.keyboard.press("Escape");
  await expect(goal).toBeFocused();
  await commit();
  await expect(goal).toHaveValue("기존 목표 추가");
  await goal.press("Escape");
  await expect(panel).toBeHidden();
});
