import { expect, test, type Locator, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { expandRuleCard, prepare } from "../mission-ui/helpers";

async function open(page: Page, two = false) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  if (two) {
    await page.getByTestId("new-tab-button").click();
    await page.getByRole("button", { name: "새 터미널", exact: true }).click();
    await expect(page.locator('.pane-body[data-phase="live"]').last()).toBeVisible();
  }
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "original", api_key: "never-copy-the-key" });
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-versions");
  await panel.locator("summary").press("Enter");
  await expect(panel.getByLabel("제공자 모델")).toHaveValue("original");
  return panel;
}

async function approve(panel: Locator) {
  await panel.getByRole("button", { name: "초안 검증" }).press("Enter");
  await panel.getByRole("button", { name: "변경사항 비교" }).press("Enter");
  await expect(panel.getByRole("region", { name: "게시 전 변경사항" })).toBeVisible();
  const approve = panel.getByRole("button", { name: "설정 승인" });
  await expect(approve).toBeDisabled();
  await panel.getByRole("checkbox", { name: /변경사항과 터미널/ }).press("Space");
  await approve.press("Enter");
  await expect(panel.getByRole("status")).toContainText("승인 완료");
  await expect(panel.getByRole("status")).toBeFocused();
}

async function publish(panel: Locator) {
  const publish = panel.getByRole("button", { name: "승인한 버전 게시" });
  await expect(publish).toBeDisabled();
  const keyboard = panel.page().keyboard;
  const tab = test.info().project.name === "webkit" ? "Alt+Tab" : "Tab";
  await keyboard.press(tab);
  await expect(panel.getByRole("checkbox", { name: "이 버전을 규칙에 적용합니다" })).toBeFocused();
  await keyboard.press("Space");
  await keyboard.press(tab);
  await expect(publish).toBeFocused();
  await keyboard.press("Enter");
  await expect(panel.getByRole("status")).toContainText("게시 완료");
}

test("키보드로 버전 관리 대상을 바꾸고 다시 조회하면 각 요청을 시작한 곳에서 탐색을 이어간다", async ({ page, browserName }) => {
  const panel = await open(page);
  const gate = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationCreate({ spec: {
      name: "Keyboard", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "키보드 검토" }, protected: true, submit: false, pause_on_user_input: true,
    } });
    const path = "/src/features/automation/automationStore.ts";
    await (await import(path)).useAutomationStore.getState().refresh(client);
    const versions = client.automationVersions.bind(client);
    let release!: () => void;
    client.automationVersions = async request => {
      if (request.action === "read") await new Promise<void>(resolve => { release = resolve; });
      return versions(request);
    };
    return () => release();
  });
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  const select = panel.getByLabel("버전 관리 대상");
  const reload = panel.getByRole("button", { name: "버전 다시 조회" });
  await expect(panel.locator("summary")).toBeFocused();
  for (const [control, key] of [[select, "k"], [reload, "Enter"]] as const) {
    await page.keyboard.press(tab);
    await expect(control).toBeFocused();
    await page.keyboard.press(key);
    await expect(control).toBeDisabled();
    await gate.evaluate(release => release());
    await expect(panel.getByLabel("목표 프롬프트")).toHaveValue("키보드 검토");
    await expect(control).toBeFocused();
  }
  await page.keyboard.press(tab);
  await expect(panel.getByLabel("버전 규칙 이름")).toBeFocused();
});

test("버전 관리에서 Escape와 닫기는 패널을 연 제목이나 가져오기 버튼으로 돌아간다", async ({ page }) => {
  const panel = await open(page);
  const summary = panel.locator(":scope > summary");
  const goal = panel.getByLabel("목표 프롬프트");
  const close = panel.getByRole("button", { name: "버전 관리 닫기" });
  await goal.fill("편집 중");
  await page.keyboard.press("Escape");
  await expect(goal).toBeHidden();
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(goal).toHaveValue("편집 중");
  await close.press("Enter");
  await expect(goal).toBeHidden();
  await expect(summary).toBeFocused();

  await page.locator(".automation-ai-intro button").press("Enter");
  await page.locator("#automation-goal").fill("가져온 목표");
  const trigger = page.getByRole("button", { name: "작성한 규칙을 버전 관리로 가져오기" });
  for (const action of ["Escape", "닫기", "접기"]) {
    await trigger.press("Enter");
    await expect(goal).toHaveValue("가져온 목표");
    await expect(summary).toBeFocused();
    if (action === "닫기") await close.press("Space");
    else await page.keyboard.press(action === "접기" ? "Enter" : "Escape");
    await expect(goal).toBeHidden();
    await expect(trigger).toBeFocused();
  }
  await summary.press("Enter");
  await expect(goal).toHaveValue("가져온 목표");
  await page.keyboard.press("Escape");
  await expect(summary).toBeFocused();
  await expect(goal).toBeHidden();
});

