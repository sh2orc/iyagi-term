import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

const manager = (page: Page) => page.getByRole("dialog", { name: "프로젝트 워크스페이스" });
async function projects(page: Page, viewport?: { width: number; height: number }) {
  const mac = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(mac ? "Meta+k" : "Control+k");
  const search = page.getByRole("dialog", { name: "명령 팔레트" }).getByRole("combobox");
  await expect(search).toBeFocused();
  if (viewport) await page.setViewportSize(viewport);
  await search.fill("워크스페이스");
  await search.press("Enter");
  const dialog = manager(page);
  await expect(dialog.getByLabel("프로젝트 이름")).toBeFocused();
  await expect(dialog.getByText("현재 프로젝트 저장")).toBeEnabled();
  return dialog;
}
const layout = (page: Page) => page.evaluate(async () => {
  const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
  const state = useWorkbenchStore.getState();
  return { tabs: state.tabs.map(t => t.id), focused: state.focusedLeafId,
    panes: Object.values(state.panes).map(({ leafId, viewId, sessionId, cwd, environment }) =>
      ({ leafId, viewId, sessionId, cwd, lang: environment?.LANG })) };
});
test.beforeEach(async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
});

test("긴 프로젝트 이름을 잘라서 생성하지 않고 128바이트로 줄이면 다시 생성할 수 있다", async ({ page }) => {
  const dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  const create = dialog.getByRole("button", { name: "새 프로젝트 열기" });
  const limit = "a".repeat(128);
  await name.fill("");
  await page.keyboard.insertText(limit + "b");
  await expect(name).toHaveValue(limit + "b");
  await expect(dialog.getByRole("alert")).toContainText("129바이트");
  await expect(create).toBeDisabled();
  await name.press("Backspace");
  await expect(name).toHaveValue(limit);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(create).toBeEnabled();
});

test("프로젝트 생성과 이름만 변경한 저장은 새로고침 뒤에도 같은 프로젝트에 남는다", async ({ page }) => {
  const dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  const current = dialog.locator('li[aria-current="true"] strong');
  await name.fill("서버 개발");
  await dialog.getByText("새 프로젝트 열기").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await projects(page);
  await expect(current).toHaveText("서버 개발");
  await expect(name).toHaveValue("서버 개발");

  await name.fill("서버 연구 🔎");
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(dialog.getByRole("status")).toContainText("갱신");
  await page.reload();
  await expect(page.locator('.tab-bar[aria-busy="false"]')).toBeVisible();
  await projects(page);
  await expect(current).toHaveText("서버 연구 🔎");
  await expect(name).toHaveValue("서버 연구 🔎");
  await expect(dialog.locator("li strong")).toHaveText(["서버 연구 🔎", "Default"]);
});

for (const failure of ["write", "reply", "list"] as const) {
  test(`프로젝트 생성 실패 후 재시도하면 한 개만 생성하고 선택한다 (${failure})`, async ({ page }) => {
    const dialog = await projects(page);
    const name = dialog.getByLabel("프로젝트 이름");
    const create = dialog.getByRole("button", { name: "새 프로젝트 열기" });
    await name.fill("분석");
    await page.evaluate(failure => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const send = client.terminalProject.bind(client);
      let saved = false;
      client.terminalProject = async request => {
        if (request.action === "write" && request.name === "분석") {
          if (failure !== "write") {
            const result = await send(request);
            saved = true;
            if (failure === "list") return result;
          }
        } else if (!(saved && request.action === "list")) return send(request);
        client.terminalProject = send;
        throw new Error("connection lost");
      };
    }, failure);
    await create.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(name).toHaveValue("분석");
    await expect(create).toBeEnabled();
    await create.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await projects(page);
    await expect(dialog.locator('li[aria-current="true"] strong')).toHaveText("분석");
    await expect(dialog.locator("li strong").filter({ hasText: /^분석$/ })).toHaveCount(1);
  });
}

test("이름 변경에 실패한 뒤 새 프로젝트를 열어도 이전 프로젝트에 실패한 이름을 저장하지 않는다", async ({ page }) => {
  const dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  await name.fill("기존 작업");
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(dialog.getByRole("status")).toContainText("갱신");

  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalProject.bind(client);
    client.terminalProject = async request => {
      if (request.action !== "write" || request.name !== "미저장 초안") return send(request);
      client.terminalProject = send;
      throw new Error("write failed");
    };
  });
  await name.fill("미저장 초안");
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(name).toHaveValue("미저장 초안");

  await name.fill("다른 작업");
  await dialog.getByText("새 프로젝트 열기").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await projects(page);
  await expect(dialog.locator('li[aria-current="true"] strong')).toHaveText("다른 작업");
  expect(await dialog.locator("li strong").allTextContents()).toContain("기존 작업");
});

