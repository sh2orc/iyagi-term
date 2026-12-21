import { expect, test, type Locator } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.beforeEach(async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".settings-nav button").filter({ hasText: /^실행 프로필/ }).click();
  await page.getByRole("button", { name: "+ 새 프로필", exact: true }).click();
  const form = page.locator(".profile-form");
  await form.getByLabel("프로필 이름").fill("환경 변수 점검");
  const program = form.getByLabel("프로그램 절대 경로");
  await program.fill((await program.getAttribute("placeholder"))?.startsWith("C:") ? "C:\\tools\\tool.exe" : "/usr/local/bin/tool");
});

test.describe("좁은 화면의 실행 프로필", () => {
  test.use({ hasTouch: true });

  test("320px에서 메모리 예약 증가 버튼 전체가 보이고 터치로 값을 변경한다", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    // 메모리 상한 칸에도 −/+ 단추가 있어 예약 칸을 분간한다.
    const stepper = page.locator(".profile-form .policy-numbers .stepper");
    const input = stepper.locator("input");
    const increase = stepper.getByRole("button").last();
    expect(await stepper.evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(320);
    await increase.scrollIntoViewIfNeeded();
    await expect(increase).toBeInViewport({ ratio: 1 });
    const before = Number(await input.inputValue());
    await increase.tap();
    await expect(input).toHaveValue(String(before + 0.25));
  });
});

test("새 프로필 저장 실패 후 메모를 고쳐 재시도하면 새 프로필 버튼으로 초점이 돌아온다", async ({ page }) => {
  const form = page.locator(".profile-form");
  const notes = form.getByRole("textbox", { name: "메모", exact: true });
  const save = form.getByRole("button", { name: "저장", exact: true });
  await notes.fill("배포 전 확인");
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "iyagi.profiles.v1") {
        Storage.prototype.setItem = write;
        throw new DOMException("full", "QuotaExceededError");
      }
      write.call(this, key, value);
    };
  });
  await save.press("Enter");
  await expect(form.getByRole("alert")).toContainText("프로필을 저장할 수 없습니다");
  await expect(save).toBeFocused();
  await expect(notes).toHaveValue("배포 전 확인");
  await notes.fill("배포 후 확인");
  await save.press("Enter");
  await expect(page.getByRole("button", { name: "+ 새 프로필", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "편집: 환경 변수 점검" }).press("Enter");
  await expect(notes).toHaveValue("배포 후 확인");
});

for (const action of ["뒤로가기", "새로고침"] as const) {
  test(`저장된 프로필의 메모 수정 중 ${action} 취소 시 입력을 보존한다`, async ({ page }) => {
    const form = page.locator(".profile-form");
    await form.getByRole("button", { name: "저장", exact: true }).click();
    await page.getByRole("button", { name: "편집: 환경 변수 점검" }).click();
    const notes = form.getByRole("textbox", { name: "메모", exact: true });
    await notes.fill("다음 배포 전 확인");
    if (action === "뒤로가기") {
      await page.goBack();
      await expect(page.locator(".settings-nav [aria-current] > span")).toHaveText("일반");
    }
    const warning = page.waitForEvent("dialog", { timeout: 3000 });
    const navigation = page.evaluate(back => back ? history.back() : location.reload(), action === "뒤로가기");
    const dialog = await warning;
    await dialog.dismiss();
    await navigation;
    expect(dialog.type()).toBe(action === "뒤로가기" ? "confirm" : "beforeunload");
    if (action === "뒤로가기") {
      await expect.poll(() => page.evaluate(() => history.state.iyagiWorkbench.settingsGroup)).toBe("general");
      await page.goForward();
    }
    await expect(notes).toBeVisible();
    await expect(notes).toHaveValue("다음 배포 전 확인");
  });
}

test("섹션을 바꾼 뒤 설정을 닫아도 미저장 실행 프로필을 확인하고 저장할 수 있다", async ({ page }) => {
  const form = page.locator(".profile-form");
  const nav = page.locator(".settings-nav");
  const back = page.locator(".settings-return");
  await nav.getByRole("button", { name: /^일반/ }).click();
  await expect(form).toBeHidden();
  await nav.getByRole("button", { name: /^실행 프로필/ }).click();
  await expect(form.getByLabel("프로필 이름")).toHaveValue("환경 변수 점검");
  await nav.getByRole("button", { name: /^일반/ }).click();
  await back.press("Enter");
  await expect(form).toBeVisible();
  const warning = page.getByRole("alert").filter({ hasText: "저장하지 않은 실행 프로필" });
  await expect(warning).toBeFocused();
  await expect(warning).toBeInViewport();
  await expect(form.getByLabel("프로필 이름")).toHaveValue("환경 변수 점검");
  await form.getByRole("button", { name: "저장", exact: true }).press("Enter");
  await expect(form).toHaveCount(0);
  await back.press("Enter");
  await expect(page.locator(".settings-page")).toHaveCount(0);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await nav.getByRole("button", { name: /^실행 프로필/ }).click();
  await expect(page.getByRole("button", { name: "편집: 환경 변수 점검" })).toBeVisible();
});

