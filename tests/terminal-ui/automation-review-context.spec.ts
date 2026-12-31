import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationCommitAction } from "../../src/generated/AutomationCommitAction";
import { prepare } from "../mission-ui/helpers";

async function prepareReviews(page: Page) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    document.documentElement.dataset.theme = "light";
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
    for (const submit of [false, true]) {
      const rule = await client.automationCreate({ spec: {
        name: submit ? "테스트 실행" : "변경 검토", priority: submit ? 1 : 0, target: { kind: "all" }, agents: [],
        trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", writer: { goal: "검토" },
        protected: true, submit, max_fires: 3, pause_on_user_input: true,
      } });
      await client.automationUpdate({ rule_id: rule.rule_id, action: "fire_now" });
    }
    const { rules, history } = await client.automationList();
    rules[0].targets[0].pending_text = "첫 줄\n" + "변경 사항을 검토하세요.\n".repeat(20) + "마지막 줄";
    client.seedAutomationRules(rules, history);
  });
}

test("접힌 규칙에서 멈춤은 보이고 승인 바로가기는 검색을 풀고 본문을 계속 보여 준다", async ({ page }) => {
  await prepareReviews(page);
  await page.locator(".automation-button").click();
  const card = page.locator(".automation-rule").first();
  const toggle = card.locator(".automation-rule-toggle");
  const body = card.locator("[data-pending-review]");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await expect(body).toBeHidden();
  await expect(card.locator(".automation-rule-run")).toBeVisible();
  const search = page.locator('.automation-side input[type="search"]').first();
  await search.fill("no matching rule");
  await page.locator(".automation-review-jump").first().press("Enter");
  await expect(search).toHaveValue("");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(body).toBeVisible();
  await expect(body).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".automation-review-jump").first()).toBeFocused();
  for (const width of [390, 960, 1440]) {
    await page.setViewportSize({ width, height: 760 });
    for (const selector of [".automation-body", ".automation-plan", ".automation-status-filters", ".automation-rule-head"]) {
      const area = page.locator(selector).first();
      expect(await area.evaluate(el => el.scrollWidth <= el.clientWidth + 1), selector).toBe(true);
    }
  }
  await expect(page.locator("[data-pending-review]")).toHaveCount(2);
});

test("AI 제안 재생성 B가 먼저 끝나면 A 응답 뒤에도 B만 승인한다", async ({ page }) => {
  await prepareReviews(page);
  const probe = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { rules } = await client.automationList();
    const proposal = (id: string, stale = false) => {
      const rule = structuredClone(rules[1]);
      Object.assign(rule.targets[0], { review_id: id, pending_text: "proposal " + id, draft_stale: stale });
      return rule;
    };
    client.seedAutomationRules([proposal("source-A", true)]);
    const calls: string[] = [];
    const update = client.automationUpdate.bind(client);
    let releaseA!: () => void;
    const gate = new Promise<void>(resolve => { releaseA = resolve; });
    client.automationUpdate = async params => {
      calls.push(params.action + ":" + params.review_id);
      if (params.action !== "regenerate") return update(params);
      if (params.review_id === "source-A") {
        await gate;
        return proposal("A");
      }
      const fresh = proposal("B");
      client.seedAutomationRules([fresh]);
      return fresh;
    };
    return {
      calls,
      async replaceReview() {
        client.seedAutomationRules([proposal("source-B", true)]);
        const path = "/src/features/automation/automationStore.ts";
        await (await import(path)).useAutomationStore.getState().refresh(client);
      },
      async finishA() {
        releaseA();
        await new Promise(requestAnimationFrame);
      },
    };
  });
  await page.locator(".automation-button").press("Enter");
  const regenerate = page.getByRole("button", { name: /^최신 초안으로 재생성/ });
  const draft = page.locator("[data-pending-review]");
  await regenerate.press("Enter");
  await expect(regenerate).toBeDisabled();
  await probe.evaluate(p => p.replaceReview());
  await expect(draft).toHaveText("proposal source-B");
  await regenerate.press("Enter");
  await expect(draft).toHaveText("proposal B");
  const approve = page.getByRole("button", { name: /^승인하고 전송/ });
  await approve.focus();
  await probe.evaluate(p => p.finishA());
  await expect(draft).toHaveText("proposal B");
  await expect(approve).toBeFocused();
  await expect(approve).toHaveAccessibleDescription(/^proposal B/);
  await page.keyboard.press("Enter");
  await expect(page.locator(".automation-target-fires")).toHaveText(/^1회/);
  expect(await probe.evaluate(p => p.calls)).toEqual(["regenerate:source-A", "regenerate:source-B", "approve:B"]);
});