test("프로젝트 목록 조회 실패 후 키보드로 새로고침하면 이름 초안에서 계속 편집할 수 있다", async ({ page }) => {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const request = client.terminalProject.bind(client);
    client.terminalProject = async params => {
      if (params.action !== "list") return request(params);
      client.terminalProject = request;
      throw new Error("offline");
    };
  });
  const dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  await name.fill("복구할 초안");
  await dialog.getByRole("button", { name: "목록 새로고침" }).press("Enter");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.getByText("현재 프로젝트 저장")).toBeEnabled();
  await expect(name).toHaveValue("복구할 초안");
  await expect(name).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("프로젝트 복원 실패 후 확인 영역에서 키보드로 목록을 갱신하고 선택한 프로젝트로 돌아간다", async ({ page }) => {
  const dialog = await projects(page);
  await dialog.getByLabel("프로젝트 이름").fill("분석");
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(dialog.getByRole("status")).toContainText("갱신");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const request = client.terminalProject.bind(client);
    client.terminalProject = async params => {
      if (params.action === "read") throw new Error("revision changed");
      return request(params);
    };
  });
  const restore = dialog.getByRole("button", { name: "복원 분석" });
  await restore.press("Enter");
  await dialog.getByRole("button", { name: "복원", exact: true }).press("Enter");
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "취소", exact: true })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "목록 새로고침" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(restore).toBeFocused();
});

