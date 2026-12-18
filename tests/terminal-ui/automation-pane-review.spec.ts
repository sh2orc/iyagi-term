import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonClient, RpcClientError } from "../../src/features/daemon/client";
import { prepare } from "../mission-ui/helpers";
import { rpc, startTestDaemon } from "./daemonRpc";

for (const conflict of [false, true]) {
  test(`터미널에서 작성 중인 규칙만 초안으로 전환한다 (${conflict ? "버전 충돌" : "성공"})`, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 500 });
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
    const run = await page.evaluateHandle(async conflict => {
      const storePath = "/src/store/workbenchStore.ts";
      const automationPath = "/src/features/automation/automationStore.ts";
      const clientPath = "/src/features/daemon/client.ts";
      const { panes, focusedLeafId } = (await import(storePath)).useWorkbenchStore.getState();
      const session_id = panes[focusedLeafId].sessionId;
      const store = (await import(automationPath)).useAutomationStore;
      const { RpcClientError } = await import(clientPath);
      const target = { session_id, phase: "watching", fires: 0, in_flight: false, reason_code: "" };
      const rule = {
        rule_id: "build", rule_revision: "revision-1", status: "active", created_at_ms: 1, updated_at_ms: 1,
        spec: { name: "Build check", trigger: { kind: "idle", quiet_ms: 300_000 }, text: "",
          target: { kind: "sessions", session_ids: [session_id] }, writer: { goal: "verify" }, submit: true, pause_on_user_input: true },
        targets: [target],
      };
      const calls: unknown[] = [];
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const client = window.__mockDaemon!.client;
      Object.assign(client, {
        automationList: async () => structuredClone({ rules: [rule], history: [] }),
        automationUpdate: async (params: unknown) => {
          calls.push(params);
          await pending;
          if (conflict) {
            // 실제 클라이언트처럼 코드·사유를 실어, 화면이 "거절"과 "확인 못 함"을 구분할 수 있게 한다.
            rule.rule_revision = "revision-2";
            throw new RpcClientError("REVISION_CONFLICT", "automation rule changed", false, {
              reason_code: "automation_rule_changed", current_revision: rule.rule_revision,
            });
          }
          rule.status = "paused";
          target.reason_code = "ai-review-writing";
          return structuredClone(rule);
        },
      });
      const refresh = () => store.getState().refresh(client);
      await refresh();
      Object.assign(target, { in_flight: true, reason_code: "ai-writing" });
      return { calls, release, finish() {
        Object.assign(target, { phase: "paused", reason_code: "cli-draft", in_flight: false });
        return refresh();
      } };
    }, conflict);

    const pane = page.locator(".pane-header").first();
    const badge = pane.locator(".pane-automation");
    const review = pane.getByRole("button", { name: /^초안만 받기 · Build check/ });
    await expect(badge).toContainText("자동");
    // 접수 신호만으로 상태를 추측하지 않고 다음 틱 뒤 데몬 목록을 한 번 더 읽는다.
    const source = conflict ? page : await page.context().newPage();
    if (source !== page) await source.goto("/");
    await source.evaluate(async () => {
      const path = "/src/features/automation/fireRecovery.ts";
      const { beginFire, acknowledgeFire } = await import(path);
      beginFire("build", "request");
      acknowledgeFire("build", "request");
    });
    if (source !== page) await source.close();
    await expect(badge).toContainText("AI 작성 중 ↵", { timeout: 2500 });
    await expect(pane.locator(".pane-close")).toBeInViewport({ ratio: 1 });
    await expect(review).toBeInViewport({ ratio: 1 });
    await review.press("Enter");
    await expect(review).toBeDisabled();
    await expect(badge).toBeFocused();
    await run.evaluate(r => r.release());
    if (conflict) {
      await expect(page.getByText(/규칙이 그 사이 바뀌어 초안 전환 요청이 거절됐습니다/).first()).toBeVisible();
      await expect(review).toBeEnabled();
      await expect(badge).toContainText("AI 작성 중");
    } else {
      await expect(review).toHaveCount(0);
      await expect(badge).toContainText("초안 작성 중");
      await run.evaluate(r => r.finish());
      await expect(badge).toContainText("초안 준비됨");
    }
    expect(await run.evaluate(r => r.calls)).toEqual([{
      action: "pause_for_review", rule_id: "build", expected_rule_revision: "revision-1",
    }]);
    await expect(page.locator(".automation-page")).toHaveCount(0);
  });
}