async function prepareCommitReview(page: Page, count = 1) {
  await prepareReviews(page);
  return page.evaluateHandle(async count => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { rules } = await client.automationList();
    const [pending, ended] = rules;
    ended.status = "ended";
    ended.targets = [{
      session_id: pending.targets[0].session_id, phase: "done", fires: 1, progress: {
        completed: "done", remaining: "", blocker: "", basis: "", strategy_change: false, steps: [],
        commit: { id: "change", message: "fix: handle empty lines", count },
      },
    }];
    client.seedAutomationRules([pending, ended]);
    const actions: string[] = [];
    Object.assign(client, {
      automationUpdate: async ({ action }: { action: string }) => { actions.push(action); },
      automationCommit: async ({ action }: { action: { kind: string } }) => {
        actions.push(action.kind);
        return { kind: "preview", ticket: "preview", repo: "/sample", branch: "main", head: "abc",
          excluded: 0, files: [["parser.ts", "@@ -1 +1 @@\n-old\n+new\n"]] };
      },
    });
    return actions;
  }, count);
}

test("커밋 메시지 거절 후 선택과 입력을 유지하고 메시지를 고쳐 승인한다", async ({ page }) => {
  await prepareCommitReview(page);
  const probe = await page.evaluateHandle(async () => {
    const path = "/src/features/daemon/client.ts";
    const { RpcClientError } = await import(path);
    const client = window.__mockDaemon!.client;
    const preview = client.automationCommit!;
    const approvals: AutomationCommitAction[] = [];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    client.automationCommit = async request => {
      if (request.action.kind !== "approve") return preview(request);
      approvals.push(request.action);
      if (approvals.length === 1) {
        await pending;
        throw new RpcClientError("INVALID_ARGUMENT", "fixture", false, { reason_code: "commit_message" });
      }
      return { kind: "committed", oid: "1234567890abcdef" };
    };
    return { release, approvals };
  });
  await page.locator(".automation-button").press("Enter");
  const jump = page.locator(".automation-review-jump");
  await jump.press("Enter");
  await expect(page.locator("[data-pending-review]")).toBeFocused();
  await page.keyboard.press("Escape");
  await jump.press("Enter");
  const proposal = page.locator("section[data-commit-review]");
  await proposal.getByRole("button", { name: "변경 보기" }).press("Enter");
  const file = proposal.getByRole("checkbox", { name: "parser.ts" });
  await file.press("Space");
  const message = proposal.getByRole("textbox", { name: "커밋 메시지" });
  const approve = proposal.getByRole("button", { name: /로컬 커밋/ });
  await message.fill("fix: [redacted]");
  await approve.press("Enter");
  await expect(approve).toBeDisabled();
  await probe.evaluate(p => p.release());
  await expect(proposal.getByRole("alert")).toContainText("커밋 메시지");
  await expect(file).toBeChecked();
  await expect(message).toHaveValue("fix: [redacted]");
  await expect(message).toBeFocused();
  await expect(message).toHaveAccessibleDescription(/한 줄로 커밋 메시지/);
  await expect(message).toHaveAttribute("aria-invalid", "true");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText("fix: preserve empty lines");
  await expect(proposal.getByRole("alert")).toHaveCount(0);
  await expect(message).not.toHaveAttribute("aria-invalid", "true");
  await page.keyboard.press("Tab");
  await expect(approve).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText("최근 로컬 커밋 1234567890", { exact: true })).toBeVisible();
  expect(await probe.evaluate(p => p.approvals)).toEqual(["fix: [redacted]", "fix: preserve empty lines"].map(message =>
    ({ kind: "approve", ticket: "preview", paths: ["parser.ts"], message })));
});

