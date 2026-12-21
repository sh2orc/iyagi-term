import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";

test.use({ locale: "ko-KR", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });

test("빠른 실행 완료 후 연결 버튼에서 작업과 성공 여부를 확인하고 Enter로 이어 연다", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("dialog").getByRole("button", { name: "취소" }).press("Enter");
  await page.getByRole("button", { name: "codex 관리 실행" }).press("Enter");
  await expect(page.locator(".workload-row .workload-state")).toHaveText("실행 중");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const job = client.workloadSummaries().find(w => w.mode === "managed" && w.state === "RUNNING")!;
    client.killSession(job.session_id!, 0);
  });
  const finished = page.locator(".finished-row");
  await expect(finished.locator(".workload-state")).toHaveText("성공");
  const attach = finished.getByRole("button");
  await expect(attach).toHaveAccessibleName(/codex.*성공.*터미널 연결/i, { timeout: 2000 });
  const hint = /터미널 연결.*대화.*새 셸/;
  await expect(page.locator(".finished-list").getByText(hint)).toBeVisible({ timeout: 2000 });
  await expect(attach).toHaveAccessibleDescription(hint);
  await attach.press("Enter");
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await expect(finished).toHaveCount(0);
});

test("첫 화면의 빠른 실행 버튼에서 실행 전 자율 권한 경고를 확인한다", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("dialog").getByRole("button", { name: "취소" }).press("Enter");
  const card = page.getByRole("button", { name: "codex 관리 실행" });
  const toggle = page.getByRole("checkbox", { name: "Codex 완전 자율 권한" });
  await expect(toggle).toBeChecked();
  const path = await card.locator(".empty-cli-path").innerText();
  await card.focus();
  // 샌드박스는 확인한 OS(macOS)에서만 기본이므로 두 문구 다 맞다.
  const warning = /승인 없이, 샌드박스 안에서 실행됩니다|승인·샌드박스 없이 실행됩니다/;
  await expect(card).toHaveAccessibleDescription(warning, { timeout: 2000 });
  await toggle.press("Space");
  await expect(toggle).not.toBeChecked();
  await expect(card).toHaveAccessibleDescription(path);
  await toggle.press("Space");
  await expect(card).toHaveAccessibleDescription(warning);
});

test("첫 화면에서 빠른 실행 실패 후 누르고 있던 Enter를 떼고 다시 눌러야 재시도한다", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "취소", exact: true }).click();
  const card = page.getByRole("button", { name: "codex 관리 실행" });
  await expect(card).toBeVisible();
  const request = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const launch = client.workloadLaunch.bind(client);
    let rejectLaunch!: () => void;
    const pending = new Promise<never>((_, reject) => {
      rejectLaunch = () => reject(new Error("launch unavailable"));
    });
    let calls = 0;
    client.workloadLaunch = params => ++calls === 1 ? pending : launch(params);
    return { fail: rejectLaunch, count: () => calls };
  });
  await card.focus();
  await page.keyboard.down("Enter");
  await expect(card).toBeDisabled();
  await expect(card).toContainText("실행 요청 중");
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await request.evaluate(r => r.fail());
  await expect(page.getByText("launch unavailable")).toBeVisible();
  await expect(card).toBeEnabled();
  await expect(card).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await request.evaluate(r => r.count())).toBe(1);
  await page.keyboard.press("Enter");
  await expect(page.locator(".queue-drawer")).toBeVisible();
  expect(await request.evaluate(r => r.count())).toBe(2);
});

test("첫 셸 선택을 취소하면 두 실행 방법의 설명을 듣고 키보드로 관리 실행을 열 수 있다", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("dialog").getByRole("button", { name: "취소" }).press("Enter");
  const empty = page.locator(".empty-project");
  const shell = empty.getByRole("button", { name: "새 터미널", exact: true });
  const managed = empty.getByRole("button", { name: "관리 실행", exact: true });
  await expect(shell).toBeFocused();
  await expect(shell).toHaveAccessibleDescription(/기본 셸/);
  await page.keyboard.press("Tab");
  await expect(managed).toBeFocused();
  await expect(managed).toHaveAccessibleDescription(/프로그램.*인수/);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "관리 실행" }).getByRole("combobox", { name: "실행 프로필" })).toBeVisible();
});

test("첫 방문에 빈 대기열을 열면 하단 버튼이 닫기 동작을 안내하고 홈에서 관리 실행을 이어갈 수 있다", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("dialog").getByRole("button", { name: "취소" }).press("Enter");
  const toggle = page.locator(".strip-managed");
  await expect(toggle).toHaveAccessibleName("작업 대기열 열기");
  await toggle.press("Enter");
  const drawer = page.getByRole("complementary", { name: "작업 대기열" });
  await expect(drawer.getByText("대기 중인 작업이 없습니다.")).toBeVisible();
  await expect(drawer.getByText("등록된 작업이 없습니다.")).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toHaveAccessibleName("대기열 닫기");
  await expect(toggle).toHaveAttribute("title", /대기열 닫기$/);
  await page.keyboard.press("Space");
  await expect(drawer).toBeHidden();
  await expect(toggle).toHaveAccessibleName("작업 대기열 열기");
  const managed = page.locator(".empty-project").getByRole("button", { name: "관리 실행", exact: true });
  await expect(managed).toHaveAccessibleDescription(/프로그램.*인수/);
  await managed.press("Enter");
  await expect(page.getByRole("region", { name: "관리 실행" }).getByRole("combobox", { name: "실행 프로필" })).toBeVisible();
});
