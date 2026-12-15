import { beginComposition } from "../compose";
import { expect, test } from "@playwright/test";
import { prepare } from "./helpers";

test.beforeEach(async ({ page }) => {
  await prepare(page);
  await page.getByTestId("new-mission-button").click();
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
