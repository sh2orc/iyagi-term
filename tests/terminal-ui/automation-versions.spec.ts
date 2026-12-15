import { expect, test, type Locator, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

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

async function startPilot(page: Page, mode: "manual" | "promote" | "rollback" = "manual", observeSeconds = 1) {
  const panel = await open(page, true);
  await panel.getByLabel("버전 규칙 이름").fill("단계 검토");
  await panel.getByLabel("목표 프롬프트").fill("첫 번째 설정");
  await panel.getByRole("button", { name: "버전 초안 저장" }).press("Enter");
  await approve(panel);
  await publish(panel);
  await panel.getByLabel("제공자 모델").fill("pilot");
  await panel.getByRole("button", { name: "버전 초안 저장" }).press("Enter");
  await approve(panel);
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
  await score.fill("75");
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
