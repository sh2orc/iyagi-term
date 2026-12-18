import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

async function open(page: Page) {
  const mac = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(mac ? "Meta+k" : "Control+k");
  const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
  await expect(dialog.getByRole("combobox")).toBeFocused();
  return dialog;
}

test.beforeEach(async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
});

test.describe("모바일 명령 편집", () => {
  test.use({ hasTouch: true });
  for (const width of [320, 375]) {
    test(`${width}px에서 저장과 미리보기 버튼이 화면 안에 있고 터치 영역은 44px 이상이다`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 667 });
      await page.locator(".mobile-session-list button").first().tap();
      await page.locator(".mobile-owner button").tap();
      await expect(page.locator(".mobile-input textarea")).toBeEnabled();
      await page.getByRole("button", { name: "명령 팔레트" }).tap();
      const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
      await dialog.getByRole("button", { name: "+ 새 명령" }).tap();
      await dialog.getByLabel("템플릿 이름").fill("현재 경로");
      await dialog.getByLabel("명령 또는 실행 흐름").fill("pwd");
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      for (const name of ["템플릿 저장", "미리보기"]) {
        const button = dialog.getByRole("button", { name, exact: true });
        await expect(button).toBeEnabled();
        await button.scrollIntoViewIfNeeded();
        const box = (await button.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        expect(Math.min(box.width, box.height), name).toBeGreaterThanOrEqual(44);
      }
      await dialog.getByRole("button", { name: "미리보기", exact: true }).tap();
      await expect(dialog.locator(".library-preview pre")).toHaveText("pwd");
    });
  }
});

test("전역 검색에서 최근 실행 조회를 재시도한 뒤 바로 검색어를 이어 쓴다", async ({ page }) => {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalPalette.bind(client);
    let offline = true;
    client.terminalPalette = async req => {
      if (offline && req.action === "search" && req.scope === "recent" && req.query) {
        offline = false;
        throw new Error("offline");
      }
      return send(req);
    };
  });
  const dialog = await open(page);
  const input = dialog.getByRole("combobox");
  await input.fill("missing-command-987");
  await expect(dialog.getByRole("alert")).toContainText("최근 실행");
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "다시 시도" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("status")).toContainText("일치하는 항목이 없습니다");
  await expect(input).toBeFocused();
  await page.keyboard.type("654");
  await expect(input).toHaveValue("missing-command-987654");
});

