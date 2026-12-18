import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

async function twoSessions(page: Page) {
  await prepare(page);
  const focused = async () => {
    await expect(page.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
    return page.evaluate(async () => {
      const path = "/src/store/workbenchStore.ts";
      const state = (await import(path)).useWorkbenchStore.getState();
      return state.panes[state.focusedLeafId].sessionId as string;
    });
  };
  const first = await focused();
  await page.getByTestId("new-tab-button").click();
  await page.locator(".empty-actions button").first().click();
  const second = await focused();
  expect(first).toBeTruthy();
  expect(second).toBeTruthy();
  expect(second).not.toBe(first);
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
    const input = client.sessionInput.bind(client);
    const update = client.automationUpdate.bind(client);
    const typed: Record<string, string> = {};
    const actions: string[] = [];
    client.sessionInput = async params => {
      const result = await input(params);
      const text = new TextDecoder().decode(Uint8Array.from(atob(params.data_b64), c => c.charCodeAt(0)));
      typed[params.session_id] = (typed[params.session_id] ?? "") + text;
      return result;
    };
    client.automationUpdate = params => {
      actions.push(params.action ?? "edit");
      return update(params);
    };
    Object.assign(window, { collisionLog: { typed, actions } });
  });
  return { first, second };
}

const readLog = (page: Page) => page.evaluate(() =>
  (window as unknown as { collisionLog: { typed: Record<string, string>; actions: string[] } }).collisionLog);

async function requestQuit(page: Page) {
  const mac = await page.evaluate(async () => {
    const path = "/src/features/terminal/shortcuts.ts";
    return (await import(path)).currentPlatform() === "darwin";
  });
  await page.keyboard.press(mac ? "Meta+Shift+p" : "Control+Shift+p");
  const palette = page.getByRole("combobox", { name: "명령 팔레트" });
  await palette.fill("IYAGI 종료");
  await palette.press("Enter");
  await expect(page.locator(".quit-cancel")).toBeFocused();
}

test("AI 규칙 생성 응답을 기다리며 다른 세션에 입력하고 돌아와도 동일한 규칙을 중복 생성하지 않는다", async ({ page }) => {
  const { first, second } = await twoSessions(page);
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const create = client.automationCreate.bind(client);
    const response = new Promise<void>(resolve => {
      window.addEventListener("release-create", () => resolve(), { once: true });
    });
    client.automationCreate = async params => {
      const rule = await create(params);
      await response;
      return rule;
    };
  });
  await page.locator(".automation-button").click();
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).click();
  const goal = page.locator("#automation-goal");
  await goal.fill("빌드 결과 검토");
  const create = page.locator('.automation-form button[type="submit"]');
  await create.click();
  await expect(page.locator(".automation-rule")).toHaveCount(1);
  await page.locator(".automation-return").click();
  await page.getByRole("tab").first().click();
  await expect(page.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
  await page.keyboard.type("manual-A");
  await expect.poll(() => readLog(page)).toEqual({ typed: { [first]: "manual-A" }, actions: [] });
  await page.locator(".automation-button").click();
  await expect(goal).toHaveValue("빌드 결과 검토");
  await expect(page.locator(".automation-ai")).toContainText("fake · http://localhost:11434/v1");
  await expect(create).toBeDisabled();
  await expect(create).toHaveAccessibleDescription(/이 규칙을 만드는 중/);
  await page.locator(".automation-form").evaluate(form => (form as HTMLFormElement).requestSubmit());
  const rules = () => page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).rules);
  expect((await rules()).map(rule => rule.spec.target)).toEqual([{ kind: "sessions", session_ids: [second] }]);
  await page.evaluate(() => window.dispatchEvent(new Event("release-create")));
  await expect(goal).toHaveCount(0);
  await expect(page.locator(".automation-rule")).toHaveCount(1);
});

async function typeDuringAiAndCancelQuit(page: Page) {
  const { first, second } = await twoSessions(page);
  await page.evaluate(async sessionId => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "sessions", session_ids: [sessionId] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", writer: { goal: "검토" },
      protected: true, submit: true, max_fires: 3, pause_on_user_input: true,
    } });
    Object.assign(rule.targets[0], { in_flight: true, reason_code: "ai-writing" });
    client.seedAutomationRules([rule]);
  }, second);
  await expect(page.locator(".automation-button")).toHaveAccessibleDescription(/규칙 1개 실행 중/);
  await page.keyboard.type("manual-B");
  await page.getByRole("tab").first().click();
  await expect(page.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
  await page.keyboard.type("manual-A");
  await requestQuit(page);
  await page.locator(".quit-cancel").press("Enter");
  await expect(page.locator(".quit-modal")).toHaveCount(0);
  const typed = { [first]: "manual-A", [second]: "manual-B" };
  expect(await readLog(page)).toEqual({ typed, actions: [] });
  return { typed, second };
}

for (const choice of ["터미널 유지", "멈춘 뒤 터미널 유지", "모두 강제 종료"] as const) {
  test(`AI 작성 중 수동 입력·세션 전환·종료 취소 후 ${choice} 시 자동 재개나 승인이 없다`, async ({ page }) => {
    const { typed, second } = await typeDuringAiAndCancelQuit(page);
    const pause = choice === "멈춘 뒤 터미널 유지";
    const terminate = choice === "모두 강제 종료";
    if (pause) {
      await page.locator(".automation-button").click();
      await page.getByTestId("pause-all-automation").click();
      await expect(page.getByTestId("resume-all-automation")).toBeEnabled();
      await page.locator(".automation-return").click();
    }
    await requestQuit(page);
    await page.locator(terminate ? ".quit-choice-danger" : ".quit-choice:not(.quit-choice-danger)").click();
    await expect(page.locator(".quit-modal")).toHaveCount(0);
    expect(await readLog(page)).toEqual({ typed, actions: pause ? ["pause"] : [] });
    const live = await page.evaluate(async () => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      return (await client.systemSnapshot()).workloads.filter(w => w.state === "RUNNING").map(w => w.session_id);
    });
    expect(live.sort()).toEqual(terminate ? [] : Object.keys(typed).sort());
    if (!terminate) {
      const { rules } = await page.evaluate(() => window.__mockDaemon!.client.automationList());
      expect(rules).toMatchObject([{ status: pause ? "paused" : "active", targets: [{ session_id: second, fires: 0 }] }]);
    }
    // WebKit은 runBeforeUnload로 닫으면 컨텍스트를 정리할 때까지 close를 보류할 수 있다.
    // 실제 페이지 이탈 시점까지 입력과 요청을 확인한 뒤 창을 닫는다.
    await page.evaluate(() => {
      window.addEventListener("pagehide", () => {
        sessionStorage.setItem("quit-log", JSON.stringify((window as unknown as { collisionLog: unknown }).collisionLog));
      }, { once: true });
    });
    await page.route("**/__quit-check", route => route.fulfill({ contentType: "text/html", body: "<title>Closed</title>" }));
    await page.goto("/__quit-check");
    expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem("quit-log") ?? "null")))
      .toEqual({ typed, actions: pause ? ["pause"] : [] });
    await page.close();
    expect(page.isClosed()).toBe(true);
  });
}
