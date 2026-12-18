import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

async function openProjects(page: Page) {
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    useWorkbenchStore.getState().openModal({ kind: "projects" });
  });
  await expect(page.locator(".projects")).toHaveAttribute("aria-busy", "false");
}

test("공백 수가 다른 프로젝트를 전환 목록과 확인창에서 구별할 수 있다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  await openProjects(page);
  const dialog = page.locator(".projects");
  const name = dialog.getByLabel("프로젝트 이름");
  const target = "서버  개발";
  await name.fill(target);
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(dialog.locator("#project-save-status")).toContainText("갱신");
  await name.fill("서버 개발");
  await dialog.getByText("새 프로젝트 열기").click();
  await expect(dialog).toHaveCount(0);
  await expect(live).toBeVisible();
  await openProjects(page);

  const other = dialog.locator("li:not([aria-current])");
  expect(await other.locator("strong").innerText()).toBe(target);
  const restore = other.getByRole("button", { name: "복원 서버 개발", exact: true });
  await expect(dialog.locator('li[aria-current="true"] button')).toHaveAccessibleDescription("현재 프로젝트");
  await expect(restore).toHaveAccessibleDescription(/ID default/);
  await dialog.getByRole("searchbox").press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(restore).toBeFocused();
  await page.keyboard.press("Enter");
  expect(await dialog.locator("#project-confirm strong").innerText()).toBe(target);
  await expect(dialog.getByRole("button", { name: "취소" })).toBeFocused();
  await page.keyboard.press("Tab");
  const confirm = dialog.getByRole("group").getByText("복원");
  await expect(confirm).toBeFocused();
  await expect(confirm).toHaveAccessibleDescription(/ID default/);
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.tab-bar[aria-busy="false"]')).toBeVisible();
  await openProjects(page);
  await expect(name).toHaveValue(target);
  const current = dialog.locator('li[aria-current="true"]');
  expect(await current.locator("strong").innerText()).toBe(target);
  await expect(current.getByRole("button")).toHaveAccessibleDescription("현재 프로젝트");
});

