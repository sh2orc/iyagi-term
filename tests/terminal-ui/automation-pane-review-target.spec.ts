import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 분할 창의 "검토" 창은 화면 가운데에 뜬다. 같은 규칙이 여러 터미널에 제안을 내면 창마다 규칙 이름도 글도 같아
 * 어느 터미널에 보낼 제안인지 창에서는 알 수 없었다 — 창이 그 터미널을 자동 입력 화면과 같은 이름으로 밝히고,
 * 승인은 그 터미널에만 닿는다.
 * 한 터미널에서 두 규칙의 제안이 기다리면 결정하자마자 다음 제안이 같은 자리에 들어온다 — 승인을 연달아 누르면
 * 읽지 않은 다음 제안까지 보냈다.
 */

/** 터미널을 `panes`개로 나누고, 모든 터미널이 대상인 보호 AI 규칙마다 터미널별 제안을 기다리게 한다. */
async function pendingReviews(page: Page, panes: number, rules: string[]) {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toHaveCount(1);
  const darwin = await page.evaluate(async () => {
    const path = "/src/features/terminal/shortcuts.ts";
    return (await import(path) as typeof import("../../src/features/terminal/shortcuts")).currentPlatform() === "darwin";
  });
  for (let n = 2; n <= panes; n++) {
    await page.locator(".terminal-view").first().click();
    await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
    await expect(live).toHaveCount(n);
  }
  await page.evaluate(async (names) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
    for (const name of names) {
      const rule = await client.automationCreate({ spec: {
        name, target: { kind: "all" }, trigger: { kind: "every", interval_ms: 3_600_000 },
        text: "", writer: { goal: "검토" }, protected: true, submit: true, pause_on_user_input: true,
      } });
      await client.automationUpdate({ rule_id: rule.rule_id, action: "fire_now" });
    }
    // 제안은 터미널마다 다른 글이다 — 창이 그 터미널의 제안을 보이는지 글로 가린다.
    const { rules, history } = await client.automationList();
    for (const rule of rules) {
      for (const target of rule.targets) target.pending_text = `${rule.spec.name} · ${target.session_id.slice(0, 8)}에 보낼 지시`;
    }
    client.seedAutomationRules(rules, history);
    const path = "/src/features/automation/automationStore.ts";
    const { useAutomationStore } = await import(path) as typeof import("../../src/features/automation/automationStore");
    await useAutomationStore.getState().refresh(client);
  }, rules);
  await expect(page.locator(".pane-review-open")).toHaveCount(panes);
}

/** 규칙 이름 → 세션 → 보낸 횟수. */
const delivered = (page: Page) => page.evaluate(async () => {
  const { rules } = await window.__mockDaemon!.client.automationList();
  return Object.fromEntries(rules.map(rule =>
    [rule.spec.name, Object.fromEntries(rule.targets.map(target => [target.session_id.slice(0, 8), target.fires]))]));
});

// 제목이 한 줄에 들지 않는 규칙 이름 — 터미널 이름은 제목 끝에 온다.
const RULE = "테스트 실패 원인을 확인하고 다음 단계를 제안";

