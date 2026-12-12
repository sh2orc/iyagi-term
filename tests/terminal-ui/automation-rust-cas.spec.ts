import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AutomationRuleUpdate, DaemonClient, RpcClientError } from "../../src/features/daemon/client";
import { prepare } from "../mission-ui/helpers";

// Run with IYAGI_TEST_DAEMON and IYAGI_FIXTURE pointing at the two debug binaries.
// Only Node sees the isolated daemon's credentials. Each request gets a control connection.
async function rpc(dir: string, method: string, params: unknown) {
  const runtime = (name: string) => readFile(join(dir, "runtime", name), "utf8").then(s => s.trim());
  const token = await runtime("token");
  const socket = createConnection(await runtime("endpoint"));
  socket.setTimeout(5000, () => socket.destroy(new Error("daemon timeout")));
  const send = (id: string, method: string, params: unknown) => {
    const body = Buffer.from(JSON.stringify({ v: 1, id, method, params }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    socket.write(Buffer.concat([header, body]));
  };
  try {
    send("hello", "hello", { client_id: randomUUID(), token, role: "control" });
    let pending = Buffer.alloc(0);
    for await (const chunk of socket) {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32LE()) {
        const end = 4 + pending.readUInt32LE();
        const frame = JSON.parse(pending.subarray(4, end).toString());
        pending = pending.subarray(end);
        if (frame.id === "request") return frame;
        if (frame.id === "hello") {
          if (frame.error) throw new Error("daemon hello failed");
          send("request", method, params);
        }
      }
    }
    throw new Error("daemon closed the connection");
  } finally {
    socket.destroy();
  }
}

test("Rust 데몬은 다른 탭의 저장보다 늦게 도착한 이전 버전의 지금 보내기를 거부한다", async ({ page, context }) => {
  const { IYAGI_TEST_DAEMON, IYAGI_FIXTURE } = process.env;
  test.skip(!IYAGI_TEST_DAEMON || !IYAGI_FIXTURE, "requires the real daemon and echo fixture");
  const dir = await mkdtemp(join(tmpdir(), "iyagi-cas-"));
  const daemon = spawn(IYAGI_TEST_DAEMON!, ["--data-dir", dir], { stdio: "ignore" });
  const exit = once(daemon, "exit");
  let calls = 0;
  const ai = createServer((_req, res) => {
    calls++;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "review-ok" } }] }));
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    ai.listen(0, "127.0.0.1");
    await once(ai, "listening");
    const address = ai.address();
    if (!address || typeof address === "string") throw new Error("missing test endpoint");
    await expect.poll(async () => (await rpc(dir, "automation.list", {}).catch(() => null))?.result?.rules).toEqual([]);
    const launched = await rpc(dir, "workload.launch", {
      request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: IYAGI_FIXTURE,
      argv: ["echo"], env_overrides: {}, mode: "shell", cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
    });
    expect(launched.result?.state, JSON.stringify(launched.error)).toBe("RUNNING");
    const config = { base_url: `http://127.0.0.1:${address.port}/v1`, model: "local" };
    expect((await rpc(dir, "automation.ai.set", config)).error).toBeUndefined();
    const created = await rpc(dir, "automation.create", { spec: {
      name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "기존 목표" }, submit: true, pause_on_user_input: true,
    } });
    expect(created.error).toBeUndefined();

    // 잠금을 공유하지 않는 편집기와, 브라우저의 사전 검사를 마친 실행 탭.
    await page.addInitScript(() => Object.defineProperty(navigator, "locks", { value: undefined }));
    const runner = await context.newPage();
    const requests: AutomationRuleUpdate[] = [];
    const outcomes: string[] = [];
    for (const tab of [page, runner]) {
      await prepare(tab);
      await tab.exposeFunction("listRules", async () => (await rpc(dir, "automation.list", {})).result);
      await tab.exposeFunction("updateRule", async (params: AutomationRuleUpdate) => {
        if (tab === runner) {
          requests.push(params);
          await gate;
        }
        const response = await rpc(dir, "automation.update", params);
        if (tab === runner) outcomes.push(response.error?.code ?? "accepted");
        return response;
      });
      await tab.evaluate(async config => {
        const { RpcClientError } = await import("/src/features/daemon/client.ts");
        const bridge = window as unknown as {
          listRules: DaemonClient["automationList"];
          updateRule(params: AutomationRuleUpdate): Promise<{
            result: { rule: Awaited<ReturnType<DaemonClient["automationUpdate"]>> }; error?: RpcClientError;
          }>;
        };
        const client = window.__mockDaemon!.client;
        await client.automationAiSet(config);
        client.automationList = () => bridge.listRules();
        client.automationUpdate = async params => {
          const { result, error } = await bridge.updateRule(params);
          if (error) throw new RpcClientError(error.code, error.message, error.retryable, error.details);
          return result.rule;
        };
      }, config);
      await tab.locator(".automation-button").click();
    }
    const card = runner.locator(".automation-rule");
    const send = card.getByRole("button", { name: /^지금 보내기/ });
    await expect(card).toContainText("기존 목표");
    await page.getByRole("button", { name: "편집 · 검토" }).click();
    const goal = page.locator("#automation-goal");
    await goal.fill("새 목표");
    await send.press("Enter");
    await expect.poll(() => requests.length).toBe(1);
    await page.locator('.automation-form button[type="submit"]').click();
    await expect(goal).toHaveCount(0);
    const saved = (await rpc(dir, "automation.list", {})).result.rules[0];
    expect(saved.spec.writer.goal).toBe("새 목표");
    release();
    await expect.poll(() => outcomes.length).toBe(1);
    expect(outcomes).toEqual(["REVISION_CONFLICT"]);
    expect(calls).toBe(0);
    await expect(runner.locator(".toast")).toContainText("실행하지 않았습니다");
    await expect(card).toContainText("새 목표");
    await expect(send).toBeEnabled();
    await send.press("Enter");
    await expect.poll(() => calls).toBe(1);
    expect(outcomes).toEqual(["REVISION_CONFLICT", "accepted"]);
    expect(saved.rule_revision).not.toBe(created.result.rule.rule_revision);
    expect(requests.map(r => r.expected_rule_revision)).toEqual([created.result.rule.rule_revision, saved.rule_revision]);
  } finally {
    release();
    daemon.kill();
    await exit;
    ai.close();
    await rm(dir, { recursive: true, force: true });
  }
});