test("전환 직후 프로젝트 조회가 한 번 실패해도 다시 전환할 때 원래 이름을 유지한다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  await openProjects(page);
  const dialog = page.getByRole("dialog", { name: "프로젝트 워크스페이스" });
  const name = dialog.getByLabel("프로젝트 이름");
  await name.fill("분석");
  await dialog.getByText("현재 프로젝트 저장").click();
  await expect(dialog.locator("#project-save-status")).toContainText("갱신");

  await interruptFirstProjectList(page);
  await name.fill("운영");
  await dialog.getByText("새 프로젝트 열기").click();
  await expect(page.locator(".workspace-save-warning")).toBeVisible();
  await expect(live).toBeVisible();
  await openProjects(page);
  const current = dialog.locator('li[aria-current="true"] strong');
  await expect(current).toHaveText("운영");
  expect.soft(await name.inputValue()).toBe("운영");
  await expect(dialog.getByText("새 이름으로 복구 사본 저장")).toBeDisabled();
  await expect(dialog.getByText("새 프로젝트 열기")).toBeDisabled();

  await name.fill("미저장 이름");
  await dialog.getByText("목록 새로고침").click();
  await expect(dialog.getByText("새 이름으로 복구 사본 저장")).toBeEnabled();
  await expect(name).toHaveValue("미저장 이름");
  await dialog.getByRole("button", { name: "복원 분석" }).click();
  await dialog.getByRole("button", { name: "복원", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.tab-bar[aria-busy="false"]')).toBeVisible();
  await openProjects(page);
  await expect(current).toHaveText("분석");
  expect(await dialog.locator("li strong").allTextContents()).toContain("운영");
});

async function interruptFirstProjectList(page: Page) {
  // 새 프로젝트를 연 직후 첫 조회만 끊고, 워크스페이스 관리 화면에서는 정상 응답한다.
  await page.addInitScript(() => {
    if (sessionStorage.getItem("project-list-interrupted")) return;
    let harness: { client: MockDaemonClient };
    Object.defineProperty(window, "__mockDaemon", {
      configurable: true,
      get: () => harness,
      set(value) {
        harness = value;
        const client = harness.client;
        const send = client.terminalProject.bind(client);
        client.terminalProject = async request => {
          if (request.action === "list") {
            client.terminalProject = send;
            sessionStorage.setItem("project-list-interrupted", "1");
            throw new Error("Project lookup interrupted");
          }
          return send(request);
        };
      },
    });
  });
}

test("저장 경고에서 클릭으로 연 프로젝트 대화상자는 초점을 가두고 닫으면 호출 버튼으로 돌려준다", async ({ page }) => {
  await prepare(page);
  await interruptFirstProjectList(page);
  await page.reload();
  const opener = page.locator(".workspace-save-warning").getByRole("button", { name: "프로젝트 워크스페이스" });
  const dialog = page.getByRole("dialog", { name: "프로젝트 워크스페이스", exact: true });
  const close = dialog.locator("header button");
  for (const action of ["Escape", "click"]) {
    await opener.click();
    await expect(dialog).toHaveAttribute("aria-modal", "true");
    await expect(dialog.getByLabel("프로젝트 이름")).toBeFocused();
    await expect(dialog.locator(".projects")).toHaveAttribute("aria-busy", "false");
    await page.keyboard.press("Shift+Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(dialog.locator(".projects details > summary")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    if (action === "Escape") await page.keyboard.press("Escape");
    else await close.click();
    await expect(dialog).toHaveCount(0);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(opener).toBeFocused({ timeout: 1500 });
  }
});

test("좁은 창에서 파일을 열면 본문 전체가 보이고 목록으로 돌아가면 해당 파일에 초점이 있다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const names = ["a.txt", "b" + "longname".repeat(9) + ".txt", "c.txt"];
  await page.evaluate(async names => {
    const path = "/src/store/projectFiles.ts";
    const { saveFile }: typeof import("../../src/store/projectFiles") = await import(path);
    for (const name of names) await saveFile("default", name, name + "\n줄".repeat(7));
  }, names);
  await openProjects(page);
  // 데스크톱 편집기를 연 뒤 창을 좁힌다.
  await page.setViewportSize({ width: 320, height: 568 });
  const files = page.locator(".projects details");
  await files.locator("summary").press("Enter");
  await expect(files.locator("[data-file]")).toHaveCount(names.length);
  await page.keyboard.press("Tab"); // 새 텍스트 파일
  for (const name of names) {
    const file = files.getByRole("button", { name, exact: true });
    await page.keyboard.press("Tab");
    await expect(file).toBeFocused();
    await page.keyboard.press("Enter");
    const body = files.locator("textarea");
    await expect(body).toBeFocused();
    await expect(body).toHaveValue(name + "\n줄".repeat(7));
    await expect(body).toBeInViewport({ ratio: 0.99, timeout: 1500 });
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(files.getByRole("button", { name: "편집 버리고 목록으로" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(file).toBeFocused();
    await expect(file).toBeInViewport({ ratio: 0.99 });
  }
});

test("복원 대기 중 창을 닫으면 늦은 응답이 현재 프로젝트와 새 입력을 바꾸지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await openProjects(page);
  const dialog = page.locator(".projects");
  const name = dialog.getByLabel("프로젝트 이름");
  const original = await name.inputValue();
  await name.fill("분석");
  await dialog.getByText("새 프로젝트 열기").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await openProjects(page);
  const current = dialog.locator('li[aria-current="true"] strong');
  await expect(current).toHaveText("분석");

  const pending = await page.evaluateHandle(async () => {
    const path = "/src/store/terminalProjects.ts";
    const { TerminalProjects }: typeof import("../../src/store/terminalProjects") = await import(path);
    const proto = TerminalProjects.prototype;
    const { read, open } = proto;
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    proto.read = async function (row) {
      started();
      await wait;
      return read.call(this, row);
    };
    // 실제 전환 처리가 끝난 뒤 화면을 검사한다.
    let done: Promise<void>;
    proto.open = function (...args) {
      done = open.apply(this, args);
      return done;
    };
    return { reading, finish: async () => { release(); await done; } };
  });
  await name.fill("첫 초안");
  await dialog.getByRole("button", { name: "복원 " + original, exact: true }).click();
  await dialog.getByRole("button", { name: "복원", exact: true }).click();
  await pending.evaluate(request => request.reading);
  await dialog.locator("header button").click();
  await expect(dialog).toHaveCount(0);
  await openProjects(page);
  await expect(name).toHaveValue("첫 초안");
  await name.fill("새 초안");
  await pending.evaluate(request => request.finish());
  await expect(current).toHaveText("분석");
  await expect(name).toHaveValue("새 초안");
});

test("본문 연속 입력과 선택 영역 교체를 취소하고 다시 실행하면 글과 선택이 일치한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await openProjects(page);
  const files = page.locator(".projects details");
  await files.locator("summary").press("Enter");
  const create = files.getByRole("button", { name: "새 텍스트 파일" });
  await expect(create).toBeEnabled();
  await create.press("Enter");
  const body = files.locator("textarea");
  await page.keyboard.press("Tab");
  await expect(body).toBeFocused();
  const selection = () => body.evaluate(field => [field.selectionStart, field.selectionEnd]);
  const undo = () => page.keyboard.press("ControlOrMeta+z");
  const redo = () => page.keyboard.press("ControlOrMeta+Shift+z");
  await page.keyboard.type("alpha beta");
  await undo();
  await expect(body).toHaveValue("");
  await redo();
  await expect(body).toHaveValue("alpha beta");
  await body.evaluate(field => field.setSelectionRange(6, 10, "backward"));
  await page.keyboard.type("XYZ");
  await expect(body).toHaveValue("alpha XYZ");
  await undo();
  await expect(body).toHaveValue("alpha beta");
  expect(await selection()).toEqual([6, 10]);
  await redo();
  await expect(body).toHaveValue("alpha XYZ");
  expect(await selection()).toEqual([9, 9]);
  await undo();
  await page.keyboard.insertText("새 글");
  await redo();
  await expect(body).toHaveValue("alpha 새 글");
  await expect(body).toBeFocused();
});

async function openPagedFiles(page: Page) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/store/projectFiles.ts";
    const { saveFile }: typeof import("../../src/store/projectFiles") = await import(path);
    await Promise.all(Array.from({ length: 201 }, (_, i) =>
      saveFile("default", `file-${String(i).padStart(3, "0")}.txt`, String(i))));
  });
  await openProjects(page);
  const files = page.locator(".projects details");
  await files.locator("summary").press("Enter");
  const buttons = files.locator("[data-file]");
  await expect(buttons).toHaveCount(100);
  await expect(buttons.last()).toHaveText("file-099.txt");
  const picker = files.getByRole("combobox", { name: "파일 목록 페이지" });
  return { files, buttons, picker };
}

