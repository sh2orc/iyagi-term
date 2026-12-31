import { expect, test, type Locator } from "@playwright/test";

// 저장 이력이 없는 최소 크기 창에서 Windows용 모의 셸 4개를 표시한다.
test.use({
  locale: "ko-KR",
  userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
  viewport: { width: 640, height: 400 },
});

/** 터미널의 입력 요소. */
const terminalInput = (scope: Locator): Locator => scope.getByRole("textbox", { name: "터미널 입력", exact: true });

test("320px 화면에서 가로 스크롤 없이 시작 셸과 저장 옵션, 취소를 조작한다", async ({ page }) => {
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: "시작 터미널 선택" });
  await expect(dialog).toBeVisible();
  // 600px 이하에서도 워크벤치를 유지하도록 설정 화면 위에 셸 선택창을 연다.
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const store = useWorkbenchStore.getState();
    store.setPage("settings");
    store.openModal({ kind: "shell-select" });
  });
  await page.setViewportSize({ width: 320, height: 568 });
  const shells = dialog.getByRole("group").getByRole("button");
  const save = dialog.getByRole("checkbox", { name: "선택한 셸을 기본으로 저장" });
  const cancel = dialog.getByRole("button", { name: "취소" });
  await expect(shells.first()).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect(shells.first()).toBeInViewport({ ratio: 0.99 });
  await page.keyboard.press("End");
  await expect(shells.last()).toBeFocused();
  await expect(shells.last()).toBeInViewport({ ratio: 0.99 });
  await expect(save).toBeInViewport({ ratio: 0.99 });
  await expect(cancel).toBeInViewport({ ratio: 0.99 });
  await save.uncheck();
  await expect(save).not.toBeChecked();
  await cancel.click();
  await expect(dialog).toHaveCount(0);
});

test("기본 셸 미지정 시 긴 프로필 이름도 가로 스크롤 없이 끝까지 구별한다", async ({ page }) => {
  const label = "DevelopmentEnvironment".repeat(4) + "staging";
  await page.addInitScript(label => {
    const profile = { id: "custom:" + label, label, program: "pwsh", argv: [], kind: "pwsh", detail: null, builtin: false };
    localStorage.setItem("iyagi.shellprofiles.v1", JSON.stringify({
      state: { custom: [profile], defaultProfileId: null }, version: 0,
    }));
  }, label);
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: "시작 터미널 선택" });
  const list = dialog.getByRole("group");
  await expect(list.getByRole("button").first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(list.getByRole("button", { name: label })).toBeFocused();
  expect(await list.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect(list.getByText(label)).toBeInViewport({ ratio: 0.99 });
});

test("시작 셸 목록에서 긴 WSL 배포판 상세 이름도 가로 스크롤 없이 보인다", async ({ page }) => {
  const distro = "DevelopmentEnvironment".repeat(5) + "staging";
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: "시작 터미널 선택" });
  await expect(dialog.getByRole("group").getByRole("button").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.evaluate(async distro => {
    const { setShellProbe } = await import("/src/features/terminal/shellDeps.ts");
    const { mockSystemProbe } = await import("/src/features/bridge/systemProbe.ts");
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const probe = mockSystemProbe();
    const shells = await probe.listShells();
    setShellProbe({ ...probe, listShells: async () =>
      shells.map(shell => shell.kind === "wsl" ? { ...shell, distro } : shell) });
    useWorkbenchStore.getState().openModal({ kind: "shell-select" });
  }, distro);
  const list = dialog.getByRole("group");
  const detail = list.getByText(distro, { exact: true });
  await expect(detail).toBeVisible();
  expect(await list.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await detail.scrollIntoViewIfNeeded();
  await expect(detail).toBeInViewport({ ratio: 0.99 });
});

