import { expect, test } from "@playwright/test";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

test("종료 확인 요청 중에는 대화상자에 초점을 두고 실패 후 취소하면 호출 위치로 돌아간다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live] .xterm-helper-textarea:focus")).toHaveCount(1);
  const opener = page.getByRole("tab", { selected: true });
  await opener.focus();
  await page.evaluate(async () => {
    const { SessionController } = await import("/src/features/terminal/sessionController.ts");
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    // 종료 요청만 보류하고, 실패 시처럼 대화상자를 열어 둔 채 완료한다.
    SessionController.prototype.confirmQuit = () => new Promise<void>(resolve => {
      window.addEventListener("finish-test-quit", () => resolve(), { once: true });
    });
    useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 1 });
  });
  const dialog = page.getByRole("dialog");
  const cancel = dialog.locator(".quit-cancel");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(cancel).toBeDisabled();
  await expect(dialog).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Shift+Tab");
  await expect(dialog).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event("finish-test-quit")));
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("탭 탐색 중 종료 확인을 취소하면 같은 탭에서 키보드 탐색을 이어간다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live] .xterm-helper-textarea:focus")).toHaveCount(1);
  const tab = page.getByRole("tab", { selected: true });
  await tab.focus();
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 1 });
  });
  const dialog = page.getByRole("dialog");
  const cancel = dialog.locator(".quit-cancel");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.locator(".quit-choice").first()).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(tab).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Tab");
  await expect(tab.locator(".tab-close")).toBeFocused();
});

test("탭에서 연 명령 팔레트는 Tab을 가두고 Escape 후 호출한 탭에 초점을 유지한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  const mac = await page.evaluate(async () => {
    const path = "/src/features/terminal/shortcuts.ts";
    return (await import(path)).currentPlatform() === "darwin";
  });
  const tab = page.getByRole("tab", { selected: true });
  await tab.press(mac ? "Meta+k" : "Control+k");
  const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
  const input = dialog.getByRole("combobox");
  await expect(input).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.locator(".library-add")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(input).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(tab).toBeFocused();

  // 팔레트가 다른 대화상자로 교체돼도 처음 연 탭으로 돌아온다.
  await page.keyboard.press(mac ? "Meta+k" : "Control+k");
  await input.fill("터미널 검색");
  await input.press("Enter");
  const search = page.getByRole("dialog", { name: "터미널 검색" });
  await expect(search).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(search).toHaveCount(0);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(tab).toBeFocused({ timeout: 1500 });
});

test("탭에서 단축키로 연 터미널 검색은 Tab을 순환하고 Escape 후 호출한 탭에 초점을 유지한다", async ({ page }) => {
  await prepare(page);
  const terminal = page.locator(".pane-body[data-phase=live]").getByRole("textbox", { name: "터미널 입력", exact: true });
  await expect(terminal).toBeFocused();
  const mac = await page.evaluate(async () => {
    const path = "/src/features/terminal/shortcuts.ts";
    return (await import(path)).currentPlatform() === "darwin";
  });
  const shortcut = mac ? "Meta+f" : "Control+Shift+f";
  const tab = page.getByRole("tab", { selected: true });
  const dialog = page.getByRole("dialog", { name: "터미널 검색" });
  const input = dialog.getByRole("textbox", { name: "터미널 검색어" });
  await tab.press(shortcut);
  await expect(input).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("checkbox", { name: "정규식" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(input).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("radio", { checked: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("checkbox").first()).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("radio", { checked: true })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  const journal = dialog.getByRole("radio").last();
  await expect(journal).toBeChecked();
  await page.keyboard.press("Tab");
  await expect(input).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(journal).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  // 닫은 직후뿐 아니라 터미널 초점 복원 콜백이 실행된 뒤에도 탭에 남아야 한다.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(tab).toBeFocused({ timeout: 1500 });

  await terminal.press(shortcut);
  await expect(input).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(terminal).toBeFocused();
});

test("일괄 재개 확인 중 글자를 확대하면 스크롤이 생긴 목록에 Shift+Tab으로 진입한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const workloadIds = Array.from({ length: 10 }, (_, i) => "task-" + i);
    useWorkbenchStore.getState().openModal({ kind: "resume-agents", workloadIds });
  });
  const dialog = page.getByRole("dialog");
  const list = dialog.getByRole("list");
  const cancel = dialog.getByRole("button", { name: "취소", exact: true });
  await expect(cancel).toBeFocused();
  await expect(list).toHaveJSProperty("tabIndex", -1);
  const zoom = await page.addStyleTag({ content: ".resume-agents-list li { font-size: 24px; }" });
  const last = list.getByRole("listitem").last();
  await expect(last).not.toBeInViewport();
  await expect(list).toHaveJSProperty("tabIndex", 0);
  await page.keyboard.press("Shift+Tab");
  await expect(list).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("End");
  await expect(last).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  await zoom.evaluate(el => el.remove());
  await expect(list).toHaveJSProperty("tabIndex", -1);
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "재개", exact: true })).toBeFocused();
});

