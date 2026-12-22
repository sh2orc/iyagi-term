import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("긴 작업 경로가 있는 인계 예약도 창 너비에 맞게 표시하고 조작 버튼을 가리지 않는다", async ({ page }) => {
  await prepare(page);
  const shells = page.getByRole("group", { name: "셸 프로필" });
  await expect(shells.or(page.locator('.pane-body[data-phase="live"]'))).toBeVisible();
  if (await shells.isVisible()) await shells.getByRole("button").first().click();
  await page.locator(".strip-managed").click();
  const cwd = "/work/" + "releaseCandidate".repeat(6);
  await page.evaluate(async cwd => {
    const path = "/src/features/terminal/autoHandoff.ts";
    const { useHandoffRules }: typeof import("../../src/features/terminal/autoHandoff") = await import(path);
    const rule = { source_id: "session-a", request_id: "req-a", provider: "kimi", status: "review", cwd } as const;
    // 앱은 예약이 보이는 동안 5초마다(창 포커스 때도) 데몬 목록으로 화면을 맞춘다 — 모의 데몬에도 같은 예약을 둔다.
    (window.__mockDaemon!.client as unknown as { handoffs: Map<string, unknown> }).handoffs.set(rule.source_id, { ...rule });
    useHandoffRules.setState({ rules: { [rule.source_id]: rule } });
  }, cwd);
  const entry = page.locator(".queue-drawer .queue-entry").filter({ hasText: cwd });
  await expect(entry.getByRole("button")).toHaveCount(2);
  for (const width of [610, 800, 1280]) {
    await page.setViewportSize({ width, height: 720 });
    expect(await entry.evaluate(el => el.scrollWidth - el.clientWidth), width + "px").toBeLessThanOrEqual(1);
    for (const button of await entry.getByRole("button").all()) {
      await expect(button).toBeInViewport({ ratio: 1 });
    }
  }
});

test("좁은 작업 대기 서랍에서 최근 종료 작업의 상태와 터미널 연결 버튼이 가로로 잘리지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 610, height: 720 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    const state = useWorkbenchStore.getState();
    const client = window.__mockDaemon!.client as import("../../src/features/daemon/mockClient").MockDaemonClient;
    client.killSession(state.panes[state.focusedLeafId!].sessionId!, 1);
  });
  await page.locator(".strip-managed").click();
  const drawer = page.locator(".queue-drawer");
  const row = drawer.locator(".finished-row");
  const attach = row.getByRole("button");
  await expect(attach).toBeVisible();
  const reason = row.locator(".finished-reason");
  await expect(reason).toBeVisible();
  for (const [width, language] of [[610, "ko"], [610, "en"], [800, "en"]] as const) {
    await page.setViewportSize({ width, height: 720 });
    await page.evaluate(async language => {
      const path = "/src/i18n/index.ts";
      (await import(path)).useI18nStore.setState({ language });
    }, language);
    await expect(attach).toHaveText(language === "ko" ? "터미널 연결" : "Attach terminal");
    expect(await drawer.evaluate(el => el.scrollWidth - el.clientWidth), width + "px").toBeLessThanOrEqual(1);
    expect(await reason.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await expect(attach).toBeInViewport({ ratio: 1 });
  }
});

test("좁은 창에서도 작업 대기 서랍의 작업 버튼이 가로 스크롤 없이 보인다", async ({ page }) => {
  await page.setViewportSize({ width: 610, height: 720 });
  await prepare(page);
  await page.evaluate(`import("/src/i18n/index.ts").then(m => m.useI18nStore.setState({ language: "en" }))`);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.locator(".strip-managed").click();
  const drawer = page.locator(".queue-drawer");
  const terminate = drawer.getByRole("button", { name: /Terminate workload/ });
  const overflow = () => drawer.evaluate(el => el.scrollWidth - el.clientWidth);
  await expect(drawer.getByRole("button", { name: /Connect all/ })).toBeVisible();
  await expect(terminate).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(1);
  await terminate.click();
  await expect(drawer.getByRole("button", { name: /Click again to stop/ })).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(1);
});

