import { expect, test, type Page } from "@playwright/test";
import { expandRuleCard, prepare } from "../mission-ui/helpers";
import type { RpcClientError } from "../../src/features/daemon/client";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationRule } from "../../src/generated/AutomationRule";

/**
 * "모두 재개 (n)"는 규칙마다 따로 보낸다. 일부가 거절되면 그 규칙은 멈춘 채로 남는데, 알림은 거절된 수와
 * 첫 이유만 몇 초 보인다 — 어느 규칙이 왜 켜지지 않았는지는 그 규칙의 카드에 남아야 다음에 할 일을 안다
 * (끝 시각이 지난 규칙은 편집, 실행 상태가 바뀐 규칙은 다시 재개).
 */
test("모두 재개가 일부 규칙에서 거절되면 켜지지 않은 규칙마다 이유를 카드에 남기고 다시 재개하면 치운다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(async () => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const paused = (rule_id: string, at: number): AutomationRule => ({
      rule_id, status: "paused", created_at_ms: at, updated_at_ms: at, targets: [],
      spec: {
        name: rule_id, target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "continue", submit: true, pause_on_user_input: true,
      },
    });
    client.seedAutomationRules([paused("r-ok", 1), paused("r-late", 2), paused("r-moved", 3)]);
    // 데몬이 재개를 거절하는 두 가지: 멈춰 둔 사이 끝 시각이 지난 규칙, 실행 상태가 바뀐 규칙.
    const refusals = new Map<string, RpcClientError>([
      ["r-late", new RpcClientError("INVALID_ARGUMENT", "the end time has already passed — pick a later time")],
      ["r-moved", new RpcClientError("REVISION_CONFLICT", "execution changed", false,
        { reason_code: "automation_execution_changed" })],
    ]);
    const resumes: string[] = [];
    Object.assign(window, { refusals, resumes });
    const update = client.automationUpdate.bind(client);
    client.automationUpdate = async (params) => {
      if (params.action === "resume") {
        resumes.push(params.rule_id);
        const refusal = refusals.get(params.rule_id);
        if (refusal) throw refusal;
      }
      return update(params);
    };
  });
  const resumes = () => page.evaluate(() => (window as unknown as { resumes: string[] }).resumes);
  const late = "처리하지 못했습니다: the end time has already passed — pick a later time";
  const moved = "다른 곳에서 실행 상태가 바뀌어 요청을 적용하지 않았습니다. 최신 상태를 확인하세요.";
  const card = (id: string) => page.locator(`#automation-rule-${id}`);

  await page.locator(".automation-button").click();
  const resumeAll = page.getByTestId("resume-all-automation");
  await expect(resumeAll).toHaveText("모두 재개 (3)", { timeout: 25_000 });
  for (const id of ["r-ok", "r-late", "r-moved"]) await expect(card(id).getByRole("alert")).toHaveCount(0);

  await resumeAll.click();
  await expect(page.locator(".toast")).toHaveText(`규칙 2개의 재개를 확인하지 못했습니다. ${late}`);
  expect((await resumes()).sort()).toEqual(["r-late", "r-moved", "r-ok"]);
  // 하나는 켜졌고 둘은 멈춘 채다 — 머리줄 단추는 켜진 규칙을 세는 "모두 멈춤"으로 바뀐다.
  await expect(page.getByTestId("pause-all-automation")).toHaveText("모두 멈춤 (1)");
  await expect(card("r-ok").getByRole("button", { name: /^멈춤/ })).toBeVisible();
  await expect(card("r-late").getByRole("button", { name: /^재개/ })).toBeEnabled();
  await expect(card("r-moved").getByRole("button", { name: /^재개/ })).toBeEnabled();
  // 켜지지 않은 규칙마다 제 이유가 남는다(알림이 보인 첫 이유만이 아니다). 켜진 규칙에는 없다.
  await expect(card("r-late").getByRole("alert")).toHaveText(late);
  await expect(card("r-moved").getByRole("alert")).toHaveText(moved);
  await expect(card("r-ok").getByRole("alert")).toHaveCount(0);

  // 알림이 사라진 뒤에도 남아 있다.
  await expect(page.locator(".toast")).toHaveCount(0, { timeout: 15_000 });
  await expect(card("r-late").getByRole("alert")).toHaveText(late);
  await expect(card("r-moved").getByRole("alert")).toHaveText(moved);

  // 복구: 데몬이 받아 주면 그 카드의 "재개"로 켜지고 이유가 사라진다. 다른 규칙의 이유는 그대로다.
  await page.evaluate(() => (window as unknown as { refusals: Map<string, unknown> }).refusals.delete("r-moved"));
  await card("r-moved").getByRole("button", { name: /^재개/ }).click();
  await expect(page.getByTestId("pause-all-automation")).toHaveText("모두 멈춤 (2)");
  await expect(card("r-moved").getByRole("alert")).toHaveCount(0);
  await expect(card("r-late").getByRole("alert")).toHaveText(late);
  expect(await resumes()).toHaveLength(4);
});