test("전역 검색 재시도 후 앞에 결과가 추가돼도 키보드로 선택한 최근 실행이 보인다", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 360 });
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalPalette.bind(client);
    let offline = true;
    client.terminalPalette = async request => {
      if (request.action !== "search" || request.query !== "xyz789") return send(request);
      if (request.scope === "templates" && offline) {
        offline = false;
        throw new Error("offline");
      }
      const entries = Array.from({ length: 5 }, (_, i) => ({
        id: request.scope + i, name: request.scope + i, pattern: "echo xyz789 " + i,
        pinned: false, at_ms: 1, outcome: request.scope === "recent" ? "sent" as const : null,
      }));
      return { kind: "page", entries, total: entries.length };
    };
  });
  const dialog = await open(page);
  const input = dialog.getByRole("combobox");
  await input.fill("xyz789");
  const options = dialog.getByRole("option");
  await expect(options).toHaveCount(5);
  for (let i = 0; i < 4; i++) await input.press("ArrowDown");
  const selected = dialog.getByRole("option", { selected: true });
  await expect(selected).toContainText("recent4");
  await input.press("Tab");
  await expect(dialog.getByRole("button", { name: "다시 시도" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(options).toHaveCount(10);
  await expect(input).toBeFocused();
  await expect(selected).toContainText("recent4");
  // 스크롤 위치가 정수 픽셀로 반올림돼도 한 행이 모두 보여야 한다.
  await expect(selected).toBeInViewport({ ratio: 0.99 });
  await options.nth(8).locator("button").hover();
  await expect(selected).toContainText("recent3");
});

test("검색 결과가 없을 때 팔레트 입력으로 돌아오면 안내를 읽고 검색을 다시 시작할 수 있다", async ({ page }) => {
  const dialog = await open(page);
  const input = dialog.getByRole("combobox");
  await input.fill("missing-command-987654");
  const status = dialog.getByRole("status");
  await expect(status).toContainText("일치하는 항목이 없습니다");
  await input.press("ArrowDown");
  await input.press("Enter");
  await expect(input).toBeFocused();
  await expect(input).not.toHaveAttribute("aria-activedescendant");
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.locator(".library-add")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(input).toBeFocused();
  await expect(input).toHaveAccessibleDescription(await status.innerText());
  await input.fill("");
  await expect(input).toHaveAccessibleDescription("");
  await expect(dialog.locator('[role="option"][aria-selected="true"]')).toHaveCount(1);
});

test("영문과 한글 템플릿 이름을 자르지 않고 바이트 초과를 알리며 고치면 저장한다", async ({ page }) => {
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "+ 새 명령" }).click();
  const name = dialog.getByLabel("템플릿 이름");
  const save = dialog.getByRole("button", { name: "템플릿 저장" });
  const pattern = dialog.getByLabel("명령 또는 실행 흐름");
  await pattern.fill("git status");
  await name.focus();
  await page.keyboard.insertText("a".repeat(161));
  await expect(name).toHaveValue("a".repeat(161));
  await expect(name).toBeFocused();
  await expect(name).toHaveAccessibleDescription(/160바이트.*161바이트/);
  await expect(save).toBeDisabled();
  await expect(pattern).toHaveValue("git status");
  await name.press("Backspace");
  await expect(save).toBeEnabled();
  await name.fill("한".repeat(54));
  await expect(save).toBeDisabled();
  await expect(name).toBeFocused();
  await expect(name).toHaveAccessibleDescription(/160바이트.*162바이트/);

  const corrected = "한".repeat(53) + "a";
  await name.fill(corrected);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(save).toBeEnabled();
  await save.press("Enter");
  await expect(dialog.getByRole("option")).toContainText(corrected);
});

test("저장된 명령에 변수를 추가해도 뒤이어 입력한 글자는 명령 본문에 남는다", async ({ page }) => {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.palette.templates = [{
      id: "check", name: "상태 확인", pattern: "git status", pinned: false, at_ms: Date.now(), outcome: null,
    }];
  });
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "템플릿", exact: true }).click();
  await dialog.getByRole("option").click();
  const pattern = dialog.getByLabel("명령 또는 실행 흐름");
  await expect(pattern).toBeFocused();
  await pattern.fill("git -C ");
  await page.keyboard.type("{{folder}} status");
  await expect(pattern).toHaveValue("git -C {{folder}} status");
  await expect(pattern).toBeFocused();
  await expect(dialog.getByLabel("변수 folder")).toHaveValue("");
});

test("저장된 명령의 변수 칸에서 입력 주의사항과 해당 칸의 오류를 함께 읽는다", async ({ page }) => {
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.terminalPalette({ action: "save", name: "경로 확인", pattern: "echo {{folder}} {{branch}}", pinned: false });
  });
  const dialog = await open(page);
  await page.keyboard.insertText("경로 확인");
  await expect(dialog.getByRole("option", { name: /경로 확인/ })).toBeVisible();
  await page.keyboard.press("Enter");
  const folder = dialog.getByLabel("변수 folder");
  const branch = dialog.getByLabel("변수 branch");
  const hint = "변수값은 템플릿과 실행 이력에 저장하지 않습니다. 비밀값은 입력하지 마세요.";
  await expect(folder).toBeFocused();
  await expect(folder).toHaveAccessibleDescription(hint);
  await folder.fill("two words");
  await expect(folder).toHaveAccessibleDescription(/공백 없이.*비밀값은 입력하지 마세요/);
  await expect(branch).toHaveAccessibleDescription(hint);
  await folder.fill("src");
  await expect(folder).toHaveAccessibleDescription(hint);
});

