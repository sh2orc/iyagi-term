import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect, type Page, test } from "@playwright/test";
import { harnessMissions, keepCreateExtrasOpen, prepare } from "./helpers";

test.beforeEach(({ page }) => keepCreateExtrasOpen(page));

test("빈 화면에서 팀 조회 실패 후 Tab과 Enter로 첫 미션 작성 화면을 연다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  const restoreList = await page.evaluateHandle(() => {
    const { client } = window.__mockDaemon!;
    const list = client.templateList;
    client.templateList = async () => { throw new Error("offline"); };
    return () => { client.templateList = list; };
  });
  await page.getByTestId("new-tab-button").press("Enter");
  const guide = page.getByTestId("empty-mission-card");
  const create = guide.getByRole("button", { name: "새 AI 작업…", exact: true });
  await expect(guide.getByRole("alert")).toContainText("팀 정보를 불러오지 못했습니다");
  await restoreList.evaluate(restore => restore());
  await guide.getByRole("button", { name: "CLI 빠른 설정 열기" }).press("Tab");
  await expect(create).toBeFocused();
  await expect(create).toHaveAccessibleDescription(/팀 정보를 불러오지 못했습니다/);
  await expect(page.getByTestId("mission-create")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("create-goal")).toBeFocused();
  await expect(page.getByTestId("create-quick-setup")).toBeVisible();
});

test("빈 화면에서 작성 패널을 닫은 뒤 팀 재조회 중에도 새 AI 작업 버튼의 초점을 유지한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  await page.getByTestId("new-tab-button").press("Enter");
  const guide = page.getByTestId("empty-mission-card");
  const create = guide.getByRole("button", { name: "새 AI 작업…", exact: true });
  await expect(create).toBeEnabled();
  await create.press("Enter");
  await expect(page.getByTestId("create-goal")).toBeFocused();
  const release = await page.evaluateHandle(() => {
    const { client } = window.__mockDaemon!;
    const list = client.templateList.bind(client);
    let resolve!: () => void;
    const pending = new Promise<void>(done => { resolve = done; });
    client.templateList = async params => {
      await pending;
      return list(params);
    };
    return resolve;
  });
  await page.keyboard.press("Escape");
  await expect(guide.getByRole("status")).toBeVisible();
  await expect(create).toBeDisabled();
  await expect(create).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("mission-create")).toHaveCount(0);
  await release.evaluate(done => done());
  await expect(create).toBeEnabled();
  await expect(create).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("create-goal")).toBeFocused();
});

test("빈 화면에서 첫 미션 작성을 Esc·닫기·취소로 끝내면 새 AI 작업 버튼으로 초점이 돌아온다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  await page.getByTestId("new-tab-button").press("Enter");
  const guide = page.getByTestId("empty-mission-card");
  const create = guide.getByRole("button", { name: "새 AI 작업…", exact: true });
  const form = page.getByTestId("mission-create");
  await guide.getByRole("button", { name: "CLI 빠른 설정 열기" }).press("Tab");
  for (const action of ["Escape", "닫기", "취소"]) {
    await expect(create).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(form.getByTestId("create-goal")).toBeFocused();
    if (action === "Escape") await page.keyboard.press("Escape");
    else await form.getByRole("button", { name: action, exact: true }).press("Enter");
    await expect(form).toHaveCount(0);
    await expect(create, action).toBeFocused({ timeout: 1500 });
  }
});

test("팀이 없는 첫 실행에서 작성 화면의 빠른 설정으로 팀을 만들고 첫 작업을 시작한다", async ({ page }) => {
  await prepare(page);
  await page.getByTestId("new-mission-button").press("Enter");
  const form = page.getByTestId("mission-create");
  const goal = form.getByTestId("create-goal");
  const submit = form.getByTestId("create-submit");
  await goal.fill("첫 작업으로 검색 결과를 정렬해 주세요.");
  await expect(form.getByTestId("auto-cli-team")).toContainText("Codex");
  await expect(form.getByTestId("auto-cli-team")).not.toContainText("Claude Code");
  await expect(submit).toBeEnabled();
  const location = form.getByTestId("create-location");
  if (!await location.evaluate(el => (el as HTMLDetailsElement).open)) await location.locator("summary").press("Enter");
  await form.getByTestId("create-repo").fill("/repo");
  await page.keyboard.press("Tab");
  await expect(form.getByTestId("create-repo-status")).toContainText("/repo");

  const quick = form.getByTestId("create-quick-setup");
  await quick.locator(".mission-team-single > summary").press("Enter");
  const create = quick.locator("[data-runtime=codex]").getByRole("button", { name: "이 모델로 팀 만들기" });
  await expect(create).toBeEnabled();
  await create.press("Enter");
  await expect(quick).toHaveCount(0);
  const team = form.getByTestId("create-team");
  await expect(team.locator("option:checked")).toHaveText("Codex · gpt-5.6-luna · Codex");
  await expect(team).toBeFocused({ timeout: 1500 });
  await expect(goal).toHaveValue("첫 작업으로 검색 결과를 정렬해 주세요.");
  await expect(submit).toBeEnabled();
  await submit.press("Enter");
  await expect(page.getByTestId("mission-page")).toBeVisible();
  await expect.poll(async () => (await harnessMissions(page)).map(m => m.state)).toEqual(["running"]);
});