test("keyboard users can inspect the last item before confirming a long bulk resume list", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    const workloadIds = Array.from({ length: 40 }, (_, index) => "task-" + index);
    useWorkbenchStore.getState().openModal({ kind: "resume-agents", workloadIds });
  });

  const dialog = page.getByRole("dialog");
  const list = dialog.getByRole("list");
  const last = list.getByRole("listitem").last();
  const cancel = dialog.getByRole("button", { name: "취소", exact: true });
  await expect(cancel).toBeFocused();
  await expect(last).not.toBeInViewport();
  await page.keyboard.press("Shift+Tab");
  await expect(list).toBeFocused();
  await page.keyboard.press("End");
  await expect(last).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
});

test("Tab and Shift+Tab stay in the bulk resume confirmation until it is dismissed", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    useWorkbenchStore.getState().openModal({ kind: "resume-agents", workloadIds: ["finished-task"] });
  });

  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveAccessibleName(/끝난 에이전트 대화/);
  await expect(dialog).toHaveAccessibleDescription(/1/);
  const cancel = dialog.getByRole("button", { name: "취소", exact: true });
  const confirm = dialog.getByRole("button", { name: "재개", exact: true });
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
});


test("Tab and Shift+Tab stay inside a simple notice until Escape dismisses it", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openModal({ kind: "notice", message: "Keyboard focus check" });
  });

  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveAccessibleName("알림");
  await expect(dialog).toHaveAccessibleDescription("Keyboard focus check");
  const confirm = dialog.locator("button").first();
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await expect(dialog).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

// 복사 실패 안내처럼 직접 복사할 글이 함께 뜨는 알림. macOS WebKit의 기본 Tab은 단추를 건너뛰어
// 글 칸에서 Tab을 누르면 확인 단추 대신 대화상자 밖으로 나갔다.
test("직접 복사할 글이 있는 알림에서 Tab과 Shift+Tab은 글 칸과 확인 단추를 오간다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openModal({ kind: "notice", message: "Copy failed", detail: "copy me" });
  });

  const dialog = page.getByRole("dialog");
  const detail = dialog.getByRole("textbox", { name: "Copy failed" });
  const confirm = dialog.getByRole("button", { name: "확인" });
  await expect(detail).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(detail).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(detail).toBeFocused();
});