test("Escape로 설정을 닫기 전에 미저장 프로필 편집을 취소할 수 있다", async ({ page }) => {
  const back = page.locator(".settings-return");
  await back.press("Escape");
  await expect(page.getByRole("alert").filter({ hasText: "저장하지 않은 실행 프로필" })).toBeFocused();
  await page.locator(".profile-form").getByRole("button", { name: "취소", exact: true }).press("Enter");
  await expect(page.locator(".profile-form")).toHaveCount(0);
  await back.press("Escape");
  await expect(page.locator(".settings-page")).toHaveCount(0);
});

test("여러 입력이 잘못되면 화면 순서대로 첫 오류와 설명을 보여 주고 수정한 값만 저장한다", async ({ page }) => {
  await page.setViewportSize({ width: 1080, height: 600 });
  const form = page.locator(".profile-form");
  const name = form.getByLabel("프로필 이름");
  const program = form.getByLabel("프로그램 절대 경로");
  const cwd = form.getByLabel("기본 작업 디렉터리");
  const save = form.getByRole("button", { name: "저장", exact: true });
  const validProgram = await program.inputValue();
  const validCwd = validProgram.startsWith("C:") ? "C:\\work" : "/work";
  const checkFirst = async (field: Locator, message: RegExp) => {
    await save.press("Enter");
    await expect(field).toBeFocused();
    await expect(field).toBeInViewport();
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(field).toHaveAccessibleDescription(message);
    await expect(form.getByText(message).first()).toBeInViewport();
    await expect(form.getByRole("alert")).toContainText(message);
  };

  await name.fill("   ");
  await program.fill("bin/tool");
  await cwd.fill("work");
  await form.getByRole("button", { name: "+ 환경 변수", exact: true }).click();
  await checkFirst(name, /프로필 이름을 입력/);
  await name.fill(await page.locator(".profile-list-item .workload-title").first().innerText());
  await checkFirst(name, /같은 이름/);
  await name.fill("입력 순서 확인");
  await checkFirst(program, /프로그램 경로는 절대 경로/);
  await program.fill(validProgram);
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(program).toHaveAccessibleDescription("");
  await expect(cwd).toHaveValue("work");
  await checkFirst(cwd, /작업 디렉터리는 절대 경로/);
  await cwd.fill(validCwd);
  await checkFirst(form.getByLabel("환경 변수 이름 1"), /환경 변수 이름이 비어/);
  await form.getByLabel("환경 변수 이름 1").fill("LANG");
  await form.getByLabel("환경 변수 값 1").fill("ko");
  await save.press("Enter");
  await expect(form).toHaveCount(0);
  await page.getByRole("button", { name: "편집: 입력 순서 확인" }).click();
  await expect(program).toHaveValue(validProgram);
  await expect(cwd).toHaveValue(validCwd);
});