test("시간 제한 편집 도중 새로고침하면 초안의 마지막 유효한 분 값과 요약이 일치한다", async ({ page }) => {
  await prepare(page);
  await page.getByTestId("new-mission-button").press("Enter");
  await page.getByTestId("create-goal").fill("시간 제한 복원");
  await page.getByTestId("create-run-settings").locator("summary").click();
  const minutes = page.getByTestId("create-time-limit");
  await minutes.fill("35");
  await minutes.fill("0");
  await expect(minutes).toBeFocused();
  await page.reload();
  await expect(page.getByTestId("create-goal")).toHaveValue("시간 제한 복원");
  await expect(page.getByTestId("create-run-settings-summary")).toContainText("35분");
  await expect(minutes).toHaveValue("35", { timeout: 2000 });
});

test("뒤로 가기와 새로고침 후 입력을 복원하고 생성한 작업의 초안은 지운다", async ({ page }) => {
  await prepare(page);
  const field = (name: string) => page.getByTestId("create-" + name);
  await page.getByTestId("new-mission-button").press("Enter");
  await field("goal").fill("검색 결과 정렬 개선");
  const location = field("location");
  if (!await location.evaluate(el => (el as HTMLDetailsElement).open)) await location.locator("summary").press("Enter");
  await field("repo").fill("/repo");
  await field("requirements").locator("summary").press("Enter");
  await field("req-0").fill("기존 순서 유지");
  await field("plan-confirm").check();
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await expect(page.locator(".settings-nav")).toBeVisible();
  await page.goBack();
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await expect(field("goal")).toHaveValue("검색 결과 정렬 개선");
    await expect(field("repo")).toHaveValue("/repo");
    await expect(field("req-0")).toHaveValue("기존 순서 유지");
    await expect(field("plan-confirm")).toBeChecked();
    await expect(field("quick-setup")).toBeVisible();
  }
  await field("plan-auto").check();
  await page.getByTestId("edit-cli-team").press("Enter");
  await expect(page.getByTestId("assign-lead").locator("option:checked")).toContainText("Codex");
  await expect(page.getByTestId("assign-builder").locator("option:checked")).toContainText("Codex");
  await expect(field("submit")).toBeEnabled();
  await field("submit").press("Enter");
  await expect(page.getByTestId("mission-page")).toBeVisible();
  await expect(page.locator(".mission-crew")).toBeVisible();
  await expect(page.getByTestId("toggle-board")).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await page.getByTestId("new-mission-button").press("Enter");
  await expect(field("goal")).toHaveValue("");
  await expect(field("req-0")).toHaveValue("");
});

test("설정에서 연속 새로고침 후 뒤로 가면 작성 중인 작업과 완료 조건을 복원한다", async ({ page }) => {
  await prepare(page);
  await openBlankMission(page);
  const goal = page.getByTestId("create-goal");
  const condition = page.getByTestId("create-req-0");
  await goal.fill("검색 정렬 개선");
  await page.getByTestId("create-requirements").locator("summary").click();
  await condition.fill("동점 순서 유지");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const settings = page.locator(".settings-nav");
  await expect(settings).toBeVisible();
  for (let i = 0; i < 2; i++) {
    await page.reload();
    await expect(settings).toBeVisible();
  }
  await page.goBack();
  await expect(goal).toBeVisible();
  await expect(goal).toHaveValue("검색 정렬 개선");
  await expect(condition).toHaveValue("동점 순서 유지");
});