test("호스트별로 순번과 이름이 같은 대기 작업을 행과 취소 버튼에서 구별한다", async ({ page }) => {
  await page.clock.install();
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  // 모의 데몬의 주기적인 스냅샷이 아래의 두 호스트 대기열을 덮어쓰지 않게 한다.
  await page.clock.pauseAt(new Date(Date.now() + 5000));
  const remoteId = "a".repeat(64);
  await page.evaluate(async (remoteId) => {
    window.__mockHosts!.add(remoteId, "빌드 서버");
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    const jobs = ["local", remoteId].map(hostId => ({
      hostId, workload_id: "same-job", title: "build", program: "make", cwd: "/work",
      mode: "managed", state: "QUEUED", priority: 1, cpu_slots: 1, reservation_bytes: "0",
      enforcement: "observe", root_exited: false, cancel_requested: false, connection: "detached",
      relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
    } as const));
    useWorkbenchStore.setState(state => ({
      workloads: [...state.workloads, ...jobs],
      queue: jobs.map(({ hostId, workload_id, priority }) => ({
        hostId, workload_id, priority, effective_priority: priority, request_id: "same-request", queued_at_ms: 1,
      })),
    }));
  }, remoteId);
  await page.locator(".strip-managed").click();
  const entries = page.locator(".queue-list .queue-entry");
  await expect(entries.locator(".queue-order")).toHaveText(["#1", "#1"]);
  await expect(entries.locator(".queue-title")).toHaveText(["build", "build"]);
  await expect(entries.first()).toContainText("이 컴퓨터");
  await expect(entries.last()).toContainText("빌드 서버");
  // 관측만 작업의 행에는 취소 뒤에 자원 변경 단추도 있다 — 취소 단추만 가리킨다.
  await expect(entries.first().getByRole("button", { name: /취소/ })).toHaveAccessibleName(/이 컴퓨터.*취소/);
  await expect(entries.last().getByRole("button", { name: /취소/ })).toHaveAccessibleName(/빌드 서버.*취소/);

  // 서랍을 열어 둔 채 이름과 주소가 같은 호스트가 추가돼도 취소 대상을 식별할 수 있다.
  await page.evaluate(() => window.__mockHosts!.add("b".repeat(64), "빌드 서버"));
  await expect(entries.last()).toContainText(remoteId);
  await expect(entries.last().getByRole("button", { name: /취소/ })).toHaveAccessibleName(new RegExp(remoteId));
  expect(await entries.last().evaluate(row => row.scrollWidth <= row.clientWidth + 1)).toBe(true);
});

test("대기 취소 실패 후 같은 버튼에서 다시 시도하고 행이 사라져도 Esc로 닫는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const probe = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as import("../../src/features/daemon/mockClient").MockDaemonClient;
    client.admitTick = () => {};
    const ids: string[] = [];
    for (const name of ["alpha", "beta"]) {
      const job = await client.workloadLaunch({
        request_id: crypto.randomUUID(), profile_id: name, cwd: "/tmp", program: name,
        argv: [], env_overrides: {}, mode: "managed", executor: { kind: "local" }, cols: 80, rows: 24, priority: 1,
        policy: { reservation_bytes: "0", cpu_slots: 1, enforcement: "observe",
          memory_max_bytes: null, cpu_max_cores: null, pids_max: null },
      });
      ids.push(job.workload_id);
    }
    const cancel = client.workloadCancelQueued.bind(client);
    const calls: string[] = [];
    let release!: () => void;
    client.workloadCancelQueued = async params => {
      calls.push(params.workload_id);
      await new Promise<void>(resolve => { release = resolve; });
      if (calls.length === 1) throw new Error("mock queue failure");
      return cancel(params);
    };
    return { release: () => release(), calls, ids };
  });
  await page.locator(".strip-managed").click();
  const drawer = page.locator(".queue-drawer");
  const rows = drawer.locator(".queue-list .queue-entry");
  const cancel = rows.first().getByRole("button", { name: /취소/ });
  await expect(rows.locator(".queue-title")).toHaveText(["alpha", "beta"]);
  await cancel.focus();
  for (const attempt of [1, 2]) {
    await page.keyboard.press("Enter");
    await expect(cancel).toBeDisabled();
    await expect(rows.first()).toBeFocused({ timeout: 1500 });
    await page.keyboard.press("Enter");
    expect(await probe.evaluate(p => p.calls.map(id => p.ids.indexOf(id)))).toEqual(Array(attempt).fill(0));
    await probe.evaluate(p => p.release());
    if (attempt === 1) {
      await expect(page.locator(".toast")).toContainText("mock queue failure");
      await expect(rows.locator(".queue-title")).toHaveText(["alpha", "beta"]);
      await expect(cancel).toBeFocused();
    }
  }
  await expect(rows.locator(".queue-title")).toHaveText(["beta"]);
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
});