/**
 * 실제 데몬(IYAGI_TEST_DAEMON) 시험 공용 도우미.
 * 제어 토큰은 Node에만 둔다 — pane의 자동 입력 RPC는 모두 격리된 데몬의 제어 연결로 보낸다.
 */
type RpcCall = <T = Record<string, unknown>>(method: string, params?: unknown) => Promise<T>;

async function startIsolatedDaemon(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const daemon = startTestDaemon(dir);
  const exited = once(daemon, "exit");
  const call: RpcCall = async (method, params = {}) => {
    const { result, error } = await rpc(dir, method, params);
    if (error) throw new Error(`${method} ${error.code}`);
    return result;
  };
  try {
    // 갓 빌드한 데몬은 UI 단언보다 늦게 뜰 수 있다. 기동 실패를 빈 작업 공간으로 숨기지 않는다.
    await expect.poll(async () => {
      if (daemon.exitCode !== null || daemon.signalCode !== null) {
        throw new Error(`daemon exited before startup: ${daemon.exitCode ?? daemon.signalCode}`);
      }
      try {
        return (await call("automation.list")).rules;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ECONNREFUSED") return code;
        throw error;
      }
    }, { timeout: 15_000 }).toEqual([]);
  } catch (error) {
    daemon.kill();
    await exited;
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return { dir, daemon, exited, call };
}

async function launchShell(dir: string, call: RpcCall) {
  const { session_id } = await call<{ session_id: string }>("workload.launch", {
    request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: "/bin/sh", argv: ["-i"],
    env_overrides: { ENV: "/dev/null", HISTFILE: "/dev/null", PS1: "LOCAL> " },
    mode: "shell", cols: 80, rows: 24, priority: 1,
    policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
  });
  return session_id;
}

// 브라우저 셸의 표시용 pane을 격리된 데몬에서 실제로 띄운 PTY에 대응시킨다.
async function bindFocused(page: Page, id: string) {
  await expect(page.locator('.pane-body[data-phase="live"]').last()).toBeVisible();
  await page.evaluate(async sessionId => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { panes, focusedLeafId } = useWorkbenchStore.getState();
    const live = focusedLeafId === null ? undefined : panes[focusedLeafId];
    if (live?.phase !== "live" || live.leafId !== focusedLeafId) {
      throw new Error("Expected a focused live terminal before binding the PTY");
    }
    useWorkbenchStore.setState({ panes: { ...panes, [live.leafId]: { ...live, sessionId } } });
  }, id);
}

/**
 * pane의 자동 입력 RPC를 실제 데몬으로 보낸다. 전송 실패는 실제 브리지처럼 DAEMON_UNAVAILABLE로,
 * 데몬이 준 거절은 그 코드·사유 그대로 올린다 — 화면이 둘을 다르게 말할 수 있는지 보기 위해서다.
 */
