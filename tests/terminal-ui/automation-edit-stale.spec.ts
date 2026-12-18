import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AutomationRuleUpdate } from "../../src/features/daemon/client";
import { prepare } from "../mission-ui/helpers";
import { rpc, startTestDaemon } from "./daemonRpc";

test("실제 데몬에서 목표 편집이 이전 초안을 폐기하고 다른 규칙만 한 번 실행한다", async ({ page }) => {
  test.skip(!process.env.IYAGI_TEST_DAEMON, "requires the real daemon");
  const dir = await mkdtemp(join(tmpdir(), "iyagi-edit-stale-"));
  const daemon = startTestDaemon(dir);
  const exited = once(daemon, "exit");
  const replies = ["stale-draft", "fresh-after-edit"];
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
    // 셸 에코와 오류가 같은 본문을 반복할 수 있어 PTY 수신 바이트를 직접 기록한다.
    // 에코는 데몬이 본문 전달을 확인하고 Enter를 보낼 수 있도록 유지한다.
    const received = () => readFile(join(dir, "pty-input"), "utf8");
    const launched = await call("workload.launch", {
      request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: process.execPath,
      argv: ["-e", `
        const fs = require("node:fs");
        process.stdin.setRawMode(true);
        fs.writeFileSync("pty-input", "");
        process.stdin.on("data", bytes => {
          fs.appendFileSync("pty-input", bytes);
          process.stdout.write(bytes);
        });
        console.log("READY");
      `],
      env_overrides: {},
      mode: "shell", cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
    });
    const sessionId = launched.session_id as string;
    await expect.poll(async () =>
      (await call("session.search", { session_id: sessionId, query: "READY" })).matches.length).toBe(1);
    await call("automation.ai.set", { base_url: `http://127.0.0.1:${address.port}/v1`, model: "local" });
    const rules = [];
    for (const name of ["edit-first", "run-second"]) {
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
    await expect.poll(async () => (await readRule(rules[0].rule_id)).targets[0].pending_text).toBe("stale-draft");
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]').last()).toBeVisible();
    await page.evaluate(async sessionId => {
      const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
      const { panes, focusedLeafId } = useWorkbenchStore.getState();
      const live = focusedLeafId === null ? undefined : panes[focusedLeafId];
      if (live?.phase !== "live" || live.leafId !== focusedLeafId) throw new Error("missing focused terminal");
      useWorkbenchStore.setState({ panes: { ...panes, [live.leafId]: { ...live, sessionId } } });
    }, sessionId);
    await page.exposeFunction("readEditedRules", () => call("automation.list"));
    await page.exposeFunction("updateEditedRule", async (params: AutomationRuleUpdate) =>
      (await call("automation.update", params)).rule);
    await page.exposeFunction("readEditedAiConfig", () => call("automation.ai.get"));
    await page.evaluate(() => {
      Object.assign(window.__mockDaemon!.client, {
        automationList: (window as unknown as { readEditedRules: () => Promise<unknown> }).readEditedRules,
        automationUpdate: (window as unknown as {
          updateEditedRule: (params: AutomationRuleUpdate) => Promise<unknown>;
        }).updateEditedRule,
        automationAiGet: (window as unknown as { readEditedAiConfig: () => Promise<unknown> }).readEditedAiConfig,
      });
    });
    await page.locator(".automation-button").click();
    const cards = page.locator(".automation-rule");
    await expect(cards).toHaveCount(2);
    const first = cards.filter({ has: page.locator(".automation-rule-title", { hasText: "edit-first" }) });
    const second = cards.filter({ has: page.locator(".automation-rule-title", { hasText: "run-second" }) });
    await first.getByRole("button", { name: "편집 · edit-first", exact: true }).press("Enter");
    const goal = page.locator("#automation-goal");
    await expect(goal).toHaveValue("edit-first");
    await goal.fill("fresh goal");
    const save = page.locator('.automation-form button[type="submit"]');
    await expect(save).toBeEnabled();
    await save.press("Enter");
    await expect(first.locator(".automation-review-text")).toHaveCount(0);
    await expect(first.locator(".automation-rule-meta")).toContainText("fresh goal");
    const runSecond = second.getByRole("button", { name: "지금 작성 · run-second", exact: true });
    await expect(runSecond).toBeEnabled();
    await runSecond.press("Enter");
    await expect(second.locator(".automation-review-text")).toHaveText("fresh-after-edit");
    expect(await received()).toBe("");
    await second.getByRole("button", { name: /^승인하고 전송/ }).press("Enter");
    await expect.poll(async () => (await readRule(rules[1].rule_id)).targets[0].fires).toBe(1);
    await expect.poll(received).toBe("fresh-after-edit\r");
    const current = await call("automation.list");
    const original = current.rules.find((rule: { rule_id: string }) => rule.rule_id === rules[0].rule_id);
    expect(original.targets[0].pending_text ?? null).toBeNull();
  } finally {
    daemon.kill();
    await exited;
    ai.close();
    await rm(dir, { recursive: true, force: true });
  }
});