test("Git 상태가 바뀌어 승인이 거절되면 변경 보기로 돌아가 새 미리보기에서 다시 선택한다", async ({ page }) => {
  await prepareCommitReview(page);
  const probe = await page.evaluateHandle(async () => {
    const path = "/src/features/daemon/client.ts";
    const { RpcClientError } = await import(path);
    const client = window.__mockDaemon!.client;
    const preview = client.automationCommit!;
    const approvals: AutomationCommitAction[] = [];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let revision = 0;
    client.automationCommit = async request => {
      if (request.action.kind !== "approve") {
        const result = await preview(request);
        return result.kind === "preview" ? { ...result, ticket: `preview-${++revision}` } : result;
      }
      approvals.push(request.action);
      if (approvals.length === 1) {
        await pending;
        throw new RpcClientError("INVALID_STATE", "fixture", false, { reason_code: "commit_stale" });
      }
      return { kind: "committed", oid: "1234567890abcdef" };
    };
    return { release, approvals };
  });
  await page.locator(".automation-button").press("Enter");
  const jump = page.locator(".automation-review-jump");
  await jump.press("Enter");
  await expect(page.locator("[data-pending-review]")).toBeFocused();
  await page.keyboard.press("Escape");
  await jump.press("Enter");
  const proposal = page.locator("section[data-commit-review]");
  const show = proposal.getByRole("button", { name: "변경 보기" });
  const file = proposal.getByRole("checkbox", { name: "parser.ts" });
  const message = proposal.getByRole("textbox", { name: "커밋 메시지" });
  const approve = proposal.getByRole("button", { name: /로컬 커밋/ });
  await show.press("Enter");
  await expect(file).toBeFocused();
  await page.keyboard.press("Space");
  await message.press("ControlOrMeta+a");
  await page.keyboard.type("fix: preserve lines");
  await page.keyboard.press("Tab");
  await expect(approve).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(approve).toBeDisabled();
  await probe.evaluate(p => p.release());
  await expect(proposal.getByRole("alert")).toContainText("변경 내용을 다시 확인");
  await expect(approve).toHaveCount(0);
  await expect(show).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Enter");
  await expect(file).toBeFocused();
  await expect(file).not.toBeChecked();
  await expect(message).toHaveValue("fix: preserve lines");
  await expect(approve).toBeDisabled();
  await page.keyboard.press("Space");
  await approve.press("Enter");
  await expect(page.getByText("최근 로컬 커밋 1234567890", { exact: true })).toBeVisible();
  expect(await probe.evaluate(p => p.approvals)).toEqual(["preview-1", "preview-2"].map(ticket =>
    ({ kind: "approve", ticket, paths: ["parser.ts"], message: "fix: preserve lines" })));
});