test("새로고침용 초안에는 민감한 목표와 AI 지시를 복사하지 않는다", async ({ page }) => {
  await prepare(page);
  await page.getByTestId("new-mission-button").press("Enter");
  await page.getByTestId("create-goal").fill("token=fixture-private-value");
  await page.getByTestId("outline-open").press("Enter");
  await page.getByTestId("outline-instruction").fill("fixture-private-instruction");
  await page.getByTestId("create-requirements").locator("summary").press("Enter");
  await page.getByTestId("create-req-0").fill("일반 조건");
  await page.addInitScript(() => {
    Object.assign(window, { leakedDraft: JSON.stringify(sessionStorage).includes("fixture-private") });
  });
  await page.reload();
  await expect(page.getByTestId("create-goal")).toHaveValue("");
  await expect(page.getByTestId("create-req-0")).toHaveValue("일반 조건");
  expect(await page.evaluate(() => Reflect.get(window, "leakedDraft"))).toBe(false);
});

async function openBlankMission(page: Page) {
  await expect(page.locator('.tab-bar[aria-busy="false"]')).toBeVisible();
  const shell = page.getByRole("dialog").filter({ hasText: "시작 터미널 선택" });
  await page.addLocatorHandler(shell, () => shell.getByRole("button", { name: "취소" }).click());
  await expect(page.getByTestId("create-goal")).toHaveCount(0);
  await page.getByTestId("new-mission-button").click();
  await expect(page.getByTestId("create-goal")).toHaveValue("");
}

test("새로고침 중 복제한 탭은 원본 초안을 복원하지 않는다", async ({ baseURL }) => {
  // window.open과 달리 실제 탭 복제는 방문 기록과 sessionStorage를 함께 복사한다.
  // 시험 결과 폴더 이름에는 한글이 들어간다. 언어 설정이 없는 Linux에서는 Chromium이 그 경로를 읽지 못한다.
  const ext = mkdtempSync(join(tmpdir(), "duplicate-tab-"));
  writeFileSync(ext + "/manifest.json", JSON.stringify({
    manifest_version: 3, name: "Duplicate tab", version: "1", background: { service_worker: "worker.js" },
  }));
  writeFileSync(ext + "/worker.js", `
    self.duplicateTab = async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      await chrome.tabs.duplicate(tab.id);
    };
  `);
  const context = await chromium.launchPersistentContext("", {
    baseURL, channel: "chromium", args: ["--disable-extensions-except=" + ext, "--load-extension=" + ext],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const page = context.pages()[0];
    await prepare(page);
    await openBlankMission(page);
    await page.getByTestId("create-goal").fill("원본 목표");
    await page.evaluate(() => sessionStorage.setItem("clone-control", "original"));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/src/main.tsx*", async route => { await gate; await route.continue(); });
    const requested = page.waitForRequest("**/src/main.tsx*");
    const reload = page.reload();
    await requested;
    const other = context.waitForEvent("page");
    await worker.evaluate(() => Reflect.get(self, "duplicateTab")());
    const copy = await other;
    release();
    await reload;
    await expect(page.getByTestId("create-goal")).toHaveValue("원본 목표");
    await expect(copy.locator('.tab-bar[aria-busy="false"]')).toBeVisible();
    expect(await copy.evaluate(() => sessionStorage.getItem("clone-control"))).toBe("original");
    await openBlankMission(copy);
    await copy.getByTestId("create-goal").fill("복제 탭 목표");
    await copy.reload();
    await expect(copy.getByTestId("create-goal")).toHaveValue("복제 탭 목표");
    await expect(page.getByTestId("create-goal")).toHaveValue("원본 목표");
  } finally {
    await context.close();
    rmSync(ext, { recursive: true, force: true });
  }
});

test("다른 프로젝트를 열 때 이전 프로젝트의 초안을 전달하지 않는다", async ({ page }) => {
  await prepare(page);
  await openBlankMission(page);
  await page.getByTestId("create-goal").fill("프로젝트 A 목표");
  await page.addInitScript(() => {
    Object.assign(window, { leakedDraft: JSON.stringify(sessionStorage).includes("프로젝트 A 목표") });
  });
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openModal({ kind: "projects" });
  });
  const dialog = page.locator(".projects");
  await expect(dialog).toHaveAttribute("aria-busy", "false");
  await dialog.getByLabel("프로젝트 이름").fill("프로젝트 B");
  await Promise.all([page.waitForEvent("framenavigated"), dialog.getByText("새 프로젝트 열기").click()]);
  await expect(page.locator('.tab-bar[aria-busy="false"]')).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, "leakedDraft"))).toBe(false);
  await openBlankMission(page);
});

