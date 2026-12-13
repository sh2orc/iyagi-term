import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("승인 전송 중 대상이 두 곳에서 한 곳으로 바뀌면 새 버전을 다시 승인해야 한다", async ({ page }) => {
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(2);
  const gate = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path) as typeof import("../../src/store/workbenchStore");
    const ids = Object.values(useWorkbenchStore.getState().panes).map(pane => pane.sessionId!);
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "sessions", session_ids: ids }, trigger: { kind: "every", interval_ms: 60000 },
      text: "", writer: { goal: "검토" }, protected: true, submit: true, pause_on_user_input: true,
    } });
    const update = client.automationUpdate.bind(client);
    const initial = await update({ rule_id: rule.rule_id, action: "fire_now" });
    const revisions: (string | undefined)[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate = async request => {
      if (request.action === "approve") {
        revisions.push(request.expected_rule_revision);
        if (revisions.length === 1) await held;
      }
      return update(request);
    };
    return {
      initial, revisions, release,
      edit: () => update({ rule_id: rule.rule_id, spec: {
        ...rule.spec, target: { kind: "sessions", session_ids: [initial.targets[0].session_id] },
      } }),
      read: async () => (await client.automationList()).rules[0],
    };
  });
  await page.locator(".automation-button").click();
  const approve = page.getByRole("button", { name: /^승인하고 전송/ });
  await expect(approve).toHaveCount(2);
  const initial = await gate.evaluate(g => g.initial);
  await approve.first().press("Enter");
  await expect(approve.first()).toHaveAttribute("aria-busy", "true");
  const edited = await gate.evaluate(g => g.edit());
  expect(edited.rule_revision).not.toBe(initial.rule_revision);
  expect(edited.targets[0].review_id).toBe(initial.targets[0].review_id);
  await gate.evaluate(g => g.release());
  await expect(approve).toHaveCount(1);
  await expect(approve).toHaveAccessibleDescription(/이전 승인을 무효화.*새로 승인/);
  await expect(page.locator(".automation-review-status")).toHaveText("승인 대기");
  expect(await gate.evaluate(g => g.read())).toMatchObject({
    rule_revision: edited.rule_revision, spec: { target: edited.spec.target },
    targets: [{ fires: 0, review_status: "pending", pending_text: initial.targets[0].pending_text }],
  });
  expect(await gate.evaluate(g => g.revisions)).toEqual([initial.rule_revision]);
  await approve.press("Enter");
  await expect(page.locator(".automation-review-status")).toHaveText("승인됨");
  expect(await gate.evaluate(g => g.revisions)).toEqual([initial.rule_revision, edited.rule_revision]);
  expect((await gate.evaluate(g => g.read())).targets[0].fires).toBe(1);
});

test("다른 창에서 필드와 Enter 설정을 바꾸면 늦은 승인은 새 입력을 실행하지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const gate = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    client.mockNextInstruction = "original";
    const { rule_id } = await client.automationCreate({ spec: {
      name: "입력 검토", target: { kind: "all" }, trigger: { kind: "every", interval_ms: 60000 },
      text: "", writer: { goal: "검토" }, protected: true, submit: true, pause_on_user_input: true,
    } });
    const update = client.automationUpdate.bind(client);
    const { targets: [target] } = await update({ rule_id, action: "fire_now" });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const approvals: string[] = [];
    client.automationUpdate = async request => {
      if (request.action === "approve") {
        approvals.push(request.review_id!);
        await held;
      }
      return update(request);
    };
    return {
      release, approvals, target,
      edit: () => client.automationFields({
        rule_id, session_id: target.session_id, review_id: target.review_id!, action: "apply",
        choices: [{ kind: "edit", text: "manual edit" }], submit: false,
      }),
      read: async () => (await client.automationList()).rules[0].targets[0],
    };
  });
  await page.locator(".automation-button").click();
  const approve = page.getByRole("button", { name: /^승인하고 전송/ });
  await approve.click();
  await expect(approve).toHaveAttribute("aria-busy", "true");
  const original = await gate.evaluate(g => g.target);
  await gate.evaluate(g => g.edit());
  await gate.evaluate(g => g.release());
  await expect(page.locator(".automation-rule")).toContainText("이전 승인을 무효화");
  await expect(page.locator(".automation-review-text")).toHaveText("manual edit");
  await expect(page.getByRole("button", { name: /^입력만 승인/ })).toBeEnabled();
  const latest = await gate.evaluate(g => g.read());
  expect(latest.review_id).not.toBe(original.review_id);
  expect(latest).toMatchObject({ pending_text: "manual edit", pending_submit: false, fires: 0, review_status: "pending" });
  expect(await gate.evaluate(g => g.approvals)).toEqual([original.review_id]);
});

