import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";
import type { AutomationRuleUpdate } from "../../src/features/daemon/client";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationRule } from "../../src/generated/AutomationRule";

/**
 * 데몬이 다시 시작되면 터미널을 고른 규칙이 모두 끝난다(`daemon-restart`). 터미널을 이어서 연 뒤
 * 자동 입력 화면 위의 "모두 다시 시작 (n)"이 그 규칙들을 이어서 열린 터미널에서 한 번에 다시 돌린다.
 *
 * - 끝난 터미널 → 이어서 열린 터미널의 연결은 실제 "모두 이어서 열기"가 남긴 것을 쓴다.
 * - 규칙마다 따로 보낸다: 하나가 거절돼도 나머지는 켜지고, 거절된 규칙은 끝난 채 이유가 카드에 남는다.
 * - AI CLI가 돌던 자리에 연 "새 셸"은 이어서 열린 터미널이 아니다 — 규칙을 거기로 옮기면 보낼 글이 셸 명령으로 실행된다.
 * - 단추가 사라져도 키보드 포커스는 화면에 남고, 그 자리를 다시 눌러도 켜진 규칙이 멈추지 않는다.
 * - 가장 작은 창(640×400)에서도 단추는 한 줄 안에 온전히 보인다. 단추가 사라진 자리에는 다른 단추가
 *   온다(좁은 창: "새 규칙", 넓은 창: 새로 생긴 "모두 멈춤") — 같은 누름의 이어지는 누름은 그 단추를 누르지 않는다.
 * - 마우스로는 그 자리에 새로 생긴 "모두 멈춤"을 새로 누르면 바로 듣는다(누름 횟수로 두 번 누르기를 가린다).
 * - 터치로 두 번 두드려도 같다. 두 번째 두드림의 누름 횟수가 1로 오는 브라우저(WebKit)에서도 그렇다.
 *   제약: 터치는 횟수를 믿을 수 없어 0.5초 안에 같은 자리를 다시 두드리면 새 두드림도 듣지 않는다.
 *   `touch-action: manipulation`으로는 이 제약을 없애지 못한다 — 두 번 두드려 확대하는 동작만 끄고, 둘째 두드림은
 *   그대로 누름 횟수 1인 click으로 온다(아래 "터치 화면"의 마지막 시험이 그 브라우저 동작을 적어 둔다).
 *   바로 듣게 하려면 "모두 멈춤"이 사라진 단추의 자리에 오지 않아야 한다(좁은 배치는 그래서 바로 듣는다).
 */