test("모두 재개가 모두 받아들여지면 카드에 남은 지난 거절 이유를 치운다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(async () => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const paused = (rule_id: string, at: number): AutomationRule => ({
      rule_id, status: "paused", created_at_ms: at, updated_at_ms: at, targets: [],
      spec: {
        name: rule_id, target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "continue", submit: true, pause_on_user_input: true,
      },
    });
    client.seedAutomationRules([paused("r-one", 1), paused("r-two", 2)]);
    // 첫 "모두 재개"의 두 요청만 거절한다.
    let refusals = 2;
    const update = client.automationUpdate.bind(client);
    client.automationUpdate = async (params) => {
      if (params.action === "resume" && refusals-- > 0) throw new RpcClientError("INVALID_STATE", "boom-" + params.rule_id);
      return update(params);
    };
  });
  const card = (id: string) => page.locator(`#automation-rule-${id}`);

  await page.locator(".automation-button").click();
  const resumeAll = page.getByTestId("resume-all-automation");
  await expect(resumeAll).toHaveText("모두 재개 (2)", { timeout: 25_000 });
  await resumeAll.click();
  await expect(card("r-one").getByRole("alert")).toHaveText("처리하지 못했습니다: boom-r-one");
  await expect(card("r-two").getByRole("alert")).toHaveText("처리하지 못했습니다: boom-r-two");
  // 아무것도 켜지지 않았으니 같은 단추로 다시 시도한다.
  await expect(resumeAll).toHaveText("모두 재개 (2)");
  await expect(resumeAll).toBeEnabled();

  await resumeAll.click();
  await expect(page.locator(".toast")).toHaveText("규칙 2개를 재개했습니다.");
  await expect(page.getByTestId("pause-all-automation")).toHaveText("모두 멈춤 (2)");
  await expect(card("r-one").getByRole("alert")).toHaveCount(0);
  await expect(card("r-two").getByRole("alert")).toHaveCount(0);
});

/**
 * 거절된 이유는 화면이 아니라 규칙에 남는다: 터미널을 보러 갔다 돌아와도, 응답이 화면을 떠난 뒤에 와도 카드에 있다.
 * 그 규칙이 재개되면 사라지고, 다시 나타나지 않는다.
 */