async function bridgePaneToDaemon(page: Page, dir: string) {
  await page.exposeFunction("paneDaemonRpc", async (method: string, params: unknown) => {
    try {
      const { result, error } = await rpc(dir, method, params);
      return { result, error };
    } catch (error) {
      return { transport: error instanceof Error ? error.message : String(error) };
    }
  });
  await page.evaluate(async () => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    const bridge = window as unknown as {
      paneDaemonRpc(method: string, params: unknown): Promise<{
        result?: unknown;
        error?: { code: RpcClientError["code"]; message: string; retryable?: boolean; details?: RpcClientError["details"] };
        transport?: string;
      }>;
    };
    const send = async (method: string, params: unknown) => {
      const reply = await bridge.paneDaemonRpc(method, params);
      if (reply.transport !== undefined) throw new RpcClientError("DAEMON_UNAVAILABLE", reply.transport, true);
      if (reply.error) throw new RpcClientError(reply.error.code, reply.error.message, reply.error.retryable ?? false, reply.error.details);
      return reply.result;
    };
    const client = window.__mockDaemon!.client;
    client.automationList = async () => await send("automation.list", {}) as Awaited<ReturnType<DaemonClient["automationList"]>>;
    client.automationFields = async params =>
      await send("automation.fields", params) as Awaited<ReturnType<NonNullable<DaemonClient["automationFields"]>>>;
    client.automationUpdate = async params =>
      (await send("automation.update", params) as { rule: Awaited<ReturnType<DaemonClient["automationUpdate"]>> }).rule;
    await useAutomationStore.getState().refresh(client);
  });
}

// 자동 입력 화면을 열지 않는 pane은 스스로 목록을 읽지 않는다 — 데몬 상태가 바뀐 뒤 한 번 맞춘다.
async function refreshPaneRules(page: Page) {
  await page.evaluate(async () => {
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    await useAutomationStore.getState().refresh(window.__mockDaemon!.client);
  });
}

async function focusPendingReview(page: Page) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const calls = await page.evaluateHandle(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { panes, focusedLeafId } = (await import(path)).useWorkbenchStore.getState();
    const session_id = panes[focusedLeafId].sessionId;
    const rule = {
      rule_id: "build", rule_revision: "v1", status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "Build", target: { kind: "sessions", session_ids: [session_id] },
        trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", writer: { goal: "verify" }, submit: true, pause_on_user_input: true },
      targets: [{ session_id, phase: "paused", fires: 0, reason_code: "ai-approval", review_status: "pending",
        review_id: "review-1", pending_text: "make", pending_submit: true }],
    };
    const actions: string[] = [];
    Object.assign(window.__mockDaemon!.client, {
      automationList: async () => structuredClone({ rules: [rule], history: [] }),
      automationUpdate: async ({ action }: { action: string }) => {
        actions.push(action);
        Object.assign(rule.targets[0], { phase: "watching", reason_code: "approved", review_status: "approved" });
        return structuredClone(rule);
      },
    });
    return actions;
  });
  await refreshPaneRules(page);
  await page.locator(".pane-review-open").focus();
  return calls;
}

test("검증 실패 뒤 Enter로 다시 검증할 수 있고 승인으로 바뀌지 않는다", async ({ page }) => {
  const calls = await focusPendingReview(page);
  const preview = await page.evaluateHandle(() => {
    const state = { count: 0, fail: () => {} };
    Object.assign(window.__mockDaemon!.client, {
      automationFields: () => new Promise((_, reject) => {
        state.count++;
        state.fail = () => reject(new Error("offline"));
      }),
    });
    return state;
  });
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: /AI 입력 검토/ });
  const status = dialog.getByRole("status");
  const validate = dialog.getByRole("button", { name: "검증", exact: true });
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("textbox", { name: "1번째 줄" })).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(validate).toBeFocused();
  for (const count of [1, 2]) {
    await page.keyboard.press("Enter");
    await expect(status).toHaveText("수정 내용을 검증하는 중입니다.");
    await expect(status).toHaveAttribute("aria-live", "polite");
    await expect(status).toHaveAttribute("aria-atomic", "true");
    await expect(validate).toBeFocused();
    await expect(validate).toBeDisabled();
    await page.keyboard.press("Enter");
    expect(await preview.evaluate(state => state.count)).toBe(count);
    await preview.evaluate(state => state.fail());
    await expect(status).toContainText("확인하지 못했습니다");
    await expect(validate).toBeEnabled();
    await expect(validate).toBeFocused();
    expect(await calls.jsonValue()).toEqual([]);
  }
  await page.keyboard.press("Escape");
  await expect(page.locator(".pane-review-open")).toBeFocused();
});

