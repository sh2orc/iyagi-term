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

test("한글 템플릿 이름의 바이트 초과를 저장 전에 알리고 한도에 맞게 고치면 저장한다", async ({ page }) => {
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "+ 새 명령" }).click();
  const name = dialog.getByLabel("템플릿 이름");
  const save = dialog.getByRole("button", { name: "템플릿 저장" });
  await dialog.getByLabel("명령 또는 실행 흐름").fill("git status");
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

test("최근 실행 검색어를 Shift+Home·End로 선택할 때 목록의 선택 행을 유지한다", async ({ page }) => {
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
