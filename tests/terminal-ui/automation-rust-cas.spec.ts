import { expect, test, type PlaywrightTestArgs } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import type { AutomationRuleUpdate, DaemonClient, RpcClientError } from "../../src/features/daemon/client";
import { expandRuleCard, prepare } from "../mission-ui/helpers";

import { rpc, startTestDaemon } from "./daemonRpc";

// 브라우저 셸의 표시용 pane을 공유 데몬에서 실제로 띄운 PTY에 대응시킨다.
async function bindFocused(tab: PlaywrightTestArgs["page"], id: string) {
  await expect(tab.locator('.pane-body[data-phase="live"]').last()).toBeVisible();
  await tab.evaluate(async sessionId => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { panes, focusedLeafId } = useWorkbenchStore.getState();
    const live = focusedLeafId === null ? undefined : panes[focusedLeafId];
    if (live?.phase !== "live" || live.leafId !== focusedLeafId) {
      throw new Error("Expected a focused live terminal before binding the PTY");
    }
    useWorkbenchStore.setState({ panes: { ...panes, [live.leafId]: { ...live, sessionId } } });
  }, id);
}

// 새로고침은 열려 있던 자동 입력 화면을 그대로 복원한다(workbenchHistory.ts). 터미널 화면에서 시작하는 다음 단계로 돌아간다.
async function returnToTerminal(tab: PlaywrightTestArgs["page"]) {
  await expect(tab.locator(".automation-page")).toBeVisible();
  await tab.locator(".automation-return").click();
}

async function isolateDisplayShell(tab: PlaywrightTestArgs["page"]) {
  // 각 탭의 표시용 셸은 서로 다른 mock에 있다. 첫 탭의 PTY ID로 복원하지 않고
  // 새 표시용 셸에 같은 실제 PTY를 연결한다. 다른 탭의 저장 내용은 지우지 않는다.
  await tab.addInitScript(() => {
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key: string) {
      if (key.startsWith("iyagi.workspace.") || key === "iyagi.project.active" ||
          key === "iyagi.mock.terminal.projects") return null;
      return get.call(this, key);
    };
  });
}

// 주기 조회만으로 통과하지 않도록 상대 탭에서 실제 신호와 데몬 스냅샷을 모두 확인한다.
async function openControlTab(tab: PlaywrightTestArgs["page"], dir: string, id: string, port: number,
  beforeUpdate?: (params: AutomationRuleUpdate) => Promise<void>) {
  await isolateDisplayShell(tab);
  await prepare(tab);
  await bindFocused(tab, id);
  const signals: unknown[] = [];
  const replies: Array<{ action: AutomationRuleUpdate["action"]; error?: string }> = [];
  await tab.exposeFunction("recordSignal", (data: unknown) => { signals.push(data); });
  await tab.exposeFunction("readSharedRules", async () => (await rpc(dir, "automation.list", {})).result);
  await tab.exposeFunction("updateSharedRule", async (params: AutomationRuleUpdate) => {
    await beforeUpdate?.(params);
    const { result, error } = await rpc(dir, "automation.update", params);
    replies.push({ action: params.action, error: error?.details?.reason_code });
    return { result, error };
  });
  await tab.evaluate(async port => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const bridge = window as unknown as {
      recordSignal(data: unknown): void;
      readSharedRules: DaemonClient["automationList"];
      updateSharedRule(params: AutomationRuleUpdate): Promise<{
        result: { rule: Awaited<ReturnType<DaemonClient["automationUpdate"]>> }; error?: RpcClientError;
      }>;
    };
    const monitor = new BroadcastChannel("iyagi:automation:stopped");
    monitor.onmessage = event => bridge.recordSignal(event.data);
    window.addEventListener("pagehide", () => monitor.close(), { once: true });
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://127.0.0.1:" + port + "/v1", model: "local" });
    client.automationList = bridge.readSharedRules;
    client.automationUpdate = async params => {
      const { result, error } = await bridge.updateSharedRule(params);
      if (error) throw new RpcClientError(error.code, error.message, error.retryable, error.details);
      return result.rule;
    };
  }, port);
  await tab.locator(".automation-button").click();
  const card = tab.locator(".automation-rule");
  await expect(card).toBeVisible();
  return { card, signals, replies };
}