test("거절 실패 후 Enter로 재시도하면 승인 대신 같은 제안을 다시 거절한다", async ({ page }) => {
  await focusPendingReview(page);
  const request = await page.evaluateHandle(() => {
    const state = { actions: [] as string[], fail: () => {} };
    Object.assign(window.__mockDaemon!.client, {
      automationUpdate: ({ action }: { action: string }) => new Promise((_, reject) => {
        state.actions.push(action);
        state.fail = () => reject(new Error("offline"));
      }),
    });
    return state;
  });
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: /AI 입력 검토/ });
  const reject = dialog.getByRole("button", { name: "거절", exact: true });
  const status = dialog.getByRole("status");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(reject).toBeFocused();
  await expect(reject).toHaveCSS("outline-style", "solid");
  for (const count of [1, 2]) {
    await page.keyboard.press("Enter");
    await expect.poll(() => request.evaluate(state => state.actions)).toHaveLength(count);
    expect(await request.evaluate(state => state.actions)).toEqual(Array(count).fill("reject"));
    await expect(status).toHaveText("거절 요청을 처리하는 중입니다.");
    await expect(status).toHaveAttribute("aria-live", "polite");
    await request.evaluate(state => state.fail());
    await expect(status).toContainText("확인하지 못했습니다");
    await expect(reject).toBeFocused();
    await expect(reject).toHaveCSS("outline-style", "solid");
  }
  await page.keyboard.press("Escape");
  await expect(page.locator(".pane-review-open")).toBeFocused();
});

test("검토 창을 연 Enter를 계속 눌러도 실행 제안이 승인되지 않는다", async ({ page }) => {
  const calls = await focusPendingReview(page);
  await page.keyboard.down("Enter");
  const dialog = page.locator("dialog.pane-review-dialog");
  await expect(dialog).toBeFocused();
  await expect(dialog.getByRole("button", { name: "승인", exact: true })).toBeEnabled();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await calls.jsonValue()).toEqual([]);
  await expect(dialog).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  expect(await calls.jsonValue()).toEqual(["approve"]);
});