test("물음표 도움말은 숨은 컨트롤을 건너뛰고 닫을 때 호출한 버튼으로 돌아온다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const trigger = page.locator(".automation-button");
  await trigger.focus();
  await trigger.dispatchEvent("keydown", { key: "?", isComposing: true });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.keyboard.press("Shift+Slash");
  const dialog = page.getByRole("dialog", { name: "키보드 단축키" });
  const close = dialog.getByRole("button", { name: "닫기" });
  const list = dialog.getByRole("region", { name: "키보드 단축키" });
  await expect(close).toBeFocused();
  await expect(dialog).toHaveAccessibleDescription(/Esc/);
  await expect(list.getByRole("table")).toHaveAccessibleName("키보드 단축키");
  await expect(list.getByRole("row", { name: /입력 칸과 터미널 밖에서/ })).toContainText("?");
  await page.keyboard.press("Tab");
  await expect(list).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(close).toBeFocused();
  await expect(list.getByRole("row", { name: /명령 팔레트/ })).toContainText("K");
  await dialog.evaluate(node => {
    const hidden = document.createElement("button");
    hidden.style.display = "none";
    node.append(hidden);
  });
  await page.keyboard.press("Shift+Tab");
  await expect(list).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await trigger.evaluate(button => button.focus());
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  const tabClose = page.getByRole("tab").first().getByRole("button");
  await tabClose.focus();
  await page.keyboard.press("Shift+Slash");
  await expect(close).toBeFocused();
  await close.press("Enter");
  await expect(dialog).toHaveCount(0);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(tabClose).toBeFocused();

  await trigger.press("Enter");
  const search = page.getByRole("searchbox", { name: /규칙 이름/ });
  await search.press("Shift+Slash");
  await expect(search).toHaveValue("?");
  await expect(dialog).toHaveCount(0);
});

test("첫 대화상자를 읽는 동안 Tab이 터미널로 빠지지 않고 Esc로 닫을 수 있다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  let release!: () => void;
  const loading = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/src/app/Modals.tsx*", async route => {
    await loading;
    await route.continue();
  });
  const open = (message: string) => page.evaluate(async text => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    useWorkbenchStore.getState().openModal({ kind: "notice", message: text });
  }, message);

  try {
    await open("첫 안내");
    const status = page.locator('.modal[role="status"]');
    await expect(status).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(status).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
  } finally {
    release();
  }
  await open("다음 안내");
  await expect(page.getByRole("dialog")).toContainText("다음 안내");
  await expect(page.getByRole("dialog").getByRole("button")).toBeFocused();
});

test("좁은 창의 AI 작업 목록에서 Esc로 검색어만 지우고 선택한 필터를 유지한다", async ({ page, browserName }) => {
  await prepare(page);
  await page.setViewportSize({ width: 640, height: 400 });
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    await daemon.seedMission({ title: "배포 준비" });
  });
  await page.getByTestId("mission-list-button").press("Enter");
  const dialog = page.getByRole("dialog", { name: "AI 작업 목록" });
  const search = dialog.getByRole("searchbox");
  const active = dialog.getByRole("button", { name: /^진행 중/ });
  const result = dialog.getByRole("button", { name: /^배포 준비/ });
  await expect(search).toBeFocused();
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  for (let i = 0; i < 4; i++) await page.keyboard.press(tab);
  await expect(active).toBeFocused();
  await expect(active).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await expect(active).toHaveAttribute("aria-pressed", "true");
  await expect(result).toBeVisible();
  for (let i = 0; i < 4; i++) await page.keyboard.press(`Shift+${tab}`);
  await expect(search).toBeFocused();
  await page.keyboard.type("missing");
  await expect(dialog.getByRole("status")).toHaveText("진행 중 · missing · 조건에 맞는 AI 작업이 없습니다.");

  await page.keyboard.down("Escape");
  await expect(search).toHaveValue("");
  await page.keyboard.down("Escape");
  await page.keyboard.up("Escape");
  await expect(search).toBeFocused();
  await expect(active).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("ArrowDown");
  await expect(result).toBeFocused();
  await expect(result).toBeInViewport();
  await page.keyboard.press("ArrowUp");
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("좁은 창에서 End로 간 마지막 작업이 실제 높이로 바뀐 뒤에도 화면 안에 남는다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    await daemon.seedMission({ agents: 1 });
    const { client } = daemon;
    const [sample] = (await client.missionList({ archived: false, cursor: null, limit: 1 })).items;
    const items = Array.from({ length: 60 }, (_, i) => ({
      ...sample, id: String(i), title: `작업 ${i}`, updated_at: new Date(1750000000000 - i * 60000).toISOString(),
    }));
    client.missionList = async () => ({ items, next_cursor: null });
  });
  await page.getByTestId("mission-list-button").press("Enter");
  const list = page.getByTestId("mission-list");
  await expect(list.locator(".mission-list-row")).toHaveCount(60);
  await page.setViewportSize({ width: 390, height: 844 });
  await list.getByTestId("mission-list-search").press("ArrowDown");
  await page.keyboard.press("End");
  const last = list.locator(".mission-list-open:focus");
  await expect(last.locator(".mission-list-title")).toHaveText("작업 59");
  // 처음 그리는 둘레의 행이 예상 높이에서 실제 높이로 바뀌기 전에 통과하지 않도록 몇 프레임 기다린다.
  await page.evaluate(() => new Promise<void>(resolve => {
    let frames = 10;
    const next = () => --frames ? requestAnimationFrame(next) : resolve();
    next();
  }));
  await expect(last).toBeInViewport({ ratio: 0.99 });
});

