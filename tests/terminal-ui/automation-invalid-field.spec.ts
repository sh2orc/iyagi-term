import { expect, test, type Locator } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 자동 입력 폼 오류는 고칠 칸으로 초점을 옮기지만, 초점이 떠나면 그 칸은 다른 칸과 똑같아 보였다 — 오류 문구는
 * 300px 넘게 아래의 단추 줄에만 있었다. 이제 그 칸은 위험 색 테두리와 aria-invalid로 남고, 고치면 사라진다.
 */

const border = (field: Locator) => field.evaluate((element) => getComputedStyle(element).borderTopColor);

test("자동 입력 폼에서 오류를 낸 칸은 초점이 떠나도 위험 색 테두리로 남고, 고치면 돌아온다", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().openAutomation()));
  await page.locator('label:has(input[name="automation-trigger"][value="every"])').click();
  const every = page.locator("#automation-every");
  const name = page.locator("#automation-name");
  const normal = await border(every);
  const danger = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--danger)";
    document.querySelector(".automation-page")!.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  expect(danger).not.toBe(normal);

  await every.fill("5");
  await page.locator(".automation-duration:has(#automation-every) select").selectOption("s");
  await page.locator(".automation-form button[type=submit]").click();
  const alert = page.locator('.automation-form [role="alert"]');
  await expect(alert).toHaveText("간격은 10초에서 7일 사이여야 합니다.");
  await expect(every).toBeFocused();
  await expect(every).toHaveAttribute("aria-invalid", "true");
  await expect(every).toHaveAttribute("aria-errormessage", (await alert.getAttribute("id"))!);
  // 초점이 다른 데로 가도 칸에 남는다 — 다른 칸은 보통 테두리다.
  await every.evaluate((element) => (element as HTMLElement).blur());
  expect(await border(every)).toBe(danger);
  expect(await border(name)).toBe(normal);

  // 고치면 오류 문구와 함께 표시도 사라진다.
  await every.fill("30");
  await expect(alert).toHaveCount(0);
  await expect(every).not.toHaveAttribute("aria-invalid", "true");
  await every.evaluate((element) => (element as HTMLElement).blur());
  expect(await border(every)).toBe(normal);
});

test("AI 규칙 저장 오류에서 이름 속 탭만 교체하고 목표를 유지한 채 다시 저장한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" }));
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  await page.locator("#automation-goal").fill("빌드 결과 확인");
  const advanced = page.locator(".automation-advanced summary");
  const name = page.locator("#automation-name");
  const submit = page.locator('.automation-form button[type="submit"]');
  await advanced.click();
  await name.fill("🚀배포\t검토");
  await advanced.click();
  await submit.click();
  await expect(name).toBeFocused();
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await page.keyboard.press("Space");
  await expect(name).toHaveValue("🚀배포 검토");
  await expect(name).not.toHaveAttribute("aria-invalid", "true");
  await submit.click();
  await expect(page.locator(".automation-rule-title")).toHaveText("🚀배포 검토");
  const rules = await page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).rules);
  expect(rules).toHaveLength(1);
  expect(rules[0].spec.writer?.goal).toBe("빌드 결과 확인");
});

test("320px AI 목표 입력 오류와 키보드 초점 표시를 구분한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" }));
  await page.locator(".automation-button").press("Enter");
  const form = page.locator(".automation-form");
  await expect(form).toBeVisible();
  await page.setViewportSize({ width: 320, height: 667 });
  await form.locator(".automation-ai-intro button").press("Enter");
  const goal = form.getByRole("textbox", { name: /^AI가 따라갈 목표/ });
  const protect = form.getByRole("checkbox", { name: "보호 모드", exact: true });
  const submit = form.locator('button[type="submit"]');
  await expect(goal).toBeFocused();
  const idle = form.getByRole("spinbutton", { name: "출력이 없는 시간", exact: true });
  await expect(idle).toBeVisible();
  await expect(form.getByRole("combobox", { name: "출력이 없는 시간 · 단위" })).toBeVisible();
  await submit.press("Enter");
  await expect(goal).toBeFocused();
  await expect(goal).toHaveAttribute("aria-invalid", "true");
  await expect(goal).toHaveAccessibleDescription(/목표를 적어 주세요/);
  await expect(goal).toHaveAttribute("aria-errormessage", "automation-form-error");
  await expect(form.getByRole("alert")).toBeInViewport();
  const errorBorder = await border(goal);
  await page.keyboard.press("Tab");
  await expect(protect).toBeFocused();
  await expect(goal).toHaveCSS("outline-style", "none");
  expect(await border(goal)).toBe(errorBorder);
  await page.keyboard.press("Shift+Tab");
  await expect(goal).toBeFocused();
  await expect(goal).toBeInViewport();
  await expect(goal).toHaveCSS("outline-style", "solid");
  expect(await border(goal)).toBe(errorBorder);
  await page.keyboard.insertText("a".repeat(4001));
  await expect(goal).toHaveAccessibleDescription(/4001바이트/);
  await goal.press("ControlOrMeta+a");
  await page.keyboard.insertText("작업 현황 확인");
  await expect(goal).not.toHaveAttribute("aria-invalid", "true");
  await expect(goal).not.toHaveAttribute("aria-errormessage");
  await idle.press("ControlOrMeta+a");
  await page.keyboard.type("0");
  await submit.press("Enter");
  await expect(idle).toBeFocused();
  await expect(idle).toHaveAccessibleDescription(/출력이 없는 시간은/);
  await expect(idle).toHaveCSS("outline-style", "solid");
  await expect(goal).toHaveValue("작업 현황 확인");
});
