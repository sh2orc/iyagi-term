/**
 * U02 — 새 AI 작업 대화상자: goal upload → mission.create → start.
 * start 실패 → 오류 + 재시도(같은 mission, 중복 생성 없음).
 *
 * 팀은 설정 → AI 작업의 빠른 설정으로 만든다(Codex 카드 · 검증 모델 gpt-5.6-luna).
 * mock probe가 이 조합을 데몬 registry처럼 검증해 네 역할이 모두 준비된다.
 * 수동 연결 폼 경로는 u07/u29가 다룬다.
 */

import { expect, test, type Locator, type Page } from "@playwright/test";
import { harnessFailNextStart, harnessMissions, keepCreateExtrasOpen, prepare } from "./helpers";

test.beforeEach(({ page }) => keepCreateExtrasOpen(page));

const QUICK_TEAM = "Codex · gpt-5.6-luna";

test.beforeEach(async ({ page }) => {
  await prepare(page);
  const shell = page.getByRole("dialog").filter({ hasText: "시작 터미널 선택" });
  await page.addLocatorHandler(shell, () => shell.getByRole("button", { name: "취소" }).click());
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".settings-nav button").filter({hasText: /^AI 작업/}).click();
  const settings=page.locator(".mission-settings");
  const quick=settings.getByTestId("mission-quick-setup");
  const codex=quick.locator("[data-runtime=codex]");
  await expect(codex.locator(".mission-quick-setup-model select")).toHaveValue("gpt-5.6-luna");
  await codex.getByRole("button",{name:"이 모델로 팀 만들기",exact:true}).click();
  await expect(codex.locator(".mission-quick-setup-status")).toContainText(`팀 ‘${QUICK_TEAM}’ 준비 완료`);
  await expect(settings.locator("[data-setting-id=missionTeams] li").first()).toContainText(QUICK_TEAM);
  await settings.getByTestId("mission-guide").locator(":scope > summary").click();
  await expect(settings.getByTestId("mission-guide")).toContainText("Lead가 할 일을 나누고");
  await page.screenshot({path: test.info().outputPath("mission-settings.png"),fullPage:true});
  await page.getByRole("button",{name:"터미널로 이동",exact:true}).click();
});

/** 새 대화상자는 첫 팀을 골라 두고, 완료 조건은 접혀 있다. */
async function fillDialog(page: Page, goal: string): Promise<Locator> {
  const dialog = page.getByTestId("mission-create");
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("mission-create-sidebar")).toBeVisible();
  await expect(page.locator(".modal-backdrop")).toHaveCount(0);
  await expect(dialog.getByTestId("create-team").locator("option:checked")).toHaveText(`${QUICK_TEAM} · Codex`);
  await dialog.getByTestId("create-goal").fill(goal);
  return dialog;
}

async function fillRepositoryAndRequirement(dialog: Locator): Promise<void> {
  const location = dialog.getByTestId("create-location");
  if (!(await location.evaluate((element) => (element as HTMLDetailsElement).open))) await location.locator("summary").click();
  await dialog.getByTestId("create-repo").fill("/repo");
  await dialog.getByTestId("create-repo").blur();
  await expect(dialog.getByTestId("create-repo-status")).toContainText("/repo");
  const requirements = dialog.getByTestId("create-requirements");
  if (!(await requirements.evaluate((element) => (element as HTMLDetailsElement).open))) await requirements.locator("summary").click();
  await dialog.getByTestId("create-req-0").fill("The requested behavior works.");
  await expect(dialog.getByTestId("create-submit")).toBeEnabled();
  await expect(dialog.getByTestId("create-submit-reason")).toHaveCount(0);
}