test("좁은 화면에서 승인 알림이 되돌리기를 가리지 않고 재적용한 명령만 실제 PTY에서 한 번 실행한다", async ({ page, context }) => {
  test.skip(!process.env.IYAGI_TEST_DAEMON, "requires the real daemon");
  const dir = await mkdtemp(join(tmpdir(), "iyagi-pty-review-"));
  const daemon = startTestDaemon(dir);
  const exited = once(daemon, "exit");
  const original = "printf 'SKIP_%s\\n' ONE\nprintf 'CHECK_%s\\n' SECOND";
  const edited = "printf 'REAL_%s\\n' PTY";
  const ai = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain the local request */ }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: original } }] }));
  });
  const call = async (method: string, params: unknown = {}) => {
    const { result, error } = await rpc(dir, method, params);
    if (error) throw new Error(method + " " + error.code);
    return result;
  };
  try {
    ai.listen(0, "127.0.0.1");
    await once(ai, "listening");
    const address = ai.address();
    if (!address || typeof address === "string") throw new Error("missing test endpoint");
    // A freshly built daemon can take longer to launch than a UI assertion.
    // Never swallow an RPC error or a daemon exit as an empty workspace.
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
    const { session_id, state } = await call("workload.launch", {
      request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: "/bin/sh", argv: ["-i"],
      env_overrides: { ENV: "/dev/null", HISTFILE: "/dev/null", PS1: "LOCAL> " },
      mode: "shell", cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
    });
    expect(state).toBe("RUNNING");
    const matches = async (query: string) => (await call("session.search", { session_id, query })).matches.length;
    await call("automation.ai.set", { base_url: "http://127.0.0.1:" + address.port + "/v1", model: "local" });
    const { rule } = await call("automation.create_protected", { spec: {
      name: "local-check", target: { kind: "sessions", session_ids: [session_id] },
      trigger: { kind: "every", interval_ms: 3600000 }, text: "", writer: { goal: "check output" },
      submit: true, protected: true, pause_on_user_input: true,
    } });
    await page.setViewportSize({ width: 680, height: 540 });
    await prepare(page);
    await bindFocused(page, session_id);
    // Keep the control token in Node. All review decisions go to the isolated daemon.
    await page.exposeFunction("readPtyRules", () => call("automation.list"));
    await page.exposeFunction("reviewPtyFields", params => call("automation.fields", params));
    await page.exposeFunction("approvePtyReview", async (params: AutomationRuleUpdate) => {
      if (params.action !== "approve" || params.rule_id !== rule.rule_id || params.session_id !== session_id) {
        throw new Error("unexpected approval");
      }
      return (await call("automation.update", params)).rule;
    });
    await page.evaluate(() => {
      const bridge = window as unknown as {
        readPtyRules: DaemonClient["automationList"];
        reviewPtyFields: NonNullable<DaemonClient["automationFields"]>;
        approvePtyReview: DaemonClient["automationUpdate"];
      };
      const client = window.__mockDaemon!.client;
      client.automationList = bridge.readPtyRules;
      client.automationFields = bridge.reviewPtyFields;
      client.automationUpdate = bridge.approvePtyReview;
    });
    await call("automation.update", { rule_id: rule.rule_id, action: "fire_now" });
    const current = async () => (await call("automation.list")).rules[0].targets[0];
    await expect.poll(async () => (await current())?.pending_text).toBe(original);
    await page.locator(".automation-button").click();
    const fields = page.locator(".automation-fields");
    const draft = page.locator(".automation-review-text");
    const apply = async () => {
      await fields.getByRole("button", { name: "줄별 검토 및 수정" }).press("Enter");
      await fields.getByLabel("1번 입력 처리").selectOption("reject");
      await fields.getByLabel("2번 입력 처리").selectOption("edit");
      await fields.getByLabel("2번 입력 수정").fill(edited);
      await fields.getByRole("button", { name: "선택 검증" }).press("Enter");
      await expect(fields.locator("pre")).toHaveText(edited);
      await fields.getByRole("button", { name: /^선택 적용(?: ·|$)/ }).press("Enter");
      await expect(draft).toHaveText(edited);
    };
    await apply();
    const undo = fields.getByRole("button", { name: "선택 적용 되돌리기" });
    await expect(undo).toBeInViewport({ ratio: 1 });
    await expect(page.locator(".toast")).toBeVisible();
    // Check hit testing before Playwright can wait for the covering toast to expire.
    expect(await undo.evaluate(button => {
      const rect = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
    await undo.click();
    await expect(draft).toHaveText(original);
    expect(await current()).toMatchObject({ pending_text: original, fires: 0 });
    expect(await matches("REAL_PTY")).toBe(0);
    await apply();
    const peer = await openControlTab(await context.newPage(), dir, session_id, address.port);
    const otherApprove = peer.card.getByRole("button", { name: /^승인하고 전송/ });
    await expect(otherApprove).toBeEnabled();
    await page.bringToFront();
    await page.getByRole("button", { name: /^승인하고 전송/ }).press("Enter");
    await expect.poll(() => peer.signals).toContainEqual([rule.rule_id]);
    await expect(otherApprove).toHaveCount(0);
    expect(peer.replies).toEqual([]);
    // Only printf output contains the assembled marker, never the line echoed by the PTY.
    await expect.poll(() => matches("REAL_PTY")).toBe(1);
    await expect(page.locator(".automation-delivery")).toContainText("Enter 전송됨");
    expect(await current()).toMatchObject({ fires: 1, last_pty_submitted: true });
    expect(await matches("SKIP_ONE")).toBe(0);
    expect(await matches("CHECK_SECOND")).toBe(0);
  } finally {
    daemon.kill();
    await exited;
    ai.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("비보호 규칙은 다른 탭의 저장 충돌 뒤 최신 버전으로 진행한다", ({ page, context }) =>
  crossSave({ page, context }, "visible"));

test("Rust 데몬 재시작 후 새 터미널에 완료된 요청 ID를 재전달해도 다시 보내지 않는다", ({ page, context }) =>
  crossSave({ page, context }, "restart"));

for (const timing of ["prompt", "beforeEnter"] as const) {
  test(`다른 탭에서 입력줄이 바뀌면 이전 AI 지시로 새 명령을 제출하지 않는다 (${timing})`, ({ page, context }) =>
    crossSave({ page, context }, timing));
}

for (const mode of ["insertOnly", "sendEnter"] as const) {
  test(`두 탭의 AI 입력 결과가 실제 PTY의 Enter 전달 여부와 일치한다 (${mode})`, ({ page, context }) =>
    crossSave({ page, context }, mode));
}

test("다른 탭에서 자동 입력을 끄면 작성 중이던 답은 검토용 초안으로만 남는다", ({ page, context }) =>
  crossSave({ page, context }, "manualOnly"));
test("다른 탭에서 자동 입력을 끄면 검토 중인 초안을 버려도 PTY에 쓰지 않는다", ({ page, context }) =>
  crossSave({ page, context }, "manualOnly", "discard"));

test("초안 생성 뒤 다른 탭으로 입력 권한을 옮기면 새 초안 요청과 재검토 전까지 PTY 입력을 막는다", ({ page, context }) =>
  crossSave({ page, context }, "manualOnly", "renew"));

for (const phase of ["restartApplied", "restartUncertain"] as const) {
  test(`초안 적용 응답 유실과 데몬 재시작 후 새 PTY에는 재전송하지 않는다 (${phase})`, ({ page, context }) =>
    crossSave({ page, context }, "manualOnly", phase));
}

for (const failure of ["lostApply", "missedApply"] as const) {
  test(`초안 적용 연타와 요청·응답 유실에도 실제 PTY에 한 번만 입력한다 (${failure})`, ({ page, context }) =>
    crossSave({ page, context }, "manualOnly", failure));
}

// The raw Node PTY below only records bytes. Never execute these fixture strings in a shell.
const riskyLine = "mkfs.ext4 fixture-sample";
test("위험한 AI 초안은 확인 전 PTY에 쓰지 않고 취소·재편집 뒤 확인한 줄만 삽입한다", ({ page, context }) =>
  crossSave({ page, context }, "manualOnly", "risk"));

test("접수 응답 유실 후 다른 탭에서 취소하면 늦은 AI 답을 두 PTY에 보내지 않고 취소를 확인한다", ({ page, context }) =>
  crossSave({ page, context }, "lostCancel"));

for (const outcome of ["lost", "failed"] as const) {
  test(`Rust 데몬 응답 유실 뒤 두 탭과 새로고침에서 전송 없이 실행 상태를 확인한다 (${outcome})`, ({ page, context }) =>
    crossSave({ page, context }, outcome));
}

for (const recovery of ["review", "cancel"] as const) {
  test(`다른 탭의 목표 변경으로 검색에서 사라진 충돌을 초안 손실 없이 복구한다 (${recovery})`, ({ page, context }) =>
    crossSave({ page, context }, recovery));
}

for (const edit of ["rename", "cancelPending", "goal"] as const) {
  test(`다른 탭이 AI 작성 중 저장하면 이전 적용을 막고 검토·취소 전까지 초안을 보존한다 (${edit})`, ({ page, context }) => crossSave({ page, context }, edit));
}

for (const decision of ["protectedApprove", "protectedReject"] as const) {
  test(`보호 모드로 저장된 규칙은 다시 작성한 입력을 승인 대기에 두고 승인하면 한 번만 보내며 거절하면 보내지 않는다 (${decision})`, ({ page, context }) =>
    crossSave({ page, context }, decision));
}

for (const stage of ["headers", "body", "unanswered"] as const) {
  test(`AI 작성 중 멈추면 응답 전에 연결을 끊고 두 탭이 취소를 확인한다 (${stage})`, ({ page, context }) =>
    crossSave({ page, context }, stage));
}

test("AI 실행 접수 직후 다른 탭에서 직접 Enter를 누르면 이전 예약을 제출하지 않는다", ({ page, context }) =>
  crossSave({ page, context }, "queuedSubmit"));

for (const mode of ["userInstruction", "userDone", "userError"] as const) {
  test(`같은 셸에서 직접 명령을 제출한 뒤 이전 출력 조건으로 다시 입력하지 않는다 (${mode})`, ({ page, context }) =>
    crossSave({ page, context }, mode));
}

for (const mode of ["queuedEscape", "escape", "escapeOutput"] as const) {
  test(`터미널 Esc로 취소한 AI 요청은 늦게 완료돼도 같은 조건으로 재전송하지 않는다 (${mode})`, ({ page, context }) =>
    crossSave({ page, context }, mode));
}

for (const timing of ["late", "typed", "submitted"] as const) {
  test(`AI 응답과 취소가 교차해도 취소한 입력을 다음 실행에 제출하지 않는다 (${timing})`, ({ page, context }) =>
    crossSave({ page, context }, timing));
}

test("AI 작성 중 다른 탭이 터미널을 삭제하면 새 터미널로 보내지 않고 두 탭에 중단을 알린다", ({ page, context }) =>
  crossSave({ page, context }, "expired"));

test("터미널을 닫자마자 새 PTY를 열어도 종료 중 돌아온 AI 초안을 두 탭에 노출하지 않는다", ({ page, context }) =>
  crossSave({ page, context }, "closing"));

for (const mode of ["repl", "rawMode", "keyboardRepl", "modeBeforeEnter"] as const) {
  test(`AI 응답 전에 전경 프로그램이나 입력 모드가 바뀌면 이전 입력을 제출하지 않는다 (${mode})`, ({ page, context }) =>
    crossSave({ page, context }, mode));
}

for (const mode of ["newShell", "execShell"] as const) {
  test(`같은 PTY에서 셸 재시작 후 이전 AI 응답은 입력·제출하지 않는다 (${mode})`, ({ page, context }) =>
    crossSave({ page, context }, mode));
}

test("AI 실행 접수 직후 같은 터미널로 재접속해도 이전 예약을 제출하지 않는다", ({ page, context }) =>
  crossSave({ page, context }, "reconnect"));

for (const timing of ["switch", "retarget", "join", "takeover", "takeoverEnter", "reattach"] as const) {
  test(`터미널 전환 중 지연된 AI 요청은 처음 확인한 세션 밖으로 보내지 않는다 (${timing})`, ({ page, context }) =>
    crossSave({ page, context }, timing));
}

test("비보호 규칙은 늦은 충돌을 최신 세대로 재시도해 순서대로 진행한다", ({ page, context }) =>
  crossSave({ page, context }, "lateRequest"));

for (const scenario of ["owner", "ownerPause"] as const) {
  test(`비보호 규칙은 같은 세션의 후속 요청을 예약해 순서대로 실행한다 (${scenario})`, ({ page, context }) =>
    crossSave({ page, context }, scenario));
}

test("두 탭에 같은 AI 결과가 방송되고 WebSocket 재연결로 반복 수신돼도 입력·제출·데스크톱 완료 알림은 한 번뿐이다", ({ page, context }) =>
  crossSave({ page, context }, "broadcast"));

// 탭마다 별도 제어 연결로 같은 실행의 실제 데몬 방송을 받는다. 인증 정보는 Node에만 둔다.
async function controlStream(dir: string) {
  const { readFile } = await import("node:fs/promises");
  const { createConnection } = await import("node:net");
  const runtime = (name: string) => readFile(join(dir, "runtime", name), "utf8").then(s => s.trim());
  const token = await runtime("token");
  const socket = createConnection(await runtime("endpoint"));
  socket.setTimeout(10000, () => socket.destroy(new Error("completion event timeout")));
  const hello = Buffer.from(JSON.stringify({
    v: 1, id: "hello", method: "hello", params: { client_id: randomUUID(), token, role: "control" },
  }));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(hello.length);
  socket.write(Buffer.concat([header, hello]));
  async function* frames() {
    let pending = Buffer.alloc(0);
    for await (const chunk of socket) {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32LE()) {
        const end = 4 + pending.readUInt32LE();
        yield JSON.parse(pending.subarray(4, end).toString());
        pending = pending.subarray(end);
      }
    }
    throw new Error("daemon closed the event stream");
  }
  const stream = frames();
  const reply = (await stream.next()).value;
  expect(reply.id).toBe("hello");
  expect(reply.error).toBeUndefined();
  return { stream, socket };
}

function controlInTab(tab: PlaywrightTestArgs["page"], method: string, params: unknown) {
  return tab.evaluate(({ method, params }) => (window as unknown as {
    controlSession(method: string, params: unknown): Promise<unknown>;
  }).controlSession(method, params), { method, params });
}

async function sessionControl(dir: string) {
  const { stream, socket } = await controlStream(dir);
  const request = async (method: string, params: unknown) => {
    const id = randomUUID();
    const body = Buffer.from(JSON.stringify({ v: 1, id, method, params }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    socket.write(Buffer.concat([header, body]));
    for (;;) {
      const frame = (await stream.next()).value;
      if (frame.id !== id) continue;
      expect(frame.error).toBeUndefined();
      return frame.result;
    }
  };
  return { socket, request };
}

async function completionStream(dir: string) {
  const { stream, socket } = await controlStream(dir);
  return async () => {
    const events = [];
    try {
      for await (const frame of stream) {
        if (frame.event !== "automation.changed") continue;
        events.push(frame.payload);
        if (frame.payload.change === "ended") break;
      }
      return events;
    } finally {
      socket.destroy();
    }
  };
}

async function crossSave({ page, context }: Pick<PlaywrightTestArgs, "page" | "context">, recovery: "insertOnly" | "sendEnter" | "visible" | "review" | "cancel" | "restart" | "lost" | "lostCancel" | "failed" | "rename" | "cancelPending" | "goal" | "protectedApprove" | "protectedReject" | "headers" | "body" | "unanswered" | "prompt" | "beforeEnter" | "manualOnly" | "late" | "typed" | "submitted" | "takeover" | "takeoverEnter" | "reattach" | "reconnect" | "switch" | "retarget" | "join" | "lateRequest" | "owner" | "ownerPause" | "broadcast" | "expired" | "closing" | "newShell" | "execShell" | "queuedSubmit" | "queuedEscape" | "escape" | "escapeOutput" | "repl" | "rawMode" | "keyboardRepl" | "modeBeforeEnter" | "userInstruction" | "userDone" | "userError", draftAction: "apply" | "discard" | "renew" | "risk" | "lostApply" | "missedApply" | "restartApplied" | "restartUncertain" = "apply") {
  const { IYAGI_TEST_DAEMON, IYAGI_FIXTURE } = process.env;
  test.skip(!IYAGI_TEST_DAEMON || !IYAGI_FIXTURE, "requires the real daemon and echo fixture");
  const dir = await mkdtemp(join(tmpdir(), "iyagi-cas-"));
  const start = () => startTestDaemon(dir);
  let daemon = start();
  let exit = once(daemon, "exit");
  let calls = 0;
  const foreground = recovery === "repl" || recovery === "rawMode" || recovery === "modeBeforeEnter";
  const restartShell = recovery === "newShell" || recovery === "execShell";
  const broadcast = recovery === "broadcast";
  const overlap = recovery === "lateRequest" || recovery === "owner" || recovery === "ownerPause";
  const takeover = recovery === "takeover" || recovery === "takeoverEnter" || recovery === "reattach";
  const endingSession = recovery === "expired" || recovery === "closing";
  const switching = recovery === "reconnect" || takeover || recovery === "switch" || recovery === "retarget" || recovery === "join" || endingSession;
  const escape = recovery === "queuedEscape" || recovery === "escape" || recovery === "escapeOutput";
  const manualCommand = recovery === "userInstruction" || recovery === "userDone" || recovery === "userError";
  const promptChange = recovery === "queuedSubmit" || manualCommand || recovery === "keyboardRepl" || escape || recovery === "prompt" || recovery === "beforeEnter";
  const delivery = recovery === "insertOnly" || recovery === "sendEnter";
  const race = delivery || promptChange || recovery === "manualOnly" || recovery === "late" || recovery === "typed" || recovery === "submitted";
  const stop = recovery === "headers" || recovery === "body" || recovery === "unanswered";
  // 편집 폼은 CLI를 가리지 않는 AI 규칙을 보호 모드로 저장한다. 저장 뒤에도 비보호인 규칙은 "AI CLI가 돌 때만"이고,
  // 데몬은 그 규칙을 AI CLI로 감지한 터미널에만 건다.
  const cliOnly = recovery === "visible" || recovery === "review" || recovery === "cancel" || recovery === "restart" || recovery === "goal";
  let disconnected = false;
  let replyAttempted = false;
  const connections: Awaited<ReturnType<typeof sessionControl>>[] = [];
  const prompts: string[] = [];
  // 편집 폼 저장으로 보호 모드가 된 규칙(CLI를 가리지 않음) — 다시 작성한 입력은 승인 대기를 거친다.
  const guarded = recovery === "protectedApprove" || recovery === "protectedReject";
  const edit = recovery === "rename" || recovery === "cancelPending" || recovery === "goal" || guarded;
  const loseReply = recovery === "lostCancel" || recovery === "lost" || recovery === "failed";
  let answer!: () => void;
  const blocked = new Promise<void>(resolve => { answer = resolve; });
  const ai = createServer(async (req, res) => {
    // 요청 본문이 서버에 도달한 뒤에만 응답을 지연하거나 연결을 끊는다.
    let body = "";
    for await (const chunk of req.setEncoding("utf8")) body += chunk;
    prompts.push(body);
    calls++;
    const sequence = calls;
    if (stop && calls === 1) {
      res.on("close", () => { disconnected = !res.writableEnded; });
      if (recovery === "body") res.write(" ");
      await blocked;
      res.end(JSON.stringify({ choices: [{ message: { content: "cancelled-first" } }] }));
      return;
    }
    if ((recovery === "cancelPending" || endingSession) && calls === 1) {
      res.on("close", () => { disconnected = !res.writableEnded; });
    }
    if (switching || ((foreground || restartShell || loseReply || edit || race || overlap || broadcast) && calls === 1)) await blocked;
    if (sequence === 1 && recovery === "userError") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "previous turn" } }));
      return;
    }
    if (recovery === "failed") {
      res.destroy();
      return;
    }
    if (escape || endingSession || recovery === "lostCancel") replyAttempted = true;
    res.setHeader("Content-Type", "application/json");
    const content = draftAction === "risk" ? riskyLine
      : sequence === 1 && recovery === "userDone" ? "DONE: previous turn" : `review-ok-${sequence}`;
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let acknowledge!: () => void;
  const acknowledged = new Promise<void>(resolve => { acknowledge = resolve; });
  try {
    ai.listen(0, "127.0.0.1");
    await once(ai, "listening");
    const address = ai.address();
    if (!address || typeof address === "string") throw new Error("missing test endpoint");
    await expect.poll(async () => (await rpc(dir, "automation.list", {}).catch(() => null))?.result?.rules,
      { timeout: 15_000 }).toEqual([]);
    // 실제 PTY에서 글자 입력과 Enter로 확정된 줄을 분리해 관찰한다.
    const terminal = `
      process.stdin.setRawMode(true);
      let line = "";
      process.stdin.on("data", bytes => {
        for (const char of bytes.toString()) {
          if (${escape} && char === "\\x1b") { console.log("CANCEL_KEY"); continue; }
          if (${escape} && char === "a") { console.log("TRIGGER_AI"); continue; }
          if (char === "\\r" || char === "\\n") {
            console.log("SENT[" + line + "]");
            line = "";
          } else if (char === "\\x15") line = "";
          else line += char;
        }
        if (line) console.log("LINE[" + line + "]");
      });
    `;
    let session_id = "";
    let workloadId = "";
    const matches = async (query: string) =>
      (await rpc(dir, "session.search", { session_id, query })).result.matches.length;
    if (restartShell) {
      const files = await import("node:fs/promises");
      // PTY와 세션은 그대로 둔다. 키 입력 없이 교체해 입력줄 버전 검사가 가리지 않게 한다.
      await files.writeFile(join(dir, "first.sh"), `
        echo $$ > first.pid
        while [ ! -f restart ]; do sleep 0.05; done
        ${recovery === "execShell" ? "exec /bin/sh next.sh" : ""}
      `);
      await files.writeFile(join(dir, "next.sh"), `
        echo $$ > next.pid
        echo NEXT_READY
        while IFS= read -r line; do echo "NEW_SENT[$line]"; done
      `);
    }
    if (foreground || recovery === "keyboardRepl") {
      const { writeFile } = await import("node:fs/promises");
      // 실제 Node REPL을 사용하되 받아들인 줄은 실행하지 않고 기록한다.
      await writeFile(join(dir, "repl.cjs"), `
        const start = () => {
          process.stdin.on("data", () => console.log("REPL_INPUT"));
          require("node:repl").start({
            terminal: ${recovery !== "repl"}, prompt: "REPL_READY> ",
            eval(_line, _ctx, _file, done) { console.log("REPL_ACCEPTED"); done(null); },
          });
        };
        if (${recovery === "rawMode"}) {
          const timer = setInterval(() => {
            if (!require("node:fs").existsSync("start")) return;
            clearInterval(timer);
            start();
          }, 20);
          console.log("WAITING");
        } else if (${recovery === "modeBeforeEnter"}) {
          process.stdin.setRawMode(true);
          process.stdin.on("data", bytes => {
            if (/[\\r\\n]/.test(bytes)) console.log("REPL_ACCEPTED");
            else { process.stdin.setRawMode(false); console.log("MODE_CHANGED"); }
          });
          console.log("WAITING");
        } else start();
      `);
    }
    // 데몬은 실행 파일 이름으로 AI CLI를 감지한다 — automation-partial-undo.spec.ts처럼 에코 fixture를 claude로 띄운다.
    const claude = join(dir, "claude");
    if (cliOnly) await symlink(IYAGI_FIXTURE!, claude);
    const launch = async () => {
      const launched = await rpc(dir, "workload.launch", {
        request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: switching || race || overlap || broadcast || recovery === "lostCancel" ? process.execPath : IYAGI_FIXTURE,
        argv: switching || race || overlap || broadcast || recovery === "lostCancel" ? ["-e", terminal] : ["echo"], env_overrides: {}, mode: "shell", cols: 80, rows: 24, priority: 1,
        ...(restartShell ? { program: "/bin/sh", argv: recovery === "execShell"
          ? ["first.sh"] : ["-m", "-c", "/bin/sh first.sh; /bin/sh next.sh; :"] } : {}),
        // 같은 전경 그룹·줄 단위 모드에서 명령의 다음 단계만 REPL로 넘어간다.
        ...(recovery === "repl" ? { program: "/bin/sh",
          argv: ["-c", 'echo WAITING; while [ ! -f start ]; do sleep 0.05 </dev/null; done; "$1" repl.cjs; :', "sh", process.execPath] }
          : foreground ? { program: process.execPath, argv: ["repl.cjs"] } : {}),
        ...(manualCommand || recovery === "prompt" || recovery === "keyboardRepl" ? { program: "/bin/sh", argv: ["-i"] } : {}),
        // 입력한 글자(LINE)와 Enter로 확정된 줄(SENT)을 나눠 센다. 보호 모드는 출력이 한 번도 없던 터미널에 쓰지 않는다.
        ...(guarded ? { program: process.execPath, argv: ["-e", `console.log("READY");${terminal}`] } : {}),
        ...(cliOnly ? { program: "/bin/sh", argv: ["-c", `stty -icanon -echo; exec '${claude}' echo`] } : {}),
        policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
      });
      expect(launched.result?.state, JSON.stringify(launched.error)).toBe("RUNNING");
      session_id = launched.result.session_id;
      workloadId = launched.result.workload_id;
      // 감지를 기다린 뒤 규칙을 만든다 — 첫 틱부터 이 터미널이 대상이다.
      if (cliOnly) await expect.poll(async () => (await rpc(dir, "system.snapshot", {})).result.workloads
        .find((item: { workload_id: string }) => item.workload_id === workloadId)?.agent?.pid).toBeTruthy();
    };
    await launch();
    const original = session_id;
    const config = { base_url: `http://127.0.0.1:${address.port}/v1`, model: "local" };
    expect((await rpc(dir, "automation.ai.set", config)).error).toBeUndefined();
    const created = await rpc(dir, "automation.create", { spec: {
      name: "검토",
      ...(broadcast ? { target: { kind: "sessions", session_ids: [session_id] }, max_fires: 1 } : { target: { kind: "all" } }),
      ...(cliOnly ? { agents: [] } : {}),
      trigger: manualCommand || recovery === "escapeOutput"
        ? { kind: "output", phrase: "TRIGGER_AI" } : { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "기존 목표" }, submit: recovery !== "insertOnly", pause_on_user_input: true,
    } });
    expect(created.error).toBeUndefined();
    if (overlap) {
      const other = await rpc(dir, "automation.create", { spec: {
        ...created.result.rule.spec, name: "후속", writer: { goal: "두 번째 목표" },
      } });
      expect(other.error).toBeUndefined();
    }

    // 잠금을 공유하지 않는 편집기와, 브라우저의 사전 검사를 마친 실행 탭.
    if (!broadcast && !loseReply && !edit && !stop && !race) await page.addInitScript(() => Object.defineProperty(navigator, "locks", { value: undefined }));
    const runner = await context.newPage();
    const requests: AutomationRuleUpdate[] = [];
    const duplicates: string[] = [];
    let peerResult: string | undefined;
    const pauseResults: string[] = [];
    const prior = overlap ? (await rpc(dir, "automation.list", {})).result : null;
    const outcomes: string[] = [];
    for (const tab of [page, runner]) {
      if (switching || delivery) await isolateDisplayShell(tab);
      await prepare(tab);
      if (switching || delivery) await bindFocused(tab, original);
      // 잠금 공유가 안 되고 두 번째 탭의 상태 조회도 늦는 동안 서버가 최종 판정한다.
      await tab.exposeFunction("listRules", async () => prior && tab === page && !peerResult
        ? prior : (await rpc(dir, "automation.list", {})).result);
      await tab.exposeFunction("updateRule", async (params: AutomationRuleUpdate) => {
        if (tab === runner || broadcast) {
          requests.push(params);
          await gate;
        }
        if ((recovery === "typed" || recovery === "submitted") && params.action === "pause") {
          answer();
          const marker = recovery === "typed" ? "LINE[review-ok-1]" : "SENT[review-ok-1]";
          await expect.poll(() => matches(marker), { intervals: [5, 10, 10] }).toBeGreaterThan(0);
        }
        if (tab === runner && params.action === "apply_draft") {
          if (draftAction === "restartApplied" || draftAction === "restartUncertain") {
            const uncertain = draftAction === "restartUncertain";
            if (uncertain) {
              // Force the interval between successful PTY IO and a durable
              // acknowledgement without a production fault-injection hook.
              const lookup = await rpc(dir, "automation.update", {
                ...params, action: "draft_status", draft_text: undefined, draft_apply_key: "0".repeat(64),
              });
              expect(lookup.error?.code).toBe("INPUT_OUTCOME_UNKNOWN");
              const { DatabaseSync } = await import("node:sqlite");
              const db = new DatabaseSync(join(dir, "data", "draft-receipts.db"));
              try {
                db.exec("CREATE TRIGGER fail_ack BEFORE UPDATE ON receipts BEGIN SELECT RAISE(ABORT, 'lost ack'); END;");
              } finally {
                db.close();
              }
            }
            const reply = await rpc(dir, "automation.update", params);
            expect(reply.error?.code).toBe(uncertain ? "INPUT_OUTCOME_UNKNOWN" : undefined);
            await expect.poll(() => matches("LINE[edited-draft]")).toBe(1);
            expect(await matches("LINE[")).toBe(1);
            expect(await matches("SENT[")).toBe(0);
            daemon.kill("SIGKILL");
            await exit;
            daemon = start();
            exit = once(daemon, "exit");
            await expect.poll(async () => (await rpc(dir, "automation.list", {}).catch(() => null))?.result?.rules[0]?.rule_id)
              .toBe(params.rule_id);
            await launch();
            expect(session_id).not.toBe(original);
            return { error: { code: "DAEMON_UNAVAILABLE", message: "reply lost", retryable: true } };
          }
          if (draftAction === "missedApply" && requests.filter(p => p.action === "apply_draft").length === 1) {
            return { error: { code: "DAEMON_UNAVAILABLE", message: "not delivered", retryable: true } };
          }
          if (draftAction === "lostApply") {
            const replies = await Promise.all([
              rpc(dir, "automation.update", params), rpc(dir, "automation.update", params),
            ]);
            duplicates.push(...replies.map(r => r.error?.code ?? "accepted"));
            return { error: { code: "BUSY", message: "lost response", retryable: true } };
          }
        }
        const response = await rpc(dir, "automation.update", params);
        if (params.action === "pause" && tab === page) {
          pauseResults.push(response.error?.details?.reason_code ?? response.error?.code ?? "accepted");
        }
        if ((recovery === "late" || recovery === "lostCancel") && params.action === "pause" && !response.error) answer();
        // 데몬은 접수했지만, 실행한 탭은 중단이 끝날 때까지 그 응답을 받지 못한다.
        if (recovery === "unanswered" && requests.length === 1) await acknowledged;
        if (tab === runner) outcomes.push(response.error?.code ?? "accepted");
        if (overlap && tab === page) {
          peerResult = response.error?.details?.reason_code ?? "accepted";
        }
        if (loseReply && tab === runner && requests.length === 1 && !response.error) {
          // 실제 접수 후 AI 서버까지 도달한 것을 확인하고 브라우저로 가는 응답만 잃는다.
          await expect.poll(() => calls).toBe(1);
          return { error: { code: "BUSY", message: "rpc timed out", retryable: true } };
        }
        return response;
      });
    }
    async function connect(tab: PlaywrightTestArgs["page"]) {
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
    if (!promptChange) await connect(page);
    await connect(runner);
    if (broadcast) {
      release();
      const tabs = [page, runner];
      await runner.locator(".automation-rule").getByRole("button", { name: /^지금 보내기/ }).press("Enter");
      await expect.poll(() => calls).toBe(1);
      const trackInput = (tab: PlaywrightTestArgs["page"]) => tab.evaluate(() => {
        const client = window.__mockDaemon!.client;
        const input = client.sessionInput.bind(client);
        client.sessionInput = params => {
          performance.mark("tab-input");
          return input(params);
        };
      });
      // 두 창이 뒤에 있을 때의 OS 알림 요청만 계측한다. 탭 간 잠금·저장소는 실제 Chromium을 쓴다.
      for (const tab of tabs) {
        await trackInput(tab);
        await tab.evaluate(() => {
          Object.defineProperty(document, "hidden", { value: true, configurable: true });
          Object.defineProperty(window, "Notification", { configurable: true, value: class {
            static permission = "granted";
            constructor() { performance.mark("desktop-notice"); }
          } });
        });
      }
      const subscribers = await Promise.all(tabs.map(() => completionStream(dir)));
      answer();
      const batches = await Promise.all(subscribers.map(read => read()));
      expect(batches[0]).toEqual(batches[1]);
      expect(batches[0].filter(e => e.change === "fired")).toMatchObject([{ session_id, text: "review-ok-1" }]);
      // 데몬 제어 채널을 로컬 WebSocket으로 중계한다. 매 연결마다 같은 방송을 두 번 내린다.
      const relay = new WebSocketServer({ server: ai, path: "/replay" });
      relay.on("connection", socket => {
        for (const payload of [...batches[0], ...batches[0]]) {
          socket.send(JSON.stringify({ kind: "automation.changed", payload }));
        }
        socket.close();
      });
      const replay = (tab: PlaywrightTestArgs["page"]) => tab.evaluate(async url => {
        const { publishTransportStatus } = await import("/src/features/daemon/transportFeed.ts");
        const client = window.__mockDaemon!.client as unknown as { emit(event: unknown): void; flush(): void };
        return new Promise<number>((resolve, reject) => {
          const socket = new WebSocket(url);
          let ended = 0;
          socket.onopen = () => publishTransportStatus({ connected: true, generation: null });
          socket.onmessage = message => {
            const event = JSON.parse(message.data);
            if (event.payload.change === "ended") ended++;
            client.emit(event);
            client.flush();
          };
          socket.onerror = () => reject(new Error("WebSocket replay failed"));
          socket.onclose = () => {
            publishTransportStatus({ connected: false, generation: null });
            // The close invalidates in-flight reads. The backing daemon RPC
            // is still available, so model its reconnect before checking state.
            publishTransportStatus({ connected: true, generation: null });
            resolve(ended);
          };
        });
      }, `ws://127.0.0.1:${address.port}/replay`);
      expect(await Promise.all(tabs.map(replay))).toEqual([2, 2]);
      for (const tab of tabs) {
        await expect(tab.locator(".automation-status.status-ended")).toHaveText("끝남");
        await expect.poll(() => tab.evaluate(async () => {
          const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
          const { useNotificationStore } = await import("/src/features/notifications/notificationStore.ts");
          const { rules, history } = useAutomationStore.getState();
          return {
            state: rules[0]?.status,
            fires: rules[0]?.targets[0]?.fires,
            inputs: performance.getEntriesByName("tab-input").length,
            sent: history.filter(e => e.change === "fired").length,
            notices: useNotificationStore.getState().items.filter(item => item.kind === "automation").length,
          };
        })).toEqual({ state: "ended", fires: 1, inputs: 0, sent: 1, notices: 1 });
      }
      await expect.poll(() => matches("SENT[review-ok-1]")).toBe(1);
      expect(await matches("SENT[")).toBe(1);
      expect(await matches("LINE[review-ok-1]")).toBe(1);
      expect(calls).toBe(1);
      expect(requests).toHaveLength(1);
      // 두 탭에서 이미 큐에 넣은 알림까지 모두 끝난 뒤 센다.
      await page.evaluate(() => navigator.locks.request("iyagi.desktop-notices.v1", () => undefined));
      const counts = await Promise.all(tabs.map(tab => tab.evaluate(() =>
        performance.getEntriesByName("desktop-notice").length)));
      expect(counts.sort()).toEqual([0, 1]);
      // 같은 탭에서 지운 알림이 재연결이나 문서 복원 뒤 미확인 완료로 되살아나면 안 된다.
      await runner.evaluate(async () => {
        const { useNotificationStore } = await import("/src/features/notifications/notificationStore.ts");
        useNotificationStore.getState().clear();
      });
      const unread = () => runner.evaluate(async () => {
        const { useNotificationStore } = await import("/src/features/notifications/notificationStore.ts");
        return useNotificationStore.getState().items.filter(item => item.kind === "automation" && !item.acknowledged).length;
      });
      expect(await replay(runner)).toBe(2);
      expect(await unread()).toBe(0);
      await runner.reload();
      await returnToTerminal(runner);
      await expect(runner.getByTestId("new-tab-button")).toBeVisible();
      await connect(runner);
      await trackInput(runner);
      expect(await replay(runner)).toBe(2);
      relay.close();
      await expect(runner.locator(".automation-status.status-ended")).toHaveText("끝남");
      expect(await matches("SENT[")).toBe(1);
      expect(await matches("LINE[review-ok-1]")).toBe(1);
      expect(calls).toBe(1);
      expect(requests).toHaveLength(1);
      expect(await runner.evaluate(() => performance.getEntriesByName("tab-input").length)).toBe(0);
      expect(await unread()).toBe(0);
      return;
    }
    if (overlap) {
      if (recovery !== "lateRequest") release();
      const first = runner.locator(".automation-rule").filter({ hasText: "기존 목표" });
      const second = page.locator(".automation-rule").filter({ hasText: "두 번째 목표" });
      const fire = (card: typeof first) => card.getByRole("button", { name: /^지금 보내기/ });
      await page.getByRole("button", { name: "펼치기 · 검토", exact: true }).press("Enter");
      await page.getByRole("button", { name: "편집 · 검토" }).press("Enter");
      const draft = page.locator("#automation-goal");
      await draft.fill("보존할 사용자 편집");
      await expect(fire(second)).toBeEnabled();
      await fire(first).press("Enter");
      if (recovery === "lateRequest") {
        // 첫 탭의 잠금·목록 검사는 끝났지만 update 전송이 지연된다.
        // 후속 요청이 AI에서 돌아와 실행되고 세션 쿨다운까지 지나면 첫 요청을 전달한다.
        await expect.poll(() => requests.length).toBe(1);
        await fire(second).press("Enter");
        await expect.poll(() => peerResult).toBe("accepted");
        await expect.poll(() => calls).toBe(1);
        expect(prompts[0]).toContain("두 번째 목표");
        answer();
        await expect.poll(() => matches("SENT[review-ok-1]")).toBe(1);
        await runner.waitForTimeout(3200);
        release();
        await expect.poll(() => outcomes.length, { timeout: 15_000 }).toBe(2);
        await expect.poll(() => matches("SENT[review-ok-2]"), { timeout: 15_000 }).toBe(1);
        const snapshot = (await rpc(dir, "automation.list", {})).result;
        const sent = await matches("SENT[");
        expect(requests[0].expected_fire_generation).toBe("0");
        expect(requests[1].request_id).not.toBe(requests[0].request_id);
        expect(prompts[1]).toContain("기존 목표");
        expect({ outcomes, calls, sent }).toEqual({ outcomes: ["REVISION_CONFLICT", "accepted"], calls: 2, sent: 2 });
        expect(snapshot.history.filter((event: { change: string }) => event.change === "fired"))
          .toMatchObject([{ session_id, text: "review-ok-2" }, { session_id, text: "review-ok-1" }]);
        await expect(first.getByRole("alert")).toHaveCount(0);
        await expect(draft).toHaveValue("보존할 사용자 편집");
        return;
      }
      await expect.poll(() => calls).toBe(1);
      await fire(second).press("Enter");
      await expect.poll(() => peerResult).toBe("accepted");
      await expect(second.getByRole("alert")).toHaveCount(0);
      if (recovery === "ownerPause") {
        await first.getByRole("button", { name: /^멈춤/ }).press("Enter");
        await expect(first.getByRole("button", { name: /^재개/ })).toBeVisible();
      } else {
        answer();
      }
      const read = async () => (await rpc(dir, "automation.list", {})).result;
      await expect.poll(() => matches("SENT[review-ok-2]"), { timeout: 15_000 }).toBe(1);
      await expect.poll(async () => (await read()).rules.every((r: { targets: { in_flight?: boolean }[] }) =>
        !r.targets[0].in_flight)).toBe(true);
      const { rules, history } = await read();
      const queued = rules.find((r: { spec: { name: string } }) => r.spec.name === "후속");
      expect(queued.targets[0].manual_fire).toMatchObject({ status: "completed" });
      expect(queued.targets[0].fires).toBe(1);
      expect(history.filter((e: { change: string }) => e.change === "fired"))
        .toHaveLength(recovery === "owner" ? 2 : 1);
      expect(await matches("SENT[review-ok-1]")).toBe(recovery === "owner" ? 1 : 0);
      expect(calls).toBe(2);
      if (recovery === "ownerPause") {
        // 멈춘 첫 요청의 늦은 응답은 예약된 후속 입력을 다시 쓰거나 늘리지 않는다.
        answer();
        await runner.waitForTimeout(1100);
        expect(calls).toBe(2);
        expect(await matches("SENT[")).toBe(1);
      }
      await expect(draft).toHaveValue("보존할 사용자 편집");
      return;
    }
    const card = runner.locator(".automation-rule");
    const openRuleDetails = async (view: typeof card) => {
      const toggle = view.locator(".automation-rule-toggle");
      await expect(toggle).toBeVisible();
      if (await toggle.getAttribute("aria-expanded") === "false") await toggle.press("Enter");
    };
    // 멈춘 터미널의 사유는 그 행을 펼쳐야 보인다 — 조치가 필요한 행은 접는 단추 없이 처음부터 펼쳐져 있다.
    const openPausedTarget = async (view: typeof card) => {
      await openRuleDetails(view);
      const row = view.locator(".automation-target.phase-paused");
      await expect(row).toHaveCount(1);
      const toggle = row.locator("> .automation-collapse-toggle");
      if (await toggle.count() && await toggle.getAttribute("aria-expanded") === "false") await toggle.press("Enter");
    };
    const send = card.getByRole("button", { name: /^지금 보내기/ });
    await expect(card).toContainText("기존 목표", { timeout: 15_000 });
    const checkForeground = async () => {
      const current = async () => (await rpc(dir, "automation.list", {})).result;
      await expect.poll(async () => (await current()).rules[0].targets[0].in_flight).toBeFalsy();
      const snapshot = await current();
      const target = snapshot.rules[0].targets[0];
      const typed = (await matches("REPL_INPUT")) + (await matches("review-ok-1"));
      const sent = await matches("REPL_ACCEPTED");
      expect({ calls, typed, sent }).toEqual({ calls: 1, typed: 0, sent: 0 });
      expect(target).toMatchObject({ session_id: original, phase: "paused", fires: 0,
        reason_code: "ai-shell-changed", manual_fire: { request_id: requests[0].request_id, status: "cancelled" } });
      expect(JSON.stringify(snapshot)).not.toContain("review-ok-1");
      for (const view of [card, page.locator(".automation-rule")]) {
        await openPausedTarget(view);
        await expect(view.getByRole("alert")).toContainText("입력 모드");
        await expect(view.getByRole("button", { name: /^재개/ })).toBeEnabled();
      }
    };
    if (foreground) {
      const { writeFile } = await import("node:fs/promises");
      release();
      await expect.poll(() => matches("WAITING")).toBe(1);
      await send.press("Enter");
      await expect.poll(() => calls).toBe(1);
      if (recovery === "modeBeforeEnter") {
        answer();
        await expect.poll(() => matches("MODE_CHANGED")).toBe(1);
        const target = async () => (await rpc(dir, "automation.list", {})).result.rules[0].targets[0];
        await expect.poll(async () => (await target()).in_flight).toBeFalsy();
        expect(await target()).toMatchObject({ fires: 0, reason_code: "left-unsent" });
        expect(await matches("REPL_ACCEPTED")).toBe(0);
        await expect(card.getByRole("alert")).toContainText("터미널에서 입력 줄을 확인");
      } else {
        await writeFile(join(dir, "start"), "");
        await expect.poll(() => matches("REPL_READY")).toBeGreaterThan(0);
        answer();
        await checkForeground();
      }
      return;
    }
    if (restartShell) {
      const files = await import("node:fs/promises");
      release();
      const pid = async (name: string) => (await files.readFile(join(dir, name), "utf8")).trim();
      await expect.poll(() => pid("first.pid").catch(() => "")).toMatch(/^[1-9]\d*$/);
      const first = await pid("first.pid");
      await send.press("Enter");
      await expect.poll(() => calls).toBe(1);
      await files.writeFile(join(dir, "restart"), "");
      await expect.poll(() => matches("NEXT_READY")).toBe(1);
      const next = await pid("next.pid");
      expect(next === first).toBe(recovery === "execShell");
      answer();
      const current = async () => (await rpc(dir, "automation.list", {})).result;
      await expect.poll(async () => (await current()).rules[0].targets[0].in_flight).toBeFalsy();
      const snapshot = await current();
      const target = snapshot.rules[0].targets[0];
      const typed = await matches("review-ok-1");
      const sent = await matches("NEW_SENT[");
      expect({ calls, typed, sent }).toEqual({ calls: 1, typed: 0, sent: 0 });
      expect(target).toMatchObject({ session_id: original, phase: "paused", fires: 0,
        reason_code: "ai-shell-changed", manual_fire: { request_id: requests[0].request_id, status: "cancelled" } });
      expect(JSON.stringify(snapshot)).not.toContain("review-ok-1");
      for (const view of [card, page.locator(".automation-rule")]) {
        await openPausedTarget(view);
        await expect(view.getByRole("alert")).toContainText("셸");
        await expect(view).not.toContainText("AI가 다음 지시를 쓰는 중");
      }
      return;
    }
    if (switching) {
      const current = async () => (await rpc(dir, "automation.list", {})).result;
      const peer = page.locator(".automation-rule");
      const joinedBeforeAccept = recovery === "join";
      const writer = randomUUID();
      if (recovery === "reconnect") {
        const attach = { session_id: original, view_id: writer, access: "writer" };
        const first = await sessionControl(dir);
        const next = await sessionControl(dir);
        connections.push(first, next);
        await runner.exposeFunction("controlSession", first.request);
        await page.exposeFunction("controlSession", next.request);
        await controlInTab(runner, "session.attach", attach);
        release();
        await send.press("Enter");
        await expect.poll(() => outcomes[0], { intervals: [5, 10] }).toBe("accepted");
        // 작성 시작을 기다리지 않는다. 같은 view_id로 복원해도 새 연결의 epoch다.
        first.socket.destroy();
        await runner.close();
        await controlInTab(page, "session.attach", attach);
        answer();
        await expect.poll(async () => (await current()).rules[0].targets[0].manual_fire?.status).toBe("cancelled");
        await page.evaluate(p => window.__mockDaemon!.client.automationUpdate(p), requests[0]);
        const snapshot = await current();
        expect(snapshot.rules[0].targets[0]).toMatchObject({
          session_id: original, phase: "paused", fires: 0, reason_code: "ai-owner-changed",
          manual_fire: { request_id: requests[0].request_id, status: "cancelled" },
        });
        expect(JSON.stringify(snapshot)).not.toContain("review-ok-");
        expect(await matches("LINE[")).toBe(0);
        expect(await matches("SENT[")).toBe(0);
        await openPausedTarget(peer);
        await expect(peer.getByRole("alert")).toContainText("입력 권한이 바뀌어");
        await expect(peer.getByRole("button", { name: /^재개/ })).toBeEnabled();
        return;
      }
      const reader = randomUUID();
      if (takeover) {
        // 실행 탭이 쓰던 A 세션을 다른 탭은 아직 읽기만 한다.
        for (const [tab, view_id, access] of [[runner, writer, "writer"], [page, reader, "reader"]] as const) {
          const control = await sessionControl(dir);
          connections.push(control);
          await tab.exposeFunction("controlSession", control.request);
          await controlInTab(tab, "session.attach", { session_id: original, view_id, access });
        }
      }
      if (!joinedBeforeAccept) release();
      await send.press("Enter");
      await expect.poll(() => requests.length).toBe(1);
      if (!joinedBeforeAccept) {
        await expect.poll(() => calls).toBe(1);
        await expect(peer).toContainText("AI가 다음 지시를 쓰는 중");
      }
      const moving = takeover ? runner : page;
      await moving.bringToFront();
      await openRuleDetails(takeover ? card : peer);
      await (takeover ? card : peer).locator(".automation-target-name").click();
      if (endingSession) {
        if (recovery === "closing") {
          // 검토용 초안도 닫은 세션의 응답이면 알림에서 다시 보낼 수 없어야 한다.
          await page.evaluate(params => window.__mockDaemon!.client.automationUpdate(params), {
            rule_id: created.result.rule.rule_id, expected_rule_revision: created.result.rule.rule_revision,
            action: "pause_for_review",
          } satisfies AutomationRuleUpdate);
        }
        await page.exposeFunction("endWorkload", async (params: Parameters<DaemonClient["workloadCancel"]>[0]) => {
          const reply = await rpc(dir, "workload.cancel", params);
          if (reply.error) throw new Error(reply.error.message);
          return reply.result;
        });
        await page.evaluate(params => {
          const client = window.__mockDaemon!.client;
          client.workloadCancel = (window as unknown as { endWorkload: DaemonClient["workloadCancel"] }).endWorkload;
          return client.workloadCancel(params);
        }, { workload_id: workloadId, request_id: randomUUID(), force: true });
        if (recovery === "expired") {
          await expect.poll(async () => (await current()).rules[0].targets).toEqual([]);
          await expect.poll(() => disconnected).toBe(true);
        }
      }
      await launch();
      // STOPPING 중 응답도 확인하도록 종료 훅이나 HTTP 연결 해제를 기다리지 않는다.
      if (recovery === "closing") answer();
      expect(session_id).not.toBe(original);
      await moving.getByTestId("new-tab-button").click();
      await expect(moving.getByRole("tab").nth(1)).toHaveAttribute("aria-selected", "true");
      await moving.getByRole("button", { name: "새 터미널", exact: true }).click();
      await bindFocused(moving, session_id);
      if (takeover) {
        await page.bringToFront();
        if (recovery === "takeoverEnter") {
          answer();
          await expect.poll(async () => (await rpc(dir, "session.search", {
            session_id: original, query: "LINE[review-ok-1]",
          })).result.matches.length, { intervals: [5, 10] }).toBeGreaterThan(0);
        }
        await controlInTab(page, "session.take_control", {
          session_id: original, view_id: reader, expected_owner: writer,
        });
        if (recovery === "reattach") {
          // 같은 view_id로 돌아와도 이전 writer의 권한은 부활하지 않는다.
          await controlInTab(runner, "session.attach", { session_id: original, view_id: writer, access: "writer" });
        }
      }
      if (recovery === "retarget") {
        const rule = (await current()).rules[0];
        await page.evaluate(params => window.__mockDaemon!.client.automationUpdate(params), {
          rule_id: rule.rule_id, spec: { ...rule.spec, target: { kind: "sessions", session_ids: [session_id] } },
        });
      }
      release();
      await expect.poll(() => outcomes.length).toBe(1);
      expect(requests[0].expected_session_ids).toEqual([original]);
      if (joinedBeforeAccept) {
        expect(outcomes).toEqual(["REVISION_CONFLICT"]);
        await expect(card.getByRole("alert")).toContainText("전송 대상이 바뀌어 어느 터미널에도 입력하지 않았습니다");
        await expect(card.locator(".automation-target")).toHaveCount(2);
        await expect(send).toBeEnabled();
      }
      if (recovery !== "closing") answer();
      await expect.poll(async () => (await current()).rules[0].targets.every((t: { in_flight?: boolean }) => !t.in_flight)).toBe(true);
      // 대상이 교체되면 이전 세션은 목록에서 빠진다. 지연 응답 뒤 다음 엔진 틱까지 관찰한다.
      if (recovery === "retarget" || endingSession) await runner.waitForTimeout(1000);
      const snapshot = await current();
      const events = snapshot.history.filter((e: { change: string }) => e.change === "fired");
      expect(await matches("LINE[review-ok-")).toBe(0);
      expect(await matches("SENT[review-ok-")).toBe(0);
      expect(JSON.stringify(snapshot.rules[0].spec)).not.toContain("review-ok-");
      expect(snapshot.history.some((e: { session_id?: string; text?: string }) =>
        e.session_id === session_id && e.text?.includes("review-ok-"))).toBe(false);
      if (takeover) {
        const target = snapshot.rules[0].targets.find((t: { session_id: string }) => t.session_id === original);
        const sent = (await rpc(dir, "session.search", { session_id: original, query: "SENT[" })).result.matches.length;
        const typed = (await rpc(dir, "session.search", { session_id: original, query: "LINE[review-ok-" })).result.matches.length;
        const partial = recovery === "takeoverEnter";
        expect(await matches("LINE[")).toBe(0);
        expect(await matches("SENT[")).toBe(0);
        expect({ typed, sent, calls }).toEqual({ typed: partial ? 1 : 0, sent: 0, calls: 1 });
        expect(target).toMatchObject({ phase: "paused", fires: 0,
          reason_code: partial ? "left-unsent" : "ai-owner-changed" });
        expect(events).toHaveLength(0);
        if (!partial) {
          expect(target.manual_fire).toMatchObject({ request_id: requests[0].request_id, status: "cancelled" });
          expect(JSON.stringify(snapshot)).not.toContain("review-ok-1");
        }
        await runner.locator(".automation-button").click();
        for (const view of [card, peer]) {
          await openPausedTarget(view);
          await expect(view.getByRole("alert")).toContainText(partial ? "터미널에서 입력 줄을 확인" : "입력 권한이 바뀌어");
          await expect(view).not.toContainText("AI가 다음 지시를 쓰는 중");
        }
        return;
      }
      if (recovery === "switch") {
        expect(events).toMatchObject([{ session_id: original, text: "review-ok-1" }]);
        expect((await rpc(dir, "session.search", { session_id: original, query: "SENT[review-ok-1]" })).result.matches).toHaveLength(1);
      } else {
        expect(events).toHaveLength(0);
        expect((await rpc(dir, "session.search", { session_id: original, query: "review-ok-" })).result.matches).toHaveLength(0);
      }
      expect(calls).toBe(joinedBeforeAccept ? 0 : 1);
      if (endingSession) {
        expect(replyAttempted).toBe(true);
        expect(requests).toHaveLength(1);
        expect(snapshot.rules[0].targets).toMatchObject([{ session_id, fires: 0 }]);
        expect(JSON.stringify(snapshot)).not.toContain("review-ok-1");
        const stopped = snapshot.history.filter((e: { session_id?: string }) => e.session_id === original);
        expect(stopped).toMatchObject([{ change: "target_done", reason_code: "ai-session-ended" }]);
        await page.locator(".automation-button").click();
        for (const tab of [page, runner]) {
          // 기록을 별도 페이지로 읽는 데몬에서도 브라우저의 빈 모의 기록을 섞지 않는다.
          if (snapshot.history_revision) {
            await tab.exposeFunction("queryHistory", async (params: unknown) => {
              const reply = await rpc(dir, "automation.history_query", params);
              if (reply.error) throw new Error(reply.error.message);
              return reply.result;
            });
            await tab.evaluate(() => {
              const { queryHistory } = window as unknown as { queryHistory(query: unknown): Promise<unknown> };
              Object.assign(window.__mockDaemon!.client, { automationHistoryQuery: queryHistory });
            });
          }
          await tab.evaluate(payload => {
            const client = window.__mockDaemon!.client as unknown as { emit(event: unknown): void; flush(): void };
            client.emit({ kind: "automation.changed", payload });
            client.flush();
          }, stopped[0]);
          const rule = tab.locator(".automation-rule");
          await expect(rule).not.toContainText("AI가 다음 지시를 쓰는 중");
          await tab.locator(".automation-history-disclosure > summary").press("Enter");
          await expect(tab.locator(".automation-history-reason")).toContainText("대상 터미널이 종료되어 AI 작성을 중단했습니다");
          const notices = await tab.evaluate(async () => {
            const { useNotificationStore } = await import("/src/features/notifications/notificationStore.ts");
            return useNotificationStore.getState().items.filter(item => item.kind === "automation");
          });
          expect(notices).toMatchObject([{ sessionId: null, automationRuleId: created.result.rule.rule_id }]);
          expect(notices[0].draftText).toBeUndefined();
        }
      }
      if (joinedBeforeAccept) {
        // 새 목록을 확인한 뒤 다시 누른 별도 요청만 두 세션을 예약한다.
        await send.press("Enter");
        await expect.poll(() => requests.length).toBe(2);
        expect(requests[1].request_id).not.toBe(requests[0].request_id);
        expect(requests[1].expected_session_ids?.slice().sort()).toEqual([original, session_id].sort());
        await expect.poll(async () => (await current()).rules[0].targets.map((t: { fires: number }) => t.fires))
          .toEqual([1, 1]);
        expect(calls).toBe(2);
      }
      return;
    }
    if (promptChange) {
      release();
      // 실제 Chromium 입력 파이프라인의 바이트를 같은 writer 연결로 전달한다.
      const { socket, request } = await sessionControl(dir);
      try {
        const { epoch } = await request("session.attach", { session_id, view_id: randomUUID(), access: "writer" });
        let accepted = "";
        await page.exposeFunction("writeTerminal", async ({ input_id, data_b64 }: Parameters<DaemonClient["sessionInput"]>[0]) => {
          const result = await request("session.input", { session_id, epoch, input_id, data_b64 });
          if (manualCommand) accepted += Buffer.from(data_b64, "base64").toString();
          return result;
        });
        await page.evaluate(() => {
          const bridge = window as unknown as { writeTerminal: DaemonClient["sessionInput"] };
          window.__mockDaemon!.client.sessionInput = params => bridge.writeTerminal(params);
        });
        await page.locator(".terminal-view").first().click();
        if (recovery === "queuedSubmit") {
          await send.press("Enter");
          await expect.poll(() => outcomes[0], { intervals: [5, 10] }).toBe("accepted");
          await page.keyboard.insertText("manual");
          await page.keyboard.press("Enter");
          await expect.poll(() => matches("SENT[manual]")).toBe(1);
          answer();
          const current = async () => (await rpc(dir, "automation.list", {})).result.rules[0].targets[0];
          await expect.poll(async () => (await current()).phase).toBe("paused");
          const target = await current();
          expect(target).toMatchObject({ session_id, fires: 0, manual_fire: { request_id: requests[0].request_id } });
          expect(await matches("review-ok-")).toBe(0);
          expect(await matches("SENT[")).toBe(1);
          await connect(page);
          // 틱이 먼저 실행됐으면 이미 요청한 답만 검토용으로 남는다.
          for (const view of [page.locator(".automation-rule"), card]) {
            await openPausedTarget(view);
            if (calls === 0) {
              expect(target.reason_code).toBe("ai-input-changed");
              expect(target.manual_fire.status).toBe("cancelled");
              await expect(view.getByRole("alert")).toContainText("직접 입력");
            } else {
              expect(calls).toBe(1);
              await expect(view.getByRole("button", { name: /오래된 초안 검토/ })).toBeVisible();
            }
          }
          return;
        }
        if (manualCommand) {
          // 셸 내장 명령만 쓴다. 프롬프트와 전경 프로세스는 그대로다.
          await page.keyboard.insertText("printf 'TRIGGER_%s\\n' AI");
          await page.keyboard.press("Enter");
          await expect.poll(() => calls, { timeout: 10_000 }).toBe(1);
          await page.keyboard.insertText("printf 'manual-%s\\n' submitted");
          await page.keyboard.press("Enter");
          await expect.poll(() => matches("manual-submitted")).toBe(1);
          await page.keyboard.insertText("printf 'next-%s\\n' untouched");
          await expect.poll(() => accepted).toContain("untouched");
          answer();
          const current = async () => (await rpc(dir, "automation.list", {})).result;
          await expect.poll(async () => (await current()).rules[0].targets[0].in_flight).toBeFalsy();
          // 출력 안정화와 다음 판정을 모두 지난 뒤 재호출과 실제 PTY 실행을 확인한다.
          await runner.waitForTimeout(3200);
          const snapshot = await current();
          const target = snapshot.rules[0].targets[0];
          const typed = await matches("review-ok-");
          const executed = await matches("next-untouched");
          expect({ calls, typed, executed }).toEqual({ calls: 1, typed: 0, executed: 0 });
          expect(target).toMatchObject({ session_id, phase: "paused", fires: 0 });
          if (recovery !== "userInstruction") {
            expect(target.reason_code).toBe("ai-input-changed");
            expect(JSON.stringify(snapshot)).not.toContain("previous turn");
            // 사용자가 직접 Enter를 누를 때만 원래 입력한 줄이 실행된다.
            await page.keyboard.press("Enter");
            await expect.poll(() => matches("next-untouched")).toBe(1);
            expect(await matches("review-ok-")).toBe(0);
          }
          await connect(page);
          for (const view of [page.locator(".automation-rule"), card]) {
            await openPausedTarget(view);
            if (recovery === "userInstruction") {
              await expect(view.getByRole("status").filter({ hasText: "입력줄이 바뀌어" })).toBeVisible();
              await view.getByRole("button", { name: /오래된 초안 검토/ }).press("Enter");
              await expect(view.getByRole("note")).toContainText("review-ok-1");
            } else {
              await expect(view.getByRole("alert")).toContainText("직접 입력");
              await expect(view.getByRole("button", { name: /^재개/ })).toBeEnabled();
            }
          }
          return;
        }
        if (escape) {
          if (recovery === "escapeOutput") await page.keyboard.press("a");
          else await send.press("Enter");
          if (recovery === "queuedEscape") {
            // 요청을 접수한 직후, AI 서버 호출을 기다리지 않고 다른 탭에서 취소한다.
            await expect.poll(() => outcomes[0], { intervals: [5, 10] }).toBe("accepted");
          } else {
            await expect.poll(() => calls, { timeout: 10_000 }).toBe(1);
          }
          await page.keyboard.press("Escape");
          await expect.poll(() => matches("CANCEL_KEY")).toBe(1);
          answer();
          const current = async () => (await rpc(dir, "automation.list", {})).result;
          await expect.poll(async () => (await current()).rules[0].targets[0].in_flight).toBeFalsy();
          // 틱 이전에도 in_flight는 false다. 예약이 실제로 종결될 때까지 기다린다.
          if (recovery === "queuedEscape") {
            await expect.poll(async () => (await current()).rules[0].targets[0].manual_fire?.status).toBe("cancelled");
          }
          // 출력 안정화(1.5초)와 다음 틱이 지나도 같은 문구가 다시 발동하면 안 된다.
          if (recovery === "escapeOutput") await runner.waitForTimeout(3200);
          const snapshot = await current();
          const target = snapshot.rules[0].targets[0];
          const typed = await matches("LINE[review-ok-");
          const sent = await matches("SENT[review-ok-");
          if (recovery !== "queuedEscape") {
            expect(replyAttempted).toBe(true);
            expect(calls).toBe(1);
          }
          expect({ typed, sent }).toEqual({ typed: 0, sent: 0 });
          expect(target).toMatchObject({ session_id, phase: "paused", fires: 0, reason_code: "ai-input-cancelled" });
          if (recovery !== "escapeOutput") {
            expect(target.manual_fire).toMatchObject({ request_id: requests[0].request_id, status: "cancelled" });
          }
          expect(JSON.stringify(snapshot)).not.toContain("review-ok-");
          await connect(page);
          for (const view of [page.locator(".automation-rule"), card]) {
            await openRuleDetails(view);
            await expect(view.getByRole("alert")).toContainText("터미널에서 AI 작성을 취소");
            await expect(view.getByRole("button", { name: /^재개/ })).toBeEnabled();
          }
          if (recovery === "escape") {
            await card.getByRole("button", { name: /^재개/ }).press("Enter");
            await expect(send).toBeEnabled();
            await send.press("Enter");
            await expect.poll(() => matches("SENT[review-ok-2]")).toBe(1);
            expect(await matches("review-ok-1")).toBe(0);
            expect(calls).toBe(2);
          }
          return;
        }
        await send.press("Enter");
        await expect.poll(() => calls).toBe(1);
        if (recovery === "keyboardRepl") {
          await page.keyboard.insertText(`"${process.execPath}" repl.cjs`);
          await page.keyboard.press("Enter");
          await expect.poll(() => matches("REPL_READY")).toBeGreaterThan(0);
          answer();
          await connect(page);
          await checkForeground();
          return;
        }
        if (recovery === "prompt") {
          await page.keyboard.insertText("PS1='NEXT> '; printf 'new-%s\\n' prompt");
          await page.keyboard.press("Enter");
          await expect.poll(() => matches("new-prompt")).toBeGreaterThan(0);
          answer();
        } else {
          answer();
          await expect.poll(() => matches("LINE[review-ok-1]"), { intervals: [5, 10] }).toBeGreaterThan(0);
          await page.keyboard.press("Control+u");
          await page.keyboard.insertText("my-draft");
          await expect.poll(() => matches("LINE[my-draft]")).toBeGreaterThan(0);
        }
        const current = async () => (await rpc(dir, "automation.list", {})).result;
        await expect.poll(async () => (await current()).rules[0].targets[0].in_flight).toBeFalsy();
        const { rules, history } = await current();
        const target = rules[0].targets[0];
        expect(calls).toBe(1);
        expect(target.fires).toBe(0);
        expect(history.some((e: { change: string }) => e.change === "fired")).toBe(false);
        if (recovery === "prompt") {
          expect(await matches("review-ok-1")).toBe(0);
          expect(target).toMatchObject({ phase: "paused", reason_code: "cli-draft", draft_stale: true });
          expect(history.filter((e: { reason_code: string }) => e.reason_code === "cli-draft"))
            .toMatchObject([{ session_id, text: "review-ok-1" }]);
          await connect(page);
          for (const view of [page.locator(".automation-rule"), card]) {
            await expect(view.getByRole("status").filter({ hasText: "입력줄이 바뀌어" })).toBeVisible();
            await view.getByRole("button", { name: /오래된 초안 검토/ }).press("Enter");
            await expect(view.getByRole("note")).toContainText("review-ok-1");
          }
          expect(await matches("review-ok-1")).toBe(0);
        } else {
          expect(await matches("SENT[")).toBe(0);
          expect(target.reason_code).toBe("left-unsent");
          await expect(card.getByRole("alert")).toContainText("터미널에서 입력 줄을 확인");
        }
      } finally {
        socket.destroy();
      }
      return;
    }
    if (race) {
      if (recovery === "typed" || recovery === "late" || recovery === "submitted") {
        await openRuleDetails(page.locator(".automation-rule"));
        await openRuleDetails(card);
      }
      release();
      const peer = page.locator(".automation-rule");
      const current = async () => (await rpc(dir, "automation.list", {})).result;
      await send.press("Enter");
      await expect.poll(() => calls).toBe(1);
      await expect(peer).toContainText("AI가 다음 지시를 쓰는 중");
      if (delivery) {
        await runner.setViewportSize({ width: 390, height: 844 });
        await expect(runner.locator(".automation-run-bar")).toBeVisible();
        const submitted = recovery === "sendEnter";
        answer();
        await expect.poll(() => matches(submitted ? "SENT[review-ok-1]" : "LINE[review-ok-1]")).toBe(1);
        for (const tab of [runner, page]) {
          const banner = tab.locator(".automation-delivery");
          await expect(banner).toBeInViewport({ ratio: 1 });
          await expect(banner).toContainText(submitted ? "Enter 전송됨" : "Enter 미전송");
          await expect(banner).not.toContainText("review-ok-1");
          await expect(tab.locator(".automation-delivery-last")).toContainText(submitted ? "Enter 전송됨" : "Enter 미전송");
        }
        await runner.locator(".automation-delivery").getByRole("button", { name: "입력 결과 닫기" }).press("Enter");
        await expect(runner.locator("#automation-title")).toBeFocused();
        await page.locator(".automation-delivery").getByRole("button", { name: /^터미널 보기/ }).click();
        await expect(page.locator(".automation-page")).toHaveCount(0);
        expect((await current()).rules[0].targets[0]).toMatchObject({
          session_id: original, fires: 1, last_pty_submitted: submitted,
        });
        expect(await matches("SENT[")).toBe(submitted ? 1 : 0);
        expect(calls).toBe(1);
        return;
      }
      if (recovery === "manualOnly") {
        await openRuleDetails(peer);
        await openRuleDetails(card);
        const stale = await rpc(dir, "automation.update", {
          rule_id: created.result.rule.rule_id, action: "pause_for_review", expected_rule_revision: "outdated",
        });
        expect(stale.error?.code).toBe("REVISION_CONFLICT");
        expect((await current()).rules[0].status).toBe("active");
        await peer.getByRole("button", { name: /^자동 입력 끄기/ }).press("Enter");
        for (const view of [peer, card]) await expect(view).toContainText("자동 입력 꺼짐 · 검토용 초안 작성 중");
        answer();
      } else {
        const pause = peer.getByRole("button", { name: /^멈춤/ });
        await pause.press("Enter");
        if (recovery === "submitted") {
          // The completed send can advance execution_revision before the first
          // pause reaches the daemon. The page reads the rule again and pauses
          // again by itself: the last pause is accepted and nobody clicks twice.
          await expect.poll(() => pauseResults.at(-1)).toBe("accepted");
          expect(pauseResults.length).toBeGreaterThanOrEqual(1);
          expect(pauseResults.length).toBeLessThanOrEqual(3);
          await expect(peer).not.toContainText("실행 상태가 바뀌어");
        }
      }
      await expect.poll(async () => (await current()).rules[0].status).toBe("paused");
      await expect.poll(async () => (await current()).rules[0].targets[0].in_flight).toBeFalsy();
      await expect(card.getByRole("button", { name: /^재개/ })).toBeVisible();
      const snapshot = await current();
      const rule = snapshot.rules[0];
      const target = rule.targets[0];
      const submitted = recovery === "submitted" ? 1 : 0;
      expect(target.fires).toBe(submitted);
      expect(await matches("SENT[review-ok-1]")).toBe(submitted);
      expect(snapshot.history.filter((entry: { change: string }) => entry.change === "fired")).toHaveLength(submitted);
      if (recovery === "manualOnly") {
        expect(await matches("LINE[review-ok-1]")).toBe(0);
        expect(target).toMatchObject({ session_id: original, phase: "paused", reason_code: "cli-draft" });
        expect(target.last_pty_submitted).toBeUndefined();
        for (const tab of [runner, page]) await expect(tab.locator(".automation-delivery")).toHaveCount(0);
        expect(snapshot.history.filter((e: { reason_code: string }) => e.reason_code === "cli-draft")).toMatchObject([
          { session_id: original, text: draftAction === "risk" ? riskyLine : "review-ok-1" },
        ]);
        for (const view of [peer, card]) {
          await expect(view.getByRole("status").filter({ hasText: "초안 준비됨" })).toBeVisible();
          await expect(view).not.toContainText("AI 입력 완료");
          await expect(view.getByRole("button", { name: /초안 복사/ })).toBeVisible();
        }
        await runner.setViewportSize({ width: 390, height: 844 });
        const review = runner.getByRole("button", { name: "초안 검토로" });
        await review.press("Enter");
        const dialog = runner.getByRole("dialog", { name: /초안 검토/ });
        const editor = dialog.getByRole("textbox", { name: "적용할 내용" });
        await expect(editor).toBeFocused();
        if (draftAction === "risk") {
          const apply = dialog.getByRole("button", { name: "입력줄에 적용" });
          const warning = runner.getByRole("alertdialog", { name: /위험한 명령 확인/ });
          const cancel = warning.getByRole("button", { name: "취소하고 편집" });
          const confirm = warning.getByRole("button", { name: "위험을 확인하고 입력" });
          await expect(editor).toHaveValue(riskyLine);
          await apply.press("Enter");
          await expect(warning).toHaveAccessibleDescription(/디스크.*mkfs/);
          await expect(cancel).toBeFocused();
          await runner.keyboard.press("Escape");
          await expect(warning).toHaveCount(0);
          await expect(apply).toBeFocused();
          const edited = "git reset --hard HEAD && rm -rf ./fixture-sample";
          await editor.fill(edited);
          await apply.press("Enter");
          await expect(cancel).toBeFocused();
          await runner.keyboard.press("Enter");
          await expect(warning).toHaveCount(0);
          await expect(editor).toHaveValue(edited);
          await expect(apply).toBeFocused();
          const denied = await rpc(dir, "automation.update", {
            rule_id: rule.rule_id, expected_rule_revision: rule.rule_revision, action: "apply_draft",
            draft_id: target.draft_id, session_id: original, draft_text: edited,
          });
          expect(denied.error?.details?.reason_code).toBe("draft_confirmation_required");
          expect(await matches("LINE[")).toBe(0);
          expect(await matches("SENT[")).toBe(0);
          await runner.keyboard.press("Enter");
          await expect(warning).toHaveAccessibleDescription(/삭제.*커밋하지 않은.*git reset --hard.*rm -rf/);
          await expect(warning.locator("pre")).toHaveText(edited);
          await runner.keyboard.press("Tab");
          await expect(confirm).toBeFocused();
          await runner.keyboard.press("Tab");
          await expect(warning.locator("pre")).toBeFocused();
          await runner.keyboard.press("Shift+Tab");
          await expect(confirm).toBeFocused();
          await runner.keyboard.press("Enter");
          await expect(dialog.getByRole("status")).toContainText("Enter를 보내지 않았습니다");
          await expect.poll(() => matches("LINE[" + edited + "]")).toBe(1);
          expect(await matches("LINE[")).toBe(1);
          expect(await matches("SENT[")).toBe(0);
          expect((await current()).rules[0].status).toBe("paused");
          return;
        }
        await expect(editor).toHaveValue("review-ok-1");
        await editor.fill("abandoned");
        await editor.press("Escape");
        await expect(dialog).toHaveCount(0);
        await expect(review).toBeFocused();
        await review.press("Enter");
        await expect(editor).toHaveValue("review-ok-1");
        await editor.fill("line1\nline2");
        const insert = dialog.getByRole("button", { name: "입력줄에 적용" });
        await expect(insert).toBeDisabled();
        await editor.fill("edited-draft");
        await expect(dialog.getByText("review-ok-1", { exact: true })).toBeVisible();
        expect(await matches("LINE[edited-draft]")).toBe(0);
        await expect(insert).toBeInViewport({ ratio: 1 });
        if (draftAction === "restartApplied" || draftAction === "restartUncertain") {
          await insert.press("Enter");
          const check = dialog.getByRole("button", { name: "적용 기록만 확인" });
          await expect(check).toBeVisible({ timeout: 12000 });
          await expect(editor).toHaveValue("edited-draft");
          await expect(dialog.getByRole("button", { name: "같은 초안 적용 재시도" })).toHaveCount(0);
          await check.press("Enter");
          const uncertain = draftAction === "restartUncertain";
          await expect(dialog.getByRole("status")).toContainText(uncertain ? "재전송하지 않습니다" : "원래 터미널에 적용한 기록");
          await expect.poll(() => requests.filter(p => p.action === "draft_status").length).toBe(1);
          const lookup = requests.find(p => p.action === "draft_status")!;
          expect(lookup.draft_text).toBeUndefined();
          const attempts = requests.filter(p => p.action === "apply_draft");
          expect(attempts).toHaveLength(1);
          const originalRequest = attempts[0];
          for (let i = 0; i < 2; i++) {
            const replay = await rpc(dir, "automation.update", originalRequest);
            if (uncertain) expect(replay.error?.code).toBe("INPUT_OUTCOME_UNKNOWN");
            else expect(replay.result.rule.applied_draft_key).toBe(lookup.draft_apply_key);
          }
          for (const patch of [{ session_id }, { draft_text: "replacement" }]) {
            const swapped = await rpc(dir, "automation.update", { ...originalRequest, ...patch });
            expect(swapped.error?.code).toBe("REVISION_CONFLICT");
          }
          expect(await matches("LINE[")).toBe(0);
          expect(await matches("SENT[")).toBe(0);
          expect(calls).toBe(1);
          return;
        }
        if (draftAction === "lostApply" || draftAction === "missedApply") {
          const attempts = () => requests.filter(p => p.action === "apply_draft");
          const retry = dialog.getByRole("button", { name: "같은 초안 적용 재시도" });
          await insert.evaluate(button => { (button as HTMLElement).click(); (button as HTMLElement).click(); });
          if (draftAction === "missedApply") {
            await expect(retry).toBeVisible();
            await expect(editor).toHaveValue("edited-draft");
            await expect(editor).toHaveJSProperty("readOnly", true);
            expect(attempts()).toHaveLength(1);
            expect(await matches("LINE[")).toBe(0);
            await retry.press("Enter");
          }
          await expect(dialog.getByRole("status")).toContainText("Enter를 보내지 않았습니다");
          await expect(retry).toHaveCount(0);
          if (draftAction === "lostApply") {
            expect(attempts()).toHaveLength(1);
            expect(duplicates).toContain("accepted");
            expect(duplicates).toHaveLength(2);
            expect(duplicates.every(status => status === "accepted" || status === "BUSY")).toBe(true);
          } else {
            expect(attempts()).toHaveLength(2);
            expect(attempts()[1]).toEqual(attempts()[0]);
          }
          // Replay again after completion, then try to swap the edit on the same draft.
          const replay = await rpc(dir, "automation.update", attempts()[0]);
          expect(replay.result.rule.targets[0].reason_code).toBe("ai-draft-applied");
          const changed = await rpc(dir, "automation.update", { ...attempts()[0], draft_text: "other edit" });
          expect(changed.error?.code).toBe("REVISION_CONFLICT");
          await expect.poll(() => matches("LINE[edited-draft]")).toBe(1);
          expect(await matches("LINE[")).toBe(1);
          expect(await matches("SENT[")).toBe(0);
          expect(calls).toBe(1);
          return;
        }
        if (draftAction === "renew") {
          const ctl = await sessionControl(dir);
          connections.push(ctl);
          await page.exposeFunction("controlSession", ctl.request);
          await controlInTab(page, "session.attach", { session_id: original, view_id: randomUUID(), access: "writer" });
          await expect(insert).toBeDisabled();
          await expect(editor).toHaveValue("edited-draft");
          await expect(dialog.getByRole("status")).toContainText("바뀌어");
          const previous = {
            rule_id: rule.rule_id, expected_rule_revision: rule.rule_revision,
            draft_id: target.draft_id, session_id: original,
          };
          const rejected = await rpc(dir, "automation.update", {
            ...previous, action: "apply_draft", draft_text: "edited-draft",
          });
          expect(rejected.error?.code).toBe("REVISION_CONFLICT");
          expect(calls).toBe(1);
          const renew = dialog.getByRole("button", { name: "새 초안 요청" });
          await expect(renew).toHaveAccessibleDescription(/자동 입력은 꺼져/);
          await renew.press("Enter");
          await expect(dialog.getByRole("status")).toContainText("새 초안을 요청했습니다");
          await dialog.getByRole("button", { name: "닫기" }).press("Enter");
          await expect.poll(async () => (await current()).rules[0].targets[0].draft_preview).toBe("review-ok-2");
          const fresh = (await current()).rules[0];
          expect(fresh.status).toBe("paused");
          expect(fresh.targets[0].draft_id).not.toBe(target.draft_id);
          expect(fresh.targets[0].fires).toBe(0);
          const repeat = await rpc(dir, "automation.update", { ...previous, action: "regenerate" });
          expect(repeat.error?.code).toBe("REVISION_CONFLICT");
          expect(await matches("LINE[")).toBe(0);
          expect(await matches("SENT[")).toBe(0);
          await review.press("Enter");
          await expect(editor).toHaveValue("review-ok-2");
          // Even a live second PTY covered by the same all-sessions rule cannot use this token.
          await launch();
          expect(session_id).not.toBe(original);
          const wrongTarget = {
            ...previous, draft_id: fresh.targets[0].draft_id, session_id,
          };
          for (const change of [{ action: "regenerate" }, { action: "apply_draft", draft_text: "review-ok-2" }]) {
            const denied = await rpc(dir, "automation.update", { ...wrongTarget, ...change });
            expect(denied.error?.code).toBe("REVISION_CONFLICT");
          }
          const otherSession = session_id;
          session_id = original;
          await insert.press("Enter");
          await expect(dialog.getByRole("status")).toContainText("Enter를 보내지 않았습니다");
          await expect.poll(() => matches("LINE[review-ok-2]")).toBe(1);
          expect(await matches("LINE[edited-draft]")).toBe(0);
          expect(await matches("SENT[")).toBe(0);
          for (const query of ["LINE[", "SENT["]) {
            const other = await rpc(dir, "session.search", { session_id: otherSession, query });
            expect(other.result.matches).toHaveLength(0);
          }
          expect(calls).toBe(2);
          return;
        }
        if (draftAction === "discard") {
          await editor.press("Shift+Tab");
          await expect(insert).toBeFocused();
          await page.getByRole("button", { name: "초안 검토로" }).press("Enter");
          const other = page.getByRole("dialog", { name: /초안 검토/ });
          await other.getByRole("button", { name: "초안 버리기" }).press("Enter");
          await expect(other.getByRole("status")).toContainText("버렸습니다");
          await expect(insert).toBeDisabled();
          await expect(editor).toHaveValue("edited-draft");
          await expect(dialog.getByRole("status")).toContainText("바뀌어");
          await expect(dialog.getByRole("status")).toBeFocused();
          await runner.keyboard.press("Tab");
          await expect(editor).toBeFocused();
          expect((await current()).rules[0].targets[0].reason_code).toBe("ai-draft-discarded");
          expect(await matches("LINE[")).toBe(0);
          expect(await matches("SENT[")).toBe(0);
          return;
        }
        await insert.press("Enter");
        await expect(dialog.getByRole("status")).toContainText("Enter를 보내지 않았습니다");
        await expect.poll(() => matches("LINE[edited-draft]")).toBeGreaterThan(0);
        const replay = await rpc(dir, "automation.update", {
          rule_id: rule.rule_id, expected_rule_revision: rule.rule_revision, action: "apply_draft",
          draft_id: target.draft_id, session_id: original, draft_text: "edited-draft",
        });
        expect(replay.result.rule.targets[0].reason_code).toBe("ai-draft-applied");
        expect(await matches("LINE[edited-draft]")).toBe(1);
        expect(await matches("SENT[edited-draft]")).toBe(0);
        expect(await matches("LINE[abandoned]")).toBe(0);
        expect((await current()).rules[0].status).toBe("paused");
      } else if (recovery === "typed") {
        expect(target).toMatchObject({ phase: "paused", reason_code: "left-unsent" });
        for (const view of [peer, card]) {
          await expect(view.getByRole("alert").filter({ hasText: "Enter를 누르면 남은 글자도 전송됩니다" })).toBeVisible();
          await expect(view).not.toContainText("입력하지 않았습니다");
        }
        await card.getByRole("button", { name: /^재개/ }).press("Enter");
        await expect(send).toBeVisible();
        // 터미널의 3초 전송 간격을 넘긴 뒤에도 이전 글자에 새 지시를 덧붙일 수 없다.
        await runner.waitForTimeout(3200);
        await expect(send).toBeDisabled();
        await expect(peer.getByRole("button", { name: /^지금 보내기/ })).toBeDisabled();
        const retry = await rpc(dir, "automation.update", {
          rule_id: rule.rule_id, expected_rule_revision: rule.rule_revision,
          action: "fire_now", request_id: randomUUID(),
        });
        expect(retry.error?.code).toBe("INVALID_STATE");
        expect(await matches("SENT[review-ok-1review-ok-2]")).toBe(0);
      } else if (recovery === "late") {
        expect(await matches("LINE[review-ok-1]")).toBe(0);
        expect(JSON.stringify(snapshot.history)).not.toContain("review-ok-1");
        for (const view of [peer, card]) await expect(view).toContainText("AI 작성 취소됨");
      } else {
        for (const view of [peer, card]) {
          await expect(view).toContainText("AI 입력 완료");
          await expect(view).not.toContainText("AI 작성 취소됨");
        }
      }
      expect(calls).toBe(1);
      return;
    }
    if (stop) {
      release();
      const peer = page.locator(".automation-rule");
      const current = async () => (await rpc(dir, "automation.list", {})).result;
      await send.press("Enter");
      await expect.poll(() => calls).toBe(1);
      await expect(peer).toContainText("AI가 다음 지시를 쓰는 중");
      const cancellingTab = recovery === "headers" ? peer : card;
      await cancellingTab.getByRole("button", { name: /^멈춤/ }).press("Enter");
      // 공급자는 아직 답하지 않는다. 뒤늦은 응답만 무시하는 구현은 여기서 실패한다.
      await expect.poll(() => disconnected, { timeout: 2000 }).toBe(true);
      acknowledge();
      for (const view of [peer, card]) {
        await openRuleDetails(view);
        await view.locator('.automation-target .automation-collapse-toggle[aria-expanded="false"]').press("Enter");
        await expect(view.getByRole("status").filter({ hasText: "AI 작성 취소됨" })).toBeVisible();
        await expect(view).not.toContainText("AI가 다음 지시를 쓰는 중");
        await expect(view.getByRole("button", { name: /^재개/ })).toBeEnabled();
      }
      const paused = (await current()).rules[0];
      expect(paused.status).toBe("paused");
      expect(paused.targets[0].in_flight).toBeFalsy();
      expect(paused.targets[0].fires).toBe(0);
      expect(calls).toBe(1);
      await card.getByRole("button", { name: /^재개/ }).press("Enter");
      await expect(send).toBeEnabled();
      await send.press("Enter");
      await expect.poll(async () => (await current()).rules[0].targets[0].fires).toBe(1);
      answer();
      await expect(peer).toContainText("AI 입력 완료");
      await expect(peer).not.toContainText("AI 작성 취소됨");
      const events = (await current()).history.filter((event: { change: string }) => event.change === "fired");
      expect(events).toHaveLength(1);
      expect(events[0].text).toBe("review-ok-2");
      expect(calls).toBe(2);
      return;
    }
    if (edit) {
      release();
      const current = async () => (await rpc(dir, "automation.list", {})).result.rules[0];
      await send.press("Enter");
      await expect.poll(() => calls).toBe(1);
      await runner.getByRole("button", { name: "편집 · 검토" }).click();
      const draft = runner.locator("#automation-goal");
      await draft.fill("보존할 미저장 초안");
      await expandRuleCard(page);
      await page.getByRole("button", { name: "편집 · 검토" }).click();
      if (recovery !== "goal" && !guarded) await page.locator("#automation-name").fill("이름 수정");
      else await page.locator("#automation-goal").fill("최신 목표");
      await page.locator('.automation-form button[type="submit"]').click();
      await expect(page.locator("#automation-goal")).toHaveCount(0);
      const saved = await current();
      expect(saved.rule_revision).not.toBe(created.result.rule.rule_revision);
      await expect(draft).toHaveValue("보존할 미저장 초안");
      if (recovery !== "cancelPending") {
        answer();
        await expect.poll(async () => (await current()).targets[0].in_flight).toBeFalsy();
      }
      const notice = card.getByRole("alert").filter({ hasText: "이전 요청을 중단했습니다" });
      await expect(notice).toBeVisible();
      expect((await current()).targets[0]).toMatchObject({ fires: 0, phase: "paused", reason_code: "edit-review" });
      expect(calls).toBe(1);
      // 다른 탭에 남아 있던 이전 버전의 적용도 같은 잠금에서 거부한다.
      const stale = await page.evaluate(async params => {
        try {
          await window.__mockDaemon!.client.automationUpdate(params);
          return "accepted";
        } catch (error) {
          return (error as RpcClientError).code;
        }
      }, {
        rule_id: saved.rule_id, session_id: saved.targets[0].session_id,
        action: "recompose_edited" as const, expected_rule_revision: created.result.rule.rule_revision,
      });
      expect(stale).toBe("REVISION_CONFLICT");
      const apply = card.getByRole("button", { name: "다시 작성해 적용" });
      await expect(apply).toBeHidden();
      await card.getByText("최신 저장 목표 검토", { exact: true }).press("Enter");
      await expect(card.locator("details[open]")).toContainText(saved.spec.writer.goal);
      expect(calls).toBe(1);
      if (guarded) {
        // 폼 저장으로 보호 모드가 된 규칙이다. 다시 작성한 입력은 승인 전까지 PTY에 닿지 않는다.
        expect(saved.spec.protected).toBe(true);
        expect(await matches("READY")).toBe(1);
        const executions = async () => {
          const { rules, history } = (await rpc(dir, "automation.list", {})).result;
          return { calls, fires: rules[0].targets[0].fires,
            events: history.filter((event: { change: string }) => event.change === "fired").length,
            typed: await matches("LINE["), sent: await matches("SENT[") };
        };
        await expect(apply).toBeEnabled();
        await apply.press("Enter");
        await expect.poll(async () => (await current()).targets[0].pending_text).toBe("review-ok-2");
        const waiting = (await current()).targets[0];
        expect(waiting).toMatchObject({ phase: "paused", reason_code: "ai-approval", review_status: "pending" });
        expect(prompts[1]).toContain("최신 목표");
        expect(prompts[1]).not.toContain("보존할 미저장 초안");
        // 중단된 이전 답(review-ok-1)도, 승인 전인 새 입력도 터미널에 없다.
        const untouched = { calls: 2, fires: 0, events: 0, typed: 0, sent: 0 };
        expect(await executions()).toEqual(untouched);
        await expect(notice).toHaveCount(0);
        const approved = recovery === "protectedApprove";
        const decide = card.getByRole("button", { name: approved ? /^승인하고 전송/ : /^거절/ });
        await expect(decide).toBeEnabled();
        await decide.press("Enter");
        if (approved) {
          await expect.poll(() => matches("SENT[review-ok-2]")).toBe(1);
          await expect.poll(async () => (await current()).targets[0].fires).toBe(1);
          expect((await current()).targets[0]).toMatchObject({ fires: 1, last_pty_submitted: true });
        } else await expect.poll(async () => (await current()).targets[0].review_status).toBe("rejected");
        expect((await current()).targets[0].pending_text ?? null).toBeNull();
        await expect(card.getByRole("button", { name: /^승인하고 전송/ })).toHaveCount(0);
        expect(requests).toHaveLength(3);
        expect(requests[2]).toMatchObject({
          action: approved ? "approve" : "reject", review_id: waiting.review_id, session_id: waiting.session_id,
        });
        expect(outcomes).toEqual(["accepted", "accepted", "accepted"]);
        // 소비된 검토 ID로 승인이 다시 전달돼도(응답 유실 뒤 재전달, 거절 뒤 승인) 실행하지 않는다.
        const latest = await current();
        const again = await rpc(dir, "automation.update", {
          rule_id: latest.rule_id, action: "approve", session_id: waiting.session_id, review_id: waiting.review_id,
          expected_rule_revision: latest.rule_revision,
        });
        expect(again.error?.details?.reason_code).toBe("automation_review_missing");
        // 전송은 다음 엔진 틱(500ms)에 처리된다. 여러 틱이 지나도 추가 호출이나 전송이 없어야 한다.
        await new Promise(resolve => setTimeout(resolve, 1500));
        expect(await executions()).toEqual(approved ? { calls: 2, fires: 1, events: 1, typed: 1, sent: 1 } : untouched);
        await expect(draft).toHaveValue("보존할 미저장 초안");
        expect((await current()).spec).toEqual(saved.spec);
        return;
      }
      if (recovery !== "goal") {
        if (recovery === "cancelPending") {
          // 저장으로 취소된 호출도 공급자 응답을 기다리지 않고 정리된다.
          await expect.poll(() => disconnected).toBe(true);
          await expect.poll(async () => (await current()).targets[0].in_flight).toBeFalsy();
        }
        const cancel = card.getByRole("button", { name: "적용 취소" });
        await expect(cancel).toBeEnabled();
        await cancel.press("Enter");
        await expect(card).toContainText("적용 취소됨");
        answer();
        await expect.poll(async () => (await current()).targets[0].in_flight).toBeFalsy();
        expect((await current()).targets[0]).toMatchObject({ fires: 0, phase: "paused" });
        expect(calls).toBe(1);
      } else {
        await expect(apply).toBeEnabled();
        await apply.press("Enter");
        await expect.poll(async () => (await current()).targets[0].fires).toBe(1);
        expect(calls).toBe(2);
        expect(prompts[1]).toContain("최신 목표");
        expect(prompts[1]).not.toContain("보존할 미저장 초안");
        await expect(card).toContainText("AI 입력 완료");
      }
      await expect(notice).toHaveCount(0);
      await expect(draft).toHaveValue("보존할 미저장 초안");
      expect((await current()).spec).toEqual(saved.spec);
      expect(requests).toHaveLength(2);
      expect(requests[1]).toMatchObject({
        expected_rule_revision: saved.rule_revision, session_id: saved.targets[0].session_id,
        action: recovery === "goal" ? "recompose_edited" : "cancel_edited",
      });
      expect(outcomes).toEqual(["accepted", "accepted"]);
      return;
    }
    if (loseReply) {
      release();
      await send.press("Enter");
      await expect.poll(() => calls).toBe(1);
      const target = async () => (await rpc(dir, "automation.list", {})).result.rules[0].targets[0];
      const replay = () => page.evaluate(request => window.__mockDaemon!.client.automationUpdate(request), requests[0]);
      await replay();
      await expect.poll(async () => (await target()).in_flight).toBe(true);
      const check = card.getByRole("button", { name: "전송 없이 상태 확인" });
      await expect(card).toContainText("이전 요청을 처리 중입니다");
      await expect(send).toBeDisabled();
      const peer = page.locator(".automation-rule");
      await openRuleDetails(peer);
      await peer.getByRole("button", { name: "전송 없이 상태 확인" }).click();
      await expect(peer).toContainText("이전 요청을 처리 중입니다");
      await expect(peer.getByRole("button", { name: /^지금 보내기/ })).toBeDisabled();
      await check.click();
      expect(calls).toBe(1);
      const reopen = async () => {
        await runner.reload();
        await returnToTerminal(runner);
        await expect(runner.getByTestId("new-tab-button")).toBeVisible();
        await connect(runner);
        await expect(card).toContainText("기존 목표");
        await openRuleDetails(card);
      };
      if (recovery === "lostCancel") {
        // 접수 응답을 잃은 뒤 다른 탭에서 중단한다. 새로 열린 PTY도 이전 요청의 대상이 아니다.
        await launch();
        expect(session_id).not.toBe(original);
        await peer.getByRole("button", { name: /^멈춤/ }).press("Enter");
        await expect.poll(() => replyAttempted).toBe(true);
        await expect.poll(async () => (await target()).in_flight).toBeFalsy();
        await replay();
        await reopen();
        await expect.poll(async () => (await rpc(dir, "automation.list", {})).result.rules[0].targets.length).toBe(2);
        const { rules, history } = (await rpc(dir, "automation.list", {})).result;
        expect(rules[0].status).toBe("paused");
        expect(rules[0].targets).toMatchObject([
          { session_id: original, fires: 0, reason_code: "ai-cancelled" },
          { session_id, fires: 0 },
        ]);
        expect(rules[0].targets[1].manual_fire).toBeUndefined();
        for (const id of [original, session_id]) {
          for (const query of ["LINE[review-ok-", "SENT["]) {
            expect((await rpc(dir, "session.search", { session_id: id, query })).result.matches).toHaveLength(0);
          }
        }
        expect(history.some((e: { change: string }) => e.change === "fired")).toBe(false);
        expect(JSON.stringify(history)).not.toContain("review-ok-1");
        expect(calls).toBe(1);
        for (const view of [peer, card]) {
          await view.getByRole("button", { name: "전송 없이 상태 확인" }).press("Enter");
          await expect(view.getByRole("status").filter({ hasText: "이전 요청이 취소되어 입력하지 않았습니다" })).toBeVisible();
          await expect(view).not.toContainText("중복 실행될 수 있습니다");
        }
        expect(rules[0].targets[0].manual_fire).toMatchObject({ request_id: requests[0].request_id, status: "cancelled" });
        expect(calls).toBe(1);
        return;
      }
      await reopen();
      await expect(card).toContainText("이전 요청을 처리 중입니다");
      await expect(send).toBeDisabled();
      answer();
      await expect.poll(async () => (await target()).in_flight, { timeout: 15_000 }).toBeFalsy();
      // 공급자 연결이 끊기면 한 실행 안에서 데몬이 자동 재시도할 수 있다.
      // 이후 조회·동일 ID 재전달은 그 횟수를 늘리지 않아야 한다.
      const attempts = recovery === "failed" ? calls : 1;
      await reopen();
      await new Promise(resolve => setTimeout(resolve, 3200));
      await replay();
      await new Promise(resolve => setTimeout(resolve, 1100));
      const fires = recovery === "failed" ? 0 : 1;
      expect({ calls, fires: (await target()).fires }).toEqual({ calls: attempts, fires });
      const message = recovery === "failed" ? "이전 요청이 실패했습니다" : "이전 요청 처리가 완료됐습니다";
      await expect(card.getByRole("status").filter({ hasText: message })).toBeVisible();
      await expect(send).toBeDisabled();
      await check.press("Enter");
      await expect(card).toContainText(message);
      await expect(send).toBeDisabled();
      expect(requests).toHaveLength(1);
      expect(calls).toBe(attempts);
      await card.getByRole("button", { name: "안내 닫기" }).click();
      await expect(card).not.toContainText(message);
      expect(calls).toBe(attempts);
      if (recovery === "failed") return;
      await send.press("Enter");
      await expect.poll(async () => (await target()).fires).toBe(2);
      expect(calls).toBe(2);
      expect(requests[1].request_id).not.toBe(requests[0].request_id);
      return;
    }
    const search = runner.getByRole("searchbox", { name: /규칙 이름/ });
    const draft = runner.locator("#automation-goal");
    // 실행 탭이 고친 목표. 검색어 "기존 목표"에 걸리고, 다른 탭이 저장할 "새 목표"와는 다르다.
    const ownGoal = "기존 목표 보완";
    let ownRule = created.result.rule;
    if (recovery === "review" || recovery === "cancel") {
      await openRuleDetails(card);
      await runner.getByRole("button", { name: "편집 · 검토" }).click();
      await draft.fill(ownGoal);
      // 저장하지 않은 목표로는 즉시 보낼 수 없다. 이 장치는 그대로 두고 같은 목표를 데몬에 먼저 저장한다.
      await expect(send).toBeDisabled();
      await expect(send).toHaveAccessibleDescription(/저장하거나 편집을 취소/);
      const own = await rpc(dir, "automation.update", {
        rule_id: ownRule.rule_id, spec: { ...ownRule.spec, writer: { ...ownRule.spec.writer, goal: ownGoal } },
      });
      expect(own.error).toBeUndefined();
      ownRule = own.result.rule;
      await expect(send).toBeEnabled({ timeout: 15_000 });
      // 다른 탭도 이 목표를 읽은 뒤에 편집을 연다 — 아니면 그 탭의 저장이 편집 충돌로 거절된다.
      await expect(page.locator(".automation-rule")).toContainText(ownGoal, { timeout: 15_000 });
      await search.fill("기존 목표");
    }
    await openRuleDetails(page.locator(".automation-rule"));
    await page.getByRole("button", { name: "편집 · 검토" }).click();
    const goal = page.locator("#automation-goal");
    await goal.fill("새 목표");
    await expect(goal).toHaveValue("새 목표");
    await send.press("Enter");
    await expect.poll(() => requests.length).toBe(1);
    await page.locator('.automation-form button[type="submit"]').click();
    await expect(goal).toHaveCount(0);
    const saved = (await rpc(dir, "automation.list", {})).result.rules[0];
    expect(saved.spec.writer.goal).toBe("새 목표");
    release();
    if (recovery === "review" || recovery === "cancel") {
      // 편집 폼의 목표가 다시 저장본과 달라졌다. 저장하지 않은 목표를 막는 같은 장치가 자동 재시도도 막으므로,
      // 검색에서 빠진 충돌은 안내로 남고 사용자가 최신 규칙을 보거나 재시도를 취소해 정리한다.
      const conflict = runner.locator(".automation-side [role=alert]");
      await expect(conflict).toHaveText(/변경되어 실행하지 않았습니다.*검색 결과에 없습니다/);
      expect(outcomes).toEqual(["REVISION_CONFLICT"]);
      expect(saved.rule_revision).not.toBe(ownRule.rule_revision);
      expect(requests.map(r => r.expected_rule_revision)).toEqual([ownRule.rule_revision]);
      await expect(card).toHaveCount(0);
      await expect(draft).toHaveValue(ownGoal);
      await expect(search).toHaveValue("기존 목표");
      if (recovery === "cancel") {
        await runner.getByRole("button", { name: "재시도 취소" }).press("Enter");
        await expect(search).toBeFocused();
        await expect(search).toHaveValue("기존 목표");
        await expect(card).toHaveCount(0);
        await expect(conflict).toHaveCount(0);
      } else {
        await runner.getByRole("button", { name: "검색을 지우고 최신 규칙 보기" }).press("Enter");
        await expect(search).toHaveValue("");
        await expect(card).toBeFocused();
        await expect(card).toHaveAccessibleDescription(/변경되어 실행하지 않았습니다/);
        await expect(card).toContainText("새 목표");
        // 최신 목표는 이 탭이 저장한 적 없는 목표다. 편집을 저장하거나 취소하기 전에는 다시 보낼 수 없다.
        await expect(send).toBeDisabled();
        await expect(send).toHaveAccessibleDescription(/저장하거나 편집을 취소/);
      }
      await expect(draft).toHaveValue(ownGoal);
      expect(requests).toHaveLength(1);
      expect(calls).toBe(0);
      return;
    }
    await expect.poll(() => outcomes.length).toBe(2);
    expect(outcomes).toEqual(["REVISION_CONFLICT", "accepted"]);
    await expect.poll(() => calls, { timeout: 15_000 }).toBe(1);
    expect(saved.rule_revision).not.toBe(created.result.rule.rule_revision);
    expect(requests.map(r => r.expected_rule_revision)).toEqual([created.result.rule.rule_revision, saved.rule_revision]);
    expect(requests[0].request_id).not.toBe(requests[1].request_id);
    await expect(card).toContainText("새 목표");
    await expect(card.getByRole("alert")).toHaveCount(0);

    if (recovery === "restart") {
      const sent = requests[1];
      expect(sent.request_id).toBeTruthy();
      const target = async () => (await rpc(dir, "automation.list", {})).result.rules[0].targets[0];
      await expect.poll(async () => (await target()).fires).toBe(1);
      const previous = await target();
      daemon.kill("SIGKILL");
      await exit;
      daemon = start();
      exit = once(daemon, "exit");
      await expect.poll(async () => (await rpc(dir, "automation.list", {}).catch(() => null))?.result?.rules[0]?.rule_id)
        .toBe(sent.rule_id);
      await launch();
      await expect.poll(async () => (await target())?.fires).toBe(0);
      expect((await target()).session_id).not.toBe(previous.session_id);
      const latest = (await rpc(dir, "automation.list", {})).result.rules[0].rule_revision;
      expect(latest).not.toBe(sent.expected_rule_revision);
      const replay = (request: AutomationRuleUpdate) => page.evaluate(async params => {
        try {
          await window.__mockDaemon!.client.automationUpdate(params);
          return "accepted";
        } catch (error) {
          return (error as RpcClientError).code;
        }
      }, request);
      expect(await replay(sent)).toBe("REVISION_CONFLICT");
      const current = { ...sent, expected_rule_revision: latest };
      const result = await replay(current);
      // fire_now는 다음 틱에서 실행된다. 새 터미널까지 확인해야 요청 거절 여부를 검증할 수 있다.
      await new Promise(resolve => setTimeout(resolve, 1500));
      expect({ result, calls, fires: (await target()).fires }).toEqual({ result: "REQUEST_CONFLICT", calls: 1, fires: 0 });
      expect(await replay({ ...current, request_id: randomUUID(), expected_session_ids: [(await target()).session_id] }))
        .toBe("accepted");
      await expect.poll(async () => (await target()).fires).toBe(1);
      expect(calls).toBe(2);
    }
    if (recovery === "review") {
      const executions = async () => {
        const { rules, history } = (await rpc(dir, "automation.list", {})).result;
        return { calls, fires: rules[0].targets[0].fires,
          events: history.filter((event: { change: string }) => event.change === "fired").length };
      };
      const once = { calls: 1, fires: 1, events: 1 };
      await expect.poll(executions).toEqual(once);
      // 응답 유실 후 다른 연결에서 같은 요청을 그대로 재전달한다. 첫 실행은 이미 끝났다.
      expect(requests[1].request_id).toBeTruthy();
      expect(requests[1].request_id).not.toBe(requests[0].request_id);
      // 짧은 중복은 터미널의 3초 간격 제한에도 막힌다. 그 이후의 재전달을 검증한다.
      await new Promise(resolve => setTimeout(resolve, 3200));
      await page.evaluate(request => window.__mockDaemon!.client.automationUpdate(request), requests[1]);
      // 즉시 실행은 다음 엔진 틱(500ms)에 처리된다. 여러 틱이 지나도 추가 호출이나 전송이 없어야 한다.
      await new Promise(resolve => setTimeout(resolve, 1500));
      expect(await executions()).toEqual(once);
    }
  } finally {
    answer();
    release();
    for (const connection of connections) connection.socket.destroy();
    daemon.kill();
    await exit;
    ai.close();
    await rm(dir, { recursive: true, force: true });
  }
}

for (const decision of ["resume", "cancel", "remote-resume"] as const) {
  test(`터미널 포커스 전환 시 늦은 응답을 폐기하고 수동 입력줄을 보존한다 (${decision})`, async ({ page, context }) => {
    test.skip(!process.env.IYAGI_TEST_DAEMON, "requires the real daemon");
    const dir = await mkdtemp(join(tmpdir(), "iyagi-focus-"));
    const daemon = startTestDaemon(dir);
    const exited = once(daemon, "exit");
    let answer!: () => void;
    const gate = new Promise<void>(resolve => { answer = resolve; });
    let calls = 0;
    let replied = false;
    const ai = createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain */ }
      calls++;
      await gate;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "printf 'FOCUS_%s\\n' LATE" } }] }));
      replied = true;
    });
    const call = async (method: string, params: unknown = {}) => {
      const { result, error } = await rpc(dir, method, params);
      if (error) throw new Error(method + " " + error.code);
      return result;
    };
    let connection: Awaited<ReturnType<typeof sessionControl>> | undefined;
    try {
      ai.listen(0, "127.0.0.1");
      await once(ai, "listening");
      const address = ai.address();
      if (!address || typeof address === "string") throw new Error("missing local endpoint");
      await expect.poll(async () => (await call("automation.list").catch(() => null))?.rules).toEqual([]);
      const launch = () => call("workload.launch", {
        request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: "/bin/sh", argv: ["-i"],
        env_overrides: { ENV: "/dev/null", HISTFILE: "/dev/null", PS1: "LOCAL> " },
        mode: "shell", cols: 80, rows: 24, priority: 1,
        policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
      });
      const { session_id } = await launch();
      const other = await launch();
      const config = { base_url: "http://127.0.0.1:" + address.port + "/v1", model: "local" };
      await call("automation.ai.set", config);
      const matches = async (query: string) => (await call("session.search", { session_id, query })).matches.length;
      await expect.poll(() => matches("LOCAL>")).toBeGreaterThan(0);
      await prepare(page);
      await bindFocused(page, session_id);
      connection = await sessionControl(dir);
      const { request } = connection;
      const { epoch } = await request("session.attach", { session_id, view_id: randomUUID(), access: "writer" });
      const input = (data: string) => request("session.input", {
        session_id, epoch, input_id: randomUUID(), data_b64: Buffer.from(data).toString("base64"),
      });
      await request("session.focus", { session_id });
      // 전환 과정에서 일시적으로 포커스가 비어도 보고 순서와 writer 연결은 유지한다.
      let reports = Promise.resolve();
      let switched = false;
      await page.exposeFunction("reportPtyFocus", (id: string | null) => {
        reports = reports.then(async () => {
          const next = id && id !== session_id ? other.session_id : id;
          await request("session.focus", { session_id: next });
          if (next === other.session_id) switched = true;
        });
        return reports;
      });
      await page.exposeFunction("readFocusedRules", () => call("automation.list"));
      await page.exposeFunction("decideFocus", async (params: AutomationRuleUpdate) =>
        (await call("automation.update", params)).rule);
      await page.evaluate(async config => {
        const client = window.__mockDaemon!.client;
        const bridge = window as unknown as {
          reportPtyFocus(id: string | null): Promise<void>;
          readFocusedRules: DaemonClient["automationList"];
          decideFocus: DaemonClient["automationUpdate"];
        };
        await client.automationAiSet(config);
        client.automationList = bridge.readFocusedRules;
        client.automationUpdate = bridge.decideFocus;
        const focus = client.sessionFocus.bind(client);
        client.sessionFocus = async params => {
          await bridge.reportPtyFocus(params.session_id ?? null);
          return focus(params);
        };
      }, config);
      const { rule } = await call("automation.create", { spec: {
        name: "Focus", target: { kind: "sessions", session_ids: [session_id] },
        trigger: { kind: "idle", quiet_ms: 300000 }, text: "", writer: { goal: "review" },
        submit: true, pause_on_user_input: true,
      } });
      const current = async () => (await call("automation.list")).rules[0].targets[0];
      await call("automation.update", {
        rule_id: rule.rule_id, action: "fire_now", request_id: randomUUID(),
        expected_rule_revision: rule.rule_revision, expected_session_ids: [session_id],
        expected_fire_generation: rule.fire_generation ?? "0",
      });
      await expect.poll(() => calls, { timeout: 10000 }).toBe(1);
      await request("session.focus", { session_id });
      expect((await current()).reason_code).toBe("ai-writing");
      const darwin = await page.evaluate(async () =>
        (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
      await page.locator(".terminal-view").first().click();
      await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
      await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
      await expect.poll(() => switched).toBe(true);
      await expect.poll(async () => (await current()).reason_code).toBe("ai-focus-changed");
      await reports;
      await input("printf 'MANUAL_%s\\n' KEPT");
      answer();
      await expect.poll(() => replied).toBe(true);
      await page.locator(".automation-button").click();
      const card = page.locator(".automation-rule");
      // 규칙 카드는 한 줄로 접혀 있다 — 터미널별 경고와 재개·취소 단추는 펼쳐야 보인다.
      await expandRuleCard(card);
      await expect(card.getByRole("alert").filter({ hasText: "다른 터미널" })).toBeVisible();
      const phase = card.locator(".automation-target .automation-phase");
      const resume = card.getByRole("button", { name: /^재개 · 다음 조건부터/ });
      const cancel = card.getByRole("button", { name: /^이번 실행 취소/ });
      for (const button of [resume, cancel]) {
        await expect(button).toHaveAccessibleDescription(/다른 터미널.*입력줄/);
      }
      const action = decision === "resume" ? resume : cancel;
      const peer = decision === "remote-resume" ? null
        : await openControlTab(await context.newPage(), dir, session_id, address.port);
      if (peer) await expandRuleCard(peer.card); // 다른 탭의 카드도 접힌 채로 열린다.
      if (peer) await expect(peer.card.getByRole("button", { name: /^이번 실행 취소/ })).toBeEnabled();
      if (peer) await page.bringToFront();
      await action.focus();
      await expect(action).toBeFocused();
      if (decision === "remote-resume") {
        // 취소 버튼에 초점이 있는 동안 다른 제어 연결에서 먼저 재개한다.
        await call("automation.update", {
          rule_id: rule.rule_id, session_id, expected_rule_revision: rule.rule_revision,
          review_id: (await current()).review_id, action: "resume_interrupted",
        });
        await page.evaluate(async () => {
          const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
          await useAutomationStore.getState().refresh(window.__mockDaemon!.client);
        });
      } else {
        await page.keyboard.press(decision === "resume" ? "Enter" : "Space");
      }
      await expect.poll(current).toMatchObject(decision === "cancel"
        ? { phase: "paused", reason_code: "ai-turn-cancelled", fires: 0 } : { phase: "watching", fires: 0 });
      await expect(action).toHaveCount(0);
      await expect(phase).toBeFocused();
      await expect(phase).toHaveAttribute("aria-live", "polite");
      await expect(phase).toHaveAttribute("aria-atomic", "true");
      await expect(phase).toHaveAccessibleName(decision === "cancel" ? /이번 실행을 취소했습니다/ : /감시 중/);
      await expect(phase).toHaveAccessibleDescription("");
      if (peer) {
        await expect.poll(() => peer.signals).toContainEqual([rule.rule_id]);
        await expect(peer.card.getByRole("button", { name: /^이번 실행 취소/ })).toHaveCount(0);
        await expect(peer.card.locator(".automation-target .automation-phase"))
          .toHaveAccessibleName(decision === "cancel" ? /이번 실행을 취소했습니다/ : /감시 중/);
        expect(peer.replies).toEqual([]);
      }
      await reports;
      expect(await matches("MANUAL_KEPT")).toBe(0);
      expect(await matches("FOCUS_")).toBe(0);
      await input("\r");
      await expect.poll(() => matches("MANUAL_KEPT")).toBe(1);
      expect(await matches("FOCUS_")).toBe(0);
      expect(calls).toBe(1);
    } finally {
      answer();
      connection?.socket.destroy();
      daemon.kill();
      await exited;
      ai.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("두 탭의 재개가 교차하면 뒤늦은 요청을 거부하고 새 중단과 폼 입력을 보존한다", async ({ page, context }) => {
  test.skip(!process.env.IYAGI_TEST_DAEMON, "requires the real daemon");
  const dir = await mkdtemp(join(tmpdir(), "iyagi-tabs-"));
  const daemon = startTestDaemon(dir);
  const exited = once(daemon, "exit");
  let deliver!: () => void;
  const gate = new Promise<void>(resolve => { deliver = resolve; });
  try {
    await expect.poll(async () => (await rpc(dir, "automation.list", {}).catch(() => null))?.result.rules).toEqual([]);
    const { session_id } = (await rpc(dir, "workload.launch", {
      request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: "/bin/sh", argv: ["-i"],
      env_overrides: { ENV: "/dev/null", HISTFILE: "/dev/null" },
      mode: "shell", cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
    })).result;
    await rpc(dir, "automation.ai.set", { base_url: "http://127.0.0.1:11434/v1", model: "local" });
    const { rule } = (await rpc(dir, "automation.create", { spec: {
      name: "Sync", target: { kind: "sessions", session_ids: [session_id] },
      trigger: { kind: "idle", quiet_ms: 300000 }, text: "", writer: { goal: "review" },
      submit: true, pause_on_user_input: true,
    } })).result;
    const current = async () => (await rpc(dir, "automation.list", {})).result.rules[0];
    const first = (await rpc(dir, "automation.update", { rule_id: rule.rule_id, action: "pause" })).result.rule;
    expect(first.execution_revision).toBeTruthy();
    const a = await openControlTab(page, dir, session_id, 11434);
    const other = await context.newPage();
    let queued: AutomationRuleUpdate | undefined;
    const b = await openControlTab(other, dir, session_id, 11434, async params => {
      queued = params;
      await gate;
    });
    const resume = (tab: typeof a) => tab.card.locator(".automation-rule-actions").getByText("재개", { exact: true });
    const pause = (tab: typeof a) => tab.card.locator(".automation-rule-actions").getByText("멈춤", { exact: true });
    await resume(b).press("Enter");
    await expect.poll(() => queued?.expected_execution_revision).toBe(first.execution_revision);
    const draft = other.locator("#automation-text, #automation-goal").first();
    await draft.fill("private unsaved input");
    await resume(a).press("Enter");
    await expect.poll(() => b.signals).toContainEqual([rule.rule_id]);
    await expect(pause(b)).toBeVisible();
    await expect(resume(b)).toHaveCount(0);
    await expect(draft).toHaveValue("private unsaved input");
    await pause(a).press("Enter");
    await expect(resume(b)).toBeVisible();
    const second = await current();
    expect(second.status).toBe("paused");
    expect(second.execution_revision).not.toBe(first.execution_revision);
    expect(second.rule_revision).toBe(first.rule_revision);
    deliver();
    await expect.poll(() => b.replies).toEqual([{ action: "resume", error: "automation_execution_changed" }]);
    await expect(resume(b)).toBeEnabled();
    await expect(b.card.getByRole("alert").filter({ hasText: "실행 상태가 바뀌어" })).toBeVisible();
    await expect(draft).toHaveValue("private unsaved input");
    expect(await current()).toMatchObject({ status: "paused", execution_revision: second.execution_revision });
    expect(a.replies.map(reply => reply.action)).toEqual(["resume", "pause"]);
    expect(b.signals.every(data => JSON.stringify(data) === JSON.stringify([rule.rule_id]))).toBe(true);
  } finally {
    deliver();
    daemon.kill();
    await exited;
    await rm(dir, { recursive: true, force: true });
  }
});

// 이전 연결의 목록과 승인 응답을 모두 붙잡는다. 데몬과 PTY는 계속 실행한다.
async function disconnectDuringRead(page: PlaywrightTestArgs["page"]) {
  return page.evaluateHandle(async () => {
    const { useAutomationStore, pollAutomation } = await import("/src/features/automation/automationStore.ts");
    const { publishTransportStatus } = await import("/src/features/daemon/transportFeed.ts");
    const client = window.__mockDaemon!.client;
    const list = client.automationList.bind(client);
    const update = client.automationUpdate.bind(client);
    let release!: () => void, captured!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const snapshot = new Promise<void>(resolve => { captured = resolve; });
    client.automationList = async () => {
      client.automationList = list;
      const result = await list();
      captured();
      await gate;
      return result;
    };
    let decision: AutomationRuleUpdate | undefined;
    client.automationUpdate = async params => {
      decision = params;
      const response = update(params);
      publishTransportStatus({ connected: false, generation: 2 });
      const result = await response;
      await gate;
      return result;
    };
    pollAutomation(client);
    await snapshot;
    publishTransportStatus({ connected: false, generation: 1 });
    return {
      reconnect(generation: number) {
        return new Promise(resolve => {
          const unsubscribe = useAutomationStore.subscribe((state, previous) => {
            if (!previous.reviewSyncRequired || state.reviewSyncRequired) return;
            unsubscribe();
            resolve(state.rules[0]);
          });
          publishTransportStatus({ connected: true, generation });
        });
      },
      finish() {
        release();
        return decision;
      },
      current: () => useAutomationStore.getState().rules[0],
    };
  });
}

// 응답을 풀기 전에는 승인도 폼 복원도 불가능하다. 선택적으로 승인 직전의 실제 목록을 먼저 전달한다.
async function reloadPendingReview(page: PlaywrightTestArgs["page"], id: string, port: number,
  stale?: Awaited<ReturnType<DaemonClient["automationList"]>>) {
  await page.addInitScript(({ port, stale }) => {
    const bridge = window as unknown as {
      readSharedRules: DaemonClient["automationList"];
      updateSharedRule(params: AutomationRuleUpdate): Promise<{
        result: { rule: Awaited<ReturnType<DaemonClient["automationUpdate"]>> }; error?: RpcClientError;
      }>;
    };
    const gate = new Promise<void>(resolve => window.addEventListener("release-review", () => resolve(), { once: true }));
    let harness: { client: DaemonClient };
    Object.defineProperty(window, "__mockDaemon", {
      configurable: true,
      get: () => harness,
      set(value) {
        harness = value;
        const { client } = harness;
        const ready = client.automationAiSet({ base_url: "http://127.0.0.1:" + port + "/v1", model: "local" });
        client.automationList = async () => {
          await ready;
          await gate;
          if (stale) {
            const first = stale;
            stale = undefined;
            return first;
          }
          return bridge.readSharedRules();
        };
        client.automationUpdate = async params => {
          const { result, error } = await bridge.updateSharedRule(params);
          if (error) throw new Error(error.code);
          return result.rule;
        };
      },
    });
  }, { port, stale });
  await page.reload();
  await returnToTerminal(page);
  await bindFocused(page, id);
  await page.locator(".automation-button").click();
  await expect(page.locator(".automation-rule")).toHaveCount(0);
  return page.evaluate(async () => {
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    const before = useAutomationStore.getState();
    const restored = new Promise(resolve => {
      const unsubscribe = useAutomationStore.subscribe(state => {
        if (!state.loaded || state.reviewSyncRequired) return;
        unsubscribe();
        resolve({ rule: state.rules[0], text: state.draft?.text || state.draft?.goal,
          delivered: state.history.find(event => event.change === "fired")?.audit?.proposal_id });
      });
    });
    window.dispatchEvent(new Event("release-review"));
    return { locked: before.reviewSyncRequired, empty: before.draft === null, restored: await restored };
  });
}

for (const outcome of ["submitted", "expired", "reconnected", "reload", "stale-first", "completion-first", "sending", "edited"] as const) {
  const approvalReload = outcome === "stale-first" || outcome === "completion-first" || outcome === "sending";
  const title = outcome === "edited"
    ? "입력 수정 뒤 늦은 승인은 이전 목록에서도 잠기고 새로 승인한 입력만 실행된다"
    : outcome === "sending"
    ? "승인 응답 후 전송 확인 중 새로고침은 재승인 없이 최신 작성 입력을 복원한다"
    : approvalReload
    ? `승인 처리 후 응답 전 새로고침은 재승인 없이 전송 결과와 작성 입력을 복원한다 (${outcome})`
    : outcome === "reload"
    ? "승인 대기 중 탭 새로고침은 최신 작성 입력을 복원하고 한 번만 전송한다"
    : outcome === "reconnected"
    ? "브라우저 재연결은 미응답 조회를 건너뛰고 승인 대기와 전송 단계를 중복 없이 복원한다"
    : `데몬 강제 재시작 후 이전 승인 상태와 작성 중인 폼을 보존하고 재전송하지 않는다 (${outcome})`;
  test(title, async ({ page, context }) => {
    test.skip(!process.env.IYAGI_TEST_DAEMON, "requires the real daemon");
    const { readFile, writeFile } = await import("node:fs/promises");
    const dir = await mkdtemp(join(tmpdir(), "iyagi-reconnect-"));
    const start = () => startTestDaemon(dir);
    let daemon = start();
    let exited = once(daemon, "exit");
    let calls = 0;
    const ai = createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain */ }
      calls++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "sh record.sh" } }] }));
    });
    const call = async (method: string, params: unknown = {}) => {
      const { result, error } = await rpc(dir, method, params);
      if (error) throw new Error(method + " " + error.code);
      return result;
    };
    const read = async () => (await call("automation.list")).rules[0];
    const output = () => readFile(join(dir, "steps"), "utf8");
    let listener: Awaited<ReturnType<typeof controlStream>> | undefined;
    try {
      await writeFile(join(dir, "record.sh"), "printf 'ONCE\\n' >> steps\n");
      if (outcome === "edited") await writeFile(join(dir, "edited.sh"), "printf 'EDITED\\n' >> steps\n");
      await writeFile(join(dir, "steps"), "");
      ai.listen(0, "127.0.0.1");
      await once(ai, "listening");
      const address = ai.address();
      if (!address || typeof address === "string") throw new Error("missing local endpoint");
      await expect.poll(async () => {
        if (daemon.exitCode !== null || daemon.signalCode !== null) {
          throw Error(`daemon exited during startup: ${daemon.exitCode ?? daemon.signalCode}`);
        }
        try {
          return (await call("automation.list")).rules;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ECONNREFUSED") return code;
          throw error;
        }
      }, { timeout: 15_000 }).toEqual([]);
      const { session_id } = await call("workload.launch", {
        request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: "/bin/sh", argv: ["-i"],
        env_overrides: { ENV: "/dev/null", HISTFILE: "/dev/null", PS1: "LOCAL> " },
        mode: "shell", cols: 80, rows: 24, priority: 1,
        policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
      });
      await call("automation.ai.set", { base_url: "http://127.0.0.1:" + address.port + "/v1", model: "local" });
      const { rule } = await call("automation.create_protected", { spec: {
        name: "Recovery", target: { kind: "sessions", session_ids: [session_id] },
        trigger: { kind: "every", interval_ms: 3600000 }, text: "", writer: { goal: "check" },
        submit: true, protected: true, pause_on_user_input: true,
      } });
      const fire = { rule_id: rule.rule_id, action: "fire_now", request_id: randomUUID(),
        expected_rule_revision: rule.rule_revision, expected_session_ids: [session_id] };
      listener = await controlStream(dir);
      // The daemon broadcasts only after the audit transaction has completed.
      const committed = async (change: string) => {
        for (;;) {
          const frame = (await listener!.stream.next()).value;
          if (frame.event === "automation.changed" && frame.payload.rule_id === rule.rule_id &&
              frame.payload.change === change && frame.payload.audit) return frame.payload;
        }
      };
      await call("automation.update", fire);
      const proposed = await committed("paused");
      const pending = await read();
      const review_id = pending.targets[0].review_id;
      expect(review_id).toBeTruthy();
      const updates: AutomationRuleUpdate[] = [];
      const tab = await openControlTab(page, dir, session_id, address.port,
        outcome === "reload" || approvalReload || outcome === "edited" ? async params => { updates.push(params); } : undefined);
      const approve = tab.card.getByRole("button", { name: /^승인하고 전송/ });
      const draft = page.locator("#automation-text, #automation-goal").first();
      await draft.fill("unsaved local changes");
      await expect(approve).toBeEnabled();
      if (outcome === "edited") {
        // 첫 탭에서 승인 클릭 후 RPC 전달을 보류하고, 충돌 직후의 조회에는 편집 전 목록만 돌려준다.
        const delayed = await page.evaluateHandle(async () => {
          const client = window.__mockDaemon!.client;
          const list = client.automationList;
          const update = client.automationUpdate.bind(client);
          const snapshot = await list();
          let release!: () => void, entered!: () => void;
          const gate = new Promise<void>(resolve => { release = resolve; });
          const queued = new Promise<void>(resolve => { entered = resolve; });
          client.automationList = async () => snapshot;
          client.automationUpdate = async params => {
            entered();
            await gate;
            return update(params);
          };
          return { queued, release, refresh: async () => {
            const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
            client.automationList = list;
            await useAutomationStore.getState().refresh(client);
          } };
        });
        await approve.press("Enter");
        await delayed.evaluate(c => c.queued);
        const other = await context.newPage();
        const peer = await openControlTab(other, dir, session_id, address.port);
        await other.exposeFunction("editPendingFields", params => call("automation.fields", params));
        await other.evaluate(() => {
          window.__mockDaemon!.client.automationFields = (window as unknown as {
            editPendingFields: NonNullable<DaemonClient["automationFields"]>;
          }).editPendingFields;
        });
        const fields = peer.card.locator(".automation-fields");
        const edited = "sh edited.sh";
        await fields.getByRole("button", { name: "줄별 검토 및 수정" }).press("Enter");
        await fields.getByLabel("1번 입력 처리").selectOption("edit");
        await fields.getByLabel("1번 입력 수정").fill(edited);
        await fields.getByRole("button", { name: "선택 검증" }).press("Enter");
        await expect(fields.locator("pre")).toHaveText(edited);
        await fields.getByRole("button", { name: /^선택 적용(?: ·|$)/ }).press("Enter");
        await expect(peer.card.locator(".automation-review-text")).toHaveText(edited);
        const latest = await read();
        const input = latest.targets[0];
        expect(input.review_id).not.toBe(review_id);
        expect(BigInt(latest.execution_revision)).toBeGreaterThan(BigInt(pending.execution_revision));
        await page.bringToFront();
        await delayed.evaluate(c => c.release());
        await expect(tab.card.locator(".automation-review-warning[role=alert]")).toContainText("이전 승인을 무효화");
        await expect(approve).toBeDisabled();
        expect(tab.replies).toEqual([{ action: "approve", error: "automation_execution_changed" }]);
        expect(updates).toMatchObject([{ review_id, request_id: fire.request_id, expected_execution_revision: pending.execution_revision }]);
        const current = { ...updates[0], expected_execution_revision: latest.execution_revision, review_id: input.review_id };
        const wrongInput = await rpc(dir, "automation.update", { ...current, review_id });
        expect(wrongInput.error?.details?.reason_code).toBe("automation_review_changed");
        const wrongKey = await rpc(dir, "automation.update", { ...current, request_id: randomUUID() });
        expect(wrongKey.error?.details?.reason_code).toBe("automation_execution_changed");
        expect(await read()).toMatchObject({ execution_revision: latest.execution_revision, targets: [{
          review_id: input.review_id, review_status: "pending", pending_text: edited, fires: 0,
        }] });
        expect(await output()).toBe("");
        await delayed.evaluate(c => c.refresh());
        await expect(tab.card.locator(".automation-review-text")).toHaveText(edited);
        await expect(approve).toBeEnabled();
        await approve.press("Enter");
        const fired = await committed("fired");
        expect(fired.audit.proposal_id).toBe(proposed.audit.proposal_id);
        await expect.poll(output).toBe("EDITED\n");
        await expect(approve).toHaveCount(0);
        expect(updates[1]).toMatchObject({ review_id: input.review_id, request_id: fire.request_id,
          expected_execution_revision: latest.execution_revision });
        expect((await rpc(dir, "automation.update", updates[1])).error?.code).toBe("REVISION_CONFLICT");
        expect((await read()).targets[0].fires).toBe(1);
        await expect(draft).toHaveValue("unsaved local changes");
        expect(calls).toBe(1);
        return;
      }
      if (approvalReload) {
        const before = await call("automation.list");
        // 전송 확인 중에는 실제 승인 응답을 전달하고 이후의 목록 조회만 끊는다.
        // 나머지 두 경우는 승인 응답 자체를 이전 문서에서 보류한다.
        const connection = await page.evaluateHandle(acknowledge => {
          const client = window.__mockDaemon!.client;
          const update = client.automationUpdate.bind(client);
          const list = client.automationList;
          let received!: () => void;
          const done = new Promise<void>(resolve => { received = resolve; });
          client.automationUpdate = async params => {
            const result = await update(params);
            received();
            if (acknowledge) {
              client.automationList = async () => { throw Error("delivery status unavailable"); };
              return result;
            }
            return new Promise<never>(() => {});
          };
          client.automationList = () => new Promise<never>(() => {});
          return { done, observe: async () => {
            const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
            client.automationList = list;
            await useAutomationStore.getState().refresh(client);
          } };
        }, outcome === "sending");
        await approve.press("Enter");
        await connection.evaluate(c => c.done);
        if (outcome === "sending") {
          await expect(tab.card.locator(".automation-review-status")).toHaveText("승인됨 · 전송 확인 중");
          await expect.poll(() => page.evaluate(async () => {
            const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
            const state = useAutomationStore.getState();
            return [state.reviewRequests.length, state.error, state.rules[0]?.targets[0].in_flight];
          })).toEqual([0, "delivery status unavailable", true]);
        }
        const fired = await committed("fired");
        expect(fired.audit.proposal_id).toBe(proposed.audit.proposal_id);
        await expect.poll(output).toBe("ONCE\n");
        const done = await read();
        expect(BigInt(done.execution_revision)).toBeGreaterThan(BigInt(pending.execution_revision));
        if (outcome === "completion-first" || outcome === "sending") {
          if (outcome === "completion-first") await connection.evaluate(c => c.observe());
          await expect(approve).toHaveCount(0);
        } else {
          await expect(approve).toBeDisabled();
        }
        const latest = outcome === "sending" ? "전송 확인 중 작성한 다음 입력" : "승인 응답 대기 중 작성한 다음 입력";
        await draft.fill(latest);
        const snapshot = await reloadPendingReview(page, session_id, address.port,
          outcome === "completion-first" ? undefined : before);
        const delivered = { execution_revision: done.execution_revision, targets: [{
          session_id, fires: 1, last_pty_submitted: true, manual_fire: { request_id: fire.request_id },
        }] };
        expect(snapshot).toMatchObject({ locked: true, empty: true, restored: {
          rule: delivered, text: latest, delivered: proposed.audit.proposal_id,
        } });
        await expect(approve).toHaveCount(0);
        await expect(tab.card.locator(".automation-delivery-last")).toContainText("Enter 전송됨");
        await expect(draft).toHaveValue(latest);
        expect(updates).toMatchObject([{ action: "approve", review_id, expected_execution_revision: pending.execution_revision }]);
        expect((await rpc(dir, "automation.update", updates[0])).error?.code).toBe("REVISION_CONFLICT");
        expect((await call("automation.update", fire)).rule).toMatchObject(delivered);
        expect(await output()).toBe("ONCE\n");
        expect(calls).toBe(1);
        return;
      }
      if (outcome === "reload") {
        const latest = "새로고침 직전 마지막 수정";
        await draft.fill(latest);
        const snapshot = await reloadPendingReview(page, session_id, address.port);
        expect(snapshot).toMatchObject({ locked: true, empty: true, restored: {
          text: latest, rule: { execution_revision: pending.execution_revision, targets: [{
            session_id, review_status: "pending", review_id, phase: "paused", fires: 0,
            manual_fire: { request_id: fire.request_id },
          }] },
        } });
        await expect(draft).toHaveValue(latest);
        await expect(approve).toBeEnabled();
        expect(updates).toEqual([]);
        expect(await output()).toBe("");
        expect(await page.evaluate(() => sessionStorage.getItem("iyagi.automation.review-reload.v1"))).toBeNull();
        await approve.press("Enter");
        const fired = await committed("fired");
        expect(fired.audit.proposal_id).toBe(proposed.audit.proposal_id);
        await expect.poll(output).toBe("ONCE\n");
        await expect(approve).toHaveCount(0);
        expect(updates).toMatchObject([{ action: "approve", review_id,
          expected_execution_revision: pending.execution_revision }]);
        const done = await read();
        expect(BigInt(done.execution_revision)).toBeGreaterThan(BigInt(pending.execution_revision));
        expect((await rpc(dir, "automation.update", updates[0])).error?.code).toBe("REVISION_CONFLICT");
        expect((await call("automation.update", fire)).rule).toMatchObject({
          execution_revision: done.execution_revision, targets: [{ fires: 1, last_pty_submitted: true }],
        });
        await expect(draft).toHaveValue(latest);
        expect(calls).toBe(1);
        expect(await output()).toBe("ONCE\n");
        return;
      }
      if (outcome === "reconnected") {
        const connection = await disconnectDuringRead(page);
        await expect(approve).toBeDisabled();
        await draft.fill("edited while disconnected");
        const restored = await connection.evaluate(c => c.reconnect(2));
        expect(restored).toMatchObject({ execution_revision: pending.execution_revision, targets: [{
          session_id, review_id, phase: "paused", review_status: "pending", fires: 0,
          manual_fire: { request_id: fire.request_id },
        }] });
        await expect(approve).toBeEnabled();
        await expect(draft).toHaveValue("edited while disconnected");
        await approve.press("Enter");
        const fired = await committed("fired");
        expect(fired.audit.proposal_id).toBe(proposed.audit.proposal_id);
        await expect.poll(output).toBe("ONCE\n");
        await draft.fill("latest edit after approval");
        const done = await read();
        expect(BigInt(done.execution_revision)).toBeGreaterThan(BigInt(pending.execution_revision));
        const delivered = { execution_revision: done.execution_revision, targets: [{
          session_id, phase: done.targets[0].phase, fires: 1, last_pty_submitted: true,
        }] };
        expect(await connection.evaluate(c => c.reconnect(3))).toMatchObject(delivered);
        const decision = await connection.evaluate(c => c.finish());
        expect(decision).toMatchObject({ action: "approve", review_id, expected_execution_revision: pending.execution_revision });
        expect((await rpc(dir, "automation.update", decision)).error?.code).toBe("REVISION_CONFLICT");
        expect((await call("automation.update", fire)).rule).toMatchObject(delivered);
        expect(await connection.evaluate(c => c.current())).toMatchObject(delivered);
        await expect(approve).toHaveCount(0);
        await expect(draft).toHaveValue("latest edit after approval");
        expect(tab.replies.map(item => item.action)).toEqual(["approve"]);
        expect(await output()).toBe("ONCE\n");
        expect(calls).toBe(1);
        return;
      }
      const expected = outcome === "submitted" ? "ONCE\n" : "";
      if (outcome === "submitted") {
        await approve.press("Enter");
        const fired = await committed("fired");
        expect(fired.audit.proposal_id).toBe(proposed.audit.proposal_id);
        await expect.poll(output).toBe(expected);
        await expect(approve).toHaveCount(0);
      }
      const before = await read();
      expect(before.targets[0].fires).toBe(outcome === "submitted" ? 1 : 0);
      listener.socket.destroy();
      await page.evaluate(async () => {
        const { publishTransportStatus } = await import("/src/features/daemon/transportFeed.ts");
        publishTransportStatus({ connected: false, generation: 1 });
      });
      daemon.kill("SIGKILL");
      await exited;
      daemon = start();
      exited = once(daemon, "exit");
      await expect.poll(async () => (await read().catch(() => null))?.rule_id).toBe(rule.rule_id);
      const restored = await read();
      expect(restored).toMatchObject({ status: "ended", ended_reason: "daemon-restart",
        recovered_approval: outcome, targets: [] });
      expect(BigInt(restored.execution_revision)).toBeGreaterThan(BigInt(before.execution_revision));
      expect(JSON.stringify(restored)).not.toContain(review_id);
      expect(JSON.stringify(restored)).not.toContain("sh record.sh");
      await page.evaluate(async () => {
        const { publishTransportStatus } = await import("/src/features/daemon/transportFeed.ts");
        publishTransportStatus({ connected: true, generation: 2 });
      });
      const message = outcome === "submitted" ? "Enter가 전송됐습니다" : "승인되지 않아 만료";
      await expect(tab.card.getByRole("status").filter({ hasText: message })).toBeVisible();
      await expect(approve).toHaveCount(0);
      await expect(draft).toHaveValue("unsaved local changes");
      const replay = await rpc(dir, "automation.update", { ...fire, expected_rule_revision: restored.rule_revision });
      expect(replay.error?.code).toBe("REQUEST_CONFLICT");
      const stale = await rpc(dir, "automation.update", { rule_id: rule.rule_id, session_id, review_id,
        action: "approve", expected_rule_revision: pending.rule_revision });
      expect(stale.error?.code).toBe("REVISION_CONFLICT");
      expect((await read()).execution_revision).toBe(restored.execution_revision);
      expect(await output()).toBe(expected);
      expect(calls).toBe(1);
    } finally {
      listener?.socket.destroy();
      daemon.kill();
      await exited;
      ai.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