for (const event of ["종료", "재연결"] as const) {
  test(`승인 대기 중 터미널 ${event} 후 늦은 승인은 실행되지 않는다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
    const gate = await page.evaluateHandle(async () => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const path = "/src/store/workbenchStore.ts";
      const { useWorkbenchStore } = await import(path) as typeof import("../../src/store/workbenchStore");
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      const session_id = pane.sessionId!;
      const view_id = pane.viewId;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      const { rule_id } = await client.automationCreate({ spec: {
        name: "연결 검토", target: { kind: "sessions", session_ids: [session_id] },
        trigger: { kind: "every", interval_ms: 60000 }, text: "", writer: { goal: "검토" },
        protected: true, submit: true, pause_on_user_input: true,
      } });
      const update = client.automationUpdate.bind(client);
      const { targets: [draft] } = await update({ rule_id, action: "fire_now" });
      let release!: () => void, finished!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const delivered = new Promise<void>(resolve => { finished = resolve; });
      client.automationUpdate = async request => {
        if (request.action !== "approve") return update(request);
        await held;
        try { return await update(request); } finally { finished(); }
      };
      return {
        release, delivered, original: draft.review_id,
        exit: () => client.killSession(session_id),
        reconnect: async () => {
          await client.sessionDetach({ session_id, view_id });
          await client.sessionAttach({ session_id, view_id, access: "writer" });
        },
        read: async () => (await client.automationList()).rules[0].targets[0],
      };
    });
    await page.locator(".automation-button").click();
    const approve = page.getByRole("button", { name: /^승인하고 전송/ });
    await approve.click();
    await expect(approve).toHaveAttribute("aria-busy", "true");
    if (event === "종료") await gate.evaluate(g => g.exit());
    else await gate.evaluate(g => g.reconnect());
    await gate.evaluate(g => { g.release(); return g.delivered; });
    await expect(approve).toHaveCount(0);
    const target = await gate.evaluate(g => g.read());
    expect(target.fires).toBe(0);
    await expect(page.locator(".automation-rule")).not.toContainText("승인됨");
    if (event === "종료") {
      expect(target).toMatchObject({ phase: "done", reason_code: "session-exited" });
      expect(target.review_id).toBeUndefined();
      await expect(page.locator(".automation-review-text")).toHaveCount(0);
    } else {
      expect(target).toMatchObject({ draft_stale: true, review_status: "pending" });
      await expect(page.locator(".automation-review-stale")).toContainText("최신 내용");
      await page.getByRole("button", { name: /^최신 초안으로 재생성/ }).click();
      await expect(page.locator(".automation-review-text")).toHaveText("최신 내용을 반영한 다음 지시");
      const fresh = await gate.evaluate(g => g.read());
      expect(fresh.review_id).not.toBe(await gate.evaluate(g => g.original));
      expect(fresh).toMatchObject({ fires: 0, review_status: "pending" });
      await expect(approve).toBeEnabled();
    }
  });
}

for (const firstInput of ["click", "Enter"] as const) {
  test(`${firstInput} 승인 후 화면을 다시 열어도 연속 입력은 한 번만 처리한다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
    const failFirst = firstInput === "Enter";
    const probe = await page.evaluateHandle(async fail => {
      const client = window.__mockDaemon!.client;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      const rule = await client.automationCreate({ spec: {
        name: "검토", target: { kind: "all" }, trigger: { kind: "every", interval_ms: 60000 },
        text: "", writer: { goal: "검토" }, protected: true, submit: true, pause_on_user_input: true,
      } });
      const draft = await client.automationUpdate({ rule_id: rule.rule_id, action: "fire_now" });
      const reviewId = draft.targets[0].review_id!;
      const update = client.automationUpdate.bind(client);
      const requests: string[] = [];
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      client.automationUpdate = async params => {
        if (params.action === "approve" || params.action === "reject") {
          requests.push(params.action + "/" + params.review_id);
          if (requests.length === 1) {
            await held;
            if (fail) throw Error("offline");
          }
        }
        return update(params);
      };
      return {
        release, requests, reviewId,
        fires: async () => (await client.automationList()).rules[0].targets[0].fires,
      };
    }, failFirst);
    const open = page.locator(".automation-button");
    const approve = page.getByRole("button", { name: /^승인하고 전송/ });
    const reject = page.getByRole("button", { name: /^거절 ·/ });
    const badge = page.locator(".automation-review-status");
    const request = await probe.evaluate(p => "approve/" + p.reviewId);
    await open.click();
    if (firstInput === "click") await approve.click();
    else await approve.press("Enter");
    await expect(badge).toHaveText("승인 요청 중…");
    await page.locator(".automation-return").click();
    await expect(badge).toHaveCount(0);
    await open.click();
    await expect(approve).toBeDisabled();
    await expect(approve).toHaveAttribute("aria-busy", "true");
    await expect(reject).toBeDisabled();
    await expect(badge).toHaveText("승인 요청 중…");
    await approve.scrollIntoViewIfNeeded();
    const box = (await approve.boundingBox())!;
    await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
    await page.locator(".automation-phase").focus();
    await approve.press("Enter");
    await page.keyboard.press("Space");
    expect(await probe.evaluate(p => p.requests)).toEqual([request]);
    expect(await probe.evaluate(p => p.fires())).toBe(0);
    await probe.evaluate(p => p.release());
    if (failFirst) {
      await expect(approve).toBeEnabled();
      await expect(approve).toHaveAttribute("aria-busy", "false");
      await expect(approve).toHaveAccessibleDescription(/검토 결과를 확인하지 못했습니다/);
      await expect(badge).toHaveText("승인 대기");
      expect(await probe.evaluate(p => p.requests)).toEqual([request]);
      await approve.press("Space");
    }
    await expect(badge).toHaveText("승인됨");
    await expect(approve).toHaveCount(0);
    expect(await probe.evaluate(p => p.requests)).toEqual(failFirst ? [request, request] : [request]);
    expect(await probe.evaluate(p => p.fires())).toBe(1);
  });
}

