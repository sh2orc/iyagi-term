import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AutomationRuleUpdate } from "../../src/features/daemon/client";
import { prepare } from "../mission-ui/helpers";
import { rpc, startTestDaemon } from "./daemonRpc";

test("실제 데몬에서 검토 대기 규칙을 삭제한 뒤 다른 규칙을 승인해 한 번만 실행한다", async ({ page }) => {
  test.skip(!process.env.IYAGI_TEST_DAEMON, "requires the real daemon");
  const dir = await mkdtemp(join(tmpdir(), "iyagi-delete-lifecycle-"));
  const daemon = startTestDaemon(dir);
  const exited = once(daemon, "exit");
  // Keep the marker in the PTY echo only, never in a command-not-found error.
  const approved = "true continue-after-recovery";
  const replies = ["first-review", approved];
  const ai = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain the local request */ }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: replies.shift() ?? "HOLD" } }] }));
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
    await expect.poll(async () => (await call("automation.list").catch(() => null))?.rules, { timeout: 15_000 }).toEqual([]);
    const launched = await call("workload.launch", {
      request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: "/bin/sh", argv: ["-i"],
      env_overrides: { ENV: "/dev/null", HISTFILE: "/dev/null", PS1: "LOCAL> " },
      mode: "shell", cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
    });
    const sessionId = launched.session_id as string;
    await call("automation.ai.set", { base_url: `http://127.0.0.1:${address.port}/v1`, model: "local" });
    const rules = [];
    for (const name of ["delete-first", "run-second"]) {
      const { rule } = await call("automation.create", { spec: {
        name, target: { kind: "sessions", session_ids: [sessionId] },
        trigger: { kind: "every", interval_ms: 3_600_000 }, text: "", writer: { goal: name },
        protected: true, submit: true, pause_on_user_input: true,
      } });
      rules.push(rule);
    }
    const readRule = async (id: string) =>
      (await call("automation.list")).rules.find((rule: { rule_id: string }) => rule.rule_id === id);
    await call("automation.update", {
      rule_id: rules[0].rule_id, action: "fire_now", expected_rule_revision: rules[0].rule_revision,
    });
    await expect.poll(async () => (await readRule(rules[0].rule_id)).targets[0].pending_text).toBe("first-review");
    const pending = await readRule(rules[0].rule_id);
    expect(pending.targets[0].review_id).toBeTruthy();
    await prepare(page);
    await page.exposeFunction("readLifecycleRules", () => call("automation.list"));
    await page.exposeFunction("updateLifecycleRule", async (params: AutomationRuleUpdate) =>
      (await call("automation.update", params)).rule);
    await page.exposeFunction("deleteLifecycleRule", (params: { rule_id: string }) => call("automation.delete", params));
    await page.evaluate(() => {
      Object.assign(window.__mockDaemon!.client, {
        automationList: (window as unknown as { readLifecycleRules: () => Promise<unknown> }).readLifecycleRules,
        automationUpdate: (window as unknown as {
          updateLifecycleRule: (params: AutomationRuleUpdate) => Promise<unknown>;
        }).updateLifecycleRule,
        automationDelete: (window as unknown as {
          deleteLifecycleRule: (params: { rule_id: string }) => Promise<unknown>;
        }).deleteLifecycleRule,
      });
    });
    await page.locator(".automation-button").click();
    const cards = page.locator(".automation-rule");
    await expect(cards).toHaveCount(2);
    const first = cards.filter({ has: page.locator(".automation-rule-title", { hasText: "delete-first" }) });
    const second = cards.filter({ has: page.locator(".automation-rule-title", { hasText: "run-second" }) });
    await first.getByRole("button", { name: /^삭제/ }).press("Enter");
    await first.getByRole("button", { name: /^한 번 더 누르면 삭제/ }).press("Enter");
    await expect(first).toHaveCount(0);
    await expect(page.locator(".automation-review-text")).toHaveCount(0);
    const stale = await rpc(dir, "automation.update", {
      rule_id: pending.rule_id, action: "approve", expected_rule_revision: pending.rule_revision,
      session_id: sessionId, review_id: pending.targets[0].review_id,
    });
    expect(stale.error?.message).toBe("automation rule not found");
    await second.getByRole("button", { name: "지금 작성 · run-second", exact: true }).press("Enter");
    await expect(page.locator(".automation-review-text")).toHaveText(approved);
    await page.getByRole("button", { name: /^승인하고 전송/ }).press("Enter");
    const matches = async (query: string) =>
      (await call("session.search", { session_id: sessionId, query })).matches.length;
    await expect.poll(() => matches("continue-after-recovery")).toBe(1);
    expect(await matches("first-review")).toBe(0);
    // PTY echo can reach the journal before the daemon commits the send.
    await expect.poll(async () => (await readRule(rules[1].rule_id)).targets[0].fires).toBe(1);
    const current = await call("automation.list");
    expect(current.rules).toHaveLength(1);
    expect(current.rules[0].rule_id).toBe(rules[1].rule_id);
    expect(current.rules[0].targets[0].fires).toBe(1);
  } finally {
    daemon.kill();
    await exited;
    ai.close();
    await rm(dir, { recursive: true, force: true });
  }
});