test("변수를 입력한 템플릿은 고정 실패 후 키보드로 다시 고정해도 미리보기까지 입력을 유지한다", async ({ page }) => {
  const attempts = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalPalette.bind(client);
    await send({ action: "save", name: "대상 확인", pattern: "echo {{target}}", pinned: false });
    const pins: boolean[] = [];
    client.terminalPalette = async req => {
      if (req.action === "pin") {
        pins.push(req.pinned);
        if (pins.length === 1) throw new Error("offline");
      }
      return send(req);
    };
    return pins;
  });
  const dialog = await open(page);
  await page.keyboard.insertText("대상 확인");
  await expect(dialog.getByRole("option", { name: /대상 확인/ })).toBeVisible();
  await page.keyboard.press("Enter");
  const variable = dialog.getByLabel("변수 target");
  await expect(variable).toBeFocused();
  await page.keyboard.type("staging");
  await page.keyboard.press("Tab");
  const pin = dialog.getByRole("button", { name: "고정", exact: true });
  await expect(pin).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toBeFocused();
  await expect(variable).toHaveValue("staging");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+Tab");
  await expect(pin).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => attempts.jsonValue()).toEqual([true, true]);
  await expect(dialog.getByRole("button", { name: "고정 해제" })).toBeFocused();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(variable).toHaveValue("staging");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(dialog.locator(".library-preview pre")).toHaveText("echo staging");
});

test("팔레트에서 고정 흐름을 찾아 변수 미리보기와 위험 확인을 거친 뒤 한 번만 실행한다", async ({ page }) => {
  const dialog = await open(page);
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await button("+ 새 명령").press("Enter");
  await dialog.getByLabel("템플릿 이름").fill("프로젝트 빌드");
  await dialog.getByLabel("명령 또는 실행 흐름").fill("cd {{folder}} && git status");
  await dialog.getByRole("checkbox", { name: "고정" }).check();
  await button("템플릿 저장").press("Enter");
  await expect(dialog.getByRole("option")).toContainText("고정됨");
  await page.keyboard.press("Escape");
  await open(page);
  await expect(button("고정됨 · 프로젝트 빌드")).toBeVisible();
  await dialog.getByRole("combobox").fill("빌드 프로젝트");
  await expect(dialog.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Enter");
  const arg = dialog.getByLabel("변수 folder");
  await expect(arg).toBeFocused();
  await arg.fill("token=masked-example");
  await expect(arg).toHaveAttribute("aria-invalid", "true");
  await expect(arg).toHaveAccessibleDescription(/민감한 입력/);
  await expect(button("미리보기")).toBeDisabled();
  await arg.fill("private-folder");
  await expect(arg).not.toHaveAttribute("aria-invalid", "true");
  await button("미리보기").press("Enter");
  const preview = dialog.locator(".library-preview");
  await expect(preview).toBeFocused();
  await expect(preview).toContainText("cd private-folder && git status");
  await expect(button("승인하고 실행")).toBeDisabled();
  await preview.getByRole("checkbox").press("Space");
  await arg.fill("workspace");
  await expect(preview).toHaveCount(0);
  await button("미리보기").press("Enter");
  await expect(preview.getByRole("checkbox")).not.toBeChecked();
  await preview.getByRole("checkbox").press("Space");
  await button("승인하고 실행").press("Enter");
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("status")).toContainText("한 번 전송");
  await button("최근 실행").press("Enter");
  await expect(dialog.getByRole("option")).toHaveCount(1);
  await expect(dialog.getByRole("option")).toContainText("cd {{folder}} && git status");
  await expect(dialog).not.toContainText("workspace");
  await dialog.getByRole("combobox").press("Enter");
  await expect(arg).toHaveValue("");
});

