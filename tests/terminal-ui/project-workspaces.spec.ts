import { expect, test, type Locator, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

const manager = (page: Page) => page.getByRole("dialog", { name: "프로젝트 워크스페이스" });
const saveStatus = (dialog: Locator) => dialog.getByRole("status").and(dialog.locator("#project-save-status"));
const searchStatus = (dialog: Locator) => dialog.getByRole("status").and(dialog.locator('[aria-atomic="true"]'));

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

test("첫 프로젝트 생성 전에 저장하지 않은 셸 언어가 사라짐을 안내한다", async ({ page }) => {
  const dialog = await projects(page);
  const original = await layout(page);
  const name = dialog.getByLabel("프로젝트 이름");
  const previous = await name.inputValue();
  const locale = dialog.getByRole("combobox");
  const saved = await locale.inputValue();
  const create = dialog.getByRole("button", { name: "새 프로젝트 열기" });
  await name.fill("첫 워크스페이스");
  await locale.selectOption("ja_JP.UTF-8");
  const warning = /저장하지 않은 셸 언어.*사라집니다/;
  await expect(create).toHaveAccessibleDescription(warning);
  await locale.selectOption(saved);
  await expect(create).not.toHaveAccessibleDescription(warning);
  await locale.selectOption("ja_JP.UTF-8");
  await create.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await projects(page);
  await expect(name).toHaveValue("첫 워크스페이스");
  await expect(locale).not.toHaveValue("ja_JP.UTF-8");
  await dialog.getByRole("button", { name: "복원 " + previous }).press("Enter");
  await dialog.getByRole("button", { name: "복원", exact: true }).press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => layout(page)).toEqual(original);
});

