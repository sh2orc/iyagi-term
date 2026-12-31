import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { DetailTab } from "../../src/features/missions/uiStore";
import { prepare, seedAndOpen } from "./helpers";

test.beforeEach(async ({ page }) => {
  const shell = page.getByRole("dialog").filter({ hasText: "시작 터미널 선택" });
  await page.addLocatorHandler(shell, () => shell.getByRole("button", { name: "취소" }).click());
});

test("일시정지·재개·중단 실패 후 키보드 재시도에서 상태와 초점을 유지한다", async ({ page, browserName }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 2 });
  const option = browserName === "webkit" && process.platform === "darwin" ? "Alt+" : "";
  const composer = page.getByTestId("lead-composer");
  const draft = "배포 전에 변경 사항을 확인해 줘";
  const requests = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    const control = client.missionControl.bind(client);
    const path = "/src/features/daemon/client.ts";
    const { RpcClientError } = await import(path);
    const calls: string[] = [];
    let release!: () => void;
    client.missionControl = async params => {
      calls.push(params.action);
      if (calls.length % 2) {
        await new Promise<void>(resolve => { release = resolve; });
        throw new RpcClientError("STORAGE_UNAVAILABLE", "retry");
      }
      return control(params);
    };
    return { calls, release: () => release() };
  });
  const status = page.locator(".mission-header .mission-state");
  const menu = page.getByTestId("mission-control");
  const alert = page.getByTestId("mission-control-error").getByRole("alert");
  const retry = alert.getByRole("button", { name: "다시 시도" });
  const confirmStop = async () => {
    await page.keyboard.press(option + "Shift+Tab");
    await expect(page.getByTestId("mission-cancel-ok")).toBeFocused();
    await page.keyboard.press("Enter");
  };
  await expect(status).toHaveRole("status");
  const pending = page.locator(".mission-header").getByRole("status").filter({ hasText: "요청 중" });
  for (const [action, before, after, message] of [
    ["pause", "실행 중", "일시정지됨", "일시정지 요청 중…"],
    ["resume", "일시정지됨", "실행 중", "재개 요청 중…"],
    ["cancel", "실행 중", "취소됨", "중단 요청 중…"],
  ]) {
    const stop = action === "cancel";
    if (stop) {
      await page.getByTestId("toggle-lead").press("Enter");
      await composer.fill(draft);
    }
    await page.getByTestId(stop ? "mission-quick-stop" : "mission-quick-toggle").press("Enter");
    if (stop) await confirmStop();
    await expect(pending).toContainText(message);
    await expect(pending).toBeVisible();
    await expect(status).toHaveText(before);
    await requests.evaluate(probe => probe.release());
    await expect(alert).toContainText("잠시 후 다시 시도하세요");
    if (stop) {
      await expect(alert).toContainText("AI 작업 전체 중단 요청이 실패했습니다.");
      await expect(composer).toBeEditable();
      await expect(composer).toHaveValue(draft);
    }
    await expect(pending).toHaveCount(0);
    await expect(status).toHaveText(before);
    await expect(stop ? status : menu).toBeFocused();
    for (let i = 0; i < 6 && !await retry.evaluate(el => el === document.activeElement); i++) {
      await page.keyboard.press(option + "Tab");
    }
    await expect(retry).toBeFocused();
    await page.keyboard.press("Space");
    if (stop) {
      await expect(page.getByTestId("mission-cancel-confirm")).toBeVisible();
      await expect(composer).toHaveValue(draft);
      await confirmStop();
    }
    await expect(alert).toBeHidden();
    await expect(status).toHaveText(after);
    await expect(stop ? status : menu).toBeFocused();
  }
  expect(await requests.evaluate(probe => probe.calls)).toEqual(["pause", "pause", "resume", "resume", "cancel", "cancel"]);
});