test("명령 전송 중 닫아도 요청이 취소되지 않음을 안내하고 최근 실행에 한 번만 남긴다", async ({ page }) => {
  const release = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalPalette.bind(client);
    await send({ action: "save", name: "경로 확인", pattern: "pwd", pinned: false });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    client.terminalPalette = async request => {
      if (request.action === "execute") await gate;
      return send(request);
    };
    return finish;
  });
  const dialog = await open(page);
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await button("템플릿").click();
  await dialog.getByRole("option", { name: /경로 확인/ }).click();
  await button("미리보기").click();
  await button("승인하고 실행").press("Enter");
  await expect(button("승인하고 실행")).toBeDisabled();
  await expect(dialog.getByRole("button", { name: /목록/ })).toBeDisabled();
  const status = dialog.getByRole("status");
  await expect(status).toContainText(/명령 전송 중.*닫아도 요청은 취소되지 않습니다.*최근 실행/);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await release.evaluate(finish => finish());
  await open(page);
  await button("최근 실행").click();
  await expect(dialog.getByRole("option")).toHaveCount(1);
  await expect(dialog.getByRole("option")).toContainText("pwd");
});

test("템플릿 검색 결과를 열고 목록으로 돌아오면 검색어와 필터 결과를 유지한다", async ({ page }) => {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.palette.templates = ["배포 확인", "빌드 확인"].map((name, i) => ({
      id: String(i), name, pattern: "echo " + i, pinned: false, at_ms: Date.now(), outcome: null,
    }));
  });
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "템플릿", exact: true }).click();
  const search = dialog.getByRole("combobox");
  const results = dialog.getByRole("option");
  await search.fill("빌드");
  await expect(results).toHaveCount(1);
  await search.press("Enter");
  await expect(dialog.getByLabel("템플릿 이름")).toHaveValue("빌드 확인");
  await dialog.getByRole("button", { name: "← 목록" }).click();
  await expect(search).toHaveValue("빌드");
  await expect(results).toHaveCount(1);
  await expect(results).toContainText("빌드 확인");
  await search.clear();
  await expect(results).toHaveCount(2);
});

for (const action of ["목록", "Escape", "새로고침"] as const) {
  test(`최근 실행 명령 재사용 중 ${action} 취소 시 편집을 보존한다`, async ({ page }) => {
    await page.evaluate(() => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      client.palette.recent = [{ id: "1", name: "기록", pattern: "echo old", pinned: false, at_ms: Date.now(), outcome: "sent" }];
    });
    const editor = await open(page);
    await editor.getByRole("button", { name: "최근 실행" }).click();
    await editor.getByRole("option").click();
    const pattern = editor.getByLabel("명령 또는 실행 흐름");
    await pattern.fill("echo edited");
    const prompts: string[] = [];
    page.on("dialog", async dialog => {
      prompts.push(dialog.type());
      await dialog.dismiss();
    });
    if (action === "목록") await editor.getByRole("button", { name: "← 목록" }).click();
    else if (action === "Escape") await pattern.press("Escape");
    else await page.evaluate(() => location.reload());
    await expect.poll(() => prompts, { timeout: 1500 }).toEqual([action === "새로고침" ? "beforeunload" : "confirm"]);
    await expect(pattern).toHaveValue("echo edited");
    await editor.getByRole("button", { name: "새 템플릿으로 저장" }).click();
    await expect(editor.getByRole("option")).toContainText("echo edited");
    await page.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
    expect(prompts).toHaveLength(1);
  });
}