test("창 너비에 따라 목표 아래에 팀과 작업 권한을 나란히 또는 한 열로 보여 주고 입력값을 유지한다", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId("new-mission-button").click();
  const form = await fillDialog(page, "넓은 화면에서 시작한 작업");
  const goal = form.getByTestId("create-goal");
  const team = form.getByTestId("create-team");
  const selected = await team.inputValue();
  const policy = form.locator(".mission-create-policy");
  const goalBox = (await goal.boundingBox())!;
  const teamBox = (await team.boundingBox())!;
  expect(teamBox.y).toBeGreaterThan(goalBox.y + goalBox.height);
  // 고정된 단계 칩 머리말이 목표 질문을 덮지 않는다(스크롤 상자의 안쪽 여백만큼 내려앉던 회귀).
  const heading = (await form.locator(".mission-create-heading").boundingBox())!;
  const prompt = (await form.getByText("어떤 업무를 맡길까요?", { exact: true }).boundingBox())!;
  expect(prompt.y).toBeGreaterThanOrEqual(heading.y + heading.height);
  expect((await policy.boundingBox())!.x).toBeGreaterThan(teamBox.x + teamBox.width);
  await page.setViewportSize({ width: 375, height: 667 });
  const narrowGoal = (await goal.boundingBox())!;
  const narrowTeam = (await team.boundingBox())!;
  expect(narrowTeam.y).toBeGreaterThan(narrowGoal.y + narrowGoal.height);
  expect((await policy.boundingBox())!.y).toBeGreaterThan(narrowTeam.y + narrowTeam.height);
  await expect(goal).toHaveValue("넓은 화면에서 시작한 작업");
  await expect(team).toHaveValue(selected);
  expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test("닫기·취소·Esc 후 같은 미션을 다시 열면 미저장 템플릿 이름과 목표를 복원한다", async ({ page }) => {
  const open = page.getByTestId("new-mission-button");
  await open.press("Enter");
  const form = await fillDialog(page, "배포 절차 검토");
  const outline = form.getByTestId("outline-open");
  const templates = form.locator("summary").filter({ hasText: "내 템플릿" });
  const name = form.getByRole("textbox", { name: "템플릿 이름" });
  const revealName = async () => {
    if (await outline.getAttribute("aria-expanded") === "false") await outline.press("Enter");
    if (!await templates.evaluate(el => el.parentElement!.hasAttribute("open"))) await templates.press("Enter");
  };
  await revealName();
  for (const action of ["닫기", "취소", "Escape"]) {
    const value = `배포 검토 초안 ${action}`;
    await name.fill(value);
    if (action === "Escape") await page.keyboard.press("Escape");
    else await form.getByRole("button", { name: action, exact: true }).click();
    await expect(form).toHaveCount(0);
    await open.press("Enter");
    await expect(form.getByTestId("create-goal")).toHaveValue("배포 절차 검토");
    await revealName();
    await expect.soft(name, action).toHaveValue(value, { timeout: 1000 });
  }
  expect(await harnessMissions(page)).toHaveLength(0);
});

test("미션 생성과 AI 초안 입력란 대비가 두 테마에서 유지된다", async ({ page }) => {
  await page.getByTestId("new-mission-button").click();
  const form = await fillDialog(page, "");
  await form.getByTestId("outline-open").click();
  for (const theme of ["dark", "light"]) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    for (const id of ["create-goal", "outline-instruction", "create-team"]) {
      const ratios = await form.getByTestId(id).evaluate(field => {
        // Chromium의 불투명 sRGB 계산색을 WCAG 상대 휘도로 변환한다.
        function luminance(color: string) {
          const [r, g, b] = color.match(/\d+/g)!.map(channel => {
            const v = Number(channel) / 255;
            return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        }
        function contrast(a: string, b: string) {
          const x = luminance(a), y = luminance(b);
          return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
        }
        const style = getComputedStyle(field);
        const panel = getComputedStyle(field.closest(".mission-create-sidebar")!);
        return {
          edge: contrast(style.borderTopColor, panel.backgroundColor),
          hint: contrast(getComputedStyle(field, "::placeholder").color, style.backgroundColor),
        };
      });
      expect.soft(ratios.edge, theme + " " + id).toBeGreaterThanOrEqual(3);
      if (id !== "create-team") expect.soft(ratios.hint, theme + " " + id).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test("빈 AI 작업 목록에서 키보드로 첫 작업을 만들어 시작한다", async ({ page }) => {
  await page.getByTestId("mission-list-button").press("Enter");
  const search = page.getByTestId("mission-list-search");
  const start = page.getByTestId("mission-list-empty").getByTestId("mission-list-new");
  await expect(start).toBeEnabled();
  await expect(search).toBeFocused();
  await expect(search).toHaveAccessibleDescription(/↓.*새 AI 작업.*Enter/);
  await page.keyboard.press("ArrowDown");
  await expect(start).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("ArrowUp");
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("create-goal")).toBeFocused();
  const dialog = await fillDialog(page, "키보드로 첫 작업 만들기");
  for (const id of ["create-location", "create-requirements"]) {
    const section = dialog.getByTestId(id);
    if (!await section.evaluate(el => (el as HTMLDetailsElement).open)) await section.locator("summary").press("Enter");
  }
  await dialog.getByTestId("create-repo").fill("/repo");
  await page.keyboard.press("Tab");
  await expect(dialog.getByTestId("create-repo-status")).toContainText("/repo");
  await dialog.getByTestId("create-req-0").fill("The requested behavior works.");
  const submit = dialog.getByTestId("create-submit");
  await expect(submit).toBeEnabled();
  for (let i = 0; i < 30 && !await submit.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(submit).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("mission-page")).toBeVisible();
  await expect.poll(async () => (await harnessMissions(page)).map(m => m.state)).toEqual(["running"]);
});

test("필수 입력의 이름과 도움말을 구분하고 팀 선택 오류를 시작 버튼에도 연결한다", async ({ page }) => {
  await page.getByTestId("new-mission-button").press("Enter");
  const form = await fillDialog(page, "접근성 점검");
  const location = form.getByTestId("create-location");
  if (!await location.evaluate(el => (el as HTMLDetailsElement).open)) {
    await location.locator("summary").press("Enter");
  }
  const goal = form.getByTestId("create-goal");
  const repo = form.getByTestId("create-repo");
  const team = form.getByTestId("create-team");
  const submit = form.getByTestId("create-submit");
  for (const field of [goal, repo, team]) await expect(field).toHaveJSProperty("required", true);
  await expect(goal).toHaveAccessibleName("어떤 업무를 맡길까요?");
  await expect(repo).toHaveAccessibleName("저장소");
  await expect(repo).toHaveAccessibleDescription(/로컬 Git 저장소/);
  await expect(team).toHaveAccessibleName("팀");
  await expect(team).toHaveAccessibleDescription("저장한 팀을 고르거나 이번 작업에 쓸 모델을 직접 지정하세요.");
  await expect(submit).toHaveAccessibleName("작업 시작");
  const selected = await team.inputValue();
  await team.selectOption("");
  await expect(team).toHaveAttribute("aria-invalid", "true");
  await expect(submit).toBeDisabled();
  for (const control of [team, submit]) await expect(control).toHaveAccessibleDescription("팀을 선택하세요.");
  await team.selectOption(selected);
  await expect(team).not.toHaveAttribute("aria-invalid", "true");
  await expect(team).toHaveAccessibleDescription("저장한 팀을 고르거나 이번 작업에 쓸 모델을 직접 지정하세요.");
  await expect(submit).toBeEnabled();
  await expect(submit).toHaveAccessibleDescription("");
});

test("목표와 저장소 누락 및 비용 형식 오류를 화면 순서대로 수정해 제출한다", async ({ page }) => {
  await page.getByTestId("new-mission-button").press("Enter");
  const dialog = await fillDialog(page, "");
  const field = (name: string) => dialog.getByTestId("create-" + name);
  if (!await field("location").evaluate(el => (el as HTMLDetailsElement).open)) {
    await field("location").locator("summary").press("Enter");
  }
  await field("repo").clear();
  const settings = field("run-settings").locator("summary");
  await settings.press("Enter");
  await field("cost-cap").fill("1.12345678");
  await settings.press("Enter");
  for (const [name, message, value] of [
    // 빈 목표·폴더는 시작 버튼이 채울 칸으로 안내한다. 오류 표시는 잘못 채운 값에만 붙는다.
    ["goal", "목표 입력하기", "검색 정렬 개선"],
    ["repo", "작업 폴더 선택", "/repo"],
    ["cost-cap", /소수점 이하 6자리/, "1.25"],
  ] as const) {
    if (typeof message === "string") await expect(field("submit")).toHaveText(message);
    await field("submit").press("Enter");
    const input = field(name);
    await expect(input).toBeFocused({ timeout: 1500 });
    if (typeof message !== "string") {
      await expect(input).toHaveAttribute("aria-invalid", "true");
      await expect(input).toHaveAccessibleDescription(message);
    }
    await input.fill(value);
    await expect(input).not.toHaveAttribute("aria-invalid", "true");
  }
  expect(await harnessMissions(page)).toHaveLength(0);
  await field("submit").press("Enter");
  await expect.poll(async () => (await harnessMissions(page)).map(m => m.state)).toEqual(["running"]);
});

test("320×667에서 펼친 실행 설정의 비용 오류가 고정 버튼에 가리지 않고 수정된다", async ({ page }) => {
  await page.getByTestId("new-mission-button").click();
  await page.setViewportSize({ width: 320, height: 667 });
  const form = await fillDialog(page, "비용 상한 확인");
  await fillRepositoryAndRequirement(form);
  await form.getByTestId("create-run-settings").locator("summary").click();
  const cost = form.getByTestId("create-cost-cap");
  await cost.fill("1.12345678");
  await form.getByTestId("create-submit").click();
  const alert = form.getByTestId("create-error").getByRole("alert");
  await expect(cost).toBeFocused();
  await expect(cost).toBeInViewport({ ratio: 1 });
  await expect(alert).toBeInViewport({ ratio: 1 });
  const errorBox = (await alert.boundingBox())!;
  const actions = (await form.locator(".mission-create-actions").boundingBox())!;
  expect(errorBox.y + errorBox.height).toBeLessThanOrEqual(actions.y);
  expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await cost.fill("2");
  await expect(alert).toHaveCount(0);
  await expect(form.getByTestId("create-goal")).toHaveValue("비용 상한 확인");
});

test("접힌 실행 설정의 비용 상한 오류로 초점을 옮겨 키보드로 수정하고 제출한다", async ({ page }) => {
  await page.getByTestId("new-mission-button").press("Enter");
  const dialog = await fillDialog(page, "비용 상한을 확인하며 작업 시작");
  await fillRepositoryAndRequirement(dialog);
  const settings = dialog.getByTestId("create-run-settings");
  const toggle = settings.locator("summary");
  const cost = dialog.getByTestId("create-cost-cap");
  const submit = dialog.getByTestId("create-submit");
  await toggle.press("Enter");
  await dialog.getByTestId("create-time-limit").press("Tab");
  await expect(cost).toBeFocused();
  await page.keyboard.type("1.12345678");
  await toggle.press("Enter");
  await expect(cost).toBeHidden();

  // 작업 구성과 완료 조건 등 선택 항목을 지나 시작 버튼까지 키보드로 이동한다.
  for (let i = 0; i < 16 && !(await submit.evaluate(el => el === document.activeElement)); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(submit).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByTestId("create-error")).toContainText("소수점 이하 6자리");
  await expect(cost).toBeFocused({ timeout: 1500 });
  await expect(cost).toBeInViewport();
  await expect(cost).toHaveAttribute("aria-invalid", "true");
  await expect(cost).toHaveAccessibleDescription(/소수점 이하 6자리/);
  await expect(cost).toHaveValue("1.12345678");
  expect(await harnessMissions(page)).toHaveLength(0);

  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await expect(cost).toHaveValue("1.1234567");
  await expect(cost).toHaveAccessibleDescription(/소수점 이하 6자리/);
  await page.keyboard.press("Backspace");
  await expect(cost).toHaveValue("1.123456");
  await expect(cost).not.toHaveAttribute("aria-invalid", "true");
  await expect(cost).toHaveAccessibleDescription("");
  await expect(dialog.getByTestId("create-error")).toHaveCount(0);
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByTestId("create-time-limit")).toBeFocused();
  await submit.press("Enter");
  await expect.poll(async () => (await harnessMissions(page)).map(m => m.state)).toEqual(["running"]);
});

test("U02: 상단 새 AI 작업 버튼으로 mission을 만들고 시작한다", async ({ page }) => {
  await page.getByTestId("new-mission-button").click();

  const dialog = await fillDialog(page, "로그인 기능을 구현해 주세요.");
  await fillRepositoryAndRequirement(dialog);
  await dialog.getByTestId("create-submit").click();

  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("mission-page")).toBeVisible();
  await expect.poll(async () => (await harnessMissions(page))[0]?.state).toBe("running");
  const missions = await harnessMissions(page);
  expect(missions.length).toBe(1);
  expect(missions[0].state).toBe("running");
  // goal artifact가 Lead 대화의 사용자 목표로 나타난다.
  await page.getByTestId("toggle-lead").click();
  const lead = page.getByTestId("lead-scroll");
  await expect(lead).toContainText("로그인 기능을 구현해 주세요.");
});

test("U02: start 실패는 오류+재시도를 표시하고 중복 mission을 만들지 않는다", async ({ page }) => {
  await page.getByTestId("new-mission-button").click();
  const dialog = await fillDialog(page, "결제 리팩터링");
  await harnessFailNextStart(page);
  await fillRepositoryAndRequirement(dialog);
  await dialog.getByTestId("create-submit").click();

  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("mission-control-error")).toBeVisible();
  let missions = await harnessMissions(page);
  expect(missions.length).toBe(1);
  expect(missions[0].state).toBe("draft");

  await page.getByTestId("mission-start").press("Enter");
  await expect.poll(async () => (await harnessMissions(page))[0]?.state).toBe("running");
  await expect(page.getByTestId("mission-quick-toggle")).toBeEnabled();
  await expect(page.getByTestId("mission-control")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByTestId("mission-pause")).toBeFocused();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("mission-page")).toBeVisible();
  missions = await harnessMissions(page);
  expect(missions.length).toBe(1);
  expect(missions[0].state).toBe("running");
});

for (const [label, width, zoom] of [["700", 700, 1], ["zoom200", 1440, 2]] as const) {
  test(`AI 작업 설정과 사용법은 ${label} 화면에서도 넘치지 않는다`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.getByRole("button", { name: "설정", exact: true }).click();
    await page.locator(".settings-nav button").filter({ hasText: /^AI 작업/ }).click();
    await page.evaluate((value) => { document.documentElement.style.zoom = String(value); }, zoom);
    const settings = page.locator(".mission-settings");
    await expect(settings.getByTestId("mission-guide")).toBeVisible();
    await settings.getByTestId("mission-guide").locator(":scope > summary").click();
    const overflow = await settings.evaluate((node) => ({ width: node.clientWidth, scroll: node.scrollWidth }));
    expect(overflow.scroll).toBeLessThanOrEqual(overflow.width + 1);
    await page.screenshot({ path: test.info().outputPath(`mission-settings-${label}.png`), fullPage: false });
    await settings.getByRole("button", { name: "팀 저장", exact: true }).scrollIntoViewIfNeeded();
    await expect(settings.getByRole("button", { name: "팀 저장", exact: true })).toBeVisible();
  });
}

