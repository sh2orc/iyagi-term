import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rpc, startTestDaemon } from "./daemonRpc";

test("같은 AI 제안의 승인 두 건과 거절이 경합해도 PTY에는 승인된 본문만 한 번 도착한다", async () => {
  test.skip(!process.env.IYAGI_TEST_DAEMON || process.platform === "win32", "requires a Unix PTY and real daemon");
  const dir = await mkdtemp(join(tmpdir(), "iyagi-approval-race-"));
  const daemon = startTestDaemon(dir);
  const exited = once(daemon, "exit");
  const body = "reviewed input";
  const ai = createServer((req, res) => {
    req.resume();
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: body } }] }));
  });
  const call = async (method: string, params: unknown = {}) => {
    const { error, result } = await rpc(dir, method, params);
    if (error) throw new Error(`${method}: ${JSON.stringify(error)}`);
    return result;
  };
  try {
    ai.listen(0, "127.0.0.1");
    await once(ai, "listening");
    const address = ai.address();
    if (!address || typeof address === "string") throw new Error("missing local AI endpoint");
    await expect.poll(async () => (await call("automation.list").catch(() => null))?.rules).toEqual([]);
    await call("automation.ai.set", { base_url: `http://127.0.0.1:${address.port}/v1`, model: "local" });

    for (const first of ["reject", "approve"]) {
      // 셸이 제안 내용을 실행하지 않도록 cat이 PTY 입력을 그대로 기록한다.
      const capture = join(dir, first);
      const { session_id } = await call("workload.launch", {
        request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: "/bin/sh",
        argv: ["-c", 'stty raw echo && : > "$1" && printf READY && exec cat >> "$1"', "review", capture],
        env_overrides: {}, mode: "shell", cols: 80, rows: 24, priority: 1,
        policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
      });
      await expect.poll(async () => (await call("session.search", { session_id, query: "READY" })).matches.length).toBe(1);
      const { rule } = await call("automation.create", { spec: {
        name: first, target: { kind: "sessions", session_ids: [session_id] },
        trigger: { kind: "every", interval_ms: 3_600_000 }, text: "", writer: { goal: "review the build" },
        protected: true, submit: true, pause_on_user_input: true,
      } });
      const target = async () => (await call("automation.list")).rules
        .find((r: { rule_id: string }) => r.rule_id === rule.rule_id).targets[0];
      const version = { rule_id: rule.rule_id, expected_rule_revision: rule.rule_revision };
      await call("automation.update", { ...version, action: "fire_now" });
      await expect.poll(target).toMatchObject({ review_status: "pending", pending_text: body, pending_submit: true, fires: 0 });
      const { review_id } = await target();
      expect(review_id).toBeTruthy();
      expect(await readFile(capture, "utf8")).toBe("");

      // 세 연결의 hello가 모두 끝나면 응답을 기다리지 않고 함께 보낸다.
      // 발송 순서를 바꿔도 실제 승자는 데몬의 응답으로 판정한다.
      const actions = first === "reject" ? ["reject", "approve", "approve"] : ["approve", "approve", "reject"];
      const ready = new Map<number, () => void>();
      const decision = { ...version, session_id, review_id };
      const replies = await Promise.all(actions.map((action, index) =>
        rpc(dir, "automation.update", { ...decision, action }, { beforeSend: () => new Promise<void>(resolve => {
          ready.set(index, resolve);
          if (ready.size === actions.length) actions.forEach((_, i) => ready.get(i)!());
        }) })));
      const winners = replies.flatMap((reply, index) => reply.result?.rule ? [actions[index]] : []);
      expect(winners, JSON.stringify(replies)).toHaveLength(1);
      const approved = winners[0] === "approve";
      const status = approved ? "approved" : "rejected";
      for (const reply of replies) {
        if (reply.error) expect(reply.error.details.reason_code).toBe("automation_review_missing");
        else expect(reply.result.rule.targets[0].review_status).toBe(status);
      }
      // 승인된 입력은 전송 완료 시 검토 상태가 지워지고 전송 횟수가 올라간다.
      await expect.poll(async () => {
        const state = await target();
        return [state.fires, state.review_status ?? null, state.pending_text ?? null, !!state.in_flight];
      }).toEqual([approved ? 1 : 0, approved ? null : "rejected", null, false]);
      const late = await rpc(dir, "automation.update", { ...decision, action: "approve" });
      expect(late.error?.details?.reason_code).toBe("automation_review_missing");

      // 같은 PTY에 보낸 표식이 도착할 때까지 기다려 아직 읽지 않은 입력을 0회로 오인하지 않는다.
      const marker = randomUUID();
      const view_id = randomUUID();
      const sent = await rpc(dir, "session.attach", { session_id, view_id, access: "writer" }, {
        followUp: ({ epoch }) => ({ method: "session.input", params: {
          session_id, view_id, epoch, input_id: randomUUID(), data_b64: Buffer.from(marker).toString("base64"),
        } }),
      });
      expect(sent.error).toBeUndefined();
      await expect.poll(() => readFile(capture, "utf8")).toBe((approved ? body + "\r" : "") + marker);
      test.info().annotations.push({ type: "review", description: `${first} first: ${status}` });
    }
  } finally {
    daemon.kill();
    await exited;
    ai.close();
    await rm(dir, { recursive: true, force: true });
  }
});