test("최근 실행 검색어를 Shift+Home·End와 위아래 방향키로 선택해도 같은 명령을 불러온다", async ({ page }) => {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.palette.recent = [1, 2, 3].map(i => ({ id: String(i), name: "기록 " + i,
      pattern: "echo " + i, pinned: false, at_ms: Date.now() - i, outcome: "sent" as const }));
  });
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "최근 실행" }).press("Enter");
  const input = dialog.getByRole("combobox");
  await input.fill("echo");
  await expect(dialog.getByRole("option")).toHaveCount(3);
  const selected = dialog.getByRole("option", { selected: true });
  await input.press("ArrowDown");
  await expect(selected).toHaveAttribute("aria-posinset", "2");
  for (const key of ["Home", "End"]) {
    await input.evaluate((el: HTMLInputElement) => el.setSelectionRange(2, 2));
    await input.press("Shift+" + key);
    await expect(selected).toHaveAttribute("aria-posinset", "2");
  }
  await input.press("End");
  await expect(selected).toHaveAttribute("aria-posinset", "3");
  await input.press("Home");
  await expect(selected).toHaveAttribute("aria-posinset", "1");
  await input.press("ArrowDown");
  for (const key of ["ArrowUp", "ArrowDown"]) {
    await input.evaluate((el: HTMLInputElement) => el.setSelectionRange(2, 2));
    await input.press("Shift+" + key);
    await expect(selected).toHaveAttribute("aria-posinset", "2", { timeout: 1000 });
    expect(await input.evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart!, el.selectionEnd!)))
      .toBe(key === "ArrowUp" ? "ec" : "ho");
  }
  await input.press("Enter");
  await expect(dialog.getByLabel("명령 또는 실행 흐름")).toHaveValue("echo 2");
  await dialog.getByRole("button", { name: "← 목록" }).click();
  await expect(input).toHaveValue("echo");
  await expect(input).toBeFocused();
});

test("최근 실행 5천 건을 가상화하고 마지막 행과 검색·빈 상태를 키보드로 탐색한다", async ({ page }) => {
  const queries = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.palette.recent = Array.from({ length: 5000 }, (_, i) => ({ id: String(i), name: "기록 " + i,
      pattern: "echo " + i, pinned: false, at_ms: Date.now() - i, outcome: "sent" as const }));
    const search = client.terminalPalette.bind(client);
    const calls: string[] = [];
    client.terminalPalette = async req => {
      if (req.action === "search" && req.scope === "recent" && req.query) calls.push(req.query);
      return search(req);
    };
    return () => calls;
  });
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "최근 실행" }).press("Enter");
  const input = dialog.getByRole("combobox");
  await expect(dialog.getByRole("status")).toContainText("5000건");
  expect(await dialog.getByRole("option").count()).toBeLessThan(25);
  const selected = dialog.locator('[role="option"][aria-selected="true"]');
  // 한 행을 정확히 스크롤하면 첫 행은 완전히 가려져 Enter의 대상에서 빠져야 한다.
  await dialog.getByRole("listbox").evaluate(list => {
    list.scrollTop = list.querySelector<HTMLElement>('[role="option"]')!.offsetHeight;
  });
  await expect(selected).toHaveAttribute("aria-posinset", "2");
  await expect(selected).toBeInViewport();
  await expect(input).toHaveAttribute("aria-activedescendant", await selected.evaluate(el => el.id));
  await input.press("End");
  await expect(selected).toHaveAttribute("aria-posinset", "5000");
  await expect(selected).toHaveAttribute("aria-setsize", "5000");
  await expect(selected).toContainText("기록 4999");
  await input.pressSequentially("3987");
  await expect(dialog.getByRole("option")).toHaveCount(1);
  await expect(selected).toContainText("echo 3987");
  expect(await queries.evaluate(read => read())).toEqual(["3987"]);
  await input.fill("unknown-query");
  await expect(dialog.getByRole("status")).toContainText("일치하는 항목이 없습니다");
});