test("프로젝트 검색은 키보드로 결과를 탐색하고 일치 항목이 없을 때 검색어만 지울 수 있다", async ({ page }) => {
  const dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  await name.fill("서버 Alpha");
  await dialog.getByText("새 프로젝트 열기").press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await projects(page);
  await name.fill("저장 전 이름");
  const search = dialog.getByRole("searchbox", { name: "프로젝트 검색" });
  await dialog.getByRole("button", { name: "새 프로젝트 열기" }).press("Tab");
  await expect(search).toBeFocused();
  const rows = dialog.getByRole("listitem");
  await expect(rows).toHaveCount(2);
  await search.fill("  ALPh  ");
  await expect(rows).toHaveCount(1);
  await search.evaluate((input: HTMLInputElement) => input.setSelectionRange(0, 0));
  await page.keyboard.press("Shift+ArrowDown");
  await expect(search).toBeFocused();
  await expect(search).toHaveJSProperty("selectionEnd", 8);
  await expect(search).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("ArrowDown");
  const restore = dialog.getByRole("button", { name: "복원 서버 Alpha" });
  await expect(restore).toBeFocused();
  await expect(restore).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("group")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(restore).toBeFocused();
  await expect(search).toHaveValue("  ALPh  ");
  await page.keyboard.press("Escape");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await expect(rows).toHaveCount(2);
  await search.fill("없는 프로젝트");
  await expect(rows).toHaveCount(0);
  await expect(searchStatus(dialog).filter({ hasText: "일치하는 프로젝트가 없습니다" })).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "검색어 지우기" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await expect(rows).toHaveCount(2);
  await expect(name).toHaveValue("저장 전 이름");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("프로젝트 생성을 닫았다 다시 열면 이름 초안을 유지하고 지운 초안과 민감값은 복원하지 않는다", async ({ page }) => {
  const dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  const original = await name.inputValue();
  const create = dialog.getByRole("button", { name: "새 프로젝트 열기" });
  const reopen = async () => {
    await name.press("Escape");
    await expect(dialog).toHaveCount(0);
    await projects(page);
  };
  await name.fill("  배포 검토  ");
  await reopen();
  await expect(name).toHaveValue("  배포 검토  ", { timeout: 1500 });
  await expect(create).toBeEnabled();
  await name.fill("");
  await reopen();
  await expect(name).toHaveValue(original);
  await expect(create).toBeDisabled();
  await name.fill("TOKEN=private-example");
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await reopen();
  await expect(name).toHaveValue(original);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await name.fill("  배포 검토  ");
  await create.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await projects(page);
  await expect(name).toHaveValue("배포 검토");
  await expect(create).toBeDisabled();
});

test("보이지 않는 문자만으로 프로젝트를 만들 수 없고 조합 이모지가 있는 이름은 그대로 생성한다", async ({ page }) => {
  const dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  const create = dialog.getByRole("button", { name: "새 프로젝트 열기" });
  for (const invisible of ["\u200b", " \u200d \ufe0f "]) {
    await name.fill(invisible);
    await expect(create).toBeDisabled();
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await expect(name).toHaveAccessibleDescription(/공백 외의 문자를 포함한 프로젝트 이름/);
  }
  const title = "👩‍💻 개발";
  await name.fill(title);
  await expect(name).toHaveAttribute("aria-invalid", "false");
  await create.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await projects(page);
  await expect(name).toHaveValue(title);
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

test("자모가 분리된 한글 이름으로 만든 프로젝트를 일반 한글로 찾아 다시 연다", async ({ page }) => {
  const dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  const original = "서버 개발".normalize("NFD");
  for (const title of [original, "두 번째"]) {
    await name.fill(title);
    await dialog.getByText("새 프로젝트 열기").click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await projects(page);
  }
  const search = dialog.getByRole("searchbox", { name: "프로젝트 검색" });
  await search.fill("서버");
  await expect(dialog.locator("li strong")).toHaveText([original]);
  await dialog.locator("li").getByRole("button", { name: /^복원 / }).click();
  await dialog.getByRole("button", { name: "복원", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.tab-bar[aria-busy="false"]')).toBeVisible();
  await projects(page);
  await expect(name).toHaveValue(original);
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
  await expect(saveStatus(dialog)).toContainText("갱신");
  await page.reload();
  await expect(page.locator('.tab-bar[aria-busy="false"]')).toBeVisible();
  await projects(page);
  await expect(current).toHaveText("서버 연구 🔎");
  await expect(name).toHaveValue("서버 연구 🔎");
  await expect(dialog.locator("li strong")).toHaveText(["서버 연구 🔎", "Default"]);
});

test("프로젝트 생성 중 닫고 같은 이름으로 다시 제출하면 한 번만 쓰고 해당 프로젝트를 선택한다", async ({ page }) => {
  const dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  const create = dialog.getByRole("button", { name: "새 프로젝트 열기" });
  const release = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalProject.bind(client);
    let resolve!: () => void;
    const pending = new Promise<void>(done => { resolve = done; });
    let writes = 0;
    client.terminalProject = async request => {
      if (request.action === "write" && request.name === "분석") {
        sessionStorage.setItem("test-create-writes", String(++writes));
        await pending;
      }
      return send(request);
    };
    return resolve;
  });
  const writes = () => page.evaluate(() => sessionStorage.getItem("test-create-writes"));
  await name.fill("분석");
  await create.click();
  await expect.poll(writes).toBe("1");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await projects(page);
  await expect(name).toHaveValue("분석");
  await create.press("Enter");
  await expect(create).toBeDisabled();
  await release.evaluate(done => done());
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await projects(page);
  expect(await writes()).toBe("1");
  await expect(dialog.locator('li[aria-current="true"] strong')).toHaveText("분석");
  await expect(dialog.locator("li strong").filter({ hasText: /^분석$/ })).toHaveCount(1);
});

test("프로젝트 생성이 즉시 실패해도 더블클릭은 한 번만 쓰고 새 Enter로 재시도한다", async ({ page }) => {
  const dialog = await projects(page);
  // 현재 배치를 먼저 저장해 두 클릭 사이에 새 프로젝트 쓰기가 실패하도록 한다.
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(saveStatus(dialog)).toContainText("갱신");
  const name = dialog.getByLabel("프로젝트 이름");
  const create = dialog.getByRole("button", { name: "새 프로젝트 열기" });
  await name.fill("분석");
  const writes = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalProject.bind(client);
    const names: string[] = [];
    client.terminalProject = async request => {
      if (request.action !== "write" || request.name !== "분석") return send(request);
      names.push(request.name);
      throw new Error("offline");
    };
    return names;
  });
  await create.dblclick();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(create).toBeEnabled();
  await expect(name).toHaveValue("분석");
  expect(await writes.jsonValue()).toEqual(["분석"]);
  await create.press("Enter");
  await expect.poll(() => writes.jsonValue()).toEqual(["분석", "분석"]);
});

test("새 프로젝트 생성 응답이 유실되면 목록 새로고침으로 기존 검색에 가려진 프로젝트를 확인한다", async ({ page }) => {
  const dialog = await projects(page);
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(saveStatus(dialog)).toContainText("갱신");
  const search = dialog.getByRole("searchbox", { name: "프로젝트 검색" });
  await search.fill("Default");
  const name = dialog.getByLabel("프로젝트 이름");
  await name.fill("분석");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalProject.bind(client);
    client.terminalProject = async request => {
      const result = await send(request);
      if (request.action === "write" && request.name === "분석") {
        client.terminalProject = send;
        throw new Error("connection lost");
      }
      return result;
    };
  });
  await dialog.getByRole("button", { name: "새 프로젝트 열기" }).click();
  await expect(dialog.getByRole("alert")).toContainText("목록 새로고침");
  await dialog.getByRole("button", { name: "목록 새로고침" }).click();
  await expect(dialog.getByRole("button", { name: "복원 분석" })).toBeVisible();
  await expect(name).toHaveValue("분석");
  await expect(search).toBeFocused();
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
  await expect(saveStatus(dialog)).toContainText("갱신");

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

test("프로젝트 저장 응답을 기다리는 동안 이름 칸에서 양방향으로 초점을 이동할 수 있다", async ({ page }) => {
  const dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  await name.fill("저장 대기");
  const release = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalProject.bind(client);
    let resolve!: () => void;
    const wait = new Promise<void>(done => { resolve = done; });
    client.terminalProject = async request => {
      if (request.action === "write" && request.name === "저장 대기") await wait;
      return send(request);
    };
    return resolve;
  });
  const save = dialog.getByText("현재 프로젝트 저장");
  await save.press("Enter");
  await expect(save).toBeDisabled();
  await expect(name).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.locator("header button")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(name).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("combobox")).toBeFocused();
  await release.evaluate(done => done());
  await expect(saveStatus(dialog)).toContainText("갱신");
  await expect(dialog.getByRole("combobox")).toBeFocused();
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

test("최근 프로젝트 복원 중 저장소 접근 오류를 안내하고 목록 갱신 후 같은 배치를 다시 연다", async ({ page }) => {
  const dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  await name.fill("분석 서버");
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(saveStatus(dialog)).toContainText("갱신");
  const saved = await layout(page);
  await name.fill("새 작업");
  await dialog.getByText("새 프로젝트 열기").press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const current = await layout(page);
  await projects(page);
  await expect(dialog.getByRole("listitem").first()).toContainText("새 작업");
  await page.evaluate(async () => {
    const path = "/src/features/daemon/client.ts";
    const { RpcClientError } = await import(path);
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const request = client.terminalProject.bind(client);
    client.terminalProject = async params => {
      if (params.action !== "read") return request(params);
      client.terminalProject = request;
      throw new RpcClientError("DAEMON_UNAVAILABLE", "project storage unavailable");
    };
  });
  const search = dialog.getByRole("searchbox");
  await search.fill("분석");
  await search.press("ArrowDown");
  const restore = dialog.getByRole("button", { name: "복원 분석 서버" });
  await expect(restore).toBeFocused();
  await page.keyboard.press("Enter");
  const confirm = dialog.getByRole("button", { name: "복원", exact: true });
  await confirm.press("Enter");
  const refresh = dialog.getByRole("button", { name: "목록 새로고침" });
  await expect(refresh).toHaveAccessibleDescription(/저장소.*경로.*권한.*목록 새로고침/);
  expect(await layout(page)).toEqual(current);
  await refresh.press("Enter");
  await expect(search).toHaveValue("분석");
  await expect(restore).toBeFocused();
  await page.keyboard.press("Enter");
  await confirm.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => layout(page)).toEqual(saved);
});

