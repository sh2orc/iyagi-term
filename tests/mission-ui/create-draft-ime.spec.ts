import { expect, test } from "@playwright/test";
import { prepare } from "./helpers";

test.beforeEach(async ({ page }) => {
  await prepare(page);
  await page.getByTestId("new-mission-button").click();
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

test("브라우저의 한글 조합 중에도 목표를 계속 작성할 수 있다", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "브라우저 입력기의 조합 상태 설정에 Chromium CDP를 사용한다.");
  const panel = page.getByTestId("mission-create-sidebar");
  const goal = panel.getByTestId("create-goal");
  await goal.fill("기존 목표 ");
  await goal.press("End");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "추가", selectionStart: 2, selectionEnd: 2 });
  await page.keyboard.press("Escape");
  await expect(goal).toBeFocused();
  await cdp.send("Input.insertText", { text: "추가" });
  await expect(goal).toHaveValue("기존 목표 추가");
  await goal.press("Escape");
  await expect(panel).toBeHidden();
});