test("템플릿 삭제 취소는 원본을 유지하고 확정 후 대기 중 Escape를 눌러도 갱신된 목록을 보여 준다", async ({ page }) => {
  const release = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalPalette.bind(client);
    await send({ action: "save", name: "작업 확인", pattern: "pwd", pinned: false });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    client.terminalPalette = async request => {
      if (request.action === "delete") await gate;
      return send(request);
    };
    return finish;
  });
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "템플릿", exact: true }).click();
  const row = dialog.getByRole("option", { name: /작업 확인/ });
  await row.click();
  const remove = dialog.getByRole("button", { name: "삭제", exact: true });
  await remove.click();
  await dialog.getByRole("button", { name: "취소", exact: true }).click();
  await dialog.getByRole("button", { name: /목록/ }).click();
  await row.click();
  await expect(dialog.getByLabel("명령 또는 실행 흐름")).toHaveValue("pwd");
  await remove.click();
  const confirm = dialog.getByRole("button", { name: "이 템플릿 삭제 확인" });
  await confirm.press("Enter");
  await expect(confirm).toBeDisabled();
  await expect(dialog.getByRole("status")).toBeFocused();
  await page.keyboard.press("Escape");
  await release.evaluate(finish => finish());
  await expect(dialog.getByRole("status")).toContainText("저장한 템플릿이 없습니다", { timeout: 2000 });
  await expect(row).toHaveCount(0);
});

test("불러오기 실패를 복구하고 좁은 화면에서 민감한 입력의 전송과 노출을 막는다", async ({ page }) => {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalPalette.bind(client);
    let first = true;
    client.terminalPalette = async req => {
      if (first && req.action === "search" && req.scope === "recent") {
        first = false;
        throw new Error("token=should-not-appear");
      }
      return send(req);
    };
  });
  const dialog = await open(page);
  await page.setViewportSize({ width: 365, height: 640 });
  await dialog.getByRole("button", { name: "최근 실행" }).click();
  await expect(dialog.getByRole("alert")).toContainText("연결");
  await expect(dialog).not.toContainText("should-not-appear");
  await dialog.getByRole("button", { name: "다시 시도" }).click();
  await expect(dialog.getByRole("status")).toContainText("실행 기록이 없습니다");
  const search = dialog.getByRole("combobox", { name: "이름 또는 명령 검색" });
  await expect(search).toHaveAccessibleDescription(/실행 기록이 없습니다/);
  await search.fill("token=hidden-input");
  await expect(search).toHaveValue("[redacted]");
  await expect(search).toHaveAccessibleDescription(/민감한 입력/);
  await search.fill("");
  await expect(search).not.toHaveAttribute("aria-invalid", "true");
  await dialog.getByRole("button", { name: "+ 새 명령" }).click();
  await dialog.getByLabel("템플릿 이름").fill("작업");
  const pattern = dialog.getByLabel("명령 또는 실행 흐름");
  await pattern.fill("echo API_KEY=hidden-input");
  await expect(pattern).toHaveValue("[redacted]");
  await expect(pattern).toHaveAccessibleDescription(/민감한 입력/);
  await expect(dialog.getByRole("alert")).toContainText("민감한 입력");
  await expect(dialog.getByRole("button", { name: "미리보기" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "템플릿 저장" })).toBeDisabled();
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await pattern.fill("git status");
  await dialog.getByRole("button", { name: "템플릿 저장" }).click();
  await dialog.getByRole("option").click();
  await dialog.getByRole("button", { name: "삭제", exact: true }).click();
  await dialog.getByRole("button", { name: "이 템플릿 삭제 확인" }).click();
  await expect(dialog.getByRole("status")).toContainText("저장한 템플릿이 없습니다");
});

