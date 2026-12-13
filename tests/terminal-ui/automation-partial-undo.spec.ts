import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AutomationRule } from "../../src/generated/AutomationRule";
import type { AutomationRuleUpdate } from "../../src/features/daemon/client";
import { prepare } from "../mission-ui/helpers";
import { rpc, startTestDaemon } from "./daemonRpc";

async function openPartial(page: Page, unsafe = false): Promise<void> {
  await prepare(page);
  await page.evaluate(async (rejectUnsafe) => {
    const browser = window as unknown as { __partialActions: Array<{ action: string; review_id?: string }> };
    browser.__partialActions = [];
    const rule: AutomationRule = {
      rule_id: "r-partial", status: rejectUnsafe ? "active" : "paused", ended_reason: null, created_at_ms: 1, updated_at_ms: 1,
      spec: {
        name: "driver", target: { kind: "all" }, agents: [], trigger: { kind: "every", interval_ms: 3_600_000 },
        text: "", writer: { goal: "finish the task" }, protected: true, submit: true,
        stop_phrase: null, max_fires: 20, pause_on_user_input: true,
      },
      targets: [{
        session_id: "sess-partial", phase: "paused", reason_code: "left-unsent", fires: 0,
        pending_text: "partially entered", review_id: "review-partial-1", review_status: "partial",
      }],
    };
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    Object.assign(window.__mockDaemon!.client, {
      automationList: async () => ({ rules: [structuredClone(rule)], history: [] }),
      automationUpdate: async (params: { action: "undo" | "resume" | "fire_now"; review_id?: string }) => {
        browser.__partialActions.push(params);
        if (params.action === "undo") {
          if (rejectUnsafe) throw new RpcClientError("INVALID_STATE", "input changed", false, { reason_code: "automation_undo_unsafe" });
          rule.targets[0].phase = "watching";
          rule.targets[0].reason_code = "undone";
          rule.targets[0].review_status = "undone";
        } else if (params.action === "resume") {
          rule.status = "active";
        } else {
          rule.targets[0].phase = "watching";
          rule.targets[0].reason_code = "ai-writing";
          rule.targets[0].review_status = null;
          rule.targets[0].pending_text = null;
          rule.targets[0].review_id = null;
        }
        return structuredClone(rule);
      },
    });
  }, unsafe);
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
}

test("부분 AI 입력을 한 단계 되돌린 뒤 재개하고 새 입력을 요청한다", async ({ page }) => {
  await openPartial(page);
  const undo = page.getByRole("button", { name: /한 단계 되돌리기 · driver/ });
  await expect(page.locator(".automation-review-text")).toHaveText("partially entered");
  await undo.click();
  await expect(page.locator(".automation-review-status")).toHaveText("되돌림");
  await expect(undo).toHaveCount(0);
  await page.getByRole("button", { name: "재개 · driver", exact: true }).click();
  await page.getByRole("button", { name: "지금 작성 · driver", exact: true }).click();
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __partialActions: Array<{ action: string; review_id?: string }> }).__partialActions,
  )).toMatchObject([
    { action: "undo", review_id: "review-partial-1" },
    { action: "resume" },
    { action: "fire_now" },
  ]);
});

test("사용자 입력이 뒤바뀐 부분 결과는 되돌리기를 거부하고 이유를 보인다", async ({ page }) => {
  await openPartial(page, true);
  await page.getByRole("button", { name: /한 단계 되돌리기 · driver/ }).click();
  const rule = page.locator(".automation-rule");
  await expect(rule.getByRole("alert", { name: "driver", exact: true })).toContainText("자동으로 지우지 않았습니다");
  await expect(rule.getByRole("alert").filter({ hasText: "Enter를 누르면 남은 글자도 전송됩니다" })).toBeVisible();
  await expect(page.getByRole("button", { name: /한 단계 되돌리기 · driver/ })).toBeVisible();
});