test("버전 초안 삭제에서 Enter를 길게 눌러도 확인 단계가 유지된다", async ({ page }) => {
  const panel = await open(page);
  await panel.getByLabel("버전 규칙 이름").fill("검토");
  await panel.getByLabel("목표 프롬프트").fill("저장한 목표");
  await panel.getByRole("button", { name: "버전 초안 저장" }).click();
  const discard = panel.getByRole("button", { name: "초안 삭제" });
  const keep = panel.getByRole("button", { name: "초안 유지" });
  await discard.focus();
  await page.keyboard.down("Enter");
  await expect(keep).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(keep).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Enter");
  await expect(discard).toBeEnabled();
  await expect(keep).toBeHidden();
});

test("버전 초안 삭제 확인에서 Esc를 누르면 자동 입력 화면과 편집 중인 목표를 유지한다", async ({ page }) => {
  const panel = await open(page);
  await panel.getByLabel("버전 규칙 이름").fill("검토");
  const goal = panel.getByLabel("목표 프롬프트");
  await goal.fill("저장한 목표");
  await panel.getByRole("button", { name: "버전 초안 저장" }).click();
  await expect(panel.getByRole("status")).toContainText("검증 대기");
  await goal.fill("편집 중인 목표");
  const discard = panel.getByRole("button", { name: "초안 삭제" });
  await discard.press("Enter");
  await panel.getByRole("button", { name: "삭제 확인" }).press("Escape");
  await expect(panel).toBeVisible();
  await expect(discard).toBeVisible();
  await expect(goal).toBeEnabled();
  await expect(goal).toHaveValue("편집 중인 목표");
  await expect(panel.getByRole("status")).toBeFocused();
});

test("키보드로 초안을 검증·비교·승인하고 두 번째 버전에서 롤백한 후 위험 임계값을 적용한다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 540 });
  const panel = await open(page);
  await panel.getByLabel("버전 규칙 이름").fill("출시 검토");
  const prompt = panel.getByLabel("목표 프롬프트");
  await prompt.fill("첫 단계 검토");
  await panel.getByLabel("추가 확인 위험 임계값").selectOption("always");
  await panel.getByRole("button", { name: "버전 초안 저장" }).press("Enter");
  await expect(panel.getByRole("status")).toContainText("검증 대기");
  await panel.locator("summary").press("Enter");
  await expect(prompt).toHaveCount(0);
  await panel.locator("summary").press("Enter");
  await expect(prompt).toHaveValue("첫 단계 검토");
  await approve(panel);
  await expect(panel).not.toContainText("never-copy-the-key");
  await publish(panel);
  await expect(page.getByRole("button", { name: "재개 · 출시 검토" })).toBeVisible();
  await prompt.fill("두 번째 단계 검토");
  await panel.getByLabel("제공자 모델").fill("second");
  await panel.getByLabel("추가 확인 위험 임계값").selectOption("submit");
  await panel.getByRole("button", { name: "버전 초안 저장" }).press("Enter");
  await approve(panel);
  const changes = panel.locator(".version-diff");
  await expect(changes).toContainText("첫 단계 검토");
  await expect(changes).toContainText("두 번째 단계 검토");
  await expect(changes).toContainText("second");
  await publish(panel);
  await panel.getByRole("button", { name: "v1 롤백 초안 만들기" }).press("Enter");
  await expect(prompt).toHaveValue("첫 단계 검토");
  await expect(panel.getByRole("list", { name: "게시 이력" })).toContainText("v2 현재 버전");
  await approve(panel);
  await publish(panel);
  await expect(panel.getByRole("listitem").first()).toContainText("v3 현재 버전");
  await expect(panel.getByRole("listitem").first()).toContainText("v1에서 복원");
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.getByRole("button", { name: "재개 · 출시 검토" }).press("Enter");
  await page.getByRole("button", { name: "지금 작성 · 출시 검토" }).press("Enter");
  const send = page.getByRole("button", { name: /^입력만 승인 · 출시 검토/ });
  await expect(send).toBeDisabled();
  await page.getByRole("checkbox", { name: /명령 전체와 적용 대상/ }).press("Space");
  await send.press("Enter");
  await expect(page.locator(".automation-target .review-approved")).toBeVisible();
});

test("승인 후 기준 설정이 바뀌면 게시 대기 대신 초안 미적용과 재승인 절차를 알린다", async ({ page }) => {
  const panel = await open(page);
  const id = await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "현재 목표" }, protected: true, submit: false, pause_on_user_input: true,
    } });
    const path = "/src/features/automation/automationStore.ts";
    await (await import(path)).useAutomationStore.getState().refresh(client);
    return rule.rule_id;
  });
  await panel.getByLabel("버전 관리 대상").selectOption(id);
  const goal = panel.getByLabel("목표 프롬프트");
  await expect(goal).toHaveValue("현재 목표");
  await goal.fill("새 목표");
  await panel.getByRole("button", { name: "버전 초안 저장" }).click();
  await approve(panel);
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
    base_url: "http://localhost:11434/v1", model: "changed",
  }));
  await panel.getByRole("button", { name: "버전 다시 조회" }).click();
  await expect(panel.getByRole("alert")).toContainText("기준 규칙");
  await expect(panel.getByRole("status")).toContainText(/초안 미적용.*검증.*비교.*승인/);
  await expect(panel.getByRole("status")).not.toContainText("게시 대기");
  await expect(panel.getByRole("button", { name: "승인한 버전 게시" })).toHaveCount(0);
  await expect(goal).toHaveValue("새 목표");
  const rules = await page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).rules);
  expect(rules).toMatchObject([{ status: "active", spec: { writer: { goal: "현재 목표" } } }]);
  await panel.getByRole("button", { name: /초안 덮어쓰기/ }).click();
  await expect(panel.getByRole("status")).toContainText("검증 대기");
  await approve(panel);
});