test("분할한 세 터미널의 검토 창은 저마다 그 터미널을 자동 입력 화면과 같은 이름으로 밝히고, 승인은 그 터미널에만 전달된다", async ({ page }) => {
  await pendingReviews(page, 3, [RULE]);

  // 자동 입력 화면이 부르는 이름 — 제안 글(세션마다 다르다)로 터미널을 가린다.
  await page.locator(".automation-button").click();
  const rows = page.locator(".automation-target");
  await expect(rows).toHaveCount(3);
  const pageNames = new Map<string, string>();
  for (const row of await rows.all()) {
    pageNames.set(await row.locator("[data-pending-review]").innerText(), await row.locator(".automation-target-name").innerText());
  }
  expect([...pageNames.values()].sort()).toEqual(["탭 1 · zsh #1", "탭 1 · zsh #2", "탭 1 · zsh #3"]);
  await rows.first().locator(".automation-target-name").click();

  const panes = page.locator(".terminal-pane");
  await expect(panes).toHaveCount(3);
  const sessions = await panes.evaluateAll(async (elements) => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path) as typeof import("../../src/store/workbenchStore");
    const state = useWorkbenchStore.getState().panes;
    return elements.map(element => state[element.getAttribute("data-leaf-id")!].sessionId!.slice(0, 8));
  });
  const dialog = page.locator("dialog.pane-review-dialog");
  const sent = Object.fromEntries(sessions.map(session => [session, 0]));
  expect(await delivered(page)).toEqual({ [RULE]: sent });

  // 가운데 터미널부터 — 창을 연 차례가 아니라 그 창의 터미널에 간다.
  for (const index of [1, 0, 2]) {
    const text = `${RULE} · ${sessions[index]}에 보낼 지시`;
    const name = `탭 1 · zsh #${index + 1}`;
    // 세 창의 검토 단추는 이름이 같다(규칙도 제안의 첫 줄도 같을 수 있다) — 창이 떠야 터미널이 갈린다.
    await panes.nth(index).locator(".pane-review-open").click();
    await expect(dialog.locator("pre")).toHaveText(text);
    expect(pageNames.get(text)).toBe(name);
    await expect(page.getByRole("dialog", { name: `AI 입력 검토 · ${RULE} · ${name}`, exact: true })).toBeVisible();
    await expect(dialog.getByRole("heading")).toHaveText(`AI 입력 검토 · ${RULE} · ${name}`);
    // 긴 제목은 줄을 바꾼다 — 끝에 온 터미널 이름이 창 밖으로 밀려 가로로 끌어야 보이면 안 된다.
    expect(await dialog.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
    await dialog.getByRole("button", { name: "승인", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    sent[sessions[index]] = 1;
    await expect.poll(() => delivered(page)).toEqual({ [RULE]: sent });
  }
});

test("한 터미널에서 두 규칙의 제안이 기다릴 때 승인을 연달아 눌러도 읽지 않은 다음 제안은 보내지 않는다 (가상 시계)", async ({ page }) => {
  await page.clock.install();
  await pendingReviews(page, 1, ["첫 규칙", "둘째 규칙"]);
  const session = Object.keys((await delivered(page))["첫 규칙"])[0];
  await page.locator(".pane-review-open").click();
  const dialog = page.locator("dialog.pane-review-dialog");
  const heading = dialog.getByRole("heading");
  // 어느 규칙이 먼저 뜨는지는 목록 순서에 달렸다 — 뜬 쪽을 읽는다.
  const first = (await heading.innerText()).includes("첫 규칙") ? "첫 규칙" : "둘째 규칙";
  const second = first === "첫 규칙" ? "둘째 규칙" : "첫 규칙";
  await expect(dialog.locator("pre")).toHaveText(`${first} · ${session}에 보낼 지시`);
  const approve = dialog.getByRole("button", { name: "승인", exact: true });
  const box = (await approve.boundingBox())!;
  const press = () => page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  const fires = async () => {
    const all = await delivered(page);
    return { [first]: all[first][session], [second]: all[second][session] };
  };

  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await press();
  // 승인하자마자 다음 규칙의 제안이 같은 자리에 들어온다 — 승인 단추도 같은 자리다.
  await expect(heading).toContainText(second);
  await expect(dialog.locator("pre")).toHaveText(`${second} · ${session}에 보낼 지시`);
  expect(await approve.boundingBox()).toEqual(box);
  expect(await fires()).toEqual({ [first]: 1, [second]: 0 });

  // 더블클릭의 둘째 누름(바로)과 0.45초 뒤의 누름은 앞 제안에 누른 것이다 — 새 제안은 그대로 기다린다.
  await press();
  await page.clock.fastForward(450);
  await press();
  await expect(approve).toBeEnabled();
  expect(await fires()).toEqual({ [first]: 1, [second]: 0 });

  // 읽을 틈(0.5초)이 지난 뒤의 누름은 새 제안을 승인한다.
  await page.clock.fastForward(100);
  await press();
  await page.clock.resume();
  await expect(dialog).toHaveCount(0);
  await expect.poll(fires).toEqual({ [first]: 1, [second]: 1 });
});
