import { expect, test, type Locator } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";

test("390×844에서 새 그룹과 순서 버튼의 초점 테두리가 보드와 카드에 잘리지 않는다", async ({ page, browserName }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByRole("button", { name: "배치 편집", exact: true }).press("Enter");
  await expect(page.locator("#layout-editor-title")).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });

  const checkFocus = async (target: Locator, maxTabs = 12) => {
    for (let i = 0; i < maxTabs && !await target.evaluate(el => el.matches(":focus")); i++) {
      await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    }
    await expect(target).toBeFocused();
    await expect(target).toHaveCSS("outline-style", "solid");
    const clearance = await target.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      const bounds = [el.closest(".layout-board")!, el.closest(".layout-group")];
      return Math.min(...bounds.flatMap(parent => {
        if (!parent) return [];
        const top = parent.getBoundingClientRect().top + parent.clientTop;
        return [rect.top - top, top + parent.clientHeight - rect.bottom];
      })) - ring;
    });
    expect(clearance).toBeGreaterThanOrEqual(0);
  };
  await checkFocus(page.getByRole("button", { name: "+ 새 그룹" }));
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox", { name: "그룹 이름" })).toBeFocused();
  await page.keyboard.insertText("서버");
  await page.keyboard.press("Enter");
  await checkFocus(page.getByRole("button", { name: /서버.*앞으로/ }));
  await page.keyboard.press("Enter");
  await expect(page.locator(".layout-group-title").first()).toHaveText("서버");
  await checkFocus(page.getByRole("button", { name: /서버.*뒤로/ }), 0);
  const widths = await page.locator(".layout-board").evaluate(el => [el.clientWidth, el.scrollWidth]);
  expect(widths[1]).toBe(widths[0]);
});