test("초안 저장소 변경 저장이 실패하면 경로를 유지하고 Enter로 재확인해 저장한다", async ({ page }) => {
  await page.getByTestId("new-mission-button").click();
  const form = await fillDialog(page, "저장소 변경");
  await harnessFailNextStart(page);
  await fillRepositoryAndRequirement(form);
  await form.getByTestId("create-submit").press("Enter");
  await expect(page.getByTestId("mission-control-error")).toBeVisible();
  await page.getByTestId("mission-control").press("Enter");
  await page.getByTestId("mission-change-repo").press("Enter");
  const request = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const update = client.missionPolicyUpdate.bind(client);
    const paths: string[] = [];
    let fail!: () => void;
    client.missionPolicyUpdate = async params => {
      paths.push(params.repository_change!.canonical_path);
      if (paths.length === 1) return new Promise<never>((_, reject) => {
        fail = () => reject(Object.assign(new Error("offline"), { code: "STORAGE_UNAVAILABLE" }));
      });
      return update(params);
    };
    return { paths, fail: () => fail() };
  });
  const path = page.getByTestId("draft-repo-path");
  const submit = page.getByTestId("draft-repo-submit");
  const panel = page.getByRole("dialog").filter({ has: path });
  const alert = panel.getByRole("alert");
  const repo = "/work/" + "project".repeat(12);
  await path.fill(repo);
  await submit.focus();
  await page.keyboard.down("Enter");
  await expect(submit).toHaveText("저장소 변경 저장");
  await expect(submit).toBeFocused();
  // 확인을 시작한 Enter를 계속 누르고 있어도 저장은 별도 입력을 기다려야 한다.
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await request.evaluate(r => r.paths)).toEqual([]);
  for (const [width, height] of [[375, 667], [667, 320]]) {
    await page.setViewportSize({ width, height });
    expect.soft(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await path.focus();
    await expect(path).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Tab");
    await expect(submit).toBeFocused();
    await expect(submit).toBeInViewport({ ratio: 1 });
  }
  await submit.press("Enter");
  await expect(submit).toBeDisabled();
  // Chromium이 비활성 버튼의 초점을 해제하는 프레임까지 저장 응답을 보류한다.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await request.evaluate(r => r.fail());
  await expect(alert).toContainText("다시 시도");
  await expect(path).toHaveValue(repo);
  await expect(submit).toHaveText("저장소 확인");
  await expect(submit).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Enter");
  await expect(alert).toHaveCount(0);
  await expect(submit).toHaveText("저장소 변경 저장");
  await expect(submit).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Enter");
  await expect(path).toBeHidden();
  expect(await request.evaluate(r => r.paths)).toEqual([repo, repo]);
});

