import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepare } from "../mission-ui/helpers";
import { rpc, startTestDaemon } from "./daemonRpc";

test("실제 데몬에서 같은 패턴의 두 AI 규칙은 저장소 우선순위와 목록 순서로 하나만 검토에 올린다", async ({ page }) => {
  test.skip(!process.env.IYAGI_TEST_DAEMON, "requires the real daemon");
  const dir = await mkdtemp(join(tmpdir(), "iyagi-rule-priority-"));
  const daemon = startTestDaemon(dir);
  const exited = once(daemon, "exit");
  const ai = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain the local request */ }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "priority-review" } }] }));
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
      request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: "/bin/sh",
      argv: ["-c", "while [ ! -f go ]; do sleep 0.05; done; printf 'SHARED-MATCH\\n'; read line"],
      env_overrides: { ENV: "/dev/null", HISTFILE: "/dev/null", PS1: "LOCAL> " },
      mode: "shell", cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
    });
    const sessionId = launched.session_id as string;
    await call("automation.ai.set", { base_url: `http://127.0.0.1:${address.port}/v1`, model: "local" });
    const rules = [];
    for (const name of ["first-created", "second-created"]) {
      const { rule } = await call("automation.create", { spec: {
        name, target: { kind: "sessions", session_ids: [sessionId] },
        trigger: { kind: "output", phrase: "SHARED-MATCH" },
        text: "", writer: { goal: name }, protected: true, submit: true, pause_on_user_input: true,
      } });
      rules.push(rule);
    }
    rules.sort((a, b) => a.created_at_ms - b.created_at_ms || a.rule_id.localeCompare(b.rule_id));
    await prepare(page);
    await page.exposeFunction("readPriorityRules", () => call("automation.list"));
    await page.evaluate(() => {
      const client = window.__mockDaemon!.client;
      client.automationList = (window as unknown as { readPriorityRules: typeof client.automationList }).readPriorityRules;
    });
    await page.locator(".automation-button").click();
    await expect(page.locator(".automation-rule")).toHaveCount(2);
    await expect(page.locator(".automation-rule-title")).toHaveText(rules.map(rule => rule.spec.name));
    await writeFile(join(dir, "go"), "");
    await expect(page.locator(".automation-review-text")).toHaveText("priority-review");
    await expect(page.locator(".automation-review-text")).toHaveCount(1);
    const current = await call("automation.list");
    expect(current.rules[0].rule_id).toBe(rules[0].rule_id);
    expect(current.rules[0].targets[0].pending_text).toBe("priority-review");
    expect(current.rules[1].targets[0].pending_text ?? null).toBeNull();
  } finally {
    daemon.kill();
    await exited;
    ai.close();
    await rm(dir, { recursive: true, force: true });
  }
});