test("프로젝트 복원 실패 후 확인 영역에서 키보드로 목록을 갱신하고 선택한 프로젝트로 돌아간다", async ({ page }) => {
  const dialog = await projects(page);
  await dialog.getByLabel("프로젝트 이름").fill("분석");
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(saveStatus(dialog)).toContainText("갱신");
  await expect(searchStatus(dialog)).toHaveText("프로젝트 1개 표시");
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
  await expect(dialog.locator("#project-confirm strong")).toHaveText("분석");
  await expect(saveStatus(dialog)).toBeEmpty();
  await dialog.getByRole("button", { name: "복원", exact: true }).press("Enter");
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "취소", exact: true })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "목록 새로고침" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(restore).toBeFocused();
});

test("복원 요청 중에는 설정을 잠그고 실패하면 기존 초안을 다시 편집할 수 있다", async ({ page }) => {
  const dialog = await projects(page);
  const name = dialog.getByRole("textbox", { name: "프로젝트 이름" });
  const locale = dialog.locator("#project-locale");
  await name.fill("분석");
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(saveStatus(dialog)).toContainText("갱신");
  await name.fill("초안");
  await locale.selectOption("ko_KR.UTF-8");
  const release = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const request = client.terminalProject.bind(client);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    client.terminalProject = async params => {
      if (params.action !== "read") return request(params);
      await pending;
      throw new Error("revision changed");
    };
    return finish;
  });
  await dialog.getByRole("button", { name: "복원 분석" }).click();
  await dialog.getByRole("button", { name: "복원", exact: true }).click();
  await expect(saveStatus(dialog)).toContainText("저장본 확인 중");
  await name.click();
  await name.press("End");
  await page.keyboard.type("more");
  expect(await name.inputValue()).toBe("초안");
  await expect(locale).toBeDisabled();
  await release.evaluate(finish => finish());
  await expect(dialog.getByRole("alert")).toContainText("목록 새로고침");
  await expect(name).toBeEditable();
  await expect(name).toHaveValue("초안");
  await expect(locale).toBeEnabled();
  await expect(locale).toHaveValue("ko_KR.UTF-8");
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

