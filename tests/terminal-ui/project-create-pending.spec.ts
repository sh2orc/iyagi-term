import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("프로젝트 생성 중에는 이름과 셸 언어를 잠그고 실패하면 수정 후 다시 열 수 있다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const openProjects = () => page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    useWorkbenchStore.getState().openModal({ kind: "projects" });
  });
  await openProjects();
  const name = page.getByLabel("프로젝트 이름");
  const locale = page.locator("#project-locale");
  await expect(locale).toBeEnabled();
  const initialLocale = await locale.inputValue();
  const create = page.getByRole("button", { name: "새 프로젝트 열기" });
  await name.fill("분석");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalProject.bind(client);
    const failure = new Promise(resolve => window.addEventListener("fail-create", resolve, { once: true }));
    client.terminalProject = async request => {
      if (request.action !== "write" || request.name !== "분석") return send(request);
      client.terminalProject = send;
      await failure;
      throw new Error("connection lost");
    };
  });
  await create.press("Enter");
  await expect(create).toBeDisabled();
  await expect(locale).toBeDisabled();
  await expect(name).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Shift+Tab");
  await expect(page.locator(".projects header button")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(name).toBeFocused();
  await name.press("End");
  await page.keyboard.type("2");
  await expect(name).toHaveValue("분석");
  await page.evaluate(() => window.dispatchEvent(new Event("fail-create")));
  await expect(page.locator("#project-error")).toBeVisible();
  await expect(name).toBeFocused();
  await expect(name).toBeEditable();
  await expect(locale).toBeEnabled();
  await expect(locale).toHaveValue(initialLocale);
  await name.fill("분석 수정");
  await create.press("Enter");
  await expect(name).toHaveCount(0);
  await expect(page.locator('.tab-bar[aria-busy="false"]')).toBeVisible();
  await openProjects();
  await expect(name).toHaveValue("분석 수정");
});