test("보호 모드의 AI 입력은 승인·거절할 수 있고 편집에서 보호를 해제한다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: /^자동 입력/ }).click();
  await page.getByRole("button", { name: "AI 자동 입력 설정하기", exact: true }).click();
  const protectedToggle = page.getByRole("checkbox", { name: "보호 모드", exact: true });
  await expect(protectedToggle).not.toBeChecked();
  await protectedToggle.check();
  await page.locator("#automation-goal").fill("각 변경을 검토하면서 테스트까지 완료해 줘");
  await page.locator("#automation-ai-url").fill("http://localhost:11434/v1");
  await page.locator("#automation-ai-model").fill("fake");
  await page.getByRole("button", { name: "저장하고 확인", exact: true }).click();
  await expect(page.locator(".automation-ai")).toContainText("연결됨");
  await page.locator('.automation-form button[type="submit"]').click();
  const rule = page.locator(".automation-rule");
  await expect(rule).toHaveCount(1);
  await expect(rule).toContainText("보호 중");

  await rule.getByRole("button", { name: /^지금 작성/ }).click();
  await expect(rule).toContainText("승인 대기");
  await expect(page.locator(".toast")).toContainText("승인 전에는 전송하지 않습니다");
  await expect(rule.getByRole("button", { name: /^재개/ })).toHaveCount(0);
  await expect(rule.locator(".automation-review-text")).toHaveText("AI가 작성한 다음 지시");
  await expect(rule).toContainText("0회");
  const approve = rule.getByRole("button", { name: "승인하고 전송" });
  await expect(approve).toHaveAccessibleDescription(/^AI가 작성한 다음 지시 표시된 AI 입력만 전송합니다\. 전송 직전에 비밀번호 칸과 미전송 입력을 다시 검사합니다\.$/);
  await approve.press("Enter");
  await expect(rule.locator(".automation-phase")).toBeFocused();
  await expect(rule).toContainText("승인됨");
  await expect(rule).toContainText("1회");
  await expect(page.locator(".toast")).toContainText("AI 입력을 승인했습니다");

  await rule.getByRole("button", { name: /^지금 작성/ }).click();
  await rule.getByRole("button", { name: /^거절/ }).click();
  await expect(rule).toContainText("거절됨");
  await expect(rule).toContainText("1회");
  await expect(page.locator(".toast")).toContainText("AI 입력을 거절했습니다");

  await rule.getByRole("button", { name: "편집" }).click();
  await expect(protectedToggle).toBeChecked();
  await protectedToggle.uncheck();
  await page.locator('.automation-form button[type="submit"]').click();
  await expect(rule).toContainText("보호 해제");
});

test("비밀번호와 미전송 줄은 보류 이유를 보이고 해제를 기록한다", async ({ page }) => {
  await prepare(page);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);

  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const rule = await client.automationCreate({
      spec: {
        name: "protected guards",
        target: { kind: "all" },
        agents: null,
        trigger: { kind: "idle", quiet_ms: 10_000 },
        text: "continue",
        protected: true,
        submit: true,
        stop_phrase: null,
        max_fires: 1,
        pause_on_user_input: true,
      },
    });
    rule.targets = rule.targets.map((target, index) => ({
      ...target,
      phase: "held",
      reason_code: index === 0 ? "secret-prompt" : "unsent-input",
    }));
    client.seedAutomationRules([rule], [{
      rule_id: rule.rule_id,
      change: "updated",
      session_id: rule.targets[0].session_id,
      reason_code: "released",
      at_ms: 10_000,
    }]);
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    await useAutomationStore.getState().refresh(client);
  });
  await page.getByRole("button", { name: /^자동 입력/ }).click();
  const rule = page.locator(".automation-rule");
  await expect(rule).toContainText("비밀번호 입력 칸입니다");
  await expect(rule).toContainText("치다 만 입력이 남아 있습니다");
  await expect(rule.getByRole("button", { name: "승인하고 전송" })).toHaveCount(0);
  await page.locator(".automation-history-disclosure > summary").click();
  await expect(page.locator(".automation-history-disclosure")).toContainText("보류 해제되었습니다");
});