test("승인과 커밋 제안을 Tab과 Enter로 탐색하고 Escape로 바로가기에 복귀한다", async ({ page }) => {
  const calls = await prepareCommitReview(page);
  const press = (key: string) => page.keyboard.press(key);
  await page.locator(".automation-button").press("Enter");
  const jump = page.getByRole("button", { name: "승인 대기 2건" });
  await expect(jump).toHaveAccessibleDescription(/Tab.*Esc/);
  await expect(page.locator("#automation-title")).toBeFocused();
  await press("Tab");
  await expect(jump).toBeFocused();
  await press("Enter");
  const pending = page.locator("[data-pending-review]");
  await expect(pending).toBeFocused();
  await expect(pending).toHaveAccessibleName(/변경 검토.*Enter 없이 입력/);
  await expect(pending).toHaveAccessibleDescription(/첫 줄.*마지막 줄/);
  await press("Enter");
  await press("Tab");
  await expect(page.getByRole("button", { name: /^입력만 승인/ })).toBeFocused();
  await press("Shift+Tab");
  await expect(pending).toBeFocused();
  await press("Escape");
  await expect(jump).toBeFocused();
  await press("Enter");
  const proposal = page.locator("section[data-commit-review]");
  await expect(proposal).toBeFocused();
  await expect(proposal).toBeInViewport();
  const terminal = await page.locator(".automation-target-name").last().innerText();
  await expect(proposal).toHaveAccessibleName(`커밋 제안 있음 · 테스트 실행 · ${terminal}`);
  await expect(proposal).toHaveAccessibleDescription(/후보 파일 1개.*fix: handle empty lines/);
  await press("Enter");
  expect(await calls.jsonValue()).toEqual([]);
  await press("Tab");
  const preview = proposal.getByRole("button", { name: "변경 보기" });
  await expect(preview).toBeFocused();
  await press("Enter");
  await expect(proposal).toHaveAccessibleDescription(/후보 파일 1개.*\/sample.*main.*abc/);
  await expect(proposal.getByRole("checkbox", { name: "parser.ts" })).not.toBeChecked();
  await expect(proposal.getByRole("button", { name: /로컬 커밋/ })).toBeDisabled();
  await press("Escape");
  await expect(jump).toBeFocused();
  await press("Enter");
  await expect(pending).toBeFocused();
  expect(await calls.jsonValue()).toEqual(["preview"]);
});

test("공백 차이만 있는 두 세션도 승인 전에 대상과 제안을 구별할 수 있다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path) as typeof import("../../src/store/workbenchStore");
    const panes = Object.values(useWorkbenchStore.getState().panes);
    useWorkbenchStore.setState({ panes: Object.fromEntries(panes.map((pane, i) =>
      [pane.leafId, { ...pane, terminalTitle: i ? "build  api" : "build api" }])) });
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, trigger: { kind: "every", interval_ms: 60000 },
      text: "", writer: { goal: "검토" }, protected: true, submit: true, pause_on_user_input: true,
    } });
    await client.automationUpdate({ rule_id: rule.rule_id, action: "fire_now" });
  });
  await page.locator(".automation-button").click();
  const rows = page.locator(".automation-target");
  await expect(rows).toHaveCount(2);
  const names = await rows.locator(".automation-target-name").allInnerTexts();
  expect(new Set(names).size).toBe(2);
  for (const [i, name] of names.entries()) {
    const row = rows.nth(i);
    await expect(row.locator("[data-pending-review]")).toHaveText("AI가 작성한 다음 지시");
    await expect(row.locator(".automation-review-context")).toContainText(name);
    for (const action of ["승인하고 전송", "거절"]) {
      await expect(row.getByRole("button", { name: `${action} · 검토 · ${name} · 입력 후 Enter`, exact: true })).toBeVisible();
    }
  }
});