for (const viewport of [{ width: 320, height: 667 }, { width: 667, height: 320 }]) {
  test(`${viewport.width}×${viewport.height}에서 그룹 이동 후 초점이 있는 순서 버튼이 보인다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.getByRole("button", { name: "배치 편집", exact: true }).press("Enter");
    const add = page.getByRole("button", { name: "+ 새 그룹" });
    await expect(add).toBeVisible();
    await page.setViewportSize(viewport);
    await add.press("Enter");
    const input = page.getByRole("textbox", { name: "그룹 이름" });
    await expect(input).toBeFocused();
    await input.fill("서버");
    await input.press("Enter");
    const earlier = page.getByRole("button", { name: /서버.*앞으로/ });
    const later = page.getByRole("button", { name: /서버.*뒤로/ });
    await earlier.focus();
    for (const target of [later, earlier]) {
      await page.keyboard.press("Enter");
      await expect(target).toBeFocused();
      // 세로 화면에서 보드 경계가 소수 픽셀에 걸릴 수 있다.
      await expect(target).toBeInViewport({ ratio: 0.98 });
    }
  });
}

test("그룹을 맨 앞으로 옮긴 뒤 Enter를 계속 눌러도 반대 방향으로 되돌아가지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByRole("button", { name: "배치 편집", exact: true }).click();
  await page.getByRole("button", { name: "+ 새 그룹" }).click();
  const input = page.getByRole("textbox", { name: "그룹 이름" });
  await input.fill("서버");
  await input.press("Enter");
  const titles = page.locator(".layout-group-title");
  const earlier = page.getByRole("button", { name: /서버.*앞으로/ });
  const later = page.getByRole("button", { name: /서버.*뒤로/ });
  await earlier.focus();
  await page.keyboard.down("Enter");
  await expect(later).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(titles.first()).toHaveText("서버");
  await page.keyboard.press("Enter");
  await expect(titles.last()).toHaveText("서버");
});

test("배치 자동 저장의 진행과 실패, 다음 편집의 저장 완료를 구분한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByRole("button", { name: "배치 편집", exact: true }).click();
  const rename = async (title: string) => {
    await page.locator(".layout-group-rename").click();
    const input = page.getByRole("textbox", { name: "그룹 이름" });
    await input.fill(title);
    await input.press("Enter");
  };
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.terminalProject.bind(client);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let pending = false;
    client.terminalProject = async request => {
      if (request.action === "write" && document.querySelector(".layout-group-title")?.textContent === "검토") {
        pending = true;
        await gate;
        throw new Error("offline");
      }
      return send(request);
    };
    return { release, pending: () => pending };
  });
  await rename("검토");
  await expect.poll(() => probe.evaluate(p => p.pending())).toBe(true);
  const status = page.locator(".layout-editor-header").getByRole("status");
  await expect(status).toContainText("배치 저장 중");
  await probe.evaluate(p => p.release());
  const warning = status.getByRole("button", { name: "배치 저장 확인" });
  await expect(warning).toHaveAccessibleDescription(/저장본을 확인하세요/);
  await warning.press("Enter");
  await expect(page.getByRole("dialog", { name: "프로젝트 워크스페이스" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(warning).toBeFocused();
  await rename("최종 검토");
  await expect(warning).toHaveCount(0);
  await expect(status).toContainText("배치 저장 완료");
  await page.reload();
  await expect(page.locator(".layout-group-title")).toHaveText("최종 검토");
});

for (const leave of [false, true]) {
  test(`배치 저장 실패 시 새로고침 전에 마지막 그룹 이름을 보호한다 (편집기 이탈 ${leave})`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const edit = page.getByRole("button", { name: "배치 편집", exact: true });
    await edit.click();
    await page.locator(".layout-group-rename").click();
    const input = page.getByRole("textbox", { name: "그룹 이름" });
    await input.fill("이탈 직전 수정");
    await page.evaluate(async () => {
      // 밀려 있던 다른 저장이 대신 실패해 경고를 띄우지 않게 먼저 비운다.
      const { flushWorkspaceSave } = await import("/src/store/workspaceStorage.ts");
      flushWorkspaceSave();
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === "iyagi.workspace.v3") throw new DOMException("full", "QuotaExceededError");
        write.call(this, key, value);
      };
    });
    if (leave) {
      await input.press("Enter");
      await expect(page.locator(".workspace-save-warning")).toBeVisible();
      await page.locator(".layout-editor-return").click();
      await expect(edit).toBeVisible();
    }
    const prompt = page.waitForEvent("dialog", { timeout: 3000 });
    const reload = page.evaluate(() => location.reload());
    const dialog = await prompt;
    await dialog.dismiss();
    await reload;
    expect(dialog.type()).toBe("beforeunload");
    if (leave) await edit.click();
    await expect(page.locator(".layout-group-title")).toHaveText("이탈 직전 수정");
    await expect(page.locator(".workspace-save-warning")).toBeVisible();
  });
}

test("배치 저장 실패 중 새로고침을 취소하고 최신 그룹 이름을 다시 저장한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByRole("button", { name: "배치 편집", exact: true }).click();
  const title = page.locator(".layout-group-title");
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem("iyagi.workspace.v3") ?? "{}").tabs?.[0].title);
  await expect.poll(saved).toBe(await title.innerText());
  const original = await saved();
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "iyagi.workspace.v3" && !sessionStorage.getItem("allowWorkspaceWrite")) {
        throw new DOMException("full", "QuotaExceededError");
      }
      write.call(this, key, value);
    };
  });
  const rename = async (name: string) => {
    await page.locator(".layout-group-rename").click();
    const input = page.getByRole("textbox", { name: "그룹 이름" });
    await input.fill(name);
    await input.press("Enter");
  };
  await rename("서버");
  const warning = page.locator(".workspace-save-warning");
  const retry = warning.getByRole("button", { name: "다시 저장" });
  await expect(warning.getByRole("alert")).toContainText("작업 공간을 저장하지 못했습니다");
  await retry.press("Enter");
  await expect(warning).toBeVisible();
  await expect(retry).toBeFocused();
  expect(await saved()).toBe(original);
  const prompt = page.waitForEvent("dialog", { timeout: 3000 });
  const navigation = page.evaluate(() => location.reload());
  const dialog = await prompt;
  await dialog.dismiss();
  await navigation;
  expect(dialog.type()).toBe("beforeunload");
  await expect(title).toHaveText("서버");
  await rename("서버 작업");
  await page.evaluate(() => sessionStorage.setItem("allowWorkspaceWrite", "1"));
  await retry.press("Enter");
  await expect(warning).toHaveCount(0);
  await expect(page.locator("#layout-editor-title")).toBeFocused({ timeout: 1500 });
  expect(await saved()).toBe("서버 작업");
  // 새 문서에서 상태가 초기화되기 전에 확인하고, 자동으로 닫힐 경고도 기록한다.
  expect(await page.evaluate(async () => {
    const storage = await import("/src/store/workspaceStorage.ts");
    return storage.getWorkspaceSaveIssue();
  })).toBeNull();
  const dialogs: string[] = [];
  page.once("dialog", async dialog => {
    dialogs.push(dialog.type());
    await dialog.accept();
  });
  await page.reload();
  expect(dialogs).toEqual([]);
  await expect(title).toHaveText("서버 작업");
});

for (const action of ["뒤로 가기", "새로고침"] as const) {
  test(`그룹 이름 입력 직후 ${action} 시 편집 내용이 유지된다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.getByRole("button", { name: "배치 편집", exact: true }).click();
    const rename = page.locator(".layout-group-rename");
    const input = page.getByRole("textbox", { name: "그룹 이름" });
    await rename.click();
    await input.fill("서버 작업");
    if (action === "뒤로 가기") {
      await page.goBack();
      await expect(page.locator(".layout-editor-page")).toHaveCount(0);
      await page.goForward();
    } else {
      await page.reload();
    }
    const title = page.locator(".layout-group-title");
    await expect(title).toHaveText("서버 작업", { timeout: 3000 });
    await rename.click();
    await input.fill("취소할 이름");
    await input.press("Escape");
    await page.reload();
    await expect(title).toHaveText("서버 작업");
  });
}