test("320px에서 한 줄에 들어가는 프로젝트 이름은 375px로 넓혀도 가로 스크롤 없이 읽을 수 있다", async ({ page }) => {
  const dialog = await projects(page, { width: 320, height: 568 });
  const name = dialog.getByLabel("프로젝트 이름");
  await name.fill("워크스페이스-프로덕션-서버-마이그레이션-A");
  expect(await name.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const create = dialog.getByRole("button", { name: "새 프로젝트 열기" });
  await create.scrollIntoViewIfNeeded();
  await expect(create).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 375, height: 568 });
  expect(await name.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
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
  await saveStatus(dialog).evaluate(status => {
    const observer = new MutationObserver(() => {
      if (!status.textContent?.includes("갱신")) return;
      observer.disconnect();
      status.closest(".projects")?.querySelector("select")?.focus();
    });
    observer.observe(status, { childList: true, characterData: true, subtree: true });
  });
  await dialog.getByRole("button", { name: "현재 프로젝트 저장" }).press("Enter");
  await expect(saveStatus(dialog)).toContainText("갱신");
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
  await expect(saveStatus(dialog)).toHaveText("프로젝트를 삭제했습니다.");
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
  await expect(saveStatus(dialog)).toContainText("갱신");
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
  await expect(saveStatus(dialog)).toContainText("갱신");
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

test("320px 프로젝트 목록에서 복원 버튼의 키보드 초점을 따라 대상 이름만 강조한다", async ({ page }) => {
  const dialog = await projects(page);
  await dialog.getByLabel("프로젝트 이름").fill("분석");
  await dialog.getByText("새 프로젝트 열기").press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await projects(page, { width: 320, height: 568 });
  const rows = dialog.getByRole("listitem");
  await expect(rows).toHaveCount(2);
  const search = dialog.getByRole("searchbox");
  await search.press("ArrowDown");
  for (const index of [0, 1]) {
    const button = rows.nth(index).getByRole("button", { name: /^복원 / });
    await expect(button).toBeFocused();
    await expect(button).toHaveCSS("outline-style", "solid");
    await expect(rows.nth(index).locator("strong")).toHaveCSS("text-decoration-line", "underline", { timeout: 1500 });
    await expect(rows.nth(1 - index).locator("strong")).toHaveCSS("text-decoration-line", "none");
    if (index === 0) await page.keyboard.press("Tab");
  }
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(search).toBeFocused();
  await expect(rows.first().locator("strong")).toHaveCSS("text-decoration-line", "none");
});

async function narrowProjectList(page: Page) {
  for (const name of ["second", "third"]) {
    const dialog = await projects(page);
    await dialog.getByLabel("프로젝트 이름").fill(name);
    await dialog.getByText("새 프로젝트 열기").press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  }
  return projects(page, { width: 320, height: 568 });
}

test("프로젝트 검색 결과에서 위아래 방향키로 복원 대상을 고르고 검색창으로 돌아간다", async ({ page }) => {
  const dialog = await narrowProjectList(page);
  const search = dialog.getByRole("searchbox");
  await search.fill("e");
  const rows = dialog.getByRole("listitem");
  await expect(rows).toHaveCount(2);
  const restore = rows.getByRole("button", { name: /^복원 / });
  const title = await rows.last().locator("strong").innerText();
  const confirmation = dialog.locator('[role="group"][aria-labelledby="project-confirm"]');
  await search.press("Shift+ArrowUp");
  await expect(search).toBeFocused();
  await search.press("ArrowUp");
  await expect(restore.last()).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Home");
  await expect(restore.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(restore.last()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("e");
  await expect(confirmation).toHaveCount(0);
  await search.press("ArrowDown");
  await expect(restore.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(restore.last()).toBeFocused({ timeout: 1500 });
  await expect(confirmation).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(dialog.locator("#project-confirm strong")).toHaveText(title);
  await page.keyboard.press("Escape");
  await expect(restore.last()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(restore.first()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("e");
});

test("320px 프로젝트 목록에서 같은 프로젝트의 복원과 삭제가 한 줄에 표시된다", async ({ page }) => {
  const dialog = await narrowProjectList(page);
  const restore = dialog.getByRole("button", { name: "복원 second" });
  const remove = dialog.getByRole("button", { name: "삭제 second" });
  await remove.scrollIntoViewIfNeeded();
  expect((await remove.boundingBox())!.y).toBeCloseTo((await restore.boundingBox())!.y, 0);
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test("320px 프로젝트 목록에서 마지막 복원 버튼의 키보드 초점 테두리가 잘리지 않는다", async ({ page }) => {
  const dialog = await narrowProjectList(page);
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

  test("320px에서 검색어를 입력하면 검색창과 지우기 버튼, 빈 결과가 함께 보인다", async ({ page }) => {
    const dialog = await projects(page, { width: 320, height: 568 });
    const search = dialog.getByRole("searchbox");
    await search.tap();
    await search.fill("없는 프로젝트");
    const clear = dialog.getByRole("button", { name: "검색어 지우기" });
    await expect(search).toBeFocused();
    await expect(searchStatus(dialog)).toContainText("일치하는 프로젝트가 없습니다");
    for (const control of [search, clear, searchStatus(dialog)]) {
      await expect(control).toBeInViewport({ ratio: 1, timeout: 1500 });
    }
    await clear.tap();
    await expect(search).toHaveValue("");
    await expect(dialog.getByRole("listitem").first()).toBeVisible();
  });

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
    const confirm = dialog.locator('[role="group"][aria-labelledby="project-confirm"]');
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

test("이름 저장 후 목록 갱신이 실패해도 같은 이름의 새 프로젝트를 열거나 이전 저장본을 복원하지 않는다", async ({ page }) => {
  const dialog = await projects(page);
  const name = dialog.getByLabel("프로젝트 이름");
  const save = dialog.getByText("현재 프로젝트 저장");
  const create = dialog.getByText("새 프로젝트 열기");
  const current = dialog.locator('li[aria-current="true"]');
  await name.fill("분석");
  await save.click();
  await expect(current.locator("strong")).toHaveText("분석");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalProject.bind(client);
    client.terminalProject = async request => {
      if (request.action !== "list") return send(request);
      client.terminalProject = send;
      throw new Error("list unavailable");
    };
  });
  await name.fill("분석 2");
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("저장됐지만");
  await expect(create).toBeDisabled();
  await expect(current.locator("strong")).toHaveText("분석 2");
  await expect(current.getByRole("button")).toBeDisabled();
  await name.fill("다른 프로젝트");
  await expect(create).toBeEnabled();
  await dialog.getByRole("button", { name: "목록 새로고침" }).click();
  await expect(current.getByRole("button")).toBeEnabled();
  await expect(current.locator("strong")).toHaveText("분석 2");
  await expect(name).toHaveValue("다른 프로젝트");
});

test("복원 안내문을 클릭한 뒤 Escape는 확인만 취소하고 복원 버튼으로 돌아간다", async ({ page }) => {
  const dialog = await projects(page);
  const restore = dialog.getByRole("button", { name: /^복원 / }).first();
  await restore.press("Enter");
  const group = dialog.locator('[role="group"][aria-labelledby="project-confirm"]');
  await expect(group.getByRole("button", { name: "취소" })).toBeFocused();
  await group.locator("#project-confirm").click();
  await page.keyboard.press("Escape");
  await expect(group).toHaveCount(0);
  await expect(restore).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});