test("같은 터미널의 AI 지시를 키보드로 구별하고 Enter 전송 여부를 확인한다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepareReviews(page);
  await page.locator(".automation-button").click();
  const jump = page.locator(".automation-review-jump");
  const header = page.locator(".automation-header");
  const rows = page.locator(".automation-target");
  const first = rows.first();
  const second = rows.nth(1);
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await expect(jump).toContainText("2건");
  await expect(header).toBeInViewport({ ratio: 1 });
  // 문서가 화면보다 길면 초점 이동이 앱 전체를 밀어 올려 머리글이 사라지고, 휠로도 되돌릴 수 없다.
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(400);
  const ratios = await first.evaluate(row => {
    const luminance = (rgb: string) => {
      const [r, g, b] = rgb.match(/\d+/g)!.map(channel => {
        const v = Number(channel) / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const background = luminance(getComputedStyle(row).backgroundColor);
    return [".automation-phase", ".review-pending"].map(selector => {
      const text = luminance(getComputedStyle(row.querySelector(selector)!).color);
      return (Math.max(background, text) + 0.05) / (Math.min(background, text) + 0.05);
    });
  });
  expect(Math.min(...ratios)).toBeGreaterThanOrEqual(4.5);
  await jump.press("Enter");
  const proposal = first.locator(".automation-review-text");
  await expect(proposal).toBeFocused();
  await expect(header).toBeInViewport({ ratio: 1 });
  expect((await proposal.boundingBox())!.y).toBeGreaterThan((await header.boundingBox())!.height);
  const terminal = await first.locator(".automation-target-name").innerText();
  const context = `변경 검토 · ${terminal} · Enter 없이 입력`;
  await expect(proposal).toHaveAccessibleName(context);
  await expect(proposal).toHaveAccessibleDescription(/^첫 줄 .*마지막 줄 여러 줄은 터미널에서 한 번에 붙여넣을 수 있을 때만 입력합니다\.$/);
  const reject = first.getByRole("button", { name: "거절 · " + context, exact: true });
  await expect(reject).toBeVisible();
  await expect(reject).toHaveAccessibleDescription(/마지막 줄.*이 AI 입력을 보내지 않고 이번 차례를 마무리합니다\./);
  const approve = first.getByRole("button", { name: "입력만 승인 · " + context, exact: true });
  await expect(approve).toHaveAccessibleDescription(/마지막 줄.*보호 조건을 다시 확인한 뒤 표시된 내용만 입력합니다\. Enter는 누르지 않습니다\./);
  await page.keyboard.press(tab);
  await expect(approve).toBeFocused();
  await expect(first.locator(".automation-review-context")).toBeInViewport({ ratio: 1 });
  await expect(header).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await expect(first.getByRole("status")).toHaveText("승인됨");
  await expect(page.locator(".toast")).toContainText("Enter 없이 입력");
  const phase = first.locator(".automation-phase");
  await expect(phase).toBeFocused();
  await expect(phase).toBeInViewport({ ratio: 1 });
  await expect(jump).toContainText("1건");

  // 한 열에서 두 열로 바뀌는 경계에서도 승인 결과와 대상 이름이 모두 읽혀야 한다.
  for (const width of [640, 900, 1024, 901]) {
    await page.setViewportSize({ width, height: 400 });
    for (const cell of [first.locator(".automation-target-name"), phase]) {
      expect(await cell.evaluate(el => el.scrollWidth <= el.clientWidth + 1), String(width)).toBe(true);
    }
  }
  await jump.press("Enter");
  await expect(second.locator(".automation-review-text")).toBeFocused();
  await expect(header).toBeInViewport({ ratio: 1 });
  await page.keyboard.press(tab);
  const send = second.getByRole("button", {
    name: `승인하고 전송 · 테스트 실행 · ${terminal} · 입력 후 Enter`, exact: true,
  });
  await expect(send).toBeFocused();
  // 이전 규칙의 승인 알림이 다음 단추를 덮어도 toBeInViewport 검사만으로는 알 수 없다.
  await expect(page.locator(".toast")).toBeVisible();
  expect(await send.evaluate(button => {
    const rect = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  })).toBe(true);
  await page.keyboard.press(tab);
  await expect(second.getByRole("button", { name: /^거절 · 테스트 실행/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(second.locator(".review-rejected")).toBeVisible();
  await expect(second.locator(".automation-phase")).toBeFocused();
  await expect(jump).toHaveCount(0);

  await page.locator(".automation-history-disclosure > summary").click();
  const history = page.locator(".automation-history-disclosure");
  const status = history.getByRole("combobox", { name: "상태", exact: true });
  await status.selectOption("approved");
  const row = history.locator(".automation-history-row");
  await row.locator(".automation-collapse-toggle").click();
  await row.locator("summary").press("Enter");
  await expect(row.getByRole("list").locator("li")).toHaveText([/승인 요청/, /승인/, /보냄/]);
  await expect(row).toContainText("Enter 없이 입력");
  await status.selectOption("rejected");
  await row.locator(".automation-collapse-toggle").click();
  await row.locator("summary").press("Enter");
  await expect(row.getByRole("list").locator("li")).toHaveText([/승인 요청/, /거절/]);
});

test.describe("터치 화면의 AI 검토", () => {
  test.use({ isMobile: true, hasTouch: true });

  test("좁은 영어 화면에서 승인과 거절을 따로 탭할 수 있다", async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 640 });
    await prepareReviews(page);
    await page.evaluate(async () => {
      const { useI18nStore } = await import("/src/i18n/index.ts");
      useI18nStore.setState({ language: "en" });
    });
    await page.locator(".automation-button").tap();
    const jump = page.locator(".automation-review-jump");
    await jump.tap();
    const row = page.locator(".automation-target").first();
    const reject = row.getByRole("button", { name: /^Reject · 변경 검토/ });
    const approve = row.getByRole("button", { name: /^Approve and type · 변경 검토 .*Type without Enter$/ });
    for (const button of [jump, approve, reject]) {
      const bounds = await button.boundingBox();
      expect(bounds?.height).toBeGreaterThanOrEqual(44);
      expect(bounds?.width).toBeGreaterThanOrEqual(44);
    }
    for (const width of [640, 901]) {
      await page.setViewportSize({ width, height: 640 });
      for (const area of [page.locator(".automation-header"), row, row.locator(".automation-review-context")]) {
        expect(await area.evaluate(el => el.scrollWidth <= el.clientWidth + 1), String(width)).toBe(true);
      }
    }
    await reject.tap();
    await expect(row.getByRole("status")).toHaveText("Rejected");
    await expect(row.locator(".automation-target-fires")).toHaveText(/^0\D/);
    await expect(jump).toContainText("(1)");
  });
});

test("위험한 지시는 차단 뒤 새로 확인하고, 연속 승인해도 실행 기록은 한 번만 남는다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 640 });
  await prepareReviews(page);
  const calls = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { rules } = await client.automationList();
    const rule = rules[1];
    rule.targets[0].pending_text = "git push origin release";
    client.seedAutomationRules([rule]);
    const update = client.automationUpdate.bind(client);
    const ids: string[] = [];
    client.automationUpdate = async params => {
      if (params.action !== "approve") return update(params);
      ids.push(params.review_id!);
      if (ids.length > 1) return update(params);
      // A terminal guard intervenes between approval and the first write.
      const target = rule.targets[0];
      target.review_id = "second-review";
      client.seedAutomationRules([rule], [{
        rule_id: rule.rule_id, session_id: target.session_id, change: "failed",
        reason_code: "input-blocked", at_ms: Date.now(), text: target.pending_text,
      }]);
      return structuredClone(rule);
    };
    return ids;
  });
  await page.locator(".automation-button").click();
  const row = page.locator(".automation-target");
  const confirm = row.getByRole("checkbox", { name: "명령 전체와 적용 대상을 확인했습니다" });
  const approve = row.getByRole("button", { name: /^승인하고 전송/ });
  await expect(approve).toBeDisabled();
  await expect(confirm).toHaveAccessibleDescription(/원격 변경.*테스트 실행.*입력 후 Enter.*git push origin release/);
  await expect(row.getByRole("button", { name: /^거절/ })).toBeEnabled();
  await confirm.press("Space");
  await expect(approve).toBeEnabled();
  await approve.press("Enter");
  await expect(row).toContainText("이전 승인 후 전송이 중단됐습니다");
  await expect(confirm).not.toBeChecked();
  await expect(approve).toBeDisabled();
  await expect(row).toContainText("0회");
  await confirm.check();
  await expect(approve).toBeEnabled();
  await approve.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(row).toContainText("1회");
  await expect(confirm).toHaveCount(0);
  const sent = await calls.jsonValue();
  expect(sent).toHaveLength(2);
  expect(sent[0]).not.toBe(sent[1]);
  expect(sent[1]).toBe("second-review");
  await page.locator(".automation-history-disclosure > summary").click();
  await expect(page.locator(".automation-history-row.change-fired")).toHaveCount(1);
  await expect(page.locator(".automation-history-row.change-updated")).toContainText("승인");
});