test("생성 완료 후 응답만 유실되면 같은 요청을 재시도해 기존 작업 하나만 시작한다", async ({ page }) => {
  await page.getByTestId("new-mission-button").click();
  const form = await fillDialog(page, "응답 유실 복구");
  await fillRepositoryAndRequirement(form);
  const requests = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const create = client.missionCreate.bind(client);
    const ids: string[] = [];
    client.missionCreate = async params => {
      ids.push(params.request_id);
      const result = await create(params);
      if (ids.length === 1) throw new Error("response lost");
      return result;
    };
    return ids;
  });
  const submit = form.getByTestId("create-submit");
  await submit.press("Enter");
  await expect(form.getByTestId("create-error").getByRole("alert")).toContainText("다시");
  const [draft] = await harnessMissions(page);
  expect(draft.state).toBe("draft");
  await submit.press("Enter");
  await expect(page.getByTestId("mission-page")).toBeVisible();
  await expect.poll(async () => (await harnessMissions(page)).map(m => m.state)).toContain("running");
  const missions = await harnessMissions(page);
  expect(missions.map(m => m.id)).toEqual([draft.id]);
  const ids = await requests.jsonValue();
  expect(ids).toEqual([ids[0], ids[0]]);
});

test("생성 요청 실패 안내로 초점을 옮기고 입력을 유지한 채 키보드로 재시도한다", async ({ page }) => {
  await page.getByTestId("new-mission-button").press("Enter");
  const dialog = await fillDialog(page, "문서 정리");
  await fillRepositoryAndRequirement(dialog);
  const request = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const create = client.missionCreate.bind(client);
    let fail!: () => void;
    const pending = new Promise<void>(resolve => { fail = resolve; });
    let calls = 0;
    client.missionCreate = async (...args) => {
      if (++calls > 1) return create(...args);
      await pending;
      throw new Error("storage unavailable");
    };
    return { fail, count: () => calls };
  });
  const submit = dialog.getByTestId("create-submit");
  await submit.press("Enter");
  await expect(submit).toBeDisabled();
  await expect(dialog.locator(".mission-create-actions")).toBeFocused({ timeout: 1500 });
  await request.evaluate(r => r.fail());
  const error = dialog.getByTestId("create-error");
  await expect(error.getByRole("alert")).toBeVisible();
  await expect(error.getByRole("alert")).toContainText(/작업 생성.*입력.*작업 시작.*다시/);
  expect(await request.evaluate(r => r.count())).toBe(1);
  await expect(error).toBeFocused({ timeout: 1500 });
  await expect(error).toBeInViewport();
  await expect(dialog.getByTestId("create-goal")).toHaveValue("문서 정리");
  await expect(dialog.getByTestId("create-repo")).toHaveValue("/repo");
  await expect(dialog.getByTestId("create-req-0")).toHaveValue("The requested behavior works.");
  expect(await harnessMissions(page)).toHaveLength(0);
  await page.keyboard.press("Tab");
  await expect(error.locator("summary")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(submit).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await harnessMissions(page)).map(m => m.state)).toEqual(["running"]);
  expect(await request.evaluate(r => r.count())).toBe(2);
});

