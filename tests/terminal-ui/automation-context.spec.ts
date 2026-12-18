import { test, expect, type Locator, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AutomationRuleList, RpcClientError } from "../../src/features/daemon/client";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationContextResult } from "../../src/generated/AutomationContextResult";
import { prepare } from "../mission-ui/helpers";
import { rpc, startTestDaemon } from "./daemonRpc";

for (const exit of ["패널 닫기", "자동화 화면 이탈"] as const) {
  test(`${exit} 후 도착한 미리보기는 폐기하고 새 검토에 반영하지 않는다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
    const gate = await page.evaluateHandle(async () => {
      const client = window.__mockDaemon!.client;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      await client.automationCreate({ spec: {
        name: "자료 검토", target: { kind: "all" }, trigger: { kind: "manual_context" },
        text: "", writer: { goal: "검토" }, protected: true, submit: true, pause_on_user_input: true,
      } });
      const send = client.automationContext!.bind(client);
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      let first: string | undefined;
      const cancelled: string[] = [];
      client.automationContext = async request => {
        const result = await send(request);
        if (request.action === "cancel") cancelled.push(request.ticket);
        if (result.kind !== "preview") return result;
        if (first) return { ...result, user: "새 미리보기" };
        first = result.ticket;
        await hold;
        return { ...result, user: "이전 미리보기" };
      };
      return { release, issued: () => !!first, cancelledOldOnly: () => cancelled.length === 1 && cancelled[0] === first };
    });
    const open = page.locator(".automation-button");
    await open.click();
    const panel = page.locator(".context-review");
    const toggle = panel.locator(":scope > summary");
    const preview = panel.getByRole("button", { name: "전송 내용 미리보기" });
    await toggle.press("Enter");
    await preview.press("Enter");
    await expect.poll(() => gate.evaluate(g => g.issued())).toBe(true);
    await expect(panel.getByRole("status")).toContainText("자료 확인 중");
    if (exit === "패널 닫기") {
      await toggle.press("Enter");
      await expect(panel).toHaveJSProperty("open", false);
      await gate.evaluate(g => g.release());
      await expect.poll(() => gate.evaluate(g => g.cancelledOldOnly())).toBe(true);
      await expect(panel.locator("pre")).toHaveCount(0);
      await toggle.press("Enter");
      await expect(panel.getByRole("status")).toBeEmpty();
    } else {
      await page.locator(".automation-return").click();
      await expect(panel).toHaveCount(0);
      await open.click();
      await toggle.press("Enter");
    }
    await preview.press("Enter");
    await expect(panel.locator("pre")).toContainText("새 미리보기");
    const confirm = panel.getByLabel("제공자와 전송 내용을 확인했습니다");
    await confirm.press("Space");
    await expect(confirm).toBeChecked();
    if (exit === "자동화 화면 이탈") await gate.evaluate(g => g.release());
    await expect.poll(() => gate.evaluate(g => g.cancelledOldOnly())).toBe(true);
    await expect(panel.locator("pre")).toContainText("새 미리보기");
    await expect(confirm).toBeFocused();
    await expect(panel.getByRole("button", { name: "승인하고 AI에 한 번 전송" })).toBeEnabled();
  });
}

test("프로젝트 창을 닫아도 직접 선택한 활성 파일의 미저장 본문만 미리본다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    await client.automationCreate({ spec: {
      name: "파일 검토", target: { kind: "all" }, trigger: { kind: "manual_context" },
      text: "", writer: { goal: "검토" }, protected: true, submit: true, pause_on_user_input: true,
    } });
    const path = "/src/store/projectFiles.ts";
    const { saveFile } = await import(path);
    await saveFile("default", "A.txt", "saved A");
    await saveFile("default", "B.txt", "saved B");
  });
  for (const file of ["A", "B"]) {
    await page.evaluate(async () => {
      const path = "/src/store/workbenchStore.ts";
      (await import(path)).useWorkbenchStore.getState().openModal({ kind: "projects" });
    });
    const files = page.locator(".projects details");
    await files.locator("summary").press("Enter");
    if (file === "B") await files.getByRole("button", { name: "편집 버리고 목록으로" }).click();
    await files.getByRole("button", { name: file + ".txt" }).click();
    await files.locator("textarea").fill("latest " + file);
    await page.keyboard.press("Escape");
    await expect(files).toHaveCount(0);
    await page.locator(".automation-button").click();
    const panel = page.locator(".context-review");
    await panel.locator("summary").first().press("Enter");
    const include = panel.getByRole("checkbox", { name: new RegExp("편집기 파일.*" + file) });
    await expect(include).not.toBeChecked();
    const preview = panel.getByRole("button", { name: "전송 내용 미리보기" });
    await preview.click();
    await expect(panel.locator("pre")).not.toContainText(/latest|saved|\.txt/);
    await include.check();
    await preview.click();
    await expect(panel.locator("pre")).toContainText("editor: " + file + ".txt");
    await expect(panel.locator("pre")).toContainText("latest " + file);
    await expect(panel.locator("pre")).not.toContainText(file === "B" ? /saved|latest A|A\.txt/ : /saved/);
    await page.locator(".automation-return").click();
  }
});

test("목표 입력란에서 줄을 바꾸고 키보드로 규칙 생성부터 컨텍스트 승인까지 진행한다", async ({ page, browserName }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
    base_url: "http://localhost:11434/v1", model: "local",
  }));
  const press = (key: string) => page.keyboard.press(key);
  const tabTo = async (target: Locator) => {
    await expect(target).toBeVisible();
    for (let i = 0; i < 30 && !await target.evaluate(el => el === document.activeElement); i++) {
      await press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    }
    await expect(target).toBeFocused();
  };
  await page.locator(".automation-button").press("Enter");
  await page.getByRole("radio", { name: "전송 전 검토" }).press("Space");
  const goal = page.locator("#automation-goal");
  await tabTo(goal);
  await expect(goal).toHaveAccessibleDescription(/Enter.*Shift\+Enter.*줄바꿈.*Tab.*만들기/);
  await expect(page.locator("#automation-submit-enter")).toHaveAccessibleName(/터미널.*Enter/);
  await page.keyboard.insertText("첫 줄");
  await press("Enter");
  await page.keyboard.insertText("둘째 줄");
  await press("Shift+Enter");
  await page.keyboard.insertText("셋째 줄");
  await expect(goal).toHaveValue("첫 줄\n둘째 줄\n셋째 줄");
  const panel = page.locator(".context-review");
  await expect(panel).toHaveCount(0);
  await tabTo(page.locator('.automation-form button[type="submit"]'));
  await press("Enter");
  await tabTo(panel.locator(":scope > summary"));
  await press("Enter");
  const output = panel.getByLabel("최근 세션 출력 포함");
  await tabTo(output);
  await press("Space");
  await expect(output).toBeChecked();
  await tabTo(panel.getByRole("button", { name: "전송 내용 미리보기" }));
  await press("Enter");
  await expect(panel.getByRole("heading")).toBeFocused();
  await expect(panel.locator("pre")).toContainText("첫 줄\n둘째 줄\n셋째 줄");
  await tabTo(panel.getByLabel("제공자와 전송 내용을 확인했습니다"));
  await press("Space");
  await tabTo(panel.getByRole("button", { name: "승인하고 AI에 한 번 전송" }));
  await press("Enter");
  await expect(page.locator(".automation-review-text")).toBeVisible();
});

test("검토 조건으로 규칙을 만들고 자료 변경·취소 후 다시 승인한다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 670 });
  await prepare(page);
  await page.locator(".automation-button").click();
  const trigger = page.getByRole("radio", { name: "전송 전 검토" });
  await trigger.press("Space");
  await expect(trigger).toBeChecked();
  await expect(page.locator("#automation-protected")).toBeChecked();
  await expect(page.locator("#automation-protected")).toBeDisabled();
  await page.locator("#automation-goal").fill("코드 확인");
  await page.locator("#automation-ai-url").fill("http://localhost:11434/v1");
  await page.locator("#automation-ai-model").fill("fake");
  await page.getByRole("button", { name: "저장하고 확인", exact: true }).click();
  await expect(page.locator(".automation-ai")).toContainText("연결됨");
  await page.locator('.automation-form button[type="submit"]').click();
  const panel = page.locator(".context-review");
  await panel.locator("summary").first().press("Enter");
  const preview = panel.getByRole("button", { name: "전송 내용 미리보기" });
  await preview.press("Enter");
  await expect(panel.getByRole("heading")).toBeFocused();
  await expect(panel.getByText("추가 자료 없이 목표만 보냅니다.")).toBeVisible();
  const submit = panel.getByRole("button", { name: "승인하고 AI에 한 번 전송" });
  await expect(submit).toBeDisabled();
  await panel.getByLabel("최근 세션 출력 포함").check();
  await expect(submit).toHaveCount(0);
  await preview.press("Enter");
  await panel.getByRole("button", { name: "요청 취소" }).press("Enter");
  await expect(panel.getByRole("status")).toContainText("취소했습니다");
  await expect(page.locator(".automation-review-text")).toHaveCount(0);
  await preview.press("Enter");
  await expect(panel.getByRole("heading")).toBeFocused();
  const confirmed = panel.getByLabel("제공자와 전송 내용을 확인했습니다");
  await confirmed.press("Space");
  await expect(confirmed).toBeChecked();
  await expect(submit).toBeEnabled();
  await submit.press("Enter");
  await expect(page.locator(".automation-review-text")).toBeVisible();
  const approveInput = page.getByRole("button", { name: /^승인하고 전송 · 전송 전 검토/ });
  await expect(approveInput).toBeVisible();
  await approveInput.press("Enter");
  await expect(page.locator(".automation-rule")).toContainText("승인됨");
});

test("승인 대기 중 키보드로 취소하고 응답 유실 뒤 상태를 확인하면 새 요청만 완료된다", async ({ page, browserName }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const gate = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    await client.automationCreate({ spec: {
      name: "취소 복구", target: { kind: "all" }, trigger: { kind: "manual_context" },
      text: "", writer: { goal: "검토" }, protected: true, submit: true, pause_on_user_input: true,
    } });
    const send = client.automationContext!.bind(client);
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let releaseCancel!: () => void;
    const holdCancel = new Promise<void>(resolve => { releaseCancel = resolve; });
    let releaseStatus!: () => void;
    const holdStatus = new Promise<void>(resolve => { releaseStatus = resolve; });
    const tickets: string[] = [];
    const actions: string[] = [];
    const outcomes: string[] = [];
    client.automationContext = async request => {
      if (request.action === "preview") {
        const result = await send(request);
        if (result.kind === "preview") tickets.push(result.ticket);
        return result;
      }
      const index = tickets.indexOf(request.ticket);
      actions.push(request.action + "-" + index);
      if (request.action === "approve" && index === 0) await hold;
      const result = await send(request);
      if (request.action === "cancel") await holdCancel;
      if (request.action === "status") await holdStatus;
      if (request.action === "cancel") throw Error("lost cancellation response");
      if (request.action === "approve" && result.kind === "status") outcomes.push(result.status);
      return result;
    };
    return { release, releaseCancel, releaseStatus, actions, outcomes };
  });
  await page.locator(".automation-button").press("Enter");
  const panel = page.locator(".context-review");
  await panel.locator(":scope > summary").press("Enter");
  const preview = panel.getByRole("button", { name: "전송 내용 미리보기" });
  const confirm = panel.getByLabel("제공자와 전송 내용을 확인했습니다");
  const approve = panel.getByRole("button", { name: "승인하고 AI에 한 번 전송" });
  const status = panel.getByRole("status");
  await preview.press("Enter");
  await confirm.press("Space");
  await approve.press("Enter");
  await expect(status).toContainText("승인 처리 중");
  await expect(status).toBeFocused();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(panel.getByRole("button", { name: "요청 취소" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(status).toContainText("취소 결과를 확인하고 있습니다");
  await expect(status).toBeFocused();
  await gate.evaluate(g => g.releaseCancel());
  await expect(status).toContainText("응답이 끊겼습니다");
  await expect(preview).toBeDisabled();
  await panel.getByRole("button", { name: "전송 상태 확인" }).press("Enter");
  await expect(status).toContainText("요청 상태를 확인하고 있습니다");
  await expect(status).toBeFocused();
  await gate.evaluate(g => g.releaseStatus());
  await expect(status).toContainText("취소했습니다");
  await preview.press("Enter");
  await expect(confirm).not.toBeChecked();
  await confirm.press("Space");
  await gate.evaluate(g => g.release());
  await expect.poll(() => gate.evaluate(g => g.outcomes)).toEqual(["cancelled"]);
  await expect(confirm).toBeChecked();
  await expect(approve).toBeEnabled();
  await expect(page.locator(".automation-review-text")).toHaveCount(0);
  await approve.press("Enter");
  await expect(page.locator(".automation-review-text")).toBeVisible();
  expect(await gate.evaluate(g => g.actions)).toEqual(["approve-0", "cancel-0", "status-0", "approve-1"]);
  expect(await gate.evaluate(g => g.outcomes)).toEqual(["cancelled", "completed"]);
});

test("미리보기 오류를 읽은 뒤 키보드로 재시도하고 성공 결과의 초점을 복구한다", async ({ page, browserName }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    await client.automationCreate({ spec: {
      name: "자료 검토", target: { kind: "all" }, trigger: { kind: "manual_context" },
      text: "", writer: { goal: "검토" }, protected: true, submit: true, pause_on_user_input: true,
    } });
    const send = client.automationContext!.bind(client);
    let failed = false;
    client.automationContext = async request => {
      if (!failed && request.action === "preview") {
        failed = true;
        throw new RpcClientError("INVALID_ARGUMENT", "unsafe source", false, { reason_code: "context_source" });
      }
      return send(request);
    };
  });
  await page.locator(".automation-button").press("Enter");
  const panel = page.locator(".context-review");
  await panel.locator(":scope > summary").press("Enter");
  const preview = panel.getByRole("button", { name: "전송 내용 미리보기" });
  await preview.press("Enter");
  const status = panel.getByRole("status");
  await expect(status).toContainText("파일 이름, 위치 또는 인코딩");
  await expect(status).toBeFocused();
  const retry = panel.getByRole("button", { name: "다시 미리보기" });
  await expect(retry).toBeEnabled();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
  const region = panel.getByRole("region", { name: "최종 프롬프트" });
  await expect(region.getByRole("heading", { level: 4, name: "최종 프롬프트" })).toBeFocused();
  await page.keyboard.press("Tab");
  const prompt = region.locator("pre");
  await expect(prompt).toBeFocused();
  await expect(prompt).toHaveRole("group", { timeout: 1500 });
  await expect(prompt).toHaveAccessibleName("최종 프롬프트");
  await expect(prompt).toHaveAccessibleDescription("2분 안에 승인하세요. 선택을 바꾸면 다시 확인해야 합니다.");
  await expect(prompt).toMatchAriaSnapshot(`
    - group "최종 프롬프트":
      - text: /system.*user 검토/
  `);
  const confirm = panel.getByRole("checkbox", { name: "제공자와 전송 내용을 확인했습니다" });
  await confirm.focus();
  await expect(confirm).toHaveAccessibleDescription(
    "http://localhost:11434/v1 · local 2분 안에 승인하세요. 선택을 바꾸면 다시 확인해야 합니다.",
    { timeout: 1500 },
  );
});

test("대량 출력 미리보기는 최근 UTF-8만 읽고 새 출력이 오면 이전 동의를 만료시킨다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const trace = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    // A detached session avoids counting xterm's own journal replay as preview work.
    const { session_id } = await client.workloadLaunch({
      request_id: crypto.randomUUID(), profile_id: "scrollback", cwd: "/tmp", program: "/bin/sh",
      argv: [], env_overrides: {}, mode: "shell", executor: { kind: "local" }, cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "0", cpu_slots: 1, enforcement: "observe",
        memory_max_bytes: null, cpu_max_cores: null, pids_max: null },
    });
    if (!session_id) throw Error("missing session");
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    await client.automationCreate({ spec: {
      name: "출력 검토", target: { kind: "sessions", session_ids: [session_id] },
      trigger: { kind: "manual_context" }, text: "", writer: { goal: "검토" },
      protected: true, submit: true, pause_on_user_input: true,
    } });
    const encode = (text: string) => new TextEncoder().encode(text);
    const write = (text: string) => client.emitProgramOutput(session_id, encode(text));
    write("OLD_HEADER\n" + "x".repeat(1024 * 1024));
    const tail = encode("최신 결과\n마지막 줄");
    client.emitProgramOutput(session_id, tail.slice(0, 2));
    client.emitProgramOutput(session_id, tail.slice(2));
    const decoded: number[] = [];
    const decode = TextDecoder.prototype.decode;
    TextDecoder.prototype.decode = function(input, options) {
      // Ignore unrelated app traffic. The seeded scrollback window starts with x.
      if (input instanceof Uint8Array && input[0] === 120) decoded.push(input.byteLength);
      return decode.call(this, input, options);
    };
    return { decoded, write, restore: () => { TextDecoder.prototype.decode = decode; } };
  });
  try {
    await page.locator(".automation-button").click();
    const panel = page.locator(".context-review");
    await panel.locator("summary").first().click();
    await panel.getByLabel("최근 세션 출력 포함").check();
    const preview = panel.getByRole("button", { name: "전송 내용 미리보기" });
    const prompt = panel.locator("pre");
    for (let i = 0; i < 2; i++) {
      await preview.click();
      await expect(prompt).toContainText("최신 결과");
      await expect(prompt).not.toContainText("OLD_HEADER");
      await expect(panel).toContainText("요약·잘림");
    }
    expect(await trace.evaluate(g => g.decoded)).toEqual([16384]);
    await panel.getByLabel("제공자와 전송 내용을 확인했습니다").check();
    await trace.evaluate(g => g.write("\n갱신된 결과"));
    await panel.getByRole("button", { name: "승인하고 AI에 한 번 전송" }).click();
    await expect(panel.getByRole("status")).toContainText("만료");
    await expect(page.locator(".automation-review-text")).toHaveCount(0);
    await panel.locator("fieldset > button").click();
    await expect(prompt).toContainText("갱신된 결과");
    await expect(panel.getByLabel("제공자와 전송 내용을 확인했습니다")).not.toBeChecked();
    expect(await trace.evaluate(g => g.decoded)).toEqual([16384, 16384]);
  } finally {
    await trace.evaluate(g => g.restore());
  }
});

test("호환되지 않는 데몬의 프로토콜 오류는 업데이트 안내와 초점 복구 후 재요청을 막는다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    await client.automationCreate({ spec: {
      name: "자료 검토", target: { kind: "all" }, trigger: { kind: "manual_context" },
      text: "", writer: { goal: "검토" }, protected: true, submit: true, pause_on_user_input: true,
    } });
    client.automationContext = async () => {
      throw new RpcClientError("INVALID_ARGUMENT", "invalid context request", false, { reason_code: "context_incompatible" });
    };
  });
  await page.locator(".automation-button").press("Enter");
  const panel = page.locator(".context-review");
  await panel.locator(":scope > summary").press("Enter");
  const preview = panel.getByRole("button", { name: "전송 내용 미리보기" });
  await preview.press("Enter");
  const status = panel.getByRole("status");
  await expect(status).toContainText("실행 관리자를 업데이트하고 규칙을 새로 불러오세요");
  await expect(status).toBeFocused();
  await expect(preview).toBeDisabled();
  await expect(panel.getByRole("button", { name: "다시 미리보기" })).toHaveCount(0);
});

async function openRealContext(page: Page, dir: string, config: { base_url: string; model: string }) {
  expect((await rpc(dir, "automation.ai.set", config)).error).toBeUndefined();
  const created = await rpc(dir, "automation.create", { spec: {
    name: "자료 검토", target: { kind: "all" }, trigger: { kind: "manual_context" },
    text: "", writer: { goal: "프로젝트 검토" }, protected: true, submit: true, pause_on_user_input: true,
  } });
  expect(created.error).toBeUndefined();
  await prepare(page);
  await page.exposeFunction("contextRpc", (action: string, params: unknown) => rpc(dir, action, params));
  await page.evaluate(async config => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client;
    const bridge = window as unknown as {
      contextRpc(action: "automation.list", params: unknown): Promise<{ result: AutomationRuleList }>;
      contextRpc(action: "automation.context", params: unknown): Promise<{ result: AutomationContextResult; error?: RpcClientError }>;
    };
    await client.automationAiSet(config);
    client.automationList = async () => (await bridge.contextRpc("automation.list", {})).result;
    client.automationContext = async params => {
      const { error, result } = await bridge.contextRpc("automation.context", params);
      if (error) throw new RpcClientError(error.code, error.message, false, error.details);
      return result;
    };
  }, config);
  await page.locator(".automation-button").click();
  const panel = page.locator(".context-review");
  await panel.locator("summary").first().press("Enter");
  return panel;
}

test("실제 데몬 요청은 패널을 접고 승인한 뒤 실행 중 취소 응답이 유실되어도 다시 열어 확인한다", async ({ page }) => {
  test.skip(!process.env.IYAGI_TEST_DAEMON, "requires the real daemon");
  test.setTimeout(45_000);
  const dir = await mkdtemp(join(tmpdir(), "iyagi-context-cancel-"));
  const daemon = startTestDaemon(dir);
  const exit = once(daemon, "exit");
  let calls = 0;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const ai = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    calls++;
    await hold;
    if (!res.destroyed) res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "late reply" } }] }));
  });
  try {
    ai.listen(0, "127.0.0.1");
    await once(ai, "listening");
    const address = ai.address();
    if (!address || typeof address === "string") throw Error("missing local endpoint");
    await expect.poll(async () => (await rpc(dir, "automation.list", {}).catch(() => null))?.result?.rules,
      { timeout: 15_000 }).toEqual([]);
    const launch = await rpc(dir, "workload.launch", {
      request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: "/bin/sh", argv: ["-i"],
      env_overrides: { ENV: "/dev/null", HISTFILE: "/dev/null", PS1: "LOCAL> " },
      mode: "shell", cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
    });
    expect(launch.result?.state).toBe("RUNNING");
    const panel = await openRealContext(page, dir, { base_url: `http://127.0.0.1:${address.port}/v1`, model: "local-review" });
    await page.evaluate(() => {
      const client = window.__mockDaemon!.client;
      const send = client.automationContext!.bind(client);
      const trace: { action: string; ticket: string; status: string }[] = [];
      (window as unknown as { contextTrace: typeof trace }).contextTrace = trace;
      client.automationContext = async request => {
        const result = await send(request);
        if (request.action !== "preview" && result.kind === "status") {
          trace.push({ action: request.action, ticket: request.ticket, status: result.status });
        }
        if (request.action === "cancel" && result.kind === "status" && result.status === "cancelled") {
          throw Error("simulated lost cancel reply");
        }
        return result;
      };
    });
    const summary = panel.locator("summary").first();
    const preview = panel.getByRole("button", { name: "전송 내용 미리보기" });
    await preview.click();
    await expect(panel.locator("pre")).toBeVisible();
    await summary.click();
    await summary.click();
    await expect(panel.locator("pre")).toHaveCount(0);
    await preview.click();
    await panel.getByLabel("제공자와 전송 내용을 확인했습니다").check();
    await panel.getByRole("button", { name: "승인하고 AI에 한 번 전송" }).click();
    await expect(panel.getByRole("status")).toContainText("AI 응답 대기 중", { timeout: 10_000 });
    await expect.poll(() => calls).toBe(1);
    await panel.getByRole("button", { name: "요청 취소" }).click();
    await expect(panel.getByRole("status")).toContainText("응답이 끊겼습니다");
    await summary.click();
    await summary.click();
    await expect(panel.getByRole("status")).toContainText("응답이 끊겼습니다");
    await panel.getByRole("button", { name: "전송 상태 확인" }).click();
    await expect(panel.getByRole("status")).toContainText("요청을 취소했습니다");
    const trace = await page.evaluate(() => (window as unknown as {
      contextTrace: { action: string; ticket: string; status: string }[];
    }).contextTrace);
    const cancel = trace.filter(entry => entry.action === "cancel").at(-1);
    expect(cancel).toMatchObject({ status: "cancelled" });
    expect(trace.at(-1)).toEqual({ action: "status", ticket: cancel!.ticket, status: "cancelled" });
    release();
    await expect(page.locator(".automation-review-text")).toHaveCount(0);
    expect(calls).toBe(1);
  } finally {
    release();
    daemon.kill();
    await exit;
    ai.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("실제 데몬에서 AI 생성 실패 429를 안내하고 새 미리보기 승인 후에만 다시 요청한다", async ({ page, browserName }) => {
  test.skip(!process.env.IYAGI_TEST_DAEMON, "requires the real daemon");
  test.setTimeout(45_000);
  const dir = await mkdtemp(join(tmpdir(), "iyagi-429-"));
  const daemon = startTestDaemon(dir);
  const exit = once(daemon, "exit");
  let calls = 0;
  let releaseFailure!: () => void;
  const focusedCancel = new Promise<void>(resolve => { releaseFailure = resolve; });
  const ai = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    res.setHeader("Content-Type", "application/json");
    if (++calls === 1) {
      await focusedCancel;
      res.writeHead(429, { "Retry-After": "0" });
      res.end(JSON.stringify({ error: { message: "private-provider-error" } }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "review after retry" } }] }));
  });
  try {
    ai.listen(0, "127.0.0.1");
    await once(ai, "listening");
    const address = ai.address();
    if (!address || typeof address === "string") throw Error("missing local endpoint");
    await expect.poll(async () => {
      if (daemon.exitCode !== null || daemon.signalCode !== null) throw Error("daemon exited during startup");
      try {
        const { error, result } = await rpc(dir, "automation.list", {});
        if (error) throw Error(error.code);
        return result.rules;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ECONNREFUSED") return code;
        throw error;
      }
    }, { timeout: 15_000 }).toEqual([]);
    const launch = await rpc(dir, "workload.launch", {
      request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: "/bin/sh", argv: ["-i"],
      env_overrides: { ENV: "/dev/null", HISTFILE: "/dev/null", PS1: "LOCAL> " },
      mode: "shell", cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
    });
    expect(launch.result?.state).toBe("RUNNING");
    const panel = await openRealContext(page, dir, {
      base_url: "http://127.0.0.1:" + address.port + "/v1", model: "local-review",
    });
    const status = panel.getByRole("status");
    const confirm = panel.getByLabel("제공자와 전송 내용을 확인했습니다");
    const approve = panel.getByRole("button", { name: "승인하고 AI에 한 번 전송" });
    await panel.getByRole("button", { name: "전송 내용 미리보기" }).press("Enter");
    await confirm.press("Space");
    await approve.press("Enter");
    await expect(status).toContainText("AI 응답 대기 중", { timeout: 10_000 });
    await expect(status).toBeFocused();
    await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    const cancel = panel.getByRole("button", { name: "요청 취소" });
    await expect(cancel).toBeFocused();
    releaseFailure();
    await expect(status).toContainText("요청 횟수를 제한했습니다", { timeout: 10_000 });
    await expect(status).toContainText("자동으로 재전송하지 않습니다");
    // 기록 동기화까지 확인한 뒤 패널과 전역 토스트가 같은 실패를 두 번 알리지 않는지 본다.
    await expect.poll(() => page.evaluate(async () => {
      const { useNotificationStore } = await import("/src/features/notifications/notificationStore.ts");
      return useNotificationStore.getState().items.some(item =>
        item.kind === "automation" && item.detail?.includes("요청 횟수를 제한했습니다"));
    })).toBe(true);
    await expect(status).toHaveAttribute("aria-live", "polite");
    expect(await page.getByRole("status").filter({ hasText: "요청 횟수를 제한했습니다" }).count()).toBe(1);
    await expect(cancel).toHaveCount(0);
    await expect(status).toBeFocused();
    await expect(status).toHaveAttribute("aria-atomic", "true");
    await expect(page.locator("body")).not.toContainText("private-provider-error");
    const failed = (await rpc(dir, "automation.list", {})).result;
    expect(failed.history).toContainEqual(expect.objectContaining({ change: "failed", reason_code: "ai-rate-limited" }));
    expect(JSON.stringify(failed)).not.toContain("private-provider-error");
    await expect(approve).toHaveCount(0);
    await expect(page.locator(".automation-review-text")).toHaveCount(0);
    expect(calls).toBe(1);
    const retry = panel.getByRole("button", { name: "다시 미리보기" });
    await page.keyboard.press(browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAccessibleDescription(/요청 횟수를 제한했습니다.*다시 미리보고 승인하세요/);
    await page.keyboard.press("Enter");
    await expect(panel.getByRole("heading", { name: "최종 프롬프트" })).toBeFocused();
    await expect(confirm).not.toBeChecked();
    await expect(approve).toBeDisabled();
    expect(calls).toBe(1);
    await confirm.press("Space");
    await approve.press("Enter");
    await expect(status).toContainText("요청이 끝났습니다", { timeout: 10_000 });
    await expect(page.locator(".automation-review-text")).toHaveText("review after retry");
    expect((await rpc(dir, "automation.list", {})).result.rules[0].targets[0]).toMatchObject({
      fires: 0, review_status: "pending", pending_text: "review after retry",
    });
    expect(calls).toBe(2);
  } finally {
    releaseFailure();
    daemon.kill();
    await exit;
    ai.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("실제 데몬의 마스킹된 최종 프롬프트만 제공자에게 한 번 전송한다", async ({ page }) => {
  const { IYAGI_TEST_DAEMON, IYAGI_FIXTURE } = process.env;
  test.skip(!IYAGI_TEST_DAEMON || !IYAGI_FIXTURE, "requires the real daemon and echo fixture");
  const dir = await mkdtemp(join(tmpdir(), "iyagi-context-"));
  const daemon = startTestDaemon(dir);
  const exit = once(daemon, "exit");
  const bodies: string[] = [];
  const ai = createServer(async (req, res) => {
    let text = "";
    req.setEncoding("utf8");
    for await (const data of req) text += data;
    bodies.push(text);
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "review next" } }] }));
  });
  try {
    ai.listen(0, "127.0.0.1");
    await once(ai, "listening");
    const address = ai.address();
    if (!address || typeof address === "string") throw Error();
    const config = { base_url: "http://127.0.0.1:" + address.port + "/v1", model: "local-review" };
    await writeFile(join(dir, "README.md"), "selected-doc\nAPI_KEY=confidential-example");
    await writeFile(join(dir, "notes.txt"), "selected-notes");
    await writeFile(join(dir, "scrollback.txt"),
      "OLD_HEADER\n" + ("x".repeat(255) + "\n").repeat(4096) +
      "API_KEY=hidden-scroll-value\n최신 결과 SCROLL_DONE SCROLL_DONE\n");
    await expect.poll(async () => (await rpc(dir, "automation.list", {}).catch(() => null))?.result?.rules).toEqual([]);
    const launch = await rpc(dir, "workload.launch", {
      request_id: randomUUID(), profile_id: randomUUID(), cwd: dir, program: IYAGI_FIXTURE,
      argv: ["then", process.execPath, "-e", "process.stdout.write(require('fs').readFileSync('scrollback.txt'))"],
      env_overrides: {}, mode: "shell", cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "1048576", cpu_slots: 1, enforcement: "observe" },
    });
    expect(launch.result?.state).toBe("RUNNING");
    await expect.poll(async () => (await rpc(dir, "session.search", {
      session_id: launch.result.session_id, query: "SCROLL_DONE",
    })).result?.matches.length).toBeGreaterThan(0);
    const panel = await openRealContext(page, dir, config);
    await test.step("실제 PTY 출력은 최신 문구를 남기고 이전 기록과 민감값은 제외한다", async () => {
      const output = panel.getByLabel("최근 세션 출력 포함");
      await output.check();
      await panel.getByRole("button", { name: "전송 내용 미리보기" }).click();
      const prompt = panel.locator("pre");
      await expect(prompt).toContainText("최신 결과 SCROLL_DONE");
      await expect(prompt).not.toContainText(/OLD_HEADER|hidden-scroll-value/);
      await expect(panel).toContainText("요약·잘림");
      await expect(panel).toContainText("민감값 가림");
      expect((await prompt.textContent())!.length).toBeLessThan(5000);
      await output.uncheck();
      await expect(prompt).toHaveCount(0);
    });
    await panel.getByLabel("README.md", { exact: true }).check();
    await panel.locator("textarea").fill("../outside.txt");
    const preview = panel.getByRole("button", { name: "전송 내용 미리보기" });
    await preview.click();
    await expect(panel.getByRole("status")).toContainText("파일 이름");

    // A를 데몬에 전달하기 전에 멈춘다. 응답만 늦추면 B의 티켓이 만료되는 결함을 놓친다.
    const gate = await page.evaluateHandle(() => {
      const client = window.__mockDaemon!.client;
      const send = client.automationContext!.bind(client);
      let release!: () => void, finished!: (reason: string) => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      const late = new Promise<string>(resolve => { finished = resolve; });
      let first = true;
      client.automationContext = async request => {
        if (!first || request.action !== "preview") return send(request);
        first = false;
        await hold;
        try {
          const response = await send(request);
          finished("accepted");
          return response;
        } catch (error) {
          finished((error as RpcClientError).details?.reason_code ?? "unknown");
          throw error;
        }
      };
      return { release, late };
    });
    await panel.locator("textarea").fill("");
    await preview.click();
    await expect(panel.getByRole("status")).toContainText("자료 확인 중");
    await panel.getByRole("button", { name: "요청 취소" }).click();
    await expect(panel.getByRole("status")).toContainText("취소했습니다");
    await panel.locator("textarea").fill("notes.txt");
    await preview.click();
    const prompt = panel.locator("pre");
    await expect(prompt).toContainText("selected-doc");
    await expect(prompt).toContainText("selected-notes");
    await expect(prompt).toContainText("[redacted]");
    await expect(panel).not.toContainText("confidential-example");
    await expect(panel).toContainText("local-review");
    await expect(panel).toContainText("토큰 예상");
    expect(bodies).toHaveLength(0);
    const shown = await prompt.textContent();
    await panel.getByLabel("제공자와 전송 내용을 확인했습니다").check();
    await test.step("B 확인 후 도착한 A를 폐기하고 B의 자료와 승인 권한을 보존한다", async () => {
      expect(await gate.evaluate(g => { g.release(); return g.late; })).toBe("context_stale");
      await expect(panel.locator("textarea")).toHaveValue("notes.txt");
      expect(await prompt.textContent()).toEqual(shown);
      await expect(panel.getByLabel("제공자와 전송 내용을 확인했습니다")).toBeChecked();
      await expect(panel.getByRole("button", { name: "승인하고 AI에 한 번 전송" })).toBeEnabled();
      expect(bodies).toHaveLength(0);
    });
    await panel.getByRole("button", { name: "승인하고 AI에 한 번 전송" }).press("Enter");
    await expect(panel.getByRole("status")).toContainText("요청이 끝났습니다");
    await expect(page.locator(".automation-review-text")).toHaveText("review next");
    expect(bodies).toHaveLength(1);
    const sent = JSON.parse(bodies[0]);
    expect(sent.model).toBe(config.model);
    expect(bodies[0]).not.toContain("SCROLL_DONE");
    expect(sent.messages.map((m: {role: string; content: string}) => m.role + "\n" + m.content).join("\n\n")).toBe(shown);
    expect(JSON.stringify(await page.evaluate(() => localStorage))).not.toContain("selected-doc");

    // 같은 터미널과 검토 ID가 유지되는 편집도 이전 창의 승인을 허용하지 않는다.
    const before = (await rpc(dir, "automation.list", {})).result.rules[0];
    const target = before.targets[0];
    const edited = await rpc(dir, "automation.update", {
      rule_id: before.rule_id, spec: { ...before.spec, name: "변경된 검토 규칙" },
    });
    expect(edited.error).toBeUndefined();
    const saved: AutomationRuleList["rules"][number] = edited.result.rule;
    expect(saved.rule_revision).toBeTruthy();
    expect(saved.rule_revision).not.toBe(before.rule_revision);
    expect(saved.targets[0].review_id).toBe(target.review_id);
    const stale = await rpc(dir, "automation.update", {
      rule_id: before.rule_id, action: "approve", expected_rule_revision: before.rule_revision,
      session_id: target.session_id, review_id: target.review_id,
    });
    expect(stale.error).toMatchObject({ code: "REVISION_CONFLICT", details: { reason_code: "automation_rule_changed" } });
    expect((await rpc(dir, "automation.list", {})).result.rules[0].targets[0]).toMatchObject({
      review_id: target.review_id, pending_text: "review next", review_status: "pending", fires: 0,
    });

    // 같은 세션·최신 규칙이라도 일회성 writer 연결이 바뀌면 옛 승인을 소비할 수 없다.
    const attached = await rpc(dir, "session.attach", {
      session_id: target.session_id, view_id: randomUUID(), access: "writer",
    });
    expect(attached.error).toBeUndefined();
    const late = await rpc(dir, "automation.update", {
      rule_id: saved.rule_id, action: "approve", expected_rule_revision: saved.rule_revision,
      session_id: target.session_id, review_id: target.review_id,
    });
    expect(late.error).toMatchObject({ code: "INVALID_STATE", details: { reason_code: "automation_review_stale" } });
    expect((await rpc(dir, "automation.list", {})).result.rules[0].targets[0]).toMatchObject({
      review_id: target.review_id, draft_stale: true, review_status: "pending", fires: 0,
    });
    expect(bodies).toHaveLength(1);
  } finally {
    daemon.kill();
    await exit;
    ai.close();
    await rm(dir, { recursive: true, force: true });
  }
});
