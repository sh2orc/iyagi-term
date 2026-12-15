import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("긴 기록을 읽으며 AI 목표를 입력해도 관련 제안의 전송 결과만 갱신하고 초점을 유지한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const rule = {
      rule_id: "driver", status: "active", ended_reason: null, created_at_ms: 1, updated_at_ms: 1,
      spec: {
        name: "검토", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "", writer: { goal: "점검" }, submit: true, pause_on_user_input: true,
      },
      targets: [{ session_id: "s1", phase: "watching", fires: 0 }],
    };
    const approval = {
      rule_id: rule.rule_id, session_id: "s1", event_id: "approved", at_ms: 5000,
      change: "updated", reason_code: "approved", audit: { proposal_id: "current", submit: true, trigger: "manual" },
    };
    const history = [approval, ...Array.from({ length: 199 }, (_, i) => ({
      ...approval, at_ms: 4000 - i, event_id: "old-" + i, audit: { ...approval.audit, proposal_id: "p" + i },
    }))];
    Object.assign(window.__mockDaemon!.client, {
      automationList: async () => structuredClone({ rules: [rule], history }),
      automationHistoryPage: async () => structuredClone({ history, pending_save: false }),
    });
    document.addEventListener("input", event => {
      if ((event.target as HTMLElement).id !== "automation-goal") return;
      const fires = ++rule.targets[0].fires;
      if (fires === 3) history.unshift({ ...approval, change: "fired", reason_code: "", event_id: "sent", at_ms: 6000 });
    });
  });
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  await page.locator(".automation-history-disclosure > summary").click();
  await page.locator(".automation-history-more").click();
  const rows = page.locator(".automation-history-row");
  await expect(rows).toHaveCount(200);
  await rows.first().locator(".automation-collapse-toggle").click();
  await rows.first().locator("summary").click();
  const expanded = rows.filter({ has: page.locator("details[open]") });
  await expect(expanded).toContainText("전송 결과가 확인되지 않았습니다");
  const goal = page.locator("#automation-goal");
  await goal.focus();
  // 매 입력마다 새 데몬 스냅샷을 적용한다. 처리 시간 대신 무관한 기록의 시각을 다시 그렸는지 센다.
  const probe = await page.evaluateHandle(async () => {
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    const prototype = Intl.DateTimeFormat.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "format")!;
    const times: number[] = [];
    Object.defineProperty(prototype, "format", {
      ...descriptor,
      get() {
        const format = descriptor.get!.call(this);
        return (ms?: number | Date) => {
          times.push(Number(ms));
          return format(ms);
        };
      },
    });
    return {
      async refresh() {
        await useAutomationStore.getState().refresh(window.__mockDaemon!.client);
        await new Promise(requestAnimationFrame);
      },
      finish() {
        Object.defineProperty(prototype, "format", descriptor);
        return times;
      },
    };
  });
  let redraws: number[];
  try {
    for (const letter of "review") {
      await page.keyboard.press(letter);
      await probe.evaluate(p => p.refresh());
    }
  } finally {
    redraws = await probe.evaluate(p => p.finish());
    await probe.dispose();
  }
  await expect(goal).toBeFocused();
  await expect(goal).toHaveValue("review");
  await expect(expanded).toContainText("터미널에 입력을 보냈습니다");
  await expect(expanded.locator("ol li")).toHaveCount(2);
  expect(redraws).toContain(6000);
  expect(redraws.filter(ms => ms >= 3802 && ms <= 4000)).toHaveLength(0);
});

test("확장한 실패 기록은 규칙 검색 시 전체 기록을 다시 찾지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const sessionId = Object.values(useWorkbenchStore.getState().panes)[0]?.sessionId;
    if (!sessionId) throw new Error("No live terminal");
    const failure = {
      rule_id: "driver", session_id: sessionId, event_id: "failed-0", at_ms: 5000,
      change: "failed", reason_code: "ai-error", audit: { proposal_id: "p0", submit: true, trigger: "manual" },
    };
    const rule = {
      rule_id: "driver", status: "active", ended_reason: null, created_at_ms: 1, updated_at_ms: 1,
      spec: {
        name: "검토", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "", writer: { goal: "점검" }, submit: true, pause_on_user_input: true,
      },
      targets: [{ session_id: sessionId, phase: "watching", fires: 0, reason_code: "ai-error" }],
    };
    const history = Array.from({ length: 100 }, (_, i) => ({
      ...failure, event_id: `failed-${i}`, at_ms: 5000 - i, audit: { ...failure.audit, proposal_id: `p${i}` },
    }));
    Object.assign(window.__mockDaemon!.client, {
      automationList: async () => structuredClone({ rules: [rule], history }),
      automationHistoryPage: async () => structuredClone({ history, pending_save: false }),
    });
  });
  await page.locator(".automation-button").click();
  await page.locator(".automation-history-disclosure > summary").click();
  const rows = page.locator(".automation-history-row");
  await expect(rows).toHaveCount(100);
  await rows.locator(".automation-collapse-toggle").evaluateAll(buttons => buttons.forEach(button => (button as HTMLElement).click()));
  await expect(page.locator(".automation-history-row:not(.collapsed)")).toHaveCount(100);
  for (let i = 0; i < 100; i++) await rows.nth(i).locator("summary").click();
  await expect(page.locator(".automation-history-text[open]")).toHaveCount(100);
  await expect(rows.locator('button[aria-haspopup="dialog"]')).toHaveCount(1);
  const probe = await page.evaluateHandle(async () => {
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    const find = Array.prototype.find;
    let scans = 0;
    Array.prototype.find = function (...args) {
      if (this === useAutomationStore.getState().history) scans++;
      return find.apply(this, args);
    };
    return {
      finish() {
        Array.prototype.find = find;
        return scans;
      },
    };
  });
  let scans: number;
  try {
    await page.locator(".automation-side input[type=search]").focus();
    for (const letter of "review") {
      await page.keyboard.press(letter);
      await page.evaluate(() => new Promise(requestAnimationFrame));
    }
  } finally {
    scans = await probe.evaluate(p => p.finish());
    await probe.dispose();
  }
  await expect(page.locator(".automation-side input[type=search]")).toHaveValue("review");
  expect(scans).toBe(0);
});