test("실제 데몬에서 부분 입력을 되돌리고 재개하면 새 지시만 한 번 전송한다", async ({ page }) => {
  const { IYAGI_TEST_DAEMON, IYAGI_FIXTURE } = process.env;
  test.skip(!IYAGI_TEST_DAEMON || !IYAGI_FIXTURE, "requires the real daemon and echo fixture");
  const dir = await mkdtemp(join(tmpdir(), "iyagi-partial-recovery-"));
  const claude = join(dir, "claude");
  await symlink(IYAGI_FIXTURE!, claude);
  const daemon = startTestDaemon(dir);
  const exited = once(daemon, "exit");
  const replies = ["partial-ai-input", "fresh-ai-input"];
  const actions: AutomationRuleUpdate[] = [];
  const ai = createServer(async (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    res.setHeader("Content-Type", "application/json");
    const content = body.includes("connection test") ? "OK" : replies.shift() ?? "HOLD";
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
  });
  const call = async (method: string, params: unknown = {}) => {
    const { result, error } = await rpc(dir, method, params);
    if (error) throw new Error(`${method} ${error.code}: ${error.message}`);
    return result;
  };
  try {
    ai.listen(0, "127.0.0.1");
    await once(ai, "listening");
    const address = ai.address();
    if (!address || typeof address === "string") throw new Error("missing test endpoint");
    await expect.poll(async () => (await call("automation.list").catch(() => null))?.rules).toEqual([]);
    const launched = await call("workload.launch", {
      request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: "/bin/sh",
      argv: ["-c", `printf 'READY\\n'; stty -icanon -echo; exec '${claude}' echo`],
      env_overrides: {}, mode: "shell", cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
    });
    const sessionId = launched.session_id as string;
    await expect.poll(async () => {
      const snapshot = await call("system.snapshot");
      return snapshot.workloads.find((item: { workload_id: string }) => item.workload_id === launched.workload_id)?.agent?.pid;
    }).toBeTruthy();
    await call("automation.ai.set", { base_url: `http://127.0.0.1:${address.port}/v1`, model: "local" });
    const { rule } = await call("automation.create", { spec: {
      name: "local-recovery", target: { kind: "sessions", session_ids: [sessionId] },
      trigger: { kind: "every", interval_ms: 3_600_000 }, text: "", writer: { goal: "recover safely" },
      protected: true, submit: true, pause_on_user_input: true,
    } });
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]').last()).toBeVisible();
    await page.evaluate(async sessionId => {
      const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
      const { panes, focusedLeafId } = useWorkbenchStore.getState();
      const live = focusedLeafId === null ? undefined : panes[focusedLeafId];
      if (live?.phase !== "live" || live.leafId !== focusedLeafId) throw new Error("missing focused terminal");
      useWorkbenchStore.setState({ panes: { ...panes, [live.leafId]: { ...live, sessionId } } });
    }, sessionId);
    await page.exposeFunction("readPartialRecovery", () => call("automation.list"));
    await page.exposeFunction("updatePartialRecovery", async (params: AutomationRuleUpdate) => {
      actions.push(params);
      return (await call("automation.update", params)).rule;
    });
    await page.evaluate(() => {
      Object.assign(window.__mockDaemon!.client, {
        automationList: (window as unknown as { readPartialRecovery: () => Promise<unknown> }).readPartialRecovery,
        automationUpdate: (window as unknown as {
          updatePartialRecovery: (params: AutomationRuleUpdate) => Promise<unknown>;
        }).updatePartialRecovery,
      });
    });
    const current = async () => (await call("automation.list")).rules[0].targets[0];
    const matches = async (query: string) => (await call("session.search", { session_id: sessionId, query })).matches.length;
    await call("automation.update", { rule_id: rule.rule_id, action: "fire_now" });
    await expect.poll(async () => (await current()).pending_text).toBe("partial-ai-input");
    await page.getByRole("button", { name: "자동 입력", exact: true }).click();
    await page.getByRole("button", { name: /^승인하고 전송/ }).click();
    await expect.poll(() => matches("partial-ai-input"), { intervals: [5, 10, 20] }).toBe(1);
    await call("automation.update", { rule_id: rule.rule_id, action: "pause" });
    await expect.poll(async () => (await current()).review_status).toBe("partial");
    await expect(page.locator(".automation-review-text")).toHaveText("partial-ai-input");

    await page.getByRole("button", { name: /한 단계 되돌리기 · local-recovery/ }).click();
    await expect(page.locator(".automation-review-status")).toHaveText("되돌림");
    await page.getByRole("button", { name: "재개 · local-recovery", exact: true }).click();
    await page.waitForTimeout(3_100);
    await page.getByRole("button", { name: "지금 작성 · local-recovery", exact: true }).click();
    await expect.poll(() => actions.at(-1)?.action).toBe("fire_now");
    await expect.poll(async () => (await current()).pending_text).toBe("fresh-ai-input");
    expect(await current()).toMatchObject({ reason_code: "ai-approval", fires: 0 });
    await page.getByRole("button", { name: /^승인하고 전송/ }).click();
    await expect.poll(async () => (await current()).fires).toBe(1);
    await expect.poll(() => matches("fresh-ai-input")).toBe(1);
    expect(await matches("partial-ai-input")).toBe(1);
  } finally {
    daemon.kill();
    await exited;
    ai.close();
    await rm(dir, { recursive: true, force: true });
  }
});
