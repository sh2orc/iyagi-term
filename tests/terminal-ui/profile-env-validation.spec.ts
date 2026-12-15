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