test("첫 셸을 선택할 때까지 xterm을 로드하지 않는다", async ({ page, browserName }) => {
  const requests: string[] = [];
  const imeRequests: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.endsWith("/xtermRuntime.ts")) requests.push(request.url());
    if (new URL(request.url()).pathname.endsWith("/imeBridge.ts")) imeRequests.push(request.url());
  });
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: "시작 터미널 선택" });
  const first = dialog.getByRole("group").getByRole("button").first();
  await expect(first).toBeFocused();
  expect(requests).toHaveLength(0);
  expect(imeRequests).toHaveLength(0);
  await first.click();
  await expect(page.locator('.pane-body[data-phase="live"] .xterm-helper-textarea:focus')).toHaveCount(1);
  expect(requests).toHaveLength(1);
  expect(imeRequests).toHaveLength(browserName === "webkit" ? 1 : 0);
});

test("첫 셸 선택을 취소한 Enter를 계속 눌러도 새 터미널이 열리지 않는다", async ({ page }) => {
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: "시작 터미널 선택" });
  await expect(dialog.getByRole("group").getByRole("button").first()).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "취소" })).toBeFocused();
  await page.keyboard.down("Enter");
  const start = page.locator(".empty-project .empty-actions .primary");
  await expect(start).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.locator(".pane-body")).toHaveCount(0);
  await expect(start).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator('.pane-body[data-phase="live"]').getByRole("textbox")).toBeFocused();
});

test("첫 화면이 열리기 전부터 누른 Enter로 기본 셸을 선택하지 않는다", async ({ page }) => {
  await page.keyboard.down("Enter");
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: "시작 터미널 선택" });
  const first = dialog.getByRole("group").getByRole("button").first();
  await expect(first).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(first).toBeFocused({ timeout: 1000 });
  expect(await page.evaluate(() =>
    JSON.parse(localStorage.getItem("iyagi.shellprofiles.v1") ?? "null")?.state?.defaultProfileId ?? null,
  )).toBeNull();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
});

for (const remember of [true, false]) {
  test(`첫 실행에서 저장 여부를 확인하고 ${remember ? "기본 셸로 저장" : "이번에만 실행"}한다`, async ({ page }) => {
    await page.goto("/");
    const dialog = page.getByRole("dialog", { name: "시작 터미널 선택" });
    const shells = dialog.getByRole("group").getByRole("button");
    const save = dialog.getByRole("checkbox", { name: "선택한 셸을 기본으로 저장" });
    await expect(shells).toHaveCount(4);
    await expect(shells.first()).toBeFocused();
    await expect(save).toBeChecked();
    await expect(save).toBeInViewport({ ratio: 0.99 });
    await expect(dialog.getByRole("button", { name: "취소" })).toBeInViewport({ ratio: 0.99 });

    if (!remember) {
      // 표시 영역이 더 낮아져 목록을 스크롤해도 안내와 저장 옵션은 함께 보인다.
      await page.setViewportSize({ width: 640, height: 320 });
      await page.keyboard.press("End");
      await expect(shells.last()).toBeFocused();
      await expect(shells.last()).toBeInViewport({ ratio: 0.99 });
      await expect(dialog.getByRole("heading")).toBeInViewport({ ratio: 0.99 });
      await expect(save).toBeInViewport({ ratio: 0.99 });
      await page.keyboard.press("Tab");
      await expect(save).toBeFocused();
      await page.keyboard.press("Space");
      await expect(save).not.toBeChecked();
      await page.keyboard.press("Shift+Tab");
      await expect(shells.last()).toBeFocused();
    }
    const launches = await page.evaluateHandle(() => {
      const client = window.__mockDaemon!.client;
      const launch = client.workloadLaunch.bind(client);
      const ids: string[] = [];
      client.workloadLaunch = request => {
        ids.push(request.request_id);
        return launch(request);
      };
      return ids;
    });
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    const live = page.locator('.pane-body[data-phase="live"]');
    await expect(live).toHaveCount(1);
    const input = live.locator(".xterm-helper-textarea");
    // WebKit에서 입력란이 잠시 겹칠 수 있어 개수와 초점을 같은 시점에 확인한다.
    await expect.poll(() => input.evaluateAll(fields =>
      fields.map(field => field === document.activeElement))).toEqual([true]);
    expect(await launches.jsonValue()).toHaveLength(1);
    const saved = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("iyagi.shellprofiles.v1") ?? "null")?.state?.defaultProfileId ?? null);
    expect(saved).toBe(remember ? "powershell" : null);
  });
}

