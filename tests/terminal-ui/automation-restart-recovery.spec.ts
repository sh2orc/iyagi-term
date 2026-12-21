import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AutomationRule } from "../../src/generated/AutomationRule";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";

const goal = "다음 테스트 결과를 검토해 줘 recovery-goal-73";
const manual = "manual-only-73";

// 웹뷰가 사라져도 살아 있는 데몬을 흉내 낸다. 목표·입력은 브라우저 저장소로 전달하지 않는다.
async function connect(context: BrowserContext, saved: AutomationRule[], calls: string[]) {
  await context.exposeFunction("readRules", () => saved);
  await context.exposeFunction("recordRequest", (method: string, rule?: AutomationRule) => {
    calls.push(method);
    if (rule) saved.push(rule);
  });
  await context.addInitScript(() => {
    const platform = `${navigator.userAgent} ${navigator.platform}`;
    const defaultProfileId = /\bwin/i.test(platform) ? "powershell" : /mac|darwin/i.test(platform) ? "zsh" : "bash";
    localStorage.setItem("iyagi.shellprofiles.v1", JSON.stringify({ state: { custom: [], defaultProfileId }, version: 0 }));
    localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
    const bridge = window as unknown as {
      readRules(): Promise<AutomationRule[]>;
      recordRequest(method: string, rule?: AutomationRule): Promise<void>;
    };
    let harness: { client: MockDaemonClient };
    Object.defineProperty(window, "__mockDaemon", {
      configurable: true,
      get: () => harness,
      set(value) {
        harness = value;
        const client = harness.client;
        const ready = bridge.readRules().then(async rules => {
          client.seedAutomationRules(rules);
          await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
        });
        const list = client.automationList.bind(client);
        const create = client.automationCreate.bind(client);
        client.automationList = async () => { await ready; return list(); };
        client.automationCreate = async params => {
          const rule = await create(params);
          await bridge.recordRequest("create", rule);
          // 저장 직후 응답이 돌아오기 전에 웹뷰를 잃는다.
          return new Promise<AutomationRule>(() => {});
        };
        const update = client.automationUpdate.bind(client);
        client.automationUpdate = async params => {
          await bridge.recordRequest(params.action ?? "update");
          return update(params);
        };
        const input = client.sessionInput.bind(client);
        client.sessionInput = async params => {
          const accepted = await input(params);
          await bridge.recordRequest("input:" + params.session_id + ":" + atob(params.data_b64));
          return accepted;
        };
      },
    });
  });
}

type CrashSession = { send(method: "Page.crash"): Promise<unknown> };

function webkitSession(page: Page): CrashSession {
  // WebKit도 Page.crash를 지원하지만 Playwright가 공개 세션 API를 제공하지 않는다.
  // 로컬 테스트 프로세스에서 이 페이지의 inspector 세션만 가져온다.
  const { _connection } = page as Page & {
    _connection: { toImpl(page: Page): { delegate: { _session: CrashSession } } };
  };
  return _connection.toImpl(page).delegate._session;
}

async function crashRenderer(page: Page, browserName: string) {
  const session: CrashSession = browserName === "webkit"
    ? webkitSession(page)
    : await page.context().newCDPSession(page);
  const crashed = page.waitForEvent("crash");
  // 프로세스가 종료되면 명령 응답도 끊어질 수 있다. 실제 crash 이벤트로만 판정한다.
  void session.send("Page.crash").catch(() => {});
  await crashed;
}

async function compose(page: Page) {
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.locator(".automation-button").click();
  const start = page.getByRole("button", { name: "AI 자동 입력 설정하기" });
  const field = page.locator("#automation-goal");
  await expect(start.or(field)).toBeVisible();
  if (await start.isVisible()) {
    await start.click();
    await page.locator('label:has(input[name="automation-target"][value="all"])').click();
    await field.fill(goal);
  }
  await expect(field).toHaveValue(goal);
  await expect(page.locator('input[name="automation-target"][value="all"]')).toBeChecked();
  await expect(page.locator(".automation-ai")).toContainText("fake · http://localhost:11434/v1");
  return page.locator('.automation-form button[type="submit"]');
}

for (const scenario of ["새로고침", "앱 재시작", "렌더러 비정상 종료"] as const) {
  test(`AI 규칙 저장 직후 ${scenario} 복구에서 입력을 재전송하거나 같은 규칙을 다시 만들지 않는다`, async ({ playwright, browserName, baseURL, channel }) => {
    const profile = await mkdtemp(join(tmpdir(), "iyagi-automation-"));
    const saved: AutomationRule[] = [];
    const calls: string[] = [];
    const launch = () => playwright[browserName].launchPersistentContext(profile, {
      headless: true,
      channel: browserName === "chromium" ? channel : undefined,
    });
    let context = await launch();
    try {
      await connect(context, saved, calls);
      let page = context.pages()[0];
      await page.goto(baseURL!);
      // 새 프로필을 잘못 열어 저장소 검사가 무조건 통과하는 경우를 잡는다.
      await page.evaluate(() => localStorage.setItem("recovery-profile", "original"));
      // 초점은 셸이 열리기 전에도 온다. 그때 친 글자는 받을 셸이 아직 없다.
      await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
      await expect(page.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
      await page.keyboard.type(manual);
      await expect.poll(() => calls.map(call => call.split(":").at(-1)).join("")).toBe(manual);
      expect(new Set(calls.map(call => call.split(":")[1])).size).toBe(1);
      calls.length = 0;
      await (await compose(page)).click();
      await expect.poll(() => saved.length).toBe(1);
      expect(JSON.stringify(saved)).not.toContain(manual);
      if (scenario === "새로고침") {
        await page.reload();
      } else {
        if (scenario === "렌더러 비정상 종료") {
          await crashRenderer(page, browserName);
        }
        await context.close();
        context = await launch();
        await connect(context, saved, calls);
        page = context.pages()[0];
        await page.goto(baseURL!);
      }
      await expect(page.locator(".automation-button")).toHaveAccessibleDescription(/규칙 1개 실행 중/);
      expect(calls).toEqual(["create"]);
      expect(await page.evaluate(() => localStorage.getItem("recovery-profile"))).toBe("original");
      const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
      expect(storage).not.toContain(goal);
      expect(storage).not.toContain(manual);
      // 모의 PTY는 웹뷰와 함께 사라진다. 복구한 전체 대상 규칙을 새 세션에서 확인한다.
      // 새로고침하면 자동 입력 화면도 복원되므로 먼저 터미널로 돌아간다.
      const restored = page.locator(".automation-page:visible");
      await expect(restored.or(page.getByTestId("new-tab-button").filter({ visible: true }))).toBeVisible();
      if (await restored.isVisible()) {
        await page.getByRole("button", { name: /^터미널로/ }).click();
      }
      await page.getByTestId("new-tab-button").click();
      await page.locator(".empty-actions button").first().click();
      const submit = await compose(page);
      await expect(page.locator(".automation-rule")).toHaveCount(1);
      await expect(submit).toHaveAccessibleName("기존 규칙 보기");
      await expect(submit).toHaveAccessibleDescription(/이미 실행 중/);
      await page.locator(".automation-side input[type=search]").fill("숨겨진 규칙");
      await submit.click();
      await expect(page.locator(".automation-status")).toBeFocused();
      await expect(page.locator("#automation-goal")).toHaveValue(goal);
      expect(await page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).rules.length)).toBe(1);
      expect(calls).toEqual(["create"]);
    } finally {
      await context.close();
      await rm(profile, { recursive: true, force: true });
    }
  });
}