test("그룹을 끌거나 키보드로 옮긴 순서와 현재 그룹을 새로고침 후에도 유지한다", async ({ page, browserName }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const edit = page.getByRole("button", { name: "배치 편집", exact: true });
  await edit.click();
  const cards = page.locator("[data-layout-tab-id]");
  const titles = cards.locator(".layout-group-title");
  const first = await titles.first().innerText();
  for (const name of ["화면", "서버"]) {
    await page.getByRole("button", { name: "+ 새 그룹" }).click();
    const input = page.getByRole("textbox", { name: "그룹 이름" });
    await input.fill(name);
    await input.press("Enter");
    await expect(cards.last().locator(".layout-group-rename")).toBeFocused();
  }
  const server = cards.filter({ has: page.getByText("서버", { exact: true }) });
  const current = page.locator(".layout-group.current .layout-group-title");
  const active = await current.innerText();
  const checkOrder = async (expected: string[]) => {
    await expect(titles).toHaveText(expected);
    await expect(current).toHaveText(active);
    const ids = await cards.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-layout-tab-id")));
    await expect.poll(() => page.evaluate(() => {
      const saved = JSON.parse(localStorage.getItem("iyagi.workspace.v3") ?? "{}");
      return saved.tabs?.map((tab: { id: string }) => tab.id);
    })).toEqual(ids);
    await page.reload();
    await expect(page.locator(".layout-editor-page")).toBeVisible();
    await expect(titles).toHaveText(expected);
    await expect(current).toHaveText(active);
  };

  await server.locator(".layout-group-grip").dragTo(cards.first(), { targetPosition: { x: 30, y: 70 } });
  await checkOrder(["서버", first, "화면"]);

  const earlier = server.getByRole("button", { name: /서버.*앞으로/ });
  const later = server.getByRole("button", { name: /서버.*뒤로/ });
  await expect(earlier).toBeDisabled();
  await server.getByRole("button", { name: /그룹 삭제/ }).focus();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(later).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(titles).toHaveText([first, "서버", "화면"]);
  await expect(page.locator('.layout-editor-page .layout-move-notice[role="status"]')).toContainText("‘서버’ 그룹을 3개 중 2번째");
  await expect(later).toBeFocused();
  await page.keyboard.press("Space");
  await expect(titles).toHaveText([first, "화면", "서버"]);
  await expect(later).toBeDisabled();
  await expect(earlier).toBeFocused();
  await page.keyboard.press("Enter");
  await checkOrder([first, "서버", "화면"]);
});