test("320×667에서 제출 버튼에서 Shift+Tab으로 돌아온 목표 입력란이 잘리지 않는다", async ({ page }) => {
  // 작성 화면을 열기 전에 폭을 줄이면 상단 버튼이 없는 모바일 화면으로 바뀐다.
  await page.getByTestId("new-mission-button").press("Enter");
  await expect(page.getByTestId("mission-create")).toBeVisible();
  await page.setViewportSize({ width: 320, height: 667 });
  const dialog = await fillDialog(page, "모바일 검증");
  await fillRepositoryAndRequirement(dialog);
  await dialog.getByTestId("create-run-settings").locator("summary").press("Enter");
  const submit = dialog.getByTestId("create-submit");
  const goal = dialog.getByTestId("create-goal");
  await submit.focus();
  await expect(submit).toBeInViewport({ ratio: 1 });
  for (let i = 0; i < 35 && !await goal.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Shift+Tab");
  }
  await expect(goal).toBeFocused();
  await expect(goal).toBeInViewport({ ratio: 1, timeout: 1500 });
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
});

test.describe("좁은 화면의 작업 작성", () => {
  test.use({ hasTouch: true });

  for (const [width, height] of [[375, 667], [667, 320]]) {
    test(`${width}×${height}에서 완료 조건 추가와 삭제를 키보드와 터치로 조작한다`, async ({ page }) => {
      await page.getByTestId("new-mission-button").tap();
      await page.setViewportSize({ width, height });
      const form = await fillDialog(page, "완료 조건 편집");
      await fillRepositoryAndRequirement(form);
      const add = form.getByTestId("create-add-req");
      await add.press("Enter");
      const second = form.getByTestId("create-req-1");
      await expect(second).toBeFocused();
      const remove = form.locator(".mission-requirement-row > button").last();
      await second.fill("두 번째 조건");
      for (const control of [form.getByTestId("create-req-verification-1"), form.getByTestId("create-req-human-1"), remove]) {
        await page.keyboard.press("Tab");
        await expect(control).toBeFocused();
        await expect(control).toBeInViewport({ ratio: 1 });
      }
      expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      const box = (await remove.boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2 + 20);
      await expect(form.locator(".mission-requirement-row")).toHaveCount(1, { timeout: 1500 });
      await expect(form.getByTestId("create-req-0")).toHaveValue("The requested behavior works.");
      expect((await add.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await add.tap({ position: { x: 20, y: 40 } });
      await expect(second).toBeFocused();
      await expect(second).toHaveValue("");
    });
  }

  test("visualViewport만 줄거나 이동해도 목표와 제출·취소 버튼이 보인다", async ({ page }) => {
    await page.getByTestId("new-mission-button").tap();
    await page.setViewportSize({ width: 320, height: 667 });
    const form = await fillDialog(page, "편집 중인 목표");
    const goal = form.getByTestId("create-goal");
    await goal.tap();
    for (const [event, height, top] of [
      ["resize", 320, 0], ["scroll", 320, 180], ["scroll", 320, 0], ["resize", 667, 0],
    ] as const) {
      await page.evaluate(({ event, height, top }) => {
        const viewport = window.visualViewport!;
        Object.defineProperties(viewport, {
          height: { configurable: true, value: height },
          offsetTop: { configurable: true, value: top },
        });
        viewport.dispatchEvent(new Event(event));
      }, { event, height, top });
      await expect(goal).toBeFocused();
      await expect.poll(() => form.evaluate(el => {
        const viewport = window.visualViewport!;
        const bounds = document.activeElement!.getBoundingClientRect();
        const actions = el.querySelector(".mission-create-actions")!.getBoundingClientRect();
        return bounds.top >= Math.max(viewport.offsetTop, el.getBoundingClientRect().top)
          && bounds.bottom <= actions.top && actions.bottom <= viewport.offsetTop + viewport.height + 1;
      }), { timeout: 1500 }).toBe(true);
    }
    await expect(goal).toHaveValue("편집 중인 목표");
  });

  for (const field of ["create-goal", "create-req-0"]) {
    test(`키보드 노출처럼 320×320으로 줄여도 ${field} 입력란과 제출·취소 버튼을 조작할 수 있다`, async ({ page }) => {
      await page.getByTestId("new-mission-button").tap();
      await page.setViewportSize({ width: 320, height: 667 });
      const form = await fillDialog(page, "모바일 입력");
      await fillRepositoryAndRequirement(form);
      const input = form.getByTestId(field);
      await input.tap();
      await page.setViewportSize({ width: 320, height: 320 });
      await expect(input).toBeFocused();
      const submit = form.getByTestId("create-submit");
      const cancel = form.locator(".mission-create-actions").getByRole("button", { name: "취소", exact: true });
      for (const control of [input, submit, cancel]) {
        await expect.poll(() => control.evaluate(el => {
          const { left, width, top, bottom } = el.getBoundingClientRect();
          return [top + 3, bottom - 3].every(y => el.contains(document.elementFromPoint(left + width / 2, y)));
        }), { timeout: 1500 }).toBe(true);
      }
      await page.keyboard.insertText("수정");
      await expect(input).toHaveValue(/수정/);
      const save = field === "create-goal";
      const box = (await (save ? submit : cancel).boundingBox())!;
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await expect(form).toHaveCount(0);
      expect(await harnessMissions(page)).toHaveLength(save ? 1 : 0);
    });
  }

  test("320×667에서 일반 작성의 닫기 버튼은 44px 터치 영역의 왼쪽 가장자리에서도 동작한다", async ({ page }) => {
    await page.getByTestId("new-mission-button").tap();
    await page.setViewportSize({ width: 320, height: 667 });
    const form = await fillDialog(page, "모바일 작업 작성");
    const close = form.getByRole("button", { name: "닫기", exact: true });
    await expect(close).toBeInViewport({ ratio: 1 });
    expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    const box = (await close.boundingBox())!;
    expect.soft(box.width).toBeGreaterThanOrEqual(44);
    expect.soft(box.height).toBeGreaterThanOrEqual(44);
    await page.touchscreen.tap(box.x + box.width - 39, box.y + box.height / 2);
    await expect(form).toHaveCount(0, { timeout: 1500 });
    expect(await harnessMissions(page)).toHaveLength(0);
  });

  test("320×667에서 일반 작성의 제출·취소 버튼은 44px 터치 영역을 확보하고 가장자리에서 제출된다", async ({ page }) => {
    await page.getByTestId("new-mission-button").tap();
    await page.setViewportSize({ width: 320, height: 667 });
    const form = await fillDialog(page, "모바일 작업 생성");
    await fillRepositoryAndRequirement(form);
    expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    const submit = form.getByTestId("create-submit");
    const cancel = form.locator(".mission-create-actions").getByRole("button", { name: "취소", exact: true });
    for (const button of [submit, cancel]) {
      await expect(button).toBeInViewport({ ratio: 1 });
      const box = (await button.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    const box = (await submit.boundingBox())!;
    await page.touchscreen.tap(box.x + 5, box.y + 5);
    await expect(page.getByTestId("mission-page")).toBeVisible();
    expect(await harnessMissions(page)).toHaveLength(1);
  });

  test("320×667에서 빈 목표와 저장소 경로를 키보드로 차례로 고쳐 제출한다", async ({ page }) => {
    await page.getByTestId("new-mission-button").press("Enter");
    await page.setViewportSize({ width: 320, height: 667 });
    const form = await fillDialog(page, "");
    const goal = form.getByTestId("create-goal");
    const location = form.getByTestId("create-location");
    const summary = location.locator("summary");
    const repo = form.getByTestId("create-repo");
    if (!await repo.isVisible()) await summary.press("Enter");
    await repo.clear();
    await summary.press("Enter");
    await expect(repo).toBeHidden();
    const submit = form.getByTestId("create-submit");
    await expect(submit).toBeEnabled();
    await expect(submit).toHaveText("목표 입력하기");
    await submit.press("Enter");
    await expect(goal).toBeFocused();
    await page.keyboard.insertText("검색 개선");
    await page.keyboard.press("Control+Enter");

    await expect(repo).toBeFocused();
    await expect(repo).toHaveAccessibleDescription(/Git 저장소 경로를 입력하세요/);
    await expect(repo).toBeInViewport({ ratio: 1 });
    const alert = form.getByTestId("create-error").getByRole("alert");
    await expect(alert).toBeInViewport({ ratio: 1 });
    expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    // 이유 줄이 생기며 하단 높이가 바뀐다 — 자리가 잡힌 뒤의 위치를 본다.
    await expect.poll(async () => {
      const errorBox = (await alert.boundingBox())!;
      const actions = (await form.locator(".mission-create-actions").boundingBox())!;
      return errorBox.y + errorBox.height - actions.y;
    }, { timeout: 1500 }).toBeLessThanOrEqual(0);
    expect(await harnessMissions(page)).toHaveLength(0);

    await page.keyboard.type("/repo");
    await expect(alert).toHaveCount(0);
    await expect(goal).toHaveValue("검색 개선");
    await submit.press("Enter");
    await expect(page.getByTestId("mission-page")).toBeVisible();
    expect(await harnessMissions(page)).toHaveLength(1);
  });

  test("320×667에서 접힌 비용 상한의 입력칸과 오류가 고정 버튼 위에 함께 보인다", async ({ page }) => {
    await page.getByTestId("new-mission-button").tap();
    await page.setViewportSize({ width: 320, height: 667 });
    const dialog = await fillDialog(page, "비용 상한 확인");
    await fillRepositoryAndRequirement(dialog);
    const toggle = dialog.getByTestId("create-run-settings").locator("summary");
    const cost = dialog.getByTestId("create-cost-cap");
    await toggle.tap();
    await cost.fill("1.12345678");
    await toggle.tap();
    await expect(cost).toBeHidden();
    await dialog.getByTestId("create-submit").tap();

    const alert = dialog.getByTestId("create-error").getByRole("alert");
    await expect(cost).toBeFocused();
    await expect(cost).toHaveAccessibleDescription(/소수점 이하 6자리/);
    await expect(cost).toBeInViewport({ ratio: 1 });
    await expect(alert).toBeInViewport({ ratio: 1 });
    const errorBox = (await alert.boundingBox())!;
    const actions = (await dialog.locator(".mission-create-actions").boundingBox())!;
    expect(errorBox.y + errorBox.height).toBeLessThanOrEqual(actions.y);
  });
});

test("생성 응답을 기다리는 동안 진행 상태를 알리고 연속 클릭과 Enter로 중복 생성하지 않는다", async ({ page }) => {
  await page.getByTestId("new-mission-button").click();
  const dialog = await fillDialog(page, "지연된 작업 생성");
  await fillRepositoryAndRequirement(dialog);
  await dialog.getByTestId("outline-open").click();
  await dialog.locator("summary").filter({ hasText: "내 템플릿" }).click();
  const templateName = dialog.getByRole("textbox", { name: "템플릿 이름" });
  await expect(templateName).toBeEditable();
  const request = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const create = client.missionCreate.bind(client);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    client.missionCreate = async (...args) => {
      calls++;
      await pending;
      return create(...args);
    };
    return { release, count: () => calls };
  });
  const submit = dialog.getByTestId("create-submit");
  const progress = dialog.locator(".mission-create-actions").getByRole("status");
  await expect(progress).toBeEmpty();
  await dialog.getByTestId("create-req-0").focus();
  for (let i = 0; i < 30 && !await submit.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(submit).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => request.evaluate(r => r.count())).toBe(1);
  await expect(submit).toBeDisabled();
  await expect(templateName).toBeDisabled();
  await expect(submit).toHaveAccessibleName("만드는 중…");
  const actions = dialog.locator(".mission-create-actions");
  await expect(actions).toBeFocused({ timeout: 1500 });
  await expect(actions).toHaveAccessibleName("만드는 중…");
  await page.keyboard.press("Enter");
  await expect(actions).toBeFocused();
  await expect(submit).toBeInViewport({ ratio: 1 });
  const box = (await submit.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { clickCount: 3 });
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+Enter");
  expect(await request.evaluate(r => r.count())).toBe(1);
  await expect(progress).toHaveText("만드는 중…");
  await request.evaluate(r => r.release());
  await expect(page.getByTestId("mission-page")).toBeVisible();
  await expect.poll(async () => (await harnessMissions(page)).map(m => m.state)).toEqual(["running"]);
  expect(await request.evaluate(r => r.count())).toBe(1);
});