test("팀 바꾸기는 연결 조회 중에도 Escape와 Tab을 처리하고 닫으면 실행 제어로 돌아간다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 2 });
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const original = client.bindingList.bind(client);
    const ready = new Promise<void>(resolve => window.addEventListener("bindings-ready", () => resolve(), { once: true }));
    client.bindingList = async () => {
      await ready;
      return original();
    };
  });
  const control = page.getByTestId("mission-control");
  const dialog = page.getByTestId("mission-team-popover");
  const close = page.getByTestId("team-close");
  const open = async () => {
    await control.press("ArrowUp");
    await expect(page.getByTestId("mission-team")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
  };
  await open();
  await expect(dialog.locator(":focus")).toHaveCount(1);
  await expect(dialog).toHaveAccessibleDescription("새 할 일에 적용합니다. 실행 중인 작업은 그대로 둡니다.");
  await page.keyboard.press("Shift+Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(control).toBeFocused();

  await open();
  await page.evaluate(() => window.dispatchEvent(new Event("bindings-ready")));
  await expect(page.getByTestId("team-no-bindings")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: /설정에서 모델 연결 추가·관리/ })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(control).toBeFocused();
});

test("연결이 끊겨도 실행 상세의 작은 항목 이름은 두 테마에서 4.5:1 대비를 유지한다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 1 });
  await page.setViewportSize({ width: 320, height: 667 });
  await page.locator(".mode-narrow").getByTestId("team-row").first().click();
  const label = page.getByTestId("run-detail").locator(".mission-detail-meta dt").first();
  await expect(label).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/features/missions/missionConnection.ts";
    (await import(path)).applyConnection("disconnected", null);
  });
  await expect(page.getByTestId("mission-page")).toHaveClass(/offline/);
  for (const theme of ["dark", "light"]) {
    const ratio = await label.evaluate((element, theme) => {
      document.documentElement.dataset.theme = theme;
      const body = getComputedStyle(element.closest(".mission-body")!);
      const background = getComputedStyle(element.closest(".mission-page")!).backgroundColor;
      const panel = getComputedStyle(element.closest(".mission-detail-header")!).backgroundColor;
      const ctx = document.createElement("canvas").getContext("2d")!;
      // 본문 전체에 적용되는 필터와 불투명도를 글자와 패널 양쪽에 반영한다.
      function luminance(color: string) {
        ctx.save();
        ctx.fillStyle = background;
        ctx.fillRect(0, 0, 1, 1);
        ctx.filter = body.filter;
        ctx.globalAlpha = Number(body.opacity);
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        ctx.restore();
        const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, channel => {
          const v = channel / 255;
          return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      const fg = luminance(getComputedStyle(element).color);
      const bg = luminance(panel);
      return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
    }, theme);
    expect.soft(ratio, theme).toBeGreaterThanOrEqual(4.5);
  }
});

test("320×667에서 상단 도구를 Tab으로 지나도 미션 실행 제어와 팀 탐색이 잘리지 않는다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    await daemon.seedMission({ agents: 2 });
  });
  await page.getByTestId("mission-list-button").click();
  await expect(page.getByTestId("mission-list")).toBeVisible();
  await page.setViewportSize({ width: 320, height: 667 });
  await page.locator(".mission-list-open").first().press("Enter");
  const toggle = page.getByTestId("mission-quick-toggle");
  await expect(toggle).toBeVisible();
  await page.getByTestId("mission-list-button").focus();
  for (let i = 0; i < 12 && !await toggle.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(toggle).toBeFocused();
  // 탭 전환 중 translateX가 만드는 일시적인 가로 폭은 최종 배치에서 제외한다.
  await page.locator(".split-scroll").evaluate(async panel => {
    await Promise.all(panel.getAnimations().map(animation => animation.finished));
  });
  expect(await page.locator("#root").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  for (const id of ["mission-quick-toggle", "mission-quick-stop", "mission-control", "toggle-detail", "toggle-lead", "toggle-result"]) {
    await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 });
  }
});