test("첫 셸 시작 중과 실패 후에 선택한 셸을 표시하고 Enter로 같은 셸을 재시도한다", async ({ page }) => {
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: "시작 터미널 선택" });
  await dialog.getByRole("checkbox").uncheck();
  const probe = await page.evaluateHandle(async () => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client;
    const launch = client.workloadLaunch.bind(client);
    const attempts: string[][] = [];
    let fail!: () => void;
    const pending = new Promise<never>((_, reject) => {
      fail = () => reject(new RpcClientError("SPAWN_FAILED", "pty spawn failed", false, { reason_code: "spawn_host_exhausted" }));
    });
    client.workloadLaunch = request => {
      attempts.push([request.program, ...request.argv]);
      return attempts.length === 1 ? pending : launch(request);
    };
    return { attempts, fail };
  });

  const wsl = dialog.getByRole("button", { name: /^WSL/ });
  await expect(wsl).toHaveAccessibleName("WSL — Ubuntu");
  await wsl.press("Enter");
  const title = page.locator(".pane-title-text");
  await expect(page.locator('.pane-overlay[role="status"]')).toContainText("세션 시작 중");
  await expect.poll(() => probe.evaluate(p => p.attempts.length)).toBe(1);
  await expect(title).toHaveText("WSL — Ubuntu");
  await probe.evaluate(p => p.fail());
  const error = page.locator('.pane-overlay[role="alert"]');
  await expect(error).toContainText("잠시 후 다시 시도");
  await expect(title).toHaveText("WSL — Ubuntu");
  await expect(error.getByRole("button", { name: "재시도" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(terminalInput(page.locator('.pane-body[data-phase="live"]'))).toBeFocused();
  await expect(title).toHaveText("WSL — Ubuntu");
  const attempts = await probe.evaluate(p => p.attempts);
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
});

test("첫 셸의 크기 변경 덮개가 화면을 복제해 둔 동안에도 터미널 입력은 하나로 잡히고 초점을 받는다", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("dialog", { name: "시작 터미널 선택" }).getByRole("group").getByRole("button").first().press("Enter");
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(terminalInput(live)).toBeFocused();
  // 덮개는 크기 변경이 적용될 때까지 떠 있다 — 응답을 붙잡아 그 구간에서 검사한다.
  const release = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const resize = client.sessionResize.bind(client);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    client.sessionResize = async request => {
      await held;
      return resize(request);
    };
    return release;
  });
  await page.setViewportSize({ width: 800, height: 500 });
  const cover = live.locator(".terminal-zoom-preview");
  await expect(cover).toHaveCount(1);
  await expect(live.locator(".xterm-helper-textarea")).toHaveCount(1);
  await expect(terminalInput(live)).toBeFocused();
  await release.evaluate(open => open());
  await expect(cover).toHaveCount(0);
});

test("첫 실행에서 기본 셸 저장에 실패해도 선택한 셸을 열고 저장 실패를 알린다", async ({ page }) => {
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: "시작 터미널 선택" });
  await expect(dialog.getByRole("checkbox")).toBeChecked();
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "iyagi.shellprofiles.v1") throw new DOMException("quota", "QuotaExceededError");
      write.call(this, key, value);
    };
  });
  await dialog.getByRole("button", { name: /^WSL/ }).click();
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await expect(page.locator(".pane-title-text")).toHaveText("WSL — Ubuntu");
  expect(await page.evaluate(() => localStorage.getItem("iyagi.shellprofiles.v1"))).toBeNull();
  await expect(page.locator(".toast")).toContainText("기본 셸을 저장하지 못했습니다");
});

