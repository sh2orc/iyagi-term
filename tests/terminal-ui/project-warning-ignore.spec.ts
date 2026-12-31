import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/** 데몬에 배치를 올리는 요청만 실패시킨다(`body`의 data-offline이 있는 동안). 올린 횟수는 data-writes에 센다. */
async function failWrites(page: Page) {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalProject.bind(client);
    client.terminalProject = async request => {
      if (request.action === "write") {
        document.body.dataset.writes = String(Number(document.body.dataset.writes ?? 0) + 1);
        if (document.body.dataset.offline) throw new Error("offline");
      }
      return send(request);
    };
    document.body.dataset.offline = "1";
  });
}
const writes = (page: Page) => page.evaluate(() => Number(document.body.dataset.writes ?? 0));
const online = (page: Page) => page.evaluate(() => { delete document.body.dataset.offline; });

test("배치 저장 안내를 무시하고 닫으면 저장이 또 실패해도 다시 알리지 않고, 직접 저장이 실패하면 다시 알리며 저장되면 사라진다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await failWrites(page);
  const addTab = async () => {
    await page.getByTestId("new-tab-button").click();
    await page.getByRole("button", { name: "새 터미널", exact: true }).click();
  };
  const warning = page.getByRole("button", { name: "배치 저장 확인" });
  const dialog = page.getByRole("dialog", { name: "프로젝트 워크스페이스", exact: true });
  const ready = () => expect(dialog.locator(".projects")).toHaveAttribute("aria-busy", "false");
  const ignore = dialog.getByRole("button", { name: "무시하고 닫기" });

  await addTab();
  await warning.click();
  await ready();
  await expect(dialog.getByRole("alert")).toContainText("저장본을 확인하세요");
  await expect(ignore).toHaveAccessibleDescription(/저장본을 확인하세요/);
  await ignore.click();
  await expect(dialog).toHaveCount(0);
  await expect(warning).toHaveCount(0);
  // 창을 연 안내 단추가 사라져도 초점은 보던 터미널로 간다.
  await expect.poll(() => page.evaluate(() => document.activeElement?.className)).toContain("xterm-helper-textarea");

  // 같은 실패가 이어지는 동안에는 다시 알리지 않는다.
  const before = await writes(page);
  await addTab();
  await expect.poll(() => writes(page)).toBeGreaterThan(before);
  await expect(warning).toHaveCount(0);

  // 창을 다시 열어 직접 저장했는데 또 실패하면 안내와 복구 수단이 돌아온다.
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    useWorkbenchStore.getState().openModal({ kind: "projects" });
  });
  await ready();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(ignore).toHaveCount(0);
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(dialog.getByRole("alert")).toContainText("저장 여부를 확인하지 못했습니다");
  await expect(dialog.getByText("새 이름으로 복구 사본 저장")).toBeVisible();
  await expect(ignore).toBeVisible();
  await dialog.locator("header button").click();
  await expect(warning).toBeVisible();

  // 저장이 되면 안내도 무시도 끝난다.
  await online(page);
  await warning.click();
  await ready();
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(dialog.locator("#project-save-status")).toContainText("갱신");
  await expect(ignore).toHaveCount(0);
  await dialog.locator("header button").click();
  await expect(warning).toHaveCount(0);
});

test("배치 편집에서 저장 안내를 무시하고 닫으면 초점이 화면 제목으로 가고, 이어지는 실패는 다시 알리지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByRole("button", { name: "배치 편집", exact: true }).click();
  await failWrites(page);
  const rename = async (title: string) => {
    await page.locator(".layout-group-rename").click();
    const input = page.getByRole("textbox", { name: "그룹 이름" });
    await input.fill(title);
    await input.press("Enter");
  };
  const status = page.locator(".layout-editor-header").getByRole("status");
  const warning = status.getByRole("button", { name: "배치 저장 확인" });
  const dialog = page.getByRole("dialog", { name: "프로젝트 워크스페이스", exact: true });

  await rename("검토");
  await warning.press("Enter");
  await expect(dialog.locator(".projects")).toHaveAttribute("aria-busy", "false");
  await dialog.getByRole("button", { name: "무시하고 닫기" }).press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(warning).toHaveCount(0);
  await expect(page.locator("#layout-editor-title")).toBeFocused();

  const before = await writes(page);
  await rename("다시 검토");
  await expect.poll(() => writes(page)).toBeGreaterThan(before);
  await expect(warning).toHaveCount(0);

  await online(page);
  await rename("최종 검토");
  await expect(status).toContainText("배치 저장 완료");
});
