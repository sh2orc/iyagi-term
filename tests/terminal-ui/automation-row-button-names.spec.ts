import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationRule } from "../../src/generated/AutomationRule";
import { prepare } from "../mission-ui/helpers";

/**
 * 규칙 카드를 펼치면 대상 터미널마다 한 행이 나온다. 규칙 둘이 같은 터미널을 보면(대상이 "모든 터미널"이면 늘 그렇다)
 * 행의 단추 이름이 "동작 · 터미널"뿐이라 어느 규칙의 단추인지 접근성 트리에서 가릴 수 없었다 — 같은 이름의
 * "펼치기"·"이번 실행 취소"·"한도 도달 시 이어갈 AI 선택"이 카드마다 하나씩 있었다.
 * 이제 행의 단추도 카드 머리의 단추처럼 규칙 이름을 담는다.
 * 행의 터미널 이름 단추는 어느 규칙에서 눌러도 그 터미널로 간다 — 이름이 터미널뿐이라 무엇을 하는 단추인지
 * 알 수 없었으므로 "터미널로 이동"을 이름에 담는다(보이는 글은 터미널 이름 그대로다).
 */

const RULES = ["배포 A", "배포 B"];

/**
 * 같은 터미널을 보는 규칙 둘을 심고 자동 입력 화면에서 두 카드를 펼친다. 그 터미널의 표시 이름을 돌려준다.
 * - plain: 고정 문구 규칙 — 행은 접혀 있다.
 * - interrupted: AI 규칙의 실행이 사람의 입력으로 멈췄다. 터미널에는 AI CLI가 돈다(행에 한도 전환 단추가 나온다).
 * - review: 보호 모드 AI 규칙의 초안이 승인을 기다린다.
 * `split`이면 터미널을 둘로 나눈 뒤에 심는다(카드마다 행이 둘이다).
 */
async function open(page: Page, kind: "plain" | "interrupted" | "review", split = false): Promise<string> {
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  if (split) {
    const darwin = await page.evaluate(async () =>
      (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
    await page.locator(".terminal-view").first().click();
    await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
    await expect(panes).toHaveCount(2);
  }
  await page.evaluate(async ({ kind, names }) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    if (kind === "interrupted") {
      const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
      const state = useWorkbenchStore.getState();
      const pane = Object.values(state.panes)[0];
      useWorkbenchStore.setState({ panes: { ...state.panes, [pane.leafId]: {
        ...pane, cwd: "/work", agent: { ...pane.agent!, agent: "claude", pid: 123, detected_at_ms: 1 },
      } } });
      if (pane.workloadId) client.reportAgent(pane.workloadId, { agent: "claude", pid: 123, detected_at_ms: Date.now() });
    }
    if (kind !== "plain") await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
    const rules: AutomationRule[] = [];
    for (const name of names) {
      const rule = await client.automationCreate({ spec: {
        name, target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 }, submit: true, pause_on_user_input: true,
        ...(kind === "plain" ? { text: "continue" }
          : { text: "", writer: { goal: "배포" }, agents: [], protected: kind === "review", max_fires: 3 }),
      } });
      if (kind === "interrupted") {
        Object.assign(rule.targets[0], { phase: "paused", reason_code: "ai-input-changed", review_id: `turn-${name}` });
      }
      rules.push(rule);
    }
    client.seedAutomationRules(rules);
    if (kind === "review") {
      for (const rule of rules) await client.automationUpdate({ rule_id: rule.rule_id, action: "fire_now" });
    }
    // 눌린 단추가 어느 규칙의 요청을 보냈는지 본다.
    const sent: string[] = [];
    Object.assign(window, { sent });
    const update = client.automationUpdate.bind(client);
    client.automationUpdate = async (params) => {
      sent.push(`${rules.find(rule => rule.rule_id === params.rule_id)?.spec.name}/${params.action}`);
      return update(params);
    };
  }, { kind, names: RULES });
  await page.locator(".automation-button").click();
  await expect(page.locator("li.automation-rule")).toHaveCount(RULES.length, { timeout: 25_000 });
  const closed = page.locator('.automation-rule-toggle[aria-expanded="false"]');
  for (let left = await closed.count(); left > 0; left = await closed.count()) {
    await closed.first().click();
    await expect(closed).toHaveCount(left - 1);
  }
  const terminals = page.locator(".automation-target-name");
  await expect(terminals).toHaveCount(RULES.length * (split ? 2 : 1));
  return (await terminals.first().textContent())!.trim();
}