for (const failure of ["프로젝트 읽기", "초안 저장"]) {
  test(`${failure} 실패 시 새로고침을 취소하고 수정한 입력을 다시 복원한다`, async ({ page }) => {
    await prepare(page);
    await openBlankMission(page);
    const goal = page.getByTestId("create-goal");
    await goal.fill("작성 중");
    const restore = await page.evaluateHandle(failure => {
      if (failure === "프로젝트 읽기") {
        const descriptor = Object.getOwnPropertyDescriptor(window, "localStorage")!;
        Object.defineProperty(window, "localStorage", {
          configurable: true, get() { throw new DOMException("blocked", "SecurityError"); },
        });
        return () => { Object.defineProperty(window, "localStorage", descriptor); };
      }
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === "iyagi.mission.create-reload.v1") throw new DOMException("full", "QuotaExceededError");
        set.call(this, key, value);
      };
      return () => { Storage.prototype.setItem = set; };
    }, failure);
    await goal.fill("최신 목표");
    const warning = page.waitForEvent("dialog", { timeout: 3000 });
    const reload = page.evaluate(() => location.reload());
    const dialog = await warning;
    await dialog.dismiss();
    await reload;
    expect(dialog.type()).toBe("beforeunload");
    await expect(goal).toHaveValue("최신 목표");
    await restore.evaluate(reset => reset());
    await goal.fill("수정한 목표");
    await page.reload();
    await expect(goal).toHaveValue("수정한 목표");
  });
}

test("초안의 완료 조건 한 행과 선행 작업 정보가 손상돼도 나머지 입력을 복원한다", async ({ page }) => {
  await prepare(page);
  await openBlankMission(page);
  const goal = page.getByTestId("create-goal");
  await goal.fill("검색 정렬 개선");
  await page.getByTestId("outline-open").click();
  await page.getByRole("button", { name: "작업 추가", exact: true }).click();
  const step = page.getByTestId("outline-step-0");
  await step.fill("정렬 기준 확인");
  await page.getByTestId("create-requirements").locator("summary").click();
  await page.getByTestId("create-add-req").click();
  const condition = page.getByTestId("create-req-1");
  await condition.fill("동점 순서 유지");
  await page.addInitScript(() => {
    const key = "iyagi.mission.create-reload.v1";
    const data = sessionStorage.getItem(key);
    if (!data) return;
    const saved = JSON.parse(data);
    saved.draft.requirements[0] = null;
    saved.draft.steps[0].after = null;
    sessionStorage.setItem(key, JSON.stringify(saved));
  });
  await page.reload();
  await expect(goal).toHaveValue("검색 정렬 개선");
  await expect(step).toHaveValue("정렬 기준 확인");
  await expect(condition).toHaveValue("동점 순서 유지");
  await page.getByTestId("create-requirements").locator("summary").click();
  await page.getByTestId("create-req-0").fill("새 조건");
  await expect(condition).toHaveValue("동점 순서 유지");
});

test("손상된 초안은 복원 실패를 안내하고 새 입력을 방해하지 않는다", async ({ page }) => {
  await prepare(page);
  await openBlankMission(page);
  const goal = page.getByTestId("create-goal");
  await goal.fill("이전 목표");
  await page.addInitScript(() => {
    const key = "iyagi.mission.create-reload.v1";
    if (sessionStorage.getItem(key)) sessionStorage.setItem(key, "{");
  });
  await page.reload();
  await expect(page.getByRole("status").filter({ hasText: "미션 초안을 읽을 수 없어" })).toBeVisible();
  await openBlankMission(page);
  await goal.fill("새 목표");
  await expect(goal).toHaveValue("새 목표");
});

for (const field of ["템플릿 이름", "직접 수정한 제안 목표"]) {
  test(`미저장 입력 보호 · ${field} 작성 중 설정 이동과 새로고침을 취소할 수 있다`, async ({ page }) => {
    await prepare(page);
    await openBlankMission(page);
    await page.evaluate(() => {
      const client = window.__mockDaemon!.client;
      client.automationAiGet = async () => ({
        config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
      });
      client.missionOutline = async () => ({
        goal: "제안 목표", steps: [{ text: "분석", after: [] }], requirements: ["확인"],
      });
    });
    await page.getByTestId("create-goal").fill("원래 목표");
    await page.getByTestId("outline-open").click();
    if (field === "템플릿 이름") await page.locator("summary", { hasText: "내 템플릿" }).click();
    else await page.getByTestId("outline-generate").click();
    const input = field === "템플릿 이름" ? page.getByRole("textbox", { name: field })
      : page.getByTestId("outline-preview").getByRole("textbox");
    await input.fill("배포 전 검토");
    const dialogs: string[] = [];
    page.on("dialog", async dialog => {
      dialogs.push(dialog.type());
      await dialog.dismiss();
    });
    await page.getByRole("button", { name: "설정", exact: true }).click();
    expect(dialogs).toEqual(["confirm"]);
    await expect(input).toHaveValue("배포 전 검토");
    await page.evaluate(() => location.reload());
    await expect.poll(() => dialogs).toEqual(["confirm", "beforeunload"]);
    await expect(input).toHaveValue("배포 전 검토");

    await input.fill(field === "템플릿 이름" ? "" : "제안 목표");
    await page.getByRole("button", { name: "설정", exact: true }).click();
    await expect(page.locator(".settings-nav")).toBeVisible();
    expect(dialogs).toEqual(["confirm", "beforeunload"]);
  });
}

