import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("원격 실행 환경 조회 실패 후 같은 호스트에서 입력을 유지하고 다시 조회해 실행한다", async ({ page, browserName }) => {
  await prepare(page);
  const log = await page.evaluateHandle(async () => {
    const profilePath = "/src/features/profiles/profileStore.ts";
    const { useProfilesStore } = await import(profilePath);
    const store = useProfilesStore.getState();
    const profile = store.profiles[0];
    store.updateProfile(profile.id, { descriptor: { ...profile.descriptor, program: "/mock/codex" } });
    window.__mockHosts!.add("build", "Build");
    const client = window.__mockHosts!.client("build");
    const snapshot = client.systemSnapshot.bind(client);
    const launch = client.workloadLaunch.bind(client);
    const calls: string[] = [];
    client.workloadLaunch = async request => {
      calls.push(request.cwd);
      return launch(request);
    };
    let fail = true;
    client.systemSnapshot = async () => {
      if (fail) throw new Error("probe offline");
      const current = await snapshot();
      return { ...current, capabilities: { ...current.capabilities, platform: "linux" } };
    };
    return { calls, recover: () => { fail = false; } };
  });
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  await page.getByRole("button", { name: /^관리 실행 / }).press("Enter");
  const host = page.getByRole("combobox", { name: "실행 호스트" });
  await expect(host).toBeVisible();
  await page.setViewportSize({ width: 320, height: 667 });
  await host.press("b");
  await expect(host).toHaveValue("build");
  const submit = page.getByRole("button", { name: "실행 등록", exact: true });
  const cwd = page.getByRole("textbox", { name: "작업 디렉터리", exact: true });
  await cwd.press("ControlOrMeta+a");
  await page.keyboard.type("/work/build");
  const args = page.getByRole("textbox", { name: "추가 인수" });
  await args.focus();
  await page.keyboard.type("--verbose");
  const error = page.locator(".managed-run").getByRole("alert").filter({ hasText: "probe offline" });
  await expect(error).toBeVisible();
  await expect(submit).toBeDisabled();
  await log.evaluate(state => state.recover());
  const retry = page.getByRole("button", { name: "실행 환경 다시 조회" });
  for (let i = 0; i < 25 && !await retry.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  }
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(error).toHaveCount(0);
  await expect(cwd).toBeFocused();
  await expect(host).toHaveValue("build");
  await expect(cwd).toHaveValue("/work/build");
  await expect(args).toHaveValue("--verbose");
  await expect(submit).toBeEnabled();
  expect(await log.evaluate(state => state.calls)).toEqual([]);
  await submit.press("Enter");
  await expect(page.locator(".settings-page")).toBeHidden();
  expect(await log.evaluate(state => state.calls)).toEqual(["/work/build"]);
});
