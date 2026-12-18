import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("관리 실행에서 기본 경로를 키보드로 지우고 새 작업 디렉터리를 입력한다", async ({ page }) => {
  await prepare(page);
  const defaultPath = "/projects/original";
  await page.evaluate(async cwd => {
    const modulePath = "/src/features/profiles/profileStore.ts";
    const { useProfilesStore }: typeof import("../../src/features/profiles/profileStore") = await import(modulePath);
    const store = useProfilesStore.getState();
    store.updateProfile(store.profiles[0].id, { cwd });
  }, defaultPath);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  // 설정은 그룹 하나씩 보인다(처음은 일반).
  await page.getByRole("button", { name: /^관리 실행 / }).click();
  const field = page.getByRole("textbox", { name: "작업 디렉터리", exact: true });
  await expect(field).toHaveValue(defaultPath);
  await field.press("ControlOrMeta+a");
  await field.press("Backspace");
  expect(await field.inputValue()).toBe("");
  await expect(field).toHaveAccessibleDescription(/\/projects\/original/);
  await page.keyboard.type("/projects/new folder");
  await expect(field).toHaveValue("/projects/new folder");
  await expect(field).toHaveAccessibleDescription("");
  await page.getByRole("button", { name: "프로필 기본 경로 사용" }).click();
  await expect(field).toHaveValue(defaultPath);
});

test("좁은 관리 실행 화면에서 긴 인수 경로가 미리보기와 입력칸을 가로로 밀어내지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 800 });
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("button", { name: /^관리 실행 / }).click();
  const content = page.locator(".settings-content");
  const editor = content.locator(".managed-run .argv-editor");
  const input = editor.getByRole("textbox", { name: "추가 인수" });
  const argument = `--settings=/workspace/config/${"0123456789abcdef".repeat(6)}.json`;
  await input.fill(argument);
  await expect(editor.locator("code")).toContainText(argument);

  const bounds = await content.evaluate(panel => {
    const left = panel.getBoundingClientRect().left;
    const field = panel.querySelector(".managed-run .argv-editor textarea")!.getBoundingClientRect();
    const preview = panel.querySelector(".managed-run .argv-editor code")!.getBoundingClientRect();
    return {
      available: panel.clientWidth,
      scroll: panel.scrollWidth,
      left: Math.min(field.left, preview.left) - left,
      right: Math.max(field.right, preview.right) - left,
    };
  });
  expect(bounds.scroll, JSON.stringify(bounds)).toBeLessThanOrEqual(bounds.available + 1);
  expect(bounds.left).toBeGreaterThanOrEqual(0);
  expect(bounds.right).toBeLessThanOrEqual(bounds.available + 1);
  await expect(input).toHaveValue(argument);
});

test("좁은 관리 실행에서 등록 거절 후 입력과 초점을 유지해 Enter로 재시도한다", async ({ page, browserName }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const profilesPath = "/src/features/profiles/profileStore.ts";
    const { useProfilesStore }: typeof import("../../src/features/profiles/profileStore") = await import(profilesPath);
    const store = useProfilesStore.getState();
    const profile = store.profiles[0];
    store.updateProfile(profile.id, { descriptor: { ...profile.descriptor, program: "/mock/codex" } });
  });
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  const group = page.getByRole("button", { name: /^관리 실행 / });
  await expect(group).toBeVisible();
  await page.setViewportSize({ width: 320, height: 667 });
  await group.press("Enter");
  const requests = await page.evaluateHandle(async () => {
    const clientPath = "/src/features/daemon/client.ts";
    const { RpcClientError }: typeof import("../../src/features/daemon/client") = await import(clientPath);
    const client = window.__mockDaemon!.client;
    const launch = client.workloadLaunch.bind(client);
    const paths: string[] = [];
    const registered: string[] = [];
    client.workloadLaunch = async request => {
      paths.push(request.cwd);
      if (paths.length === 1) {
        await new Promise<void>(resolve => window.addEventListener("reject-launch", () => resolve(), { once: true }));
        throw new RpcClientError("QUEUE_FULL", "대기열이 가득 찼습니다.", true);
      }
      const outcome = await launch(request);
      registered.push(outcome.workload_id);
      return outcome;
    };
    return { paths, registered };
  });

  const field = page.getByRole("textbox", { name: "작업 디렉터리", exact: true });
  const cwd = "/projects/probe";
  await field.press("ControlOrMeta+a");
  await page.keyboard.type(cwd);
  const submit = page.getByRole("button", { name: "실행 등록", exact: true });
  for (let i = 0; i < 25 && !await submit.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  }
  await expect(submit).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(submit).toBeDisabled();
  await expect.poll(() => requests.evaluate(log => log.paths.length)).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event("reject-launch")));
  await expect(page.locator(".managed-run").getByRole("alert")).toContainText("QUEUE_FULL");
  await expect(field).toHaveValue(cwd);
  await expect(submit).toBeFocused({ timeout: 1500 });
  await expect(submit).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await expect(page.locator(".settings-page")).toBeHidden();
  expect(await requests.jsonValue()).toEqual({ paths: [cwd, cwd], registered: [expect.any(String)] });
});