test("오래된 초안을 다시 승인해도 게시 전까지 승인된 v1의 목표로 실행한다", async ({ page }) => {
  const panel = await open(page);
  const goal = panel.getByLabel("목표 프롬프트");
  const save = panel.getByRole("button", { name: "버전 초안 저장" });
  const status = panel.getByRole("status");
  await panel.getByLabel("버전 규칙 이름").fill("검토");
  await goal.fill("기존 목표");
  await save.click();
  await approve(panel);
  await publish(panel);
  await page.getByRole("button", { name: "재개 · 검토" }).click();

  const card = page.locator(".automation-rule");
  const checkCurrent = async () => {
    await expect(card.getByText("실행 중", { exact: true })).toBeVisible();
    await expandRuleCard(card);
    await expect(card.locator(".automation-rule-meta")).toBeVisible();
    await expect(card.locator(".automation-rule-meta")).toContainText("기존 목표");
    await expect(card).not.toContainText("새 목표");
    const history = panel.getByRole("list", { name: "게시 이력" });
    await expect(history.getByRole("listitem")).toHaveCount(1);
    await expect(history.getByText("v1 현재 버전", { exact: true })).toBeVisible();
  };
  await checkCurrent();
  await goal.fill("새 목표");
  await save.click();
  await approve(panel);
  // 다른 창에서 기준 규칙의 우선순위만 바꿔 승인된 초안을 만료시킨다.
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { rules } = await client.automationList();
    rules[0].spec.priority = 7;
    client.seedAutomationRules(rules);
    const path = "/src/features/automation/automationStore.ts";
    await (await import(path)).useAutomationStore.getState().refresh(client);
  });
  await panel.getByRole("button", { name: "버전 다시 조회" }).click();
  await expect(status).toBeVisible();
  await expect(status).toHaveText("초안 미적용 · 초안을 다시 저장한 뒤 검증, 변경사항 비교, 설정 승인을 진행하세요.");
  await expect(goal).toHaveValue("새 목표");
  const publishButton = panel.getByRole("button", { name: "승인한 버전 게시" });
  await expect(publishButton).toHaveCount(0);
  await checkCurrent();

  await panel.getByRole("button", { name: /초안 덮어쓰기/ }).click();
  await expect(status).toContainText("검증 대기");
  await panel.getByRole("button", { name: "초안 검증" }).click();
  await expect(status).toContainText("변경 비교 대기");
  await panel.getByRole("button", { name: "변경사항 비교" }).click();
  await expect(status).toContainText("승인 대기");
  const changes = panel.getByRole("region", { name: "게시 전 변경사항" });
  await expect(changes.getByText("현재 기존 목표", { exact: true })).toBeVisible();
  await expect(changes.getByText("게시 예정 새 목표", { exact: true })).toBeVisible();
  const confirm = panel.getByRole("button", { name: "설정 승인" });
  await expect(confirm).toBeDisabled();
  await panel.getByRole("checkbox", { name: /변경사항과 터미널/ }).check();
  await confirm.click();
  await expect(status).toContainText("승인 완료 · 게시 대기");
  await expect(publishButton).toBeDisabled();
  await checkCurrent();
});

test("검증 실패와 승인 후 수정, 게시 응답 유실 시 자동 재요청을 막는다", async ({ page }) => {
  const panel = await open(page);
  const prompt = panel.getByLabel("목표 프롬프트");
  await prompt.fill("API_KEY=never-store-this");
  await panel.getByRole("button", { name: "버전 초안 저장" }).click();
  await expect(panel.getByRole("alert")).toContainText("민감한 값");
  await expect(prompt).toHaveValue("");
  await panel.getByRole("button", { name: "버전 초안 저장" }).click();
  await panel.getByRole("button", { name: "초안 검증" }).click();
  await expect(panel.getByRole("alert")).toContainText("프롬프트");
  await prompt.fill("검토");
  await panel.getByRole("button", { name: /초안 덮어쓰기/ }).click();
  await approve(panel);
  await prompt.fill("수정 후 검토");
  await expect(panel.getByRole("button", { name: "승인한 버전 게시" })).toHaveCount(0);
  await panel.getByRole("button", { name: /초안 덮어쓰기/ }).click();
  await approve(panel);
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const original = client.automationVersions.bind(client);
    client.automationVersions = async req => {
      if (req.action === "publish") {
        document.body.dataset.publishes = String(Number(document.body.dataset.publishes ?? 0) + 1);
        throw new Error("token=privatefailure");
      }
      return original(req);
    };
  });
  await panel.getByRole("checkbox", { name: "이 버전을 규칙에 적용합니다" }).check();
  await panel.getByRole("button", { name: "승인한 버전 게시" }).press("Enter");
  await expect(panel.getByRole("alert")).toContainText("게시를 확인하지 못했습니다");
  await expect(panel).not.toContainText("privatefailure");
  await expect(page.locator("body")).toHaveAttribute("data-publishes", "1");
  await panel.getByRole("button", { name: "버전 다시 조회" }).click();
  await expect(panel.getByRole("status")).toContainText("승인 완료");
  await panel.getByRole("button", { name: "초안 삭제" }).click();
  await panel.getByRole("button", { name: "삭제 확인" }).press("Enter");
  await expect(panel.getByRole("status")).toContainText("저장된 초안 없음");
});