const card = (page: Page, rule: string) => page.locator("li.automation-rule").filter({ hasText: rule });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

test("같은 터미널을 보는 규칙이 여럿이어도 행의 펼치기 단추는 규칙을 가린다", async ({ page }) => {
  const terminal = await open(page, "plain");
  for (const rule of RULES) {
    await expect(button(page, `펼치기 · ${rule} · ${terminal}`)).toHaveCount(1);
    await expect(card(page, rule).getByRole("button", { name: `펼치기 · ${rule} · ${terminal}`, exact: true })).toHaveCount(1);
  }
  // 규칙 이름이 빠진 이름은 두 카드에서 똑같았다.
  await expect(button(page, `펼치기 · ${terminal}`)).toHaveCount(0);

  // 이름으로 고른 단추는 그 규칙의 행만 펼친다.
  await button(page, `펼치기 · 배포 B · ${terminal}`).click();
  await expect(button(page, `접기 · 배포 B · ${terminal}`)).toHaveAttribute("aria-expanded", "true");
  await expect(button(page, `펼치기 · 배포 A · ${terminal}`)).toHaveAttribute("aria-expanded", "false");
});

test("멈춘 실행의 재개·취소와 한도 전환 단추도 규칙과 터미널을 이름에 담는다", async ({ page }) => {
  const terminal = await open(page, "interrupted");
  for (const action of ["재개 · 다음 조건부터", "이번 실행 취소", "한도 도달 시 이어갈 AI 선택"]) {
    for (const rule of RULES) {
      await expect(card(page, rule).getByRole("button", { name: `${action} · ${rule} · ${terminal}`, exact: true })).toHaveCount(1);
    }
    await expect(button(page, `${action} · ${terminal}`)).toHaveCount(0);
    await expect(button(page, action)).toHaveCount(0);
  }

  // 이름으로 고른 "이번 실행 취소"는 그 규칙의 실행만 취소한다.
  await button(page, `이번 실행 취소 · 배포 B · ${terminal}`).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { sent: string[] }).sent)).toHaveLength(1);
  expect(await page.evaluate(() => (window as unknown as { sent: string[] }).sent[0])).toMatch(/^배포 B\//);
});

test("승인을 기다리는 초안의 단추는 이름이나 설명으로 규칙과 터미널을 알린다", async ({ page }) => {
  const terminal = await open(page, "review");
  for (const rule of RULES) {
    const context = `${rule} · ${terminal} · 입력 후 Enter`;
    for (const action of ["승인하고 전송", "거절"]) {
      await expect(card(page, rule).getByRole("button", { name: `${action} · ${context}`, exact: true })).toHaveCount(1);
    }
    // 열고 닫을 때 글이 바뀌는 이 단추는 이름 대신 설명으로 알린다.
    const lines = card(page, rule).getByRole("button", { name: "줄별 검토 및 수정", exact: true });
    await expect(lines).toHaveCount(1);
    await expect(lines).toHaveAccessibleDescription(context);
  }
});

test("행의 터미널 이름 단추는 '터미널로 이동'을 이름에 담고 누르면 그 터미널로 간다", async ({ page }) => {
  await open(page, "plain", true);
  const rows = card(page, "배포 B").locator(".automation-target");
  await expect(rows).toHaveCount(2);
  const labels = await rows.locator(".automation-target-name").allInnerTexts();
  expect(new Set(labels).size).toBe(2);
  for (const rule of RULES) {
    for (const label of labels) {
      const jump = card(page, rule).getByRole("button", { name: `터미널로 이동 · ${label}`, exact: true });
      await expect(jump).toHaveCount(1);
      // 보이는 글은 터미널 이름 그대로다.
      await expect(jump).toHaveText(label);
    }
  }
  // 동작이 빠진 이름(터미널 이름뿐)의 단추는 없다.
  for (const label of labels) await expect(button(page, label)).toHaveCount(0);

  // 지금 초점이 없는 터미널의 행에서 누르면 자동 입력 화면을 떠나 그 터미널에 초점이 간다.
  const focused = () => page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    return state.panes[state.focusedLeafId!]?.sessionId;
  });
  const ids = await rows.evaluateAll(items => items.map(item => item.id));
  const current = await focused();
  const other = ids.findIndex(id => !id.endsWith(`-${current}`));
  expect(other).toBeGreaterThanOrEqual(0);
  await rows.nth(other).getByRole("button", { name: `터미널로 이동 · ${labels[other]}`, exact: true }).click();
  await expect(page.locator("main.automation-page")).toHaveCount(0);
  expect(ids[other].endsWith(`-${await focused()}`)).toBe(true);
});

