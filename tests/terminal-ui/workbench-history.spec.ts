import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("미션 두 건에서 연속으로 뒤로 가면 각 목록 조건을 복원하고 닫은 탭의 조건은 재사용하지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    await window.__mockDaemon!.seedMission({ title: "결제 검토" });
    await window.__mockDaemon!.seedMission({ title: "배포 준비" });
  });
  const open = page.getByTestId("mission-list-button");
  const list = page.getByTestId("mission-list");
  const search = list.getByRole("searchbox");
  const filter = (name: string) => list.getByTestId(`mission-list-filter-${name}`);
  const select = async (title: string) => {
    await list.getByRole("button", { name: new RegExp("^" + title) }).click();
    await expect(page.getByTestId("mission-page").getByRole("heading", { name: title })).toBeVisible();
  };
  await open.click();
  await filter("active").click();
  await search.fill("결제");
  await select("결제 검토");
  await open.click();
  await filter("all").click();
  await search.fill("배포");
  await select("배포 준비");
  await page.goBack();
  await expect(search).toHaveValue("배포");
  await expect(filter("all")).toHaveAttribute("aria-pressed", "true");
  await page.goBack();
  await expect(search).toHaveValue("결제");
  await expect(filter("active")).toHaveAttribute("aria-pressed", "true");
  await page.goForward();
  await page.goForward();
  const second = page.getByRole("tab", { name: /배포 준비/ });
  await expect(second).toHaveAttribute("aria-selected", "true");
  await second.locator(".tab-close").click();
  await expect(second).toHaveCount(0);
  await open.click();
  await expect(search).toHaveValue("결제");
  await expect(filter("active")).toHaveAttribute("aria-pressed", "true");
  await search.fill("");
  await filter("all").click();
  await select("배포 준비");
  await open.click();
  await expect(search).toHaveValue("");
  await expect(filter("all")).toHaveAttribute("aria-pressed", "true");
});

test("같은 미션을 다시 열어도 뒤로·앞으로 이동하면 방문별 필터와 결과를 복원한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    await window.__mockDaemon!.seedMission({ title: "결제 검토" });
    await window.__mockDaemon!.seedMission({ title: "배포 준비" });
  });
  const list = page.getByTestId("mission-list");
  const search = list.getByRole("searchbox");
  const filter = (name: string) => list.getByTestId("mission-list-filter-" + name);
  const visits = [
    ["active", "결제", "결제 검토"],
    ["all", "배포", "배포 준비"],
    ["all", "검토", "결제 검토"],
  ];
  for (const [group, query, title] of visits) {
    await page.getByTestId("mission-list-button").click();
    await filter(group).click();
    await search.fill(query);
    await list.getByRole("button", { name: new RegExp("^" + title) }).click();
    await expect(page.getByTestId("mission-page").getByRole("heading", { name: title })).toBeVisible();
  }
  for (const [group, query, title] of [...visits].reverse()) {
    await page.goBack();
    await expect(search).toHaveValue(query);
    await expect(filter(group)).toHaveAttribute("aria-pressed", "true");
    await expect(list.getByRole("listitem")).toHaveText([new RegExp(title)]);
  }
  for (const [, , title] of visits) {
    await page.goForward();
    await expect(list).toBeHidden();
    await expect(page.getByTestId("mission-page").getByRole("heading", { name: title })).toBeVisible();
  }
});

test("새로고침 뒤 미션 목록을 다시 열 때만 검색과 필터를 복원하고 방문 기록에는 남기지 않는다", async ({ page }) => {
  await prepare(page);
  const seed = () => page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    await daemon.seedMission({ title: "결제 검토" });
    await daemon.seedMission({ title: "배포 준비" });
  });
  await seed();
  const open = page.getByTestId("mission-list-button");
  const list = page.getByTestId("mission-list");
  const search = list.getByRole("searchbox");
  const active = list.getByTestId("mission-list-filter-active");
  const sort = list.locator(".mission-list-sort select");
  const url = page.url();
  await open.click();
  await active.click();
  await sort.selectOption("title");
  await search.fill("결제");
  await expect(list.getByRole("listitem")).toHaveText([/결제 검토/]);
  await expect(page).toHaveURL(url);
  expect(await page.evaluate(() => JSON.stringify(history.state))).not.toContain("결제");
  await page.reload();
  await expect(open).toBeVisible();
  await expect(list).toBeHidden();
  await expect(page).toHaveURL(url);
  expect(await page.evaluate(() => JSON.stringify(history.state))).not.toContain("결제");
  await seed();
  await open.click();
  await expect(search).toHaveValue("결제");
  await expect(active).toHaveAttribute("aria-pressed", "true");
  await expect(sort).toHaveValue("title");
  await expect(list.getByRole("listitem")).toHaveText([/결제 검토/]);
  await search.press("Escape");
  await search.press("Escape");
  await expect(list).toBeHidden();
  await open.click();
  await expect(search).toHaveValue("");
  await expect(list.getByTestId("mission-list-filter-all")).toHaveAttribute("aria-pressed", "true");
  await expect(list.getByRole("listitem")).toHaveCount(2);
});