test("재생성 중 화면을 다시 열고 멈춤·재개해도 이전 요청의 늦은 오류가 최신 초안을 방해하지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const gate = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const base_url = "http://localhost:11434/v1";
    await client.automationAiSet({ base_url, model: "local" });
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, trigger: { kind: "every", interval_ms: 60000 },
      text: "", writer: { goal: "검토" }, protected: true, submit: true, pause_on_user_input: true,
    } });
    client.mockNextInstruction = "이전 초안";
    await client.automationUpdate({ rule_id: rule.rule_id, action: "fire_now" });
    await client.automationAiSet({ base_url, model: "changed" });
    const update = client.automationUpdate.bind(client);
    const ids: string[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate = async params => {
      if (params.action === "regenerate") {
        ids.push(params.review_id!);
        if (ids.length === 1) {
          await held;
          throw new Error("late provider failure");
        }
      }
      return update(params);
    };
    return { ids, release };
  });
  const open = page.locator(".automation-button");
  const regenerate = page.getByRole("button", { name: /^최신 초안으로 재생성/ });
  const pause = page.getByRole("button", { name: "멈춤 · 검토", exact: true });
  const badge = page.locator(".automation-review-status");
  const draft = page.locator(".automation-review-text");
  await open.click();
  await regenerate.press("Enter");
  await expect(badge).toContainText("새 초안 요청 중");
  await page.locator(".automation-return").click();
  await open.click();
  await expect(regenerate).toBeDisabled();
  await expect(regenerate).toHaveAttribute("aria-busy", "true");
  await regenerate.evaluate((button: HTMLButtonElement) => button.click());
  expect(await gate.evaluate(state => state.ids.length)).toBe(1);
  await expect(pause).toBeEnabled();
  await pause.press("Enter");
  await expect(badge).toHaveText("멈춤");
  await expect(page.locator(".automation-review-stale")).toContainText("재개한 뒤");
  await page.getByRole("button", { name: "재개 · 검토", exact: true }).press("Enter");
  await expect(regenerate).toBeEnabled();
  await regenerate.press("Enter");
  await expect(draft).toHaveText("최신 내용을 반영한 다음 지시");
  const ids = await gate.evaluate(state => state.ids);
  expect(ids).toHaveLength(2);
  expect(ids[0]).not.toEqual(ids[1]);
  await gate.evaluate(async state => {
    state.release();
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  });
  await expect(draft).toHaveText("최신 내용을 반영한 다음 지시");
  await expect(badge).toHaveText("승인 대기");
  await expect(regenerate).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("late provider failure");
  await expect(page.locator(".automation-target [role=alert]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^승인하고 전송/ })).toBeEnabled();
});

test("좁은 창의 승인 대기에서 검색에 가려진 지시를 찾아 새 맥락으로 다시 작성한다", async ({ page }) => {
  await page.setViewportSize({ width: 680, height: 600 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "검토" }, protected: true, submit: true, max_fires: 2,
      pause_on_user_input: true,
    } });
    await client.automationUpdate({ rule_id: rule.rule_id, action: "fire_now" });
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "new-model" });
  });
  await page.locator(".automation-button").click();
  const header = page.locator(".automation-header");
  await header.getByRole("button", { name: "규칙", exact: true }).click();
  const search = page.locator(".automation-side input[type=search]");
  await expect(search).toBeFocused();
  await search.fill("no-match");
  await expect(page.locator(".automation-rule")).toHaveCount(0);
  const jump = header.getByRole("button", { name: "승인 대기 1건" });
  await jump.press("Enter");
  const text = page.locator(".automation-review-text");
  await expect(text).toBeFocused();
  await expect(text).toBeInViewport();
  await expect(page.getByRole("button", { name: /승인하고 전송/ })).toHaveCount(0);
  await expect(page.locator(".automation-rule")).toContainText("0회");
  await page.getByRole("button", { name: /최신 초안으로 재생성/ }).click();
  await expect(text).toHaveText("최신 내용을 반영한 다음 지시");
  await expect(page.locator(".automation-rule")).toContainText("0회");
  await page.getByRole("button", { name: /승인하고 전송/ }).click();
  await expect(jump).toHaveCount(0);
  await expect(page.locator(".automation-rule")).toContainText("1회");
  await header.getByRole("button", { name: "새 규칙" }).click();
  await expect(page.locator("#automation-form-title")).toBeInViewport();
});