test("첫 복원 실패 뒤 재시도가 즉시 성공해도 시작 셸 선택을 건너뛰지 않는다", async ({ page }) => {
  // 첫 조회는 앱이 테스트용 클라이언트를 노출하기 전에 시작하므로 모듈 로드 시 한 번만 실패시킨다.
  await page.route("**/src/features/daemon/mockClient.ts*", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()) + `
      const readSnapshot = MockDaemonClient.prototype.systemSnapshot;
      MockDaemonClient.prototype.systemSnapshot = async function () {
        MockDaemonClient.prototype.systemSnapshot = readSnapshot;
        throw new Error("offline");
      };
    ` });
  });
  await page.goto("/");
  await expect(page.locator("#workspace-restore-error")).toBeVisible();
  await page.getByRole("button", { name: "다시 시도", exact: true }).press("Enter");
  await expect(page.locator("#workspace-restore-error")).toHaveCount(0);
  const dialog = page.getByRole("dialog", { name: "시작 터미널 선택" });
  await expect(dialog.getByRole("group").getByRole("button").first()).toBeFocused();
  await expect(page.locator(".pane-body")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
});

test("첫 실행에서 프로젝트 생성 명령을 찾아 빈 목록 안내대로 새 프로젝트를 연다", async ({ page }) => {
  await page.goto("/");
  const shell = page.getByRole("dialog", { name: "시작 터미널 선택" });
  const cancel = shell.getByRole("button", { name: "취소" });
  await cancel.press("Enter");
  const search = page.getByRole("combobox", { name: "명령 팔레트" });
  const command = page.getByRole("option", { name: "프로젝트 워크스페이스" });
  const dialog = page.getByRole("dialog", { name: "프로젝트 워크스페이스" });
  const name = dialog.getByLabel("프로젝트 이름");
  const create = dialog.getByRole("button", { name: "새 프로젝트 열기" });
  await page.keyboard.press("Control+k");
  for (const query of ["프로젝트 생성", "새 프로젝트 열기"]) {
    await search.fill(query);
    await expect(command).toHaveAttribute("aria-selected", "true");
  }
  await search.press("Enter");
  await expect(name).toBeFocused();
  const empty = dialog.getByRole("listitem");
  await expect(empty).toContainText("저장된 프로젝트가 없습니다");
  await expect(empty).toContainText("프로젝트 이름");
  await expect(empty).toContainText("새 프로젝트 열기");
  await expect(create).toBeDisabled();
  await name.fill("첫 작업");
  await expect(create).toBeEnabled();
  await create.press("Enter");
  await expect(dialog).toHaveCount(0);
  await cancel.press("Enter");
  await page.keyboard.press("Control+k");
  await search.fill("프로젝트 생성");
  await search.press("Enter");
  await expect(dialog.locator('li[aria-current="true"] strong')).toHaveText("첫 작업");
});

test("빈 프로젝트 화면에서 키보드로 새 프로젝트를 만들고 이전 프로젝트를 다시 연다", async ({ page }) => {
  await page.goto("/");
  const cancel = page.getByRole("dialog", { name: "시작 터미널 선택" }).getByRole("button", { name: "취소" });
  const open = page.locator(".empty-project").getByRole("button", { name: "프로젝트 만들기·열기" });
  const dialog = page.getByRole("dialog", { name: "프로젝트 워크스페이스" });
  const name = dialog.getByLabel("프로젝트 이름");
  const active = dialog.locator('li[aria-current="true"] strong');
  await cancel.press("Enter");
  await expect(page.locator(".empty-actions .primary")).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(open).toBeFocused();
  await expect(open).toBeInViewport({ ratio: 0.99 });
  await page.keyboard.press("Enter");
  await expect(name).toBeFocused();
  await expect(dialog.getByRole("listitem")).toContainText("저장된 프로젝트가 없습니다");
  const previous = await name.inputValue();
  await name.fill("첫 작업");
  await dialog.getByRole("button", { name: "새 프로젝트 열기" }).press("Enter");
  await expect(dialog).toHaveCount(0);

  await cancel.press("Enter");
  await open.press("Enter");
  await expect(active).toHaveText("첫 작업");
  await dialog.getByRole("button", { name: "복원 " + previous, exact: true }).press("Enter");
  await dialog.getByRole("group").getByText("복원", { exact: true }).press("Enter");
  await expect(dialog).toHaveCount(0);
  await cancel.press("Enter");
  await open.press("Enter");
  await expect(active).toHaveText(previous);
});