test.describe("화면을 떠났다 돌아온다", () => {
  /** 멈춘 규칙 셋을 두고, `refusals`에 든 규칙의 재개를 거절한다. `held`면 `release()`까지 재개의 답을 붙잡는다. */
  async function open(page: Page, held = false) {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
    await page.evaluate(async (held) => {
      const { RpcClientError } = await import("/src/features/daemon/client.ts");
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const paused = (rule_id: string, at: number): AutomationRule => ({
        rule_id, status: "paused", created_at_ms: at, updated_at_ms: at, targets: [],
        spec: {
          name: rule_id, target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
          text: "continue", submit: true, pause_on_user_input: true,
        },
      });
      client.seedAutomationRules([paused("r-ok", 1), paused("r-late", 2), paused("r-moved", 3)]);
      const refusals = new Map<string, RpcClientError>([
        ["r-late", new RpcClientError("INVALID_ARGUMENT", "the end time has already passed — pick a later time")],
        ["r-moved", new RpcClientError("REVISION_CONFLICT", "execution changed", false,
          { reason_code: "automation_execution_changed" })],
      ]);
      let release!: () => void;
      const answer = new Promise<void>((resolve) => { release = resolve; });
      Object.assign(window, { refusals, release });
      const update = client.automationUpdate.bind(client);
      client.automationUpdate = async (params) => {
        if (params.action === "resume") {
          if (held) await answer;
          const refusal = refusals.get(params.rule_id);
          if (refusal) throw refusal;
        }
        return update(params);
      };
    }, held);
    await page.locator(".automation-button").click();
    await expect(page.getByTestId("resume-all-automation")).toHaveText("모두 재개 (3)", { timeout: 25_000 });
  }
  const late = "처리하지 못했습니다: the end time has already passed — pick a later time";
  const moved = "다른 곳에서 실행 상태가 바뀌어 요청을 적용하지 않았습니다. 최신 상태를 확인하세요.";
  const reason = (page: Page, id: string) => page.locator(`#automation-rule-${id}`).getByRole("alert");
  const toTerminal = async (page: Page) => {
    await page.locator(".automation-return").click();
    await expect(page.locator("main.automation-page")).toHaveCount(0);
  };
  const back = async (page: Page) => {
    await page.locator(".automation-button").click();
    await expect(page.locator(".automation-rule")).toHaveCount(3);
  };

  test("모두 재개가 거절된 이유는 돌아와도 카드에 남고 재개에 성공하면 사라진다", async ({ page }) => {
    await open(page);
    await page.getByTestId("resume-all-automation").click();
    await expect(reason(page, "r-late")).toHaveText(late);
    await expect(reason(page, "r-moved")).toHaveText(moved);

    await toTerminal(page);
    await back(page);
    await expect(page.getByTestId("pause-all-automation")).toHaveText("모두 멈춤 (1)");
    await expect(reason(page, "r-late")).toHaveText(late);
    await expect(reason(page, "r-moved")).toHaveText(moved);
    await expect(reason(page, "r-ok")).toHaveCount(0);

    // 데몬이 받아 주면 그 카드의 "재개"로 켜지고 이유가 사라진다 — 떠났다 돌아와도, 다시 멈춰도 돌아오지 않는다.
    await page.evaluate(() => (window as unknown as { refusals: Map<string, unknown> }).refusals.delete("r-moved"));
    await page.locator("#automation-rule-r-moved").getByRole("button", { name: /^재개/ }).click();
    await expect(page.getByTestId("pause-all-automation")).toHaveText("모두 멈춤 (2)");
    await expect(reason(page, "r-moved")).toHaveCount(0);
    await toTerminal(page);
    await back(page);
    await expect(reason(page, "r-moved")).toHaveCount(0);
    await expect(reason(page, "r-late")).toHaveText(late);
    await page.locator("#automation-rule-r-moved").getByRole("button", { name: /^멈춤/ }).click();
    await expect(page.locator("#automation-rule-r-moved").getByRole("button", { name: /^재개/ })).toBeVisible();
    await expect(reason(page, "r-moved")).toHaveCount(0);
    await expect(reason(page, "r-late")).toHaveText(late);
  });

  test("응답이 화면을 떠난 뒤에 와도, 카드 하나의 재개가 거절돼도 돌아오면 이유가 있다", async ({ page }) => {
    await open(page, true);
    await page.getByTestId("resume-all-automation").click();
    await toTerminal(page);
    await page.evaluate(() => (window as unknown as { release(): void }).release());
    await expect(page.locator(".toast")).toHaveText(`규칙 2개의 재개를 확인하지 못했습니다. ${late}`);
    await back(page);
    await expect(reason(page, "r-late")).toHaveText(late);
    await expect(reason(page, "r-moved")).toHaveText(moved);
    await expect(reason(page, "r-ok")).toHaveCount(0);

    // 카드 하나의 "재개"가 다른 이유로 거절되면 그 이유로 바뀌고, 그것도 돌아온 뒤에 남는다.
    await page.evaluate(async () => {
      const { RpcClientError } = await import("/src/features/daemon/client.ts");
      (window as unknown as { refusals: Map<string, unknown> }).refusals.set("r-moved", new RpcClientError("INVALID_STATE", "boom"));
    });
    await page.locator("#automation-rule-r-moved").getByRole("button", { name: /^재개/ }).click();
    await expect(reason(page, "r-moved")).toHaveText("처리하지 못했습니다: boom");
    await toTerminal(page);
    await back(page);
    await expect(reason(page, "r-moved")).toHaveText("처리하지 못했습니다: boom");
    await expect(reason(page, "r-late")).toHaveText(late);
  });

  /** 그 규칙의 카드에서 편집 폼을 열어 보낼 글을 고치고 저장을 누른다. */
  async function edit(page: Page, id: string, text: string) {
    const card = page.locator(`#automation-rule-${id}`);
    await expandRuleCard(card);
    await card.getByRole("button", { name: /^편집/ }).click();
    await expect(page.locator("#automation-name")).toHaveValue(id);
    await page.locator("#automation-text").fill(text);
    await page.locator('.automation-form button[type="submit"]').click();
  }
  const savedPaused = "자동 입력 규칙을 고쳤습니다 — 멈춘 규칙이라 ‘재개’를 눌러야 다시 돕니다";
  const stored = (page: Page, id: string) => page.evaluate(async (id) =>
    (await window.__mockDaemon!.client.automationList()).rules.find(rule => rule.rule_id === id)?.spec.text, id);

  test("편집을 저장하면 그 규칙의 지난 거절 이유가 사라지고, 저장이 거절되면 남는다", async ({ page }) => {
    await open(page);
    await page.getByTestId("resume-all-automation").click();
    await expect(reason(page, "r-late")).toHaveText(late);
    await expect(reason(page, "r-moved")).toHaveText(moved);

    // 저장이 거절되면 규칙은 그대로다 — 재개가 거절된 이유도 그대로 둔다.
    await page.evaluate(async () => {
      const { RpcClientError } = await import("/src/features/daemon/client.ts");
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const update = client.automationUpdate.bind(client);
      let refuse = true;
      client.automationUpdate = async (params) => {
        if (params.spec && refuse) {
          refuse = false;
          throw new RpcClientError("INVALID_ARGUMENT", "bad spec");
        }
        return update(params);
      };
    });
    await edit(page, "r-late", "continue later");
    await expect(page.locator(".automation-form").getByRole("alert").filter({ hasText: "bad spec" })).toBeVisible();
    expect(await stored(page, "r-late")).toBe("continue");
    await expect(reason(page, "r-late")).toHaveText(late);

    // 저장되면 고친 규칙의 이유만 사라진다. 규칙은 멈춘 채다 — 떠났다 돌아와도 이유는 돌아오지 않는다.
    await page.locator('.automation-form button[type="submit"]').click();
    await expect(page.locator(".toast")).toHaveText(savedPaused);
    expect(await stored(page, "r-late")).toBe("continue later");
    await expect(reason(page, "r-late")).toHaveCount(0);
    await expect(reason(page, "r-moved")).toHaveText(moved);
    await expect(page.locator("#automation-rule-r-late").getByRole("button", { name: /^재개/ })).toBeVisible();
    await toTerminal(page);
    await back(page);
    await expect(reason(page, "r-late")).toHaveCount(0);
    await expect(reason(page, "r-moved")).toHaveText(moved);
  });

  test("카드의 재개가 거절된 규칙도 화면에 머문 채 편집을 저장하면 이유가 사라진다", async ({ page }) => {
    await open(page);
    const card = page.locator("#automation-rule-r-moved");
    await card.getByRole("button", { name: /^재개/ }).click();
    await expect(reason(page, "r-moved")).toHaveText(moved);

    await edit(page, "r-moved", "continue elsewhere");
    await expect(page.locator(".toast")).toHaveText(savedPaused);
    expect(await stored(page, "r-moved")).toBe("continue elsewhere");
    await expect(reason(page, "r-moved")).toHaveCount(0);
    await toTerminal(page);
    await back(page);
    await expect(reason(page, "r-moved")).toHaveCount(0);

    // 고친 뒤의 재개가 다시 거절되면 새 이유가 붙는다.
    await card.getByRole("button", { name: /^재개/ }).click();
    await expect(reason(page, "r-moved")).toHaveText(moved);
  });
});