test("다른 창에서 프로젝트를 전환해도 이전 창의 미션 필터가 새 프로젝트로 넘어가지 않는다", async ({ page, context }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const other = await context.newPage();
  await prepare(other);
  await expect(other.locator('.tab-bar[aria-busy="false"]')).toBeVisible();
  await other.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path);
    useWorkbenchStore.getState().openModal({ kind: "projects" });
  });
  const projects = other.locator(".projects");
  await expect(projects).toHaveAttribute("aria-busy", "false");
  await projects.getByLabel("프로젝트 이름").fill("새 프로젝트");
  await projects.getByText("새 프로젝트 열기").click();
  await expect(projects).toHaveCount(0);
  await expect(other.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await other.close();

  const open = page.getByTestId("mission-list-button");
  const list = page.getByTestId("mission-list");
  const search = list.getByRole("searchbox");
  const sort = list.locator(".mission-list-sort select");
  await page.evaluate(() => window.__mockDaemon!.seedMission({ title: "이전 업무" }));
  await open.click();
  await list.getByTestId("mission-list-filter-active").click();
  await sort.selectOption("title");
  await search.fill("이전");
  await expect(list.getByRole("listitem")).toHaveText([/이전 업무/]);
  await page.reload();
  await expect(open).toBeVisible();
  await expect(list).toBeHidden();
  await page.evaluate(() => window.__mockDaemon!.seedMission({ title: "새 업무" }));
  await open.click();
  await expect(search).toHaveValue("");
  await expect(list.getByTestId("mission-list-filter-all")).toHaveAttribute("aria-pressed", "true");
  await expect(sort).toHaveValue("updated");
  await expect(list.getByRole("listitem")).toHaveText([/새 업무/]);
});