test("다음 파일 조회 실패 후 선택과 초점을 유지해 Enter로 다시 불러온다", async ({ page }) => {
  await prepareCommitReview(page, 3);
  const requests = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const actions: AutomationCommitAction[] = [];
    let fail!: () => void;
    client.automationCommit = async ({ action }) => {
      actions.push(action);
      const repo = { repo: "/sample", branch: "main", head: "abc" };
      if (action.kind === "files") {
        if (actions.length === 2) {
          await new Promise<void>(resolve => { fail = resolve; });
          throw new Error("offline");
        }
        return { ...repo, kind: "files", offset: action.offset, total: 3, max_files: 2,
          paths: action.offset ? ["third.ts"] : ["first.ts", "second.ts"] };
      }
      if (action.kind !== "preview") throw new Error("unexpected action");
      return { ...repo, kind: "preview", ticket: "preview", excluded: 0,
        files: (action.paths ?? []).map((path): [string, string] => [path, "@@ -1 +1 @@\n-old\n+new\n"]) };
    };
    return { actions, fail: () => fail() };
  });
  const press = (key: string) => page.keyboard.press(key);
  await page.locator(".automation-button").press("Enter");
  const jump = page.locator(".automation-review-jump");
  await jump.press("Enter");
  await expect(page.locator("[data-pending-review]")).toBeFocused();
  await press("Escape");
  await press("Enter");
  const proposal = page.locator("section[data-commit-review]");
  await expect(proposal).toBeFocused();
  await press("Tab");
  await press("Tab");
  await expect(proposal.getByRole("button", { name: "파일 고르기" })).toBeFocused();
  await press("Enter");
  const first = proposal.getByRole("checkbox", { name: "first.ts" });
  await expect(first).toBeFocused();
  await press("Space");
  await press("Tab");
  await press("Tab");
  const next = proposal.getByRole("button", { name: "다음 파일" });
  await expect(next).toBeFocused();
  await press("Enter");
  await expect(next).toBeDisabled();
  // Chromium이 비활성 버튼의 초점을 해제할 때까지 한 프레임을 그린다.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await requests.evaluate(p => p.fail());
  await expect(proposal.getByRole("alert")).toContainText("Git 작업을 완료하지 못했습니다");
  await expect(first).toBeChecked();
  await expect(next).toBeFocused();
  await press("Enter");
  await expect(proposal.getByRole("checkbox", { name: "third.ts" })).toBeFocused();
  await expect(proposal.getByRole("alert")).toHaveCount(0);
  await press("Space");
  await press("Tab");
  await press("Tab");
  await expect(proposal.getByRole("button", { name: "선택한 파일 검토" })).toBeFocused();
  await press("Enter");
  await expect(first).toBeFocused();
  await expect(first).not.toBeChecked();
  expect(await requests.evaluate(p => p.actions)).toEqual([
    { kind: "files", offset: 0 }, { kind: "files", offset: 2 }, { kind: "files", offset: 2 },
    { kind: "preview", paths: ["first.ts", "third.ts"] },
  ]);
});