test("pane에서 대기 원문을 확인하고 고쳐 적용한 뒤 승인하면 실제 PTY에 한 번 입력된다", async ({ page }) => {
  test.skip(!process.env.IYAGI_TEST_DAEMON, "requires the real daemon");
  test.slow();
  const { dir, daemon, exited, call } = await startIsolatedDaemon("iyagi-pane-review-");
  // 한 줄 초안만 쓴다 — 보호 규칙의 승인된 여러 줄은 브래킷 붙여넣기가 없는 셸에서 데몬이 거절한다.
  const original = "printf 'PANE_ORIGINAL_%s\\n' ONE";
  const edited = "printf 'PANE_EDITED_%s\\n' PTY";
  const ai = createServer(async (req, res) => {
    for await (const _chunk of req) { /* 본문을 비운다 */ }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: original } }] }));
  });
  try {
    ai.listen(0, "127.0.0.1");
    await once(ai, "listening");
    const address = ai.address();
    if (!address || typeof address === "string") throw new Error("missing test endpoint");
    const session_id = await launchShell(dir, call);
    const matches = async (query: string) =>
      (await call<{ matches: unknown[] }>("session.search", { session_id, query })).matches.length;
    await call("automation.ai.set", { base_url: `http://127.0.0.1:${address.port}/v1`, model: "local" });
    const { rule } = await call<{ rule: { rule_id: string; rule_revision: string } }>("automation.create_protected", { spec: {
      name: "pane-review", target: { kind: "sessions", session_ids: [session_id] },
      trigger: { kind: "every", interval_ms: 3600000 }, text: "", writer: { goal: "check output" },
      submit: true, protected: true, pause_on_user_input: true,
    } });
    await page.setViewportSize({ width: 900, height: 700 });
    await prepare(page);
    await bindFocused(page, session_id);
    await bridgePaneToDaemon(page, dir);
    await call("automation.update", { rule_id: rule.rule_id, action: "fire_now", request_id: randomUUID(),
      expected_rule_revision: rule.rule_revision, expected_session_ids: [session_id] });
    const current = async () =>
      (await call<{ rules: Array<{ targets: Array<Record<string, unknown>> }> }>("automation.list")).rules[0].targets[0];
    await expect.poll(async () => (await current())?.pending_text).toBe(original);
    await refreshPaneRules(page);

    const pane = page.locator(".pane-header").first();
    const open = pane.getByRole("button", { name: /^검토 · pane-review/ });
    await expect(open).toBeVisible();
    await open.click();
    const dialog = page.locator("dialog.pane-review-dialog");
    // 대기 원문과 줄별 편집칸이 그대로 보인다.
    await expect.poll(() => dialog.locator("pre").textContent()).toBe(original);
    await expect(dialog.getByLabel("1번째 줄")).toHaveValue(original);
    // 위험 확인이 필요한 제안이면 체크하기 전까지 승인할 수 없다(데몬이 risk_confirmed를 요구한다).
    const risk = dialog.getByRole("checkbox");
    if (await risk.count() > 0) {
      await expect(dialog.getByRole("button", { name: "승인", exact: true })).toBeDisabled();
      await risk.check();
    }
    await expect(dialog.getByRole("button", { name: "승인", exact: true })).toBeEnabled();
    // 고친 내용은 적용하기 전까지 승인할 수 없다 — 화면에 없는 원문이 전송되면 안 된다.
    await dialog.getByLabel("1번째 줄").fill(edited);
    await expect(dialog.getByRole("button", { name: "승인", exact: true })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "수정 적용" })).toBeDisabled();
    await expect(dialog.locator("[role=status]")).toContainText("수정 내용이 아직 적용되지 않았습니다");
    await dialog.getByRole("button", { name: "검증" }).click();
    await expect(dialog.locator("[role=status]")).toContainText("검증을 통과했습니다");
    await dialog.getByRole("button", { name: "수정 적용" }).click();
    // 적용하면 데몬이 검토본을 교체한다 — 창은 새 원문으로 다시 시작한다.
    await expect.poll(() => dialog.locator("pre").textContent()).toBe(edited);
    await expect(dialog.locator("[role=status]")).toContainText("수정이 적용된 원문");
    await expect(dialog.getByLabel("1번째 줄")).toHaveAttribute("readonly", "");
    await expect(dialog.getByRole("button", { name: "검증", exact: true })).toHaveCount(0);
    await dialog.getByRole("button", { name: "수정 적용 되돌리기" }).click();
    await expect.poll(() => dialog.locator("pre").textContent()).toBe(original);
    await expect(dialog.getByLabel("1번째 줄")).toBeEditable();
    await dialog.getByLabel("1번째 줄").fill(edited);
    await dialog.getByRole("button", { name: "검증", exact: true }).click();
    await expect(dialog.locator("[role=status]")).toContainText("검증을 통과했습니다");
    await dialog.getByRole("button", { name: "수정 적용", exact: true }).click();
    await expect.poll(() => dialog.locator("pre").textContent()).toBe(edited);
    // 적용으로 검토본이 바뀌면 위험 확인도 새로 받는다.
    if (await risk.count() > 0) await risk.check();
    await dialog.getByRole("button", { name: "승인", exact: true }).click();
    await expect(page.getByText("AI 입력을 승인했습니다.").first()).toBeVisible();
    await expect(dialog).toHaveCount(0);
    // 실제 PTY에는 고친 줄만 한 번 실행된다(입력줄에 되비친 글은 %s라 조립된 표식과 겹치지 않는다).
    await expect.poll(() => matches("PANE_EDITED_PTY"), { timeout: 10_000 }).toBe(1);
    expect(await matches("PANE_ORIGINAL_ONE")).toBe(0);
    await expect.poll(async () => (await current())).toMatchObject({ fires: 1, last_pty_submitted: true });
  } finally {
    daemon.kill();
    await exited;
    ai.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const outcome of ["거절", "미확인"] as const) {
  test(`초안만 받기 요청이 ${outcome === "거절" ? "규칙 변경으로 거절되면 거절된 것으로" : "데몬에 닿지 못하면 확인하지 못한 것으로"} 알린다`, async ({ page }) => {
    test.skip(!process.env.IYAGI_TEST_DAEMON, "requires the real daemon");
    test.slow();
    const { dir, daemon, exited, call } = await startIsolatedDaemon("iyagi-pane-switch-");
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const ai = createServer(async (req, res) => {
      for await (const _chunk of req) { /* 본문을 비운다 */ }
      // 응답을 붙잡아 "AI 작성 중" 상태를 유지한다.
      await held;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "printf 'SWITCH_%s\\n' OK" } }] }));
    });
    try {
      ai.listen(0, "127.0.0.1");
      await once(ai, "listening");
      const address = ai.address();
      if (!address || typeof address === "string") throw new Error("missing test endpoint");
      const session_id = await launchShell(dir, call);
      await call("automation.ai.set", { base_url: `http://127.0.0.1:${address.port}/v1`, model: "local" });
      const spec = {
        name: "pane-switch", target: { kind: "sessions", session_ids: [session_id] },
        trigger: { kind: "every", interval_ms: 3600000 }, text: "", writer: { goal: "check output" },
        submit: true, pause_on_user_input: true,
      };
      const { rule } = await call<{ rule: { rule_id: string; rule_revision: string } }>("automation.create", { spec });
      await page.setViewportSize({ width: 900, height: 700 });
      await prepare(page);
      await bindFocused(page, session_id);
      await bridgePaneToDaemon(page, dir);
      await call("automation.update", { rule_id: rule.rule_id, action: "fire_now", request_id: randomUUID(),
        expected_rule_revision: rule.rule_revision, expected_session_ids: [session_id] });
      const target = async () =>
        (await call<{ rules: Array<{ targets: Array<Record<string, unknown>> }> }>("automation.list")).rules[0].targets[0];
      await expect.poll(async () => {
        const state = await target();
        return state?.in_flight === true && state?.reason_code === "ai-writing";
      }).toBe(true);
      await refreshPaneRules(page);

      const pane = page.locator(".pane-header").first();
      const review = pane.getByRole("button", { name: /^초안만 받기 · pane-switch/ });
      await expect(review).toBeVisible();
      await expect(pane.locator(".pane-automation")).toContainText("AI 작성 중");
      if (outcome === "거절") {
        // 화면이 본 버전을 고정한 뒤 데몬의 규칙 버전을 올린다 — 요청은 낡은 버전으로 도착한다.
        await page.evaluate(async () => {
          const client = window.__mockDaemon!.client;
          const frozen = await client.automationList();
          client.automationList = async () => frozen;
        });
        const renamed = await call<{ rule: { rule_revision: string } }>("automation.update", {
          rule_id: rule.rule_id, spec: { ...spec, name: "pane-switch-renamed" },
        });
        expect(renamed.rule.rule_revision).not.toBe(rule.rule_revision);
        await review.click();
        await expect(page.getByText(/규칙이 그 사이 바뀌어 초안 전환 요청이 거절됐습니다/).first()).toBeVisible();
        await expect(page.getByText(/닿았는지 확인하지 못했습니다/).first()).toHaveCount(0);
        await expect(review).toBeEnabled();
        await expect(pane.locator(".pane-automation")).toContainText("AI 작성 중");
      } else {
        // 데몬을 실제로 내려 요청이 닿지 않게 한다. 답이 없으면 "거절"로 말하면 안 된다.
        daemon.kill("SIGKILL");
        await exited;
        await review.click();
        await expect(page.getByText(/초안 전환 요청이 실행 관리자에 닿았는지 확인하지 못했습니다/).first()).toBeVisible();
        await expect(page.getByText(/초안 전환 요청이 거절됐습니다/).first()).toHaveCount(0);
      }
    } finally {
      release();
      daemon.kill();
      await exited;
      ai.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