test("실행 프로필의 환경 변수 오류는 해당 칸에서 고치고 입력을 유지한 채 다시 저장한다", async ({ page }) => {
  const form = page.locator(".profile-form");
  const add = form.getByRole("button", { name: "+ 환경 변수", exact: true });
  const save = form.getByRole("button", { name: "저장", exact: true });
  const key = (row: number) => form.getByLabel(`환경 변수 이름 ${row}`);
  const value = (row: number) => form.getByLabel(`환경 변수 값 ${row}`);
  await add.click();
  await key(1).fill("LANG");
  await value(1).fill("ko");
  await add.click();
  await value(2).fill("dark");
  await add.click();
  await key(3).fill("REGION");
  const alert = form.getByRole("alert");
  await expect(alert).toHaveCount(0);

  await save.click();
  await expect(alert).toContainText("환경 변수 이름이 비어 있습니다.");
  await expect(alert).toContainText("REGION");
  await expect(key(2)).toBeFocused();
  await expect(key(2)).toBeInViewport();
  await expect(key(2)).toHaveAccessibleDescription("환경 변수 이름이 비어 있습니다.");
  await expect(value(3)).toHaveAccessibleDescription(/값 또는 보안 저장소 참조/);
  await expect(form.locator('[aria-invalid="true"]')).toHaveCount(2);

  await key(2).fill("THEME");
  await expect(key(2)).toBeFocused();
  await expect(key(2)).not.toHaveAttribute("aria-invalid", "true");
  await expect(alert).not.toContainText("이름이 비어");
  await save.click();
  await expect(value(3)).toBeFocused();
  await value(3).fill("seoul");
  await expect(form.locator('[aria-invalid="true"]')).toHaveCount(0);
  await expect(alert).toHaveCount(0);

  await save.click();
  await expect(form).toHaveCount(0);
  await page.getByRole("button", { name: "편집: 환경 변수 점검" }).click();
  await expect(value(1)).toHaveValue("ko");
  await expect(key(2)).toHaveValue("THEME");
  await expect(value(2)).toHaveValue("dark");
  await expect(value(3)).toHaveValue("seoul");
});

test("보안 저장소 참조 체크박스는 이름이 같거나 비어 있어도 환경 변수 행을 구분한다", async ({ page }) => {
  const form = page.locator(".profile-form");
  const add = form.getByRole("button", { name: "+ 환경 변수", exact: true });
  for (let i = 1; i <= 3; i++) await add.click();
  await form.getByLabel("환경 변수 이름 1").fill("REGION");
  await form.getByLabel("환경 변수 이름 2").fill("REGION");
  await form.getByLabel("환경 변수 값 1").fill("seoul");
  const boxes = form.locator(".env-row").getByRole("checkbox");
  await expect(boxes.nth(0)).toHaveAccessibleName("보안 저장소 참조 · 환경 변수 1 · REGION");
  await expect(boxes.nth(1)).toHaveAccessibleName("보안 저장소 참조 · 환경 변수 2 · REGION");
  await expect(boxes.nth(2)).toHaveAccessibleName("보안 저장소 참조 · 환경 변수 3");
  await form.getByRole("checkbox", { name: "보안 저장소 참조 · 환경 변수 2 · REGION" }).press("Space");
  await expect(boxes.nth(1)).toBeChecked();
  await expect(form.getByLabel("환경 변수 값 1")).toHaveValue("seoul");
  await form.getByRole("button", { name: "환경 변수 항목 1 삭제" }).click();
  await expect(boxes.first()).toBeChecked();
  await expect(boxes.first()).toHaveAccessibleName("보안 저장소 참조 · 환경 변수 1 · REGION");
  await expect(boxes.last()).toHaveAccessibleName("보안 저장소 참조 · 환경 변수 2");
});

test("앞 행을 지우거나 입력 방식을 바꾸면 남은 환경 변수 오류가 올바른 칸에 연결된다", async ({ page }) => {
  const form = page.locator(".profile-form");
  const add = form.getByRole("button", { name: "+ 환경 변수", exact: true });
  await add.click();
  await form.getByLabel("환경 변수 이름 1").fill("REGION");
  await form.getByLabel("환경 변수 값 1").fill("seoul");
  await add.click();
  await form.getByLabel("환경 변수 이름 2").fill("REGION");
  await form.getByRole("button", { name: "저장", exact: true }).click();
  await expect(form.getByLabel("환경 변수 이름 2")).toBeFocused();
  await expect(form.getByLabel("환경 변수 이름 2")).toHaveAccessibleDescription(/중복/);
  await expect(form.getByLabel("환경 변수 값 2")).toHaveAccessibleDescription(/값 또는 보안 저장소 참조/);

  await form.getByRole("button", { name: "환경 변수 항목 1 삭제" }).click();
  await expect(form.getByRole("alert")).not.toContainText("중복");
  await expect(form.getByLabel("환경 변수 이름 1")).not.toHaveAttribute("aria-invalid", "true");
  await expect(form.getByLabel("환경 변수 값 1")).toHaveAttribute("aria-invalid", "true");
  await form.getByRole("checkbox", { name: "보안 저장소 참조", exact: true }).check();
  const reference = form.getByLabel("보안 저장소 참조 1");
  await expect(reference).toHaveAccessibleDescription(/값 또는 보안 저장소 참조/);
  await reference.fill("region-label");
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(reference).toHaveAccessibleDescription("");
});