test("좁은 뷰포트로 바꿔도 프로젝트 모달과 이름 초안을 유지한다", async ({ page }) => {
  const dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  await name.fill("좁은 화면 초안");
  await page.setViewportSize({ width: 365, height: 640 });
  await expect(page.locator(".mobile-app")).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(name).toHaveValue("좁은 화면 초안");
  const box = await dialog.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(365);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("320px에서 한 줄에 들어가는 프로젝트 이름은 가로 스크롤 없이 읽을 수 있다", async ({ page }) => {
  const dialog = await projects(page, { width: 320, height: 568 });
  const name = dialog.getByLabel("프로젝트 이름");
  await name.fill("워크스페이스-프로덕션-서버-마이그레이션");
  expect(await name.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const create = dialog.getByRole("button", { name: "새 프로젝트 열기" });
  await create.scrollIntoViewIfNeeded();
  await expect(create).toBeInViewport({ ratio: 1 });
});

test("좁은 프로젝트 상세에서 다음 셸의 LANG 값을 끝까지 표시한다", async ({ page }) => {
  await projects(page);
  const locale = page.locator("#project-locale");
  await locale.selectOption("ko_KR.UTF-8");
  for (const language of ["ko", "en"] as const) {
    await page.evaluate(async language => {
      const path = "/src/i18n/index.ts";
      (await import(path)).useI18nStore.setState({ language });
    }, language);
    await expect(page.locator("html")).toHaveAttribute("lang", language);
    // 네이티브 select는 값이 잘려도 scrollWidth가 늘지 않는다. 화살표까지 포함한 기본 폭과 비교한다.
    const required = await locale.evaluate(field => {
      const sample = field.cloneNode(true) as HTMLSelectElement;
      sample.removeAttribute("id");
      sample.style.cssText = "position: absolute; visibility: hidden; width: max-content";
      field.after(sample);
      const width = sample.clientWidth;
      sample.remove();
      return width;
    });
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 640 });
      await expect(locale).toHaveValue("ko_KR.UTF-8");
      expect(await locale.evaluate(el => el.clientWidth), `${language} · ${width}px`).toBeGreaterThanOrEqual(required);
      await expect(locale).toBeInViewport({ ratio: 1 });
      expect(await page.getByRole("dialog").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
  }
});

test("프로젝트 저장·전환·복원과 취소 가능한 정리는 키보드로 동작하고 세션 ID를 보존한다", async ({ page }) => {
  await page.getByTestId("new-tab-button").click();
  await page.locator(".empty-actions button").first().click();
  await expect.poll(async () => (await layout(page)).panes.filter(p => p.sessionId).length).toBe(2);
  let dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  await name.fill("TOKEN=do-not-store");
  await expect(dialog.getByText("현재 프로젝트 저장")).toBeDisabled();
  await name.fill("클라이언트");
  await dialog.getByRole("combobox").selectOption("ko_KR.UTF-8");
  // 저장 직후 사용자가 다른 컨트롤로 이동한 경우 지연된 초점 복구가 가로채지 않아야 한다.
  await dialog.getByRole("status").evaluate(status => {
    const observer = new MutationObserver(() => {
      if (!status.textContent?.includes("갱신")) return;
      observer.disconnect();
      status.closest(".projects")?.querySelector("select")?.focus();
    });
    observer.observe(status, { childList: true, characterData: true, subtree: true });
  });
  await dialog.getByText("현재 프로젝트 저장").press("Enter");
  await expect(dialog.getByRole("status")).toContainText("갱신");
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await expect(dialog.getByRole("combobox")).toBeFocused();
  const saved = await layout(page);
  expect(saved.panes.find(p => p.leafId === saved.focused)?.lang).toBe("ko_KR.UTF-8");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("do-not-store");
  await name.fill("두 번째");
  await dialog.getByText("새 프로젝트 열기").press("Enter");
  await expect(manager(page)).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  expect((await layout(page)).tabs).toHaveLength(1);
  dialog = await projects(page);
  await dialog.getByRole("button", { name: "복원 클라이언트" }).press("Enter");
  await dialog.getByRole("button", { name: "복원", exact: true }).press("Enter");
  await expect(manager(page)).toHaveCount(0);
  await expect.poll(() => layout(page)).toEqual(saved);
  // The browser fixture starts a fresh daemon without a journal on reload.
  await expect(page.locator('.pane-body[data-phase="failed"]')).toBeVisible();
  const retry = page.getByRole("button", { name: "재시도", exact: true });
  const failure = page.locator(".pane-overlay-error:visible > p");
  await expect(retry).toBeFocused();
  await expect(retry).toHaveAccessibleDescription(await failure.innerText());
  dialog = await projects(page);
  const remove = dialog.getByRole("button", { name: "삭제 두 번째" });
  await remove.press("Enter");
  await expect(dialog.getByRole("group")).toContainText("출력 기록은 유지");
  await page.keyboard.press("Escape");
  await expect(remove).toBeFocused();
  await remove.press("Enter");
  await dialog.getByRole("button", { name: "삭제", exact: true }).press("Enter");
  await expect(dialog.getByRole("status")).toContainText("갱신");
  await expect(remove).toHaveCount(0);
  expect(await layout(page)).toEqual(saved);
  await page.keyboard.press("Escape");
  // Hold the snapshot before a new view can start replaying history.
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const snapshot = client.systemSnapshot.bind(client);
    const gate = new Promise<void>(resolve =>
      window.addEventListener("release-retry", () => resolve(), { once: true }));
    let calls = 0;
    client.systemSnapshot = async () => {
      sessionStorage.setItem("retry-snapshots", String(++calls));
      await gate;
      client.systemSnapshot = snapshot;
      return snapshot();
    };
  });
  await retry.press("Enter");
  const busy = page.locator('.pane-body[aria-busy="true"]');
  await expect(busy).toBeVisible();
  await expect(retry).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("retry-snapshots"))).toBe("1");
  await expect(busy.locator('.pane-overlay[role="status"]')).toContainText("세션 확인 중", { timeout: 1500 });
  await page.evaluate(() => window.dispatchEvent(new Event("release-retry")));
  await expect(busy).toHaveCount(0);
  await expect(retry).toBeEnabled();
  await expect(retry).toBeFocused();
  await expect(failure).toContainText("알 수 없는 세션");
  await expect(retry).toHaveAccessibleDescription(await failure.innerText());
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const launch = client.workloadLaunch.bind(client);
    client.workloadLaunch = async request => {
      sessionStorage.setItem("observed-locale", request.env_overrides.LANG ?? "");
      return launch(request);
    };
  });
  await page.getByRole("button", { name: "새 셸", exact: true }).press("Enter");
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const restarted = await layout(page);
  expect(restarted.tabs).toEqual(saved.tabs);
  expect(restarted.focused).toBe(saved.focused);
  const prior = saved.panes.find(p => p.leafId === saved.focused)!;
  const replacement = restarted.panes.find(p => p.leafId === saved.focused)!;
  expect(replacement.sessionId).not.toEqual(prior.sessionId);
  expect(replacement.lang).toEqual(prior.lang);
  expect(await page.evaluate(() => sessionStorage.getItem("observed-locale"))).toBe("ko_KR.UTF-8");
});

test("손상된 로컬 배치에서 데몬 저장본을 복구한다", async ({ page }) => {
  const dialog = await projects(page);
  await dialog.getByText("현재 프로젝트 저장").press("Enter");
  await expect(dialog.getByRole("status")).toContainText("갱신");
  const saved = await layout(page);
  await page.addInitScript(() => localStorage.setItem("iyagi.workspace.v3", "{broken"));
  await page.reload();
  await expect.poll(() => layout(page)).toEqual(saved);
});