test("새로고침으로 사라질 AI 지시나 민감한 목표가 있으면 이탈을 취소할 수 있다", async ({ page }) => {
  await prepare(page);
  await openBlankMission(page);
  const goal = page.getByTestId("create-goal");
  await goal.fill("정렬 개선");
  await page.getByTestId("outline-open").click();
  const instruction = page.getByTestId("outline-instruction");
  await instruction.fill("조건을 둘로 나눠 주세요");
  const cancelReload = async () => {
    const warning = page.waitForEvent("dialog", { timeout: 3000 });
    const reload = page.evaluate(() => location.reload());
    const dialog = await warning;
    expect(dialog.type()).toBe("beforeunload");
    await dialog.dismiss();
    await reload;
  };
  await cancelReload();
  await expect(instruction).toHaveValue("조건을 둘로 나눠 주세요");
  await instruction.fill("");
  await goal.fill("token=fixture-private-value");
  await cancelReload();
  await expect(goal).toHaveValue("token=fixture-private-value");
  await goal.fill("정렬 개선");
  page.on("dialog", dialog => dialog.dismiss());
  await page.reload();
  await expect(goal).toHaveValue("정렬 개선");
});

for (const [name, destination] of [
  ["모델·팀·검증 설정", ".settings-nav"],
  ["자동입력 설정", ".automation-page"],
  ["배치 편집", ".layout-editor-page"],
  ["자동 입력", ".automation-page"],
  ["설정", ".settings-nav"],
]) {
  test(`복원할 수 없는 입력이 있으면 ${name} 이동을 취소하거나 확인할 수 있다`, async ({ page }) => {
    await prepare(page);
    await openBlankMission(page);
    const goal = page.getByTestId("create-goal");
    await goal.fill("정렬 개선");
    await page.getByTestId("outline-open").click();
    const instruction = page.getByTestId("outline-instruction");
    await instruction.fill("조건을 둘로 나눠 주세요");
    if (name === "모델·팀·검증 설정") await page.locator(".mission-create-team-help summary").click();
    const link = page.getByRole("button", { name, exact: true });
    for (const accept of [false, true]) {
      const warning = page.waitForEvent("dialog", { timeout: 3000 });
      const click = link.click();
      const dialog = await warning;
      if (accept) await dialog.accept();
      else await dialog.dismiss();
      await click;
      expect(dialog.type()).toBe("confirm");
      expect(dialog.message()).toContain("새로고침");
      if (accept) {
        await expect(page.locator(destination)).toBeVisible();
        await page.goBack();
      }
      await expect(page.locator(destination)).not.toBeVisible();
      await expect(goal).toBeVisible();
      await expect(goal).toHaveValue("정렬 개선");
      await expect(instruction).toHaveValue("조건을 둘로 나눠 주세요");
    }
  });
}

test("작업 작성 중 뒤로 가기 이탈을 취소하면 목표와 보강 지시를 유지한다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".settings-return").click();
  await openBlankMission(page);
  const goal = page.getByTestId("create-goal");
  await goal.fill("정렬 개선");
  await page.getByTestId("outline-open").click();
  const instruction = page.getByTestId("outline-instruction");
  await instruction.fill("조건을 둘로 나눠 주세요");

  for (const accept of [false, true]) {
    const warning = page.waitForEvent("dialog", { timeout: 3000 });
    const back = page.goBack();
    const dialog = await warning;
    if (accept) await dialog.accept();
    else await dialog.dismiss();
    await back;
    expect(dialog.type()).toBe("confirm");
    expect(dialog.message()).toContain("새로고침");
    if (!accept) {
      await expect(goal).toBeVisible();
      await expect(goal).toHaveValue("정렬 개선");
      await expect(instruction).toHaveValue("조건을 둘로 나눠 주세요");
    }
  }
  await expect(page.locator(".settings-nav")).toBeVisible();
});
