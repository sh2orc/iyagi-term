import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

async function openProjects(page: Page) {
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    useWorkbenchStore.getState().openModal({ kind: "projects" });
  });
  await expect(page.locator(".projects")).toHaveAttribute("aria-busy", "false");
}

test("전환 직후 프로젝트 조회가 한 번 실패해도 다시 전환할 때 원래 이름을 유지한다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  await openProjects(page);
  const dialog = page.getByRole("dialog", { name: "프로젝트 워크스페이스" });
  const name = dialog.getByLabel("프로젝트 이름");
  await name.fill("분석");
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(dialog.getByRole("status")).toContainText("갱신");

  // 새 프로젝트를 연 직후 첫 조회만 끊고, 워크스페이스 관리 화면에서는 정상 응답한다.
  await page.addInitScript(() => {
    if (sessionStorage.getItem("project-list-interrupted")) return;
    let harness: { client: MockDaemonClient };
    Object.defineProperty(window, "__mockDaemon", {
      configurable: true,
      get: () => harness,
      set(value) {
        harness = value;
        const client = harness.client;
        const send = client.terminalProject.bind(client);
        client.terminalProject = async request => {
          if (request.action === "list") {
            client.terminalProject = send;
            sessionStorage.setItem("project-list-interrupted", "1");
            throw new Error("Project lookup interrupted");
          }
          return send(request);
        };
      },
    });
  });
  await name.fill("운영");
  await dialog.getByText("새 프로젝트 열기").click();
  await expect(page.locator(".workspace-save-warning")).toBeVisible();
  await expect(live).toBeVisible();
  await openProjects(page);
  const current = dialog.locator('li[aria-current="true"] strong');
  await expect(current).toHaveText("운영");
  expect.soft(await name.inputValue()).toBe("운영");
  await expect(dialog.getByText("새 이름으로 복구 사본 저장")).toBeDisabled();
  await expect(dialog.getByText("새 프로젝트 열기")).toBeDisabled();

  await name.fill("미저장 이름");
  await dialog.getByText("목록 새로고침").click();
  await expect(dialog.getByText("새 이름으로 복구 사본 저장")).toBeEnabled();
  await expect(name).toHaveValue("미저장 이름");
  await dialog.getByRole("button", { name: "복원 분석" }).click();
  await dialog.getByRole("button", { name: "복원", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.tab-bar[aria-busy="false"]')).toBeVisible();
  await openProjects(page);
  await expect(current).toHaveText("분석");
  expect(await dialog.locator("li strong").allTextContents()).toContain("운영");
});