/**
 * 최근 기록의 행에도 터미널 이름 단추가 있다(열려 있는 터미널일 때). 이름이 터미널뿐이고 "이동"은 툴팁(설명)에만
 * 있었다. 이 단추의 글은 행의 상세 요약이 제 이름으로도 읽으므로, 요약의 이름에는 동작 문구가 섞이지 않아야 한다.
 * 이름에 동작을 담은 뒤에는 단추의 툴팁이 같은 말을 설명으로 한 번 더 읽게 했다 — 툴팁은 글로 옮겼다.
 */
test("최근 기록 행의 터미널 단추도 '터미널로 이동'을 이름에 담고 상세 요약의 이름은 그대로다", async ({ page }) => {
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(2);
  const focused = () => page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    return state.panes[state.focusedLeafId!]?.sessionId;
  });
  // 첫 행은 지금 초점이 없는 터미널, 둘째 행은 초점이 있는 터미널, 셋째 행은 닫힌 터미널의 기록이다.
  const away = await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    const current = state.panes[state.focusedLeafId!]!.sessionId!;
    const other = Object.values(state.panes).map(pane => pane.sessionId!).find(id => id !== current)!;
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.automationList = async () => ({ rules: [], history: [
      { rule_id: "a", name: "배포 준비", session_id: other, at_ms: 3000, change: "fired", text: "first-input" },
      { rule_id: "a", name: "배포 준비", session_id: current, at_ms: 2000, change: "fired", text: "second-input" },
      { rule_id: "b", name: "빌드 확인", session_id: "closed-B", at_ms: 1000, change: "fired", text: "third-input" },
    ] });
    return other;
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-history-disclosure");
  await panel.locator(":scope > summary").press("Enter");
  const rows = panel.locator(".automation-history-row");
  await expect(rows).toHaveCount(3);
  for (const row of [rows.first(), rows.nth(1), rows.last()]) await row.locator(".automation-collapse-toggle").click();

  const jumps = panel.locator("button.automation-target-name:not(.automation-history-rule)");
  await expect(jumps).toHaveCount(2);
  const labels = await jumps.allInnerTexts();
  expect(new Set(labels).size).toBe(2);
  for (const [index, label] of labels.entries()) {
    const row = rows.nth(index);
    const jump = row.getByRole("button", { name: `터미널로 이동 · ${label}`, exact: true });
    await expect(jump).toHaveCount(1);
    // 보이는 글은 터미널 이름 그대로이고, 터미널 이름뿐인 이름의 단추는 없다.
    await expect(jump).toHaveText(label);
    await expect(row.getByRole("button", { name: label, exact: true })).toHaveCount(0);
    // 툴팁은 글 위에 남는다. 단추에 두면 이름에 든 "터미널로 이동"을 설명으로 한 번 더 읽는다.
    await expect(jump).toHaveAccessibleDescription("");
    await expect(jump.locator("[title]")).toHaveAttribute("title", "이 세션의 터미널로 이동");
    const [time, change, rule] = await Promise.all([".automation-history-time", ".automation-history-change", ".automation-history-rule"]
      .map(part => row.locator(part).innerText()));
    await expect(row.locator("summary")).toHaveAccessibleName(`입력 및 상세 근거 ${rule} ${change} ${time} ${label}`);
  }
  // 닫힌 터미널은 갈 곳이 없다 — 단추가 아니라 글자다.
  await expect(rows.last().locator("button.automation-target-name:not(.automation-history-rule)")).toHaveCount(0);
  await expect(rows.last().locator(".automation-history-target")).toContainText("closed-B".slice(-8));

  await rows.first().getByRole("button", { name: `터미널로 이동 · ${labels[0]}`, exact: true }).click();
  await expect(page.locator("main.automation-page")).toHaveCount(0);
  expect(await focused()).toBe(away);
});