test("파일 목록에서 방향키와 Home·End로 이동해 연 파일은 목록 갱신으로 페이지가 바뀌어도 초점을 유지한다", async ({ page }) => {
  const { files, buttons, picker } = await openPagedFiles(page);
  await buttons.nth(1).focus();
  for (const [key, index] of [
    ["ArrowDown", 2], ["ArrowLeft", 1], ["Home", 0], ["ArrowUp", 0],
    ["ArrowRight", 1], ["ArrowUp", 0], ["End", 99], ["ArrowDown", 99],
  ] as const) {
    await page.keyboard.press(key);
    await expect(buttons.nth(index)).toBeFocused();
  }
  await expect(buttons.last()).toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(files.locator("textarea")).toHaveValue("99");
  await page.evaluate(async () => {
    const path = "/src/store/projectFiles.ts";
    const { saveFile }: typeof import("../../src/store/projectFiles") = await import(path);
    await saveFile("default", "added.txt", "new");
  });
  await files.getByRole("button", { name: "편집 버리고 목록으로" }).press("Enter");
  await expect(picker).toHaveValue("1");
  await expect(buttons.first()).toHaveText("file-099.txt");
  await expect(buttons.first()).toBeFocused();
});

test("파일 목록은 한 페이지씩만 렌더링하고 편집 후 해당 파일 페이지와 초점을 복구한다", async ({ page }) => {
  const { files, buttons, picker } = await openPagedFiles(page);
  await picker.selectOption({ index: 2 });
  await expect(buttons).toHaveCount(1);
  await expect(buttons).toHaveText("file-200.txt");
  await picker.press("Tab");
  await expect(buttons).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(files.locator("textarea")).toHaveValue("200");
  await files.getByRole("button", { name: "편집 버리고 목록으로" }).press("Enter");
  await expect(buttons).toBeFocused();
  await expect(buttons).toHaveText("file-200.txt");

  await picker.selectOption({ index: 0 });
  await files.getByRole("button", { name: "새 텍스트 파일" }).press("Enter");
  await files.locator("input").fill("last.txt");
  await files.locator("textarea").press("ControlOrMeta+s");
  await expect(buttons).toHaveCount(2);
  await expect(buttons.last()).toHaveText("last.txt");
  await expect(buttons.last()).toBeFocused();
});

test("키보드로 연 마지막 페이지의 유일한 파일이 사라지면 직전 파일로 초점을 돌린다", async ({ page }) => {
  const { files, buttons, picker } = await openPagedFiles(page);
  await picker.press("2"); // 201–201
  await expect(picker).toHaveValue("2");
  await expect(picker).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(buttons).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(files.locator("textarea")).toHaveValue("200");

  // 편집 중 다른 창에서 저장소의 마지막 항목이 제거된 상황을 재현한다.
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("iyagi-project-files");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("files", "readwrite");
      tx.objectStore("files").delete(["default", "file-200.txt"]);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      open.result.close();
    };
  }));
  await files.getByRole("button", { name: "편집 버리고 목록으로" }).press("Enter");
  await expect(picker.locator("option")).toHaveCount(2);
  await expect(picker).toHaveValue("1");
  await expect(buttons).toHaveCount(100);
  await expect(buttons.last()).toHaveText("file-199.txt");
  await expect(buttons.last()).toBeFocused();
});