test("실행 우선순위만 바꾼 초안도 승인 전에 기존 기본값과 변경값을 표시한다", async ({ page }) => {
  const panel = await open(page);
  await panel.getByLabel("버전 규칙 이름").fill("순서 검토");
  await panel.getByLabel("목표 프롬프트").fill("현재 작업 검토");
  await panel.getByRole("button", { name: "버전 초안 저장" }).click();
  await approve(panel);
  await publish(panel);
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const [{ rule_id }] = (await client.automationList()).rules;
    const { current, revision } = await client.automationVersions({ action: "read", rule_id });
    await client.automationVersions({ action: "save", rule_id, revision, spec: { ...current!, priority: 7 } });
  });
  await panel.getByRole("button", { name: "버전 다시 조회" }).click();
  await panel.getByRole("button", { name: "초안 검증" }).click();
  await panel.getByRole("button", { name: "변경사항 비교" }).click();
  const diff = panel.getByRole("region", { name: "게시 전 변경사항" });
  await expect(diff.locator("dt")).toHaveText(["실행 우선순위"]);
  await expect(diff.locator("dd")).toHaveText(["현재 0", "게시 예정 7"]);
});

test("작성 폼에서 초안을 가져와도 저장 도중 새로 편집한 목표와 실행 중인 규칙은 바꾸지 않는다", async ({ page }) => {
  const panel = await open(page);
  await panel.locator("summary").press("Enter");
  await expect(panel.getByLabel("제공자 모델")).toHaveCount(0);
  await page.locator(".automation-ai-intro button").press("Enter");
  const goal = page.locator("#automation-goal");
  await goal.fill("현재 작업 검토");
  await page.getByRole("button", { name: "작성한 규칙을 버전 관리로 가져오기" }).press("Enter");
  await expect(panel.getByLabel("목표 프롬프트")).toHaveValue("현재 작업 검토");
  await expect(panel.getByRole("status")).toContainText("가져왔습니다");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const original = client.automationVersions.bind(client);
    client.automationVersions = async request => {
      if (request.action === "save") {
        await new Promise<void>(resolve => window.addEventListener("finish-save", () => resolve(), { once: true }));
      }
      return original(request);
    };
  });
  await panel.getByRole("button", { name: "버전 초안 저장" }).press("Enter");
  await expect(panel.getByRole("status")).toContainText("확인하고 있습니다");
  await goal.fill("다음 작업 검토");
  await page.evaluate(() => window.dispatchEvent(new Event("finish-save")));
  await expect(panel.getByRole("status")).toContainText("검증 대기");
  await expect(goal).toHaveValue("다음 작업 검토");
  await expect(page.locator(".automation-rule")).toHaveCount(0);
  await approve(panel);
  await expect(panel.locator(".version-diff")).toContainText("현재 작업 검토");
  await expect(panel.locator(".version-diff")).not.toContainText("다음 작업 검토");
});

async function preparePilot(page: Page) {
  const panel = await open(page, true);
  await panel.getByLabel("버전 규칙 이름").fill("단계 검토");
  await panel.getByLabel("목표 프롬프트").fill("첫 번째 설정");
  await panel.getByRole("button", { name: "버전 초안 저장" }).press("Enter");
  await approve(panel);
  await publish(panel);
  await panel.getByLabel("제공자 모델").fill("pilot");
  await panel.getByRole("button", { name: "버전 초안 저장" }).press("Enter");
  await approve(panel);
  return panel;
}

for (const width of [1280, 320]) {
  test(`${width}px 자동 판정 기준을 펼쳐도 키보드 초점이 보이고 입력란을 왕복한다`, async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "Chromium 스크롤 앵커와 Tab 순서");
    const panel = await preparePilot(page);
    await page.setViewportSize({ width, height: width === 320 ? 667 : 800 });
    await panel.getByRole("checkbox", { name: "소량 대상부터 배포" }).press("Space");
    const group = panel.getByRole("group", { name: "소량 배포 설정" });
    await group.getByRole("checkbox").first().press("Space");
    const toggle = group.getByRole("checkbox", { name: "관찰 후 자동 승격·롤백 사용" });
    for (let i = 0; i < 4; i++) await page.keyboard.press("Tab");
    await expect(toggle).toBeFocused();
    await page.keyboard.press("Space");
    const policy = group.getByRole("group", { name: "자동 판정 기준" });
    const inputs = policy.getByRole("spinbutton");
    await expect(inputs).toHaveCount(7);
    await expect(toggle).toBeFocused();
    await expect(toggle).toBeInViewport({ ratio: 1 });
    expect(await policy.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const fields = await inputs.all();
    for (const field of fields) {
      await page.keyboard.press("Tab");
      await expect(field).toBeFocused();
      await expect(field).toHaveAccessibleName(/\S/);
      await expect(field).toBeInViewport({ ratio: 0.99 });
    }
    for (const field of [...fields.slice(0, -1).reverse(), toggle]) {
      await page.keyboard.press("Shift+Tab");
      await expect(field).toBeFocused();
      await expect(field).toBeInViewport({ ratio: 0.99 });
    }
  });
}