const panes = (page: Page): Promise<{ phase: string; sessionId: string | null }[]> =>
  page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).map((p) => ({ phase: p.phase, sessionId: p.sessionId })))`);

const liveSessions = async (page: Page) =>
  (await panes(page)).map((pane) => (pane.phase === "live" ? pane.sessionId : null));

const savedRules = (page: Page) =>
  page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).rules.map((rule) => ({
    id: rule.rule_id,
    status: rule.status,
    reason: rule.ended_reason ?? null,
    target: rule.spec.target,
  })));

/** 두 번 누르기의 둘째 누름만 보낸다 — `mouse.click({ clickCount: 2 })`는 첫 누름부터 다시 보낸다. */
async function secondPress(page: Page, x: number, y: number) {
  await page.mouse.move(x, y);
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
}

test("데몬 재시작으로 끝난 규칙들을 이어서 열린 터미널에서 한 번에 다시 시작한다", async ({ page }) => {
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator(".terminal-pane")).toHaveCount(2);
  await expect.poll(() => liveSessions(page)).toEqual([expect.any(String), expect.any(String)]);
  const [first, second] = await liveSessions(page) as string[];

  // 데몬 재시작 뒤: 터미널은 모두 끝났고, 데몬은 그 터미널을 고른 규칙을 끝난 것으로 알린다.
  await page.evaluate(([a, b]) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const ended = (rule_id: string, session_ids: string[], created_at_ms: number): AutomationRule => ({
      rule_id, status: "ended", ended_reason: "daemon-restart", created_at_ms, updated_at_ms: created_at_ms, targets: [],
      spec: {
        name: rule_id, target: { kind: "sessions", session_ids }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "continue", submit: true, max_fires: 3, pause_on_user_input: true,
      },
    });
    client.seedAutomationRules([
      ended("r-one", [a], 1),
      ended("r-both", [a, b], 2),
      // 이어서 열리지 않은 터미널만 고른 규칙은 세지 않고 건드리지도 않는다.
      ended("r-gone", ["no-such-terminal"], 3),
    ]);
    client.killSession(a, 1);
    client.killSession(b, 1);
  }, [first, second]);
  await expect.poll(async () => (await panes(page)).map((pane) => pane.phase).join(",")).toBe("exited,exited");

  // 끝난 대화를 이어서 연다(앱이 다시 열릴 때와 같은 경로) — 새 터미널은 새 세션 id를 받는다.
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const panes = { ...m.useWorkbenchStore.getState().panes };
    Object.keys(panes).forEach((id, i) => {
      panes[id] = { ...panes[id], agent: null, resume: {
        recordId: "rec-" + i, agent: i ? "codex" : "claude", agentSessionId: "0123456789abcde" + i,
        cwd: "/home", title: "대화 " + i, program: "/usr/bin/" + (i ? "codex" : "claude"),
      } };
    });
    m.useWorkbenchStore.setState({ panes });
  })`);
  await page.getByRole("button", { name: "모두 이어서 열기(2)" }).first().click();
  await expect.poll(() => liveSessions(page), { timeout: 10_000 }).toEqual([expect.any(String), expect.any(String)]);
  const [firstAgain, secondAgain] = await liveSessions(page) as string[];
  expect([first, second]).not.toContain(firstAgain);
  expect([first, second]).not.toContain(secondAgain);

  // 데몬이 둘째 규칙을 한 번 거절한다. 보낸 요청은 그대로 적어 둔다.
  await page.evaluate(async () => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const update = client.automationUpdate.bind(client);
    const sent: AutomationRuleUpdate[] = [];
    Object.assign(window, { restartRequests: sent });
    let reject = true;
    client.automationUpdate = async (params) => {
      sent.push(structuredClone(params));
      if (params.rule_id === "r-both" && reject) {
        reject = false;
        throw new RpcClientError("INVALID_STATE", "boom");
      }
      return update(params);
    };
  });
  const sent = () => page.evaluate(() => (window as unknown as { restartRequests: AutomationRuleUpdate[] }).restartRequests
    .map((request) => ({ id: request.rule_id, action: request.action ?? null, target: request.spec?.target ?? null })));

  await page.locator(".automation-button").click();
  const restartAll = page.getByTestId("restart-all-automation");
  await expect(restartAll).toHaveText("모두 다시 시작 (2)");
  await expect(restartAll).toBeInViewport();
  await expect(page.getByTestId("pause-all-automation")).toHaveCount(0);

  await restartAll.click();
  await expect(page.locator(".toast")).toHaveText(
    "규칙 1개를 다시 시작했습니다. 규칙 1개는 다시 시작하지 못했습니다. 처리하지 못했습니다: boom");
  await expect(restartAll).toHaveText("모두 다시 시작 (1)");
  await expect(page.locator("#automation-rule-r-both")).toContainText("처리하지 못했습니다: boom");
  expect(await sent()).toEqual([
    { id: "r-one", action: null, target: { kind: "sessions", session_ids: [firstAgain] } },
    { id: "r-both", action: null, target: { kind: "sessions", session_ids: [firstAgain, secondAgain] } },
  ]);
  expect(await savedRules(page)).toEqual([
    { id: "r-one", status: "active", reason: null, target: { kind: "sessions", session_ids: [firstAgain] } },
    { id: "r-both", status: "ended", reason: "daemon-restart", target: { kind: "sessions", session_ids: [first, second] } },
    { id: "r-gone", status: "ended", reason: "daemon-restart", target: { kind: "sessions", session_ids: ["no-such-terminal"] } },
  ]);

  // 남은 하나는 키보드로 다시 시작한다 — 단추가 사라져도 포커스는 규칙 검색에 남는다.
  const spot = (await restartAll.boundingBox())!;
  await restartAll.press("Enter");
  await expect(restartAll).toHaveCount(0);
  await expect(page.locator(".toast")).toHaveText("규칙 1개를 다시 시작했습니다.");
  await expect(page.locator('.automation-side input[type="search"]')).toBeFocused();
  await expect(page.locator("#automation-rule-r-both")).not.toContainText("boom");
  expect((await sent()).slice(2)).toEqual([
    { id: "r-both", action: null, target: { kind: "sessions", session_ids: [firstAgain, secondAgain] } },
  ]);

  // 단추가 있던 자리를 한 번 더 눌러도(느린 두 번 누르기) 방금 켠 규칙은 멈추지 않는다.
  await expect(page.getByTestId("pause-all-automation")).toBeVisible();
  await secondPress(page, spot.x + spot.width / 2, spot.y + spot.height / 2);
  await expect(page.getByTestId("pause-all-automation")).toBeVisible();
  expect(await savedRules(page)).toEqual([
    { id: "r-one", status: "active", reason: null, target: { kind: "sessions", session_ids: [firstAgain] } },
    { id: "r-both", status: "active", reason: null, target: { kind: "sessions", session_ids: [firstAgain, secondAgain] } },
    { id: "r-gone", status: "ended", reason: "daemon-restart", target: { kind: "sessions", session_ids: ["no-such-terminal"] } },
  ]);
  expect(await sent()).toHaveLength(3);
});