/**
 * 최근 기록의 행에서 규칙 이름은 그 규칙이 아직 있으면 단추다(누르면 편집 폼이 열린다). 이름이 규칙 이름뿐이고
 * "규칙 편집"은 툴팁(설명)에만 있었다. 이 글도 행의 상세 요약이 제 이름으로 읽는다.
 * 이름에 동작을 담은 뒤에는 단추의 툴팁이 같은 말을 설명으로 한 번 더 읽게 했다 — 툴팁은 글로 옮겼다.
 */
test("최근 기록 행의 규칙 이름 단추는 '규칙 편집'을 이름에 담고 상세 요약의 이름은 그대로다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  // 열린 터미널의 기록, 닫힌 터미널의 기록, 지워진 규칙의 기록을 하나씩 둔다.
  await page.evaluate(async (names) => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    const live = state.panes[state.focusedLeafId!]!.sessionId!;
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const rules: AutomationRule[] = [];
    for (const name of names) {
      rules.push(await client.automationCreate({ spec: {
        name, target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 }, text: "continue",
        submit: true, pause_on_user_input: true,
      } }));
    }
    client.seedAutomationRules(rules, [
      { rule_id: rules[0].rule_id, name: names[0], session_id: live, at_ms: 3000, change: "fired", text: "first-input" },
      { rule_id: rules[1].rule_id, name: names[1], session_id: "closed-B", at_ms: 2000, change: "fired", text: "second-input" },
      { rule_id: "gone", name: "옛 규칙", session_id: "closed-C", at_ms: 1000, change: "fired", text: "third-input" },
    ]);
  }, RULES);
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-history-disclosure");
  await panel.locator(":scope > summary").press("Enter");
  const rows = panel.locator(".automation-history-row");
  await expect(rows).toHaveCount(3);
  for (const row of [rows.first(), rows.nth(1), rows.last()]) await row.locator(".automation-collapse-toggle").click();

  for (const rule of RULES) {
    const row = rows.filter({ hasText: rule });
    const edit = row.getByRole("button", { name: `규칙 편집 · ${rule}`, exact: true });
    await expect(edit).toHaveCount(1);
    // 보이는 글은 규칙 이름 그대로이고, 규칙 이름뿐인 이름의 단추는 없다.
    await expect(edit).toHaveText(rule);
    await expect(row.getByRole("button", { name: rule, exact: true })).toHaveCount(0);
    // 툴팁은 글 위에 남는다. 단추에 두면 이름에 든 동작을 설명으로 한 번 더 읽는다.
    await expect(edit).toHaveAccessibleDescription("");
    await expect(edit.locator("[title]")).toHaveAttribute("title", "규칙 편집");
    const [time, change, target] = await Promise.all([".automation-history-time", ".automation-history-change",
      ".automation-history-target, button.automation-target-name:not(.automation-history-rule)"]
      .map(part => row.locator(part).innerText()));
    await expect(row.locator("summary")).toHaveAccessibleName(`입력 및 상세 근거 ${rule} ${change} ${time} ${target}`);
  }
  // 지워진 규칙은 고칠 것이 없다 — 단추가 아니라 글자다.
  const gone = rows.filter({ hasText: "옛 규칙" });
  await expect(gone.locator("button.automation-history-rule")).toHaveCount(0);
  await expect(gone.locator(".automation-history-rule")).toHaveText("옛 규칙");

  // 이름으로 고른 단추는 그 규칙의 편집 폼을 연다.
  await rows.filter({ hasText: "배포 B" }).getByRole("button", { name: "규칙 편집 · 배포 B", exact: true }).click();
  await expect(page.locator("#automation-name")).toHaveValue("배포 B");
});