for (const applied of [false, true]) {
  const title = applied ? "응답 유실 후 재조회하면 중복 요청 없이 관찰 상태를 표시한다"
    : "시작 실패 후 같은 버전을 다시 조회해 대상과 시간을 유지하고 재확인한다";
  test(`320px 소량 배포: ${title}`, async ({ page }) => {
    const panel = await preparePilot(page);
    await page.setViewportSize({ width: 320, height: 667 });
    const attempts = await page.evaluateHandle(applied => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const versions = client.automationVersions.bind(client);
      const plans: unknown[] = [];
      client.automationVersions = async req => {
        if (req.action === "canary") {
          plans.push(req.plan);
          if (plans.length === 1) {
            if (applied) await versions(req);
            throw new Error("offline");
          }
        }
        return versions(req);
      };
      return plans;
    }, applied);
    await panel.getByRole("checkbox", { name: "소량 대상부터 배포" }).press("Space");
    const group = panel.getByRole("group", { name: "소량 배포 설정" });
    const boxes = group.getByRole("checkbox");
    const seconds = group.getByLabel("최소 관찰 시간(초)");
    const start = group.getByRole("button", { name: "소량 배포 시작" });
    await boxes.first().press("Space");
    await page.keyboard.press("Tab");
    await expect(seconds).toBeFocused();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("123");
    await boxes.last().press("Space");
    await page.keyboard.press("Tab");
    await expect(start).toBeFocused();
    await page.keyboard.press("Enter");
    const alert = panel.getByRole("alert");
    await expect(alert).toContainText("다시 조회");
    await expect(alert).toBeFocused();
    await expect(boxes.first()).toBeChecked();
    await expect(seconds).toHaveValue("123");
    await panel.getByRole("button", { name: "버전 다시 조회" }).press("Enter");
    if (applied) {
      await expect(panel.getByRole("region", { name: "단계적 배포" })).toContainText("관찰 중");
      await expect(group).toHaveCount(0);
      expect(await attempts.jsonValue()).toHaveLength(1);
      return;
    }
    await expect(panel.getByRole("status")).toContainText("승인 완료");
    await expect(boxes.first()).toBeChecked();
    await expect(seconds).toHaveValue("123");
    await expect(boxes.last()).not.toBeChecked();
    await expect(start).toBeDisabled();
    await boxes.last().press("Space");
    await start.press("Enter");
    await expect(panel.getByRole("region", { name: "단계적 배포" })).toContainText("관찰 중");
    await expect(panel.getByRole("status")).toBeFocused();
    const plans = await attempts.jsonValue();
    expect(plans).toHaveLength(2);
    expect(plans[1]).toEqual(plans[0]);
  });
}

async function startPilot(page: Page, mode: "manual" | "promote" | "rollback" = "manual", observeSeconds = 1) {
  const panel = await preparePilot(page);
  await panel.getByRole("checkbox", { name: "소량 대상부터 배포" }).press("Space");
  const group = panel.getByRole("group", { name: "소량 배포 설정" });
  const boxes = group.getByRole("checkbox");
  await expect(boxes).toHaveCount(4);
  await boxes.first().press("Space");
  await expect(boxes.nth(1)).toBeDisabled();
  const start = group.getByRole("button", { name: "소량 배포 시작" });
  await expect(start).toBeDisabled();
  await group.getByLabel("최소 관찰 시간(초)").fill(String(observeSeconds));
  if (mode !== "manual") {
    await group.getByRole("checkbox", {name:"관찰 후 자동 승격·롤백 사용"}).press("Space");
    await expect(group).toContainText("남은 전송 한도");
    await group.getByLabel("자동 중지 거절 횟수").fill("5");
    const samples = group.getByLabel("각 집단 최소 검토 건수");
    await samples.fill("0");
    await expect(samples).toHaveAttribute("aria-invalid", "true");
    await expect(samples).toHaveAccessibleDescription(/1~1,000건/);
    await expect(group.getByRole("alert")).toContainText("최소 표본");
    await expect(boxes.last()).toBeDisabled();
    await samples.fill("1");
    await expect(samples).toHaveAttribute("aria-invalid", "false");
    await boxes.last().press("Space");
    await group.getByLabel("최대 오류율 (%)").fill("15");
    await expect(boxes.last()).not.toBeChecked();
    await expect(start).toBeDisabled();
    if (mode === "rollback") {
      await group.getByLabel("최소 승인률 (%)").fill("0");
      await group.getByLabel("최대 거절률 (%)").fill("100");
    }
  }
  await boxes.last().press("Space");
  await start.press("Enter");
  await expect(panel.getByRole("status")).toBeFocused();
  await expect(panel.getByRole("region", { name: "단계적 배포" })).toContainText("관찰 중");
  const promote = panel.getByRole("button", {name: "전체 대상에 적용"});
  if (mode === "manual") await expect(promote).toBeDisabled();
  else await expect(promote).toHaveCount(0);
  await expect(panel).not.toContainText("never-copy-the-key");
  return panel;
}