test("AI CLI가 돌던 자리에 새 셸을 열면 규칙을 그 셸로 옮기지 않는다 — 거기서 AI CLI가 돌면 다시 시작할 수 있다", async ({ page }) => {
  await prepare(page);
  await expect.poll(() => liveSessions(page)).toEqual([expect.any(String)]);
  const [session] = await liveSessions(page) as string[];
  const workload = (): Promise<string> => page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes)[0].workloadId)`);
  const claude = (workloadId: string) => page.evaluate((id) => {
    (window.__mockDaemon!.client as MockDaemonClient).reportAgent(id, { agent: "claude", pid: 4242, detected_at_ms: Date.now() });
  }, workloadId);
  const agent = (): Promise<string | null> => page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes)[0].agent?.agent ?? null)`);

  // 이 터미널에서 Claude Code가 돌고 있었고, AI CLI 조건이 없는 규칙이 이 터미널을 골랐다.
  await claude(await workload());
  await expect.poll(agent).toBe("claude");
  // 데몬 재시작 뒤: 터미널도 규칙도 끝났다.
  await page.evaluate((id) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.seedAutomationRules([{
      rule_id: "r-any", status: "ended", ended_reason: "daemon-restart", created_at_ms: 1, updated_at_ms: 1, targets: [],
      spec: {
        name: "r-any", target: { kind: "sessions", session_ids: [id] }, agents: null, trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "continue", submit: true, max_fires: 3, pause_on_user_input: true,
      },
    }]);
    client.killSession(id, 1);
  }, session);
  await expect.poll(async () => (await panes(page))[0].phase).toBe("exited");

  // 이어서 열 대화가 있는 자리에서 대화 대신 "새 셸"을 연다 — 앱은 이 셸도 끝난 작업의 뒤를 잇는 작업으로 적는다.
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const panes = { ...m.useWorkbenchStore.getState().panes };
    Object.keys(panes).forEach((id) => {
      panes[id] = { ...panes[id], agent: null, resume: {
        recordId: "rec-0", agent: "claude", agentSessionId: "0123456789abcde0",
        cwd: "/home", title: "대화", program: "/usr/bin/claude",
      } };
    });
    m.useWorkbenchStore.setState({ panes });
  })`);
  await page.locator(".pane-overlay").getByRole("button", { name: "새 셸" }).click();
  await expect.poll(() => liveSessions(page), { timeout: 10_000 }).toEqual([expect.any(String)]);
  const [shell] = await liveSessions(page) as string[];
  expect(shell).not.toBe(session);
  expect(await agent()).toBeNull();

  // 맨 셸은 이어서 열린 터미널이 아니다: 규칙 카드(끝난 규칙은 접혀 있다)에 재개가 없고, 모두 다시 시작도 없다.
  await page.locator(".automation-button").click();
  const restartAll = page.getByTestId("restart-all-automation");
  const ruleButton = (label: RegExp) => page.locator(".automation-page button", { hasText: label });
  await expect(ruleButton(/^편집$/)).toHaveCount(1);
  await expect(restartAll).toHaveCount(0);
  await expect(ruleButton(/^재개$/)).toHaveCount(0);
  expect(await savedRules(page)).toEqual([
    { id: "r-any", status: "ended", reason: "daemon-restart", target: { kind: "sessions", session_ids: [session] } },
  ]);

  // 그 터미널에서 AI CLI가 돌기 시작하면(대화를 이어서 열었을 때와 같다) 다시 시작할 수 있다.
  await claude(await workload());
  await expect(restartAll).toHaveText("모두 다시 시작 (1)");
  await restartAll.click();
  await expect.poll(() => savedRules(page)).toEqual([
    { id: "r-any", status: "active", reason: null, target: { kind: "sessions", session_ids: [shell] } },
  ]);
});

for (const language of ["ko", "en"] as const) {
  test(`가장 작은 창에서도 단추가 온전히 보이고, 이어지는 누름이 그 자리에 온 단추를 누르지 않는다 (${language})`, async ({ page }) => {
    await prepare(page);
    await expect.poll(() => liveSessions(page)).toEqual([expect.any(String)]);
    const [session] = await liveSessions(page) as string[];
    await page.evaluate(async (language) => {
      const path = "/src/i18n/index.ts";
      (await import(path)).useI18nStore.setState({ language });
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const update = client.automationUpdate.bind(client);
      const sent: string[] = [];
      Object.assign(window, { headerRequests: sent });
      client.automationUpdate = async (params) => {
        sent.push(params.rule_id + "/" + (params.action ?? "spec"));
        return update(params);
      };
    }, language);
    const requests = () => page.evaluate(() => (window as unknown as { headerRequests: string[] }).headerRequests.splice(0));
    const header = page.locator(".automation-header");
    const restartAll = page.getByTestId("restart-all-automation");
    const pauseAll = page.getByTestId("pause-all-automation");

    // 640·900은 좁은 배치(단추가 왼쪽부터 놓인다), 901은 넓은 배치(오른쪽에 모인다)다.
    for (const width of [640, 900, 901]) {
      await page.setViewportSize({ width, height: 400 });
      // 데몬 재시작으로 끝난 규칙 둘뿐이다 — 대상 터미널은 살아 있고, 켜진 규칙은 없다.
      await page.evaluate((id) => {
        const ended = (rule_id: string, created_at_ms: number): AutomationRule => ({
          rule_id, status: "ended", ended_reason: "daemon-restart", created_at_ms, updated_at_ms: created_at_ms, targets: [],
          spec: {
            name: rule_id, target: { kind: "sessions", session_ids: [id] }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
            text: "continue", submit: true, max_fires: 3, pause_on_user_input: true,
          },
        });
        (window.__mockDaemon!.client as MockDaemonClient).seedAutomationRules([ended("r-a", 1), ended("r-b", 2)]);
      }, session);
      await page.locator(".automation-button").click();
      await expect(restartAll).toHaveText(language === "ko" ? "모두 다시 시작 (2)" : "Restart all (2)");
      await expect(restartAll).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      // 머리줄의 단추는 모두 한 줄에, 잘리지 않고, 머리줄 안에 있다.
      expect(await header.evaluate((el) => {
        const edge = el.getBoundingClientRect();
        const buttons = [...el.querySelectorAll("button")].filter((button) => button.getClientRects().length > 0);
        const rows = new Set(buttons.map((button) => Math.round(button.getBoundingClientRect().y)));
        return el.scrollWidth <= el.clientWidth + 1 && rows.size === 1 && buttons.every((button) => {
          const box = button.getBoundingClientRect();
          return box.left >= edge.left && box.right <= edge.right && button.scrollWidth <= button.clientWidth;
        });
      })).toBe(true);

      const box = (await restartAll.boundingBox())!;
      const spot = [box.x + box.width / 2, box.y + box.height / 2] as const;
      await page.mouse.click(...spot);
      await expect(restartAll).toHaveCount(0);
      await expect(pauseAll).toBeInViewport({ ratio: 1 });
      // 같은 자리의 이어지는 누름(느린 두 번 누르기): 새 규칙 폼으로 튀지도, 방금 켠 규칙을 멈추지도 않는다.
      const scrolled = await page.locator(".automation-body").evaluate((el) => el.scrollTop);
      await secondPress(page, ...spot);
      await expect(page.locator("#automation-form-title")).not.toBeFocused();
      expect(await page.locator(".automation-body").evaluate((el) => el.scrollTop)).toBe(scrolled);

      // 새로 누르는 "모두 멈춤"은 바로 듣는다(넓은 배치에서는 바로 그 자리에 있다) — 보낸 요청은 다시 시작 둘과 이 멈춤 둘뿐이다.
      await pauseAll.click();
      await expect(page.locator(".toast")).toHaveText(language === "ko" ? "규칙 2개를 멈췄습니다." : "Paused 2 rules.");
      expect(await requests()).toEqual(["r-a/resume", "r-b/resume", "r-a/pause", "r-b/pause"]);
      await page.locator(".automation-return").click();
    }
  });
}


test.describe("터치 화면", () => {
  test.use({ isMobile: true, hasTouch: true });

  /** 데몬 재시작으로 끝난 규칙 둘(대상 터미널은 살아 있다)이 있는 자동 입력 화면을 열고, 보낸 요청과 화면에 온 click을 적는다. */
  async function openRestartable(page: Page, width: number) {
    await page.setViewportSize({ width, height: 400 });
    await prepare(page);
    await expect.poll(() => liveSessions(page)).toEqual([expect.any(String)]);
    const [session] = await liveSessions(page) as string[];
    await page.evaluate((id) => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const ended = (rule_id: string, created_at_ms: number): AutomationRule => ({
        rule_id, status: "ended", ended_reason: "daemon-restart", created_at_ms, updated_at_ms: created_at_ms, targets: [],
        spec: {
          name: rule_id, target: { kind: "sessions", session_ids: [id] }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
          text: "continue", submit: true, max_fires: 3, pause_on_user_input: true,
        },
      });
      client.seedAutomationRules([ended("r-a", 1), ended("r-b", 2)]);
      const update = client.automationUpdate.bind(client);
      const sent: string[] = [];
      const pressed: string[] = [];
      const counts: number[] = [];
      Object.assign(window, { headerRequests: sent, headerPresses: pressed, headerPressCounts: counts });
      client.automationUpdate = async (params) => {
        sent.push(params.rule_id + "/" + (params.action ?? "spec"));
        return update(params);
      };
      document.addEventListener("click", (event) => {
        pressed.push((event.target as HTMLElement).closest("button")?.dataset.testid ?? (event.target as HTMLElement).className);
        counts.push(event.detail);
      }, true);
    }, session);
    await page.locator(".automation-button").tap();
    const restartAll = page.getByTestId("restart-all-automation");
    await expect(restartAll).toHaveText("모두 다시 시작 (2)");
    await expect(restartAll).toBeInViewport({ ratio: 1 });
    const box = (await restartAll.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    await page.evaluate(() => {
      const seen = window as unknown as { headerPresses: string[]; headerPressCounts: number[] };
      seen.headerPresses.splice(0);
      seen.headerPressCounts.splice(0);
    });
    return { restartAll, pauseAll: page.getByTestId("pause-all-automation"), spot: [box.x + box.width / 2, box.y + box.height / 2] as const };
  }
  const requests = (page: Page) => page.evaluate(() => (window as unknown as { headerRequests: string[] }).headerRequests);
  const presses = (page: Page) => page.evaluate(() => (window as unknown as { headerPresses: string[] }).headerPresses);

  for (const width of [640, 901]) {
    test(`${width}px에서 두 번 두드려도 새 규칙 폼으로 튀지 않고 방금 켠 규칙이 멈추지 않는다`, async ({ page }) => {
      const { restartAll, pauseAll, spot } = await openRestartable(page, width);

      // 두 번 두드린다: 둘째 두드림은 단추가 사라진 뒤 같은 자리에 온 단추에 닿는다.
      await page.touchscreen.tap(...spot);
      await expect(restartAll).toHaveCount(0);
      const scrolled = await page.locator(".automation-body").evaluate((el) => el.scrollTop);
      await page.touchscreen.tap(...spot);
      expect(await presses(page)).toEqual(["restart-all-automation", width > 900 ? "pause-all-automation" : "automation-jump"]);
      await expect(page.locator("#automation-form-title")).not.toBeFocused();
      expect(await page.locator(".automation-body").evaluate((el) => el.scrollTop)).toBe(scrolled);
      await expect(pauseAll).toHaveText("모두 멈춤 (2)");

      // 새로 두드린 "모두 멈춤"은 듣는다 — 멈춤은 이때 처음 간다. 넓은 배치에서는 바로 그 자리라, 터치로는
      // 두 번 두드림과 가를 수 없는 0.5초가 지난 뒤에 두드린다(이 제약은 단위 시험이 시각까지 정해 적어 둔다).
      if (width > 900) await page.waitForTimeout(600);
      await pauseAll.tap();
      await expect(page.locator(".toast")).toHaveText("규칙 2개를 멈췄습니다.");
      expect(await requests(page)).toEqual(["r-a/resume", "r-b/resume", "r-a/pause", "r-b/pause"]);
    });
  }

  // 위 제약의 근거가 되는 브라우저 동작. `touch-action: manipulation`은 두 번 두드려 확대하는 동작만 끈다: 둘째 두드림은
  // 그대로 그 자리의 단추에 click으로 오고, WebKit은 그 누름 횟수를 새 두드림과 같은 1로 알린다. 브라우저가 둘을 가를
  // 신호를 주지 않으니 앱이 시간과 자리로 막는다. WebKit의 횟수가 2로 바뀌어 이 시험이 실패하면 0.5초 규칙을 뺄 수 있다.
  test("touch-action: manipulation을 줘도 둘째 두드림은 새 두드림과 같은 click으로 온다", async ({ page, browserName }) => {
    const { restartAll, pauseAll, spot } = await openRestartable(page, 901);
    await page.addStyleTag({ content: ".automation-header-actions button { touch-action: manipulation; }" });
    expect(await restartAll.evaluate((el) => getComputedStyle(el).touchAction)).toBe("manipulation");

    await page.touchscreen.tap(...spot);
    await expect(restartAll).toHaveCount(0);
    expect(await pauseAll.evaluate((el) => getComputedStyle(el).touchAction)).toBe("manipulation");
    await page.touchscreen.tap(...spot);
    expect(await presses(page)).toEqual(["restart-all-automation", "pause-all-automation"]);
    if (browserName === "webkit") {
      expect(await page.evaluate(() => (window as unknown as { headerPressCounts: number[] }).headerPressCounts)).toEqual([1, 1]);
    }

    // 막은 것은 앱의 규칙이다 — 멈춤 요청은 가지 않았다.
    await expect(pauseAll).toHaveText("모두 멈춤 (2)");
    expect(await requests(page)).toEqual(["r-a/resume", "r-b/resume"]);
  });
});