test("네이티브 메뉴에서 AI 작업 목록을 열고 Escape로 닫으면 원래 탭에서 탐색을 이어간다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live] .xterm-helper-textarea:focus")).toHaveCount(1);
  await page.getByTestId("new-tab-button").click();
  await expect(page.locator(".empty-actions .primary")).toBeFocused();
  const tabs = page.getByRole("tablist").getByRole("tab");
  await tabs.last().focus();
  await page.keyboard.press("ArrowLeft");
  await expect(tabs.first()).toBeFocused();
  await page.evaluate(async () => {
    const path = "/src/app/nativeMenuCommands.ts";
    const { runNativeMenuCommand } = await import(path);
    runNativeMenuCommand({ kind: "command", command: "mission-list" }, {});
  });
  const dialog = page.getByRole("dialog", { name: "AI 작업 목록" });
  await expect(dialog.getByRole("searchbox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(tabs.first()).toBeFocused({ timeout: 1500 });
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowRight");
  await expect(tabs.last()).toBeFocused();
});

test("AI 작업 작성 중 목록을 키보드로 닫으면 목록을 연 단추로 초점이 돌아온다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const trigger = page.getByTestId("mission-list-button");
  const dialog = page.getByRole("dialog", { name: "AI 작업 목록" });
  const search = dialog.getByTestId("mission-list-search");
  const goal = page.getByTestId("create-goal");

  // 목록에서 새 작성 패널로 이동할 때는 목표 입력 칸이 초점을 받는다.
  await trigger.press("Enter");
  await expect(search).toBeFocused();
  await dialog.getByTestId("mission-list-new").press("Enter");
  await expect(goal).toBeFocused();
  await goal.fill("작성 중인 목표");

  // WebKit은 목록을 한 번 연 뒤 낮은 창에서 숨긴 이름표만큼 본문을 늘려, 초점 이동이 앱 전체를 밀어 올렸다.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 640, height: 400 });
  await expect(goal).toBeInViewport();
  expect(await page.locator("#root").evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
  await page.setViewportSize(size);

  await trigger.press("Enter");
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  // 초점을 다시 지정하지 않고 Enter만 눌러 목록을 다시 열 수 있어야 한다.
  await page.keyboard.press("Enter");
  await expect(search).toBeFocused();
  await dialog.getByRole("button", { name: "닫기", exact: true }).press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(goal).toHaveValue("작성 중인 목표");
});

test("미션 한도 패널과 중단 확인에서 양방향 Tab을 순환하고 Esc로 메뉴 단추에 복귀한다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 1 });
  const trigger = page.getByTestId("mission-control");
  await trigger.press("Enter");
  await page.getByTestId("mission-limits").press("Enter");
  const limits = page.getByTestId("mission-limits-editor");
  const first = limits.locator("input:enabled,select:enabled,button:enabled").first();
  await expect(first).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(limits.getByTestId("limits-close")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(first).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await trigger.press("Enter");
  await page.getByTestId("mission-cancel").press("Enter");
  const dialog = page.getByTestId("mission-cancel-confirm");
  await expect(dialog).toHaveAccessibleDescription(/.+/);
  const cancel = dialog.getByRole("button", { name: "취소", exact: true });
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByTestId("mission-cancel-ok")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});