test.describe("단계적 배포 시각", () => {
  test.use({ timezoneId: "America/New_York" });

  test("서머타임 종료로 같은 시각이 반복돼도 배포 상태 변경과 관찰 종료를 구별한다", async ({ page }) => {
    await page.clock.setFixedTime(new Date("2026-11-01T05:30:00Z"));
    const panel = await startPilot(page, "manual", 3600);
    const rollout = panel.getByRole("region", { name: "단계적 배포" });
    await expect(rollout).toContainText("배포 상태 변경 2026. 11. 1. 오전 1:30:00 GMT-04:00");
    await expect(rollout).toContainText("2026. 11. 1. 오전 1:30:00 GMT-05:00 이후");
  });
});

test("소량 배포의 입력 성공을 관찰하고 전체 확대 후 이전 버전으로 즉시 복구한다", async ({page}) => {
  const panel = await startPilot(page);
  await page.getByRole("button", {name:"재개 · 단계 검토"}).press("Enter");
  await page.getByRole("button", {name:"지금 작성 · 단계 검토"}).press("Enter");
  const row = (v: number) => page.locator(".automation-target").filter({hasText: "적용 버전 v" + v});
  await row(1).getByRole("button", {name: /^거절 ·/}).press("Enter");
  await row(2).getByRole("button", {name: /^입력만 승인 ·/}).press("Enter");
  const promote = panel.getByRole("button", { name:"전체 대상에 적용" });
  await expect(promote).toBeEnabled({timeout: 8000});
  const metrics = panel.getByRole("table", {name:"버전별 실행 비교"});
  await expect(metrics.getByRole("row").filter({hasText:"v2"})).toContainText("100% (1/1)");
  await expect(metrics.getByRole("row").filter({hasText:"v1"})).toContainText("0% (0/1)");
  await promote.press("Enter");
  await panel.getByRole("button", {name:"전체 적용 확인"}).press("Enter");
  await expect(panel.getByLabel("제공자 모델")).toHaveValue("pilot");
  await panel.getByRole("button", {name:"v1 즉시 롤백"}).press("Enter");
  await panel.getByRole("button", {name:"즉시 롤백 확인"}).press("Enter");
  await expect(panel.getByLabel("제공자 모델")).toHaveValue("original");
  await expect(panel).toContainText("이전 버전 복구 완료");
  await expect(row(1)).toHaveCount(2);
});