test("모바일 터미널은 읽기 상태에서 템플릿을 열어도 실행하지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await page.locator(".mobile-session-list button").first().click();
  await page.getByRole("button", { name: "명령 팔레트" }).click();
  const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
  await expect(dialog.getByRole("combobox")).toBeFocused();
  await dialog.getByRole("button", { name: "+ 새 명령" }).click();
  await dialog.getByLabel("명령 또는 실행 흐름").fill("pwd");
  await expect(dialog.getByRole("button", { name: "미리보기" })).toBeDisabled();
  await expect(dialog).toContainText("입력 가능한 터미널");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

for (const reopen of [false, true]) {
  test(`모바일 팔레트에서 늦은 고정 응답이 ${reopen ? "다시 선택한 최근 실행을 덮지 않는다" : "닫은 창을 다시 열지 않는다"}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".mobile-session-list button").first().click();
    const pending = await page.evaluateHandle(async () => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const send = client.terminalPalette.bind(client);
      await send({ action: "save", name: "작업 확인", pattern: "pwd", pinned: false });
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      client.terminalPalette = async req => {
        if (req.action === "pin") await gate;
        return send(req);
      };
      return release;
    });

    const opener = page.getByRole("button", { name: "명령 팔레트" });
    const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
    await opener.click();
    await dialog.getByRole("option", { name: /작업 확인/ }).click();
    const pin = dialog.getByRole("button", { name: "고정", exact: true });
    await pin.click();
    await expect(pin).toBeDisabled();
    await dialog.locator('button[aria-keyshortcuts="Escape"]').click();
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
    if (reopen) {
      await opener.click();
      await dialog.getByRole("button", { name: "최근 실행" }).click();
      await dialog.getByRole("combobox").fill("다음 작업");
    }

    await pending.evaluate(async release => {
      release();
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    if (reopen) {
      await expect(dialog.getByRole("button", { name: "최근 실행" })).toHaveAttribute("aria-pressed", "true");
      await expect(dialog.getByRole("combobox")).toHaveValue("다음 작업");
      await page.keyboard.press("Escape");
    }
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
    await opener.click();
    await expect(dialog.getByRole("option", { name: /작업 확인/ })).toContainText("고정됨");
  });
}

test("자동 입력 화면에서도 명령 팔레트로 이름을 검색해 다른 탭으로 이동한다", async ({ page }) => {
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    state.renameTab(state.activeTabId!, "Build staging");
  });
  await page.locator(".tab-add").click();
  await expect(page.locator(".tab")).toHaveCount(2);
  await page.locator(".automation-button").click();
  const mac = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(mac ? "Meta+k" : "Control+k");
  const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("combobox").fill("staging build");
  await expect(dialog.getByRole("option")).toHaveText("탭 전환 · Build staging");
  await page.keyboard.press("Enter");
  await expect(dialog).not.toBeVisible();
  await expect(page.locator(".terminal-view").first()).toBeVisible();
  expect(await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    return state.tabs.find(tab => tab.id === state.activeTabId)?.title;
  })).toBe("Build staging");
});

test("한글 입력기 조합 중 Enter와 Esc는 팔레트를 실행하거나 닫지 않는다", async ({ page }) => {
  const dialog = await open(page);
  for (const scope of ["전체", "템플릿"]) {
    if (scope === "템플릿") {
      await page.evaluate(async () => window.__mockDaemon!.client.terminalPalette!({
        action: "save", name: "한글", pattern: "pwd", pinned: false,
      }));
      await dialog.getByRole("button", { name: scope, exact: true }).press("Enter");
    }
    const input = dialog.getByRole("combobox");
    await input.fill(scope === "전체" ? "좌우 분할" : "한글");
    await expect(dialog.getByRole("option").first()).toBeVisible();
    await input.evaluate(el => {
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      for (const key of ["Enter", "Escape"]) {
        el.dispatchEvent(new KeyboardEvent("keydown", { key, isComposing: true, bubbles: true, cancelable: true }));
        el.dispatchEvent(new KeyboardEvent("keydown", { key, keyCode: 229, bubbles: true, cancelable: true }));
      }
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "한글" }));
    });
    await expect(input).toBeFocused();
    await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  }
  await page.keyboard.press("Enter");
  await expect(dialog.getByLabel("템플릿 이름")).toHaveValue("한글");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("템플릿 사본 저장 실패 후 목록 복귀를 취소하면 수정 내용을 유지하고 다시 저장한다", async ({ page }) => {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.palette.templates = [{ id: "original", name: "원본", pattern: "echo old", pinned: false, at_ms: Date.now(), outcome: null }];
    const palette = client.terminalPalette.bind(client);
    client.terminalPalette = async request => {
      if (request.action !== "save") return palette(request);
      client.terminalPalette = palette;
      throw new Error("offline");
    };
  });
  const editor = await open(page);
  await editor.getByRole("button", { name: "템플릿", exact: true }).click();
  await editor.getByRole("option").click();
  const pattern = editor.getByLabel("명령 또는 실행 흐름");
  const save = editor.getByRole("button", { name: "새 템플릿으로 저장" });
  await pattern.fill("echo edited");
  await save.click();
  await expect(editor.getByRole("alert")).toContainText("다시 시도");
  const prompts: string[] = [];
  page.on("dialog", async dialog => {
    prompts.push(dialog.type());
    await dialog.dismiss();
  });
  await editor.getByRole("button", { name: "← 목록" }).click();
  expect(prompts).toEqual(["confirm"]);
  await expect(pattern).toHaveValue("echo edited");
  await save.click();
  const entries = editor.getByRole("option");
  await expect(entries).toHaveCount(2);
  await expect(entries.filter({ hasText: "echo old" })).toHaveCount(1);
  await expect(entries.filter({ hasText: "echo edited" })).toHaveCount(1);
});

test("템플릿 검색의 다음 구간에서 고정하면 검색을 유지하고 고정된 행을 맨 위에 표시한다", async ({ page }) => {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.palette.templates = Array.from({ length: 101 }, (_, i) => ({
      id: String(i), name: i ? "빌드 " + i : "배포", pattern: "echo " + i,
      pinned: false, at_ms: Date.now() - i, outcome: null,
    }));
  });
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "템플릿", exact: true }).click();
  const search = dialog.getByRole("combobox");
  const status = dialog.getByRole("status");
  await search.fill("빌드");
  await expect(status).toContainText("100건");
  await search.press("End");
  const last = dialog.getByRole("option", { selected: true });
  await expect(last).toHaveAttribute("aria-posinset", "100");
  await expect(last).toContainText("빌드 100");
  await search.press("Enter");
  await dialog.getByRole("button", { name: "고정", exact: true }).click();
  await expect(search).toHaveValue("빌드");
  await expect(status).toContainText("100건");
  await expect(dialog.getByRole("option").first()).toContainText("고정됨 · 빌드 100");
  await search.clear();
  await expect(status).toContainText("101건");
});

for (const action of ["목록", "새로고침"] as const) {
  test(`새 명령 작성 중 ${action} 취소 시 입력을 보존하고 저장 뒤에는 경고하지 않는다`, async ({ page }) => {
    const editor = await open(page);
    await editor.getByRole("button", { name: "+ 새 명령" }).click();
    const name = editor.getByLabel("템플릿 이름");
    const pattern = editor.getByLabel("명령 또는 실행 흐름");
    await name.fill("빌드 확인");
    await pattern.fill("echo build");
    const prompts: string[] = [];
    page.on("dialog", async dialog => {
      prompts.push(dialog.type());
      await dialog.dismiss();
    });
    if (action === "목록") await editor.getByRole("button", { name: "← 목록" }).click();
    else await page.evaluate(() => location.reload());
    await expect.poll(() => prompts, { timeout: 1500 }).toEqual([action === "목록" ? "confirm" : "beforeunload"]);
    await expect(name).toHaveValue("빌드 확인");
    await expect(pattern).toHaveValue("echo build");
    await editor.getByRole("button", { name: "템플릿 저장" }).click();
    await expect(editor.getByRole("option")).toContainText("echo build");
    await page.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
    expect(prompts).toHaveLength(1);
  });
}

test("새 명령의 변경을 모두 지우면 경고 없이 목록으로 돌아간다", async ({ page }) => {
  const editor = await open(page);
  await editor.getByRole("button", { name: "+ 새 명령" }).click();
  const pattern = editor.getByLabel("명령 또는 실행 흐름");
  await pattern.fill("echo build");
  await pattern.clear();
  await editor.getByRole("button", { name: "← 목록" }).click();
  await expect(editor.getByRole("combobox")).toBeVisible();
});