test("320×667에서 글자만 200%로 키워도 상태와 추가 지시 문구가 영역 안에 들어간다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 1 });
  await page.setViewportSize({ width: 320, height: 667 });
  const mission = page.getByTestId("mission-page");
  const row = mission.getByTestId("team-row").first();
  await expect(row).toBeVisible();
  // 뷰포트와 고정 여백은 유지하고, 상속되는 글자 크기는 한 번만 확대한다.
  await page.evaluate(() => {
    function enlarge(rules: CSSRuleList) {
      for (const rule of Array.from(rules)) {
        if (rule instanceof CSSGroupingRule) enlarge(rule.cssRules);
        if (rule instanceof CSSStyleRule && /^\d+(\.\d+)?px$/.test(rule.style.fontSize)) {
          rule.style.fontSize = parseFloat(rule.style.fontSize) * 2 + "px";
        }
      }
    }
    for (const sheet of Array.from(document.styleSheets)) enlarge(sheet.cssRules);
  });
  await expect(mission).toHaveCSS("font-size", "26px");
  for (const selector of [".mission-state", ".mission-task-status"]) {
    const field = mission.locator(selector).first();
    expect.soft(await field.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
    expect.soft(await field.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  }
  await row.press("Enter");
  await expect(page.getByTestId("right-bottom")).toBeFocused();
  const instruct = page.getByTestId("instruct-toggle");
  for (let i = 0; i < 12 && !await instruct.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(instruct).toBeFocused();
  await expect(instruct).toBeInViewport({ ratio: 1 });
  expect(await instruct.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
  expect(await mission.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await page.keyboard.press("Enter");
  await expect(instruct).toHaveAttribute("aria-expanded", "true");
});

test("좁은 화면에서 키보드로 상세를 열면 선택한 할 일 이름을 알리고 Escape로 같은 행에 돌아온다", async ({ page }) => {
  await prepare(page);
  await page.setViewportSize({ width: 700, height: 800 });
  await seedAndOpen(page, { agents: 2 });
  const row = page.getByTestId("team-row").last();
  const title = await row.locator(".mission-task-title").innerText();
  await row.focus();
  await page.keyboard.press("Enter");
  const main = page.getByTestId("mission-page").getByRole("main");
  await expect(main).toBeFocused();
  await expect(main.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(main.getByRole("tablist")).toHaveAccessibleName(title);
  await expect(main).toHaveAccessibleName(title);
  await page.keyboard.press("Escape");
  await expect(row).toBeFocused();
});

test.describe("좁은 미션 상세 화면", () => {
  test.use({ hasTouch: true });

  test("가로 모드에서 추가 지시를 펼쳐도 긴 활동 기록의 마지막 줄까지 스크롤할 수 있다", async ({ page }) => {
    await prepare(page);
    await page.setViewportSize({ width: 667, height: 320 });
    const id = await seedAndOpen(page, { agents: 3 });
    await page.evaluate(async missionId => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const path = "/src/features/missions/artifactUpload.ts";
      const { uploadTextArtifact }: typeof import("../../src/features/missions/artifactUpload") = await import(path);
      const body = await uploadTextArtifact(client, "line\n".repeat(300) + "end", { missionId });
      client.missionActivity = async () => ({ body_ref: body, next_offset: body.bytes, complete: true });
    }, id);
    await page.getByTestId("team-row").first().tap();
    const log = page.getByTestId("activity-log");
    await expect(log).toContainText("end");
    // 실행 중인 작업은 지시 입력창이 처음부터 펼쳐져 있다.
    await expect(page.getByTestId("task-composer-input")).toBeVisible();
    await page.getByTestId("mission-page").evaluate(el => { el.scrollTop = el.scrollHeight; });
    const visible = await log.evaluate(el => {
      el.scrollTop = el.scrollHeight;
      const range = document.createRange();
      const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let text = texts.nextNode()!;
      for (let next = texts.nextNode(); next; next = texts.nextNode()) if (next.textContent!.trim()) text = next;
      range.setStart(text, text.textContent!.length - 3);
      range.setEnd(text, text.textContent!.length);
      const rect = range.getBoundingClientRect();
      return [rect.top + 1, rect.bottom - 1].map(y => el.contains(document.elementFromPoint(rect.left + 1, y)));
    });
    expect(visible).toEqual([true, true]);
  });

  test("320×667에서 긴 할 일 제목을 읽고 팀 목록과 실행 제어로 이동한다", async ({ page }) => {
    await prepare(page);
    const missionId = await seedAndOpen(page, { agents: 1 });
    const title = "사용자 설정 저장 및 복원 검증 " + "repository-".repeat(6) + "완료";
    await page.evaluate(async ({ missionId, title }) => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const { entities } = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
      const run = entities.flatMap(e => e.kind === "run" ? [e.value] : [])[0];
      const task = entities.flatMap(e => e.kind === "task" && e.value.id === run.task_id ? [e.value] : [])[0];
      client.seedMissionEntities(missionId, [
        { kind: "task", value: { ...task, title } },
        { kind: "run", value: { ...run, observed_model: "local:sha256:" + "0123456789abcdef".repeat(4) } },
      ]);
    }, { missionId, title });
    await page.setViewportSize({ width: 320, height: 667 });
    const row = page.locator(".mode-narrow").getByTestId("team-row").first();
    await expect(row).toBeVisible();
    const rowTitle = row.locator(".mission-task-title");
    await expect(rowTitle).toHaveText(title);
    expect(await rowTitle.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(await rowTitle.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
    const team = page.getByTestId("mission-page").locator(".mission-team");
    expect(await team.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    const filters = team.locator(".mission-filter-chip");
    await expect(filters).toHaveCount(5);
    for (const control of [...await filters.all(), team.getByTestId("team-search")]) {
      const box = (await control.boundingBox())!;
      expect.soft(box.height, await control.getAttribute("data-testid") ?? "").toBeGreaterThanOrEqual(24);
    }
    await row.tap();
    const detail = page.getByTestId("run-detail");
    const heading = detail.getByRole("heading", { name: title, exact: true });
    await expect(heading).toBeVisible();
    for (const element of [page.getByTestId("mission-page"), detail, heading]) {
      expect.soft(await element.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    }
    const controls = page.locator(".mission-workspace-nav button, .mission-workspace-toolbar button, .mission-instruct-toggle");
    for (const button of await controls.all()) {
      const box = (await button.boundingBox())!;
      expect.soft(box.height).toBeGreaterThanOrEqual(24);
      expect.soft(box.width).toBeGreaterThanOrEqual(24);
    }
    const back = page.getByRole("button", { name: "팀 목록으로", exact: true });
    await back.tap();
    await expect(row).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("right-bottom")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(back).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(row).toBeFocused();
    await row.tap();
    const stop = detail.getByTestId("task-cancel");
    await expect(stop).toBeInViewport({ ratio: 1 });
    const dialog = page.getByRole("alertdialog");
    await stop.tap();
    await dialog.getByRole("button", { name: "취소" }).tap();
    await expect(stop).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveAccessibleName(`이 할 일 실행 중단 · ${title}`);
    const cancel = dialog.getByRole("button", { name: "취소" });
    const confirm = dialog.getByRole("button", { name: "확인" });
    await expect(cancel).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(confirm).toBeFocused({ timeout: 1000 });
    await page.keyboard.press("Shift+Tab");
    await expect(cancel).toBeFocused({ timeout: 1000 });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(stop).toBeFocused();
  });

  test("667×320에서 긴 할 일과 모델명 아래의 중단 버튼이 탭에 가려지지 않는다", async ({ page }) => {
    await prepare(page);
    const missionId = await seedAndOpen(page, { agents: 1 });
    await page.evaluate(async missionId => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const { entities } = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
      const run = entities.flatMap(e => e.kind === "run" ? [e.value] : [])[0];
      const task = entities.flatMap(e => e.kind === "task" && e.value.id === run.task_id ? [e.value] : [])[0];
      client.seedMissionEntities(missionId, [
        { kind: "task", value: { ...task, title: "사용자 설정 저장 및 복원 검증 ".repeat(5) } },
        { kind: "run", value: { ...run, observed_model: "local:sha256:" + "0123456789abcdef".repeat(4) } },
      ]);
    }, missionId);
    await page.setViewportSize({ width: 667, height: 320 });
    const row = page.locator(".mode-narrow").getByTestId("team-row").first();
    await row.tap();
    const detail = page.getByTestId("run-detail");
    const stop = detail.getByTestId("task-cancel");
    await expect(stop).toBeVisible();
    expect(await detail.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(await stop.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return [rect.top + 1, rect.bottom - 1].every(y => el.contains(document.elementFromPoint(rect.left + rect.width / 2, y)));
    })).toBe(true);
    await stop.tap();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(stop).toBeFocused();
    await page.getByRole("button", { name: "팀 목록으로" }).tap();
    await expect(row).toBeFocused();
  });

  test("320×667에서 활동 새로고침과 재시도 버튼의 터치 영역은 최소 24×24px이다", async ({ page }) => {
    await prepare(page);
    const missionId = await seedAndOpen(page, { agents: 1 });
    await page.evaluate(async missionId => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const snapshot = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
      const run = snapshot.entities.flatMap(e => e.kind === "run" ? [e.value] : [])[0];
      const task = snapshot.entities.flatMap(e => e.kind === "task" && e.value.id === run.task_id ? [e.value] : [])[0];
      client.seedMissionEntities(missionId, [
        { kind: "task", value: { ...task, state: "failed", active_run_id: null } },
        { kind: "run", value: { ...run, state: "failed", failure_code: "AUTH_REQUIRED", ended_at: "2026-09-16T00:00:00Z" } },
      ]);
      client.missionActivity = async () => { throw new Error("offline"); };
    }, missionId);
    await page.setViewportSize({ width: 320, height: 667 });
    await page.locator(".mode-narrow").getByTestId("team-row").first().tap();
    const detail = page.getByTestId("run-detail");
    await detail.getByTestId("detail-tab-changes").tap();
    await detail.getByTestId("detail-tab-activity").tap();
    for (const name of ["실행 기록 새로고침", "다시 시도", "모델 변경 후 재시도"]) {
      const button = detail.getByRole("button", { name, exact: true });
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport({ ratio: 1 });
      const box = await button.boundingBox();
      expect(box?.width, name).toBeGreaterThanOrEqual(24);
      expect(box?.height, name).toBeGreaterThanOrEqual(24);
    }
  });

  for (const { width, model } of [
    { width: 320, model: "local:sha256:" + "0123456789abcdef".repeat(4) },
    { width: 375, model: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-3-5-sonnet-20241022-v2:0" },
  ]) {
    test(`${width}px에서 긴 모델명이 작업 제목과 상태를 밀어내지 않고 터치로 상세를 연다`, async ({ page }) => {
      await prepare(page);
      const missionId = await seedAndOpen(page, { agents: 1 });
      await page.evaluate(async ({ missionId, model }) => {
        const client = window.__mockDaemon!.client as MockDaemonClient;
        const snapshot = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
        const run = snapshot.entities.flatMap(e => e.kind === "run" ? [e.value] : [])[0];
        client.seedMissionEntities(missionId, [{ kind: "run", value: { ...run, observed_model: model } }]);
      }, { missionId, model });
      await page.setViewportSize({ width, height: 667 });
      const list = page.locator(".mode-narrow .mission-team-list");
      const row = list.getByTestId("team-row").first();
      await expect(row.locator(".mission-task-model")).toHaveText(model);
      expect(await list.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      await expect(row.locator(".mission-task-title")).toBeVisible();
      await expect(row.locator(".mission-task-state-label")).toBeInViewport({ ratio: 1 });
      await row.tap();
      await expect(page.getByTestId("detail-model")).toHaveText(model);
      const header = page.locator(".mission-detail-header");
      expect(await header.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      expect(await page.getByTestId("run-detail").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      const tabs = page.getByTestId("run-detail").getByRole("tab");
      await expect(tabs.first()).toBeVisible();
      let right: number | undefined;
      for (const tab of await tabs.all()) {
        const box = await tab.evaluate(el => el.getBoundingClientRect().toJSON());
        expect(box.width).toBeGreaterThanOrEqual(24);
        expect(box.height).toBeGreaterThanOrEqual(24);
        if (right !== undefined) expect(box.left - right).toBeGreaterThanOrEqual(4);
        right = box.right;
        expect(right).toBeLessThanOrEqual(width);
        await tab.tap();
        await expect(tab).toHaveAttribute("aria-selected", "true");
      }
    });
  }
});

test("320px 팀에서 AI 보고 재시도 후 키보드로 보고를 열고 검색 목록에 복귀한다", async ({ page }) => {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 2 });
  const retryRead = await page.evaluateHandle(async id => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const path = "/src/features/missions/artifactUpload.ts";
    const { uploadTextArtifact }: typeof import("../../src/features/missions/artifactUpload") = await import(path);
    const report = await uploadTextArtifact(client, "배포 권한이 필요합니다.", { missionId: id });
    const result = await uploadTextArtifact(client, JSON.stringify({ kind: "blocked", report_ref: report }), { missionId: id });
    const { entities } = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    const task = entities.flatMap(e => e.kind === "task" && e.value.title === "작업 1" ? [e.value] : [])[0];
    const run = entities.flatMap(e => e.kind === "run" && e.value.task_id === task.id ? [e.value] : [])[0];
    const read = client.artifactRead.bind(client);
    let offline = true;
    client.artifactRead = async params => {
      if (offline && params.artifact_id === report.id) throw new Error("offline");
      return read(params);
    };
    client.seedMissionEntities(id, [
      { kind: "task", value: { ...task, active_run_id: null, state: "blocked", blocked_code: "provider_blocked:needs_credentials" } },
      { kind: "run", value: { ...run, state: "succeeded", result_ref: result, ended_at: "2026-09-16T00:00:00Z" } },
    ]);
    return () => { offline = false; };
  }, id);
  await page.setViewportSize({ width: 320, height: 667 });
  const search = page.getByTestId("team-search");
  await search.fill("작업 1");
  const row = page.getByTestId("team-row");
  await page.keyboard.press("Tab");
  await expect(row).toBeFocused();
  await page.keyboard.press("Enter");
  const reason = page.getByTestId("run-detail").getByTestId("blocked-reason");
  await expect(reason.getByRole("alert")).toHaveText("AI 보고를 불러오지 못했습니다.");
  const retry = reason.getByRole("button", { name: "재시도" });
  for (let i = 0; i < 10 && !await retry.evaluate(el => el === document.activeElement); i++) await page.keyboard.press("Tab");
  await expect(retry).toBeFocused();
  await retryRead.evaluate(reconnect => reconnect());
  await page.keyboard.press("Enter");
  await expect(reason.getByTestId("blocked-report")).toHaveText("배포 권한이 필요합니다.");
  await expect(reason.getByRole("alert")).toHaveCount(0);
  await expect(reason.locator(".mission-blocked-reason")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(reason.locator("summary")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(reason.getByTestId("blocked-report")).toBeHidden();
  await page.keyboard.press("Enter");
  await expect(reason.getByTestId("blocked-report")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("작업 1");
  await expect(row).toBeFocused();
});

test("활동 조회 실패 후 키보드로 새로고침하면 실행 기록 탭으로 초점이 돌아온다", async ({ page }) => {
  await prepare(page);
  // 완료된 기록은 탭을 다시 열어도 재조회하지 않으므로 첫 조회부터 실패시킨다.
  const reconnect = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const original = client.missionActivity;
    client.missionActivity = async () => { throw new Error("offline"); };
    return () => { client.missionActivity = original; };
  });
  await seedAndOpen(page, { agents: 1 });
  await page.getByTestId("toggle-detail").click();
  await page.getByTestId("team-row").first().click();
  const detail = page.getByTestId("run-detail");
  await detail.getByTestId("detail-tab-changes").click();
  const tab = detail.getByRole("tab", { name: "실행 기록" });
  await tab.click();
  await expect(detail.getByRole("alert")).toHaveText("실행 기록을 불러오지 못했습니다.");
  await tab.focus();
  await page.keyboard.press("Tab");
  await expect(detail.getByRole("button", { name: "실행 기록 새로고침" })).toBeFocused();
  await reconnect.evaluate(restore => restore());
  await page.keyboard.press("Enter");
  await expect(detail.getByTestId("activity-empty")).toBeVisible();
  await expect(tab).toBeFocused();
  await expect(tab).toHaveCSS("outline-style", /^(?!none$).+/);
});

test("실행 패널에서 활동을 열어도 선택한 탭에 초점이 남아 방향키로 계속 이동할 수 있다", async ({ page }) => {
  await prepare(page);
  const missionId = await seedAndOpen(page, { agents: 1 });
  await page.evaluate(async missionId => {
    const { newBinding } = await import("/src/features/missions/configuration.ts");
    const binding = newBinding();
    binding.capabilities.native_terminal_attach = { supported: true, reason_code: null };
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const snapshot = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    const run = snapshot.entities.flatMap(e => e.kind === "run" ? [e.value] : [])[0];
    client.seedMissionEntities(missionId, [{ kind: "run", value: { ...run, binding_snapshot: binding } }]);
  }, missionId);
  await page.getByTestId("toggle-detail").click();
  await page.getByTestId("team-row").first().click();
  const detail = page.getByTestId("run-detail");
  await expect(detail.getByTestId("detail-tab-exec")).toBeVisible();

  const expectTab = async (name: DetailTab) => {
    const tab = detail.getByTestId(`detail-tab-${name}`);
    await expect(tab).toBeFocused();
    await expect(detail.getByRole("tab", { selected: true })).toHaveId(`mission-detail-tab-${name}`);
    await expect(detail.locator('[role="tab"][tabindex="0"]')).toHaveId(`mission-detail-tab-${name}`);
    const panel = detail.getByRole("tabpanel");
    await expect(panel).toBeVisible();
    await expect(panel).toHaveId((await tab.getAttribute("aria-controls"))!);
    await expect(panel).toHaveAttribute("aria-labelledby", `mission-detail-tab-${name}`);
  };

  await detail.getByTestId("task-composer-input").focus();
  await page.keyboard.press("Tab");
  await expectTab("activity");
  await page.keyboard.press("ArrowRight");
  await expectTab("exec");
  await page.keyboard.press("Tab");
  await expect(detail.getByTestId("open-activity")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expectTab("exec");
  await page.keyboard.press("Tab");
  await expect(detail.getByTestId("open-activity")).toBeFocused();
  await page.keyboard.press("Enter");
  await expectTab("activity");
  for (const name of ["verification", "changes", "exec", "activity"] as const) {
    await page.keyboard.press("ArrowLeft");
    await expectTab(name);
  }
  for (const name of ["exec", "changes", "verification", "activity"] as const) {
    await page.keyboard.press("ArrowRight");
    await expectTab(name);
  }
});

for (const viewport of [{ width: 320, height: 667 }, { width: 1280, height: 800 }]) {
  test(`${viewport.width}px에서 별도 작업 탭을 열고 키보드로 실행 기록을 탐색한다`, async ({ page }) => {
    await prepare(page);
    await seedAndOpen(page, { agents: 2 });
    await page.setViewportSize(viewport);
    if (viewport.width === 320) await page.locator(".mode-narrow").waitFor();
    else await page.getByTestId("toggle-detail").press("Enter");
    await page.getByTestId("team-row").first().press("Enter");
    await page.getByRole("button", { name: "별도 탭에서 보기" }).press("Enter");

    const view = page.getByTestId("mission-agent-view");
    const title = view.getByRole("heading", { level: 2, name: "작업 1" });
    await expect(title).toBeFocused();
    await expect(title).not.toHaveCSS("outline-style", "none");
    const stop = view.getByRole("button", { name: "이 할 일 실행 중단" });
    const instruct = view.getByRole("button", { name: "이 할 일에 추가 지시" });
    const input = view.getByTestId("task-composer-input");
    const activity = view.getByRole("tab", { name: "실행 기록" });
    for (const target of [view.getByRole("img", { name: /^시간 기록 방식/ }), instruct, stop, input, activity]) {
      await page.keyboard.press("Tab");
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport({ ratio: 0.99 });
      await expect(target).toHaveCSS("outline-style", /^(solid|auto)$/);
    }
    await page.keyboard.press("Shift+Tab");
    await expect(input).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("ArrowRight");
    await expect(view.getByRole("tab", { name: "변경" })).toBeFocused();
    expect(await view.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
  });
}

test("보관 확정 뒤에는 취소가 남지 않고 실패해도 키보드로 다시 확인해 한 번만 보관한다", async ({ page }) => {
  await prepare(page);
  const probe = await page.evaluateHandle(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    const id = await daemon.seedMission({ title: "보관 확인" });
    const client = daemon.client;
    const list = async (archived: boolean) => (await client.missionList({ archived, cursor: null, limit: 10 })).items;
    const [mission] = await list(false);
    await client.missionControl({
      request_id: crypto.randomUUID(), mission_id: id, expected_revision: mission.revision, action: "cancel",
    });
    const control = client.missionControl.bind(client);
    const path = "/src/features/daemon/client.ts";
    const { RpcClientError } = await import(path);
    let calls = 0;
    let release!: () => void;
    client.missionControl = async params => {
      if (params.action === "archive") {
        const attempt = ++calls;
        await new Promise<void>(resolve => { release = resolve; });
        if (attempt === 1) throw new RpcClientError("INTERNAL", "mock failure");
      }
      return control(params);
    };
    daemon.openMissionTab(id);
    return {
      release: () => release(),
      snapshot: async () => [calls, (await list(false)).filter(m => m.id === id).length,
        (await list(true)).filter(m => m.id === id).length],
    };
  });
  const snapshot = () => probe.evaluate(p => p.snapshot());
  const archive = page.getByTestId("mission-archive");
  const panel = page.getByTestId("mission-archive-confirm");
  const cancel = panel.getByRole("button", { name: "취소" });
  await archive.press("Enter");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(archive).toBeFocused();
  expect(await snapshot()).toEqual([0, 1, 0]);

  await page.keyboard.press("Enter");
  for (const attempt of [1, 2]) {
    await expect(cancel).toBeFocused();
    expect(await snapshot()).toEqual([attempt - 1, 1, 0]);
    await page.keyboard.press("Shift+Tab");
    await expect(page.getByTestId("mission-archive-ok")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(panel).toHaveCount(0);
    await expect(archive).toBeFocused();
    await expect(archive).toBeDisabled();
    await page.keyboard.press("Enter");
    await expect(panel).toHaveCount(0);
    expect(await snapshot()).toEqual([attempt, 1, 0]);
    await probe.evaluate(p => p.release());
    if (attempt === 1) {
      const alert = page.getByTestId("mission-control-error").getByRole("alert");
      await expect(alert).toContainText("다시 시도");
      await expect(archive).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(alert.getByRole("button", { name: "다시 시도" })).toBeFocused();
      await page.keyboard.press("Enter");
    }
  }
  await expect(page.getByTestId("archive-undo-toast")).toBeVisible();
  expect(await snapshot()).toEqual([2, 0, 1]);
});

test("작업 탭 사이를 뒤로·앞으로 이동하면 표시된 본문과 제목에 맞는 탭으로 초점이 이동한다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { title: "문서 색인", agents: 1 });
  await expect(page).toHaveTitle("문서 색인 — IYAGI Terminal");
  await page.evaluate(async () => {
    const id = await window.__mockDaemon!.seedMission({ title: "배포 준비", agents: 1 });
    window.__mockDaemon!.openMissionTab(id);
  });
  await expect(page).toHaveTitle("배포 준비 — IYAGI Terminal");
  for (const title of ["문서 색인", "배포 준비"]) {
    await page.getByTestId("toggle-board").press("Enter");
    await expect(page.getByTestId("toggle-board")).toBeFocused();
    if (title === "문서 색인") await page.goBack();
    else await page.goForward();
    await expect(page).toHaveTitle(title + " — IYAGI Terminal");
    const tab = page.locator(".tab-bar").getByRole("tab", { selected: true });
    await expect(tab).toHaveAccessibleName(new RegExp(title));
    await expect(page.getByRole("tabpanel", { name: title })).toBeVisible();
    await expect(tab).toBeFocused({ timeout: 1500 });
  }
  const add = page.getByTestId("new-tab-button");
  await add.focus();
  await page.goBack();
  await expect(page).toHaveTitle("문서 색인 — IYAGI Terminal");
  await expect(add).toBeFocused();
});