test("분할 비율과 스크롤 거리를 저장하고 출력과 민감한 제목은 배치에서 제외한다", async ({ page }) => {
  const mac = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(mac ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
  const saved = await layout(page);
  const sessionId = saved.panes.find(p => p.leafId === saved.focused)!.sessionId!;
  await page.evaluate(id => {
    const text = "\x1b]0;token=protected-example\x07" + "history-only-sample\r\n".repeat(180);
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(id, new TextEncoder().encode(text));
  }, sessionId);
  await page.locator(".terminal-pane.focused .terminal-view").hover();
  await expect.poll(async () => {
    await page.mouse.wheel(0, -700);
    return page.evaluate(async () => {
      const state = (await import("/src/store/workbenchStore.ts")).useWorkbenchStore.getState();
      return state.panes[state.focusedLeafId!].scrollOffset ?? 0;
    });
  }).toBeGreaterThan(0);
  const dialog = await projects(page);
  await dialog.getByText("현재 프로젝트 저장").press("Enter");
  await expect(dialog.getByRole("status")).toContainText("갱신");
  const raw: string = await page.evaluate(() => JSON.parse(localStorage.getItem("iyagi.mock.terminal.projects")!)[0].raw);
  expect(raw).not.toContain("history-only-sample");
  expect(raw).not.toContain("protected-example");
  const stored = JSON.parse(raw);
  expect(stored.tabs[0].root.kind).toBe("split");
  expect(stored.tabs[0].root.ratio).toBeGreaterThan(0);
  expect(stored.panes[saved.focused!].scrollOffset).toBeGreaterThan(0);
  await page.reload();
  await expect.poll(() => layout(page)).toEqual(saved);
  const recovered = await page.evaluate(async () => {
    const state = (await import("/src/store/workbenchStore.ts")).useWorkbenchStore.getState();
    if (state.tabs[0]?.kind !== "terminal") throw Error("Missing restored terminal tab");
    return { root: state.tabs[0].root, offset: state.panes[state.focusedLeafId!].scrollOffset };
  });
  expect(recovered.root).toEqual(stored.tabs[0].root);
  expect(recovered.offset).toBe(stored.panes[saved.focused!].scrollOffset);
});

test("320px 프로젝트 목록에서 마지막 복원 버튼의 키보드 초점 테두리가 잘리지 않는다", async ({ page }) => {
  for (const name of ["second", "third"]) {
    const dialog = await projects(page);
    await dialog.getByLabel("프로젝트 이름").fill(name);
    await dialog.getByText("새 프로젝트 열기").press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  }
  const dialog = await projects(page, { width: 320, height: 568 });
  const last = dialog.getByRole("button", { name: /^복원 / }).last();
  await expect(dialog.getByRole("listitem")).toHaveCount(3);
  for (let i = 0; i < 10 && !(await last.evaluate(el => el === document.activeElement)); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(last).toBeFocused();
  await expect.poll(() => last.evaluate(button => {
    const modal = button.closest(".modal")!;
    const style = getComputedStyle(button);
    const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
    return modal.getBoundingClientRect().top + modal.clientTop + modal.clientHeight
      - button.getBoundingClientRect().bottom - ring;
  }), { timeout: 1500 }).toBeGreaterThanOrEqual(-0.5);
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test.describe("터치 작업공간", () => {
  test.use({ hasTouch: true });

  test("320px에서 프로젝트 복원과 취소를 터치할 수 있고 조작 영역이 44px 이상이다", async ({ page }) => {
    const dialog = await projects(page, { width: 320, height: 568 });
    const checkTargets = async () => {
      const small = await dialog.locator(":is(button, input, select):enabled:visible").evaluateAll(controls =>
        controls.flatMap(control => {
          const { width, height } = control.getBoundingClientRect();
          return width < 44 || height < 44
            ? [[control.id || control.textContent, width, height]] : [];
        }));
      expect.soft(small).toEqual([]);
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    };
    await checkTargets();
    const restore = dialog.getByRole("button", { name: /^복원 / }).first();
    await restore.tap();
    const confirm = dialog.getByRole("group");
    await expect(confirm).toBeVisible();
    await checkTargets();
    await confirm.getByRole("button", { name: "취소" }).tap();
    await expect(confirm).toBeHidden();
    await expect(restore).toBeVisible();
  });
});

test("키보드로 복원 버튼을 탐색하면 현재 프로젝트에만 상태 설명이 제공된다", async ({ page }) => {
  const dialog = await projects(page);
  await dialog.getByLabel("프로젝트 이름").fill("분석");
  await dialog.getByText("새 프로젝트 열기").press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await projects(page);

  const current = dialog.getByRole("button", { name: "복원 분석", exact: true });
  const other = dialog.getByRole("button", { name: "복원 Default", exact: true });
  for (let i = 0; i < 6 && !(await current.evaluate(el => el === document.activeElement)); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(current).toBeFocused();
  await expect(current).toHaveCSS("outline-style", "solid");
  await expect(current).toHaveAccessibleDescription("현재 프로젝트");
  await expect(other).toHaveAccessibleDescription("");
  await page.keyboard.press("Enter");
  const cancel = dialog.getByRole("button", { name: "취소" });
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "복원", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(current).toBeFocused();
});