for (const back of [false, true]) {
  test(`미션 상세에서 ${back ? "뒤로 가기로" : "목록 버튼으로"} 돌아오면 검색어와 상태 필터를 복원한다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.evaluate(async () => {
      const daemon = window.__mockDaemon!;
      await daemon.seedMission({ title: "결제 검토" });
      await daemon.seedMission({ title: "배포 준비" });
    });
    const open = page.getByTestId("mission-list-button");
    const list = page.getByTestId("mission-list");
    const search = list.getByRole("searchbox");
    const active = list.getByTestId("mission-list-filter-active");
    await open.click();
    await active.click();
    await search.fill("결제");
    await list.getByRole("button", { name: /^결제 검토/ }).click();
    const detail = page.getByTestId("mission-page").getByRole("heading", { name: "결제 검토" });
    await expect(detail).toBeVisible();
    if (back) await page.goBack();
    else await open.click();
    await expect(search).toHaveValue("결제");
    await expect(active).toHaveAttribute("aria-pressed", "true");
    await expect(list.getByRole("listitem")).toHaveCount(1);
    if (back) {
      await page.goForward();
      await expect(list).toBeHidden();
      await expect(detail).toBeVisible();
    }
  });
}

test("뒤로·앞으로 이동하면 설정 그룹과 이전 터미널 탭을 순서대로 복원한다", async ({ page }) => {
  await prepare(page);
  const tabs = page.getByRole("tab");
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  await page.getByTestId("new-tab-button").click();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await tabs.first().click();
  await expect(live).toBeVisible();

  await page.getByRole("button", { name: "설정", exact: true }).click();
  const selected = page.locator('.settings-nav [aria-current="page"] > span');
  const panel = page.locator(".settings-panel:not([hidden])");
  await expect(selected).toHaveText("일반");
  await page.locator(".settings-nav").getByText("터미널", { exact: true }).click();
  await expect(panel).toHaveAccessibleName("터미널");

  await page.goBack();
  await expect(selected).toHaveText("일반");
  await expect(panel).toHaveAccessibleName("일반");
  await page.goBack();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(live).toBeVisible();
  await page.goBack();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(live).toBeHidden();

  await page.goForward();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(live).toBeVisible();
  await page.goForward();
  await expect(selected).toHaveText("일반");
  await page.goForward();
  await expect(selected).toHaveText("터미널");
  await expect(panel).toHaveAccessibleName("터미널");
});

test("뒤로·앞으로 이동할 때 숨겨지는 설정 입력란에서 현재 그룹 버튼으로 초점을 옮긴다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".settings-nav").getByText("터미널", { exact: true }).click();
  const panel = page.locator(".settings-panel:not([hidden])");
  const selected = page.locator('.settings-nav > button[aria-current="page"]');
  await page.locator('[data-setting-id="fontFamily"] input').focus();
  await page.goBack();
  await expect(panel).toHaveAccessibleName("일반");
  await expect(selected.locator("span")).toHaveText("일반");
  await expect(selected).toBeFocused();
  await page.getByRole("combobox", { name: "테마", exact: true }).focus();
  await page.goForward();
  await expect(panel).toHaveAccessibleName("터미널");
  await expect(selected.locator("span")).toHaveText("터미널");
  await expect(selected).toBeFocused();
});

test("다른 URL에서 뒤로 돌아오면 마지막 설정 그룹을 복원하고 앞으로 갈 주소를 유지한다", async ({ page }) => {
  await prepare(page);
  const first = page.url();
  const second = new URL("/index.html?preview=2#workbench", first).href;
  const panel = page.locator(".settings-panel:not([hidden])");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".settings-nav").getByText("터미널", { exact: true }).click();
  await expect(panel).toHaveAccessibleName("터미널");
  await expect.poll(() => page.evaluate(() => history.state?.iyagiWorkbench?.settingsGroup)).toBe("terminal");

  await page.goto(second);
  await expect(page.getByTestId("new-tab-button")).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(new URL("#settings/terminal", first).href);
  await expect(panel).toHaveAccessibleName("터미널");
  expect(await page.evaluate(() => history.state.iyagiWorkbench)).toMatchObject({ page: "settings", settingsGroup: "terminal" });

  await page.goBack();
  await expect(panel).toHaveAccessibleName("일반");
  await page.goForward();
  await expect(panel).toHaveAccessibleName("터미널");
  await page.goForward();
  await expect(page).toHaveURL(second);
  await expect(page.getByTestId("new-tab-button")).toBeVisible();
  await expect(panel).toBeHidden();
});

test("같은 문서의 해시 주소로 직접 이동한 뒤 새로고침해도 선택한 설정 그룹을 유지한다", async ({ page }) => {
  await prepare(page);
  await page.goto("/index.html?preview=2#workbench");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".settings-nav").getByText("터미널", { exact: true }).click();
  const panel = page.locator(".settings-panel:not([hidden])");
  await expect(panel).toHaveAccessibleName("터미널");
  const previous = page.url();
  const url = new URL("#settings-title", previous).href;
  await page.goto(url);
  await expect(panel).toHaveAccessibleName("터미널");
  await expect.poll(() => page.evaluate(() => history.state?.iyagiWorkbench?.settingsGroup)).toBe("terminal");
  await page.reload();
  await expect(page).toHaveURL(url);
  await expect(panel).toHaveAccessibleName("터미널");
  expect(await page.evaluate(() => history.state.iyagiWorkbench)).toMatchObject({ page: "settings", settingsGroup: "terminal" });
  await page.goBack();
  await expect(page).toHaveURL(previous);
  await expect(panel).toHaveAccessibleName("터미널");
  await page.goForward();
  await expect(page).toHaveURL(url);
  await expect(panel).toHaveAccessibleName("터미널");
});

test("설정 사이드바에서 뒤로 가기로 검색 결과가 사라지면 검색창에서 키보드 탐색을 이어간다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  const nav = page.getByRole("navigation", { name: "설정 그룹" });
  const search = nav.getByRole("combobox");
  await search.fill("fontFamily");
  await page.keyboard.press("Tab");
  await expect(nav.getByRole("button", { name: /^터미널 / })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#settings\/terminal$/);
  await page.keyboard.press("Tab");
  await expect(nav.getByRole("option").getByRole("button")).toBeFocused();

  await page.goBack();
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Tab");
  const general = nav.getByRole("button", { name: /^일반 / });
  await expect(general).toBeFocused();
  await expect(general).toHaveAttribute("aria-current", "page");
});

test("설정 검색 미리보기는 건너뛰고 직접 고른 결과만 복원한다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const search = page.getByRole("combobox", { name: "설정 검색" });
  const selected = page.locator('.settings-nav [aria-current="page"] > span');
  await expect(selected).toHaveText("일반");
  const before = await page.evaluate(() => history.length);
  await search.fill("missionGuide");
  await expect(selected).toHaveText("AI 작업");
  await search.fill("fontFamily");
  await expect(selected).toHaveText("터미널");
  expect(await page.evaluate(() => history.length)).toBe(before);
  await search.press("Enter");
  await expect(page.locator('[data-setting-id="fontFamily"] input')).toBeFocused();

  await page.goBack();
  await expect(selected).toHaveText("일반");
  await expect(search).toHaveValue("");
  await page.goForward();
  await expect(selected).toHaveText("터미널");
  await expect(page.locator('[data-setting-id="fontFamily"] input')).toBeVisible();
});

test("뒤로 간 뒤 설정 미리보기를 지우면 기록된 그룹으로 돌아가고 앞으로 가기를 유지한다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const selected = page.locator('.settings-nav [aria-current="page"] > span');
  const panel = page.locator(".settings-panel:not([hidden])");
  const search = page.getByRole("combobox", { name: "설정 검색" });
  await page.locator(".settings-nav").getByText("터미널", { exact: true }).click();
  await expect(selected).toHaveText("터미널");
  await page.goBack();
  await expect(selected).toHaveText("일반");
  await search.fill("missionGuide");
  await expect(selected).toHaveText("AI 작업");
  await search.clear();
  expect(await page.evaluate(() => history.state.iyagiWorkbench.settingsGroup)).toBe("general");
  await expect(selected).toHaveText("일반");
  await expect(panel).toHaveAccessibleName("일반");
  await page.goForward();
  await expect(selected).toHaveText("터미널");
  await expect(panel).toHaveAccessibleName("터미널");
});

test("같은 그룹은 중복 기록하지 않고 뒤로 간 뒤 새로 연 화면으로 앞으로 간다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  const url = page.url();
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".settings-nav").getByText("일반", { exact: true }).click();
  await page.goBack();
  await expect(live).toBeVisible();
  await page.locator(".automation-button").click();
  await expect(page.locator(".automation-page")).toBeVisible();
  await page.goBack();
  await expect(live).toBeVisible();
  await page.goForward();
  await expect(page.locator(".automation-page")).toBeVisible();
  expect(page.url()).toBe(url);
});

test("분할한 탭의 입력 초점을 복원하고 닫은 탭을 다시 만들지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const darwin = await page.evaluate(async () => {
    const path = "/src/features/terminal/shortcuts.ts";
    return (await import(path)).currentPlatform() === "darwin";
  });
  await page.locator(".terminal-view").click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  const right = page.locator(".terminal-pane").nth(1);
  await expect(right.locator(".xterm-helper-textarea")).toBeFocused();
  const url = page.url();
  const selected = {
    activeTabId: await page.getByRole("tab", { selected: true }).getAttribute("data-tab-id"),
    focusedLeafId: await right.getAttribute("data-leaf-id"),
  };
  await page.getByTestId("new-tab-button").click();
  const tabs = page.getByRole("tab");
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.locator(".layout-editor-button").click();
  await expect(page.locator(".layout-editor-page")).toBeVisible();

  await page.goBack();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.goBack();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(right.locator(".xterm-helper-textarea")).toBeFocused();
  await expect(page).toHaveURL(url);
  expect(await page.evaluate(() => history.state.iyagiWorkbench)).toMatchObject({ page: "terminal", ...selected });
  await tabs.nth(1).click({ button: "middle" });
  await expect(tabs).toHaveCount(1);

  await page.goForward();
  await expect(tabs).toHaveCount(1);
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(right).toHaveClass(/focused/);
  await expect(page).toHaveURL(url);
  expect(await page.evaluate(() => history.state.iyagiWorkbench)).toMatchObject({ page: "terminal", ...selected });
  await page.goForward();
  await expect(page.locator(".layout-editor-page")).toBeVisible();
  await expect(page).toHaveURL(url);
  expect(await page.evaluate(() => history.state.iyagiWorkbench)).toMatchObject({ page: "layout", ...selected });
});

test("배치 편집에서 아래쪽 그룹을 열고 뒤로 가면 해당 방문의 보드 위치를 복원한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.setViewportSize({ width: 960, height: 600 });
  for (let i = 0; i < 5; i++) await page.getByTestId("new-tab-button").click();
  const edit = page.locator(".layout-editor-button");
  await edit.click();
  const board = page.locator(".layout-board");
  const top = () => board.evaluate(node => node.scrollTop);
  const group = board.locator(".layout-group-open").last();
  await group.scrollIntoViewIfNeeded();
  const offset = await top();
  expect(offset).toBeGreaterThan(0);
  await group.click();
  await expect(edit).toBeVisible();
  await page.goBack();
  await expect(board).toBeVisible();
  expect(await top()).toBe(offset);
  await page.goBack();
  await expect(edit).toBeVisible();
  await page.goForward();
  await expect(board).toBeVisible();
  expect(await top()).toBe(offset);

  // 같은 기록 순번에 새로 진입하면 이전 방문의 스크롤을 물려받지 않는다.
  await page.goBack();
  await edit.click();
  await expect(board).toBeVisible();
  expect(await top()).toBe(0);
});

test("배치 편집을 유지한 채 두 URL을 오가면 각 방문의 터미널 목록 필터를 복원한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.locator(".layout-editor-button").click();
  const filter = page.locator(".layout-roster-filter");
  const first = page.url();
  const second = new URL("#layout-editor-title", first).href;
  await filter.fill("alpha");
  await page.goto(second);
  await expect.poll(() => page.evaluate(() => history.state?.iyagiWorkbench?.page)).toBe("layout");
  await filter.fill("beta");
  await page.goBack();
  await expect(page).toHaveURL(first);
  expect(await page.evaluate(() => history.state.iyagiLayoutFilter)).toBe("alpha");
  await expect(filter).toHaveValue("alpha");
  await page.goForward();
  await expect(page).toHaveURL(second);
  await expect(filter).toHaveValue("beta");
});

test("같은 설정 그룹의 두 URL 사이를 이동할 때 검색 미리보기 대신 기록된 그룹을 복원한다", async ({ page }) => {
  await prepare(page);
  await page.goto("/index.html?preview=2#workbench");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".settings-nav").getByText("터미널", { exact: true }).click();
  const panel = page.locator(".settings-panel:not([hidden])");
  const search = page.getByRole("combobox", { name: "설정 검색" });
  await expect(panel).toHaveAccessibleName("터미널");
  const first = page.url();
  const second = new URL("#settings-title", first).href;
  await page.goto(second);
  await expect.poll(() => page.evaluate(() => history.state?.iyagiWorkbench?.settingsGroup)).toBe("terminal");

  for (const target of [first, second]) {
    await search.fill("missionGuide");
    await expect(panel).toHaveAccessibleName("AI 작업");
    if (target === first) await page.goBack();
    else await page.goForward();
    await expect(page).toHaveURL(target);
    expect(await page.evaluate(() => history.state.iyagiWorkbench.settingsGroup)).toBe("terminal");
    await expect(panel).toHaveAccessibleName("터미널");
    await expect(search).toHaveValue("");
  }
  await page.reload();
  await expect(page).toHaveURL(second);
  await expect(panel).toHaveAccessibleName("터미널");
});

test("설정 링크에서 미저장 프로필 이탈을 취소하면 URL과 앞뒤 방문을 보존한다", async ({ page }) => {
  await prepare(page);
  const terminal = page.url();
  const settings = new URL("#settings-title", terminal).href;
  const group = page.locator(".settings-nav [aria-current] > span");
  await page.goto(settings);
  await expect(group).toHaveText("일반");
  await page.locator(".settings-nav").getByRole("button", { name: /^실행 프로필/ }).click();
  await page.getByRole("button", { name: "+ 새 프로필", exact: true }).click();
  const name = page.locator(".profile-form").getByLabel("프로필 이름");
  await name.fill("미저장 초안");

  await page.goBack();
  await expect(group).toHaveText("일반");
  const warning = page.waitForEvent("dialog");
  const back = page.evaluate(() => history.back());
  const dialog = await warning;
  await dialog.dismiss();
  await back;
  expect(dialog.type()).toBe("confirm");
  await expect(page).toHaveURL(settings, { timeout: 2000 });
  await expect(group).toHaveText("일반");
  await page.goForward();
  await expect(group).toHaveText("실행 프로필");
  await expect(name).toHaveValue("미저장 초안");

  const unload = page.waitForEvent("dialog");
  const reload = page.evaluate(() => location.reload());
  const prompt = await unload;
  await prompt.dismiss();
  await reload;
  expect(prompt.type()).toBe("beforeunload");
  await expect(name).toHaveValue("미저장 초안");
  page.once("dialog", dialog => dialog.accept());
  await page.reload();
  await expect(page).toHaveURL(new URL("#settings/profiles", settings).href);
  await expect(group).toHaveText("실행 프로필");
  await expect(name).toBeHidden();
  await page.goBack();
  await expect(group).toHaveText("일반");
  await page.goBack();
  await expect(page).toHaveURL(terminal);
  await expect(page.locator(".settings-page")).toBeHidden();
});