test("단계적 배포를 중지하면 선택한 터미널의 승인만 만료된다", async ({page}) => {
  const panel = await startPilot(page);
  await page.setViewportSize({width:640,height:540});
  await page.getByRole("button", {name:"재개 · 단계 검토"}).press("Enter");
  await page.getByRole("button", {name:"지금 작성 · 단계 검토"}).press("Enter");
  const approvals = page.getByRole("button", {name: /^입력만 승인 ·/});
  await expect(approvals).toHaveCount(2);
  await panel.getByRole("button", {name:"소량 배포 즉시 중지"}).press("Enter");
  await expect(panel).toContainText("사용자가 중지했습니다");
  await expect(approvals).toHaveCount(1);
  await expect(page.locator(".automation-target").filter({hasText:"적용 버전 v1"}).getByRole("button", {name:/^거절 ·/})).toBeVisible();
  await expect(panel.getByRole("button", {name:"전체 대상에 적용"})).toHaveCount(0);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

test("소량 대상 거절이 중지 기준에 닿으면 상태와 비교표를 자동으로 갱신한다", async ({page}) => {
  const panel = await startPilot(page);
  await expect(panel.getByRole("status")).toContainText("관찰 중");
  await page.getByRole("button", {name:"재개 · 단계 검토"}).press("Enter");
  await page.getByRole("button", {name:"지금 작성 · 단계 검토"}).press("Enter");
  const pilot = page.locator(".automation-target").filter({hasText:"적용 버전 v2"});
  await pilot.getByRole("button", {name:/^거절 ·/}).press("Enter");
  await expect(panel.getByRole("status")).toContainText("선택 대상 중지됨", {timeout:8000});
  await expect(panel.getByRole("region", {name:"단계적 배포"})).toContainText("거절 기준에 도달했습니다");
  await expect(panel.getByRole("table").getByRole("row").filter({hasText:"v2"})).toContainText("0% (0/1)");
  const revert = panel.getByRole("button", {name:"v1 즉시 롤백"});
  await revert.press("Enter");
  await page.keyboard.press("Enter");
  await expect(revert).toBeFocused();
  await expect(panel.getByRole("button", {name:"즉시 롤백 확인"})).toHaveCount(0);
});

for (const mode of ["promote", "rollback"] as const) {
  test(`자동 판정은 표본 부족으로 보류한 뒤 ${mode === "promote" ? "승격" : "비교군 악화로 롤백"}하고 근거를 남긴다`, async ({page}) => {
    const panel = await startPilot(page, mode);
    await page.setViewportSize({width: 640, height: 540});
    await page.getByRole("button", {name:"재개 · 단계 검토"}).press("Enter");
    const report = panel.getByRole("region", {name:"자동 판정 근거"});
    await expect(report).toContainText("표본 부족으로 보류", {timeout:8000});
    await expect(report.getByRole("table", {name:"같은 관찰 기간의 두 집단"})).toContainText("0/1");
    await page.getByRole("button", {name:"지금 작성 · 단계 검토"}).press("Enter");
    const row = (v: number) => page.locator(".automation-target").filter({hasText:"적용 버전 v"+v});
    await row(1).getByRole("button", {name:/^입력만 승인 ·/}).press("Enter");
    await row(2).getByRole("button", {name:mode === "promote" ? /^입력만 승인 ·/ : /^거절 ·/}).press("Enter");
    await panel.locator(".automation-rollout button").first().focus();
    const expected = mode === "promote" ? "모든 승격 기준을 충족" : "비교군 대비 승인률 하락 허용 폭 초과";
    await expect(panel.getByRole("status")).toContainText(mode === "promote" ? "전체 적용 완료" : "이전 버전 복구 완료", {timeout:8000});
    await expect(panel.getByRole("status")).toBeFocused();
    await expect(report).toContainText(expected);
    await expect(row(mode === "promote" ? 2 : 1)).toHaveCount(2);
    await expect(panel.getByLabel("제공자 모델")).toHaveValue(mode === "promote" ? "pilot" : "original");
    await panel.getByRole("button", {name:"버전 다시 조회"}).press("Enter");
    const history = panel.getByRole("list", {name:"게시 이력"});
    await history.locator("summary").filter({hasText:"v2 자동 판정 이력"}).press("Enter");
    await expect(history.getByRole("region", {name:"자동 판정 근거"})).toContainText(expected);
    await expect(history).not.toContainText(/never-copy-the-key|첫 번째 설정/);
    await expect(history.getByRole("listitem")).toHaveCount(2);
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  });
}

test("실행 정책은 신뢰도와 위험에 따라 자동 실행·미리보기·추가 확인·차단을 구분한다", async ({ page }) => {
  await page.setViewportSize({width: 640, height: 540});
  const panel = await open(page);
  await panel.getByLabel("버전 규칙 이름").fill("안전 확인");
  await panel.getByLabel("목표 프롬프트").fill("작업 현황 확인");
  await panel.getByLabel("최대 전송 횟수").fill("8");
  const fields = panel.getByRole("group", { name: "AI 입력 실행 정책" });
  await fields.getByRole("checkbox").press("Space");
  const score = fields.getByRole("spinbutton", { name: "자동 실행 최소 신뢰도 (%)" });
  await score.fill("69");
  await expect(score).toHaveAttribute("aria-invalid", "true");
  await expect(score).toHaveAccessibleDescription(/직접 승인/);
  const save = panel.getByRole("button", { name: "버전 초안 저장" });
  await expect(save).toBeDisabled();
  await score.fill("75.5");
  await expect(save).toBeDisabled();
  await expect(score).toHaveAccessibleDescription(/70~95 사이의 정수/);
  await score.fill("75");
  await expect(score).not.toHaveAccessibleDescription(/정수/);
  await expect(score).toHaveAccessibleDescription(/직접 승인/);
  await expect(save).toBeEnabled();
  await fields.getByLabel("낮은 위험").selectOption("auto");
  await fields.getByLabel("보통 위험").selectOption("preview");
  await expect(fields.getByLabel("높은 위험").locator('[value=auto]')).toHaveCount(0);
  await save.press("Enter");
  await approve(panel);
  await expect(panel.locator(".version-diff")).toContainText("최소 신뢰도 75%");
  await publish(panel);
  await panel.getByRole("button", {name:"버전 다시 조회"}).press("Enter");
  await expect(fields.getByLabel("보통 위험")).toHaveValue("preview");
  await page.getByRole("button", {name:"재개 · 안전 확인"}).press("Enter");
  const target = page.locator(".automation-target");
  const compose = async (text: string) => {
    await page.evaluate(value => {
      (window.__mockDaemon!.client as MockDaemonClient).mockNextInstruction = value;
    }, text);
    await page.getByRole("button", {name:"지금 작성 및 정책 적용 · 안전 확인"}).press("Enter");
  };
  const approveInput = target.getByRole("button", { name: /^입력만 승인 ·/ });
  const reject = target.getByRole("button", { name: /^거절 ·/ });
  const confirm = target.getByRole("checkbox", { name: /명령 전체와 적용 대상/ });
  await compose("현황 검토");
  await expect(target).toContainText("미리보기 전용");
  await expect(approveInput).toHaveCount(0);
  await reject.press("Enter");
  await compose("git push");
  await expect(approveInput).toBeDisabled();
  await expect(confirm).toHaveAccessibleDescription(/높은 위험/);
  await reject.press("Enter");
  for (const n of [0, 1]) {
    await compose("pwd");
    await expect(approveInput).toBeDisabled();
    await expect(confirm).toHaveAccessibleDescription(new RegExp("직접 승인 후 성공 " + n + "건"));
    await confirm.press("Space");
    await approveInput.press("Enter");
    await expect(approveInput).toHaveCount(0);
  }
  await compose("pwd");
  await expect(target).toContainText("신뢰도 75% / 기준 75%");
  await expect(target).toContainText("자동 실행");
  await expect(approveInput).toHaveCount(0);
  await compose("API_KEY=hidden-input");
  await expect(target).toContainText("민감한 입력을 차단했습니다");
  await expect(target.locator("code")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("hidden-input");
  const history = page.locator(".automation-history-disclosure");
  await history.locator(":scope > summary").press("Enter");
  const row = history.locator(".automation-history-row").filter({ hasText: "민감한 입력을 차단했습니다" }).first();
  await row.locator("summary").press("Enter");
  await expect(row).toContainText("AI 입력 실행 정책");
  await expect(history).not.toContainText(/hidden-input|never-copy-the-key/);
  await page.getByRole("button", {name:"멈춤 · 안전 확인"}).press("Enter");
  await page.getByRole("button", {name:"재개 · 안전 확인"}).press("Enter");
  await expect(page.getByRole("button", {name:"지금 작성 및 정책 적용 · 안전 확인"})).toBeEnabled();
  const {rules} = await page.evaluate(() => window.__mockDaemon!.client.automationList());
  expect(rules[0].targets[0].fires).toBe(3);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

test("제한 시간과 대체 제공자를 비교·승인한 버전에만 반영하고 비밀 주소는 저장하지 않는다", async ({ page }) => {
  const panel = await open(page);
  await panel.getByLabel("목표 프롬프트").fill("배포 결과 검토");
  await panel.getByLabel(/요청 제한 시간/).fill("12");
  const enable = panel.getByRole("checkbox", { name: "일시 장애 시 대체 제공자 사용" });
  await enable.press("Space");
  const url = panel.getByLabel("대체 API 주소");
  await url.fill("https://backup.test/v1?api_key=private-value");
  await panel.getByLabel("대체 모델").fill("standby");
  const save = panel.getByRole("button", { name: "버전 초안 저장" });
  await save.press("Enter");
  await expect(enable).not.toBeChecked();
  await expect(panel).not.toContainText("private-value");
  await enable.press("Space");
  await url.fill("https://backup.test/v1");
  await panel.getByLabel("대체 모델").fill("standby");
  await save.press("Enter");
  await approve(panel);
  const comparison = panel.getByRole("region", { name: "게시 전 변경사항" });
  await expect(comparison).toContainText("https://backup.test/v1");
  await expect(comparison).toContainText("standby");
  await expect(comparison).toContainText("12");
  await publish(panel);
  await expect(panel.getByLabel("대체 모델")).toHaveValue("standby");
  await expect(panel).not.toContainText("never-copy-the-key");
});

test("버전 초안 삭제를 취소하거나 실패해도 저장본과 편집값을 유지하고 재확정은 한 번만 실행한다", async ({ page }) => {
  const panel = await open(page);
  const goal = panel.getByLabel("목표 프롬프트");
  await panel.getByLabel("버전 규칙 이름").fill("검토");
  await goal.fill("저장한 목표");
  await panel.getByRole("button", { name: "버전 초안 저장" }).click();
  const discard = panel.getByRole("button", { name: "초안 삭제" });
  await expect(discard).toBeEnabled();
  await goal.fill("편집 중인 목표");
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const versions = client.automationVersions.bind(client);
    let calls = 0;
    let release!: () => void;
    client.automationVersions = async request => {
      if (request.action === "discard") {
        const attempt = ++calls;
        await new Promise<void>(resolve => { release = resolve; });
        if (attempt === 1) throw new Error("mock failure");
      }
      return versions(request);
    };
    return {
      release: () => release(),
      snapshot: async () => ({
        calls, draft: (await versions({ action: "read", rule_id: null })).draft?.writer?.goal ?? null,
      }),
    };
  });
  const snapshot = () => probe.evaluate(p => p.snapshot());
  await discard.press("Enter");
  await expect(panel.getByRole("button", { name: "초안 유지" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(goal).toHaveValue("편집 중인 목표");
  expect(await snapshot()).toEqual({ calls: 0, draft: "저장한 목표" });

  for (const calls of [1, 2]) {
    await discard.press("Enter");
    await page.keyboard.press("Tab");
    const confirm = panel.getByRole("button", { name: "삭제 확인" });
    await expect(confirm).toBeFocused();
    await expect(confirm).toHaveAccessibleDescription(/저장하지 않은 변경도 버립니다.*게시된 버전은 유지됩니다/);
    await page.keyboard.press("Enter");
    await expect(panel.getByRole("status")).toBeFocused({ timeout: 1500 });
    await page.keyboard.press("Enter");
    await expect(discard).toBeDisabled();
    expect(await snapshot()).toEqual({ calls, draft: "저장한 목표" });
    await probe.evaluate(p => p.release());
    if (calls === 1) {
      await expect(panel.getByRole("alert")).toBeFocused();
      await expect(panel.getByRole("alert")).toContainText("다시 조회");
      await expect(goal).toHaveValue("편집 중인 목표");
      await expect(discard).toBeEnabled();
      expect(await snapshot()).toEqual({ calls, draft: "저장한 목표" });
    }
  }
  await expect(panel.getByRole("status")).toContainText("저장된 초안 없음");
  expect(await snapshot()).toEqual({ calls: 2, draft: null });
  await expect(goal).toHaveValue("");
});
